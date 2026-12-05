// Issue #127 (SPEC-160 §8, §9, §15, OBS-GEN-002): the request's request_id, operation_id and operation_execution_id
// reach the database log events. TC-OBS-GEN-002-001 checks the correlation store of packages/observability
// (withLogCorrelation / currentLogCorrelation, an AsyncLocalStorage holding a provider read at log time);
// TC-OBS-GEN-002-002 checks that packages/db adds it in logDatabase, and that the idle pool error (database.ts) does
// not. No database. The modules are read through a dynamic import so that this file type-checks before the exports
// exist (the implementation commit adds them); a missing export fails the case. Synthetic data only.
import { describe, expect, it } from "vitest";

type Correlation = {
  request_id?: string;
  operation_id?: string;
  operation_execution_id?: string;
};
type Provider = () => Record<string, unknown>;
type WithLogCorrelation = <T>(provider: Provider, fn: () => T) => T;
type CurrentLogCorrelation = () => Correlation;
type Event = Record<string, unknown>;
type DatabaseLogger = { log(event: Event): void };
type LogDatabase = (logger: DatabaseLogger | undefined, event: Event) => void;

const REQUEST = "00000000-0000-4000-8000-000000000a01";
const EXECUTION = "00000000-0000-4000-8000-000000000a02";
const OTHER_REQUEST = "00000000-0000-4000-8000-000000000a03";
const OTHER_EXECUTION = "00000000-0000-4000-8000-000000000a04";
const OPERATION = "API-PUR-ENTRY-001";

const store = async () => {
  const module = (await import("../../packages/observability/src/index.ts")) as unknown as {
    withLogCorrelation?: WithLogCorrelation;
    currentLogCorrelation?: CurrentLogCorrelation;
  };
  expect(typeof module.withLogCorrelation, "withLogCorrelation export").toBe("function");
  expect(typeof module.currentLogCorrelation, "currentLogCorrelation export").toBe("function");
  return {
    run: module.withLogCorrelation as WithLogCorrelation,
    current: module.currentLogCorrelation as CurrentLogCorrelation,
  };
};

const database = async () => {
  const module = (await import("../../packages/db/src/observability.ts")) as unknown as {
    logDatabase: LogDatabase;
    logDatabaseUncorrelated?: LogDatabase;
  };
  expect(typeof module.logDatabaseUncorrelated, "logDatabaseUncorrelated export").toBe("function");
  return {
    logDatabase: module.logDatabase,
    logDatabaseUncorrelated: module.logDatabaseUncorrelated as LogDatabase,
  };
};

const full = { request_id: REQUEST, operation_id: OPERATION, operation_execution_id: EXECUTION };
const dbEvent: Event = {
  event_name: "db.transaction.completed",
  level: "INFO",
  result: "SUCCESS",
  is_retry: false,
  attempt_number: 1,
  query_name: "entry_purchase.start",
};

describe("TC-OBS-GEN-002-001 the log correlation store carries the request's IDs across await and reads them at log time (OBS-GEN-002, SPEC-160 §8, §9, §15)", () => {
  it("outside every context the correlation is empty", async () => {
    const { current } = await store();
    expect(current()).toEqual({});
  });

  it("inside a context it is the provider's request_id, operation_id and operation_execution_id, also after await, and empty again afterwards", async () => {
    const { run, current } = await store();
    const seen = await run(
      () => ({ ...full }),
      async () => {
        const before = current();
        await new Promise((resolve) => setTimeout(resolve, 1));
        await Promise.resolve();
        return { before, after: current() };
      },
    );
    expect(seen.before).toEqual(full);
    expect(seen.after).toEqual(full);
    expect(current()).toEqual({});
  });

  it("the provider is read when the correlation is asked for, so an operation decided later in the request is seen", async () => {
    const { run, current } = await store();
    const state: Record<string, unknown> = { request_id: REQUEST };
    run(
      () => ({ ...state }),
      () => {
        expect(current()).toEqual({ request_id: REQUEST });
        state.operation_id = OPERATION;
        state.operation_execution_id = EXECUTION;
        expect(current()).toEqual(full);
      },
    );
  });

  it("two concurrent contexts never see each other's IDs", async () => {
    const { run, current } = await store();
    const one = run(
      () => ({ ...full }),
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return current();
      },
    );
    const two = run(
      () => ({
        request_id: OTHER_REQUEST,
        operation_id: OPERATION,
        operation_execution_id: OTHER_EXECUTION,
      }),
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return current();
      },
    );
    expect(await Promise.all([one, two])).toEqual([
      full,
      {
        request_id: OTHER_REQUEST,
        operation_id: OPERATION,
        operation_execution_id: OTHER_EXECUTION,
      },
    ]);
  });

  it("a nested context replaces the outer one inside it", async () => {
    const { run, current } = await store();
    run(
      () => ({ ...full }),
      () => {
        run(
          () => ({ request_id: OTHER_REQUEST }),
          () => expect(current()).toEqual({ request_id: OTHER_REQUEST }),
        );
        expect(current()).toEqual(full);
      },
    );
  });

  it("only the three IDs are kept; an operation_id without its execution (or the reverse) is dropped; a provider that throws gives an empty correlation", async () => {
    const { run, current } = await store();
    run(
      () => ({ ...full, actor_ref: "x", http_status: 200, sql: "SELECT 1" }),
      () => expect(current()).toEqual(full),
    );
    run(
      () => ({ request_id: REQUEST, operation_id: OPERATION }),
      () => expect(current()).toEqual({ request_id: REQUEST }),
    );
    run(
      () => ({ request_id: REQUEST, operation_execution_id: EXECUTION }),
      () => expect(current()).toEqual({ request_id: REQUEST }),
    );
    run(
      () => ({ request_id: undefined, operation_id: undefined, operation_execution_id: undefined }),
      () => expect(current()).toEqual({}),
    );
    run(
      () => {
        throw new Error("synthetic provider failure");
      },
      () => expect(current()).toEqual({}),
    );
  });
});

