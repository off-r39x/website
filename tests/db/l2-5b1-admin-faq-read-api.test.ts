// PR-L2-5b-1 C1 (TC-API-ADM-CNT-003-004, TC-API-ADM-CNT-004-002, TC-API-ADM-CNT-003-005, G3 / G4 on a real PostgreSQL 17):
// API-ADM-CNT-003 / 004 from an HTTP request to the database (SPEC-110 §46, §46.1 item 9, §48.3.9, §10, §12, §50, §51,
// API-ADM-READ-002). Written before the repository, the routes and the schemas exist, so each case fails until PR-L2-5b-1
// C3 / C4. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only.
import { createServer } from "node:net";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineListCursor, listCursorBinding } from "../../apps/api/src/api/pagination.ts";
import {
  DETAIL_KEYS,
  issueFaqCursor,
  LIST_ITEM_KEYS,
  LIST_KEY,
  MAX_REF,
  NIL_REF,
  openFaqCursor,
  ref,
} from "../harness/api/faq-rig.ts";
import {
  corruptFaq,
  type FaqAdminDatabase,
  type FaqSeed,
  faqAdminApp,
  openFaqAdminDatabase,
  seedFaqs,
} from "../harness/db/faq-admin.ts";
import { runtimePool } from "../harness/db/order-release-fixtures.ts";
import {
  failingStatement,
  readBlockedBy,
  sqlstateError,
} from "../harness/db/owner-order-faults.ts";
import { snapshot } from "../harness/db/public-content-rows.ts";
import { setUpdatedAtMicros } from "../harness/db/updated-at.ts";

vi.setConfig({ testTimeout: 60000 });

let db: FaqAdminDatabase;
beforeAll(async () => {
  db = await openFaqAdminDatabase();
});
afterAll(async () => {
  await db?.close();
});

const A = ref(0xa01);
const B = ref(0xa02);
const C = ref(0xa03);
const D = ref(0xa04);
const E = ref(0xa05);
const F = ref(0xa06);
// B and C tie on sort_order 1, F and A on 2: only public_ref orders each pair. Inserted out of order.
const SEEDS: FaqSeed[] = [
  { ref: F, state: "ARCHIVED", sortOrder: 2 },
  { ref: C, state: "ARCHIVED", sortOrder: 1 },
  { ref: E, state: "PUBLISHED", sortOrder: 2147483647 },
  { ref: B, state: "PUBLISHED", sortOrder: 1 },
  { ref: D, state: "DRAFT", sortOrder: 0 },
  { ref: A, state: "DRAFT", sortOrder: 2 },
];
const ORDER = [D, B, C, A, F, E];
const byRef = (faqRef: string): FaqSeed => SEEDS.find((seed) => seed.ref === faqRef) as FaqSeed;

type Item = Record<string, unknown> & { faq_ref: string };
type Page = { items: Item[]; page: { next_cursor: string | null; has_more: boolean } };
const pageOf = async (res: Response): Promise<Page> => {
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Page }).data;
};
const detailOf = async (res: Response): Promise<Item> => {
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Item }).data;
};
const refsOf = (page: Page) => page.items.map((item) => item.faq_ref);
async function walk(limit: number, filter = ""): Promise<string[]> {
  const app = faqAdminApp(db.runtime.pool);
  const refs: string[] = [];
  let query = `?limit=${limit}${filter}`;
  for (let guard = 0; guard < 20; guard++) {
    const page = await pageOf(await app.list(query));
    expect(page.items.length).toBeLessThanOrEqual(limit);
    expect(page.page.has_more).toBe(page.page.next_cursor !== null);
    refs.push(...refsOf(page));
    if (page.page.next_cursor === null) return refs;
    query = `?limit=${limit}${filter}&cursor=${page.page.next_cursor}`;
  }
  throw new Error("the cursor never ended");
}
const assertFailure = async (res: Response, status: number, code: string, label = "") => {
  expect(res.status, label).toBe(status);
  const body = (await res.json()) as { data?: unknown; error: Record<string, unknown> };
  expect(body.error, label).toMatchObject({ code, retryable: status === 503 });
  expect(body, label).not.toHaveProperty("data");
};

