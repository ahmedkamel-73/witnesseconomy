import { sendEmailOTP } from '../utils/email';
import { hashPassword, verifyPassword, verifyTurnstile, verifySession, isSuperAdmin } from '../middleware/security';
import { isValidEmail, sanitizeUsername } from '../utils/validation';
import { createSession } from '../utils/session';

function generateOTP() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return (100000 + (a[0] % 900000)).toString();
}
async function sha256hex(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
function json(body: any, status = 200) {
  return Response.json(body, { status });
}

export async function handleAuth(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';

  if (path.endsWith('/register') && request.method === 'POST') {
    try {
      const body = await request.json() as any;
      const { username, email, password, turnstileToken } = body;
      if (!username || !email || !password) return json({ error: 'أدخل اسم المستخدم والبريد وكلمة المرور.', code: 'MISSING_FIELDS' }, 400);
      if (username.length < 3 || username.length > 20) return json({ error: 'Username 3-20' }, 400);
      if (password.length < 8) return json({ error: 'Password min 8' }, 400);
      if (!isValidEmail(email)) return json({ error: 'Invalid email' }, 400);
      if (env.TURNSTILE_SECRET && env.TURNSTILE_ENABLED === 'true') {
        if (!turnstileToken) return json({ error: 'Turnstile required' }, 400);
        const ok = await verifyTurnstile(turnstileToken, env.TURNSTILE_SECRET, ip);
        if (!ok) return json({ error: 'Turnstile failed' }, 400);
      }
      const su = sanitizeUsername(username);
      if (!su) return json({ error: 'Username must contain letters or numbers' }, 400);
      // One device fingerprint gets three accounts; a fourth is refused.
      const deviceId = String(body.deviceId || '').trim().slice(0, 80) || null;
      if (deviceId) {
        try {
          const seen = await env.DB.prepare('SELECT COUNT(DISTINCT user_id) AS c FROM device_accounts WHERE device_id=?').bind(deviceId).first() as any;
          if (Number(seen?.c || 0) >= 3) return json({ error: 'This device already has the maximum of three accounts', code: 'DEVICE_LIMIT' }, 403);
        } catch (e) { console.error('device check', e); }
      }
      const existing = await env.DB.prepare('SELECT id FROM users WHERE username=? OR email=?').bind(su, email).first();
      if (existing) return json({ error: 'Username or email exists' }, 409);

      // First account becomes superadmin only when the operator asked for it
      // explicitly (BOOTSTRAP_ADMIN=true), so a public deploy cannot be hijacked.
      const cnt = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM users').first() as any;
      const isFirst = (cnt?.cnt || 0) === 0;
      const bootstrap = String(env.BOOTSTRAP_ADMIN || '').toLowerCase() === 'true';
      const role = isFirst && bootstrap ? 'superadmin' : 'user';
      const isSuper = role === 'superadmin' ? 1 : 0;

      const { hash, salt } = await hashPassword(password);
      const result = await env.DB.prepare(
        'INSERT INTO users (username,email,password_hash,salt,role,is_superadmin,balance,kyc_level) VALUES (?,?,?,?,?,?,0,0)'
      ).bind(su, email, hash, salt, role, isSuper).run();
      const userId = result.meta.last_row_id;
      if (deviceId) {
        try {
          await env.DB.batch([
            env.DB.prepare('INSERT OR IGNORE INTO device_accounts (device_id, user_id) VALUES (?,?)').bind(deviceId, userId),
            env.DB.prepare('UPDATE users SET device_id=? WHERE id=?').bind(deviceId, userId),
          ]);
        } catch (e) { console.error('device record', e); }
      }
      // An IP is a signal, not a ban: more than three signups from one address in a
      // day only holds the signup reward, and the panel can release it.
      try {
        const seenIp = await env.DB.prepare("SELECT COUNT(DISTINCT user_id) AS c FROM audit_logs WHERE action='register' AND ip=? AND created_at > datetime('now','-1 day')").bind(ip).first() as any;
        if (Number(seenIp?.c || 0) >= 3) {
          await env.DB.batch([
            env.DB.prepare('UPDATE users SET signup_reward_held=1 WHERE id=?').bind(userId),
            env.DB.prepare('INSERT INTO auto_actions (user_id, kind, reason) VALUES (?,?,?)').bind(userId, 'ip_reward_hold', `more than three registrations from ${ip} in 24h`),
          ]);
        }
      } catch (e) { console.error('ip signal', e); }

      const otp = generateOTP();
      await env.EMAIL_OTP_KV.put(`otp:${userId}:${email}`, JSON.stringify({ otp, attempts: 0, createdAt: Date.now() }), { expirationTtl: 600 });
      if (env.RESEND_API_KEY) {
        try { await sendEmailOTP(email, otp, env); } catch (e) { console.error('otp mail failed', e); }
      }
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details) VALUES (?,?,?,?)')
        .bind(userId, 'register', ip, JSON.stringify({ username: su, bootstrapAdmin: role === 'superadmin' })).run();
      return json({ success: true, userId, message: 'Registered', bootstrapAdmin: role === 'superadmin' });
    } catch (e: any) {
      console.error(e);
      return json({ error: 'Registration failed' }, 500);
    }
  }

  if (path.endsWith('/login') && request.method === 'POST') {
    try {
      const { username, password } = await request.json() as any;
      if (!username || !password) return json({ error: 'Missing fields' }, 400);
      const user = await env.DB.prepare('SELECT * FROM users WHERE username=? OR email=?').bind(username, username).first() as any;
      if (!user) return json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة.', code: 'BAD_CREDENTIALS' }, 401);
      // Lockout is per (IP, account): locking the account alone let anyone
      // freeze a known user out with five empty guesses.
      await env.DB.prepare('CREATE TABLE IF NOT EXISTS login_attempts (ip TEXT NOT NULL, user_id INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0, locked_until DATETIME, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (ip, user_id))').run();
      const pair = (await env.DB.prepare('SELECT count, locked_until FROM login_attempts WHERE ip=? AND user_id=?').bind(ip, user.id).first()) as any;
      if (pair?.locked_until && new Date(pair.locked_until) > new Date()) return json({ error: 'محاولات كثيرة من هذا الجهاز. حاول مرة أخرى بعد 15 دقيقة.', code: 'LOGIN_LOCKED' }, 423);
      const valid = await verifyPassword(password, user.password_hash, user.salt);
      if (!valid) {
        const attempts = Number(pair?.count || 0) + 1;
        const locked = attempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null;
        await env.DB.prepare(
          'INSERT INTO login_attempts (ip,user_id,count,locked_until,updated_at) VALUES (?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(ip,user_id) DO UPDATE SET count=excluded.count, locked_until=excluded.locked_until, updated_at=CURRENT_TIMESTAMP'
        ).bind(ip, user.id, attempts, locked).run();
        await env.DB.prepare('UPDATE users SET failed_login_attempts=? WHERE id=?').bind(attempts, user.id).run();
        return json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة.', code: 'BAD_CREDENTIALS' }, 401);
      }
      if (user.is_active === 0) return json({ error: 'هذا الحساب موقوف. كلّم الإدارة.', code: 'ACCOUNT_SUSPENDED' }, 403);
      await env.DB.prepare('UPDATE users SET failed_login_attempts=0, locked_until=NULL, last_login=CURRENT_TIMESTAMP WHERE id=?').bind(user.id).run();
      try { await env.DB.prepare('DELETE FROM login_attempts WHERE user_id=?').bind(user.id).run(); } catch {}
      const { token: sessionId } = await createSession(env, user, ip);
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip) VALUES (?,?,?)').bind(user.id, 'login', ip).run();
      return json({
        success: true, token: sessionId,
        user: { id: user.id, username: user.username, email: user.email, role: user.role, balance: user.balance, kyc_level: user.kyc_level, totp_enabled: user.totp_enabled || 0 },
      });
    } catch (e: any) {
      console.error(e);
      return json({ error: 'Login failed' }, 500);
    }
  }

  if (path.endsWith('/verify-email') && request.method === 'POST') {
    try {
      const { userId, otp } = await request.json() as any;
      if (!userId || !otp) return json({ error: 'Missing fields' }, 400);
      const user = await env.DB.prepare('SELECT email FROM users WHERE id=?').bind(userId).first() as any;
      if (!user) return json({ error: 'User not found' }, 404);
      const key = `otp:${userId}:${user.email}`;
      const stored = await env.EMAIL_OTP_KV.get(key, { type: 'json' }) as any;
      if (!stored) return json({ error: 'OTP expired' }, 400);
      if (stored.attempts >= 5) { await env.EMAIL_OTP_KV.delete(key); return json({ error: 'Too many attempts' }, 429); }
      if (Date.now() - stored.createdAt > 10 * 60 * 1000) { await env.EMAIL_OTP_KV.delete(key); return json({ error: 'OTP expired' }, 400); }
      if (stored.otp !== String(otp)) {
        stored.attempts += 1;
        await env.EMAIL_OTP_KV.put(key, JSON.stringify(stored), { expirationTtl: 600 });
        return json({ error: 'Invalid OTP' }, 400);
      }
      await env.EMAIL_OTP_KV.delete(key);
      await env.DB.prepare('INSERT OR REPLACE INTO email_verifications (user_id,email,verified,verified_at) VALUES (?,?,1,CURRENT_TIMESTAMP)').bind(userId, user.email).run();
      return json({ success: true });
    } catch (e: any) {
      return json({ error: 'Verification failed' }, 500);
    }
  }

  if (path.endsWith('/resend-otp') && request.method === 'POST') {
    try {
      const { userId } = await request.json() as any;
      if (!userId) return json({ error: 'userId required' }, 400);
      const rk = `resend:${userId}`;
      if (await env.RATE_LIMIT_KV.get(rk)) return json({ error: 'Wait 60s' }, 429);
      const user = await env.DB.prepare('SELECT email FROM users WHERE id=?').bind(userId).first() as any;
      if (!user) return json({ error: 'User not found' }, 404);
      const otp = generateOTP();
      await env.EMAIL_OTP_KV.put(`otp:${userId}:${user.email}`, JSON.stringify({ otp, attempts: 0, createdAt: Date.now() }), { expirationTtl: 600 });
      if (env.RESEND_API_KEY) { try { await sendEmailOTP(user.email, otp, env); } catch {} }
      await env.RATE_LIMIT_KV.put(rk, '1', { expirationTtl: 60 });
      return json({ success: true });
    } catch {
      return json({ error: 'Resend failed' }, 500);
    }
  }

  if ((path.endsWith('/verify-session') || path.endsWith('/verifySession')) && request.method === 'POST') {
    const data = await verifySession(token, env);
    if (!data) return json({ error: 'Invalid session' }, 401);
    return json({ valid: true, user: data });
  }

  if (path.endsWith('/logout') && request.method === 'POST') {
    // The session lives in D1 now, so signing out has to delete it there too:
    // clearing only the KV cache would leave the token valid for a week.
    if (token) {
      try { await env.SESSION_KV.delete(token); } catch (e) { console.error('logout kv', e); }
      try { await env.DB.prepare('DELETE FROM sessions WHERE token=?').bind(token).run(); } catch (e) { console.error('logout d1', e); }
    }
    return json({ success: true });
  }

  if (path.endsWith('/forgot-password') && request.method === 'POST') {
    try {
      const { email } = await request.json() as any;
      if (!email) return json({ error: 'Email required' }, 400);
      const user = await env.DB.prepare('SELECT id,email FROM users WHERE email=?').bind(email).first() as any;
      // Always the same answer, so the endpoint cannot be used to enumerate accounts.
      if (!user) return json({ success: true, message: 'If the address exists, a code was sent' });
      const rk = `pwreset:${user.id}`;
      if (await env.RATE_LIMIT_KV.get(rk)) return json({ success: true, message: 'If the address exists, a code was sent' });
      const code = generateOTP();
      const codeHash = await sha256hex(`${code}:${user.id}`);
      await env.DB.prepare("INSERT INTO password_resets (user_id, code_hash, expires_at) VALUES (?,?,datetime('now','+15 minutes'))").bind(user.id, codeHash).run();
      if (env.RESEND_API_KEY) { try { await sendEmailOTP(user.email, code, env); } catch {} }
      await env.RATE_LIMIT_KV.put(rk, '1', { expirationTtl: 60 });
      return json({ success: true, message: 'If the address exists, a code was sent' });
    } catch {
      return json({ error: 'Reset request failed' }, 500);
    }
  }

  if (path.endsWith('/reset-password') && request.method === 'POST') {
    try {
      const { email, code, password } = await request.json() as any;
      if (!email || !code || !password) return json({ error: 'Missing fields' }, 400);
      if (password.length < 8) return json({ error: 'Password min 8' }, 400);
      const user = await env.DB.prepare('SELECT id FROM users WHERE email=?').bind(email).first() as any;
      if (!user) return json({ error: 'Invalid code' }, 400);
      const row = await env.DB.prepare(
        "SELECT id FROM password_resets WHERE user_id=? AND used=0 AND expires_at > datetime('now') ORDER BY id DESC LIMIT 1"
      ).bind(user.id).first() as any;
      if (!row) return json({ error: 'Code expired' }, 400);
      const codeHash = await sha256hex(`${code}:${user.id}`);
      const match = await env.DB.prepare('SELECT id FROM password_resets WHERE id=? AND code_hash=?').bind(row.id, codeHash).first();
      if (!match) return json({ error: 'Invalid code' }, 400);
      const { hash, salt } = await hashPassword(password);
      await env.DB.batch([
        env.DB.prepare('UPDATE users SET password_hash=?, salt=?, failed_login_attempts=0, locked_until=NULL WHERE id=?').bind(hash, salt, user.id),
        env.DB.prepare('UPDATE password_resets SET used=1 WHERE id=?').bind(row.id),
        env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,severity) VALUES (?,?,?,?)').bind(user.id, 'password_reset', ip, 'warning'),
      ]);
      // Whoever changed the password keeps control: every older session dies.
      const { revokeUserSessions } = await import('../utils/session');
      await revokeUserSessions(env, user.id);
      return json({ success: true });
    } catch {
      return json({ error: 'Reset failed' }, 500);
    }
  }

  if (path.endsWith('/me') && request.method === 'GET') {
    const s = await verifySession(token, env);
    if (!s) return json({ error: 'Auth required' }, 401);
    const u = await env.DB.prepare('SELECT id,username,email,role,balance,kyc_level,reputation,totp_enabled,COALESCE(is_active,1) AS is_active FROM users WHERE id=?').bind(s.id).first();
    return json({ user: u, isAdmin: isSuperAdmin(s) });
  }

  return json({ error: 'Auth route not found' }, 404);
}
