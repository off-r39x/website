import type {
  CheckoutPaymentCloser,
  CheckoutPaymentClosureRequest,
  CheckoutPaymentClosureResult,
} from "@off-r39x/application";
import type { Client } from "pg";
import type { CallHook } from "../providers/stripe-closure-double.ts";
import { runtimeBackendsInTransaction } from "./order-cancel-fixtures.ts";
import type { ReleaseScope } from "./order-release-fixtures.ts";

// PR-L1-2e-4 test harness for API-ORD-002 with the Stripe closure on a real PostgreSQL 17 (SPEC-110 §30, SPEC-150 REL-PAY-016,
// REL-TMO-002, SPEC-100 DB-TXN-003, SPEC-170 TST-CON-001..003). These helpers add to tests/harness/db/order-cancel-fixtures.ts
// (which is not changed): what a Provider call of the Stripe double can see from another connection at the moment it arrives, the row
// versions (xmin) of everything a cancellation could write, and a decorator of the closure that runs a function between "the Provider
// confirmed the Session closed" and "the service releases" (a Webhook that expired the Order first, plan D-5). Nothing here is
// reachable from production code (production-no-tests). Synthetic rows only.

/** What a Stripe call saw from the administrator connection: one entry per call. */
export type StripeCallObservation = {
  readonly method: string;
  readonly expire: boolean;
  /** Backends of app_api_runtime inside a transaction at that moment: must be 0 (REL-TMO-002, DB-TXN-003). */
  readonly runtimeTransactions: number;
  /** The replay record of this key for this Order is committed and visible: ORDER + [order_ref] (SPEC-110 §30 step 2). */
  readonly recordVisible: boolean;
};

/**
 * A hook for `double.beforeCall`. At every Stripe call (the lookups and the expire) it reads, on the administrator connection, how
 * many runtime backends are inside a transaction and whether the step 2 record (`keyDigestHex` of the Profile `profileId`) is committed
 * for `orderRef`.
 */
export function observeStripeCalls(
  admin: Client,
  profileId: string,
  keyDigestHex: string,
  orderRef: string,
) {
  const observations: StripeCallObservation[] = [];
  const hook: CallHook = async (info) => {
    const runtimeTransactions = await runtimeBackendsInTransaction(admin);
    const rows = (
      await admin.query(
        `SELECT result_ref_type, result_refs::text[] AS result_refs FROM app.idempotency_records
          WHERE principal_profile_id = $1::bigint AND operation_id = 'API-ORD-002' AND key_digest = decode($2, 'hex')`,
        [profileId, keyDigestHex],
      )
    ).rows as { result_ref_type: string; result_refs: string[] }[];
    observations.push({
      method: info.method,
      expire: info.expire,
      runtimeTransactions,
      recordVisible: rows.some(
        (row) =>
          row.result_ref_type === "ORDER" &&
          row.result_refs.length === 1 &&
          row.result_refs[0] === orderRef,
      ),
    });
  };
  return { observations, hook };
}

/** The row versions of everything a cancellation could write for the scope (a row that was not written keeps its xmin). */
export async function xminsOf(
  admin: Client,
  scope: ReleaseScope,
): Promise<Record<string, string[]>> {
  const rows = async (name: string, text: string, values: unknown[]) => [
    name,
    ((await admin.query(text, values)).rows as { v: string }[]).map((row) => row.v),
  ];
  const entries = await Promise.all([
    rows(
      "orders",
      "SELECT id::text || ':' || xmin::text AS v FROM app.orders WHERE id = ANY($1::bigint[]) ORDER BY id",
      [[...scope.orderIds]],
    ),
    rows(
      "order_items",
      "SELECT id::text || ':' || xmin::text AS v FROM app.order_items WHERE order_id = ANY($1::bigint[]) ORDER BY id",
      [[...scope.orderIds]],
    ),
    rows(
      "entry_sales_allocations",
      "SELECT id::text || ':' || xmin::text AS v FROM app.entry_sales_allocations WHERE order_id = ANY($1::bigint[]) ORDER BY id",
      [[...scope.orderIds]],
    ),
    rows(
      "goods_sales_allocations",
      `SELECT a.id::text || ':' || a.xmin::text AS v FROM app.goods_sales_allocations a
         JOIN app.goods_order_items gi ON gi.order_item_id = a.goods_order_item_id
        WHERE gi.order_id = ANY($1::bigint[]) ORDER BY a.id`,
      [[...scope.orderIds]],
    ),
    rows(
      "goods_order_items",
      "SELECT order_item_id::text || ':' || xmin::text AS v FROM app.goods_order_items WHERE order_id = ANY($1::bigint[]) ORDER BY order_item_id",
      [[...scope.orderIds]],
    ),
    rows(
      "entry_ticket_offerings",
      "SELECT id::text || ':' || xmin::text AS v FROM app.entry_ticket_offerings WHERE id = ANY($1::bigint[]) ORDER BY id",
      [[...scope.offeringIds]],
    ),
    rows(
      "goods_inventory",
      "SELECT goods_id::text || ':' || xmin::text AS v FROM app.goods_inventory WHERE goods_id = ANY($1::bigint[]) ORDER BY goods_id",
      [[...scope.goodsIds]],
    ),
    rows(
      "payment_bindings",
      "SELECT id::text || ':' || xmin::text AS v FROM app.payment_bindings WHERE order_id = ANY($1::bigint[]) ORDER BY id",
      [[...scope.orderIds]],
    ),
    rows(
      "checkout_attempts",
      "SELECT id::text || ':' || xmin::text AS v FROM app.checkout_attempts WHERE order_id = ANY($1::bigint[]) ORDER BY id",
      [[...scope.orderIds]],
    ),
  ]);
  return Object.fromEntries(entries as unknown as [string, string[]][]);
}

/**
 * Wraps a closure: `between` runs after the inner closure answered and before its answer is returned. With it, a test puts an
 * event between "the Provider showed the Session closed and unpaid" and "the service releases" (the Order became EXPIRED first).
 */
export function closureWithBetween(
  inner: CheckoutPaymentCloser,
  between: (
    result: CheckoutPaymentClosureResult,
    request: CheckoutPaymentClosureRequest,
  ) => Promise<void>,
): CheckoutPaymentCloser {
  return {
    async closeUnpaidCheckout(request) {
      const result = await inner.closeUnpaidCheckout(request);
      await between(result, request);
      return result;
    },
  };
}

/** Waits, polling the administrator connection (PostgreSQL itself is the clock: no fixed sleep), until the Order is in `state`. */
export async function untilOrderState(
  admin: Client,
  orderId: string,
  state: string,
  limitMs = 15_000,
): Promise<void> {
  const giveUp = performance.now() + limitMs;
  while (performance.now() < giveUp) {
    const row = (await admin.query("SELECT state FROM app.orders WHERE id = $1::bigint", [orderId]))
      .rows[0] as { state: string } | undefined;
    if (row?.state === state) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`the Order did not reach ${state}`);
}

/** A promise that is resolved from outside (a gate of a test). */
export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