describe("TC-OBS-GEN-002-002 logDatabase adds the correlation to every database event; the idle pool error does not take one (OBS-GEN-002, SPEC-160 §15, §23)", () => {
  it("inside a context the event gets request_id, operation_id and operation_execution_id; outside it is unchanged", async () => {
    const { run } = await store();
    const { logDatabase } = await database();
    const events: Event[] = [];
    const logger = { log: (event: Event) => events.push(event) };
    run(
      () => ({ ...full }),
      () => logDatabase(logger, dbEvent),
    );
    logDatabase(logger, dbEvent);
    expect(events).toEqual([{ ...dbEvent, ...full }, dbEvent]);
  });

  it("a value the event sets itself wins over the context", async () => {
    const { run } = await store();
    const { logDatabase } = await database();
    const events: Event[] = [];
    const own = { request_id: OTHER_REQUEST };
    run(
      () => ({ ...full }),
      () => logDatabase({ log: (event) => events.push(event) }, { ...dbEvent, ...own }),
    );
    expect(events).toEqual([{ ...dbEvent, ...full, ...own }]);
  });

  it("an event that sets operation_id or operation_execution_id itself keeps its own operation and takes only request_id from the context (the operation and its execution are one pair)", async () => {
    const { run } = await store();
    const { logDatabase } = await database();
    const events: Event[] = [];
    const logger = { log: (event: Event) => events.push(event) };
    run(
      () => ({ ...full }),
      () => {
        logDatabase(logger, { ...dbEvent, operation_id: "READINESS.SECURITY_CONFIGURATION" });
        logDatabase(logger, { ...dbEvent, operation_execution_id: OTHER_EXECUTION });
      },
    );
    expect(events).toEqual([
      { ...dbEvent, request_id: REQUEST, operation_id: "READINESS.SECURITY_CONFIGURATION" },
      { ...dbEvent, request_id: REQUEST, operation_execution_id: OTHER_EXECUTION },
    ]);
  });

  it("the uncorrelated path adds nothing even inside a context", async () => {
    const { run } = await store();
    const { logDatabaseUncorrelated } = await database();
    const events: Event[] = [];
    run(
      () => ({ ...full }),
      () => logDatabaseUncorrelated({ log: (event) => events.push(event) }, dbEvent),
    );
    expect(events).toEqual([dbEvent]);
  });

  it("a provider that throws and a logger that throws never escape logDatabase", async () => {
    const { run } = await store();
    const { logDatabase } = await database();
    const events: Event[] = [];
    run(
      () => {
        throw new Error("synthetic provider failure");
      },
      () => {
        expect(() => logDatabase({ log: (event) => events.push(event) }, dbEvent)).not.toThrow();
        expect(() =>
          logDatabase(
            {
              log: () => {
                throw new Error("synthetic log failure");
              },
            },
            dbEvent,
          ),
        ).not.toThrow();
      },
    );
    expect(events).toEqual([dbEvent]);
  });

  it("an idle pool error (createDatabase's pool error event) carries no request IDs even when it fires inside a request's context, because the socket may belong to an earlier request", async () => {
    const { run } = await store();
    const { createDatabase } = await import("../../packages/db/src/database.ts");
    const events: Event[] = [];
    const database = createDatabase({
      connectionString: "postgresql://app_api_runtime@db.example.invalid:5432/app",
      environment: "test",
      service: "api",
      logger: { log: (event) => events.push(event as Event) },
    });
    try {
      run(
        () => ({ ...full }),
        () => database.pool.emit("error", new Error("synthetic idle client error")),
      );
    } finally {
      await database.close();
    }
    expect(events).toHaveLength(1);
    expect(events[0]?.event_name).toBe("db.availability.failed");
    expect(events[0]).not.toHaveProperty("request_id");
    expect(events[0]).not.toHaveProperty("operation_id");
    expect(events[0]).not.toHaveProperty("operation_execution_id");
  });
});
