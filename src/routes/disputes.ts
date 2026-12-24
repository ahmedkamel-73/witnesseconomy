import { verifySession, isSuperAdmin } from '../middleware/security';

function json(body: any, status = 200) {
  return Response.json(body, { status });
}

export async function handleDisputes(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  const session = await verifySession(token, env);
  if (!session) return json({ error: 'Auth required' }, 401);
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
    const rows = await env.DB.prepare(
      `SELECT d.*, o.amount, o.total, o.status AS order_status, ub.username AS buyer, us.username AS seller,
              (SELECT COUNT(*) FROM dispute_votes v WHERE v.dispute_id=d.id) AS votes
         FROM disputes d JOIN p2p_orders o ON o.id=d.order_id
         LEFT JOIN users ub ON ub.id=o.buyer_id LEFT JOIN users us ON us.id=o.seller_id
        WHERE d.creator_id=? OR o.buyer_id=? OR o.seller_id=?
        ORDER BY d.id DESC LIMIT 50`
    ).bind(me, me, me).all();
    return json({ disputes: rows.results || [] });
  }

  if (url.pathname.endsWith('/open') && request.method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT d.id, d.reason, d.created_at, o.amount, o.total, ub.username AS buyer, us.username AS seller,
              (SELECT COUNT(*) FROM dispute_votes v WHERE v.dispute_id=d.id) AS votes
         FROM disputes d JOIN p2p_orders o ON o.id=d.order_id
         LEFT JOIN users ub ON ub.id=o.buyer_id LEFT JOIN users us ON us.id=o.seller_id
        WHERE d.status='open' AND o.buyer_id<>? AND o.seller_id<>? AND d.creator_id<>?
        ORDER BY d.id DESC LIMIT 50`
    ).bind(me, me, me).all();
    const isWitness = await env.DB.prepare('SELECT id FROM witnesses WHERE user_id=? AND is_active=1').bind(me).first();
    return json({ disputes: rows.results || [], is_witness: !!isWitness });
  }

  if (url.pathname.endsWith('/vote') && request.method === 'POST') {
    try {
      const { disputeId, vote } = await request.json() as any;
      if (!['buyer', 'seller'].includes(vote)) return json({ error: "vote must be 'buyer' or 'seller'" }, 400);
      const d = await env.DB.prepare('SELECT * FROM disputes WHERE id=?').bind(disputeId).first() as any;
      if (!d) return json({ error: 'Dispute not found' }, 404);
      if (d.status !== 'open') return json({ error: 'Dispute is closed' }, 400);
      const order = await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(d.order_id).first() as any;
      // Conflict of interest: nobody votes on their own case.
      if (order.buyer_id === me || order.seller_id === me || d.creator_id === me) {
        return json({ error: 'Cannot vote on your own dispute' }, 403);
      }
      const witness = await env.DB.prepare('SELECT id FROM witnesses WHERE user_id=? AND is_active=1').bind(me).first();
      if (!witness && !String(session.role || '').includes('witness') && !isSuperAdmin(session)) return json({ error: 'Only witnesses can vote' }, 403);
      await env.DB.prepare('INSERT OR REPLACE INTO dispute_votes (dispute_id, witness_id, vote) VALUES (?,?,?)').bind(disputeId, me, vote).run();
      await env.DB.prepare('UPDATE witnesses SET total_cases=total_cases+1 WHERE user_id=?').bind(me).run();
      return json({ success: true });
    } catch {
      return json({ error: 'Vote failed' }, 500);
    }
  }

  if (url.pathname.endsWith('/detail') && request.method === 'GET') {
    const id = Number(url.searchParams.get('id'));
    const d = await env.DB.prepare('SELECT * FROM disputes WHERE id=?').bind(id).first() as any;
    if (!d) return json({ error: 'Not found' }, 404);
    const order = await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(d.order_id).first() as any;
    const isParty = order && (order.buyer_id === me || order.seller_id === me);
    const isWitness = !!(await env.DB.prepare('SELECT id FROM witnesses WHERE user_id=? AND is_active=1').bind(me).first());
    if (!isParty && d.creator_id !== me && !session.is_superadmin && !isWitness) return json({ error: 'Forbidden' }, 403);

    const votes = await env.DB.prepare('SELECT vote, COUNT(*) AS c FROM dispute_votes WHERE dispute_id=? GROUP BY vote').bind(id).all();
    const myVote = await env.DB.prepare('SELECT vote FROM dispute_votes WHERE dispute_id=? AND witness_id=?').bind(id, me).first() as any;
    const messages = await env.DB.prepare(
      'SELECT m.id, m.body, m.created_at, u.username, m.user_id FROM dispute_messages m LEFT JOIN users u ON u.id=m.user_id WHERE m.dispute_id=? ORDER BY m.id ASC LIMIT 200'
    ).bind(id).all();
    return json({
      dispute: d,
      order: order ? { id: order.id, amount: order.amount, total: order.total, status: order.status, buyer_id: order.buyer_id, seller_id: order.seller_id } : null,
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
      const text = String(body || '').trim();
      if (!text) return json({ error: 'Empty message' }, 400);
      if (text.length > 1000) return json({ error: 'Message too long (1000 chars max)' }, 400);
      const d = await env.DB.prepare('SELECT * FROM disputes WHERE id=?').bind(disputeId).first() as any;
      if (!d) return json({ error: 'Dispute not found' }, 404);
      if (d.status !== 'open') return json({ error: 'This dispute is closed' }, 400);
      const order = await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(d.order_id).first() as any;
      const isParty = order && (order.buyer_id === me || order.seller_id === me);
      const isWitness = !!(await env.DB.prepare('SELECT id FROM witnesses WHERE user_id=? AND is_active=1').bind(me).first());
      if (!isParty && d.creator_id !== me && !isWitness && !session.is_superadmin) return json({ error: 'Forbidden' }, 403);
      const ins = await env.DB.prepare('INSERT INTO dispute_messages (dispute_id, user_id, body) VALUES (?,?,?)').bind(disputeId, me, text).run();
      return json({ success: true, messageId: ins.meta.last_row_id });
    } catch (e: any) {
      console.error('dispute message', e);
      return json({ error: 'Could not post the message' }, 500);
    }
  }

  return json({ error: 'Dispute route not found' }, 404);
}
