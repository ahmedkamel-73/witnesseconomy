import { verifySession } from '../middleware/security';

export async function listNotifications(c: any) {
  const token = (c.req.header('Authorization') || '').replace('Bearer ', '');
  const s = await verifySession(token, c.env);
  if (!s) return c.json({ error: 'Unauthorized' }, 401);
  const rows = await c.env.DB.prepare(
    'SELECT id, title, message, type, is_read, created_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50'
  ).bind(s.id).all();
  return c.json({ notifications: rows.results || [] });
}

export async function listTransactions(c: any) {
  const token = (c.req.header('Authorization') || '').replace('Bearer ', '');
  const s = await verifySession(token, c.env);
  if (!s) return c.json({ error: 'Unauthorized' }, 401);
  const rows = await c.env.DB.prepare(
    `SELECT t.tx_id, t.kind, t.note, t.ref_type, t.ref_id, t.created_at,
            l.delta, l.balance_after
       FROM ledger_entries l
       JOIN transactions t ON t.tx_id = l.tx_id
      WHERE l.user_id = ?
      ORDER BY l.id DESC
      LIMIT 100`
  ).bind(s.id).all();
  return c.json({ transactions: rows.results || [] });
}
