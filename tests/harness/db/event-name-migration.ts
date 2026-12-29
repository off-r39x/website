import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// UCR-030-008 test harness: the migration that adds ck_events_name_single_line (SPEC-100 section 13.1) is found by its
// name after the number, not by the number "0024", which depends on the merge order with other migrations; renaming it
// to another number keeps the scenarios that use it valid. A scenario that needs the database "before" that migration
// copies the repository migrations before the file into a temporary directory and runs runMigrations / readiness with
// that directory as cwd, as the old-build readiness tests do (no production test hook).

/** cwd is tests/ (the backend runner). */
export const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");

export const EVENT_NAME_MIGRATION_FILE = /^\d{4}_event_name_single_line\.sql$/;

/** SPEC-100 section 13.1: the CHECK this migration adds, and the existing one it must not change. */
export const EVENT_NAME_CHECK = "ck_events_name_single_line";
export const EVENT_NAME_CHECK_DEFINITION = "CHECK ((name !~ '[\\u000a\\u000d]'::text))";
export const EXISTING_EVENT_NAME_CHECK = "ck_events_name";
export const EXISTING_EVENT_NAME_CHECK_DEFINITION = "CHECK ((char_length(name) > 0))";

/** The index of the Event name migration among the sorted file names, or -1 when it is absent. */
export function eventNameMigrationIndex(names: readonly string[]): number {
  const found = names.flatMap((name, index) =>
    EVENT_NAME_MIGRATION_FILE.test(name) ? [index] : [],
  );
  if (found.length > 1)
    throw new Error(`more than one Event name migration: ${found.map((i) => names[i])}`);
  return found[0] ?? -1;
}

/** Copies the named repository migrations into <temporary root>/packages/db/migrations and returns the root. */
export async function copyMigrationSet(prefix: string, files: readonly string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const dir = join(root, "packages/db/migrations");
  await mkdir(dir, { recursive: true });
  for (const file of files) await copyFile(join(REPO_MIGRATIONS, file), join(dir, file));
  return root;
}

/** Runs fn with dir as the process cwd (runMigrations and readiness read the migrations relative to it). */
export async function inCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(before);
  }
}

type Catalog = Record<string, unknown[][]>;

/**
 * The required catalog of the build released before the Event name migration: the current required catalog without the
 * one constraint row that migration adds. It is derived rather than fixed so that it holds whichever of the other open
 * migrations numbered before it merge first; the old-build test proves it exactly equals a database migrated up to the
 * file before. It does not hold once a migration numbered after the Event name file changes the schema contract (its
 * table, column, constraint, index or sequence would stay in the derived catalog): that PR replaces this derivation with
 * the fixed fixture of the build before the Event name file (tests/fixtures/db/required-catalog-<number>.json).
 */
export function catalogBeforeEventNameMigration(current: Catalog): Catalog {
  const constraints = current.constraints ?? [];
  const without = constraints.filter(
    (row) => !(row[0] === "events" && row[1] === EVENT_NAME_CHECK),
  );
  if (without.length !== constraints.length - 1)
    throw new Error(`the required catalog must list ${EVENT_NAME_CHECK} exactly once`);
  return { ...current, constraints: without };
}
