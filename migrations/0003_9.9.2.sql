-- Witness Economy 9.9.2 - additive migration for a database created by 9.9.1.
-- Nothing is dropped and no existing row is rewritten. The three ALTERs fail with
-- "duplicate column name" if they were already applied; skip those lines then.
-- The app also applies this itself from /api/admin/* (ensureAdminSchema), so running
-- this file by hand is only needed for a fresh restore.
ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN suspended_reason TEXT;
ALTER TABLE users ADD COLUMN suspended_at DATETIME;
INSERT OR IGNORE INTO system_accounts (code, balance) VALUES ('platform_treasury', 0), ('rewards_pool', 0);
