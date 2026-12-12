import { randomUUID } from "node:crypto";
import type { Client, Pool } from "pg";
import * as database from "../../../packages/db/src/index.ts";
import * as idempotency from "../../../packages/db/src/transactions/idempotency.ts";
import type {
  OrderCancellationStoreLike,
  ReadRecordLike,
  TransportClaimLike,
} from "../api/order-cancel-rig.ts";
import type { CheckoutPaymentClosureRequest } from "../api/order-cancellation-double.ts";
import {
  type AttemptResult,
  type OrderStateValue,
  type Seeded,
  type SeededOrder,
  seedProfiles,
} from "./order-release-fixtures.ts";

// PR-L1-2e-3 test harness for API-ORD-002 on a real PostgreSQL 17 (SPEC-110 §30, SPEC-100 §20, §21, §43.1, SPEC-150
// REL-TMO-002, SPEC-170 TST-CON-001..003). Synthetic rows only, written by the setup identity (the administrator connection);
// the system under test runs as app_api_runtime. These helpers add to tests/harness/db/order-release-fixtures.ts (which is not
// changed): they change an Order seeded there (a Binding that is gone or inactive, a newer Attempt, a State written
// directly), read what a Provider port call can see from another connection, and read a Binding. Nothing here is
// reachable from production code (production-no-tests).

export type Who = Seeded & { readonly subject: string };

/** `count` Business Profiles with the Auth Subject the stub Principal source reports for each. */
export async function seedOwners(admin: Client, count: number): Promise<Who[]> {
  const profiles = await seedProfiles(admin, count);
  const rows = (
    await admin.query(
      "SELECT id::text AS id, auth_subject::text AS subject FROM app.business_profiles WHERE id = ANY($1::bigint[])",
      [profiles.map((profile) => profile.id)],
    )
  ).rows as { id: string; subject: string }[];
  return profiles.map((profile) => ({
    ...profile,
    subject: rows.find((row) => row.id === profile.id)?.subject ?? "",
  }));
}

export type ActiveBinding = { sessionId: string; attemptRef: string };

/** The active Payment Binding of an Order: its Session ID and the public_ref of its Checkout Attempt (undefined: none). */
export async function activeBindingOf(
  admin: Client,
  orderId: string,
): Promise<ActiveBinding | undefined> {
  const row = (
    await admin.query(
      `SELECT b.stripe_checkout_session_id AS session_id, a.public_ref::text AS attempt_ref
         FROM app.payment_bindings b JOIN app.checkout_attempts a ON a.id = b.checkout_attempt_id
        WHERE b.order_id = $1::bigint AND b.is_active`,
      [orderId],
    )
  ).rows[0] as { session_id: string; attempt_ref: string } | undefined;
  return row === undefined ? undefined : { sessionId: row.session_id, attemptRef: row.attempt_ref };
}

/** The Binding of an Order is made inactive (`is_active` and `deactivated_at` always agree, ck_payment_bindings_active). */
export async function deactivateBindings(admin: Client, orderId: string): Promise<void> {
  await admin.query(
    "UPDATE app.payment_bindings SET is_active = false, deactivated_at = now() WHERE order_id = $1::bigint",
    [orderId],
  );
}

/** The Binding rows of an Order are removed (a SUCCEEDED Attempt whose Checkout Binding does not exist). */
export async function removeBindings(admin: Client, orderId: string): Promise<void> {
  await admin.query("DELETE FROM app.payment_bindings WHERE order_id = $1::bigint", [orderId]);
}

/** A newer Checkout Attempt (the next attempt_no) is written, as another request would after the Provider was asked. */
export async function addAttempt(
  admin: Client,
  orderId: string,
  result: AttemptResult = "PENDING",
): Promise<string> {
  const row = (
    await admin.query(
      `INSERT INTO app.checkout_attempts(order_id, attempt_no, stripe_idempotency_key, creation_result)
       SELECT $1::bigint, coalesce(max(attempt_no), 0) + 1, $2, $3 FROM app.checkout_attempts WHERE order_id = $1::bigint
       RETURNING public_ref::text AS ref`,
      [orderId, `synthetic-idempotency-${randomUUID()}`, result],
    )
  ).rows[0] as { ref: string };
  return row.ref;
}

/** Sets the State of an Order directly (an Order written by the administrator, as the other fixtures do). */
export async function setOrderState(
  admin: Client,
  orderId: string,
  state: OrderStateValue,
): Promise<void> {
  await admin.query(
    `UPDATE app.orders SET state = $2,
            confirmed_at = CASE WHEN $2 = 'CONFIRMED' THEN now() ELSE confirmed_at END,
            terminal_at = CASE WHEN $2 IN ('PAYMENT_FAILED','CANCELED','EXPIRED') THEN now() ELSE terminal_at END
      WHERE id = $1::bigint`,
    [orderId, state],
  );
}

