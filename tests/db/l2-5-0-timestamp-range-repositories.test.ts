// Issue #184 (TC-DB-TIM-004-006, G3 on a real PostgreSQL 17): what each repository that wrote its own to_char answers for a
// stored instant outside the years 0001-9999 (BC, year 10000, +-infinity; SPEC-110 section 10). The text is 'out-of-range',
// never an AD year and never null (SPEC-110 section 16 / 21: the response, the cursor or the version check then refuses it);
// NULL stays null; a read writes nothing. API-ORD-001 / 002 / 003, API-CHK-001, API-ADM-ROL-001..003, API-WHK-001
// (PAY-WHK-007 / PAY-WHK-008 / PAY-IDM-003: only a FAILED_RETRYABLE Receipt needs its version, so only that one fails). The
// repositories run as app_api_runtime over verified TLS; the values are written by the administrator. Written before the
// implementation: the cases fail on the current `to_char`. Needs TEST_DATABASE_URL and TEST_DATABASE_CA. Synthetic data only.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createCheckoutAttemptRepository,
  createOrderReleaseRepository,
  createOwnerOrderReadRepository,
  createRoleAssignmentRepository,
  createWebhookReceiptRepository,
  type ReleaseOrderResourcesInput,
  type ResolveWebhookReceiptInput,
} from "../../packages/db/src/index.ts";
import { grantInput } from "../harness/api/role-assignment-rig.ts";
import {
  bindInput,
  expectStatus,
  seedPreparedOrder,
  sessionFor,
  startAttempt,
} from "../harness/db/checkout-attempt-fixtures.ts";
import { runtimePool } from "../harness/db/entry-purchase-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  customerCancel,
  seedEvent,
  seedOffering,
  seedOrder,
  seedProfiles,
} from "../harness/db/order-release-fixtures.ts";
import {
  seedKaraokeOrder,
  seedOfferingNamed,
  seedOwner,
  seedOrder as seedOwnerOrder,
} from "../harness/db/owner-order-fixtures.ts";
import { fingerprintAllTables } from "../harness/db/purchase-eligibility-rows.ts";
import {
  giveRevokedRole,
  giveRole,
  resetRoleWorld,
  seedMember,
} from "../harness/db/role-assignment-fixtures.ts";
import { OUT_OF_RANGE_INSTANTS, setInstant } from "../harness/db/timestamp-range.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

let admin: Client;
let pool: Pool;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  const ca = await readFile(caPath as string, "utf8");
  pool = runtimePool(url as string, ca, 4);
});
afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

const OUT = "out-of-range";
const MICRO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

async function readOrderOf(orderRef: string, profileRef: string) {
  const read = await createOwnerOrderReadRepository(pool).readOwnerOrder({ orderRef, profileRef });
  if (read.kind !== "found") throw new Error(`expected found, got ${read.kind}`);
  return read.order;
}

