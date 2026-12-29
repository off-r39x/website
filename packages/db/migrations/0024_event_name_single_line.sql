-- UCR-030-008: the stored-data defence of the Event name rule (SPEC-030 BR-EVT-006: the name holds no CR (U+000D) and no
-- LF (U+000A)), as the named CHECK ck_events_name_single_line of SPEC-100 section 13.1. The expression is the text of that
-- section. The constraint is added with validation (no NOT VALID, section 13.1 "NOT VALID のまま残さない"): the ADD
-- CONSTRAINT checks every stored row with the expression the constraint enforces (the SPEC-100 section 61 invariant
-- scan), and a single violating row fails it with 23514, which rolls back the whole migration transaction (no constraint
-- and no journal row are left), stops the deployment, and corrects no row. The CHECK is the last line of defence: the
-- Administrator API (SPEC-110 API-ADM-CNT-002) and the initial data command (SPEC-100 DB-SEED-003) refuse such a name
-- before they write. The existing ck_events_name (char_length(name) > 0) is not changed (a changed CHECK definition is
-- outside what the previous build's readiness accepts, SPEC-180 INF-HLT-006); no column, index or privilege changes and no
-- row is created or changed here.
--
-- The pattern is CR and LF only: other Cc, U+0085, U+2028, U+2029, surrounding white space and the length are not limited
-- by this CHECK (UCR-030-008, out of scope 1).

-- SPEC-100 section 13.1, SPEC-030 BR-EVT-006.
ALTER TABLE app.events
 ADD CONSTRAINT ck_events_name_single_line CHECK (name !~ '[\u000a\u000d]');
