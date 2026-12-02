// PR-A C2 (TC-OBS-SEC-010-004, TC-OBS-SEC-011-002, G4 / G7): security.fail_closed.triggered of the request_origin
// control (SPEC-160 v2.7.0 section 22.2: Origin missing or different, a Sec-Fetch-Site that is not allowed, a CORS
// preflight that is not allowed, a Host that is not an allowed Host; OBS-SEC-010, SEC-API-004 / 005 / 008, SEC-WEB-015)
// and the Operation of the event (OBS-SEC-011): the Operation ID of the matching route, or HTTP.UNMATCHED_ROUTE for a
// request that matches no Operation (an unmatched path, an unsupported method, a preflight). The refusals themselves
// are unchanged (status, error code, CORS headers); only the event is new. No Origin or Host value reaches a log
// (OBS-SEC-007). Not covered (decision pending, UCR-160-004 (1)): the same refusals on `/auth/*`.
// createApp with the in-memory rate limit and stub Principal rows; synthetic data and reserved domains only.
//
// Written before the implementation: every case that expects an event fails until PR-A C3 to C5.
import { describe, expect, it } from "vitest";
import {
  authenticated,
  bearer,
  EVIL_HOST,
  EVIL_ORIGIN,
  FAIL_CLOSED_EVENT,
  type FailClosedRig,
  failClosedRig,
  GOOD,
  INTERNAL_OPERATION_KEYS,
  PEER_IP,
  principalRow,
  UUID,
  WEB,
} from "../harness/api/fail-closed-rig.ts";

const EVENT_PATH = "/api/v1/public/event";
const PROFILE_PATH = "/api/v1/self/profile";
const ALLOWED_HOST = "api.example.test";
const PREFLIGHT_HEADERS = "authorization, content-type, idempotency-key, x-request-id";

const errorCode = async (res: Response) =>
  ((await res.json()) as { error: { code: string } }).error.code;

/** The refusal's event and the same request's completion log. */
function observed(rig: FailClosedRig) {
  const events = rig.failClosed();
  expect(events).toHaveLength(1);
  const completions = rig.completed();
  expect(completions).toHaveLength(1);
  return { event: events[0] as Record<string, unknown>, completion: completions[0] };
}
const REFUSED_EVENT = {
  event_name: FAIL_CLOSED_EVENT,
  control_category: "request_origin",
  level: "WARN",
  result: "REJECTED",
  failure_class: "SECURITY_FAILURE",
  is_retry: false,
};
function expectNoRequestValues(rig: FailClosedRig): void {
  const written = rig.lines.join("\n");
  // The refused Origin / Host, the token and the peer address are never logged (OBS-SEC-007, OBS-AUTH-001).
  for (const value of [EVIL_ORIGIN, EVIL_HOST, GOOD, PEER_IP])
    expect(written, value).not.toContain(value);
}

