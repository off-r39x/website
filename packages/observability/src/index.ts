import { randomBytes } from "node:crypto";
// The Operation ID table only: the package root pulls in syntax that Node's type stripping cannot run (the
// scripts and CLIs that import this logger run with native type stripping).
import { OPERATION_CLASS_ASSIGNMENT } from "@off-r39x/security/operations";
import { z } from "zod";
import {
  emitStartupSecurityConfiguration,
  exitingStdoutSink,
  PROCESS_ACTOR_TYPES,
  type ProcessService,
} from "./startup.ts";

// The record of a startup Security Configuration failure lives in ./startup.ts, which imports nothing (a process entry
// loads it before anything that can throw while it initializes, such as the Operation ID table above).
export {
  emitStartupSecurityConfiguration,
  guardStreamErrors,
  PROCESS_ACTOR_TYPES,
  type ProcessService,
  STARTUP_SECURITY_CONFIGURATION_RECORD,
  startupSecurityConfigurationLine,
} from "./startup.ts";

export const EVENT_NAMES = [
  "http.request.completed",
  "auth.verification.completed",
  "authorization.decision.completed",
  "db.transaction.completed",
  "db.pool.acquire.completed",
  "db.statement.completed",
  "db.constraint_loser.completed",
  "db.availability.failed",
  "auth.email_verified_resolution.completed",
  "auth.business_profile_resolution.completed",
  "authorization.role_resolution.completed",
  "authorization.last_admin_protection.triggered",
  "db.transaction.retry_scheduled",
  "payment.order.purchase_started",
  "payment.checkout.attempt_created",
  "payment.checkout.binding_completed",
  "payment.checkout.provider_call",
  "payment.order.review_required",
  "payment.confirmation.completed",
  "refund.provider_call",
  "webhook.stripe.received",
  "webhook.resend.completed",
  "ticket.issuance.completed",
  "ticket.consistency_check.completed",
  "qr.provisioning.completed",
  "qr.rotation.completed",
  "checkin.entry.completed",
  "karaoke.hold.completed",
  "goods.handoff.completed",
  "email.delivery.provider_call",
  "reconciliation.item.completed",
  "consistency_review.lifecycle.changed",
  "recovery.execution.completed",
  "security.fail_closed.triggered",
  "ratelimit.decision.completed",
  "observability.audit.write_failed",
  "reliability.timeout.occurred",
  "reliability.retry.scheduled",
  "reliability.retry.attempted",
  "reliability.retry.exhausted",
  "reliability.retry_budget.exhausted",
  "reliability.unknown_result.opened",
  "reliability.unknown_result.resolved",
  "reliability.stuck.detected",
  "reconciliation.run.started",
  "reconciliation.run.completed",
  "recovery.automatic.completed",
  "provision.initial_data_seed.completed",
  "health.readiness.failed",
  "worker.host.failed",
  "process.startup.failed",
] as const;

// SPEC-160 §22.1 OBS-REC-005 / OBS-REC-006: the action of consistency_review.lifecycle.changed and the
// level / result / failure_class each action requires. One table; the logger check and the API record builder share it.
export const REVIEW_LIFECYCLE_ACTIONS = ["OPEN", "RECURRENCE", "DEDUPE", "RESOLVE"] as const;
export type ReviewLifecycleAction = (typeof REVIEW_LIFECYCLE_ACTIONS)[number];
export const REVIEW_LIFECYCLE_TABLE = Object.freeze({
  OPEN: { level: "ERROR", result: "SUCCESS", failure_class: "CONSISTENCY_FAILURE" },
  RECURRENCE: { level: "ERROR", result: "SUCCESS", failure_class: "CONSISTENCY_FAILURE" },
  DEDUPE: { level: "ERROR", result: "NOOP", failure_class: "CONSISTENCY_FAILURE" },
  RESOLVE: { level: "INFO", result: "SUCCESS", failure_class: "SUCCESS" },
} as const satisfies Record<
  ReviewLifecycleAction,
  {
    level: "DEBUG" | "INFO" | "WARN" | "ERROR";
    result: "SUCCESS" | "NOOP";
    failure_class: "SUCCESS" | "CONSISTENCY_FAILURE";
  }
>);
const LIFECYCLE_EVENT = "consistency_review.lifecycle.changed";

