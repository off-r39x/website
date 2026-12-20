-- PR-L1-4a: runtime privileges for the takeover of a stale RECEIVED Receipt by the Stripe webhook intake (SPEC-110
-- section 32 step 9, SPEC-070 PAY-WHK-008 / PAY-IDM-003): the one-statement conditional
--   UPDATE app.webhook_receipts SET updated_at = transaction_timestamp()
--    WHERE stripe_event_id = $1 AND processing_state = 'RECEIVED'
--      AND updated_at <= transaction_timestamp() - interval '8 seconds'
--   RETURNING updated_at
-- and the updated_at the resolve returns (RETURNING / SELECT), which the finalisation of section 32 step 16 puts in its
-- condition. Step 9 names these privileges as part of "the SELECT / INSERT / UPDATE the Business API needs" of
-- SPEC-180 section 22.2. Grants only: no table, column, constraint, index or sequence changes (expand-only, SPEC-100
-- section 60), so the required catalog (schema-contract.json, which records no ACL) is unchanged and a build that
-- bundles an earlier migration set stays Ready (INF-HLT-006). SPEC-100 section 57 / section 67 item 35: privileges are
-- managed by versioned SQL migrations.
--
-- SEC-DB-001 / SEC-DB-003 / SPEC-100 section 53: only app_api_runtime, and only updated_at. With an UPDATE privilege on
-- one column PostgreSQL also lets the role take row locks on the table; the intake takes none. Not granted, on purpose:
--  - UPDATE of any other column: processing_state, processed_at and last_error_code move with the finalisation of
--    PR-L1-4b (DB-PAY-005), which gets its privileges from its own migration; the Event ID, the digest and the snapshot
--    never change.
--  - SELECT of the other columns the intake does not read (the digest, the snapshot, the Stripe IDs, the timestamps).
--  - DELETE and TRUNCATE for every role (DB-FK-004, SPEC-100 section 12, SPEC-180 section 22.2).
--  - Any other role and PUBLIC (SPEC-180 section 22.3-22.4), and the grant option (SEC-DB-002).

GRANT SELECT (updated_at) ON app.webhook_receipts TO app_api_runtime;
GRANT UPDATE (updated_at) ON app.webhook_receipts TO app_api_runtime;
