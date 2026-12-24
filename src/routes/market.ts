// السوق — the products marketplace. People sell goods priced in MSC; the
// platform holds the money only. Escrow is the only thing taken from a buyer:
// staking is a membership gate (witness + 30 MSC stake), never a per-order hold.
//
// Order lifecycle:
//   held ──(seller marks delivered)──> delivered ──(buyer confirms)──> released
//     │                                    │
//     │                                    └──(24h silence)──> released (auto)
//     └──(buyer cancels before delivery)──> cancelled (refund)
//   held|delivered ──(either party opens a dispute)──> disputed (clock stops)
//   disputed ──(3 witness votes)──> released to seller | refunded to buyer
import { verifySession, isSuperAdmin } from '../middleware/security';
import { postTx, round6 } from '../utils/ledger';
import { ensureWitnessSchema } from './witness';

const MIN_STAKE = 30;
const RELEASE_HOURS = 24;
const WITNESS_VOTES = 3;
// A market case lives in its own table (the p2p disputes table is tied to
// p2p_orders by a foreign key), but it is the same arbitration: the same
// witnesses, the same three-vote majority, the same thread. To the rest of the
// app it is one id space: a market case is shown as 1,000,000 + row id, so the
// witness desk and the case page need no extra flag.
export const MARKET_ID_BASE = 1000000;
const MAX_PHOTO = 3 * 1024 * 1024;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_QTY = 999;

// Order of the chips on the market page, "all" first.
export const CATEGORIES = ['electronics', 'mobiles', 'clothing', 'home_food', 'home_supplies', 'books', 'sports', 'kids', 'services'];

function json(body: any, status = 200) {
  return Response.json(body, { status });
}
function num(v: any): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function text(v: any, max: number): string {
  return String(v === null || v === undefined ? '' : v).trim().slice(0, max);
}

let schemaReady = false;
export async function ensureMarketSchema(env: any) {
  if (schemaReady) return;
  const stmts = [
    `CREATE TABLE IF NOT EXISTS market_products (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       seller_id INTEGER NOT NULL,
       title TEXT NOT NULL,
       description TEXT,
       category TEXT NOT NULL,
       price_msc REAL NOT NULL CHECK(price_msc > 0),
       quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity > 0),
       sold INTEGER NOT NULL DEFAULT 0 CHECK(sold >= 0),
       delivery TEXT NOT NULL DEFAULT 'shipping',
       city TEXT,
       image_key TEXT,
       status TEXT NOT NULL DEFAULT 'active',
       created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
       updated_at DATETIME
     )`,
    `CREATE INDEX IF NOT EXISTS idx_market_products_status ON market_products(status, category)`,
    `CREATE INDEX IF NOT EXISTS idx_market_products_seller ON market_products(seller_id)`,
    `CREATE TABLE IF NOT EXISTS market_orders (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       product_id INTEGER NOT NULL,
       buyer_id INTEGER NOT NULL,
       seller_id INTEGER NOT NULL,
       quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity > 0),
       unit_price REAL NOT NULL CHECK(unit_price > 0),
       amount REAL NOT NULL CHECK(amount > 0),
       escrow_amount REAL NOT NULL DEFAULT 0 CHECK(escrow_amount >= 0),
       status TEXT NOT NULL DEFAULT 'held',
       delivered_at DATETIME,
       release_at DATETIME,
       released_at DATETIME,
       release_reason TEXT,
       release_tx TEXT,
       disputed_at DATETIME,
       idempotency_key TEXT,
       created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
       updated_at DATETIME,
       UNIQUE(buyer_id, idempotency_key)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_market_orders_status ON market_orders(status, release_at)`,
    `CREATE INDEX IF NOT EXISTS idx_market_orders_buyer ON market_orders(buyer_id)`,
    `CREATE INDEX IF NOT EXISTS idx_market_orders_seller ON market_orders(seller_id)`,
    `INSERT OR IGNORE INTO system_accounts (code, balance) VALUES ('escrow', 0)`,
  ];
  for (const s of stmts) {
    try { await env.DB.prepare(s).run(); } catch (e) { console.error('market schema', s.slice(0, 48), e); }
  }
  for (const s of [
    `CREATE TABLE IF NOT EXISTS market_disputes (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL UNIQUE, creator_id INTEGER NOT NULL, reason TEXT NOT NULL, description TEXT, status TEXT NOT NULL DEFAULT 'open', resolution TEXT, resolved_at DATETIME, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS market_dispute_votes (id INTEGER PRIMARY KEY AUTOINCREMENT, dispute_id INTEGER NOT NULL, witness_id INTEGER NOT NULL, vote TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(dispute_id, witness_id))`,
    `CREATE TABLE IF NOT EXISTS market_dispute_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, dispute_id INTEGER NOT NULL, user_id INTEGER NOT NULL, body TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`,
  ]) {
    try { await env.DB.prepare(s).run(); } catch (e) { console.error('market dispute schema', e); }
  }
  schemaReady = true;
}

