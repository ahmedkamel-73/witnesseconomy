// Small helpers for values that must not sit in D1 as plain text: AES-GCM with
// ENCRYPTION_KEY, plus a blind index (HMAC) for lookups such as a phone number.
export function isEncrypted(v: any): boolean {
  return typeof v === 'string' && v.startsWith('enc:v1:');
}

function keyBytes(env: any): Uint8Array {
  const raw = String(env?.ENCRYPTION_KEY || '');
  if (raw.length < 32) throw new Error('ENCRYPTION_KEY must be at least 32 characters');
  return new TextEncoder().encode(raw.slice(0, 32));
}

async function aesKey(env: any): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', keyBytes(env), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function b64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function unb64(s: string): Uint8Array {
  const raw = atob(s);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export async function encryptString(plain: string, env: any): Promise<string> {
  const key = await aesKey(env);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
  return `enc:v1:${b64(iv)}:${b64(ct)}`;
}

export async function decryptString(value: string, env: any): Promise<string> {
  if (!isEncrypted(value)) return value; // legacy plaintext row
  const parts = value.split(':');
  const iv = unb64(parts[2]);
  const ct = unb64(parts.slice(3).join(':'));
  const key = await aesKey(env);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return new TextDecoder().decode(pt);
}

// Deterministic HMAC so an encrypted value can still be searched and kept unique.
export async function blindIndex(value: string, env: any): Promise<string> {
  const key = await crypto.subtle.importKey('raw', keyBytes(env), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(String(value)));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function maskSecret(value: string, keep = 4): string {
  const v = String(value || '');
  if (v.length <= keep * 2) return '*'.repeat(Math.max(4, v.length));
  return v.slice(0, keep) + '*'.repeat(Math.max(4, v.length - keep * 2)) + v.slice(-keep);
}
