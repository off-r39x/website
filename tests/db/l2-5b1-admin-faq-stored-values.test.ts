// PR-L2-5b-1 C1 (TC-API-ADM-CNT-003-007, TC-API-ADM-CNT-004-003, G3 / G4 on a real PostgreSQL 17): a stored value the
// response schema of API-ADM-CNT-003 / 004 cannot carry makes the whole answer 500 INTERNAL_ERROR (SPEC-110 §41
// API-ADM-READ-004 items 1 and 4, UCR-110-031, §9, §10), and no Audit is written for it, not in another transaction either; question and answer are not inspected. The bad values are written on
// the administrator connection (nothing is added to production code). Written before the repository, the routes and the
// schemas exist. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NIL_REF, ref } from "../harness/api/faq-rig.ts";
import {
  corruptFaq,
  type FaqAdminDatabase,
  type FaqSeed,
  faqAdminApp,
  openFaqAdminDatabase,
  seedFaqs,
} from "../harness/db/faq-admin.ts";
import { snapshot } from "../harness/db/public-content-rows.ts";

vi.setConfig({ testTimeout: 60000 });

let db: FaqAdminDatabase;
beforeAll(async () => {
  db = await openFaqAdminDatabase();
});
afterAll(async () => {
  await db?.close();
});

const FIRST = ref(0xa01);
const TARGET = ref(0xa02);
const LAST = ref(0xa03);
const QUESTION = "synthetic-faq-question-marker";
const ANSWER = "synthetic-faq-answer-marker";
const SEEDS: FaqSeed[] = [
  { ref: FIRST, state: "DRAFT", sortOrder: 1, question: QUESTION, answer: ANSWER },
  { ref: TARGET, state: "PUBLISHED", sortOrder: 2, question: QUESTION, answer: ANSWER },
  { ref: LAST, state: "DRAFT", sortOrder: 3, question: QUESTION, answer: ANSWER },
];
// Texts that would betray a stored value in a response or in the Application Log.
const LEAKS = [QUESTION, ANSWER, "infinity", "10000-01-01", "0044-", "out-of-range"];