describe("TC-API-ADM-CNT-003-004 the FAQ list holds every Publication State in sort_order, public_ref order and pages by a signed cursor bound to the Operation and the state (API-ADM-CNT-003, API-QRY-002, API-QRY-004, API-QRY-005, API-ADM-READ-002)", () => {
  beforeEach(async () => {
    await seedFaqs(db.admin, SEEDS);
  });

  it("TC-API-ADM-CNT-003-004 (a) DRAFT, PUBLISHED and ARCHIVED come back in order, each item with exactly six keys as stored, and nothing is written", async () => {
    const before = await snapshot(db.admin);
    const res = await faqAdminApp(db.runtime.pool).list();
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const page = await pageOf(res);
    expect(refsOf(page)).toEqual(ORDER);
    expect(page.page).toEqual({ next_cursor: null, has_more: false });
    const stored = await db.admin.query<{ ref: string; updated: string }>(
      `SELECT public_ref::text AS ref,
              to_char(date_trunc('milliseconds', updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated
         FROM app.faq_items`,
    );
    for (const item of page.items) {
      const seed = byRef(item.faq_ref);
      expect(Object.keys(item).sort()).toEqual(LIST_ITEM_KEYS);
      expect(item).toEqual({
        faq_ref: seed.ref,
        question: `Synthetic question ${seed.ref.slice(-2)}`,
        state: seed.state,
        sort_order: seed.sortOrder,
        published_at: seed.state === "DRAFT" ? null : "2030-05-01T00:00:00.000Z",
        updated_at: stored.rows.find((row) => row.ref === seed.ref)?.updated,
      });
    }
    expect(await snapshot(db.admin)).toEqual(before);
  });

  it("TC-API-ADM-CNT-003-004 (b) state filters in the query, and a walk one and two at a time shows every row once", async () => {
    const before = await snapshot(db.admin);
    for (const state of ["DRAFT", "PUBLISHED", "ARCHIVED"] as const) {
      const expected = ORDER.filter((faqRef) => byRef(faqRef).state === state);
      expect(expected).toHaveLength(2);
      expect(await walk(100, `&state=${state}`), state).toEqual(expected);
      expect(await walk(1, `&state=${state}`), state).toEqual(expected);
    }
    for (const limit of [1, 2, 6]) expect(await walk(limit), `limit ${limit}`).toEqual(ORDER);
    expect(await snapshot(db.admin)).toEqual(before);
  });

  it("TC-API-ADM-CNT-003-004 (c) the cursor carries [sort_order] and the reference; another state, a changed token or a cursor of another Operation is 400 VALIDATION_FAILED", async () => {
    const app = faqAdminApp(db.runtime.pool);
    const first = await pageOf(await app.list("?limit=1"));
    const token = first.page.next_cursor as string;
    expect(openFaqCursor(token)).toEqual({ sortOrder: 0, faqRef: D });
    const filtered = await pageOf(await app.list("?limit=1&state=DRAFT"));
    const draftToken = filtered.page.next_cursor as string;
    const otherOperation = (operationId: string) =>
      defineListCursor({ operationId, keys: z.tuple([z.number().int()]) }).encode(
        LIST_KEY,
        { keys: [0], publicRef: D },
        listCursorBinding({ limit: 30 }),
      );
    const tampered = `${token.slice(0, 2)}${token[2] === "A" ? "B" : "A"}${token.slice(3)}`;
    for (const [label, query] of [
      ["state added", `?state=DRAFT&cursor=${token}`],
      ["state dropped", `?cursor=${draftToken}`],
      ["state changed", `?state=PUBLISHED&cursor=${draftToken}`],
      ["tampered", `?cursor=${tampered}`],
      ["announcement list", `?cursor=${otherOperation("API-ADM-CNT-009")}`],
      ["role list", `?cursor=${otherOperation("API-ADM-ROL-001")}`],
    ] as const)
      await assertFailure(await app.list(query), 400, "VALIDATION_FAILED", label);
    // Controls: another limit is good, and an issued position resumes after it.
    expect(refsOf(await pageOf(await app.list(`?limit=100&cursor=${token}`)))).toEqual(
      ORDER.slice(1),
    );
    const issued = issueFaqCursor({ sortOrder: 1, faqRef: B });
    expect(refsOf(await pageOf(await app.list(`?cursor=${issued}`)))).toEqual(ORDER.slice(2));
  });

  it("TC-API-ADM-CNT-003-004 (d) one statement reads the Event count and the rows", async () => {
    const watched = failingStatement(db.runtime.pool, /(?!)/, sqlstateError("XX000"));
    await pageOf(await faqAdminApp(watched.pool).list());
    const statements = watched.statements().filter((text) => /faq_items/.test(text));
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/events/);
  });

  it("TC-API-ADM-CNT-003-004 (e) no Event is an empty list and two Events are 500 INTERNAL_ERROR, with and without a state filter", async () => {
    await seedFaqs(db.admin, [], 0);
    expect(await pageOf(await faqAdminApp(db.runtime.pool).list())).toEqual({
      items: [],
      page: { next_cursor: null, has_more: false },
    });
    for (const seeds of [SEEDS, []]) {
      await seedFaqs(db.admin, seeds, 2);
      const before = await snapshot(db.admin);
      for (const query of ["", "?state=DRAFT"])
        await assertFailure(
          await faqAdminApp(db.runtime.pool).list(query),
          500,
          "INTERNAL_ERROR",
          query,
        );
      expect(await snapshot(db.admin)).toEqual(before);
    }
  });
});