describe("TC-DB-TIM-004-006 (a)(b) the owner's Order detail and list (API-ORD-003, API-ORD-001)", () => {
  it("TC-DB-TIM-004-006 (a) created_at outside the range is 'out-of-range' on the detail, the edges of the calendar are wire values, and the read writes nothing", async () => {
    const owner = await seedOwner(admin);
    const eventId = await seedEvent(admin);
    const offering = await seedOfferingNamed(admin, eventId, {
      unitAmount: 3000,
      name: "synthetic-entry-ticket",
    });
    const order = await seedOwnerOrder(admin, {
      profile: owner,
      state: "AWAITING_PAYMENT",
      entry: [{ offering, quantity: 1 }],
    });
    for (const [instant, expected] of [
      ...OUT_OF_RANGE_INSTANTS.map((value) => [value, OUT] as const),
      ["0001-01-01 00:00:00+00", "0001-01-01T00:00:00.000Z"] as const,
      ["9999-12-31 23:59:59.999999+00", "9999-12-31T23:59:59.999Z"] as const,
    ]) {
      await setInstant(admin, "orders.created_at", order.id, instant);
      const before = await fingerprintAllTables(admin);
      expect((await readOrderOf(order.ref, owner.ref)).createdAt, instant).toBe(expected);
      expect(await fingerprintAllTables(admin)).toEqual(before);
    }
  });

  it.each([
    ["usage_start", "0044-03-15 12:00:00+00 BC"],
    ["usage_end", "infinity"],
    ["usage_start", "-infinity"],
    ["usage_end", "10000-01-01 00:00:00+00"],
  ] as const)(
    "TC-DB-TIM-004-006 (a) a Karaoke line whose Slot %s is %s shows 'out-of-range' on that side only",
    async (column, instant) => {
      const owner = await seedOwner(admin);
      const order = await seedKaraokeOrder(admin, { profile: owner, state: "PREPARED" });
      const item = order.items[0];
      if (item === undefined) throw new Error("fixture");
      await setInstant(admin, `karaoke_slots.${column}`, item.slotId, instant);
      const slot = (await readOrderOf(order.ref, owner.ref)).lines[0]?.slot;
      expect(slot).toEqual({
        usageStart: column === "usage_start" ? OUT : item.usageStart,
        usageEnd: column === "usage_end" ? OUT : item.usageEnd,
      });
    },
  );

  it("TC-DB-TIM-004-006 (b) a list row outside the range has createdAt and sortKey 'out-of-range', and the other row keeps its six-digit sortKey", async () => {
    const owner = await seedOwner(admin);
    const eventId = await seedEvent(admin);
    const offering = await seedOfferingNamed(admin, eventId, {
      unitAmount: 3000,
      name: "synthetic-entry-ticket",
    });
    const seed = () =>
      seedOwnerOrder(admin, {
        profile: owner,
        state: "AWAITING_PAYMENT",
        entry: [{ offering, quantity: 1 }],
      });
    const bad = await seed();
    const good = await seed();
    await setInstant(admin, "orders.created_at", good.id, "2030-06-15 00:00:12.123456+00");
    for (const instant of OUT_OF_RANGE_INSTANTS) {
      await setInstant(admin, "orders.created_at", bad.id, instant);
      const listed = await createOwnerOrderReadRepository(pool).listOwnerOrders({
        profileRef: owner.ref,
        after: undefined,
        limit: 100,
      });
      if (listed.kind !== "listed") throw new Error(listed.kind);
      const byRef = new Map(listed.orders.map((row) => [row.orderRef, row]));
      expect(byRef.get(bad.ref), instant).toMatchObject({ createdAt: OUT, sortKey: OUT });
      expect(byRef.get(good.ref)).toMatchObject({
        createdAt: "2030-06-15T00:00:12.123Z",
        sortKey: "2030-06-15T00:00:12.123456Z",
      });
    }
  });
});

describe("TC-DB-TIM-004-006 (c) Role Assignments (API-ADM-ROL-001..003)", () => {
  it.each(OUT_OF_RANGE_INSTANTS)(
    "TC-DB-TIM-004-006 (c) granted_at and revoked_at %s are 'out-of-range' on the list and on the summary of an existing assignment; an ACTIVE revoked_at stays null",
    async (instant) => {
      await resetRoleWorld(admin);
      const actor = await seedMember(admin);
      const staff = await seedMember(admin);
      const gone = await seedMember(admin);
      await giveRole(admin, actor, "ADMINISTRATOR");
      const active = await giveRole(admin, staff, "STAFF");
      const revoked = await giveRevokedRole(admin, gone, "STAFF");
      await setInstant(admin, "role_assignments.granted_at", active.ref, instant);
      await setInstant(admin, "role_assignments.revoked_at", revoked.ref, instant);
      const repository = createRoleAssignmentRepository(pool);
      const listed = await repository.list({}, { after: undefined, limit: 100 });
      if (listed.kind !== "listed") throw new Error(listed.kind);
      const byRef = new Map(listed.assignments.map((row) => [row.roleAssignmentRef, row]));
      expect(byRef.get(active.ref)).toMatchObject({
        grantedAt: OUT,
        sortKey: OUT,
        revokedAt: null,
      });
      expect(byRef.get(revoked.ref)?.revokedAt).toBe(OUT);
      expect(byRef.get(revoked.ref)?.sortKey).toMatch(MICRO);
      const existing = await repository.grant(grantInput(actor.ref, staff.ref, "STAFF"));
      expect(existing).toMatchObject({
        status: "existing",
        assignment: { grantedAt: OUT, sortKey: OUT, revokedAt: null },
      });
    },
  );
});

