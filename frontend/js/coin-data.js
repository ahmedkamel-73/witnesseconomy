// Coin data page: public supply figures polled every five seconds, the supply
// distribution pie, and two time series built from measurements this browser
// has stored. Presentation only: no wallet or account calls.
(() => {
  const API = '/api/economy/supply';
  const PUBLIC_API = '/api/economy/public';
  const POLL = 5000;
  const T = (k, v) => (window.I18N ? I18N.t(k, v) : k);
  const NA = () => T('coin.unavailable');

  const fmt = (n) => {
    if (n === null || n === undefined || n === '') return null;
    const v = Number(n);
    if (!isFinite(v)) return null;
    return new Intl.NumberFormat('en-US', { maximumFractionDigits: 6, useGrouping: true }).format(v);
  };
  const msc = (n) => {
    const s = fmt(n);
    return s === null ? NA() : `${s} MSC`;
  };
  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  const clock = () =>
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).format(new Date());

  const PALETTE = ['#d4af37', '#b8941f', '#22c55e', '#3b82f6', '#8b5cf6', '#ef4444', '#f59e0b', '#14b8a6', '#a3a3a3', '#e879f9', '#64748b'];

  let supplyChart = null;
  let lastData = null;

  // ---- charts --------------------------------------------------------------
  function baseOptions(extra) {
    return Object.assign({
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: {
        legend: { display: false },
        tooltip: { rtl: I18N && I18N.dir === 'rtl' }
      },
      scales: {
        x: { ticks: { color: '#a3a3a3', font: { size: 14 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 6 }, grid: { color: '#1c1c1c' } },
        y: { beginAtZero: true, ticks: { color: '#a3a3a3', font: { size: 14 } }, grid: { color: '#1c1c1c' } }
      }
    }, extra || {});
  }

  function supplySlices(d) {
    const rows = [
      ['coin.rewardsPool', d.rewards_pool],
      ['coin.witnessesPool', d.witnesses_pool],
      ['coin.reservePool', d.reserve_pool],
      ['coin.treasury', d.treasury],
      ['coin.devPool', d.dev_pool],
      ['coin.escrow', d.escrow],
      ['coin.witnessHold', d.witness_hold],
      ['coin.staked', d.stake_pool],
      ['coin.circulating', d.circulating],
      ['coin.burned', d.burned],
      ['coin.remaining', d.remaining_to_mint]
    ];
    return rows
      .map(([key, value]) => ({ label: T(key), value: Number(value) }))
      .filter((r) => isFinite(r.value) && r.value > 0);
  }

  function drawSupply(d) {
    const canvas = document.getElementById('chart-supply');
    if (!canvas || !window.Chart) return;
    const slices = supplySlices(d);
    if (supplyChart) {
      supplyChart.data.labels = slices.map((s) => s.label);
      supplyChart.data.datasets[0].data = slices.map((s) => s.value);
      supplyChart.update('none');
      return;
    }
    supplyChart = new Chart(canvas, {
      type: 'doughnut',
      data: {
        labels: slices.map((s) => s.label),
        datasets: [{
          data: slices.map((s) => s.value),
          backgroundColor: slices.map((s, i) => PALETTE[i % PALETTE.length]),
          borderColor: '#111',
          borderWidth: 2
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        cutout: '52%',
        plugins: {
          legend: { position: 'bottom', labels: { color: '#a3a3a3', boxWidth: 14, padding: 12, font: { size: 14 } } },
          tooltip: {
            rtl: I18N && I18N.dir === 'rtl',
            callbacks: { label: (ctx) => `${ctx.label}: ${msc(ctx.parsed)}` }
          }
        }
      }
    });
  }

  // ---- values --------------------------------------------------------------
  function render(d) {
    lastData = d;
    setText('v-minted', msc(d.minted));
    setText('v-circ', msc(d.circulating));
    setText('v-burned', msc(d.burned));
    setText('v-escrow', msc(d.escrow));
    setText('v-whold', msc(d.witness_hold));
    setText('v-staked', msc(d.stake_pool));
    setText('v-cap', msc(d.cap));
    setText('v-remaining', msc(d.remaining_to_mint));
    setText('p-rewards', msc(d.rewards_pool));
    setText('p-witnesses', msc(d.witnesses_pool));
    setText('p-reserve', msc(d.reserve_pool));
    setText('p-dev', msc(d.dev_pool));
    setText('p-treasury', msc(d.treasury));
    setText('p-accounts', fmt(d.accounts) === null ? NA() : fmt(d.accounts));
    setText('p-transfers', fmt(d.transfers) === null ? NA() : fmt(d.transfers));
    renderMovements(d.movements);
    const meta = document.getElementById('coin-meta');
    if (meta) meta.textContent = `${T('coin.updated', { time: clock() })} · ${T('coin.auto')}`;
    const status = document.getElementById('coin-status');
    if (status) status.textContent = '';
    drawSupply(d);
  }

  const dayOf = (t) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));

  const kindLabel = (kind) => {
    const key = 'tx.' + kind;
    const label = T(key);
    return label === key ? String(kind).replace(/_/g, ' ') : label;
  };

  const asUtc = (v) => {
    const s = String(v || '').trim();
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s.replace(' ', 'T') + 'Z';
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(s)) return s + 'Z';
    return s;
  };

  const stamp = (iso) => {
    const t = Date.parse(asUtc(iso));
    if (!isFinite(t)) return '';
    const opts = { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hour12: false };
    if (dayOf(t) !== dayOf(Date.now())) {
      opts.day = '2-digit';
      opts.month = '2-digit';
    }
    return new Intl.DateTimeFormat('en-GB', opts).format(new Date(t));
  };

  function renderMovements(list) {
    const box = document.getElementById('coin-movements');
    if (!box) return;
    if (!Array.isArray(list) || !list.length) {
      box.className = 'coin-empty';
      box.textContent = NA();
      return;
    }
    box.className = 'coin-rows';
    box.innerHTML = list.slice(0, 20).map((m) => `
      <div class="coin-row">
        <span>${kindLabel(m.kind)}</span>
        <b>${msc(m.amount)}</b>
        <span class="coin-time">${stamp(m.at)}</span>
      </div>`).join('');
  }

  async function loadPublic() {
    try {
      const res = await fetch(PUBLIC_API + '?t=' + Date.now(), { headers: { 'Cache-Control': 'no-cache' } });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      if (!data || typeof data !== 'object' || data.error) throw new Error('bad payload');
      if (lastData) render(Object.assign({}, lastData, data));
    } catch {
      // counts and movements stay "غير متاح" until the endpoint answers
    }
  }

  async function load() {
    try {
      const res = await fetch(`${API}?t=${Date.now()}`, { headers: { 'Cache-Control': 'no-cache' } });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      if (!data || typeof data !== 'object') throw new Error('bad payload');
      render(data);
    } catch (err) {
      const status = document.getElementById('coin-status');
      if (status) status.textContent = T('coin.errLoad');
    }
  }

  let timer = null;
  function start() {
    if (timer) return;
    timer = setInterval(() => { load(); loadPublic(); }, POLL);
  }
  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop();
    else {
      load();
      loadPublic();
      start();
    }
  });

  load().then(loadPublic);
  start();
})();
