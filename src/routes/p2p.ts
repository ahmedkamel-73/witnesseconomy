import { verifySession } from '../middleware/security';
import { postTx, round6 } from '../utils/ledger';

const MSC_MAX_WALLET = 300000;

function json(body: any, status = 200) {
  return Response.json(body, { status });
}

function isAdminSession(session: any) {
  return !!session && (session.role === 'superadmin' || session.is_superadmin === 1);
}

async function kycOk(env: any, userId: number, session?: any) {
  // Admin accounts are exempt from the KYC gate.
  if (isAdminSession(session)) return true;
  const r = await env.DB.prepare('SELECT verified FROM kyc_level1 WHERE user_id=? AND verified=1').bind(userId).first();
  return !!r;
}

export async function handleP2P(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  const session = await verifySession(token, env);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  if (url.pathname.endsWith('/offers') && request.method === 'GET') {
    const side = url.searchParams.get('side');
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '20', 10) || 20, 100);
    let q = "SELECT o.id, o.user_id, o.side, o.amount, o.remaining, o.price, o.payment_method, o.status, o.created_at, u.username, u.reputation FROM p2p_offers o JOIN users u ON o.user_id = u.id WHERE o.status='active' AND o.remaining > 0";
    const binds: any[] = [];
    if (side === 'sell' || side === 'buy') { q += ' AND o.side=?'; binds.push(side); }
    q += ' ORDER BY o.created_at DESC LIMIT ?';
    binds.push(limit);
    const offers = await env.DB.prepare(q).bind(...binds).all();
    return json({ offers: offers.results || [] });
  }

  if (!session) return json({ error: 'Auth required' }, 401);
  const me = session.id;

  if (url.pathname.endsWith('/offers/create') && request.method === 'POST') {
    try {
      if (!(await kycOk(env, me, session))) return json({ error: 'KYC Level 1 required - verify your phone first' }, 403);
      const body = await request.json() as any;
      const side = body.side;
      const amount = Number(body.amount);
      const price = Number(body.price);
      const payment_method = String(body.payment_method || '').slice(0, 40);
      if (!side || !amount || !price || !payment_method) return json({ error: 'Missing fields' }, 400);
      if (side !== 'sell' && side !== 'buy') return json({ error: "side must be 'sell' or 'buy'" }, 400);
      if (!(amount > 0)) return json({ error: 'Amount must be positive' }, 400);
      if (!(price > 0)) return json({ error: 'Price must be positive' }, 400);
      if (!isAdminSession(session) && amount > MSC_MAX_WALLET) return json({ error: `Amount exceeds wallet limit ${MSC_MAX_WALLET}` }, 400);

      const key = String(body.idempotencyKey || `${me}:${side}:${amount}:${Date.now()}`);
      const ex = await env.DB.prepare('SELECT id FROM p2p_offers WHERE user_id=? AND idempotency_key=?').bind(me, key).first() as any;
      if (ex) return json({ success: true, offerId: ex.id, idempotent: true });

      let held = 0;
      if (side === 'sell') {
        const u = await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(me).first() as any;
        if ((u?.balance || 0) < amount) return json({ error: 'Insufficient MSC' }, 400);
        held = amount;
      }

      const ins = await env.DB.prepare(
        "INSERT INTO p2p_offers (user_id, side, amount, remaining, price, payment_method, status, held_amount, idempotency_key) VALUES (?,?,?,?,?,?, 'active', ?, ?)"
      ).bind(me, side, amount, amount, price, payment_method, held, key).run();
      const offerId = ins.meta.last_row_id as number;

      let txId: string | null = null;
      if (held > 0) {
        // Real hold: the MSC leaves the seller's spendable balance and sits in escrow.
        const r = await postTx(env, {
          kind: 'p2p_hold', actorId: me, refType: 'p2p_offer', refId: offerId, note: `hold ${amount} for sell offer`,
          entries: [{ userId: me, delta: -amount }, { account: 'escrow', delta: amount }],
        });
        txId = r.txId;
      }
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details) VALUES (?,?,?,?)')
        .bind(me, 'p2p_offer_create', ip, JSON.stringify({ offerId, side, amount, price, txId })).run();
      const bal = await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(me).first() as any;
      return json({ success: true, offerId, held, balance: round6(bal?.balance || 0), txId });
    } catch (e: any) {
      console.error('offer create', e);
      return json({ error: 'Offer failed' }, 500);
    }
  }

  if (url.pathname.endsWith('/offers/cancel') && request.method === 'POST') {
    try {
      const { offerId } = await request.json() as any;
      const offer = await env.DB.prepare('SELECT * FROM p2p_offers WHERE id=? AND user_id=?').bind(offerId, me).first() as any;
      if (!offer) return json({ error: 'Offer not found' }, 404);
      if (offer.status !== 'active') return json({ error: `Offer ${offer.status}` }, 400);
      const refund = round6(offer.held_amount || 0);
      const done = await env.DB.prepare("UPDATE p2p_offers SET status='cancelled', remaining=0, held_amount=0 WHERE id=? AND status='active'").bind(offerId).run();
      if (!done.meta.changes) return json({ error: 'Offer already closed' }, 400);
      let txId: string | null = null;
      if (refund > 0) {
        const r = await postTx(env, {
          kind: 'p2p_refund', actorId: me, refType: 'p2p_offer', refId: offerId, note: 'cancel offer, refund hold',
          entries: [{ account: 'escrow', delta: -refund }, { userId: me, delta: refund }],
        });
        txId = r.txId;
      }
      return json({ success: true, refunded: refund, txId });
    } catch (e: any) {
      console.error('offer cancel', e);
      return json({ error: 'Cancel failed' }, 500);
    }
  }

  if (url.pathname.endsWith('/orders/create') && request.method === 'POST') {
    try {
      if (!(await kycOk(env, me, session))) return json({ error: 'KYC Level 1 required - verify your phone first' }, 403);
      const { offerId, amount, idempotencyKey } = await request.json() as any;
      const amt = Number(amount);
      if (!offerId || !(amt > 0)) return json({ error: 'Missing fields' }, 400);
      if (!isAdminSession(session) && amt > MSC_MAX_WALLET) return json({ error: 'Amount exceeds wallet limit' }, 400);

      const key = idempotencyKey ? String(idempotencyKey) : null;
      if (key) {
        const ex = await env.DB.prepare('SELECT id FROM p2p_orders WHERE buyer_id=? AND idempotency_key=?').bind(me, key).first() as any;
        if (ex) return json({ success: true, orderId: ex.id, idempotent: true });
      }

      const offer = await env.DB.prepare("SELECT * FROM p2p_offers WHERE id=? AND status='active'").bind(offerId).first() as any;
      if (!offer) return json({ error: 'Offer not found' }, 404);
      if (offer.user_id === me) return json({ error: 'Cannot trade with yourself' }, 400);
      if (amt > offer.remaining) return json({ error: 'Exceeds offer remaining' }, 400);

      // Who gives MSC and who receives it depends on the offer side.
      const sellerId = offer.side === 'sell' ? offer.user_id : me;      // gives MSC
      const buyerId = offer.side === 'sell' ? me : offer.user_id;       // receives MSC
      const needsHoldNow = offer.side === 'buy';                        // taker must lock MSC

      if (needsHoldNow) {
        const u = await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(me).first() as any;
        if ((u?.balance || 0) < amt) return json({ error: 'Insufficient MSC to back this buy offer' }, 400);
      }

      const total = round6(amt * offer.price);
      const remaining = round6(offer.remaining - amt);
      const orderIns = await env.DB.prepare(
        "INSERT INTO p2p_orders (offer_id, buyer_id, seller_id, amount, total, status, escrow_amount, idempotency_key) VALUES (?,?,?,?,?, 'pending', ?, ?)"
      ).bind(offer.id, buyerId, sellerId, amt, total, amt, key).run();
      const orderId = orderIns.meta.last_row_id as number;

      await env.DB.prepare("UPDATE p2p_offers SET remaining=?, status=? WHERE id=? AND remaining >= ?")
        .bind(remaining, remaining <= 0 ? 'completed' : 'active', offer.id, amt).run();

      let txId: string | null = null;
      if (needsHoldNow) {
        const r = await postTx(env, {
          kind: 'p2p_hold', actorId: me, refType: 'p2p_order', refId: orderId, note: 'taker holds MSC for a buy offer',
          entries: [{ userId: me, delta: -amt }, { account: 'escrow', delta: amt }],
        });
        txId = r.txId;
      }
      return json({ success: true, orderId, amount: amt, total, escrow: amt, txId });
    } catch (e: any) {
      console.error('order create', e);
      return json({ error: 'Order failed' }, 500);
    }
  }

  if (url.pathname.endsWith('/orders/confirm-payment') && request.method === 'POST') {
    try {
      const { orderId } = await request.json() as any;
      const order = await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(orderId).first() as any;
      if (!order) return json({ error: 'Not found' }, 404);
      if (order.buyer_id !== me) return json({ error: 'Only the buyer confirms payment' }, 403);
      if (order.status !== 'pending') return json({ error: `Already ${order.status}` }, 400);
      const done = await env.DB.prepare("UPDATE p2p_orders SET status='paid', updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").bind(orderId).run();
      if (!done.meta.changes) return json({ error: 'Order already moved' }, 400);
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details) VALUES (?,?,?)')
        .bind(me, 'p2p_confirm', JSON.stringify({ orderId })).run();
      return json({ success: true });
    } catch {
      return json({ error: 'Confirm failed' }, 500);
    }
  }

  if (url.pathname.endsWith('/orders/release') && request.method === 'POST') {
    try {
      const { orderId } = await request.json() as any;
      const order = await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(orderId).first() as any;
      if (!order) return json({ error: 'Not found' }, 404);
      if (order.seller_id !== me) return json({ error: 'Only the MSC seller releases' }, 403);
      if (order.status !== 'paid') return json({ error: `Status ${order.status}` }, 400);
      const done = await env.DB.prepare("UPDATE p2p_orders SET status='completed', updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='paid'").bind(orderId).run();
      if (!done.meta.changes) return json({ error: 'Order already moved' }, 400);
      const { txId } = await postTx(env, {
        kind: 'p2p_release', actorId: me, refType: 'p2p_order', refId: orderId, note: 'release escrow to buyer',
        entries: [{ account: 'escrow', delta: -order.amount }, { userId: order.buyer_id, delta: order.amount }],
      });
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details) VALUES (?,?,?)')
        .bind(me, 'p2p_release', JSON.stringify({ orderId, amount: order.amount, txId })).run();
      return json({ success: true, released: order.amount, txId });
    } catch (e: any) {
      console.error('release', e);
      return json({ error: 'Release failed' }, 500);
    }
  }

  if (url.pathname.endsWith('/orders/cancel') && request.method === 'POST') {
    try {
      const { orderId } = await request.json() as any;
      const order = await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(orderId).first() as any;
      if (!order) return json({ error: 'Not found' }, 404);
      if (order.buyer_id !== me && order.seller_id !== me) return json({ error: 'Not your order' }, 403);
      if (order.status !== 'pending') return json({ error: `Status ${order.status}` }, 400);
      const done = await env.DB.prepare("UPDATE p2p_orders SET status='cancelled', updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").bind(orderId).run();
      if (!done.meta.changes) return json({ error: 'Order already moved' }, 400);
      // Return the held MSC to the provider and put the amount back on the offer.
      await env.DB.prepare("UPDATE p2p_offers SET remaining = remaining + ?, status = CASE WHEN status='completed' THEN 'active' ELSE status END WHERE id=?")
        .bind(order.amount, order.offer_id).run();
      let txId: string | null = null;
      if (order.escrow_amount > 0) {
        const r = await postTx(env, {
          kind: 'p2p_refund', actorId: me, refType: 'p2p_order', refId: orderId, note: 'cancel order, refund hold',
          entries: [{ account: 'escrow', delta: -order.escrow_amount }, { userId: order.seller_id, delta: order.escrow_amount }],
        });
        txId = r.txId;
      }
      return json({ success: true, refunded: order.escrow_amount, txId });
    } catch {
      return json({ error: 'Cancel failed' }, 500);
    }
  }

  if (url.pathname.endsWith('/orders/get') && request.method === 'GET') {
    const id = Number(url.searchParams.get('id'));
    const order = await env.DB.prepare(
      'SELECT o.*, ub.username AS buyer_name, us.username AS seller_name, f.side AS offer_side, f.payment_method FROM p2p_orders o LEFT JOIN users ub ON ub.id=o.buyer_id LEFT JOIN users us ON us.id=o.seller_id LEFT JOIN p2p_offers f ON f.id=o.offer_id WHERE o.id=?'
    ).bind(id).first() as any;
    if (!order) return json({ error: 'Order not found' }, 404);
    if (order.buyer_id !== me && order.seller_id !== me && !session.is_superadmin) return json({ error: 'Forbidden' }, 403);
    return json({
      order,
      is_buyer: order.buyer_id === me,
      is_seller: order.seller_id === me,
      can_confirm: order.buyer_id === me && order.status === 'pending',
      can_release: order.seller_id === me && order.status === 'paid',
      can_cancel: (order.buyer_id === me || order.seller_id === me) && order.status === 'pending',
      can_dispute: (order.buyer_id === me || order.seller_id === me) && ['paid', 'completed'].includes(order.status),
    });
  }

  if (url.pathname.endsWith('/orders/mine') && request.method === 'GET') {
    const rows = await env.DB.prepare(
      'SELECT o.*, ub.username AS buyer_name, us.username AS seller_name FROM p2p_orders o LEFT JOIN users ub ON ub.id=o.buyer_id LEFT JOIN users us ON us.id=o.seller_id WHERE o.buyer_id=? OR o.seller_id=? ORDER BY o.id DESC LIMIT 50'
    ).bind(me, me).all();
    return json({ orders: rows.results || [] });
  }

  return json({ error: 'Not found' }, 404);
}
