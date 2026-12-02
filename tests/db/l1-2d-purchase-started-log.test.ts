// PR-L1-2d (UCR-160-003, SPEC-160 v2.6.0 §25.1, §59 item 72), TC-OBS-PAY-006-003 on a real PostgreSQL 17:
// payment.order.purchase_started of API-PUR-ENTRY-001 with the real Entry purchase repository (PR-L1-2c) and pre-check
// repository (PR-L1-2b) on the app_api_runtime role over verified TLS. For a created (201), a replayed (200) and, after
// the replay record expired, an existing (200) Order, the record's business_cause_ref is the purchase_cause_key of the
// Order row its target_ref names (read on a fresh administrator connection), the outcome is CREATED, REPLAY and
// CONVERGED, and the record is already written, with the Order committed, when the Checkout port is called
// (OBS-PAY-006, OBS-PAY-007, OBS-PAY-009, TST-GEN-002, TST-GEN-004). Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it
// fails (it does not skip) without them. Synthetic data only.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createEntryPurchaseRepository,
  createPurchaseEligibilityRepository,
} from "../../packages/db/src/index.ts";
import {
  createCheckoutActivationDouble,
  purchaseStartDbApp,
} from "../harness/api/purchase-start-rig.ts";
import {
  runtimePool,
  type Seeded,
  seedEvent,
  seedOffering,
  seedProfiles,
} from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const EVENT = "payment.order.purchase_started";
let admin: Client;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  pool = runtimePool(url as string, await readFile(caPath as string, "utf8"), 4);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

type Who = Seeded & { readonly subject: string };

async function person(): Promise<{ eventId: string; me: Who }> {
  const eventId = await seedEvent(admin);
  const [profile] = await seedProfiles(admin, 1);
  if (!profile) throw new Error("fixture missing");
  const row = await admin.query(
    "SELECT auth_subject::text AS subject FROM app.business_profiles WHERE id = $1::bigint",
    [profile.id],
  );
  return { eventId, me: { ...profile, subject: row.rows[0].subject as string } };
}

/** One app per request, all sharing one Checkout port double whose call checks the log and the committed Order. */
function appFor(me: Who, checkout: ReturnType<typeof createCheckoutActivationDouble>) {
  return purchaseStartDbApp({
    entryPurchases: createEntryPurchaseRepository(pool),
    eligibility: createPurchaseEligibilityRepository(pool),
    checkout,
    subject: me.subject,
    profileRef: me.ref,
    profileId: me.id,
  });
}

const causeKeyOf = async (orderRef: unknown): Promise<string | undefined> =>
  (
    await admin.query(
      "SELECT purchase_cause_key::text AS cause FROM app.orders WHERE public_ref = $1::uuid",
      [orderRef],
    )
  ).rows[0]?.cause as string | undefined;

describe("TC-OBS-PAY-006-003 payment.order.purchase_started names the committed Order and its purchase_cause_key (OBS-PAY-006, OBS-PAY-007, OBS-PAY-009, SPEC-160 §59 item 72)", () => {
  it("created (201), replay (200) and, after the record expired, existing (200): one record each with the Order row's purchase_cause_key and CREATED, REPLAY, CONVERGED, written before the port with the Order committed", async () => {
    const { eventId, me } = await person();
    const offering = await seedOffering(admin, eventId, { capacity: 10, purchaseLimit: 4 });
    const body = { offering_ref: offering.ref, quantity: 2 };
    const checkout = createCheckoutActivationDouble();
    let current: ReturnType<typeof appFor> | undefined;
    const atPort: { logged: number; visible: number }[] = [];
    checkout.onCall(async (request) => {
      // The record precedes every later step, and the Order is visible on another connection (committed).
      const logged = (current?.records ?? []).filter(
        (record) => record.event_name === EVENT && record.target_ref === request.orderRef,
      ).length;
      const visible = (
        await admin.query("SELECT 1 FROM app.orders WHERE public_ref = $1::uuid", [
          request.orderRef,
        ])
      ).rows.length;
      atPort.push({ logged, visible });
    });
    const send = async () => {
      current = appFor(me, checkout);
      const res = await current.post(body);
      return { res, records: current.records.filter((record) => record.event_name === EVENT) };
    };

    const created = await send();
    expect(created.res.status).toBe(201);
    const replay = await send();
    expect(replay.res.status).toBe(200);
    await admin.query(
      `UPDATE app.idempotency_records
          SET created_at = created_at - interval '25 hours', expires_at = expires_at - interval '25 hours'
        WHERE principal_profile_id = $1::bigint`,
      [me.id],
    );
    const existing = await send();
    expect(existing.res.status).toBe(200);

    const runs = [
      [created, "CREATED"],
      [replay, "REPLAY"],
      [existing, "CONVERGED"],
    ] as const;
    const orderRefs = new Set<unknown>();
    for (const [run, outcome] of runs) {
      expect(run.records, outcome).toHaveLength(1);
      const record = run.records[0] ?? {};
      expect(record.purchase_start_outcome, outcome).toBe(outcome);
      expect(record.target_type, outcome).toBe("ORDER");
      expect(record.request_id, outcome).toBe(run.res.headers.get("X-Request-Id"));
      const cause = await causeKeyOf(record.target_ref);
      expect(cause, outcome).toEqual(expect.any(String));
      expect(record.business_cause_ref, outcome).toBe(cause);
      orderRefs.add(record.target_ref);
    }
    // One Order throughout (the same cause key).
    expect(orderRefs.size).toBe(1);
    expect(atPort).toEqual([
      { logged: 1, visible: 1 },
      { logged: 1, visible: 1 },
      { logged: 1, visible: 1 },
    ]);
  });
});
