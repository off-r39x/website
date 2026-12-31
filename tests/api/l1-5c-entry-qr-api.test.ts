import { assertRouteRegistry } from "@off-r39x/security";
import { describe, expect, it } from "vitest";
import { classifyRequest, LOGGED_ROUTE_TEMPLATES, ROUTES } from "../../apps/api/src/api/routes.ts";
import { EVENT_NAMES } from "../../packages/observability/src/index.ts";
import { RateLimitStoreError } from "../../packages/security/src/index.ts";
import {
  BROKEN_ROWS,
  bearer,
  CASE_REF,
  createRecordingQrStore,
  fakeTicket,
  keyringV1,
  MISSING_TICKET_REF,
  OTHER_PROFILE_REF,
  OTHER_TICKET_ID,
  OTHER_TICKET_REF,
  PROFILE_REF,
  payloadFrom,
  payloadOf,
  principalRow,
  type QrRigOptions,
  qrPath,
  qrRig,
  REASON,
  refusal,
  sealedToken,
  TERMINAL_STATES,
  TICKET_REF,
  type TokenRowLike,
  withoutMeta,
} from "../harness/api/owner-ticket-qr.ts";
import { expectSameQr, syntheticQrKeyring } from "../harness/qr.ts";

// PR-L1-5c (TC-API-003-224..226, TC-API-RLC-001-202, TC-SEC-WEB-009-003, TC-OBS-TQR-001-001, TC-OBS-SEC-010-012,
// TC-OBS-REC-005-004, TC-OBS-REC-007-003; G4): the HTTP contract of API-TKT-003 (GET
// /api/v1/self/entry-tickets/{ticket_ref}/qr) on createApp with a stub Principal source, a recording OwnerTicketQrStore,
// a synthetic QR keyring and the in-memory rate limit. SPEC-110 §17, §21, §24, §24.1, §33 (UCR-110-035), §50, §51,
// SEC-WEB-009, SPEC-160 §22.1, §22.2, §26. No database: tests/db proves the SQL. Written before the route exists.
// Synthetic data only; no failure message prints a payload (TST-DAT-010, TST-TQR-001).

const CACHE = "no-store, private, max-age=0";
const TEMPLATE = "/api/v1/self/entry-tickets/:ticket_ref/qr";

type Rig = ReturnType<typeof qrRig>;
const rigWith = (
  ticket: Parameters<typeof fakeTicket>[0] = {},
  options: Omit<QrRigOptions, "store"> = {},
) => qrRig({ ...options, store: createRecordingQrStore([fakeTicket(ticket)]) });
/** A Ticket whose Active Token has a lookup digest that does not match. */
const brokenRig = (options: Omit<QrRigOptions, "store"> = {}) =>
  rigWith(
    { token: { ...sealedToken(keyringV1()).row, lookupDigest: new Uint8Array(32) } },
    options,
  );
const disallowedRig = (options: Omit<QrRigOptions, "store"> = {}) =>
  rigWith({ token: sealedToken(syntheticQrKeyring({ current: 2 })).row }, options);

const expectHeaders = (res: Response, label: string) => {
  expect(res.headers.get("Cache-Control"), label).toBe(CACHE);
  expect(res.headers.get("Pragma"), label).toBe("no-cache");
};
const stageThreeCalls = (r: Rig) =>
  r.trs.store.calls.filter((call) =>
    call.rules.some((rule) => rule.key.includes(":qr_display.ticket:")),
  ).length;
const ticketLimit = (limit: number) => ({
  qr_display: {
    burst_limit: 6,
    sustained_limit: 30,
    additional: { "qr_display.ticket": { limit, window_seconds: 60 } },
  },
});