describe("TC-API-ADM-CNT-004-002 the FAQ detail answers every Publication State, 404 for an unknown reference and 400 before the lookup for a nil one (API-ADM-CNT-004, SEC-AZ-008, SPEC-110 §9, §10)", () => {
  beforeEach(async () => {
    await seedFaqs(db.admin, SEEDS);
  });

  it("TC-API-ADM-CNT-004-002 (a) DRAFT, PUBLISHED and ARCHIVED details are the seven stored keys; updated_at and published_at are truncated to the millisecond", async () => {
    await setUpdatedAtMicros(db.admin, "app.faq_items", B, "2026-01-02T03:04:05.123999Z");
    await corruptFaq(db.admin, B, "published_at", "2026-01-01 00:00:00.999999+00");
    const before = await snapshot(db.admin);
    const app = faqAdminApp(db.runtime.pool);
    for (const faqRef of [D, B, C]) {
      const data = await detailOf(await app.read(faqRef));
      expect(Object.keys(data).sort()).toEqual(DETAIL_KEYS);
      expect(data).toMatchObject({
        faq_ref: faqRef,
        question: `Synthetic question ${faqRef.slice(-2)}`,
        answer: `Synthetic answer ${faqRef.slice(-2)}`,
        state: byRef(faqRef).state,
        sort_order: byRef(faqRef).sortOrder,
      });
    }
    expect(await detailOf(await app.read(B))).toMatchObject({
      updated_at: "2026-01-02T03:04:05.123Z",
      published_at: "2026-01-01T00:00:00.999Z",
    });
    expect((await detailOf(await app.read(D))).published_at).toBeNull();
    expect(await snapshot(db.admin)).toEqual(before);
  });

  it("TC-API-ADM-CNT-004-002 (b) an unknown reference is 404, an upper-case one is the same row, and nil, max and a non-UUID are 400 with no statement", async () => {
    const watched = failingStatement(db.runtime.pool, /(?!)/, sqlstateError("XX000"));
    const app = faqAdminApp(watched.pool);
    const sent = () => watched.statements().filter((text) => /faq_items/.test(text)).length;
    for (const faqRef of [NIL_REF, MAX_REF, "faq-1"])
      await assertFailure(await app.read(faqRef), 400, "VALIDATION_FAILED", faqRef);
    expect(sent()).toBe(0);
    expect((await detailOf(await app.read(B.toUpperCase()))).faq_ref).toBe(B);
    expect(sent()).toBe(1);
    await assertFailure(await app.read(ref(0xaff)), 404, "RESOURCE_NOT_FOUND");
  });

  it("TC-API-ADM-CNT-004-002 (c) with no Event the detail is 404 and with two Events it is 500, for a stored and an unknown reference", async () => {
    await seedFaqs(db.admin, [], 0);
    await assertFailure(await faqAdminApp(db.runtime.pool).read(B), 404, "RESOURCE_NOT_FOUND");
    await seedFaqs(db.admin, SEEDS, 2);
    const before = await snapshot(db.admin);
    for (const faqRef of [B, ref(0xaff)])
      await assertFailure(
        await faqAdminApp(db.runtime.pool).read(faqRef),
        500,
        "INTERNAL_ERROR",
        faqRef,
      );
    expect(await snapshot(db.admin)).toEqual(before);
  });
});

