// 9.9.4: identity attestation by three witnesses, encrypted phone, installments, device limit.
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
  try { await db.exec(st.replace(/\n/g, ' ')); } catch (e) { console.log('schema:', String(e).slice(0, 80)); }
}
let pass = 0, fail = 0;
const check = (n, ok, extra) => { if (ok) { pass++; console.log('PASS ', n); } else { fail++; console.log('FAIL ', n, extra ? JSON.stringify(extra).slice(0, 220) : ''); } };
async function call(method, path, { token, body, form } = {}) {
  const h = {}; if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form; else if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await mf.dispatchFetch('http://localhost' + path, { method, headers: h, body: payload });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}
function b32(s) { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '').toUpperCase()) { const i = A.indexOf(c); if (i < 0) continue; bits += i.toString(2).padStart(5, '0'); } const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); }
function totp(secret) { const b = Buffer.alloc(8); b.writeUInt32BE(Math.floor(Date.now() / 1000 / 30), 4); const h = crypto.createHmac('sha1', b32(secret)).update(b).digest(); const o = h[h.length - 1] & 0x0f; return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0'); }

// seed the fixed supply the way genesis does
await db.prepare("INSERT INTO transactions (tx_id, kind, note) VALUES ('seed','genesis','test seed')").run();
await db.prepare("UPDATE system_accounts SET balance=balance-300000000 WHERE code='mint'").run();
await db.prepare("UPDATE system_accounts SET balance=balance+259000000 WHERE code='platform_treasury'").run();
await db.prepare("UPDATE system_accounts SET balance=balance+40000000 WHERE code='witnesses_pool'").run();
await db.prepare("UPDATE system_accounts SET balance=balance+1000000 WHERE code='rewards_pool'").run();
for (const code of ['platform_treasury', 'witnesses_pool', 'rewards_pool']) {
  await db.prepare("INSERT INTO ledger_entries (tx_id, account, delta, balance_after) SELECT 'seed', ?, balance, balance FROM system_accounts WHERE code=?").bind(code, code).run();
}
await db.prepare("INSERT INTO ledger_entries (tx_id, account, delta, balance_after) SELECT 'seed','mint',balance,balance FROM system_accounts WHERE code='mint'").run();

async function fund(userId, amount) {
  const tx = 'f' + userId + '-' + amount;
  await db.prepare("INSERT INTO transactions (tx_id, kind, note) VALUES (?, 'seed_fund', 'test funding')").bind(tx).run();
  await db.prepare("UPDATE system_accounts SET balance=balance-? WHERE code='platform_treasury'").bind(amount).run();
  await db.prepare("UPDATE users SET balance=balance+? WHERE id=?").bind(amount, userId).run();
  await db.prepare("INSERT INTO ledger_entries (tx_id, user_id, account, delta, balance_after) SELECT ?, id, 'user', ?, balance FROM users WHERE id=?").bind(tx, amount, userId).run();
  await db.prepare("INSERT INTO ledger_entries (tx_id, account, delta, balance_after) SELECT ?, 'platform_treasury', ?, balance FROM system_accounts WHERE code='platform_treasury'").bind(tx, -amount).run();
}

const users = {};
for (const name of ['sanad', 'subject', 'wit1', 'wit2', 'wit3']) {
  const r = await call('POST', '/api/auth/register', { body: { username: name, email: `${name}@t.local`, password: 'Passw0rd!1', deviceId: 'dev-' + name } });
  users[name] = { id: r.json.userId };
  const l = await call('POST', '/api/auth/login', { body: { username: name, password: 'Passw0rd!1' } });
  users[name].token = l.json.token;
}
const setup = await call('POST', '/api/admin/2fa/setup', { token: users.sanad.token, body: {} });
await call('POST', '/api/admin/2fa/verify', { token: users.sanad.token, body: { code: totp(setup.json.secret) } });

for (const w of ['wit1', 'wit2', 'wit3']) {
  await fund(users[w].id, 60);
  await db.prepare("INSERT OR IGNORE INTO kyc_level1 (user_id, phone, verified, reward_claimed) VALUES (?,?,1,1)").bind(users[w].id, '+20111' + users[w].id).run();
  const h = await call('POST', '/api/witness/hold', { token: users[w].token, body: { amount: 40 } });
  check(`hold for ${w}`, h.status === 200 && h.json.eligible === true, h.json);
}

// ---- device limit ----
const devs = [];
for (let i = 0; i < 4; i++) {
  devs.push(await call('POST', '/api/auth/register', { body: { username: 'dev' + i, email: `dev${i}@t.local`, password: 'Passw0rd!1', deviceId: 'same-device' } }));
}
check('three accounts per device are allowed', devs[2].status === 200, devs[2].json);
check('the fourth account on the same device is refused', devs[3].status === 403 && devs[3].json.code === 'DEVICE_LIMIT', devs[3].json);

// ---- phone stored encrypted ----
await db.prepare("INSERT OR REPLACE INTO email_verifications (user_id, email, verified, verified_at) VALUES (?,?,1,CURRENT_TIMESTAMP)").bind(users.subject.id, 'subject@t.local').run();
const start = await call('POST', '/api/kyc/level1/start', { token: users.subject.token, body: { phone: '+201234567890' } });
check('phone verification starts', start.status === 200, start.json);
const otpRow = JSON.parse(await (await mf.getKVNamespace('EMAIL_OTP_KV')).get(`phoneotp:${users.subject.id}`));
const ver = await call('POST', '/api/kyc/level1/verify', { token: users.subject.token, body: { code: otpRow.code } });
check('phone verified', ver.status === 200 && ver.json.level === 1, ver.json);
check('no lump-sum signup reward at verification', ver.json.reward === 0, ver.json);
const row = await db.prepare('SELECT phone, phone_hmac FROM kyc_level1 WHERE user_id=?').bind(users.subject.id).first();
check('phone is stored encrypted', String(row.phone).startsWith('enc:v1:') && !String(row.phone).includes('1234567890'), row.phone.slice(0, 20));
check('a blind index is stored', !!row.phone_hmac && row.phone_hmac.length === 64, row.phone_hmac);
const status = await call('GET', '/api/kyc/status', { token: users.subject.token });
check('the API only shows a masked phone', status.json.level1 && /\*/.test(status.json.level1.phone) && !status.json.level1.phone.includes('1234567890'), status.json.level1);

// ---- signup reward installments ----
await fund(users.subject.id, 50);
const before = (await call('GET', '/api/balance', { token: users.subject.token })).json.balance;
const t1 = await call('POST', '/api/transfers/create', { token: users.subject.token, body: { toUserId: users.wit1.id, amount: 30, note: 'installment test' } });
check('first activity pays a 2 MSC installment', t1.status === 200 && t1.json.signup_installment && t1.json.signup_installment.paid === 2, t1.json.signup_installment);
const after = (await call('GET', '/api/balance', { token: users.subject.token })).json.balance;
check('the payer received exactly 2 MSC of signup reward', Math.abs((after - before) - (2 - 30 - 0.001)) < 1e-6, { before, after });

// ---- identity attestation ----
const form = new FormData();
form.append('type', 'front');
form.append('idNumber', '29801011234567');
form.append('fullName', 'Test Subject');
form.append('file', new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'id.png', { type: 'image/png' }));
const up = await call('POST', '/api/kyc/level2/upload', { token: users.subject.token, form });
check('identity document uploaded', up.status === 200, up.json);
const idRow = await db.prepare('SELECT id_number, full_name FROM kyc_level2 WHERE user_id=?').bind(users.subject.id).first();
check('the national id is stored encrypted', String(idRow.id_number || '').startsWith('enc:v1:') && !String(idRow.id_number).includes('29801011234567'), String(idRow.id_number).slice(0, 18));

