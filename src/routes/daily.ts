import { verifySession } from '../middleware/security';
import { postTx, supply, round6, dailyRewardAmount } from '../utils/ledger';

const DAILY_REWARD_BASE = 2;
const TIMER_MIN_MS = 15000;
const TIMER_MAX_MS = 300000;

function json(body: any, status = 200) {
  return Response.json(body, { status });
}

// Cairo day key (UTC+2), computed by SQLite so it matches the database clock.
const CAIRO_DAY = "date('now','+2 hours')";

export async function handleEconomy(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const session = await verifySession(token, env);

  if (url.pathname.endsWith('/supply') && request.method === 'GET') {
    return json(await supply(env));
  }

  if (!session) return json({ error: 'Auth required' }, 401);
  const userId = session.id;

  if (url.pathname.endsWith('/daily-reward/start') && request.method === 'POST') {
    const key = `timer:${userId}`;
    const existing = await env.DAILY_REWARD_KV.get(key, { type: 'json' }) as any;
    if (existing?.startedAt && Date.now() - existing.startedAt < TIMER_MIN_MS) return json({ error: 'Timer already started' }, 400);
    await env.DAILY_REWARD_KV.put(key, JSON.stringify({ startedAt: Date.now() }), { expirationTtl: 300 });
    return json({ success: true });
  }

  if (url.pathname.endsWith('/daily-reward') && request.method === 'POST') {
    try {
      const { adProof } = await request.json() as any;
      const key = `timer:${userId}`;
      const timer = await env.DAILY_REWARD_KV.get(key, { type: 'json' }) as any;
      if (!timer?.startedAt) return json({ error: 'Start timer first' }, 400);
      const elapsed = Date.now() - timer.startedAt;
      if (elapsed < TIMER_MIN_MS) return json({ error: `Wait ${Math.ceil((TIMER_MIN_MS - elapsed) / 1000)}s` }, 400);
      if (elapsed > TIMER_MAX_MS) { await env.DAILY_REWARD_KV.delete(key); return json({ error: 'Timer expired' }, 400); }
      if (!adProof) return json({ error: 'Ad proof required' }, 400);
      const proofKey = `adproof:${adProof}`;
      if (await env.DAILY_REWARD_KV.get(proofKey)) return json({ error: 'Ad proof already used' }, 400);

      const claimed = await env.DB.prepare(`SELECT id FROM daily_claims WHERE user_id=? AND claim_day=${CAIRO_DAY}`).bind(userId).first();
      if (claimed) return json({ error: 'Already claimed today' }, 400);

      // Reserve the day first: the UNIQUE(user_id, claim_day) index is the real guard.
      const day = await env.DB.prepare(`SELECT ${CAIRO_DAY} AS d`).first() as any;
      const claim = await env.DB.prepare('INSERT OR IGNORE INTO daily_claims (user_id, claim_day, amount, ip) VALUES (?,?,?,?)')
        .bind(userId, day.d, DAILY_REWARD_BASE, ip).run();
      if (!claim.meta.changes) return json({ error: 'Already claimed today' }, 400);

      // The supply is fixed, so a reward can only be paid out of the rewards pool.
      // The amount halves as the pool drains; if it cannot cover the day's reward
      // the reservation is rolled back.
      const schedule = await dailyRewardAmount(env);
      const reward = schedule.amount;
      let txId = '';
      try {
        const r = await postTx(env, {
          kind: 'daily_reward', actorId: userId, refType: 'daily_claim', note: `daily reward ${reward} from rewards pool (level ${schedule.level})`,
          entries: [{ account: 'rewards_pool', delta: -reward }, { userId, delta: reward }],
        });
        txId = r.txId;
      } catch (e: any) {
        await env.DB.prepare('DELETE FROM daily_claims WHERE user_id=? AND claim_day=?').bind(userId, day.d).run();
        return json({ error: 'The rewards pool is empty right now', code: 'REWARDS_POOL_EMPTY' }, 503);
      }
      await env.DAILY_REWARD_KV.put(proofKey, JSON.stringify({ userId, usedAt: Date.now() }), { expirationTtl: 86400 });
      await env.DAILY_REWARD_KV.delete(key);
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details) VALUES (?,?,?,?)')
        .bind(userId, 'daily_reward', ip, JSON.stringify({ amount: reward, txId })).run();
      const bal = await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(userId).first() as any;
      return json({ success: true, reward, level: schedule.level, balance: round6(bal?.balance || 0), txId });
    } catch (e: any) {
      console.error('daily reward', e);
      return json({ error: 'Claim failed' }, 500);
    }
  }

  return json({ error: 'Not found' }, 404);
}
