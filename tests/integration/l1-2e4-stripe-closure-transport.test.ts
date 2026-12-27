// PR-L1-2e-4 C1 (TC-REL-PAY-016-003, backend-integration): the production Checkout Session closure (createStripeCheckoutCloser,
// SPEC-150 REL-PAY-016) with its default transport (the global fetch and the SDK's Fetch HTTP client) against a real HTTP server
// that runs the Stripe closure double. Nothing is injected but the logger: fetch only has its destination changed, as in
// l1-3a-stripe-checkout-transport.test.ts. It fixes what a double of fetch cannot: the real error a refused connection raises
// (ECONNREFUSED, a request that never left: TEMPORARY_FAILURE), a connection the server drops after it read the request (the
// outcome is unknown: UNKNOWN_RESULT, and neither the SDK nor fetch sends the POST again), a 307 that is not followed (SPEC-150
// REL-RTY-006, SPEC-170 TST-REL-001), and the normal path with its Idempotency-Key. Written before the adapter exists: every case
// fails until PR-L1-2e-4 C2. Synthetic data only; no Secret, Session ID or key is printed.
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStripeCheckoutCloser,
  createStripeLookup,
} from "../../packages/providers/stripe/src/index.ts";
import { createStripeClosureDouble } from "../harness/providers/stripe-closure-double.ts";
import {
  ATTEMPT_REF,
  closeRequest,
  expireKeyOf,
  SECRET,
  SESSION_ID,
} from "../harness/providers/stripe-closure-support.ts";
import { createStripeLogRig } from "../harness/providers/stripe-log-rig.ts";

const CALL = "payment.checkout.provider_call";
let servers: Server[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const server of servers) server.closeAllConnections();
  servers = [];
});

const listen = async (server: Server): Promise<number> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener");
  return address.port;
};
/** A port nothing listens on (the listener is closed again at once). */
async function closedPort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** The closure and the lookup on their default transport; only the destination of fetch is changed. */
async function setup(options: { refusePost?: boolean } = {}) {
  const double = createStripeClosureDouble();
  double.addSession(SESSION_ID);
  const port = await listen(createServer(double.asNodeHandler()));
  const refused = options.refusePost ? await closedPort() : undefined;
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const target = init.method === "POST" && refused !== undefined ? refused : port;
    return realFetch(`http://127.0.0.1:${target}${new URL(url).pathname}`, init);
  });
  const rig = createStripeLogRig();
  const closer = createStripeCheckoutCloser(
    SECRET,
    createStripeLookup(SECRET, rig.logger),
    rig.logger,
  );
  return { double, rig, closer };
}

