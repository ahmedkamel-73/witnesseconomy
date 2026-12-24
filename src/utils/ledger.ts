// Double-entry ledger. Every movement of MSC is a transaction whose entries sum to zero.
// User balances live on users.balance; counter accounts live on system_accounts.
// The supply is fixed: 300,000,000 MSC is minted exactly once at genesis and never again.
// After genesis the only way a balance moves is between accounts that already hold MSC.
export type SystemCode =
  | 'mint'
  | 'burn'
  | 'escrow'
  | 'stake_pool'
  | 'dev_pool'
  | 'platform_treasury'
  | 'rewards_pool'
  | 'witnesses_pool'
  | 'reserve_pool'
  | 'witness_hold';

export type Entry = {
  userId?: number | null;
  account?: 'user' | SystemCode;
  delta: number;
};

export const SUPPLY_CAP = 300000000;
// Accounts the app needs beyond the ones the first schema shipped with.
export const EXTRA_SYSTEM_ACCOUNTS: SystemCode[] = ['platform_treasury', 'rewards_pool', 'witnesses_pool', 'reserve_pool', 'witness_hold'];
// Counter accounts that can never be overdrawn. `mint` mirrors the minted supply (it is
// negative by design) and `burn` only ever grows, so neither is checked here.
const NO_OVERDRAFT: SystemCode[] = ['escrow', 'stake_pool', 'dev_pool', 'platform_treasury', 'rewards_pool', 'witnesses_pool', 'reserve_pool', 'witness_hold'];

export function round6(n: number): number {
  return Math.round((n + Number.EPSILON) * 1e6) / 1e6;
}

// Creates the platform-owned accounts if they are missing. Safe to call on every boot.
export async function ensureSystemAccounts(env: any): Promise<SystemCode[]> {
  try {
    await env.DB.batch(
      EXTRA_SYSTEM_ACCOUNTS.map((code) =>
        env.DB.prepare('INSERT OR IGNORE INTO system_accounts (code, balance) VALUES (?, 0)').bind(code)
      )
    );
  } catch (e) {
    console.error('ensureSystemAccounts', e);
  }
  return EXTRA_SYSTEM_ACCOUNTS;
}

export async function postTx(
  env: any,
  opts: {
    kind: string;
    actorId?: number | null;
    refType?: string | null;
    refId?: number | null;
    note?: string | null;
    entries: Entry[];
  }
): Promise<{ txId: string }> {
  const txId = crypto.randomUUID();
  const entries = opts.entries.map((e) => ({
    userId: e.userId ?? null,
    account: e.account || 'user',
    delta: round6(e.delta),
  }));
  const sum = round6(entries.reduce((a, e) => a + e.delta, 0));
  if (Math.abs(sum) > 1e-9) throw new Error(`ledger imbalance: ${sum}`);

  // Counter accounts have no CHECK constraint, so the overdraft guard lives here.
  const debits: Record<string, number> = {};
  for (const e of entries) {
    if (e.account !== 'user' && NO_OVERDRAFT.includes(e.account as SystemCode) && e.delta < 0) {
      debits[e.account] = round6((debits[e.account] || 0) + e.delta);
    }
  }
  for (const code of Object.keys(debits)) {
    const row = (await env.DB.prepare('SELECT balance FROM system_accounts WHERE code=?').bind(code).first()) as any;
    if (!row) throw new Error(`missing system account: ${code}`);
    const bal = round6(row.balance || 0);
    if (round6(bal + debits[code]) < 0) throw new Error(`insufficient funds in ${code}: balance ${bal}, needs ${-debits[code]}`);
  }

  const stmts: any[] = [];
  stmts.push(
    env.DB.prepare(
      'INSERT INTO transactions (tx_id, kind, actor_id, ref_type, ref_id, note) VALUES (?,?,?,?,?,?)'
    ).bind(txId, opts.kind, opts.actorId ?? null, opts.refType ?? null, opts.refId ?? null, opts.note ?? null)
  );
  for (const e of entries) {
    if (e.account === 'user') {
      if (!e.userId) throw new Error('user entry without userId');
      stmts.push(env.DB.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').bind(e.delta, e.userId));
      stmts.push(
        env.DB.prepare(
          'INSERT INTO ledger_entries (tx_id, user_id, account, delta, balance_after) SELECT ?, ?, ?, ?, balance FROM users WHERE id = ?'
        ).bind(txId, e.userId, 'user', e.delta, e.userId)
      );
    } else {
      stmts.push(env.DB.prepare('UPDATE system_accounts SET balance = balance + ? WHERE code = ?').bind(e.delta, e.account));
      stmts.push(
        env.DB.prepare(
          'INSERT INTO ledger_entries (tx_id, user_id, account, delta, balance_after) SELECT ?, NULL, ?, ?, balance FROM system_accounts WHERE code = ?'
        ).bind(txId, e.account, e.delta, e.account)
      );
    }
  }
  await env.DB.batch(stmts);
  return { txId };
}

// Daily reward schedule: 2 MSC, halved every time the rewards pool falls another
// 20% below the balance it had when the schedule started. The reference is
// stored once in economy_params, so the level survives restarts.
export async function dailyRewardAmount(env: any): Promise<{ amount: number; level: number; pool: number; reference: number }> {
  const pool = round6(Number(((await env.DB.prepare("SELECT balance FROM system_accounts WHERE code='rewards_pool'").first()) as any)?.balance || 0));
  let ref = 0;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS economy_params (key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)').run();
    const row = (await env.DB.prepare("SELECT value FROM economy_params WHERE key='rewards_pool_reference'").first()) as any;
    if (row) ref = round6(Number(row.value) || 0);
    if (!row) {
      await env.DB.prepare("INSERT OR IGNORE INTO economy_params (key, value, updated_at) VALUES ('rewards_pool_reference', ?, CURRENT_TIMESTAMP)").bind(String(pool)).run();
      ref = pool;
    }
  } catch (e) {
    console.error('reward schedule', e);
  }
  let level = 0;
  if (ref > 0 && pool > 0 && pool < ref) {
    level = Math.floor(Math.log(pool / ref) / Math.log(0.8) + 1e-9);
    if (!Number.isFinite(level) || level < 0) level = 0;
  }
  const amount = Math.max(0.25, round6(2 * Math.pow(0.5, level)));
  return { amount, level, pool, reference: ref };
}

