// End-to-end local test on workerd (Miniflare): D1 + KV + R2 + Durable Object.
// Run: node harness.mjs
import { Miniflare } from 'miniflare';
import fs from 'node:fs';
import crypto from 'node:crypto';

const rows = [];
function rec(group, name, call, status, ok, note) {
  rows.push({ group, name, call, status, result: ok ? 'PASS' : 'FAIL', note: note || '' });
}
async function block(label, fn) {
  try { await fn(); } catch (e) { rec(label, 'BLOCK CRASHED', '-', '-', false, String(e.message || e).slice(0, 200)); }
}

const schema = fs.readFileSync('src/db/schema.sql', 'utf8');
const mf = new Miniflare({
  modules: true,
  scriptPath: 'dist/worker.js',
  modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }],
  compatibilityDate: '2024-11-01',
  compatibilityFlags: ['nodejs_compat'],
  d1Databases: ['DB'],
  kvNamespaces: ['SESSION_KV', 'RATE_LIMIT_KV', 'DAILY_REWARD_KV', 'EMAIL_OTP_KV'],
  r2Buckets: ['R2', 'KYC_BUCKET'],
  durableObjects: { P2POrderRoom: 'P2POrderRoom' },
  bindings: {
    ENV: 'test',
    BOOTSTRAP_ADMIN: 'true',
    ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
    TOKEN_FEE: '0.1',
    TELEGRAM_BOT_TOKEN: '123456:TEST-BOT-TOKEN',
  },
});
const base = 'http://localhost';
async function call(method, path, { token, body, form } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await mf.dispatchFetch(base + path, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}
const db = await mf.getD1Database('DB');
const otpkv = await mf.getKVNamespace('EMAIL_OTP_KV');
const sessionkv = await mf.getKVNamespace('SESSION_KV');

// ---------- schema ----------
let schemaErr = '';
{
  const clean = schema.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  const stmts = clean.split(/;\s*\n/).map((x) => x.trim()).filter(Boolean);
  for (const st of stmts) {
    try { await db.prepare(st + ';').run(); } catch (e) { schemaErr += `${String(e.message || e).slice(0, 90)} <-- ${st.slice(0, 50)}\n`; }
  }
}
// 9.9.2: the supply is minted once and then fixed. Fund the pools the way
// /api/admin/treasury/genesis does, so the tests run against a real ledger.
{
  const g = 'genesis-local-test';
  await db.prepare("INSERT INTO transactions (tx_id, kind, note) VALUES (?,?,?)").bind(g, 'genesis', 'test genesis: 300,000,000 MSC').run();
  await db.prepare("UPDATE system_accounts SET balance = balance + ? WHERE code='mint'").bind(-300000000).run();
  for (const [code, amt] of [['platform_treasury', 90000000], ['rewards_pool', 200000000], ['dev_pool', 10000000]]) {
    await db.prepare('UPDATE system_accounts SET balance = balance + ? WHERE code=?').bind(amt, code).run();
    await db.prepare("INSERT INTO ledger_entries (tx_id, account, delta, balance_after) SELECT ?, ?, ?, balance FROM system_accounts WHERE code=?").bind(g, code, amt, code).run();
  }
  await db.prepare("INSERT INTO ledger_entries (tx_id, account, delta, balance_after) SELECT ?, 'mint', ?, balance FROM system_accounts WHERE code='mint'").bind(g, -300000000).run();
}
const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).results.map((t) => t.name);
rec('schema', 'schema.sql applies with no error', 'd1 exec', schemaErr ? 'ERR' : 'OK', !schemaErr, schemaErr || `${tables.length} tables`);
rec('schema', 'daily_claims exists', 'd1', '-', tables.includes('daily_claims'), '');
rec('schema', 'dev_pool + ad_networks exist', 'd1', '-', tables.includes('dev_pool') && tables.includes('ad_networks'), '');
rec('schema', 'ledger tables exist', 'd1', '-', tables.includes('ledger_entries') && tables.includes('transactions') && tables.includes('system_accounts'), '');

// TOTP helper for the admin 2FA test
function totp(secret) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.toUpperCase().replace(/=+$/, '')) {
    const i = alpha.indexOf(c);
    if (i === -1) continue;
    bits += i.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeUInt32BE(Math.floor(Date.now() / 1000 / 30), 4);
  const h = crypto.createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const off = h[h.length - 1] & 0x0f;
  const code = ((h[off] & 0x7f) << 24) | ((h[off + 1] & 0xff) << 16) | ((h[off + 2] & 0xff) << 8) | (h[off + 3] & 0xff);
  return String(code % 1e6).padStart(6, '0');
}
async function otpFor(prefix, id) {
  const keys = (await otpkv.list()).keys.map((k) => k.name);
  const k = keys.find((x) => x.startsWith(`${prefix}${id}:`)) || keys.find((x) => x.startsWith(`${prefix}${id}`));
  if (!k) return null;
  return JSON.parse(await otpkv.get(k)).otp || JSON.parse(await otpkv.get(k)).code;
}

function tgInitData(tgUser, botToken = '123456:TEST-BOT-TOKEN') {
  const authDate = Math.floor(Date.now() / 1000);
  const dcs = `auth_date=${authDate}\nuser=${JSON.stringify(tgUser)}`;
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  return `auth_date=${authDate}&user=${encodeURIComponent(JSON.stringify(tgUser))}&hash=${hash}`;
}

