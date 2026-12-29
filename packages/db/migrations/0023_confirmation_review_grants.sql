-- PR-L1-4b: the runtime privileges of the Entry purchase confirmation that depend on the specification PR #173
-- (UCR-150-011, UCR-070-004): the success Payment correlation the confirmation writes on its Payment Binding
-- (SPEC-070 PAY-CFM-015, SPEC-100 DB-PAY-008), the read that checks it is not on another Binding (SPEC-150 REL-PAY-017,
-- PAYMENT_REFERENCE_CONFLICT; SPEC-100 DB-PAY-002), and the Consistency Review Case of a confirmation whose
-- preconditions do not hold (SPEC-150 REL-PAY-017, REL-REC-021; SPEC-100 section 43: its targets are order_id and
-- payment_binding_id). Plan 20261226-l1-4b-confirm-entry-purchase v2, section 3.7 ("v2: the PR-L1-4b migration").
-- 0020 (PR-L1-4b-0) left these out until the specification was merged.
-- Grants only: no table, column, constraint, index or sequence changes (expand-only, SPEC-100 section 60), so the
-- required catalog (schema-contract.json, which records no ACL) is unchanged and a build that bundles an earlier
-- migration set stays Ready (INF-HLT-006). SPEC-100 section 57 / section 67 item 35: privileges are managed by versioned
-- SQL migrations.
--
-- SEC-DB-001 / SEC-DB-003 / SPEC-100 section 53 / SPEC-180 section 22.2: only app_api_runtime gets access, and only
-- column-level privileges. The role guards which columns can be written, not their values: the repository writes them
-- once, under the Order lock, in the transaction that moves the Order to CONFIRMED, and the unique constraints
-- (uq_payment_bindings_stripe_payment_intent_id, uq_payment_bindings_stripe_charge_id) are the last defence.
-- payment_bindings has no updated_at, so the UPDATE names the four columns only. Already granted and not repeated:
-- SELECT of the Binding's order, payment completion and receipt URL (0013), attempt, Session, deadline and activity
-- (0015), amount and currency (0020); SELECT of the Case's public_ref, dedupe_key, reason_code, auth_subject and
-- resolved_at (0012) and order_id (0014), which the reselect and the epoch count of REL-REC-021 need; INSERT of the
-- Case's dedupe_key, reason_code and auth_subject (0012), order_id and details (0014). Not granted, on purpose:
--  - payment_bindings UPDATE of is_active, deactivated_at or any other column: the confirmation does not deactivate the
--    Binding, and the amount, currency, Order and Session never change.
--  - consistency_review_cases INSERT of any other target column, and any UPDATE (resolution is SPEC-110 API-ADM-REC-*).
--  - DELETE and TRUNCATE for every role (DB-FK-004, SPEC-100 section 12, SPEC-180 section 22.2).
--  - Any other role and PUBLIC (SPEC-180 section 22.3-22.4). app_reconciliation_runtime gets what the confirmation of an
--    unknown result needs from the PR-L1-4d migration, not here.
--  - The grant option (SEC-DB-002): the runtime cannot pass a privilege on.

-- Plan step 7a (PAY-CFM-015, DB-PAY-008): the success Payment correlation, written once with the CONFIRMED move.
GRANT UPDATE (stripe_payment_intent_id, stripe_charge_id, payment_completed_at, stripe_receipt_url)
  ON app.payment_bindings TO app_api_runtime;
-- Plan section 3.4 row 6 (REL-PAY-017 PAYMENT_REFERENCE_CONFLICT): the identifiers already on this Binding and on any
-- other Binding; id addresses the UPDATE and is the Case's payment_binding_id.
GRANT SELECT (id, stripe_payment_intent_id, stripe_charge_id) ON app.payment_bindings TO app_api_runtime;
-- Plan section 3.4 (REL-REC-021): the Case names the Order and the Binding the confirmation was based on.
GRANT INSERT (payment_binding_id) ON app.consistency_review_cases TO app_api_runtime;
