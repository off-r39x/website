// SPEC-110 section 29 API-CHK-001 step 3 and section 18.1 API-IDM-004 (PR-L1-3c): the replay record of a re-used Active Checkout.
// A request that re-uses a Checkout changes no business row, so it is a NOOP success whose record is written in its own minimal
// transaction, before the answer. The result refers to the Order's public reference only: never the Checkout URL or the Session
// ID (API-IDM-007, DB-IDM-001). Database work only; no Provider call is made here (DEV-DB-010). The Attempt and the Binding of
// the other steps are `createCheckoutAttemptRepository`'s.
import type { Pool } from "pg";
import type { TransportIdempotencyClaimInput } from "../idempotency-records.ts";
import {
  recordTransportIdempotencyWithoutBusinessUpdate,
  type TransportIdempotencyRecordWithoutUpdate,
} from "./idempotency.ts";

export function createCheckoutContinuationRepository(pool: Pool) {
  return {
    /**
     * Writes the record of `claim` for the Order, in one transaction. `recorded` and `replay` are both a success;
     * `reused` is the key of another request; `commit_unknown` and `unavailable` are a retryable database failure.
     */
    recordWithoutBusinessUpdate(
      claim: TransportIdempotencyClaimInput,
      orderRef: string,
    ): Promise<TransportIdempotencyRecordWithoutUpdate> {
      return recordTransportIdempotencyWithoutBusinessUpdate(pool, claim, {
        type: "ORDER",
        refs: [orderRef],
      });
    },
  };
}
