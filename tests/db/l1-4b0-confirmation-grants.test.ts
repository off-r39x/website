import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type NotificationEnqueueInput,
  notificationBusinessCauseKey,
} from "@off-r39x/application/notification";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabase,
  enqueueNotificationRequest,
  runMigrations,
} from "../../packages/db/src/index.ts";
import { catalogQuery } from "../../packages/db/src/schema-contract.ts";
import {
  CHECKOUT_API_INSERT_COLUMNS,
  CHECKOUT_API_SELECT_COLUMNS,
  CHECKOUT_API_UPDATE_COLUMNS,
  checkoutPrivilegeMismatches,
} from "../harness/db/checkout-runtime-grants.ts";
import {
  type ApiTableGrants,
  CONFIRMATION_COLUMN_ACL_ENTRY_COUNT,
  CONFIRMATION_INSERT_COLUMNS,
  CONFIRMATION_MIGRATION_FILE,
  CONFIRMATION_SELECT_COLUMNS,
  CONFIRMATION_TABLES,
  CONFIRMATION_UPDATE_COLUMNS,
  confirmationColumns,
  confirmationMigrationIndex,
  ENTRY_ALLOCATIONS,
  ENTRY_TICKETS,
  expectApiTableBehavior,
  expectedConfirmationAclSnapshotAdditions,
  NOTIFICATION_REQUESTS,
  ORDERS,
  PAYMENT_BINDINGS,
  WEBHOOK_RECEIPTS,
} from "../harness/db/confirmation-runtime-grants.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import {
  aclSnapshot,
  ORDER_API_SELECT_COLUMNS,
  ORDER_API_UPDATE_COLUMNS,
  orderPrivilegeMismatches,
} from "../harness/db/order-runtime-grants.ts";
import {
  PURCHASE_API_INSERT_COLUMNS,
  PURCHASE_API_ROLE,
  PURCHASE_API_SELECT_TABLES,
  RUNTIME_ROLE_SERVICES,
} from "../harness/db/purchase-runtime-grants.ts";
import {
  RECON_TABLES,
  RECONCILIATION_ROLE,
  reconPrivilegeMismatches,
} from "../harness/db/reconciliation-runtime-grants.ts";
import {
  WEBHOOK_GRANTS_CONFIRMATION,
  webhookPrivilegeMismatches,
} from "../harness/db/webhook-receipt-runtime-grants.ts";

// PR-L1-4b-0 (TC-SEC-DB-001-017): the confirmation grants migration gives app_api_runtime, and only it, the column
// privileges the Entry purchase confirmation transaction of PR-L1-4b runs (plan 20261226-l1-4b-confirm-entry-purchase,
// section 3.7 "the confirmed list"; SPEC-110 section 32 step 15, the Business Confirmation transaction of section 32.1,
// and step 16, the Receipt result; SPEC-070 section 17.1, SPEC-120 section 8.2 / 8.3 / 10; SEC-DB-001..003, SPEC-100
// section 53 / section 57, SPEC-180 section 22.2; DB-PAY-005, DB-ENT-001, DB-ENT-002, DB-TQR-001, DB-XFN-001): UPDATE
// (confirmed_at) on orders, UPDATE (committed_at) on entry_sales_allocations, INSERT of six columns on entry_tickets,
// SELECT (amount_total, currency) on payment_bindings, INSERT of six and SELECT of four columns on notification_requests,
// and UPDATE (processing_state, processed_at, last_error_code) on webhook_receipts. The expected sets are the
// hand-written constants of tests/harness/db/confirmation-runtime-grants.ts and of the harness files of the earlier
// grants, never read from the live database or from the migration file. "Plan step n" below is a step of the plan's
// section 1.1: plan steps 1-8 run inside SPEC-110 section 32 step 15, and plan step 9 is SPEC-110 section 32 step 16.
//
// Deliberately absent: payment_bindings UPDATE and its Stripe identifier columns (plan Q6, UCR U-2), entry_tickets
// valid_from / valid_until (plan Q5: NULL), notification_requests source_reservation_id INSERT, sent_at and UPDATE, and
// the Consistency Review Case table (plan U-1: the Case of a confirmation that cannot complete waits for the
// specification PR; its privileges come with the PR-L1-4b migration). app_reconciliation_runtime gets nothing here
// (PR-L1-4d).
//
// Real PostgreSQL 17 (TST-GEN-004, TST-DB-001, DEV-TST-003). All data is synthetic. A role guards which columns may be
// written, not their values: the CHECKs and the repository decide the values, so no case claims that the role protects a
// state.
//
// The database is first built from a temporary copy of the migrations before the confirmation grants file (the ACLs and
// the catalog are snapshotted), then that file is applied from a second temporary copy with the production runner. Later
// migrations are ignored, so a migration that grants more or changes the schema later does not change what this file
// checks. The file is found by its name after the number (CONFIRMATION_MIGRATION_FILE), not by the number "0020", which
// depends on the merge order with the other migrations; renaming it to another number keeps every case below valid. That
// the file holds no DDL is shown by the catalog being the same before and after it; the catalog is not compared with the
// release schema contract (requiredCatalog), which a later migration with DDL (PR-L3-1, for example) changes.

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");
const API = PURCHASE_API_ROLE;
const TIMEOUT = 120_000;
const DIGEST = Buffer.alloc(32, 7);

