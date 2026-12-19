// SPEC-110 API-PUR-ELG-001 (own purchase eligibility read), SPEC-100 §46: one plain statement on the pool.
// An autocommit statement is one snapshot (DEV-DB-008): no transaction, no write, no row lock. The Profile
// (resolved from the verified Auth Subject in the same statement, DEV-API-005), the targets, the sales period
// and payment-window judgements (statement_timestamp() against timestamptz, microseconds kept; BR-SAL-003,
// SPEC-090 §9.2 item 5: server_now < usage_end - 30 minutes) and the Profile's own consumption (purchase-consumption.ts; BR-SAL-006) come out of that one
// statement, so they are mutually consistent. The rows carry facts only: the judgement is the domain's.
//
// Hand-written SQL because the Profile, the three kinds of target and the Profile's own consumption must come
// out of one statement (one snapshot) as a UNION ALL, which the query builder does not express (DEV-DB-004,
// DEV-DB-008). The Auth Subject and the refs are bound parameters (refs as a uuid[] literal in one
// parameter), identifiers are static text (DEV-DB-004). No Internal ID leaves this module. A ref that is not
// found, or belongs to another kind, produces no row. No Event filtering (plan OI-5).

import { performance } from "node:perf_hooks";
import { DrizzleQueryError, type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { isDatabaseTemporaryFailure, typeDirectQueryFailure } from "../errors.ts";
import { logDirectQueryTimeout } from "../observability.ts";
import { entryConsumption, goodsConsumption, karaokeConsumption } from "./purchase-consumption.ts";

type SaleControlState = "ENABLED" | "SUSPENDED";
/** The values of ck_karaoke_slots_state (migration 0004). */
export type KaraokeSlotState = "AVAILABLE" | "HELD" | "SOLD" | "SALES_STOPPED";
const slotStates: readonly string[] = ["AVAILABLE", "HELD", "SOLD", "SALES_STOPPED"];

/** A value the CHECK constraint forbids is a defect, never a value to pass on (the HTTP boundary answers 500). */
function slotStateOf(value: string): KaraokeSlotState {
  if (!slotStates.includes(value)) throw new Error("Unexpected karaoke slot state");
  return value as KaraokeSlotState;
}

export type PurchaseEntryTargetRow = {
  publicRef: string;
  saleControlState: SaleControlState;
  salesCapacity: number;
  heldQuantity: number;
  committedQuantity: number;
  purchaseLimit: number;
  salesNotStarted: boolean;
  salesClosed: boolean;
  ownHeldQuantity: number;
  ownCommittedQuantity: number;
  /** The current unit price as a decimal string (text, so a bigint keeps its digits). For the SEC-ABU-029 total only. */
  unitAmount: string;
};
export type PurchaseGoodsTargetRow = {
  publicRef: string;
  saleControlState: SaleControlState;
  purchaseLimit: number;
  salesNotStarted: boolean;
  salesClosed: boolean;
  ownHeldQuantity: number;
  ownCommittedQuantity: number;
  /** The current unit price as a decimal string (see the Entry row). */
  unitAmount: string;
  /** null when the Goods has no Inventory row (a DB-GDS-001 violation): nothing is filled in. */
  inventory: { saleableCapacity: number; heldQuantity: number; committedQuantity: number } | null;
};
export type PurchaseKaraokeTargetRow = {
  publicRef: string;
  slotState: KaraokeSlotState;
  paymentWindowTooShort: boolean;
  saleControlState: SaleControlState;
  salesNotStarted: boolean;
  salesClosed: boolean;
  purchaseLimit: number;
  ownActiveHoldCount: number;
  ownConfirmedReservationCount: number;
};

export type PurchaseTargetsInput = {
  authSubject: string;
  entryRefs: readonly string[];
  goodsRefs: readonly string[];
  karaokeRefs: readonly string[];
};
export type PurchaseTargetsRead =
  | {
      status: "ok";
      entries: PurchaseEntryTargetRow[];
      goods: PurchaseGoodsTargetRow[];
      karaoke: PurchaseKaraokeTargetRow[];
    }
  | { status: "profile_missing" }
  | { status: "unavailable" };

/** drizzle-orm wraps driver errors in DrizzleQueryError (the SQLSTATE is on `cause`). */
const isFromDriver = (error: unknown): error is DrizzleQueryError =>
  error instanceof DrizzleQueryError && error.cause !== undefined;

/** A sum or count decoded from text; outside the safe integer range it is a defect, not a value (DEV-DB-006). */
function safeCount(text: string): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new RangeError("Consumption count is not a safe integer");
  return value;
}

