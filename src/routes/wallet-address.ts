// Wallet addresses: MSC-XXXX-XXXX-XXXX-XXXX, Crockford base32 (no I, L, O, U),
// 80 random bits generated on the server, unique and permanent per account.
import { verifySession } from '../middleware/security';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const PREFIX = 'MSC';
const GROUPS = 4;
const GROUP_LEN = 4;

function json(body: any, status = 200) {
  return Response.json(body, { status });
}

export function newAddress(): string {
  const bytes = new Uint8Array(10); // 80 bits = exactly 16 base32 chars
  crypto.getRandomValues(bytes);
  let bits = 0, value = 0, raw = '';
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffffff;
    bits += 8;
    while (bits >= 5) {
      raw += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return PREFIX + '-' + (raw.match(new RegExp('.{1,' + GROUP_LEN + '}', 'g')) || []).join('-');
}

// Accepts what a person pastes: spaces, lowercase, missing dashes, and the
// classic look-alikes (O for 0, I or L for 1).
export function normalizeAddress(input: string): string | null {
  if (!input) return null;
  let s = String(input).toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (!s.startsWith(PREFIX)) return null;
  s = s.slice(PREFIX.length).replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== GROUPS * GROUP_LEN) return null;
  for (const ch of s) if (ALPHABET.indexOf(ch) < 0) return null;
  return PREFIX + '-' + (s.match(new RegExp('.{1,' + GROUP_LEN + '}', 'g')) || []).join('-');
}

let schemaReady = false;
export async function ensureAddressSchema(env: any) {
  if (schemaReady) return;
  try {
    const has = (await env.DB.prepare("SELECT COUNT(*) AS c FROM pragma_table_info('users') WHERE name='wallet_address'").first()) as any;
    if (!Number(has?.c)) await env.DB.prepare('ALTER TABLE users ADD COLUMN wallet_address TEXT').run();
    await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wallet_address ON users(wallet_address) WHERE wallet_address IS NOT NULL').run();
  } catch (e) { console.error('address schema', e); }
  schemaReady = true;
}

export async function ensureAddress(env: any, userId: number): Promise<string> {
  await ensureAddressSchema(env);
  const row = (await env.DB.prepare('SELECT wallet_address FROM users WHERE id=?').bind(userId).first()) as any;
  if (row?.wallet_address) return String(row.wallet_address);
  for (let attempt = 0; attempt < 6; attempt++) {
    const address = newAddress();
    try {
      await env.DB.prepare('UPDATE users SET wallet_address=? WHERE id=? AND wallet_address IS NULL').bind(address, userId).run();
    } catch (e) {
      continue; // collision on the unique index: draw again
    }
    const fresh = (await env.DB.prepare('SELECT wallet_address FROM users WHERE id=?').bind(userId).first()) as any;
    if (fresh?.wallet_address) return String(fresh.wallet_address);
  }
  throw new Error('Could not allocate a wallet address');
}

export async function backfillAddresses(env: any, limit = 500): Promise<{ updated: number; remaining: number }> {
  await ensureAddressSchema(env);
  const rows = ((await env.DB.prepare('SELECT id FROM users WHERE wallet_address IS NULL LIMIT ?').bind(limit).all()) as any).results || [];
  let updated = 0;
  for (const r of rows) {
    try { await ensureAddress(env, Number(r.id)); updated++; } catch (e) { console.error('backfill', r.id, e); }
  }
  const left = (await env.DB.prepare('SELECT COUNT(*) AS c FROM users WHERE wallet_address IS NULL').first()) as any;
  return { updated, remaining: Number(left?.c || 0) };
}

export async function findUserByAddress(env: any, input: string) {
  const address = normalizeAddress(input);
  if (!address) return { address: null as string | null, user: null as any };
  await ensureAddressSchema(env);
  const user = (await env.DB.prepare(
    'SELECT id, username, kyc_level, is_active FROM users WHERE wallet_address=?'
  ).bind(address).first()) as any;
  return { address, user };
}

export async function handleWalletAddress(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  const session = await verifySession(token, env);
  if (!session) return json({ error: 'Auth required', message_ar: 'سجّل الدخول أولًا.' }, 401);

  if (path.endsWith('/wallet/address') && request.method === 'GET') {
    try { const { expireTransfersForPayer } = await import('./witness'); await expireTransfersForPayer(env, session.id); } catch (e) { console.error('wallet expiry', e); }
    const address = await ensureAddress(env, session.id);
    return json({ address });
  }

  if (path.endsWith('/wallet/lookup') && request.method === 'GET') {
    const raw = url.searchParams.get('address') || '';
    const { address, user } = await findUserByAddress(env, raw);
    if (!address) return json({ error: 'ADDRESS_INVALID', message_ar: 'صيغة العنوان غير صحيحة. الصيغة الصحيحة MSC-XXXX-XXXX-XXXX-XXXX.' }, 400);
    if (!user) return json({ error: 'ADDRESS_NOT_FOUND', message_ar: 'لا يوجد حساب بهذا العنوان. تأكد منه وحاول مرة أخرى.' }, 404);
    if (!Number(user.is_active)) return json({ error: 'ADDRESS_INACTIVE', message_ar: 'هذا الحساب موقوف ولا يمكن التحويل إليه.' }, 403);
    if (Number(user.id) === Number(session.id)) return json({ error: 'SELF_TRANSFER', message_ar: 'لا يمكن التحويل إلى عنوانك نفسه.' }, 400);
    return json({ address, username: user.username, kyc_level: Number(user.kyc_level || 0), userId: Number(user.id) });
  }

  if (path.endsWith('/wallet/address/backfill') && request.method === 'POST') {
    const me = (await env.DB.prepare('SELECT is_superadmin, role FROM users WHERE id=?').bind(session.id).first()) as any;
    if (!me || (!Number(me.is_superadmin) && me.role !== 'superadmin')) return json({ error: 'Admin only' }, 403);
    return json({ success: true, ...(await backfillAddresses(env)) });
  }

  return json({ error: 'Not found' }, 404);
}