describe("TC-API-003-224 the display (SPEC-110 §33, TQR-TOK-010, TQR-TOK-014)", () => {
  it("TC-API-003-224 the first GET issues one Token and answers { ticket_ref, qr_payload, state } only; the next GET answers the same payload without an issue", async () => {
    const r = qrRig();
    const first = await r.qr();
    expectHeaders(first, "first");
    const payload = await payloadFrom(first);
    expectSameQr(payload, payloadOf(r.keyring, r.store.ticket().token as TokenRowLike));
    expectSameQr(await payloadFrom(await r.qr()), payload);
    expect(r.store.sequence).toEqual(["find", "read", "provision", "find", "read"]);
    expect(r.store.issued).toHaveLength(1);
    for (const input of r.store.inputs)
      expect(input).toEqual({ profileRef: PROFILE_REF, ticketRef: TICKET_REF });
  });

  it("TC-API-003-224 an unknown query, an Idempotency-Key, a profile header, an upper-case reference and HEAD change nothing (§52, DEV-API-005)", async () => {
    const r = qrRig();
    const payload = await payloadFrom(await r.qr());
    const noisy = await r.qr(
      TICKET_REF.toUpperCase(),
      `?owner_profile_ref=${OTHER_PROFILE_REF}&state=USED&rotate=1&foo=1&foo=2`,
      { ...bearer, "Idempotency-Key": "x", "X-Profile-Ref": OTHER_PROFILE_REF },
    );
    expectSameQr(await payloadFrom(noisy), payload);
    const head = await r.send(qrPath(TICKET_REF), { method: "HEAD", headers: bearer });
    expect(head.status).toBe(200);
    expectHeaders(head, "HEAD");
    expect(await head.text()).toBe("");
    expectSameQr(await payloadFrom(await r.qr()), payload);
    expect(r.store.issued).toHaveLength(1);
    for (const input of r.store.inputs)
      expect(input).toEqual({ profileRef: PROFILE_REF, ticketRef: TICKET_REF });
  });

  it("TC-API-003-224 a HEAD as the first request issues the one Token too, without a body; the GET after it answers that Token (SEC-API-021)", async () => {
    const r = qrRig();
    const head = await r.send(qrPath(TICKET_REF), { method: "HEAD", headers: bearer });
    expect([head.status, await head.text()]).toEqual([200, ""]);
    const token = r.store.ticket().token as TokenRowLike;
    expectSameQr(await payloadFrom(await r.qr()), payloadOf(r.keyring, token));
    expect(r.store.issued).toHaveLength(1);
  });

  it("TC-API-003-224 two Tickets get two payloads", async () => {
    const r = qrRig({
      store: createRecordingQrStore([
        fakeTicket(),
        fakeTicket({ ticketRef: OTHER_TICKET_REF, ticketInternalId: OTHER_TICKET_ID }),
      ]),
    });
    const a = await payloadFrom(await r.qr());
    const b = await payloadFrom(await r.qr(OTHER_TICKET_REF), OTHER_TICKET_REF);
    expect(a === b).toBe(false);
  });

  it.each([
    [
      "a random source that throws",
      () => {
        throw new Error("synthetic random failure");
      },
    ],
    ["a short random source", () => new Uint8Array(3)],
  ])(
    "TC-API-003-224 %s is 503 TEMPORARY_UNAVAILABLE retryable and nothing is stored (TQR-TOK-011)",
    async (_label, random) => {
      const r = qrRig({ random });
      expect(await refusal(await r.qr())).toEqual({
        status: 503,
        code: "TEMPORARY_UNAVAILABLE",
        retryable: true,
        details: null,
      });
      expect(r.store.ticket().token).toBeNull();
    },
  );

  it.each([
    ...TERMINAL_STATES.map((state) => [state, { state }, "STATE_CONFLICT"] as const),
    ["VALID with a Check-in", { checkedIn: true }, "CONSISTENCY_REVIEW_REQUIRED"] as const,
  ])(
    "TC-API-003-224 a %s Ticket is 409 with details null and no issue, with and without an Active Token",
    async (_label, ticket, code) => {
      for (const token of [sealedToken(keyringV1()).row, null]) {
        const r = rigWith({ ...ticket, token });
        expect(await refusal(await r.qr())).toEqual({
          status: 409,
          code,
          retryable: false,
          details: null,
        });
        expect(r.store.sequence).toEqual(["find", "read"]);
        expect(r.store.cases).toEqual([]);
      }
    },
  );

  it.each(BROKEN_ROWS)(
    "TC-API-003-224 %s: 409 CONSISTENCY_REVIEW_REQUIRED with details null, one Case, no new Token",
    async (_label, _condition, breakRow) => {
      const row = breakRow(keyringV1(), sealedToken(keyringV1()).row);
      const r = rigWith({ token: row });
      expect(await refusal(await r.qr())).toEqual({
        status: 409,
        code: "CONSISTENCY_REVIEW_REQUIRED",
        retryable: false,
        details: null,
      });
      expect((await refusal(await r.qr())).status).toBe(409);
      expect(r.store.cases).toHaveLength(1);
      expect(r.store.issued).toEqual([]);
      expect(r.store.ticket().token).toEqual(row);
    },
  );

  it("TC-API-003-224 a key version that is not allowed is 503 TEMPORARY_UNAVAILABLE retryable, without a Case", async () => {
    const r = disallowedRig();
    expect(await refusal(await r.qr())).toEqual({
      status: 503,
      code: "TEMPORARY_UNAVAILABLE",
      retryable: true,
      details: null,
    });
    expect(r.store.sequence).toEqual(["find", "read"]);
  });
});

