// PR-L1-2d-2 C1 (TC-API-004-308, G5): security properties of API-PUR-CART-001 (SPEC-110 API-PUR-CART-001, §28, §53-§56,
// SEC-API-012 / 013 / 020 / 023, SEC-ERR-001..003, OBS-COR-005, TST-API-002, PAY-ORD-003 / 005) on createApp with recording
// doubles (no database): client authority is refused, the owner is the verified Principal, the only details of an error are
// the item_failures of a 409 STATE_CONFLICT, and no secret or internal value reaches a response or a log line. Written
// before the route exists, so each case fails until PR-L1-2d-2 C4. Synthetic values only; the markers below must never
// reach a response or a log line. The DB-side proof (nothing is written for a refused body) is TC-API-004-001 / 310; here a
// refusal means the pre-check, the Stage 3 counter, the repository and the port were not reached.
import { describe, expect, it } from "vitest";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import {
  bearer,
  CART_PATH,
  cartRejected,
  ENTRY_REF,
  errorOf,
  GOODS_REF,
  KEY,
  ORDER_REF,
  PROFILE_REF,
  principalFor,
  principalRow,
  purchaseStartRig,
  SUBJECT,
  SYNTHETIC_CHECKOUT_URL,
  WEB,
} from "../harness/api/purchase-start-rig.ts";
import { hex } from "../harness/db/entry-purchase-fixtures.ts";

const ITEMS = [
  { kind: "ENTRY", offering_ref: ENTRY_REF, quantity: 2 },
  { kind: "GOODS", goods_ref: GOODS_REF, quantity: 1 },
];
const BODY = { items: ITEMS };
const OTHER = "00000000-0000-4000-8000-0000000000a2";
/** An internal bigint Business Profile ID no log or response field would carry by chance. */
const INTERNAL_ID = "424242424242";
const TOKEN = "e30.e30.c2ln";
/** Whether `text` holds `marker`; a SQLSTATE is matched as a whole token so a random UUID or duration cannot hit it. */
const has = (text: string, marker: string): boolean =>
  /^[0-9]+$/.test(marker)
    ? new RegExp(`(?<![0-9A-Za-z.])${marker}(?![0-9A-Za-z])`).test(text)
    : text.includes(marker);