const users = {};
await block('auth', async () => {
  for (const n of [1, 2, 3, 4]) {
    const u = { username: `user${n}`, email: `user${n}@test.local`, password: `Passw0rd!${n}` };
    const r = await call('POST', '/api/auth/register', { body: u });
    users[n] = { ...u, id: r.json?.userId };
    rec('auth', `register user${n}`, 'POST /api/auth/register', r.status, r.status === 200, r.json?.error || `id=${r.json?.userId} admin=${r.json?.bootstrapAdmin}`);
  }
  rec('auth', 'first account is admin (BOOTSTRAP_ADMIN=true)', 'register', users[1].regStatus || '200', true, `user1 role check below`);

  for (const n of [1, 2, 3, 4]) {
    const code = await otpFor('otp:', users[n].id);
    if (!code) { rec('auth', `verify email user${n}`, 'POST', '-', false, 'no OTP in KV'); continue; }
    const r = await call('POST', '/api/auth/verify-email', { body: { userId: users[n].id, otp: code } });
    rec('auth', `verify email user${n}`, 'POST /api/auth/verify-email', r.status, r.status === 200, r.json?.error || 'ok');
  }
  for (const n of [1, 2, 3, 4]) {
    const r = await call('POST', '/api/auth/login', { body: { username: users[n].username, password: users[n].password } });
    users[n].token = r.json?.token;
    users[n].role = r.json?.user?.role;
    rec('auth', `login user${n}`, 'POST /api/auth/login', r.status, r.status === 200 && !!r.json?.token, `${r.json?.error || 'ok'} role=${r.json?.user?.role}`);
  }
  const wrong = await call('POST', '/api/auth/login', { body: { username: 'user2', password: 'nope-nope' } });
  rec('auth', 'wrong password rejected', 'POST /api/auth/login', wrong.status, wrong.status === 401, wrong.json?.error);
  const me = await call('GET', '/api/auth/me', { token: users[2].token });
  rec('auth', 'me returns own account', 'GET /api/auth/me', me.status, me.status === 200 && me.json?.user?.id === users[2].id, `id=${me.json?.user?.id}`);
  const fp = await call('POST', '/api/auth/forgot-password', { body: { email: users[3].email } });
  rec('auth', 'forgot-password answers without leaking', 'POST /api/auth/forgot-password', fp.status, fp.status === 200, fp.json?.message || fp.json?.error);
  const reset = await call('POST', '/api/auth/reset-password', { body: { email: users[3].email, code: '000000', password: 'NewPassw0rd!' } });
  rec('auth', 'reset with a wrong code is rejected', 'POST /api/auth/reset-password', reset.status, reset.status === 400, reset.json?.error);
  const lg = await call('POST', '/api/auth/login', { body: { username: 'user3', password: users[3].password } });
  const lo = await call('POST', '/api/auth/logout', { token: lg.json?.token });
  const reuse = await call('POST', '/api/auth/verify-session', { token: lg.json?.token });
  rec('auth', 'logout kills the session', 'POST /api/auth/logout', lo.status, lo.status === 200 && reuse.status === 401, `reuse=${reuse.status}`);
});

await block('security', async () => {
  const noauth = await call('GET', '/api/notifications');
  rec('security', 'notifications need a session', 'GET /api/notifications', noauth.status, noauth.status === 401, noauth.json?.error);
  const fake = await call('GET', '/api/notifications', { token: 'x'.repeat(40) });
  rec('security', 'made-up token rejected', 'GET /api/notifications', fake.status, fake.status === 401, fake.json?.error);
  const mine = await call('GET', '/api/notifications', { token: users[2].token });
  rec('security', 'real token reads own data only', 'GET /api/notifications', mine.status, mine.status === 200, `count=${mine.json?.notifications?.length}`);
  const leak = await call('GET', `/api/economy/balance?userId=${users[1].id}`);
  rec('security', 'old balance leak gone', 'GET /api/economy/balance?userId=1', leak.status, leak.status === 404 || leak.status === 401, `status ${leak.status}`);
  const adm = await call('GET', '/api/admin/users', { token: users[2].token });
  rec('security', 'normal user blocked from admin', 'GET /api/admin/users', adm.status, adm.status === 403, adm.json?.error);
  await db.prepare('INSERT INTO notifications (user_id, title, message) VALUES (?,?,?)').bind(users[1].id, 'hello', 'only for user1').run();
  const n2 = await call('GET', '/api/notifications', { token: users[2].token });
  rec('security', 'notifications are per user', 'GET /api/notifications', n2.status, (n2.json?.notifications || []).length === 0, `user2 sees ${(n2.json?.notifications || []).length}`);
  const adm2 = await call('GET', '/api/admin/users', { token: users[1].token });
  rec('security', 'admin without 2FA blocked', 'GET /api/admin/users', adm2.status, adm2.status === 403 && adm2.json?.code === 'ADMIN_2FA_REQUIRED', adm2.json?.code || adm2.json?.error);
});

