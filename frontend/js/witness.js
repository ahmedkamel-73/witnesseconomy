// Witness dashboard: open disputes a witness can vote on.
(() => {
  const listEl = document.getElementById('witness-disputes');
  const emptyEl = document.getElementById('witness-empty');
  const statsEl = document.getElementById('witness-stats');

  async function load() {
    if (!listEl) return;
    if (!WE.getToken()) { listEl.textContent = I18N.t('common.loginFirst'); return; }
    const r = await WE.api('/api/disputes/open');
    if (!r.ok) { listEl.textContent = r.data.error || I18N.t('common.failed'); return; }
    const rows = r.data.disputes || [];
    if (statsEl) statsEl.textContent = r.data.is_witness ? I18N.t('witness.isWitness') : I18N.t('witness.notWitness');
    if (emptyEl) emptyEl.style.display = rows.length ? 'none' : 'block';
    listEl.innerHTML = rows.map((d) => `
      <div class="card" style="margin:8px 0;padding:12px">
        <div><b>${I18N.t('witness.disputeLine', { id: Number(d.id), amount: WE.money(d.amount) })}</b></div>
        <div style="font-size:14px;color:var(--muted)">${I18N.t('witness.reasonLine', { reason: WE.esc(d.reason), votes: WE.esc(d.votes) })}</div>
        <div style="display:flex;gap:8px;margin-top:8px">
          <button class="btn" data-vote="${Number(d.id)}" data-side="buyer">${I18N.t('common.forBuyer')}</button>
          <button class="btn btn-outline" data-vote="${Number(d.id)}" data-side="seller">${I18N.t('common.forSeller')}</button>
        </div>
      </div>`).join('');
    listEl.querySelectorAll('[data-vote]').forEach((b) => {
      b.onclick = async () => {
        const rr = await WE.api('/api/disputes/vote', { method: 'POST', body: { disputeId: Number(b.dataset.vote), vote: b.dataset.side } });
        alert(rr.ok ? I18N.t('dispute.voteSaved') : rr.data.error || I18N.t('common.failed'));
        load();
      };
    });
  }

  document.getElementById('witness-join')?.addEventListener('click', () => alert(I18N.t('witness.joinHint')));
  document.addEventListener('DOMContentLoaded', load);
})();