// Who may buy or sell: KYC level 1 and an active witness stake of 30 MSC.
// Staking opens the market; it is not charged per order.
export async function marketEligibility(env: any, session: any) {
  if (isSuperAdmin(session)) {
    return { eligible: true, admin: true, kyc: true, witness: true, staked: MIN_STAKE, min_stake: MIN_STAKE, missing: [] as string[] };
  }
  const userId = Number(session?.id);
  const k = (await env.DB.prepare('SELECT verified FROM kyc_level1 WHERE user_id=? AND verified=1').bind(userId).first()) as any;
  const w = (await env.DB.prepare('SELECT is_active FROM witnesses WHERE user_id=?').bind(userId).first()) as any;
  const h = (await env.DB.prepare('SELECT amount FROM witness_holds WHERE user_id=?').bind(userId).first()) as any;
  const s = (await env.DB.prepare("SELECT COALESCE(SUM(amount),0) AS total FROM stakes WHERE user_id=? AND status='active'").bind(userId).first()) as any;
  const staked = round6(num(h?.amount) + num(s?.total));
  const kyc = !!k?.verified;
  const witness = !!num(w?.is_active);
  const missing: string[] = [];
  if (!kyc) missing.push('kyc');
  if (!witness) missing.push('witness');
  if (staked < MIN_STAKE) missing.push('stake');
  return { eligible: kyc && witness && staked >= MIN_STAKE, kyc, witness, staked, min_stake: MIN_STAKE, missing };
}

async function notify(env: any, userId: number, title: string, message: string, type = 'info') {
  try {
    await env.DB.prepare('INSERT INTO notifications (user_id, title, message, type) VALUES (?,?,?,?)')
      .bind(userId, title.slice(0, 120), message.slice(0, 400), type).run();
  } catch (e) { console.error('market notify', e); }
}

// Money out of escrow, exactly once. The guarded UPDATE is the lock: a second
// caller finds the order already moved and does nothing.
async function settle(env: any, order: any, to: 'seller' | 'buyer', reason: string) {
  const from = order.status;
  const next = to === 'seller' ? 'released' : 'refunded';
  const amount = round6(num(order.escrow_amount));
  const guard = await env.DB.prepare(
    `UPDATE market_orders SET status=?, released_at=CURRENT_TIMESTAMP, release_reason=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND status=?`
  ).bind(next, reason, order.id, from).run();
  if (!guard.meta.changes) return { settled: false, reason: 'already moved' };
  let txId: string | null = null;
  if (amount > 0) {
    try {
      const r = await postTx(env, {
        kind: next === 'released' ? 'market_release' : 'market_refund',
        actorId: to === 'seller' ? order.seller_id : order.buyer_id,
        refType: 'market_order', refId: order.id,
        note: `${next} order ${order.id}: ${reason}`,
        entries: [{ account: 'escrow', delta: -amount }, { userId: to === 'seller' ? order.seller_id : order.buyer_id, delta: amount }],
      });
      txId = r.txId;
    } catch (e: any) {
      // Put the order back so the money is never marked moved without moving.
      await env.DB.prepare('UPDATE market_orders SET status=?, released_at=NULL, release_reason=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?')
        .bind(from, order.id).run();
      throw e;
    }
    await env.DB.prepare('UPDATE market_orders SET release_tx=? WHERE id=?').bind(txId, order.id).run();
  }
  return { settled: true, amount, txId };
}

