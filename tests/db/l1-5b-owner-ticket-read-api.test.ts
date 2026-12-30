// PR-L1-5b C1 (TC-API-003-216, -217, -218, -219, -220, TC-BR-TKT-007-201, TC-REL-DB-009-010, G3/G4 on a real
// PostgreSQL 17): API-TKT-001 (GET /api/v1/self/entry-tickets) and API-TKT-002 (GET /api/v1/self/entry-tickets/
// {ticket_ref}), SPEC-110 §33 (UCR-110-034), from an HTTP request to the database: createApp with
// createOwnerTicketReadRepository on the app_api_runtime role (verified TLS; only the column grants of the migrations,
// the privilege is not worked around) and the in-memory rate limit; the Principal source is a stub (the Business Profile
// it names is a real row). SPEC-100 §24, §26, §45.1, DB-SEC-001, AR-OWN-001..007, BR-TKT-005 / 007 / 008, TQR-TKT-002 /
// 004, TQR-DSP-001 / 002 / 004, API-QRY-002 / 004 / 005, SPEC-110 §10, §12, §50, §51, REL-DB-009 / 010. Needs
// TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only. Written before
// the repository, the routes and the migration exist, so each case fails until PR-L1-5b C2 to C4.
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createLogger, type LogEvent } from "@off-r39x/observability";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/api/app.ts";
import type { PrincipalRecord } from "../../packages/auth/src/index.ts";
import {
  createDatabase,
  createEntryConfirmationRepository,
  createOwnerOrderReadRepository,
  createOwnerTicketReadRepository,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";
import { confirmInput, seedConfirmationOrder } from "../harness/db/entry-confirmation-fixtures.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { runtimePool } from "../harness/db/order-release-fixtures.ts";
import {
  failingStatement,
  readBlockedBy,
  sqlstateError,
} from "../harness/db/owner-order-faults.ts";
import {
  ALL_STATES,
  pastInstant,
  plusMicros,
  rewriteFingerprint,
  type Seeded,
  seedEvent,
  seedGoodsLine,
  seedOfferingNamed,
  seedOrder,
  seedOwner,
  seedTicket,
} from "../harness/db/owner-order-fixtures.ts";
import {
  confirmedTicketsOf,
  expectedTicketOrder,
  seedEntryCheckin,
  setTicketIssuedAt,
} from "../harness/db/owner-ticket-fixtures.ts";
import { BC_INSTANT, setInstant } from "../harness/db/timestamp-range.ts";
import { syntheticCursorKey } from "../harness/pagination.ts";
import { createTestRateLimit, peer } from "../harness/rate-limit/api.ts";

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 90000 });

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const GOOD = "e30.e30.c2ln";
const CACHE = "no-store, private, max-age=0";
const MISSING = "00000000-0000-4000-8000-0000000007ff";

let admin: Client;
let ca: string;
let runtime: ReturnType<typeof createDatabase>;
let eventId: string;
type Owner = Seeded & { authSubject: string };

const connect = async (): Promise<Client> => {
  const client = new Client({ connectionString: url });
  await client.connect();
  return client;
};

beforeAll(async () => {
  admin = await connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
  ca = await readFile(caPath as string, "utf8");
  const runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtime = createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca,
  });
  eventId = await seedEvent(admin);
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});

const principalOf = (owner: Owner, roles: string[] = []): PrincipalRecord => ({
  directory: { authSubject: owner.authSubject, emailVerified: true },
  profile: { id: "1", publicRef: owner.ref, authSubject: owner.authSubject },
  roles: roles as PrincipalRecord["roles"],
});

/** A fresh app (and so a fresh in-memory rate limit) per request, signed in as `owner`. */
function appFor(owner: Owner, pool: Pool = runtime.pool, roles: string[] = []) {
  const send = async (path: string) => {
    const app = createApp({
      webOrigin: WEB,
      ready: async () => true,
      rateLimit: createTestRateLimit().rateLimit,
      auth: {
        verifier: { verify: async () => ({ subject: owner.authSubject }) },
        store: { findByAuthSubject: async () => principalOf(owner, roles) },
      },
      ...{ ownerTickets: createOwnerTicketReadRepository(pool) },
      ownerOrders: createOwnerOrderReadRepository(pool),
      listCursorKey: syntheticCursorKey(13, 1),
    });
    return app.request(`${API}${path}`, { headers: { Authorization: `Bearer ${GOOD}` } }, peer());
  };
  return {
    list: (query = "") => send(`/api/v1/self/entry-tickets${query}`),
    get: (ticketRef: string, query = "") => send(`/api/v1/self/entry-tickets/${ticketRef}${query}`),
    order: (orderRef: string) => send(`/api/v1/self/orders/${orderRef}`),
  };
}

