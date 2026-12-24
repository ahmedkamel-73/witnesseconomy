// Wallet: balance, escrow, ledger, tokens, burns.
(() => {
  async function load() {
    if (!WE.getToken()) return;
    const b = await WE.api('/api/balance');
    if (b.ok) {
      const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      set('wallet-balance', `${WE.money(b.data.balance)} MSC`);
      set('wallet-available', `${WE.money(b.data.available)} MSC`);
      set('wallet-reserved', `${WE.money(b.data.in_escrow)} MSC`);
      const tokensEl = document.getElementById('wallet-tokens');
      if (tokensEl) {
        const list = b.data.tokens || [];
        tokensEl.innerHTML = list.length
          ? list.map((t) => `<div style="padding:6px 0">${WE.esc(t.name)} (${WE.esc(t.symbol)}): <b>${WE.money(t.balance)}</b></div>`).join('')
          : I18N.t('wallet.noTokens');
      }
    }

    const st = await WE.api('/api/staking/mine');
    const stEl = document.getElementById('wallet-staking');
    if (stEl && st.ok) stEl.textContent = `${WE.money(st.data.active_total)} MSC`;

    const led = await WE.api('/api/balance/ledger');
    if (led.ok) {
      const target = document.getElementById('wallet-burns');
      if (target) {
        const rows = (led.data.entries || []).slice(0, 15);
        target.innerHTML = rows.length
          ? rows.map((e) => `<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border);font-size:14px"><span>${WE.esc(e.kind)}</span><span style="color:${e.delta < 0 ? '#f87171' : 'var(--gold)'}">${e.delta > 0 ? '+' : ''}${WE.money(e.delta)}</span></div>`).join('')
          : I18N.t('wallet.noEntries');
      }
    }
  }
  document.getElementById('wallet-stake-btn')?.addEventListener('click', () => (location.href = '/staking'));
  document.addEventListener('DOMContentLoaded', load);
})();
