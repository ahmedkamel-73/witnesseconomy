// Token factory: list, create, transfer.
(() => {
  const listEl = document.getElementById('token-list');
  const emptyEl = document.getElementById('token-empty');

  async function load() {
    if (!listEl) return;
    const r = await WE.api('/api/tokens/list', { auth: false });
    if (!r.ok) { listEl.innerHTML = `<p>${WE.esc(r.data.error || 'فشل')}</p>`; return; }
    const tokens = r.data.tokens || [];
    if (emptyEl) emptyEl.style.display = tokens.length ? 'none' : 'block';
    listEl.innerHTML = tokens.map((t) => `
      <div class="card">
        <div style="display:flex;justify-content:space-between"><b>${WE.esc(t.name)}</b><span class="badge">${WE.esc(t.symbol)}</span></div>
        <div style="font-size:13px;color:var(--muted);margin-top:6px">
          المعروض ${WE.money(t.total_supply)} · ${WE.esc(t.holders)} حامل · ${WE.esc(t.creator)}
        </div>
      </div>`).join('');
  }

  async function create() {
    if (!WE.requireLogin()) return;
    const name = (document.getElementById('token-name') || {}).value || '';
    const symbol = (document.getElementById('token-symbol') || {}).value || '';
    const total_supply = Number((document.getElementById('token-supply') || {}).value || 0);
    const description = (document.getElementById('token-desc') || {}).value || '';
    const r = await WE.api('/api/tokens/create', { method: 'POST', body: { name, symbol, total_supply, description } });
    if (!r.ok) return WE.say('token-msg', r.data.error || 'فشل');
    WE.say('token-msg', `تم إنشاء ${WE.esc(r.data.symbol)} و المعروض كله في محفظتك`, true);
    WE.paintBalance();
    load();
  }

  document.getElementById('token-refresh')?.addEventListener('click', load);
  document.getElementById('token-create')?.addEventListener('click', create);
  document.addEventListener('DOMContentLoaded', load);
})();