type Item = {
  ticket_ref: string;
  state: string;
  offering: { offering_ref: string; name: string };
  order_ref: string;
  issued_at: string;
};
type Detail = Item & { check_in: { checked_in_at: string } | null };
type Page = { items: Item[]; page: { next_cursor: string | null; has_more: boolean } };
const dataOf = async <T>(res: Response): Promise<T> => {
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: T }).data;
};
const withoutMeta = async (res: Response) => {
  const { meta: _meta, ...rest } = (await res.json()) as Record<string, unknown>;
  const error = rest.error as Record<string, unknown> | undefined;
  if (error !== undefined) {
    const { request_id: _requestId, ...errorRest } = error;
    return { ...rest, error: errorRest };
  }
  return rest;
};

/** A CONFIRMED Entry Order of `quantity` Tickets on an Offering of its own. */
async function entryOrder(
  owner: Owner,
  options: { quantity?: number; name?: string; state?: (typeof ALL_STATES)[number] } = {},
) {
  const offering = await seedOfferingNamed(admin, eventId, {
    unitAmount: 3000,
    name: options.name ?? "synthetic-entry-ticket",
  });
  await admin.query(
    "UPDATE app.entry_ticket_offerings SET sales_capacity = 100, purchase_limit = 50 WHERE id = $1::bigint",
    [offering.id],
  );
  const order = await seedOrder(admin, {
    profile: owner,
    state: options.state ?? "CONFIRMED",
    entry: [{ offering, quantity: options.quantity ?? 1 }],
  });
  const itemId = order.entry[0]?.itemId as string;
  return { order, offering, itemId };
}
const ticketOf = (
  made: Awaited<ReturnType<typeof entryOrder>>,
  ordinal = 1,
  state: "VALID" | "USED" | "CANCELED" | "EXPIRED" = "VALID",
) => seedTicket(admin, made.order, { itemId: made.itemId, ordinal, state });

