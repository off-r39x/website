-- PR-L2-1d: runtime privileges for opening a Consistency Review Case from API-AUTH-003 (REL-AUTH-009). Grants only: no
-- table, column, constraint, index or sequence changes (expand-only, SPEC-100 §60), so the required catalog
-- (schema-contract.json, which records no ACL) is unchanged and a build that bundles an earlier migration set stays
-- Ready (INF-HLT-006). SPEC-100 §57 / §67 item 35: privileges are managed by versioned SQL migrations.
--
-- 0010 revoked app.consistency_review_cases from every runtime role ("the PR that mounts an Operation adds what it
-- needs"). API-AUTH-003 is the first Operation that opens a Case: a 0-row reselect of the Business Profile opens the
-- Case of reason AUTH_PROFILE_RELATION_INCONSISTENT in the same transaction and answers 409 after the commit. SPEC-180
-- §22.2 allows what the Business API needs, so this is a work-order decision, not a specification change.
--
-- SEC-DB-001 / SEC-DB-003 / SPEC-100 §53 / SPEC-180 §22.2: only app_api_runtime gets access, and only the columns the
-- adapter reads and writes. Not granted, on purpose:
--  - UPDATE and row locks: resolving a Case belongs to API-ADM-REC-007 (not mounted).
--  - DELETE and TRUNCATE for every role (DB-FK-004, SPEC-100 §12): history is never removed.
--  - details, resolution_note, resolved_at writes and the target foreign keys: the API neither reads nor writes them.
--  - notification_requests and every other role and PUBLIC (SPEC-180 §22.3-22.4).
--  - Sequence privileges: identity values are generated without them.
--  - The grant option (SEC-DB-002): the runtime cannot pass a privilege on.
-- The INSERT statement of openConsistencyReviewCase names exactly these three columns; public_ref, opened_at and
-- details come from column defaults.

-- RETURNING public_ref, the reselect by dedupe_key, and the epoch count (reason_code, auth_subject, resolved_at).
GRANT SELECT (public_ref, dedupe_key, reason_code, auth_subject, resolved_at)
  ON app.consistency_review_cases TO app_api_runtime;
GRANT INSERT (dedupe_key, reason_code, auth_subject)
  ON app.consistency_review_cases TO app_api_runtime;