// SPEC-160 §25.1 OBS-PAY-007 / OBS-PAY-009: the field of payment.order.purchase_started only, and the keys that event
// may carry (§15 common fields of the OBS-PAY-007 table, process-level deployment_ref and actor; no event-level
// optional field such as error_code, duration_ms, a Provider, HTTP or DB field).
export const PURCHASE_START_OUTCOMES = ["CREATED", "REPLAY", "CONVERGED"] as const;
export type PurchaseStartOutcome = (typeof PURCHASE_START_OUTCOMES)[number];
const PURCHASE_STARTED_EVENT = "payment.order.purchase_started";
const PURCHASE_STARTED_KEYS: ReadonlySet<string> = new Set([
  "event_name",
  "level",
  "result",
  "failure_class",
  "purchase_start_outcome",
  "target_type",
  "target_ref",
  "business_cause_ref",
  "request_id",
  "operation_id",
  "operation_execution_id",
  "actor_type",
  "actor_ref",
  "is_retry",
]);
// §25.1: the purchase start Operations that have a Transaction A (API-PUR-ELG-001 has none), and the resolved actors
// of a self purchase after authorization (§19; never GUEST or a worker).
const PURCHASE_START_OPERATIONS: ReadonlySet<string> = new Set([
  "API-PUR-CART-001",
  "API-PUR-ENTRY-001",
  "API-PUR-GDS-001",
  "API-PUR-KRK-001",
]);
const PURCHASE_START_ACTORS: ReadonlySet<string> = new Set([
  "AUTHENTICATED_USER",
  "STAFF",
  "ADMINISTRATOR",
]);
// SPEC-160 §22.2 OBS-SEC-010: the Security Control that stopped the request or the process (the table's order).
export const FAIL_CLOSED_CONTROL_CATEGORIES = [
  "authentication",
  "email_verification",
  "business_profile",
  "authorization",
  "request_origin",
  "rate_limit",
  "webhook_signature",
  "qr_key",
  "security_configuration",
] as const;
export type FailClosedControlCategory = (typeof FAIL_CLOSED_CONTROL_CATEGORIES)[number];
// SPEC-160 §9.1 / OBS-SEC-011: internal keys used by security.fail_closed.triggered (and its metric) only; they are not
// operations, so they carry no operation_execution_id.
export const FAIL_CLOSED_INTERNAL_OPERATIONS = [
  "HTTP.UNMATCHED_ROUTE",
  "STARTUP.SECURITY_CONFIGURATION",
  "READINESS.SECURITY_CONFIGURATION",
] as const;
export type FailClosedInternalOperation = (typeof FAIL_CLOSED_INTERNAL_OPERATIONS)[number];
const FAIL_CLOSED_EVENT = "security.fail_closed.triggered";
const FAIL_CLOSED_INTERNAL_KEYS: ReadonlySet<string> = new Set(FAIL_CLOSED_INTERNAL_OPERATIONS);
// SPEC-160 §9.1: the other bounded internal keys of non-HTTP processing.
const NON_HTTP_OPERATION_KEYS: ReadonlySet<string> = new Set([
  "WORKER.EMAIL.DELIVERY",
  "WORKER.EMAIL.CLAIM_RECOVERY",
  "WORKER.KARAOKE.HOLD_EXPIRY",
  "RECON.ORDER.PREPARED",
  "RECON.CHECKOUT.UNKNOWN",
  "RECON.ORDER.AWAITING_PAYMENT",
  "RECON.ORDER.REVIEW_REQUIRED",
  "RECON.STRIPE_WEBHOOK",
  "RECON.REFUND",
  "RECON.ENTITLEMENT_COMPLETENESS",
  "RECON.TICKET_CHECKIN",
  "RECON.KARAOKE_RELATION",
  "RECON.GOODS_INVENTORY",
  "RECON.GOODS_HANDOFF",
  "RECON.NOTIFICATION_MISSING",
  "RECON.RESEND_UNKNOWN",
  "RECON.RESEND_WEBHOOK",
  "RECON.QR_KEY_MIGRATION",
  "RECOVERY.AUTOMATIC",
  "RECOVERY.MANUAL",
  "RECOVERY.ADMIN_BOOTSTRAP",
  "PROVISION.INITIAL_DATA_SEED",
]);
// SPEC-160 §22.4 OBS-REC-010: the error_code of worker.host.failed.
export const WORKER_HOST_ERROR_CODES = [
  "JOB_FAILED",
  "TICK_FAILED",
  "HEALTH_SERVER_FAILED",
  "SHUTDOWN_FAILED",
] as const;
export type WorkerHostFailure =
  | {
      readonly kind: "JOB_FAILED";
      readonly operationId: string;
      readonly operationExecutionId: string;
    }
  | { readonly kind: "TICK_FAILED" | "HEALTH_SERVER_FAILED" | "SHUTDOWN_FAILED" }
  | { readonly kind: "SHUTDOWN_TIMEOUT"; readonly durationMs: number }
  | { readonly kind: "READINESS_EXCEPTION" };
// SPEC-160 §22.3 OBS-SEC-013: one failed readiness item.
export type ReadinessFailureItem =
  | {
      readonly event: "security";
      readonly control: "security_configuration" | "rate_limit";
      readonly errorCode: `READINESS_${string}`;
    }
  | {
      readonly event: "other";
      readonly errorCode: `READINESS_${string}` | "UNEXPECTED_INTERNAL_ERROR";
    };
const READINESS_EVENT = "health.readiness.failed";
const WORKER_HOST_EVENT = "worker.host.failed";
const readinessCode = /^READINESS_[A-Z0-9_]+$/;
const STARTUP_EVENT = "process.startup.failed";
/**
 * SPEC-160 §22.5 OBS-REC-011 2: the source-controlled STARTUP_* codes, one per startup step. The same list as
 * @off-r39x/config's STARTUP_ERROR_CODES (this package cannot import config; TC-OBS-REC-011-001 keeps them equal).
 */
export const STARTUP_FAILURE_CODES = Object.freeze([
  "STARTUP_DATABASE_CLIENT",
  "STARTUP_TOKEN_VERIFIER",
  "STARTUP_RATE_LIMIT_STORE_ADAPTER",
  "STARTUP_RATE_LIMITER",
  "STARTUP_HTTP_APP",
  "STARTUP_READINESS_PROBE",
  "STARTUP_HTTP_LISTEN",
  "STARTUP_PROVIDER_ADAPTER",
  "STARTUP_WORKER_JOBS",
  "STARTUP_WORKER_HOST",
] as const);
const startupCodes: ReadonlySet<string> = new Set(STARTUP_FAILURE_CODES);