const q = await call('GET', '/api/witness/kyc-queue', { token: users.wit1.token });
check('the submission shows up in the witness queue', q.status === 200 && q.json.queue.some((x) => x.user_id === users.subject.id), q.json.queue);
const own = await call('POST', '/api/witness/kyc-attest', { token: users.subject.token, body: { userId: users.subject.id, verdict: 'valid' } });
check('nobody attests their own identity', own.status === 403, own.json);
const a1 = await call('POST', '/api/witness/kyc-attest', { token: users.wit1.token, body: { userId: users.subject.id, verdict: 'valid' } });
const a2 = await call('POST', '/api/witness/kyc-attest', { token: users.wit2.token, body: { userId: users.subject.id, verdict: 'valid' } });
check('two attestations leave it pending', a2.status === 200 && a2.json.status === 'pending', a2.json);
const a3 = await call('POST', '/api/witness/kyc-attest', { token: users.wit3.token, body: { userId: users.subject.id, verdict: 'invalid' } });
check('three witnesses approve the identity', a3.status === 200 && a3.json.decided && a3.json.decided.approved === true, a3.json);
const subj = await db.prepare('SELECT kyc_level FROM users WHERE id=?').bind(users.subject.id).first();
check('the subject is now KYC level 2', Number(subj.kyc_level) === 2, subj);
const k2 = await db.prepare('SELECT status, verified FROM kyc_level2 WHERE user_id=?').bind(users.subject.id).first();
check('the submission is marked approved', k2.status === 'approved' && Number(k2.verified) === 1, k2);
const w3 = await db.prepare('SELECT strikes FROM witness_holds WHERE user_id=?').bind(users.wit3.id).first();
check('the dissenting witness is penalised', Number(w3.strikes) === 1, w3);
const rep = await call('GET', '/api/witness/status', { token: users.wit1.token });
check('reputation is reported', rep.json.reputation === 100 && rep.json.attestations_total >= 1, rep.json);

