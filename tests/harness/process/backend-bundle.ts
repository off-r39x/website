// Test-only: bundles the three backend entries into a temporary directory the way scripts/build-backend.mts does
// (same esbuild options, synthetic define values), so a child process can run the deployed shape of an entry
// without `dist/` (CI runs test:backend before build:backend) and without Node's type stripping, which cannot load
// the workspace sources directly. Production code does not reach this file.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export interface BackendBundle {
  readonly directory: string;
  readonly api: string;
  readonly emailWorker: string;
  readonly reconciliationWorker: string;
  dispose(): Promise<void>;
}

export async function bundleBackendEntries(): Promise<BackendBundle> {
  const directory = await mkdtemp(join(tmpdir(), "r39x-backend-bundle-"));
  try {
    const rateLimitScript = await readFile(
      resolve(ROOT, "packages/rate-limit-redis/src/evaluate.lua"),
      "utf8",
    );
    await mkdir(directory, { recursive: true });
    await build({
      absWorkingDir: ROOT,
      entryPoints: {
        "apps/api/server": "apps/api/src/bootstrap/server.ts",
        "workers/email-worker": "apps/email-worker/src/entry.ts",
        "workers/reconciliation-worker": "apps/reconciliation-worker/src/entry.ts",
      },
      outdir: directory,
      bundle: true,
      platform: "node",
      target: "node24",
      format: "esm",
      define: {
        // Synthetic: the cases never reach readiness against a database.
        __R39X_BUILD_MIGRATION_SET_SHA256__: JSON.stringify("0".repeat(64)),
        __R39X_RATE_LIMIT_SCRIPT__: JSON.stringify(rateLimitScript),
      },
      external: ["pg-native"],
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
      sourcemap: false,
      metafile: false,
      logLevel: "warning",
    });
    await writeFile(join(directory, "package.json"), '{"type":"module"}\n');
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    directory,
    api: join(directory, "apps/api/server.js"),
    emailWorker: join(directory, "workers/email-worker.js"),
    reconciliationWorker: join(directory, "workers/reconciliation-worker.js"),
    dispose: () => rm(directory, { recursive: true, force: true }),
  };
}
