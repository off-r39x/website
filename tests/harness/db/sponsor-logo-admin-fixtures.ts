import { randomBytes } from "node:crypto";
import type { Client, Pool, PoolClient } from "pg";

// PR-L2-5d-1 test harness for API-ADM-CNT-017 / 018 (SPEC-110 §47.1, §48.3.13; SPEC-100 §13.4 app.sponsor_logos of migration
// 0003). Synthetic rows only (reserved host names, invented sponsor names), written by the setup identity (the administrator
// connection), which can fix `created_at` and `updated_at` to the microsecond; the repository under test runs as app_api_runtime.
// Administrators and Events are made with the helpers of the role and public-content harnesses; this file adds the Logo rows an
// administration read looks at, reads them back in the wire format independently of the code under test, and counts the rows a
// read must not create. Nothing here is reachable from production code (production-no-tests).

export type LogoStateName = "DRAFT" | "PUBLISHED" | "ARCHIVED";

export interface LogoSeed {
  /** The Public Reference (lower-case canonical UUID). */
  ref: string;
  displayName?: string;
  imageUrl?: string;
  linkUrl?: string | null;
  sortOrder: number;
  state: LogoStateName;
  /** An instant with microseconds, UTC, `...Z`, or null. A PUBLISHED row needs one (ck_sponsor_logos_published_at). */
  publishedAt?: string | null;
  /** Instants with microseconds, UTC, `...Z` (the wire shows milliseconds; §10). */
  createdAt?: string;
  updatedAt?: string;
}

/** One Logo row written as the administrator connection; returns its Public Reference. */
export async function seedLogo(admin: Client, eventId: string, seed: LogoSeed): Promise<string> {
  const published =
    seed.publishedAt === undefined
      ? seed.state === "DRAFT"
        ? null
        : "2026-11-03T00:00:00.789123Z"
      : seed.publishedAt;
  await admin.query(
    `INSERT INTO app.sponsor_logos(public_ref, event_id, display_name, image_url, link_url, sort_order, state,
                                   published_at, created_at, updated_at)
     VALUES ($1::uuid, $2::bigint, $3, $4, $5, $6, $7, $8::timestamptz,
             coalesce($9::timestamptz, transaction_timestamp()), coalesce($10::timestamptz, transaction_timestamp()))`,
    [
      seed.ref,
      eventId,
      seed.displayName ?? `合成スポンサー ${seed.ref.slice(-3)}`,
      seed.imageUrl ?? `https://logos.example.com/${seed.ref.slice(-3)}.png`,
      seed.linkUrl === undefined ? `https://www.example.com/${seed.ref.slice(-3)}` : seed.linkUrl,
      seed.sortOrder,
      seed.state,
      published,
      seed.createdAt ?? null,
      seed.updatedAt ?? null,
    ],
  );
  return seed.ref;
}

/** A Logo as the database holds it, in the wire format (SPEC-110 §10: milliseconds, UTC, truncated, not rounded). */
export interface StoredLogo {
  ref: string;
  displayName: string;
  imageUrl: string;
  linkUrl: string | null;
  sortOrder: number;
  state: LogoStateName;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Microseconds, UTC: the stored `updated_at` (for the cases that tell a millisecond from a microsecond). */
  updatedAtMicro: string;
  /** Microseconds, UTC: the stored `published_at`, or null (for the cases that tell a kept one from a new one). */
  publishedAtMicro: string | null;
}

const WIRE = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const MICRO = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

/** Every Logo of the database, read back by the administrator in the wire format, in the order of `id`. */
export async function storedLogos(admin: Client): Promise<StoredLogo[]> {
  const rows = (
    await admin.query(
      `SELECT public_ref::text AS ref, display_name, image_url, link_url, sort_order, state,
              to_char(published_at AT TIME ZONE 'UTC', ${WIRE}) AS published_at,
              to_char(created_at AT TIME ZONE 'UTC', ${WIRE}) AS created_at,
              to_char(updated_at AT TIME ZONE 'UTC', ${WIRE}) AS updated_at,
              to_char(updated_at AT TIME ZONE 'UTC', ${MICRO}) AS updated_at_micro,
              to_char(published_at AT TIME ZONE 'UTC', ${MICRO}) AS published_at_micro
         FROM app.sponsor_logos ORDER BY id`,
    )
  ).rows as {
    ref: string;
    display_name: string;
    image_url: string;
    link_url: string | null;
    sort_order: number;
    state: LogoStateName;
    published_at: string | null;
    created_at: string;
    updated_at: string;
    updated_at_micro: string;
    published_at_micro: string | null;
  }[];
  return rows.map((row) => ({
    ref: row.ref,
    displayName: row.display_name,
    imageUrl: row.image_url,
    linkUrl: row.link_url,
    sortOrder: row.sort_order,
    state: row.state,
    publishedAt: row.published_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updatedAtMicro: row.updated_at_micro,
    publishedAtMicro: row.published_at_micro,
  }));
}

