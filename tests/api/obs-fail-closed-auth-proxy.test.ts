// PR-B C2 (TC-OBS-SEC-010-006, G4 / G7): security.fail_closed.triggered of the request_origin control on the
// authentication transport `/auth/*` (SPEC-160 v2.8.0 section 22.2 OBS-SEC-010 / OBS-SEC-011 2, section 9.1, section
// 59 item 74; SEC-API-004, SEC-API-005, SEC-API-008, SEC-WEB-015, OBS-SEC-007; SPEC-110 section 23.1: `/auth/*` has no
// Operation ID, so its `operation_id` is HTTP.UNMATCHED_ROUTE and it has no execution id).
// PR-A left these refusals without an event (decision pending, UCR-160-004 (1)). Each refusal below writes exactly
// one event and the same request's completion log has no operation_id; the answer (status, body, CORS headers,
// Set-Cookie) is the answer of the existing proxy tests. A request that is not a Security Control refusal (a
// callback URL, a method, a media type, a body size, an upstream failure, an allowed preflight, a success, a
// navigation without an Origin) writes none. No Origin, Host, Cookie, token or IP value reaches a log (OBS-SEC-007).
// createApp with the real auth proxy over a transport double; synthetic data and reserved domains only.
//
// Written before the implementation: every case that expects an event fails until PR-B adds the proxy's refusal hook
// and the app's Host event; the cases that expect none, and the answers, describe the behavior that must not change.
import { beforeEach, describe, expect, it } from "vitest";
import { createAuthProxy } from "../../apps/api/src/api/auth-proxy.ts";
import {
  EVIL_HOST,
  EVIL_ORIGIN,
  FAIL_CLOSED_EVENT,
  type FailClosedRig,
  failClosedRig,
  GOOD,
  PEER_IP,
  UUID,
  WEB,
} from "../harness/api/fail-closed-rig.ts";

const PUBLIC_HOST = "api.example.test";
const INTERNAL_HOST = "internal.example.test";
const PUBLIC = `https://${PUBLIC_HOST}`;
const SIGN_IN = `${PUBLIC}/auth/sign-in/email`;
const CREDENTIAL_BODY = JSON.stringify({
  email: "synthetic@example.test",
  password: "synthetic-only",
});
const SESSION_COOKIE = "__Secure-neon-auth.session_token=synthetic-session-value";

type Transport = (url: string, init: RequestInit) => Promise<Response>;
const ok: Transport = async () => Response.json({ ok: true });

function rigWith(transport: Transport = ok): FailClosedRig {
  const authProxy = createAuthProxy(
    {
      baseUrl: "https://neon.example.test/auth",
      publicAuthOrigin: PUBLIC,
      webOrigin: WEB,
    },
    transport,
  );
  return failClosedRig({ allowedHosts: [PUBLIC_HOST, INTERNAL_HOST], authProxy });
}
let rig: FailClosedRig;
beforeEach(() => {
  rig = rigWith();
});

const REFUSED = {
  event_name: FAIL_CLOSED_EVENT,
  control_category: "request_origin",
  operation_id: "HTTP.UNMATCHED_ROUTE",
  level: "WARN",
  result: "REJECTED",
  failure_class: "SECURITY_FAILURE",
  is_retry: false,
};
const post = (headers: Record<string, string> = {}, body = CREDENTIAL_BODY): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json", Cookie: SESSION_COOKIE, ...headers },
  body,
});
const preflight = (headers: Record<string, string>): RequestInit => ({
  method: "OPTIONS",
  headers,
});
const proxyError = async (res: Response) => ((await res.json()) as { error: string }).error;
const PROXY_ERROR = "Authentication transport unavailable or request rejected.";