describe("TC-DB-TIM-004-006 (d) a release answers terminal_at (API-ORD-002)", () => {
  it.each(OUT_OF_RANGE_INSTANTS)(
    "TC-DB-TIM-004-006 (d) an already CANCELED Order whose terminal_at is %s is already_released with 'out-of-range' and nothing of the business changes",
    async (instant) => {
      const eventId = await seedEvent(admin);
      const [profile] = await seedProfiles(admin, 1);
      if (profile === undefined) throw new Error("fixture");
      const offering = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
      const order = await seedOrder(admin, {
        profile,
        state: "CANCELED",
        entry: [{ offering, quantity: 1 }],
      });
      await setInstant(admin, "orders.terminal_at", order.id, instant);
      const state = async () =>
        (
          await admin.query(
            `SELECT (SELECT to_jsonb(o) FROM app.orders o WHERE o.id = $1::bigint) AS o,
                    (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM app.entry_sales_allocations a
                      WHERE a.order_id = $1::bigint) AS allocations,
                    (SELECT to_jsonb(f) FROM app.entry_ticket_offerings f WHERE f.id = $2::bigint) AS offering`,
            [order.id, offering.id],
          )
        ).rows[0];
      const before = await state();
      const result = await createOrderReleaseRepository(pool).releaseOrderResources(
        customerCancel(order) as unknown as ReleaseOrderResourcesInput,
      );
      expect(result).toMatchObject({
        status: "already_released",
        order: { state: "CANCELED", terminalAt: OUT },
      });
      expect(await state()).toEqual(before);
    },
  );

  it("TC-DB-TIM-004-006 (d) a non-terminal Order has terminalAt null", async () => {
    const eventId = await seedEvent(admin);
    const [profile] = await seedProfiles(admin, 1);
    if (profile === undefined) throw new Error("fixture");
    const offering = await seedOffering(admin, eventId, { capacity: 20, purchaseLimit: 9 });
    const order = await seedOrder(admin, {
      profile,
      state: "AWAITING_PAYMENT",
      entry: [{ offering, quantity: 1 }],
    });
    const result = await createOrderReleaseRepository(pool).releaseOrderResources(
      customerCancel(order) as unknown as ReleaseOrderResourcesInput,
    );
    expect(result).toMatchObject({ status: "state_conflict", order: { terminalAt: null } });
  });
});

describe("TC-DB-TIM-004-006 (e) the Payment Deadline of a Checkout (API-CHK-001, SPEC-110 §29 steps 3 and 6)", () => {
  async function bound() {
    const o = await seedPreparedOrder(admin, pool);
    const repository = createCheckoutAttemptRepository(pool);
    const start = await startAttempt(repository, o);
    const session = await sessionFor(admin, o, start);
    const input = bindInput(o, start, session);
    expectStatus(await repository.bindCheckoutAndAwaitPayment(input), "bound");
    const prepare = () =>
      repository.prepareCheckoutAttempt({
        orderRef: o.orderRef,
        principalProfileRef: o.profile.ref,
      });
    return { o, prepare, bind: () => repository.bindCheckoutAndAwaitPayment(input) };
  }

  it.each([
    ["0044-03-15 12:00:00+00 BC", false],
    ["10000-01-01 00:00:00+00", true],
  ] as const)(
    "TC-DB-TIM-004-006 (e) a Binding created at %s: the active answer and the repeated bind show 'out-of-range' (usable %s), and nothing is written",
    async (instant, usable) => {
      const { o, prepare, bind } = await bound();
      await setInstant(admin, "payment_bindings.created", o.orderId, instant);
      const before = await fingerprintAllTables(admin);
      expect(await prepare()).toMatchObject({ status: "active", paymentDeadline: OUT, usable });
      expect(await bind()).toMatchObject({ status: "already_bound", paymentDeadline: OUT });
      expect(await fingerprintAllTables(admin)).toEqual(before);
    },
  );

  // Characterisation: the remaining-time bigint of an infinite deadline fails in PostgreSQL (unchanged by Issue #184).
  it.each(["infinity", "-infinity"])(
    "TC-DB-TIM-004-006 (e) a Binding created at %s makes prepare and bind fail with a database error and leaves every row unchanged",
    async (instant) => {
      const { o, prepare, bind } = await bound();
      await setInstant(admin, "payment_bindings.created", o.orderId, instant);
      const before = await fingerprintAllTables(admin);
      for (const call of [prepare, bind])
        await expect(call()).rejects.toMatchObject({
          code: expect.stringMatching(/^[0-9A-Z]{5}$/),
        });
      expect(await fingerprintAllTables(admin)).toEqual(before);
    },
  );
});

