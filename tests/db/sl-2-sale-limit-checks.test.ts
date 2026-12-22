import { randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../packages/db/src/index.ts";
import { installSyntheticDirectory, prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { dropSaleLimitChecks, SALE_LIMIT_CHECKS } from "../harness/db/sale-limit-faults.ts";
import {
  copyMigrationSet,
  inCwd,
  REPO_MIGRATIONS,
  saleLimitMigrationIndex,
} from "../harness/db/sale-limit-migration.ts";

// PR-SL-2 (UCR-030-005, UCR-030-006): the ten named CHECKs of SPEC-100 DB-SAL-003 (the sale name rule of SPEC-030
// BR-SAL-010 on the three sales configuration names and the Order Item name Snapshot) and DB-MNY-003 (the amount limit of
// BR-SAL-011, 99,999,999 in the minor unit, on the three sales unit prices, the Order Item unit price and line total, and
// the Order total), on real PostgreSQL 17 (TST-GEN-004, TST-DB-001, G3).
//
// TC-DB-010-001 / TC-DB-011-001 (TST-DB-010 (1), TST-DB-011 (1)) run on this file's isolated database with every
// migration applied: each value is written in its own savepoint inside a transaction that the case rolls back, and a
// refusal is identified by SQLSTATE 23514 and the constraint name (TST-DB-005), never by the message text.
// TC-DB-010-002 / TC-DB-011-002 (TST-DB-010 (2), TST-DB-011 (2), SPEC-100 section 61, DB-MIG-005) run on a second database
// created by this file, migrated only up to the migration before the sale limit file (a temporary copy of the repository
// migrations, as in the old-build readiness tests): for each of the ten CHECKs a committed row breaks it, and applying the
// sale limit migration with the production runner must fail with 23514 naming that CHECK, change no row, leave the
// journal where it was and leave none of the ten constraints behind (not even NOT VALID). Once the row is put back the
// same database takes the migration. The migration file is found by its name after the number, so a renumbering before
// the merge keeps this file valid. Synthetic data only.

const sourceUrl = process.env.TEST_DATABASE_URL;
if (!sourceUrl || !process.env.TEST_DATABASE_CA)
  throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

const TIMEOUT = 120_000;
const LIMIT = 99_999_999;
const SUPPLEMENTARY = "\u{1F600}"; // four bytes in UTF-8, two UTF-16 code units, one code point
const NAME_CHECKS = SALE_LIMIT_CHECKS.filter((check) => /_name(_snapshot)?$/.test(check.name));
const AMOUNT_CHECKS = SALE_LIMIT_CHECKS.filter((check) => check.name.endsWith("_limit"));

type Row = Record<string, unknown>;
type Outcome = "accepted" | { code: string | undefined; constraint: string | undefined };

/** The characters ECMAScript String.prototype.trim() removes that the cases put at the start or the end of a name. */
const TRIMMED = [
  "\u0020",
  "\u3000",
  "\u00a0",
  "\ufeff",
  "\u2028",
  "\u2029",
  "\u0009",
  "\u1680",
  "\u205f",
  "\u2000",
  "\u200a",
  "\u202f",
];
const hex = (value: string) =>
  `U+${(value.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;

/** TST-DB-010 (1): names the CHECK refuses. A lone surrogate cannot be stored in UTF-8 text and is not a DB case. */
const REFUSED_NAMES: readonly (readonly [string, string])[] = [
  ["empty", ""],
  ["U+0020 only", " "],
  ["U+3000 only", "\u3000"],
  ["U+0020 and U+3000 only", " \u3000 "],
  ["201 code points", "合".repeat(201)],
  ["201 four-byte characters", SUPPLEMENTARY.repeat(201)],
  ["C0 U+0001 inside", "合成\u0001名称"],
  ["a tab inside", "合成\t名称"],
  ["a line feed inside", "合成\n名称"],
  ["C0 U+001F inside", "合成\u001f名称"],
  ["DEL inside", "合成\u007f名称"],
  ["C1 U+0080 inside", "合成\u0080名称"],
  ["C1 U+0085 inside", "合成\u0085名称"],
  ["C1 U+009F at the end", "合成名称\u009f"],
  ...TRIMMED.flatMap((space) => [
    [`leading ${hex(space)}`, `${space}合成名称`] as const,
    [`trailing ${hex(space)}`, `合成名称${space}`] as const,
  ]),
];

/** TST-DB-010 (1): names the CHECK accepts, with their code point count. */
const ACCEPTED_NAMES: readonly (readonly [string, string])[] = [
  ["one character", "A"],
  ["200 four-byte characters", SUPPLEMENTARY.repeat(200)],
  [
    "200 code points mixing four-byte characters",
    `${"合".repeat(100)}${SUPPLEMENTARY.repeat(100)}`,
  ],
  ["an inner U+0020", "合成 名称"],
  ["an inner U+3000", "合成\u3000名称"],
  ["an inner U+00A0 (not Cc)", "合成\u00a0名称"],
];

let admin: Client;

beforeAll(async () => {
  admin = new Client({ connectionString: sourceUrl });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  await installSyntheticDirectory(admin);
}, TIMEOUT);

afterAll(async () => {
  await admin?.end();
});

// ---- helpers ---------------------------------------------------------------------------------------

let counter = 0;
const uuid = () =>
  `00000000-0000-4000-8000-${(0x5120000 + ++counter).toString(16).padStart(12, "0")}`;

const SALES_PERIOD = {
  currency: "JPY",
  sales_starts_at: "2030-01-01T00:00:00Z",
  sales_ends_at: "2030-01-02T00:00:00Z",
  sale_control_state: "ENABLED",
};

function insertSql(table: string, row: Row, returning = "id"): [string, unknown[]] {
  const columns = Object.keys(row);
  return [
    `INSERT INTO app.${table}(${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING ${returning}`,
    Object.values(row),
  ];
}

async function insert(client: Client, table: string, row: Row): Promise<string> {
  const [statement, values] = insertSql(table, row);
  return (await client.query(statement, values)).rows[0].id as string;
}

/** Runs one statement in its own savepoint; a failure is rolled back to the savepoint and reported by code and name. */
async function outcome(statement: string, values: unknown[]): Promise<Outcome> {
  await admin.query("SAVEPOINT sl2_case");
  try {
    await admin.query(statement, values);
    await admin.query("RELEASE SAVEPOINT sl2_case");
    return "accepted";
  } catch (error) {
    await admin.query("ROLLBACK TO SAVEPOINT sl2_case");
    const failure = error as { code?: string; constraint?: string };
    return { code: failure.code, constraint: failure.constraint };
  }
}

const refusedBy = (constraint: string) => ({ code: "23514", constraint });

async function inRolledBackTransaction(run: () => Promise<void>): Promise<void> {
  await admin.query("BEGIN");
  try {
    await run();
  } finally {
    await admin.query("ROLLBACK");
  }
}

interface Parents {
  profile: string;
  event: string;
  offering: string;
  config: string;
  goods: string;
  goodsOrder: string;
}

/** Valid parents (the defaults satisfy every CHECK), created by the given client. */
async function insertParents(client: Client): Promise<Parents> {
  const profile = await insert(client, "business_profiles", { auth_subject: uuid() });
  const event = await insert(client, "events", { name: "合成イベント" });
  const offering = await insert(client, "entry_ticket_offerings", offeringRow(event));
  const config = await insert(client, "karaoke_sales_configurations", karaokeRow(event));
  const goods = await insert(client, "goods", goodsRow(event));
  const goodsOrder = await insert(client, "orders", orderRow(profile));
  return { profile, event, offering, config, goods, goodsOrder };
}

const offeringRow = (event: string, o: Row = {}): Row => ({
  event_id: event,
  name: "合成入場券",
  unit_amount: 1000,
  sales_capacity: 100,
  purchase_limit: 4,
  ...SALES_PERIOD,
  ...o,
});
const karaokeRow = (event: string, o: Row = {}): Row => ({
  event_id: event,
  name: "合成カラオケ",
  unit_amount: 500,
  purchase_limit: 2,
  ...SALES_PERIOD,
  ...o,
});
const goodsRow = (event: string, o: Row = {}): Row => ({
  event_id: event,
  name: "合成グッズ",
  unit_amount: 2000,
  purchase_limit: 3,
  ...SALES_PERIOD,
  ...o,
});
const orderRow = (profile: string, o: Row = {}): Row => ({
  purchase_cause_key: uuid(),
  customer_profile_id: profile,
  purpose: "GOODS_PURCHASE",
  state: "PREPARED",
  currency: "JPY",
  total_amount: 1000,
  ...o,
});
let lineNo = 0;
const itemRow = (p: Parents, o: Row = {}): Row => ({
  order_id: p.goodsOrder,
  purpose: "GOODS_PURCHASE",
  line_no: ++lineNo,
  quantity: 1,
  unit_amount: 1000,
  currency: "JPY",
  item_name_snapshot: "合成明細",
  goods_id: p.goods,
  ...o,
});

/** The writes of one column: a fresh row with the value, and (for an existing valid row) an UPDATE to the value. */
interface Target {
  table: string;
  column: string;
  check: string;
  row: (p: Parents, value: unknown) => Row;
}

const NAME_TARGETS: readonly Target[] = [
  {
    table: "entry_ticket_offerings",
    column: "name",
    check: "ck_entry_ticket_offerings_name",
    row: (p, name) => offeringRow(p.event, { name }),
  },
  {
    table: "karaoke_sales_configurations",
    column: "name",
    check: "ck_karaoke_sales_configurations_name",
    row: (p, name) => karaokeRow(p.event, { name }),
  },
  {
    table: "goods",
    column: "name",
    check: "ck_goods_name",
    row: (p, name) => goodsRow(p.event, { name }),
  },
  {
    table: "order_items",
    column: "item_name_snapshot",
    check: "ck_order_items_item_name_snapshot",
    row: (p, name) => itemRow(p, { item_name_snapshot: name }),
  },
];

const UNIT_AMOUNT_TARGETS: readonly Target[] = [
  {
    table: "entry_ticket_offerings",
    column: "unit_amount",
    check: "ck_entry_ticket_offerings_unit_amount_limit",
    row: (p, unit_amount) => offeringRow(p.event, { unit_amount }),
  },
  {
    table: "karaoke_sales_configurations",
    column: "unit_amount",
    check: "ck_karaoke_sales_configurations_unit_amount_limit",
    row: (p, unit_amount) => karaokeRow(p.event, { unit_amount }),
  },
  {
    table: "goods",
    column: "unit_amount",
    check: "ck_goods_unit_amount_limit",
    row: (p, unit_amount) => goodsRow(p.event, { unit_amount }),
  },
  {
    table: "orders",
    column: "total_amount",
    check: "ck_orders_total_amount_limit",
    row: (p, total_amount) => orderRow(p.profile, { total_amount }),
  },
];

/** A value of the target column that satisfies every CHECK, for the existing row an UPDATE starts from. */
const validValue = (target: Target) => (target.column.includes("name") ? "合成" : 1);

/** INSERT of a fresh row with the value, and UPDATE of an existing valid row of the same table to the value. */
async function writeOutcomes(
  target: Target,
  p: Parents,
  value: unknown,
): Promise<{ insert: Outcome; update: Outcome }> {
  const [statement, values] = insertSql(target.table, target.row(p, value));
  const inserted = await outcome(statement, values);
  const id = await insert(admin, target.table, target.row(p, validValue(target)));
  const updated = await outcome(
    `UPDATE app.${target.table} SET ${target.column} = $1 WHERE id = $2`,
    [value, id],
  );
  return { insert: inserted, update: updated };
}

// ---- TC-DB-010-001 ---------------------------------------------------------------------------------

describe("TC-DB-010-001 the sale name CHECKs of DB-SAL-003 on the four name columns (TST-DB-010 (1), real PostgreSQL 17)", () => {
  it("TC-DB-010-001 the database counts code points: its encoding is UTF8", async () => {
    expect((await admin.query("SHOW server_encoding")).rows[0].server_encoding).toBe("UTF8");
  });

  for (const target of NAME_TARGETS) {
    it(
      `TC-DB-010-001 ${target.table}.${target.column}: every refused name is 23514 ${target.check} on INSERT and on UPDATE, every accepted name is stored unchanged`,
      async () => {
        await inRolledBackTransaction(async () => {
          const p = await insertParents(admin);
          for (const [label, name] of REFUSED_NAMES) {
            const result = await writeOutcomes(target, p, name);
            expect(result.insert, `${label} INSERT`).toEqual(refusedBy(target.check));
            expect(result.update, `${label} UPDATE`).toEqual(refusedBy(target.check));
          }
          for (const [label, name] of ACCEPTED_NAMES) {
            const [statement, values] = insertSql(
              target.table,
              target.row(p, name),
              `${target.column} AS stored, char_length(${target.column}) AS length`,
            );
            const stored = (await admin.query(statement, values)).rows[0];
            expect(stored.stored, label).toBe(name);
            expect(stored.length, label).toBe([...name].length);
            const result = await writeOutcomes(target, p, name);
            expect(result, label).toEqual({ insert: "accepted", update: "accepted" });
          }
          // The boundary is exactly 200 code points: 200 four-byte characters are 400 UTF-16 code units.
          expect(SUPPLEMENTARY.repeat(200).length).toBe(400);
        });
      },
      TIMEOUT,
    );
  }
});

// ---- TC-DB-011-001 ---------------------------------------------------------------------------------

describe("TC-DB-011-001 the amount limit CHECKs of DB-MNY-003 (TST-DB-011 (1), real PostgreSQL 17)", () => {
  for (const target of UNIT_AMOUNT_TARGETS) {
    it(
      `TC-DB-011-001 ${target.table}.${target.column}: 0 and 99,999,999 are accepted, 100,000,000 is 23514 ${target.check} on INSERT and on UPDATE, and the existing >= 0 CHECK is unchanged`,
      async () => {
        await inRolledBackTransaction(async () => {
          const p = await insertParents(admin);
          for (const value of [0, LIMIT, String(LIMIT)])
            expect(await writeOutcomes(target, p, value), `${value}`).toEqual({
              insert: "accepted",
              update: "accepted",
            });
          for (const value of [LIMIT + 1, "9007199254740993", "9223372036854775807"])
            expect(await writeOutcomes(target, p, value), `${value}`).toEqual({
              insert: refusedBy(target.check),
              update: refusedBy(target.check),
            });
          const nonNegative = target.check.replace(/_limit$/, "");
          expect(await writeOutcomes(target, p, -1), "-1").toEqual({
            insert: refusedBy(nonNegative),
            update: refusedBy(nonNegative),
          });
        });
      },
      TIMEOUT,
    );
  }

  it(
    "TC-DB-011-001 order_items.unit_amount: 99,999,999 x 1 is accepted, and 100,000,000 is refused by ck_order_items_unit_amount_limit itself (shown with the line total CHECK dropped in the rolled-back transaction)",
    async () => {
      await inRolledBackTransaction(async () => {
        const p = await insertParents(admin);
        const [ok, okValues] = insertSql(
          "order_items",
          itemRow(p, { unit_amount: LIMIT }),
          "unit_amount, line_total_amount",
        );
        expect((await admin.query(ok, okValues)).rows[0]).toEqual({
          unit_amount: String(LIMIT),
          line_total_amount: String(LIMIT),
        });
        // A unit price above the limit always gives a line total above it too, and PostgreSQL reports one CHECK only;
        // with ck_order_items_line_total_amount_limit dropped for this transaction the unit price CHECK alone answers.
        expect(
          await dropSaleLimitChecks(admin, ["ck_order_items_line_total_amount_limit"]),
        ).toEqual([]);
        const [statement, values] = insertSql(
          "order_items",
          itemRow(p, { unit_amount: LIMIT + 1 }),
        );
        expect(await outcome(statement, values)).toEqual(
          refusedBy("ck_order_items_unit_amount_limit"),
        );
        const id = await insert(admin, "order_items", itemRow(p));
        expect(
          await outcome("UPDATE app.order_items SET unit_amount = $1 WHERE id = $2", [
            LIMIT + 1,
            id,
          ]),
        ).toEqual(refusedBy("ck_order_items_unit_amount_limit"));
        expect(
          await outcome("UPDATE app.order_items SET unit_amount = -1 WHERE id = $1", [id]),
        ).toEqual(refusedBy("ck_order_items_unit_amount"));
      });
    },
    TIMEOUT,
  );

  it(
    "TC-DB-011-001 order_items.line_total_amount: 33,333,333 x 3 is accepted, 50,000,000 x 2 is refused, 99,999,999 x 2,147,483,647 is 23514 and not the generated-column overflow 22003, and an UPDATE of the quantity past the limit is refused",
    async () => {
      await inRolledBackTransaction(async () => {
        const p = await insertParents(admin);
        const [ok, okValues] = insertSql(
          "order_items",
          itemRow(p, { unit_amount: 33_333_333, quantity: 3 }),
          "id, line_total_amount",
        );
        const created = (await admin.query(ok, okValues)).rows[0];
        expect(created.line_total_amount).toBe(String(LIMIT));
        for (const [unit, quantity] of [
          [50_000_000, 2],
          [LIMIT, 2],
          [1, LIMIT + 1],
          [LIMIT, 2_147_483_647],
        ] as const) {
          const [statement, values] = insertSql(
            "order_items",
            itemRow(p, { unit_amount: unit, quantity }),
          );
          expect(await outcome(statement, values), `${unit} x ${quantity}`).toEqual(
            refusedBy("ck_order_items_line_total_amount_limit"),
          );
        }
        expect(
          await outcome("UPDATE app.order_items SET quantity = 4 WHERE id = $1", [created.id]),
        ).toEqual(refusedBy("ck_order_items_line_total_amount_limit"));
        expect(
          (
            await admin.query(
              "SELECT quantity, line_total_amount FROM app.order_items WHERE id = $1",
              [created.id],
            )
          ).rows[0],
        ).toEqual({ quantity: 3, line_total_amount: String(LIMIT) });
      });
    },
    TIMEOUT,
  );
});

// ---- TC-DB-010-002 / TC-DB-011-002 -----------------------------------------------------------------

/** One committed row that breaks one CHECK, and how to put it back. */
interface Violation {
  check: string;
  /** The CHECKs the row breaks; PostgreSQL names one of them. */
  broken: readonly string[];
  apply: (setup: Client, history: History) => Promise<void>;
  revert: (setup: Client, history: History) => Promise<void>;
}

interface History {
  parents: Parents;
  entryOrder: string;
  entryItem: string;
  goodsItem: string;
}

const setColumn =
  (table: string, column: string, value: unknown, pick: (h: History) => string) =>
  (setup: Client, h: History) =>
    setup
      .query(`UPDATE app.${table} SET ${column} = $1 WHERE id = $2`, [value, pick(h)])
      .then(() => undefined);

function violation(
  check: string,
  table: string,
  column: string,
  bad: unknown,
  good: unknown,
  pick: (h: History) => string,
  broken: readonly string[] = [check],
): Violation {
  return {
    check,
    broken,
    apply: setColumn(table, column, bad, pick),
    revert: setColumn(table, column, good, pick),
  };
}

const VIOLATIONS: readonly Violation[] = [
  violation(
    "ck_entry_ticket_offerings_name",
    "entry_ticket_offerings",
    "name",
    " 合成入場券",
    "合成入場券",
    (h) => h.parents.offering,
  ),
  violation(
    "ck_karaoke_sales_configurations_name",
    "karaoke_sales_configurations",
    "name",
    "合成\u0085カラオケ",
    "合成カラオケ",
    (h) => h.parents.config,
  ),
  violation(
    "ck_goods_name",
    "goods",
    "name",
    "合".repeat(201),
    "合成グッズ",
    (h) => h.parents.goods,
  ),
  // TST-DB-010 (2): a Snapshot of spaces only.
  violation(
    "ck_order_items_item_name_snapshot",
    "order_items",
    "item_name_snapshot",
    " \u3000 ",
    "合成明細",
    (h) => h.goodsItem,
  ),
  violation(
    "ck_entry_ticket_offerings_unit_amount_limit",
    "entry_ticket_offerings",
    "unit_amount",
    LIMIT + 1,
    1000,
    (h) => h.parents.offering,
  ),
  violation(
    "ck_karaoke_sales_configurations_unit_amount_limit",
    "karaoke_sales_configurations",
    "unit_amount",
    LIMIT + 1,
    500,
    (h) => h.parents.config,
  ),
  violation(
    "ck_goods_unit_amount_limit",
    "goods",
    "unit_amount",
    LIMIT + 1,
    2000,
    (h) => h.parents.goods,
  ),
  // A unit price above the limit also makes the line total above it.
  violation(
    "ck_order_items_unit_amount_limit",
    "order_items",
    "unit_amount",
    LIMIT + 1,
    1000,
    (h) => h.goodsItem,
    ["ck_order_items_unit_amount_limit", "ck_order_items_line_total_amount_limit"],
  ),
  // The unit price stays within the limit; only the line total (50,000,000 x 2) breaks it.
  {
    check: "ck_order_items_line_total_amount_limit",
    broken: ["ck_order_items_line_total_amount_limit"],
    apply: (setup, h) =>
      setup
        .query("UPDATE app.order_items SET unit_amount = 50000000, quantity = 2 WHERE id = $1", [
          h.entryItem,
        ])
        .then(() => undefined),
    revert: (setup, h) =>
      setup
        .query("UPDATE app.order_items SET unit_amount = 1000, quantity = 1 WHERE id = $1", [
          h.entryItem,
        ])
        .then(() => undefined),
  },
  violation(
    "ck_orders_total_amount_limit",
    "orders",
    "total_amount",
    LIMIT + 1,
    1000,
    (h) => h.entryOrder,
  ),
];

describe("TC-DB-010-002 TC-DB-011-002 a database with a row that breaks a sale limit CHECK refuses the migration and keeps everything (TST-DB-010 (2), TST-DB-011 (2), real PostgreSQL 17)", () => {
  const name = `r39x_sl2_mig_${randomUUID().replaceAll("-", "")}`;
  let root: Client;
  let setup: Client;
  let url: string;
  let oldRoot: string;
  let nextRoot: string | undefined;
  let oldVersions: string[];
  let nextVersion: string | undefined;
  let history: History;

  async function migrate(): Promise<void> {
    const migrator = new Client({ connectionString: url });
    await migrator.connect();
    try {
      await migrator.query("SET ROLE app_migrator");
      await inCwd(nextRoot as string, () => runMigrations(migrator));
    } finally {
      await migrator.end();
    }
  }

  async function journal(): Promise<string[]> {
    return (
      await setup.query('SELECT version FROM app.schema_migrations ORDER BY version COLLATE "C"')
    ).rows.map((row) => row.version as string);
  }

  /** The ten constraints as they exist (any validation state), by name. */
  async function saleLimitConstraints(): Promise<{ name: string; validated: boolean }[]> {
    return (
      await setup.query(
        `SELECT conname, convalidated FROM pg_constraint
          WHERE connamespace = 'app'::regnamespace AND conname = ANY($1::text[]) ORDER BY conname COLLATE "C"`,
        [SALE_LIMIT_CHECKS.map((check) => check.name)],
      )
    ).rows.map((row) => ({ name: row.conname as string, validated: row.convalidated as boolean }));
  }

  /** Every row of every app table (schema_migrations included), as jsonb, in a stable order. */
  async function everyRow(): Promise<Record<string, unknown[]>> {
    const tables = (
      await setup.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'app' ORDER BY tablename COLLATE "C"`,
      )
    ).rows.map((row) => row.tablename as string);
    const result: Record<string, unknown[]> = {};
    for (const table of tables)
      result[table] = (
        await setup.query(
          `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]'::jsonb) AS rows FROM app.${table} t`,
        )
      ).rows[0].rows;
    return result;
  }

  beforeAll(async () => {
    root = new Client({ connectionString: sourceUrl });
    await root.connect();
    await root.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    await root.query(`ALTER DATABASE "${name}" SET r39x.environment TO 'test'`);
    const scenarioUrl = new URL(sourceUrl as string);
    scenarioUrl.pathname = `/${name}`;
    url = scenarioUrl.href;
    const names = (await readdir(REPO_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
    const next = saleLimitMigrationIndex(names);
    const oldNames = next < 0 ? names : names.slice(0, next);
    oldVersions = oldNames.map((file) => file.slice(0, -4));
    oldRoot = await copyMigrationSet("r39x-sl2-old-", oldNames);
    // Until the sale limit migration exists, every case below fails on the missing next set.
    if (next >= 0) {
      nextVersion = names[next]?.slice(0, -4);
      nextRoot = await copyMigrationSet("r39x-sl2-next-", names.slice(0, next + 1));
    }
    setup = new Client({ connectionString: url });
    await setup.connect();
    await inCwd(oldRoot, () => prepareFoundationDatabase(setup));
    await installSyntheticDirectory(setup);
    // Committed history that satisfies every CHECK: an Entry Order with its line and a Goods Order with its line.
    const parents = await insertParents(setup);
    const entryOrder = await insert(
      setup,
      "orders",
      orderRow(parents.profile, { purpose: "ENTRY_TICKET_PURCHASE" }),
    );
    const { goods_id: _goods, ...entryLine } = itemRow(parents, {
      order_id: entryOrder,
      purpose: "ENTRY_TICKET_PURCHASE",
    });
    const entryItem = await insert(setup, "order_items", {
      ...entryLine,
      entry_offering_id: parents.offering,
    });
    const goodsItem = await insert(setup, "order_items", itemRow(parents));
    history = { parents, entryOrder, entryItem, goodsItem };
  }, TIMEOUT);

  afterAll(async () => {
    await setup?.end().catch(() => undefined);
    try {
      await root?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await root?.end();
      for (const dir of [oldRoot, nextRoot])
        if (dir) await rm(dir, { recursive: true, force: true });
    }
  }, TIMEOUT);

  it("TC-DB-010-002 the scenario starts before the sale limit migration: the journal stops before it and none of the ten constraints exists", async () => {
    expect(nextRoot, "migration NNNN_sale_name_amount_limits.sql exists").toBeDefined();
    expect(await journal()).toEqual(oldVersions);
    expect(await saleLimitConstraints()).toEqual([]);
    expect(NAME_CHECKS).toHaveLength(4);
    expect(AMOUNT_CHECKS).toHaveLength(6);
  });

  for (const v of VIOLATIONS) {
    const id = NAME_CHECKS.some((check) => check.name === v.check)
      ? "TC-DB-010-002"
      : "TC-DB-011-002";
    it(
      `${id} a committed row that breaks ${v.check} makes the migration fail with 23514 naming it; no row changes, the journal stays, no constraint is left (not even NOT VALID)`,
      async () => {
        expect(nextRoot, "migration NNNN_sale_name_amount_limits.sql exists").toBeDefined();
        await v.apply(setup, history);
        try {
          const before = await everyRow();
          const failure = await migrate().then(
            () => undefined,
            (error: { code?: string; constraint?: string }) => error,
          );
          expect(failure?.code, "SQLSTATE").toBe("23514");
          expect(v.broken).toContain(failure?.constraint);
          expect(await everyRow()).toEqual(before);
          expect(await journal()).toEqual(oldVersions);
          expect(await saleLimitConstraints()).toEqual([]);
        } finally {
          await v.revert(setup, history);
        }
      },
      TIMEOUT,
    );
  }

  it(
    "TC-DB-011-002 once no row breaks a CHECK the same database takes the migration: the journal gains it, the ten constraints exist validated, and every row is kept",
    async () => {
      expect(nextRoot, "migration NNNN_sale_name_amount_limits.sql exists").toBeDefined();
      const before = await everyRow();
      await migrate();
      expect(await journal()).toEqual([...oldVersions, nextVersion]);
      expect(await saleLimitConstraints()).toEqual(
        SALE_LIMIT_CHECKS.map((check) => ({ name: check.name, validated: true })).sort((a, b) =>
          Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
        ),
      );
      const after = await everyRow();
      const { schema_migrations: journalBefore, ...rowsBefore } = before;
      const { schema_migrations: journalAfter, ...rowsAfter } = after;
      expect(rowsAfter).toEqual(rowsBefore);
      expect(journalAfter?.length).toBe((journalBefore?.length ?? 0) + 1);
    },
    TIMEOUT,
  );
});
