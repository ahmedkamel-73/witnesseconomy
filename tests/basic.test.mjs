// Unit tests. Run with: npm test
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { generateTOTP, verifyTOTP, generateTOTPSecret } from '../src/utils/totp.ts';
import { round6 } from '../src/utils/ledger.ts';
import { isValidEmail, sanitizeUsername, MSC_MAX_WALLET, MSC_MAX_TOTAL_SUPPLY } from '../src/utils/validation.ts';

describe('TOTP', () => {
  it('matches the RFC 6238 SHA-1 test vector', async () => {
    // secret "12345678901234567890" in base32, T = 59s -> 287082 (6 digits)
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    assert.strictEqual(await generateTOTP(secret, 30, 6, 59000), '287082');
  });
  it('accepts the current code and rejects a wrong one', async () => {
    const secret = generateTOTPSecret();
    const code = await generateTOTP(secret);
    assert.strictEqual(await verifyTOTP(secret, code), true);
    assert.strictEqual(await verifyTOTP(secret, '000000' === code ? '111111' : '000000'), false);
  });
  it('generates a 32 character base32 secret', () => {
    assert.match(generateTOTPSecret(), /^[A-Z2-7]{32}$/);
  });
});

describe('Ledger math', () => {
  it('rounds to six decimals', () => {
    assert.strictEqual(round6(0.1 + 0.2), 0.3);
    assert.strictEqual(round6(0.0000004), 0);
  });
  it('keeps staking rewards exact enough to balance', () => {
    const principal = 100;
    const reward = round6(principal * 0.12 * (7 / 365));
    assert.strictEqual(Math.abs(round6(reward + principal - principal - reward)), 0);
  });
});

describe('Validation', () => {
  it('accepts normal emails and rejects junk', () => {
    assert.strictEqual(isValidEmail('a@b.co'), true);
    assert.strictEqual(isValidEmail('nope'), false);
  });
  it('strips unsafe characters from usernames', () => {
    assert.strictEqual(sanitizeUsername('ah<m>ed!'), 'ahmed');
  });
  it('keeps the MSC limits at 300k per wallet and 300M total', () => {
    assert.strictEqual(MSC_MAX_WALLET, 300000);
    assert.strictEqual(MSC_MAX_TOTAL_SUPPLY, 300000000);
  });
});

describe('Schema', () => {
  const sql = fs.readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8');
  it('has no expression inside a UNIQUE constraint (SQLite/D1 reject those)', () => {
    assert.strictEqual(/UNIQUE\s*\([^)]*date\s*\(/i.test(sql), false);
  });
  it('defines the tables the code uses', () => {
    for (const t of ['users', 'ledger_entries', 'transactions', 'system_accounts', 'p2p_offers', 'p2p_orders', 'daily_claims', 'dev_pool', 'ad_networks', 'disputes', 'dispute_votes', 'kyc_level1', 'kyc_level2', 'password_resets', 'admin_totp_secrets']) {
      assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\b`), `${t} missing`);
    }
  });
  it('has the columns admin.ts and kyc.ts rely on', () => {
    assert.match(sql, /severity TEXT/);
    assert.match(sql, /witness_id INTEGER/);
    assert.match(sql, /reviewed_at DATETIME/);
  });
});
