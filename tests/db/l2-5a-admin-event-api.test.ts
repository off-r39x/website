// PR-L2-5a C1 (TC-API-ADM-CNT-001-005, TC-API-ADM-CNT-002-009 and TC-API-ADM-CNT-002-012, G4 / G3 on a real PostgreSQL 17):
// API-ADM-CNT-001 / 002 over HTTP (SPEC-110 §46, §41 API-ADM-READ-004, UCR-110-030; SPEC-160 §36.3 / §59-78) through createApp
// with the real Event, Capability denial and public content repositories as app_api_runtime (verified TLS), a stub verifier and
// Principal source (tests/harness/api/admin-event-rig.ts `eventDbApp`). What a request wrote is read back by the setup identity.
// Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before
// the repository and the routes exist: every case fails until PR-L2-5a C3 / C4.
import { readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import { timestampWireSql } from "../../packages/db/src/updated-at.ts";
import {
  EVENT_REF,
  type EventDbApp,
  type EventDbAppOptions,
  eventDbApp,
  OTHER_KEY,
  ref,
} from "../harness/api/admin-event-rig.ts";
import { seedOffering, seedPastAllocation } from "../harness/db/entry-purchase-fixtures.ts";
import {
  auditCount,
  eventWorld,
  type InvalidEventKind,
  makeEventInvalid,
  otherTables,
  restoreEventTimes,
} from "../harness/db/event-update-faults.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { seedOwner, seedTicket } from "../harness/db/owner-order-fixtures.ts";
import { insertEvent, snapshot } from "../harness/db/public-content-rows.ts";
import { roleAuditRows, roleRecords } from "../harness/db/role-assignment-fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const NAME_MARKER = "synthetic-event-marker-db";

let admin: Client;
let runtime: ReturnType<typeof dbPackage.createDatabase>;
let actor: { id: string; ref: string; authSubject: string };
let eventId: string;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  const ca = await readFile(caPath as string, "utf8");
  const runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtime = dbPackage.createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca,
  });
  actor = await seedOwner(admin);
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});
beforeEach(async () => {
  // TRUNCATE as the setup identity: one case leaves Orders and Tickets that reference the Offerings of the Event.
  await admin.query(
    "TRUNCATE app.events, app.orders, app.idempotency_records, app.audit_events CASCADE",
  );
  eventId = await insertEvent(admin, { ref: EVENT_REF, name: NAME_MARKER });
});

const repositories = (pool: Pool) => ({
  events: (
    dbPackage as unknown as { createEventRepository(pool: Pool): unknown }
  ).createEventRepository(pool),
  capabilityDenials: dbPackage.createCapabilityDenialRepository(pool),
  publicContent: dbPackage.createPublicContentRepository(pool),
});
/** A new app per request: its own in-memory limiter. */
const appFor = (options: Partial<EventDbAppOptions> = {}): EventDbApp =>
  eventDbApp({ ...repositories(runtime.pool), actor, ...options });

type Body = {
  data?: Record<string, unknown>;
  error?: { code: string; retryable: boolean; details: unknown };
};
const bodyOf = async (res: Response): Promise<Body> => (await res.json()) as Body;

/** The 500 of API-ADM-READ-004: retryable false, details null, no value of the row, no SQL. */
async function expectInconsistent(res: Response, label: string): Promise<void> {
  const text = (await res.clone().text()).replace(/"request_id":"[^"]*"/g, "");
  expect(res.status, label).toBe(500);
  expect((await bodyOf(res)).error, label).toMatchObject({
    code: "INTERNAL_ERROR",
    retryable: false,
    details: null,
  });
  for (const leak of [
    EVENT_REF,
    NAME_MARKER,
    "out-of-range",
    "infinity",
    "10000-",
    "SELECT",
    "app.",
    "SQLSTATE",
  ])
    expect(text, `${label}: ${leak}`).not.toContain(leak);
}