describe("TC-DB-TIM-004-006 (f) the Receipt version (API-WHK-001, PAY-WHK-007, PAY-WHK-008, PAY-IDM-003, SPEC-110 §32 steps 7-10)", () => {
  const receipts = () => createWebhookReceiptRepository(pool);
  const eventId = () => `evt_synthetic_184_${randomUUID().replaceAll("-", "")}`;
  const input = (id: string): ResolveWebhookReceiptInput => ({
    stripeEventId: id,
    eventType: "checkout.session.completed",
    stripeObjectId: "cs_test_synthetic0001",
    stripeAccountId: null,
    livemode: false,
    payloadSha256: new Uint8Array(32).fill(1),
    canonicalSnapshot: {
      event_id: id,
      event_type: "checkout.session.completed",
      event_created: 1_890_000_000,
      livemode: false,
    },
  });
  async function seeded(state: string, instant: string) {
    const id = eventId();
    await receipts().resolve(input(id));
    await admin.query(
      "UPDATE app.webhook_receipts SET processing_state = $2 WHERE stripe_event_id = $1",
      [id, state],
    );
    await setInstant(admin, "webhook_receipts.updated_at", id, instant);
    return id;
  }
  const rowOf = async (id: string) =>
    (
      await admin.query(
        "SELECT to_jsonb(r) AS row FROM app.webhook_receipts r WHERE stripe_event_id = $1",
        [id],
      )
    ).rows[0].row as Record<string, unknown>;

  it.each(OUT_OF_RANGE_INSTANTS)(
    "TC-DB-TIM-004-006 (f) updated_at %s: PROCESSED, IGNORED, REVIEW_REQUIRED and RECEIVED are existing with updatedAt null, FAILED_RETRYABLE fails, and no row is written",
    async (instant) => {
      for (const state of ["PROCESSED", "IGNORED", "REVIEW_REQUIRED", "RECEIVED"]) {
        const id = await seeded(state, instant);
        const before = await rowOf(id);
        expect(await receipts().resolve(input(id)), state).toEqual({
          status: "committed",
          value: { kind: "existing", processingState: state, updatedAt: null },
        });
        expect(await rowOf(id)).toEqual(before);
      }
      const id = await seeded("FAILED_RETRYABLE", instant);
      const before = await rowOf(id);
      await expect(receipts().resolve(input(id))).rejects.toThrow(
        "Webhook receipt invariant violated",
      );
      expect(await rowOf(id)).toEqual(before);
    },
  );

  it("TC-DB-TIM-004-006 (f) in range every state has the six-digit version, FAILED_RETRYABLE included", async () => {
    for (const state of [
      "PROCESSED",
      "IGNORED",
      "REVIEW_REQUIRED",
      "RECEIVED",
      "FAILED_RETRYABLE",
    ]) {
      const id = await seeded(state, "2030-06-15 00:00:12.123456+00");
      expect(await receipts().resolve(input(id)), state).toEqual({
        status: "committed",
        value: {
          kind: "existing",
          processingState: state,
          updatedAt: "2030-06-15T00:00:12.123456Z",
        },
      });
    }
  });

  it.each(["0044-03-15 12:00:00+00 BC", "-infinity"])(
    "TC-DB-TIM-004-006 (f) takeOver of a RECEIVED Receipt at %s takes it over with an in-range version of the row",
    async (instant) => {
      const id = await seeded("RECEIVED", instant);
      const taken = await receipts().takeOver(id);
      expect(taken).toEqual({
        status: "committed",
        value: { kind: "taken_over", updatedAt: expect.stringMatching(MICRO) },
      });
      if (taken.status !== "committed" || taken.value.kind !== "taken_over")
        throw new Error("unreachable");
      const same = await admin.query(
        "SELECT updated_at = $2::timestamptz AS same FROM app.webhook_receipts WHERE stripe_event_id = $1",
        [id, taken.value.updatedAt],
      );
      expect(same.rows[0].same).toBe(true);
    },
  );

  it.each(["infinity", "10000-01-01 00:00:00+00"])(
    "TC-DB-TIM-004-006 (f) takeOver of a RECEIVED Receipt at %s is not_taken_over and changes nothing",
    async (instant) => {
      const id = await seeded("RECEIVED", instant);
      const before = await rowOf(id);
      expect(await receipts().takeOver(id)).toEqual({
        status: "committed",
        value: { kind: "not_taken_over" },
      });
      expect(await rowOf(id)).toEqual(before);
    },
  );
});