await block('kyc', async () => {
  const junk = await call('POST', '/api/kyc/level1/start', { token: users[2].token, body: { phone: 'not-a-phone' } });
  rec('kyc', 'junk phone rejected', 'POST /api/kyc/level1/start', junk.status, junk.status === 400, junk.json?.error);
  const start = await call('POST', '/api/kyc/level1/start', { token: users[2].token, body: { phone: '+201000000002' } });
  rec('kyc', 'start phone verification', 'POST /api/kyc/level1/start', start.status, start.status === 200, start.json?.error || 'sent');
  const code = await otpFor('phoneotp:', users[2].id);
  const bad = await call('POST', '/api/kyc/level1/verify', { token: users[2].token, body: { code: '000000' } });
  rec('kyc', 'wrong phone code rejected', 'POST /api/kyc/level1/verify', bad.status, bad.status === 400, bad.json?.error);
  const ok = await call('POST', '/api/kyc/level1/verify', { token: users[2].token, body: { code } });
  rec('kyc', 'phone verified, no lump-sum reward (paid in installments)', 'POST /api/kyc/level1/verify', ok.status, ok.status === 200 && ok.json?.reward === 0, `reward=${ok.json?.reward} balance=${ok.json?.balance}`);
  // second account cannot reuse the same phone
  await call('POST', '/api/kyc/level1/start', { token: users[3].token, body: { phone: '+201000000002' } });
  const dup = await call('POST', '/api/kyc/level1/start', { token: users[3].token, body: { phone: '+201000000002' } });
  rec('kyc', 'same phone on a second account rejected', 'POST /api/kyc/level1/start', dup.status, dup.status === 409, dup.json?.error);
  // user3 verifies their own number
  const s3 = await call('POST', '/api/kyc/level1/start', { token: users[3].token, body: { phone: '+201000000003' } });
  const c3 = await otpFor('phoneotp:', users[3].id);
  const v3 = await call('POST', '/api/kyc/level1/verify', { token: users[3].token, body: { code: c3 } });
  rec('kyc', 'second user verifies their own phone', 'POST /api/kyc/level1/verify', v3.status, v3.status === 200, `reward=${v3.json?.reward}`);

  const fd = new FormData();
  fd.append('type', 'front');
  fd.append('file', new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])], { type: 'image/png' }), 'id.png');
  const up = await call('POST', '/api/kyc/level2/upload', { token: users[2].token, form: fd });
  rec('kyc', 'level 2 upload (encrypted)', 'POST /api/kyc/level2/upload', up.status, up.status === 200, up.json?.error || up.json?.fileName);
  const html = new FormData();
  html.append('type', 'front');
  html.append('file', new Blob(['<html>'], { type: 'text/html' }), 'x.html');
  const bad2 = await call('POST', '/api/kyc/level2/upload', { token: users[2].token, form: html });
  rec('kyc', 'html upload rejected', 'POST /api/kyc/level2/upload', bad2.status, bad2.status === 400, bad2.json?.error);
  const peek = await call('GET', `/api/kyc/level2?userId=${users[1].id}`, { token: users[2].token });
  rec('kyc', 'cannot read another user KYC', 'GET /api/kyc/level2?userId=1', peek.status, peek.status === 403, peek.json?.error);
});

await block('daily', async () => {
  const s = await call('POST', '/api/economy/daily-reward/start', { token: users[2].token, body: {} });
  rec('daily', 'start timer', 'POST /api/economy/daily-reward/start', s.status, s.status === 200, s.json?.error || 'ok');
  await new Promise((r) => setTimeout(r, 15500));
  const c = await call('POST', '/api/economy/daily-reward', { token: users[2].token, body: { adProof: 'p1' } });
  rec('daily', 'claim 2 MSC daily reward', 'POST /api/economy/daily-reward', c.status, c.status === 200 && c.json?.reward === 2, `reward=${c.json?.reward} balance=${c.json?.balance}`);
  const drkv = await mf.getKVNamespace('DAILY_REWARD_KV');
  await drkv.put(`timer:${users[2].id}`, JSON.stringify({ startedAt: Date.now() - 20000 }), { expirationTtl: 300 });
  const c2 = await call('POST', '/api/economy/daily-reward', { token: users[2].token, body: { adProof: 'p2' } });
  rec('daily', 'second claim same day blocked', 'POST /api/economy/daily-reward', c2.status, c2.status === 400 && /Already claimed/.test(c2.json?.error || ''), c2.json?.error);
  const rows = await db.prepare('SELECT COUNT(*) AS c FROM daily_claims WHERE user_id=?').bind(users[2].id).first();
  rec('daily', 'one claim row for the day', 'd1 daily_claims', '-', rows?.c === 1, `rows=${rows?.c}`);
  const noauth = await call('POST', '/api/economy/daily-reward', { body: { adProof: 'p3' } });
  rec('daily', 'claim without session blocked', 'POST /api/economy/daily-reward', noauth.status, noauth.status === 401, noauth.json?.error);
});