// The hourly cron sweeps orders whose 24 hours ran out with the buyer silent.
export async function releaseDueMarketOrders(env: any, limit = 25) {
  await ensureMarketSchema(env);
  let released = 0;
  const rows = (await env.DB.prepare(
    "SELECT * FROM market_orders WHERE status='delivered' AND release_at IS NOT NULL AND release_at <= datetime('now') ORDER BY release_at ASC LIMIT ?"
  ).bind(limit).all()) as any;
  for (const order of rows.results || []) {
    try {
      const r = await settle(env, order, 'seller', 'auto');
      if (r.settled) {
        released += 1;
        await notify(env, order.seller_id, 'السوق: تحرر الضمان تلقائيًا', `الطلب #${order.id} — حُرِّر ${round6(num(r.amount))} MSC لصالحك بعد مضي 24 ساعة على إشعار التسليم دون اعتراض المشتري.`, 'success');
        await notify(env, order.buyer_id, 'السوق: تحرر الضمان', `الطلب #${order.id} — مضت 24 ساعة على إشعار التسليم دون تأكيد الاستلام، فحُرِّر الضمان للبائع.`, 'warning');
      }
    } catch (e) {
      console.error('market auto-release', order.id, e);
    }
  }
  return { released };
}

// A market dispute is decided by the witnesses, not by an admin: three votes,
// majority wins. Buyer majority refunds; seller majority releases.
export async function resolveMarketDispute(env: any, disputeId: number) {
  const d = (await env.DB.prepare("SELECT * FROM market_disputes WHERE id=? AND status='open'").bind(disputeId).first()) as any;
  if (!d) return { resolved: false, reason: 'not open' };
  const rows = (await env.DB.prepare('SELECT vote, COUNT(*) AS c FROM market_dispute_votes WHERE dispute_id=? GROUP BY vote').bind(disputeId).all()) as any;
  const tally: Record<string, number> = { buyer: 0, seller: 0 };
  for (const r of rows.results || []) tally[r.vote] = num(r.c);
  const total = tally.buyer + tally.seller;
  if (total < WITNESS_VOTES) return { resolved: false, votes: total, needed: WITNESS_VOTES };
  if (tally.buyer === tally.seller) return { resolved: false, votes: total, tie: true };
  const winner = tally.buyer > tally.seller ? 'buyer' : 'seller';
  const order = (await env.DB.prepare('SELECT * FROM market_orders WHERE id=?').bind(d.order_id).first()) as any;
  if (!order) return { resolved: false, reason: 'order missing' };
  const guard = await env.DB.prepare(
    "UPDATE market_disputes SET status='resolved', resolution=?, resolved_at=CURRENT_TIMESTAMP WHERE id=? AND status='open'"
  ).bind(`witnesses:${winner}:${tally.buyer}-${tally.seller}`, disputeId).run();
  if (!guard.meta.changes) return { resolved: false, reason: 'already decided' };
  let result: any = { settled: false };
  try {
    result = await settle(env, order, winner, winner === 'buyer' ? 'witness_buyer' : 'witness_seller');
  } catch (e) {
    await env.DB.prepare("UPDATE market_disputes SET status='open', resolution=NULL, resolved_at=NULL WHERE id=?").bind(disputeId).run();
    throw e;
  }
  await notify(env, order.buyer_id, 'السوق: الشهود حكموا في النزاع', winner === 'buyer'
    ? `انتهى النزاع على الطلب #${order.id} لصالحك، ورُدَّ الضمان إليك.`
    : `انتهى النزاع على الطلب #${order.id} لصالح البائع، وحُرِّر الضمان له.`, winner === 'buyer' ? 'success' : 'warning');
  await notify(env, order.seller_id, 'السوق: الشهود حكموا في النزاع', winner === 'seller'
    ? `انتهى النزاع على الطلب #${order.id} لصالحك، وحُرِّر الضمان لك.`
    : `انتهى النزاع على الطلب #${order.id} لصالح المشتري، ورُدَّ الضمان إليه.`, winner === 'seller' ? 'success' : 'warning');
  return { resolved: true, winner, votes: tally, ...result };
}