describe("TC-API-003-225 the order of the judgements (SPEC-110 §24, §24.1, §33)", () => {
  it("TC-API-003-225 a missing dependency is 503 before the token is looked at; the detail path still works", async () => {
    const r = qrRig({ omitQr: true });
    for (const res of [
      await r.send(qrPath(TICKET_REF)),
      await r.send(qrPath("not-a-uuid"), { headers: bearer }),
      await r.qr(),
    ]) {
      expectHeaders(res, "503");
      expect(await refusal(res)).toMatchObject({ status: 503, code: "TEMPORARY_UNAVAILABLE" });
    }
    expect(r.principalReads()).toBe(0);
    expect(r.store.sequence).toEqual([]);
    const detail = await r.send(`/api/v1/self/entry-tickets/${TICKET_REF}`, { headers: bearer });
    expect(detail.status).toBe(200);
  });

  it("TC-API-003-225 401 comes before 403, 400 and the store", async () => {
    const r = qrRig({ principal: () => principalRow("unverified") });
    for (const res of [
      await r.send(qrPath("not-a-uuid")),
      await r.send(qrPath("not-a-uuid"), { headers: { Authorization: "Bearer e30.e30.YmFk" } }),
    ])
      expect(await refusal(res)).toMatchObject({ status: 401, code: "AUTHENTICATION_REQUIRED" });
    expect(r.principalReads()).toBe(0);
    expect(r.store.sequence).toEqual([]);
  });

  it.each([
    ["unverified", "EMAIL_VERIFICATION_REQUIRED"],
    ["no_profile", "AUTHORIZATION_DENIED"],
  ] as const)("TC-API-003-225 403 (%s: %s) comes before 400 and the store", async (kind, code) => {
    const r = qrRig({ principal: () => principalRow(kind) });
    for (const ticketRef of ["not-a-uuid", TICKET_REF])
      expect(await refusal(await r.qr(ticketRef))).toMatchObject({ status: 403, code });
    expect(r.store.sequence).toEqual([]);
  });

  it("TC-API-003-225 a ticket_ref that is not a canonical UUID is 400 and nothing is read", async () => {
    for (const value of [
      "not-a-uuid",
      `%20${TICKET_REF}`,
      `${TICKET_REF}0`,
      TICKET_REF.replaceAll("-", ""),
      "00000000-0000-0000-0000-000000000000",
    ]) {
      const r = qrRig();
      expect(await refusal(await r.qr(value)), value).toMatchObject({
        status: 400,
        code: "VALIDATION_FAILED",
      });
      expect(r.store.sequence, value).toEqual([]);
      expect(stageThreeCalls(r), value).toBe(0);
    }
  });

  it("TC-API-003-225 404 is decided by the owner lookup before Stage 3 and before the Token is read", async () => {
    const r = rigWith({ state: "USED" });
    expect(await refusal(await r.qr(MISSING_TICKET_REF))).toMatchObject({
      status: 404,
      code: "RESOURCE_NOT_FOUND",
    });
    expect(r.store.sequence).toEqual(["find"]);
    expect(stageThreeCalls(r)).toBe(0);
  });

  it("TC-API-003-225 429 comes before 409: an exhausted Ticket limit hides the State and reads no more than the lookup", async () => {
    const r = rigWith({}, { overrides: ticketLimit(1) });
    await payloadFrom(await r.qr());
    r.store.ticket().state = "USED";
    const before = r.store.sequence.length;
    expect(await refusal(await r.qr())).toMatchObject({ status: 429, code: "RATE_LIMIT_EXCEEDED" });
    expect(r.store.sequence.slice(before)).toEqual(["find"]);
  });

  it("TC-API-003-225 the State, the Check-in and the owner are read again after Stage 3", async () => {
    for (const [change, status, code] of [
      [{ state: "CANCELED" as const }, 409, "STATE_CONFLICT"],
      [{ checkedIn: true }, 409, "CONSISTENCY_REVIEW_REQUIRED"],
      [{ confirmed: false }, 404, "RESOURCE_NOT_FOUND"],
    ] as const) {
      const r = rigWith({ token: sealedToken(keyringV1()).row });
      r.store.before("read", () => Object.assign(r.store.ticket(), change));
      expect(await refusal(await r.qr())).toMatchObject({ status, code });
      expect(stageThreeCalls(r)).toBe(1);
    }
  });

  it("TC-API-003-225 the lookup: unavailable is 503 DATABASE_TEMPORARY_FAILURE, SQLSTATE 57014 is 503, another throw is 500; Stage 3 is not consumed", async () => {
    for (const [label, arrange, status, code] of [
      [
        "unavailable",
        (r: Rig) => r.store.queue("find", { kind: "unavailable" }),
        503,
        "DATABASE_TEMPORARY_FAILURE",
      ],
      [
        "57014",
        (r: Rig) =>
          r.store.throws("find", Object.assign(new Error("synthetic"), { code: "57014" })),
        503,
        "DATABASE_TEMPORARY_FAILURE",
      ],
      ["throw", (r: Rig) => r.store.throws("find", new Error("synthetic")), 500, "INTERNAL_ERROR"],
    ] as const) {
      const r = qrRig();
      arrange(r);
      expect(await refusal(await r.qr()), label).toMatchObject({ status, code });
      expect(stageThreeCalls(r), label).toBe(0);
      expect(r.store.sequence, label).toEqual(["find"]);
    }
  });

  it("TC-API-003-225 a Stage 3 store failure is 503 and the Token is not read or issued", async () => {
    const r = qrRig();
    const evaluate = r.trs.store.evaluate.bind(r.trs.store);
    r.trs.store.evaluate = async (mode, rules, id) => {
      if (rules.some((rule) => rule.key.includes(":qr_display.ticket:")))
        throw new RateLimitStoreError("error");
      return evaluate(mode, rules, id);
    };
    expect(await refusal(await r.qr())).toMatchObject({
      status: 503,
      code: "TEMPORARY_UNAVAILABLE",
    });
    expect(r.store.sequence).toEqual(["find"]);
  });

  it("TC-API-003-225 INVALID_ARGUMENT from the crypto is 500 INTERNAL_ERROR with no Case", async () => {
    const r = rigWith({
      token: { ...sealedToken(keyringV1()).row, protectionKeyVersion: 0 },
    });
    expect(await refusal(await r.qr())).toMatchObject({ status: 500, code: "INTERNAL_ERROR" });
    expect(r.store.cases).toEqual([]);
  });

  it("TC-API-003-225 POST, PUT, PATCH and DELETE are 405 with Allow: GET, HEAD and reach no store", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = qrRig();
      const res = await r.send(qrPath(TICKET_REF), { method, headers: bearer });
      expect(res.headers.get("Allow"), method).toBe("GET, HEAD");
      expect(await refusal(res), method).toMatchObject({ status: 405 });
      expect(r.store.sequence, method).toEqual([]);
    }
  });
});