describe("TC-API-004-308 client authority is refused and the owner is the verified Principal (SPEC-110 §53 / §54, SEC-API-012 / 013, PAY-ORD-003 / 005)", () => {
  it("TC-API-004-308 another Profile's reference, a price, a currency, a Purpose, a payment result or an Order reference in the body or in an Item is 400 VALIDATION_FAILED with details null; nothing past the guard is reached", async () => {
    for (const field of [
      "profile_ref",
      "customer_profile_id",
      "auth_subject",
      "owner",
      "unit_price",
      "unit_amount",
      "currency",
      "total",
      "purpose",
      "payment_status",
      "order_ref",
      "checkout",
    ]) {
      for (const [where, body] of [
        ["top", { ...BODY, [field]: OTHER }],
        ["item", { items: [{ ...ITEMS[0], [field]: OTHER }, ITEMS[1]] }],
        ["goods item", { items: [ITEMS[0], { ...ITEMS[1], [field]: OTHER }] }],
      ] as const) {
        const r = purchaseStartRig();
        const res = await r.postCart(body);
        const label = `${where} ${field}`;
        expect(res.status, label).toBe(400);
        const error = await errorOf(res);
        expect(error.code, label).toBe("VALIDATION_FAILED");
        expect(error.details, label).toBeNull();
        expect(r.eligibility.calls, label).toEqual([]);
        expect(r.resourceCalls(), label).toEqual([]);
        expect(r.cartStore.calls, label).toEqual([]);
        expect(r.checkout.calls, label).toEqual([]);
      }
    }
  });

  it("TC-API-004-308 a body that tries to pollute the object (__proto__, constructor) or nests an owner is 400 and nothing is reached", async () => {
    const item = `{"kind":"ENTRY","offering_ref":"${ENTRY_REF}","quantity":2}`;
    const raw = [
      `{"__proto__":{"profile_ref":"${OTHER}"},"items":[${item}]}`,
      `{"constructor":{"prototype":{}},"items":[${item}]}`,
      `{"items":[${item}],"owner":{"profile_ref":"${OTHER}"}}`,
      `{"items":[{"__proto__":{"owner":"${OTHER}"},"kind":"ENTRY","offering_ref":"${ENTRY_REF}","quantity":2}]}`,
    ];
    for (const text of raw) {
      const r = purchaseStartRig();
      const res = await r.postCartRaw(text);
      expect(res.status, text).toBe(400);
      expect(r.cartStore.calls, text).toEqual([]);
      expect(r.checkout.calls, text).toEqual([]);
    }
  });

  it("TC-API-004-308 the repository gets the verified Profile and the pre-check the verified subject only, whatever the headers and the query say", async () => {
    const r = purchaseStartRig();
    const res = await r.postCart(
      BODY,
      { "X-Auth-Subject": OTHER, "X-Profile-Ref": OTHER, "X-Forwarded-User": OTHER },
      `?auth_subject=${OTHER}&profile_ref=${OTHER}`,
    );
    expect(res.status).toBe(201);
    expect(r.cartStore.calls.map((call) => call.principalProfileRef)).toEqual([PROFILE_REF]);
    expect(r.eligibility.calls.map((call) => call.authSubject)).toEqual([SUBJECT]);
    expect(r.checkout.calls.map((call) => call.principalProfileRef)).toEqual([PROFILE_REF]);
  });

  it("TC-API-004-308 a Staff or Administrator Principal buys as itself, never as another Profile (AR-ROLE-011)", async () => {
    const r = purchaseStartRig({ principal: () => principalRow("admin") });
    expect((await r.postCart(BODY)).status).toBe(201);
    expect(r.cartStore.calls.map((call) => call.principalProfileRef)).toEqual([PROFILE_REF]);
  });

  it("TC-API-004-308 the X-Request-Id header is for correlation only: another value gives the same key digest, request digest and cause key, so the request is the same one (API-IDM-005)", async () => {
    const r = purchaseStartRig();
    expect(
      (await r.postCart(BODY, { "X-Request-Id": "00000000-0000-4000-8000-0000000000e1" })).status,
    ).toBe(201);
    r.trs.store.advance(11_000);
    expect(
      (await r.postCart(BODY, { "X-Request-Id": "00000000-0000-4000-8000-0000000000e2" })).status,
    ).toBe(201);
    expect(r.cartStore.calls).toHaveLength(2);
    expect(r.cartStore.calls[1]).toEqual(r.cartStore.calls[0]);
  });
});

