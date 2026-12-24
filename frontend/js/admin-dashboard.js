// Admin dashboard. Everything here needs a superadmin session with 2FA proven.
(() => {
  const guard = document.getElementById('admin-guard');
  const content = document.getElementById('admin-content');
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };

  function showGuard(html) {
    if (guard) { guard.innerHTML = html; guard.style.display = 'block'; }
    if (content) content.style.display = 'none';
  }
  function showContent() {
    if (guard) guard.style.display = 'none';
    if (content) content.style.display = 'block';
  }

  async function setup2fa() {
    const r = await WE.api('/api/admin/2fa/setup', { method: 'POST', body: {} });
    if (!r.ok) return showGuard(`<p>${WE.esc(r.data.error || I18N.t('common.failed'))}</p>`);
    showGuard(`
      <p>${I18N.t('admin.totp.setup')}</p>
      <p style="word-break:break-all;color:var(--gold)"><b>${WE.esc(r.data.secret)}</b></p>
      <p style="font-size:14px;color:var(--muted)">${I18N.t('admin.totp.backup')} ${WE.esc((r.data.backup_codes || []).join(' · '))}</p>
      <input id="adm-2fa-code" placeholder=I18N.t('admin.totp.code') style="margin-top:8px">
      <button class="btn" id="adm-2fa-verify" style="margin-top:8px">${I18N.t('common.confirm')}</button>`);
    document.getElementById('adm-2fa-verify').onclick = async () => {
      const code = document.getElementById('adm-2fa-code').value;
      const v = await WE.api('/api/admin/2fa/verify', { method: 'POST', body: { code } });
      if (!v.ok) return alert(v.data.error || I18N.t('admin.totp.wrong'));
      boot();
    };
  }

  async function loadStats() {
    const r = await WE.api('/api/admin/stats');
    if (!r.ok) return false;
    const s = r.data;
    set('stat-users', s.users); set('stat-offers', s.offers); set('stat-orders', s.orders);
    set('stat-burned', WE.money(s.burned)); set('stat-witnesses', s.witnesses);
    set('stat-circulating', WE.money(s.circulating));
    const sup = await WE.api('/api/balance/burns');
    if (sup.ok) set('stat-deflation', sup.data.deflation_rate);
    return true;
  }

  async function loadDisputes() {
    const el = document.getElementById('disputes-list');
    if (!el) return;
    const r = await WE.api('/api/admin/disputes/list');
    if (!r.ok) { el.innerHTML = `<p>${WE.esc(r.data.error || I18N.t('common.failed'))}</p>`; return; }
    const rows = r.data.disputes || [];
    const empty = document.getElementById('disputes-empty');
    if (empty) empty.style.display = rows.length ? 'none' : 'block';
    el.innerHTML = rows.map((d) => `
      <div class="card" style="margin:8px 0;padding:12px">
        <div style="display:flex;justify-content:space-between"><b>${I18N.t('dispute.titleId', { id: Number(d.id) })}</b><span class="badge">${WE.esc(d.status)}</span></div>
        <div style="font-size:14px;color:var(--muted)">${I18N.t('admin.disputeLine', { id: Number(d.order_id), amount: WE.money(d.amount), buyer: WE.esc(d.buyer), seller: WE.esc(d.seller), votes: WE.esc(d.votes) })}</div>
        ${d.status === 'open' ? `<div style="display:flex;gap:8px;margin-top:8px">
          <button class="btn" data-resolve="${Number(d.id)}" data-side="buyer">${I18N.t('common.forBuyer')}</button>
          <button class="btn btn-outline" data-resolve="${Number(d.id)}" data-side="seller">${I18N.t('common.forSeller')}</button></div>` : ''}
      </div>`).join('');
    el.querySelectorAll('[data-resolve]').forEach((b) => {
      b.onclick = async () => {
        const rr = await WE.api('/api/admin/disputes/resolve', { method: 'POST', body: { disputeId: Number(b.dataset.resolve), outcome: b.dataset.side } });
        alert(rr.ok ? I18N.t('admin.disputeResolved') : rr.data.error || I18N.t('common.failed'));
        loadDisputes(); loadStats();
      };
    });
  }

  async function loadBurns() {
    const el = document.getElementById('burns-list');
    if (!el) return;
    const r = await WE.api('/api/balance/burns');
    if (!r.ok) return;
    const rows = r.data.recent || [];
    el.innerHTML = rows.length
      ? rows.map((b) => `<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border)"><span>${WE.esc(b.username || 'unknown')} · ${WE.esc(b.type)}</span><span>${WE.money(b.amount)} MSC</span></div>`).join('')
      : I18N.t('admin.noBurns');
  }

  async function loadAudit() {
    const el = document.getElementById('audit-list');
    if (!el) return;
    const r = await WE.api('/api/admin/audit-logs?limit=50');
    if (!r.ok) return;
    el.innerHTML = (r.data.logs || []).map((l) => `<div style="padding:6px 0;border-bottom:1px solid var(--border);font-size:14px"><span style="color:var(--gold)">${WE.esc(l.action)}</span> · ${WE.esc(l.details || '')} <span style="color:var(--muted)">${WE.esc(l.created_at || '')}</span></div>`).join('') || I18N.t('admin.noLog');
  }


  function ensurePanel(id, title) {
    let el = document.getElementById(id);
    if (!el) {
      const content = document.getElementById('admin-content');
      if (!content) return null;
      const card = document.createElement('div');
      card.className = 'card';
      card.style.marginTop = '16px';
      card.innerHTML = `<h3>${title}</h3><div id="${id}"></div>`;
      content.appendChild(card);
      el = document.getElementById(id);
    }
    return el;
  }

  async function loadUsers() {
    const el = ensurePanel('admin-users', I18N.t('admin.users'));
    if (!el) return;
    const r = await WE.api('/api/admin/users?limit=50');
    if (!r.ok) { el.innerHTML = `<p>${WE.esc(r.data.error || I18N.t('common.failed'))}</p>`; return; }
    el.innerHTML = `<table style="width:100%;font-size:14px"><tr><th align="right">${I18N.t('admin.usersTable.id')}</th><th align="right">${I18N.t('admin.usersTable.username')}</th><th align="right">${I18N.t('admin.usersTable.role')}</th><th align="right">${I18N.t('admin.usersTable.kyc')}</th><th align="right">${I18N.t('admin.usersTable.balance')}</th><th></th></tr>` +
      (r.data.users || []).map((u) => `<tr>
        <td>${Number(u.id)}</td><td>${WE.esc(u.username)}</td><td>${WE.esc(u.role)}</td>
        <td>${Number(u.kyc_level)}</td><td>${WE.money(u.balance)}</td>
        <td>${u.role === 'witness' ? '' : `<button class="btn btn-outline" data-witness="${Number(u.id)}">${I18N.t('admin.usersTable.witness')}</button>`}</td>
      </tr>`).join('') + '</table>';
    el.querySelectorAll('[data-witness]').forEach((b) => {
      b.onclick = async () => {
        const rr = await WE.api('/api/admin/users/promote', { method: 'POST', body: { userId: Number(b.dataset.witness), role: 'witness' } });
        alert(rr.ok ? I18N.t('admin.promoted') : rr.data.error || I18N.t('common.failed'));
        loadUsers();
      };
    });
  }

  async function loadKyc() {
    const el = ensurePanel('admin-kyc', I18N.t('admin.kycRequests'));
    if (!el) return;
    const r = await WE.api('/api/admin/kyc/pending');
    if (!r.ok) { el.innerHTML = `<p>${WE.esc(r.data.error || I18N.t('common.failed'))}</p>`; return; }
    const rows = r.data.pending || [];
    el.innerHTML = rows.length ? rows.map((k) => `<div style="padding:6px 0;border-bottom:1px solid var(--border)">
        <b>${WE.esc(k.username)}</b> · ${I18N.t('admin.attemptsLine', { status: WE.esc(k.status), count: Number(k.attempt_count) })}
        <div style="display:flex;gap:8px;margin-top:6px">
          <button class="btn" data-kyc="${Number(k.user_id)}" data-approve="1">${I18N.t('admin.approve')}</button>
          <button class="btn btn-outline" data-kyc="${Number(k.user_id)}" data-approve="0">${I18N.t('admin.reject')}</button>
        </div></div>`).join('') : I18N.t('admin.noRequests');
    el.querySelectorAll('[data-kyc]').forEach((b) => {
      b.onclick = async () => {
        const rr = await WE.api('/api/admin/kyc/approve', { method: 'POST', body: { userId: Number(b.dataset.kyc), approve: b.dataset.approve === '1' } });
        alert(rr.ok ? I18N.t('admin.done') : rr.data.error || I18N.t('common.failed'));
        loadKyc();
      };
    });
  }


  async function loadErrors() {
    const el = ensurePanel('admin-errors', I18N.t('admin.errors'));
    if (!el) return;
    const r = await WE.api('/api/admin/errors?limit=30');
    if (!r.ok) { el.innerHTML = `<p>${WE.esc(r.data.error || I18N.t('common.failed'))}</p>`; return; }
    const rows = r.data.errors || [];
    el.innerHTML = `<div style="font-size:14px;color:var(--muted);margin-bottom:6px">${I18N.t('admin.last24h', { count: Number(r.data.last_24h) })}</div>` +
      (rows.length ? rows.map((e) => `<div style="padding:6px 0;border-bottom:1px solid var(--border);font-size:14px">
        <span style="color:#f87171">${WE.esc(e.message)}</span>
        <span style="color:var(--muted)"> · ${WE.esc(e.path || '')} · ${WE.esc(e.created_at || '')}</span>
      </div>`).join('') : I18N.t('admin.noErrors'));
  }

  async function boot() {
    if (!WE.getToken()) return (location.href = '/admin-login');
    const stats = await loadStats();
    if (!stats) {
      const r = await WE.api('/api/admin/stats');
      if (r.data && r.data.code === 'ADMIN_2FA_REQUIRED') return setup2fa();
      return showGuard(`<p>${WE.esc((r.data && r.data.error) || I18N.t('admin.forbidden'))}</p><a class="btn" href="/admin-login">${I18N.t('admin.adminLogin')}</a>`);
    }
    showContent();
    loadDisputes(); loadBurns(); loadAudit(); loadUsers(); loadKyc(); loadErrors();
  }

  document.getElementById('dispute-refresh')?.addEventListener('click', loadDisputes);
  document.getElementById('backup-btn')?.addEventListener('click', async () => {
    const r = await WE.api('/api/admin/backup');
    WE.say('backup-msg', r.ok ? I18N.t('admin.backupDone', { count: r.data.users }) : r.data.error || I18N.t('common.failed'), r.ok);
  });
  document.getElementById('admin-logout')?.addEventListener('click', WE.logout);
  document.addEventListener('DOMContentLoaded', boot);
})();