describe("TC-API-003-226 one 404 for every Ticket that is not the caller's to show (AR-OWN-007, TQR-DSP-004, BR-TKT-007)", () => {
  it("TC-API-003-226 missing, another Profile's, an unconfirmed Order and gone at the second read are equal but for the request id", async () => {
    const token = sealedToken(keyringV1()).row;
    const gone = rigWith({ token });
    gone.store.before("read", () => {
      gone.store.ticket().confirmed = false;
    });
    const responses = [
      await rigWith({ token }).qr(MISSING_TICKET_REF),
      await rigWith({ token, ownerProfileRef: OTHER_PROFILE_REF, state: "USED" }).qr(),
      await rigWith({ token, confirmed: false, checkedIn: true }).qr(),
      await gone.qr(),
    ];
    const bodies: string[] = [];
    for (const res of responses) {
      expect(res.status).toBe(404);
      expectHeaders(res, "404");
      bodies.push(JSON.stringify(await withoutMeta(res)));
    }
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).toContain("RESOURCE_NOT_FOUND");
    expect(bodies[0]).not.toMatch(/VALID|USED|ticket_ref|qr_payload/);
  });
});

describe("TC-API-RLC-001-202 the registry and the limits of API-TKT-003 (API-RLC-001, API-RLC-007, DEV-RLM-005, SEC-ABU-029)", () => {
  it("TC-API-RLC-001-202 ROUTES holds the path once, GET, class qr_display, with the ticket_ref resource reference", () => {
    expect(ROUTES.filter((route) => route.path === TEMPLATE)).toEqual([
      {
        method: "GET",
        path: TEMPLATE,
        operationId: "API-TKT-003",
        rateLimitClass: "qr_display",
        resourceReferences: ["ticket_ref"],
      },
    ]);
    expect(ROUTES.filter((route) => route.operationId === "API-TKT-003")).toHaveLength(1);
    expect(LOGGED_ROUTE_TEMPLATES).toContain(TEMPLATE);
    expect(() => assertRouteRegistry(ROUTES)).not.toThrow();
    for (const method of ["GET", "HEAD"])
      expect(classifyRequest(method, qrPath(TICKET_REF)), method).toEqual({
        classId: "qr_display",
        operationId: "API-TKT-003",
      });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"])
      expect(classifyRequest(method, qrPath(TICKET_REF)), method).toBeUndefined();
  });

  it("TC-API-RLC-001-202 the Ticket limit answers 429 with Retry-After, per Ticket, and an upper-case reference shares the counter", async () => {
    const r = qrRig({
      overrides: ticketLimit(2),
      store: createRecordingQrStore([
        fakeTicket(),
        fakeTicket({ ticketRef: OTHER_TICKET_REF, ticketInternalId: OTHER_TICKET_ID }),
      ]),
    });
    await payloadFrom(await r.qr());
    await payloadFrom(await r.qr(TICKET_REF.toUpperCase()));
    const before = r.store.sequence.length;
    const limited = await r.qr();
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expectHeaders(limited, "429");
    expect(await refusal(limited)).toMatchObject({ status: 429, code: "RATE_LIMIT_EXCEEDED" });
    expect(r.store.sequence.slice(before)).toEqual(["find"]);
    expect(r.events("ratelimit.decision.completed")).toMatchObject([
      { class_id: "qr_display", rule_category: "resource" },
    ]);
    expect((await r.qr(OTHER_TICKET_REF)).status).toBe(200);
  });

  it("TC-API-RLC-001-202 a 404 consumes no Ticket counter, so the owner's limit is untouched by another Profile's requests", async () => {
    const r = rigWith({}, { overrides: ticketLimit(1) });
    r.store.ticket().ownerProfileRef = OTHER_PROFILE_REF;
    for (let i = 0; i < 3; i++) expect((await r.qr()).status).toBe(404);
    expect((await r.qr(MISSING_TICKET_REF)).status).toBe(404);
    expect(stageThreeCalls(r)).toBe(0);
    r.store.ticket().ownerProfileRef = PROFILE_REF;
    r.trs.store.advance(11_000);
    expect((await r.qr()).status).toBe(200);
  });
});

