// PR-L1-2d (UCR-160-003, SPEC-160 v2.6.0 §25.1, §59 item 72), TC-OBS-PAY-006-002: payment.order.purchase_started of
// API-PUR-ENTRY-001 through createApp (purchaseStartRig: recording doubles, no database). One record per request whose
// Transaction A names an Order (201 created, 200 replay, 200 existing, and the 424 / 409 that follow from the Checkout
// port), written after the repository and before the port, with the OBS-PAY-007 fields and the OBS-PAY-009 outcome;
// none for any other result; a log write failure changes neither the response nor the port call (OBS-PAY-008).
// Written before the code: every case fails until the implementation commit. Synthetic values only.
import { derivePurchaseCauseKey } from "@off-r39x/application";
import { describe, expect, it } from "vitest";
import { keyDigest, requestDigest } from "../../apps/api/src/api/middleware/idempotency.ts";
import {
  created,
  ENTRY_REF,
  type EntryPurchaseStoreResult,
  KEY,
  ORDER_REF,
  orderSummary,
  PROFILE_REF,
  principalFor,
  principalRow,
  purchaseStartRig,
  rejectedFor,
  SUBJECT,
} from "../harness/api/purchase-start-rig.ts";

const EVENT = "payment.order.purchase_started";
const BODY = { offering_ref: ENTRY_REF, quantity: 2 };
const CAUSE_KEY = derivePurchaseCauseKey({
  principalProfileRef: PROFILE_REF,
  keyDigest: keyDigest(KEY),
  items: [{ kind: "ENTRY", ref: ENTRY_REF, quantity: 2 }],
});
const FOUND = (status: "replay" | "existing"): EntryPurchaseStoreResult => ({
  status,
  order: orderSummary({ state: "AWAITING_PAYMENT" }),
});
type Rig = ReturnType<typeof purchaseStartRig>;
const startedOf = (r: Rig) => r.records.filter((record) => record.event_name === EVENT);
const completionOf = (r: Rig) =>
  r.records.find((record) => record.event_name === "http.request.completed");