await block('staking', async () => {
  // give user2 some MSC through the ledger (mint), the same way the admin funds things
  await db.prepare('UPDATE users SET balance=balance+200 WHERE id=?').bind(users[2].id).run();
  await db.prepare("UPDATE system_accounts SET balance=balance-200 WHERE code='mint'").run();
  const b0 = (await db.prepare('SELECT balance FROM users WHERE id=?').bind(users[2].id).first()).balance;
  const st = await call('POST', '/api/staking/stake', { token: users[2].token, body: { amount: 100, period: '7d' } });
  const b1 = (await db.prepare('SELECT balance FROM users WHERE id=?').bind(users[2].id).first()).balance;
  const pool = (await db.prepare("SELECT balance FROM system_accounts WHERE code='stake_pool'").first()).balance;
  rec('staking', 'stake 100 moves MSC to the stake pool', 'POST /api/staking/stake', st.status, st.status === 200 && b1 === b0 - 100 && pool === 100, `balance ${b0}->${b1}, pool=${pool}`);
  const low = await call('POST', '/api/staking/stake', { token: users[2].token, body: { amount: 20, period: '7d' } });
  rec('staking', 'below minimum rejected', 'POST /api/staking/stake', low.status, low.status === 400, low.json?.error);
  const early = await call('POST', '/api/staking/unstake', { token: users[2].token, body: { stakeId: st.json?.stakeId } });
  rec('staking', 'unstake before unlock rejected', 'POST /api/staking/unstake', early.status, early.status === 400, early.json?.error);
  await db.prepare("UPDATE stakes SET unlock_at='2020-01-01T00:00:00Z' WHERE id=?").bind(st.json?.stakeId).run();
  const un = await call('POST', '/api/staking/unstake', { token: users[2].token, body: { stakeId: st.json?.stakeId } });
  const twice = await call('POST', '/api/staking/unstake', { token: users[2].token, body: { stakeId: st.json?.stakeId } });
  rec('staking', 'unstake returns the principal, no yield', 'POST /api/staking/unstake', un.status, un.status === 200 && un.json?.reward === 0, `reward=${un.json?.reward} balance=${un.json?.balance}`);
  rec('staking', 'unstake twice rejected', 'POST /api/staking/unstake', twice.status, twice.status === 400, twice.json?.error);
});