// ---- a second submission rejected by two witnesses ----
for (const n of ['reject1']) {
  const r = await call('POST', '/api/auth/register', { body: { username: n, email: `${n}@t.local`, password: 'Passw0rd!1', deviceId: 'dev-' + n } });
  users[n] = { id: r.json.userId };
  const l = await call('POST', '/api/auth/login', { body: { username: n, password: 'Passw0rd!1' } });
  users[n].token = l.json.token;
}
await db.prepare("INSERT OR REPLACE INTO email_verifications (user_id, email, verified, verified_at) VALUES (?,?,1,CURRENT_TIMESTAMP)").bind(users.reject1.id, 'reject1@t.local').run();
await db.prepare("INSERT OR IGNORE INTO kyc_level1 (user_id, phone, verified, reward_claimed) VALUES (?,?,1,1)").bind(users.reject1.id, '+20177' + users.reject1.id).run();
const f2 = new FormData();
f2.append('type', 'front');
f2.append('file', new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'bad.png', { type: 'image/png' }));
await call('POST', '/api/kyc/level2/upload', { token: users.reject1.token, form: f2 });
await call('POST', '/api/witness/kyc-attest', { token: users.wit1.token, body: { userId: users.reject1.id, verdict: 'invalid' } });
await call('POST', '/api/witness/kyc-attest', { token: users.wit2.token, body: { userId: users.reject1.id, verdict: 'invalid' } });
const rej = await call('POST', '/api/witness/kyc-attest', { token: users.wit3.token, body: { userId: users.reject1.id, verdict: 'valid' } });
check('two invalid votes reject the submission', rej.json.decided && rej.json.decided.approved === false, rej.json);
const r1 = await db.prepare('SELECT status FROM kyc_level2 WHERE user_id=?').bind(users.reject1.id).first();
check('the rejected submission is marked rejected', r1.status === 'rejected', r1);

// ---- admin migration endpoint ----
await db.prepare("UPDATE kyc_level1 SET phone='+201999999999', phone_hmac=NULL WHERE user_id=?").bind(users.wit1.id).run();
const mig = await call('POST', '/api/admin/kyc/encrypt-phones', { token: users.sanad.token, body: {} });
check('the phone migration encrypts the plaintext row', mig.status === 200 && mig.json.encrypted >= 1, mig.json);
const fixed = await db.prepare('SELECT phone, phone_hmac FROM kyc_level1 WHERE user_id=?').bind(users.wit1.id).first();
check('the migrated row is encrypted with a blind index', String(fixed.phone).startsWith('enc:v1:') && !!fixed.phone_hmac, fixed);

const audit = await call('GET', '/api/admin/ledger/check', { token: users.sanad.token });
check('ledger balanced after all of it', audit.json.balanced === true && audit.json.supply.matches === true, audit.json.supply);
console.log(`\n${pass} passed, ${fail} failed`);
await mf.dispose();
process.exit(fail ? 1 : 0);
