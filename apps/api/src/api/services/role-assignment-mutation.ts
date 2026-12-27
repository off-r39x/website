// SPEC-110 §48 API-ADM-ROL-002 / API-ADM-ROL-003 application service: the Administrator's grant and deactivation of a Role
// Assignment. No hono, ApiFailure, routes or middleware here (DEV-DEP-001): the route maps the result to HTTP. The store is a
// structural port (this layer does not import db). Who may call is decided before this function (the guard); the self check, the
// Actor's re-evaluation, the existing result and the last Administrator are decided by the store's one transaction (SPEC-110 §48
// "判定の順序"). A refusal of the Actor is audited here, after that transaction ended, in the store's own short transaction
// (SPEC-160 §36.3): whether that succeeded changes nothing about the answer, only a flag the route turns into a log event.

import type { ServiceResult } from "./result.ts";
import type { RoleAssignmentListRecord } from "./role-assignment-list.ts";
import { roleAssignmentSummaryOf } from "./role-assignment-list.ts";

export type RoleName = "STAFF" | "ADMINISTRATOR";
export type RoleOperationId = "API-ADM-ROL-001" | "API-ADM-ROL-002" | "API-ADM-ROL-003";
export type RoleDenialReasonCode =
  | "AUTHORIZATION_DENIED"
  | "LAST_ADMINISTRATOR_PROTECTION"
  | "CAPABILITY_DENIED";

/** The digests of the request (never the raw key). */
export type RoleMutationClaim = {
  readonly principalProfileRef: string;
  readonly operationId: string;
  readonly keyDigest: Uint8Array;
  readonly requestDigest: Uint8Array;
};
export type RoleMutationAudit = { requestId: string; operationExecutionId: string };

export type RoleGrantStoreInput = {
  claim: RoleMutationClaim;
  actorProfileRef: string;
  targetProfileRef: string;
  role: RoleName;
  audit: RoleMutationAudit;
};
export type RoleDeactivateStoreInput = {
  claim: RoleMutationClaim;
  actorProfileRef: string;
  roleAssignmentRef: string;
  targetProfileRef: string;
  role: RoleName;
  audit: RoleMutationAudit;
};
export type RoleDenialStoreInput = {
  operationId: RoleOperationId;
  requestId: string;
  operationExecutionId: string;
  actorType: "ADMINISTRATOR" | "STAFF" | "AUTHENTICATED_USER";
  actorProfileRef: string;
  effectiveRole: "ADMINISTRATOR" | null;
  reasonCode: RoleDenialReasonCode;
  targetRef: string | null;
  summary: { role: RoleName; targetProfileRef: string } | null;
};

/** Port. Structurally satisfied by the @off-r39x/db Role Assignment repository. */
export interface RoleAssignmentMutationStore {
  grant(input: RoleGrantStoreInput): Promise<
    | { status: "created" | "existing" | "replay"; assignment: RoleAssignmentListRecord }
    | {
        status:
          | "reused"
          | "not_found"
          | "self"
          | "actor_revoked"
          | "commit_unknown"
          | "unavailable";
      }
  >;
  deactivate(input: RoleDeactivateStoreInput): Promise<
    | { status: "revoked" | "already_revoked" | "replay"; assignment: RoleAssignmentListRecord }
    | {
        status:
          | "reused"
          | "self"
          | "actor_revoked"
          | "last_administrator"
          | "commit_unknown"
          | "unavailable";
      }
  >;
  findForDeactivation(
    roleAssignmentRef: string,
  ): Promise<
    | { kind: "found"; roleAssignmentRef: string; targetProfileRef: string; role: RoleName }
    | { kind: "not_found" }
    | { kind: "unavailable" }
  >;
  recordDenial(
    input: RoleDenialStoreInput,
  ): Promise<{ status: "written" } | { status: "failed"; failure: "temporary" | "unexpected" }>;
}

/** The Role Assignment summary of the answer (unvalidated: the route checks it against the schema, DEV-API-003). */
export type RoleMutationSummary = { summary: Record<string, unknown> };

/**
 * What a mutation answers: a `ServiceResult` (a success with the summary, a refusal that is not the Actor's, a temporary failure,
 * an unknown outcome) or a `denied` refusal of the Actor: 403 AUTHORIZATION_DENIED, or 409 STATE_CONFLICT for the last
 * Administrator. `denialFailure` is null when the denial Audit Event was written, else the class of the failure (the answer is unchanged).
 */
export type RoleMutationResult =
  | ServiceResult<RoleMutationSummary>
  | {
      kind: "denied";
      code: "AUTHORIZATION_DENIED" | "STATE_CONFLICT";
      reasonCode: "AUTHORIZATION_DENIED" | "LAST_ADMINISTRATOR_PROTECTION";
      denialFailure: DenialFailure;
    };

type Actor = { profileRef: string; requestId: string; operationExecutionId: string };

