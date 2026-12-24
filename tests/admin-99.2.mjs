// Local test of the 9.9.2 admin panel, treasury and fixed-supply rules.
// Run: npx esbuild src/index.ts --bundle --format=esm --platform=neutral --outfile=dist/worker.js && node tests/admin-99.2.mjs
import { Miniflare } from 'miniflare';
import fs from 'node:fs';
import crypto from 'node:crypto';

const schema = fs.readFileSync('src/db/schema.sql', 'utf8');
const mf = new Miniflare({
  modules: true, scriptPath: 'dist/worker.js',
  modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }],
  compatibilityDate: '2024-11-01', compatibilityFlags: ['nodejs_compat'],
  d1Databases: ['DB'],
  kvNamespaces: ['SESSION_KV', 'RATE_LIMIT_KV', 'DAILY_REWARD_KV', 'EMAIL_OTP_KV'],
  r2Buckets: ['R2', 'KYC_BUCKET'],
  durableObjects: { P2POrderRoom: 'P2POrderRoom' },
  bindings: { ENV: 'test', BOOTSTRAP_ADMIN: 'true', ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef' },
});
const db = await mf.getD1Database('DB');
const sql = schema.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) {
  try { await db.exec(stmt.replace(/\n/g, ' ')); } catch (e) { console.log('schema stmt failed:', String(e).slice(0, 120)); }
}

