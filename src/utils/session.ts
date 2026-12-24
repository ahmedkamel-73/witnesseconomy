// Shared session creation: one place that decides what a login produces.
export function sessionId(): string {
  const a = new Uint8Array(32);
  crypto.getRandomValues(a);
  return Array.from(a).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function createSession(env: any, user: any, ip: string): Promise<{ token: string; expiresAt: string }> {
  const token = sessionId();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const data = {
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    is_superadmin: user.is_superadmin,
    totp_enabled: user.totp_enabled || 0,
    totp_verified: false,
    expires_at: expiresAt,
    ip,
  };
  // KV is the fast path. When a KV write is refused (daily write quota, a
  // namespace hiccup) nobody could sign in at all, so fall back to D1: a
  // session must never be the thing that locks people out of their account.
  let stored = false;
  try {
    await env.SESSION_KV.put(token, JSON.stringify(data), { expirationTtl: 7 * 24 * 60 * 60 });
    stored = true;
  } catch (e) {
    console.error('session kv put failed', e);
  }
  if (!stored) {
    try {
      await env.DB.prepare('CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, data TEXT NOT NULL, expires_at DATETIME NOT NULL)').run();
      await env.DB.prepare('INSERT INTO sessions (token,user_id,data,expires_at) VALUES (?,?,?,?)')
        .bind(token, user.id, JSON.stringify(data), expiresAt).run();
      stored = true;
    } catch (e) {
      console.error('session d1 fallback failed', e);
    }
  }
  if (!stored) throw new Error('Could not create a session');
  return { token, expiresAt };
}