describe("TC-API-003-216 the owner-safe Ticket detail (API-TKT-002, DB-SEC-001, AR-OWN-001..005, TQR-DSP-001 / 002 / 004)", () => {
  it("TC-API-003-216 the owner reads the stored State, the purchase-time Offering name (not the current one), the Order and Offering references and issued_at in UTC milliseconds; the answer is protected", async () => {
    const owner = await seedOwner(admin);
    const made = await entryOrder(owner, { name: "synthetic-name-at-purchase" });
    const ticket = await ticketOf(made);
    const at = plusMicros(await pastInstant(admin, 2), 123456);
    await setTicketIssuedAt(admin, ticket, at);
    await admin.query(
      "UPDATE app.entry_ticket_offerings SET name = 'synthetic-renamed' WHERE id = $1::bigint",
      [made.offering.id],
    );
    const before = await rewriteFingerprint(admin);
    const res = await appFor(owner).get(ticket);
    expect(res.headers.get("Cache-Control")).toBe(CACHE);
    expect(res.headers.get("Pragma")).toBe("no-cache");
    expect(await dataOf<Detail>(res)).toEqual({
      ticket_ref: ticket,
      state: "VALID",
      offering: { offering_ref: made.offering.ref, name: "synthetic-name-at-purchase" },
      order_ref: made.order.ref,
      issued_at: `${at.slice(0, 23)}Z`,
      check_in: null,
    });
    const upper = await dataOf<Detail>(await appFor(owner).get(ticket.toUpperCase()));
    expect(upper.ticket_ref).toBe(ticket);
    const queried = await dataOf<Detail>(
      await appFor(owner).get(ticket, `?owner_profile_ref=${MISSING}&state=USED&limit=0`),
    );
    expect(queried).toEqual(upper);
    expect(await rewriteFingerprint(admin)).toEqual(before);
  });

  it("TC-API-003-216 another Profile's Ticket, an administrator or staff Principal of another Profile and a missing reference are the same 404, with no Ticket data; a malformed reference is 400 and the database is not asked", async () => {
    const owner = await seedOwner(admin);
    const other = await seedOwner(admin);
    const made = await entryOrder(owner);
    const ticket = await ticketOf(made);
    const before = await rewriteFingerprint(admin);
    const missing = await appFor(other).get(MISSING);
    expect(missing.status).toBe(404);
    const missingBody = await withoutMeta(missing);
    expect(missingBody).toMatchObject({ error: { code: "RESOURCE_NOT_FOUND", details: null } });
    for (const roles of [[], ["ADMINISTRATOR"], ["STAFF", "ADMINISTRATOR"]]) {
      const res = await appFor(other, runtime.pool, roles).get(ticket);
      expect(res.status, roles.join()).toBe(404);
      const body = await withoutMeta(res);
      expect(body, roles.join()).toEqual(missingBody);
      const text = JSON.stringify(body);
      for (const word of ["VALID", made.order.ref, made.offering.ref])
        expect(text).not.toContain(word);
    }
    const fault = failingStatement(runtime.pool, /entry_tickets/i, sqlstateError("XX000"));
    for (const value of [
      "not-a-uuid",
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
    ]) {
      const res = await appFor(owner, fault.pool).get(value);
      expect(res.status, value).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "VALIDATION_FAILED",
      );
    }
    expect(fault.fired()).toBe(0);
    expect(await rewriteFingerprint(admin)).toEqual(before);
  });

  it("TC-API-003-216 a stored issued_at outside the years 0001-9999 is 500 INTERNAL_ERROR with no data, for the detail and the list (SPEC-110 §10, DEV-API-003)", async () => {
    const owner = await seedOwner(admin);
    const ticket = await ticketOf(await entryOrder(owner));
    await setInstant(admin, "entry_tickets.issued_at", ticket, BC_INSTANT);
    for (const res of [await appFor(owner).get(ticket), await appFor(owner).list()]) {
      expect(res.status).toBe(500);
      // The per-request meta and error.request_id are random and may contain "0044" by chance (PR #220 review), so only the rest is checked.
      const body = await withoutMeta(res);
      expect(body).toMatchObject({ error: { code: "INTERNAL_ERROR", details: null } });
      expect(body).not.toHaveProperty("data");
      const text = JSON.stringify(body);
      expect(text).not.toContain("0044");
      expect(text).not.toContain("out-of-range");
    }
  });
});

describe("TC-API-003-217 the owner-scoped Ticket list (API-TKT-001, AR-OWN-001 / 003 / 007, BR-TKT-008, TQR-TKT-004)", () => {
  it("TC-API-003-217 Profile A sees all of A's Tickets in all four States, across two Orders and Offerings and a composite Order, and none of B's; the item has exactly the five keys", async () => {
    const a = await seedOwner(admin);
    const b = await seedOwner(admin);
    const first = await entryOrder(a, { quantity: 2, name: "synthetic-ticket-one" });
    const second = await entryOrder(a, { quantity: 2, name: "synthetic-ticket-two" });
    const expected: Record<string, { state: string; name: string; orderRef: string }> = {};
    for (const [made, ordinal, state] of [
      [first, 1, "VALID"],
      [first, 2, "USED"],
      [second, 1, "CANCELED"],
      [second, 2, "EXPIRED"],
    ] as const)
      expected[await ticketOf(made, ordinal, state)] = {
        state,
        name: made === first ? "synthetic-ticket-one" : "synthetic-ticket-two",
        orderRef: made.order.ref,
      };
    const offering = await seedOfferingNamed(admin, eventId, {
      unitAmount: 3000,
      name: "synthetic-composite-entry",
    });
    const goods = await seedGoodsLine(admin, eventId, {
      unitAmount: 1500,
      name: "synthetic-goods",
    });
    const composite = await seedOrder(admin, {
      profile: a,
      state: "CONFIRMED",
      entry: [{ offering, quantity: 1 }],
      goods: [{ goods, quantity: 1 }],
    });
    expected[
      await seedTicket(admin, composite, {
        itemId: composite.entry[0]?.itemId as string,
        ordinal: 1,
      })
    ] = { state: "VALID", name: "synthetic-composite-entry", orderRef: composite.ref };
    const foreign = await ticketOf(await entryOrder(b));

    const before = await rewriteFingerprint(admin);
    const page = await dataOf<Page>(await appFor(a).list());
    expect(page.page).toEqual({ next_cursor: null, has_more: false });
    expect(page.items.map((item) => item.ticket_ref).sort()).toEqual(Object.keys(expected).sort());
    for (const item of page.items) {
      expect(Object.keys(item).sort()).toEqual([
        "issued_at",
        "offering",
        "order_ref",
        "state",
        "ticket_ref",
      ]);
      expect(Object.keys(item.offering).sort()).toEqual(["name", "offering_ref"]);
      const want = expected[item.ticket_ref];
      expect([item.state, item.offering.name, item.order_ref]).toEqual([
        want?.state,
        want?.name,
        want?.orderRef,
      ]);
    }
    expect(page.items.map((item) => item.ticket_ref)).not.toContain(foreign);
    expect(await rewriteFingerprint(admin)).toEqual(before);
  });

  it("TC-API-003-217 an owner with no Ticket gets 200 with no items and no next page", async () => {
    const owner = await seedOwner(admin);
    expect(await dataOf<Page>(await appFor(owner).list())).toEqual({
      items: [],
      page: { next_cursor: null, has_more: false },
    });
  });
});

