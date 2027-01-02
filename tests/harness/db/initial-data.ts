import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import type { MigrationLock } from "../../../packages/db/src/migration-lock.ts";
import { createLogger } from "../../../packages/observability/src/index.ts";

// PR-SEED harness (SPEC-170 TST-SEED-001..006, SPEC-180 INF-SEED-001..006). Synthetic values only; the
// names, dates and amounts below do not describe any real venue, event or price (DB-SEED-006).

export const SEED_ACTOR_REF = "gha:example-repo:test";
export const SEED_LOCK_NAME = "app:initial-data-seed";

/** A per-run probe that must never reach a log, a stdout line, or an Audit Event column. */
export function newMarker(): string {
  return `SEEDPROBE${randomBytes(8).toString("hex")}`;
}

// Distinctive seven digit numbers: long enough that a UUID or timestamp cannot contain them by chance.
export const PROBE_UNIT_AMOUNT = 7351912;
export const PROBE_CAPACITY = 4817263;

export type KaraokeInput = {
  sales_configuration: Record<string, unknown>;
  exclusive_scopes: Record<string, unknown>[];
  slot_windows: Record<string, unknown>[];
};

export type InitialDataInput = {
  event: Record<string, unknown>;
  entry_ticket_offerings: Record<string, unknown>[];
  /** UCR-180-007 (DB-SEED-001, DB-SEED-003): `null` defers the Goods. */
  goods: Record<string, unknown>[] | null;
  /** UCR-180-007: `null` defers the Karaoke Sales Configuration, the Scopes and their Slots together. */
  karaoke: KaraokeInput | null;
};

export const GOODS_REQUIRED_COLUMNS = [
  "name",
  "unit_amount",
  "currency",
  "sales_starts_at",
  "sales_ends_at",
  "purchase_limit",
] as const;
export const KARAOKE_SALES_CONFIGURATION_COLUMNS = [
  "name",
  "unit_amount",
  "currency",
  "sales_starts_at",
  "sales_ends_at",
  "purchase_limit",
] as const;

/** Synthetic Goods rows (DB-SEED-006). */
export function buildGoodsInput(
  options: { count?: number; marker?: string; variant?: "full" | "minimal" } = {},
): Record<string, unknown>[] {
  const marker = options.marker ?? newMarker();
  return Array.from({ length: options.count ?? 1 }, (_, index) => ({
    name: `${marker} 合成データ グッズ ${index + 1}`,
    ...(options.variant === "minimal"
      ? {}
      : { description: `${marker} 合成データ グッズの説明 ${index + 1}` }),
    unit_amount: PROBE_UNIT_AMOUNT + 100 + index,
    currency: "JPY",
    sales_starts_at: "2030-04-01T00:00:00+09:00",
    sales_ends_at: "2030-05-12T21:00:00+09:00",
    purchase_limit: 2,
  }));
}

/**
 * Synthetic Karaoke input: one Sales Configuration, `scopeCount` Scopes and the windows (by default
 * three synthetic days of one hour each, i.e. three Slots per window and Scope).
 */
export function buildKaraokeInput(
  options: {
    marker?: string;
    scopeCount?: number;
    windows?: { window_start: string; window_end: string }[];
  } = {},
): KaraokeInput {
  const marker = options.marker ?? newMarker();
  return {
    sales_configuration: {
      name: `${marker} 合成データ カラオケ`,
      unit_amount: PROBE_UNIT_AMOUNT + 200,
      currency: "JPY",
      sales_starts_at: "2030-04-01T00:00:00+09:00",
      sales_ends_at: "2030-05-12T21:00:00+09:00",
      purchase_limit: 1,
    },
    exclusive_scopes: Array.from({ length: options.scopeCount ?? 1 }, (_, index) => ({
      name: `${marker} 合成データ 機材 ${index + 1}`,
      sort_order: index,
    })),
    slot_windows: options.windows ?? [
      { window_start: "2030-05-10T18:00:00+09:00", window_end: "2030-05-10T19:00:00+09:00" },
      { window_start: "2030-05-11T18:00:00+09:00", window_end: "2030-05-11T19:00:00+09:00" },
      { window_start: "2030-05-12T18:00:00+09:00", window_end: "2030-05-12T19:00:00+09:00" },
    ],
  };
}

