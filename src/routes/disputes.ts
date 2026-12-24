// Witness arbitration for both doors: p2p orders and السوق orders. The same
// witnesses, the same votes, the same thread and the same three-vote majority.
// A market case is its own row (market_disputes: the p2p table is tied to
// p2p_orders by a foreign key) and reaches this handler as 1,000,000 + row id,
// so nothing outside needs to know which door the case came from.
import { verifySession, isSuperAdmin } from '../middleware/security';
import { ensureMarketSchema, resolveMarketDispute, MARKET_ID_BASE } from './market';

function json(body: any, status = 200) {
  return Response.json(body, { status });
}
const isMarket = (raw: any) => Number(raw) >= MARKET_ID_BASE;
const realId = (raw: any) => (isMarket(raw) ? Number(raw) - MARKET_ID_BASE : Number(raw));

export async function handleDisputes(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  const session = await verifySession(token, env);
  if (!session) return json({ error: 'Auth required' }, 401);
  await ensureMarketSchema(env);
  const me = session.id;

  if (url.pathname.endsWith('/create') && request.method === 'POST') {
    try {
      const { orderId, reason, description } = await request.json() as any;
      if (!orderId || !reason) return json({ error: 'orderId and reason are required' }, 400);
      const order = await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(orderId).first() as any;
      if (!order) return json({ error: 'Order not found' }, 404);
      if (order.buyer_id !== me && order.seller_id !== me) return json({ error: 'Not your order' }, 403);
      if (!['paid', 'completed'].includes(order.status)) return json({ error: `Cannot dispute an order that is ${order.status}` }, 400);
      if (await env.DB.prepare('SELECT id FROM disputes WHERE order_id=?').bind(orderId).first()) return json({ error: 'This order already has a dispute' }, 409);

      const ins = await env.DB.prepare('INSERT INTO disputes (order_id, creator_id, reason, description) VALUES (?,?,?,?)')
        .bind(orderId, me, String(reason).slice(0, 200), String(description || '').slice(0, 2000)).run();
      await env.DB.prepare("UPDATE p2p_orders SET status='disputed', updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(orderId).run();
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details,severity) VALUES (?,?,?,?)')
        .bind(me, 'dispute_open', JSON.stringify({ orderId }), 'warning').run();
      return json({ success: true, disputeId: ins.meta.last_row_id });
    } catch (e: any) {
      console.error('dispute create', e);
      return json({ error: 'Could not open dispute' }, 500);
    }
  }

  if ((url.pathname.endsWith('/mine') || url.pathname.endsWith('/list')) && request.method === 'GET') {
    const p2p = await env.DB.prepare(
      `SELECT d.*, o.amount, o.total, o.status AS order_status, ub.username AS buyer, us.username AS seller,
              'p2p' AS kind, (SELECT COUNT(*) FROM dispute_votes v WHERE v.dispute_id=d.id) AS votes
         FROM disputes d JOIN p2p_orders o ON o.id=d.order_id
         LEFT JOIN users ub ON ub.id=o.buyer_id LEFT JOIN users us ON us.id=o.seller_id
        WHERE d.creator_id=? OR o.buyer_id=? OR o.seller_id=?
        ORDER BY d.id DESC LIMIT 50`
    ).bind(me, me, me).all() as any;
    const market = await env.DB.prepare(
      `SELECT md.id + ${MARKET_ID_BASE} AS id, md.order_id, md.creator_id, md.reason, md.description, md.status,
              md.resolution, md.resolved_at, md.created_at,
              mo.amount, mo.amount AS total, mo.status AS order_status, ub.username AS buyer, us.username AS seller,
              'market' AS kind, (SELECT COUNT(*) FROM market_dispute_votes v WHERE v.dispute_id=md.id) AS votes
         FROM market_disputes md JOIN market_orders mo ON mo.id=md.order_id
         LEFT JOIN users ub ON ub.id=mo.buyer_id LEFT JOIN users us ON us.id=mo.seller_id
        WHERE md.creator_id=? OR mo.buyer_id=? OR mo.seller_id=?
        ORDER BY md.id DESC LIMIT 50`
    ).bind(me, me, me).all() as any;
    const all = [...(p2p.results || []), ...(market.results || [])]
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return json({ disputes: all });
  }

  if (url.pathname.endsWith('/open') && request.method === 'GET') {
    const p2p = await env.DB.prepare(
      `SELECT d.id, d.reason, d.created_at, o.amount, o.total, ub.username AS buyer, us.username AS seller,
              'p2p' AS kind, (SELECT COUNT(*) FROM dispute_votes v WHERE v.dispute_id=d.id) AS votes
         FROM disputes d JOIN p2p_orders o ON o.id=d.order_id
         LEFT JOIN users ub ON ub.id=o.buyer_id LEFT JOIN users us ON us.id=o.seller_id
        WHERE d.status='open' AND o.buyer_id<>? AND o.seller_id<>? AND d.creator_id<>?
        ORDER BY d.id DESC LIMIT 50`
    ).bind(me, me, me).all() as any;
    const market = await env.DB.prepare(
      `SELECT md.id + ${MARKET_ID_BASE} AS id, md.reason, md.created_at, mo.amount, mo.amount AS total,
              ub.username AS buyer, us.username AS seller, 'market' AS kind,
              (SELECT COUNT(*) FROM market_dispute_votes v WHERE v.dispute_id=md.id) AS votes
         FROM market_disputes md JOIN market_orders mo ON mo.id=md.order_id
         LEFT JOIN users ub ON ub.id=mo.buyer_id LEFT JOIN users us ON us.id=mo.seller_id
        WHERE md.status='open' AND mo.buyer_id<>? AND mo.seller_id<>? AND md.creator_id<>?
        ORDER BY md.id DESC LIMIT 50`
    ).bind(me, me, me).all() as any;
    const all = [...(p2p.results || []), ...(market.results || [])]
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const isWitness = await env.DB.prepare('SELECT id FROM witnesses WHERE user_id=? AND is_active=1').bind(me).first();
    return json({ disputes: all, is_witness: !!isWitness });
  }

  if (url.pathname.endsWith('/vote') && request.method === 'POST') {
    try {
      const { disputeId, vote } = await request.json() as any;
      if (!disputeId) return json({ error: 'disputeId required' }, 400);
      if (!['buyer', 'seller'].includes(vote)) return json({ error: "vote must be 'buyer' or 'seller'" }, 400);
      const market = isMarket(disputeId);
      const id = realId(disputeId);
      const d = market
        ? (await env.DB.prepare('SELECT * FROM market_disputes WHERE id=?').bind(id).first()) as any
        : (await env.DB.prepare('SELECT * FROM disputes WHERE id=?').bind(id).first()) as any;
      if (!d) return json({ error: 'Dispute not found' }, 404);
      if (d.status !== 'open') return json({ error: 'Dispute is closed' }, 400);
      const order = market
        ? (await env.DB.prepare('SELECT * FROM market_orders WHERE id=?').bind(d.order_id).first()) as any
        : (await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(d.order_id).first()) as any;
      if (!order) return json({ error: 'Order not found' }, 404);
      // Conflict of interest: nobody votes on their own case.
      if (order.buyer_id === me || order.seller_id === me || d.creator_id === me) {
        return json({ error: 'Cannot vote on your own dispute' }, 403);
      }
      const witness = await env.DB.prepare('SELECT id FROM witnesses WHERE user_id=? AND is_active=1').bind(me).first();
      if (!witness && !String(session.role || '').includes('witness') && !isSuperAdmin(session)) return json({ error: 'Only witnesses can vote' }, 403);
      if (market) {
        await env.DB.prepare('INSERT OR REPLACE INTO market_dispute_votes (dispute_id, witness_id, vote) VALUES (?,?,?)').bind(id, me, vote).run();
      } else {
        await env.DB.prepare('INSERT OR REPLACE INTO dispute_votes (dispute_id, witness_id, vote) VALUES (?,?,?)').bind(id, me, vote).run();
      }
      await env.DB.prepare('UPDATE witnesses SET total_cases=total_cases+1 WHERE user_id=?').bind(me).run();
      // A market case is decided by the witnesses themselves: three votes, majority wins.
      const ruling = market ? await resolveMarketDispute(env, id) : null;
      return json({ success: true, ruling });
    } catch (e: any) {
      console.error('dispute vote', e);
      return json({ error: 'Vote failed' }, 500);
    }
  }

  if (url.pathname.endsWith('/detail') && request.method === 'GET') {
    const raw = Number(url.searchParams.get('id'));
    if (!raw) return json({ error: 'id required' }, 400);
    const market = isMarket(raw);
    const id = realId(raw);
    const d = market
      ? (await env.DB.prepare('SELECT * FROM market_disputes WHERE id=?').bind(id).first()) as any
      : (await env.DB.prepare('SELECT * FROM disputes WHERE id=?').bind(id).first()) as any;
    if (!d) return json({ error: 'Not found' }, 404);
    const order = market
      ? (await env.DB.prepare('SELECT * FROM market_orders WHERE id=?').bind(d.order_id).first()) as any
      : (await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(d.order_id).first()) as any;
    const isParty = !!order && (order.buyer_id === me || order.seller_id === me);
    const isWitness = !!(await env.DB.prepare('SELECT id FROM witnesses WHERE user_id=? AND is_active=1').bind(me).first());
    if (!isParty && d.creator_id !== me && !session.is_superadmin && !isWitness) return json({ error: 'Forbidden' }, 403);

    const votes = market
      ? await env.DB.prepare('SELECT vote, COUNT(*) AS c FROM market_dispute_votes WHERE dispute_id=? GROUP BY vote').bind(id).all()
      : await env.DB.prepare('SELECT vote, COUNT(*) AS c FROM dispute_votes WHERE dispute_id=? GROUP BY vote').bind(id).all();
    const myVote = market
      ? (await env.DB.prepare('SELECT vote FROM market_dispute_votes WHERE dispute_id=? AND witness_id=?').bind(id, me).first()) as any
      : (await env.DB.prepare('SELECT vote FROM dispute_votes WHERE dispute_id=? AND witness_id=?').bind(id, me).first()) as any;
    const messages = market
      ? await env.DB.prepare('SELECT m.id, m.body, m.created_at, u.username, m.user_id FROM market_dispute_messages m LEFT JOIN users u ON u.id=m.user_id WHERE m.dispute_id=? ORDER BY m.id ASC LIMIT 200').bind(id).all()
      : await env.DB.prepare('SELECT m.id, m.body, m.created_at, u.username, m.user_id FROM dispute_messages m LEFT JOIN users u ON u.id=m.user_id WHERE m.dispute_id=? ORDER BY m.id ASC LIMIT 200').bind(id).all();
    return json({
      dispute: { ...d, id: raw, kind: market ? 'market' : 'p2p' },
      order: order ? {
        id: market ? d.order_id : order.id,
        amount: order.amount, total: order.total ?? order.amount, status: order.status,
        buyer_id: order.buyer_id, seller_id: order.seller_id,
      } : null,
      votes: votes.results || [],
      my_vote: myVote ? myVote.vote : null,
      messages: messages.results || [],
      viewer: { is_party: !!isParty, is_witness: isWitness, is_admin: !!session.is_superadmin },
      can_vote: d.status === 'open' && isWitness && !isParty && !myVote,
      can_reply: d.status === 'open' && (isParty || isWitness || !!session.is_superadmin),
    });
  }

  if (url.pathname.endsWith('/message') && request.method === 'POST') {
    try {
      const { disputeId, body } = await request.json() as any;
      const msg = String(body || '').trim();
      if (!disputeId) return json({ error: 'disputeId required' }, 400);
      if (!msg) return json({ error: 'Empty message' }, 400);
      if (msg.length > 1000) return json({ error: 'Message too long (1000 chars max)' }, 400);
      const market = isMarket(disputeId);
      const id = realId(disputeId);
      const d = market
        ? (await env.DB.prepare('SELECT * FROM market_disputes WHERE id=?').bind(id).first()) as any
        : (await env.DB.prepare('SELECT * FROM disputes WHERE id=?').bind(id).first()) as any;
      if (!d) return json({ error: 'Dispute not found' }, 404);
      if (d.status !== 'open') return json({ error: 'This dispute is closed' }, 400);
      const order = market
        ? (await env.DB.prepare('SELECT * FROM market_orders WHERE id=?').bind(d.order_id).first()) as any
        : (await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(d.order_id).first()) as any;
      const isParty = !!order && (order.buyer_id === me || order.seller_id === me);
      const isWitness = !!(await env.DB.prepare('SELECT id FROM witnesses WHERE user_id=? AND is_active=1').bind(me).first());
      if (!isParty && d.creator_id !== me && !isWitness && !session.is_superadmin) return json({ error: 'Forbidden' }, 403);
      const ins = market
        ? await env.DB.prepare('INSERT INTO market_dispute_messages (dispute_id, user_id, body) VALUES (?,?,?)').bind(id, me, msg).run()
        : await env.DB.prepare('INSERT INTO dispute_messages (dispute_id, user_id, body) VALUES (?,?,?)').bind(id, me, msg).run();
      return json({ success: true, messageId: ins.meta.last_row_id });
    } catch (e: any) {
      console.error('dispute message', e);
      return json({ error: 'Could not post the message' }, 500);
    }
  }

  return json({ error: 'Dispute route not found' }, 404);
}
