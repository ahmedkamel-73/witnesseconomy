import { verifySession, isSuperAdmin } from '../middleware/security';
import { generateTOTPSecret, getOTPAuthURL, verifyTOTP } from '../utils/totp';
import { postTx, auditLedger, supply, round6, ensureSystemAccounts, SUPPLY_CAP } from '../utils/ledger';
import { listErrors } from '../utils/errors';
import { encryptString, blindIndex, isEncrypted } from '../utils/secrets';

const MSC_MAX_WALLET = 300000;
const POOL_ACCOUNTS = ['dev_pool', 'rewards_pool', 'witnesses_pool', 'reserve_pool', 'stake_pool', 'escrow'];
// Genesis may fill the treasury itself, so it accepts one account more.
const GENESIS_TARGETS = ['platform_treasury', 'dev_pool', 'rewards_pool', 'witnesses_pool', 'reserve_pool', 'stake_pool', 'escrow'];

function json(body: any, status = 200) {
  return Response.json(body, { status });
}

function num(v: any): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// Every admin action is written to audit_logs: who, what, when, from which IP.
async function auditAdmin(env: any, session: any, ip: string, action: string, details: any, severity = 'info') {
  try {
    await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details,severity) VALUES (?,?,?,?,?)')
      .bind(session.id, action, ip, JSON.stringify(details || {}), severity)
      .run();
  } catch (e) {
    console.error('admin audit write failed', e);
  }
}