export const EVENT_INPUT_COLUMNS = [
  "name",
  "summary",
  "starts_at",
  "ends_at",
  "venue_name",
  "venue_details",
  "access_information",
  "participant_notices",
] as const;
export const OFFERING_REQUIRED_COLUMNS = [
  "name",
  "unit_amount",
  "currency",
  "sales_starts_at",
  "sales_ends_at",
  "sales_capacity",
  "purchase_limit",
] as const;
export const OFFERING_OPTIONAL_COLUMNS = [
  "description",
  "checkin_opens_at",
  "checkin_closes_at",
] as const;

/** The `changed_fields` the plan (D-6 (g)) expects: created input columns plus the fixed-value columns. */
export const EVENT_FIXED_FIELDS = ["business_timezone"] as const;
export const OFFERING_FIXED_FIELDS = [
  "sale_control_state",
  "held_quantity",
  "committed_quantity",
] as const;

export function buildInitialDataInput(
  options: {
    /** `full` sets every optional column; `minimal` leaves every nullable column out. */
    variant?: "full" | "minimal";
    offeringCount?: number;
    marker?: string;
    /** Merged over the Event object (use `undefined` to drop a key). */
    event?: Record<string, unknown>;
    /** Merged over the offering at that index. */
    offering?: (index: number) => Record<string, unknown>;
    /** Default `null` (deferred), so that a run creates the Event and the Offerings only. */
    goods?: Record<string, unknown>[] | null;
    /** Default `null` (deferred). */
    karaoke?: KaraokeInput | null;
  } = {},
): InitialDataInput {
  const variant = options.variant ?? "full";
  const marker = options.marker ?? newMarker();
  const count = options.offeringCount ?? 2;
  const event: Record<string, unknown> = { name: `${marker} 合成データ イベント` };
  if (variant === "full") {
    Object.assign(event, {
      summary: `${marker} 合成データ 概要`,
      starts_at: "2030-05-10T18:00:00+09:00",
      ends_at: "2030-05-10T21:00:00+09:00",
      venue_name: `${marker} 合成データ 会場`,
      venue_details: `${marker} 合成データ 会場の詳細`,
      access_information: `${marker} 合成データ アクセス`,
      participant_notices: `${marker} 合成データ 注意事項`,
    });
  }
  const offerings = Array.from({ length: count }, (_, index) => {
    const offering: Record<string, unknown> = {
      name: `${marker} 合成データ 入場券 ${index + 1}`,
      unit_amount: PROBE_UNIT_AMOUNT + index,
      currency: "JPY",
      sales_starts_at: "2030-04-01T00:00:00.000Z",
      sales_ends_at: "2030-05-10T08:00:00Z",
      sales_capacity: PROBE_CAPACITY - index,
      purchase_limit: 3,
    };
    if (variant === "full") {
      Object.assign(offering, {
        description: `${marker} 合成データ 入場券の説明 ${index + 1}`,
        checkin_opens_at: "2030-05-10T16:30:00+09:00",
        checkin_closes_at: "2030-05-10T20:30:00+09:00",
      });
    }
    return { ...offering, ...(options.offering?.(index) ?? {}) };
  });
  const merged = { ...event, ...(options.event ?? {}) };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  for (const offering of offerings)
    for (const key of Object.keys(offering)) if (offering[key] === undefined) delete offering[key];
  return {
    event: merged,
    entry_ticket_offerings: offerings,
    goods: options.goods ?? null,
    karaoke: options.karaoke ?? null,
  };
}