describe("TC-API-004-308 nothing secret or internal reaches a response or a log line (SPEC-110 §55 / §56, SEC-API-020 / 023, SEC-ERR-001..003, OBS-COR-005)", () => {
  /** Everything an observer outside the process can see of one run: the responses' text and the log lines. */
  const FORBIDDEN = (): [what: string, marker: string][] => [
    ["the raw Idempotency-Key", KEY],
    ["the key digest", hex(keyDigest(KEY))],
    ["the request digest", hex(requestDigest({ params: {}, query: {}, body: BODY }))],
    ["the Bearer token", TOKEN],
    ["the Auth Subject", SUBJECT],
    ["the internal Profile ID", INTERNAL_ID],
    ["the SQLSTATE 23505", "23505"],
    ["the SQLSTATE 57014", "57014"],
    ["the thrown message", "synthetic-private-failure"],
    ["the mixed currency message", "one currency"],
    ["the Checkout URL's path", "synthetic-session"],
    ["the Checkout URL's fragment", "synthetic-fragment"],
  ];
  const principal = () => principalFor(SUBJECT, PROFILE_REF, INTERNAL_ID);

  type Run = [
    label: string,
    run: () => Promise<{ r: ReturnType<typeof purchaseStartRig>; res: Response }>,
  ];
  const RUNS: Run[] = [
    [
      "201",
      async () => {
        const r = purchaseStartRig({ principal });
        return { r, res: await r.postCart(BODY) };
      },
    ],
    [
      "400 invalid key",
      async () => {
        const r = purchaseStartRig({ principal });
        return { r, res: await r.postCart(BODY, { "Idempotency-Key": "short" }) };
      },
    ],
    [
      "400 invalid body",
      async () => {
        const r = purchaseStartRig({ principal });
        return { r, res: await r.postCart({ ...BODY, profile_ref: OTHER }) };
      },
    ],
    [
      "409 reused",
      async () => {
        const r = purchaseStartRig({ principal });
        r.cartStore.respond({ status: "reused" });
        return { r, res: await r.postCart(BODY) };
      },
    ],
    [
      "409 item failures",
      async () => {
        const r = purchaseStartRig({ principal });
        r.cartStore.respond(
          cartRejected(
            { kind: "ENTRY", targetRef: ENTRY_REF, reasons: ["SOLD_OUT"] },
            { kind: "GOODS", targetRef: GOODS_REF, reasons: ["SALES_STOPPED"] },
          ),
        );
        return { r, res: await r.postCart(BODY) };
      },
    ],
    [
      "424 checkout",
      async () => {
        const r = purchaseStartRig({ principal });
        r.checkout.queue({ kind: "failed", code: "STRIPE_TEMPORARY_FAILURE" });
        return { r, res: await r.postCart(BODY) };
      },
    ],
    [
      "503 pre-check timeout",
      async () => {
        const r = purchaseStartRig({ principal });
        r.eligibility.inject("PURCHASE.STATEMENT_TIMEOUT");
        return { r, res: await r.postCart(BODY) };
      },
    ],
    [
      "503 commit unknown",
      async () => {
        const r = purchaseStartRig({ principal });
        r.cartStore.respond({ status: "commit_unknown" });
        return { r, res: await r.postCart(BODY) };
      },
    ],
    [
      "500 unique violation",
      async () => {
        const r = purchaseStartRig({ principal });
        r.cartStore.throws(
          Object.assign(new Error("synthetic-private-failure 23505 key"), { code: "23505" }),
        );
        return { r, res: await r.postCart(BODY) };
      },
    ],
    [
      "500 mixed currency",
      async () => {
        const r = purchaseStartRig({ principal });
        r.cartStore.throws(new Error("An Order has one currency"));
        return { r, res: await r.postCart(BODY) };
      },
    ],
    [
      "500 port throw with a URL in the message",
      async () => {
        const r = purchaseStartRig({ principal });
        r.checkout.queue({
          kind: "throw",
          error: new Error(`synthetic-private-failure ${SYNTHETIC_CHECKOUT_URL}`),
        });
        return { r, res: await r.postCart(BODY) };
      },
    ],
  ];

  it("TC-API-004-308 no response and no log line of any outcome carries the raw key, a digest, the token, the subject, an internal ID, a SQLSTATE, a thrown message, the mixed currency message, or the Checkout URL", async () => {
    for (const [label, run] of RUNS) {
      const { r, res } = await run();
      // The label starts with the status the run must produce: a 404 of an unmounted route proves nothing.
      expect(res.status, label).toBe(Number.parseInt(label, 10));
      const responseText = await res.text();
      const logText = r.lines.join("\n");
      for (const [what, marker] of FORBIDDEN()) {
        // The Checkout URL is the one thing the success response carries; it is in no error and in no log.
        const allowedInResponse = label === "201" && what.startsWith("the Checkout URL");
        if (!allowedInResponse)
          expect(has(responseText, marker), `${label}: response has ${what}`).toBe(false);
        expect(has(logText, marker), `${label}: log has ${what}`).toBe(false);
      }
    }
  });

  it("TC-API-004-308 the Checkout URL is in the data of the success response and nowhere in the log; the Order reference is the target of payment.order.purchase_started only (SPEC-110 §29, §56, OBS-PAY-007)", async () => {
    const r = purchaseStartRig({ principal });
    const res = await r.postCart(BODY);
    expect(res.status).toBe(201);
    expect(await res.text()).toContain("synthetic-session");
    expect(r.lines.join("\n")).not.toContain("checkout.example.com");
    const withOrder = r.records.filter((record) => JSON.stringify(record).includes(ORDER_REF));
    expect(withOrder.map((record) => [record.event_name, record.target_ref])).toEqual([
      ["payment.order.purchase_started", ORDER_REF],
    ]);
  });

  it("TC-API-004-308 every error of the Operation has retryable as a boolean, a request_id equal to X-Request-Id, and only the envelope's keys; details is null except for the item_failures of a 409 STATE_CONFLICT", async () => {
    for (const [label, run] of RUNS) {
      if (label === "201") continue;
      const { res } = await run();
      expect(res.status, label).toBe(Number.parseInt(label, 10));
      const body = (await res.json()) as {
        error: { code: string; retryable: boolean; details: unknown; request_id?: string };
      } & Record<string, unknown>;
      expect(Object.keys(body), label).toEqual(["error"]);
      expect(typeof body.error.retryable, label).toBe("boolean");
      // SPEC-110 §16: the envelope has exactly these keys (no extra field passes).
      expect(Object.keys(body.error).sort(), label).toEqual([
        "code",
        "details",
        "message",
        "request_id",
        "retryable",
      ]);
      expect(res.headers.get("X-Request-Id"), label).toMatch(/^[0-9a-f-]{36}$/);
      expect(body.error.request_id, label).toBe(res.headers.get("X-Request-Id"));
      if (label === "409 item failures") {
        expect(body.error.code, label).toBe("STATE_CONFLICT");
        expect(Object.keys(body.error.details as object), label).toEqual(["item_failures"]);
        for (const failure of (body.error.details as { item_failures: object[] }).item_failures)
          expect(Object.keys(failure).sort(), label).toEqual(["kind", "reasons", "target_ref"]);
      } else {
        expect(body.error.details, label).toBeNull();
      }
    }
  });

  it("TC-API-004-308 the item_failures are in the response only: the log lines of a rejected Cart carry no Item reference, quantity or reason (SEC-API-020, OBS-COR-005)", async () => {
    const r = purchaseStartRig({ principal });
    r.cartStore.respond(
      cartRejected({ kind: "ENTRY", targetRef: ENTRY_REF, reasons: ["SOLD_OUT"] }),
    );
    const res = await r.postCart(BODY);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(ENTRY_REF);
    const logText = r.lines.join("\n");
    for (const marker of [ENTRY_REF, GOODS_REF, "item_failures", "SOLD_OUT"])
      expect(logText, marker).not.toContain(marker);
  });

  it("TC-API-004-308 a refused request (invalid body) leaves the completion log without any Item reference, the quantity or any body-derived field", async () => {
    const r = purchaseStartRig({ principal });
    const res = await r.postCart({
      items: [{ kind: "ENTRY", offering_ref: ENTRY_REF, quantity: 1234567 }],
      profile_ref: OTHER,
    });
    expect(res.status).toBe(400);
    const logText = r.lines.join("\n");
    for (const marker of [ENTRY_REF, "1234567", OTHER])
      expect(logText, marker).not.toContain(marker);
  });

  it("TC-API-004-308 Authorization and Origin are checked before the body: a request with a foreign body but no token is 401 and a request with a foreign Origin is 403, neither reaches the doubles", async () => {
    const noToken = purchaseStartRig();
    const unauthenticated = await noToken.send(CART_PATH, {
      method: "POST",
      headers: { Origin: WEB, "Content-Type": "application/json", "Idempotency-Key": KEY },
      body: JSON.stringify({ ...BODY, profile_ref: OTHER }),
    });
    expect(unauthenticated.status).toBe(401);
    const foreign = purchaseStartRig();
    const denied = await foreign.send(CART_PATH, {
      method: "POST",
      headers: {
        ...bearer,
        Origin: "https://evil.example.com",
        "Content-Type": "application/json",
        "Idempotency-Key": KEY,
      },
      body: JSON.stringify(BODY),
    });
    expect(denied.status).toBe(403);
    for (const r of [noToken, foreign]) {
      expect(r.eligibility.calls).toEqual([]);
      expect(r.cartStore.calls).toEqual([]);
      expect(r.entryStore.calls).toEqual([]);
      expect(r.checkout.calls).toEqual([]);
    }
  });
});
