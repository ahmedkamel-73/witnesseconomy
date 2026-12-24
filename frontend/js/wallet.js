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
    if (stEl && st.ok) stEl.textContent = WE.money(st.data.active_total); // the markup prints the unit

    const led = await WE.api('/api/balance/ledger');
    if (led.ok) {
      const target = document.getElementById('wallet-burns');
      if (target) {
        const rows = (led.data.entries || []).slice(0, 15);
        // the ledger returns a machine kind; show the reader's word for it and
        // fall back to the raw kind for anything new the server adds
        const label = (kind) => {
          const k = `tx.${kind}`;
          const t = I18N.t(k);
          return t === k ? kind : t;
        };
        const when = (iso) => {
          if (!iso) return '';
          const d = new Date(iso);
          return isNaN(d) ? '' : d.toLocaleDateString(I18N.lang || undefined, { day: '2-digit', month: '2-digit' });
        };
        target.innerHTML = rows.length
          ? rows.map((e) => `<div style="display:flex;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid var(--border);font-size:14px"><span>${WE.esc(label(e.kind))}</span><span style="display:flex;gap:10px;flex:0 0 auto"><span style="color:var(--muted)">${WE.esc(when(e.created_at))}</span><span style="color:${e.delta < 0 ? '#f87171' : 'var(--gold)'}">${e.delta > 0 ? '+' : ''}${WE.money(e.delta)}</span></span></div>`).join('')
          : I18N.t('wallet.noEntries');
      }
    }
  }
  document.getElementById('wallet-stake-btn')?.addEventListener('click', () => (location.href = '/staking'));
  document.addEventListener('DOMContentLoaded', load);
})();
