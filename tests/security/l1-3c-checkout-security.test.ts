import { describe, expect, it } from "vitest";
import {
  ATTEMPT_KEY,
  ATTEMPT_REF,
  activeResult,
  bodyText,
  checkoutRig,
  errorOf,
  foundSession,
  ORDER_REF,
  PROFILE_REF,
  principalRow,
  returnUrlOf,
  SESSION_ID,
  SUBJECT,
  SYNTHETIC_CHECKOUT_URL,
  WEB,
} from "../harness/api/checkout-continuation-rig.ts";

// PR-L1-3c C1-d (TC-SEC-PAY-004-301, TC-PAY-AZ-002-301, G5 security, critical): API-CHK-001 on createApp with the production service
// over recording doubles of the 3b repository and the Stripe ports and the in-memory rate limit (no database). SPEC-140 SEC-PAY-004
// (a success or cancel URL, a Browser Return, is not Payment Authority), SEC-API-029 (a response carries no Stripe Session ID, Attempt
// reference, Idempotency-Key of the Provider or Secret), PAY-BRW-001 (the return URLs only connect to the Route, they carry no Session
// ID and no query), PAY-AZ-001 / 002 / 004 / 005 (guard order, the client's values are not authority), SEC-API-004 / 005 (the Origin
// check of a state-changing request), SPEC-110 §29. Written before the route exists: the path is 404 and the service module is
// missing until PR-L1-3c C4. Synthetic data only. The Capability `orders.self.read` is AUTHENTICATED: a resolved Principal always
// has it, so the Capability-less case cannot be built (as in the API-ORD-002 suite); the guard order below is what is observable.

const EVIL = "https://evil.example.com";
/** Everything that must never reach a body or a header of this Operation (SEC-API-029, SPEC-110 §29). */
const SECRETS = [
  SESSION_ID,
  "cs_test_",
  ATTEMPT_REF,
  ATTEMPT_KEY,
  "r39x-checkout-",
  "sk_test_",
  SUBJECT,
];

function headerLines(res: Response): string {
  const pairs: string[] = [];
  res.headers.forEach((value, name) => {
    pairs.push(`${name}: ${value}`);
  });
  return pairs.join("\n");
}
/** The body and the headers of a response, with the Checkout URL taken out (a Stripe URL may itself carry a Session ID). */
async function surfaceOf(res: Response): Promise<string> {
  const text = await bodyText(res);
  return `${headerLines(res)}\n${text.split(SYNTHETIC_CHECKOUT_URL).join("<checkout-url>")}`;
}