/** One parameter holding a uuid[] literal; the refs are canonical uuids, a malformed one fails the cast (22P02). */
const uuidArray = (refs: readonly string[]): SQL => sql`${`{${refs.join(",")}}`}::uuid[]`;

type EntryJson = {
  public_ref: string;
  sale_control_state: SaleControlState;
  sales_capacity: number;
  held_quantity: number;
  committed_quantity: number;
  purchase_limit: number;
  sales_not_started: boolean;
  sales_closed: boolean;
  own_held: string;
  own_committed: string;
  unit_amount: string;
};
type GoodsJson = {
  public_ref: string;
  sale_control_state: SaleControlState;
  purchase_limit: number;
  sales_not_started: boolean;
  sales_closed: boolean;
  own_held: string;
  own_committed: string;
  unit_amount: string;
  inventory: {
    saleable_capacity: number;
    held_quantity: number;
    committed_quantity: number;
  } | null;
};
type KaraokeJson = {
  public_ref: string;
  slot_state: string; // checked by slotStateOf
  payment_window_too_short: boolean;
  sale_control_state: SaleControlState;
  sales_not_started: boolean;
  sales_closed: boolean;
  purchase_limit: number;
  own_active_holds: string;
  own_reservations: string;
};
type ResultRow =
  | { kind: "PROFILE"; data: null }
  | { kind: "ENTRY"; data: EntryJson }
  | { kind: "GOODS"; data: GoodsJson }
  | { kind: "KARAOKE"; data: KaraokeJson };

