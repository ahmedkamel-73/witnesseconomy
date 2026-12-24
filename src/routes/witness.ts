// Witness model: every operation is held at once, and settles only when three
// witnesses attest it. Money never leaves the ledger: a pending operation sits
// in escrow, which the supply audit already counts.
import { verifySession, isSuperAdmin } from '../middleware/security';
import { postTx, round6 } from '../utils/ledger';
import { decryptString } from '../utils/secrets';
import { notifyWitnesses } from './push';

const WITNESSES_NEEDED = 3;
const WITNESS_REWARD = 0.01;
const GAS_FEE = 0.001;
const MIN_HOLD = 30;
const DAILY_LIMIT = 5;
const TTL_HOURS = 24;
const FREEZE_DAYS = 30;
const MSC_MAX_WALLET = 300000;
const MIN_TRANSFER = 30;
const COOLDOWN_DAYS = 10;

function json(body: any, status = 200) {
  return Response.json(body, { status });
}
function num(v: any): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

let schemaReady = false;
export async function ensureWitnessSchema(env: any) {
  if (schemaReady) return;
  const stmts = [
    "CREATE TABLE IF NOT EXISTS transfers (id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL, amount REAL NOT NULL, gas_fee REAL NOT NULL DEFAULT 0.001, note TEXT, status TEXT NOT NULL DEFAULT 'pending', valid_votes INTEGER NOT NULL DEFAULT 0, invalid_votes INTEGER NOT NULL DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, expires_at DATETIME NOT NULL, decided_at DATETIME)",
    "CREATE INDEX IF NOT EXISTS idx_transfers_status ON transfers(status, expires_at)",
    "CREATE TABLE IF NOT EXISTS attestations (id INTEGER PRIMARY KEY AUTOINCREMENT, transfer_id INTEGER NOT NULL, witness_id INTEGER NOT NULL, verdict TEXT NOT NULL, counted INTEGER NOT NULL DEFAULT 1, agrees INTEGER, reward REAL NOT NULL DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(transfer_id, witness_id))",
    "CREATE INDEX IF NOT EXISTS idx_attestations_transfer ON attestations(transfer_id)",
    "CREATE TABLE IF NOT EXISTS witness_daily (id INTEGER PRIMARY KEY AUTOINCREMENT, witness_id INTEGER NOT NULL, day TEXT NOT NULL, attestations INTEGER NOT NULL DEFAULT 0, UNIQUE(witness_id, day))",
    "CREATE TABLE IF NOT EXISTS witness_holds (user_id INTEGER PRIMARY KEY, amount REAL NOT NULL DEFAULT 0, strikes INTEGER NOT NULL DEFAULT 0, frozen_until DATETIME, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)",
    "CREATE TABLE IF NOT EXISTS witness_penalties (id INTEGER PRIMARY KEY AUTOINCREMENT, witness_id INTEGER NOT NULL, transfer_id INTEGER, strike INTEGER NOT NULL, amount REAL NOT NULL, reason TEXT, tx_id TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)",
    "INSERT OR IGNORE INTO system_accounts (code, balance) VALUES ('witness_hold', 0)",
    "CREATE TABLE IF NOT EXISTS kyc_attestations (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, witness_id INTEGER NOT NULL, verdict TEXT NOT NULL, agrees INTEGER, reward REAL NOT NULL DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, witness_id))",
    "CREATE TABLE IF NOT EXISTS device_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, user_id INTEGER NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(device_id, user_id))",
    "CREATE INDEX IF NOT EXISTS idx_device_accounts ON device_accounts(device_id)",
    "CREATE TABLE IF NOT EXISTS auto_actions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, kind TEXT NOT NULL, reason TEXT, active INTEGER NOT NULL DEFAULT 1, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, released_at DATETIME, released_by INTEGER)",
  ];
  // additive columns the witness economy needs on users
  for (const [col, ddl] of [
    ['signup_reward_paid', 'ALTER TABLE users ADD COLUMN signup_reward_paid REAL NOT NULL DEFAULT 0'],
    ['signup_reward_held', 'ALTER TABLE users ADD COLUMN signup_reward_held INTEGER NOT NULL DEFAULT 0'],
    ['device_id', 'ALTER TABLE users ADD COLUMN device_id TEXT'],
  ] as [string, string][]) {
    try {
      const has = (await env.DB.prepare("SELECT COUNT(*) AS c FROM pragma_table_info('users') WHERE name=?").bind(col).first()) as any;
      if (!num(has?.c)) await env.DB.prepare(ddl).run();
    } catch (e) { console.error('witness column', col, e); }
  }
  for (const s of stmts) {
    try { await env.DB.prepare(s).run(); } catch (e) { console.error('witness schema', s.slice(0, 40), e); }
  }
  schemaReady = true;
}

