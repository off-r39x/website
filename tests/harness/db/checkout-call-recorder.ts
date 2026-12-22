import type { Pool, PoolClient } from "pg";

// PR-L1-3b test harness: records, in one list and in the order they happen, every statement the Checkout Attempt
// repository sends and every read of its monotonic clock, so a test can say where the clock was read relative to the
// locks and to the statement that reads clock_timestamp() (SPEC-110 §29 steps 3, 6 and 9, SPEC-100 §32). It wraps the pool
// that the repository gets and the clock function that it gets; the repository and the pg driver are not changed. It can
// also make one statement fail once with a SQLSTATE (a retry injection: transaction() retries 40001). Test-only
// (production-no-tests): nothing here is reachable from production code.

export type StepLabel =
  | "MONO"
  | "BEGIN"
  | "SET_LOCAL"
  | "COMMIT"
  | "ROLLBACK"
  | "LOCK_ORDER"
  | "LOCK_ATTEMPT"
  | "CLOCK"
  | "INSERT_ATTEMPT"
  | "INSERT_BINDING"
  | "UPDATE_ATTEMPT"
  | "UPDATE_ORDER"
  | "OTHER";

export type Step = {
  /** A statement can carry two labels joined by "+" (a lock statement that also reads the clock). */
  readonly label: string;
  /** The statement text, for a failure message only; undefined for a MONO step. */
  readonly sql?: string;
};

/** Names a statement by what it does; a statement that locks and reads clock_timestamp() gets both names. */
export function classify(sql: string): string {
  const text = sql.trim();
  const labels: string[] = [];
  if (/^BEGIN\b/i.test(text)) return "BEGIN";
  if (/^SET LOCAL\b/i.test(text)) return "SET_LOCAL";
  if (/^COMMIT\b/i.test(text)) return "COMMIT";
  if (/^ROLLBACK\b(?!\s+TO)/i.test(text)) return "ROLLBACK";
  if (/FROM\s+app\.orders\b[\s\S]*FOR UPDATE/i.test(text)) labels.push("LOCK_ORDER");
  if (/FROM\s+app\.checkout_attempts\b[\s\S]*FOR UPDATE/i.test(text)) labels.push("LOCK_ATTEMPT");
  if (/clock_timestamp\s*\(\s*\)/i.test(text)) labels.push("CLOCK");
  if (labels.length > 0) return labels.join("+");
  if (/^INSERT INTO app\.checkout_attempts\b/i.test(text)) return "INSERT_ATTEMPT";
  if (/^INSERT INTO app\.payment_bindings\b/i.test(text)) return "INSERT_BINDING";
  if (/^UPDATE app\.checkout_attempts\b/i.test(text)) return "UPDATE_ATTEMPT";
  if (/^UPDATE app\.orders\b/i.test(text)) return "UPDATE_ORDER";
  return "OTHER";
}

export type RecorderOptions = {
  /**
   * What the fake monotonic clock returns, in order; once they are used up it keeps adding `stepMs` to the last value.
   * Default: 1_000_000 (ms), then +10_000 each (so a value that was read again shows).
   */
  readonly monotonicValues?: readonly number[];
  readonly stepMs?: number;
  /** The first statement for which this returns true fails once with this SQLSTATE (the statement is recorded first). */
  readonly failOnce?: { readonly when: (label: string) => boolean; readonly code: string };
};

export type CheckoutCallRecorder = {
  /** Pass this as the repository's pool. */
  readonly pool: Pool;
  /** Pass this as the repository's `monotonicNow`. */
  readonly monotonicNow: () => number;
  readonly steps: Step[];
  /** The labels in order. */
  labels(): string[];
  /** How many times a label was recorded (a prefix match on "+" parts: "CLOCK" counts "LOCK_ATTEMPT+CLOCK"). */
  count(label: string): number;
  /** The values the monotonic clock returned, in order. */
  readonly monotonicReads: number[];
  /** How many transaction attempts were started (BEGIN statements). */
  attempts(): number;
};

export function recordCheckoutCalls(
  pool: Pool,
  options: RecorderOptions = {},
): CheckoutCallRecorder {
  const steps: Step[] = [];
  const monotonicReads: number[] = [];
  const values = [...(options.monotonicValues ?? [1_000_000])];
  const stepMs = options.stepMs ?? 10_000;
  let failed = false;
  const monotonicNow = (): number => {
    const index = monotonicReads.length;
    const value = values[index] ?? (monotonicReads[index - 1] ?? 0) + stepMs;
    monotonicReads.push(value);
    steps.push({ label: "MONO" });
    return value;
  };
  const wrapClient = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, property) {
        const member: unknown = Reflect.get(target, property, target);
        if (typeof member !== "function") return member;
        if (property !== "query") return member.bind(target);
        return async (...args: unknown[]) => {
          const first = args[0];
          const sql =
            typeof first === "string"
              ? first
              : typeof (first as { text?: unknown } | null)?.text === "string"
                ? (first as { text: string }).text
                : "";
          const label = classify(sql);
          steps.push({ label, sql });
          const fail = options.failOnce;
          if (fail !== undefined && !failed && fail.when(label)) {
            failed = true;
            throw Object.assign(new Error("synthetic injected failure"), { code: fail.code });
          }
          return Reflect.apply(member, target, args);
        };
      },
    });
  const wrapped = new Proxy(pool, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property, target);
      if (typeof member !== "function") return member;
      if (property === "connect")
        return async (...args: unknown[]) =>
          wrapClient((await Reflect.apply(member, target, args)) as PoolClient);
      return member.bind(target);
    },
  });
  return {
    pool: wrapped,
    monotonicNow,
    steps,
    labels: () => steps.map((step) => step.label),
    count: (label) =>
      steps.filter((step) => step.label === label || step.label.split("+").includes(label)).length,
    monotonicReads,
    attempts: () => steps.filter((step) => step.label === "BEGIN").length,
  };
}
