import {
  type NotificationEnqueueInput,
  notificationBusinessCauseKey,
  notificationEnqueueInputSchema,
} from "@off-r39x/application/notification";
import { DrizzleQueryError, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PoolClient } from "pg";
import { notificationRequests } from "./schema/cross-functional.ts";

// Notification Request enqueue (SPEC-100 §42, SPEC-120 §8.1-§8.3; DB-XFN-001, EML-GEN-001..004, EML-DB-001..003).
// The adapter of the PR-S0-5 port (packages/application/src/notification.ts).
//
// It works on the caller's Business transaction, as `insertAuditEvent` and `claimTransportIdempotency` do: it never
// opens a connection or a transaction, never retries and never logs, and makes no Resend, Neon Auth or Stripe call
// (EML-GEN-002). The reselect is a Drizzle builder statement over the table declaration (DEV-DB-004); only its
// comparison is an SQL fragment, with every value bound. The INSERT is an `sql` template over the declaration's
// identifiers that names only the columns it writes (a DEV-DB-004 exception for the column grants of migration 0020,
// explained in enqueueNotificationRequest), with every value bound. A failure from PostgreSQL is rethrown as the
// driver's own error so that `transaction()` can classify it by SQLSTATE and retry the whole callback. The input is checked
// before anything reaches the database, and a rejection names no value. The Email delivery Job of SPEC-120 §8.1
// step 6 is not written here: app.email_delivery_jobs comes with PR-L3-1, which adds it to the same transaction by
// this function's Business Cause key.

/**
 * `created`: a new PENDING row. `existing`: a row of the same Business Cause with the same type, recipient, source
 * Order / Reservation and render context already exists, whatever its state (no resend, no source re-run).
 * `conflict`: a row of the same Business Cause holds different content; it is left unchanged (EML-GEN-004) and the
 * caller tracks the Consistency Failure (SPEC-120 §8.3; the Case is opened once UCR-150-004 defines its dedupe key,
 * plan U-4). The Business Cause key is the UUIDv5 of SPEC-120 §8.2, not an Internal ID.
 */
export type NotificationEnqueueResult = {
  readonly status: "created" | "existing" | "conflict";
  readonly businessCauseKey: string;
};

// drizzle-orm wraps driver errors in DrizzleQueryError (SQL text and bound values in its message, SQLSTATE on
// `cause`). Rethrow the driver's own error, as insertAuditEvent and the Profile repository do.
function driverError(error: unknown): unknown {
  return error instanceof DrizzleQueryError && error.cause !== undefined ? error.cause : error;
}

/**
 * Inserts the PENDING Notification Request of `input` on the caller's transaction, or converges on the row of the
 * same Business Cause (DB-XFN-001). The INSERT ... ON CONFLICT DO NOTHING waits for a concurrent transaction that
 * holds the same key; the reselect is a separate statement, so under READ COMMITTED it sees that transaction's
 * committed row (the reason of SPEC-100 `DB-AUTH-003`). A reselect that finds nothing is an error, never a second
 * INSERT.
 *
 * The INSERT names the Business Cause key, the type, the recipient, the state and the render context, and a source
 * column only when its value is set (an Entry cause has no Reservation, a cancellation may have no Order); the other
 * columns keep their defaults, and an omitted source stays NULL. DEV-DB-004 exception: app_api_runtime holds INSERT on
 * a few columns only (migration 0020, SEC-DB-001; no source_reservation_id yet), and PostgreSQL asks for the privilege
 * of every listed column, including one written as `default` or NULL, which Drizzle's insert lists for every column
 * (42501). The precedents are claimTransportIdempotency (0005) and the Consistency Review Case INSERT (0012).
 *
 * Runtime privileges as of migration 0020: only app_api_runtime may INSERT here (app_email_runtime and
 * app_reconciliation_runtime hold no INSERT on the table), and only for causes without a Reservation. An input with a
 * Reservation (KARAOKE_RESERVATION_CONFIRMED, KARAOKE_RESERVATION_CANCELED, ORDER_REFUND_SUCCEEDED with a Reservation)
 * lists source_reservation_id and is refused with 42501 on that connection; the PR that adds such a caller grants
 * INSERT (source_reservation_id) in its own migration.
 */
export async function enqueueNotificationRequest(
  tx: PoolClient,
  input: NotificationEnqueueInput,
): Promise<NotificationEnqueueResult> {
  const parsed = notificationEnqueueInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid notification request input");
  const checked = parsed.data;
  const businessCauseKey = notificationBusinessCauseKey(checked);
  const t = notificationRequests;
  const db = drizzle(tx);
  try {
    // Identifiers come from the table declaration (the column list is unqualified, as INSERT requires); every value is
    // bound, bigint and jsonb with a cast. It is sent in array row mode, as every Drizzle statement of the transaction is.
    const written = [
      sql`${sql.identifier(t.businessCauseKey.name)}`,
      sql`${sql.identifier(t.notificationType.name)}`,
      sql`${sql.identifier(t.recipientProfileId.name)}`,
    ];
    const values = [
      sql`${businessCauseKey}`,
      sql`${checked.notificationType}`,
      sql`${checked.recipientProfileId.toString()}::bigint`,
    ];
    if (checked.sourceOrderId !== null) {
      written.push(sql`${sql.identifier(t.sourceOrderId.name)}`);
      values.push(sql`${checked.sourceOrderId.toString()}::bigint`);
    }
    if (checked.sourceReservationId !== null) {
      written.push(sql`${sql.identifier(t.sourceReservationId.name)}`);
      values.push(sql`${checked.sourceReservationId.toString()}::bigint`);
    }
    written.push(
      sql`${sql.identifier(t.state.name)}`,
      sql`${sql.identifier(t.renderContext.name)}`,
    );
    values.push(sql`${"PENDING"}`, sql`${JSON.stringify(checked.renderContext)}::jsonb`);
    const insert = new PgDialect().sqlToQuery(
      sql`INSERT INTO ${t} (${sql.join(written, sql`, `)})
          VALUES (${sql.join(values, sql`, `)})
          ON CONFLICT (${sql.identifier(t.businessCauseKey.name)}) DO NOTHING
          RETURNING ${sql.identifier(t.businessCauseKey.name)}`,
    );
    const inserted = (
      await tx.query<[string]>({ text: insert.sql, rowMode: "array" }, insert.params)
    ).rows;
    if (inserted.length === 1) return { status: "created", businessCauseKey };
    // SPEC-120 §8.3: the existing row is compared on the type, the recipient, the source relation and the render
    // context. jsonb equality compares JSON values, independent of key order and whitespace, so it is the
    // deterministic context comparison of §8.3. The template version is pinned on the delivery Job (SPEC-120 §39),
    // not on this row.
    const existing = await db
      .select({
        same: sql<boolean>`(${t.notificationType} = ${checked.notificationType} AND ${t.recipientProfileId} = ${checked.recipientProfileId} AND ${t.sourceOrderId} IS NOT DISTINCT FROM ${checked.sourceOrderId}::bigint AND ${t.sourceReservationId} IS NOT DISTINCT FROM ${checked.sourceReservationId}::bigint AND ${t.renderContext} = ${JSON.stringify(checked.renderContext)}::jsonb)`,
      })
      .from(t)
      .where(eq(t.businessCauseKey, businessCauseKey));
    const row = existing[0];
    if (existing.length !== 1 || row === undefined)
      throw new Error("Notification request reselect cardinality violation");
    return { status: row.same ? "existing" : "conflict", businessCauseKey };
  } catch (error) {
    throw driverError(error);
  }
}