async function witnessInfo(env: any, userId: number) {
  const w = (await env.DB.prepare('SELECT is_active FROM witnesses WHERE user_id=?').bind(userId).first()) as any;
  const h = (await env.DB.prepare('SELECT amount, strikes, frozen_until FROM witness_holds WHERE user_id=?').bind(userId).first()) as any;
  const k = (await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM kyc_level1 WHERE user_id=? AND verified=1) AS v1, (SELECT kyc_level FROM users WHERE id=?) AS lvl"
  ).bind(userId, userId).first()) as any;
  const t = (await env.DB.prepare("SELECT COALESCE((SELECT attestations FROM witness_daily WHERE witness_id=? AND day=date('now','+2 hours')),0) AS n").bind(userId).first()) as any;
  const rep = (await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM attestations WHERE witness_id=? AND agrees IS NOT NULL)
          + (SELECT COUNT(*) FROM kyc_attestations WHERE witness_id=? AND agrees IS NOT NULL) AS total,
            (SELECT COUNT(*) FROM attestations WHERE witness_id=? AND agrees=1)
          + (SELECT COUNT(*) FROM kyc_attestations WHERE witness_id=? AND agrees=1) AS good`
  ).bind(userId, userId, userId, userId).first()) as any;
  const frozen = !!(h?.frozen_until && new Date(h.frozen_until) > new Date());
  const info = {
    is_witness: !!(w && w.is_active),
    verified: !!(k && (num(k.v1) > 0 || num(k.lvl) >= 1)),
    hold: round6(num(h?.amount)),
    frozen,
    frozen_until: h?.frozen_until || null,
    strikes: num(h?.strikes),
    today: num(t?.n),
    daily_limit: DAILY_LIMIT,
    min_hold: MIN_HOLD,
    reputation: num(rep?.total) ? Math.round((num(rep.good) / num(rep.total)) * 100) : null,
    attestations_total: num(rep?.total),
    attestations_correct: num(rep?.good),
  };
  return { ...info, eligible: info.is_witness && info.verified && !info.frozen && info.hold >= MIN_HOLD && info.today < DAILY_LIMIT };
}

// One penalty step for a witness whose attestation contradicted a majority that
// was right: lose the reward plus a slice of the hold.
async function penalize(env: any, witnessId: number, transferId: number, strike: number, reason: string) {
  const h = (await env.DB.prepare('SELECT amount, strikes FROM witness_holds WHERE user_id=?').bind(witnessId).first()) as any;
  const hold = round6(num(h?.amount));
  const current = num(h?.strikes);
  let amount = 0;
  if (strike === 1) amount = round6(Math.min(1, hold));
  else if (strike === 2) amount = round6(Math.min(round6(hold * 0.1), hold));
  else amount = round6(hold);
  let txId: string | null = null;
  if (amount > 0) {
    try {
      const r = await postTx(env, {
        kind: 'witness_penalty', actorId: witnessId, refType: 'witness', refId: witnessId,
        note: `strike ${strike} on transfer ${transferId}: ${reason}`,
        entries: [{ account: 'witness_hold', delta: -amount }, { account: 'witnesses_pool', delta: amount }],
      });
      txId = r.txId;
      await env.DB.prepare('UPDATE witness_holds SET amount = amount - ?, strikes = strikes + 1, updated_at=CURRENT_TIMESTAMP WHERE user_id=?').bind(amount, witnessId).run();
    } catch (e) {
      console.error('penalty transfer failed', e);
    }
  } else {
    await env.DB.prepare('UPDATE witness_holds SET strikes = strikes + 1, updated_at=CURRENT_TIMESTAMP WHERE user_id=?').bind(witnessId).run();
  }
  if (strike >= 3) {
    await env.DB.batch([
      env.DB.prepare('UPDATE witnesses SET is_active=0 WHERE user_id=?').bind(witnessId),
      env.DB.prepare("UPDATE witness_holds SET frozen_until=datetime('now','+" + FREEZE_DAYS + " days') WHERE user_id=?").bind(witnessId),
    ]);
  }
  await env.DB.prepare('INSERT INTO witness_penalties (witness_id, transfer_id, strike, amount, reason, tx_id) VALUES (?,?,?,?,?,?)')
    .bind(witnessId, transferId, strike, amount, reason, txId).run();
  await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details,severity) VALUES (?,?,?,?)')
    .bind(witnessId, 'WITNESS_PENALTY', JSON.stringify({ transferId, strike, amount, reason, txId, strikesBefore: current }), 'critical').run();
  return { amount, txId };
}

// Settles a transfer once three attestations are in.
async function decide(env: any, transfer: any) {
  const rows = ((await env.DB.prepare('SELECT * FROM attestations WHERE transfer_id=? AND counted=1').bind(transfer.id).all()) as any).results || [];
  const valid = rows.filter((r: any) => r.verdict === 'valid').length;
  const invalid = rows.length - valid;
  const majority = valid >= 2 ? 'valid' : 'invalid';
  const amount = round6(transfer.amount);
  const status = majority === 'valid' ? 'attested' : 'reversed';
  const claimed = await env.DB.prepare("UPDATE transfers SET status=?, valid_votes=?, invalid_votes=?, decided_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'")
    .bind(status, valid, invalid, transfer.id).run();
  if (!(claimed as any).meta.changes) return { status: 'raced' };

  if (majority === 'valid') {
    await postTx(env, {
      kind: 'transfer_attested', actorId: transfer.from_id, refType: 'transfer', refId: transfer.id,
      note: `operation ${transfer.ref}: three witnesses attested, released to the recipient`,
      entries: [{ account: 'escrow', delta: -amount }, { userId: transfer.to_id, delta: amount }],
    });
  } else {
    await postTx(env, {
      kind: 'transfer_reversed', actorId: transfer.from_id, refType: 'transfer', refId: transfer.id,
      note: `operation ${transfer.ref}: two witnesses rejected it, returned to the payer`,
      entries: [{ account: 'escrow', delta: -amount }, { userId: transfer.from_id, delta: amount }],
    });
  }

  const rewards: any[] = [];
  const penalties: any[] = [];
  for (const a of rows) {
    const agrees = a.verdict === majority;
    if (agrees) {
      const pool = (await env.DB.prepare("SELECT balance FROM system_accounts WHERE code='witnesses_pool'").first()) as any;
      let paid = 0;
      if (round6(num(pool?.balance)) >= WITNESS_REWARD) {
        try {
          await postTx(env, {
            kind: 'witness_reward', actorId: a.witness_id, refType: 'transfer', refId: transfer.id,
            note: `witness reward for operation ${transfer.ref}`,
            entries: [{ account: 'witnesses_pool', delta: -WITNESS_REWARD }, { userId: a.witness_id, delta: WITNESS_REWARD }],
          });
          paid = WITNESS_REWARD;
        } catch (e) { console.error('witness reward failed', e); }
      }
      await env.DB.prepare('UPDATE attestations SET agrees=1, reward=? WHERE id=?').bind(paid, a.id).run();
      rewards.push({ witness: a.witness_id, paid });
    } else {
      const wh = (await env.DB.prepare('SELECT strikes FROM witness_holds WHERE user_id=?').bind(a.witness_id).first()) as any;
      const p = await penalize(env, a.witness_id, transfer.id, num(wh?.strikes) + 1, `wrong attestation on ${transfer.ref}`);
      await env.DB.prepare('UPDATE attestations SET agrees=0 WHERE id=?').bind(a.id).run();
      penalties.push({ witness: a.witness_id, ...p });
    }
  }
  await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details,severity) VALUES (?,?,?,?)')
    .bind(transfer.from_id, 'TRANSFER_DECIDED', JSON.stringify({ transferId: transfer.id, ref: transfer.ref, status, valid, invalid, rewards, penalties }), 'warning').run();
  return { status, valid, invalid, rewards, penalties };
}

// The signup reward is 10 MSC but it is paid in 2 MSC steps, each one on a real
// action (a witnessed operation or an attestation), never as a lump sum.
export async function paySignupInstallment(env: any, userId: number, reason: string) {
  try {
    const u = (await env.DB.prepare('SELECT COALESCE(signup_reward_paid,0) AS paid, COALESCE(signup_reward_held,0) AS held FROM users WHERE id=?').bind(userId).first()) as any;
    if (num(u?.held)) return { skipped: 'held' };
    const paid = round6(num(u?.paid));
    if (paid >= 10) return { skipped: 'complete' };
    const amount = Math.min(2, round6(10 - paid));
    const pool = (await env.DB.prepare("SELECT balance FROM system_accounts WHERE code='rewards_pool'").first()) as any;
    if (round6(num(pool?.balance)) < amount) return { skipped: 'pool' };
    await postTx(env, {
      kind: 'signup_installment', actorId: userId, refType: 'user', refId: userId,
      note: `signup reward installment ${amount} (${reason})`,
      entries: [{ account: 'rewards_pool', delta: -amount }, { userId, delta: amount }],
    });
    await env.DB.prepare('UPDATE users SET signup_reward_paid = COALESCE(signup_reward_paid,0) + ? WHERE id=?').bind(amount, userId).run();
    return { paid: amount, total: round6(paid + amount) };
  } catch (e) {
    console.error('signup installment', e);
    return { skipped: 'error' };
  }
}

async function decideKyc(env: any, userId: number) {
  const rows = ((await env.DB.prepare('SELECT * FROM kyc_attestations WHERE user_id=?').bind(userId).all()) as any).results || [];
  const valid = rows.filter((r: any) => r.verdict === 'valid').length;
  const invalid = rows.length - valid;
  const majority = valid >= 2 ? 'valid' : 'invalid';
  const approved = majority === 'valid';
  await env.DB.batch([
    env.DB.prepare("UPDATE kyc_level2 SET status=?, verified=?, reviewed_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE user_id=?")
      .bind(approved ? 'approved' : 'rejected', approved ? 1 : 0, userId),
    env.DB.prepare('UPDATE users SET kyc_level=? WHERE id=? AND kyc_level < ?').bind(approved ? 2 : 1, userId, approved ? 2 : 1),
  ]);
  const rewards: any[] = [];
  for (const a of rows) {
    const agrees = a.verdict === majority;
    let paid = 0;
    if (agrees) {
      const pool = (await env.DB.prepare("SELECT balance FROM system_accounts WHERE code='witnesses_pool'").first()) as any;
      if (round6(num(pool?.balance)) >= WITNESS_REWARD) {
        try {
          await postTx(env, {
            kind: 'witness_reward', actorId: a.witness_id, refType: 'kyc', refId: userId,
            note: `witness reward for the identity check of user ${userId}`,
            entries: [{ account: 'witnesses_pool', delta: -WITNESS_REWARD }, { userId: a.witness_id, delta: WITNESS_REWARD }],
          });
          paid = WITNESS_REWARD;
        } catch (e) { console.error('kyc witness reward', e); }
      }
      await paySignupInstallment(env, a.witness_id, 'kyc attestation');
    } else {
      const wh = (await env.DB.prepare('SELECT strikes FROM witness_holds WHERE user_id=?').bind(a.witness_id).first()) as any;
      await penalize(env, a.witness_id, 0, num(wh?.strikes) + 1, `wrong identity attestation on user ${userId}`);
    }
    await env.DB.prepare('UPDATE kyc_attestations SET agrees=?, reward=? WHERE id=?').bind(agrees ? 1 : 0, paid, a.id).run();
    rewards.push({ witness: a.witness_id, agrees, paid });
  }
  await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details,severity) VALUES (?,?,?,?)')
    .bind(userId, 'KYC_WITNESS_DECISION', JSON.stringify({ valid, invalid, approved, rewards }), 'critical').run();
  return { approved, valid, invalid, rewards };
}

// Anything still pending after 24 hours is returned to the payer and treated as
// if it never happened.
export async function expirePendingTransfers(env: any, limit = 50) {
  const rows = ((await env.DB.prepare("SELECT * FROM transfers WHERE status='pending' AND expires_at < datetime('now') LIMIT ?").bind(limit).all()) as any).results || [];
  let expired = 0;
  for (const t of rows) {
    const claimed = await env.DB.prepare("UPDATE transfers SET status='expired', decided_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").bind(t.id).run();
    if (!(claimed as any).meta.changes) continue;
    try {
      await postTx(env, {
        kind: 'transfer_expired', actorId: t.from_id, refType: 'transfer', refId: t.id,
        note: `operation ${t.ref}: no three witnesses in 24h, returned to the payer`,
        entries: [{ account: 'escrow', delta: -round6(t.amount) }, { userId: t.from_id, delta: round6(t.amount) }],
      });
      await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details,severity) VALUES (?,?,?,?)')
        .bind(t.from_id, 'TRANSFER_EXPIRED', JSON.stringify({ transferId: t.id, ref: t.ref, amount: t.amount }), 'warning').run();
      expired++;
    } catch (e) {
      console.error('expire transfer failed', e);
    }
  }
  return { expired, checked: rows.length };
}

// The payer should never wait for the nightly sweep to get an expired hold back.
export async function expireTransfersForPayer(env: any, userId: number, limit = 20) {
  const rows = ((await env.DB.prepare(
    "SELECT id FROM transfers WHERE from_id=? AND status='pending' AND expires_at < datetime('now') LIMIT ?"
  ).bind(userId, limit).all()) as any).results || [];
  for (const r of rows) {
    try {
      const claimed = await env.DB.prepare("UPDATE transfers SET status='expired', decided_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").bind(r.id).run();
      if (!(claimed as any).meta?.changes) continue;
      const t = (await env.DB.prepare('SELECT * FROM transfers WHERE id=?').bind(r.id).first()) as any;
      if (!t) continue;
      await postTx(env, {
        kind: 'transfer_expired', actorId: t.from_id, refType: 'transfer', refId: t.id,
        note: `operation ${t.ref}: no three witnesses in 24h, returned to the payer`,
        entries: [{ account: 'escrow', delta: -round6(t.amount) }, { userId: t.from_id, delta: round6(t.amount) }],
      });
    } catch (e) { console.error('payer expiry failed', r.id, e); }
  }
  return { checked: rows.length };
}

export async function handleWitness(request: Request, env: any): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const token = request.headers.get('Authorization')?.replace('Bearer ', '') || '';
  const session = await verifySession(token, env);
  await ensureWitnessSchema(env);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  if (!session) return json({ error: 'Auth required' }, 401);
  const me = session.id;
  const admin = isSuperAdmin(session);

  if (path.endsWith('/witness/status') && request.method === 'GET') {
    const info = await witnessInfo(env, me);
    return json({ ...info, rules: { witnesses: WITNESSES_NEEDED, reward: WITNESS_REWARD, gas: GAS_FEE, min_hold: MIN_HOLD, daily_limit: DAILY_LIMIT, ttl_hours: TTL_HOURS } });
  }

  if (path.endsWith('/witness/hold') && request.method === 'POST') {
    const { amount } = await request.json() as any;
    const amt = round6(num(amount));
    if (!(amt > 0)) return json({ error: 'amount must be positive' }, 400);
    const u = (await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(me).first()) as any;
    if (round6(num(u?.balance)) < amt) return json({ error: 'Insufficient balance' }, 400);
    try {
      await postTx(env, {
        kind: 'witness_hold', actorId: me, refType: 'witness', refId: me, note: 'witness hold',
        entries: [{ userId: me, delta: -amt }, { account: 'witness_hold', delta: amt }],
      });
    } catch (e: any) { return json({ error: String(e?.message || 'Hold failed') }, 400); }
    await env.DB.prepare('INSERT INTO witness_holds (user_id, amount) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET amount = amount + excluded.amount, updated_at=CURRENT_TIMESTAMP').bind(me, amt).run();
    await env.DB.prepare('INSERT OR IGNORE INTO witnesses (user_id, is_active) VALUES (?,1)').bind(me).run();
    return json({ success: true, ...(await witnessInfo(env, me)) });
  }

  if (path.endsWith('/witness/release') && request.method === 'POST') {
    const body = await request.json().catch(() => ({})) as any;
    const info = await witnessInfo(env, me);
    if (info.frozen) return json({ error: 'Hold is frozen', frozen_until: info.frozen_until }, 403);
    const h = (await env.DB.prepare('SELECT amount FROM witness_holds WHERE user_id=?').bind(me).first()) as any;
    const have = round6(num(h?.amount));
    const want = body?.amount ? Math.min(round6(num(body.amount)), have) : have;
    if (!(want > 0)) return json({ error: 'Nothing to release' }, 400);
    try {
      await postTx(env, {
        kind: 'witness_release', actorId: me, refType: 'witness', refId: me, note: 'witness hold released',
        entries: [{ account: 'witness_hold', delta: -want }, { userId: me, delta: want }],
      });
    } catch (e: any) { return json({ error: String(e?.message || 'Release failed') }, 400); }
    await env.DB.prepare('UPDATE witness_holds SET amount = amount - ?, updated_at=CURRENT_TIMESTAMP WHERE user_id=?').bind(want, me).run();
    return json({ success: true, released: want, ...(await witnessInfo(env, me)) });
  }

  if (path.endsWith('/transfers/create') && request.method === 'POST') {
    const body = await request.json() as any;
    let to = Number(body?.toUserId);
    const amount = round6(num(body?.amount));
    const note = String(body?.note || '').slice(0, 200);
    // A transfer can name the recipient by wallet address instead of user id.
    if (!to && body?.toAddress) {
      const { findUserByAddress } = await import('./wallet-address');
      const found = await findUserByAddress(env, String(body.toAddress));
      if (!found.address) return json({ error: 'ADDRESS_INVALID', message_ar: 'صيغة العنوان غير صحيحة. الصيغة الصحيحة MSC-XXXX-XXXX-XXXX-XXXX.' }, 400);
      if (!found.user) return json({ error: 'ADDRESS_NOT_FOUND', message_ar: 'لا يوجد حساب بهذا العنوان. تأكد منه وحاول مرة أخرى.' }, 404);
      if (!Number(found.user.is_active)) return json({ error: 'ADDRESS_INACTIVE', message_ar: 'هذا الحساب موقوف ولا يمكن التحويل إليه.' }, 403);
      to = Number(found.user.id);
    }
    if (!to) return json({ error: 'toUserId required', message_ar: 'أدخل عنوان المحفظة أو رقم المستخدم.' }, 400);
    if (to === me) return json({ error: 'Cannot send to yourself' }, 400);
    if (!(amount > 0)) return json({ error: 'amount must be positive' }, 400);
    if (amount < MIN_TRANSFER) return json({ error: `The smallest transfer is ${MIN_TRANSFER} MSC`, min: MIN_TRANSFER }, 400);
    const last = (await env.DB.prepare(
      "SELECT id, created_at FROM transfers WHERE from_id=? AND to_id=? AND created_at > datetime('now','-" + COOLDOWN_DAYS + " days') ORDER BY id DESC LIMIT 1"
    ).bind(me, to).first()) as any;
    if (last && !admin) {
      const next = (await env.DB.prepare("SELECT datetime(?, '+" + COOLDOWN_DAYS + " days') AS d").bind(last.created_at).first()) as any;
      return json({ error: `One transfer per account every ${COOLDOWN_DAYS} days`, next_allowed_at: next?.d || null }, 429);
    }
    if (!admin) {
      // Either the phone step (kyc_level1) or a KYC level an admin granted counts.
      const k = (await env.DB.prepare(
        "SELECT (SELECT COUNT(*) FROM kyc_level1 WHERE user_id=? AND verified=1) AS v1, (SELECT kyc_level FROM users WHERE id=?) AS lvl"
      ).bind(me, me).first()) as any;
      if (!num(k?.v1) && num(k?.lvl) < 1) return json({ error: 'KYC Level 1 required - verify your phone first' }, 403);
    }
    const target = (await env.DB.prepare('SELECT id, username, balance, role, is_superadmin FROM users WHERE id=?').bind(to).first()) as any;
    if (!target) return json({ error: 'Recipient not found' }, 404);
    if (!isSuperAdmin(target) && round6(num(target.balance) + amount) > MSC_MAX_WALLET) return json({ error: `Recipient wallet limit is ${MSC_MAX_WALLET} MSC` }, 400);
    const sender = (await env.DB.prepare('SELECT balance FROM users WHERE id=?').bind(me).first()) as any;
    const total = round6(amount + GAS_FEE);
    if (round6(num(sender?.balance)) < total) return json({ error: `Insufficient balance: ${amount} + ${GAS_FEE} gas` }, 400);

    const ref = crypto.randomUUID();
    const exp = (await env.DB.prepare("SELECT datetime('now','+" + TTL_HOURS + " hours') AS d").first()) as any;
    let txId = '';
    try {
      const r = await postTx(env, {
        kind: 'transfer_hold', actorId: me, refType: 'transfer', refId: null,
        note: `operation ${ref}: ${amount} MSC held, ${GAS_FEE} gas burned`,
        entries: [{ userId: me, delta: -total }, { account: 'escrow', delta: amount }, { account: 'burn', delta: GAS_FEE }],
      });
      txId = r.txId;
    } catch (e: any) { return json({ error: String(e?.message || 'Operation failed') }, 400); }

    let ins: any;
    try {
      ins = await env.DB.prepare(
        'INSERT INTO transfers (ref, from_id, to_id, amount, gas_fee, note, status, expires_at) VALUES (?,?,?,?,?,?,?,?)'
      ).bind(ref, me, to, amount, GAS_FEE, note, 'pending', exp.d).run();
    } catch (e) {
      // The hold was already posted: put it back so no money sits in escrow
      // without an operation behind it.
      try {
        await postTx(env, {
          kind: 'transfer_hold_reversed', actorId: me, refType: 'transfer', refId: null,
          note: `operation ${ref}: could not be recorded, hold returned`,
          entries: [{ userId: me, delta: total }, { account: 'escrow', delta: -amount }, { account: 'burn', delta: -GAS_FEE }],
        });
      } catch (e2) { console.error('hold reversal failed', e2); }
      return json({ error: 'Could not create the operation', message_ar: 'تعذر إنشاء العملية، ولم يُخصم أي مبلغ. حاول مرة أخرى.' }, 500);
    }
    await env.DB.prepare('INSERT INTO audit_logs (user_id,action,ip,details) VALUES (?,?,?,?)')
      .bind(me, 'transfer_created', ip, JSON.stringify({ transferId: ins.meta.last_row_id, ref, to, amount, gas: GAS_FEE, txId })).run();
    const installment = await paySignupInstallment(env, me, 'witnessed operation');
    // Tell the witnesses on duty. A push that fails changes nothing: the queue
    // in the page is the source of truth.
    const pendingRow = (await env.DB.prepare("SELECT COUNT(*) AS c FROM transfers WHERE status='pending' AND expires_at > datetime('now')").first()) as any;
    const pendingCount = Number(pendingRow?.c || 0);
    await notifyWitnesses(env, {
      title: 'عملية جديدة بانتظار شهود',
      body: pendingCount > 1 ? `${pendingCount} عمليات بانتظار شهادتك — آخرها ${amount} MSC` : `${amount} MSC بانتظار 3 شهادات — تنتهي بعد 24 ساعة`,
      url: '/witness-desk',
    }, [me, to]);
    return json({ success: true, transferId: ins.meta.last_row_id, ref, amount, gas: GAS_FEE, status: 'pending', expires_at: exp.d, txId, signup_installment: installment });
  }

  if (path.endsWith('/transfers/mine') && request.method === 'GET') {
    await expireTransfersForPayer(env, me);
    const rows = await env.DB.prepare(
      "SELECT t.*, uf.username AS from_name, ut.username AS to_name, (SELECT COUNT(*) FROM attestations a WHERE a.transfer_id=t.id) AS witnesses FROM transfers t LEFT JOIN users uf ON uf.id=t.from_id LEFT JOIN users ut ON ut.id=t.to_id WHERE t.from_id=? OR t.to_id=? ORDER BY t.id DESC LIMIT 50"
    ).bind(me, me).all();
    return json({ transfers: (rows as any).results || [] });
  }

  if (path.endsWith('/transfers/get') && request.method === 'GET') {
    const id = Number(url.searchParams.get('id'));
    const t = (await env.DB.prepare(
      "SELECT t.*, uf.username AS from_name, ut.username AS to_name FROM transfers t LEFT JOIN users uf ON uf.id=t.from_id LEFT JOIN users ut ON ut.id=t.to_id WHERE t.id=?"
    ).bind(id).first()) as any;
    if (!t) return json({ error: 'Operation not found' }, 404);
    if (t.from_id !== me && t.to_id !== me && !admin) {
      const info = await witnessInfo(env, me);
      if (!info.is_witness) return json({ error: 'Forbidden' }, 403);
    }
    const atts = await env.DB.prepare(
      "SELECT a.id, a.verdict, a.counted, a.agrees, a.reward, a.created_at, u.username AS witness FROM attestations a LEFT JOIN users u ON u.id=a.witness_id WHERE a.transfer_id=? ORDER BY a.id ASC"
    ).bind(id).all();
    return json({ transfer: t, attestations: (atts as any).results || [] });
  }

  if (path.endsWith('/witness/queue') && request.method === 'GET') {
    await expirePendingTransfers(env, 20);
    const rows = await env.DB.prepare(
      "SELECT t.id, t.ref, t.amount, t.note, t.created_at, t.expires_at, uf.username AS from_name, ut.username AS to_name, (SELECT COUNT(*) FROM attestations a WHERE a.transfer_id=t.id) AS witnesses FROM transfers t LEFT JOIN users uf ON uf.id=t.from_id LEFT JOIN users ut ON ut.id=t.to_id WHERE t.status='pending' AND t.from_id<>? AND t.to_id<>? AND NOT EXISTS (SELECT 1 FROM attestations a WHERE a.transfer_id=t.id AND a.witness_id=?) ORDER BY t.id ASC LIMIT 30"
    ).bind(me, me, me).all();
    const info = await witnessInfo(env, me);
    return json({ queue: (rows as any).results || [], me: info });
  }

  if (path.endsWith('/witness/attest') && request.method === 'POST') {
    const { transferId, verdict } = await request.json() as any;
    const id = Number(transferId);
    if (!id) return json({ error: 'transferId required' }, 400);
    if (!['valid', 'invalid'].includes(verdict)) return json({ error: "verdict must be 'valid' or 'invalid'" }, 400);
    const info = await witnessInfo(env, me);
    if (!info.is_witness) return json({ error: 'Only witnesses can attest' }, 403);
    if (!info.verified) return json({ error: 'Witness must be KYC verified' }, 403);
    if (info.frozen) return json({ error: 'Hold is frozen', frozen_until: info.frozen_until }, 403);
    if (info.hold < MIN_HOLD) return json({ error: `A witness needs a hold of at least ${MIN_HOLD} MSC`, hold: info.hold }, 403);
    if (info.today >= DAILY_LIMIT) return json({ error: `Daily limit reached (${DAILY_LIMIT} operations)` }, 429);

    const t = (await env.DB.prepare('SELECT * FROM transfers WHERE id=?').bind(id).first()) as any;
    if (!t) return json({ error: 'Operation not found' }, 404);
    if (t.status !== 'pending') return json({ error: `Operation is already ${t.status}` }, 400);
    if (t.from_id === me || t.to_id === me) return json({ error: 'Cannot attest your own operation' }, 403);
    const exp = (await env.DB.prepare("SELECT (SELECT datetime('now') > ?) AS late").bind(t.expires_at).first()) as any;
    if (num(exp?.late)) { await expirePendingTransfers(env, 5); return json({ error: 'Operation expired', code: 'EXPIRED' }, 409); }
    const dup = await env.DB.prepare('SELECT id FROM attestations WHERE transfer_id=? AND witness_id=?').bind(id, me).first();
    if (dup) return json({ error: 'You already attested this operation' }, 409);
    const cnt = (await env.DB.prepare('SELECT COUNT(*) AS c FROM attestations WHERE transfer_id=? AND counted=1').bind(id).first()) as any;
    if (num(cnt?.c) >= WITNESSES_NEEDED) return json({ error: 'Three witnesses already attested', code: 'CLOSED' }, 409);

    await env.DB.prepare('INSERT INTO attestations (transfer_id, witness_id, verdict, counted) VALUES (?,?,?,1)').bind(id, me, verdict).run();
    await env.DB.prepare("INSERT INTO witness_daily (witness_id, day, attestations) VALUES (?, date('now','+2 hours'), 1) ON CONFLICT(witness_id, day) DO UPDATE SET attestations = attestations + 1").bind(me).run();
    await env.DB.prepare('UPDATE witnesses SET total_cases = total_cases + 1 WHERE user_id=?').bind(me).run();

    const after = (await env.DB.prepare('SELECT COUNT(*) AS c FROM attestations WHERE transfer_id=? AND counted=1').bind(id).first()) as any;
    let decided: any = null;
    if (num(after?.c) >= WITNESSES_NEEDED) decided = await decide(env, t);
    const fresh = await env.DB.prepare('SELECT status FROM transfers WHERE id=?').bind(id).first() as any;
    return json({ success: true, attestations: num(after?.c), needed: WITNESSES_NEEDED, status: fresh?.status || 'pending', decided });
  }

  // ---------- identity attestation: three witnesses judge the KYC ----------
  if (path.endsWith('/witness/kyc-queue') && request.method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT k.user_id, u.username, k.status, k.attempt_count, k.updated_at,
              (k.document_front IS NOT NULL) AS has_front, (k.document_back IS NOT NULL) AS has_back, (k.video_url IS NOT NULL) AS has_video,
              (SELECT COUNT(*) FROM kyc_attestations a WHERE a.user_id=k.user_id) AS witnesses
         FROM kyc_level2 k JOIN users u ON u.id=k.user_id
        WHERE k.status='pending' AND k.user_id<>?
          AND NOT EXISTS (SELECT 1 FROM kyc_attestations a WHERE a.user_id=k.user_id AND a.witness_id=?)
        ORDER BY k.updated_at ASC LIMIT 30`
    ).bind(me, me).all();
    return json({ queue: (rows as any).results || [], me: await witnessInfo(env, me) });
  }

  if (path.endsWith('/witness/kyc-doc') && request.method === 'GET') {
    const info = await witnessInfo(env, me);
    if (!info.is_witness) return json({ error: 'Only witnesses can review documents' }, 403);
    const target = Number(url.searchParams.get('userId'));
    const side = (url.searchParams.get('side') || 'front').trim();
    const col = side === 'back' ? 'document_back' : side === 'video' ? 'video_url' : 'document_front';
    const k = (await env.DB.prepare(`SELECT ${col} AS file, status FROM kyc_level2 WHERE user_id=?`).bind(target).first()) as any;
    if (!k?.file) return json({ error: 'No document for that side' }, 404);
    if (k.status !== 'pending') return json({ error: 'This submission is already decided' }, 400);
    const obj = (await env.KYC_BUCKET.get(k.file)) as any;
    if (!obj) return json({ error: 'File not in storage' }, 404);
    const ivB64 = obj.customMetadata?.iv;
    if (!ivB64) return json({ error: 'Not encrypted' }, 400);
    const { base64ToIv, decryptFile } = await import('../utils/encryption');
    const bytes = await decryptFile(await obj.arrayBuffer(), base64ToIv(ivB64), env);
    await env.DB.prepare('INSERT INTO audit_logs (user_id,action,details,severity) VALUES (?,?,?,?)')
      .bind(me, 'KYC_DOC_VIEWED', JSON.stringify({ subject: target, side, at: new Date().toISOString() }), 'warning').run();
    return new Response(bytes, { headers: { 'Content-Type': obj.customMetadata?.originalType || 'application/octet-stream', 'Cache-Control': 'no-store' } });
  }

  if (path.endsWith('/witness/kyc-attest') && request.method === 'POST') {
    const { userId, verdict } = await request.json() as any;
    const target = Number(userId);
    if (!target) return json({ error: 'userId required' }, 400);
    if (!['valid', 'invalid'].includes(verdict)) return json({ error: "verdict must be 'valid' or 'invalid'" }, 400);
    const info = await witnessInfo(env, me);
    if (!info.is_witness) return json({ error: 'Only witnesses can attest' }, 403);
    if (!info.verified) return json({ error: 'Witness must be KYC verified' }, 403);
    if (info.frozen) return json({ error: 'Hold is frozen' }, 403);
    if (info.hold < MIN_HOLD) return json({ error: `A witness needs a hold of at least ${MIN_HOLD} MSC`, hold: info.hold }, 403);
    if (info.today >= DAILY_LIMIT) return json({ error: `Daily limit reached (${DAILY_LIMIT})` }, 429);
    if (target === me) return json({ error: 'Cannot attest your own identity' }, 403);
    const k = (await env.DB.prepare('SELECT status, document_front FROM kyc_level2 WHERE user_id=?').bind(target).first()) as any;
    if (!k) return json({ error: 'No KYC submission for that user' }, 404);
    if (k.status !== 'pending') return json({ error: `Submission is already ${k.status}` }, 400);
    if (!k.document_front) return json({ error: 'No document uploaded yet' }, 400);
    const dup = await env.DB.prepare('SELECT id FROM kyc_attestations WHERE user_id=? AND witness_id=?').bind(target, me).first();
    if (dup) return json({ error: 'You already attested this submission' }, 409);
    const cnt = (await env.DB.prepare('SELECT COUNT(*) AS c FROM kyc_attestations WHERE user_id=?').bind(target).first()) as any;
    if (num(cnt?.c) >= WITNESSES_NEEDED) return json({ error: 'Three witnesses already attested', code: 'CLOSED' }, 409);

    await env.DB.prepare('INSERT INTO kyc_attestations (user_id, witness_id, verdict) VALUES (?,?,?)').bind(target, me, verdict).run();
    await env.DB.prepare("INSERT INTO witness_daily (witness_id, day, attestations) VALUES (?, date('now','+2 hours'), 1) ON CONFLICT(witness_id, day) DO UPDATE SET attestations = attestations + 1").bind(me).run();
    await env.DB.prepare('UPDATE witnesses SET total_cases = total_cases + 1 WHERE user_id=?').bind(me).run();
    await paySignupInstallment(env, me, 'identity attestation');

    const after = (await env.DB.prepare('SELECT COUNT(*) AS c FROM kyc_attestations WHERE user_id=?').bind(target).first()) as any;
    let decided: any = null;
    if (num(after?.c) >= WITNESSES_NEEDED) decided = await decideKyc(env, target);
    const fresh = (await env.DB.prepare('SELECT status FROM kyc_level2 WHERE user_id=?').bind(target).first()) as any;
    return json({ success: true, attestations: num(after?.c), needed: WITNESSES_NEEDED, status: fresh?.status || 'pending', decided });
  }

  return json({ error: 'Witness route not found' }, 404);
}
