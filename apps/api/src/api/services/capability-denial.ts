// SPEC-160 section 36.3, SPEC-110 section 46.1 item 10: the Audit of a Capability denial of the public content administration. The
// port is a type; the database repository satisfies it structurally. The service never throws: the caller answers the original
// refusal whatever the outcome and logs a failed Audit (SPEC-160 section 36.3).

export type CapabilityDenialActorType = "STAFF" | "AUTHENTICATED_USER";

export type CapabilityDenialStoreInput = {
  readonly operationId: string;
  readonly capability: string;
  readonly requestId: string;
  readonly operationExecutionId: string;
  readonly actorType: CapabilityDenialActorType;
  /** The Public Reference of the Principal's Business Profile. */
  readonly actorProfileRef: string;
  /** Widen when another Capability uses the store. */
  readonly targetType: "PUBLIC_CONTENT" | null;
  readonly targetRef: string | null;
};

export interface CapabilityDenialStore {
  recordCapabilityDenial(
    input: CapabilityDenialStoreInput,
  ): Promise<{ status: "written" } | { status: "failed"; failure: "temporary" | "unexpected" }>;
}

/** `null` when written, else the class of the failure. */
export type CapabilityDenialFailure = null | "temporary" | "unexpected";

/** STAFF when the Principal holds the STAFF Role, else AUTHENTICATED_USER (the rule of the Role Assignment denial). */
export function capabilityDenialActorTypeOf(roles: readonly string[]): CapabilityDenialActorType {
  return roles.includes("STAFF") ? "STAFF" : "AUTHENTICATED_USER";
}

/** Never throws: an exception of the store is `unexpected`. */
export async function auditCapabilityDenial(
  store: CapabilityDenialStore,
  input: CapabilityDenialStoreInput,
): Promise<CapabilityDenialFailure> {
  try {
    const result = await store.recordCapabilityDenial(input);
    return result.status === "written" ? null : result.failure;
  } catch {
    return "unexpected";
  }
}
