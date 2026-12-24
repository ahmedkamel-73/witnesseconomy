export async function auditMiddleware(request: Request, env: any, userId?: number) {
  try {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const url = new URL(request.url);
    const action = `${request.method} ${url.pathname}`;
    const ua = request.headers.get('User-Agent') || '';
    if (env.DB) {
      await env.DB.prepare('INSERT INTO audit_logs (user_id, action, ip, details) VALUES (?, ?, ?, ?)')
        .bind(userId || null, action, ip, JSON.stringify({ ua, body_len: request.headers.get('content-length') }))
        .run();
    }
  } catch(e){ console.error('audit fail', e); }
}