/** The record of one failed readiness item. Emitters use this only: level, result, control and key are decided here. */
export function readinessFailureRecord(item: ReadinessFailureItem): LogEvent {
  if (item.event === "security")
    return {
      event_name: FAIL_CLOSED_EVENT,
      level: "ERROR",
      result: "FAILED",
      is_retry: false,
      failure_class: "SECURITY_FAILURE",
      control_category: item.control,
      operation_id: "READINESS.SECURITY_CONFIGURATION",
      error_code: item.errorCode,
      actor_ref: null,
    };
  return {
    event_name: READINESS_EVENT,
    level: "ERROR",
    result: "FAILED",
    is_retry: false,
    failure_class: null,
    error_code: item.errorCode,
    actor_ref: null,
  };
}

/**
 * The record of one Worker host failure (OBS-REC-010). None of them is security.fail_closed.triggered.
 * Each record carries the section 19.2 process actor_ref null (OBS-COR-012); actor_type comes from the Worker logger context.
 */
export function workerHostFailureRecord(failure: WorkerHostFailure): LogEvent {
  switch (failure.kind) {
    case "JOB_FAILED":
      return {
        event_name: WORKER_HOST_EVENT,
        level: "ERROR",
        result: "FAILED",
        is_retry: false,
        failure_class: null,
        error_code: "JOB_FAILED",
        actor_ref: null,
        operation_id: failure.operationId,
        operation_execution_id: failure.operationExecutionId,
      };
    case "TICK_FAILED":
    case "HEALTH_SERVER_FAILED":
    case "SHUTDOWN_FAILED":
      return {
        event_name: WORKER_HOST_EVENT,
        level: "ERROR",
        result: "FAILED",
        is_retry: false,
        failure_class: null,
        error_code: failure.kind,
        actor_ref: null,
      };
    case "SHUTDOWN_TIMEOUT":
      return {
        event_name: "reliability.timeout.occurred",
        level: "ERROR",
        result: "FAILED",
        is_retry: false,
        failure_class: null,
        duration_ms: failure.durationMs,
        actor_ref: null,
      };
    case "READINESS_EXCEPTION":
      return readinessFailureRecord({ event: "other", errorCode: "UNEXPECTED_INTERNAL_ERROR" });
  }
}

export type StartupFailureCode =
  | (typeof STARTUP_FAILURE_CODES)[number]
  | "UNEXPECTED_INTERNAL_ERROR";
/** SPEC-160 §22.5 OBS-REC-011: a startup step failed after the configuration was validated. */
export function processStartupFailedRecord(errorCode: StartupFailureCode): LogEvent {
  return {
    event_name: STARTUP_EVENT,
    level: "ERROR",
    result: "FAILED",
    is_retry: false,
    failure_class: null,
    operation_id: null,
    operation_execution_id: null,
    request_id: null,
    error_code: errorCode,
    actor_ref: null,
  };
}