// `snapshot()` does not hold app.audit_events: a 500 writes no Audit either (API-ADM-READ-004 item 4).
const auditRows = async (): Promise<number> =>
  (await db.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM app.audit_events")).rows[0]
    ?.n as number;

type Column = Parameters<typeof corruptFaq>[2];
type Bad = [label: string, column: Column, value: string | null];
const BAD: Bad[] = [
  ["sort_order -1", "sort_order", "-1"],
  ["published_at infinity", "published_at", "infinity"],
  ["published_at -infinity", "published_at", "-infinity"],
  ["updated_at BC", "updated_at", "0044-03-15 12:00:00+00 BC"],
  ["updated_at year 10000", "updated_at", "10000-01-01 00:00:00+00"],
  ["PUBLISHED with published_at NULL", "published_at", null],
];

const assertStoredValueFailure = async (res: Response, label: string) => {
  expect(res.status, label).toBe(500);
  const text = await res.text();
  const body = JSON.parse(text) as { data?: unknown; error: Record<string, unknown> };
  expect(body.error, label).toMatchObject({
    code: "INTERNAL_ERROR",
    retryable: false,
    details: null,
  });
  expect(body, label).not.toHaveProperty("data");
  for (const leak of [...LEAKS, NIL_REF, "sort_order"])
    expect(text, `${label} response ${leak}`).not.toContain(leak);
};
const assertNoLeakInLog = (lines: string[], label: string) => {
  const logged = lines.join("\n");
  for (const leak of LEAKS) expect(logged, `${label} log ${leak}`).not.toContain(leak);
};

describe("TC-API-ADM-CNT-003-007 one stored value outside the response schema fails the whole list page with 500, never a page without that row (API-ADM-CNT-003, API-ADM-READ-004, SPEC-110 §9, §10)", () => {
  beforeEach(async () => {
    await seedFaqs(db.admin, SEEDS);
  });

  for (const [label, column, value] of [...BAD, ["public_ref nil", "public_ref", NIL_REF] as Bad])
    it(`TC-API-ADM-CNT-003-007 (a) ${label}: the list is 500 INTERNAL_ERROR with no item and no stored value, nothing is written, and a filter that excludes the row is 200`, async () => {
      await corruptFaq(db.admin, TARGET, column, value);
      const before = await snapshot(db.admin);
      const audits = await auditRows();
      const app = faqAdminApp(db.runtime.pool);
      for (const query of ["", "?state=PUBLISHED"])
        await assertStoredValueFailure(await app.list(query), `${label} ${query}`);
      expect(await auditRows(), label).toBe(audits);
      const other = await app.list("?state=DRAFT");
      expect(other.status).toBe(200);
      expect(
        ((await other.clone().json()) as { data: { items: { faq_ref: string }[] } }).data.items.map(
          (item) => item.faq_ref,
        ),
      ).toEqual([FIRST, LAST]);
      // The Application Log of the refusals (the 200 above logs no FAQ value either).
      assertNoLeakInLog(app.lines, label);
      expect(await snapshot(db.admin)).toEqual(before);
    });

  it("TC-API-ADM-CNT-003-007 (b) a page is 500 when the bad row is in it or is its limit + 1-th (lookahead) row, and 200 when it is neither, on the first page and after a cursor", async () => {
    // LAST is the third row: beyond the lookahead of limit=1, the lookahead of limit=2, inside the page of limit=3.
    await corruptFaq(db.admin, LAST, "published_at", "infinity");
    const before = await snapshot(db.admin);
    const audits = await auditRows();
    const app = faqAdminApp(db.runtime.pool);
    const first = await app.list("?limit=1");
    expect(first.status, "neither").toBe(200);
    const { items, page } = (
      (await first.json()) as {
        data: { items: { faq_ref: string }[]; page: { next_cursor: string; has_more: boolean } };
      }
    ).data;
    expect(items.map((item) => item.faq_ref)).toEqual([FIRST]);
    expect(page.has_more).toBe(true);
    for (const [label, query] of [
      ["lookahead of the first page", "?limit=2"],
      ["inside the first page", "?limit=3"],
      ["lookahead after a cursor", `?limit=1&cursor=${page.next_cursor}`],
      ["inside the page after a cursor", `?limit=2&cursor=${page.next_cursor}`],
    ] as const)
      await assertStoredValueFailure(await app.list(query), label);
    expect(await auditRows()).toBe(audits);
    assertNoLeakInLog(app.lines, "lookahead");
    expect(await snapshot(db.admin)).toEqual(before);
  });

  it("TC-API-ADM-CNT-003-007 (c) surrounding white space, TAB, an over-long question and a 5001 code point answer are not inspected: 200 with the stored value unchanged", async () => {
    const spaced = "  前後の空白\tTAB ";
    const long = "あ".repeat(201);
    await corruptFaq(db.admin, FIRST, "question", spaced);
    await corruptFaq(db.admin, TARGET, "question", long);
    await corruptFaq(db.admin, TARGET, "answer", "あ".repeat(5001));
    const res = await faqAdminApp(db.runtime.pool).list();
    expect(res.status).toBe(200);
    const items = ((await res.json()) as { data: { items: { question: string }[] } }).data.items;
    expect(items.map((item) => item.question)).toEqual([spaced, long, QUESTION]);
  });
});

describe("TC-API-ADM-CNT-004-003 a stored value outside the response schema is 500 for the detail until it is corrected; question and answer are returned as stored (API-ADM-CNT-004, API-ADM-READ-004, SPEC-110 §10)", () => {
  beforeEach(async () => {
    await seedFaqs(db.admin, SEEDS);
  });

  const GOOD_VALUES: Partial<Record<Column, string>> = {
    sort_order: "2",
    published_at: "2030-05-01 00:00:00+00",
    updated_at: "2026-12-01 00:00:00+00",
  };
  for (const [label, column, value] of BAD)
    it(`TC-API-ADM-CNT-004-003 (a) ${label}: 500 INTERNAL_ERROR with no stored value and no write; the corrected row is 200`, async () => {
      await corruptFaq(db.admin, TARGET, column, value);
      const before = await snapshot(db.admin);
      const audits = await auditRows();
      const app = faqAdminApp(db.runtime.pool);
      await assertStoredValueFailure(await app.read(TARGET), label);
      expect(await auditRows(), label).toBe(audits);
      assertNoLeakInLog(app.lines, label);
      expect(await snapshot(db.admin)).toEqual(before);
      await corruptFaq(db.admin, TARGET, column, GOOD_VALUES[column] as string);
      expect((await app.read(TARGET)).status).toBe(200);
    });

  const dataOf = async (faqRef: string) => {
    const res = await faqAdminApp(db.runtime.pool).read(faqRef);
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Record<string, unknown> }).data;
  };

  it("TC-API-ADM-CNT-004-003 (b) the last microsecond of year 9999 is 200 with milliseconds, and a DRAFT or ARCHIVED row with published_at NULL is 200", async () => {
    await corruptFaq(db.admin, TARGET, "published_at", "9999-12-31 23:59:59.999999+00");
    expect((await dataOf(TARGET)).published_at).toBe("9999-12-31T23:59:59.999Z");
    expect((await dataOf(FIRST)).published_at).toBeNull();
    await db.admin.query(
      "UPDATE app.faq_items SET state = 'ARCHIVED' WHERE public_ref = $1::uuid",
      [LAST],
    );
    expect(await dataOf(LAST)).toMatchObject({ state: "ARCHIVED", published_at: null });
  });

  it("TC-API-ADM-CNT-004-003 (c) surrounding white space, TAB and a 5001 code point answer are returned exactly as stored", async () => {
    const question = "  前後の空白\tTAB ";
    const answer = "あ".repeat(5001);
    await corruptFaq(db.admin, TARGET, "question", question);
    await corruptFaq(db.admin, TARGET, "answer", answer);
    expect(await dataOf(TARGET)).toMatchObject({ question, answer });
  });
});