export async function supply(env: any) {
  const circ = (await env.DB.prepare('SELECT COALESCE(SUM(balance), 0) AS total FROM users').first()) as any;
  const accs = (await env.DB.prepare('SELECT code, balance FROM system_accounts').all()) as any;
  const map: Record<string, number> = {};
  for (const r of accs.results || []) map[r.code] = r.balance;
  const minted = round6(-(map['mint'] || 0));
  return {
    circulating: round6(circ?.total || 0),
    minted,
    burned: round6(map['burn'] || 0),
    escrow: round6(map['escrow'] || 0),
    dev_pool: round6(map['dev_pool'] || 0),
    treasury: round6(map['platform_treasury'] || 0),
    rewards_pool: round6(map['rewards_pool'] || 0),
    witnesses_pool: round6(map['witnesses_pool'] || 0),
    reserve_pool: round6(map['reserve_pool'] || 0),
    witness_hold: round6(map['witness_hold'] || 0),
    stake_pool: round6(map['stake_pool'] || 0),
    cap: SUPPLY_CAP,
    remaining_to_mint: round6(SUPPLY_CAP - minted),
    fixed_supply: true,
  };
}

// Verifies the ledger invariants:
//  - every transaction's entries sum to zero;
//  - circulating + all counter accounts except mint == minted, so nothing was created
//    outside a transaction and nothing leaked.
export async function auditLedger(env: any, limit = 50) {
  const rows = (await env.DB.prepare(
    'SELECT tx_id, ROUND(SUM(delta), 6) AS total FROM ledger_entries GROUP BY tx_id HAVING ABS(SUM(delta)) > 0.000001 LIMIT ?'
  ).bind(limit).all()) as any;
  const count = (await env.DB.prepare('SELECT COUNT(*) AS c FROM transactions').first()) as any;
  const entries = (await env.DB.prepare('SELECT COUNT(*) AS c FROM ledger_entries').first()) as any;
  const sup = await supply(env);
  const systemTotal = round6(sup.circulating + sup.burned + sup.escrow + sup.dev_pool + sup.treasury + sup.rewards_pool + sup.stake_pool + sup.witnesses_pool + sup.reserve_pool + sup.witness_hold);
  const diff = round6(systemTotal - sup.minted);
  return {
    transactions: count?.c || 0,
    entries: entries?.c || 0,
    imbalanced: rows.results || [],
    balanced: (rows.results || []).length === 0,
    supply: {
      minted: sup.minted,
      cap: sup.cap,
      circulating: sup.circulating,
      accounted_total: systemTotal,
      difference: diff,
      matches: Math.abs(diff) < 1e-6,
      fixed: sup.minted === sup.cap,
    },
  };
}