describe("TC-API-ADM-CNT-001-005 a stored Event the response schema refuses is 500 and nothing is written (API-ADM-CNT-001, API-ADM-READ-004, SPEC-160-59-78, BR-EVT-001, SPEC-110 §50 / §55, SEC-API-020)", () => {
  async function get500(label: string): Promise<void> {
    const before = await snapshot(admin);
    await expectInconsistent(await appFor().get(), label);
    expect(await snapshot(admin), label).toEqual(before);
    expect(await auditCount(admin), label).toBe(0);
  }

  it("TC-API-ADM-CNT-001-005 (a) ends_at in year 10000, starts_at -infinity, ends_at infinity and a BC starts_at each come out of the wire expression as out-of-range and are 500", async () => {
    const times: [InvalidEventKind, "starts_at" | "ends_at"][] = [
      ["ends_at year 10000", "ends_at"],
      ["starts_at -infinity", "starts_at"],
      ["ends_at infinity", "ends_at"],
      ["starts_at BC", "starts_at"],
    ];
    for (const [kind, column] of times) {
      await restoreEventTimes(admin);
      await makeEventInvalid(admin, kind);
      const wire = await admin.query(`SELECT ${timestampWireSql(column)} AS w FROM app.events`);
      expect(wire.rows[0].w, kind).toBe("out-of-range");
      await get500(kind);
    }
  });

  it("TC-API-ADM-CNT-001-005 (b) a public_ref of version 0 is refused the same way", async () => {
    await makeEventInvalid(admin, "public_ref version 0");
    await get500("public_ref version 0");
  });

  it("TC-API-ADM-CNT-001-005 (c) two Events are 500 and neither is returned", async () => {
    await insertEvent(admin, { ref: ref(0x5e2), name: `${NAME_MARKER}-second` });
    await get500("two events");
  });
});

/** One Offering, one CONFIRMED Order with a committed Allocation and one Entry Ticket of the Event. */
async function seedRights(): Promise<void> {
  const buyer = await seedOwner(admin);
  const offering = await seedOffering(admin, eventId);
  await seedPastAllocation(admin, {
    profileId: buyer.id,
    offeringId: offering.id,
    quantity: 1,
    allocationState: "COMMITTED",
    orderState: "CONFIRMED",
  });
  const item = (
    await admin.query("SELECT id::text AS id, order_id::text AS order_id FROM app.order_items")
  ).rows[0] as { id: string; order_id: string };
  await seedTicket(admin, { id: item.order_id, profile: buyer }, { itemId: item.id, ordinal: 1 });
}

describe("TC-API-ADM-CNT-002-009 the Event is read, updated and published over HTTP without touching any right (API-ADM-CNT-001 / 002, BR-EVT-001 / 003 / 004, ADM-CNT-001, SEC-AZ-009, SPEC-160-36.3)", () => {
  it("TC-API-ADM-CNT-002-009 (a) GET, PATCH with expected_updated_at, GET and the public read show the change; replay is 200, another body 409 and every other table is unchanged", async () => {
    await seedRights();
    const others = await otherTables(admin);
    const read = (await bodyOf(await appFor().get())).data as Record<string, string>;
    const body = { name: "synthetic renamed", expected_updated_at: read.updated_at };
    const patched = await appFor().patch(body);
    expect(patched.status).toBe(200);
    const data = (await bodyOf(patched)).data as Record<string, string>;
    expect(data).toEqual({ ...read, name: "synthetic renamed", updated_at: data.updated_at });
    expect(Date.parse(data.updated_at as string)).toBeGreaterThan(
      Date.parse(read.updated_at as string),
    );
    expect((await bodyOf(await appFor().get())).data).toEqual(data);
    const published = await appFor().publicEvent();
    expect(published.status).toBe(200);
    expect((await bodyOf(published)).data).toMatchObject({ name: "synthetic renamed" });
    const replay = await appFor().patch(body);
    expect(replay.status).toBe(200);
    expect((await bodyOf(replay)).data).toEqual(data);
    const reused = await appFor().patch({ name: "synthetic other" });
    expect(reused.status).toBe(409);
    expect((await bodyOf(reused)).error?.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await otherTables(admin)).toEqual(others);
  });

  it("TC-API-ADM-CNT-002-009 (b) a Staff-only Principal is 403 on both Operations and each writes one denial Audit Event; 401 and an unverified Email write none", async () => {
    const before = await eventWorld(admin);
    const staff = { roles: ["STAFF"] };
    expect((await appFor(staff).get()).status).toBe(403);
    expect((await appFor(staff).patch({ name: "synthetic renamed" })).status).toBe(403);
    const audits = await roleAuditRows(admin, ["API-ADM-CNT-001", "API-ADM-CNT-002"]);
    expect(audits.map((row) => row.operation_id)).toEqual(["API-ADM-CNT-001", "API-ADM-CNT-002"]);
    for (const row of audits)
      expect(row).toMatchObject({
        audit_event_type: "PRIVILEGED_OPERATION_DENIED",
        actor_ref: actor.ref,
        target_type: "PUBLIC_CONTENT",
        target_ref: null,
      });
    const after = await eventWorld(admin);
    expect(after.events).toEqual(before.events);
    expect(after.records).toEqual(before.records);
    expect((await appFor().get({})).status).toBe(401);
    expect((await appFor({ emailVerified: false }).get()).status).toBe(403);
    expect(await auditCount(admin)).toBe(2);
  });

  it("TC-API-ADM-CNT-002-009 (c) an Administrator's 400, 409 (year 0000 included), 422 and 404 write no Audit Event and no record and change no row", async () => {
    const before = await eventWorld(admin);
    for (const [body, status, code] of [
      [{}, 400, "VALIDATION_FAILED"],
      [
        { name: "synthetic renamed", expected_updated_at: "2020-01-01T00:00:00.000Z" },
        409,
        "STATE_CONFLICT",
      ],
      [
        { name: "synthetic renamed", expected_updated_at: "0000-01-01T00:00:00.000Z" },
        409,
        "STATE_CONFLICT",
      ],
      [{ starts_at: "2031-01-01T00:00:00.000Z" }, 422, "DOMAIN_RULE_VIOLATION"],
    ] as const) {
      const res = await appFor().patch(body);
      expect(res.status, code).toBe(status);
      expect((await bodyOf(res)).error?.code).toBe(code);
      expect(await eventWorld(admin), code).toEqual(before);
    }
    await admin.query("TRUNCATE app.events CASCADE");
    for (const res of [await appFor().get(), await appFor().patch({ name: "synthetic renamed" })]) {
      expect(res.status).toBe(404);
      expect((await bodyOf(res)).error?.code).toBe("RESOURCE_NOT_FOUND");
    }
    expect(await auditCount(admin)).toBe(0);
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toEqual([]);
  });
});

