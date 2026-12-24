-- Witness Economy 9.9.3 - witness model. Additive only: new tables, one new
-- system account, no column is dropped and no row is rewritten.
INSERT OR IGNORE INTO system_accounts (code, balance) VALUES
  ('witnesses_pool', 0), ('reserve_pool', 0), ('witness_hold', 0);
-- the five tables live in src/db/schema.sql (transfers, attestations,
-- witness_daily, witness_holds, witness_penalties) and are created there with
-- CREATE TABLE IF NOT EXISTS, so a restore of this file plus the schema is enough.
