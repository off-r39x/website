import { describe, expect, it } from "vitest";
import {
  AUDIT_WRITE_FAILURE_REASONS,
  createAuditWriteFailureMetrics,
} from "../../packages/observability/src/index.ts";

// PR-L2-5-0 (TC-SPEC-160-36-3-002): the in-process registry of `r39x_audit_write_failures_total{environment,operation,
// reason_category}` (SPEC-160 §36.3, §40, §42, OBS-MET-001 / OBS-MET-002). Labels are bounded sets given in code; only a series
// that was counted is published. Written before createAuditWriteFailureMetrics exists. Synthetic data only.

const OPERATIONS = ["API-ADM-CNT-007", "API-ADM-ROL-002"];
const make = () => createAuditWriteFailureMetrics({ environment: "test", operations: OPERATIONS });

describe("TC-SPEC-160-36-3-002 r39x_audit_write_failures_total (SPEC-160 §36.3, §42, OBS-MET-001, OBS-MET-002)", () => {
  it("TC-SPEC-160-36-3-002 the reason_category values are exactly temporary_failure and unexpected_error", () => {
    expect([...AUDIT_WRITE_FAILURE_REASONS]).toEqual(["temporary_failure", "unexpected_error"]);
  });

  it("TC-SPEC-160-36-3-002 nothing is published before a failure; each failure adds 1 to the series of its environment, operation and reason_category, and the series are separate", () => {
    const metrics = make();
    expect(metrics.snapshot().failures).toEqual([]);
    metrics.failure("API-ADM-CNT-007", "temporary_failure");
    expect(metrics.snapshot().failures).toEqual([
      {
        environment: "test",
        operation: "API-ADM-CNT-007",
        reason_category: "temporary_failure",
        value: 1,
      },
    ]);
    metrics.failure("API-ADM-CNT-007", "temporary_failure");
    metrics.failure("API-ADM-CNT-007", "unexpected_error");
    metrics.failure("API-ADM-ROL-002", "temporary_failure");
    const failures = metrics.snapshot().failures;
    expect(failures).toHaveLength(3);
    expect(failures).toEqual(
      expect.arrayContaining([
        {
          environment: "test",
          operation: "API-ADM-CNT-007",
          reason_category: "temporary_failure",
          value: 2,
        },
        {
          environment: "test",
          operation: "API-ADM-CNT-007",
          reason_category: "unexpected_error",
          value: 1,
        },
        {
          environment: "test",
          operation: "API-ADM-ROL-002",
          reason_category: "temporary_failure",
          value: 1,
        },
      ]),
    );
    // Two registries do not share counters.
    expect(make().snapshot().failures).toEqual([]);
  });

  it("TC-SPEC-160-36-3-002 an operation or a reason outside the bounded sets is refused with the fixed message and counts nothing", () => {
    const metrics = make();
    for (const [operation, reason] of [
      ["API-ADM-ROL-003", "temporary_failure"],
      ["", "temporary_failure"],
      ["00000000-0000-4000-8000-0000000005c3", "unexpected_error"],
      ["API-ADM-CNT-007", "temporary"],
      ["API-ADM-CNT-007", ""],
    ] as const)
      expect(() => metrics.failure(operation, reason as never), `${operation} ${reason}`).toThrow(
        /^Invalid metric label$/,
      );
    expect(metrics.snapshot().failures).toEqual([]);
  });

  it("TC-SPEC-160-36-3-002 a published series has exactly the labels environment, operation and reason_category (no request id, Profile or other §40 label)", () => {
    const metrics = make();
    metrics.failure("API-ADM-CNT-007", "unexpected_error");
    expect(Object.keys(metrics.snapshot().failures[0] ?? {}).sort()).toEqual([
      "environment",
      "operation",
      "reason_category",
      "value",
    ]);
  });
});
