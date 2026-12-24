// Sessions: D1 is the record, KV is only a read cache. The free KV write quota
// once took every sign-in down, so nothing here may depend on a KV write
// succeeding.
export function sessionId(): string {
  const a = new Uint8Array(32);
  crypto.getRandomValues(a);
  return Array.from(a).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function ensureSessionTable(env: any) {
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, data TEXT NOT NULL, expires_at DATETIME NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)'
  ).run();
  // A password change bumps this, which invalidates every older session
  // without hunting through the KV cache for tokens.
  try {
    const has = (await env.DB.prepare("SELECT COUNT(*) AS c FROM pragma_table_info('users') WHERE name='session_epoch'").first()) as any;
    if (!Number(has?.c)) await env.DB.prepare('ALTER TABLE users ADD COLUMN session_epoch INTEGER NOT NULL DEFAULT 0').run();
  } catch (e) { console.error('session epoch column', e); }
}

// Called wherever a password changes: every existing session for that user dies.
export async function revokeUserSessions(env: any, userId: number) {
  await ensureSessionTable(env);
  await env.DB.prepare('UPDATE users SET session_epoch = COALESCE(session_epoch,0) + 1 WHERE id=?').bind(userId).run();
  try { await env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(userId).run(); } catch (e) { console.error('revoke sessions', e); }
}

// D1 first: if this fails the caller must know the session does not exist.
export async function persistSession(env: any, token: string, data: any, expiresAt: string) {
  await ensureSessionTable(env);
  await env.DB.prepare(
    `INSERT INTO sessions (token, user_id, data, expires_at) VALUES (?,?,?,?)
     ON CONFLICT(token) DO UPDATE SET data=excluded.data, expires_at=excluded.expires_at`
  ).bind(token, Number(data.id) || 0, JSON.stringify(data), expiresAt).run();
  try {
    await env.SESSION_KV.put(token, JSON.stringify(data), { expirationTtl: 7 * 24 * 60 * 60 });
  } catch (e) {
    console.error('session kv cache write failed', e);
  }
}

export async function readSession(env: any, token: string): Promise<any> {
  try {
    const cached = await env.SESSION_KV.get(token, { type: 'json' }) as any;
    if (cached) return cached;
  } catch (e) {
    console.error('session kv read failed', e);
  }
  try {
    const row = await env.DB.prepare('SELECT data, expires_at FROM sessions WHERE token=?').bind(token).first() as any;
    if (!row) return null;
    if (new Date(row.expires_at) < new Date()) return null;
    return JSON.parse(row.data);
  } catch (e) {
    return null;
  }
}

export async function createSession(env: any, user: any, ip: string): Promise<{ token: string; expiresAt: string }> {
  await ensureSessionTable(env);
  let epoch = 0;
  try {
    const row = (await env.DB.prepare('SELECT COALESCE(session_epoch,0) AS e FROM users WHERE id=?').bind(user.id).first()) as any;
    epoch = Number(row?.e || 0);
  } catch {}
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
    epoch,
    ip,
  };
  await persistSession(env, token, data, expiresAt);
  // Expired rows are dead weight; clearing them here keeps the table small
  // without a scheduled job.
  try { await env.DB.prepare("DELETE FROM sessions WHERE expires_at < datetime('now')").run(); } catch {}
  return { token, expiresAt };
}