/** The logger's default sink: one JSON line on stdout. */
function stdoutSink(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** Records a startup failure of one process. Never throws: a log failure does not change the exit code. */
export function emitStartupFailure(
  service: ProcessService,
  step:
    | {
        readonly environment: LoggerContext["environment"];
        readonly errorCode: StartupFailureCode;
      }
    | undefined,
  env: Readonly<Record<string, string | undefined>>,
  sink: LogSink = exitingStdoutSink,
): void {
  try {
    if (step) {
      const actor_type = PROCESS_ACTOR_TYPES[service];
      createLogger({ service, environment: step.environment, actor_type }, sink).log(
        processStartupFailedRecord(step.errorCode),
      );
      return;
    }
    emitStartupSecurityConfiguration(service, env, sink);
  } catch {
    /* Logging is not business authority. */
  }
}
const canonicalUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const safe = z.string().regex(/^[A-Za-z0-9_./:-]{1,128}$/);
const optionalSafe = safe.nullable().optional();
const uuid = z.uuid().nullable().optional();
const fp = z
  .string()
  .regex(/^[0-9a-f]{32}$/)
  .nullable()
  .optional();
const context = z
  .object({
    service: z.enum(["WEB", "API", "EMAIL_WORKER", "RECONCILIATION_WORKER", "RECOVERY"]),
    environment: z.enum(["production", "staging", "development", "test"]),
    actor_type: z.enum([
      "GUEST",
      "AUTHENTICATED_USER",
      "STAFF",
      "ADMINISTRATOR",
      "SYSTEM_WORKER",
      "SCHEDULED_RECONCILIATION",
      "EXTERNAL_PROVIDER",
      "INFRASTRUCTURE_OPERATOR",
    ]),
    deployment_ref: optionalSafe,
    actor_ref: optionalSafe,
  })
  .strict();
const event = z
  .object({
    event_name: z.enum(EVENT_NAMES),
    level: z.enum(["DEBUG", "INFO", "WARN", "ERROR"]),
    result: z.enum(["SUCCESS", "REJECTED", "FAILED", "PENDING", "NOOP"]),
    is_retry: z.boolean(),
    request_id: uuid,
    operation_id: optionalSafe,
    operation_execution_id: uuid,
    target_type: optionalSafe,
    target_ref: optionalSafe,
    failure_class: z
      .enum([
        "SUCCESS",
        "TEMPORARY_FAILURE",
        "PERMANENT_FAILURE",
        "UNKNOWN_RESULT",
        "CONFLICT_LOSER",
        "CONSISTENCY_FAILURE",
        "SECURITY_FAILURE",
      ])
      .nullable()
      .optional(),
    error_code: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,95}$/)
      .nullable()
      .optional(),
    duration_ms: z.number().int().nonnegative().nullable().optional(),
    attempt_number: z.number().int().positive().nullable().optional(),
    business_cause_ref: optionalSafe,
    transport_idempotency_fp: fp,
    provider: z.enum(["STRIPE", "RESEND", "NEON_AUTH", "NEON_DB"]).nullable().optional(),
    provider_event_ref: optionalSafe,
    provider_object_ref: optionalSafe,
    provider_idempotency_fp: fp,
    correlation_key_version: z.number().int().positive().optional(),
    consistency_review_ref: uuid,
    // SPEC-160 §22.1: only on consistency_review.lifecycle.changed (checked in log()).
    review_lifecycle_action: z.enum(REVIEW_LIFECYCLE_ACTIONS).optional(),
    // SPEC-160 §25.1: only on payment.order.purchase_started (checked in log()).
    purchase_start_outcome: z.enum(PURCHASE_START_OUTCOMES).optional(),
    recovery_execution_id: uuid,
    query_name: optionalSafe,
    sqlstate: z
      .string()
      .regex(/^[0-9A-Z]{5}$/)
      .optional(),
    actor_type: context.shape.actor_type.optional(),
    actor_ref: optionalSafe,
    http_method: z
      .enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])
      .nullable()
      .optional(),
    http_route: z
      .string()
      .regex(/^\/[A-Za-z0-9_/:{}-]{0,127}$/)
      .nullable()
      .optional(),
    http_status: z.number().int().min(100).max(599).nullable().optional(),
    // SPEC-160 §24.1 ratelimit.decision.completed / security.fail_closed.triggered
    class_id: safe.optional(),
    rule_category: z
      .enum(["burst", "sustained", "resource", "global", "guard", "concurrency"])
      .optional(),
    retry_after_seconds: z.number().int().positive().optional(),
    // SPEC-160 §22.2: only on security.fail_closed.triggered (checked in log()).
    control_category: z.enum(FAIL_CLOSED_CONTROL_CATEGORIES).optional(),
    // SPEC-160 OBS-WHK-005: which Stripe Webhook secret verified the request (checked in log()).
    signature_secret_slot: z.enum(["CURRENT", "PREVIOUS"]).optional(),
  })
  .strict();
