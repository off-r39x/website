-- PR-L1-3b-0: runtime privileges for the Checkout Attempt repository (PR-L1-3b): preparing a Checkout Attempt, recording
-- the provider request, and binding the created Checkout Session to the Order (SPEC-070 §13, SPEC-110 §29 steps 1-11, SPEC-150 §21).
-- Grants only: no table, column, constraint, index or sequence changes (expand-only, SPEC-100 §60), so the required
-- catalog (schema-contract.json, which records no ACL) is unchanged and a build that bundles an earlier migration set
-- stays Ready (INF-HLT-006). SPEC-100 §57 / §67 item 35: privileges are managed by versioned SQL migrations.
--
-- SEC-DB-001 / SEC-DB-003 / SPEC-100 §53 / SPEC-180 §22.2: only app_api_runtime gets access, and only column-level
-- privileges. A column-level UPDATE also lets the role take FOR UPDATE row locks. The existing privileges on
-- business_profiles, orders (including UPDATE), order_items, the sales allocations, goods_order_items,
-- entry_ticket_offerings and goods are enough for the rest of the repository, so they are not touched. Not granted, on
-- purpose:
--  - payment_bindings UPDATE: deactivating a binding, payment completion and the receipt belong to L1-4 and the cancel
--    PR, not to the creation of a Checkout Session.
--  - payment_bindings stripe_payment_intent_id / stripe_charge_id (INSERT and SELECT): written and read by L1-4.
--  - checkout_attempts SELECT of provider_response_at, last_error_code, created_at and updated_at: PR-L1-3b does not
--    read them (it only writes the first two and updated_at through UPDATE).
--  - DELETE and TRUNCATE for every role (DB-FK-004, SPEC-100 §12, SPEC-180 §22.2): history is never removed.
--  - Any other role and PUBLIC (SPEC-180 §22.3-22.4). app_reconciliation_runtime gets what it needs from a later
--    migration (PR-L1-3d / L3-4), not here.
--  - Consistency Review Case privileges: this repository does not open a Case.
--  - Sequence privileges: identity values are generated without them.
--  - The grant option (SEC-DB-002): the runtime cannot pass a privilege on.

-- prepareCheckoutAttempt (transaction A) and bindCheckoutAndAwaitPayment (transaction B) read the latest attempt: id
-- is the key of the payment_bindings INSERT (checkout_attempt_id) and of the join to the binding; the idempotency key
-- is the one the provider call reuses (SPEC-150 §21); provider_request_started_at tells whether the request started.
GRANT SELECT (id, stripe_idempotency_key, provider_request_started_at) ON app.checkout_attempts TO app_api_runtime;
-- Transaction A (SPEC-110 §29 steps 1-5): create the attempt, with its request start, before any provider call.
GRANT INSERT (order_id, attempt_no, stripe_idempotency_key, creation_result, provider_request_started_at)
  ON app.checkout_attempts TO app_api_runtime;
-- Transaction A: set provider_request_started_at of a resumed attempt, and turn an older PENDING attempt into UNKNOWN
-- (creation_result, updated_at). recordCheckoutAttemptResult: FAILED with provider_response_at and last_error_code, or
-- UNKNOWN with last_error_code only (SPEC-070 §13). Transaction B: SUCCEEDED with provider_response_at, or UNKNOWN
-- with last_error_code when the binding cannot be completed.
GRANT UPDATE (creation_result, provider_request_started_at, provider_response_at, last_error_code, updated_at)
  ON app.checkout_attempts TO app_api_runtime;
-- Read the active binding of an Order: its attempt, Session, payment deadline and whether it is active.
GRANT SELECT (checkout_attempt_id, stripe_checkout_session_id, payment_deadline_at, is_active)
  ON app.payment_bindings TO app_api_runtime;
-- Transaction B (SPEC-110 §29 steps 8-11): bind the created Checkout Session to the Order.
GRANT INSERT (order_id, checkout_attempt_id, stripe_checkout_session_id, checkout_session_created_at, amount_total, currency)
  ON app.payment_bindings TO app_api_runtime;
