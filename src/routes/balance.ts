// Balance: session only, never a userId from the URL.
import { verifySession, isSuperAdmin } from '../middleware/security';
import { supply, round6 } from '../utils/ledger';

export async function handleBalance(request: Request, env: any) {
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  if (!token) return Response.json({ error: 'Auth required' }, { status: 401 });
  const sess = await verifySession(token, env);
  if (!sess) return Response.json({ error: 'Invalid session' }, { status: 401 });
  const userId = sess.id;

  const url = new URL(request.url);

  if (url.pathname.endsWith('/burns')) {
    const total = await env.DB.prepare('SELECT COALESCE(SUM(amount),0) AS total FROM burns').first() as any;
    const byType = await env.DB.prepare('SELECT type, COALESCE(SUM(amount),0) AS sum FROM burns GROUP BY type').all();
    const recent = await env.DB.prepare(
      'SELECT b.amount, b.type, b.description, b.created_at, u.username FROM burns b LEFT JOIN users u ON u.id=b.user_id ORDER BY b.id DESC LIMIT 20'
    ).all();
    const sup = await supply(env);
    const deflation = sup.cap ? ((sup.burned / sup.cap) * 100).toFixed(4) + '%' : '0%';
    return Response.json({ total_burned: round6(total?.total || 0), by_type: byType.results || [], recent: recent.results || [], deflation_rate: deflation, supply: sup });
  }

  if (url.pathname.endsWith('/ledger')) {
    const rows = await env.DB.prepare(
      `SELECT t.tx_id, t.kind, t.note, t.created_at, l.delta, l.balance_after
         FROM ledger_entries l JOIN transactions t ON t.tx_id=l.tx_id
        WHERE l.user_id=? ORDER BY l.id DESC LIMIT 50`
    ).bind(userId).all();
    return Response.json({ entries: rows.results || [] });
  }

  const user = await env.DB.prepare('SELECT id,balance,kyc_level,role,is_superadmin FROM users WHERE id=?').bind(userId).first() as any;
  if (!user) return Response.json({ error: 'User not found' }, { status: 404 });

  const held = await env.DB.prepare(
    "SELECT COALESCE(SUM(held_amount),0) AS h FROM p2p_offers WHERE user_id=? AND status='active'"
  ).bind(userId).first() as any;
  const tokens = await env.DB.prepare(
    'SELECT tb.token_id, t.name, t.symbol, tb.balance FROM token_balances tb JOIN tokens t ON t.id=tb.token_id WHERE tb.user_id=?'
  ).bind(userId).all();

  return Response.json({
    balance: round6(user.balance || 0),
    available: round6(user.balance || 0),
    in_escrow: round6(held?.h || 0),
    kyc_level: user.kyc_level,
    tokens: tokens.results || [],
    msc_limits: isSuperAdmin(user) ? { note: 'Admin exempt' } : { maxWallet: 300000, maxTotalSupply: 300000000, appliesTo: 'MSC only' },
    isAdmin: isSuperAdmin(user),
  });
}