export async function handleMarket(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  const session = await verifySession(token, env);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  await ensureMarketSchema(env);
  await ensureWitnessSchema(env);
  const me = session ? Number(session.id) : 0;

  // ---------- photos ----------
  if (path.startsWith('/api/market/image/') && request.method === 'GET') {
    const key = decodeURIComponent(path.slice('/api/market/image/'.length));
    if (!key.startsWith('market/') || key.includes('..')) return json({ error: 'Bad key' }, 400);
    try {
      const obj = (await env.R2.get(key)) as any;
      if (!obj) return json({ error: 'Not found' }, 404);
      return new Response(obj.body, {
        headers: {
          'Content-Type': obj.httpMetadata?.contentType || 'image/jpeg',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (e) {
      console.error('market image', e);
      return json({ error: 'Image unavailable' }, 500);
    }
  }

  if (path.endsWith('/market/categories') && request.method === 'GET') {
    return json({ categories: CATEGORIES.map((c) => ({ key: c, label: `shop.cat.${c}` })) });
  }

  // ---------- browse ----------
  if (path.endsWith('/market/products') && request.method === 'GET') {
    const category = text(url.searchParams.get('category'), 30);
    const q = text(url.searchParams.get('q'), 60);
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '24', 10) || 24, 1), 60);
    const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
    let where = "p.status='active' AND (p.quantity - p.sold) > 0";
    const binds: any[] = [];
    if (category && CATEGORIES.includes(category)) { where += ' AND p.category=?'; binds.push(category); }
    if (q) { where += ' AND (p.title LIKE ? OR p.description LIKE ?)'; binds.push(`%${q}%`, `%${q}%`); }
    const rows = (await env.DB.prepare(
      `SELECT p.id, p.title, p.price_msc, p.category, p.city, p.image_key, p.quantity, p.sold, p.delivery, p.created_at,
              u.username AS seller, u.reputation AS seller_rep
         FROM market_products p JOIN users u ON u.id=p.seller_id
        WHERE ${where} ORDER BY p.id DESC LIMIT ? OFFSET ?`
    ).bind(...binds, limit, offset).all()) as any;
    return json({ products: rows.results || [], category: category || 'all', q, limit, offset });
  }

  if (path.endsWith('/market/products/get') && request.method === 'GET') {
    const id = Number(url.searchParams.get('id'));
    if (!id) return json({ error: 'id required' }, 400);
    const p = (await env.DB.prepare(
      `SELECT p.*, u.username AS seller, u.reputation AS seller_rep, u.created_at AS seller_since, u.kyc_level AS seller_kyc
         FROM market_products p JOIN users u ON u.id=p.seller_id WHERE p.id=?`
    ).bind(id).first()) as any;
    if (!p) return json({ error: 'Product not found' }, 404);
    const deals = (await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM market_orders WHERE seller_id=? AND status='released'"
    ).bind(p.seller_id).first()) as any;
    const sold = num(p.sold);
    const available = Math.max(num(p.quantity) - sold, 0);
    const viewer = session
      ? await marketEligibility(env, session)
      : { eligible: false, kyc: false, witness: false, staked: 0, min_stake: MIN_STAKE, missing: ['kyc', 'witness', 'stake'] };
    return json({
      product: {
        id: p.id, title: p.title, description: p.description, category: p.category, price_msc: p.price_msc,
        quantity: p.quantity, sold, available, delivery: p.delivery, city: p.city, image_key: p.image_key,
        status: p.status, created_at: p.created_at, seller_id: p.seller_id,
      },
      seller: { username: p.seller, reputation: p.seller_rep, since: p.seller_since, kyc: num(p.seller_kyc), deals: num(deals?.c) },
      viewer: { ...viewer, is_owner: me === p.seller_id, signed_in: !!session },
    });
  }

  if (!session) return json({ error: 'Auth required' }, 401);

  if (path.endsWith('/market/eligibility') && request.method === 'GET') {
    return json({
      ...(await marketEligibility(env, session)),
      rules: { min_stake: MIN_STAKE, release_hours: RELEASE_HOURS, commission: 0, extra_hold_per_order: 0 },
    });
  }

  // ---------- my listings ----------
  if (path.endsWith('/market/mine') && request.method === 'GET') {
    const rows = (await env.DB.prepare(
      'SELECT id, title, price_msc, category, quantity, sold, status, image_key, created_at FROM market_products WHERE seller_id=? ORDER BY id DESC LIMIT 100'
    ).bind(me).all()) as any;
    return json({ products: rows.results || [] });
  }

  // ---------- create a listing ----------
  if (path.endsWith('/market/products/create') && request.method === 'POST') {
    try {
      const gate = await marketEligibility(env, session);
      if (!gate.eligible) return json({ error: 'MARKET_GATE', message: 'KYC level 1 and a 30 MSC witness stake are required', missing: gate.missing }, 403);
      const ct = request.headers.get('Content-Type') || '';
      let body: any = {};
      let photo: any = null;
      if (ct.includes('multipart/form-data')) {
        const fd = await request.formData();
        body = {
          title: fd.get('title'), description: fd.get('description'), category: fd.get('category'),
          price: fd.get('price'), quantity: fd.get('quantity'), delivery: fd.get('delivery'), city: fd.get('city'),
        };
        const f = fd.get('photo');
        if (f && typeof f === 'object' && 'arrayBuffer' in (f as any)) photo = f;
      } else {
        body = await request.json() as any;
      }
      const title = text(body.title, 80);
      const description = text(body.description, 1200);
      const category = text(body.category, 30);
      const price = round6(num(body.price));
      const quantity = Math.min(Math.max(Math.trunc(num(body.quantity)) || 1, 1), MAX_QTY);
      const delivery = body.delivery === 'hand' ? 'hand' : 'shipping';
      const city = text(body.city, 40);
      if (title.length < 3) return json({ error: 'Title is too short' }, 400);
      if (!CATEGORIES.includes(category)) return json({ error: 'Pick a category' }, 400);
      if (!(price > 0)) return json({ error: 'Price must be a positive number of MSC' }, 400);
      if (price > 300000) return json({ error: 'Price is above the wallet limit' }, 400);

      let imageKey: string | null = null;
      if (photo) {
        if (photo.size > MAX_PHOTO) return json({ error: 'Photo is larger than 3MB' }, 400);
        if (!PHOTO_TYPES.includes(photo.type)) return json({ error: 'Photo must be JPEG, PNG or WebP' }, 400);
        const safe = String(photo.name || 'photo.jpg').replace(/[^A-Za-z0-9._-]/g, '_').slice(-50);
        imageKey = `market/${me}/${Date.now()}_${safe}`;
        try {
          await env.R2.put(imageKey, await photo.arrayBuffer(), { httpMetadata: { contentType: photo.type } });
        } catch (e) {
          console.error('market photo', e);
          imageKey = null;
        }
      }

      const ins = await env.DB.prepare(
        "INSERT INTO market_products (seller_id, title, description, category, price_msc, quantity, delivery, city, image_key, status) VALUES (?,?,?,?,?,?,?,?,?, 'active')"
      ).bind(me, title, description, category, price, quantity, delivery, city || null, imageKey).run();
      const productId = Number(ins.meta.last_row_id);
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details) VALUES (?,?,?,?)')
        .bind(me, 'market_listing_create', ip, JSON.stringify({ productId, price, quantity, category })).run();
      return json({ success: true, productId, image_key: imageKey });
    } catch (e: any) {
      console.error('market create', e);
      return json({ error: 'Could not publish the listing' }, 500);
    }
  }

  if (path.endsWith('/market/products/close') && request.method === 'POST') {
    const { productId } = await request.json() as any;
    const id = Number(productId);
    if (!id) return json({ error: 'productId required' }, 400);
    const p = (await env.DB.prepare('SELECT * FROM market_products WHERE id=?').bind(id).first()) as any;
    if (!p) return json({ error: 'Product not found' }, 404);
    if (p.seller_id !== me && !isSuperAdmin(session)) return json({ error: 'Not your listing' }, 403);
    await env.DB.prepare("UPDATE market_products SET status='removed', updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(id).run();
    return json({ success: true });
  }

  // ---------- orders ----------
  if (path.endsWith('/market/orders/create') && request.method === 'POST') {
    try {
      const gate = await marketEligibility(env, session);
      if (!gate.eligible) return json({ error: 'MARKET_GATE', message: 'KYC level 1 and a 30 MSC witness stake are required', missing: gate.missing }, 403);
      const body = await request.json() as any;
      const productId = Number(body.productId);
      const quantity = Math.min(Math.max(Math.trunc(num(body.quantity)) || 1, 1), MAX_QTY);
      if (!productId) return json({ error: 'productId required' }, 400);

      const key = body.idempotencyKey ? text(body.idempotencyKey, 80) : null;
      if (key) {
        const ex = (await env.DB.prepare('SELECT id FROM market_orders WHERE buyer_id=? AND idempotency_key=?').bind(me, key).first()) as any;
        if (ex) return json({ success: true, orderId: ex.id, idempotent: true });
      }

      const p = (await env.DB.prepare("SELECT * FROM market_products WHERE id=? AND status='active'").bind(productId).first()) as any;
      if (!p) return json({ error: 'This listing is not available' }, 404);
      if (p.seller_id === me) return json({ error: 'You cannot buy your own listing' }, 400);
      const available = Math.max(num(p.quantity) - num(p.sold), 0);
      if (quantity > available) return json({ error: `Only ${available} left` }, 400);

      const amount = round6(num(p.price_msc) * quantity);
      const u = (await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(me).first()) as any;
      if (round6(num(u?.balance)) < amount) return json({ error: 'Not enough MSC for the escrow' }, 400);

      // Stock first: the guarded UPDATE stops two buyers taking the same last item.
      const stock = await env.DB.prepare(
        "UPDATE market_products SET sold = sold + ?, status = CASE WHEN sold + ? >= quantity THEN 'sold_out' ELSE status END, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='active' AND (quantity - sold) >= ?"
      ).bind(quantity, quantity, productId, quantity).run();
      if (!stock.meta.changes) return json({ error: 'Someone took the last one first' }, 409);

      const ins = await env.DB.prepare(
        "INSERT INTO market_orders (product_id, buyer_id, seller_id, quantity, unit_price, amount, escrow_amount, status, idempotency_key) VALUES (?,?,?,?,?,?,?, 'held', ?)"
      ).bind(productId, me, p.seller_id, quantity, num(p.price_msc), amount, amount, key).run();
      const orderId = Number(ins.meta.last_row_id);

      let txId: string | null = null;
      try {
        const r = await postTx(env, {
          kind: 'market_escrow', actorId: me, refType: 'market_order', refId: orderId,
          note: `escrow ${amount} for market order ${orderId}`,
          entries: [{ userId: me, delta: -amount }, { account: 'escrow', delta: amount }],
        });
        txId = r.txId;
      } catch (e: any) {
        await env.DB.prepare("UPDATE market_orders SET status='failed', updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(orderId).run();
        await env.DB.prepare("UPDATE market_products SET sold = MAX(sold - ?, 0), status = CASE WHEN status='sold_out' THEN 'active' ELSE status END, updated_at=CURRENT_TIMESTAMP WHERE id=?")
          .bind(quantity, productId).run();
        return json({ error: String(e?.message || 'Escrow failed') }, 400);
      }

      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details) VALUES (?,?,?,?)')
        .bind(me, 'market_order_create', ip, JSON.stringify({ orderId, productId, amount, txId })).run();
      await notify(env, p.seller_id, 'السوق: طلب جديد', `تم شراء «${text(p.title, 60)}» — ${amount} MSC محجوزة في الضمان. علِّم التسليم عند الإرسال.`, 'info');
      const bal = (await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(me).first()) as any;
      return json({ success: true, orderId, amount, escrow: amount, balance: round6(num(bal?.balance)), txId });
    } catch (e: any) {
      console.error('market order create', e);
      return json({ error: 'Order failed' }, 500);
    }
  }

  if (path.endsWith('/market/orders/deliver') && request.method === 'POST') {
    try {
      const { orderId } = await request.json() as any;
      const id = Number(orderId);
      const order = (await env.DB.prepare('SELECT * FROM market_orders WHERE id=?').bind(id).first()) as any;
      if (!order) return json({ error: 'Order not found' }, 404);
      if (order.seller_id !== me) return json({ error: 'Only the seller marks delivery' }, 403);
      if (order.status !== 'held') return json({ error: `Order is ${order.status}` }, 400);
      const done = await env.DB.prepare(
        `UPDATE market_orders SET status='delivered', delivered_at=CURRENT_TIMESTAMP,
                release_at=datetime('now','+${RELEASE_HOURS} hours'), updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND status='held'`
      ).bind(id).run();
      if (!done.meta.changes) return json({ error: 'Order already moved' }, 400);
      await notify(env, order.buyer_id, 'السوق: البائع أعلن التسليم',
        `الطلب #${id} — أكِّد الاستلام عند وصوله. وإن لم تؤكِّد خلال ${RELEASE_HOURS} ساعة من إشعار التسليم، يُحرَّر الضمان للبائع تلقائيًا. وعند وجود مشكلة، افتح نزاعًا قبل انتهاء المدة.`, 'info');
      const fresh = (await env.DB.prepare('SELECT status, delivered_at, release_at FROM market_orders WHERE id=?').bind(id).first()) as any;
      return json({ success: true, ...fresh });
    } catch (e: any) {
      console.error('market deliver', e);
      return json({ error: 'Could not mark delivery' }, 500);
    }
  }

  if (path.endsWith('/market/orders/confirm') && request.method === 'POST') {
    try {
      const { orderId } = await request.json() as any;
      const id = Number(orderId);
      const order = (await env.DB.prepare('SELECT * FROM market_orders WHERE id=?').bind(id).first()) as any;
      if (!order) return json({ error: 'Order not found' }, 404);
      if (order.buyer_id !== me) return json({ error: 'Only the buyer confirms receipt' }, 403);
      if (!['held', 'delivered'].includes(order.status)) return json({ error: `Order is ${order.status}` }, 400);
      const r = await settle(env, order, 'seller', 'buyer');
      if (!r.settled) return json({ error: 'Order already moved' }, 400);
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details) VALUES (?,?,?)')
        .bind(me, 'market_order_confirm', JSON.stringify({ orderId: id, amount: r.amount, txId: r.txId })).run();
      await notify(env, order.seller_id, 'السوق: المشتري أكد الاستلام', `الطلب #${id} — حُرِّر ${round6(num(r.amount))} MSC لصالحك.`, 'success');
      const bal = (await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(me).first()) as any;
      return json({ success: true, released: r.amount, txId: r.txId, balance: round6(num(bal?.balance)) });
    } catch (e: any) {
      console.error('market confirm', e);
      return json({ error: 'Could not release the escrow' }, 500);
    }
  }

  if (path.endsWith('/market/orders/cancel') && request.method === 'POST') {
    try {
      const { orderId } = await request.json() as any;
      const id = Number(orderId);
      const order = (await env.DB.prepare('SELECT * FROM market_orders WHERE id=?').bind(id).first()) as any;
      if (!order) return json({ error: 'Order not found' }, 404);
      if (order.buyer_id !== me && !isSuperAdmin(session)) return json({ error: 'Only the buyer cancels' }, 403);
      if (order.status !== 'held') {
        return json({ error: order.status === 'delivered' ? 'Already delivered — open a dispute instead' : `Order is ${order.status}` }, 400);
      }
      const r = await settle(env, order, 'buyer', 'buyer_cancel');
      if (!r.settled) return json({ error: 'Order already moved' }, 400);
      await env.DB.prepare("UPDATE market_products SET sold = MAX(sold - ?, 0), status = CASE WHEN status='sold_out' THEN 'active' ELSE status END, updated_at=CURRENT_TIMESTAMP WHERE id=?")
        .bind(order.quantity, order.product_id).run();
      await notify(env, order.seller_id, 'السوق: أُلغي الطلب', `أُلغي الطلب #${id} قبل التسليم، ورُدَّ الضمان إلى المشتري.`, 'warning');
      return json({ success: true, refunded: r.amount, txId: r.txId });
    } catch (e: any) {
      console.error('market cancel', e);
      return json({ error: 'Could not cancel the order' }, 500);
    }
  }

  if (path.endsWith('/market/orders/dispute') && request.method === 'POST') {
    try {
      const { orderId, reason, description } = await request.json() as any;
      const id = Number(orderId);
      const order = (await env.DB.prepare('SELECT * FROM market_orders WHERE id=?').bind(id).first()) as any;
      if (!order) return json({ error: 'Order not found' }, 404);
      if (order.buyer_id !== me && order.seller_id !== me) return json({ error: 'Not your order' }, 403);
      if (!['held', 'delivered'].includes(order.status)) return json({ error: `Order is ${order.status}` }, 400);
      const why = text(reason, 200);
      if (!why) return json({ error: 'Say why you are opening a dispute' }, 400);
      if (await env.DB.prepare('SELECT id FROM market_disputes WHERE order_id=?').bind(id).first()) {
        return json({ error: 'This order already has a dispute' }, 409);
      }
      const ins = await env.DB.prepare('INSERT INTO market_disputes (order_id, creator_id, reason, description) VALUES (?,?,?,?)')
        .bind(id, me, why, text(description, 2000)).run();
      // The clock stops here: release_at is cleared until the witnesses rule.
      const done = await env.DB.prepare(
        "UPDATE market_orders SET status='disputed', disputed_at=CURRENT_TIMESTAMP, release_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status IN ('held','delivered')"
      ).bind(id).run();
      if (!done.meta.changes) return json({ error: 'Order already moved' }, 400);
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details,severity) VALUES (?,?,?,?)')
        .bind(me, 'market_dispute_open', JSON.stringify({ orderId: id, disputeId: ins.meta.last_row_id }), 'warning').run();
      const other = order.buyer_id === me ? order.seller_id : order.buyer_id;
      await notify(env, other, 'السوق: نزاع مفتوح', `الطلب #${id} — فتح الطرف الآخر نزاعًا، وتوقف عدّاد التحرير التلقائي حتى حكم الشهود.`, 'warning');
      return json({ success: true, disputeId: MARKET_ID_BASE + Number(ins.meta.last_row_id), clock_stopped: true });
    } catch (e: any) {
      console.error('market dispute', e);
      return json({ error: 'Could not open the dispute' }, 500);
    }
  }

  if (path.endsWith('/market/orders/get') && request.method === 'GET') {
    const id = Number(url.searchParams.get('id'));
    const order = (await env.DB.prepare(
      `SELECT o.*, p.title, p.image_key, p.city, ub.username AS buyer_name, us.username AS seller_name,
              (SELECT id FROM market_disputes d WHERE d.order_id=o.id ORDER BY d.id DESC LIMIT 1) AS dispute_id
         FROM market_orders o LEFT JOIN market_products p ON p.id=o.product_id
         LEFT JOIN users ub ON ub.id=o.buyer_id LEFT JOIN users us ON us.id=o.seller_id
        WHERE o.id=?`
    ).bind(id).first()) as any;
    if (!order) return json({ error: 'Order not found' }, 404);
    if (order.buyer_id !== me && order.seller_id !== me && !isSuperAdmin(session)) return json({ error: 'Forbidden' }, 403);
    const releaseAt = order.release_at ? Date.parse(String(order.release_at).replace(' ', 'T') + 'Z') : null;
    const secondsLeft = order.status === 'delivered' && releaseAt ? Math.max(Math.round((releaseAt - Date.now()) / 1000), 0) : null;
    return json({
      order: {
        id: order.id, product_id: order.product_id, title: order.title, image_key: order.image_key, city: order.city,
        quantity: order.quantity, unit_price: order.unit_price, amount: order.amount, escrow_amount: order.escrow_amount,
        status: order.status, created_at: order.created_at, delivered_at: order.delivered_at, release_at: order.release_at,
        released_at: order.released_at, release_reason: order.release_reason, disputed_at: order.disputed_at,
        buyer_name: order.buyer_name, seller_name: order.seller_name,
        dispute_id: order.dispute_id ? MARKET_ID_BASE + Number(order.dispute_id) : null,
      },
      is_buyer: order.buyer_id === me,
      is_seller: order.seller_id === me,
      seconds_left: secondsLeft,
      release_hours: RELEASE_HOURS,
      can_deliver: order.seller_id === me && order.status === 'held',
      can_confirm: order.buyer_id === me && ['held', 'delivered'].includes(order.status),
      can_cancel: order.buyer_id === me && order.status === 'held',
      can_dispute: (order.buyer_id === me || order.seller_id === me) && ['held', 'delivered'].includes(order.status) && !order.dispute_id,
    });
  }

  if (path.endsWith('/market/orders/mine') && request.method === 'GET') {
    const rows = (await env.DB.prepare(
      `SELECT o.id, o.amount, o.status, o.quantity, o.created_at, o.release_at, p.title, p.image_key,
              ub.username AS buyer_name, us.username AS seller_name
         FROM market_orders o LEFT JOIN market_products p ON p.id=o.product_id
         LEFT JOIN users ub ON ub.id=o.buyer_id LEFT JOIN users us ON us.id=o.seller_id
        WHERE o.buyer_id=? OR o.seller_id=? ORDER BY o.id DESC LIMIT 50`
    ).bind(me, me).all()) as any;
    return json({ orders: rows.results || [] });
  }

  // The app has no user-to-user chat yet, so a question goes to the seller as a
  // notification. One way for now; delivery details are agreed between the two.
  if (path.endsWith('/market/ask') && request.method === 'POST') {
    const { productId, question } = await request.json() as any;
    const id = Number(productId);
    const q = text(question, 500);
    if (!id || !q) return json({ error: 'Write a question first' }, 400);
    const p = (await env.DB.prepare('SELECT id, seller_id, title FROM market_products WHERE id=?').bind(id).first()) as any;
    if (!p) return json({ error: 'Product not found' }, 404);
    if (p.seller_id === me) return json({ error: 'This is your own listing' }, 400);
    const u = (await env.DB.prepare('SELECT username FROM users WHERE id=?').bind(me).first()) as any;
    await notify(env, p.seller_id, 'السوق: سؤال على إعلانك', `${u?.username || 'مستخدم'} يسأل عن «${text(p.title, 50)}»: ${q}`, 'info');
    return json({ success: true });
  }

  // Ops hook: run the 24-hour sweep now instead of waiting for the cron tick.
  if (path.endsWith('/market/orders/release-due') && request.method === 'POST') {
    if (!isSuperAdmin(session)) return json({ error: 'Forbidden' }, 403);
    return json({ success: true, ...(await releaseDueMarketOrders(env, 100)) });
  }

  return json({ error: 'Market route not found' }, 404);
}