// Additive schema the admin panel needs. Runs at most once per worker isolate.
let schemaReady = false;
async function ensureAdminSchema(env: any) {
  const applied: string[] = [];
  if (schemaReady) return { applied, cached: true };
  const addColumn = async (name: string, ddl: string) => {
    try {
      const has = (await env.DB.prepare("SELECT COUNT(*) AS c FROM pragma_table_info('users') WHERE name=?").bind(name).first()) as any;
      if (has && num(has.c) > 0) return;
      await env.DB.prepare(ddl).run();
      applied.push(`users.${name}`);
    } catch (e) {
      console.error('schema column', name, e);
    }
  };
  await addColumn('is_active', 'ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1');
  await addColumn('suspended_reason', 'ALTER TABLE users ADD COLUMN suspended_reason TEXT');
  await addColumn('suspended_at', 'ALTER TABLE users ADD COLUMN suspended_at DATETIME');
  await ensureSystemAccounts(env);
  schemaReady = true;
  return { applied, cached: false };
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
    await auditAdmin(env, session, ip, 'admin_2fa_setup_started', { user: session.username }, 'warning');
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
    const { persistSession } = await import('../utils/session');
    await persistSession(env, token, session, String(session.expires_at || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()));
    await auditAdmin(env, session, ip, 'admin_2fa_enabled', { user: session.username }, 'warning');
    return json({ success: true, message: '2FA verified' });
  }

  // Everything below this line needs a proven second factor.
  if (!session.totp_verified) {
    return json({ error: '2FA required for admin actions', code: 'ADMIN_2FA_REQUIRED' }, 403);
  }

  const schema = await ensureAdminSchema(env);

  // ---------- test data reset (temporary, removed once the launch data is clean) ----------
  if (path.endsWith('/test-reset') && request.method === 'POST') {
    const body = await request.json().catch(() => ({})) as any;
    if (String(body?.confirm || '') !== 'DELETE-TEST-DATA') return json({ error: 'confirmation phrase required' }, 400);
    const keepUser = Number(body?.keepUserId || 2);
    const gtx = (await env.DB.prepare("SELECT tx_id, created_at FROM transactions WHERE kind='genesis' ORDER BY id ASC LIMIT 1").first()) as any;
    if (!gtx) return json({ error: 'No genesis transaction found - refusing to reset' }, 409);
    const gentries = ((await env.DB.prepare('SELECT account, user_id, delta FROM ledger_entries WHERE tx_id=?').bind(gtx.tx_id).all()) as any).results || [];
    const systemGenesis: Record<string, number> = {};
    const userGenesis: Record<number, number> = {};
    for (const e of gentries) {
      const d = Number(e.delta || 0);
      if (e.user_id) userGenesis[Number(e.user_id)] = round6((userGenesis[Number(e.user_id)] || 0) + d);
      else systemGenesis[String(e.account)] = round6((systemGenesis[String(e.account)] || 0) + d);
    }
    const tables = ['attestations','witness_daily','witness_holds','witness_penalties','witnesses','kyc_attestations','kyc_level1','kyc_level2','kyc_files','device_accounts','auto_actions','daily_claims','p2p_offers','p2p_orders','disputes','dispute_votes','notifications','sessions','login_attempts','rate_limits','push_subscriptions','push_keys','email_verifications','password_resets','transfers','audit_logs','errors','tokens','token_holders','admin_totp_secrets'];
    const cleared: Record<string, number> = {};
    for (const t of tables) {
      try { const r = await env.DB.prepare(`DELETE FROM ${t}`).run(); cleared[t] = Number((r as any).meta?.changes || 0); } catch {}
    }
    try { await env.DB.prepare('DELETE FROM ledger_entries').run(); } catch {}
    try { await env.DB.prepare('DELETE FROM transactions').run(); } catch {}
    const del = await env.DB.prepare('DELETE FROM users WHERE id<>?').bind(keepUser).run();
    cleared.users = Number((del as any).meta?.changes || 0);
    const keptBefore = (await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(keepUser).first()) as any;
    const keptBalance = round6(num(keptBefore?.balance));
    await env.DB.prepare('UPDATE users SET balance=0').run();
    for (const [uid, amt] of Object.entries(userGenesis)) {
      await env.DB.prepare('UPDATE users SET balance=? WHERE id=?').bind(amt, Number(uid)).run();
    }
    if (keptBalance > 0) await env.DB.prepare('UPDATE users SET balance=? WHERE id=?').bind(keptBalance, keepUser).run();
    for (const [acc, amt] of Object.entries(systemGenesis)) {
      await env.DB.prepare('UPDATE system_accounts SET balance=? WHERE code=?').bind(amt, acc).run();
    }
    const txId = crypto.randomUUID();
    await env.DB.prepare('INSERT INTO transactions (tx_id, kind, actor_id, note) VALUES (?,?,?,?)')
      .bind(txId, 'genesis', null, `genesis mint: fixed supply ${SUPPLY_CAP} MSC, restored after the test-data reset`).run();
    for (const e of gentries) {
      await env.DB.prepare('INSERT INTO ledger_entries (tx_id, user_id, account, delta) VALUES (?,?,?,?)')
        .bind(txId, e.user_id || null, String(e.account), Number(e.delta || 0)).run();
    }
    if (keptBalance > 0) {
      await env.DB.prepare('INSERT INTO ledger_entries (tx_id, user_id, account, delta) VALUES (?,?,?,?)').bind(txId, null, 'mint', -keptBalance).run();
      await env.DB.prepare('INSERT INTO ledger_entries (tx_id, user_id, account, delta) VALUES (?,?,?,?)').bind(txId, keepUser, 'user', keptBalance).run();
    }
    const audit = await auditLedger(env, 5);
    await auditAdmin(env, session, ip, 'ADMIN_TEST_DATA_RESET', { cleared, kept_user: keepUser, txId, balanced: audit.balanced }, 'critical');
    return json({ success: true, cleared, genesis_tx: txId, genesis_entries: gentries.length, balanced: audit.balanced });
  }

  if (path.endsWith('/export') && request.method === 'GET') {
    const tables = ['users','system_accounts','transactions','ledger_entries','transfers','attestations','witnesses','witness_holds','witness_penalties','witness_daily','kyc_level1','kyc_level2','kyc_attestations','p2p_offers','p2p_orders','disputes','dispute_votes','daily_claims','notifications','audit_logs','errors','tokens','email_verifications','password_resets','sessions'];
    const out: Record<string, any[]> = {};
    for (const t of tables) {
      try { out[t] = (((await env.DB.prepare(`SELECT * FROM ${t}`).all()) as any).results) || []; } catch { out[t] = []; }
    }
    await auditAdmin(env, session, ip, 'ADMIN_DB_EXPORT', { tables: Object.keys(out) }, 'critical');
    return json({ exported_at: new Date().toISOString(), tables: out });
  }

  // ---------- overview ----------
  if (path.endsWith('/stats')) {
    const [users, activeUsers, offers, orders, openDisputes, witnesses, ledger, pendingKyc] = await env.DB.batch([
      env.DB.prepare('SELECT COUNT(*) AS c FROM users'),
      env.DB.prepare('SELECT COUNT(*) AS c FROM users WHERE COALESCE(is_active,1)=1'),
      env.DB.prepare("SELECT COUNT(*) AS c FROM p2p_offers WHERE status='active'"),
      env.DB.prepare('SELECT COUNT(*) AS c FROM p2p_orders'),
      env.DB.prepare("SELECT COUNT(*) AS c FROM disputes WHERE status='open'"),
      env.DB.prepare('SELECT COUNT(*) AS c FROM witnesses WHERE is_active=1'),
      env.DB.prepare('SELECT COUNT(*) AS c FROM ledger_entries'),
      env.DB.prepare("SELECT COUNT(*) AS c FROM kyc_level2 WHERE status='pending'"),
    ]);
    const sup = await supply(env);
    const audit = await auditLedger(env, 5);
    return json({
      users: num((users.results[0] as any).c),
      active_users: num((activeUsers.results[0] as any).c),
      suspended_users: num((users.results[0] as any).c) - num((activeUsers.results[0] as any).c),
      offers: num((offers.results[0] as any).c),
      orders: num((orders.results[0] as any).c),
      open_disputes: num((openDisputes.results[0] as any).c),
      witnesses: num((witnesses.results[0] as any).c),
      ledger_entries: num((ledger.results[0] as any).c),
      pending_kyc: num((pendingKyc.results[0] as any).c),
      circulating: sup.circulating, minted: sup.minted, burned: sup.burned, escrow: sup.escrow,
      treasury: sup.treasury, rewards_pool: sup.rewards_pool, dev_pool: sup.dev_pool, stake_pool: sup.stake_pool,
      witnesses_pool: sup.witnesses_pool, reserve_pool: sup.reserve_pool,
      max_supply: sup.cap, remaining_to_mint: sup.remaining_to_mint,
      ledger_balanced: audit.balanced && audit.supply.matches,
      version: '9.9.6',
      schema_applied: schema.applied,
    });
  }

  if (path.endsWith('/ledger/check')) {
    return json(await auditLedger(env));
  }

  if (path.endsWith('/schema/ensure') && request.method === 'POST') {
    schemaReady = false;
    const out = await ensureAdminSchema(env);
    await auditAdmin(env, session, ip, 'ADMIN_SCHEMA_ENSURE', out, 'warning');
    return json({ success: true, ...out });
  }

  // ---------- users ----------
  if (path.endsWith('/users') && request.method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim();
    const role = (url.searchParams.get('role') || '').trim();
    const status = (url.searchParams.get('status') || '').trim();
    const limit = Math.min(num(url.searchParams.get('limit') || 50) || 50, 200);
    const offset = Math.max(num(url.searchParams.get('offset')), 0);
    let where = ' WHERE 1=1';
    const binds: any[] = [];
    if (q) { where += ' AND (username LIKE ? OR email LIKE ? OR CAST(id AS TEXT)=?)'; binds.push(`%${q}%`, `%${q}%`, q); }
    if (role) { where += ' AND role=?'; binds.push(role); }
    if (status === 'suspended') where += ' AND COALESCE(is_active,1)=0';
    if (status === 'active') where += ' AND COALESCE(is_active,1)=1';
    const rows = await env.DB.prepare(
      `SELECT id, username, email, role, is_superadmin, balance, kyc_level, reputation, totp_enabled, created_at, last_login,
              COALESCE(is_active,1) AS is_active, suspended_reason, wallet_address
         FROM users${where} ORDER BY id DESC LIMIT ? OFFSET ?`
    ).bind(...binds, limit, offset).all();
    const total = await env.DB.prepare(`SELECT COUNT(*) AS c FROM users${where}`).bind(...binds).first() as any;
    return json({ users: rows.results || [], total: num(total?.c), pagination: { limit, offset } });
  }

  if (path.endsWith('/users/promote') && request.method === 'POST') {
    const { userId, role } = await request.json() as any;
    const target = Number(userId);
    if (!target) return json({ error: 'userId required' }, 400);
    if (!['user', 'witness', 'superadmin'].includes(role)) return json({ error: 'Invalid role' }, 400);
    if (target === session.id && role !== 'superadmin') return json({ error: 'You cannot demote yourself' }, 400);
    const u = await env.DB.prepare('SELECT id, username, role FROM users WHERE id=?').bind(target).first() as any;
    if (!u) return json({ error: 'User not found' }, 404);
    await env.DB.prepare('UPDATE users SET role=?, is_superadmin=? WHERE id=?').bind(role, role === 'superadmin' ? 1 : 0, target).run();
    if (role === 'witness') {
      await env.DB.prepare('INSERT OR IGNORE INTO witnesses (user_id, is_active) VALUES (?,1)').bind(target).run();
    }
    await auditAdmin(env, session, ip, 'ADMIN_PROMOTE', { target, username: u.username, from: u.role, role }, 'warning');
    return json({ success: true, userId: target, role });
  }

  if (path.endsWith('/users/status') && request.method === 'POST') {
    const { userId, active, reason } = await request.json() as any;
    const target = Number(userId);
    if (!target) return json({ error: 'userId required' }, 400);
    if (target === session.id) return json({ error: 'You cannot suspend your own account' }, 400);
    const u = await env.DB.prepare('SELECT id, username, role, is_superadmin FROM users WHERE id=?').bind(target).first() as any;
    if (!u) return json({ error: 'User not found' }, 404);
    if (isSuperAdmin(u)) return json({ error: 'Admins cannot be suspended here' }, 400);
    const on = active ? 1 : 0;
    await env.DB.prepare('UPDATE users SET is_active=?, suspended_reason=?, suspended_at=? WHERE id=?')
      .bind(on, on ? null : String(reason || 'admin suspension').slice(0, 200), on ? null : new Date().toISOString(), target).run();
    await auditAdmin(env, session, ip, on ? 'ADMIN_USER_ACTIVATE' : 'ADMIN_USER_SUSPEND',
      { target, username: u.username, reason: reason || null }, 'critical');
    return json({ success: true, userId: target, is_active: on });
  }

  if (path.endsWith('/users/password') && request.method === 'POST') {
    const { userId, password } = await request.json() as any;
    const target = Number(userId);
    if (!target) return json({ error: 'userId required' }, 400);
    if (typeof password !== 'string' || password.length < 8) return json({ error: 'Password must be at least 8 characters' }, 400);
    const u = (await env.DB.prepare('SELECT id, username FROM users WHERE id=?').bind(target).first()) as any;
    if (!u) return json({ error: 'User not found' }, 404);
    const { hashPassword } = await import('../middleware/security');
    const { hash, salt } = await hashPassword(password);
    await env.DB.prepare('UPDATE users SET password_hash=?, salt=?, failed_login_attempts=0, locked_until=NULL WHERE id=?')
      .bind(hash, salt, target).run();
    await auditAdmin(env, session, ip, 'ADMIN_PASSWORD_RESET', { target, username: u.username }, 'critical');
    const { revokeUserSessions } = await import('../utils/session');
    await revokeUserSessions(env, target);
    return json({ success: true, userId: target });
  }

  if (path.endsWith('/users/kyc') && request.method === 'POST') {
    const { userId, level, note } = await request.json() as any;
    const target = Number(userId);
    const lvl = Math.max(0, Math.min(2, num(level)));
    if (!target) return json({ error: 'userId required' }, 400);
    const u = await env.DB.prepare('SELECT id, username, kyc_level FROM users WHERE id=?').bind(target).first() as any;
    if (!u) return json({ error: 'User not found' }, 404);
    const stmts: any[] = [env.DB.prepare('UPDATE users SET kyc_level=? WHERE id=?').bind(lvl, target)];
    if (lvl >= 2) {
      stmts.push(env.DB.prepare(
        "INSERT INTO kyc_level2 (user_id, verified, status, witness_id, reviewed_at, updated_at) VALUES (?,1,'approved',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP) ON CONFLICT(user_id) DO UPDATE SET verified=1, status='approved', witness_id=excluded.witness_id, reviewed_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP"
      ).bind(target, session.id));
    }
    await env.DB.batch(stmts);
    await auditAdmin(env, session, ip, 'ADMIN_KYC_MANUAL',
      { target, username: u.username, from: u.kyc_level, level: lvl, note: note || null }, 'warning');
    return json({ success: true, userId: target, kyc_level: lvl });
  }

  if (path.endsWith('/users/balance') && request.method === 'POST') {
    const { userId, amount, reason } = await request.json() as any;
    const target = Number(userId);
    const amt = round6(num(amount));
    if (!target) return json({ error: 'userId required' }, 400);
    if (!amt) return json({ error: 'amount must be a non-zero number' }, 400);
    if (!reason || String(reason).trim().length < 3) return json({ error: 'A reason is required for every balance change' }, 400);
    const u = await env.DB.prepare('SELECT id, username, balance, role, is_superadmin FROM users WHERE id=?').bind(target).first() as any;
    if (!u) return json({ error: 'User not found' }, 404);
    const before = round6(u.balance || 0);
    if (amt > 0 && !isSuperAdmin(u) && round6(before + amt) > MSC_MAX_WALLET) {
      return json({ error: `Wallet limit is ${MSC_MAX_WALLET} MSC for normal accounts`, balance: before }, 400);
    }
    if (amt < 0 && round6(before + amt) < 0) return json({ error: 'Balance cannot go below zero', balance: before }, 400);
    let txId = '';
    try {
      // Adjustments move MSC between the user and the platform treasury. Nothing is minted.
      const r = await postTx(env, {
        kind: 'admin_adjust', actorId: session.id, refType: 'user', refId: target,
        note: `admin balance adjustment: ${String(reason).slice(0, 160)}`,
        entries: [{ account: 'platform_treasury', delta: -amt }, { userId: target, delta: amt }],
      });
      txId = r.txId;
    } catch (e: any) {
      return json({ error: String(e?.message || 'Adjustment failed') }, 400);
    }
    const after = round6(before + amt);
    await auditAdmin(env, session, ip, 'ADMIN_BALANCE_ADJUST',
      { target, username: u.username, amount: amt, before, after, reason: String(reason).slice(0, 200), txId }, 'critical');
    return json({ success: true, userId: target, balance: after, txId });
  }

  // ---------- platform treasury ----------
  if (path.endsWith('/treasury') && request.method === 'GET') {
    const acc = await env.DB.prepare("SELECT balance FROM system_accounts WHERE code='platform_treasury'").first() as any;
    const sup = await supply(env);
    const moves = await env.DB.prepare(
      `SELECT t.tx_id, t.kind, t.note, t.created_at, l.delta, l.balance_after
         FROM ledger_entries l JOIN transactions t ON t.tx_id=l.tx_id
        WHERE l.account='platform_treasury' ORDER BY l.id DESC LIMIT 20`
    ).all();
    return json({
      treasury: { code: 'platform_treasury', balance: round6(acc?.balance || 0) },
      supply: sup,
      recent: moves.results || [],
    });
  }

  if (path.endsWith('/treasury/ledger') && request.method === 'GET') {
    const limit = Math.min(num(url.searchParams.get('limit') || 100) || 100, 300);
    const rows = await env.DB.prepare(
      `SELECT t.tx_id, t.kind, t.note, t.actor_id, t.created_at, l.delta, l.balance_after, u.username AS actor
         FROM ledger_entries l JOIN transactions t ON t.tx_id=l.tx_id
         LEFT JOIN users u ON u.id=t.actor_id
        WHERE l.account='platform_treasury' ORDER BY l.id DESC LIMIT ?`
    ).bind(limit).all();
    return json({ entries: rows.results || [] });
  }

  if (path.endsWith('/treasury/transfer') && request.method === 'POST') {
    const { amount, toUserId, toAccount, reason } = await request.json() as any;
    const amt = round6(num(amount));
    if (!(amt > 0)) return json({ error: 'amount must be positive' }, 400);
    if (!reason || String(reason).trim().length < 3) return json({ error: 'A reason is required for every treasury transfer' }, 400);
    let entry: any;
    let label = '';
    if (toAccount) {
      if (!POOL_ACCOUNTS.includes(String(toAccount))) return json({ error: `toAccount must be one of ${POOL_ACCOUNTS.join(', ')}` }, 400);
      entry = { account: String(toAccount), delta: amt };
      label = `pool:${toAccount}`;
    } else {
      const target = Number(toUserId);
      if (!target) return json({ error: 'toUserId or toAccount is required' }, 400);
      const u = await env.DB.prepare('SELECT id, username, balance, role, is_superadmin FROM users WHERE id=?').bind(target).first() as any;
      if (!u) return json({ error: 'User not found' }, 404);
      if (!isSuperAdmin(u) && round6(num(u.balance) + amt) > MSC_MAX_WALLET) {
        return json({ error: `Wallet limit is ${MSC_MAX_WALLET} MSC for normal accounts` }, 400);
      }
      entry = { userId: target, delta: amt };
      label = `user:${u.username}`;
    }
    let txId = '';
    try {
      const r = await postTx(env, {
        kind: 'treasury_transfer', actorId: session.id, refType: 'treasury', refId: null,
        note: `treasury -> ${label}: ${String(reason).slice(0, 140)}`,
        entries: [{ account: 'platform_treasury', delta: -amt }, entry],
      });
      txId = r.txId;
    } catch (e: any) {
      return json({ error: String(e?.message || 'Transfer failed') }, 400);
    }
    const acc = await env.DB.prepare("SELECT balance FROM system_accounts WHERE code='platform_treasury'").first() as any;
    await auditAdmin(env, session, ip, 'ADMIN_TREASURY_TRANSFER',
      { amount: amt, to: label, reason: String(reason).slice(0, 200), txId, treasury_after: round6(acc?.balance || 0) }, 'critical');
    return json({ success: true, amount: amt, to: label, txId, treasury_balance: round6(acc?.balance || 0) });
  }

  // One-time genesis: mints the remaining part of the fixed 300,000,000 supply into the
  // accounts named in the allocation list. Refuses to run twice.
  if (path.endsWith('/treasury/genesis') && request.method === 'POST') {
    const body = await request.json() as any;
    const allocations = Array.isArray(body?.allocations) ? body.allocations : [];
    const done = await env.DB.prepare("SELECT tx_id, created_at FROM transactions WHERE kind='genesis' LIMIT 1").first() as any;
    if (done) return json({ error: 'Genesis already ran', tx_id: done.tx_id, at: done.created_at }, 409);
    const sup = await supply(env);
    const remaining = round6(SUPPLY_CAP - sup.minted);
    if (remaining <= 0) return json({ error: 'Supply is already fully minted' }, 409);
    if (!allocations.length) return json({ error: 'allocations required', expected_total: remaining, example: [{ account: 'platform_treasury', amount: 90000000 }, { account: 'rewards_pool', amount: 1000000 }] }, 400);
    const entries: any[] = [{ account: 'mint', delta: -remaining }];
    let sum = 0;
    for (const a of allocations) {
      const amt = round6(num(a?.amount));
      if (!(amt > 0)) return json({ error: 'every allocation needs a positive amount' }, 400);
      if (a?.account) {
        if (!GENESIS_TARGETS.includes(String(a.account))) return json({ error: `unknown account ${a.account}` }, 400);
        entries.push({ account: String(a.account), delta: amt });
      } else if (a?.userId) {
        const u = await env.DB.prepare('SELECT id FROM users WHERE id=?').bind(Number(a.userId)).first();
        if (!u) return json({ error: `user ${a.userId} not found` }, 404);
        entries.push({ userId: Number(a.userId), delta: amt });
      } else {
        return json({ error: 'each allocation needs account or userId' }, 400);
      }
      sum = round6(sum + amt);
    }
    if (Math.abs(round6(sum - remaining)) > 1e-6) {
      return json({ error: `allocations must add up to ${remaining}`, allocations_total: sum, expected_total: remaining }, 400);
    }
    let txId = '';
    try {
      const r = await postTx(env, {
        kind: 'genesis', actorId: session.id, refType: 'genesis', refId: null,
        note: `genesis mint: fixed supply ${SUPPLY_CAP} MSC, ${remaining} minted now`,
        entries,
      });
      txId = r.txId;
    } catch (e: any) {
      return json({ error: String(e?.message || 'Genesis failed') }, 400);
    }
    const after = await supply(env);
    await auditAdmin(env, session, ip, 'ADMIN_GENESIS', { txId, allocations, supply: after }, 'critical');
    return json({ success: true, txId, allocations, supply: after });
  }

  // ---------- full transaction log ----------
  if (path.endsWith('/transactions') && request.method === 'GET') {
    const kind = (url.searchParams.get('kind') || '').trim();
    const userId = num(url.searchParams.get('userId'));
    const from = (url.searchParams.get('from') || '').trim();
    const to = (url.searchParams.get('to') || '').trim();
    const limit = Math.min(num(url.searchParams.get('limit') || 100) || 100, 200);
    let where = ' WHERE 1=1';
    const binds: any[] = [];
    if (kind) { where += ' AND t.kind=?'; binds.push(kind); }
    if (userId) { where += ' AND EXISTS (SELECT 1 FROM ledger_entries l2 WHERE l2.tx_id=t.tx_id AND l2.user_id=?)'; binds.push(userId); }
    if (from) { where += ' AND t.created_at >= ?'; binds.push(from); }
    if (to) { where += ' AND t.created_at <= ?'; binds.push(to); }
    const txs = await env.DB.prepare(
      `SELECT t.tx_id, t.kind, t.actor_id, t.ref_type, t.ref_id, t.note, t.created_at, u.username AS actor
         FROM transactions t LEFT JOIN users u ON u.id=t.actor_id${where}
        ORDER BY t.id DESC LIMIT ?`
    ).bind(...binds, limit).all();
    const rows = (txs.results || []) as any[];
    let entries: any[] = [];
    if (rows.length) {
      const marks = rows.map(() => '?').join(',');
      const e = await env.DB.prepare(
        `SELECT l.tx_id, l.account, l.user_id, l.delta, l.balance_after, u.username
           FROM ledger_entries l LEFT JOIN users u ON u.id=l.user_id
          WHERE l.tx_id IN (${marks}) ORDER BY l.id ASC`
      ).bind(...rows.map((r) => r.tx_id)).all();
      entries = (e.results || []) as any[];
    }
    const byTx: Record<string, any[]> = {};
    for (const en of entries) (byTx[en.tx_id] = byTx[en.tx_id] || []).push(en);
    const kinds = await env.DB.prepare('SELECT kind, COUNT(*) AS c FROM transactions GROUP BY kind ORDER BY c DESC').all();
    return json({
      transactions: rows.map((r) => ({ ...r, entries: byTx[r.tx_id] || [] })),
      kinds: kinds.results || [],
    });
  }

  // ---------- market ----------
  if (path.endsWith('/offers') && request.method === 'GET') {
    const status = (url.searchParams.get('status') || '').trim();
    const limit = Math.min(num(url.searchParams.get('limit') || 50) || 50, 200);
    let where = ' WHERE 1=1';
    const binds: any[] = [];
    if (status) { where += ' AND o.status=?'; binds.push(status); }
    const rows = await env.DB.prepare(
      `SELECT o.*, u.username FROM p2p_offers o LEFT JOIN users u ON u.id=o.user_id${where} ORDER BY o.id DESC LIMIT ?`
    ).bind(...binds, limit).all();
    return json({ offers: rows.results || [] });
  }

  if (path.endsWith('/offers/cancel') && request.method === 'POST') {
    const { offerId, reason } = await request.json() as any;
    const id = Number(offerId);
    if (!id) return json({ error: 'offerId required' }, 400);
    const offer = await env.DB.prepare('SELECT * FROM p2p_offers WHERE id=?').bind(id).first() as any;
    if (!offer) return json({ error: 'Offer not found' }, 404);
    if (offer.status !== 'active') return json({ error: `Offer is already ${offer.status}` }, 400);
    const refund = round6(offer.held_amount || 0);
    const done = await env.DB.prepare("UPDATE p2p_offers SET status='cancelled', remaining=0, held_amount=0 WHERE id=? AND status='active'").bind(id).run();
    if (!(done as any).meta.changes) return json({ error: 'Offer already closed' }, 400);
    let txId: string | null = null;
    if (refund > 0) {
      const r = await postTx(env, {
        kind: 'admin_offer_cancel', actorId: session.id, refType: 'p2p_offer', refId: id,
        note: `admin cancelled offer ${id}: ${String(reason || 'no reason').slice(0, 120)}`,
        entries: [{ account: 'escrow', delta: -refund }, { userId: offer.user_id, delta: refund }],
      });
      txId = r.txId;
    }
    await auditAdmin(env, session, ip, 'ADMIN_OFFER_CANCEL', { offerId: id, refund, reason: reason || null, txId }, 'warning');
    return json({ success: true, offerId: id, refunded: refund, txId });
  }

  if (path.endsWith('/orders') && request.method === 'GET') {
    const status = (url.searchParams.get('status') || '').trim();
    const limit = Math.min(num(url.searchParams.get('limit') || 50) || 50, 200);
    let where = ' WHERE 1=1';
    const binds: any[] = [];
    if (status) { where += ' AND o.status=?'; binds.push(status); }
    const rows = await env.DB.prepare(
      `SELECT o.*, ub.username AS buyer, us.username AS seller
         FROM p2p_orders o LEFT JOIN users ub ON ub.id=o.buyer_id LEFT JOIN users us ON us.id=o.seller_id${where}
        ORDER BY o.id DESC LIMIT ?`
    ).bind(...binds, limit).all();
    return json({ orders: rows.results || [] });
  }

  if (path.endsWith('/orders/resolve') && request.method === 'POST') {
    const { orderId, action, reason } = await request.json() as any;
    const id = Number(orderId);
    const act = String(action || '');
    if (!id) return json({ error: 'orderId required' }, 400);
    if (!['complete', 'cancel', 'refund'].includes(act)) return json({ error: "action must be 'complete', 'cancel' or 'refund'" }, 400);
    const order = await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(id).first() as any;
    if (!order) return json({ error: 'Order not found' }, 404);
    if (['completed', 'cancelled'].includes(order.status)) return json({ error: `Order is already ${order.status}` }, 400);
    const escrow = round6(order.escrow_amount || 0);
    const entries: any[] = [];
    let to: number | null = null;
    if (escrow > 0) {
      to = act === 'complete' ? order.buyer_id : order.seller_id;
      entries.push({ account: 'escrow', delta: -escrow }, { userId: to, delta: escrow });
    }
    const next = act === 'complete' ? 'completed' : 'cancelled';
    const done = await env.DB.prepare('UPDATE p2p_orders SET status=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status NOT IN (\'completed\',\'cancelled\')')
      .bind(next, id).run();
    if (!(done as any).meta.changes) return json({ error: 'Order already moved' }, 400);
    if (act !== 'complete') {
      await env.DB.prepare("UPDATE p2p_offers SET remaining = remaining + ?, status = CASE WHEN status='completed' THEN 'active' ELSE status END WHERE id=?")
        .bind(order.amount, order.offer_id).run();
    }
    let txId: string | null = null;
    if (entries.length) {
      const r = await postTx(env, {
        kind: act === 'complete' ? 'admin_order_complete' : 'admin_order_refund',
        actorId: session.id, refType: 'p2p_order', refId: id,
        note: `admin ${act} order ${id}: ${String(reason || 'no reason').slice(0, 120)}`,
        entries,
      });
      txId = r.txId;
    }
    // A disputed order resolved by hand closes its dispute too.
    await env.DB.prepare("UPDATE disputes SET status='resolved', resolution=?, resolved_by=?, resolved_at=CURRENT_TIMESTAMP WHERE order_id=? AND status='open'")
      .bind(act === 'complete' ? 'buyer' : 'seller', session.id, id).run();
    await auditAdmin(env, session, ip, 'ADMIN_ORDER_RESOLVE', { orderId: id, action: act, paid_to: to, amount: escrow, reason: reason || null, txId }, 'critical');
    return json({ success: true, orderId: id, status: next, paid_to: to, amount: escrow, txId });
  }

  // ---------- disputes ----------
  if (path.endsWith('/disputes/list')) {
    const rows = await env.DB.prepare(
      `SELECT d.*, o.amount, o.total, o.escrow_amount, o.status AS order_status, o.buyer_id, o.seller_id,
              ub.username AS buyer, us.username AS seller,
              (SELECT COUNT(*) FROM dispute_votes v WHERE v.dispute_id=d.id) AS votes
         FROM disputes d JOIN p2p_orders o ON o.id=d.order_id
         LEFT JOIN users ub ON ub.id=o.buyer_id LEFT JOIN users us ON us.id=o.seller_id
        ORDER BY d.id DESC LIMIT 100`
    ).all();
    return json({ disputes: rows.results || [] });
  }

  if (path.endsWith('/disputes/resolve') && request.method === 'POST') {
    const { disputeId, outcome, buyerAmount, reason } = await request.json() as any;
    const id = Number(disputeId);
    if (!id) return json({ error: 'disputeId required' }, 400);
    if (!['buyer', 'seller', 'split'].includes(outcome)) return json({ error: "outcome must be 'buyer', 'seller' or 'split'" }, 400);
    const d = await env.DB.prepare('SELECT * FROM disputes WHERE id=?').bind(id).first() as any;
    if (!d) return json({ error: 'Dispute not found' }, 404);
    if (d.status !== 'open') return json({ error: `Dispute already ${d.status}` }, 400);
    const order = await env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(d.order_id).first() as any;
    if (!order) return json({ error: 'Order not found' }, 404);
    const escrow = round6(order.escrow_amount || 0);
    let toBuyer = escrow;
    if (outcome === 'seller') toBuyer = 0;
    if (outcome === 'split') {
      toBuyer = round6(num(buyerAmount));
      if (toBuyer < 0 || toBuyer > escrow) return json({ error: `buyerAmount must be between 0 and ${escrow}` }, 400);
    }
    const toSeller = round6(escrow - toBuyer);
    const resolution = outcome === 'split' ? `split ${toBuyer}/${toSeller}` : outcome;
    const done = await env.DB.prepare("UPDATE disputes SET status='resolved', resolution=?, resolved_by=?, resolved_at=CURRENT_TIMESTAMP WHERE id=? AND status='open'")
      .bind(resolution, session.id, id).run();
    if (!(done as any).meta.changes) return json({ error: 'Dispute already resolved' }, 400);

    const entries: any[] = [];
    if (escrow > 0) {
      entries.push({ account: 'escrow', delta: -escrow });
      if (toBuyer > 0) entries.push({ userId: order.buyer_id, delta: toBuyer });
      if (toSeller > 0) entries.push({ userId: order.seller_id, delta: toSeller });
    }
    let txId: string | null = null;
    if (entries.length) {
      const r = await postTx(env, {
        kind: 'dispute_resolution', actorId: session.id, refType: 'dispute', refId: id,
        note: `resolved for ${resolution}: ${String(reason || 'admin ruling').slice(0, 120)}`,
        entries,
      });
      txId = r.txId;
    }
    await env.DB.prepare("UPDATE p2p_orders SET status='completed', updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(order.id).run();
    await auditAdmin(env, session, ip, 'ADMIN_DISPUTE_RESOLVE',
      { disputeId: id, outcome, buyer: toBuyer, seller: toSeller, reason: reason || null, txId }, 'critical');
    return json({ success: true, outcome, buyer_amount: toBuyer, seller_amount: toSeller, txId });
  }

  // ---------- KYC review ----------
  if (path.endsWith('/kyc/pending') && request.method === 'GET') {
    const pending = await env.DB.prepare(
      'SELECT k.user_id, k.status, k.attempt_count, k.document_front, k.document_back, k.video_url, u.username, u.email FROM kyc_level2 k JOIN users u ON u.id=k.user_id WHERE k.status=? ORDER BY k.updated_at ASC LIMIT 50'
    ).bind('pending').all();
    return json({ pending: pending.results || [] });
  }

  if (path.endsWith('/kyc/approve') && request.method === 'POST') {
    const { userId, approve, note } = await request.json() as any;
    const target = Number(userId);
    if (!target) return json({ error: 'userId required' }, 400);
    const status = approve ? 'approved' : 'rejected';
    const r = await env.DB.batch([
      env.DB.prepare("UPDATE kyc_level2 SET status=?, reviewed_at=CURRENT_TIMESTAMP, witness_id=? WHERE user_id=?").bind(status, session.id, target),
      env.DB.prepare('UPDATE users SET kyc_level=? WHERE id=?').bind(approve ? 2 : 1, target),
    ]);
    if (!((r[0] as any).meta.changes)) return json({ error: 'No KYC submission for that user' }, 404);
    await auditAdmin(env, session, ip, 'ADMIN_KYC_REVIEW', { target, status, note: note || null }, 'warning');
    return json({ success: true, status });
  }

  // Founding grant for a chosen witness, paid out of witnesses_pool. Used to
  // bootstrap the first witnesses, who need a 30 MSC hold before they can serve.
  if (path.endsWith('/witness/grant') && request.method === 'POST') {
    const { userId, amount, reason } = await request.json() as any;
    const target = Number(userId);
    const amt = round6(num(amount));
    if (!target) return json({ error: 'userId required' }, 400);
    if (!(amt > 0)) return json({ error: 'amount must be positive' }, 400);
    if (!reason || String(reason).trim().length < 3) return json({ error: 'A reason is required for every grant' }, 400);
    const u = await env.DB.prepare('SELECT id, username, balance, role, is_superadmin FROM users WHERE id=?').bind(target).first() as any;
    if (!u) return json({ error: 'User not found' }, 404);
    if (!isSuperAdmin(u) && round6(num(u.balance) + amt) > MSC_MAX_WALLET) return json({ error: `Wallet limit is ${MSC_MAX_WALLET} MSC for normal accounts` }, 400);
    let txId = '';
    try {
      const r = await postTx(env, {
        kind: 'witness_grant', actorId: session.id, refType: 'user', refId: target,
        note: `founding witness grant: ${String(reason).slice(0, 140)}`,
        entries: [{ account: 'witnesses_pool', delta: -amt }, { userId: target, delta: amt }],
      });
      txId = r.txId;
    } catch (e: any) {
      return json({ error: String(e?.message || 'Grant failed') }, 400);
    }
    await auditAdmin(env, session, ip, 'ADMIN_WITNESS_GRANT', { target, username: u.username, amount: amt, reason: String(reason).slice(0, 200), txId }, 'critical');
    const pool = await env.DB.prepare("SELECT balance FROM system_accounts WHERE code='witnesses_pool'").first() as any;
    return json({ success: true, userId: target, granted: amt, witnesses_pool: round6(num(pool?.balance)), txId });
  }

  // One-time, idempotent: encrypt every plaintext phone and fill its blind index.
  if (path.endsWith('/kyc/encrypt-phones') && request.method === 'POST') {
    // The column and its unique index are part of this step, so an existing
    // database only needs the one call.
    try {
      const has = (await env.DB.prepare("SELECT COUNT(*) AS c FROM pragma_table_info('kyc_level1') WHERE name='phone_hmac'").first()) as any;
      if (!num(has?.c)) await env.DB.prepare('ALTER TABLE kyc_level1 ADD COLUMN phone_hmac TEXT').run();
      await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_kyc_phone_hmac ON kyc_level1(phone_hmac) WHERE phone_hmac IS NOT NULL').run();
    } catch (e) { console.error('phone_hmac column', e); }
    const rows = ((await env.DB.prepare('SELECT id, user_id, phone, phone_hmac FROM kyc_level1').all()) as any).results || [];
    let encrypted = 0, skipped = 0, failed = 0;
    for (const r of rows) {
      if (isEncrypted(r.phone) && r.phone_hmac) { skipped++; continue; }
      try {
        const plain = String(r.phone || '');
        const enc = isEncrypted(plain) ? plain : await encryptString(plain, env);
        const hmac = r.phone_hmac || (await blindIndex(plain, env));
        await env.DB.prepare('UPDATE kyc_level1 SET phone=?, phone_hmac=? WHERE id=?').bind(enc, hmac, r.id).run();
        encrypted++;
      } catch (e) {
        console.error('encrypt phone', r.id, e);
        failed++;
      }
    }
    await auditAdmin(env, session, ip, 'ADMIN_ENCRYPT_PHONES', { total: rows.length, encrypted, skipped, failed }, 'critical');
    return json({ success: true, total: rows.length, encrypted, skipped, failed });
  }

  if (path.endsWith('/kyc-attestations') && request.method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT a.id, a.user_id, a.verdict, a.agrees, a.reward, a.created_at, u.username AS witness, s.username AS subject
         FROM kyc_attestations a LEFT JOIN users u ON u.id=a.witness_id LEFT JOIN users s ON s.id=a.user_id
        ORDER BY a.id DESC LIMIT 100`
    ).all();
    return json({ attestations: rows.results || [] });
  }

  if (path.endsWith('/auto-actions') && request.method === 'GET') {
    const rows = await env.DB.prepare(
      'SELECT a.*, u.username FROM auto_actions a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 100'
    ).all();
    return json({ actions: rows.results || [] });
  }

  if (path.endsWith('/auto-actions/release') && request.method === 'POST') {
    const { id, reason } = await request.json() as any;
    const row = await env.DB.prepare('SELECT * FROM auto_actions WHERE id=?').bind(Number(id)).first() as any;
    if (!row) return json({ error: 'Action not found' }, 404);
    await env.DB.prepare('UPDATE auto_actions SET active=0, released_at=CURRENT_TIMESTAMP, released_by=? WHERE id=?').bind(session.id, Number(id)).run();
    if (row.kind === 'ip_reward_hold' && row.user_id) {
      await env.DB.prepare('UPDATE users SET signup_reward_held=0 WHERE id=?').bind(row.user_id).run();
    }
    await auditAdmin(env, session, ip, 'ADMIN_RELEASE_AUTO_ACTION', { actionId: Number(id), kind: row.kind, userId: row.user_id, reason: reason || null }, 'warning');
    return json({ success: true });
  }

  // ---------- witness operations ----------
  if (path.endsWith('/transfers') && request.method === 'GET') {
    const status = (url.searchParams.get('status') || '').trim();
    const limit = Math.min(num(url.searchParams.get('limit') || 50) || 50, 200);
    let where = ' WHERE 1=1';
    const binds: any[] = [];
    if (status) { where += ' AND t.status=?'; binds.push(status); }
    const rows = await env.DB.prepare(
      `SELECT t.*, uf.username AS from_name, ut.username AS to_name,
              (SELECT COUNT(*) FROM attestations a WHERE a.transfer_id=t.id) AS witnesses,
              (SELECT COALESCE(SUM(a.reward),0) FROM attestations a WHERE a.transfer_id=t.id) AS rewards_paid
         FROM transfers t LEFT JOIN users uf ON uf.id=t.from_id LEFT JOIN users ut ON ut.id=t.to_id${where}
        ORDER BY t.id DESC LIMIT ?`
    ).bind(...binds, limit).all();
    return json({ transfers: rows.results || [] });
  }

  if (path.endsWith('/attestations') && request.method === 'GET') {
    const limit = Math.min(num(url.searchParams.get('limit') || 50) || 50, 200);
    const rows = await env.DB.prepare(
      `SELECT a.id, a.transfer_id, a.verdict, a.agrees, a.reward, a.created_at,
              u.username AS witness, t.ref, t.amount, t.status AS transfer_status
         FROM attestations a LEFT JOIN users u ON u.id=a.witness_id
         LEFT JOIN transfers t ON t.id=a.transfer_id
        ORDER BY a.id DESC LIMIT ?`
    ).bind(limit).all();
    return json({ attestations: rows.results || [] });
  }

  if (path.endsWith('/witness-penalties') && request.method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT p.*, u.username AS witness FROM witness_penalties p LEFT JOIN users u ON u.id=p.witness_id ORDER BY p.id DESC LIMIT 100`
    ).all();
    const holds = await env.DB.prepare(
      `SELECT h.user_id, h.amount, h.strikes, h.frozen_until, u.username, w.is_active
         FROM witness_holds h LEFT JOIN users u ON u.id=h.user_id LEFT JOIN witnesses w ON w.user_id=h.user_id
        ORDER BY h.amount DESC LIMIT 100`
    ).all();
    return json({ penalties: rows.results || [], holds: holds.results || [] });
  }

  // ---------- dev pool: funded from the treasury, never minted ----------
  if (path.endsWith('/dev-pool') && request.method === 'GET') {
    const acc = await env.DB.prepare("SELECT balance FROM system_accounts WHERE code='dev_pool'").first() as any;
    const pool = await env.DB.prepare('SELECT * FROM dev_pool WHERE id=1').first() as any;
    return json({ pool: { balance: round6(acc?.balance || 0), total_withdrawn: round6(pool?.total_withdrawn || 0), last_withdraw_at: pool?.last_withdraw_at || null } });
  }

  if (path.endsWith('/dev-pool/fund') && request.method === 'POST') {
    const { amount, reason } = await request.json() as any;
    const amt = round6(num(amount));
    if (!(amt > 0)) return json({ error: 'amount must be positive' }, 400);
    let txId = '';
    try {
      const r = await postTx(env, {
        kind: 'dev_pool_fund', actorId: session.id, note: `dev pool funded from treasury: ${String(reason || 'no reason').slice(0, 120)}`,
        entries: [{ account: 'platform_treasury', delta: -amt }, { account: 'dev_pool', delta: amt }],
      });
      txId = r.txId;
    } catch (e: any) {
      return json({ error: String(e?.message || 'Funding failed') }, 400);
    }
    await auditAdmin(env, session, ip, 'ADMIN_DEV_POOL_FUND', { amount: amt, txId, reason: reason || null }, 'warning');
    return json({ success: true, funded: amt, txId });
  }

  if (path.endsWith('/dev-pool/withdraw') && request.method === 'POST') {
    const { amount, toUserId, requireConfirm, reason } = await request.json() as any;
    const target = Number(toUserId);
    if (!target) return json({ error: 'toUserId is required: pool money goes to a named account' }, 400);
    const u = await env.DB.prepare('SELECT id, username, balance, role, is_superadmin FROM users WHERE id=?').bind(target).first() as any;
    if (!u) return json({ error: 'User not found' }, 404);
    const acc = await env.DB.prepare("SELECT balance FROM system_accounts WHERE code='dev_pool'").first() as any;
    const bal = round6(acc?.balance || 0);
    if (bal <= 0) return json({ error: 'Pool empty' }, 400);
    const want = amount ? Math.min(round6(num(amount)), bal) : bal;
    if (!(want > 0)) return json({ error: 'amount must be positive' }, 400);
    if (want > 1000 && !requireConfirm) return json({ error: 'Large withdrawal requires confirmation', confirm_required: true, balance: bal }, 400);
    if (!isSuperAdmin(u) && round6(num(u.balance) + want) > MSC_MAX_WALLET) return json({ error: `Wallet limit is ${MSC_MAX_WALLET} MSC for normal accounts` }, 400);
    let txId = '';
    try {
      const r = await postTx(env, {
        kind: 'dev_pool_withdraw', actorId: session.id, refType: 'user', refId: target,
        note: `dev pool -> user ${u.username}: ${String(reason || 'no reason').slice(0, 120)}`,
        entries: [{ account: 'dev_pool', delta: -want }, { userId: target, delta: want }],
      });
      txId = r.txId;
    } catch (e: any) {
      return json({ error: String(e?.message || 'Withdrawal failed') }, 400);
    }
    await env.DB.prepare('UPDATE dev_pool SET total_withdrawn=total_withdrawn+?, last_withdraw_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=1').bind(want).run();
    await auditAdmin(env, session, ip, 'ADMIN_DEV_POOL_WITHDRAW', { amount: want, to: u.username, remaining: round6(bal - want), txId }, 'critical');
    return json({ success: true, withdrawn: want, to: u.username, remaining: round6(bal - want), txId });
  }

  // ---------- logs ----------
  if (path.endsWith('/errors')) {
    const limit = num(url.searchParams.get('limit') || 50) || 50;
    return json(await listErrors(env, limit));
  }

  if (path.endsWith('/audit-logs')) {
    const limit = Math.min(num(url.searchParams.get('limit') || 100) || 100, 300);
    const action = (url.searchParams.get('action') || '').trim();
    const userId = num(url.searchParams.get('userId'));
    const from = (url.searchParams.get('from') || '').trim();
    const to = (url.searchParams.get('to') || '').trim();
    let where = ' WHERE 1=1';
    const binds: any[] = [];
    if (action) { where += ' AND a.action LIKE ?'; binds.push(`%${action}%`); }
    if (userId) { where += ' AND a.user_id=?'; binds.push(userId); }
    if (from) { where += ' AND a.created_at >= ?'; binds.push(from); }
    if (to) { where += ' AND a.created_at <= ?'; binds.push(to); }
    const logs = await env.DB.prepare(
      `SELECT a.id, a.user_id, a.action, a.ip, a.details, a.severity, a.created_at, u.username
         FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id${where} ORDER BY a.id DESC LIMIT ?`
    ).bind(...binds, limit).all();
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
    ]);
    await auditAdmin(env, session, ip, 'ADMIN_ACTIVATE_AD', { name }, 'warning');
    return json({ success: true, active: name });
  }

  return json({ error: 'Admin route not found' }, 404);
}
