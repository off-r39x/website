-- PR-L1-3d: runtime privileges for the Consistency Review Case that the scheduled reconciliation of a Checkout Attempt
-- records (SPEC-150 §21.2 scheduled reconciliation, REL-PAY-015 immediate and 30-minute undecidable outcomes, REL-REC-020:
-- the dedupe key `r150:<reason>:checkout_attempt:<attempt_public_ref>:epoch-<n>`, the two target foreign keys
-- `checkout_attempt_id` and `order_id`, and `details` = {condition, provider_status}).
-- Grants only: no table, column, constraint, index or sequence changes (expand-only, SPEC-100 §60), so the required
-- catalog (schema-contract.json, which records no ACL) is unchanged and a build that bundles an earlier migration set
-- stays Ready (INF-HLT-006). SPEC-100 §57 / §67 item 35: privileges are managed by versioned SQL migrations. It completes
-- what migration 0018 (PR-L1-3d-0) left to this PR: "Consistency Review Case privileges: they are added by PR-L1-3d itself".
--
-- SEC-DB-001 / SEC-DB-003 / SPEC-100 §43 / §53 / SPEC-180 §22.4: only app_reconciliation_runtime gets access, and only
-- column-level privileges. Not granted, on purpose:
--  - UPDATE on any Case column, and therefore the FOR UPDATE row lock of a Case: the reconciliation never resolves a Case
--    (resolved_at, resolution_note: API-ADM-REC-007) and never rewrites one (REL-REC-008: `details` is the snapshot of the
--    Case's creation and is not updated when a retry converges on an existing Case). Concurrent records of the same
--    incident are serialized by the Order row lock (SPEC-100 §48) and, past it, by UNIQUE(dedupe_key) (REL-DB-002).
--  - SELECT on id, details, opened_at, resolution_note, order_id and every target foreign key other than checkout_attempt_id
--    (auth_subject, payment_binding_id, refund_record_id, karaoke_*, entry_ticket_id, goods_order_item_id): the
--    reconciliation reads only what it needs (no statement reads order_id).
--  - INSERT on auth_subject and on every target foreign key other than order_id and checkout_attempt_id, on opened_at,
--    resolved_at, resolution_note and on the identity: the Auth Subject Case belongs to the Profile path
--    (REL-REC-016), and the rest are database defaults.
--  - DELETE and TRUNCATE for every role (DB-FK-004, SPEC-100 §12, SPEC-180 §22.2): history is never removed.
--  - Any other role and PUBLIC (SPEC-180 §22.3-22.4).
--  - Sequence privileges: identity values are generated without them.
--  - The grant option (SEC-DB-002): the runtime cannot pass a privilege on.
--  - payment_bindings(order_id): REL-PAY-015 items 2 and 3 are judged from the Session ID and the Attempt; the Order
--    of a Binding is read through its Attempt (checkout_attempts.order_id), which migration 0018 already lets the role read.

-- REL-PAY-015: does the Attempt already have an unresolved Case, of any reason (checkout_attempt_id, resolved_at); the
-- epoch of REL-REC-020 (resolved Cases of the same reason and Attempt: reason_code, resolved_at); the re-select after
-- INSERT ... ON CONFLICT (dedupe_key) DO NOTHING (dedupe_key, resolved_at) and the Case Public Reference (public_ref). No
-- statement reads order_id, so it is not granted.
GRANT SELECT (public_ref, dedupe_key, reason_code, checkout_attempt_id, resolved_at)
  ON app.consistency_review_cases TO app_reconciliation_runtime;
-- REL-REC-020: the Case itself, with its two target foreign keys and {condition, provider_status}.
GRANT INSERT (dedupe_key, reason_code, order_id, checkout_attempt_id, details)
  ON app.consistency_review_cases TO app_reconciliation_runtime;
