// Public, read-only economy figures. No names, addresses, ids or anything that
// points at a person: counts, and the last movements as amount + kind + time.
const WINDOW_SECONDS = 60;
const MAX_PER_WINDOW = 60;
const hits = new Map<string, { count: number; reset: number }>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const row = hits.get(ip);
  if (!row || row.reset < now) {
    hits.set(ip, { count: 1, reset: now + WINDOW_SECONDS * 1000 });
    if (hits.size > 5000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    return false;
  }
  row.count += 1;
  return row.count > MAX_PER_WINDOW;
}

function json(body: any, status = 200, extra: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'public, max-age=5', ...extra } });
}

export async function handlePublicEconomy(request: Request, env: any): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (rateLimited(ip)) return json({ error: 'Too many requests', retry_after: WINDOW_SECONDS }, 429, { 'Retry-After': String(WINDOW_SECONDS) });

  try {
    const accounts = (await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first()) as any;
    const transfers = (await env.DB.prepare('SELECT COUNT(*) AS c FROM transfers').first()) as any;
    const rows = (await env.DB.prepare(
      `SELECT t.kind AS kind,
              COALESCE((SELECT SUM(e.delta) FROM ledger_entries e WHERE e.tx_id = t.tx_id AND e.delta > 0), 0) AS amount,
              t.created_at AS at
         FROM transactions t
        ORDER BY t.id DESC
        LIMIT 20`
    ).all()) as any;
    const movements = ((rows?.results || []) as any[]).map((r) => ({
      amount: Math.round(Number(r.amount || 0) * 1e6) / 1e6,
      kind: String(r.kind || ''),
      at: String(r.at || ''),
    }));
    return json({ accounts: Number(accounts?.c || 0), transfers: Number(transfers?.c || 0), movements, generated_at: new Date().toISOString() });
  } catch (e) {
    console.error('public economy', e);
    return json({ error: 'Economy figures are unavailable right now' }, 503);
  }
}
