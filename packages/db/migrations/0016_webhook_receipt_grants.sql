-- PR-L1-4a-0: runtime privileges for the Stripe webhook intake (PR-L1-4a): resolving a verified Event ID to one
-- app.webhook_receipts row (SPEC-070 section 17.1 steps 1-4, PAY-WHK-007, SPEC-110 section 32 steps 5-7).
-- Grants only: no table, column, constraint, index or sequence changes (expand-only, SPEC-100 section 60), so the
-- required catalog (schema-contract.json, which records no ACL) is unchanged and a build that bundles an earlier
-- migration set stays Ready (INF-HLT-006). SPEC-100 section 57 / section 67 item 35: privileges are managed by
-- versioned SQL migrations.
--
-- SEC-DB-001 / SEC-DB-003 / SPEC-100 section 53 / SPEC-180 section 22.2: only app_api_runtime gets access, and only
-- the column-level SELECT and INSERT the intake runs. Not granted, on purpose:
--  - SELECT of id, event_type, stripe_object_id, stripe_account_id, livemode, payload_sha256, canonical_snapshot,
--    received_at, processed_at, last_error_code and updated_at: the intake only reads the state of an existing Receipt.
--  - INSERT of id (identity), received_at, processed_at, last_error_code and updated_at: defaults, or later transitions.
--  - UPDATE of any column, and therefore row locks (FOR UPDATE and the others), which PostgreSQL ties to the UPDATE
--    privilege: moving a Receipt to PROCESSED / IGNORED / FAILED_RETRYABLE / REVIEW_REQUIRED belongs to PR-L1-4b
--    (DB-PAY-005), and the takeover of a stale RECEIVED Receipt (UCR proposal W-4) waits for the specification PR; each
--    gets its privilege from the migration of the change that runs it, not from this one.
--  - DELETE and TRUNCATE for every role (DB-FK-004, SPEC-100 section 12, SPEC-180 section 22.2): history is never
--    removed.
--  - Any other role and PUBLIC (SPEC-180 section 22.3-22.4). app_reconciliation_runtime gets what it needs from a
--    later migration (PR-L1-4d / L3-4), not here.
--  - Sequence privileges: identity values are generated without them.
--  - The grant option (SEC-DB-002): the runtime cannot pass a privilege on.

-- Resolve: INSERT ... ON CONFLICT (stripe_event_id) DO NOTHING RETURNING processing_state, then SELECT of the state of
-- the row that won the race.
GRANT SELECT (stripe_event_id, processing_state) ON app.webhook_receipts TO app_api_runtime;
GRANT INSERT (stripe_event_id, event_type, stripe_object_id, stripe_account_id, livemode,
  processing_state, payload_sha256, canonical_snapshot) ON app.webhook_receipts TO app_api_runtime;
