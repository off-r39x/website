// SPEC-160 section 36.3 / section 37, SPEC-110 section 46.1 item 10: the Audit Event of a Capability denial (a signed-in Actor who
// does not hold the Capability), written in its own short transaction (one INSERT) after the request was refused. No Role authorized
// anything (`effective_role` NULL) and no body, text, Email or Idempotency-Key can be in the row: the input has no such field and
// the change is NULL (OBS-AUD-006). A failure is a result, never a throw: the caller answers the original refusal and logs it.

import type { Pool } from "pg";
import { type AuditTargetType, insertAuditEvent } from "../audit-events.ts";
import { isDatabaseTemporaryFailure } from "../errors.ts";
import { transaction } from "../transaction.ts";

const QUERY = "capability_denials.audit";

export type CapabilityDenialInput = {
  /** An exact SPEC-110 Operation ID (the Audit writer checks the form). */
  readonly operationId: string;
  /** The Capability the Actor lacks, for example `public_content.manage`. */
  readonly capability: string;
  readonly requestId: string;
  readonly operationExecutionId: string;
  readonly actorType: "STAFF" | "AUTHENTICATED_USER";
  /** The Public Reference of the Principal's Business Profile. */
  readonly actorProfileRef: string;
  readonly targetType: AuditTargetType | null;
  readonly targetRef: string | null;
};

export type CapabilityDenialResult =
  | { status: "written" }
  | { status: "failed"; failure: "temporary" | "unexpected" };

export function createCapabilityDenialRepository(pool: Pool) {
  return {
    /**
     * `temporary` for a temporary database failure or a lost COMMIT answer (`commit_unknown`), else `unexpected` (the writer
     * refused the input, the database refused the INSERT).
     */
    async recordCapabilityDenial(input: CapabilityDenialInput): Promise<CapabilityDenialResult> {
      try {
        const done = await transaction(
          pool,
          (client) =>
            insertAuditEvent(client, {
              auditEventType: "PRIVILEGED_OPERATION_DENIED",
              actorType: input.actorType,
              actorRef: input.actorProfileRef,
              effectiveRole: null,
              capability: input.capability,
              operationId: input.operationId,
              operationExecutionId: input.operationExecutionId,
              requestId: input.requestId,
              targetType: input.targetType,
              targetRef: input.targetRef,
              preconditionResult: "FAILED",
              auditResult: "REJECTED",
              failureClass: "SECURITY_FAILURE",
              reasonCode: "CAPABILITY_DENIED",
              transportIdempotencyFp: null,
              change: null,
            }),
          { queryName: QUERY },
        );
        return done.status === "committed"
          ? { status: "written" }
          : { status: "failed", failure: "temporary" };
      } catch (error) {
        return {
          status: "failed",
          failure: isDatabaseTemporaryFailure(error) ? "temporary" : "unexpected",
        };
      }
    },
  };
}