describe("TC-REL-PAY-016-003 the closure over real HTTP (REL-PAY-016, REL-RTY-006, SPEC-150 §9 §11, TST-REL-001)", () => {
  it("TC-REL-PAY-016-003 (4) a normal closure over real HTTP is GET, one POST with the key checkout-expire:<Attempt ref> and no body, and UNPAID_AND_CLOSED; the record of the expire is a success", async () => {
    const { double, rig, closer } = await setup();
    expect(await closer.closeUnpaidCheckout(closeRequest())).toEqual({ kind: "UNPAID_AND_CLOSED" });
    expect(double.calls.map((call) => `${call.method}${call.expire ? " expire" : ""}`)).toEqual([
      "GET",
      "POST expire",
    ]);
    expect(double.expires[0]).toMatchObject({
      idempotencyKey: expireKeyOf(ATTEMPT_REF),
      rawBody: "",
      authorization: "test",
    });
    expect(rig.of(CALL)).toHaveLength(2);
    expect(rig.of(CALL)[1]).toMatchObject({
      failure_class: "SUCCESS",
      level: "INFO",
      result: "SUCCESS",
    });
  }, 15000);

  it("TC-REL-PAY-016-003 (1) a connection that is refused (a real ECONNREFUSED: the request never left) is a TEMPORARY_FAILURE record (STRIPE_CONNECTION_ERROR), the expire is not sent again, and the last lookup decides: the Session is still open, so UNRESOLVED", async () => {
    const { double, rig, closer } = await setup({ refusePost: true });
    expect(await closer.closeUnpaidCheckout(closeRequest())).toEqual({ kind: "UNRESOLVED" });
    // The double never saw the POST; the two lookups are its two calls.
    expect(double.calls.map((call) => call.method)).toEqual(["GET", "GET"]);
    const calls = rig.of(CALL);
    expect(calls).toHaveLength(3);
    expect(calls[1]).toMatchObject({
      level: "WARN",
      result: "FAILED",
      failure_class: "TEMPORARY_FAILURE",
      error_code: "STRIPE_CONNECTION_ERROR",
      target_type: "CHECKOUT_ATTEMPT",
      target_ref: ATTEMPT_REF,
    });
    for (const line of rig.lines) expect(line).not.toContain("ECONNREFUSED");
  }, 15000);

  it("TC-REL-PAY-016-003 (2) a connection the server drops after it read the expire request is an UNKNOWN_RESULT record (STRIPE_CONNECTION_ERROR, PENDING); neither the SDK nor fetch sends the POST again (one POST at the server, the same key); the last lookup decides: the Session is still open, so UNRESOLVED", async () => {
    const { double, rig, closer } = await setup();
    double.queue("POST", { kind: "connection_error" });
    expect(await closer.closeUnpaidCheckout(closeRequest())).toEqual({ kind: "UNRESOLVED" });
    expect(double.expires).toHaveLength(1);
    expect(double.expires[0]?.idempotencyKey).toBe(expireKeyOf(ATTEMPT_REF));
    expect(double.calls.map((call) => call.method)).toEqual(["GET", "POST", "GET"]);
    expect(rig.of(CALL)[1]).toMatchObject({
      level: "WARN",
      result: "PENDING",
      failure_class: "UNKNOWN_RESULT",
      error_code: "STRIPE_CONNECTION_ERROR",
    });
  }, 15000);

  it("TC-REL-PAY-016-003 (2) the same, when the Session was closed by the request that was lost: the last lookup finds it expired and unpaid, so UNPAID_AND_CLOSED (no second expire)", async () => {
    const { double, closer } = await setup();
    double.queue("POST", { kind: "lost", mode: "reset" });
    expect(await closer.closeUnpaidCheckout(closeRequest())).toEqual({ kind: "UNPAID_AND_CLOSED" });
    expect(double.expires).toHaveLength(1);
    expect(double.calls.map((call) => call.method)).toEqual(["GET", "POST", "GET"]);
  }, 15000);

  it("TC-REL-PAY-016-003 (3) a 307 over real HTTP is not followed: one POST at the server, an UNKNOWN_RESULT record (STRIPE_INVALID_RESPONSE), and the last lookup decides (UNRESOLVED)", async () => {
    const { double, rig, closer } = await setup();
    // The location points back at the expire path: a followed redirect would send the POST again.
    double.queue("POST", {
      kind: "raw",
      status: 307,
      body: "",
      headers: { location: `/v1/checkout/sessions/${SESSION_ID}/expire` },
    });
    expect(await closer.closeUnpaidCheckout(closeRequest())).toEqual({ kind: "UNRESOLVED" });
    expect(double.expires).toHaveLength(1);
    expect(double.sessionOf(SESSION_ID)).toMatchObject({ status: "open" });
    expect(rig.of(CALL)[1]).toMatchObject({
      failure_class: "UNKNOWN_RESULT",
      result: "PENDING",
      error_code: "STRIPE_INVALID_RESPONSE",
    });
  }, 15000);

  it("TC-REL-PAY-016-003 a 421 over real HTTP is not re-sent by fetch: one POST at the server (the body of the expire is a stream with no source to send again), and the closure does not retry", async () => {
    const { double, closer } = await setup();
    double.queue("POST", { kind: "raw", status: 421, body: "Misdirected" });
    expect(await closer.closeUnpaidCheckout(closeRequest())).toEqual({ kind: "UNRESOLVED" });
    expect(double.expires).toHaveLength(1);
  }, 15000);
});
