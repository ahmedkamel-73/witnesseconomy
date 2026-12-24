// Error recording without a third party: every 5xx and every uncaught error is written
// to error_logs and the log, so there is a record after the fact.
export async function logError(env: any, e: any, ctx: { path?: string; method?: string; status?: number; userId?: number } = {}) {
  const message = String((e && e.message) || e || 'unknown').slice(0, 500);
  const stack = e && e.stack ? String(e.stack).slice(0, 2000) : null;
  console.error(`[error] ${message}`, ctx.path || '');
  try {
    await env.DB.prepare(
      'INSERT INTO error_logs (level, message, stack, path, method, status, user_id) VALUES (?,?,?,?,?,?,?)'
    ).bind('error', message, stack, ctx.path || null, ctx.method || null, ctx.status || null, ctx.userId || null).run();
  } catch (e2) {
    console.error('error log write failed', e2);
  }
}

export async function listErrors(env: any, limit = 50) {
  const rows = await env.DB.prepare(
    'SELECT id, level, message, path, method, status, user_id, created_at FROM error_logs ORDER BY id DESC LIMIT ?'
  ).bind(Math.min(limit, 200)).all();
  const count = await env.DB.prepare("SELECT COUNT(*) AS c FROM error_logs WHERE created_at > datetime('now','-1 day')").first() as any;
  return { errors: rows.results || [], last_24h: count?.c || 0 };
}

export async function pruneErrors(env: any) {
  try {
    await env.DB.prepare("DELETE FROM error_logs WHERE created_at < datetime('now','-90 days')").run();
  } catch (e) {
    console.error('pruneErrors', e);
  }
}