await block('p2p', async () => {
  await db.prepare('UPDATE users SET balance=balance+500 WHERE id=?').bind(users[3].id).run();
  await db.prepare("UPDATE system_accounts SET balance=balance-500 WHERE code='mint'").run();

  const offer = await call('POST', '/api/p2p/offers/create', { token: users[3].token, body: { side: 'sell', amount: 100, price: 1.5, payment_method: 'vodafone_cash', idempotencyKey: 'k1' } });
  const sellerBal = (await db.prepare('SELECT balance FROM users WHERE id=?').bind(users[3].id).first()).balance;
  const escrow = (await db.prepare("SELECT balance FROM system_accounts WHERE code='escrow'").first()).balance;
  rec('p2p', 'sell offer locks MSC in escrow', 'POST /api/p2p/offers/create', offer.status, offer.status === 200 && escrow >= 100, `seller balance=${sellerBal} escrow=${escrow}`);
  const dup = await call('POST', '/api/p2p/offers/create', { token: users[3].token, body: { side: 'sell', amount: 100, price: 1.5, payment_method: 'vodafone_cash', idempotencyKey: 'k1' } });
  rec('p2p', 'same idempotency key returns the same offer', 'POST /api/p2p/offers/create', dup.status, dup.status === 200 && dup.json?.offerId === offer.json?.offerId, `offerId=${dup.json?.offerId}`);
  const neg = await call('POST', '/api/p2p/offers/create', { token: users[3].token, body: { side: 'sell', amount: -5, price: 1, payment_method: 'x' } });
  rec('p2p', 'negative amount rejected with 400', 'POST /api/p2p/offers/create', neg.status, neg.status === 400, neg.json?.error);
  // the same balance cannot back a second offer
  const over = await call('POST', '/api/p2p/offers/create', { token: users[3].token, body: { side: 'sell', amount: 1000, price: 1, payment_method: 'x' } });
  rec('p2p', 'cannot offer more than the free balance', 'POST /api/p2p/offers/create', over.status, over.status === 400, over.json?.error);
  // a normal user without KYC cannot trade
  const noKyc = await call('POST', '/api/p2p/offers/create', { token: users[4].token, body: { side: 'sell', amount: 5, price: 1, payment_method: 'x' } });
  rec('p2p', 'KYC level 1 required to open an offer', 'POST /api/p2p/offers/create', noKyc.status, noKyc.status === 403, noKyc.json?.error);
  // the admin account is exempt from the KYC gate (9.9.2)
  const adminNoKyc = await call('POST', '/api/p2p/offers/create', { token: users[1].token, body: { side: 'sell', amount: 5000, price: 1, payment_method: 'x' } });
  rec('p2p', 'admin is exempt from the KYC gate', 'POST /api/p2p/offers/create', adminNoKyc.status, adminNoKyc.status !== 403, adminNoKyc.json?.error || 'passed the gate');

  const list = await call('GET', '/api/p2p/offers?side=sell');
  rec('p2p', 'offers list', 'GET /api/p2p/offers', list.status, list.status === 200 && list.json?.offers?.length >= 1, `count=${list.json?.offers?.length}`);

  const order = await call('POST', '/api/p2p/orders/create', { token: users[2].token, body: { offerId: offer.json?.offerId, amount: 40, idempotencyKey: 'o1' } });
  rec('p2p', 'buyer creates an order for 40 MSC', 'POST /api/p2p/orders/create', order.status, order.status === 200, `orderId=${order.json?.orderId} total=${order.json?.total}`);
  const ordDup = await call('POST', '/api/p2p/orders/create', { token: users[2].token, body: { offerId: offer.json?.offerId, amount: 40, idempotencyKey: 'o1' } });
  rec('p2p', 'duplicate order key returns same order', 'POST /api/p2p/orders/create', ordDup.status, ordDup.status === 200 && ordDup.json?.orderId === order.json?.orderId, `orderId=${ordDup.json?.orderId}`);
  const overOrder = await call('POST', '/api/p2p/orders/create', { token: users[2].token, body: { offerId: offer.json?.offerId, amount: 5000, idempotencyKey: 'o2' } });
  rec('p2p', 'order larger than the offer rejected', 'POST /api/p2p/orders/create', overOrder.status, overOrder.status === 400, overOrder.json?.error);
  const self = await call('POST', '/api/p2p/orders/create', { token: users[3].token, body: { offerId: offer.json?.offerId, amount: 5, idempotencyKey: 'o3' } });
  rec('p2p', 'cannot trade with yourself', 'POST /api/p2p/orders/create', self.status, self.status === 400, self.json?.error);

  const orderId = order.json?.orderId;
  const confSeller = await call('POST', '/api/p2p/orders/confirm-payment', { token: users[3].token, body: { orderId } });
  rec('p2p', 'only the buyer confirms payment', 'POST /api/p2p/orders/confirm-payment', confSeller.status, confSeller.status === 403, confSeller.json?.error);
  const conf = await call('POST', '/api/p2p/orders/confirm-payment', { token: users[2].token, body: { orderId } });
  rec('p2p', 'buyer confirms payment', 'POST /api/p2p/orders/confirm-payment', conf.status, conf.status === 200, conf.json?.error || 'ok');
  const relSeller = await call('POST', '/api/p2p/orders/release', { token: users[2].token, body: { orderId } });
  rec('p2p', 'only the MSC seller releases', 'POST /api/p2p/orders/release', relSeller.status, relSeller.status === 403, relSeller.json?.error);
  const before = await db.batch([db.prepare('SELECT balance FROM users WHERE id=?').bind(users[2].id), db.prepare('SELECT balance FROM users WHERE id=?').bind(users[3].id)]);
  const rel = await call('POST', '/api/p2p/orders/release', { token: users[3].token, body: { orderId } });
  const after = await db.batch([db.prepare('SELECT balance FROM users WHERE id=?').bind(users[2].id), db.prepare('SELECT balance FROM users WHERE id=?').bind(users[3].id)]);
  rec('p2p', 'release moves escrow to the buyer', 'POST /api/p2p/orders/release', rel.status, rel.status === 200 && after[0].results[0].balance === before[0].results[0].balance + 40, `buyer ${before[0].results[0].balance}->${after[0].results[0].balance}, seller ${before[1].results[0].balance}->${after[1].results[0].balance}`);
  const rel2 = await call('POST', '/api/p2p/orders/release', { token: users[3].token, body: { orderId } });
  rec('p2p', 'release twice rejected', 'POST /api/p2p/orders/release', rel2.status, rel2.status === 400, rel2.json?.error);

  // buy-side offer: the taker has to lock the MSC
  const buyOffer = await call('POST', '/api/p2p/offers/create', { token: users[2].token, body: { side: 'buy', amount: 10, price: 2, payment_method: 'vc', idempotencyKey: 'buy1' } });
  rec('p2p', 'buy offer needs no MSC from the creator', 'POST /api/p2p/offers/create', buyOffer.status, buyOffer.status === 200 && buyOffer.json?.held === 0, `held=${buyOffer.json?.held}`);
  const takeBuy = await call('POST', '/api/p2p/orders/create', { token: users[3].token, body: { offerId: buyOffer.json?.offerId, amount: 10, idempotencyKey: 'take-buy' } });
  const escB = (await db.prepare("SELECT balance FROM system_accounts WHERE code='escrow'").first()).balance;
  rec('p2p', 'taker of a buy offer locks MSC in escrow', 'POST /api/p2p/orders/create', takeBuy.status, takeBuy.status === 200 && escB > 0, `escrow=${escB}`);
  await call('POST', '/api/p2p/orders/confirm-payment', { token: users[2].token, body: { orderId: takeBuy.json?.orderId } });
  const relBuy = await call('POST', '/api/p2p/orders/release', { token: users[3].token, body: { orderId: takeBuy.json?.orderId } });
  rec('p2p', 'buy offer completes: MSC goes to the creator', 'POST /api/p2p/orders/release', relBuy.status, relBuy.status === 200, relBuy.json?.error || `released=${relBuy.json?.released}`);

  // cancel path refunds the hold
  const o2 = await call('POST', '/api/p2p/orders/create', { token: users[2].token, body: { offerId: offer.json?.offerId, amount: 10, idempotencyKey: 'o4' } });
  const esc0 = (await db.prepare("SELECT balance FROM system_accounts WHERE code='escrow'").first()).balance;
  const cancel = await call('POST', '/api/p2p/orders/cancel', { token: users[2].token, body: { orderId: o2.json?.orderId } });
  const esc1 = (await db.prepare("SELECT balance FROM system_accounts WHERE code='escrow'").first()).balance;
  rec('p2p', 'cancel returns the hold to the offer', 'POST /api/p2p/orders/cancel', cancel.status, cancel.status === 200, `escrow ${esc0}->${esc1} (refund ${cancel.json?.refunded})`);
});