describe("TC-SEC-PAY-004-301 the redirect URLs are Routes, not authority, and the answer carries no Provider identifier (SEC-PAY-004, PAY-BRW-001, SEC-API-029, SPEC-110 §29)", () => {
  it("TC-SEC-PAY-004-301 the success and the cancel URL are exactly PUBLIC_WEB_ORIGIN + /purchase/orders/{order_ref}: no query, no fragment, no {CHECKOUT_SESSION_ID} placeholder, no Session ID", async () => {
    const r = await checkoutRig();
    expect((await r.post(ORDER_REF)).status).toBe(200);
    const request = r.creator.create.calls[0]?.request;
    expect(request).toBeDefined();
    for (const value of [request?.successUrl, request?.cancelUrl]) {
      expect(value).toBe(returnUrlOf(ORDER_REF));
      const parsed = new URL(value as string);
      expect(parsed.origin).toBe("https://web.example.com");
      expect(parsed.pathname).toBe(`/purchase/orders/${ORDER_REF}`);
      expect(parsed.search).toBe("");
      expect(parsed.hash).toBe("");
      expect(value).not.toMatch(/[{}]|cs_|session/i);
    }
    // The URL is never made from a client value: another origin in the request changes nothing.
    const other = await checkoutRig();
    await other.post(ORDER_REF, {
      Host: "evil.example.com",
      "X-Forwarded-Host": "evil.example.com",
    });
    expect(other.creator.create.calls[0]?.request.successUrl).toBe(returnUrlOf(ORDER_REF));
  });

  it("TC-SEC-PAY-004-301 a started Checkout and a re-used one answer with the Checkout URL and the payment deadline and nothing else: no Session ID, Attempt reference, Provider key or Secret in the body or a header", async () => {
    const started = await checkoutRig();
    const reused = await checkoutRig();
    reused.attempts.prepare.respond(activeResult());
    reused.lookup.lookups.respond(foundSession());
    for (const r of [started, reused]) {
      const res = await r.post(ORDER_REF);
      expect(res.status).toBe(200);
      const surface = await surfaceOf(res);
      for (const secret of SECRETS) expect(surface, secret).not.toContain(secret);
      expect(res.headers.get("Cache-Control")).toMatch(/no-store/);
    }
  });

  it("TC-SEC-PAY-004-301 an error answer of every kind (404, 400, 409, 424, 500, 503) carries none of them either", async () => {
    const cases: [string, (r: Awaited<ReturnType<typeof checkoutRig>>) => Promise<Response>][] = [
      ["404", (r) => r.post("00000000-0000-4000-8000-0000000000ff")],
      ["400", (r) => r.post(ORDER_REF, { "Idempotency-Key": "short" })],
      [
        "409",
        (r) => {
          r.attempts.prepare.respond({ status: "state_conflict", state: "CONFIRMED" });
          return r.post(ORDER_REF);
        },
      ],
      [
        "424",
        (r) => {
          r.creator.create.respond({
            kind: "UNKNOWN_RESULT",
            errorCode: "STRIPE_TIMEOUT",
            invocations: 3,
          });
          return r.post(ORDER_REF);
        },
      ],
      [
        "500",
        (r) => {
          r.attempts.prepare.throws(new Error(`synthetic defect ${SESSION_ID} ${ATTEMPT_KEY}`));
          return r.post(ORDER_REF);
        },
      ],
      [
        "503",
        (r) => {
          r.attempts.prepare.respond({ status: "unavailable" });
          return r.post(ORDER_REF);
        },
      ],
    ];
    for (const [name, send] of cases) {
      const r = await checkoutRig();
      const res = await send(r);
      expect(res.status, name).toBe(Number(name));
      const surface = await surfaceOf(res);
      for (const secret of SECRETS) expect(surface, `${name} ${secret}`).not.toContain(secret);
      // A log record names the Attempt by its Public Reference as target_ref (SPEC-160 section 10), so only the response is held to ATTEMPT_REF.
      for (const line of r.lines)
        for (const secret of SECRETS.filter((value) => value !== ATTEMPT_REF))
          expect(line, `${name} log ${secret}`).not.toContain(secret);
    }
  });

  it("TC-SEC-PAY-004-301 the client's values are not authority: any body field (an amount, a currency, a URL, a Session ID, an owner) is 400 before the repository, and a Browser Return in the query changes nothing", async () => {
    for (const body of [
      { amount: 1 },
      { currency: "JPY" },
      { success_url: "https://evil.example.com/ok" },
      { cancel_url: "https://evil.example.com/no" },
      { checkout_session_id: SESSION_ID },
      { principal_profile_ref: "00000000-0000-4000-8000-0000000000aa" },
      { order_ref: ORDER_REF },
    ]) {
      const r = await checkoutRig();
      const res = await r.post(ORDER_REF, {}, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(r.attempts.prepare.calls).toHaveLength(0);
      expect(r.creator.create.calls).toHaveLength(0);
    }
    const r = await checkoutRig();
    const res = await r.post(
      ORDER_REF,
      {},
      {},
      `?session_id=${SESSION_ID}&payment=success&checkout=complete`,
    );
    // The Return is not read: the Order is judged by its own database state, and the Provider is still asked from the Snapshot.
    expect(res.status).toBe(200);
    expect(r.creator.create.calls[0]?.request.successUrl).toBe(returnUrlOf(ORDER_REF));
    expect(r.attempts.prepare.calls[0]).toMatchObject({ orderRef: ORDER_REF });
  });
});

describe("TC-PAY-AZ-002-301 the guards come in order and no repository or Provider is reached without them (PAY-AZ-001, PAY-AZ-002, PAY-AZ-004, PAY-AZ-005, SEC-API-004, SEC-API-005, SPEC-110 §24, §29 Auth)", () => {
  it("TC-PAY-AZ-002-301 no token and a bad token are 401; an unverified Email is 403 EMAIL_VERIFICATION_REQUIRED; no Business Profile is 403 AUTHORIZATION_DENIED; the owner read, prepare and the Provider are never reached", async () => {
    const cases: [
      string,
      () => Promise<Awaited<ReturnType<typeof checkoutRig>>>,
      Record<string, string | undefined>,
      number,
      string | undefined,
    ][] = [
      ["no token", () => checkoutRig(), { Authorization: undefined }, 401, undefined],
      ["bad token", () => checkoutRig(), { Authorization: "Bearer e30.e30.YmFk" }, 401, undefined],
      [
        "unverified",
        () => checkoutRig({ principal: () => principalRow("unverified") }),
        {},
        403,
        "EMAIL_VERIFICATION_REQUIRED",
      ],
      [
        "no profile",
        () => checkoutRig({ principal: () => principalRow("no_profile") }),
        {},
        403,
        "AUTHORIZATION_DENIED",
      ],
    ];
    for (const [name, build, headers, status, code] of cases) {
      const r = await build();
      const res = await r.post(ORDER_REF, headers);
      expect(res.status, name).toBe(status);
      if (code) expect((await errorOf(res)).code, name).toBe(code);
      expect(r.ownerStore.calls, name).toHaveLength(0);
      expect(r.attempts.prepare.calls, name).toHaveLength(0);
      expect(r.creator.create.calls, name).toHaveLength(0);
      expect(r.lookup.lookups.calls, name).toHaveLength(0);
    }
  });

  it("TC-PAY-AZ-002-301 the Origin of a state-changing request is checked first: no Origin, a foreign Origin and a cross-site request are 403 AUTHORIZATION_DENIED; the Principal source, the owner read and every port are untouched", async () => {
    for (const extra of [
      { Origin: undefined },
      { Origin: EVIL },
      { Origin: WEB, "Sec-Fetch-Site": "cross-site" },
    ]) {
      const r = await checkoutRig();
      const res = await r.post(ORDER_REF, extra);
      expect(res.status, JSON.stringify(extra)).toBe(403);
      expect((await errorOf(res)).code).toBe("AUTHORIZATION_DENIED");
      expect(r.principalReads()).toBe(0);
      expect(r.ownerStore.calls).toHaveLength(0);
      expect(r.attempts.prepare.calls).toHaveLength(0);
      expect(r.creator.create.calls).toHaveLength(0);
    }
  });

  it("TC-PAY-AZ-002-301 the Order is looked up by the verified Principal's Profile only, never by a Profile, owner or customer a client names in the query, a header or the body", async () => {
    const r = await checkoutRig();
    const res = await r.post(
      ORDER_REF,
      { "X-Profile-Ref": "00000000-0000-4000-8000-0000000000a4", "X-Customer": "1" },
      {},
      "?profile_ref=00000000-0000-4000-8000-0000000000a4&customer_profile_id=1",
    );
    expect(res.status).toBe(200);
    expect(r.ownerStore.calls).toEqual([{ profileRef: PROFILE_REF, orderRef: ORDER_REF }]);
    expect(r.attempts.prepare.calls[0]?.principalProfileRef).toBe(PROFILE_REF);
  });
});
