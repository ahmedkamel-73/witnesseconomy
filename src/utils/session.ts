// Shared session creation: one place that decides what a login produces.
export function sessionId(): string {
  const a = new Uint8Array(32);
  crypto.getRandomValues(a);
  return Array.from(a).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function createSession(env: any, user: any, ip: string): Promise<{ token: string; expiresAt: string }> {
  const token = sessionId();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  await env.SESSION_KV.put(
    token,
    JSON.stringify({
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      is_superadmin: user.is_superadmin,
      totp_enabled: user.totp_enabled || 0,
      totp_verified: false,
      expires_at: expiresAt,
      ip,
    }),
    { expirationTtl: 7 * 24 * 60 * 60 }
  );
  return { token, expiresAt };
}
