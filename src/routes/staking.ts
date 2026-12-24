import { verifySession } from '../middleware/security';
import { postTx, round6 } from '../utils/ledger';

const APY = 0; // the hold is not an investment: it buys the right to be a witness
const MIN_STAKE = 30;
const MAX_STAKE = 300000;
const DAY_MS = 86400000;

function json(body: any, status = 200) {
  return Response.json(body, { status });
}
function daysOf(period: string) {
  return period === '7d' ? 7 : period === '30d' ? 30 : 90;
}

export async function handleStaking(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  const session = await verifySession(token, env);

  if (url.pathname.endsWith('/staking/info')) {
    return json({ apy: '0% - the hold pays no interest', min_stake: MIN_STAKE, periods: ['7d', '30d', '90d'], max_stake: MAX_STAKE });
  }

  if (!session) return json({ error: 'Auth required' }, 401);
  const userId = session.id;

  if (url.pathname.endsWith('/staking/mine') && request.method === 'GET') {
    const rows = await env.DB.prepare(
      "SELECT id, amount, period, unlock_at, status, reward, created_at FROM stakes WHERE user_id=? ORDER BY id DESC LIMIT 50"
    ).bind(userId).all();
    const total = (rows.results || []).filter((s: any) => s.status === 'active').reduce((a: number, s: any) => a + s.amount, 0);
    return json({ stakes: rows.results || [], active_total: round6(total) });
  }

  if (url.pathname.endsWith('/staking/stake') && request.method === 'POST') {
    try {
      const { amount, period } = await request.json() as any;
      const amt = Number(amount);
      if (!amt || !period) return json({ error: 'Missing fields' }, 400);
      if (!['7d', '30d', '90d'].includes(period)) return json({ error: 'Invalid period' }, 400);
      if (amt < MIN_STAKE) return json({ error: `Min ${MIN_STAKE}` }, 400);
      const isAdmin = session.role === 'superadmin' || session.is_superadmin === 1;
      if (!isAdmin && amt > MAX_STAKE) return json({ error: `Max ${MAX_STAKE} per stake` }, 400);

      const user = await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(userId).first() as any;
      if (!user || user.balance < amt) return json({ error: 'Insufficient balance' }, 400);

      const unlock = new Date(Date.now() + daysOf(period) * DAY_MS).toISOString();
      const stakeRes = await env.DB.prepare(
        "INSERT INTO stakes (user_id, amount, period, unlock_at, status) VALUES (?,?,?,?, 'active')"
      ).bind(userId, amt, period, unlock).run();
      const stakeId = stakeRes.meta.last_row_id;
      const { txId } = await postTx(env, {
        kind: 'stake', actorId: userId, refType: 'stake', refId: stakeId as number, note: `stake ${amt} ${period}`,
        entries: [{ userId, delta: -amt }, { account: 'stake_pool', delta: amt }],
      });
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details) VALUES (?,?,?)')
        .bind(userId, 'stake', JSON.stringify({ amount: amt, period, txId })).run();
      const bal = await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(userId).first() as any;
      return json({ success: true, stakeId, amount: amt, period, unlock_at: unlock, balance: round6(bal?.balance || 0), txId });
    } catch (e: any) {
      console.error('stake', e);
      return json({ error: 'Stake failed' }, 500);
    }
  }

  if (url.pathname.endsWith('/staking/unstake') && request.method === 'POST') {
    try {
      const { stakeId } = await request.json() as any;
      if (!stakeId) return json({ error: 'stakeId required' }, 400);
      const st = await env.DB.prepare('SELECT * FROM stakes WHERE id=? AND user_id=?').bind(stakeId, userId).first() as any;
      if (!st) return json({ error: 'Not found' }, 404);
      if (st.status !== 'active') return json({ error: 'Not active' }, 400);
      if (new Date() < new Date(st.unlock_at)) return json({ error: 'Still locked', unlock_at: st.unlock_at }, 400);

      const reward = round6(st.amount * APY * (daysOf(st.period) / 365));

      const claimed = await env.DB.prepare("UPDATE stakes SET status='completed', reward=?, unstaked_at=CURRENT_TIMESTAMP WHERE id=? AND status='active'")
        .bind(reward, st.id).run();
      if (!claimed.meta.changes) return json({ error: 'Already unstaked' }, 400);

      const { txId } = await postTx(env, {
        kind: 'unstake', actorId: userId, refType: 'stake', refId: st.id, note: `unstake ${st.amount} + ${reward} reward from rewards pool`,
        entries: [
          { account: 'stake_pool', delta: -st.amount },
          { account: 'rewards_pool', delta: -reward },
          { userId, delta: round6(st.amount + reward) },
        ],
      });
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details) VALUES (?,?,?)')
        .bind(userId, 'unstake', JSON.stringify({ amount: st.amount, reward, txId })).run();
      const bal = await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(userId).first() as any;
      return json({ success: true, reward, total: round6(st.amount + reward), balance: round6(bal?.balance || 0), txId });
    } catch (e: any) {
      console.error('unstake', e);
      return json({ error: 'Unstake failed' }, 500);
    }
  }

  return json({ error: 'Not found' }, 404);
}