describe("TC-BR-TKT-007-201 only the Tickets of a CONFIRMED Order are shown (BR-TKT-007, TQR-TKT-002, BR-ORD-004, API-TKT-001 / 002)", () => {
  it("TC-BR-TKT-007-201 a Ticket of an Order in any of the six other states is not listed and its detail is the 404 of a missing Ticket", async () => {
    const owner = await seedOwner(admin);
    const unconfirmed: [string, string][] = [];
    for (const state of ALL_STATES.filter((s) => s !== "CONFIRMED"))
      unconfirmed.push([state, await ticketOf(await entryOrder(owner, { state }))]);
    const confirmed = await ticketOf(await entryOrder(owner));
    const before = await rewriteFingerprint(admin);
    const page = await dataOf<Page>(await appFor(owner).list());
    expect(page.items.map((item) => item.ticket_ref)).toEqual([confirmed]);
    const missing = await appFor(owner).get(MISSING);
    const missingBody = await withoutMeta(missing);
    expect(unconfirmed).toHaveLength(6);
    for (const [state, ticket] of unconfirmed) {
      const res = await appFor(owner).get(ticket);
      expect(res.status, state).toBe(404);
      expect(await withoutMeta(res), state).toEqual(missingBody);
    }
    expect(await rewriteFingerprint(admin)).toEqual(before);
  });
});

describe("TC-API-003-218 order and paging of the Ticket list (API-TKT-001, API-QRY-002 / 004 / 005, SPEC-110 §12)", () => {
  it("TC-API-003-218 issued_at DESC then public_ref DESC, to the microsecond; walking with limit 1 and 2 shows every Ticket once in that order", async () => {
    const owner = await seedOwner(admin);
    const together = await entryOrder(owner, { quantity: 3 });
    const base = await pastInstant(admin, 3);
    for (const ordinal of [1, 2, 3])
      await setTicketIssuedAt(admin, await ticketOf(together, ordinal), base);
    const apart = await entryOrder(owner, { quantity: 4 });
    for (const [ordinal, micros] of [
      [1, 1],
      [2, 2],
      [3, 1500],
      [4, 1900],
    ] as const)
      await setTicketIssuedAt(admin, await ticketOf(apart, ordinal), plusMicros(base, micros));
    const expected = expectedTicketOrder(await confirmedTicketsOf(admin, owner.id));
    expect(expected).toHaveLength(7);
    const all = await dataOf<Page>(await appFor(owner).list("?limit=100"));
    expect(all.items.map((item) => item.ticket_ref)).toEqual(expected);
    for (const limit of [1, 2]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i++) {
        const page: Page = await dataOf<Page>(
          await appFor(owner).list(`?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`),
        );
        expect(page.page.has_more).toBe(page.page.next_cursor !== null);
        seen.push(...page.items.map((item) => item.ticket_ref));
        cursor = page.page.next_cursor;
        if (cursor === null) break;
      }
      expect(cursor, `limit ${limit}`).toBeNull();
      expect(seen, `limit ${limit}`).toEqual(expected);
    }
  });

  it("TC-API-003-218 the default page holds 30; limit 0, 101 and abc are 400", async () => {
    const owner = await seedOwner(admin);
    const made = await entryOrder(owner, { quantity: 31 });
    for (let ordinal = 1; ordinal <= 31; ordinal++) await ticketOf(made, ordinal);
    const first = await dataOf<Page>(await appFor(owner).list());
    expect(first.items).toHaveLength(30);
    expect(first.page.has_more).toBe(true);
    const next = await dataOf<Page>(await appFor(owner).list(`?cursor=${first.page.next_cursor}`));
    expect(next.items).toHaveLength(1);
    expect(next.page.next_cursor).toBeNull();
    for (const query of ["?limit=0", "?limit=101", "?limit=abc"])
      expect((await appFor(owner).list(query)).status, query).toBe(400);
  });
});

