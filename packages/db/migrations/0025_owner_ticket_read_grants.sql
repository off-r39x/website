-- PR-L1-5b: runtime privileges for the owner's Entry Ticket list and detail (SPEC-110 section 33 API-TKT-001 /
-- API-TKT-002, UCR-110-034; plan 20261230-l1-5b-owner-ticket-read, step C2).
-- Grants only: no table, column, constraint, index or sequence changes (expand-only, SPEC-100 section 60), so the
-- required catalog (schema-contract.json, which records no ACL) is unchanged and a build that bundles an earlier
-- migration set stays Ready (INF-HLT-006). SPEC-100 section 57 / section 67 item 35: privileges are managed by versioned
-- SQL migrations.
--
-- SEC-DB-001 / SEC-DB-003 / SPEC-100 section 53 / SPEC-180 section 22.2: only app_api_runtime gets access, and only
-- column-level SELECT. owner_profile_id is the owner condition of both reads (DB-SEC-001); id is not answered, it is
-- what the Check-in is correlated on (entry_checkins.entry_ticket_id), and a column named in a WHERE or a JOIN needs
-- SELECT too. Already granted and not repeated: SELECT of public_ref, order_id, order_item_id and issuance_ordinal on
-- entry_tickets (0013), and table-level SELECT on orders, order_items, entry_sales_allocations,
-- entry_ticket_offerings and business_profiles (0001, 0003, 0011). Not granted, on purpose:
--  - entry_tickets valid_from, valid_until, state_changed_at and order_purpose: neither read answers or uses them.
--  - entry_checkins staff_profile_id, staff_role_assignment_id, created_at and id: the Staff and Role Assignment are
--    never shown to the owner.
--  - Anything on qr_tokens (DB-TQR-002): the QR display is API-TKT-003, not these reads.
--  - INSERT, UPDATE, DELETE and TRUNCATE (both Operations are read only).
--  - Any other role and PUBLIC (SPEC-180 section 22.3-22.4).
--  - The grant option (SEC-DB-002): the runtime cannot pass a privilege on.

GRANT SELECT (id, owner_profile_id, state, issued_at) ON app.entry_tickets TO app_api_runtime;
GRANT SELECT (entry_ticket_id, checked_in_at) ON app.entry_checkins TO app_api_runtime;