let admin: Client;
const runtimes = new Map<string, ReturnType<typeof createDatabase>>();
const poolOf = (role: string): Pool => {
  const runtime = runtimes.get(role);
  if (!runtime) throw new Error(`runtime pool ${role} is not open`);
  return runtime.pool;
};
const roots: string[] = [];
let grantFile: string | undefined;
let previousFile: string | undefined;
let journal: string[] = [];
let aclBefore: string[] = [];
let aclAfter: string[] = [];
let catalogBefore: unknown;
let catalogAfter: unknown;

/**
 * The synthetic Entry Order the positive case confirms (and rolls back): AWAITING_PAYMENT, two tickets on one HELD
 * Allocation whose quantity the Offering holds, one Binding and one RECEIVED Receipt.
 */
interface World {
  readonly profileId: string;
  readonly orderId: string;
  readonly orderRef: string;
  readonly itemId: string;
  readonly sessionId: string;
  readonly eventId: string;
  readonly eventRowId: string;
  readonly offeringId: string;
  readonly allocationId: string;
}
let world: World;

async function inCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(before);
  }
}

/** A temporary copy of the given repository migration files, laid out as migrationIdentities expects. */
async function copySet(files: readonly string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "r39x-l4b0-grants-"));
  roots.push(root);
  const dir = join(root, "packages/db/migrations");
  await mkdir(dir, { recursive: true });
  for (const file of files) await copyFile(join(REPO_MIGRATIONS, file), join(dir, file));
  return root;
}

async function insert(table: string, row: Record<string, unknown>, key = "id"): Promise<string> {
  const columns = Object.keys(row);
  const statement = `INSERT INTO app.${table}(${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING ${key}::text AS key`;
  return (await admin.query(statement, Object.values(row))).rows[0].key as string;
}

/** Written by the administrator: the runtime privileges under test are not used to build the data. */
async function seedWorld(): Promise<World> {
  const profileId = await insert("business_profiles", {
    auth_subject: "00000000-0000-4000-8000-0000004b0001",
  });
  const eventRowId = await insert("events", { name: "合成イベント 4b0" });
  const offeringId = await insert("entry_ticket_offerings", {
    event_id: eventRowId,
    currency: "JPY",
    sales_starts_at: "2030-01-01T00:00:00Z",
    sales_ends_at: "2030-01-02T00:00:00Z",
    name: "合成入場券 4b0",
    unit_amount: 1000,
    sale_control_state: "ENABLED",
    sales_capacity: 100,
    purchase_limit: 4,
    // The Offering holds the HELD quantity of the Allocation below (DB-ENT-002).
    held_quantity: 2,
  });
  const orderId = await insert("orders", {
    purchase_cause_key: "00000000-0000-4000-8000-0000004b0002",
    customer_profile_id: profileId,
    purpose: "ENTRY_TICKET_PURCHASE",
    state: "AWAITING_PAYMENT",
    currency: "JPY",
    total_amount: 2000,
  });
  const orderRef = (
    await admin.query("SELECT public_ref::text AS ref FROM app.orders WHERE id = $1", [orderId])
  ).rows[0].ref as string;
  const itemId = await insert("order_items", {
    order_id: orderId,
    purpose: "ENTRY_TICKET_PURCHASE",
    line_no: 1,
    quantity: 2,
    unit_amount: 1000,
    currency: "JPY",
    item_name_snapshot: "合成明細 4b0",
    entry_offering_id: offeringId,
  });
  const allocationId = await insert("entry_sales_allocations", {
    order_item_id: itemId,
    order_id: orderId,
    purpose: "ENTRY_TICKET_PURCHASE",
    offering_id: offeringId,
    quantity: 2,
    state: "HELD",
  });
  const attempt = await insert("checkout_attempts", {
    order_id: orderId,
    attempt_no: 1,
    stripe_idempotency_key: "synthetic-idempotency-l4b0",
    creation_result: "SUCCEEDED",
  });
  const sessionId = "cs_test_synthetic4b00001";
  await insert("payment_bindings", {
    order_id: orderId,
    checkout_attempt_id: attempt,
    stripe_checkout_session_id: sessionId,
    checkout_session_created_at: "2030-01-01T00:00:00Z",
    amount_total: 2000,
    currency: "JPY",
  });
  const eventId = "evt_synthetic_4b0_0001";
  await insert("webhook_receipts", {
    stripe_event_id: eventId,
    event_type: "checkout.session.completed",
    stripe_object_id: sessionId,
    livemode: false,
    processing_state: "RECEIVED",
    payload_sha256: DIGEST,
    canonical_snapshot: JSON.stringify({ event_id: eventId }),
  });
  return {
    profileId,
    orderId,
    orderRef,
    itemId,
    sessionId,
    eventId,
    eventRowId,
    offeringId,
    allocationId,
  };
}