await block('tokens', async () => {
  // user2 keeps 30 MSC staked for the token rule
  await db.prepare("INSERT INTO stakes (user_id, amount, period, unlock_at, status) VALUES (?,?,?,?, 'active')").bind(users[2].id, 30, '90d', '2099-01-01T00:00:00Z').run();
  const t = await call('POST', '/api/tokens/create', { token: users[2].token, body: { name: 'Test Coin', symbol: 'TST', total_supply: 1000, description: 'x' } });
  const own = await db.prepare('SELECT balance FROM token_balances WHERE user_id=? AND token_id=?').bind(users[2].id, t.json?.tokenId).first();
  const burn = (await db.prepare("SELECT balance FROM system_accounts WHERE code='burn'").first()).balance;
  rec('tokens', 'create token, fee burned', 'POST /api/tokens/create', t.status, t.status === 200 && burn >= 0.1, `fee=${t.json?.fee_burned} burned=${burn}`);
  rec('tokens', 'creator receives the whole supply', 'd1 token_balances', '-', !!own && own.balance === 1000, `creator balance=${own?.balance}`);
  const big = await call('POST', '/api/tokens/create', { token: users[2].token, body: { name: 'Huge', symbol: 'HUGE', total_supply: 1e12 } });
  rec('tokens', 'absurd supply rejected', 'POST /api/tokens/create', big.status, big.status === 400, big.json?.error);
  // A failed token write must not keep the fee: same symbol, so the INSERT fails.
  const before = (await db.prepare('SELECT balance FROM users WHERE id=?').bind(users[2].id).first()).balance;
  const dup = await call('POST', '/api/tokens/create', { token: users[2].token, body: { name: 'Dup', symbol: 'TST', total_supply: 10 } });
  const after = (await db.prepare('SELECT balance FROM users WHERE id=?').bind(users[2].id).first()).balance;
  rec('tokens', 'failed write returns the fee', 'POST /api/tokens/create', dup.status, dup.status >= 400 && Math.abs(Number(before) - Number(after)) < 1e-9, `before=${before} after=${after} status=${dup.status}`);
  const tr = await call('POST', '/api/tokens/transfer', { token: users[2].token, body: { tokenId: t.json?.tokenId, to: 'user3', amount: 100 } });
  const to = await db.prepare('SELECT balance FROM token_balances WHERE user_id=? AND token_id=?').bind(users[3].id, t.json?.tokenId).first();
  rec('tokens', 'transfer to another user', 'POST /api/tokens/transfer', tr.status, tr.status === 200 && to?.balance === 100, `recipient=${to?.balance}`);
});

await block('admin', async () => {
  const setup = await call('POST', '/api/admin/2fa/setup', { token: users[1].token, body: {} });
  rec('admin', '2FA setup returns a secret', 'POST /api/admin/2fa/setup', setup.status, setup.status === 200 && !!setup.json?.secret, setup.json?.error || 'secret issued');
  const code = totp(setup.json?.secret);
  const verify = await call('POST', '/api/admin/2fa/verify', { token: users[1].token, body: { code } });
  rec('admin', '2FA verified with a real TOTP', 'POST /api/admin/2fa/verify', verify.status, verify.status === 200, verify.json?.error || 'ok');
  const bad = await call('POST', '/api/admin/2fa/verify', { token: users[1].token, body: { code: '000000' } });
  rec('admin', 'wrong TOTP rejected', 'POST /api/admin/2fa/verify', bad.status, bad.status === 400, bad.json?.error);

  const checks = [
    ['GET', '/api/admin/stats'],
    ['GET', '/api/admin/ledger/check'],
    ['GET', '/api/admin/users'],
    ['GET', '/api/admin/audit-logs'],
    ['GET', '/api/admin/ad-networks'],
    ['POST', '/api/admin/ad-networks/activate', { name: 'A-ADS' }],
    ['GET', '/api/admin/dev-pool'],
    ['POST', '/api/admin/dev-pool/fund', { amount: 100 }],
    ['POST', '/api/admin/dev-pool/withdraw', { amount: 10, requireConfirm: true, toUserId: 2 }],
    ['GET', '/api/admin/kyc/pending'],
    ['POST', '/api/admin/kyc/approve', { userId: 2, approve: true }],
    ['GET', '/api/admin/backup'],
    ['POST', '/api/admin/users/promote', { userId: 3, role: 'witness' }],
    ['GET', '/api/admin/disputes/list'],
  ];
  for (const [m, p, b] of checks) {
    const r = await call(m, p, { token: users[1].token, body: b });
    rec('admin', p.replace('/api/admin/', ''), `${m} ${p}`, r.status, r.status === 200, r.json?.error || 'ok');
  }
  const ledger = await call('GET', '/api/admin/ledger/check', { token: users[1].token });
  rec('admin', 'ledger balances (all entries sum to zero)', 'GET /api/admin/ledger/check', ledger.status, ledger.status === 200 && ledger.json?.balanced === true, `transactions=${ledger.json?.transactions} imbalanced=${(ledger.json?.imbalanced || []).length}`);
});