export type LoggerContext = z.input<typeof context>;
export type LogEvent = z.input<typeof event>;
export type LogSink = (jsonLine: string) => void | Promise<void>;
/** Only schema-parsed fields are serialized. Sink failures never escape. */
export function createLogger(
  input: LoggerContext,
  sink: LogSink = stdoutSink,
): { log(event: LogEvent): void } {
  const parsed = context.safeParse(input);
  if (!parsed.success) throw new Error("Invalid log context");
  const base = parsed.data;
  return Object.freeze({
    log(inputEvent: LogEvent) {
      const parsedEvent = event.safeParse(inputEvent);
      if (!parsedEvent.success) throw new Error("Invalid log record");
      const value = parsedEvent.data;
      if (
        value.event_name === "http.request.completed" &&
        (!value.request_id || !value.http_method || !value.http_route || !value.http_status)
      )
        throw new Error("Invalid log record");
      if (value.event_name === LIFECYCLE_EVENT) {
        // OBS-REC-005 / OBS-REC-006: the action is required and fixes level, result and failure_class.
        const row = value.review_lifecycle_action
          ? REVIEW_LIFECYCLE_TABLE[value.review_lifecycle_action]
          : undefined;
        if (
          !row ||
          value.level !== row.level ||
          value.result !== row.result ||
          value.failure_class !== row.failure_class ||
          value.target_type !== "CONSISTENCY_REVIEW" ||
          !value.consistency_review_ref ||
          value.target_ref !== value.consistency_review_ref
        )
          throw new Error("Invalid log record");
      } else if (value.review_lifecycle_action !== undefined) throw new Error("Invalid log record");
      if (value.event_name === PURCHASE_STARTED_EVENT) {
        // OBS-PAY-007 / OBS-PAY-009: fixed level, result and failure_class, an ORDER target, the cause key, the
        // request's IDs, no retry, and no key outside the table.
        if (
          !value.purchase_start_outcome ||
          value.level !== "INFO" ||
          value.result !== "SUCCESS" ||
          value.failure_class !== "SUCCESS" ||
          value.target_type !== "ORDER" ||
          // OBS-PAY-007: the Order Public Reference and the Business Profile Public Reference (§19.1, §20), never an
          // internal ID or another safe string.
          !value.target_ref ||
          !canonicalUuid.test(value.target_ref) ||
          !value.business_cause_ref ||
          !canonicalUuid.test(value.business_cause_ref) ||
          !value.request_id ||
          !value.operation_id ||
          !PURCHASE_START_OPERATIONS.has(value.operation_id) ||
          !value.operation_execution_id ||
          !value.actor_type ||
          !PURCHASE_START_ACTORS.has(value.actor_type) ||
          !value.actor_ref ||
          !canonicalUuid.test(value.actor_ref) ||
          value.is_retry ||
          Object.keys(value).some((key) => !PURCHASE_STARTED_KEYS.has(key))
        )
          throw new Error("Invalid log record");
      } else if (value.purchase_start_outcome !== undefined) throw new Error("Invalid log record");
      const internalKey =
        value.operation_id !== null &&
        value.operation_id !== undefined &&
        FAIL_CLOSED_INTERNAL_KEYS.has(value.operation_id);
      if (value.event_name === FAIL_CLOSED_EVENT) {
        // OBS-SEC-010 / OBS-SEC-011: both fields are always present (no fail-closed event without its control and key).
        if (!value.control_category || !value.operation_id) throw new Error("Invalid log record");
        // OBS-SEC-011: a registered Operation ID (SPEC-110 / SPEC-120) or a section 9.1 internal key, never unknown or empty.
        if (
          value.operation_id &&
          !internalKey &&
          !OPERATION_CLASS_ASSIGNMENT.has(value.operation_id) &&
          !NON_HTTP_OPERATION_KEYS.has(value.operation_id)
        )
          throw new Error("Invalid log record");
        // OBS-SEC-011 3 / OBS-SEC-013 2, 4: the key fixes the control (and, for readiness, the item's error_code).
        if (value.operation_id === "READINESS.SECURITY_CONFIGURATION" && value.actor_ref !== null)
          throw new Error("Invalid log record");
        if (
          value.operation_id === "STARTUP.SECURITY_CONFIGURATION" &&
          value.control_category !== "security_configuration"
        )
          throw new Error("Invalid log record");
        if (
          value.operation_id === "READINESS.SECURITY_CONFIGURATION" &&
          ((value.control_category !== "security_configuration" &&
            value.control_category !== "rate_limit") ||
            !readinessCode.test(value.error_code ?? ""))
        )
          throw new Error("Invalid log record");
      } else if (value.control_category !== undefined || internalKey)
        throw new Error("Invalid log record");
      // OBS-WHK-005: only the records of a verified Stripe Webhook request and the Webhook's own refusals after the signature verified.
      if (
        value.signature_secret_slot !== undefined &&
        value.event_name !== "webhook.stripe.received" &&
        !(
          value.event_name === FAIL_CLOSED_EVENT &&
          value.control_category === "webhook_signature" &&
          (value.error_code === "WEBHOOK_EVENT_INVALID" ||
            value.error_code === "STRIPE_MODE_MISMATCH")
        )
      )
        throw new Error("Invalid log record");
      if (value.event_name === READINESS_EVENT) {
        // OBS-SEC-013 3: no operation (none of the section 9.1 keys, no execution id), ERROR / FAILED, an item code.
        if (
          value.operation_id ||
          value.operation_execution_id ||
          value.level !== "ERROR" ||
          value.result !== "FAILED" ||
          value.actor_ref !== null ||
          !(
            value.error_code === "UNEXPECTED_INTERNAL_ERROR" ||
            readinessCode.test(value.error_code ?? "")
          )
        )
          throw new Error("Invalid log record");
      }
      if (value.event_name === WORKER_HOST_EVENT) {
        // OBS-REC-010: ERROR / FAILED; only JOB_FAILED has an operation, a non-HTTP section 9.1 key plus its execution id.
        const jobFailed = value.error_code === "JOB_FAILED";
        if (
          value.level !== "ERROR" ||
          value.result !== "FAILED" ||
          !(WORKER_HOST_ERROR_CODES as readonly (string | null | undefined)[]).includes(
            value.error_code,
          ) ||
          value.actor_ref !== null ||
          (jobFailed
            ? !value.operation_id ||
              !NON_HTTP_OPERATION_KEYS.has(value.operation_id) ||
              !value.operation_execution_id
            : value.operation_id || value.operation_execution_id)
        )
          throw new Error("Invalid log record");
      }
      if (value.event_name === STARTUP_EVENT) {
        // OBS-REC-011 1, 2: ERROR / FAILED, no operation or request, a STARTUP_* step (or the unexpected code), actor_ref null.
        if (
          value.level !== "ERROR" ||
          value.result !== "FAILED" ||
          value.is_retry !== false ||
          value.failure_class !== null ||
          value.operation_id !== null ||
          value.operation_execution_id !== null ||
          value.request_id !== null ||
          value.actor_ref !== null ||
          !(
            value.error_code === "UNEXPECTED_INTERNAL_ERROR" ||
            startupCodes.has(value.error_code ?? "")
          )
        )
          throw new Error("Invalid log record");
      }
      if (value.operation_id && !value.operation_execution_id && !internalKey)
        throw new Error("Invalid log record");
      // The three internal keys are not an operation execution (plan Q4): an execution id beside them would tie the
      // event to an execution that does not exist.
      if (internalKey && value.operation_execution_id) throw new Error("Invalid log record");
      if (value.is_retry && !value.attempt_number) throw new Error("Invalid log record");
      const record = Object.assign(
        { timestamp: new Date().toISOString(), schema_version: 1 },
        base,
        value,
      );
      try {
        const result = sink(JSON.stringify(record));
        if (result) void Promise.resolve(result).catch(() => {});
      } catch {
        /* Logging is not business authority. */
      }
    },
  });
}

