// Profile: account data, notifications, transaction history.
(() => {
  async function loadProfile() {
    const el = document.getElementById('profile-info');
    if (!el) return;
    if (!WE.getToken()) { el.textContent = 'سجل دخول الأول'; return; }
    const r = await WE.api('/api/auth/me');
    if (!r.ok) { el.textContent = 'مش مسجل'; return; }
    const u = r.data.user;
    el.innerHTML = `<p><b>${WE.esc(u.username)}</b><br>${WE.esc(u.email)}<br>KYC Level ${WE.esc(u.kyc_level)}<br>الرصيد: ${WE.money(u.balance)} MSC</p>`;
  }

  async function loadNotifications() {
    const el = document.getElementById('notif-list');
    if (!el || !WE.getToken()) return;
    const r = await WE.api('/api/notifications');
    if (!r.ok) { el.textContent = r.data.error || 'فشل'; return; }
    const rows = r.data.notifications || [];
    el.innerHTML = rows.length
      ? rows.map((n) => `<div style="padding:6px 0;border-bottom:1px solid var(--border)"><b>${WE.esc(n.title || n.type)}</b><div style="font-size:13px;color:var(--muted)">${WE.esc(n.message || '')}</div></div>`).join('')
      : 'مفيش إشعارات';
  }

  async function loadTx() {
    const el = document.getElementById('tx-list');
    if (!el || !WE.getToken()) return;
    const r = await WE.api('/api/transactions');
    if (!r.ok) { el.textContent = r.data.error || 'فشل'; return; }
    const rows = r.data.transactions || [];
    el.innerHTML = rows.length
      ? rows.map((t) => `<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border);font-size:13px">
          <span>${WE.esc(t.kind)}</span>
          <span style="color:${t.delta < 0 ? '#f87171' : 'var(--gold)'}">${t.delta > 0 ? '+' : ''}${WE.money(t.delta)}</span>
        </div>`).join('')
      : 'مفيش حركات';
  }

  document.getElementById('notif-refresh')?.addEventListener('click', loadNotifications);
  document.addEventListener('DOMContentLoaded', () => { loadProfile(); loadNotifications(); loadTx(); });
})();