describe("TC-API-003-219 the check_in summary of the detail (API-TKT-002, TQR-DSP-004, SPEC-110 §33, §39)", () => {
  it("TC-API-003-219 a USED Ticket with a Check-in shows checked_in_at only (no Staff or Role Assignment identifier); Tickets without one show null; the list has no check_in", async () => {
    const owner = await seedOwner(admin);
    const made = await entryOrder(owner, { quantity: 4 });
    const used = await ticketOf(made, 1, "USED");
    const at = plusMicros(await pastInstant(admin, 1), 987654);
    const checkin = await seedEntryCheckin(admin, used, { checkedInAt: at });
    const res = await appFor(owner).get(used);
    const text = await res.clone().text();
    expect((await dataOf<Detail>(res)).check_in).toEqual({ checked_in_at: checkin.checkedInAt });
    expect(checkin.checkedInAt).toBe(`${at.slice(0, 23)}Z`);
    expect(text).not.toContain(checkin.staffRef);
    expect(text).not.toContain(checkin.assignmentRef);
    for (const [ordinal, state] of [
      [2, "VALID"],
      [3, "CANCELED"],
      [4, "EXPIRED"],
    ] as const) {
      const ticket = await ticketOf(made, ordinal, state);
      const data = await dataOf<Detail>(await appFor(owner).get(ticket));
      expect([data.state, data.check_in], state).toEqual([state, null]);
    }
    for (const item of (await dataOf<Page>(await appFor(owner).list())).items)
      expect(item).not.toHaveProperty("check_in");
  });

  it("TC-API-003-219 a State and Check-in that disagree (USED without one, VALID with one) are shown as stored with a 200; no Case is opened and no row changes", async () => {
    const owner = await seedOwner(admin);
    const made = await entryOrder(owner, { quantity: 2 });
    const usedWithout = await ticketOf(made, 1, "USED");
    const validWith = await ticketOf(made, 2, "VALID");
    const checkin = await seedEntryCheckin(admin, validWith, {
      checkedInAt: await pastInstant(admin, 1),
    });
    const before = await rewriteFingerprint(admin);
    const first = await dataOf<Detail>(await appFor(owner).get(usedWithout));
    expect([first.state, first.check_in]).toEqual(["USED", null]);
    const second = await dataOf<Detail>(await appFor(owner).get(validWith));
    expect([second.state, second.check_in]).toEqual([
      "VALID",
      { checked_in_at: checkin.checkedInAt },
    ]);
    await dataOf<Page>(await appFor(owner).list());
    expect(await rewriteFingerprint(admin)).toEqual(before);
  });

  it("TC-API-003-219 no time-derived expiration: a VALID Ticket whose Offering check-in window has closed is still VALID in the detail and the list", async () => {
    const owner = await seedOwner(admin);
    const made = await entryOrder(owner);
    await admin.query(
      `UPDATE app.entry_ticket_offerings
          SET checkin_opens_at = now() - interval '3 days', checkin_closes_at = now() - interval '2 days'
        WHERE id = $1::bigint`,
      [made.offering.id],
    );
    const ticket = await ticketOf(made);
    expect((await dataOf<Detail>(await appFor(owner).get(ticket))).state).toBe("VALID");
    expect((await dataOf<Page>(await appFor(owner).list())).items.map((i) => i.state)).toEqual([
      "VALID",
    ]);
  });
});

