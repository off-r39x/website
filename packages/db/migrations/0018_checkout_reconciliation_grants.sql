-- PR-L1-3d-0: runtime privileges for the scheduled reconciliation of Checkout Attempts (PR-L1-3d): the unknown-result
-- conversion, the 30-minute judgement, the FAILED and REVIEW_REQUIRED outcomes, and the recovery Audit Event
-- (SPEC-150 §21.2 scheduled reconciliation).
-- Grants only: no table, column, constraint, index or sequence changes (expand-only, SPEC-100 §60), so the required
-- catalog (schema-contract.json, which records no ACL) is unchanged and a build that bundles an earlier migration set
-- stays Ready (INF-HLT-006). SPEC-100 §57 / §67 item 35: privileges are managed by versioned SQL migrations.
--
-- SEC-DB-001 / SEC-DB-003 / SPEC-100 §53 / SPEC-180 §22.2 / §22.4: only app_reconciliation_runtime gets access, and
-- only column-level privileges, except INSERT on audit_events, which is table-level exactly as 0002 gave it to
-- app_api_runtime. A column-level UPDATE also lets the role take FOR UPDATE row locks. Not granted, on purpose:
--  - checkout_attempts INSERT and the UPDATE of provider_request_started_at (REL-PAY-004 / REL-PAY-013): the
--    reconciliation never starts a provider request or creates an attempt.
--  - payment_bindings UPDATE and stripe_payment_intent_id / stripe_charge_id (INSERT and SELECT): deactivation, payment
--    completion and the receipt belong to L1-4.
--  - Consistency Review Case privileges: they are added by PR-L1-3d itself, after the specification that defines the
--    key and the foreign keys of a Case has been revised.
--  - Every other table, including business_profiles, role_assignments, Webhook, Refund and Ticket tables.
--  - DELETE and TRUNCATE for every role (DB-FK-004, SPEC-100 §12, SPEC-180 §22.2): history is never removed.
--  - Any other role and PUBLIC (SPEC-180 §22.3-22.4).
--  - Sequence privileges: identity values are generated without them.
--  - The grant option (SEC-DB-002): the runtime cannot pass a privilege on.
--  - UPDATE on the allocation tables (entry_sales_allocations, goods_order_items, goods_sales_allocations): the bind
--    reads them without FOR UPDATE.
--  - Columns that the L3-4 scan needs in addition: they come with the L3-4 migration.

-- Step S1 of PR-L1-3d: lock the Order (FOR UPDATE through the UPDATE grant below) and read what the 60-second
-- conversion and the 30-minute judgement need: state, purpose, currency, total and the purchase cause.
GRANT SELECT (id, public_ref, state, purpose, currency, total_amount, purchase_cause_key)
  ON app.orders TO app_reconciliation_runtime;
-- Step S3 (bind: AWAITING_PAYMENT) and step S6 (REVIEW_REQUIRED): move the Order to its new state. Step S5 (FAILED)
-- changes only the Attempt, not the Order.
GRANT UPDATE (state, updated_at) ON app.orders TO app_reconciliation_runtime;
-- Read the lines of the Order for the Checkout Session amount check and the item snapshot.
GRANT SELECT (order_id, line_no, quantity, unit_amount, line_total_amount, item_name_snapshot, entry_offering_id, goods_id)
  ON app.order_items TO app_reconciliation_runtime;
-- Read the allocation state that decides whether the hold is still valid (resourcesHeld of the S3 bind).
GRANT SELECT (order_id, state) ON app.entry_sales_allocations TO app_reconciliation_runtime;
GRANT SELECT (order_item_id, order_id, state) ON app.goods_order_items TO app_reconciliation_runtime;
GRANT SELECT (goods_order_item_id, state) ON app.goods_sales_allocations TO app_reconciliation_runtime;
-- S1: read the attempt, its idempotency key and the request start that the 60-second conversion measures from.
GRANT SELECT (id, public_ref, order_id, attempt_no, creation_result, stripe_idempotency_key, provider_request_started_at)
  ON app.checkout_attempts TO app_reconciliation_runtime;
-- Convert a stale PENDING attempt to UNKNOWN, and settle it as SUCCEEDED or FAILED with the response time and error code.
GRANT UPDATE (creation_result, provider_response_at, last_error_code, updated_at)
  ON app.checkout_attempts TO app_reconciliation_runtime;
-- bindCheckoutAndAwaitPayment (PR-L1-3b) reused by the reconciliation: read the Attempt's own binding and a Session already bound.
GRANT SELECT (checkout_attempt_id, stripe_checkout_session_id, payment_deadline_at, is_active)
  ON app.payment_bindings TO app_reconciliation_runtime;
-- bindCheckoutAndAwaitPayment: bind a Checkout Session that the provider reports for an UNKNOWN attempt.
GRANT INSERT (order_id, checkout_attempt_id, stripe_checkout_session_id, checkout_session_created_at, amount_total, currency)
  ON app.payment_bindings TO app_reconciliation_runtime;
-- OBS-AUD-009 / INF-AUD-001 / SPEC-160 §33.2: record the recovery Audit Event of the reconciliation.
GRANT INSERT ON app.audit_events TO app_reconciliation_runtime;
