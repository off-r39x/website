import type { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { resolveConstraintViolation } from "../../apps/api/src/api/services/constraint-violation.ts";
import type { ServiceResult } from "../../apps/api/src/api/services/result.ts";
import {
  classifyDatabaseError,
  DatabaseUnavailableError,
  isDatabaseTemporaryFailure,
  TransactionDeadlineError,
  transaction,
} from "../../packages/db/src/index.ts";
import { createLogger } from "../../packages/observability/src/index.ts";
import { createFakePool, syntheticSqlstateError } from "../harness/db/fake-pool.ts";

// PR-S0-3a C1. These tests drive the classification LOGIC with synthetic error objects and a fake
// pool. They are not evidence of what PostgreSQL returns for a UNIQUE / EXCLUDE / FK / CHECK
// violation or of a real pool-acquisition timeout (TST-UNT-001, TST-GEN-004): that is
// tests/db/foundation-db-error-classification.test.ts against a real PG17.

const MARKER = "synthetic-private-marker";
type Rows = { readonly name: string };

function pgError(code: string, constraint?: unknown): Error {
  return Object.assign(new Error(MARKER), {
    code,
    ...(constraint === undefined ? {} : { constraint }),
    detail: "Key (id)=(9007199254740993) already exists.",
    table: "synthetic_table",
    schema: "app",
  });
}
const SUCCESS: ServiceResult<Rows> = { kind: "success", status: 200, data: { name: "existing" } };
const REJECTED: ServiceResult<Rows> = { kind: "rejected", code: "SLOT_UNAVAILABLE" };

describe("TC-DEV-API-010-001 classifyDatabaseError", () => {
  it.each(["40001", "40P01", "55P03"])("%s is retryable and keeps its SQLSTATE", (code) => {
    expect(classifyDatabaseError(syntheticSqlstateError(code))).toEqual({
      kind: "retryable",
      sqlstate: code,
    });
  });

  it("a transaction deadline is deadline", () => {
    expect(classifyDatabaseError(new TransactionDeadlineError())).toEqual({ kind: "deadline" });
  });

  it.each(["08000", "08001", "08006", "57P01", "57P02", "57P03"])(
    "SQLSTATE %s is unavailable",
    (code) => {
      expect(classifyDatabaseError(syntheticSqlstateError(code))).toEqual({ kind: "unavailable" });
    },
  );

  // PR #71 review: PostgreSQL refuses a new connection with 53300 (too_many_connections) when the
  // connection slots are used up, during connection start-up like 57P03. That is a connection
  // failure (SPEC-110 section 51), so it is unavailable; the other 53xxx resource errors (disk
  // full, out of memory, configuration limit) are raised on an open connection and stay other.
  // PR #71 review: 57P05 (idle_session_timeout) is PostgreSQL closing an idle session, so a query
  // sent on that connection meets a connection the server has dropped.
  it("SQLSTATE 57P05 (idle session timeout) is unavailable", () => {
    expect(classifyDatabaseError(syntheticSqlstateError("57P05"))).toEqual({ kind: "unavailable" });
  });
  it("SQLSTATE 53300 (too many connections) is unavailable", () => {
    expect(classifyDatabaseError(syntheticSqlstateError("53300"))).toEqual({ kind: "unavailable" });
  });
  it.each(["53000", "53100", "53200", "53400"])("SQLSTATE %s is other", (code) => {
    expect(classifyDatabaseError(syntheticSqlstateError(code))).toEqual({ kind: "other" });
  });

  // Review fix F2: a bare Node errno proves nothing about the database (it can come from any socket,
  // e.g. a provider call), and SPEC-110 section 51 makes only a database connection failure a 503.
  // The origin is typed at the transaction() boundary (DatabaseUnavailableError), so a bare errno
  // is `other` here. This replaces the earlier expectation of `unavailable`.
  it.each([
    "ECONNRESET",
    "ECONNREFUSED",
    "EPIPE",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "EAI_AGAIN",
  ])("a bare errno %s is other, not unavailable", (code) => {
    expect(classifyDatabaseError(syntheticSqlstateError(code))).toEqual({ kind: "other" });
  });

  it("DatabaseUnavailableError is unavailable", () => {
    expect(
      classifyDatabaseError(new DatabaseUnavailableError({ cause: new Error(MARKER) })),
    ).toEqual({
      kind: "unavailable",
    });
  });

  it("57014 is statement_timeout", () => {
    expect(classifyDatabaseError(syntheticSqlstateError("57014"))).toEqual({
      kind: "statement_timeout",
    });
  });

  it.each(["23505", "23P01", "23503", "23514"])(
    "%s is a constraint carrying the constraint name only when it is a string",
    (code) => {
      expect(classifyDatabaseError(pgError(code, "uq_known"))).toEqual({
        kind: "constraint",
        sqlstate: code,
        constraint: "uq_known",
      });
      for (const unnamed of [undefined, 42, null, { name: "uq_known" }]) {
        const result = classifyDatabaseError(pgError(code, unnamed));
        expect(result).toMatchObject({ kind: "constraint", sqlstate: code });
        expect((result as { constraint?: unknown }).constraint).toBeUndefined();
      }
    },
  );

  it.each([
    ["a plain Error", new Error(MARKER)],
    ["another SQLSTATE", syntheticSqlstateError("42P01")],
    ["not_null_violation (not one of the four known classes)", syntheticSqlstateError("23502")],
    ["a string", MARKER],
    ["null", null],
    ["undefined", undefined],
    ["a number", 5],
  ])("%s is other", (_label, error) => {
    expect(classifyDatabaseError(error)).toEqual({ kind: "other" });
  });
});

describe("TC-DEV-API-010-001 resolveConstraintViolation", () => {
  function table(sqlstate: "23505" | "23P01" | "23503" | "23514", result = SUCCESS) {
    const resolve = vi.fn(async () => result);
    return { resolve, table: { uq_known: { sqlstate, resolve } } };
  }

  it("a known constraint calls resolve once and returns its result unchanged (success)", async () => {
    const { resolve, table: known } = table("23505", SUCCESS);
    await expect(resolveConstraintViolation(pgError("23505", "uq_known"), known)).resolves.toBe(
      SUCCESS,
    );
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("a known constraint returns a known conflict result unchanged (rejected)", async () => {
    const { resolve, table: known } = table("23P01", REJECTED);
    await expect(resolveConstraintViolation(pgError("23P01", "uq_known"), known)).resolves.toBe(
      REJECTED,
    );
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it.each(["23505", "23P01", "23503", "23514"] as const)(
    "%s with a registered name and matching SQLSTATE calls resolve once",
    async (code) => {
      const { resolve, table: known } = table(code);
      await expect(resolveConstraintViolation(pgError(code, "uq_known"), known)).resolves.toBe(
        SUCCESS,
      );
      expect(resolve).toHaveBeenCalledTimes(1);
    },
  );

  it("rethrows the same error when the name is registered under a different SQLSTATE", async () => {
    const { resolve, table: known } = table("23514");
    const error = pgError("23505", "uq_known");
    await expect(resolveConstraintViolation(error, known)).rejects.toBe(error);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("rethrows the same error when the name is not in the table or is missing", async () => {
    const { resolve, table: known } = table("23505");
    const unknown = pgError("23505", "uq_unknown");
    const unnamed = pgError("23505");
    await expect(resolveConstraintViolation(unknown, known)).rejects.toBe(unknown);
    await expect(resolveConstraintViolation(unnamed, known)).rejects.toBe(unnamed);
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each([
    ["40001", pgError("40001", "uq_known")],
    ["55P03", pgError("55P03", "uq_known")],
    ["08006", pgError("08006", "uq_known")],
    ["ECONNRESET", pgError("ECONNRESET", "uq_known")],
    ["57014", pgError("57014", "uq_known")],
    ["a plain Error", new Error(MARKER)],
    ["a deadline", new TransactionDeadlineError()],
    ["DatabaseUnavailableError", new DatabaseUnavailableError({ cause: new Error(MARKER) })],
  ])("does not classify %s: it is rethrown and resolve is not called", async (_label, error) => {
    const { resolve, table: known } = table("23505");
    await expect(resolveConstraintViolation(error, known)).rejects.toBe(error);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("propagates an exception thrown by resolve", async () => {
    const failure = new Error("synthetic-resolve-failure");
    const resolve = vi.fn(async (): Promise<ServiceResult<Rows>> => {
      throw failure;
    });
    await expect(
      resolveConstraintViolation(pgError("23505", "uq_known"), {
        uq_known: { sqlstate: "23505", resolve },
      }),
    ).rejects.toBe(failure);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("never re-runs the original operation: the table's resolve is the only callback", async () => {
    // The helper takes the error and the table only. Calling it twice with the same known violation
    // calls resolve once per call and nothing else; there is no operation to retry.
    const { resolve, table: known } = table("23505");
    await resolveConstraintViolation(pgError("23505", "uq_known"), known);
    await resolveConstraintViolation(pgError("23505", "uq_known"), known);
    expect(resolve).toHaveBeenCalledTimes(2);
  });
});

describe("TC-REL-DB-009-001 transaction() types a codeless connection failure", () => {
  const PROBE = "SELECT synthetic_probe";
  type Event = Record<string, unknown> & { event_name: string };
  function collector() {
    const lines: string[] = [];
    const logger = createLogger(
      { service: "API", environment: "test", actor_type: "SYSTEM_WORKER" },
      (line) => {
        lines.push(line);
      },
    );
    return {
      logger,
      lines,
      count: (name: string) =>
        lines.filter((line) => (JSON.parse(line) as Event).event_name === name).length,
    };
  }
  async function settle<T>(promise: Promise<T>): Promise<unknown> {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error("expected the transaction to reject");
  }

  it("(a) a rejected pool connect() is a DatabaseUnavailableError with the original cause, callback not run", async () => {
    const cause = new Error(MARKER);
    const fake = createFakePool(undefined, {
      connect: (attempt) => (attempt === 0 ? cause : undefined),
    });
    const { logger, count } = collector();
    let calls = 0;
    const error = await settle(
      transaction(
        fake.pool,
        async () => {
          calls++;
        },
        { logger, queryName: "unavailable.connect" },
      ),
    );
    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect((error as DatabaseUnavailableError).cause).toBe(cause);
    expect((error as Error).message).not.toContain(MARKER);
    expect(calls).toBe(0);
    expect(fake.connectAttempts()).toBe(1);
    expect(count("db.availability.failed")).toBe(1);
    expect(count("db.transaction.retry_scheduled")).toBe(0);
  });

  it("(b) a codeless query failure on a discarded connection is a DatabaseUnavailableError", async () => {
    const cause = new Error(MARKER);
    const fake = createFakePool();
    const { logger, count } = collector();
    let calls = 0;
    const error = await settle(
      transaction(
        fake.pool,
        async (client) => {
          calls++;
          // The connection reports a transport failure (the client's error event), then the
          // in-flight query fails without any SQLSTATE or errno.
          (client as unknown as EventEmitter).emit(
            "error",
            new Error("synthetic-connection-error"),
          );
          await client.query(PROBE);
          throw cause;
        },
        { logger, queryName: "unavailable.discarded" },
      ),
    );
    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect((error as DatabaseUnavailableError).cause).toBe(cause);
    expect(calls).toBe(1);
    expect(fake.clients[0]?.releases).toEqual([true]);
    expect(count("db.availability.failed")).toBe(1);
    expect(count("db.transaction.retry_scheduled")).toBe(0);
  });

  // Review fix F2/F3: a connection failure that carries a Node errno (no SQLSTATE) is typed at this
  // boundary, with the original as cause, so a bare errno elsewhere is not mistaken for the DB.
  it.each([
    "ECONNRESET",
    "ECONNREFUSED",
    "EPIPE",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "EAI_AGAIN",
  ])(
    "(a2) a pool connect() failing with errno %s is a DatabaseUnavailableError (cause kept)",
    async (code) => {
      const cause = syntheticSqlstateError(code, MARKER);
      const fake = createFakePool(undefined, {
        connect: (attempt) => (attempt === 0 ? cause : undefined),
      });
      const { logger, count } = collector();
      let calls = 0;
      const error = await settle(
        transaction(
          fake.pool,
          async () => {
            calls++;
          },
          { logger, queryName: "unavailable.connect.errno" },
        ),
      );
      expect(error).toBeInstanceOf(DatabaseUnavailableError);
      expect((error as DatabaseUnavailableError).cause).toBe(cause);
      expect((error as Error).message).not.toContain(MARKER);
      expect(calls).toBe(0);
      expect(fake.connectAttempts()).toBe(1);
      expect(count("db.availability.failed")).toBe(1);
      expect(count("db.transaction.retry_scheduled")).toBe(0);
    },
  );

  it.each([
    "ECONNRESET",
    "ECONNREFUSED",
    "EPIPE",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "EAI_AGAIN",
  ])(
    "(b2) a query failing with errno %s is a DatabaseUnavailableError (cause kept)",
    async (code) => {
      const cause = syntheticSqlstateError(code, MARKER);
      const fake = createFakePool(({ sql }) => (sql === PROBE ? cause : undefined));
      const { logger, count } = collector();
      const error = await settle(
        transaction(
          fake.pool,
          async (client) => {
            await client.query(PROBE);
          },
          { logger, queryName: "unavailable.query.errno" },
        ),
      );
      expect(error).toBeInstanceOf(DatabaseUnavailableError);
      expect((error as DatabaseUnavailableError).cause).toBe(cause);
      expect((error as Error).message).not.toContain(MARKER);
      expect(count("db.availability.failed")).toBe(1);
      expect(count("db.transaction.retry_scheduled")).toBe(0);
    },
  );

  // PR #66 review round 2: an errno thrown by the callback itself on a healthy connection is not
  // proof that the database failed (it may come from a provider call), so it is rethrown unchanged.
  // PR #66 review round 3: it is also not logged as db.availability.failed and does not discard the
  // healthy connection: same handling as (d). ROLLBACK is issued and the connection is released
  // normally (release(true) would be a discard).
  it.each(["ECONNRESET", "EPIPE", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT"])(
    "(f) errno %s thrown by the callback itself on a healthy connection is rethrown unchanged",
    async (code) => {
      const fake = createFakePool();
      const { logger, count } = collector();
      const original = syntheticSqlstateError(code, MARKER);
      let calls = 0;
      const error = await settle(
        transaction(
          fake.pool,
          async () => {
            calls++;
            throw original;
          },
          { logger, queryName: "unavailable.callback.errno" },
        ),
      );
      expect(error).toBe(original);
      expect(error).not.toBeInstanceOf(DatabaseUnavailableError);
      expect(calls).toBe(1);
      expect(fake.connectAttempts()).toBe(1);
      expect(count("db.availability.failed")).toBe(0);
      expect(fake.clients[0]?.queries).toContain("ROLLBACK");
      expect(fake.clients[0]?.releases).not.toContain(true);
      expect(fake.clients[0]?.releases).toHaveLength(1);
      expect(count("db.transaction.retry_scheduled")).toBe(0);
    },
  );

  it("(c2) a connect() failing with SQLSTATE 08006 is rethrown as it is, not typed", async () => {
    const cause = syntheticSqlstateError("08006", MARKER);
    const fake = createFakePool(undefined, {
      connect: (attempt) => (attempt === 0 ? cause : undefined),
    });
    const { logger } = collector();
    const error = await settle(
      transaction(fake.pool, async () => undefined, {
        logger,
        queryName: "unavailable.connect.08",
      }),
    );
    expect(error).toBe(cause);
    expect(error).not.toBeInstanceOf(DatabaseUnavailableError);
  });

  // Review fix F5: the attempt counter must advance even when no connect hook is given.
  it("(e) connectAttempts() counts connect() calls with and without a connect hook", async () => {
    const plain = createFakePool();
    const { logger } = collector();
    await transaction(plain.pool, async () => undefined, { logger, queryName: "attempts.plain" });
    expect(plain.connectAttempts()).toBe(1);
    expect(plain.clients).toHaveLength(1);

    const seen: number[] = [];
    const hooked = createFakePool(undefined, {
      connect: (attempt) => {
        seen.push(attempt);
        return undefined;
      },
    });
    await transaction(hooked.pool, async () => undefined, { logger, queryName: "attempts.hooked" });
    expect(hooked.connectAttempts()).toBe(1);
    expect(seen).toEqual([0]);
  });

  it("(c) an error that carries a connection SQLSTATE is rethrown as it is, not typed", async () => {
    const fake = createFakePool(({ sql }) =>
      sql === PROBE ? syntheticSqlstateError("08006", MARKER) : undefined,
    );
    const { logger, count } = collector();
    const error = await settle(
      transaction(
        fake.pool,
        async (client) => {
          await client.query(PROBE);
        },
        { logger, queryName: "unavailable.coded" },
      ),
    );
    expect(error).not.toBeInstanceOf(DatabaseUnavailableError);
    expect(error).toMatchObject({ code: "08006" });
    expect(count("db.availability.failed")).toBe(1);
    expect(count("db.transaction.retry_scheduled")).toBe(0);
  });

  it("(d) a codeless error from a healthy connection is the callback's own error, not typed", async () => {
    const fake = createFakePool();
    const { logger, count } = collector();
    const original = new Error("synthetic-abort");
    const error = await settle(
      transaction(
        fake.pool,
        async () => {
          throw original;
        },
        { logger, queryName: "unavailable.application" },
      ),
    );
    expect(error).toBe(original);
    expect(count("db.availability.failed")).toBe(0);
    expect(fake.clients[0]?.queries).toContain("ROLLBACK");
  });

  // Re-check after PR #66 review round 5: five uppercase characters do not make a SQLSTATE. Node
  // errno such as EBADF / EPERM / EBUSY fit /^[0-9A-Z]{5}$/, but no PostgreSQL SQLSTATE class starts
  // with "E", so they are never an authoritative server answer.
  it.each(["EBADF", "EPERM", "EBUSY", "EPIPE"])(
    "(g) a COMMIT failing with the five-letter errno %s is commit_unknown, not a server rejection",
    async (code) => {
      const fake = createFakePool(({ sql }) =>
        sql === "COMMIT" ? syntheticSqlstateError(code, MARKER) : undefined,
      );
      const { logger, count, lines } = collector();
      const result = await transaction(fake.pool, async () => "value", {
        logger,
        queryName: "unknown.commit.errno",
      });
      expect(result).toEqual({ status: "commit_unknown" });
      expect(count("reliability.unknown_result.opened")).toBe(1);
      for (const line of lines) expect(JSON.parse(line)).not.toHaveProperty("sqlstate");
      expect(fake.clients[0]?.queries).not.toContain("ROLLBACK");
      expect(fake.clients[0]?.releases).toEqual([true]);
    },
  );

  it.each(["EBADF", "EPERM", "EBUSY"])(
    "(h) a query failing with the five-letter errno %s after a reported connection loss is a DatabaseUnavailableError without a logged sqlstate",
    async (code) => {
      const cause = syntheticSqlstateError(code, MARKER);
      const fake = createFakePool(({ sql }) => (sql === PROBE ? cause : undefined));
      const { logger, lines } = collector();
      const error = await settle(
        transaction(
          fake.pool,
          async (client) => {
            (client as unknown as EventEmitter).emit(
              "error",
              new Error("synthetic-connection-error"),
            );
            await client.query(PROBE);
          },
          { logger, queryName: "unavailable.query.errno5" },
        ),
      );
      expect(error).toBeInstanceOf(DatabaseUnavailableError);
      expect((error as DatabaseUnavailableError).cause).toBe(cause);
      for (const line of lines) expect(JSON.parse(line)).not.toHaveProperty("sqlstate");
    },
  );

  // PR #66 review round 7: the verdict must not depend on the connection's error/end event having
  // arrived first. A query of this transaction that the driver rejects without any SQLSTATE (no code,
  // or a Node errno outside the connect list) means no server answer was received, so it is typed as
  // unavailable on its own; the connection is discarded and no ROLLBACK is sent on it.
  it.each([
    ["no code", () => new Error(MARKER)],
    ["errno EBADF", () => syntheticSqlstateError("EBADF", MARKER)],
    ["errno EPERM", () => syntheticSqlstateError("EPERM", MARKER)],
  ] as const)(
    "(i) a query rejected with %s and no connection event is a DatabaseUnavailableError",
    async (_label, make) => {
      const cause = make();
      const fake = createFakePool(({ sql }) => (sql === PROBE ? cause : undefined));
      const { logger, count, lines } = collector();
      const error = await settle(
        transaction(
          fake.pool,
          async (client) => {
            await client.query(PROBE);
          },
          { logger, queryName: "unavailable.query.codeless" },
        ),
      );
      expect(error).toBeInstanceOf(DatabaseUnavailableError);
      expect((error as DatabaseUnavailableError).cause).toBe(cause);
      expect((error as Error).message).not.toContain(MARKER);
      expect(count("db.availability.failed")).toBe(1);
      expect(count("db.transaction.retry_scheduled")).toBe(0);
      expect(fake.connectAttempts()).toBe(1);
      expect(fake.clients[0]?.queries).not.toContain("ROLLBACK");
      expect(fake.clients[0]?.releases).toEqual([true]);
      for (const line of lines) expect(JSON.parse(line)).not.toHaveProperty("sqlstate");
    },
  );

  it.each(["BEGIN ISOLATION LEVEL READ COMMITTED", "SET LOCAL"])(
    "(i2) a codeless rejection of the transaction's own %s query is a DatabaseUnavailableError",
    async (prefix) => {
      const cause = new Error(MARKER);
      const fake = createFakePool(({ sql }) => (sql.startsWith(prefix) ? cause : undefined));
      const { logger, count } = collector();
      let calls = 0;
      const error = await settle(
        transaction(
          fake.pool,
          async () => {
            calls++;
          },
          { logger, queryName: "unavailable.control.codeless" },
        ),
      );
      expect(error).toBeInstanceOf(DatabaseUnavailableError);
      expect((error as DatabaseUnavailableError).cause).toBe(cause);
      expect(calls).toBe(0);
      expect(count("db.availability.failed")).toBe(1);
      expect(fake.clients[0]?.releases).toEqual([true]);
    },
  );

  // The callback's own throw stays outside that rule even when it follows a successful query.
  it("(i3) a codeless error thrown by the callback after a successful query is rethrown unchanged", async () => {
    const fake = createFakePool();
    const { logger, count } = collector();
    const original = new Error("synthetic-abort");
    const error = await settle(
      transaction(
        fake.pool,
        async (client) => {
          await client.query(PROBE);
          throw original;
        },
        { logger, queryName: "unavailable.application.after_query" },
      ),
    );
    expect(error).toBe(original);
    expect(count("db.availability.failed")).toBe(0);
    expect(fake.clients[0]?.queries).toContain("ROLLBACK");
    expect(fake.clients[0]?.releases).not.toContain(true);
  });

  it("DatabaseUnavailableError has a fixed message, a name, and the original as cause", () => {
    const cause = new Error(MARKER);
    const error = new DatabaseUnavailableError({ cause });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).not.toBe("Error");
    expect(error.name).not.toBe("");
    expect(error.cause).toBe(cause);
    expect(error.message).not.toContain(MARKER);
  });
});

// UCR-110-017 (SPEC-110 section 50, SPEC-150 REL-DB-010). A statement timeout (57014) before COMMIT
// is TEMPORARY_FAILURE (ROLLBACK, nothing written); on COMMIT the outcome is unknown, so
// transaction() returns commit_unknown (REL-DB-006). Neither is retried (REL-DB-001). This fake pool
// and these synthetic SQLSTATEs are NOT evidence of a real statement timeout (TST-DB-001); that is
// TC-REL-DB-010-002 against a real PG17.
describe("TC-REL-DB-010-001 a statement timeout (57014) is a temporary failure before COMMIT and commit_unknown on COMMIT", () => {
  const PROBE = "SELECT synthetic_probe";
  type Event = Record<string, unknown> & { event_name: string };
  function sqlStateOf(error: unknown): unknown {
    return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  }
  function collector() {
    const lines: string[] = [];
    const logger = createLogger(
      { service: "API", environment: "test", actor_type: "SYSTEM_WORKER" },
      (line) => {
        lines.push(line);
      },
    );
    return {
      logger,
      lines,
      named: (name: string): Event[] =>
        lines.map((line) => JSON.parse(line) as Event).filter((e) => e.event_name === name),
    };
  }

  it("(a) the shared predicate counts 57014 as a temporary failure; the classifier keeps statement_timeout", () => {
    expect(isDatabaseTemporaryFailure(syntheticSqlstateError("57014"))).toBe(true);
    expect(classifyDatabaseError(syntheticSqlstateError("57014"))).toEqual({
      kind: "statement_timeout",
    });
    for (const unchanged of [
      syntheticSqlstateError("40001"),
      new TransactionDeadlineError(),
      syntheticSqlstateError("08006"),
      new DatabaseUnavailableError({ cause: new Error(MARKER) }),
    ]) {
      expect(isDatabaseTemporaryFailure(unchanged)).toBe(true);
    }
    for (const unchanged of [
      syntheticSqlstateError("23505"),
      syntheticSqlstateError("42P01"),
      syntheticSqlstateError("53200"),
      syntheticSqlstateError("ECONNRESET"),
      new Error(MARKER),
    ]) {
      expect(isDatabaseTemporaryFailure(unchanged)).toBe(false);
    }
  });

  it("(b) 57014 before COMMIT is rethrown as it is after a ROLLBACK, once, and the connection is reused", async () => {
    const thrown = syntheticSqlstateError("57014", MARKER);
    const fake = createFakePool(({ sql }) => (sql === PROBE ? thrown : undefined));
    const { logger, lines, named } = collector();
    let calls = 0;
    const caught = await transaction(
      fake.pool,
      async (client) => {
        calls++;
        await client.query(PROBE);
      },
      { logger, queryName: "statement_timeout.before_commit" },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caught).toBe(thrown);
    expect(isDatabaseTemporaryFailure(caught)).toBe(true);
    expect(calls).toBe(1);
    expect(fake.clients).toHaveLength(1);
    expect(fake.clients[0]?.queries).toContain("ROLLBACK");
    expect(fake.clients[0]?.queries).not.toContain("COMMIT");
    expect(fake.clients[0]?.releases).toEqual([false]);
    expect(named("reliability.timeout.occurred")).toEqual([
      expect.objectContaining({ sqlstate: "57014", failure_class: "TEMPORARY_FAILURE" }),
    ]);
    expect(named("reliability.unknown_result.opened")).toHaveLength(0);
    expect(named("db.transaction.retry_scheduled")).toHaveLength(0);
    expect(named("reliability.retry.exhausted")).toHaveLength(0);
    // (d) the raw message never reaches the log (OBS-DB-001/002).
    expect(lines.join(" ")).not.toContain(MARKER);
  });

  it("(c) 57014 on COMMIT is commit_unknown: no ROLLBACK, the connection is discarded, no retry; the timeout and the unknown result are both recorded", async () => {
    const fake = createFakePool(({ sql }) =>
      sql === "COMMIT" ? syntheticSqlstateError("57014", MARKER) : undefined,
    );
    const { logger, lines, named } = collector();
    let calls = 0;
    const result = await transaction(
      fake.pool,
      async (client) => {
        calls++;
        await client.query(PROBE);
        return "business-effect";
      },
      { logger, queryName: "statement_timeout.on_commit" },
    ).catch((error: unknown) => ({ status: "rejected" as const, code: sqlStateOf(error) }));
    expect(result).toEqual({ status: "commit_unknown" });
    expect(calls).toBe(1);
    expect(fake.connectAttempts()).toBe(1);
    expect(fake.clients[0]?.queries).not.toContain("ROLLBACK");
    expect(fake.clients[0]?.releases).toEqual([true]);
    expect(named("reliability.unknown_result.opened")).toEqual([
      expect.objectContaining({
        level: "WARN",
        result: "PENDING",
        failure_class: "UNKNOWN_RESULT",
      }),
    ]);
    // Plan v1 approval, option B: the system-side deadline is also observable (SPEC-160 section 22).
    // SPEC-160 section 17: UNKNOWN_RESULT is WARN, for this event and for unknown_result.opened above.
    expect(named("reliability.timeout.occurred")).toEqual([
      expect.objectContaining({
        level: "WARN",
        result: "PENDING",
        failure_class: "UNKNOWN_RESULT",
        sqlstate: "57014",
        is_retry: false,
        attempt_number: 1,
        query_name: "statement_timeout.on_commit",
      }),
    ]);
    expect(named("db.transaction.retry_scheduled")).toHaveLength(0);
    expect(named("reliability.retry.exhausted")).toHaveLength(0);
    expect(lines.join(" ")).not.toContain(MARKER);
  });
});

// SPEC-160 section 17 maps UNKNOWN_RESULT to WARN, and OBS-DB-004 requires
// reliability.unknown_result.opened when a COMMIT acknowledgement is lost (SPEC-150 REL-DB-006). The
// COMMIT failures below cover a lost connection (an errno, an unavailable-class SQLSTATE, an error
// without a code) and a statement timeout on COMMIT (REL-DB-010). This fake pool and these synthetic
// errors are NOT evidence of a real acknowledgement loss (TST-DB-001); TC-REL-DB-010-002 checks the
// level against a real PG17. A deadline during COMMIT is TC-REL-TMO-003-004 (fake pool) and
// TC-REL-TMO-003-005 (real PG17).
describe("TC-OBS-DB-004-001 reliability.unknown_result.opened is WARN for a lost COMMIT acknowledgement and a 57014 on COMMIT", () => {
  type Event = Record<string, unknown> & { event_name: string };
  it.each([
    ["ECONNRESET", () => syntheticSqlstateError("ECONNRESET", MARKER)],
    ["57P01", () => syntheticSqlstateError("57P01", MARKER)],
    ["an Error without a code", () => new Error(MARKER)],
    ["57014", () => syntheticSqlstateError("57014", MARKER)],
  ] as const)(
    "a COMMIT failing with %s logs the unknown result at WARN and nothing at ERROR",
    async (_label, failure) => {
      const fake = createFakePool(({ sql }) => (sql === "COMMIT" ? failure() : undefined));
      const lines: string[] = [];
      const logger = createLogger(
        { service: "API", environment: "test", actor_type: "SYSTEM_WORKER" },
        (line) => {
          lines.push(line);
        },
      );
      const result = await transaction(fake.pool, async () => "business-effect", {
        logger,
        queryName: "unknown_result.level",
      });
      expect(result).toEqual({ status: "commit_unknown" });
      const events = lines.map((line) => JSON.parse(line) as Event);
      expect(events.filter((e) => e.event_name === "reliability.unknown_result.opened")).toEqual([
        expect.objectContaining({
          level: "WARN",
          result: "PENDING",
          failure_class: "UNKNOWN_RESULT",
          provider: "NEON_DB",
          query_name: "unknown_result.level",
        }),
      ]);
      // UNKNOWN_RESULT is not an unexpected internal error, a consistency failure or retry exhaustion.
      expect(events.filter((e) => e.level === "ERROR")).toEqual([]);
      expect(lines.join(" ")).not.toContain(MARKER);
    },
  );
});