describe("TC-SEC-WEB-009-003 every answer of API-TKT-003 forbids caching (SEC-WEB-009, SEC-AUTH-013)", () => {
  it("TC-SEC-WEB-009-003 200, 400, 401, 403, 404, 409, 429, 500 and 503 carry no-store, private, max-age=0 and Pragma: no-cache", async () => {
    const limited = rigWith({}, { overrides: ticketLimit(1) });
    await limited.qr();
    const dbDown = qrRig();
    dbDown.store.queue("read", { kind: "unavailable" });
    const thrown = qrRig();
    thrown.store.throws("read", new Error("synthetic"));
    const attempts: [string, number, Response][] = [
      ["200", 200, await qrRig().qr()],
      ["400", 400, await qrRig().qr("x")],
      ["401", 401, await qrRig().send(qrPath(TICKET_REF))],
      ["403", 403, await qrRig({ principal: () => principalRow("unverified") }).qr()],
      ["404", 404, await qrRig().qr(MISSING_TICKET_REF)],
      ["409 state", 409, await rigWith({ state: "USED" }).qr()],
      ["409 check-in", 409, await rigWith({ checkedIn: true }).qr()],
      ["409 review", 409, await brokenRig().qr()],
      ["429", 429, await limited.qr()],
      ["500", 500, await thrown.qr()],
      ["503 dependency", 503, await qrRig({ omitQr: true }).qr()],
      ["503 database", 503, await dbDown.qr()],
      ["503 key", 503, await disallowedRig().qr()],
    ];
    for (const [label, status, res] of attempts) {
      expect(res.status, label).toBe(status);
      expectHeaders(res, label);
    }
  });
});

