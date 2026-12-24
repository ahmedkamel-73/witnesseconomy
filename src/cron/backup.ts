// Daily cron work. Wired to the Worker's scheduled() handler in src/index.ts.
export async function handleBackupCron(env: any) {
  try {
    const tables = ['users', 'tokens', 'stakes', 'p2p_orders', 'audit_logs', 'daily_claims', 'email_verifications', 'ledger_entries'];
    const backup: any = { timestamp: new Date().toISOString(), version: '9.9.0', tables: {} };
    for (const t of tables) {
      try {
        const { results } = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM ${t}`).all();
        backup.tables[t] = results?.[0]?.cnt ?? 0;
      } catch {
        backup.tables[t] = 'unknown';
      }
    }
    const key = `backups/daily/${new Date().toISOString().slice(0, 10)}-stats.json`;
    await env.KYC_BUCKET.put(key, JSON.stringify(backup, null, 2), {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { type: 'daily-stats-backup' },
    });
    console.log('[BACKUP CRON] saved', key);
  } catch (e) {
    console.error('[BACKUP CRON] failed', e);
  }
}

export async function handleDailyRewardCleanup(env: any) {
  // Remove expired reset codes and read notifications older than 90 days.
  try {
    await env.DB.prepare("DELETE FROM password_resets WHERE expires_at < datetime('now')").run();
  } catch (e) {
    console.error('[CLEANUP] password_resets', e);
  }
  try {
    await env.DB.prepare("DELETE FROM notifications WHERE is_read=1 AND created_at < datetime('now','-90 days')").run();
  } catch (e) {
    console.error('[CLEANUP] notifications', e);
  }
}
