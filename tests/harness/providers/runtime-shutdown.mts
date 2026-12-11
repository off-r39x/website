import { startWorkerHost as emailHost } from "../../../apps/email-worker/src/bootstrap/host.ts";
import { startWorkerHost as reconciliationHost } from "../../../apps/reconciliation-worker/src/bootstrap/host.ts";
import { createWorker, processItems } from "../../../packages/application/src/worker.ts";

const [service, mode] = process.argv.slice(2);
if (
  !["email", "reconciliation"].includes(service ?? "") ||
  !["ignored", "cooperative", "health", "failed-close"].includes(mode ?? "")
)
  throw new Error("Invalid synthetic fixture mode");
async function* items() {
  yield 1;
  yield 2;
}
let enteredItem: () => void = () => {};
const itemEntered = new Promise<void>((resolve) => {
  enteredItem = resolve;
});
// `failed-close` registers no job either: it is the case of TC-OBS-REC-010-003 (g), a dependency close that rejects.
const noJobs = mode === "health" || mode === "failed-close";
const worker = createWorker(
  { now: () => new Date(0) },
  noJobs
    ? []
    : [
        {
          operationId: "RECON.REFUND",
          cadenceMs: 15_000,
          run: async (signal) =>
            processItems(
              items(),
              async (item, itemSignal) => {
                process.stdout.write(`item-${item}\n`);
                enteredItem();
                await new Promise<void>((resolve) => {
                  if (mode === "cooperative")
                    itemSignal.addEventListener("abort", () => resolve(), { once: true });
                });
              },
              signal,
            ),
        },
        {
          operationId: "RECON.GOODS_HANDOFF",
          cadenceMs: 15_000,
          run: async () => {
            process.stdout.write("later-job\n");
          },
        },
      ],
);
let enteredReadiness: () => void = () => {};
const readinessEntered = new Promise<void>((resolve) => {
  enteredReadiness = resolve;
});
const host = (service === "email" ? emailHost : reconciliationHost)({
  worker,
  port: 0,
  checkReadiness: async () => {
    enteredReadiness();
    return new Promise<boolean>(() => {});
  },
  close: async () => {
    process.stdout.write("dependency-close\n");
    if (mode === "failed-close") throw new Error("Synthetic close failure");
  },
  // OBS-REC-010: the host's failures are written as `report:<kind>[:<duration_ms>]` lines (TC-OBS-REC-010-003). Only
  // the fixed kind and the elapsed time are written, never an error message.
  report: (failure) =>
    process.stdout.write(
      `report:${failure.kind}${"durationMs" in failure ? `:${failure.durationMs}` : ""}\n`,
    ),
});
await new Promise<void>((resolve) => host.server.once("listening", resolve));
// (g) a synthetic handle that is referenced before host.stop() and never released: after a failed drain only the
// shutdown deadline can end the process (fixture only).
if (mode === "failed-close") setInterval(() => {}, 60_000);
if (!noJobs) await itemEntered;
if (mode === "health") {
  const address = host.server.address();
  if (!address || typeof address === "string") throw new Error("Synthetic listener unavailable");
  void fetch(`http://127.0.0.1:${address.port}/internal/health/ready`).catch(() => {});
  await readinessEntered;
}
// Match the production entry's sanitized shutdown rejection handling.
try {
  await host.stop();
  process.stdout.write("drained\n");
} catch {
  process.exitCode = 1;
}
