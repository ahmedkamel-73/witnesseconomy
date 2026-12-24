// Witness model tests: three witnesses, hold, gas burn, reversal, penalties, expiry.
import { Miniflare } from 'miniflare';
import fs from 'node:fs';
import crypto from 'node:crypto';

const schema = fs.readFileSync('src/db/schema.sql', 'utf8');
const mf = new Miniflare({
  modules: true, scriptPath: 'dist/worker.js',
  modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }],
  compatibilityDate: '2024-11-01', compatibilityFlags: ['nodejs_compat'],
  d1Databases: ['DB'], kvNamespaces: ['SESSION_KV', 'RATE_LIMIT_KV', 'DAILY_REWARD_KV', 'EMAIL_OTP_KV'],
  r2Buckets: ['R2', 'KYC_BUCKET'], durableObjects: { P2POrderRoom: 'P2POrderRoom' },
  bindings: { ENV: 'test', BOOTSTRAP_ADMIN: 'true', ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef' },
});
const db = await mf.getD1Database('DB');
const sql = schema.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
for (const st of sql.split(';').map((s) => s.trim()).filter(Boolean)) {
  try { await db.exec(st.replace(/\n/g, ' ')); } catch (e) { console.log('schema:', String(e).slice(0, 90)); }
}
let pass = 0, fail = 0;
const check = (n, ok, extra) => { if (ok) { pass++; console.log('PASS ', n); } else { fail++; console.log('FAIL ', n, extra ? JSON.stringify(extra).slice(0, 240) : ''); } };
async function call(method, path, { token, body } = {}) {
  const h = {}; if (token) h.Authorization = `Bearer ${token}`;
  let payload; if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await mf.dispatchFetch('http://localhost' + path, { method, headers: h, body: payload });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json };
}
function b32(s) { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '').toUpperCase()) { const i = A.indexOf(c); if (i < 0) continue; bits += i.toString(2).padStart(5, '0'); } const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); }
function totp(secret) { const b = Buffer.alloc(8); b.writeUInt32BE(Math.floor(Date.now() / 1000 / 30), 4); const h = crypto.createHmac('sha1', b32(secret)).update(b).digest(); const o = h[h.length - 1] & 0x0f; return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0'); }

// genesis-shaped seed so the ledger invariant holds from the first row
await db.prepare("INSERT INTO transactions (tx_id, kind, note) VALUES ('seed','genesis','test seed')").run();
await db.prepare("UPDATE system_accounts SET balance=balance-300000000 WHERE code='mint'").run();
await db.prepare("UPDATE system_accounts SET balance=balance+260000000 WHERE code='platform_treasury'").run();
await db.prepare("UPDATE system_accounts SET balance=balance+40000000 WHERE code='witnesses_pool'").run();
for (const code of ['platform_treasury', 'witnesses_pool']) {
  await db.prepare("INSERT INTO ledger_entries (tx_id, account, delta, balance_after) SELECT 'seed', ?, balance, balance FROM system_accounts WHERE code=?").bind(code, code).run();
}
await db.prepare("INSERT INTO ledger_entries (tx_id, account, delta, balance_after) SELECT 'seed','mint',balance,balance FROM system_accounts WHERE code='mint'").run();

const users = {};
for (const name of ['sanad', 'payer', 'payee', 'payee2', 'payee3', 'wit1', 'wit2', 'wit3', 'outsider']) {
  const r = await call('POST', '/api/auth/register', { body: { username: name, email: `${name}@t.local`, password: 'Passw0rd!1' } });
  users[name] = { id: r.json.userId };
  if (!r.json.userId) console.log('register failed', name, r.status, r.json);
}
for (const name of Object.keys(users)) {
  const l = await call('POST', '/api/auth/login', { body: { username: name, password: 'Passw0rd!1' } });
  users[name].token = l.json.token;
}
// fund payer and the three witnesses from the treasury (a real ledger movement)
async function fund(userId, amount) {
  await db.prepare("INSERT INTO transactions (tx_id, kind, note) VALUES (?, 'seed_fund', 'test funding')").bind('f' + userId + '-' + amount).run();
  await db.prepare("UPDATE system_accounts SET balance=balance-? WHERE code='platform_treasury'").bind(amount).run();
  await db.prepare("UPDATE users SET balance=balance+? WHERE id=?").bind(amount, userId).run();
  await db.prepare("INSERT INTO ledger_entries (tx_id, user_id, account, delta, balance_after) SELECT ?, id, 'user', ?, balance FROM users WHERE id=?").bind('f' + userId + '-' + amount, amount, userId).run();
  await db.prepare("INSERT INTO ledger_entries (tx_id, account, delta, balance_after) SELECT ?, 'platform_treasury', ?, balance FROM system_accounts WHERE code='platform_treasury'").bind('f' + userId + '-' + amount, -amount).run();
}
await fund(users.payer.id, 1000);
await fund(users.outsider.id, 5);
for (const w of ['wit1', 'wit2', 'wit3']) { await fund(users[w].id, 100); await db.prepare("INSERT OR IGNORE INTO kyc_level1 (user_id, phone, verified, reward_claimed) VALUES (?,?,1,1)").bind(users[w].id, '+2010000' + users[w].id).run(); }
await db.prepare("INSERT OR IGNORE INTO kyc_level1 (user_id, phone, verified, reward_claimed) VALUES (?,?,1,1)").bind(users.payer.id, '+2010000999').run();

// admin (sanad) unlocks 2FA so the admin endpoints work
const setup = await call('POST', '/api/admin/2fa/setup', { token: users.sanad.token, body: {} });
await call('POST', '/api/admin/2fa/verify', { token: users.sanad.token, body: { code: totp(setup.json.secret) } });

// holds
for (const w of ['wit1', 'wit2', 'wit3']) {
  const h = await call('POST', '/api/witness/hold', { token: users[w].token, body: { amount: 40 } });
  check(`witness hold for ${w}`, h.status === 200 && h.json.hold === 40 && h.json.eligible === true, h.json);
}
const poor = await call('POST', '/api/witness/hold', { token: users.outsider.token, body: { amount: 5 } });
check('a 5 MSC hold does not make an eligible witness', poor.status === 200 && poor.json.eligible === false, poor.json);

// the operation
const accts = (await db.prepare('SELECT code, balance FROM system_accounts ORDER BY code').all()).results;
console.log('ACCOUNTS AFTER SEED:', JSON.stringify(accts));
const before = (await call('GET', '/api/economy/supply')).json;
const t1 = await call('POST', '/api/transfers/create', { token: users.payer.token, body: { toUserId: users.payee.id, amount: 100, note: 'test operation' } });
check('payer opens an operation', t1.status === 200 && t1.json.status === 'pending', t1.json);
const mid = (await call('GET', '/api/economy/supply')).json;
check('gas is burned (0.001)', Math.abs(mid.burned - before.burned - 0.001) < 1e-9, mid);
check('the amount sits in escrow', Math.abs(mid.escrow - before.escrow - 100) < 1e-9, mid);
check('minted did not move', mid.minted === before.minted, mid);
const bal = await call('GET', '/api/balance', { token: users.payer.token });
check('payer balance dropped by amount + gas', Math.abs(bal.json.balance - (1000 - 100.001)) < 1e-6, bal.json);
const payeeBal = await call('GET', '/api/balance', { token: users.payee.token });
check('payee cannot touch the money yet', payeeBal.json.balance === 0, payeeBal.json);

// guards
const selfAtt = await call('POST', '/api/witness/attest', { token: users.payer.token, body: { transferId: t1.json.transferId, verdict: 'valid' } });
check('payer cannot attest his own operation', selfAtt.status === 403, selfAtt.json);
const outsiderAtt = await call('POST', '/api/witness/attest', { token: users.outsider.token, body: { transferId: t1.json.transferId, verdict: 'valid' } });
check('outsider without a hold cannot attest', outsiderAtt.status === 403, outsiderAtt.json);

// three witnesses: two valid, one invalid
const small = await call('POST', '/api/transfers/create', { token: users.payer.token, body: { toUserId: users.payee.id, amount: 5 } });
check('a transfer under 30 MSC is refused', small.status === 400 && small.json.min === 30, small.json);
const cooldown = await call('POST', '/api/transfers/create', { token: users.payer.token, body: { toUserId: users.payee.id, amount: 40 } });
check('a second transfer to the same account inside 10 days is refused', cooldown.status === 429, cooldown.json);
const a1 = await call('POST', '/api/witness/attest', { token: users.wit1.token, body: { transferId: t1.json.transferId, verdict: 'valid' } });
check('first attestation counted', a1.status === 200 && a1.json.attestations === 1 && a1.json.status === 'pending', a1.json);
const dup = await call('POST', '/api/witness/attest', { token: users.wit1.token, body: { transferId: t1.json.transferId, verdict: 'invalid' } });
check('the same witness cannot attest twice', dup.status === 409, dup.json);
const a2 = await call('POST', '/api/witness/attest', { token: users.wit2.token, body: { transferId: t1.json.transferId, verdict: 'valid' } });
const a3 = await call('POST', '/api/witness/attest', { token: users.wit3.token, body: { transferId: t1.json.transferId, verdict: 'invalid' } });
check('third attestation settles the operation', a3.status === 200 && a3.json.status === 'attested', a3.json);
const afterValid = (await call('GET', '/api/economy/supply')).json;
check('escrow released after attestation', Math.abs(afterValid.escrow - before.escrow) < 1e-9, afterValid);
const payeeAfter = await call('GET', '/api/balance', { token: users.payee.token });
check('payee received the amount', Math.abs(payeeAfter.json.balance - 100) < 1e-9, payeeAfter.json);
const w1Bal = await call('GET', '/api/balance', { token: users.wit1.token });
check('honest witness paid 0.01 from the pool', Math.abs(w1Bal.json.balance - 60.01) < 1e-6, w1Bal.json);
const w3Bal = await call('GET', '/api/balance', { token: users.wit3.token });
check('wrong witness keeps no reward', Math.abs(w3Bal.json.balance - 60) < 1e-6, w3Bal.json);
const w3st = await call('GET', '/api/witness/status', { token: users.wit3.token });
check('wrong witness got strike 1 and lost 1 MSC of hold', w3st.json.strikes === 1 && Math.abs(w3st.json.hold - 39) < 1e-6, w3st.json);
const pen = await call('GET', '/api/admin/witness-penalties', { token: users.sanad.token });
check('penalty is recorded for the admin', pen.json.penalties.length === 1 && pen.json.penalties[0].amount === 1, pen.json.penalties);

// second operation: majority invalid -> reversal
const t2 = await call('POST', '/api/transfers/create', { token: users.payer.token, body: { toUserId: users.payee2.id, amount: 50 } });
const payerBefore = (await call('GET', '/api/balance', { token: users.payer.token })).json.balance;
await call('POST', '/api/witness/attest', { token: users.wit1.token, body: { transferId: t2.json.transferId, verdict: 'valid' } });
await call('POST', '/api/witness/attest', { token: users.wit2.token, body: { transferId: t2.json.transferId, verdict: 'invalid' } });
const r3 = await call('POST', '/api/witness/attest', { token: users.wit3.token, body: { transferId: t2.json.transferId, verdict: 'invalid' } });
check('two invalid votes reverse the operation', r3.status === 200 && r3.json.status === 'reversed', r3.json);
const payerAfter = (await call('GET', '/api/balance', { token: users.payer.token })).json.balance;
check('payer got the amount back', Math.abs(payerAfter - (payerBefore + 50)) < 1e-6, { payerBefore, payerAfter });
const w1st = await call('GET', '/api/witness/status', { token: users.wit1.token });
check('the wrong witness on a reversed operation is penalised', w1st.json.strikes === 1, w1st.json);

// expiry after 24h
const t3 = await call('POST', '/api/transfers/create', { token: users.payer.token, body: { toUserId: users.payee3.id, amount: 30 } });
await db.prepare("UPDATE transfers SET expires_at = datetime('now','-1 hours') WHERE id=?").bind(t3.json.transferId).run();
const payerPreExpire = (await call('GET', '/api/balance', { token: users.payer.token })).json.balance;
await call('GET', '/api/witness/queue', { token: users.wit2.token });
const exp = await db.prepare('SELECT status FROM transfers WHERE id=?').bind(t3.json.transferId).first();
check('an unattested operation expires', exp.status === 'expired', exp);
const payerPostExpire = (await call('GET', '/api/balance', { token: users.payer.token })).json.balance;
check('expiry returns the money to the payer', Math.abs(payerPostExpire - (payerPreExpire + 30)) < 1e-6, { payerPreExpire, payerPostExpire });

// daily limit
await db.prepare("INSERT INTO witness_daily (witness_id, day, attestations) VALUES (?, date('now','+2 hours'), 5) ON CONFLICT(witness_id, day) DO UPDATE SET attestations=5").bind(users.wit2.id).run();
const t4 = await call('POST', '/api/transfers/create', { token: users.wit1.token, body: { toUserId: users.payee.id, amount: 30 } });
const limit = await call('POST', '/api/witness/attest', { token: users.wit2.token, body: { transferId: t4.json.transferId, verdict: 'valid' } });
check('the fifth attestation of the day is the last', limit.status === 429, limit.json);

// ledger invariants
const audit = await call('GET', '/api/admin/ledger/check', { token: users.sanad.token });
check('ledger balanced with pending money in escrow', audit.json.balanced === true && audit.json.supply.matches === true, audit.json.supply);
const health = await call('GET', '/api/health');
check('health reports the package version', health.json.version === '9.9.6', health.json);
console.log(`\n${pass} passed, ${fail} failed`);
await mf.dispose();
process.exit(fail ? 1 : 0);