/** Every target filled in: a run on an empty database creates all of them (no candidate left). */
export function buildCompleteInitialDataInput(
  options: { marker?: string; scopeCount?: number; goodsCount?: number } = {},
): InitialDataInput {
  const marker = options.marker ?? newMarker();
  return buildInitialDataInput({
    marker,
    goods: buildGoodsInput({ marker, count: options.goodsCount ?? 1 }),
    karaoke: buildKaraokeInput({ marker, scopeCount: options.scopeCount ?? 1 }),
  });
}

/**
 * A copy of `input` in which every row of each named target has the given `currency` (DB-SEED-003: one currency across the
 * Offerings, the Goods and the Karaoke Sales Configuration). A deferred (`null`) target stays `null`.
 */
export function withSalesCurrency(
  input: InitialDataInput,
  currencies: { offerings?: string; goods?: string; karaoke?: string },
): InitialDataInput {
  const copy = structuredClone(input);
  if (currencies.offerings !== undefined)
    for (const row of copy.entry_ticket_offerings) row.currency = currencies.offerings;
  if (currencies.goods !== undefined)
    for (const row of copy.goods ?? []) row.currency = currencies.goods;
  if (currencies.karaoke !== undefined && copy.karaoke !== null)
    copy.karaoke.sales_configuration.currency = currencies.karaoke;
  return copy;
}

/** Values that must never appear in any output: strings of 8+ characters and numbers of 6+ digits. */
export function sensitiveValues(input: InitialDataInput): string[] {
  const found = new Set<string>();
  const visit = (value: unknown) => {
    if (typeof value === "string" && value.length >= 8) found.add(value);
    else if (typeof value === "number" && Math.abs(value) >= 100000) found.add(String(value));
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  };
  visit(input);
  return [...found];
}

/** Plain TCP connection without a password (trust authentication on the test cluster). */
export async function connectAs(role: string, databaseUrl?: string): Promise<Client> {
  const url = new URL(databaseUrl ?? (process.env.TEST_DATABASE_URL as string));
  url.username = role;
  url.password = "";
  url.search = "";
  const client = new Client({ connectionString: url.href, ssl: false });
  // A destroyed fixture socket must not become an unhandled error event.
  client.on("error", () => {});
  await client.connect();
  return client;
}

export async function endQuietly(client: Client | undefined): Promise<void> {
  try {
    await client?.end();
  } catch {
    // already closed by the fault fixture
  }
}

/** Clears the three seeded tables (superuser connection). Other tables are cleared by CASCADE. */
export async function resetInitialData(admin: Client): Promise<void> {
  await admin.query(
    "TRUNCATE app.audit_events, app.entry_ticket_offerings, app.events RESTART IDENTITY CASCADE",
  );
}

/** Whole-table text snapshot (every column) used to prove that nothing changed. */
export async function snapshotSeededTables(admin: Client): Promise<{
  events: string[];
  offerings: string[];
  goods: string[];
  goodsInventory: string[];
  karaokeSalesConfigurations: string[];
  karaokeScopes: string[];
  karaokeSlots: string[];
  audit: string[];
}> {
  const text = async (table: string, key = "id") =>
    (await admin.query(`SELECT t::text AS row FROM ${table} t ORDER BY t.${key}`)).rows.map(
      (row) => row.row as string,
    );
  return {
    events: await text("app.events"),
    offerings: await text("app.entry_ticket_offerings"),
    goods: await text("app.goods"),
    goodsInventory: await text("app.goods_inventory", "goods_id"),
    karaokeSalesConfigurations: await text("app.karaoke_sales_configurations"),
    karaokeScopes: await text("app.karaoke_exclusive_scopes"),
    karaokeSlots: await text("app.karaoke_slots"),
    audit: await text("app.audit_events"),
  };
}

