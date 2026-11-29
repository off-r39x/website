// PR-L2-1b after #71: TC-DB-AUTH-001-010 (G1). provisionCurrentBusinessProfile builds its INSERT ... ON
// CONFLICT and its reselect from the Drizzle table declaration (DEV-DB-004), as the read and update of
// TC-API-007-010 do, and the statements keep their meaning: auth_subject is the only bound value of the INSERT, the
// conflict target is auth_subject and nothing is updated on conflict (DB-AUTH-001, AR-ID-004), the
// reselect is by the same subject, both run in one transaction, and a missing row is never re-created
// (REL-AUTH-005). PR-L2-1d: the reselect is one observation statement (DB-AUTH-003, REL-REC-016) that returns the
// Profile row or, when there is none, the number of resolved Cases of the Auth Subject taken in the same statement;
// with no row the Case of REL-AUTH-009 is opened in the same transaction (TC-REL-AUTH-009-004). No PostgreSQL: a
// recording pool answers in node-postgres's array row mode. What the database does with these statements
// (constraints, privileges, concurrency) is TC-DB-AUTH-001-004/005 and TC-REL-AUTH-009-001..003 on a real PG17.
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { createCurrentProfileRepository } from "../../packages/db/src/index.ts";

const SUBJECT = "00000000-0000-4000-8000-0000000000a1";
const REF = "00000000-0000-4000-8000-0000000000b1";
const CASE_REF = "00000000-0000-4000-8000-0000000000c1";
const REASON = "AUTH_PROFILE_RELATION_INCONSISTENT";
const PG_TIMESTAMP = "2026-01-02 03:04:05.678912+00";
const ISO = "2026-01-02T03:04:05.678Z";
const CONTROL = /^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)\b/;

type Sent = { text: string; values: unknown[] };
type QueryArgument = string | { text: string; rowMode?: string };