describe("TC-OBS-TQR-001-001 the provisioning and consistency events (SPEC-160 §26, OBS-TQR-001, OBS-TQR-002)", () => {
  const context = (res: Response) => ({
    request_id: res.headers.get("X-Request-Id"),
    operation_id: "API-TKT-003",
    operation_execution_id: expect.any(String),
    actor_type: "AUTHENTICATED_USER",
    actor_ref: PROFILE_REF,
    target_type: "ENTRY_TICKET",
    target_ref: TICKET_REF,
    is_retry: false,
  });

  it("TC-OBS-TQR-001-001 both event names are allowlisted", () => {
    expect(EVENT_NAMES).toContain("qr.provisioning.completed");
    expect(EVENT_NAMES).toContain("ticket.consistency_check.completed");
  });

  it("TC-OBS-TQR-001-001 qr.provisioning.completed is written once, by the request that created the Token", async () => {
    const r = qrRig();
    const res = await r.qr();
    await r.qr();
    expect(r.events("qr.provisioning.completed")).toMatchObject([
      { ...context(res), level: "INFO", result: "SUCCESS", failure_class: "SUCCESS" },
    ]);
  });

  it("TC-OBS-TQR-001-001 the loser and a request that read the Token back after an unknown COMMIT write none", async () => {
    for (const commitUnknown of [false, true]) {
      const r = qrRig();
      if (commitUnknown) r.store.queue("provision", { kind: "commit_unknown" });
      r.store.before("provision", () => {
        r.store.ticket().token = sealedToken(r.keyring).row;
      });
      expect((await r.qr()).status).toBe(200);
      expect(r.attempted).not.toContain("qr.provisioning.completed");
    }
  });

  it("TC-OBS-TQR-001-001 a VALID Ticket with a Check-in writes ticket.consistency_check.completed ERROR once and no fail_closed or lifecycle event", async () => {
    const r = rigWith({ checkedIn: true });
    const res = await r.qr();
    expect(res.status).toBe(409);
    expect(r.events("ticket.consistency_check.completed")).toMatchObject([
      {
        ...context(res),
        level: "ERROR",
        result: "FAILED",
        failure_class: "CONSISTENCY_FAILURE",
        error_code: "CONSISTENCY_REVIEW_REQUIRED",
      },
    ]);
    expect(r.events("security.fail_closed.triggered")).toEqual([]);
    expect(r.events("consistency_review.lifecycle.changed")).toEqual([]);
  });

  it("TC-OBS-TQR-001-001 a logger that throws on either event does not change the answer", async () => {
    const issued = qrRig({ logThrowsFor: "qr.provisioning.completed" });
    await payloadFrom(await issued.qr());
    expect(issued.attempted).toContain("qr.provisioning.completed");
    const checked = rigWith(
      { checkedIn: true },
      { logThrowsFor: "ticket.consistency_check.completed" },
    );
    expect(await refusal(await checked.qr())).toMatchObject({
      status: 409,
      code: "CONSISTENCY_REVIEW_REQUIRED",
    });
    expect(checked.attempted).toContain("ticket.consistency_check.completed");
  });
});