describe("TC-API-003-220 Tickets issued by the real confirmation fill the Order entitlements and the Ticket reads (API-ORD-003, API-TKT-001 / 002, BR-TKT-005, PAY-BRW-003, DB-TQR-002)", () => {
  it("TC-API-003-220 after confirmEntryPurchase the three Tickets are in entry_ticket_refs in line and issuance order, and in the Ticket reads; reads create no QR Token and change nothing", async () => {
    const owner = await seedOwner(admin);
    const order = await seedConfirmationOrder(admin, { quantities: [2, 1], profile: owner });
    const result = await createEntryConfirmationRepository(runtime.pool).confirmEntryPurchase(
      confirmInput(order),
    );
    expect(result).toMatchObject({ status: "confirmed", ticketCount: 3 });
    const issued = (
      await admin.query(
        `SELECT t.public_ref::text AS ref, oi.item_name_snapshot AS name
           FROM app.entry_tickets t JOIN app.order_items oi ON oi.id = t.order_item_id
          WHERE t.order_id = $1::bigint ORDER BY oi.line_no, t.issuance_ordinal`,
        [order.id],
      )
    ).rows as { ref: string; name: string }[];
    expect(issued).toHaveLength(3);
    const before = await rewriteFingerprint(admin);
    const detailOfOrder = await dataOf<{ entitlements: { entry_ticket_refs: string[] } }>(
      await appFor(owner).order(order.ref),
    );
    expect(detailOfOrder.entitlements.entry_ticket_refs).toEqual(issued.map((t) => t.ref));
    const page = await dataOf<Page>(await appFor(owner).list());
    expect(page.items.map((item) => item.ticket_ref)).toEqual(
      issued
        .map((t) => t.ref)
        .sort()
        .reverse(),
    );
    expect(new Set(page.items.map((item) => item.issued_at)).size).toBe(1);
    for (const { ref: ticket, name } of issued) {
      const data = await dataOf<Detail>(await appFor(owner).get(ticket));
      expect([data.state, data.check_in, data.order_ref, data.offering.name]).toEqual([
        "VALID",
        null,
        order.ref,
        name,
      ]);
    }
    expect(
      (await admin.query("SELECT count(*)::int AS n FROM app.qr_tokens")).rows[0].n as number,
    ).toBe(0);
    expect(await rewriteFingerprint(admin)).toEqual(before);
  });
});

const QUERY_NAMES = {
  list: "owner_tickets.list_tickets",
  detail: "owner_tickets.read_ticket",
} as const;
type Read = keyof typeof QUERY_NAMES;
const STATEMENT_FAULTS: [string, string | undefined][] = [
  ["no SQLSTATE", undefined],
  ["XX000", "XX000"],
  ["42501 (insufficient privilege)", "42501"],
  ["57014 (a statement timeout)", "57014"],
  ["08006 (a lost connection)", "08006"],
  ["40001 (a serialization failure)", "40001"],
  ["P0001", "P0001"],
];
const run = (app: ReturnType<typeof appFor>, read: Read, ticket: string) =>
  read === "list" ? app.list() : app.get(ticket);
function captureDatabaseLog(pool: Pool): string[] {
  const lines: string[] = [];
  observeDatabase(
    pool,
    createLogger(
      { service: "API", environment: "test", actor_type: "AUTHENTICATED_USER" },
      (line) => {
        lines.push(line);
      },
    ),
  );
  return lines;
}
const databaseEventsOf = (lines: string[]) =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) =>
      ["reliability.timeout.occurred", "db.availability.failed", "db.statement.completed"].includes(
        event.event_name as string,
      ),
    );

