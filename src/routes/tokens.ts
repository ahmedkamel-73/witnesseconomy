// Witness Economy v9.9.0 - Token factory
// Fee 0.1 MSC burned | 30 MSC staked required | max 3 lifetime | tiered 45d/90d + holders
import { verifySession } from '../middleware/security';
import { postTx, supply, round6 } from '../utils/ledger';

const FEE = 0.1;
const MIN_STAKE = 30;
const MAX_TOKENS = 3;
const MAX_SUPPLY = 300000000;

function json(body: any, status = 200) {
  return Response.json(body, { status });
}

export async function handleToken(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  const session = await verifySession(token, env);

  if (url.pathname.endsWith('/list') && request.method === 'GET') {
    const rows = await env.DB.prepare(
      'SELECT t.id, t.name, t.symbol, t.total_supply, t.description, t.created_at, u.username AS creator, COALESCE(s.holders,0) AS holders FROM tokens t LEFT JOIN users u ON u.id=t.creator_id LEFT JOIN token_stats s ON s.token_id=t.id ORDER BY t.id DESC LIMIT 100'
    ).all();
    return json({ tokens: rows.results || [] });
  }

  if (url.pathname.endsWith('/mine') && request.method === 'GET') {
    if (!session) return json({ error: 'Auth required' }, 401);
    const rows = await env.DB.prepare(
      'SELECT t.id, t.name, t.symbol, t.total_supply, tb.balance FROM token_balances tb JOIN tokens t ON t.id=tb.token_id WHERE tb.user_id=? ORDER BY t.id DESC'
    ).bind(session.id).all();
    return json({ tokens: rows.results || [] });
  }

  if (url.pathname.endsWith('/create') && request.method === 'POST') {
    try {
      if (!session) return json({ error: 'Auth required' }, 401);
      const { name, symbol, total_supply, description } = await request.json() as any;
      const userId = session.id;
      if (!name || !symbol || !total_supply) return json({ error: 'Missing fields' }, 400);
      const supplyNum = Number(total_supply);
      if (!Number.isFinite(supplyNum) || supplyNum < 1) return json({ error: 'Min supply 1' }, 400);
      if (supplyNum > MAX_SUPPLY) return json({ error: `Max supply ${MAX_SUPPLY}` }, 400);
      const cleanName = String(name).trim().slice(0, 40);
      if (!cleanName) return json({ error: 'Name required' }, 400);
      const upper = String(symbol).toUpperCase().trim();
      if (!/^[A-Z0-9]{2,10}$/.test(upper)) return json({ error: 'Symbol must be 2-10 letters or digits' }, 400);
      if (await env.DB.prepare('SELECT id FROM tokens WHERE UPPER(symbol)=?').bind(upper).first()) return json({ error: 'Symbol exists' }, 409);

      const user = await env.DB.prepare('SELECT balance, role, is_superadmin FROM users WHERE id=?').bind(userId).first() as any;
      const isAdmin = user?.role === 'superadmin' || user?.is_superadmin === 1;

      if (!isAdmin) {
        if (!user || user.balance < FEE) return json({ error: `Need ${FEE} MSC for the fee` }, 400);
        const st = await env.DB.prepare("SELECT COALESCE(SUM(amount),0) AS total FROM stakes WHERE user_id=? AND status='active'").bind(userId).first() as any;
        if ((st?.total || 0) < MIN_STAKE) return json({ error: `Need ${MIN_STAKE} MSC staked to create a token` }, 400);
        const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM tokens WHERE creator_id=?').bind(userId).first() as any;
        const existing = cnt?.c || 0;
        if (existing >= MAX_TOKENS) return json({ error: `Max ${MAX_TOKENS} tokens per user` }, 400);
        if (existing >= 1) {
          const first = await env.DB.prepare('SELECT id, created_at FROM tokens WHERE creator_id=? ORDER BY id ASC LIMIT 1').bind(userId).first() as any;
          const days = (Date.now() - new Date(first.created_at).getTime()) / 86400000;
          const holders = await env.DB.prepare('SELECT COALESCE(SUM(holders),0) AS total FROM token_stats WHERE token_id IN (SELECT id FROM tokens WHERE creator_id=?)').bind(userId).first() as any;
          const needDays = existing === 1 ? 45 : 90;
          const needHolders = existing === 1 ? 10 : 50;
          if (days < needDays) return json({ error: `Token ${existing + 1} needs ${needDays} days after token 1` }, 400);
          if ((holders?.total || 0) < needHolders) return json({ error: `Token ${existing + 1} needs ${needHolders} total holders` }, 400);
        }
      }

      // Charge the fee first: writing the token before the money moves would
      // hand out a free token whenever the charge fails.
      let txId: string | null = null;
      if (!isAdmin) {
        try {
          const { txId: id } = await postTx(env, {
            kind: 'token_fee', actorId: userId, refType: 'token', refId: null, note: `fee for ${upper}`,
            entries: [{ userId, delta: -FEE }, { account: 'burn', delta: FEE }],
          });
          txId = id;
        } catch (e: any) {
          return json({ error: String(e?.message || 'Could not charge the fee') }, 400);
        }
      }

      let tokenId = 0;
      try {
        const ins = await env.DB.prepare('INSERT INTO tokens (creator_id, name, symbol, total_supply, description) VALUES (?,?,?,?,?)')
          .bind(userId, cleanName, upper, supplyNum, String(description || '').slice(0, 500)).run();
        tokenId = ins.meta.last_row_id as number;
        await env.DB.batch([
          env.DB.prepare('INSERT INTO token_balances (user_id, token_id, balance) VALUES (?,?,?)').bind(userId, tokenId, supplyNum),
          env.DB.prepare('INSERT INTO token_stats (token_id, holders, total_supply) VALUES (?,?,?)').bind(tokenId, 1, supplyNum),
        ]);
      } catch (e: any) {
        if (txId) {
          try {
            await postTx(env, {
              kind: 'token_fee_reversed', actorId: userId, refType: 'token', refId: null,
              note: `token ${upper} could not be recorded, fee returned`,
              entries: [{ account: 'burn', delta: -FEE }, { userId, delta: FEE }],
            });
          } catch (e2) { console.error('token fee reversal failed', e2); }
        }
        return json({ error: 'Token creation failed, the fee was returned' }, 500);
      }

      if (!isAdmin && txId) {
        await env.DB.prepare('INSERT INTO burns (user_id, amount, type, description, tx_id) VALUES (?,?,?,?,?)')
          .bind(userId, FEE, 'token_fee', `Burn for token ${upper}`, txId).run();
      }
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details) VALUES (?,?,?)')
        .bind(userId, 'token_create', JSON.stringify({ tokenId, symbol: upper, supply: supplyNum, fee_burned: isAdmin ? 0 : FEE, txId })).run();

      const sup = await supply(env);
      return json({ success: true, tokenId, symbol: upper, supply: supplyNum, fee_burned: isAdmin ? 0 : FEE, txId, circulating: sup.circulating });
    } catch (e: any) {
      console.error('token create', e);
      return json({ error: 'Token creation failed' }, 500);
    }
  }

  if (url.pathname.endsWith('/transfer') && request.method === 'POST') {
    try {
      if (!session) return json({ error: 'Auth required' }, 401);
      const { tokenId, to, amount } = await request.json() as any;
      const amt = Number(amount);
      if (!tokenId || !to || !(amt > 0)) return json({ error: 'Missing fields' }, 400);
      if (to === session.id) return json({ error: 'Cannot transfer to yourself' }, 400);
      const target = await env.DB.prepare('SELECT id FROM users WHERE username=? OR id=?').bind(String(to), Number(to) || 0).first() as any;
      if (!target) return json({ error: 'Recipient not found' }, 404);
      const src = await env.DB.prepare('SELECT balance FROM token_balances WHERE user_id=? AND token_id=?').bind(session.id, tokenId).first() as any;
      if (!src || src.balance < amt) return json({ error: 'Insufficient token balance' }, 400);
      await env.DB.batch([
        env.DB.prepare('UPDATE token_balances SET balance=balance-? WHERE user_id=? AND token_id=?').bind(amt, session.id, tokenId),
        env.DB.prepare('INSERT INTO token_balances (user_id, token_id, balance) VALUES (?,?,?) ON CONFLICT(user_id, token_id) DO UPDATE SET balance=balance+excluded.balance').bind(target.id, tokenId, amt),
      ]);
      const holders = await env.DB.prepare('SELECT COUNT(*) AS c FROM token_balances WHERE token_id=? AND balance > 0').bind(tokenId).first() as any;
      await env.DB.prepare('UPDATE token_stats SET holders=? WHERE token_id=?').bind(holders?.c || 0, tokenId).run();
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details) VALUES (?,?,?)')
        .bind(session.id, 'token_transfer', JSON.stringify({ tokenId, to: target.id, amount: amt })).run();
      return json({ success: true, balance: round6(src.balance - amt) });
    } catch {
      return json({ error: 'Transfer failed' }, 500);
    }
  }

  return json({ error: 'Not found' }, 404);
}