/** The §48.3.13 order: `sort_order ASC, public_ref ASC` (lower-case UUID text sorts as PostgreSQL's uuid does). */
export const expectedLogoOrder = (rows: readonly StoredLogo[]): StoredLogo[] =>
  [...rows].sort((a, b) =>
    a.sortOrder === b.sortOrder ? (a.ref < b.ref ? -1 : 1) : a.sortOrder - b.sortOrder,
  );

/** The wire detail (SPEC-110 §47.1, nine keys) of a stored row. */
export const wireLogo = (row: StoredLogo) => ({
  logo_ref: row.ref,
  display_name: row.displayName,
  image_url: row.imageUrl,
  link_url: row.linkUrl,
  sort_order: row.sortOrder,
  state: row.state,
  published_at: row.publishedAt,
  created_at: row.createdAt,
  updated_at: row.updatedAt,
});

/** How many rows the tables a read must not touch hold (a read leaves all of them as they were: OBS-AUD-013). */
export async function readSideCounts(
  admin: Client,
): Promise<{ logos: number; audits: number; records: number }> {
  return (
    await admin.query(
      `SELECT (SELECT count(*) FROM app.sponsor_logos)::int AS logos,
              (SELECT count(*) FROM app.audit_events)::int AS audits,
              (SELECT count(*) FROM app.idempotency_records)::int AS records`,
    )
  ).rows[0] as { logos: number; audits: number; records: number };
}

// ---- PR-L2-5d-2 / 5d-3: the Audit Events and the replay records of API-ADM-CNT-019 / 020 / 021 ------------------------

export const LOGO_MUTATION_OPERATIONS = [
  "API-ADM-CNT-019",
  "API-ADM-CNT-020",
  "API-ADM-CNT-021",
] as const;

/** Makes the runtime role unable to insert an Audit Event while `work` runs (FP.AUDIT.INSERT_FAILURE: 42501). */
export async function withoutAuditInsert<T>(admin: Client, work: () => Promise<T>): Promise<T> {
  await admin.query("REVOKE INSERT ON app.audit_events FROM app_api_runtime");
  try {
    return await work();
  } finally {
    await admin.query("GRANT INSERT ON app.audit_events TO app_api_runtime");
  }
}

/** Every column of every Audit Event as one JSON text, for the values that must not be copied there (OBS-AUD-006). */
export async function auditText(admin: Client): Promise<string> {
  return JSON.stringify(
    (await admin.query("SELECT to_jsonb(a) AS j FROM app.audit_events a ORDER BY a.id")).rows,
  );
}

/** Whether every Audit Event of the Logo carries the transaction timestamp of the row's named time column. */
export async function logoAuditSharesTransaction(
  admin: Client,
  logoRef: string,
  column: "created_at" | "updated_at" | "published_at",
  operationId: (typeof LOGO_MUTATION_OPERATIONS)[number],
): Promise<boolean> {
  const rows = (
    await admin.query(
      `SELECT (a.occurred_at = l.${column}) AS same FROM app.audit_events a
         JOIN app.sponsor_logos l ON l.public_ref::text = a.target_ref
        WHERE a.target_ref = $1 AND a.operation_id = $2`,
      [logoRef, operationId],
    )
  ).rows as { same: boolean }[];
  return rows.length > 0 && rows.every((row) => row.same);
}

/** Writes a value no write rule allows into one column, as the setup identity (`updated_at` is left as it is). */
export async function setLogoColumn(
  admin: Client,
  logoRef: string,
  column: "display_name" | "image_url" | "link_url" | "state",
  value: string | null,
): Promise<void> {
  const result = await admin.query(
    `UPDATE app.sponsor_logos SET ${column} = $2 WHERE public_ref = $1::uuid`,
    [logoRef, value],
  );
  if (result.rowCount !== 1) throw new Error("Expected exactly one Sponsor Logo");
}

/**
 * Writes one stored time as the setup identity (`infinity` and years past 9999 included: no CHECK holds the range); the other
 * columns are left as they are.
 */