/** Every row of the six tables (and the Offering counters), as jsonb, in a stable order: the before / after of a rollback. */
async function snapshot(): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  for (const table of [...CONFIRMATION_TABLES, "entry_ticket_offerings"])
    result[table] = (
      await admin.query(
        `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]'::jsonb) AS rows FROM app.${table} t`,
      )
    ).rows[0].rows;
  return result;
}

const countRows = async (table: string): Promise<number> =>
  Number((await admin.query(`SELECT count(*) AS n FROM app.${table}`)).rows[0].n);

const refused = (pool: Pool, statement: string, values?: unknown[]) =>
  expect(pool.query(statement, values), statement).rejects.toMatchObject({ code: "42501" });

const union = (...lists: (readonly string[] | undefined)[]): string[] => [
  ...new Set(lists.flatMap((list) => [...(list ?? [])])),
];

/**
 * Every column privilege app_api_runtime holds on one of the six tables once the confirmation grants are applied: the
 * earlier grants (0011 table SELECT and INSERT, 0013 / 0014 UPDATE and SELECT, 0015 Checkout, 0016 / 0017 Webhook) plus
 * the confirmation columns, from the hand-written harness constants.
 */
function apiGrants(table: string): ApiTableGrants {
  if (table === WEBHOOK_RECEIPTS)
    return {
      tableSelect: false,
      select: WEBHOOK_GRANTS_CONFIRMATION.select,
      insert: WEBHOOK_GRANTS_CONFIRMATION.insert,
      update: WEBHOOK_GRANTS_CONFIRMATION.update,
    };
  return {
    tableSelect: (PURCHASE_API_SELECT_TABLES as readonly string[]).includes(table),
    select: union(
      ORDER_API_SELECT_COLUMNS[table],
      CHECKOUT_API_SELECT_COLUMNS[table],
      confirmationColumns(table, "SELECT"),
    ),
    insert: union(
      PURCHASE_API_INSERT_COLUMNS[table],
      CHECKOUT_API_INSERT_COLUMNS[table],
      confirmationColumns(table, "INSERT"),
    ),
    update: union(
      ORDER_API_UPDATE_COLUMNS[table],
      CHECKOUT_API_UPDATE_COLUMNS[table],
      confirmationColumns(table, "UPDATE"),
    ),
  };
}