// SPEC-160 §36.3 / §42 (`r39x_audit_write_failures_total`). The labels are bounded sets given in code (OBS-MET-001): no
// request id, Profile or other §40 label is accepted.
export const AUDIT_WRITE_FAILURE_REASONS = ["temporary_failure", "unexpected_error"] as const;
export type AuditWriteFailureReason = (typeof AUDIT_WRITE_FAILURE_REASONS)[number];
export interface AuditWriteFailureMetricsSnapshot {
  readonly failures: readonly {
    readonly environment: string;
    readonly operation: string;
    readonly reason_category: AuditWriteFailureReason;
    readonly value: number;
  }[];
}
export interface AuditWriteFailureMetrics {
  /** `r39x_audit_write_failures_total{environment,operation,reason_category}` */
  failure(operation: string, reason: AuditWriteFailureReason): void;
  /** Only the series that were counted (OBS-MET-002: nothing is published as 0 for an unknown value). */
  snapshot(): AuditWriteFailureMetricsSnapshot;
}

/** In-process registry; labels outside the bounded sets are refused (OBS-MET-001). */
export function createAuditWriteFailureMetrics(options: {
  readonly environment: "production" | "staging" | "development" | "test";
  readonly operations: readonly string[];
}): AuditWriteFailureMetrics {
  const operations = new Set(options.operations);
  const failures = new Map<string, number>();
  return Object.freeze({
    failure(operation: string, reason: AuditWriteFailureReason) {
      if (!operations.has(operation) || !AUDIT_WRITE_FAILURE_REASONS.includes(reason))
        throw new Error("Invalid metric label");
      const key = `${operation}\0${reason}`;
      failures.set(key, (failures.get(key) ?? 0) + 1);
    },
    snapshot(): AuditWriteFailureMetricsSnapshot {
      return {
        failures: [...failures].map(([key, value]) => {
          const [operation = "", reason = "unexpected_error"] = key.split("\0");
          return {
            environment: options.environment,
            operation,
            reason_category: reason as AuditWriteFailureReason,
            value,
          };
        }),
      };
    },
  });
}

// SPEC-160 §24.1 / §42 / §47 (OBS-SEC-007..009, OBS-ALT-041..043): rate limit metrics and the alert
// rules. Nothing here accepts a counter key, IP, Subject, Email, QR digest or resource reference:
// the only inputs are the bounded Class ID registry values and the three result enums.

export const RATE_LIMIT_DECISION_RESULTS = ["allowed", "rejected", "store_unavailable"] as const;
export const RATE_LIMIT_STORE_RESULTS = ["ok", "timeout", "error"] as const;
export type RateLimitDecisionResult = (typeof RATE_LIMIT_DECISION_RESULTS)[number];
export type RateLimitStoreResult = (typeof RATE_LIMIT_STORE_RESULTS)[number];

/**
 * `r39x_rate_limit_store_duration_seconds` buckets. SPEC-160 §41 defines none for this metric
 * (reported as a gap); the choice keeps every bucket within the 250 ms store deadline.
 */
export const RATE_LIMIT_STORE_BUCKETS = Object.freeze([
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25,
]);

export interface RateLimitMetricsSnapshot {
  readonly decisions: readonly {
    readonly environment: string;
    readonly class_id: string;
    readonly result: RateLimitDecisionResult;
    readonly value: number;
  }[];
  readonly storeDuration: readonly {
    readonly environment: string;
    readonly result: RateLimitStoreResult;
    readonly count: number;
    readonly sum: number;
    readonly buckets: readonly { readonly le: number; readonly count: number }[];
  }[];
  /**
   * `r39x_rate_limit_store_ready`: one series per live API process (`instance`), absent until the
   * first probe result (OBS-MET-002: an unknown value is never published as 0). The value is computed
   * at export and is 0 once the last successful probe is older than 90 seconds.
   */
  readonly storeReady: readonly {
    readonly environment: string;
    readonly instance: string;
    readonly value: 0 | 1;
  }[];
}
export interface RateLimitMetrics {
  /** `r39x_rate_limit_decisions_total{environment,class_id,result}` */
  decision(classId: string, result: RateLimitDecisionResult): void;
  /** `r39x_rate_limit_store_duration_seconds{environment,result}` */
  storeOperation(result: RateLimitStoreResult, seconds: number): void;
  /** `r39x_rate_limit_store_ready{environment,instance}` Gauge 0/1: the independent store probe (INF-HLT-004 / 005). */
  storeReady(ready: boolean): void;
  snapshot(): RateLimitMetricsSnapshot;
}

/** SPEC-180 INF-HLT-005: a store probe that last succeeded longer ago than this exports 0. */
export const RATE_LIMIT_STORE_READY_STALE_MS = 90_000;

/**
 * `OBS-ALT-042`: fires when any one instance exports 0, and when no instance exports a sample at
 * all (a missing sample from every instance is a failure too). `series` are the samples of the
 * instances alive in the last 90 seconds.
 */
export function evaluateStoreReadyAlert(series: readonly { readonly value: 0 | 1 }[]): boolean {
  return series.length === 0 || series.some((entry) => entry.value === 0);
}