/** Wraps `client.query` so every SQL text (never a bind value) is recorded. */
export function recordStatements<T extends Client>(client: T, sink: string[] = []): T {
  return new Proxy(client, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property === "query") {
        return (...args: unknown[]) => {
          const first = args[0] as string | { text?: string } | undefined;
          sink.push(typeof first === "string" ? first : (first?.text ?? ""));
          return Reflect.apply(value, target, args);
        };
      }
      return value.bind(target);
    },
  });
}

const ALLOWED_TABLES = new Set([
  "app.events",
  "app.entry_ticket_offerings",
  "app.goods",
  "app.goods_inventory",
  "app.karaoke_sales_configurations",
  "app.karaoke_exclusive_scopes",
  "app.karaoke_slots",
  "app.audit_events",
]);

/**
 * INF-SEED-003 / TST-SEED-005 (4): what a recorded statement is allowed to be. Returns the statements
 * (split at `;`) that are outside the allowed forms; an empty array means every statement is allowed.
 */
export function disallowedStatements(recorded: readonly string[]): string[] {
  const bad: string[] = [];
  const lockCall = (text: string) =>
    /^select pg_advisory_(lock|unlock)\(hashtext\('r39x:schema-migration'\)\)( as \w+)?$/.test(
      text,
    ) ||
    /^select pg_advisory_xact_lock\(hashtext\('app:initial-data-seed'\)\)( as \w+)?$/.test(text);
  for (const raw of recorded) {
    for (const part of raw.split(";")) {
      const text = part.replaceAll('"', "").replace(/\s+/g, " ").trim().toLowerCase();
      if (!text) continue;
      let ok = false;
      if (
        /^begin( isolation level read committed)?$/.test(text) ||
        text === "commit" ||
        text === "rollback"
      )
        ok = true;
      else if (/^set( local)? (lock_timeout|statement_timeout|timezone)\b/.test(text)) ok = true;
      else if (/^select current_user( as \w+)?$/.test(text)) ok = true;
      else if (lockCall(text)) ok = true;
      else if (/^(select|insert into)\b/.test(text) && !/\b(update|delete)\b/.test(text)) {
        const tables = [...text.matchAll(/\b(?:from|join|into)\s+([a-z_][a-z0-9_.]*)/g)].map(
          (match) => match[1] as string,
        );
        ok = tables.length > 0 && tables.every((table) => ALLOWED_TABLES.has(table));
        if (text.startsWith("insert into")) ok = ok && tables.length === 1;
      }
      if (!ok) bad.push(text);
    }
  }
  return bad;
}

/** Tables that received an INSERT in the recorded statements. */
export function insertedTables(recorded: readonly string[]): string[] {
  return recorded.flatMap((raw) =>
    raw
      .split(";")
      .map((part) => part.replaceAll('"', "").replace(/\s+/g, " ").trim().toLowerCase())
      .map((text) => /^insert into ([a-z_][a-z0-9_.]*)/.exec(text)?.[1])
      .filter((table): table is string => table !== undefined),
  );
}

/** Index of the first statement that matches, or -1. */
export function firstIndex(recorded: readonly string[], pattern: RegExp): number {
  return recorded.findIndex((text) => pattern.test(text.replaceAll('"', "")));
}

/** All parties wait here until `parties` have arrived (TST-SEED-002 (5): barrier-synchronised start). */
export function barrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let release: () => void = () => {};
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived >= parties) release();
    await open;
  };
}

export async function waitUntil(
  condition: () => Promise<boolean>,
  options: { timeoutMs?: number; intervalMs?: number; label: string },
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 20_000);
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 25));
  }
  throw new Error(`Timed out waiting for: ${options.label}`);
}

export type RecordedLog = Record<string, unknown>;

/**
 * Runs `acquireMigrationLock` -> `seedInitialData` -> `release` the way the CLI does, against a real
 * PostgreSQL connection as `app_migrator` (or another role).
 */
