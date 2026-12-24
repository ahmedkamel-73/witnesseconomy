// Token factory: list, create, transfer.
(() => {
  const listEl = document.getElementById('token-list');
  const emptyEl = document.getElementById('token-empty');

  async function load() {
    if (!listEl) return;
    const r = await WE.api('/api/tokens/list', { auth: false });
    if (!r.ok) { listEl.innerHTML = `<p>${WE.esc(r.data.error || I18N.t('common.failed'))}</p>`; return; }
    const tokens = r.data.tokens || [];
    if (emptyEl) emptyEl.style.display = tokens.length ? 'none' : 'block';
    listEl.innerHTML = tokens.map((t) => `
      <div class="card">
        <div style="display:flex;justify-content:space-between"><b>${WE.esc(t.name)}</b><span class="badge">${WE.esc(t.symbol)}</span></div>
        <div style="font-size:14px;color:var(--muted);margin-top:6px">
          ${I18N.t('tokens.supplyLine', { supply: WE.money(t.total_supply), holders: WE.esc(t.holders), creator: WE.esc(t.creator) })}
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
    if (!r.ok) return WE.say('token-msg', r.data.error || I18N.t('common.failed'));
    WE.say('token-msg', I18N.t('tokens.created', { symbol: WE.esc(r.data.symbol) }), true);
    WE.paintBalance();
    load();
  }

  document.getElementById('token-refresh')?.addEventListener('click', load);
  document.getElementById('token-create')?.addEventListener('click', create);
  document.addEventListener('DOMContentLoaded', load);
})();