function textOf(query: QueryArgument): string {
  return typeof query === "string" ? query : query.text;
}
/** Lower case, no identifier quotes, single spaces: compares statements, not drizzle's formatting. */
function normalize(text: string): string {
  return text.replaceAll('"', "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Answers the n-th business statement with answers[n] (no rows once the list is used up). */
function recordingPool(answers: unknown[][][]) {
  const sent: Sent[] = [];
  const control: string[] = [];
  const answer = (query: QueryArgument, values: unknown[] = []) => {
    const text = textOf(query);
    if (CONTROL.test(text)) {
      control.push(text.split(" ")[0] ?? text);
      return { rows: [], rowCount: 0 };
    }
    const rows = answers[sent.length] ?? [];
    sent.push({ text, values });
    expect(typeof query === "string" ? undefined : query.rowMode).toBe("array");
    return { rows, rowCount: rows.length };
  };
  const client = {
    query: async (query: QueryArgument, values?: unknown[]) => answer(query, values),
    on: () => client,
    once: () => client,
    removeListener: () => client,
    release: () => undefined,
  };
  const pool = {
    query: async (query: QueryArgument, values?: unknown[]) => answer(query, values),
    connect: async () => client,
  };
  return { pool: pool as unknown as Pool, sent, control };
}

const INSERT =
  /^insert into app\.business_profiles \(id, public_ref, auth_subject, display_name, created_at, updated_at\) values \(default, default, \$1, default, default, default\) on conflict \(auth_subject\) do nothing returning public_ref, display_name, updated_at$/;
const FORBIDDEN = /\b(delete|do update|for update|for share|for no key update|for key share)\b/;

/** Table-qualified column names (`app.business_profiles.auth_subject`) are drizzle's formatting, not the meaning. */
const unqualified = (text: string): string =>
  normalize(text).replace(/\b(app\.)?(business_profiles|consistency_review_cases)\.(?=\w)/g, "");

/**
 * The observation statement of DB-AUTH-003 / REL-REC-016: ONE statement (one snapshot) that selects the Profile row
 * of the Auth Subject and, when there is none (NOT EXISTS), counts the resolved Cases of the same reason and
 * subject. The bound values are `[subject, reason, subject, subject]`: the Profile select, the reason and subject of
 * the Case count, and the NOT EXISTS of the Profile.
 */
function expectObservation(sent: Sent | undefined): void {
  const text = unqualified(sent?.text ?? "");
  expect(text).toMatch(
    /select public_ref, display_name, updated_at, [^()]*from app\.business_profiles where auth_subject = \$1\b/,
  );
  expect(text).toMatch(/\bunion all\b/);
  expect(text).toMatch(/\bcount\(\*\)/);
  expect(text).toMatch(
    /from app\.consistency_review_cases where \(?reason_code = \$2 and auth_subject = \$3 and resolved_at is not null\)?/,
  );
  expect(text).toMatch(
    /having not exists \(select 1 from app\.business_profiles where auth_subject = \$4\)/,
  );
  expect(text).not.toMatch(FORBIDDEN);
  expect(sent?.values).toEqual([SUBJECT, REASON, SUBJECT, SUBJECT]);
}

describe("TC-DB-AUTH-001-010 provision statements come from the Drizzle table and keep their meaning (DEV-DB-004, DB-AUTH-001, DB-AUTH-003, AR-ID-004, REL-AUTH-005)", () => {
  it("created: one INSERT ... ON CONFLICT (auth_subject) DO NOTHING RETURNING the three columns, auth_subject the only value, inside BEGIN / COMMIT", async () => {
    const fake = recordingPool([[[REF, null, PG_TIMESTAMP]]]);
    expect(
      await createCurrentProfileRepository(fake.pool).provisionCurrentBusinessProfile(SUBJECT),
    ).toEqual({
      status: "created",
      profile: { publicRef: REF, displayName: null, updatedAt: ISO },
    });
    expect(fake.sent).toHaveLength(1);
    const text = normalize(fake.sent[0]?.text ?? "");
    expect(text).toMatch(INSERT);
    expect(text).not.toMatch(FORBIDDEN);
    expect(fake.sent[0]?.values).toEqual([SUBJECT]);
    expect(fake.control).toEqual(["BEGIN", "SET", "COMMIT"]);
  });

  it("existing: the INSERT returns no row, then one observation statement by the same subject in the same transaction returns the row unchanged and no Case is touched", async () => {
    const fake = recordingPool([[], [[REF, "synthetic name", PG_TIMESTAMP, null]]]);
    expect(
      await createCurrentProfileRepository(fake.pool).provisionCurrentBusinessProfile(SUBJECT),
    ).toEqual({
      status: "existing",
      profile: { publicRef: REF, displayName: "synthetic name", updatedAt: ISO },
    });
    expect(fake.sent).toHaveLength(2);
    expect(normalize(fake.sent[0]?.text ?? "")).toMatch(INSERT);
    expect(fake.sent[0]?.values).toEqual([SUBJECT]);
    expectObservation(fake.sent[1]);
    for (const statement of fake.sent) {
      expect(normalize(statement.text)).not.toMatch(FORBIDDEN);
      expect(normalize(statement.text)).not.toMatch(/insert into app\.consistency_review_cases/);
    }
    expect(fake.control).toEqual(["BEGIN", "SET", "COMMIT"]);
  });

  it("an observation statement without exactly one usable row is never answered as a result, never re-inserts and never opens a Case (REL-AUTH-005)", async () => {
    for (const observation of [
      [],
      [
        [REF, null, PG_TIMESTAMP, null],
        [REF, null, PG_TIMESTAMP, null],
      ],
      [[null, null, null, null]],
      [[null, null, null, -1]],
      [[null, null, null, 1.5]],
    ]) {
      const fake = recordingPool([[], observation]);
      await expect(
        createCurrentProfileRepository(fake.pool).provisionCurrentBusinessProfile(SUBJECT),
      ).rejects.toThrow("Business Profile reselect cardinality violation");
      expect(fake.sent).toHaveLength(2);
      expect(fake.sent.filter((statement) => /insert into/i.test(statement.text))).toHaveLength(1);
      expect(fake.control).not.toContain("COMMIT");
    }
  });

  // As TC-API-007-010: updated_at keeps the year node-postgres's timestamptz parser reads.
  it.each([
    ["0001-01-02 03:04:05.678912+00", "0001-01-02T03:04:05.678Z"],
    ["2026-01-02 03:04:05.678912+09", "2026-01-01T18:04:05.678Z"],
  ])("updated_at %s keeps its year and instant: %s", async (pgText, iso) => {
    const created = await createCurrentProfileRepository(
      recordingPool([[[REF, null, pgText]]]).pool,
    ).provisionCurrentBusinessProfile(SUBJECT);
    expect(created).toEqual({
      status: "created",
      profile: { publicRef: REF, displayName: null, updatedAt: iso },
    });
    const existing = await createCurrentProfileRepository(
      recordingPool([[], [[REF, null, pgText, null]]]).pool,
    ).provisionCurrentBusinessProfile(SUBJECT);
    expect(existing).toEqual({
      status: "existing",
      profile: { publicRef: REF, displayName: null, updatedAt: iso },
    });
  });
});

describe("TC-REL-AUTH-009-004 a subject without a row opens a Consistency Review Case in the same transaction and never re-creates the Profile (DB-AUTH-003, REL-AUTH-009, REL-AUTH-005, REL-REC-016, DEV-DB-004)", () => {
  it.each([
    [0, 1],
    [2, 3],
  ])(
    "%i resolved Cases: the observation reports the count and the Case INSERT ... ON CONFLICT (dedupe_key) DO NOTHING carries epoch-%i, then COMMIT",
    async (resolved, epoch) => {
      const fake = recordingPool([[], [[null, null, null, resolved]], [[CASE_REF]]]);
      expect(
        await createCurrentProfileRepository(fake.pool).provisionCurrentBusinessProfile(SUBJECT),
      ).toEqual({
        status: "review_required",
        review: { status: "opened", caseRef: CASE_REF, resolved: false, epoch },
      });
      expect(fake.sent).toHaveLength(3);
      expect(normalize(fake.sent[0]?.text ?? "")).toMatch(INSERT);
      expectObservation(fake.sent[1]);
      expect(normalize(fake.sent[2]?.text ?? "")).toMatch(
        /^insert into app\.consistency_review_cases \(.*\) values \(.*\) on conflict \(dedupe_key\) do nothing returning public_ref$/,
      );
      expect(fake.sent[2]?.values).toContain(
        `r150:${REASON}:auth_subject:${SUBJECT}:epoch-${epoch}`,
      );
      expect(fake.sent[2]?.values).toContain(REASON);
      expect(fake.sent[2]?.values).toContain(SUBJECT);
      for (const statement of fake.sent) expect(normalize(statement.text)).not.toMatch(FORBIDDEN);
      // The Profile is written once only: no second INSERT, no DELETE, no DO UPDATE, no row lock.
      expect(
        fake.sent.filter((statement) =>
          /^insert into app\.business_profiles /.test(normalize(statement.text)),
        ),
      ).toHaveLength(1);
      expect(fake.control).toEqual(["BEGIN", "SET", "COMMIT"]);
    },
  );

  it("a Case that already exists (resolved or not) is existing after one reselect by the dedupe key, still in the same transaction", async () => {
    const fake = recordingPool([[], [[null, null, null, 1]], [], [[CASE_REF, true]]]);
    expect(
      await createCurrentProfileRepository(fake.pool).provisionCurrentBusinessProfile(SUBJECT),
    ).toEqual({
      status: "review_required",
      review: { status: "existing", caseRef: CASE_REF, resolved: true, epoch: 2 },
    });
    expect(fake.sent).toHaveLength(4);
    expect(fake.sent[3]?.values).toEqual([`r150:${REASON}:auth_subject:${SUBJECT}:epoch-2`]);
    expect(fake.control).toEqual(["BEGIN", "SET", "COMMIT"]);
  });

  it("an upper case subject is given to the Case in canonical lower case, so the dedupe key is lower case (REL-REC-016)", async () => {
    const fake = recordingPool([[], [[null, null, null, 0]], [[CASE_REF]]]);
    const result = await createCurrentProfileRepository(fake.pool).provisionCurrentBusinessProfile(
      SUBJECT.toUpperCase(),
    );
    expect(result.status).toBe("review_required");
    const values = fake.sent[2]?.values ?? [];
    expect(values).toContain(`r150:${REASON}:auth_subject:${SUBJECT}:epoch-1`);
    expect(values).toContain(SUBJECT);
    expect(values).not.toContain(SUBJECT.toUpperCase());
  });

  it("the observation is one statement of three SELECTs at most: the Profile select, the resolved Case count and the NOT EXISTS gate of the Profile", async () => {
    const fake = recordingPool([[], [[null, null, null, 0]], [[CASE_REF]]]);
    await createCurrentProfileRepository(fake.pool).provisionCurrentBusinessProfile(SUBJECT);
    const text = unqualified(fake.sent[1]?.text ?? "");
    expect(text.match(/\bselect\b/g)?.length).toBe(3);
    expect(text).toMatch(/\bunion all\b/);
    expect(text).toMatch(/\bhaving not exists \(select 1 from app\.business_profiles\b/);
  });
});