describe("TC-OBS-PAY-006-002 API-PUR-ENTRY-001 writes payment.order.purchase_started once per request that names an Order (OBS-PAY-006..009, SPEC-160 §59 item 72)", () => {
  it.each([
    ["created", "CREATED", created(), 201],
    ["replay", "REPLAY", FOUND("replay"), 200],
    ["existing", "CONVERGED", FOUND("existing"), 200],
  ] as const)(
    "%s: one record with the OBS-PAY-007 fields and outcome %s, after the repository and before the port",
    async (_label, outcome, result, status) => {
      const r = purchaseStartRig();
      r.entryStore.respond(result);
      const res = await r.post(BODY);
      expect(res.status).toBe(status);
      const records = startedOf(r);
      expect(records).toHaveLength(1);
      const completion = completionOf(r);
      expect(records[0]).toEqual({
        timestamp: expect.any(String),
        schema_version: 1,
        service: "API",
        environment: "test",
        event_name: EVENT,
        level: "INFO",
        result: "SUCCESS",
        failure_class: "SUCCESS",
        purchase_start_outcome: outcome,
        target_type: "ORDER",
        target_ref: ORDER_REF,
        business_cause_ref: CAUSE_KEY,
        request_id: res.headers.get("X-Request-Id"),
        operation_id: "API-PUR-ENTRY-001",
        operation_execution_id: completion?.operation_execution_id,
        actor_type: "AUTHENTICATED_USER",
        actor_ref: PROFILE_REF,
        is_retry: false,
      });
      expect(completion?.operation_execution_id).toEqual(expect.any(String));
      const steps = r.order.filter((step) => ["repository", `log:${EVENT}`, "port"].includes(step));
      expect(steps).toEqual(["repository", `log:${EVENT}`, "port"]);
      // OBS-PAY-008: the completion event stays as it was (no outcome, no target).
      expect(completion?.target_ref ?? null).toBeNull();
      // §59 item 72: purchase_start_outcome appears on no other event.
      const others = r.records.filter((record) => record.event_name !== EVENT);
      expect(others.length).toBeGreaterThan(0);
      for (const record of others)
        expect(record, String(record.event_name)).not.toHaveProperty("purchase_start_outcome");
    },
  );

  it("a Checkout port failure after the commit still has the record (424, 409 STATE_CONFLICT, 409 CONSISTENCY_REVIEW_REQUIRED, 503, 500)", async () => {
    const cases = [
      [{ kind: "failed", code: "STRIPE_TEMPORARY_FAILURE" }, 424],
      [{ kind: "failed", code: "STATE_CONFLICT" }, 409],
      [{ kind: "failed", code: "CONSISTENCY_REVIEW_REQUIRED" }, 409],
      [{ kind: "failed", code: "DATABASE_TEMPORARY_FAILURE" }, 503],
      [{ kind: "throw" }, 500],
    ] as const;
    for (const [script, status] of cases) {
      const r = purchaseStartRig();
      r.checkout.queue(script);
      const res = await r.post(BODY);
      expect(res.status, JSON.stringify(script)).toBe(status);
      const records = startedOf(r);
      expect(records, JSON.stringify(script)).toHaveLength(1);
      expect(records[0]?.purchase_start_outcome).toBe("CREATED");
      expect(r.order.indexOf(`log:${EVENT}`)).toBeLessThan(r.order.indexOf("port"));
    }
  });

  it("a retry with the same Idempotency-Key is its own request: one record each, with that request's request_id and outcome", async () => {
    const r = purchaseStartRig();
    r.entryStore.queue(created(), FOUND("replay"));
    const first = await r.post(BODY);
    const second = await r.post(BODY);
    expect([first.status, second.status]).toEqual([201, 200]);
    const records = startedOf(r);
    expect(records.map((record) => record.purchase_start_outcome)).toEqual(["CREATED", "REPLAY"]);
    expect(records.map((record) => record.request_id)).toEqual([
      first.headers.get("X-Request-Id"),
      second.headers.get("X-Request-Id"),
    ]);
    expect(records.every((record) => record.is_retry === false)).toBe(true);
  });

  it.each([
    ["409 SOLD_OUT (not established)", rejectedFor(["SOLD_OUT"]), 409],
    ["409 IDEMPOTENCY_KEY_REUSED", { status: "reused" }, 409],
    ["503 DATABASE_TEMPORARY_FAILURE", { status: "unavailable" }, 503],
    ["503 commit unknown", { status: "commit_unknown" }, 503],
  ] as [string, EntryPurchaseStoreResult, number][])(
    "%s: no record and no port call",
    async (_label, result, status) => {
      const r = purchaseStartRig();
      r.entryStore.respond(result);
      expect((await r.post(BODY)).status).toBe(status);
      expect(startedOf(r)).toEqual([]);
      expect(r.checkout.calls).toEqual([]);
    },
  );

  it("a repository throw (500) and a refused request (400) have no record", async () => {
    const thrown = purchaseStartRig();
    thrown.entryStore.throws(Object.assign(new Error("synthetic"), { code: "23505" }));
    expect((await thrown.post(BODY)).status).toBe(500);
    expect(startedOf(thrown)).toEqual([]);

    const refused = purchaseStartRig();
    expect((await refused.post({ offering_ref: ENTRY_REF, quantity: 0 })).status).toBe(400);
    expect(startedOf(refused)).toEqual([]);
  });

  it("a log write failure changes neither the response nor the port call (OBS-PAY-008)", async () => {
    const quiet = purchaseStartRig();
    const loud = purchaseStartRig({ logThrowsFor: EVENT });
    const expected = await quiet.post(BODY);
    const res = await loud.post(BODY);
    expect(res.status).toBe(expected.status);
    const body = (await res.json()) as { data: unknown };
    expect(body.data).toEqual(((await expected.json()) as { data: unknown }).data);
    expect(loud.order).toContain(`log-failed:${EVENT}`);
    expect(loud.checkout.calls).toEqual(quiet.checkout.calls);
    expect(startedOf(loud)).toEqual([]);
    expect(completionOf(loud)?.http_status).toBe(201);
  });

  it("the record carries no Checkout URL, Session, item, quantity, amount, Idempotency-Key or digest (OBS-PAY-007)", async () => {
    const r = purchaseStartRig();
    expect((await r.post(BODY)).status).toBe(201);
    const text = JSON.stringify(startedOf(r));
    for (const marker of [
      "checkout.example.com",
      "synthetic-session",
      ENTRY_REF,
      KEY,
      Buffer.from(keyDigest(KEY)).toString("hex"),
      Buffer.from(requestDigest({ params: {}, query: {}, body: BODY })).toString("hex"),
      "quantity",
      "amount",
      "currency",
    ])
      expect(text, marker).not.toContain(marker);
  });

  it.each([
    ["STAFF", ["STAFF"]],
    ["ADMINISTRATOR", ["ADMINISTRATOR"]],
  ] as const)(
    "a Principal with the %s Role is the resolved actor of the record, with its own Profile reference (SPEC-160 §19)",
    async (actorType, roles) => {
      const r = purchaseStartRig({
        principal: () => ({ ...principalFor(SUBJECT, PROFILE_REF), roles: [...roles] }),
      });
      expect((await r.post(BODY)).status).toBe(201);
      const records = startedOf(r);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ actor_type: actorType, actor_ref: PROFILE_REF });
      expect(completionOf(r)).toMatchObject({ actor_type: actorType, actor_ref: PROFILE_REF });
    },
  );

  it("requests stopped before Transaction A have no record: 401, 403 (Email not verified), 400 without an Idempotency-Key, 429 of Stage 3", async () => {
    const noToken = purchaseStartRig();
    const unauthenticated = await noToken.post(BODY, { Authorization: undefined });
    expect(unauthenticated.status).toBe(401);
    expect(startedOf(noToken)).toEqual([]);

    const unverified = purchaseStartRig({ principal: () => principalRow("unverified") });
    expect((await unverified.post(BODY)).status).toBe(403);
    expect(startedOf(unverified)).toEqual([]);

    const noKey = purchaseStartRig();
    expect((await noKey.post(BODY, { "Idempotency-Key": undefined })).status).toBe(400);
    expect(startedOf(noKey)).toEqual([]);

    const limited = purchaseStartRig({
      overrides: {
        purchase_checkout: {
          burst_limit: 3,
          sustained_limit: 12,
          additional: { "purchase_checkout.resource": { limit: 1, window_seconds: 60 } },
        },
      },
    });
    expect((await limited.post(BODY)).status).toBe(201);
    limited.trs.store.advance(1_000);
    const res = await limited.post(BODY, { "Idempotency-Key": "synthetic-key-0000000002" });
    expect(res.status).toBe(429);
    expect(startedOf(limited)).toHaveLength(1);
  });
});
