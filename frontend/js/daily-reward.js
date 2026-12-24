// Daily reward: 1 MSC per Cairo day. Timer is checked server side.
(() => {
  const btn = document.getElementById('claim-btn');
  const startBtn = document.getElementById('start-timer-btn');
  const bar = document.getElementById('progress-bar');
  const txt = document.getElementById('timer-text');
  if (!btn && !startBtn) return;

  let tick = null;

  function setProgress(pct) { if (bar) bar.style.width = `${Math.min(100, pct)}%`; }

  async function begin() {
    if (!WE.getToken()) return (location.href = '/login');
    const r = await WE.api('/api/economy/daily-reward/start', { method: 'POST', body: {} });
    if (!r.ok) return (txt.textContent = r.data.error || I18N.t('js.reward.startFailed'));
    const startedAt = Date.now();
    if (startBtn) startBtn.style.display = 'none';
    if (btn) { btn.style.display = 'block'; btn.disabled = true; btn.textContent = I18N.t('js.reward.wait15'); }
    clearInterval(tick);
    tick = setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      setProgress((elapsed / 15) * 100);
      if (txt) txt.textContent = elapsed < 15 ? I18N.t('js.reward.seconds', { n: 15 - elapsed }) : I18N.t('js.reward.ready');
      if (elapsed >= 15) {
        clearInterval(tick);
        if (btn) { btn.disabled = false; btn.textContent = I18N.t('js.reward.claim'); }
      }
    }, 250);
  }

  async function claim() {
    if (!WE.getToken()) return (location.href = '/login');
    const adProof = `ad_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const r = await WE.api('/api/economy/daily-reward', { method: 'POST', body: { adProof } });
    if (!r.ok) return (txt.textContent = r.data.error || I18N.t('js.reward.claimFailed'));
    if (txt) txt.textContent = I18N.t('js.reward.claimed', { balance: WE.money(r.data.balance) });
    if (btn) { btn.disabled = true; btn.textContent = I18N.t('js.reward.done'); }
    WE.paintBalance();
  }

  startBtn?.addEventListener('click', begin);
  btn?.addEventListener('click', claim);
})();