describe("TC-OBS-SEC-010-012 security.fail_closed.triggered for qr_key (OBS-SEC-010, OBS-SEC-011, OBS-TQR-005, REL-TQR-007)", () => {
  const expected = (res: Response, failureClass: string, errorCode: string) => ({
    level: "ERROR",
    result: "FAILED",
    control_category: "qr_key",
    failure_class: failureClass,
    error_code: errorCode,
    operation_id: "API-TKT-003",
    operation_execution_id: expect.any(String),
    request_id: res.headers.get("X-Request-Id"),
    actor_type: "AUTHENTICATED_USER",
    actor_ref: PROFILE_REF,
    is_retry: false,
  });
  const failClosed = (r: Rig) => r.events("security.fail_closed.triggered");

  it.each(BROKEN_ROWS)(
    "TC-OBS-SEC-010-012 %s: one event, CONSISTENCY_FAILURE",
    async (_label, _condition, breakRow) => {
      const r = rigWith({ token: breakRow(keyringV1(), sealedToken(keyringV1()).row) });
      const res = await r.qr();
      expect(failClosed(r)).toMatchObject([
        expected(res, "CONSISTENCY_FAILURE", "CONSISTENCY_REVIEW_REQUIRED"),
      ]);
    },
  );

  it("TC-OBS-SEC-010-012 a key version that is not allowed: one event, SECURITY_FAILURE", async () => {
    const r = disallowedRig();
    const res = await r.qr();
    expect(failClosed(r)).toMatchObject([
      expected(res, "SECURITY_FAILURE", "TEMPORARY_UNAVAILABLE"),
    ]);
  });

  it.each(["unavailable", "commit_unknown"])(
    "TC-OBS-SEC-010-012 an unrestorable Token whose Case is %s: one event with the answer's code",
    async (kind) => {
      const r = brokenRig();
      r.store.queue("openCase", { kind });
      const res = await r.qr();
      expect(res.status).toBe(503);
      expect(failClosed(r)).toMatchObject([
        expected(res, "CONSISTENCY_FAILURE", "DATABASE_TEMPORARY_FAILURE"),
      ]);
    },
  );

  it("TC-OBS-SEC-010-012 an unrestorable Token whose Case could not be written: 500, one event, no lifecycle line and no new Token", async () => {
    const r = brokenRig();
    r.store.throws("openCase", Object.assign(new Error("synthetic"), { code: "42501" }));
    const res = await r.qr();
    expect(failClosed(r)).toMatchObject([expected(res, "CONSISTENCY_FAILURE", "INTERNAL_ERROR")]);
    expect(await refusal(res)).toMatchObject({ status: 500, code: "INTERNAL_ERROR" });
    expect(r.attempted).not.toContain("consistency_review.lifecycle.changed");
    expect(r.store.issued).toEqual([]);
  });

  it("TC-OBS-SEC-010-012 success, a terminal State, a random source failure, a lost Token and a database failure write none", async () => {
    const lost = brokenRig();
    lost.store.queue("openCase", { kind: "no_active_token" });
    const down = qrRig();
    down.store.queue("read", { kind: "unavailable" });
    for (const [r, status] of [
      [qrRig(), 200],
      [rigWith({ state: "USED" }), 409],
      [qrRig({ random: () => new Uint8Array(1) }), 503],
      [lost, 503],
      [down, 503],
    ] as const) {
      expect((await r.qr()).status).toBe(status);
      expect(r.attempted).not.toContain("security.fail_closed.triggered");
    }
  });
});