/** Null when the denial Audit Event was written, else why not (SPEC-160 section 15: a temporary failure is classified). */
export type DenialFailure = null | "temporary" | "unexpected";

/** Never throws: a failure of the denial Audit Event is its class; an exception is `unexpected`. */
export async function recordRoleDenial(
  store: Pick<RoleAssignmentMutationStore, "recordDenial">,
  input: RoleDenialStoreInput,
): Promise<DenialFailure> {
  try {
    const result = await store.recordDenial(input);
    return result.status === "written" ? null : result.failure;
  } catch {
    return "unexpected";
  }
}

async function denied(
  store: RoleAssignmentMutationStore,
  input: RoleDenialStoreInput,
): Promise<RoleMutationResult> {
  return {
    kind: "denied",
    code:
      input.reasonCode === "LAST_ADMINISTRATOR_PROTECTION"
        ? "STATE_CONFLICT"
        : "AUTHORIZATION_DENIED",
    reasonCode:
      input.reasonCode === "LAST_ADMINISTRATOR_PROTECTION"
        ? input.reasonCode
        : "AUTHORIZATION_DENIED",
    denialFailure: await recordRoleDenial(store, input),
  };
}

/** API-ADM-ROL-002. */
export async function grantRoleAssignment(
  store: RoleAssignmentMutationStore,
  input: {
    claim: RoleMutationClaim;
    actor: Actor;
    targetProfileRef: string;
    role: RoleName;
  },
): Promise<RoleMutationResult> {
  const audit = {
    requestId: input.actor.requestId,
    operationExecutionId: input.actor.operationExecutionId,
  };
  const result = await store.grant({
    claim: input.claim,
    actorProfileRef: input.actor.profileRef,
    targetProfileRef: input.targetProfileRef,
    role: input.role,
    audit,
  });
  switch (result.status) {
    case "created":
      return {
        kind: "success",
        status: 201,
        data: { summary: roleAssignmentSummaryOf(result.assignment) },
      };
    case "existing":
    case "replay":
      return {
        kind: "success",
        status: 200,
        data: { summary: roleAssignmentSummaryOf(result.assignment) },
      };
    case "reused":
      return { kind: "rejected", code: "IDEMPOTENCY_KEY_REUSED" };
    case "not_found":
      return { kind: "rejected", code: "RESOURCE_NOT_FOUND" };
    case "unavailable":
      return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
    case "commit_unknown":
      return { kind: "commit_unknown" };
    case "self":
    case "actor_revoked":
      return denied(store, {
        ...audit,
        operationId: "API-ADM-ROL-002",
        actorType: "ADMINISTRATOR",
        actorProfileRef: input.actor.profileRef,
        effectiveRole: "ADMINISTRATOR",
        reasonCode: "AUTHORIZATION_DENIED",
        targetRef: null,
        summary: { role: input.role, targetProfileRef: input.targetProfileRef },
      });
  }
}

/** API-ADM-ROL-003. `found` is what the route's lookup answered for the reference. */
export async function deactivateRoleAssignment(
  store: RoleAssignmentMutationStore,
  input: {
    claim: RoleMutationClaim;
    actor: Actor;
    found: { roleAssignmentRef: string; targetProfileRef: string; role: RoleName };
  },
): Promise<RoleMutationResult> {
  const audit = {
    requestId: input.actor.requestId,
    operationExecutionId: input.actor.operationExecutionId,
  };
  const result = await store.deactivate({
    claim: input.claim,
    actorProfileRef: input.actor.profileRef,
    roleAssignmentRef: input.found.roleAssignmentRef,
    targetProfileRef: input.found.targetProfileRef,
    role: input.found.role,
    audit,
  });
  switch (result.status) {
    case "revoked":
    case "already_revoked":
    case "replay":
      return {
        kind: "success",
        status: 200,
        data: { summary: roleAssignmentSummaryOf(result.assignment) },
      };
    case "reused":
      return { kind: "rejected", code: "IDEMPOTENCY_KEY_REUSED" };
    case "unavailable":
      return { kind: "temporary", code: "DATABASE_TEMPORARY_FAILURE" };
    case "commit_unknown":
      return { kind: "commit_unknown" };
    case "self":
    case "actor_revoked":
    case "last_administrator":
      return denied(store, {
        ...audit,
        operationId: "API-ADM-ROL-003",
        actorType: "ADMINISTRATOR",
        actorProfileRef: input.actor.profileRef,
        effectiveRole: "ADMINISTRATOR",
        reasonCode:
          result.status === "last_administrator"
            ? "LAST_ADMINISTRATOR_PROTECTION"
            : "AUTHORIZATION_DENIED",
        targetRef: input.found.roleAssignmentRef,
        summary: { role: input.found.role, targetProfileRef: input.found.targetProfileRef },
      });
  }
}