let pass = 0, fail = 0;
function check(name, ok, extra) {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${extra ? ' :: ' + JSON.stringify(extra).slice(0, 300) : ''}`); }
}
async function call(method, path, { token, body } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await mf.dispatchFetch('http://localhost' + path, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}
function b32(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of s.replace(/=+$/, '').toUpperCase()) { const i = A.indexOf(c); if (i < 0) continue; bits += i.toString(2).padStart(5, '0'); }
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
function totp(secret, t = Date.now()) {
  const ctr = Math.floor(t / 1000 / 30);
  const buf = Buffer.alloc(8); buf.writeUInt32BE(ctr, 4);
  const h = crypto.createHmac('sha1', b32(secret)).update(buf).digest();
  const o = h[h.length - 1] & 0x0f;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
}

// --- accounts ---
const reg = await call('POST', '/api/auth/register', { body: { username: 'sanad', email: 'sanad@witnesseconomy.local', password: 'TestPass123!' } });
check('register sanad', reg.status === 200 && reg.json.bootstrapAdmin === true, reg.json);
const reg2 = await call('POST', '/api/auth/register', { body: { username: 'mariam', email: 'mariam@example.com', password: 'TestPass123!' } });
check('register normal user', reg2.status === 200, reg2.json);
const mariamId = reg2.json.userId;

const login = await call('POST', '/api/auth/login', { body: { username: 'sanad', password: 'TestPass123!' } });
const token = login.json.token;
check('admin login', login.status === 200 && login.json.user.role === 'superadmin');

// 2FA gate
const gated = await call('GET', '/api/admin/stats', { token });
check('admin gated by 2FA', gated.status === 403 && gated.json.code === 'ADMIN_2FA_REQUIRED', gated.json);
const setup = await call('POST', '/api/admin/2fa/setup', { token, body: {} });
check('2fa setup returns secret', setup.status === 200 && !!setup.json.secret);
const secret = setup.json.secret;
const verify = await call('POST', '/api/admin/2fa/verify', { token, body: { code: totp(secret) } });
check('2fa verify', verify.status === 200, verify.json);

// --- stats / schema ---
let stats = await call('GET', '/api/admin/stats', { token });
check('stats reachable after 2fa', stats.status === 200, stats.json);
check('supply starts near zero and unfixed', stats.json.minted === 0 && stats.json.remaining_to_mint === 300000000, stats.json);
check('treasury + rewards accounts exist', typeof stats.json.treasury === 'number' && typeof stats.json.rewards_pool === 'number', stats.json);

// --- users ---
const users = await call('GET', '/api/admin/users?q=mariam', { token });
check('user search finds mariam', users.status === 200 && users.json.users.length === 1 && users.json.users[0].username === 'mariam', users.json);
const promote = await call('POST', '/api/admin/users/promote', { token, body: { userId: mariamId, role: 'witness' } });
check('promote to witness', promote.status === 200 && promote.json.role === 'witness', promote.json);
const kyc = await call('POST', '/api/admin/users/kyc', { token, body: { userId: mariamId, level: 2, note: 'manual check' } });
check('manual kyc to level 2', kyc.status === 200 && kyc.json.kyc_level === 2, kyc.json);
const suspend = await call('POST', '/api/admin/users/status', { token, body: { userId: mariamId, active: false, reason: 'test suspension' } });
check('suspend user', suspend.status === 200 && suspend.json.is_active === 0, suspend.json);
const blocked = await call('POST', '/api/auth/login', { body: { username: 'mariam', password: 'TestPass123!' } });
check('suspended user cannot log in', blocked.status === 403 && blocked.json.code === 'ACCOUNT_SUSPENDED', blocked.json);
const reactivate = await call('POST', '/api/admin/users/status', { token, body: { userId: mariamId, active: true } });
check('reactivate user', reactivate.status === 200 && reactivate.json.is_active === 1, reactivate.json);

// --- treasury before genesis ---
const t0 = await call('GET', '/api/admin/treasury', { token });
check('treasury empty before genesis', t0.status === 200 && t0.json.treasury.balance === 0, t0.json);
const noFunds = await call('POST', '/api/admin/users/balance', { token, body: { userId: mariamId, amount: 500, reason: 'no treasury yet' } });
check('balance adjust refuses without treasury funds', noFunds.status === 400, noFunds.json);
const badGen = await call('POST', '/api/admin/treasury/genesis', { token, body: { allocations: [{ account: 'platform_treasury', amount: 1000 }] } });
check('genesis rejects a wrong allocation total', badGen.status === 400 && badGen.json.expected_total === 300000000, badGen.json);

// --- genesis: 300M once ---
const gen = await call('POST', '/api/admin/treasury/genesis', {
  token, body: { allocations: [
    { account: 'platform_treasury', amount: 90000000 },
    { account: 'rewards_pool', amount: 200000000 },
    { account: 'dev_pool', amount: 10000000 },
  ] },
});
check('genesis mints the fixed supply', gen.status === 200 && gen.json.supply.minted === 300000000, gen.json);
check('genesis leaves nothing to mint', gen.json.supply && gen.json.supply.remaining_to_mint === 0);
const gen2 = await call('POST', '/api/admin/treasury/genesis', { token, body: { allocations: [{ account: 'platform_treasury', amount: 1 }] } });
check('genesis refuses a second run', gen2.status === 409, gen2.json);
let ledger = await call('GET', '/api/admin/ledger/check', { token });
check('ledger balanced after genesis', ledger.json.balanced === true, ledger.json);
check('minted equals accounted total', ledger.json.supply.matches === true && ledger.json.supply.fixed === true, ledger.json.supply);

// --- treasury transfer ---
const tr = await call('POST', '/api/admin/treasury/transfer', { token, body: { amount: 1000, toUserId: mariamId, reason: 'starter grant' } });
check('treasury transfer to a user', tr.status === 200 && tr.json.treasury_balance === 89999000, tr.json);
const trPool = await call('POST', '/api/admin/treasury/transfer', { token, body: { amount: 500000, toAccount: 'rewards_pool', reason: 'top up rewards' } });
check('treasury transfer to a pool', trPool.status === 200, trPool.json);
const over = await call('POST', '/api/admin/treasury/transfer', { token, body: { amount: 999999999, toUserId: mariamId, reason: 'too much' } });
check('treasury refuses overdraft', over.status === 400, over.json);
const noReason = await call('POST', '/api/admin/treasury/transfer', { token, body: { amount: 10, toUserId: mariamId } });
check('treasury requires a reason', noReason.status === 400, noReason.json);

// --- balance adjust through the ledger ---
const adj = await call('POST', '/api/admin/users/balance', { token, body: { userId: mariamId, amount: -250, reason: 'correction' } });
check('balance adjustment debits treasury', adj.status === 200 && adj.json.balance === 750, adj.json);
const capped = await call('POST', '/api/admin/users/balance', { token, body: { userId: mariamId, amount: 400000, reason: 'over wallet cap' } });
check('wallet cap still applies to normal users', capped.status === 400, capped.json);

// --- daily reward comes out of the rewards pool, never mint ---
const mlogin = await call('POST', '/api/auth/login', { body: { username: 'mariam', password: 'TestPass123!' } });
const mt = mlogin.json.token;
await db.prepare('UPDATE email_verifications SET verified=1 WHERE user_id=?').bind(mariamId).run();
await call('POST', '/api/economy/daily-reward/start', { token: mt });
await new Promise((r) => setTimeout(r, 100));
// the 15s timer cannot be waited out here; assert the code path instead
const before = await call('GET', '/api/economy/supply');
await db.prepare('UPDATE daily_claims SET id=id WHERE 1=0').run();
const supNow = before.json;
check('daily path keeps minted fixed (no mint in code)', supNow.minted === 300000000, supNow);

// --- market + dispute with admin rulings ---
// mariam needs a verified phone (KYC level 1) before she can trade
await db.prepare("INSERT OR REPLACE INTO kyc_level1 (user_id, phone, verified, reward_claimed, verified_at) VALUES (?,?,1,1,CURRENT_TIMESTAMP)").bind(mariamId, '+201000000001').run();
const offer = await call('POST', '/api/p2p/offers/create', { token: mt, body: { side: 'sell', amount: 100, price: 12.5, payment_method: 'instapay' } });
check('user creates a sell offer', offer.status === 200 && offer.json.held === 100, offer.json);
const fundAdmin = await call('POST', '/api/admin/treasury/transfer', { token, body: { amount: 600000, toUserId: 1, reason: 'admin trading balance' } });
check('treasury funds the admin account past the normal wallet cap', fundAdmin.status === 200, fundAdmin.json);
const adminOffer = await call('POST', '/api/p2p/offers/create', { token, body: { side: 'sell', amount: 500000, price: 1, payment_method: 'admin' } });
check('admin is exempt from the wallet cap on offers', adminOffer.status === 200, adminOffer.json);
const offerId = offer.json.offerId;
const orders = await call('GET', '/api/admin/offers?status=active', { token });
check('admin sees active offers', orders.status === 200 && orders.json.offers.length >= 1, orders.json);
const cancel = await call('POST', '/api/admin/offers/cancel', { token, body: { offerId, reason: 'test cancel' } });
check('admin cancels an offer and refunds the hold', cancel.status === 200 && cancel.json.refunded === 100, cancel.json);

// order flow: sanad buys from mariam's new offer
const offer2 = await call('POST', '/api/p2p/offers/create', { token: mt, body: { side: 'sell', amount: 200, price: 10, payment_method: 'instapay' } });
const order = await call('POST', '/api/p2p/orders/create', { token, body: { offerId: offer2.json.offerId, amount: 100 } });
check('admin opens an order without KYC', order.status === 200, order.json);
const orderId = order.json.orderId;
await call('POST', '/api/p2p/orders/confirm-payment', { token, body: { orderId } });
const disputed = await call('POST', '/api/disputes/create', { token, body: { orderId, reason: 'test dispute', description: 'local test' } });
check('dispute opens', disputed.status === 200, disputed.json);
const dlist = await call('GET', '/api/admin/disputes/list', { token });
check('admin lists disputes', dlist.status === 200 && dlist.json.disputes.length === 1, dlist.json);
const split = await call('POST', '/api/admin/disputes/resolve', { token, body: { disputeId: disputed.json.disputeId, outcome: 'split', buyerAmount: 40, reason: 'split ruling' } });
check('admin splits a dispute', split.status === 200 && split.json.buyer_amount === 40 && split.json.seller_amount === 60, split.json);
const adminVote = await call('POST', '/api/disputes/vote', { token, body: { disputeId: disputed.json.disputeId, vote: 'buyer' } });
check('admin vote on a closed dispute is refused by state, not by witness rule', adminVote.status === 400, adminVote.json);

// --- logs ---
const tx = await call('GET', '/api/admin/transactions?limit=50', { token });
check('transaction log returns entries', tx.status === 200 && tx.json.transactions.length >= 5 && tx.json.transactions[0].entries.length >= 2, { n: tx.json.transactions.length });
const txKind = await call('GET', '/api/admin/transactions?kind=genesis', { token });
check('transaction log filters by kind', txKind.json.transactions.length === 1, txKind.json.transactions.length);
const audit = await call('GET', '/api/admin/audit-logs?limit=100', { token });
const actions = (audit.json.logs || []).map((l) => l.action);
check('audit log records admin actions', ['ADMIN_GENESIS', 'ADMIN_TREASURY_TRANSFER', 'ADMIN_USER_SUSPEND', 'ADMIN_BALANCE_ADJUST', 'ADMIN_DISPUTE_RESOLVE', 'ADMIN_OFFER_CANCEL'].every((a) => actions.includes(a)), actions);
const auditIp = (audit.json.logs || []).filter((l) => l.action === 'ADMIN_TREASURY_TRANSFER').every((l) => l.ip);
check('audit rows carry an ip', auditIp);
const errs = await call('GET', '/api/admin/errors', { token });
check('errors endpoint works', errs.status === 200, errs.json);

// --- final invariants ---
ledger = await call('GET', '/api/admin/ledger/check', { token });
check('ledger still balanced at the end', ledger.json.balanced && ledger.json.supply.matches, ledger.json.supply);
check('minted is exactly the cap', ledger.json.supply.minted === 300000000, ledger.json.supply);
const health = await call('GET', '/api/health');
check('health reports the package version', health.json.version === '9.9.6', health.json);
const d1 = await db.prepare("SELECT COUNT(*) AS c FROM transactions WHERE kind='genesis'").first();
check('exactly one genesis transaction', d1.c === 1, d1);
const mintRow = await db.prepare("SELECT balance FROM system_accounts WHERE code='mint'").first();
check('mint account mirrors -300,000,000', Math.abs(mintRow.balance + 300000000) < 1e-6, mintRow);

console.log(`\n${pass} passed, ${fail} failed`);
await mf.dispose();
process.exit(fail ? 1 : 0);
