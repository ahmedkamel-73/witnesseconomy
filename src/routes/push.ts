// Web Push: real notifications for witnesses, optional by design. If a
// subscription fails the witness still sees the queue in the page.
import { verifySession } from '../middleware/security';
import { encryptString, decryptString } from '../utils/secrets';

function json(body: any, status = 200) {
  return Response.json(body, { status });
}
function b64u(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(s: string): Uint8Array {
  const pad = s + '='.repeat((4 - (s.length % 4)) % 4);
  const raw = atob(pad.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

let schemaReady = false;
export async function ensurePushSchema(env: any) {
  if (schemaReady) return;
  for (const s of [
    `CREATE TABLE IF NOT EXISTS push_subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, last_sent_at DATETIME, last_status INTEGER, UNIQUE(user_id, endpoint))`,
    `CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id)`,
    `CREATE TABLE IF NOT EXISTS push_keys (id INTEGER PRIMARY KEY, public_key TEXT NOT NULL, private_key TEXT NOT NULL, subject TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`,
  ]) {
    try { await env.DB.prepare(s).run(); } catch (e) { console.error('push schema', e); }
  }
  schemaReady = true;
}

// The VAPID key pair lives encrypted in D1 unless the operator set the secrets
// VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY on the Worker.
export async function vapidKeys(env: any): Promise<{ publicKey: string; privateKey: string; subject: string }> {
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
    return { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT || 'mailto:admin@witnesseconomy.local' };
  }
  await ensurePushSchema(env);
  const row = (await env.DB.prepare('SELECT * FROM push_keys WHERE id=1').first()) as any;
  if (row) {
    return { publicKey: row.public_key, privateKey: await decryptString(row.private_key, env), subject: row.subject };
  }
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pub = b64u((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as any;
  const priv = jwk.d as string;
  const subject = env.VAPID_SUBJECT || 'mailto:admin@witnesseconomy.local';
  await env.DB.prepare('INSERT OR IGNORE INTO push_keys (id, public_key, private_key, subject) VALUES (1,?,?,?)')
    .bind(pub, await encryptString(priv, env), subject).run();
  return { publicKey: pub, privateKey: priv, subject };
}

async function vapidHeader(env: any, endpoint: string): Promise<string> {
  const { publicKey, privateKey, subject } = await vapidKeys(env);
  const aud = new URL(endpoint).origin;
  const header = b64u(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64u(new TextEncoder().encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: '', y: '', d: privateKey } as any, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']).catch(async () => {
    // jwk import needs x/y, so rebuild them from the raw public key instead
    const raw = unb64u(publicKey);
    const x = b64u(raw.slice(1, 33));
    const y = b64u(raw.slice(33, 65));
    return crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x, y, d: privateKey } as any, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(`${header}.${payload}`));
  return `vapid t=${header}.${payload}.${b64u(sig)},k=${publicKey}`;
}

// RFC 8291 aes128gcm payload encryption.
async function encryptPayload(plain: string, p256dh: string, auth: string): Promise<Uint8Array> {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  const as = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey('raw', as.publicKey)) as ArrayBuffer);
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' } as any, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey } as any, as.privateKey, 256));

  const hkdf = async (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, len: number) => {
    const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8);
    return new Uint8Array(bits);
  };
  const prk = await hkdf(ecdh, authSecret, concat(new TextEncoder().encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const cek = await hkdf(prk, salt, new TextEncoder().encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(prk, salt, new TextEncoder().encode('Content-Encoding: nonce\0'), 12);

  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plaintext = concat(new TextEncoder().encode(plain), new Uint8Array([2]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, plaintext));

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096, false);
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, ct);
}

export async function sendPush(env: any, sub: any, payload: any): Promise<{ ok: boolean; status: number }> {
  try {
    const body = await encryptPayload(JSON.stringify(payload), sub.p256dh, sub.auth);
    const auth = await vapidHeader(env, sub.endpoint);
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: auth,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '86400',
        Urgency: 'high',
      },
      body,
    });
    await env.DB.prepare('UPDATE push_subscriptions SET last_status=?, last_sent_at=CURRENT_TIMESTAMP WHERE id=?').bind(res.status, sub.id).run();
    if (res.status === 404 || res.status === 410) {
      await env.DB.prepare('DELETE FROM push_subscriptions WHERE id=?').bind(sub.id).run();
    }
    return { ok: res.ok, status: res.status };
  } catch (e: any) {
    console.error('push send failed', e);
    return { ok: false, status: 0 };
  }
}

