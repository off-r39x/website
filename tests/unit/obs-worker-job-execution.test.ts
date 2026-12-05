// PR-B C4 (TC-OBS-REC-010-001): the Worker host generates the operation_execution_id of each job execution and gives
// it to the job; a job that throws is reported with its section 9.1 internal key and that same id (SPEC-160 v2.8.0
// section 22.4 OBS-REC-010 2, section 9.2). The id is a fresh UUIDv4 per execution; the failure of one item of a job
// (processItems) stays an item failure and is not a job failure (OBS-REC-010 5). A deterministic Clock is injected.
// Synthetic data only.
//
// Written before the implementation: createWorker passes no execution to `run` and calls `failure()` without a job
// (this file does not type-check until WorkerJob has `operationId` and `run(signal, execution)`: an intended failure).
import { describe, expect, it, vi } from "vitest";
import { reconciliationJob } from "../../packages/application/src/reconciliation.ts";
import {
  createWorker,
  processItems,
  type WorkerJob,
} from "../../packages/application/src/worker.ts";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CADENCE_MS = 15_000;
const KEY = "RECON.REFUND";

/** A clock the case moves by hand (deterministic, REL-TMO). */
function manualClock() {
  let now = 0;
  return {
    clock: { now: () => new Date(now) },
    advance: (ms: number) => {
      now += ms;
    },
  };
}
type Execution = { readonly operationExecutionId: string };
type Failure = { operationId: string; operationExecutionId: string };

function throwingJob(received: Execution[], message = "Synthetic job failure"): WorkerJob {
  return {
    operationId: KEY,
    cadenceMs: CADENCE_MS,
    run: async (_signal: AbortSignal, execution: Execution) => {
      received.push(execution);
      throw new Error(message);
    },
  } as WorkerJob;
}

describe("TC-OBS-REC-010-001 job execution id and job failure (OBS-REC-010, SPEC-160 section 9.2)", () => {
  it("TC-OBS-REC-010-001 (a) a job that throws is reported once with its key and the execution id it received", async () => {
    const { clock } = manualClock();
    const received: Execution[] = [];
    const failures: Failure[] = [];
    const worker = createWorker(clock, [throwingJob(received)], ((failure: Failure) => {
      failures.push(failure);
    }) as never);
    await worker.tick();
    expect(received).toHaveLength(1);
    const executionId = received[0]?.operationExecutionId;
    expect(executionId).toMatch(UUID_V4);
    expect(failures).toEqual([{ operationId: KEY, operationExecutionId: executionId }]);
    // OBS-LOG-002: what is reported is the key and the id only, never the exception.
    expect(JSON.stringify(failures)).not.toContain("Synthetic");
  });

  it("TC-OBS-REC-010-001 (b) each execution of a job gets its own execution id", async () => {
    const { clock, advance } = manualClock();
    const received: Execution[] = [];
    const failures: Failure[] = [];
    const worker = createWorker(clock, [throwingJob(received)], ((failure: Failure) => {
      failures.push(failure);
    }) as never);
    await worker.tick();
    advance(CADENCE_MS);
    await worker.tick();
    expect(received).toHaveLength(2);
    expect(received[0]?.operationExecutionId).toMatch(UUID_V4);
    expect(received[1]?.operationExecutionId).toMatch(UUID_V4);
    expect(received[1]?.operationExecutionId).not.toBe(received[0]?.operationExecutionId);
    expect(failures.map((failure) => failure.operationExecutionId)).toEqual(
      received.map((execution) => execution.operationExecutionId),
    );
  });

  it("TC-OBS-REC-010-001 (c) a job that does not throw is given an execution id and is not reported", async () => {
    const { clock } = manualClock();
    const received: Execution[] = [];
    const failure = vi.fn();
    const job = {
      operationId: KEY,
      cadenceMs: CADENCE_MS,
      run: async (_signal: AbortSignal, execution: Execution) => {
        received.push(execution);
      },
    } as WorkerJob;
    const worker = createWorker(clock, [job], failure as never);
    await worker.tick();
    expect(received).toHaveLength(1);
    expect(received[0]?.operationExecutionId).toMatch(UUID_V4);
    expect(failure).not.toHaveBeenCalled();
  });

  it("TC-OBS-REC-010-001 (c) a failing job does not stop the next job, and each is reported with its own key and id", async () => {
    const { clock } = manualClock();
    const received: Execution[] = [];
    const failures: Failure[] = [];
    const second = {
      operationId: "RECON.GOODS_HANDOFF",
      cadenceMs: CADENCE_MS,
      run: async (_signal: AbortSignal, execution: Execution) => {
        received.push(execution);
        throw new Error("Synthetic second failure");
      },
    } as WorkerJob;
    const worker = createWorker(clock, [throwingJob(received), second], ((failure: Failure) => {
      failures.push(failure);
    }) as never);
    await worker.tick();
    expect(failures.map((failure) => failure.operationId)).toEqual([KEY, "RECON.GOODS_HANDOFF"]);
    expect(new Set(failures.map((failure) => failure.operationExecutionId)).size).toBe(2);
  });

  it("TC-OBS-REC-010-001 (d) a reconciliation job carries its canonical key and passes the same execution to its batch", async () => {
    const batch = vi.fn(async () => {});
    const job = reconciliationJob(
      { withLock: async (_key, run) => ({ acquired: true as const, value: await run() }) },
      KEY,
      new Set([KEY]),
      CADENCE_MS,
      batch as never,
    ) as WorkerJob;
    expect(job.operationId).toBe(KEY);
    const signal = new AbortController().signal;
    const execution = { operationExecutionId: "00000000-0000-4000-8000-0000000010c2" };
    await (job.run as (signal: AbortSignal, execution: Execution) => Promise<void>)(
      signal,
      execution,
    );
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledWith(signal, execution);
  });

  it("TC-OBS-REC-010-001 (e) a job without an operationId is refused when the Worker is created", () => {
    const { clock } = manualClock();
    const job = { operationId: "", cadenceMs: CADENCE_MS, run: async () => {} } as WorkerJob;
    expect(() => createWorker(clock, [job])).toThrow();
    // The same job with a key is accepted, so the refusal comes from the key.
    expect(() => createWorker(clock, [{ ...job, operationId: KEY }])).not.toThrow();
  });

  it("TC-OBS-REC-010-001 (f) the failure of an item is processItems' failure only: the job does not throw and the Worker reports no job failure", async () => {
    const { clock } = manualClock();
    const itemFailure = vi.fn();
    const jobFailure = vi.fn();
    async function* items() {
      yield 1;
      yield 2;
    }
    const seen: number[] = [];
    const job = {
      operationId: KEY,
      cadenceMs: CADENCE_MS,
      run: async (signal: AbortSignal) =>
        processItems(
          items(),
          async (item) => {
            seen.push(item);
            if (item === 1) throw new Error("Synthetic item failure");
          },
          signal,
          itemFailure,
        ),
    } as WorkerJob;
    const worker = createWorker(clock, [job], jobFailure as never);
    await worker.tick();
    expect(seen).toEqual([1, 2]);
    expect(itemFailure).toHaveBeenCalledTimes(1);
    expect(jobFailure).not.toHaveBeenCalled();
  });
});
