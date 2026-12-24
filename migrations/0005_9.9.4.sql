-- Witness Economy 9.9.4 - identity attestation, encrypted phones, device limits.
-- Additive. Existing rows are only rewritten by the phone encryption step, which
-- the app runs once from POST /api/admin/kyc/encrypt-phones (it reports the count).
ALTER TABLE kyc_level1 ADD COLUMN phone_hmac TEXT;
ALTER TABLE users ADD COLUMN signup_reward_paid REAL NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN signup_reward_held INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN device_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_kyc_phone_hmac ON kyc_level1(phone_hmac) WHERE phone_hmac IS NOT NULL;
-- kyc_attestations, device_accounts and auto_actions are created by the worker
-- itself (ensureWitnessSchema) and by src/db/schema.sql on a fresh database.
