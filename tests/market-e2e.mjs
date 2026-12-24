// السوق end-to-end on the real worker: D1 + KV + R2 + Durable Object, via Miniflare.
// Run: npm run test:integration:market
import { Miniflare } from 'miniflare';
import fs from 'node:fs';

const rows = [];
function rec(group, name, call, status, ok, note) {
  rows.push({ group, name, call, status, result: ok ? 'PASS' : 'FAIL', note: note || '' });
}
async function block(label, fn) {
  try { await fn(); } catch (e) { console.error('BLOCK ERROR', label, e && e.stack ? e.stack : e); rec(label, 'BLOCK CRASHED', '-', '-', false, String(e.message || e).slice(0, 200)); }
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
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

// ---------- schema + genesis ----------
{
  const clean = schema.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  for (const st of clean.split(/;\s*\n/).map((x) => x.trim()).filter(Boolean)) {
    try { await db.prepare(st + ';').run(); } catch (e) { rec('schema', 'apply', st.slice(0, 40), 'ERR', false, String(e.message || e).slice(0, 120)); }
  }
  const g = 'genesis-market-test';
  await db.prepare('INSERT INTO transactions (tx_id, kind, note) VALUES (?,?,?)').bind(g, 'genesis', 'test genesis').run();
  await db.prepare("UPDATE system_accounts SET balance = balance + ? WHERE code='mint'").bind(-300000000).run();
  for (const [code, amt] of [['platform_treasury', 90000000], ['rewards_pool', 200000000], ['dev_pool', 10000000]]) {
    await db.prepare('UPDATE system_accounts SET balance = balance + ? WHERE code=?').bind(amt, code).run();
    await db.prepare('INSERT INTO ledger_entries (tx_id, account, delta, balance_after) SELECT ?, ?, ?, balance FROM system_accounts WHERE code=?').bind(g, code, amt, code).run();
  }
  await db.prepare("INSERT INTO ledger_entries (tx_id, account, delta, balance_after) SELECT ?, 'mint', ?, balance FROM system_accounts WHERE code='mint'").bind(g, -300000000).run();
  rec('schema', 'schema.sql applies', 'd1', 'OK', true, '');
}

async function otpFor(prefix, id) {
  const keys = (await otpkv.list()).keys.map((k) => k.name);
  const k = keys.find((x) => x.startsWith(`${prefix}${id}`));
  if (!k) return null;
  const v = JSON.parse(await otpkv.get(k));
  return v.otp || v.code;
}
// Funds a test account through the ledger (rewards_pool -> user), so the audit stays clean.
async function fund(userId, amount) {
  const tx = `fund-${userId}-${Math.random().toString(16).slice(2)}`;
  await db.prepare('INSERT INTO transactions (tx_id, kind, note) VALUES (?,?,?)').bind(tx, 'test_fund', 'harness funding').run();
  await db.prepare('UPDATE users SET balance = balance + ? WHERE id=?').bind(amount, userId).run();
  await db.prepare("INSERT INTO ledger_entries (tx_id, user_id, account, delta, balance_after) SELECT ?, id, 'user', ?, balance FROM users WHERE id=?").bind(tx, amount, userId).run();
  await db.prepare("UPDATE system_accounts SET balance = balance - ? WHERE code='rewards_pool'").bind(amount).run();
  await db.prepare("INSERT INTO ledger_entries (tx_id, account, delta, balance_after) SELECT ?, 'rewards_pool', ?, balance FROM system_accounts WHERE code='rewards_pool'").bind(tx, -amount).run();
}
const bal = async (id) => money(((await db.prepare('SELECT balance FROM users WHERE id=?').bind(id).first()) || {}).balance);
const escrow = async () => money(((await db.prepare("SELECT balance FROM system_accounts WHERE code='escrow'").first()) || {}).balance);

async function signUp(name, fundAmount = 200) {
  const u = { username: name, email: `${name}@test.local`, password: `Passw0rd!${name}` };
  const reg = await call('POST', '/api/auth/register', { body: u });
  const id = reg.json?.userId;
  const code = await otpFor('otp:', id);
  await call('POST', '/api/auth/verify-email', { body: { userId: id, otp: code } });
  const login = await call('POST', '/api/auth/login', { body: { username: u.username, password: u.password } });
  const token = login.json?.token;
  await fund(id, fundAmount);
  const start = await call('POST', '/api/kyc/level1/start', { token, body: { phone: `+20100000${String(id).padStart(4, '0')}` } });
  const pcode = await otpFor('phoneotp:', id);
  const ver = await call('POST', '/api/kyc/level1/verify', { token, body: { code: pcode } });
  return { id, token, kyc: ver.status === 200, start: start.status };
}

let admin, seller, buyer, w1, w2, w3, poor;
await block('setup', async () => {
  admin = await signUp('admin');
  admin.token = (await call('POST', '/api/auth/login', { body: { username: 'admin', password: 'Passw0rd!admin' } })).json?.token;
  seller = await signUp('seller');
  buyer = await signUp('buyer', 600);
  w1 = await signUp('witness1');
  w2 = await signUp('witness2');
  w3 = await signUp('witness3');
  poor = await signUp('poor');
  for (const [n, u] of [['seller', seller], ['buyer', buyer], ['witness1', w1], ['witness2', w2], ['witness3', w3]]) {
    const h = await call('POST', '/api/witness/hold', { token: u.token, body: { amount: 30 } });
    rec('setup', `${n}: KYC1 + 30 MSC witness stake`, 'POST /api/witness/hold', h.status, u.kyc && h.status === 200, h.json?.error || `staked=${h.json?.hold}`);
  }
  rec('setup', 'poor: KYC1 without a stake', 'kyc', poor.start, poor.kyc, 'no hold on purpose');
});

// ---------- the gate ----------
await block('gate', async () => {
  const blockedListing = await call('POST', '/api/market/products/create', {
    token: poor.token, body: { title: 'حاجة', category: 'books', price: 10, quantity: 1 },
  });
  rec('gate', 'listing without a stake is refused', 'POST /api/market/products/create', blockedListing.status,
    blockedListing.status === 403 && blockedListing.json?.error === 'MARKET_GATE', `missing=${(blockedListing.json?.missing || []).join(',')}`);
  const el = await call('GET', '/api/market/eligibility', { token: poor.token });
  rec('gate', 'eligibility explains what is missing', 'GET /api/market/eligibility', el.status,
    el.status === 200 && el.json?.eligible === false && (el.json.missing || []).includes('stake'), `missing=${(el.json?.missing || []).join(',')}`);
  const ok = await call('GET', '/api/market/eligibility', { token: seller.token });
  rec('gate', 'seller with stake is eligible', 'GET /api/market/eligibility', ok.status, ok.json?.eligible === true, `staked=${ok.json?.staked}`);
  const noExtra = ok.json?.rules || {};
  rec('gate', 'no per-order hold, 0% commission', 'rules', '-', noExtra.extra_hold_per_order === 0 && noExtra.commission === 0, JSON.stringify(noExtra));
});

let productId = 0;
await block('listing', async () => {
  const create = await call('POST', '/api/market/products/create', {
    token: seller.token,
    body: { title: 'آيفون 13 — 128 جيجا', description: 'مستعمل بحالة ممتازة', category: 'mobiles', price: 100, quantity: 2, delivery: 'hand', city: 'القاهرة' },
  });
  productId = create.json?.productId;
  rec('listing', 'seller publishes a listing', 'POST /api/market/products/create', create.status, create.status === 200 && !!productId, create.json?.error || `id=${productId}`);
  const list = await call('GET', '/api/market/products?category=mobiles');
  const found = (list.json?.products || []).some((p) => p.id === productId);
  rec('listing', 'it shows in the market grid', 'GET /api/market/products', list.status, found, `${(list.json?.products || []).length} items`);
  const one = await call('GET', `/api/market/products/get?id=${productId}`);
  rec('listing', 'product page carries the seller block', 'GET /api/market/products/get', one.status,
    one.status === 200 && one.json?.seller?.username === 'seller' && one.json?.product?.available === 2, `available=${one.json?.product?.available}`);
  const other = await call('GET', '/api/market/products?category=books');
  rec('listing', 'category filter keeps it out', 'GET /api/market/products?category=books', other.status,
    !(other.json?.products || []).some((p) => p.id === productId), `${(other.json?.products || []).length} items`);
  const own = await call('POST', '/api/market/orders/create', { token: seller.token, body: { productId, quantity: 1 } });
  rec('listing', 'a seller cannot buy their own listing', 'POST /api/market/orders/create', own.status, own.status === 400, own.json?.error);
});

let order1 = 0;
await block('happy path', async () => {
  const buyerBefore = await bal(buyer.id);
  const sellerBefore = await bal(seller.id);
  const escrowBefore = await escrow();
  const buy = await call('POST', '/api/market/orders/create', { token: buyer.token, body: { productId, quantity: 1, idempotencyKey: 'k1' } });
  order1 = buy.json?.orderId;
  const buyerAfter = await bal(buyer.id);
  const escrowAfter = await escrow();
  rec('escrow', 'buying holds the price in escrow', 'POST /api/market/orders/create', buy.status,
    buy.status === 200 && buyerBefore - buyerAfter === 100 && escrowAfter - escrowBefore === 100,
    `buyer ${buyerBefore}->${buyerAfter}, escrow ${escrowBefore}->${escrowAfter}`);
  const dup = await call('POST', '/api/market/orders/create', { token: buyer.token, body: { productId, quantity: 1, idempotencyKey: 'k1' } });
  rec('escrow', 'the same key does not charge twice', 'POST /api/market/orders/create', dup.status,
    dup.json?.idempotent === true && (await bal(buyer.id)) === buyerAfter, `orderId=${dup.json?.orderId}`);
  const deliver = await call('POST', '/api/market/orders/deliver', { token: seller.token, body: { orderId: order1 } });
  rec('escrow', 'seller marks delivered, the clock starts', 'POST /api/market/orders/deliver', deliver.status,
    deliver.status === 200 && deliver.json?.status === 'delivered' && !!deliver.json?.release_at, `release_at=${deliver.json?.release_at}`);
  const view = await call('GET', `/api/market/orders/get?id=${order1}`, { token: buyer.token });
  rec('escrow', 'buyer sees the countdown', 'GET /api/market/orders/get', view.status,
    view.status === 200 && view.json?.seconds_left > 86000 && view.json?.seconds_left <= 86400, `seconds_left=${view.json?.seconds_left}`);
  const confirm = await call('POST', '/api/market/orders/confirm', { token: buyer.token, body: { orderId: order1 } });
  const sellerAfter = await bal(seller.id);
  const escrowAfter2 = await escrow();
  rec('escrow', 'buyer confirms, money goes to the seller', 'POST /api/market/orders/confirm', confirm.status,
    confirm.status === 200 && sellerAfter - sellerBefore === 100 && escrowAfter2 === escrowBefore,
    `seller ${sellerBefore}->${sellerAfter}, escrow ${escrowAfter2}`);
  rec('escrow', 'no commission taken', 'ledger', '-', confirm.json?.released === 100, `released=${confirm.json?.released}`);
  const twice = await call('POST', '/api/market/orders/confirm', { token: buyer.token, body: { orderId: order1 } });
  rec('escrow', 'confirming twice cannot pay twice', 'POST /api/market/orders/confirm', twice.status,
    twice.status === 400 && (await bal(seller.id)) === sellerAfter, twice.json?.error);
  const stranger = await call('GET', `/api/market/orders/get?id=${order1}`, { token: w1.token });
  rec('escrow', 'an outsider cannot read the order', 'GET /api/market/orders/get', stranger.status, stranger.status === 403, stranger.json?.error);
});

// ---------- the 24-hour sweep ----------
async function runSweep(label) {
  // The real cron entry point when Miniflare exposes it, the admin ops hook otherwise.
  try {
    const worker = await mf.getWorker();
    if (worker && typeof worker.scheduled === 'function') {
      await worker.scheduled({ cron: '0 * * * *', scheduledTime: Date.now() });
      return `cron:${label}`;
    }
  } catch (e) { /* fall through */ }
  await call('POST', '/api/market/orders/release-due', { token: admin.token });
  return `ops:${label}`;
}

let order2 = 0;
await block('auto release', async () => {
  const buy = await call('POST', '/api/market/orders/create', { token: buyer.token, body: { productId, quantity: 1, idempotencyKey: 'k2' } });
  order2 = buy.json?.orderId;
  await call('POST', '/api/market/orders/deliver', { token: seller.token, body: { orderId: order2 } });
  const sellerBefore = await bal(seller.id);
  // 24 hours later: the buyer is still silent.
  await db.prepare("UPDATE market_orders SET release_at = datetime('now','-1 minute') WHERE id=?").bind(order2).run();
  const how = await runSweep('first');
  const sellerAfter = await bal(seller.id);
  const row = await db.prepare('SELECT status, release_reason FROM market_orders WHERE id=?').bind(order2).first();
  rec('auto', 'silent buyer: the sweep releases to the seller', 'cron', 'OK',
    row.status === 'released' && row.release_reason === 'auto' && sellerAfter - sellerBefore === 100,
    `${how} seller ${sellerBefore}->${sellerAfter}`);
  await runSweep('second');
  const sellerAgain = await bal(seller.id);
  rec('auto', 'running the sweep again pays nothing', 'cron', 'OK', sellerAgain === sellerAfter, `seller ${sellerAgain}`);
  const note = await db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE user_id=? AND message LIKE '%24 ساعة%'").bind(buyer.id).first();
  rec('auto', 'the buyer is told the escrow moved', 'notifications', 'OK', Number(note.c) > 0, `count=${note.c}`);
});

// ---------- dispute stops the clock ----------
let product2 = 0, order3 = 0, order4 = 0;
await block('dispute', async () => {
  const p = await call('POST', '/api/market/products/create', {
    token: seller.token, body: { title: 'كتاب نادر', category: 'books', price: 50, quantity: 2, delivery: 'shipping', city: 'الجيزة' },
  });
  product2 = p.json?.productId;
  const b3 = await call('POST', '/api/market/orders/create', { token: buyer.token, body: { productId: product2, quantity: 1, idempotencyKey: 'k3' } });
  order3 = b3.json?.orderId;
  await call('POST', '/api/market/orders/deliver', { token: seller.token, body: { orderId: order3 } });
  const dis = await call('POST', '/api/market/orders/dispute', { token: buyer.token, body: { orderId: order3, reason: 'الكتاب وصل متبهدل' } });
  const row = await db.prepare('SELECT status, release_at FROM market_orders WHERE id=?').bind(order3).first();
  rec('dispute', 'opening a dispute stops the 24h clock', 'POST /api/market/orders/dispute', dis.status,
    dis.status === 200 && row.status === 'disputed' && row.release_at === null, `status=${row.status} release_at=${row.release_at}`);
  await db.prepare("UPDATE market_orders SET disputed_at = datetime('now','-3 days') WHERE id=?").bind(order3).run();
  await runSweep('disputed');
  const after = await db.prepare('SELECT status FROM market_orders WHERE id=?').bind(order3).first();
  rec('dispute', 'the sweep leaves a disputed order alone', 'cron', 'OK', after.status === 'disputed', `status=${after.status}`);

  const open = await call('GET', '/api/disputes/open', { token: w1.token });
  const listed = (open.json?.disputes || []).find((d) => d.kind === 'market' && Number(d.amount) === 50);
  rec('dispute', 'witnesses see the market case in the same queue', 'GET /api/disputes/open', open.status,
    !!listed && listed.kind === 'market' && !!listed.buyer && !!listed.seller, listed ? `buyer=${listed.buyer} seller=${listed.seller}` : 'not listed');

  const sellerBefore = await bal(seller.id);
  for (const w of [w1, w2, w3]) {
    await call('POST', '/api/disputes/vote', { token: w.token, body: { disputeId: dis.json?.disputeId, vote: 'seller' } });
  }
  const marketCaseId = Number(dis.json?.disputeId) - 1000000;
  const resolved = await db.prepare('SELECT status, resolution FROM market_disputes WHERE id=?').bind(marketCaseId).first();
  const orderRow = await db.prepare('SELECT status FROM market_orders WHERE id=?').bind(order3).first();
  const sellerAfter = await bal(seller.id);
  rec('dispute', '3 witness votes release the escrow to the seller', 'POST /api/disputes/vote', 'OK',
    resolved.status === 'resolved' && orderRow.status === 'released' && sellerAfter - sellerBefore === 50,
    `${resolved.resolution} seller ${sellerBefore}->${sellerAfter}`);
  const second = await call('POST', '/api/disputes/vote', { token: w1.token, body: { disputeId: dis.json?.disputeId, vote: 'buyer' } });
  rec('dispute', 'a closed case takes no more votes', 'POST /api/disputes/vote', second.status, second.status === 400, second.json?.error);

  // buyer-majority case refunds instead
  const b4 = await call('POST', '/api/market/orders/create', { token: buyer.token, body: { productId: product2, quantity: 1, idempotencyKey: 'k4' } });
  order4 = b4.json?.orderId;
  const d4 = await call('POST', '/api/market/orders/dispute', { token: buyer.token, body: { orderId: order4, reason: 'المنتج مش زي الوصف' } });
  const buyerBefore = await bal(buyer.id);
  for (const w of [w1, w2, w3]) {
    await call('POST', '/api/disputes/vote', { token: w.token, body: { disputeId: d4.json?.disputeId, vote: 'buyer' } });
  }
  const buyerAfter = await bal(buyer.id);
  const o4 = await db.prepare('SELECT status, release_reason FROM market_orders WHERE id=?').bind(order4).first();
  rec('dispute', 'a buyer majority refunds the buyer', 'POST /api/disputes/vote', 'OK',
    o4.status === 'refunded' && buyerAfter - buyerBefore === 50, `buyer ${buyerBefore}->${buyerAfter} reason=${o4.release_reason}`);
});

// ---------- cancel + ledger ----------
await block('cancel + ledger', async () => {
  const p = await call('POST', '/api/market/products/create', {
    token: seller.token, body: { title: 'طقم صواني تقديم', category: 'home_supplies', price: 20, quantity: 1 },
  });
  const pid = p.json?.productId;
  const b = await call('POST', '/api/market/orders/create', { token: buyer.token, body: { productId: pid, quantity: 1, idempotencyKey: 'k5' } });
  const buyerBefore = await bal(buyer.id);
  const c = await call('POST', '/api/market/orders/cancel', { token: buyer.token, body: { orderId: b.json?.orderId } });
  const buyerAfter = await bal(buyer.id);
  const prod = await db.prepare('SELECT sold, status FROM market_products WHERE id=?').bind(pid).first();
  rec('cancel', 'cancelling before delivery refunds the buyer', 'POST /api/market/orders/cancel', c.status,
    c.status === 200 && buyerAfter - buyerBefore === 20 && Number(prod.sold) === 0, `buyer ${buyerBefore}->${buyerAfter} sold=${prod.sold}`);
  const bad = await call('POST', '/api/market/orders/deliver', { token: buyer.token, body: { orderId: b.json?.orderId } });
  rec('cancel', 'only the seller can mark delivery', 'POST /api/market/orders/deliver', bad.status, bad.status === 403 || bad.status === 400, bad.json?.error);

  const badTx = await db.prepare('SELECT tx_id FROM ledger_entries GROUP BY tx_id HAVING ABS(SUM(delta)) > 0.000001').all();
  rec('ledger', 'every market transaction balances to zero', 'd1', 'OK', (badTx.results || []).length === 0, `${(badTx.results || []).length} imbalanced`);
  const escrowRow = await escrow();
  rec('ledger', 'escrow holds exactly the open orders', 'd1', 'OK', escrowRow === 0, `escrow=${escrowRow}`);
  const kinds = await db.prepare("SELECT kind, COUNT(*) AS c FROM transactions WHERE kind LIKE 'market_%' GROUP BY kind").all();
  rec('ledger', 'market movements are their own transaction kinds', 'd1', 'OK', (kinds.results || []).length >= 3,
    (kinds.results || []).map((k) => `${k.kind}=${k.c}`).join(' '));
});

// ---------- report ----------
const pass = rows.filter((r) => r.result === 'PASS').length;
const fail = rows.filter((r) => r.result !== 'PASS').length;
for (const r of rows) console.log(`${r.result === 'PASS' ? 'PASS' : 'FAIL'}  ${r.group.padEnd(10)} ${r.name}  [${r.call}] ${r.note}`);
console.log(`\n${pass} passed, ${fail} failed, ${rows.length} checks`);
await mf.dispose();
process.exit(fail ? 1 : 0);
