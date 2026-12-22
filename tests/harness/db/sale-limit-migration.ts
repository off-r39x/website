import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// PR-SL-2 test harness: the migration that adds the DB-SAL-003 / DB-MNY-003 CHECKs is found by its name after the
// number, not by the number "0019", which depends on the merge order with other migrations; renaming it to another
// number keeps the scenarios that use it valid. A scenario that needs the database "before" that migration copies the
// repository migrations before the file into a temporary directory and runs runMigrations / readiness with that
// directory as cwd, as the old-build readiness tests do (no production test hook).

/** cwd is tests/ (the backend runner). */
export const REPO_MIGRATIONS = resolve(process.cwd(), "../packages/db/migrations");

export const SALE_LIMIT_MIGRATION_FILE = /^\d{4}_sale_name_amount_limits\.sql$/;

/** The index of the sale limit migration among the sorted file names, or -1 when it is absent. */
export function saleLimitMigrationIndex(names: readonly string[]): number {
  const found = names.flatMap((name, index) =>
    SALE_LIMIT_MIGRATION_FILE.test(name) ? [index] : [],
  );
  if (found.length > 1)
    throw new Error(`more than one sale limit migration: ${found.map((i) => names[i])}`);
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
