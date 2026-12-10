// Recording logger of the Stripe provider log cases (SPEC-160 OBS-PAY-010, OBS-SEC-010..012). Every record goes through
// the real log schema (createLogger), so a record the schema refuses is a failure of the case. It also reproduces the
// requirement of security.fail_closed.triggered that the logger enforces since the control_category work: a control
// and an Operation ID on every such event, otherwise "Invalid log record". Test only; synthetic data only; nothing
// here is reachable from production code.
import { createHmac } from "node:crypto";
import { createLogger, type LogEvent } from "../../../packages/observability/src/index.ts";

export const SYNTHETIC_API_KEY = "sk_test_synthetic";
export const SYNTHETIC_WEBHOOK_SECRET = "whsec_synthetic";
/** Reserved synthetic UUIDs of a request and of an operation execution. */
export const SYNTHETIC_REQUEST_ID = "00000000-0000-4000-8000-0000000000a1";
export const SYNTHETIC_EXECUTION_ID = "00000000-0000-4000-8000-0000000000b1";
export const FAIL_CLOSED_EVENT = "security.fail_closed.triggered";

export type StripeLogger = { log(event: LogEvent): void };
export interface StripeLogRigOptions {
  /** The logger throws after the record passed every check (a log failure must not change the answer). */
  readonly throwAlways?: boolean;
  readonly service?: "API" | "RECONCILIATION_WORKER";
  readonly actor_type?: "GUEST" | "SCHEDULED_RECONCILIATION";
}
export interface StripeLogRig {
  readonly logger: StripeLogger;
  readonly records: Record<string, unknown>[];
  readonly lines: string[];
  /** How many times the provider called the logger (including calls the logger refused). */
  readonly calls: number;
  /** Events the required-field check refused (a fail-closed event without control_category or operation_id). */
  readonly violations: LogEvent[];
  /** The records of one event name, in order. */
  of(eventName: string): Record<string, unknown>[];
}

export function createStripeLogRig(options: StripeLogRigOptions = {}): StripeLogRig {
  const records: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const violations: LogEvent[] = [];
  let calls = 0;
  const recording = createLogger(
    {
      service: options.service ?? "API",
      environment: "test",
      actor_type: options.actor_type ?? "GUEST",
    },
    (line) => {
      lines.push(line);
      records.push(JSON.parse(line) as Record<string, unknown>);
    },
  );
  const logger: StripeLogger = {
    log(event) {
      calls++;
      if (
        event.event_name === FAIL_CLOSED_EVENT &&
        (!event.control_category || !event.operation_id)
      ) {
        violations.push(event);
        throw new Error("Invalid log record");
      }
      recording.log(event);
      if (options.throwAlways) throw new Error("synthetic log failure");
    },
  };
  return {
    logger,
    records,
    lines,
    get calls() {
      return calls;
    },
    violations,
    of: (eventName) => records.filter((record) => record.event_name === eventName),
  };
}

/** A logger whose every call fails the way a refused record does. */
export const refusingLogger: StripeLogger = {
  log() {
    throw new Error("Invalid log record");
  },
};

/** `t=<t>,v1=<HMAC-SHA256 hex of "<t>.<raw>">`, the Stripe-Signature header. */
export function signedHeader(raw: string, secret: string, t: number): string {
  const signature = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  return `t=${t},v1=${signature}`;
}

/** The result of a call that may reject or throw, so a case reports what the provider did. */
export type Settled<T> = { readonly value: T } | { readonly threw: string };
export async function settle<T>(run: () => Promise<T> | T): Promise<Settled<T>> {
  try {
    return { value: await run() };
  } catch (error) {
    return { threw: error instanceof Error ? error.message : "non-error" };
  }
}
