-- PR-SL-2 (UCR-030-005, UCR-030-006): the stored-data defence of the sale name rule (SPEC-030 BR-SAL-010) and the amount
-- limit (BR-SAL-011), as the ten named CHECK constraints of SPEC-100 DB-SAL-003 (four) and DB-MNY-003 (six). The
-- expressions are the text of those rules. Each constraint is added with validation (no NOT VALID, DB-SAL-003 /
-- DB-MNY-003 "NOT VALID のまま残さない"): the ADD CONSTRAINT checks every stored row with the same expression the
-- constraint enforces (the SPEC-100 section 61 invariant scan), and a single violating row fails it with 23514, which
-- rolls back the whole migration transaction (no constraint and no journal row are left), stops the deployment, and
-- corrects no row (BR-SAL-002, SPEC-070 PAY-ORD-008). The CHECKs are the last line of defence: the purchase-start
-- transaction, the initial-data seed and the admin API validate before they write (SPEC-110 section 28, DB-SEED-003),
-- so a 23514 from here is never turned into an input error (SPEC-110 section 50). The existing >= 0 CHECKs, the columns,
-- the indexes and the privileges are unchanged; no row is created or changed here.
--
-- char_length counts Unicode code points (the database encoding is UTF8). The second pattern is Unicode General
-- Category Cc without U+0000, which text cannot hold. The third and fourth patterns are the 25 code points that
-- ECMAScript String.prototype.trim() removes, so a value equals its trimmed value; together with the length they refuse
-- a value of spaces only. Well-formedness is not expressed here (UTF-8 text cannot hold a surrogate code point).

-- SPEC-100 section 15.1, DB-SAL-003, DB-MNY-003.
ALTER TABLE app.entry_ticket_offerings
 ADD CONSTRAINT ck_entry_ticket_offerings_name CHECK (
  char_length(name) BETWEEN 1 AND 200
  AND name !~ '[\u0001-\u001f\u007f-\u009f]'
  AND name !~ '^[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
  AND name !~ '[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]$'
 ),
 ADD CONSTRAINT ck_entry_ticket_offerings_unit_amount_limit CHECK (unit_amount <= 99999999);

-- SPEC-100 section 15.2, DB-SAL-003, DB-MNY-003.
ALTER TABLE app.karaoke_sales_configurations
 ADD CONSTRAINT ck_karaoke_sales_configurations_name CHECK (
  char_length(name) BETWEEN 1 AND 200
  AND name !~ '[\u0001-\u001f\u007f-\u009f]'
  AND name !~ '^[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
  AND name !~ '[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]$'
 ),
 ADD CONSTRAINT ck_karaoke_sales_configurations_unit_amount_limit CHECK (unit_amount <= 99999999);

-- SPEC-100 section 15.3, DB-SAL-003, DB-MNY-003.
ALTER TABLE app.goods
 ADD CONSTRAINT ck_goods_name CHECK (
  char_length(name) BETWEEN 1 AND 200
  AND name !~ '[\u0001-\u001f\u007f-\u009f]'
  AND name !~ '^[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
  AND name !~ '[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]$'
 ),
 ADD CONSTRAINT ck_goods_unit_amount_limit CHECK (unit_amount <= 99999999);

-- SPEC-100 section 17, DB-SAL-003, DB-MNY-003. line_total_amount is the stored generated column
-- unit_amount * quantity::bigint; with unit_amount <= 99999999 and an integer quantity it stays inside bigint, so an
-- over-limit line fails this CHECK (23514) and not the generated-column arithmetic (22003).
ALTER TABLE app.order_items
 ADD CONSTRAINT ck_order_items_item_name_snapshot CHECK (
  char_length(item_name_snapshot) BETWEEN 1 AND 200
  AND item_name_snapshot !~ '[\u0001-\u001f\u007f-\u009f]'
  AND item_name_snapshot !~ '^[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
  AND item_name_snapshot !~ '[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]$'
 ),
 ADD CONSTRAINT ck_order_items_unit_amount_limit CHECK (unit_amount <= 99999999),
 ADD CONSTRAINT ck_order_items_line_total_amount_limit CHECK (line_total_amount <= 99999999);

-- SPEC-100 section 16, DB-MNY-003.
ALTER TABLE app.orders
 ADD CONSTRAINT ck_orders_total_amount_limit CHECK (total_amount <= 99999999);