/** In-process registry; labels outside the bounded sets are refused (OBS-MET-001). */
export function createRateLimitMetrics(options: {
  readonly environment: "production" | "staging" | "development" | "test";
  readonly classIds: readonly string[];
  /** Low-cardinality process id (8 hex characters). Generated at start when absent. */
  readonly instance?: string;
  /** Test seam: monotonic milliseconds (default `performance.now()`). */
  readonly now?: () => number;
}): RateLimitMetrics {
  const classes = new Set(options.classIds);
  const decisions = new Map<string, number>();
  const instance = options.instance ?? randomBytes(4).toString("hex");
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(instance)) throw new Error("Invalid metric label");
  const now = options.now ?? (() => performance.now());
  let ready: 0 | 1 | undefined;
  let lastSuccessAt: number | undefined;
  const durations = new Map<RateLimitStoreResult, { count: number; sum: number; counts: number[] }>(
    RATE_LIMIT_STORE_RESULTS.map((result) => [
      result,
      { count: 0, sum: 0, counts: RATE_LIMIT_STORE_BUCKETS.map(() => 0) },
    ]),
  );
  return Object.freeze({
    decision(classId: string, result: RateLimitDecisionResult) {
      if (!classes.has(classId) || !RATE_LIMIT_DECISION_RESULTS.includes(result))
        throw new Error("Invalid metric label");
      const key = `${classId}\0${result}`;
      decisions.set(key, (decisions.get(key) ?? 0) + 1);
    },
    storeOperation(result: RateLimitStoreResult, seconds: number) {
      const series = durations.get(result);
      if (!series || !Number.isFinite(seconds) || seconds < 0)
        throw new Error("Invalid metric label");
      series.count += 1;
      series.sum += seconds;
      RATE_LIMIT_STORE_BUCKETS.forEach((bound, index) => {
        if (seconds <= bound) series.counts[index] = (series.counts[index] ?? 0) + 1;
      });
    },
    storeReady(value: boolean) {
      ready = value ? 1 : 0;
      if (value) lastSuccessAt = now();
    },
    snapshot(): RateLimitMetricsSnapshot {
      return {
        decisions: [...decisions].map(([key, value]) => {
          const [class_id = "", result = "allowed"] = key.split("\0");
          return {
            environment: options.environment,
            class_id,
            result: result as RateLimitDecisionResult,
            value,
          };
        }),
        storeDuration: [...durations].map(([result, series]) => ({
          environment: options.environment,
          result,
          count: series.count,
          sum: series.sum,
          buckets: RATE_LIMIT_STORE_BUCKETS.map((le, index) => ({
            le,
            count: series.counts[index] ?? 0,
          })),
        })),
        storeReady:
          ready === undefined
            ? []
            : [
                {
                  environment: options.environment,
                  instance,
                  // Export-time staleness: a stopped probe is 0 although its last result was 1.
                  value:
                    ready === 1 &&
                    lastSuccessAt !== undefined &&
                    now() - lastSuccessAt <= RATE_LIMIT_STORE_READY_STALE_MS
                      ? 1
                      : 0,
                },
              ],
      };
    },
  });
}

/**
 * `OBS-ALT-041` Rate-limit store unavailable: `store_unavailable` decisions >= 1 in 1 minute with no
 * minimum request count (OBS-ALT-043), HIGH Security. The first `store_unavailable` opens the
 * alert; later ones are deduplicated (§46.1), never one notification per request.
 */
export const RATE_LIMIT_STORE_UNAVAILABLE_ALERT = Object.freeze({
  ruleId: "OBS-ALT-041",
  threshold: 1,
  windowMs: 60_000,
  severity: "HIGH",
  category: "Security",
  /** SPEC-160 §46.1: HIGH repeats at most every 4 hours while unresolved. */
  repeatMs: 4 * 60 * 60 * 1000,
});

/**
 * `OBS-ALT-042` Rate-limit store readiness failure: `r39x_rate_limit_store_ready` = 0 on 2
 * consecutive 1-minute evaluations, CRITICAL Security. Independent of request volume.
 */
export const RATE_LIMIT_STORE_READINESS_ALERT = Object.freeze({
  ruleId: "OBS-ALT-042",
  consecutiveEvaluations: 2,
  evaluationMs: 60_000,
  windowMs: 60_000,
  severity: "CRITICAL",
  category: "Security",
  /** SPEC-160 §46.1: CRITICAL repeats at most every 60 minutes while unresolved. */
  repeatMs: 60 * 60 * 1000,
});

export interface AlertState {
  readonly open: boolean;
  readonly lastNotifiedMs: number | undefined;
  /** Start of the continuous period in which the condition has been false. */
  readonly clearSinceMs: number | undefined;
  /** Consecutive evaluations in which the raw signal was bad (rules with a consecutive condition). */
  readonly streak: number;
}
export const ALERT_INITIAL_STATE: AlertState = Object.freeze({
  open: false,
  lastNotifiedMs: undefined,
  clearSinceMs: undefined,
  streak: 0,
});
export interface AlertEvaluation {
  readonly firing: boolean;
  readonly notification: "open" | "repeat" | "resolve" | null;
  /** `environment + alert_rule_id` (no bounded dimension for these rules). */
  readonly dedupeKey: string;
  readonly state: AlertState;
}

