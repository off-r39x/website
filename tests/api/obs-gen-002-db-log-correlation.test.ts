// Issue #127 (SPEC-160 §8, §9, §15, OBS-GEN-002), TC-OBS-GEN-002-003: through createApp (purchaseStartRig: recording
// doubles, no database), a database event logged by the repository with logDatabase (packages/db) while it serves
// API-PUR-ENTRY-001 carries the request's request_id, operation_id and operation_execution_id, equal to the response's
// X-Request-Id and to http.request.completed, for a 201 and for a 503 (DATABASE_TEMPORARY_FAILURE, the store answers
// unavailable); two concurrent requests keep their own IDs. The DB-backed counterpart is
// tests/db/obs-gen-002-db-log-correlation.test.ts. Written before the code: the cases fail until the implementation
// commit. Synthetic values only.
import { describe, expect, it } from "vitest";
import { createLogger } from "../../packages/observability/src/index.ts";
import {
  created,
  createRecordingEntryPurchaseStore,
  ENTRY_REF,
  type EntryPurchaseStoreResult,
  purchaseStartRig,
  type RecordingEntryPurchaseStore,
} from "../harness/api/purchase-start-rig.ts";

type Event = Record<string, unknown>;
const BODY = { offering_ref: ENTRY_REF, quantity: 2 };
const IDS = ["request_id", "operation_id", "operation_execution_id"] as const;
const strict = createLogger({ service: "API", environment: "test", actor_type: "GUEST" }, () => {});

const logDatabaseOf = async () =>
  (await import("../../packages/db/src/observability.ts")).logDatabase as (
    logger: { log(event: Event): void },
    event: Event,
  ) => void;

/** A recording store whose call logs two database events (one before and one after an await) through logDatabase. */
async function loggingStore(result: EntryPurchaseStoreResult, events: Event[]) {
  const logDatabase = await logDatabaseOf();
  const recording = createRecordingEntryPurchaseStore();
  recording.respond(result);
  const logger = { log: (event: Event) => events.push(event) };
  const store: RecordingEntryPurchaseStore = {
    ...recording,
    acquireEntryAllocationAndCreateOrder: async (input) => {
      logDatabase(logger, {
        event_name: "db.pool.acquire.completed",
        level: "INFO",
        result: "SUCCESS",
        is_retry: false,
        attempt_number: 1,
        query_name: "entry_purchase.start",
        duration_ms: 0,
      });
      await new Promise((resolve) => setTimeout(resolve, 2));
      logDatabase(logger, {
        event_name: "db.transaction.completed",
        level: "INFO",
        result: "SUCCESS",
        failure_class: "SUCCESS",
        is_retry: false,
        attempt_number: 1,
        query_name: "entry_purchase.start",
        duration_ms: 2,
      });
      return recording.acquireEntryAllocationAndCreateOrder(input);
    },
  };
  return store;
}

const completionOf = (records: Record<string, unknown>[]) =>
  records.find((record) => record.event_name === "http.request.completed");

describe("TC-OBS-GEN-002-003 a database event logged while API-PUR-ENTRY-001 runs carries the request's request_id, operation_id and operation_execution_id (OBS-GEN-002, SPEC-160 §8, §9, §15)", () => {
  it.each([
    ["created", created(), 201],
    ["unavailable", { status: "unavailable" } as const, 503],
  ] as const)(
    "%s (%s): every database event has the response's X-Request-Id and the Operation and execution of http.request.completed, and is a valid log record",
    async (_label, result, status) => {
      const events: Event[] = [];
      const r = purchaseStartRig({ entryStore: await loggingStore(result, events) });
      const res = await r.post(BODY);
      expect(res.status).toBe(status);
      const completion = completionOf(r.records);
      expect(completion?.http_status).toBe(status);
      expect(completion?.operation_id).toBe("API-PUR-ENTRY-001");
      expect(events).toHaveLength(2);
      for (const event of events) {
        expect(event.request_id).toBe(res.headers.get("X-Request-Id"));
        for (const key of IDS) expect(event[key], key).toBe(completion?.[key]);
        expect(() => strict.log(event as Parameters<typeof strict.log>[0])).not.toThrow();
      }
    },
  );

  it("two concurrent requests: each database event carries the IDs of its own request only", async () => {
    const events: Event[] = [];
    const store = await loggingStore(created(), events);
    const one = purchaseStartRig({ entryStore: store });
    const two = purchaseStartRig({ entryStore: store });
    const [first, second] = await Promise.all([one.post(BODY), two.post(BODY)]);
    const completions = [completionOf(one.records), completionOf(two.records)];
    const requestIds = [first?.headers.get("X-Request-Id"), second?.headers.get("X-Request-Id")];
    expect(new Set(requestIds).size).toBe(2);
    expect(events).toHaveLength(4);
    for (const [index, requestId] of requestIds.entries()) {
      const own = events.filter((event) => event.request_id === requestId);
      expect(own, `request ${index}`).toHaveLength(2);
      for (const event of own)
        for (const key of IDS) expect(event[key], key).toBe(completions[index]?.[key]);
    }
  });
});
