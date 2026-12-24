// Daily reward: one claim per Cairo day (UTC+2). The server owns the rule;
// this file only shows the wait, the ring and the claim button.
(() => {
  const btn = document.getElementById('claim-btn');
  const txt = document.getElementById('timer-text');
  const ring = document.getElementById('reward-ring-fg');
  const cd = document.getElementById('reward-countdown');
  const stateEl = document.getElementById('reward-state');
  const todayEl = document.getElementById('reward-today');
  const ringWrap = document.querySelector('.reward-ring-wrap');
  const AMOUNT_KEY = 'we_reward_amount';
  if (!btn) return;

  const CLAIM_KEY = 'we_reward_claim';
  const DAY_MS = 24 * 3600 * 1000;
  const CIRC = 2 * Math.PI * 60;
  const WAIT_S = 15;
  let tick = null;
  let busy = false;

  // Cairo is UTC+2 all year, the same rule the server uses for the day key
  const cairo = () => new Date(Date.now() + 2 * 3600 * 1000);
  const dayKey = () => {
    const c = cairo();
    return `${c.getUTCFullYear()}-${String(c.getUTCMonth() + 1).padStart(2, '0')}-${String(c.getUTCDate()).padStart(2, '0')}`;
  };
  const nextReset = () => {
    const c = cairo();
    const midnightUtc = Date.UTC(c.getUTCFullYear(), c.getUTCMonth(), c.getUTCDate() + 1, 0, 0, 0);
    return midnightUtc - 2 * 3600 * 1000;
  };
  const claimedToday = () => {
    try { return localStorage.getItem(CLAIM_KEY) === dayKey(); } catch { return false; }
  };
  const markClaimed = () => {
    try { localStorage.setItem(CLAIM_KEY, dayKey()); } catch {}
  };

  function paint() {
    const left = Math.max(0, nextReset() - Date.now());
    const h = Math.floor(left / 3600000);
    const m = Math.floor((left % 3600000) / 60000);
    const s = Math.floor((left % 60000) / 1000);
    const hhmmss = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    if (cd) cd.textContent = hhmmss;
    if (ring) {
      ring.style.strokeDasharray = String(CIRC);
      ring.style.strokeDashoffset = String(CIRC * (1 - left / DAY_MS));
    }
    if (claimedToday()) {
      // the ring already shows the wait, so the button would only repeat it
      if (ringWrap) ringWrap.hidden = false;
      btn.hidden = true;
      btn.disabled = true;
      btn.classList.remove('is-ready');
      if (stateEl) stateEl.textContent = I18N.t('reward.claimedToday');
    } else {
      // the ring is a wait clock: while the reward is available the button is
      // the only thing to show, so the two never contradict each other
      if (ringWrap) ringWrap.hidden = !busy;
      btn.hidden = false;
      btn.disabled = busy;
      btn.classList.toggle('is-ready', !busy);
      btn.textContent = busy ? I18N.t('reward.waiting', { n: WAIT_S }) : I18N.t('reward.claim');
      if (stateEl) stateEl.textContent = I18N.t('reward.ready');
    }
  }

  // the amount halves as the rewards pool drains, so it is never hardcoded:
  // it comes from the last claim the server confirmed
  function paintToday(amount) {
    if (!todayEl) return;
    const n = Number(amount);
    todayEl.textContent = n > 0 ? I18N.t('index.reward.today', { amount: WE.money(n) }) : I18N.t('index.reward.todayPool');
  }

  function startTicking() {
    clearInterval(tick);
    paint();
    tick = setInterval(paint, 1000);
  }

  async function claim() {
    if (busy || claimedToday()) return;
    if (!WE.getToken()) return (location.href = '/login');
    busy = true;
    paint();
    await WE.api('/api/economy/daily-reward/start', { method: 'POST', body: {} });
    let left = WAIT_S;
    await new Promise((resolve) => {
      const t = setInterval(() => {
        left -= 1;
        if (left <= 0) { clearInterval(t); resolve(); return; }
        btn.textContent = I18N.t('reward.waiting', { n: left });
        if (txt) txt.textContent = I18N.t('reward.waiting', { n: left });
      }, 1000);
    });
    const adProof = `ad_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const r = await WE.api('/api/economy/daily-reward', { method: 'POST', body: { adProof } });
    busy = false;
    if (r.ok) {
      markClaimed();
      if (r.data && r.data.reward) {
        try { localStorage.setItem(AMOUNT_KEY, String(r.data.reward)); } catch {}
        paintToday(r.data.reward);
      }
      if (txt) txt.textContent = I18N.t('js.reward.claimed', { balance: WE.money(r.data.balance) });
      paint();
      WE.paintBalance();
      return;
    }
    const err = (r.data && r.data.error) || '';
    if (/already claimed/i.test(err)) markClaimed();
    if (txt) txt.textContent = err || I18N.t('js.reward.claimFailed');
    paint();
  }

  btn.addEventListener('click', claim);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) paint(); });

  // this script runs before js/i18n.js, so the first paint waits for the
  // dictionary to exist; otherwise the labels show raw keys
  function start() {
    startTicking();
    let cached = 0;
    try { cached = Number(localStorage.getItem(AMOUNT_KEY)) || 0; } catch {}
    paintToday(cached);
    let tries = 0;
    const again = setInterval(() => {
      tries += 1;
      if (I18N.t('reward.claim') !== 'reward.claim' || tries > 20) { clearInterval(again); paint(); }
    }, 100);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
