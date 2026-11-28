// PR-L1-3a: the production factory with its default transport (global fetch + the SDK Fetch HTTP client) against a
// real HTTP server running the Stripe double. Nothing is injected except the random source.
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { createStripeCheckoutCreator } from "../../packages/providers/stripe/src/index.ts";
import {
  IDEMPOTENCY_KEY,
  SYNTHETIC_SECRET,
  validRequest,
} from "../harness/providers/stripe-checkout-support.ts";
import { createStripeDouble } from "../harness/providers/stripe-double.ts";

it("TC-REL-RTY-006-002 a connection reset after the Session was created is recovered by a same-key replay over real HTTP", async () => {
  const double = createStripeDouble();
  double.inject({ point: "accepted_then_response_lost", mode: "reset" }, 1);
  const server = createServer(double.asNodeHandler());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener");
  const realFetch = globalThis.fetch;
  // Redirect only the network destination; the SDK, its Fetch HTTP client and the sockets are real.
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    realFetch(`http://127.0.0.1:${address.port}${new URL(url).pathname}`, init),
  );
  try {
    const creator = createStripeCheckoutCreator(SYNTHETIC_SECRET, "test", undefined, undefined, {
      random: () => 0,
    });
    const result = await creator.createCheckoutSession(validRequest());
    expect(result.kind).toBe("SUCCEEDED");
    expect(result.invocations).toBe(2);
    expect(double.requests).toHaveLength(2);
    const [first, second] = double.requests;
    expect(first?.idempotencyKey).toBe(IDEMPOTENCY_KEY);
    expect(second?.idempotencyKey).toBe(IDEMPOTENCY_KEY);
    expect(second?.rawBody).toBe(first?.rawBody);
    expect(first?.stripeVersionPresent).toBe(true);
    expect(second?.stripeVersionPresent).toBe(true);
    expect(first?.replayed).toBe(false);
    expect(second?.replayed).toBe(true);
    expect(double.sessionsCreated).toBe(1);
    if (result.kind === "SUCCEEDED") expect(result.sessionId).toBe(double.sessions[0]?.id);
  } finally {
    vi.unstubAllGlobals();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
}, 15000);
