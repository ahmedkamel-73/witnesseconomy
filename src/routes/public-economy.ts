// Public, read-only economy figures. No names, addresses, ids or anything that
// points at a person: counts, and the last movements as amount + kind + time.
const WINDOW_SECONDS = 60;
const MAX_PER_WINDOW = 60;
let tableReady = false;

// Counted in D1, not in memory: a per-isolate counter never sees the other
// isolates, and KV writes are exactly what took sign-in down once.
async function overLimit(env: any, ip: string): Promise<boolean> {
  const bucket = Math.floor(Date.now() / (WINDOW_SECONDS * 1000));
  const key = 'economy:' + ip;
  try {
    if (!tableReady) {
      await env.DB.prepare('CREATE TABLE IF NOT EXISTS rate_limits (key TEXT NOT NULL, bucket INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (key, bucket))').run();
      tableReady = true;
    }
    const out = await env.DB.batch([
      env.DB.prepare('INSERT INTO rate_limits (key,bucket,count) VALUES (?,?,1) ON CONFLICT(key,bucket) DO UPDATE SET count=count+1').bind(key, bucket),
      env.DB.prepare('SELECT count FROM rate_limits WHERE key=? AND bucket=?').bind(key, bucket),
      env.DB.prepare('DELETE FROM rate_limits WHERE bucket < ?').bind(bucket - 2),
    ]);
    const row = ((out?.[1] as any)?.results || [])[0] as any;
    return Number(row?.count || 0) > MAX_PER_WINDOW;
  } catch (e) {
    console.error('public rate limit', e);
    return false; // a broken counter must not take the page down
  }
}

function json(body: any, status = 200, extra: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'public, max-age=5', ...extra } });
}

export async function handlePublicEconomy(request: Request, env: any): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (await overLimit(env, ip)) return json({ error: 'Too many requests', retry_after: WINDOW_SECONDS }, 429, { 'Retry-After': String(WINDOW_SECONDS) });

  try {
    const accounts = (await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first()) as any;
    const transfers = (await env.DB.prepare('SELECT COUNT(*) AS c FROM transfers').first()) as any;
    const rows = (await env.DB.prepare(
      `SELECT t.kind AS kind,
              COALESCE((SELECT SUM(e.delta) FROM ledger_entries e WHERE e.tx_id = t.tx_id AND e.delta > 0), 0) AS amount,
              t.created_at AS at
         FROM transactions t
        WHERE t.kind <> 'genesis'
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
