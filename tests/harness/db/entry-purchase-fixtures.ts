import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { checkServerIdentity } from "node:tls";
import { type Client, Pool } from "pg";

// PR-L1-2c test harness for acquireEntryAllocationAndCreateOrder (SPEC-100 §19, §47-§49, SPEC-110 API-PUR-ENTRY-001 /
// API-PUR-CART-001, SPEC-170 TST-CON-001..003). Synthetic rows only (no real name, Email address or Secret), created by
// the setup identity (administrator connection); the function under test runs as app_api_runtime. Nothing here is
// reachable from production code (production-no-tests). Every helper takes the pg client or Pool it works on, and opens
// no connection of its own except runtimePool.

export type OrderPurposeValue = "ENTRY_TICKET_PURCHASE";
export type Seeded = { readonly id: string; readonly ref: string };

/** A deterministic 32-byte digest of a label (never a real Idempotency-Key or request body). */
export const digestOf = (label: string): Uint8Array =>
  new Uint8Array(createHash("sha256").update(`r39x-test:${label}`).digest());
export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/**
 * A runtime role (app_api_runtime unless `role` names another) over verified TLS with the options of createDatabase
 * (SPEC-150 §9 timeouts), and `max` connections. `extraOptions` is appended to the session options (`-c name=value`).
 */
export function runtimePool(
  url: string,
  ca: string,
  max: number,
  settings: {
    statementMs?: number;
    lockMs?: number;
    applicationName?: string;
    role?: string;
    extraOptions?: string;
  } = {},
): Pool {
  const runtimeUrl = new URL(url);
  runtimeUrl.username = settings.role ?? "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  const pool = new Pool({
    connectionString: runtimeUrl.href,
    max,
    min: 0,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 30000,
    ssl: {
      rejectUnauthorized: true,
      servername: runtimeUrl.hostname,
      checkServerIdentity,
      ca,
    },
    application_name: settings.applicationName ?? "r39x/test/api",
    options: `-c timezone=UTC -c statement_timeout=${settings.statementMs ?? 5000} -c lock_timeout=${settings.lockMs ?? 1000} -c idle_in_transaction_session_timeout=8000${settings.extraOptions ? ` ${settings.extraOptions}` : ""}`,
  });
  pool.on("error", () => undefined);
  return pool;
}