// Sends to every subscribed witness except the people involved. Failures are
// logged and never break the caller: the page queue is the source of truth.
export async function notifyWitnesses(env: any, payload: { title: string; body: string; url?: string }, exclude: number[] = [], limit = 20) {
  try {
    await ensurePushSchema(env);
    const rows = ((await env.DB.prepare(
      `SELECT s.* FROM push_subscriptions s JOIN witness_holds h ON h.user_id=s.user_id
        WHERE h.amount >= 30 AND (h.frozen_until IS NULL OR h.frozen_until < datetime('now')) LIMIT ?`
    ).bind(limit).all()) as any).results || [];
    const targets = rows.filter((r: any) => !exclude.includes(Number(r.user_id)));
    const results = [];
    for (const sub of targets) results.push(await sendPush(env, sub, payload));
    return { sent: results.length, ok: results.filter((r) => r.ok).length, statuses: results.map((r) => r.status) };
  } catch (e) {
    console.error('notifyWitnesses', e);
    return { sent: 0, ok: 0, statuses: [] };
  }
}

export async function handlePush(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  const session = await verifySession(token, env);
  await ensurePushSchema(env);

  if (path.endsWith('/push/key') && request.method === 'GET') {
    const { publicKey } = await vapidKeys(env);
    return json({ publicKey });
  }
  if (!session) return json({ error: 'Auth required' }, 401);
  const me = session.id;

  if (path.endsWith('/push/subscribe') && request.method === 'POST') {
    const body = await request.json() as any;
    const endpoint = String(body?.endpoint || '');
    const p256dh = String(body?.keys?.p256dh || '');
    const auth = String(body?.keys?.auth || '');
    if (!endpoint.startsWith('https://') || !p256dh || !auth) return json({ error: 'A valid push subscription is required' }, 400);
    await env.DB.prepare(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?,?,?,?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, p256dh=excluded.p256dh, auth=excluded.auth`
    ).bind(me, endpoint, p256dh, auth).run();
    return json({ success: true, subscribed: true });
  }

  if (path.endsWith('/push/unsubscribe') && request.method === 'POST') {
    const body = await request.json().catch(() => ({})) as any;
    if (body?.endpoint) await env.DB.prepare('DELETE FROM push_subscriptions WHERE user_id=? AND endpoint=?').bind(me, String(body.endpoint)).run();
    else await env.DB.prepare('DELETE FROM push_subscriptions WHERE user_id=?').bind(me).run();
    return json({ success: true, subscribed: false });
  }

  if (path.endsWith('/push/status') && request.method === 'GET') {
    const rows = ((await env.DB.prepare('SELECT id, endpoint, created_at, last_sent_at, last_status FROM push_subscriptions WHERE user_id=?').bind(me).all()) as any).results || [];
    return json({ subscriptions: rows.map((r: any) => ({ id: r.id, endpoint: r.endpoint.slice(0, 60) + '…', created_at: r.created_at, last_sent_at: r.last_sent_at, last_status: r.last_status })) });
  }

  if (path.endsWith('/push/test') && request.method === 'POST') {
    const rows = ((await env.DB.prepare('SELECT * FROM push_subscriptions WHERE user_id=?').bind(me).all()) as any).results || [];
    const results = [];
    for (const sub of rows) results.push(await sendPush(env, sub, { title: 'Witness Economy', body: 'إشعار تجريبي — الإشعارات شغالة.', url: '/witness-desk' }));
    return json({ success: true, results });
  }

  return json({ error: 'Push route not found' }, 404);
}