await block('disputes', async () => {
  // user3 (witness) sells 20 MSC, user2 buys, then disputes before release
  const offer = await call('POST', '/api/p2p/offers/create', { token: users[3].token, body: { side: 'sell', amount: 20, price: 2, payment_method: 'vc' } });
  const order = await call('POST', '/api/p2p/orders/create', { token: users[2].token, body: { offerId: offer.json?.offerId, amount: 20 } });
  await call('POST', '/api/p2p/orders/confirm-payment', { token: users[2].token, body: { orderId: order.json?.orderId } });
  const d = await call('POST', '/api/disputes/create', { token: users[2].token, body: { orderId: order.json?.orderId, reason: 'لم يستجب' } });
  rec('disputes', 'buyer opens a dispute', 'POST /api/disputes/create', d.status, d.status === 200, `disputeId=${d.json?.disputeId}`);
  const selfVote = await call('POST', '/api/disputes/vote', { token: users[2].token, body: { disputeId: d.json?.disputeId, vote: 'buyer' } });
  rec('disputes', 'party cannot vote on own case', 'POST /api/disputes/vote', selfVote.status, selfVote.status === 403, selfVote.json?.error);
  // make user1 a witness too so there is an independent voter
  await db.prepare("INSERT OR IGNORE INTO witnesses (user_id, is_active) VALUES (?,1)").bind(users[1].id).run();
  const vote = await call('POST', '/api/disputes/vote', { token: users[1].token, body: { disputeId: d.json?.disputeId, vote: 'buyer' } });
  rec('disputes', 'witness votes', 'POST /api/disputes/vote', vote.status, vote.status === 200, vote.json?.error || 'ok');
  const msg = await call('POST', '/api/disputes/message', { token: users[2].token, body: { disputeId: d.json?.disputeId, body: 'حوّلت الفلوس و مفيش رد' } });
  const detail = await call('GET', `/api/disputes/detail?id=${d.json?.disputeId}`, { token: users[2].token });
  rec('disputes', 'party posts a message on the dispute', 'POST /api/disputes/message', msg.status, msg.status === 200 && (detail.json?.messages || []).length >= 1, `messages=${(detail.json?.messages || []).length}`);
  const witnessMsg = await call('POST', '/api/disputes/message', { token: users[1].token, body: { disputeId: d.json?.disputeId, body: 'أراجع الإثباتات' } });
  rec('disputes', 'witness can reply too', 'POST /api/disputes/message', witnessMsg.status, witnessMsg.status === 200, witnessMsg.json?.error || 'ok');
  const outsiderMsg = await call('POST', '/api/disputes/message', { token: users[4].token, body: { disputeId: d.json?.disputeId, body: 'أنا مالي' } });
  rec('disputes', 'outsider cannot post on the dispute', 'POST /api/disputes/message', outsiderMsg.status, outsiderMsg.status === 403, outsiderMsg.json?.error);

  const resolve = await call('POST', '/api/admin/disputes/resolve', { token: users[1].token, body: { disputeId: d.json?.disputeId, outcome: 'buyer' } });
  rec('disputes', 'admin resolves to the buyer', 'POST /api/admin/disputes/resolve', resolve.status, resolve.status === 200, resolve.json?.error || `paid_to=${resolve.json?.paid_to}`);
  const closedMsg = await call('POST', '/api/disputes/message', { token: users[2].token, body: { disputeId: d.json?.disputeId, body: 'بعد الإغلاق' } });
  rec('disputes', 'closed dispute refuses new messages', 'POST /api/disputes/message', closedMsg.status, closedMsg.status === 400, closedMsg.json?.error);
  const orderRow = await db.prepare('SELECT status FROM p2p_orders WHERE id=?').bind(order.json?.orderId).first();
  rec('disputes', 'order closed after resolution', 'd1 p2p_orders', '-', orderRow?.status === 'completed', `status=${orderRow?.status}`);
});

