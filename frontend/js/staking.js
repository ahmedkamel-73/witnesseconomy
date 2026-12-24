// Staking: 7d / 30d / 90d at 12% APY, minimum 30 MSC.
(() => {
  const listEl = document.getElementById('stake-list');
  const rewardEl = document.getElementById('stake-rewards');

  async function load() {
    if (!listEl) return;
    if (!WE.getToken()) { listEl.textContent = 'سجل دخول الأول'; return; }
    const r = await WE.api('/api/staking/mine');
    if (!r.ok) { listEl.textContent = r.data.error || 'فشل التحميل'; return; }
    const stakes = r.data.stakes || [];
    if (rewardEl) rewardEl.textContent = `${WE.money(r.data.active_total)} MSC`;
    if (!stakes.length) { listEl.textContent = 'مفيش stakes لسه'; return; }
    listEl.innerHTML = stakes.map((s) => {
      const canUnstake = s.status === 'active' && new Date(s.unlock_at) <= new Date();
      return `<div class="card" style="margin:8px 0;padding:12px">
        <div style="display:flex;justify-content:space-between"><b>${WE.money(s.amount)} MSC</b><span class="badge">${WE.esc(s.period)}</span></div>
        <div style="font-size:12px;color:var(--muted)">${WE.esc(s.status)} · unlock ${WE.esc((s.unlock_at || '').slice(0, 10))}${s.reward ? ` · reward ${WE.money(s.reward)}` : ''}</div>
        ${canUnstake ? `<button class="btn" style="margin-top:8px" data-unstake="${Number(s.id)}">فك الـstake</button>` : ''}
      </div>`;
    }).join('');
    listEl.querySelectorAll('[data-unstake]').forEach((b) => {
      b.onclick = async () => {
        const rr = await WE.api('/api/staking/unstake', { method: 'POST', body: { stakeId: Number(b.dataset.unstake) } });
        if (!rr.ok) return alert(rr.data.error || 'فشل');
        alert(`تم الفك، المكافأة ${WE.money(rr.data.reward)} MSC`);
        WE.paintBalance(); load();
      };
    });
  }

  async function stake() {
    if (!WE.requireLogin()) return;
    const amount = Number((document.getElementById('stake-amount') || {}).value || 0);
    const period = (document.getElementById('stake-days') || {}).value || '30d';
    const r = await WE.api('/api/staking/stake', { method: 'POST', body: { amount, period } });
    if (!r.ok) return WE.say('stake-msg', r.data.error || 'فشل');
    WE.say('stake-msg', `تم ربط ${WE.money(amount)} MSC لحد ${WE.esc((r.data.unlock_at || '').slice(0, 10))}`, true);
    WE.paintBalance(); load();
  }

  document.getElementById('stake-btn')?.addEventListener('click', stake);
  document.addEventListener('DOMContentLoaded', load);
})();
