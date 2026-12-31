-- PR-L1-5c: runtime privileges for the owner's Entry QR display and its first issue (SPEC-110 section 33 API-TKT-003,
-- UCR-110-035; plan 20261231-l1-5c-entry-qr-display, step C2).
-- Grants only: no table, column, constraint, index or sequence changes (expand-only, SPEC-100 section 60), so the
-- required catalog (schema-contract.json, which records no ACL) is unchanged and a build that bundles an earlier
-- migration set stays Ready (INF-HLT-006). SPEC-100 section 57 / section 67 item 35: privileges are managed by versioned
-- SQL migrations.
--
-- SEC-DB-001 / SEC-DB-003 / SPEC-100 section 53 / SPEC-180 section 22.2: only app_api_runtime gets access, and only
-- column-level SELECT and INSERT.
--  - qr_tokens: the display reads the ACTIVE Token of the Ticket and reopens it (the digest, the envelope and its key
--    version), and the first issue writes one row. No column holds a plaintext (DB-TQR-002). entry_ticket_id and
--    lifecycle_state are also what ON CONFLICT infers ux_qr_tokens_entry_active from.
--  - consistency_review_cases: entry_ticket_id is the target of the REL-REC-023 Case, and the resolved Cases of the
--    Ticket are counted by it. The other columns the Case needs were granted by 0012, 0014 and 0023.
-- Not granted, on purpose:
--  - qr_tokens id, purpose, format_version, karaoke_ticket_id, issued_at and revoked_at for SELECT, and
--    karaoke_ticket_id, issued_at and revoked_at for INSERT: the display neither reads nor sets them.
--  - UPDATE, DELETE and TRUNCATE: the display never revokes, re-encrypts or removes a Token.
--  - Any other role and PUBLIC (SPEC-180 section 22.3-22.4).
--  - The grant option (SEC-DB-002): the runtime cannot pass a privilege on.

GRANT SELECT (entry_ticket_id, lifecycle_state, lookup_digest, protected_token_material, protection_key_version),
      INSERT (format_version, purpose, entry_ticket_id, lifecycle_state, lookup_digest, protected_token_material, protection_key_version)
  ON app.qr_tokens TO app_api_runtime;
GRANT SELECT (entry_ticket_id), INSERT (entry_ticket_id)
  ON app.consistency_review_cases TO app_api_runtime;
