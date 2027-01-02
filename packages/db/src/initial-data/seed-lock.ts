// SPEC-100 DB-SEED-002: the transaction advisory lock of the initial data seed. The seed takes it before it counts and inserts;
// API-ADM-ENT-SALES-003 takes the same one before it reads the currencies of the other sales settings (SPEC-110 section 48.1).
export const SEED_XACT_LOCK = "SELECT pg_advisory_xact_lock(hashtext('app:initial-data-seed'))";