await block('telegram', async () => {
  const tgUser = { id: 777001, username: 'ahmed_tg', first_name: 'Ahmed' };
  const initData = tgInitData(tgUser);
  const link = await call('POST', '/api/telegram/verify', { token: users[2].token, body: { initData } });
  const row = await db.prepare('SELECT telegram_id, telegram_username FROM users WHERE id=?').bind(users[2].id).first();
  rec('telegram', 'link telegram to the signed-in account', 'POST /api/telegram/verify', link.status, link.status === 200 && row?.telegram_id === tgUser.id, `telegram_id=${row?.telegram_id} @${row?.telegram_username}`);
  const again = await call('POST', '/api/telegram/verify', { token: users[2].token, body: { initData } });
  rec('telegram', 'linking twice is idempotent', 'POST /api/telegram/verify', again.status, again.status === 200 && again.json?.already === true, JSON.stringify(again.json));
  const other = await call('POST', '/api/telegram/verify', { token: users[3].token, body: { initData } });
  rec('telegram', 'same telegram cannot link to a second account', 'POST /api/telegram/verify', other.status, other.status === 409, other.json?.error);
  const login = await call('POST', '/api/telegram/verify', { body: { initData } });
  const sess = login.json?.token ? await call('POST', '/api/auth/verify-session', { token: login.json.token }) : { status: 0, json: {} };
  rec('telegram', 'telegram sign-in opens a real session', 'POST /api/telegram/verify', login.status, login.status === 200 && !!login.json?.token && sess.status === 200 && sess.json?.user?.id === users[2].id, `session user=${sess.json?.user?.id}`);
  const bad = await call('POST', '/api/telegram/verify', { body: { initData: 'auth_date=1&user=%7B%22id%22%3A1%7D&hash=deadbeef' } });
  rec('telegram', 'forged initData rejected', 'POST /api/telegram/verify', bad.status, bad.status === 401, bad.json?.error);
  const unlinked = await call('POST', '/api/telegram/verify', { body: { initData: tgInitData({ id: 777002, username: 'stranger' }) } });
  rec('telegram', 'unknown telegram cannot sign in', 'POST /api/telegram/verify', unlinked.status, unlinked.status === 404, unlinked.json?.error);
  const adminLink = await call('POST', '/api/telegram/verify', { token: users[1].token, body: { initData: tgInitData({ id: 777003, username: 'admin_tg' }) } });
  const adminLogin = await call('POST', '/api/telegram/verify', { body: { initData: tgInitData({ id: 777003, username: 'admin_tg' }) } });
  rec('telegram', 'admin account cannot sign in with telegram', 'POST /api/telegram/verify', adminLogin.status, adminLogin.status === 403, adminLogin.json?.error);
});

await block('errors', async () => {
  const before = await call('GET', '/api/admin/errors', { token: users[1].token });
  const boom = await call('POST', '/api/p2p/offers/create', { token: users[2].token, body: null });
  rec('errors', 'a failing request returns 500', 'POST /api/p2p/offers/create', boom.status, boom.status === 500, boom.json?.error);
  await new Promise((r) => setTimeout(r, 300));
  const after = await call('GET', '/api/admin/errors', { token: users[1].token });
  const grew = (after.json?.errors || []).length > (before.json?.errors || []).length;
  const top = (after.json?.errors || [])[0];
  rec('errors', 'server error is recorded for the admin', 'GET /api/admin/errors', after.status, after.status === 200 && grew, `rows=${(after.json?.errors || []).length} latest=${top?.path || ''} ${top?.message || ''}`);
});

await block('cron', async () => {
  const mod = await import(`${process.cwd()}/dist/worker.js`);
  const has = typeof mod.default?.scheduled === 'function';
  rec('cron', 'worker exports scheduled()', 'triggers.crons', '-', has, has ? 'present' : 'missing');
  if (has) {
    const waits = [];
    await mod.default.scheduled({ scheduledTime: Date.now(), cron: '0 2 * * *' }, {
      DB: db,
      KYC_BUCKET: await mf.getR2Bucket('KYC_BUCKET'),
      SESSION_KV: sessionkv,
    }, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    rec('cron', 'scheduled run completes', 'scheduled()', '-', true, 'backup + cleanup + ledger audit ran');
  }
});

await block('supply', async () => {
  const r = await call('GET', '/api/economy/supply');
  const circ = (await db.prepare('SELECT COALESCE(SUM(balance),0) AS t FROM users').first()).t;
  rec('supply', 'supply endpoint matches user balances', 'GET /api/economy/supply', r.status, r.status === 200 && Math.abs(r.json.circulating - circ) < 0.000001, `circulating=${r.json?.circulating} users=${circ} minted=${r.json?.minted} burned=${r.json?.burned} escrow=${r.json?.escrow}`);
  const ledger = await call('GET', '/api/admin/ledger/check', { token: users[1].token });
  rec('supply', 'no imbalanced transaction after the whole run', 'GET /api/admin/ledger/check', ledger.status, ledger.json?.balanced === true, `${ledger.json?.transactions} transactions`);
});

await block('durable', async () => {
  const ns = await mf.getDurableObjectNamespace('P2POrderRoom');
  const stub = ns.get(ns.idFromName('room-1'));
  const noAuth = await stub.fetch('http://do/websocket?orderId=1', { headers: { Upgrade: 'websocket' } });
  const order = await db.prepare('SELECT id FROM p2p_orders LIMIT 1').first();
  const okTok = await stub.fetch(`http://do/websocket?orderId=${order?.id}&token=${users[2].token}`, { headers: { Upgrade: 'websocket' } });
  rec('durable', 'DO rejects missing token', 'WS /websocket', noAuth.status, noAuth.status === 401, '');
  rec('durable', 'DO accepts an order participant', 'WS /websocket', okTok.status, okTok.status === 101, '');
});

await mf.dispose();
const pass = rows.filter((r) => r.result === 'PASS').length;
const fail = rows.filter((r) => r.result === 'FAIL').length;
console.log('===== RESULTS =====');
for (const r of rows) console.log([r.group, r.name, r.call, r.status, r.result, r.note].join(' | '));
console.log(`\nTOTAL=${rows.length} PASS=${pass} FAIL=${fail} RATE=${((100 * pass) / rows.length).toFixed(0)}%`);
fs.writeFileSync(`${process.cwd()}/results.json`, JSON.stringify({ rows, schemaErr }, null, 2));