describe("TC-REL-DB-009-010 a failed Ticket read is a 503 or 500, never a 404 or an empty 200 (API-TKT-001 / 002, REL-DB-009, REL-DB-010, SPEC-110 §50 / §51)", () => {
  const seedOne = async () => {
    const owner = await seedOwner(admin);
    return { owner, ticket: await ticketOf(await entryOrder(owner)) };
  };

  it("TC-REL-DB-009-010 (a) a Pool that cannot connect is 503 DATABASE_TEMPORARY_FAILURE retryable for the list and the detail, with no data", async () => {
    const { owner, ticket } = await seedOne();
    const port = await new Promise<number>((resolve) => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const free = typeof address === "object" && address ? address.port : 0;
        server.close(() => resolve(free));
      });
    });
    const pool = new Pool({
      host: "127.0.0.1",
      port,
      user: "app_api_runtime",
      database: "synthetic",
      connectionTimeoutMillis: 500,
    });
    pool.on("error", () => undefined);
    try {
      for (const read of ["list", "detail"] as const) {
        const res = await run(appFor(owner, pool), read, ticket);
        expect(res.status, read).toBe(503);
        expect(res.headers.get("Cache-Control")).toBe(CACHE);
        const body = (await res.json()) as { data?: unknown; error: Record<string, unknown> };
        expect(body.error).toMatchObject({ code: "DATABASE_TEMPORARY_FAILURE", retryable: true });
        expect(body).not.toHaveProperty("data");
      }
    } finally {
      await pool.end();
    }
  });

  for (const read of ["list", "detail"] as const)
    it(`TC-REL-DB-009-010 (b) with app.entry_tickets locked and a short statement_timeout the ${read} is 503 with one timeout observation under ${QUERY_NAMES[read]}, and the pool answers once the lock is gone`, async () => {
      const { owner, ticket } = await seedOne();
      const application = `r39x-5b-${read}-timeout`;
      const pool = runtimePool(url as string, ca, 2, {
        statementMs: 1500,
        lockMs: 0,
        applicationName: application,
      });
      try {
        const events: LogEvent[] = [];
        observeDatabase(pool, { log: (event) => events.push(event) });
        const app = appFor(owner, pool);
        const res = await readBlockedBy(
          admin,
          "app.entry_tickets",
          application,
          () => run(app, read, ticket),
          connect,
        );
        expect(res.status).toBe(503);
        const text = await res.text();
        expect(JSON.parse(text)).toMatchObject({
          error: { code: "DATABASE_TEMPORARY_FAILURE" },
        });
        expect(text).not.toContain(ticket);
        expect(events.filter((e) => e.event_name === "reliability.timeout.occurred")).toEqual([
          expect.objectContaining({
            query_name: QUERY_NAMES[read],
            sqlstate: "57014",
            failure_class: "TEMPORARY_FAILURE",
          }),
        ]);
        expect(JSON.stringify(events)).not.toContain("canceling statement");
        expect((await run(app, read, ticket)).status).toBe(200);
      } finally {
        await pool.end();
      }
    });

  for (const read of ["list", "detail"] as const)
    for (const [label, code] of STATEMENT_FAULTS)
      it(`TC-REL-DB-009-010 (c) the ${read} statement fails with ${label}: temporary is 503, any other 500, recorded once under ${QUERY_NAMES[read]} with no reference or SQL`, async () => {
        const { owner, ticket } = await seedOne();
        const fault = failingStatement(runtime.pool, /entry_tickets/i, sqlstateError(code));
        const lines = captureDatabaseLog(fault.pool);
        const before = await rewriteFingerprint(admin);
        const res = await run(appFor(owner, fault.pool), read, ticket);
        const temporary = code === undefined || ["57014", "08006", "40001"].includes(code);
        expect(res.status).toBe(temporary ? 503 : 500);
        const text = await res.text();
        expect(JSON.parse(text)).toMatchObject({
          error: { code: temporary ? "DATABASE_TEMPORARY_FAILURE" : "INTERNAL_ERROR" },
        });
        expect(JSON.parse(text)).not.toHaveProperty("data");
        expect(fault.fired()).toBe(1);
        expect(await rewriteFingerprint(admin)).toEqual(before);
        expect(databaseEventsOf(lines)).toEqual([
          expect.objectContaining({ result: "FAILED", query_name: QUERY_NAMES[read] }),
        ]);
        const logged = lines.join("\n");
        expect(logged).not.toContain("synthetic-owner-order-fault");
        expect(logged).not.toContain(ticket);
        expect(logged).not.toContain(owner.ref);
        expect(logged).not.toMatch(/select|from app\./i);
        expect(text).not.toContain("synthetic-owner-order-fault");
      });
});