export async function runSeed(
  options: {
    /** Object -> JSON text, string -> as is, undefined -> `readInput` returns undefined. */
    input?: unknown;
    actorRef?: string | undefined;
    role?: string | undefined;
    openMain?: (() => Promise<Client>) | undefined;
    /** Receives `wrap` so a custom client can join the same statement record. */
    connect?: ((wrap: <T extends Client>(client: T) => T) => Promise<Client>) | undefined;
    statements?: string[] | undefined;
    logs?: RecordedLog[] | undefined;
    /** Runs after the lock is held and before seeding starts. */
    beforeSeed?: (() => Promise<void>) | undefined;
    /** Passed to seedInitialData as `transactionDeadlineMs` (SPEC-150 section 9 wall clock, plan v1.2 Q-2). */
    transactionDeadlineMs?: number | undefined;
    /** Passed to seedInitialData as `recheckDeadlineMs` (the wall clock of a re-check transaction). */
    recheckDeadlineMs?: number | undefined;
    /** Passed to seedInitialData as `migrationLockDeadlineMs` (the re-check's lock acquisition). */
    migrationLockDeadlineMs?: number | undefined;
    /** Blocks the (synchronous) readInput callback, i.e. the open transaction, for this long. */
    readInputDelayMs?: number | undefined;
  } = {},
) {
  const statements = options.statements ?? [];
  const logs = options.logs ?? [];
  const actorRef = options.actorRef ?? SEED_ACTOR_REF;
  const wrap = <T extends Client>(client: T) => recordStatements(client, statements);
  const main = wrap(
    await (options.openMain ?? (() => connectAs(options.role ?? "app_migrator")))(),
  );
  let reads = 0;
  const raw =
    options.input === undefined
      ? undefined
      : typeof options.input === "string"
        ? options.input
        : JSON.stringify(options.input);
  // Loaded on use so the fault-fixture helpers above stay importable on their own.
  const { acquireMigrationLock } = await import("../../../packages/db/src/migration-lock.ts");
  const { seedInitialData } = await import("../../../packages/db/src/initial-data/seed.ts");
  let lock: MigrationLock | undefined;
  try {
    lock = await acquireMigrationLock(main);
    await options.beforeSeed?.();
    const outcome = await seedInitialData({
      lock,
      connect: () =>
        options.connect ? options.connect(wrap) : connectAs("app_migrator").then(wrap),
      readInput: () => {
        reads += 1;
        if (options.readInputDelayMs)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, options.readInputDelayMs);
        return raw;
      },
      actorRef,
      // The production strict schema: a record it rejects is dropped by the command, so the test
      // that expects it fails (plan v1.2 F-2). `logs` holds the parsed JSON lines.
      logger: createLogger(
        {
          service: "RECOVERY",
          environment: "test",
          actor_type: "INFRASTRUCTURE_OPERATOR",
          actor_ref: actorRef,
        },
        (line) => void logs.push(JSON.parse(line) as RecordedLog),
      ),
      ...(options.transactionDeadlineMs === undefined
        ? {}
        : { transactionDeadlineMs: options.transactionDeadlineMs }),
      ...(options.recheckDeadlineMs === undefined
        ? {}
        : { recheckDeadlineMs: options.recheckDeadlineMs }),
      ...(options.migrationLockDeadlineMs === undefined
        ? {}
        : { migrationLockDeadlineMs: options.migrationLockDeadlineMs }),
    });
    return { outcome, reads: () => reads, statements, logs };
  } finally {
    try {
      await lock?.release();
    } catch {
      // the fault fixture may have destroyed the connection
    }
    await endQuietly(main);
  }
}

// ---- CLI ------------------------------------------------------------------------------------------