export function createPurchaseEligibilityRepository(pool: Pool) {
  const db = drizzle(pool);

  // As public-content.ts: a driver rejection that is a database temporary failure is `undefined` (the caller
  // answers `unavailable`); anything else is rethrown (the HTTP boundary answers 500).
  async function run(statement: SQL): Promise<ResultRow[] | undefined> {
    const startedAt = performance.now();
    try {
      return (await db.execute(statement)).rows as ResultRow[];
    } catch (caught) {
      const fromDriver = isFromDriver(caught);
      const error = fromDriver ? caught.cause : caught;
      if (fromDriver)
        logDirectQueryTimeout(pool, error, {
          queryName: "purchase_eligibility.read_targets",
          startedAt,
        });
      if (isDatabaseTemporaryFailure(fromDriver ? typeDirectQueryFailure(error) : error))
        return undefined;
      throw error;
    }
  }

  return {
    /**
     * The facts the domain needs to judge each target for the Auth Subject's Profile, in one statement.
     * `profile_missing` when no Business Profile has the Auth Subject (no row is read for it).
     */
    async readPurchaseTargets(input: PurchaseTargetsInput): Promise<PurchaseTargetsRead> {
      const meId = sql`(SELECT id FROM me)`;
      const idsOf = (cte: string, column: string) =>
        sql.raw(`(SELECT coalesce(array_agg(${column}), '{}'::bigint[]) FROM ${cte})`);
      const rows = await run(sql`
        WITH me AS (
          SELECT id FROM app.business_profiles WHERE auth_subject = ${input.authSubject}::uuid
        ),
        eo AS (
          SELECT o.id, o.public_ref, o.sale_control_state, o.sales_capacity, o.held_quantity,
            o.committed_quantity, o.purchase_limit, o.unit_amount::text AS unit_amount,
            statement_timestamp() < o.sales_starts_at AS sales_not_started,
            statement_timestamp() >= o.sales_ends_at AS sales_closed
          FROM app.entry_ticket_offerings o
          WHERE o.public_ref = ANY(${uuidArray(input.entryRefs)})
        ),
        go AS (
          SELECT g.id, g.public_ref, g.sale_control_state, g.purchase_limit, g.unit_amount::text AS unit_amount,
            statement_timestamp() < g.sales_starts_at AS sales_not_started,
            statement_timestamp() >= g.sales_ends_at AS sales_closed,
            i.goods_id AS inventory_goods_id, i.saleable_capacity, i.held_quantity,
            i.committed_quantity
          FROM app.goods g
          LEFT JOIN app.goods_inventory i ON i.goods_id = g.id
          WHERE g.public_ref = ANY(${uuidArray(input.goodsRefs)})
        ),
        ks AS (
          SELECT s.public_ref, s.state, c.id AS configuration_id, c.sale_control_state,
            c.purchase_limit,
            statement_timestamp() >= s.usage_end - interval '30 minutes' AS payment_window_too_short,
            statement_timestamp() < c.sales_starts_at AS sales_not_started,
            statement_timestamp() >= c.sales_ends_at AS sales_closed
          FROM app.karaoke_slots s
          JOIN app.karaoke_sales_configurations c ON c.id = s.sales_configuration_id
          WHERE s.public_ref = ANY(${uuidArray(input.karaokeRefs)})
        ),
        ec AS (${entryConsumption(meId, idsOf("eo", "id"))}),
        gc AS (${goodsConsumption(meId, idsOf("go", "id"))}),
        kc AS (${karaokeConsumption(meId, idsOf("ks", "configuration_id"))})
        SELECT 'PROFILE' AS kind, NULL::jsonb AS data FROM me
        UNION ALL
        SELECT 'ENTRY', jsonb_build_object(
          'public_ref', eo.public_ref, 'sale_control_state', eo.sale_control_state,
          'sales_capacity', eo.sales_capacity, 'held_quantity', eo.held_quantity,
          'committed_quantity', eo.committed_quantity, 'purchase_limit', eo.purchase_limit,
          'sales_not_started', eo.sales_not_started, 'sales_closed', eo.sales_closed,
          'own_held', ec.own_held::text, 'own_committed', ec.own_committed::text,
          'unit_amount', eo.unit_amount)
        FROM me CROSS JOIN eo JOIN ec ON ec.target_id = eo.id
        UNION ALL
        SELECT 'GOODS', jsonb_build_object(
          'public_ref', go.public_ref, 'sale_control_state', go.sale_control_state,
          'purchase_limit', go.purchase_limit, 'sales_not_started', go.sales_not_started,
          'sales_closed', go.sales_closed,
          'own_held', gc.own_held::text, 'own_committed', gc.own_committed::text,
          'unit_amount', go.unit_amount,
          'inventory', CASE WHEN go.inventory_goods_id IS NULL THEN NULL ELSE jsonb_build_object(
            'saleable_capacity', go.saleable_capacity, 'held_quantity', go.held_quantity,
            'committed_quantity', go.committed_quantity) END)
        FROM me CROSS JOIN go JOIN gc ON gc.target_id = go.id
        UNION ALL
        SELECT 'KARAOKE', jsonb_build_object(
          'public_ref', ks.public_ref, 'slot_state', ks.state,
          'payment_window_too_short', ks.payment_window_too_short,
          'sale_control_state', ks.sale_control_state, 'sales_not_started', ks.sales_not_started,
          'sales_closed', ks.sales_closed, 'purchase_limit', ks.purchase_limit,
          'own_active_holds', kc.own_active_holds::text, 'own_reservations', kc.own_reservations::text)
        FROM me CROSS JOIN ks JOIN kc ON kc.target_id = ks.configuration_id`);
      if (!rows) return { status: "unavailable" };
      if (!rows.some((row) => row.kind === "PROFILE")) return { status: "profile_missing" };

      const entries: PurchaseEntryTargetRow[] = [];
      const goods: PurchaseGoodsTargetRow[] = [];
      const karaoke: PurchaseKaraokeTargetRow[] = [];
      for (const item of rows) {
        if (item.kind === "ENTRY") {
          const r = item.data;
          entries.push({
            publicRef: r.public_ref,
            saleControlState: r.sale_control_state,
            salesCapacity: r.sales_capacity,
            heldQuantity: r.held_quantity,
            committedQuantity: r.committed_quantity,
            purchaseLimit: r.purchase_limit,
            salesNotStarted: r.sales_not_started,
            salesClosed: r.sales_closed,
            ownHeldQuantity: safeCount(r.own_held),
            ownCommittedQuantity: safeCount(r.own_committed),
            unitAmount: r.unit_amount,
          });
        } else if (item.kind === "GOODS") {
          const r = item.data;
          goods.push({
            publicRef: r.public_ref,
            saleControlState: r.sale_control_state,
            purchaseLimit: r.purchase_limit,
            salesNotStarted: r.sales_not_started,
            salesClosed: r.sales_closed,
            ownHeldQuantity: safeCount(r.own_held),
            ownCommittedQuantity: safeCount(r.own_committed),
            unitAmount: r.unit_amount,
            inventory: r.inventory && {
              saleableCapacity: r.inventory.saleable_capacity,
              heldQuantity: r.inventory.held_quantity,
              committedQuantity: r.inventory.committed_quantity,
            },
          });
        } else if (item.kind === "KARAOKE") {
          const r = item.data;
          karaoke.push({
            publicRef: r.public_ref,
            slotState: slotStateOf(r.slot_state),
            paymentWindowTooShort: r.payment_window_too_short,
            saleControlState: r.sale_control_state,
            salesNotStarted: r.sales_not_started,
            salesClosed: r.sales_closed,
            purchaseLimit: r.purchase_limit,
            ownActiveHoldCount: safeCount(r.own_active_holds),
            ownConfirmedReservationCount: safeCount(r.own_reservations),
          });
        }
      }
      return { status: "ok", entries, goods, karaoke };
    },
  };
}