/** Opens `count` connections at once and returns them, so no TLS handshake falls into a race window. */
export async function warmPool(pool: Pool, count: number): Promise<void> {
  const results = await Promise.allSettled(Array.from({ length: count }, () => pool.connect()));
  // Hand back every connection that was opened before a failure is thrown, so none is left checked out.
  for (const result of results) if (result.status === "fulfilled") result.value.release();
  const failed = results.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

export async function seedEvent(admin: Client): Promise<string> {
  return (
    await admin.query("INSERT INTO app.events(name) VALUES ($1) RETURNING id::text", [
      `synthetic-event-${randomUUID()}`,
    ])
  ).rows[0].id as string;
}

/** `count` Business Profiles with random synthetic Auth Subjects. */
export async function seedProfiles(admin: Client, count: number): Promise<Seeded[]> {
  const rows = (
    await admin.query(
      `INSERT INTO app.business_profiles(auth_subject)
       SELECT gen_random_uuid() FROM generate_series(1, $1::int)
       RETURNING id::text AS id, public_ref::text AS ref`,
      [count],
    )
  ).rows as Seeded[];
  return rows.map((row) => ({ id: row.id, ref: row.ref }));
}

export type OfferingOptions = {
  readonly ref?: string;
  /** An explicit internal id (OVERRIDING SYSTEM VALUE), for cases that need ids of different digit counts. */
  readonly id?: string;
  readonly name?: string;
  readonly unitAmount?: string | number;
  readonly currency?: string;
  /** PostgreSQL interval literals, relative to now(). The default period [now - 1 day, now + 1 day) is on sale. */
  readonly startsIn?: string;
  readonly endsIn?: string;
  readonly state?: "ENABLED" | "SUSPENDED";
  readonly capacity?: number;
  readonly purchaseLimit?: number;
};

export async function seedOffering(
  admin: Client,
  eventId: string,
  options: OfferingOptions = {},
): Promise<Seeded> {
  const row = (
    await admin.query(
      `INSERT INTO app.entry_ticket_offerings(${options.id === undefined ? "" : "id, "}public_ref, event_id, name,
                                              unit_amount, currency, sales_starts_at, sales_ends_at,
                                              sale_control_state, sales_capacity, purchase_limit)
       ${options.id === undefined ? "" : "OVERRIDING SYSTEM VALUE"}
       VALUES (${options.id === undefined ? "" : `${Number(options.id)}, `}coalesce($1::uuid, gen_random_uuid()), $2::bigint, $3, $4::bigint, $5,
               now() + $6::interval, now() + $7::interval, $8, $9, $10)
       RETURNING id::text AS id, public_ref::text AS ref`,
      [
        options.ref ?? null,
        eventId,
        options.name ?? "synthetic-entry-ticket",
        String(options.unitAmount ?? 3000),
        options.currency ?? "JPY",
        options.startsIn ?? "-1 day",
        options.endsIn ?? "1 day",
        options.state ?? "ENABLED",
        options.capacity ?? 10,
        options.purchaseLimit ?? 2,
      ],
    )
  ).rows[0] as Seeded;
  return { id: row.id, ref: row.ref };
}

export type PastAllocation = {
  readonly profileId: string;
  readonly offeringId: string;
  readonly quantity: number;
  readonly allocationState: "HELD" | "COMMITTED" | "RELEASED";
  readonly orderState: "PREPARED" | "AWAITING_PAYMENT" | "CONFIRMED" | "CANCELED" | "EXPIRED";
};

/**
 * One Order, one Order Item and one Entry Allocation written directly by the administrator, as earlier purchases of a
 * Profile. The Offering counters follow the Allocation (HELD -> held_quantity, COMMITTED -> committed_quantity,
 * RELEASED -> neither), so the capacity CHECK and the counters stay consistent with the Allocations.
 */
export async function seedPastAllocation(admin: Client, past: PastAllocation): Promise<void> {
  const offering = (
    await admin.query(
      "SELECT name, unit_amount::text AS unit_amount, currency FROM app.entry_ticket_offerings WHERE id = $1::bigint",
      [past.offeringId],
    )
  ).rows[0] as { name: string; unit_amount: string; currency: string };
  const total = (BigInt(offering.unit_amount) * BigInt(past.quantity)).toString();
  const order = (
    await admin.query(
      `INSERT INTO app.orders(purchase_cause_key, customer_profile_id, purpose, state, currency, total_amount,
                              confirmed_at, terminal_at)
       VALUES (gen_random_uuid(), $1::bigint, 'ENTRY_TICKET_PURCHASE', $2, $3, $4::bigint,
               CASE WHEN $2 = 'CONFIRMED' THEN now() END,
               CASE WHEN $2 IN ('CANCELED','EXPIRED') THEN now() END)
       RETURNING id::text`,
      [past.profileId, past.orderState, offering.currency, total],
    )
  ).rows[0].id as string;
  const item = (
    await admin.query(
      `INSERT INTO app.order_items(order_id, purpose, line_no, quantity, unit_amount, currency, item_name_snapshot,
                                   entry_offering_id)
       VALUES ($1::bigint, 'ENTRY_TICKET_PURCHASE', 1, $2, $3::bigint, $4, $5, $6::bigint)
       RETURNING id::text`,
      [
        order,
        past.quantity,
        offering.unit_amount,
        offering.currency,
        offering.name,
        past.offeringId,
      ],
    )
  ).rows[0].id as string;
  await admin.query(
    `INSERT INTO app.entry_sales_allocations(order_item_id, order_id, purpose, offering_id, quantity, state,
                                             committed_at, released_at)
     VALUES ($1::bigint, $2::bigint, 'ENTRY_TICKET_PURCHASE', $3::bigint, $4, $5,
             CASE WHEN $5 = 'COMMITTED' THEN now() END, CASE WHEN $5 = 'RELEASED' THEN now() END)`,
    [item, order, past.offeringId, past.quantity, past.allocationState],
  );
  if (past.allocationState !== "RELEASED")
    await admin.query(
      `UPDATE app.entry_ticket_offerings
          SET held_quantity = held_quantity + CASE WHEN $2 = 'HELD' THEN $3::int ELSE 0 END,
              committed_quantity = committed_quantity + CASE WHEN $2 = 'COMMITTED' THEN $3::int ELSE 0 END
        WHERE id = $1::bigint`,
      [past.offeringId, past.allocationState, past.quantity],
    );
}

// ---- inputs ---------------------------------------------------------------------------------------

export type EntryItemInput = { kind: "ENTRY"; offeringRef: string; quantity: number };
export type PurchaseInputLike = {
  principalProfileRef: string;
  purchaseCauseKey: string;
  items: EntryItemInput[];
  idempotency: {
    operationId: "API-PUR-ENTRY-001" | "API-PUR-CART-001";
    keyDigest: Uint8Array;
    requestDigest: Uint8Array;
  };
};

export const entryItem = (offeringRef: string, quantity: number): EntryItemInput => ({
  kind: "ENTRY",
  offeringRef,
  quantity,
});

export type InputOptions = {
  readonly key?: string;
  readonly request?: string;
  readonly cause?: string;
  readonly operationId?: "API-PUR-ENTRY-001" | "API-PUR-CART-001";
};

/** The input of one purchase: a fresh Idempotency-Key digest, request digest and cause key unless given. */
export function purchaseInput(
  principalProfileRef: string,
  items: EntryItemInput[],
  options: InputOptions = {},
): PurchaseInputLike {
  const unique = randomUUID();
  return {
    principalProfileRef,
    purchaseCauseKey: options.cause ?? randomUUID(),
    items,
    idempotency: {
      operationId: options.operationId ?? "API-PUR-ENTRY-001",
      keyDigest: digestOf(options.key ?? `key-${unique}`),
      requestDigest: digestOf(options.request ?? `request-${unique}`),
    },
  };
}

// ---- observations (fresh administrator connection) --------------------------------------------------

export type Snapshot = {
  readonly orders: number;
  readonly orderItems: number;
  readonly allocations: number;
  readonly records: number;
  readonly offerings: readonly {
    id: string;
    held: number;
    committed: number;
    updatedAt: string;
    state: string;
  }[];
};

/** Counts and counters of the rows a test owns (its Profiles' Orders and records, its Offerings' Allocations). */
export async function snapshot(
  admin: Client,
  scope: { readonly profileIds: readonly string[]; readonly offeringIds: readonly string[] },
): Promise<Snapshot> {
  const profiles = [...scope.profileIds];
  const offerings = [...scope.offeringIds];
  const count = async (text: string, values: unknown[]) =>
    Number((await admin.query(text, values)).rows[0].n);
  return {
    orders: await count(
      "SELECT count(*) AS n FROM app.orders WHERE customer_profile_id = ANY($1::bigint[])",
      [profiles],
    ),
    orderItems: await count(
      `SELECT count(*) AS n FROM app.order_items i JOIN app.orders o ON o.id = i.order_id
        WHERE o.customer_profile_id = ANY($1::bigint[])`,
      [profiles],
    ),
    allocations: await count(
      "SELECT count(*) AS n FROM app.entry_sales_allocations WHERE offering_id = ANY($1::bigint[])",
      [offerings],
    ),
    records: await count(
      "SELECT count(*) AS n FROM app.idempotency_records WHERE principal_profile_id = ANY($1::bigint[])",
      [profiles],
    ),
    offerings: (
      await admin.query(
        `SELECT id::text AS id, held_quantity AS held, committed_quantity AS committed, updated_at::text AS "updatedAt",
                sale_control_state AS state
           FROM app.entry_ticket_offerings WHERE id = ANY($1::bigint[]) ORDER BY app.entry_ticket_offerings.id`,
        [offerings],
      )
    ).rows,
  };
}

export type OrderObservation = {
  readonly order: Record<string, unknown>;
  readonly items: Record<string, unknown>[];
  readonly allocations: Record<string, unknown>[];
  readonly records: Record<string, unknown>[];
};

/** Everything stored for one Order (by its public reference), read on a fresh administrator connection. */
export async function observeOrder(
  admin: Client,
  orderRef: string,
  principalProfileId: string,
): Promise<OrderObservation> {
  const order = (
    await admin.query(
      `SELECT id::text AS id, public_ref::text AS ref, purchase_cause_key::text AS cause, customer_profile_id::text AS customer,
              purpose, state, currency, total_amount::text AS total, confirmed_at, terminal_at,
              created_at::text AS created_at, updated_at::text AS updated_at
         FROM app.orders WHERE public_ref = $1::uuid`,
      [orderRef],
    )
  ).rows[0] as Record<string, unknown>;
  const items = (
    await admin.query(
      `SELECT i.id::text AS id, i.line_no, i.quantity, i.unit_amount::text AS unit_amount, i.currency,
              i.item_name_snapshot, i.purpose, e.public_ref::text AS offering_ref, i.line_total_amount::text AS line_total
         FROM app.order_items i JOIN app.entry_ticket_offerings e ON e.id = i.entry_offering_id
        WHERE i.order_id = $1::bigint ORDER BY i.line_no`,
      [order?.id],
    )
  ).rows;
  const allocations = (
    await admin.query(
      `SELECT a.order_item_id::text AS order_item_id, a.offering_id::text AS offering_id, a.quantity, a.state,
              a.purpose, a.held_at::text AS held_at, a.committed_at, a.released_at
         FROM app.entry_sales_allocations a WHERE a.order_id = $1::bigint ORDER BY a.order_item_id`,
      [order?.id],
    )
  ).rows;
  const records = (
    await admin.query(
      `SELECT operation_id, encode(key_digest, 'hex') AS key_digest, encode(request_digest, 'hex') AS request_digest,
              result_ref_type, result_refs::text[] AS result_refs
         FROM app.idempotency_records WHERE principal_profile_id = $1::bigint ORDER BY id`,
      [principalProfileId],
    )
  ).rows;
  return { order: order as Record<string, unknown>, items, allocations, records };
}

export async function offeringCounters(
  admin: Client,
  offeringId: string,
): Promise<{ held: number; committed: number }> {
  const row = (
    await admin.query(
      "SELECT held_quantity AS held, committed_quantity AS committed FROM app.entry_ticket_offerings WHERE id = $1::bigint",
      [offeringId],
    )
  ).rows[0];
  return { held: Number(row.held), committed: Number(row.committed) };
}

// ---- barrier (TST-CON-001: PostgreSQL itself reports the waiting backends, no sleep) -----------------

/** Poll limit for a barrier: well below lock_timeout (1000 ms), so a blocked backend is not yet retried. */
export const BARRIER_MS = 700;

export async function blockedRuntimePids(admin: Client): Promise<number[]> {
  return (
    await admin.query(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND usename = 'app_api_runtime'
          AND wait_event_type = 'Lock' AND pid <> pg_backend_pid() ORDER BY pid`,
    )
  ).rows.map((row) => row.pid as number);
}

export async function untilBlocked(admin: Client, expected: number): Promise<number[]> {
  const giveUp = performance.now() + BARRIER_MS;
  while (performance.now() < giveUp) {
    const pids = await blockedRuntimePids(admin);
    if (pids.length >= expected) return pids;
    await delay(5);
  }
  throw new Error(
    `barrier not reached: ${(await blockedRuntimePids(admin)).length} of ${expected} backends blocked on a lock`,
  );
}

/** Settles a call into a value or the error it threw, so a race can count both without an unhandled rejection. */
export type Settled<T> =
  | { readonly settled: "value"; readonly value: T }
  | { readonly settled: "error"; readonly message: string; readonly code?: unknown };

export const settle = <T>(promise: Promise<T>): Promise<Settled<T>> =>
  promise.then(
    (value): Settled<T> => ({ settled: "value", value }),
    (error: { message?: string; code?: unknown }): Settled<T> => ({
      settled: "error",
      message: String(error?.message),
      code: error?.code,
    }),
  );
