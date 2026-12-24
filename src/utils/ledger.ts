// Double-entry ledger. Every movement of MSC is a transaction whose entries sum to zero.
// User balances live on users.balance; counter accounts live on system_accounts.
export type Entry = {
  userId?: number | null;
  account?: 'user' | 'mint' | 'burn' | 'escrow' | 'stake_pool' | 'dev_pool';
  delta: number;
};

export function round6(n: number): number {
  return Math.round((n + Number.EPSILON) * 1e6) / 1e6;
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

export async function supply(env: any) {
  const circ = await env.DB.prepare('SELECT COALESCE(SUM(balance), 0) AS total FROM users').first() as any;
  const accs = await env.DB.prepare('SELECT code, balance FROM system_accounts').all() as any;
  const map: Record<string, number> = {};
  for (const r of accs.results || []) map[r.code] = r.balance;
  return {
    circulating: round6(circ?.total || 0),
    minted: round6(-(map['mint'] || 0)),
    burned: round6(map['burn'] || 0),
    escrow: round6(map['escrow'] || 0),
    dev_pool: round6(map['dev_pool'] || 0),
    cap: 300000000,
  };
}

// Verifies the ledger invariant for every transaction: entries sum to zero.
export async function auditLedger(env: any, limit = 50) {
  const rows = await env.DB.prepare(
    'SELECT tx_id, ROUND(SUM(delta), 6) AS total FROM ledger_entries GROUP BY tx_id HAVING ABS(SUM(delta)) > 0.000001 LIMIT ?'
  ).bind(limit).all() as any;
  const count = await env.DB.prepare('SELECT COUNT(*) AS c FROM transactions').first() as any;
  const entries = await env.DB.prepare('SELECT COUNT(*) AS c FROM ledger_entries').first() as any;
  return {
    transactions: count?.c || 0,
    entries: entries?.c || 0,
    imbalanced: rows.results || [],
    balanced: (rows.results || []).length === 0,
  };
}
