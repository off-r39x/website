-- PR-L1-4b-0: runtime privileges for the Entry purchase confirmation transaction (PR-L1-4b): the Allocation commit, the
-- Ticket issuance, the CONFIRMED move, the Order Confirmation request and the Webhook Receipt result, committed together
-- (SPEC-110 section 32 step 15, the Business Confirmation transaction of section 32.1, and step 16, the Receipt result;
-- SPEC-070 section 17.1, SPEC-120 section 8.2 / 8.3, DB-PAY-005, DB-ENT-001, DB-TQR-001, DB-XFN-001; plan
-- 20261226-l1-4b-confirm-entry-purchase section 3.7, "the confirmed list"). "Plan step n" below is a step of the plan's
-- section 1.1 (steps 1-8 run inside SPEC-110 section 32 step 15; plan step 9 is SPEC-110 section 32 step 16).
-- Grants only: no table, column, constraint, index or sequence changes (expand-only, SPEC-100 section 60), so the
-- required catalog (schema-contract.json, which records no ACL) is unchanged and a build that bundles an earlier
-- migration set stays Ready (INF-HLT-006). SPEC-100 section 57 / section 67 item 35: privileges are managed by versioned
-- SQL migrations. 0013, 0016 and 0017 announced these privileges as the ones L1-4 / PR-L1-4b adds.
--
-- SEC-DB-001 / SEC-DB-003 / SPEC-100 section 53 / SPEC-180 section 22.2: only app_api_runtime gets access, and only
-- column-level privileges. A column-level UPDATE also lets the role take FOR UPDATE row locks (orders,
-- entry_sales_allocations and webhook_receipts already allow them through 0013 and 0017). The role guards which columns
-- can be written, not their values: the repository decides the state and the CHECKs are the last defence. Already
-- granted and not repeated: table-level SELECT on orders and entry_sales_allocations (0011), SELECT of the four Ticket
-- columns the RETURNING names (0013), SELECT of the Binding's order, activity and Session (0013, 0015), SELECT of the
-- Notification Request's source Order, type and state (0013), and SELECT / UPDATE of the Receipt's updated_at (0017);
-- table-level SELECT / UPDATE on entry_ticket_offerings, events and business_profiles (0001, 0003). Not granted, on
-- purpose:
--  - payment_bindings UPDATE of any column, and SELECT of stripe_payment_intent_id and stripe_charge_id: when and from
--    what the Stripe identifiers, the completion time and the receipt URL are written is decided by a separate UCR (plan
--    Q6, U-2); the confirmation does not deactivate the Binding.
--  - entry_tickets INSERT of valid_from and valid_until (plan Q5: they stay NULL; the check-in window is the Offering's,
--    reached through the foreign keys), of public_ref, issued_at and state_changed_at (database defaults) and of id
--    (identity); any Ticket UPDATE, and SELECT of columns beyond 0013 (the RETURNING names only those).
--  - notification_requests INSERT of source_reservation_id (always NULL for an Entry confirmation), sent_at, created_at
--    and updated_at, any UPDATE (the email worker's, SPEC-120), and SELECT of sent_at and the times.
--  - consistency_review_cases: the Case of a confirmation that cannot complete waits for the specification PR that fixes
--    its key and target columns (plan U-1); its privileges come with the PR-L1-4b migration if 0012 / 0014 do not cover
--    them.
--  - orders and entry_sales_allocations: no column beyond confirmed_at and committed_at (the money, the owner, the
--    purpose and the identity stay fixed).
--  - webhook_receipts: no column beyond the three result columns (the Event ID, the digest and the snapshot never change).
--  - DELETE and TRUNCATE for every role (DB-FK-004, SPEC-100 section 12, SPEC-180 section 22.2): history is never removed.
--  - Any other role and PUBLIC (SPEC-180 section 22.3-22.4). app_reconciliation_runtime gets what the confirmation of an
--    unknown result needs from the PR-L1-4d migration, not here.
--  - Sequence privileges: identity values are generated without them.
--  - The grant option (SEC-DB-002): the runtime cannot pass a privilege on.

-- Plan step 7 (SPEC-110 section 32 step 15): the CONFIRMED move writes confirmed_at with state and updated_at (0013);
-- ck_orders_confirmed_at pairs them.
GRANT UPDATE (confirmed_at) ON app.orders TO app_api_runtime;
-- Plan step 5 (SPEC-110 section 32 step 15): HELD -> COMMITTED writes committed_at with state (0013);
-- ck_entry_sales_allocations_state_times pairs them.
GRANT UPDATE (committed_at) ON app.entry_sales_allocations TO app_api_runtime;
-- Plan step 6 (SPEC-110 section 32 step 15): one VALID Ticket per ordinal 1..N of the Order Item (DB-TQR-001);
-- RETURNING names the 0013 columns only.
GRANT INSERT (order_id, order_item_id, order_purpose, owner_profile_id, issuance_ordinal, state)
  ON app.entry_tickets TO app_api_runtime;
-- Plan step 1 and the amount check of plan section 3.4 (SPEC-110 section 32 step 15): the Binding of the Session, with
-- the amount and currency it was created for.
GRANT SELECT (amount_total, currency) ON app.payment_bindings TO app_api_runtime;
-- Plan step 8 (SPEC-110 section 32 step 15): INSERT ... ON CONFLICT (business_cause_key) DO NOTHING of the Order
-- Confirmation request (DB-XFN-001), and the recheck of a row of the same Business Cause (SPEC-120 section 8.3:
-- recipient, source and render context).
GRANT INSERT (business_cause_key, notification_type, recipient_profile_id, source_order_id, state, render_context)
  ON app.notification_requests TO app_api_runtime;
GRANT SELECT (business_cause_key, recipient_profile_id, source_reservation_id, render_context)
  ON app.notification_requests TO app_api_runtime;
-- Plan step 9 (SPEC-110 section 32 step 16): the Receipt result and its other columns in the same statement as
-- updated_at (0017), in the confirmation transaction (DB-PAY-005).
GRANT UPDATE (processing_state, processed_at, last_error_code) ON app.webhook_receipts TO app_api_runtime;
