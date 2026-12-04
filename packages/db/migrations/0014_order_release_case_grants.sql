-- PR-L1-2e-2a: runtime privileges for the Order release repository (PR-L1-2e-2): the Consistency Review Case of a
-- counter shortage (UCR-150-006, REL-REC-018 / REL-REC-019) and the cancel of a pending Goods Order Item (UCR-030-003,
-- SPEC-030 §16.3). Grants only: no table, column, constraint, index or sequence changes (expand-only, SPEC-100 §60),
-- so the required catalog (schema-contract.json, which records no ACL) is unchanged and a build that bundles an earlier
-- migration set stays Ready (INF-HLT-006). SPEC-100 §57 / §67 item 35: privileges are managed by versioned SQL
-- migrations.
--
-- 0012 gave app_api_runtime a narrow SELECT / INSERT on app.consistency_review_cases for API-AUTH-003, and 0013
-- deliberately left goods_order_items UPDATE out ("added by a separate migration, if at all"). UCR-030-003 decided it:
-- the release cancels a PENDING_PAYMENT Goods Order Item, so this migration adds it. 0013 itself is not edited (a
-- migration is immutable once merged). SPEC-180 §22.2 allows what the Business API needs, so this is a work-order
-- decision, not a specification change.
--
-- SEC-DB-001 / SEC-DB-003 / SPEC-100 §53 / SPEC-180 §22.2: only app_api_runtime gets access, and only column-level
-- privileges. A column-level UPDATE also lets the role take FOR UPDATE row locks. Not granted, on purpose:
--  - Case table: SELECT of details, UPDATE and row locks (resolving a Case belongs to API-ADM-REC-007), and writes of
--    the other target foreign keys, resolved_at and resolution_note.
--  - goods_order_items: UPDATE of any column other than state and updated_at.
--  - DELETE and TRUNCATE for every role (DB-FK-004, SPEC-100 §12, SPEC-180 §22.2): history is never removed.
--  - Any other role and PUBLIC (SPEC-180 §22.3-22.4). app_reconciliation_runtime gets the same columns from the L3-4
--    migration, not here.
--  - Sequence privileges: identity values are generated without them.
--  - The grant option (SEC-DB-002): the runtime cannot pass a privilege on.
-- The SELECT columns (public_ref, dedupe_key, reason_code, auth_subject, resolved_at) and INSERT columns (dedupe_key,
-- reason_code, auth_subject) already granted by 0012, and the goods_order_items SELECT of 0011, are enough for the rest
-- of the release.

-- REL-REC-019: the epoch count (resolved Cases of the same reason and Order).
GRANT SELECT (order_id) ON app.consistency_review_cases TO app_api_runtime;
-- REL-REC-018 / REL-REC-019: the Case of a counter shortage names the Order and holds {"target_refs": [...]}.
GRANT INSERT (order_id, details) ON app.consistency_review_cases TO app_api_runtime;
-- SPEC-030 §16.3 / UCR-030-003: PENDING_PAYMENT -> CANCELED with the release (and FOR UPDATE).
GRANT UPDATE (state, updated_at) ON app.goods_order_items TO app_api_runtime;
