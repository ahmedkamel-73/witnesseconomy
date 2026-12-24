import { verifySession, isSuperAdmin } from '../middleware/security';
import { generateTOTPSecret, getOTPAuthURL, verifyTOTP } from '../utils/totp';
import { postTx, auditLedger, supply, round6 } from '../utils/ledger';
import { listErrors } from '../utils/errors';

function json(body: any, status = 200) {
  return Response.json(body, { status });
}

export async function handleAdmin(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  const session = await verifySession(token, env);

  if (!session || !isSuperAdmin(session)) {
    return json({ error: 'Forbidden - admin only', code: 'ADMIN_FORBIDDEN' }, 403);
  }

  // 2FA setup and verification are the only admin calls allowed before 2FA is proven.
  if (path.endsWith('/2fa/setup') && request.method === 'POST') {
    const secret = generateTOTPSecret();
    const codes = Array.from({ length: 5 }, () => {
      const a = new Uint8Array(4);
      crypto.getRandomValues(a);
      return Array.from(a).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 8).toUpperCase();
    });
    await env.DB.prepare('INSERT OR REPLACE INTO admin_totp_secrets (user_id, secret, verified, backup_codes) VALUES (?,?,0,?)')
      .bind(session.id, secret, codes.join(',')).run();
    return json({ success: true, secret, otpauth_url: getOTPAuthURL(secret, session.email), backup_codes: codes, message: 'Scan in an authenticator app, then verify a code' });
  }

  if (path.endsWith('/2fa/verify') && request.method === 'POST') {
    const { code } = await request.json() as any;
    const row = await env.DB.prepare('SELECT * FROM admin_totp_secrets WHERE user_id=?').bind(session.id).first() as any;
    if (!row) return json({ error: 'No 2FA setup found' }, 404);
    if (!(await verifyTOTP(row.secret, String(code || '')))) return json({ error: 'Invalid code' }, 400);
    await env.DB.batch([
      env.DB.prepare('UPDATE admin_totp_secrets SET verified=1 WHERE user_id=?').bind(session.id),
      env.DB.prepare('UPDATE users SET totp_secret=?, totp_enabled=1 WHERE id=?').bind(row.secret, session.id),
    ]);
    session.totp_verified = true;
    session.totp_enabled = 1;
    await env.SESSION_KV.put(token, JSON.stringify(session), { expirationTtl: 604800 });
    await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,severity) VALUES (?,?,?,?)')
      .bind(session.id, 'admin_2fa_enabled', ip, 'warning').run();
    return json({ success: true, message: '2FA verified' });
  }

  // Everything below this line needs a proven second factor.
  if (!session.totp_verified) {
    return json({ error: '2FA required for admin actions', code: 'ADMIN_2FA_REQUIRED' }, 403);
  }

  if (path.endsWith('/stats')) {
    const [users, offers, orders, witnesses, ledger] = await env.DB.batch([
      env.DB.prepare('SELECT COUNT(*) AS c FROM users'),
      env.DB.prepare('SELECT COUNT(*) AS c FROM p2p_offers'),
      env.DB.prepare('SELECT COUNT(*) AS c FROM p2p_orders'),
      env.DB.prepare('SELECT COUNT(*) AS c FROM witnesses WHERE is_active=1'),
      env.DB.prepare('SELECT COUNT(*) AS c FROM ledger_entries'),
    ]);
    const sup = await supply(env);
    return json({
      users: (users.results[0] as any).c,
      offers: (offers.results[0] as any).c,
      orders: (orders.results[0] as any).c,
      witnesses: (witnesses.results[0] as any).c,
      ledger_entries: (ledger.results[0] as any).c,
      circulating: sup.circulating, minted: sup.minted, burned: sup.burned, escrow: sup.escrow,
      max_supply: sup.cap, version: '9.9.0',
    });
  }

  if (path.endsWith('/ledger/check')) {
    return json(await auditLedger(env));
  }

  if (path.endsWith('/users') && request.method === 'GET') {
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10) || 100, 200);
    const offset = parseInt(url.searchParams.get('offset') || '0', 10) || 0;
    const users = await env.DB.prepare(
      'SELECT id, username, email, role, is_superadmin, balance, kyc_level, reputation, totp_enabled, created_at FROM users ORDER BY id DESC LIMIT ? OFFSET ?'
    ).bind(limit, offset).all();
    return json({ users: users.results || [], pagination: { limit, offset } });
  }

  if (path.endsWith('/users/promote') && request.method === 'POST') {
    const { userId, role } = await request.json() as any;
    const target = Number(userId);
    if (!target) return json({ error: 'userId required' }, 400);
    if (!['user', 'witness', 'superadmin'].includes(role)) return json({ error: 'Invalid role' }, 400);
    if (target === session.id && role !== 'superadmin') return json({ error: 'You cannot demote yourself' }, 400);
    const u = await env.DB.prepare('SELECT id FROM users WHERE id=?').bind(target).first();
    if (!u) return json({ error: 'User not found' }, 404);
    await env.DB.prepare('UPDATE users SET role=?, is_superadmin=? WHERE id=?').bind(role, role === 'superadmin' ? 1 : 0, target).run();
    if (role === 'witness') {
      await env.DB.prepare('INSERT OR IGNORE INTO witnesses (user_id, is_active) VALUES (?,1)').bind(target).run();
    }
    await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details,severity) VALUES (?,?,?,?,?)')
      .bind(session.id, 'ADMIN_PROMOTE', ip, JSON.stringify({ target, role }), 'warning').run();
    return json({ success: true, userId: target, role });
  }

  if (path.endsWith('/kyc/pending') && request.method === 'GET') {
    const pending = await env.DB.prepare(
      'SELECT k.user_id, k.status, k.attempt_count, k.document_front, k.document_back, k.video_url, u.username, u.email FROM kyc_level2 k JOIN users u ON u.id=k.user_id WHERE k.status=? ORDER BY k.updated_at ASC LIMIT 50'
    ).bind('pending').all();
    return json({ pending: pending.results || [] });
  }

  if (path.endsWith('/kyc/approve') && request.method === 'POST') {
    const { userId, approve } = await request.json() as any;
    const target = Number(userId);
    const status = approve ? 'approved' : 'rejected';
    const r = await env.DB.batch([
      env.DB.prepare("UPDATE kyc_level2 SET status=?, reviewed_at=CURRENT_TIMESTAMP, witness_id=? WHERE user_id=?").bind(status, session.id, target),
      env.DB.prepare('UPDATE users SET kyc_level=? WHERE id=?').bind(approve ? 2 : 1, target),
      env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details,severity) VALUES (?,?,?,?,?)')
        .bind(session.id, 'ADMIN_KYC_REVIEW', ip, JSON.stringify({ target, status }), 'warning'),
    ]);
    if (!(r[0] as any).meta.changes) return json({ error: 'No KYC submission for that user' }, 404);
    return json({ success: true, status });
  }

  if (path.endsWith('/dev-pool') && request.method === 'GET') {
    const acc = await env.DB.prepare("SELECT balance FROM system_accounts WHERE code='dev_pool'").first() as any;
    const pool = await env.DB.prepare('SELECT * FROM dev_pool WHERE id=1').first() as any;
    return json({ pool: { balance: round6(acc?.balance || 0), total_withdrawn: round6(pool?.total_withdrawn || 0), last_withdraw_at: pool?.last_withdraw_at || null } });
  }

  if (path.endsWith('/dev-pool/fund') && request.method === 'POST') {
    const { amount } = await request.json() as any;
    const amt = Number(amount);
    if (!(amt > 0)) return json({ error: 'amount must be positive' }, 400);
    const sup = await supply(env);
    if (sup.minted + amt > sup.cap) return json({ error: 'Supply cap reached' }, 400);
    const { txId } = await postTx(env, {
      kind: 'dev_pool_fund', actorId: session.id, note: 'fund dev pool',
      entries: [{ account: 'mint', delta: -amt }, { account: 'dev_pool', delta: amt }],
    });
    return json({ success: true, funded: amt, txId });
  }

  if (path.endsWith('/dev-pool/withdraw') && request.method === 'POST') {
    const { amount, requireConfirm } = await request.json() as any;
    const acc = await env.DB.prepare("SELECT balance FROM system_accounts WHERE code='dev_pool'").first() as any;
    const bal = round6(acc?.balance || 0);
    if (bal <= 0) return json({ error: 'Pool empty' }, 400);
    const want = amount ? Math.min(Number(amount), bal) : bal;
    if (!(want > 0)) return json({ error: 'amount must be positive' }, 400);
    if (want > 1000 && !requireConfirm) return json({ error: 'Large withdrawal requires confirmation', confirm_required: true, balance: bal }, 400);
    const { txId } = await postTx(env, {
      kind: 'dev_pool_withdraw', actorId: session.id, note: 'admin withdrawal from dev pool',
      entries: [{ account: 'dev_pool', delta: -want }, { userId: session.id, delta: want }],
    });
    await env.DB.prepare('UPDATE dev_pool SET total_withdrawn=total_withdrawn+?, last_withdraw_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=1').bind(want).run();
    await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details,severity) VALUES (?,?,?,?,?)')
      .bind(session.id, 'ADMIN_DEV_POOL_WITHDRAW', ip, JSON.stringify({ amount: want, txId }), 'critical').run();
    return json({ success: true, withdrawn: want, remaining: round6(bal - want), txId });
  }

  if (path.endsWith('/errors')) {
    const limit = parseInt(url.searchParams.get('limit') || '50', 10) || 50;
    return json(await listErrors(env, limit));
  }

  if (path.endsWith('/audit-logs')) {
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10) || 100, 200);
    const logs = await env.DB.prepare('SELECT id, user_id, action, ip, details, severity, created_at FROM audit_logs ORDER BY id DESC LIMIT ?').bind(limit).all();
    return json({ logs: logs.results || [] });
  }

  if (path.endsWith('/backup')) {
    const count = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first() as any;
    return json({ backup: 'Use wrangler d1 export --remote', users: count?.c || 0, timestamp: new Date().toISOString() });
  }

  if (path.endsWith('/ad-networks') && request.method === 'GET') {
    const networks = await env.DB.prepare('SELECT * FROM ad_networks ORDER BY id').all();
    const list = networks.results || [];
    return json({ networks: list, current_active: list.find((n: any) => n.active) || null });
  }

  if (path.endsWith('/ad-networks/activate') && request.method === 'POST') {
    const { name } = await request.json() as any;
    const allowed = ['A-ADS', 'Monetag', 'Adsterra', 'PropellerAds', 'Custom'];
    if (!allowed.includes(name)) return json({ error: 'Invalid network' }, 400);
    await env.DB.batch([
      env.DB.prepare('UPDATE ad_networks SET active=0'),
      env.DB.prepare('UPDATE ad_networks SET active=1, updated_at=CURRENT_TIMESTAMP WHERE name=?').bind(name),
      env.DB.prepare('INSERT INTO audit_logs (user_id,action,details) VALUES (?,?,?)').bind(session.id, 'ADMIN_ACTIVATE_AD', JSON.stringify({ name })),
    ]);
    return json({ success: true, active: name });
  }

  if (path.endsWith('/disputes/list')) {
    const rows = await env.DB.prepare(
      `SELECT d.*, o.amount, o.total, o.status AS order_status, o.buyer_id, o.seller_id, ub.username AS buyer, us.username AS seller,
              (SELECT COUNT(*) FROM dispute_votes v WHERE v.dispute_id=d.id) AS votes
         FROM disputes d JOIN p2p_orders o ON o.id=d.order_id
         LEFT JOIN users ub ON ub.id=o.buyer_id LEFT JOIN users us ON us.id=o.seller_id
        ORDER BY d.id DESC LIMIT 100`
    ).all();
    return json({ disputes: rows.results || [] });
  }

  if (path.endsWith('/disputes/resolve') && request.method === 'POST') {
    const { disputeId, outcome } = await request.json() as any;
    if (!['buyer', 'seller'].includes(outcome)) return json({ error: "outcome must be 'buyer' or 'seller'" }, 400);
    const d = await env.DB.prepare('SELECT * FROM disputes WHERE id=?').bind(disputeId).first() as any;
    if (!d) return json({ error: 'Dispute not found' }, 404);
    if (d.status !== 'open') return json({ error: `Dispute already ${d.status}` }, 400);
    const order = await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(d.order_id).first() as any;
    if (!order) return json({ error: 'Order not found' }, 404);
    const done = await env.DB.prepare("UPDATE disputes SET status='resolved', resolution=?, resolved_by=?, resolved_at=CURRENT_TIMESTAMP WHERE id=? AND status='open'")
      .bind(outcome, session.id, disputeId).run();
    if (!done.meta.changes) return json({ error: 'Dispute already resolved' }, 400);

    const to = outcome === 'buyer' ? order.buyer_id : order.seller_id;
    const { txId } = await postTx(env, {
      kind: 'dispute_resolution', actorId: session.id, refType: 'dispute', refId: Number(disputeId), note: `resolved for ${outcome}`,
      entries: [{ account: 'escrow', delta: -order.escrow_amount }, { userId: to, delta: order.escrow_amount }],
    });
    await env.DB.prepare("UPDATE p2p_orders SET status='completed', updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(order.id).run();
    await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details,severity) VALUES (?,?,?,?,?)')
      .bind(session.id, 'ADMIN_DISPUTE_RESOLVE', ip, JSON.stringify({ disputeId, outcome, txId }), 'critical').run();
    return json({ success: true, outcome, paid_to: to, txId });
  }

  return json({ error: 'Admin route not found' }, 404);
}