export async function setLogoTime(
  admin: Client,
  logoRef: string,
  column: "published_at" | "updated_at",
  value: string,
): Promise<void> {
  const result = await admin.query(
    `UPDATE app.sponsor_logos SET ${column} = $2::timestamptz WHERE public_ref = $1::uuid`,
    [logoRef, value],
  );
  if (result.rowCount !== 1) throw new Error("Expected exactly one Sponsor Logo");
}

/**
 * A pool whose clients run COMMIT on PostgreSQL and then lose its answer (ECONNRESET, no SQLSTATE), so the outcome is unknown to
 * the caller although the change is durable (FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK; the frame level proxy cannot carry TLS).
 */
export function commitAcknowledgementLoss(pool: Pool) {
  let lost = 0;
  const lose = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, property) {
        const member: unknown = Reflect.get(target, property, target);
        if (typeof member !== "function") return member;
        if (property !== "query") return member.bind(target);
        return async (...args: unknown[]) => {
          const result = await Reflect.apply(member, target, args);
          if (args[0] === "COMMIT") {
            lost += 1;
            throw Object.assign(new Error("synthetic connection reset"), { code: "ECONNRESET" });
          }
          return result;
        };
      },
    });
  return {
    pool: { connect: async () => lose(await pool.connect()) } as unknown as Pool,
    lost: () => lost,
  };
}

export interface AuditConnectionLoss {
  /** The pool to give the repository under test. */
  pool: Pool;
  /** How many Audit inserts were answered with the connection failure (TST-FLT-001). */
  raised(): number;
}

/**
 * A pool whose clients lose the connection on the Audit Event insert only (FP.AUDIT.INSERT_FAILURE): that statement rejects with
 * a Node errno and no SQLSTATE (ECONNRESET), as the driver does when the socket is reset, and is not sent; every other statement
 * goes to PostgreSQL. transaction() discards the client, so the server rolls the transaction back, and types the failure as
 * DatabaseUnavailableError with this error as `cause`. A trigger cannot do this: what it raises carries a SQLSTATE.
 */
export function auditInsertConnectionLoss(pool: Pool): AuditConnectionLoss {
  let raised = 0;
  const lose = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, property) {
        const member: unknown = Reflect.get(target, property, target);
        if (typeof member !== "function") return member;
        if (property !== "query") return member.bind(target);
        return (...args: unknown[]) => {
          const [query] = args;
          const text = typeof query === "string" ? query : (query as { text?: string }).text;
          if (/^\s*insert\s+into\s+"?app"?\."?audit_events\b/i.test(text ?? "")) {
            raised += 1;
            return Promise.reject(
              Object.assign(new Error("synthetic connection reset"), { code: "ECONNRESET" }),
            );
          }
          return Reflect.apply(member, target, args);
        };
      },
    });
  return {
    pool: { connect: async () => lose(await pool.connect()) } as unknown as Pool,
    raised: () => raised,
  };
}

/**
 * Makes every row of `timing` on `table` sleep `seconds` inside the writer's transaction (below the 5 s statement timeout), so two
 * of them reach the 8 s transaction deadline of SPEC-150 section 9 during the second (FP.DB.INSIDE_STATEMENT). The trigger is
 * named after its own schema, so two can sit on one table. remove() waits for a sleeping statement.
 */
export async function installLogoWriteDelay(
  admin: Client,
  table: "app.audit_events" | "app.idempotency_records" | "app.sponsor_logos",
  timing: "BEFORE INSERT" | "BEFORE UPDATE" = "BEFORE INSERT",
  seconds = 4.5,
): Promise<{ remove(): Promise<void> }> {
  if (!(seconds > 0 && seconds < 5))
    throw new RangeError("seconds must be below the statement timeout");
  const schema = `r39x_delay_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE FUNCTION ${schema}.delay() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      PERFORM pg_sleep(${seconds});
      RETURN NEW;
    END
    $fn$;
    CREATE TRIGGER ${schema} ${timing} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${schema}.delay()`);
  return {
    remove: async () => {
      await admin.query(
        `DROP TRIGGER IF EXISTS ${schema} ON ${table}; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}

/** A pool whose `connect()` never settles on its `hangOn`-th call (the retry of transaction()), and connects through `pool` otherwise. */
export function hangingConnectPool(pool: Pool, hangOn: number) {
  let connects = 0;
  return {
    pool: {
      connect: async () => {
        connects += 1;
        if (connects === hangOn) return new Promise<never>(() => undefined);
        return pool.connect();
      },
    } as unknown as Pool,
    connects: () => connects,
  };
}
