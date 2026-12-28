// Test double for the Capability denial store of the public content administration (PR-L2-5-0, SPEC-160 §36.3, SPEC-110 §46.1 の 10).
// Test only: a recording store that answers `written`, and the variants a failed Audit needs (`failed` temporary, `failed` unexpected,
// an exception). The port is declared here, not imported, because the production type does not exist before PR-L2-5-0 C4; the
// recorded input is what the guard hands the store, so a case can assert that no body, query or header value is in it.
// Synthetic data only; nothing here is reachable from production code.

export type CapabilityDenialActorTypeLike = "STAFF" | "AUTHENTICATED_USER";
export interface CapabilityDenialInputLike {
  operationId: string;
  capability: string;
  requestId: string;
  operationExecutionId: string;
  actorType: CapabilityDenialActorTypeLike;
  actorProfileRef: string;
  targetType: "PUBLIC_CONTENT" | null;
  targetRef: string | null;
}
export type CapabilityDenialResultLike =
  | { status: "written" }
  | { status: "failed"; failure: "temporary" | "unexpected" };

export type CapabilityDenialMode = "written" | "temporary" | "unexpected" | "throws";

export interface RecordingCapabilityDenialStore {
  /** Every call of `recordCapabilityDenial`, in order (copies). */
  readonly calls: CapabilityDenialInputLike[];
  recordCapabilityDenial(input: CapabilityDenialInputLike): Promise<CapabilityDenialResultLike>;
  /** Changes what the next calls answer. */
  setMode(mode: CapabilityDenialMode): void;
}

export function createRecordingCapabilityDenialStore(
  mode: CapabilityDenialMode = "written",
): RecordingCapabilityDenialStore {
  let current = mode;
  const calls: CapabilityDenialInputLike[] = [];
  return {
    calls,
    setMode(next) {
      current = next;
    },
    async recordCapabilityDenial(input) {
      calls.push({ ...input });
      switch (current) {
        case "written":
          return { status: "written" };
        case "temporary":
          return { status: "failed", failure: "temporary" };
        case "unexpected":
          return { status: "failed", failure: "unexpected" };
        case "throws":
          throw new Error("synthetic capability denial store failure");
      }
    },
  };
}
