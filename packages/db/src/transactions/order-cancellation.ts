// SPEC-110 section 30 API-ORD-002 (plan PR-L1-2e-3): the database side of the owner's cancellation of an unpaid Order.
// Database work only: no Provider call is made here (DEV-DB-010). It gathers what the service decides from and
// forwards the writes of the existing primitives:
//   - `readCancellationContext`: the Order of the owner, its Checkout Attempts and its active Payment Binding, in ONE
//     autocommit statement (one snapshot, DEV-DB-008; the owner is in the same WHERE, DB-SEC-001). No lock, no write.
//     It is the material of a decision only; the release transaction reads the State and the Attempts again under its
//     locks (section 30 step 4). No Internal ID leaves this module.
//   - `readTransportRecord`: the replay record of the key, read without a lock (section 30 step 1).
//   - `recordWithoutBusinessUpdate`: the minimal transaction that writes the replay record of the Order before the
//     Provider operation (section 30 step 2) and for a CANCELED Order (a NOOP success, API-IDM-004).
//   - `releaseOrderResources`: the existing release transaction, unchanged.

import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import { isDatabaseTemporaryFailure, typeDirectQueryFailure } from "../errors.ts";
import type { TransportIdempotencyClaimInput } from "../idempotency-records.ts";
import { logDirectQueryFailure } from "../observability.ts";
import {
  readTransportIdempotency,
  recordTransportIdempotencyWithoutBusinessUpdate,
  type TransportIdempotencyRead,
  type TransportIdempotencyRecordWithoutUpdate,
} from "./idempotency.ts";
import {
  createOrderReleaseRepository,
  type ReleaseOrderResourcesInput,
  type ReleaseOrderResourcesResult,
} from "./order-release.ts";

export type OrderCancelAttemptResult = "PENDING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";

export type OrderCancelContext =
  | {
      kind: "found";
      order: {
        orderRef: string;
        purpose:
          | "ENTRY_TICKET_PURCHASE"
          | "GOODS_PURCHASE"
          | "ENTRY_GOODS_PURCHASE"
          | "KARAOKE_PURCHASE";
        state:
          | "PREPARED"
          | "AWAITING_PAYMENT"
          | "CONFIRMED"
          | "PAYMENT_FAILED"
          | "CANCELED"
          | "EXPIRED"
          | "REVIEW_REQUIRED";
        /** In `attempt_no` order. */
        attempts: { ref: string; creationResult: OrderCancelAttemptResult }[];
        /** The active Payment Binding: its Attempt's public reference and its Checkout Session ID; null when none. */
        activeBinding: { checkoutAttemptRef: string; checkoutSessionId: string } | null;
      };
    }
  | { kind: "not_found" }
  | { kind: "unavailable" };

export type OrderCancelContextInput = {
  /** The Public Reference of the verified Principal's Business Profile (lowercase UUID). */
  profileRef: string;
  /** The Public Reference of the Order (lowercase UUID). */
  orderRef: string;
};

const CONTEXT_QUERY = "orders.read_cancel_context";
const CONTEXT_STATEMENT = `
  SELECT o.public_ref::text AS order_ref, o.purpose, o.state,
    COALESCE((
      SELECT json_agg(json_build_object('ref', a.public_ref::text, 'creationResult', a.creation_result)
        ORDER BY a.attempt_no)
      FROM app.checkout_attempts a WHERE a.order_id = o.id), '[]'::json) AS attempts,
    (SELECT json_build_object('checkoutAttemptRef', a.public_ref::text,
        'checkoutSessionId', b.stripe_checkout_session_id)
      FROM app.payment_bindings b JOIN app.checkout_attempts a ON a.id = b.checkout_attempt_id
      WHERE b.order_id = o.id AND b.is_active LIMIT 1) AS active_binding
  FROM app.orders o JOIN app.business_profiles p ON p.id = o.customer_profile_id
  WHERE o.public_ref = $1::uuid AND p.public_ref = $2::uuid`;

type ContextRow = {
  order_ref: string;
  purpose: Extract<OrderCancelContext, { kind: "found" }>["order"]["purpose"];
  state: Extract<OrderCancelContext, { kind: "found" }>["order"]["state"];
  attempts: { ref: string; creationResult: OrderCancelAttemptResult }[];
  active_binding: { checkoutAttemptRef: string; checkoutSessionId: string } | null;
};

export function createOrderCancellationRepository(pool: Pool) {
  const release = createOrderReleaseRepository(pool);
  return {
    /** The Order of the owner only: another Profile's Order and a missing one are both `not_found` (AR-OWN-007). */
    async readCancellationContext(input: OrderCancelContextInput): Promise<OrderCancelContext> {
      const startedAt = performance.now();
      let row: ContextRow | undefined;
      try {
        const result = await pool.query<ContextRow>(CONTEXT_STATEMENT, [
          input.orderRef,
          input.profileRef,
        ]);
        row = result.rows[0];
      } catch (error) {
        const typed = typeDirectQueryFailure(error);
        logDirectQueryFailure(pool, typed, { queryName: CONTEXT_QUERY, startedAt });
        if (isDatabaseTemporaryFailure(typed)) return { kind: "unavailable" };
        throw error;
      }
      if (row === undefined) return { kind: "not_found" };
      return {
        kind: "found",
        order: {
          orderRef: row.order_ref,
          purpose: row.purpose,
          state: row.state,
          attempts: row.attempts,
          activeBinding: row.active_binding,
        },
      };
    },

    /** SPEC-110 section 30 step 1: the record of the key, with no lock and no write. */
    readTransportRecord(claim: TransportIdempotencyClaimInput): Promise<TransportIdempotencyRead> {
      return readTransportIdempotency(pool, claim);
    },

    /** SPEC-110 section 30 step 2 (and the NOOP success of a CANCELED Order): the result refers to the Order. */
    recordWithoutBusinessUpdate(
      claim: TransportIdempotencyClaimInput,
      orderRef: string,
    ): Promise<TransportIdempotencyRecordWithoutUpdate> {
      return recordTransportIdempotencyWithoutBusinessUpdate(pool, claim, {
        type: "ORDER",
        refs: [orderRef],
      });
    },

    /** The existing release transaction (section 30 steps 4 to 6), unchanged. */
    releaseOrderResources(input: ReleaseOrderResourcesInput): Promise<ReleaseOrderResourcesResult> {
      return release.releaseOrderResources(input);
    },
  };
}