/** The refusal's event and the same request's completion log (one each, linked by the request id). */
function observed(errorCode: string) {
  const events = rig.failClosed();
  expect(events).toHaveLength(1);
  const event = events[0] as Record<string, unknown>;
  expect(event).toMatchObject({ ...REFUSED, error_code: errorCode });
  // OBS-SEC-011 3 / section 9.1: the internal key is not an operation execution.
  expect(event).not.toHaveProperty("operation_execution_id");
  expect(event.request_id).toMatch(UUID);
  const completions = rig.completed();
  expect(completions).toHaveLength(1);
  const completion = completions[0] as Record<string, unknown>;
  // Section 59 item 74: no other event uses HTTP.UNMATCHED_ROUTE for these requests.
  expect(completion).not.toHaveProperty("operation_id");
  expect(completion).not.toHaveProperty("operation_execution_id");
  expect(completion.request_id).toBe(event.request_id);
  return event;
}
function expectNoEvent(): void {
  expect(rig.failClosed()).toEqual([]);
}
function expectNoRequestValues(): void {
  const written = rig.lines.join("\n");
  // OBS-SEC-007 / OBS-AUTH-001: the Origin, the Hosts, the cookie, the token, the credentials and the peer address.
  for (const value of [
    EVIL_ORIGIN,
    EVIL_HOST,
    INTERNAL_HOST,
    PUBLIC_HOST,
    "web.example.test",
    SESSION_COOKIE,
    "synthetic-session-value",
    "synthetic@example.test",
    "synthetic-only",
    GOOD,
    PEER_IP,
  ])
    expect(written, value).not.toContain(value);
}

describe("TC-OBS-SEC-010-006 /auth/* request_origin: one event per refused Host, Origin, Fetch Metadata and preflight (OBS-SEC-010, OBS-SEC-011, SEC-API-004, SEC-API-005, SEC-API-008, SEC-WEB-015, OBS-SEC-007)", () => {
  it("TC-OBS-SEC-010-006 (a) a Host that is not an allowed Host: 400 MALFORMED_REQUEST, one event, the transport is not reached", async () => {
    let reached = 0;
    rig = rigWith(async () => {
      reached += 1;
      return Response.json({ ok: true });
    });
    const res = await rig.send(`https://${EVIL_HOST}/auth/get-session`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "MALFORMED_REQUEST",
    );
    observed("MALFORMED_REQUEST");
    expect(reached).toBe(0);
    expectNoRequestValues();
  });

  it("TC-OBS-SEC-010-006 (b) a read with an Origin that is not the Web origin: 403, one event, no CORS grant", async () => {
    const res = await rig.send(`${PUBLIC}/auth/get-session`, { headers: { Origin: EVIL_ORIGIN } });
    expect(res.status).toBe(403);
    expect(await proxyError(res)).toBe(PROXY_ERROR);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.getSetCookie()).toEqual([]);
    observed("AUTHORIZATION_DENIED");
    expectNoRequestValues();
  });

  it.each([
    [
      "an Origin that is not the Web origin",
      { Origin: EVIL_ORIGIN, "Access-Control-Request-Method": "POST" },
    ],
    ["a method the route does not allow", { Origin: WEB, "Access-Control-Request-Method": "GET" }],
    [
      "a header that is not allowed",
      {
        Origin: WEB,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type, x-synthetic-evil",
      },
    ],
    ["no Origin", { "Access-Control-Request-Method": "POST" }],
  ])(
    "TC-OBS-SEC-010-006 (c) a preflight with %s: 403, one event, no CORS grant for the refused origin",
    async (_name, headers) => {
      const res = await rig.send(SIGN_IN, preflight(headers));
      expect(res.status).toBe(403);
      expect(await proxyError(res)).toBe(PROXY_ERROR);
      expect(res.headers.get("Access-Control-Allow-Origin") === EVIL_ORIGIN).toBe(false);
      expect(res.headers.get("Access-Control-Allow-Methods")).toBeNull();
      observed("AUTHORIZATION_DENIED");
      expectNoRequestValues();
    },
  );

  it("TC-OBS-SEC-010-006 (d) a state-changing request without an Origin: 403, one event, the transport is not reached", async () => {
    let reached = 0;
    rig = rigWith(async () => {
      reached += 1;
      return Response.json({ ok: true });
    });
    const res = await rig.send(SIGN_IN, post());
    expect(res.status).toBe(403);
    expect(await proxyError(res)).toBe(PROXY_ERROR);
    observed("AUTHORIZATION_DENIED");
    expect(reached).toBe(0);
    expectNoRequestValues();
  });

  it("TC-OBS-SEC-010-006 (d) a state-changing request with a different Origin: 403, one event", async () => {
    const res = await rig.send(SIGN_IN, post({ Origin: EVIL_ORIGIN }));
    expect(res.status).toBe(403);
    expect(res.headers.getSetCookie()).toEqual([]);
    observed("AUTHORIZATION_DENIED");
    expectNoRequestValues();
  });

  it.each(["cross-site", "none"])(
    "TC-OBS-SEC-010-006 (e) a state-changing request from the Web origin with Sec-Fetch-Site %s: 403, one event, the transport is not reached",
    async (site) => {
      let reached = 0;
      rig = rigWith(async () => {
        reached += 1;
        return Response.json({ ok: true });
      });
      const res = await rig.send(SIGN_IN, post({ Origin: WEB, "Sec-Fetch-Site": site }));
      expect(res.status).toBe(403);
      expect(await proxyError(res)).toBe(PROXY_ERROR);
      observed("AUTHORIZATION_DENIED");
      expect(reached).toBe(0);
      expectNoRequestValues();
    },
  );

  it("TC-OBS-SEC-010-006 (f) the proxy's Host that is not the public auth host (an allowed Host): 404 RESOURCE_NOT_FOUND, one event", async () => {
    const res = await rig.send(`https://${INTERNAL_HOST}/auth/get-session`);
    expect(res.status).toBe(404);
    expect(await proxyError(res)).toBe(PROXY_ERROR);
    observed("RESOURCE_NOT_FOUND");
    expectNoRequestValues();
  });

  it("TC-OBS-SEC-010-006 (f) a refusal is recorded once per request: two refused requests, two events", async () => {
    await rig.send(`${PUBLIC}/auth/get-session`, { headers: { Origin: EVIL_ORIGIN } });
    await rig.send(SIGN_IN, post());
    const events = rig.failClosed();
    expect(events).toHaveLength(2);
    expect(events[0]?.request_id).not.toBe(events[1]?.request_id);
  });
});