/** SPEC-160 §46.1 dedupe / cooldown shared by the rate limit rules. */
function advanceAlert(
  rule: { readonly windowMs: number; readonly repeatMs: number },
  dedupeKey: string,
  firing: boolean,
  nowMs: number,
  state: AlertState,
  streak: number,
): AlertEvaluation {
  if (firing) {
    if (!state.open)
      return {
        firing,
        notification: "open",
        dedupeKey,
        state: { open: true, lastNotifiedMs: nowMs, clearSinceMs: undefined, streak },
      };
    const due = (state.lastNotifiedMs ?? 0) + rule.repeatMs <= nowMs;
    return {
      firing,
      notification: due ? "repeat" : null,
      dedupeKey,
      state: {
        open: true,
        lastNotifiedMs: due ? nowMs : state.lastNotifiedMs,
        clearSinceMs: undefined,
        streak,
      },
    };
  }
  if (!state.open) return { firing, notification: null, dedupeKey, state: { ...state, streak } };
  const clearSince = state.clearSinceMs ?? nowMs;
  if (nowMs - clearSince >= rule.windowMs)
    return { firing, notification: "resolve", dedupeKey, state: ALERT_INITIAL_STATE };
  return {
    firing,
    notification: null,
    dedupeKey,
    state: { ...state, clearSinceMs: clearSince, streak },
  };
}

/**
 * Evaluates OBS-ALT-041 at `nowMs` over `storeUnavailableAtMs` (timestamps of store_unavailable
 * decisions). One decision in the last minute fires; one notification opens the alert (never one
 * per request); resolve needs one full window without the condition (§46.1). Pure: the caller keeps
 * `state`.
 */
export function evaluateRateLimitStoreUnavailableAlert(input: {
  readonly environment: string;
  readonly storeUnavailableAtMs: readonly number[];
  readonly nowMs: number;
  readonly state?: AlertState;
}): AlertEvaluation {
  const rule = RATE_LIMIT_STORE_UNAVAILABLE_ALERT;
  const inWindow = input.storeUnavailableAtMs.filter(
    (at) => at > input.nowMs - rule.windowMs && at <= input.nowMs,
  ).length;
  return advanceAlert(
    rule,
    `${input.environment}:${rule.ruleId}`,
    inWindow >= rule.threshold,
    input.nowMs,
    input.state ?? ALERT_INITIAL_STATE,
    0,
  );
}

/**
 * Evaluates OBS-ALT-042; call it once per 1-minute evaluation with the latest
 * aggregated `r39x_rate_limit_store_ready` value (`undefined` = every instance has no fresh sample).
 * OBS-ALT-042 explicitly treats all-missing as a failed evaluation; this does not fabricate a gauge
 * sample (OBS-MET-002). Two consecutive failures fire. Pure: the caller keeps `state`.
 */
export function evaluateRateLimitStoreReadinessAlert(input: {
  readonly environment: string;
  readonly ready: 0 | 1 | undefined;
  readonly nowMs: number;
  readonly state?: AlertState;
}): AlertEvaluation {
  const rule = RATE_LIMIT_STORE_READINESS_ALERT;
  const state = input.state ?? ALERT_INITIAL_STATE;
  const dedupeKey = `${input.environment}:${rule.ruleId}`;
  const streak = input.ready === 1 ? 0 : state.streak + 1;
  return advanceAlert(
    rule,
    dedupeKey,
    streak >= rule.consecutiveEvaluations,
    input.nowMs,
    state,
    streak,
  );
}

/**
 * Why a readiness evaluation failed. `security_configuration` is the OBS-ALT-014 population
 * (security config / Secret / key invalid); `rate_limit_store_unreachable` is a runtime
 * reachability failure of the store, which `OBS-ALT-041` / `OBS-ALT-042` cover and which
 * OBS-ALT-014 must not be read as (OBS-ALT-043).
 */
export type ReadinessFailureReason =
  | "security_configuration"
  | "rate_limit_store_unreachable"
  | "other";

/** `OBS-ALT-014` Security configuration invalid: Production not Ready due to required security config / Secret / key failure, 1 readiness evaluation, CRITICAL. */
export const SECURITY_CONFIGURATION_ALERT = Object.freeze({
  ruleId: "OBS-ALT-014",
  windowMs: 60_000,
  severity: "CRITICAL",
  category: "Security",
  repeatMs: 60 * 60 * 1000,
});

export function evaluateSecurityConfigurationAlert(input: {
  readonly environment: string;
  readonly failureReasons: readonly ReadinessFailureReason[];
  readonly nowMs: number;
  readonly state?: AlertState;
}): AlertEvaluation {
  const rule = SECURITY_CONFIGURATION_ALERT;
  return advanceAlert(
    rule,
    `${input.environment}:${rule.ruleId}`,
    input.environment === "production" && input.failureReasons.includes("security_configuration"),
    input.nowMs,
    input.state ?? ALERT_INITIAL_STATE,
    0,
  );
}

// SPEC-160 §8, §9, §15 (OBS-GEN-002): the request / operation correlation that database log events take (Issue #127).
export {
  currentLogCorrelation,
  type LogCorrelation,
  type LogCorrelationProvider,
  withLogCorrelation,
} from "./log-correlation.ts";