async function liveColumnNames(table: string): Promise<string[]> {
  return (
    await admin.query(
      `SELECT a.attname::text AS name FROM pg_attribute a
        WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
      [`app.${table}`],
    )
  ).rows.map((row) => row.name as string);
}

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  expect((await admin.query("SHOW TimeZone")).rows[0].TimeZone).toBe("UTC");
  expect((await admin.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe(
    "read committed",
  );
  const names = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
  const grant = confirmationMigrationIndex(names);
  // The database as the build before the confirmation grants leaves it (every migration before that file, whatever its
  // number), then that file with the production runner. Until it exists the cases below fail on missing privileges.
  const previous = grant < 0 ? names : names.slice(0, grant);
  previousFile = previous.at(-1);
  await inCwd(await copySet(previous), () => prepareFoundationDatabase(admin));
  await installSyntheticDirectory(admin);
  aclBefore = await aclSnapshot(admin, []);
  catalogBefore = (await admin.query(catalogQuery)).rows[0].catalog;
  if (grant >= 0) {
    const nextRoot = await copySet(names.slice(0, grant + 1));
    grantFile = names[grant];
    const migrator = new Client({ connectionString: url });
    await migrator.connect();
    try {
      await migrator.query("SET ROLE app_migrator");
      await inCwd(nextRoot, () => runMigrations(migrator));
    } finally {
      await migrator.end();
    }
  }
  aclAfter = await aclSnapshot(admin, []);
  journal = (
    await admin.query('SELECT version FROM app.schema_migrations ORDER BY version COLLATE "C"')
  ).rows.map((row) => row.version as string);
  catalogAfter = (await admin.query(catalogQuery)).rows[0].catalog;
  const ca = await readFile(caPath as string, "utf8");
  for (const [role, service] of RUNTIME_ROLE_SERVICES) {
    const runtimeUrl = new URL(url as string);
    runtimeUrl.username = role;
    runtimeUrl.password = "";
    runtimeUrl.search = "";
    runtimes.set(
      role,
      createDatabase({ connectionString: runtimeUrl.href, environment: "test", service, ca }),
    );
  }
  world = await seedWorld();
}, TIMEOUT);

afterAll(async () => {
  try {
    for (const runtime of runtimes.values()) await runtime.close();
    await admin?.end();
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

const expectGrantFile = () =>
  expect(
    grantFile !== undefined && CONFIRMATION_MIGRATION_FILE.test(grantFile),
    "migration NNNN_confirmation_grants.sql exists (PR-L1-4b-0)",
  ).toBe(true);

describe("TC-SEC-DB-001-017 the confirmation grants migration gives app_api_runtime exactly the column privileges of the Entry purchase confirmation transaction (SEC-DB-001..003, SPEC-100 section 53 / section 57, SPEC-180 section 22.2, SPEC-110 section 32, DB-PAY-005, real PostgreSQL 17)", () => {
  it("TC-SEC-DB-001-017 the file is seven column-level GRANT statements to app_api_runtime only (UPDATE on orders, entry_sales_allocations and webhook_receipts, INSERT on entry_tickets and notification_requests, SELECT on payment_bindings and notification_requests) with the plan's columns, and follows the previous migration in the journal", async () => {
    expectGrantFile();
    const version = (grantFile as string).slice(0, -4);
    expect(journal.at(-1)).toBe(version);
    expect(journal.at(-2)).toBe((previousFile as string).slice(0, -4));

    const source = await readFile(resolve(REPO_MIGRATIONS, grantFile as string), "utf8");
    const body = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
    const statements = body
      .split(";")
      .map((part) => part.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    expect(statements).toHaveLength(7);
    const columnGrant = new RegExp(
      `^GRANT (SELECT|INSERT|UPDATE) \\(([^)]*)\\) ON app\\.([a-z_]+) TO ${API}$`,
    );
    for (const statement of statements) expect(columnGrant.test(statement), statement).toBe(true);
    for (const forbidden of [
      /\bPUBLIC\b/i,
      /app_email_runtime|app_reconciliation_runtime|app_runtime\b|app_migrator/,
      /\bSEQUENCE\b/i,
      /\bALL\b/i,
      /WITH GRANT OPTION/i,
      /\bDELETE\b/i,
      /\bTRUNCATE\b/i,
      /\bCREATE\b/i,
      /\bALTER\b/i,
      /\bDROP\b/i,
      /\bREVOKE\b/i,
      /consistency_review_cases|business_profiles|role_assignments|refund_records|audit_events/,
      /checkout_attempts|order_items|goods_|karaoke_|qr_tokens|entry_checkins/,
      /stripe_payment_intent_id|stripe_charge_id|stripe_receipt_url|payment_completed_at|is_active|deactivated_at/,
      /valid_from|valid_until|issued_at|state_changed_at|sent_at/,
      /payload_sha256|canonical_snapshot|stripe_event_id/,
    ])
      expect(body, String(forbidden)).not.toMatch(forbidden);
    const parsed: Record<string, string[]> = {};
    for (const statement of statements) {
      const match = columnGrant.exec(statement);
      if (!match) throw new Error(`unexpected grant: ${statement}`);
      const key = `${match[1]} ${match[3]}`;
      expect(parsed[key], `one statement per privilege and table: ${key}`).toBeUndefined();
      parsed[key] = (match[2] as string)
        .split(",")
        .map((column) => column.trim())
        .sort();
    }
    const expected: Record<string, string[]> = {};
    for (const [privilege, map] of [
      ["SELECT", CONFIRMATION_SELECT_COLUMNS],
      ["INSERT", CONFIRMATION_INSERT_COLUMNS],
      ["UPDATE", CONFIRMATION_UPDATE_COLUMNS],
    ] as const)
      for (const [table, columns] of Object.entries(map))
        expected[`${privilege} ${table}`] = [...columns].sort();
    expect(Object.keys(expected)).toHaveLength(7);
    expect(parsed).toEqual(expected);
    // The things the plan leaves out on purpose.
    expect(parsed[`UPDATE ${PAYMENT_BINDINGS}`]).toBeUndefined();
    expect(parsed[`INSERT ${NOTIFICATION_REQUESTS}`]).not.toContain("source_reservation_id");
    expect(parsed[`UPDATE ${NOTIFICATION_REQUESTS}`]).toBeUndefined();
    expect(parsed[`UPDATE ${ENTRY_TICKETS}`]).toBeUndefined();
  });

  it("TC-SEC-DB-001-017 the migration adds exactly the 23 column ACL entries of the plan (none grantable, all app_api_runtime, no table ACL entry), takes none away, changes no other table, column or sequence ACL, and the catalog is the same before and after the file (it holds no DDL)", async () => {
    expectGrantFile();
    expect(aclBefore.length, "the ACL snapshot is not vacuous").toBeGreaterThan(0);
    expect(aclBefore.filter((entry) => !aclAfter.includes(entry))).toEqual([]);
    const added = aclAfter.filter((entry) => !aclBefore.includes(entry));
    expect(added).toEqual(expectedConfirmationAclSnapshotAdditions());
    expect(added).toHaveLength(CONFIRMATION_COLUMN_ACL_ENTRY_COUNT);
    expect(added.every((entry) => entry.startsWith("column:"))).toBe(true);
    expect(
      added.every(
        (entry) =>
          entry.endsWith(`:${API}:SELECT:false`) ||
          entry.endsWith(`:${API}:INSERT:false`) ||
          entry.endsWith(`:${API}:UPDATE:false`),
      ),
    ).toBe(true);
    // None of the added entries existed before (each is new, not a re-grant of an existing privilege).
    for (const entry of added) expect(aclBefore, entry).not.toContain(entry);
    // Every entry of the tables outside the six is the same before and after; so is every entry of another role.
    const outside = (acl: string[]) =>
      acl.filter(
        (entry) =>
          !CONFIRMATION_TABLES.some(
            (table) => entry.startsWith(`table:${table}:`) || entry.startsWith(`column:${table}.`),
          ),
      );
    expect(outside(aclAfter)).toEqual(outside(aclBefore));
    const others = (acl: string[]) => acl.filter((entry) => !entry.includes(`:${API}:`));
    expect(others(aclAfter)).toEqual(others(aclBefore));
    // The file holds no DDL: the catalog is the same before and after it.
    expect(Object.values(catalogBefore as Record<string, unknown[]>).flat().length).toBeGreaterThan(
      0,
    );
    expect(catalogAfter).toEqual(catalogBefore);
  });

  it("TC-SEC-DB-001-017 the live table, any-column and per-column privileges of the four runtime roles and PUBLIC equal the plan on the six tables (no difference): app_api_runtime holds the earlier grants plus the confirmation columns, app_reconciliation_runtime keeps exactly its 0018 columns, app_email_runtime, app_runtime and PUBLIC hold nothing; no runtime role may use the identity sequences of the six tables (the ACL snapshot case proves no sequence ACL changed)", async () => {
    expectGrantFile();
    const orderTables = [ORDERS, ENTRY_ALLOCATIONS, ENTRY_TICKETS, NOTIFICATION_REQUESTS];
    const tables = [];
    for (const table of orderTables) tables.push({ table, columns: await liveColumnNames(table) });
    expect(await orderPrivilegeMismatches(admin, tables, true, true)).toEqual([]);
    // payment_bindings with checkout_attempts (the Checkout harness judges both; the attempt is unchanged here).
    expect(await checkoutPrivilegeMismatches(admin, true, true)).toEqual([]);
    expect(await webhookPrivilegeMismatches(admin, WEBHOOK_GRANTS_CONFIRMATION)).toEqual([]);
    // The reconciliation role and PUBLIC: unchanged on its eight tables and nothing on the other three of the six.
    expect(await reconPrivilegeMismatches(admin, RECON_TABLES)).toEqual([]);
    expect(
      await reconPrivilegeMismatches(admin, [
        ENTRY_TICKETS,
        NOTIFICATION_REQUESTS,
        WEBHOOK_RECEIPTS,
      ]),
    ).toEqual([]);
    // The identity sequences of the six tables (an INSERT fills the identity without them). Sequences of other tables
    // keep their earlier privileges (app_api_runtime uses business_profiles_id_seq since 0001), unchanged by this file.
    const sequences = (
      await admin.query(
        "SELECT t.name, pg_get_serial_sequence('app.' || t.name, 'id') AS sequence FROM unnest($1::text[]) t(name)",
        [[...CONFIRMATION_TABLES]],
      )
    ).rows.map((row) => row.sequence as string);
    expect(sequences).toHaveLength(6);
    for (const sequence of sequences) expect(sequence, "identity sequence").toBeTruthy();
    for (const [role] of RUNTIME_ROLE_SERVICES)
      for (const sequence of sequences)
        expect(
          (
            await admin.query(
              "SELECT has_sequence_privilege($1, $2, 'USAGE,SELECT,UPDATE') AS allowed",
              [role, sequence],
            )
          ).rows[0].allowed,
          `${role} ${sequence}`,
        ).toBe(false);
  });

  it(
    "TC-SEC-DB-001-017 over the API TLS pool every statement of the confirmation transaction passes in the order of plan section 1.1 (Order -> Allocation -> Offering): the Binding's amount and currency read by Session ID, the Order FOR UPDATE, the Allocations FOR UPDATE in id order, the Offering FOR UPDATE, the Order Items and the Event name read, the Allocation moved HELD -> COMMITTED with committed_at and the Offering counters moved by its quantity, two Tickets inserted (RETURNING only the 0013 columns), the Order moved to CONFIRMED with confirmed_at, the ENTRY_PURCHASE_CONFIRMED request written by enqueueNotificationRequest itself (created, then existing for the same input, source_reservation_id NULL), the Receipt moved to FAILED_RETRYABLE under a rolled-back savepoint and then to PROCESSED, each conditional on the handed-over processing_state and updated_at (SPEC-110 section 32 step 16); a rollback leaves nothing",
    async () => {
      expectGrantFile();
      const before = await snapshot();
      // The Receipt's state and updated_at as the intake hands them to the dispatch (SPEC-110 section 32 steps 6 / 9 /
      // 10): the step 16 update is conditional on both. Read outside the transaction, as the intake did.
      const handedOver = (
        await poolOf(API).query(
          `SELECT processing_state, updated_at::text AS updated_at
             FROM app.webhook_receipts WHERE stripe_event_id = $1`,
          [world.eventId],
        )
      ).rows;
      expect(handedOver).toHaveLength(1);
      expect(handedOver[0]?.processing_state).toBe("RECEIVED");
      const client = await poolOf(API).connect();
      try {
        await client.query("BEGIN");
        try {
          // Plan step 1: the Binding of the Session, with the amount that the confirmation compares (plan section 3.4),
          // then its Order FOR UPDATE.
          const binding = await client.query(
            `SELECT order_id::text AS order_id, amount_total::text AS amount_total, currency, is_active
               FROM app.payment_bindings WHERE stripe_checkout_session_id = $1`,
            [world.sessionId],
          );
          expect(binding.rows).toEqual([
            { order_id: world.orderId, amount_total: "2000", currency: "JPY", is_active: true },
          ]);
          const order = await client.query(
            `SELECT state, public_ref::text AS ref, total_amount::text AS total_amount, currency,
                    customer_profile_id::text AS owner, purpose
               FROM app.orders WHERE id = $1::bigint FOR UPDATE`,
            [world.orderId],
          );
          expect(order.rows).toEqual([
            {
              state: "AWAITING_PAYMENT",
              ref: world.orderRef,
              total_amount: "2000",
              currency: "JPY",
              owner: world.profileId,
              purpose: "ENTRY_TICKET_PURCHASE",
            },
          ]);
          // Plan step 2: the Entry Allocations of the Order in id order, FOR UPDATE.
          const allocations = await client.query(
            `SELECT id::text AS id, order_item_id::text AS item, offering_id::text AS offering, quantity, state
               FROM app.entry_sales_allocations WHERE order_id = $1::bigint ORDER BY id FOR UPDATE`,
            [world.orderId],
          );
          expect(allocations.rows).toEqual([
            {
              id: world.allocationId,
              item: world.itemId,
              offering: world.offeringId,
              quantity: 2,
              state: "HELD",
            },
          ]);
          // Plan step 3: their Offerings in id order, FOR UPDATE (SPEC-100 section 19 / 47 / 48).
          const offerings = await client.query(
            `SELECT id::text AS id, event_id::text AS event_id, held_quantity, committed_quantity
               FROM app.entry_ticket_offerings WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE`,
            [allocations.rows.map((row) => row.offering)],
          );
          expect(offerings.rows).toEqual([
            {
              id: world.offeringId,
              event_id: world.eventRowId,
              held_quantity: 2,
              committed_quantity: 0,
            },
          ]);
          // Plan step 4 (the checks of plan sections 3.3 / 3.4) and the render context of plan section 3.5: the Order
          // Items in line order and the Event name.
          const items = await client.query(
            `SELECT id::text AS id, line_no, quantity, unit_amount::text AS unit_amount, currency, item_name_snapshot
               FROM app.order_items WHERE order_id = $1::bigint ORDER BY line_no`,
            [world.orderId],
          );
          expect(items.rows).toEqual([
            {
              id: world.itemId,
              line_no: 1,
              quantity: 2,
              unit_amount: "1000",
              currency: "JPY",
              item_name_snapshot: "合成明細 4b0",
            },
          ]);
          const eventName = await client.query(
            "SELECT name FROM app.events WHERE id = $1::bigint",
            [offerings.rows[0]?.event_id],
          );
          expect(eventName.rows).toEqual([{ name: "合成イベント 4b0" }]);
          // Plan step 5: the Allocation is committed, and the Offering counters move by the committed quantity.
          const committed = await client.query(
            `UPDATE app.entry_sales_allocations SET state = 'COMMITTED', committed_at = transaction_timestamp()
              WHERE id = ANY($1::bigint[]) AND state = 'HELD'
              RETURNING offering_id::text AS offering, quantity`,
            [allocations.rows.map((row) => row.id)],
          );
          expect(committed.rows).toEqual([{ offering: world.offeringId, quantity: 2 }]);
          const counters = await client.query(
            `UPDATE app.entry_ticket_offerings
                SET held_quantity = held_quantity - $2::integer, committed_quantity = committed_quantity + $2::integer
              WHERE id = $1::bigint RETURNING held_quantity, committed_quantity`,
            [world.offeringId, committed.rows[0]?.quantity],
          );
          expect(counters.rows).toEqual([{ held_quantity: 0, committed_quantity: 2 }]);
          // Plan step 6: the Tickets (valid_from / valid_until stay NULL, plan Q5); RETURNING names 0013 columns only.
          const tickets = await client.query(
            `INSERT INTO app.entry_tickets (order_id, order_item_id, order_purpose, owner_profile_id, issuance_ordinal, state)
             SELECT $1::bigint, $2::bigint, 'ENTRY_TICKET_PURCHASE', $3::bigint, n, 'VALID' FROM generate_series(1, 2) n
             RETURNING public_ref::text AS ref, issuance_ordinal`,
            [world.orderId, world.itemId, world.profileId],
          );
          expect(tickets.rows.map((row) => row.issuance_ordinal).sort()).toEqual([1, 2]);
          // Plan step 7: the Order is confirmed.
          const confirmed = await client.query(
            `UPDATE app.orders SET state = 'CONFIRMED', confirmed_at = transaction_timestamp(),
                    updated_at = transaction_timestamp()
              WHERE id = $1::bigint AND state = 'AWAITING_PAYMENT' RETURNING state`,
            [world.orderId],
          );
          expect(confirmed.rows).toEqual([{ state: "CONFIRMED" }]);
          // Plan step 8: the ENTRY_PURCHASE_CONFIRMED request (SPEC-120 section 10), written by the repository helper the
          // confirmation calls (enqueueNotificationRequest, DB-XFN-001) on this app_api_runtime transaction, so that the
          // statement it really sends meets the column grants (PostgreSQL also asks for the privilege of a column written
          // as DEFAULT or NULL). The same input again converges on the row through the SPEC-120 section 8.3 recheck.
          const input = {
            notificationType: "ENTRY_PURCHASE_CONFIRMED",
            recipientProfileId: BigInt(world.profileId),
            sourceOrderId: BigInt(world.orderId),
            sourceReservationId: null,
            renderContext: {
              event_name: eventName.rows[0]?.name,
              order_ref: world.orderRef,
              confirmed_at: "2030-01-01T01:00:00.000Z",
              total: { amount: "2000", currency: "JPY" },
              entry_items: items.rows.map((row) => ({
                offering_name: row.item_name_snapshot,
                quantity: row.quantity,
              })),
            },
          } as NotificationEnqueueInput;
          const cause = notificationBusinessCauseKey(input);
          expect(await enqueueNotificationRequest(client, input)).toEqual({
            status: "created",
            businessCauseKey: cause,
          });
          expect(await enqueueNotificationRequest(client, input)).toEqual({
            status: "existing",
            businessCauseKey: cause,
          });
          const recheck = await client.query(
            `SELECT business_cause_key::text AS cause, notification_type, recipient_profile_id::text AS recipient,
                    source_order_id::text AS order_id, source_reservation_id, state, render_context
               FROM app.notification_requests WHERE business_cause_key = $1::uuid`,
            [cause],
          );
          expect(recheck.rows).toEqual([
            {
              cause,
              notification_type: "ENTRY_PURCHASE_CONFIRMED",
              recipient: world.profileId,
              order_id: world.orderId,
              source_reservation_id: null,
              state: "PENDING",
              render_context: input.renderContext,
            },
          ]);
          // Plan step 9 (SPEC-110 section 32 step 16): the Receipt and the other result columns in one statement,
          // conditional on the state and updated_at the intake handed over (no statement above touched the Receipt).
          // Both outcomes are run from that same handed-over state: the failure (FAILED_RETRYABLE with the error code)
          // under a savepoint that is rolled back, then the success (PROCESSED).
          const resultUpdate = (state: string, processedAt: string, errorCode: string) =>
            client.query(
              `UPDATE app.webhook_receipts
                  SET processing_state = '${state}', processed_at = ${processedAt}, last_error_code = ${errorCode},
                      updated_at = transaction_timestamp()
                WHERE stripe_event_id = $1 AND processing_state = $2 AND updated_at = $3::timestamptz
                RETURNING processing_state`,
              [world.eventId, handedOver[0]?.processing_state, handedOver[0]?.updated_at],
            );
          await client.query("SAVEPOINT receipt_failure_outcome");
          const retry = await resultUpdate("FAILED_RETRYABLE", "NULL", "'SYNTHETIC_4B0'");
          expect(retry.rows).toEqual([{ processing_state: "FAILED_RETRYABLE" }]);
          await client.query("ROLLBACK TO SAVEPOINT receipt_failure_outcome");
          const finalised = await resultUpdate("PROCESSED", "transaction_timestamp()", "NULL");
          expect(finalised.rows).toEqual([{ processing_state: "PROCESSED" }]);
        } finally {
          await client.query("ROLLBACK");
        }
      } finally {
        client.release();
      }
      // The rollback left nothing (the Offering counters included).
      expect(await snapshot()).toEqual(before);
    },
    TIMEOUT,
  );

  it(
    "TC-SEC-DB-001-017 every other statement is refused to app_api_runtime with 42501: on each of the six tables SELECT of every column it does not hold and SELECT * (where there is no table-level SELECT), INSERT naming any other column (identity and generated ones with DEFAULT), UPDATE of every other column alone or with a granted one, row locks where no column is updatable, DELETE and TRUNCATE; named: no Binding UPDATE and no Stripe identifier read, no Ticket validity, no Reservation source, no sent_at, no Notification Request or Ticket UPDATE, no Case column",
    async () => {
      expectGrantFile();
      const pool = poolOf(API);
      const counts = await Promise.all(CONFIRMATION_TABLES.map((table) => countRows(table)));
      for (const table of CONFIRMATION_TABLES)
        await expectApiTableBehavior(pool, admin, table, apiGrants(table));
      // payment_bindings: the deactivation, the completion, the receipt and the Stripe identifiers wait for U-2 (Q6).
      for (const assignment of [
        "is_active = false, deactivated_at = now()",
        "payment_completed_at = now()",
        "stripe_payment_intent_id = 'pi_test_synthetic4b0'",
        "stripe_charge_id = 'ch_test_synthetic4b0'",
        "stripe_receipt_url = 'https://example.com/receipt'",
        "amount_total = 0",
        "currency = 'USD'",
      ])
        await refused(pool, `UPDATE app.payment_bindings SET ${assignment} WHERE false`);
      await refused(
        pool,
        "SELECT stripe_payment_intent_id, stripe_charge_id FROM app.payment_bindings",
      );
      // entry_tickets: the validity (Q5: NULL), the times and the reference are the database's; no Ticket UPDATE.
      const ticket = CONFIRMATION_INSERT_COLUMNS[ENTRY_TICKETS] ?? [];
      for (const column of [
        "valid_from",
        "valid_until",
        "issued_at",
        "state_changed_at",
        "public_ref",
      ])
        await refused(
          pool,
          `INSERT INTO app.entry_tickets (${[...ticket, column].join(", ")}) VALUES (${[...ticket, column].map(() => "NULL").join(", ")})`,
        );
      await refused(pool, "UPDATE app.entry_tickets SET state = 'USED' WHERE false");
      await refused(pool, "SELECT owner_profile_id, state, valid_from FROM app.entry_tickets");
      // notification_requests: no Reservation source, no sent_at, no UPDATE (the email worker's, SPEC-120).
      const request = CONFIRMATION_INSERT_COLUMNS[NOTIFICATION_REQUESTS] ?? [];
      for (const column of ["source_reservation_id", "sent_at", "created_at", "updated_at"])
        await refused(
          pool,
          `INSERT INTO app.notification_requests (${[...request, column].join(", ")}) VALUES (${[...request, column].map(() => "NULL").join(", ")})`,
        );
      for (const assignment of [
        "state = 'SENT'",
        "sent_at = now()",
        "render_context = '{}'::jsonb",
      ])
        await refused(pool, `UPDATE app.notification_requests SET ${assignment} WHERE false`);
      await refused(pool, "SELECT sent_at FROM app.notification_requests");
      // orders and the Allocations: the money, the owner and the identity stay fixed. Each UPDATE below assigns DEFAULT,
      // so it needs no SELECT and the 42501 is the missing UPDATE privilege itself.
      for (const column of [
        "total_amount",
        "currency",
        "customer_profile_id",
        "purpose",
        "public_ref",
      ])
        await refused(pool, `UPDATE app.orders SET "${column}" = DEFAULT WHERE false`);
      for (const column of ["quantity", "offering_id", "held_at", "order_id"])
        await refused(
          pool,
          `UPDATE app.entry_sales_allocations SET "${column}" = DEFAULT WHERE false`,
        );
      // webhook_receipts: the Event, its digest and snapshot never change.
      for (const column of [
        "stripe_event_id",
        "payload_sha256",
        "canonical_snapshot",
        "event_type",
        "received_at",
      ])
        await refused(pool, `UPDATE app.webhook_receipts SET "${column}" = DEFAULT WHERE false`);
      await refused(pool, "SELECT processed_at, last_error_code FROM app.webhook_receipts");
      // The Case table is not part of this migration (plan U-1): no target column beyond 0012 / 0014.
      for (const column of ["payment_binding_id", "entry_ticket_id", "checkout_attempt_id"])
        expect(
          (
            await admin.query(
              `SELECT has_column_privilege($1, 'app.consistency_review_cases', $2, 'INSERT') AS i,
                      has_column_privilege($1, 'app.consistency_review_cases', $2, 'SELECT') AS s`,
              [API, column],
            )
          ).rows[0],
          column,
        ).toEqual({ i: false, s: false });
      expect(await Promise.all(CONFIRMATION_TABLES.map((table) => countRows(table)))).toEqual(
        counts,
      );
    },
    TIMEOUT,
  );

  it(
    "TC-SEC-DB-001-017 the other runtime roles gain nothing: app_email_runtime and app_reconciliation_runtime are refused the confirmation statements (UPDATE of confirmed_at, committed_at and processing_state, INSERT into entry_tickets and notification_requests, SELECT of amount_total and business_cause_key) with 42501",
    async () => {
      expectGrantFile();
      for (const role of ["app_email_runtime", RECONCILIATION_ROLE]) {
        const pool = poolOf(role);
        for (const statement of [
          "UPDATE app.orders SET confirmed_at = now() WHERE false",
          "UPDATE app.entry_sales_allocations SET committed_at = now() WHERE false",
          "UPDATE app.webhook_receipts SET processing_state = 'PROCESSED' WHERE false",
          "UPDATE app.webhook_receipts SET processed_at = now(), last_error_code = NULL WHERE false",
          `INSERT INTO app.entry_tickets (${(CONFIRMATION_INSERT_COLUMNS[ENTRY_TICKETS] ?? []).join(", ")}) VALUES (${(CONFIRMATION_INSERT_COLUMNS[ENTRY_TICKETS] ?? []).map(() => "NULL").join(", ")})`,
          `INSERT INTO app.notification_requests (${(CONFIRMATION_INSERT_COLUMNS[NOTIFICATION_REQUESTS] ?? []).join(", ")}) VALUES (${(CONFIRMATION_INSERT_COLUMNS[NOTIFICATION_REQUESTS] ?? []).map(() => "NULL").join(", ")})`,
          "SELECT amount_total, currency FROM app.payment_bindings",
          "SELECT business_cause_key, render_context FROM app.notification_requests",
        ])
          await expect(pool.query(statement), `${role}: ${statement}`).rejects.toMatchObject({
            code: "42501",
          });
      }
    },
    TIMEOUT,
  );
});