describe("TC-OBS-SEC-010-006 /auth/* requests that are not a Security Control refusal write no event", () => {
  it("TC-OBS-SEC-010-006 (g) an allowed preflight: 204 with the CORS grant, no event", async () => {
    const res = await rig.send(
      SIGN_IN,
      preflight({
        Origin: WEB,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      }),
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(WEB);
    expectNoEvent();
  });

  it("TC-OBS-SEC-010-006 (g) a successful request: the provider's answer and cookie handling are unchanged, no event", async () => {
    rig = rigWith(
      async () =>
        new Response('{"ok":true}', {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie":
              "__Secure-neon-auth.session_token=synthetic; Path=/auth; HttpOnly; Secure",
          },
        }),
    );
    const res = await rig.send(SIGN_IN, post({ Origin: WEB }));
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(WEB);
    expect(res.headers.getSetCookie()[0]).toContain("Path=/");
    expectNoEvent();
    expect(rig.completed()).toHaveLength(1);
    expect(rig.completed()[0]).not.toHaveProperty("operation_id");
  });

  it("TC-OBS-SEC-010-006 (g) a navigation read without an Origin (verify-email): allowed, no event", async () => {
    const res = await rig.send(`${PUBLIC}/auth/verify-email?token=synthetic`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(res.status).toBe(200);
    expectNoEvent();
  });

  it("TC-OBS-SEC-010-006 (g) a callback URL that is not a return path: 400, no event", async () => {
    const res = await rig.send(
      `${PUBLIC}/auth/sign-in/magic-link`,
      post(
        { Origin: WEB },
        JSON.stringify({ email: "synthetic@example.test", callbackURL: `${EVIL_ORIGIN}/` }),
      ),
    );
    expect(res.status).toBe(400);
    expectNoEvent();
  });

  it("TC-OBS-SEC-010-006 (g) a media type the route does not accept: 415, no event", async () => {
    const res = await rig.send(SIGN_IN, post({ Origin: WEB, "Content-Type": "text/plain" }));
    expect(res.status).toBe(415);
    expectNoEvent();
  });

  it("TC-OBS-SEC-010-006 (g) a body over the proxy's limit: 413, no event", async () => {
    const res = await rig.send(
      SIGN_IN,
      post(
        { Origin: WEB },
        JSON.stringify({ email: "synthetic@example.test", padding: "x".repeat(70_000) }),
      ),
    );
    expect(res.status).toBe(413);
    expectNoEvent();
  });

  it("TC-OBS-SEC-010-006 (g) an upstream failure: 503, no event", async () => {
    rig = rigWith(async () => {
      throw new Error("Synthetic upstream failure");
    });
    const res = await rig.send(SIGN_IN, post({ Origin: WEB }));
    expect(res.status).toBe(503);
    expectNoEvent();
    expect(rig.lines.join("\n")).not.toContain("Synthetic");
  });

  it("TC-OBS-SEC-010-006 (g) a method the route does not accept (GET of a POST route): no proxy refusal event of this kind", async () => {
    const res = await rig.send(SIGN_IN, { headers: { Origin: WEB } });
    expect(res.status).toBe(405);
    expectNoEvent();
  });

  it("TC-OBS-SEC-010-006 (g) the proxy alone: a method mismatch is a 405 and never calls refused (SPEC-160 section 22.2; plan acceptance 4)", async () => {
    const proxy = createAuthProxy(
      { baseUrl: "https://neon.example.test/auth", publicAuthOrigin: PUBLIC, webOrigin: WEB },
      ok,
    );
    const refused: string[] = [];
    const res = await proxy.handle(
      new Request(SIGN_IN, { method: "GET", headers: { Origin: WEB } }),
      {
        refused: (reason) => {
          refused.push(reason);
        },
      },
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST, OPTIONS");
    expect(refused).toEqual([]);
  });
});

describe("TC-OBS-SEC-010-006 /auth/* requests whose Client IP cannot be derived (OBS-SEC-011 2, section 59 item 74)", () => {
  it("TC-OBS-SEC-010-006 (i) the 503 of an unknown Client IP is a rate_limit event whose operation_id is HTTP.UNMATCHED_ROUTE", async () => {
    const res = await rig.send(`${PUBLIC}/auth/get-session`, undefined, { withPeer: false });
    expect(res.status).toBe(503);
    const events = rig.failClosed();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event_name: FAIL_CLOSED_EVENT,
      control_category: "rate_limit",
      operation_id: "HTTP.UNMATCHED_ROUTE",
    });
    expect(events[0]).not.toHaveProperty("operation_execution_id");
    expect(rig.completed()[0]).not.toHaveProperty("operation_id");
  });
});

describe("TC-OBS-SEC-010-006 a failing logger does not change the /auth/* answer (section 59 item 62)", () => {
  it("TC-OBS-SEC-010-006 (j) the answers of a refusal and of the Host refusal are the same when the log sink throws", async () => {
    const authProxy = createAuthProxy(
      { baseUrl: "https://neon.example.test/auth", publicAuthOrigin: PUBLIC, webOrigin: WEB },
      ok,
    );
    const throwing = failClosedRig({
      allowedHosts: [PUBLIC_HOST, INTERNAL_HOST],
      authProxy,
      throwOnEvent: FAIL_CLOSED_EVENT,
    });
    const origin = await throwing.send(SIGN_IN, post());
    expect(origin.status).toBe(403);
    expect(await proxyError(origin)).toBe(PROXY_ERROR);
    const host = await throwing.send(`https://${EVIL_HOST}/auth/get-session`);
    expect(host.status).toBe(400);
    // The events were produced (and the sink threw after the schema accepted them).
    expect(throwing.failClosed()).toHaveLength(2);
  });
});