const CLI_PATH = fileURLToPath(
  new URL("../../../packages/db/src/seed-initial-data-cli.ts", import.meta.url),
);
const CLI_CWD = fileURLToPath(new URL("../../../packages/db", import.meta.url));
const REPOSITORY_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
/** The public command an operator or the migration job runs (SPEC-180 INF-SEED-001). */
export const PUBLIC_SEED_COMMAND = ["pnpm", "db:seed-initial-data"] as const;
const SEED_ENV_KEYS = [
  "APP_ENV",
  "MIGRATION_DATABASE_URL",
  "INITIAL_DATA_SEED_JSON",
  "INITIAL_DATA_SEED_ACTOR_REF",
];

/** The direct app_migrator URL the CLI accepts (port 5432, no query), for the isolated test database. */
export function migratorUrl(overrides: { password?: string } = {}): URL {
  const url = new URL(process.env.TEST_DATABASE_URL as string);
  url.username = "app_migrator";
  url.password = overrides.password ?? "";
  url.search = "";
  return url;
}

/**
 * Starts the CLI in a child process with a controlled environment and collects its output. `entry`
 * "node" starts the CLI file directly; "public" runs the public command (`pnpm db:seed-initial-data`
 * from the repository root), so its stdout and exit codes are the ones a caller of that command sees.
 */
export async function runSeedCli(
  env: Record<string, string | undefined>,
  options: { timeoutMs?: number; entry?: "node" | "public" } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const childEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of SEED_ENV_KEYS) delete childEnv[key];
  childEnv.NODE_EXTRA_CA_CERTS = process.env.TEST_DATABASE_CA;
  for (const [key, value] of Object.entries(env)) childEnv[key] = value;
  for (const key of Object.keys(childEnv)) if (childEnv[key] === undefined) delete childEnv[key];
  return await new Promise((resolve, reject) => {
    // Node 24 releases that still mark type stripping experimental print an ExperimentalWarning
    // line on stderr at startup. It comes from the runtime, not from the command, so it is
    // silenced here to keep the stderr contract check (one JSON log event per line) about the CLI.
    const [pnpm, ...args] = PUBLIC_SEED_COMMAND;
    const child =
      options.entry === "public"
        ? // pnpm is a .cmd shim on Windows, which only a shell can start; the arguments are fixed.
          spawn(pnpm, args, {
            cwd: REPOSITORY_ROOT,
            env: childEnv as NodeJS.ProcessEnv,
            stdio: ["ignore", "pipe", "pipe"],
            shell: process.platform === "win32",
          })
        : spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI_PATH], {
            cwd: CLI_CWD,
            env: childEnv as NodeJS.ProcessEnv,
            stdio: ["ignore", "pipe", "pipe"],
          });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("seed CLI did not exit in time"));
    }, options.timeoutMs ?? 90_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** The SeedOutcome fields the tests read, typed loosely so the plan's union can be narrowed by value. */
export type SeedTargetState = "CREATED" | "EXISTING" | "DEFERRED";
export type SeedTargets = {
  event: SeedTargetState;
  entry_ticket_offerings: SeedTargetState;
  goods: SeedTargetState;
  karaoke_sales_configuration: SeedTargetState;
  karaoke_exclusive_scopes: SeedTargetState;
  karaoke_slots: SeedTargetState;
};
export type SeedOutcomeShape = {
  outcome: "CREATED" | "NOOP" | "FAILED" | "UNKNOWN_RESULT";
  created?: {
    events: string[];
    entry_ticket_offerings: string[];
    goods: string[];
    karaoke_sales_configurations: string[];
    karaoke_exclusive_scopes: string[];
    karaoke_slots: string[];
  };
  /** UCR-180-007 (DB-SEED-001, INF-SEED-005): the state of each target, on CREATED and NOOP. */
  targets?: SeedTargets;
  auditEventIds?: string[];
  operationExecutionId?: string;
  failureClass?: string;
  errorCode?: string;
};

export function shape(outcome: unknown): SeedOutcomeShape {
  return outcome as SeedOutcomeShape;
}