describe("TC-API-ADM-CNT-002-012 a PATCH whose answer the response schema refuses is 500 and commits nothing (API-ADM-CNT-002, API-ADM-READ-004, SPEC-160-59-78, SPEC-110 §50, SEC-API-020, OBS-AUD-007)", () => {
  async function patch500(body: unknown, label: string, key?: string): Promise<void> {
    const before = await eventWorld(admin);
    await expectInconsistent(await appFor().patch(body, key), label);
    expect(await eventWorld(admin), label).toEqual(before);
    expect(await auditCount(admin), label).toBe(before.audits.length);
  }

  it("TC-API-ADM-CNT-002-012 (a) an update and (d) the same key once the row is valid again", async () => {
    await makeEventInvalid(admin, "ends_at year 10000");
    await patch500({ name: "synthetic renamed" }, "update");
    await restoreEventTimes(admin);
    const res = await appFor().patch({ name: "synthetic renamed" });
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).data).toMatchObject({ name: "synthetic renamed" });
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toHaveLength(1);
  });

  it("TC-API-ADM-CNT-002-012 (b) a NOOP leaves no NOOP Audit Event and no record", async () => {
    await makeEventInvalid(admin, "ends_at year 10000");
    await patch500({ name: NAME_MARKER }, "noop", OTHER_KEY);
    expect(await auditCount(admin)).toBe(0);
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toEqual([]);
  });

  it("TC-API-ADM-CNT-002-012 (c) a replay of a row that became invalid", async () => {
    expect((await appFor().patch({ name: "synthetic renamed" })).status).toBe(200);
    await makeEventInvalid(admin, "ends_at year 10000");
    await patch500({ name: "synthetic renamed" }, "replay");
  });

  it("TC-API-ADM-CNT-002-012 (e) two Events", async () => {
    await insertEvent(admin, { ref: ref(0x5e2), name: `${NAME_MARKER}-second` });
    await patch500({ name: "synthetic renamed" }, "two events");
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toEqual([]);
  });
});