describe("TC-OBS-REC-005-004 the lifecycle event of a committed Case (OBS-REC-004..008, REL-REC-023)", () => {
  const lifecycle = (r: Rig) => r.events("consistency_review.lifecycle.changed");

  it.each([
    ["OPEN", "SUCCESS"],
    ["RECURRENCE", "SUCCESS"],
    ["DEDUPE", "NOOP"],
  ])(
    "TC-OBS-REC-005-004 %s: exactly one line before http.request.completed, with the Profile as the actor",
    async (action, result) => {
      const r = brokenRig();
      r.store.queue("openCase", { kind: "review", caseRef: CASE_REF, action });
      const res = await r.qr();
      expect(res.status).toBe(409);
      expect(lifecycle(r)).toMatchObject([
        {
          level: "ERROR",
          result,
          failure_class: "CONSISTENCY_FAILURE",
          review_lifecycle_action: action,
          error_code: REASON,
          target_type: "CONSISTENCY_REVIEW",
          target_ref: CASE_REF,
          consistency_review_ref: CASE_REF,
          business_cause_ref: null,
          request_id: res.headers.get("X-Request-Id"),
          operation_id: "API-TKT-003",
          operation_execution_id: expect.any(String),
          actor_type: "AUTHENTICATED_USER",
          actor_ref: PROFILE_REF,
          is_retry: false,
        },
      ]);
      const names = r.records.map((record) => record.event_name);
      expect(names.indexOf("consistency_review.lifecycle.changed")).toBeLessThan(
        names.indexOf("http.request.completed"),
      );
    },
  );

  it.each([
    ["unavailable", 503],
    ["commit_unknown", 503],
    ["no_active_token", 503],
    ["not_found", 404],
  ] as const)(
    "TC-OBS-REC-007-003 the Case transaction answers %s: %s and no lifecycle line (OBS-REC-007)",
    async (kind, status) => {
      const r = brokenRig();
      r.store.queue("openCase", { kind });
      expect((await r.qr()).status).toBe(status);
      expect(r.store.sequence).toEqual(["find", "read", "openCase"]);
      expect(r.attempted).not.toContain("consistency_review.lifecycle.changed");
    },
  );

  it("TC-OBS-REC-007-003 a Token that became restorable opens no Case and writes no lifecycle or fail_closed line", async () => {
    const r = brokenRig();
    r.store.before("openCase", () => {
      r.store.ticket().token = sealedToken(r.keyring).row;
    });
    expect((await r.qr()).status).toBe(200);
    expect(r.attempted).not.toContain("consistency_review.lifecycle.changed");
    expect(r.attempted).not.toContain("security.fail_closed.triggered");
  });

  it.each(["ADMINISTRATOR", "STAFF"] as const)(
    "TC-OBS-REC-005-004 an owner who is also %s is that actor in the lifecycle and the fail_closed line (OBS-REC-008, SPEC-160 §19.1)",
    async (role) => {
      const r = brokenRig({ principal: () => ({ ...principalRow("verified"), roles: [role] }) });
      expect((await r.qr()).status).toBe(409);
      const actor = { actor_type: role, actor_ref: PROFILE_REF };
      expect(lifecycle(r)).toMatchObject([actor]);
      expect(r.events("security.fail_closed.triggered")).toMatchObject([actor]);
    },
  );

  it("TC-OBS-REC-005-004 a logger that throws on the lifecycle event: the same 409, and fail_closed is still written", async () => {
    const r = brokenRig({ logThrowsFor: "consistency_review.lifecycle.changed" });
    expect(await refusal(await r.qr())).toMatchObject({
      status: 409,
      code: "CONSISTENCY_REVIEW_REQUIRED",
    });
    expect(r.attempted).toContain("consistency_review.lifecycle.changed");
    expect(r.events("security.fail_closed.triggered")).toHaveLength(1);
  });
});
