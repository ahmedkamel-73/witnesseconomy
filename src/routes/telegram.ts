// Telegram WebApp verification.
// Two modes:
//   with a session  -> links the Telegram account to that user
//   without one     -> signs in the user that is already linked to that Telegram account
import { verifySession } from '../middleware/security';
import { createSession } from '../utils/session';

function json(body: any, status = 200) {
  return Response.json(body, { status });
}

async function verifyInitData(initData: string, botToken: string) {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return { error: 'Missing hash' as const };
  const authDateStr = params.get('auth_date');
  if (!authDateStr) return { error: 'Missing auth_date' as const };
  const authDate = parseInt(authDateStr, 10);
  const now = Math.floor(Date.now() / 1000);
  if (authDate > now + 60) return { error: 'Future auth_date' as const };
  if (now - authDate > 86400) return { error: 'Expired (24h)' as const };

  params.delete('hash');
  const dcs = [...params.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}=${v}`).join('\n');
  const enc = new TextEncoder();
  const wadKey = await crypto.subtle.importKey('raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const btHmac = await crypto.subtle.sign('HMAC', wadKey, enc.encode(botToken));
  const key = await crypto.subtle.importKey('raw', btHmac, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(dcs));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (hex.length !== hash.length) return { error: 'Bad signature' as const };
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ hash.charCodeAt(i);
  if (diff !== 0) return { error: 'Bad signature' as const };

  let user: any = null;
  try { const s = params.get('user'); if (s) user = JSON.parse(s); } catch {}
  if (!user || !user.id) return { error: 'Missing user' as const };
  return { user, authDate };
}

export async function handleTelegramVerify(request: Request, env: any): Promise<Response> {
  try {
    const { initData } = await request.json() as any;
    if (!initData) return json({ error: 'Missing initData' }, 400);
    if (!env.TELEGRAM_BOT_TOKEN) return json({ error: 'TELEGRAM_BOT_TOKEN not set' }, 500);

    const checked = await verifyInitData(initData, env.TELEGRAM_BOT_TOKEN);
    if ('error' in checked) return json({ error: checked.error }, 401);
    const tg = checked.user as any;
    const tgId = Number(tg.id);
    const tgName = tg.username ? String(tg.username).slice(0, 64) : null;
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
    const session = token ? await verifySession(token, env) : null;

    const linked = await env.DB.prepare(
      'SELECT id, username, email, role, is_superadmin, totp_enabled, telegram_id FROM users WHERE telegram_id=?'
    ).bind(tgId).first() as any;

    // --- linking to the signed-in account ---
    if (session) {
      if (linked && linked.id !== session.id) {
        return json({ error: 'This Telegram account is already linked to another user' }, 409);
      }
      const me = await env.DB.prepare('SELECT id, username, email, telegram_id FROM users WHERE id=?').bind(session.id).first() as any;
      if (!me) return json({ error: 'Session user not found' }, 404);
      if (me.telegram_id && Number(me.telegram_id) !== tgId) {
        return json({ error: 'Your account is already linked to a different Telegram account' }, 409);
      }
      if (me.telegram_id && Number(me.telegram_id) === tgId) {
        return json({ success: true, linked: true, already: true, user: { id: me.id, username: me.username, telegram_id: tgId } });
      }
      await env.DB.prepare('UPDATE users SET telegram_id=?, telegram_username=?, telegram_linked_at=CURRENT_TIMESTAMP WHERE id=?')
        .bind(tgId, tgName, session.id).run();
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details) VALUES (?,?,?,?)')
        .bind(session.id, 'telegram_link', ip, JSON.stringify({ telegram_id: tgId, username: tgName })).run();
      return json({ success: true, linked: true, user: { id: session.id, username: me.username, telegram_id: tgId } });
    }

    // --- signing in with Telegram ---
    if (!linked) {
      return json({ error: 'No account is linked to this Telegram. Sign in on the site and link it from your profile first.' }, 404);
    }
    if (linked.is_superadmin === 1 || linked.role === 'superadmin') {
      return json({ error: 'Admin accounts must sign in with a password and 2FA' }, 403);
    }
    const { token: newToken } = await createSession(env, linked, ip);
    await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details) VALUES (?,?,?,?)')
      .bind(linked.id, 'telegram_login', ip, JSON.stringify({ telegram_id: tgId })).run();
    return json({
      success: true,
      valid: true,
      token: newToken,
      user: { id: linked.id, username: linked.username, email: linked.email, role: linked.role, telegram_id: tgId },
    });
  } catch (e: any) {
    console.error('telegram verify', e);
    return json({ error: 'Verification failed' }, 500);
  }
}