describe("TC-API-ADM-CNT-002-005 over HTTP an Audit Event that cannot be written is 500, changes nothing and is logged as an Audit persistence failure (SPEC-160 §36.1, §42, OBS-ALT-035, FP.AUDIT.INSERT_FAILURE)", () => {
  it("TC-API-ADM-CNT-002-005 (b) with INSERT on app.audit_events revoked a PATCH is 500 INTERNAL_ERROR, the Event and the records are as they were and observability.audit.write_failed (ERROR, UNEXPECTED_INTERNAL_ERROR) is logged once", async () => {
    const before = await eventWorld(admin);
    const app = appFor();
    await admin.query("REVOKE INSERT ON app.audit_events FROM app_api_runtime");
    let res: Response;
    try {
      res = await app.patch({ name: "synthetic renamed" });
    } finally {
      await admin.query("GRANT INSERT ON app.audit_events TO app_api_runtime");
    }
    expect(res.status).toBe(500);
    expect((await bodyOf(res)).error).toMatchObject({
      code: "INTERNAL_ERROR",
      retryable: false,
      details: null,
    });
    expect(await eventWorld(admin)).toEqual(before);
    const logged = app.records.filter(
      (record) => record.event_name === "observability.audit.write_failed",
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      level: "ERROR",
      result: "FAILED",
      operation_id: "API-ADM-CNT-002",
      failure_class: null,
      error_code: "UNEXPECTED_INTERNAL_ERROR",
    });
  });
});

// UCR-030-008 C1 (TC-API-ADM-CNT-002-014, G4 / G3 on a real PostgreSQL 17; SPEC-110 API-ADM-CNT-002 Name, Acceptance 75,
// SPEC-030 BR-EVT-006): over HTTP with the real repositories, a body `name` with CR or LF is 400 VALIDATION_FAILED and
// changes no field: the Event row (updated_at included), the Audit Events and the Idempotency records stay as they were,
// and the name is not repaired. The key is not consumed by the refusal: the same key with a valid body is then handled as
// a first request (200, the change committed). Written before the implementation: until the request schema checks the
// rule, the API layer passes such a name on and the request is not refused with 400.
describe("TC-API-ADM-CNT-002-014 over HTTP a name with CR or LF is 400 VALIDATION_FAILED and changes no field, writes no Audit Event and no record (API-ADM-CNT-002 Name, Acceptance 75, BR-EVT-006, UCR-030-008)", () => {
  it("TC-API-ADM-CNT-002-014 (a) LF, CR and CRLF in the name, alone or with other fields, are 400; the Event, the Audit Events and the records are unchanged", async () => {
    const before = await eventWorld(admin);
    const read = (await bodyOf(await appFor().get())).data as Record<string, string>;
    for (const body of [
      { name: "synthetic\nrenamed" },
      { name: "\rsynthetic renamed" },
      { name: "synthetic renamed\r\n" },
      {
        name: "synthetic\nrenamed",
        summary: "synthetic summary",
        venue_name: null,
        expected_updated_at: read.updated_at,
      },
    ]) {
      const label = JSON.stringify(body);
      const res = await appFor().patch(body);
      expect(res.status, label).toBe(400);
      expect((await bodyOf(res)).error, label).toMatchObject({
        code: "VALIDATION_FAILED",
        retryable: false,
        details: null,
      });
      expect(await eventWorld(admin), label).toEqual(before);
    }
    expect(await auditCount(admin)).toBe(0);
    expect(await roleRecords(admin, "API-ADM-CNT-002")).toEqual([]);
    expect((await admin.query("SELECT name FROM app.events")).rows).toEqual([
      { name: NAME_MARKER },
    ]);
  });

  it("TC-API-ADM-CNT-002-014 (b) the refusal does not consume the key: the same key with a valid body is a first request, 200 and committed, with one Audit Event", async () => {
    const refused = await appFor().patch({ name: "synthetic\r\nrenamed" });
    expect(refused.status).toBe(400);
    const accepted = await appFor().patch({ name: "synthetic renamed" });
    expect(accepted.status).toBe(200);
    expect((await bodyOf(accepted)).data).toMatchObject({ name: "synthetic renamed" });
    expect((await admin.query("SELECT name FROM app.events")).rows).toEqual([
      { name: "synthetic renamed" },
    ]);
    expect(await auditCount(admin)).toBe(1);
  });

  it("TC-API-ADM-CNT-002-014 (c) a name with other characters that look like a break (tab, U+0085, U+2028) is stored as given, not trimmed or repaired", async () => {
    const name = " synthetic\trenamed\u0085two\u2028three ";
    const res = await appFor().patch({ name });
    expect(res.status).toBe(200);
    expect((await admin.query("SELECT name FROM app.events")).rows).toEqual([{ name }]);
  });
});
