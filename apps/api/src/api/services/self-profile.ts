// SPEC-110 §25 API-AUTH-002 / API-AUTH-003 / API-AUTH-004 application service. No hono, ApiFailure, routes or
// middleware here (DEV-DEP-001): the route maps these results to HTTP.
import { normalizeDisplayName } from "@off-r39x/domain";

export type ProfileRecord = { publicRef: string; displayName: string | null; updatedAt: string };

/** Port. Structurally satisfied by the @off-r39x/db adapter; this layer does not import db. */
export interface CurrentProfileStore {
  readCurrentBusinessProfile(
    authSubject: string,
  ): Promise<
    | { status: "found"; profile: ProfileRecord }
    | { status: "not_found" }
    | { status: "unavailable" }
  >;
  updateCurrentBusinessProfile(
    authSubject: string,
    displayName: string | null,
  ): Promise<
    | { status: "updated"; profile: ProfileRecord }
    | { status: "not_found" }
    | { status: "commit_unknown" }
    | { status: "unavailable" }
  >;
  provisionCurrentBusinessProfile(authSubject: string): Promise<
    | { status: "created"; profile: ProfileRecord }
    | { status: "existing"; profile: ProfileRecord }
    | {
        status: "review_required";
        review: {
          status: "opened" | "existing";
          caseRef: string;
          resolved: boolean;
          epoch: number;
        };
      }
    | { status: "commit_unknown" }
    | { status: "unavailable" }
  >;
}

export type ReadCurrentProfileResult =
  | { kind: "ok"; profile: ProfileRecord }
  | { kind: "profile_missing" }
  | { kind: "database_unavailable" };

export type UpdateCurrentProfileResult =
  | { kind: "ok"; profile: ProfileRecord }
  | { kind: "invalid_display_name" }
  | { kind: "profile_missing" }
  | { kind: "database_unavailable" }
  | { kind: "commit_unknown" };

/** `subject` is the verified Auth Subject of the Principal; nothing else selects the row. */
export async function readCurrentProfile(
  store: CurrentProfileStore,
  subject: string,
): Promise<ReadCurrentProfileResult> {
  const result = await store.readCurrentBusinessProfile(subject);
  if (result.status === "found") return { kind: "ok", profile: result.profile };
  return result.status === "not_found"
    ? { kind: "profile_missing" }
    : { kind: "database_unavailable" };
}

/** SPEC-160 OBS-REC-005: the action decided from what the committed transaction reported (RESOLVE is not produced here). */
export type ReviewLifecycleAction = "OPEN" | "RECURRENCE" | "DEDUPE";
const AUTH_PROFILE_REASON = "AUTH_PROFILE_RELATION_INCONSISTENT";

export type ProvisionCurrentProfileResult =
  | { kind: "created" | "existing"; profile: ProfileRecord }
  // The Case is committed (REL-AUTH-009). The Case reference and the reason are for the log of the route only and
  // never reach the response (SPEC-110 §49); epoch and resolved stay below this layer (OBS-REC-005, OBS-REC-008).
  | {
      kind: "consistency_review_required";
      review: { action: ReviewLifecycleAction; caseRef: string; reasonCode: string };
    }
  | { kind: "commit_unknown" }
  | { kind: "database_unavailable" };

/** API-AUTH-003. `subject` is the verified Auth Subject; the Domain key is `auth_subject` alone. */
export async function provisionCurrentProfile(
  store: CurrentProfileStore,
  subject: string,
): Promise<ProvisionCurrentProfileResult> {
  const result = await store.provisionCurrentBusinessProfile(subject);
  if (result.status === "created" || result.status === "existing")
    return { kind: result.status, profile: result.profile };
  if (result.status === "review_required") {
    // OBS-REC-005: existing -> DEDUPE; opened with epoch 1 -> OPEN; opened with epoch >= 2 -> RECURRENCE.
    const { status, caseRef, epoch } = result.review;
    const action: ReviewLifecycleAction =
      status === "existing" ? "DEDUPE" : epoch >= 2 ? "RECURRENCE" : "OPEN";
    return {
      kind: "consistency_review_required",
      review: { action, caseRef, reasonCode: AUTH_PROFILE_REASON },
    };
  }
  if (result.status === "commit_unknown") return { kind: "commit_unknown" };
  if (result.status === "unavailable") return { kind: "database_unavailable" };
  // An unknown status is a wiring defect, not a temporary database failure.
  throw new Error("Unknown profile provision status");
}

export async function updateCurrentProfile(
  store: CurrentProfileStore,
  subject: string,
  request: { display_name: string | null },
): Promise<UpdateCurrentProfileResult> {
  // SPEC-030 §9.2 precondition runs before any database work.
  const normalized = normalizeDisplayName(request.display_name);
  if (!normalized.ok) return { kind: "invalid_display_name" };
  const result = await store.updateCurrentBusinessProfile(subject, normalized.value);
  if (result.status === "updated") return { kind: "ok", profile: result.profile };
  if (result.status === "not_found") return { kind: "profile_missing" };
  return result.status === "commit_unknown"
    ? { kind: "commit_unknown" }
    : { kind: "database_unavailable" };
}