/** The runtime role's backends that are inside a transaction right now (REL-TMO-002, DB-TXN-003): `xact_start` is set. */
export async function runtimeBackendsInTransaction(admin: Client): Promise<number> {
  return Number(
    (
      await admin.query(
        `SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND usename = 'app_api_runtime'
            AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`,
      )
    ).rows[0].n,
  );
}

/** The replay records of a Profile for API-ORD-002 as the administrator reads them (digests as hex, references as text). */
export async function recordsOf(
  admin: Client,
  profileId: string,
): Promise<{ key_digest: string; result_ref_type: string; result_refs: string[] }[]> {
  return (
    await admin.query(
      `SELECT encode(key_digest, 'hex') AS key_digest, result_ref_type, result_refs::text[] AS result_refs
         FROM app.idempotency_records WHERE principal_profile_id = $1::bigint AND operation_id = 'API-ORD-002'
        ORDER BY id`,
      [profileId],
    )
  ).rows;
}

/** What a Provider port call saw from another connection (the administrator): one entry per call. */
export type PortObservation = {
  readonly request: CheckoutPaymentClosureRequest;
  /** Backends of app_api_runtime inside a transaction at that moment: must be 0 (REL-TMO-002, DB-TXN-003). */
  readonly runtimeTransactions: number;
  /** The replay record of this key for this Order is committed and visible: ORDER + [order_ref] (SPEC-110 §30 step 2). */
  readonly recordVisible: boolean;
};

/**
 * A hook for the Provider port double. At call time it reads, on the administrator connection, how many runtime backends
 * are inside a transaction and whether the step 2 record (`keyDigestHex` of the Profile `profileId`) is committed for the
 * Order the port is asked about.
 */
export function observePortCalls(admin: Client, profileId: string, keyDigestHex: string) {
  const observations: PortObservation[] = [];
  const hook = async (request: CheckoutPaymentClosureRequest): Promise<void> => {
    const runtimeTransactions = await runtimeBackendsInTransaction(admin);
    const rows = (
      await admin.query(
        `SELECT result_ref_type, result_refs::text[] AS result_refs FROM app.idempotency_records
          WHERE principal_profile_id = $1::bigint AND operation_id = 'API-ORD-002' AND key_digest = decode($2, 'hex')`,
        [profileId, keyDigestHex],
      )
    ).rows as { result_ref_type: string; result_refs: string[] }[];
    observations.push({
      request,
      runtimeTransactions,
      recordVisible: rows.some(
        (row) =>
          row.result_ref_type === "ORDER" &&
          row.result_refs.length === 1 &&
          row.result_refs[0] === request.orderRef,
      ),
    });
  };
  return { observations, hook };
}

export type Awaiting = { order: SeededOrder; binding: ActiveBinding };

// ---- the production functions of PR-L1-2e-3 C3, looked up by name -----------------------------------------------------
//
// `createOrderCancellationRepository` (packages/db/src/transactions/order-cancellation.ts, exported from the package index)
// and `readTransportIdempotency` (packages/db/src/transactions/idempotency.ts) do not exist before C3. They are looked up
// on the module namespace, so this file compiles and the tests fail at the call ("is not exported ..."), not at import.

/** The real repository (plan D-2 (3)) on `pool`; throws a named error while it does not exist. */
export function cancellationRepository(pool: Pool): OrderCancellationStoreLike {
  const factory = (database as unknown as Record<string, unknown>)
    .createOrderCancellationRepository;
  if (typeof factory !== "function")
    throw new Error(
      "createOrderCancellationRepository is not exported by @off-r39x/db (PR-L1-2e-3 C3)",
    );
  return (factory as (pool: Pool) => OrderCancellationStoreLike)(pool);
}

/** `readTransportIdempotency(pool, claim)` (plan D-2 (2)); throws a named error while it does not exist. */
export function readTransportIdempotency(
  pool: Pool,
  claim: TransportClaimLike,
): Promise<ReadRecordLike> {
  const read = (idempotency as unknown as Record<string, unknown>).readTransportIdempotency;
  if (typeof read !== "function")
    throw new Error(
      "readTransportIdempotency is not exported by transactions/idempotency.ts (PR-L1-2e-3 C3)",
    );
  return (read as (pool: Pool, claim: TransportClaimLike) => Promise<ReadRecordLike>)(pool, claim);
}