describe("TC-API-ADM-CNT-003-005 a temporary database failure of the FAQ reads is 503 DATABASE_TEMPORARY_FAILURE, never an empty list or a 404 (API-ADM-CNT-003, API-ADM-CNT-004, SPEC-110 §50, §51)", () => {
  beforeEach(async () => {
    await seedFaqs(db.admin, SEEDS);
  });

  it("TC-API-ADM-CNT-003-005 (a) a pool that cannot connect is 503 for the list and the detail", async () => {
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
      const app = faqAdminApp(pool);
      await assertFailure(await app.list(), 503, "DATABASE_TEMPORARY_FAILURE", "list");
      await assertFailure(await app.read(B), 503, "DATABASE_TEMPORARY_FAILURE", "detail");
    } finally {
      await pool.end();
    }
  });

  it("TC-API-ADM-CNT-003-005 (b) a statement_timeout (57014) behind an ACCESS EXCLUSIVE lock on app.faq_items is 503 for both, and the pool answers again after it", async () => {
    const application = "r39x-l2-5b1-faq-timeout";
    const pool = runtimePool(db.url, db.ca, 2, {
      statementMs: 1500,
      lockMs: 0,
      applicationName: application,
    });
    try {
      const app = faqAdminApp(pool);
      for (const [label, read] of [
        ["list", () => app.list()],
        ["detail", () => app.read(B)],
      ] as const) {
        const res = await readBlockedBy(db.admin, "app.faq_items", application, read, db.connect);
        await assertFailure(res, 503, "DATABASE_TEMPORARY_FAILURE", label);
      }
      expect(refsOf(await pageOf(await app.list()))).toEqual(ORDER);
    } finally {
      await pool.end();
    }
  });

  for (const [code, status, errorCode] of [
    ["08006", 503, "DATABASE_TEMPORARY_FAILURE"],
    ["40001", 503, "DATABASE_TEMPORARY_FAILURE"],
    ["57014", 503, "DATABASE_TEMPORARY_FAILURE"],
    ["XX000", 500, "INTERNAL_ERROR"],
  ] as const)
    it(`TC-API-ADM-CNT-003-005 (c) SQLSTATE ${code} on the read statement is ${status} ${errorCode} for both, with no raw error in the response`, async () => {
      const fault = failingStatement(db.runtime.pool, /faq_items/, sqlstateError(code));
      const app = faqAdminApp(fault.pool);
      for (const send of [() => app.list(), () => app.read(B)]) {
        const res = await send();
        const text = await res.clone().text();
        await assertFailure(res, status, errorCode, code);
        expect(text).not.toContain("synthetic-owner-order-fault");
      }
      expect(fault.fired()).toBe(2);
      expect(app.lines.join("\n")).not.toContain("synthetic-owner-order-fault");
    });
});