describe("TC-OBS-SEC-010-004 request_origin: one event per refused Origin, Fetch Metadata, preflight and Host (OBS-SEC-010, SEC-API-004, SEC-API-005, SEC-API-008, SEC-WEB-015, OBS-SEC-007)", () => {
  it("TC-OBS-SEC-010-004 (a) a read with an Origin that is not the Web origin: 403, one event of its Operation, no CORS grant", async () => {
    const rig = failClosedRig();
    const res = await rig.send(EVENT_PATH, { headers: { Origin: EVIL_ORIGIN } });
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("AUTHORIZATION_DENIED");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const { event, completion } = observed(rig);
    expect(event).toMatchObject({
      ...REFUSED_EVENT,
      error_code: "AUTHORIZATION_DENIED",
      operation_id: "API-PUB-001",
      request_id: res.headers.get("X-Request-Id"),
    });
    expect(event.operation_execution_id).toMatch(UUID);
    expect(completion).toMatchObject({
      operation_id: "API-PUB-001",
      operation_execution_id: event.operation_execution_id,
      http_status: 403,
    });
    expectNoRequestValues(rig);
  });

  it("TC-OBS-SEC-010-004 (b) a state-changing request with no Origin: 403, one event of its Operation", async () => {
    const rig = failClosedRig();
    const res = await rig.send(PROFILE_PATH, {
      method: "PATCH",
      headers: { ...bearer, "Content-Type": "application/json" },
      body: '{"display_name":"x"}',
    });
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("AUTHORIZATION_DENIED");
    const { event, completion } = observed(rig);
    expect(event).toMatchObject({
      ...REFUSED_EVENT,
      error_code: "AUTHORIZATION_DENIED",
      operation_id: "API-AUTH-004",
    });
    expect(completion?.operation_execution_id).toBe(event.operation_execution_id);
    expectNoRequestValues(rig);
  });

  it("TC-OBS-SEC-010-004 (b) a state-changing request with a different Origin: 403, one event", async () => {
    const rig = failClosedRig();
    const res = await rig.send(PROFILE_PATH, {
      method: "PATCH",
      headers: authenticated({ Origin: EVIL_ORIGIN }),
      body: '{"display_name":"x"}',
    });
    expect(res.status).toBe(403);
    expect(observed(rig).event).toMatchObject({
      ...REFUSED_EVENT,
      operation_id: "API-AUTH-004",
    });
    expectNoRequestValues(rig);
  });

  it.each(["cross-site", "none"])(
    "TC-OBS-SEC-010-004 (c) the Web origin with Sec-Fetch-Site %s on a state-changing request: 403, one event",
    async (site) => {
      const rig = failClosedRig();
      const res = await rig.send(PROFILE_PATH, {
        method: "PATCH",
        headers: authenticated({ "Sec-Fetch-Site": site }),
        body: '{"display_name":"x"}',
      });
      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe("AUTHORIZATION_DENIED");
      const { event, completion } = observed(rig);
      expect(event).toMatchObject({
        ...REFUSED_EVENT,
        error_code: "AUTHORIZATION_DENIED",
        operation_id: "API-AUTH-004",
      });
      expect(completion?.operation_execution_id).toBe(event.operation_execution_id);
      expectNoRequestValues(rig);
    },
  );

  it("TC-OBS-SEC-010-004 (c) POST of API-AUTH-003 with a cross-site request: 403, one event of API-AUTH-003", async () => {
    const rig = failClosedRig({ principal: () => principalRow("no_profile") });
    const res = await rig.send("/api/v1/self/profile/provision", {
      method: "POST",
      headers: authenticated({ "Sec-Fetch-Site": "cross-site" }),
      body: "{}",
    });
    expect(res.status).toBe(403);
    expect(observed(rig).event).toMatchObject({
      ...REFUSED_EVENT,
      operation_id: "API-AUTH-003",
    });
  });

  describe("(d) a preflight that is not allowed is refused with an event of no Operation (OPTIONS has no Operation)", () => {
    const preflight = (headers: Record<string, string>): RequestInit => ({
      method: "OPTIONS",
      headers,
    });
    const REFUSED_PREFLIGHTS: [string, RequestInit][] = [
      [
        "a different Origin",
        preflight({
          Origin: EVIL_ORIGIN,
          "Access-Control-Request-Method": "PATCH",
          "Access-Control-Request-Headers": PREFLIGHT_HEADERS,
        }),
      ],
      [
        "no Origin",
        preflight({
          "Access-Control-Request-Method": "PATCH",
          "Access-Control-Request-Headers": PREFLIGHT_HEADERS,
        }),
      ],
      [
        "a method that is not allowed (PUT)",
        preflight({ Origin: WEB, "Access-Control-Request-Method": "PUT" }),
      ],
      [
        "no requested method",
        preflight({ Origin: WEB, "Access-Control-Request-Headers": "authorization" }),
      ],
      [
        "a request header that is not allowed",
        preflight({
          Origin: WEB,
          "Access-Control-Request-Method": "PATCH",
          "Access-Control-Request-Headers": "authorization, x-internal-secret",
        }),
      ],
    ];
    it.each(REFUSED_PREFLIGHTS)(
      "TC-OBS-SEC-010-004 (d) %s: 403, one event, HTTP.UNMATCHED_ROUTE and no execution id",
      async (_label, init) => {
        const rig = failClosedRig();
        const res = await rig.send(PROFILE_PATH, init);
        expect(res.status).toBe(403);
        expect(await errorCode(res)).toBe("AUTHORIZATION_DENIED");
        expect(res.headers.get("Access-Control-Allow-Methods")).toBeNull();
        const { event, completion } = observed(rig);
        expect(event).toMatchObject({
          ...REFUSED_EVENT,
          error_code: "AUTHORIZATION_DENIED",
          operation_id: "HTTP.UNMATCHED_ROUTE",
          request_id: res.headers.get("X-Request-Id"),
        });
        expect(event).not.toHaveProperty("operation_execution_id");
        // The internal key is never written by the completion log.
        expect(completion).not.toHaveProperty("operation_id");
        expect(completion).not.toHaveProperty("operation_execution_id");
        expectNoRequestValues(rig);
      },
    );
  });

  describe("(e) a Host that is not an allowed Host of `/api/v1/*`", () => {
    it("TC-OBS-SEC-010-004 (e) a registered route: 400 MALFORMED_REQUEST, one event of its Operation", async () => {
      const rig = failClosedRig({ allowedHosts: [ALLOWED_HOST] });
      const res = await rig.send(`https://${EVIL_HOST}${EVENT_PATH}`, { headers: bearer });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("MALFORMED_REQUEST");
      const { event, completion } = observed(rig);
      expect(event).toMatchObject({
        ...REFUSED_EVENT,
        error_code: "MALFORMED_REQUEST",
        operation_id: "API-PUB-001",
        request_id: res.headers.get("X-Request-Id"),
      });
      expect(event.operation_execution_id).toMatch(UUID);
      // The Host check runs before Stage 1, yet the request is classified first: the completion log carries the
      // same Operation and execution id (SPEC-160 section 15: a server operation that exists is always written).
      expect(completion).toMatchObject({
        operation_id: "API-PUB-001",
        operation_execution_id: event.operation_execution_id,
        http_status: 400,
      });
      expectNoRequestValues(rig);
    });

    it("TC-OBS-SEC-010-004 (e) a path with no route: 400, one event of HTTP.UNMATCHED_ROUTE", async () => {
      const rig = failClosedRig({ allowedHosts: [ALLOWED_HOST] });
      const res = await rig.send(`https://${EVIL_HOST}/api/v1/nope`);
      expect(res.status).toBe(400);
      const { event, completion } = observed(rig);
      expect(event).toMatchObject({
        ...REFUSED_EVENT,
        error_code: "MALFORMED_REQUEST",
        operation_id: "HTTP.UNMATCHED_ROUTE",
      });
      expect(event).not.toHaveProperty("operation_execution_id");
      expect(completion).not.toHaveProperty("operation_id");
      expectNoRequestValues(rig);
    });

    it("TC-OBS-SEC-010-004 (e) a Host outside `/api/v1/*` is not checked, so it writes no event", async () => {
      const rig = failClosedRig({ allowedHosts: [ALLOWED_HOST] });
      const res = await rig.send(`https://${EVIL_HOST}/internal/health/live`);
      expect(res.status).toBe(200);
      expect(rig.failClosed()).toEqual([]);
    });
  });

  describe("(f) what is allowed writes no event", () => {
    it("TC-OBS-SEC-010-004 (f) a preflight that is allowed answers 204 and writes no event", async () => {
      const rig = failClosedRig({ allowedHosts: [ALLOWED_HOST] });
      const res = await rig.send(PROFILE_PATH, {
        method: "OPTIONS",
        headers: {
          Origin: WEB,
          "Access-Control-Request-Method": "PATCH",
          "Access-Control-Request-Headers": PREFLIGHT_HEADERS,
        },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(WEB);
      expect(rig.failClosed()).toEqual([]);
    });

    it("TC-OBS-SEC-010-004 (f) a read with the Web origin, a read with no Origin, and an allowed Host write no event", async () => {
      const rig = failClosedRig({ allowedHosts: [ALLOWED_HOST] });
      expect((await rig.send(EVENT_PATH, { headers: { Origin: WEB } })).status).toBe(200);
      expect((await rig.send(EVENT_PATH)).status).toBe(200);
      expect(rig.failClosed()).toEqual([]);
    });

    it("TC-OBS-SEC-010-004 (f) the Web origin with Sec-Fetch-Site same-origin / same-site on a state-changing request writes no event", async () => {
      const rig = failClosedRig();
      for (const site of ["same-origin", "same-site"]) {
        const res = await rig.send(PROFILE_PATH, {
          method: "PATCH",
          headers: authenticated({ "Sec-Fetch-Site": site }),
          body: '{"display_name":"x"}',
        });
        // Past the Origin check: whatever the route then answers, it is not the Origin refusal.
        expect(res.status).not.toBe(403);
      }
      expect(rig.failClosed()).toEqual([]);
    });

    it("TC-OBS-SEC-010-004 (f) a read that takes POST is not state-changing (SEC-API-029): no Origin, no event", async () => {
      const rig = failClosedRig();
      const res = await rig.send("/api/v1/self/purchases/eligibility", {
        method: "POST",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("VALIDATION_FAILED");
      expect(rig.failClosed()).toEqual([]);
    });
  });

  describe("(g) a failure of the logger does not change the answer (SPEC-160 section 59 item 62)", () => {
    it.each([
      ["a different Origin", EVENT_PATH, { headers: { Origin: EVIL_ORIGIN } }, 403, undefined],
      [
        "a preflight that is not allowed",
        PROFILE_PATH,
        { method: "OPTIONS", headers: { Origin: EVIL_ORIGIN } },
        403,
        undefined,
      ],
      ["a Host that is not allowed", `https://${EVIL_HOST}${EVENT_PATH}`, {}, 400, [ALLOWED_HOST]],
    ] as const)(
      "TC-OBS-SEC-010-004 (g) %s: the event is written once and the logger's failure leaves the answer as it was",
      async (_label, path, init, status, allowedHosts) => {
        const rig = failClosedRig({
          throwOnEvent: FAIL_CLOSED_EVENT,
          ...(allowedHosts ? { allowedHosts } : {}),
        });
        const res = await rig.send(path, init as RequestInit);
        expect(res.status).toBe(status);
        // The record was written (the logger threw after the sink), so the event was attempted exactly once.
        expect(rig.failClosed()).toHaveLength(1);
        expect(rig.completed()).toHaveLength(1);
      },
    );
  });
});

describe("TC-OBS-SEC-011-002 the operation_id of an event of a request that matches no Operation, and where the internal key may appear (OBS-SEC-011, SPEC-160 section 9.1)", () => {
  it("TC-OBS-SEC-011-002 an unmatched path with a different Origin: HTTP.UNMATCHED_ROUTE, no execution id, and the completion log has no operation", async () => {
    const rig = failClosedRig();
    const res = await rig.send("/api/v1/nope", { headers: { Origin: EVIL_ORIGIN } });
    expect(res.status).toBe(403);
    const { event, completion } = observed(rig);
    expect(event).toMatchObject({
      ...REFUSED_EVENT,
      operation_id: "HTTP.UNMATCHED_ROUTE",
      request_id: res.headers.get("X-Request-Id"),
    });
    expect(event).not.toHaveProperty("operation_execution_id");
    expect(completion).not.toHaveProperty("operation_id");
    expect(completion).not.toHaveProperty("operation_execution_id");
  });

  it("TC-OBS-SEC-011-002 an unsupported method of a registered path (DELETE of API-PUB-001's path) with a different Origin: HTTP.UNMATCHED_ROUTE", async () => {
    const rig = failClosedRig();
    const res = await rig.send(EVENT_PATH, {
      method: "DELETE",
      headers: { Origin: EVIL_ORIGIN },
    });
    expect(res.status).toBe(403);
    const { event, completion } = observed(rig);
    expect(event).toMatchObject({
      ...REFUSED_EVENT,
      operation_id: "HTTP.UNMATCHED_ROUTE",
    });
    expect(event).not.toHaveProperty("operation_execution_id");
    expect(completion).not.toHaveProperty("operation_id");
  });

  it("TC-OBS-SEC-011-002 a request that matches an Operation never gets the internal key", async () => {
    const rig = failClosedRig({ allowedHosts: [ALLOWED_HOST] });
    await rig.send(EVENT_PATH, { headers: { Origin: EVIL_ORIGIN } });
    await rig.send(`https://${EVIL_HOST}${EVENT_PATH}`);
    await rig.send(PROFILE_PATH, {
      method: "PATCH",
      headers: { ...bearer, "Content-Type": "application/json" },
      body: "{}",
    });
    const events = rig.failClosed();
    expect(events).toHaveLength(3);
    expect(events.map((event) => event.operation_id)).toEqual([
      "API-PUB-001",
      "API-PUB-001",
      "API-AUTH-004",
    ]);
    for (const event of events) expect(event.operation_execution_id).toMatch(UUID);
  });

  it("TC-OBS-SEC-011-002 the internal keys are written by security.fail_closed.triggered only, whatever refused", async () => {
    const rig = failClosedRig({ allowedHosts: [ALLOWED_HOST] });
    const requests: [string, RequestInit][] = [
      ["/api/v1/nope", { headers: { Origin: EVIL_ORIGIN } }],
      [EVENT_PATH, { method: "DELETE", headers: { Origin: EVIL_ORIGIN } }],
      [PROFILE_PATH, { method: "OPTIONS", headers: { Origin: EVIL_ORIGIN } }],
      [`https://${EVIL_HOST}/api/v1/nope`, {}],
      [EVENT_PATH, {}],
      ["/api/v1/nope", {}],
    ];
    for (const [path, init] of requests) await rig.send(path, init);
    expect(rig.failClosed()).toHaveLength(4);
    for (const record of rig.records.filter((r) => r.event_name !== FAIL_CLOSED_EVENT)) {
      expect(INTERNAL_OPERATION_KEYS).not.toContain(record.operation_id);
      expect(record).not.toHaveProperty("control_category");
    }
    expectNoRequestValues(rig);
  });
});
