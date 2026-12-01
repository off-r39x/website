-- PR-L1-2e-0: runtime privileges for the Order release (PR-L1-2e-2) and the owner Order reads (PR-L1-2e-1a). Grants
-- only: no table, column, constraint, index or sequence changes (expand-only, SPEC-100 §60), so the required catalog
-- (schema-contract.json, which records no ACL) is unchanged and a build that bundles an earlier migration set stays
-- Ready (INF-HLT-006). SPEC-100 §57 / §67 item 35: privileges are managed by versioned SQL migrations.
--
-- 0011 gave app_api_runtime table-level SELECT and column-level INSERT on the purchase tables and no UPDATE ("release
-- ... belong to PR-L1-2e, which adds them"). This migration adds that. SPEC-180 §22.2 allows what the Business API
-- needs, so this is a work-order decision, not a specification change.
--
-- SEC-DB-001 / SEC-DB-003 / SPEC-140 §38-§39 / SPEC-180 §22.2 / SPEC-100 §7.2: only app_api_runtime gets access, and
-- only column-level UPDATE and column-level SELECT. A column-level UPDATE also lets the role take FOR UPDATE row
-- locks (PostgreSQL asks for UPDATE on any one column). The role guards which columns can be written, not their
-- values: the repository decides the state and the CHECKs are the last defence. Not granted, on purpose:
--  - DELETE and TRUNCATE for every role (DB-FK-004, SPEC-100 §12, SPEC-180 §22.2): history is never removed.
--  - Any other role and PUBLIC (SPEC-180 §22.3-22.4). app_reconciliation_runtime gets what it needs from the L3-4
--    migration, not here.
--  - Sequence privileges: identity values are generated without them (as in 0003 and 0005).
--  - The grant option (SEC-DB-002): the runtime cannot pass a privilege on.
--  - confirmed_at (orders) and committed_at (the Allocations): the confirmation and commit transitions belong to L1-4.
--  - Stripe identifiers (stripe_checkout_session_id, stripe_payment_intent_id, stripe_charge_id, the idempotency key)
--    and the other payment columns of payment_bindings and checkout_attempts.
--  - Recipient, business cause key and body (render_context) columns of notification_requests, and the owner / state
--    columns of entry_tickets beyond the four the entitlement list needs.
--  - goods_order_items UPDATE: the Goods Order Item transition waits for the decision on UCR-030-003 (plan U-3) and
--    is added by a separate migration, if at all.

-- PR-L1-2e-2: the release moves an Order to a terminal state (SPEC-100 §16, DB-ORD-001: state and its times only).
GRANT UPDATE (state, terminal_at, updated_at) ON app.orders TO app_api_runtime;
-- PR-L1-2e-2: the release returns HELD Allocations to RELEASED (SPEC-100 §18 / §40); released_at is written with it.
GRANT UPDATE (state, released_at) ON app.entry_sales_allocations TO app_api_runtime;
GRANT UPDATE (state, released_at) ON app.goods_sales_allocations TO app_api_runtime;
-- PR-L1-2e-2 / 2e-3: whether a payment may still succeed (SPEC-070 §26-§28).
GRANT SELECT (order_id, public_ref, attempt_no, creation_result) ON app.checkout_attempts TO app_api_runtime;
-- PR-L1-2e-1a (API-ORD-003): the entitlements of an Order.
GRANT SELECT (public_ref, order_id, order_item_id, issuance_ordinal) ON app.entry_tickets TO app_api_runtime;
-- PR-L1-2e-1a: the receipt of a paid Order (PAY-ORD-010..012).
GRANT SELECT (order_id, payment_completed_at, stripe_receipt_url) ON app.payment_bindings TO app_api_runtime;
-- PR-L1-2e-1a: the notification summary of an Order (SPEC-120 §7.2).
GRANT SELECT (source_order_id, notification_type, state) ON app.notification_requests TO app_api_runtime;
