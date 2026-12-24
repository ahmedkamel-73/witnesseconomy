// السوق — the products marketplace pages (home, product, new listing, order).
// One file, four screens: each block runs only when its container exists.
(() => {
  const CATS = ['electronics', 'mobiles', 'clothing', 'home_food', 'home_supplies', 'books', 'sports', 'kids', 'services'];
  const t = (k, v) => (window.I18N ? I18N.t(k, v) : k);
  const esc = (s) => WE.esc(s);
  const money = (n) => WE.money(n);
  const page = location.pathname.replace(/\/+$/, '');
  const qs = new URLSearchParams(location.search);
  const BOX = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5 12 4l9 4.5v7L12 20l-9-4.5z"/><path d="M3 8.5 12 13l9-4.5M12 13v7"/></svg>';
  const MONTHS = {
    ar: ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'],
    en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
    fr: ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'],
    tr: ['Oca', 'Şub', 'Mar', 'Nis', 'May', 'Haz', 'Tem', 'Ağu', 'Eyl', 'Eki', 'Kas', 'Ara'],
    ur: ['جنوری', 'فروری', 'مارچ', 'اپریل', 'مئی', 'جون', 'جولائی', 'اگست', 'ستمبر', 'اکتوبر', 'نومبر', 'دسمبر'],
    id: ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'],
  };
  const lang = () => (window.I18N && I18N.lang) || 'ar';
  const p2 = (n) => String(n).padStart(2, '0');
  function fmtDate(v) {
    if (!v) return '-';
    const d = new Date(String(v).replace(' ', 'T') + (String(v).includes('Z') ? '' : 'Z'));
    if (isNaN(d)) return String(v);
    const m = (MONTHS[lang()] || MONTHS.en)[d.getMonth()];
    return `${d.getDate()} ${m} ${d.getFullYear()} · ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  }
  const imgUrl = (key) => (key ? `/api/market/image/${encodeURIComponent(key)}` : '');
  const thumb = (key, cls) => (key
    ? `<img src="${imgUrl(key)}" alt="" loading="lazy">`
    : BOX);

  function gateHtml(v, opts = {}) {
    const missing = (v && v.missing) || [];
    const ok = (k) => (missing.includes(k) ? 'no' : 'ok');
    const mark = (k) => (missing.includes(k) ? '✗' : '✓');
    return `
      <b>${t('shop.gateTitle')}</b>
      <ul>
        <li class="${ok('kyc')}">${mark('kyc')} ${t('shop.gateKyc')}</li>
        <li class="${ok('witness')}">${mark('witness')} ${t('shop.gateWitness')}</li>
        <li class="${ok('stake')}">${mark('stake')} ${t('shop.gateStake', { n: (v && v.min_stake) || 30 })}</li>
      </ul>
      <p style="margin:8px 0 0;color:var(--muted)">${t('shop.gateNoExtraHold')}</p>
      ${opts.cta ? `<p style="margin:8px 0 0"><a href="/witness-dashboard" style="color:var(--gold)">${t('shop.gateCta')}</a></p>` : ''}`;
  }

  // ---------- home ----------
  const grid = document.getElementById('grid');
  if (grid) {
    const chipsEl = document.getElementById('chips');
    const emptyEl = document.getElementById('empty');
    const qEl = document.getElementById('q');
    let category = 'all';
    let timer = null;

    function chips() {
      const items = [{ key: 'all', label: t('shop.cat.all') }].concat(CATS.map((c) => ({ key: c, label: t(`shop.cat.${c}`) })));
      chipsEl.innerHTML = items.map((c) => `<button type="button" class="mkt-chip${c.key === category ? ' on' : ''}" data-c="${c.key}">${esc(c.label)}</button>`).join('');
      chipsEl.querySelectorAll('[data-c]').forEach((b) => {
        b.onclick = () => { category = b.dataset.c; chips(); load(); };
      });
    }

    function card(p) {
      const left = Math.max(Number(p.quantity) - Number(p.sold), 0);
      return `<a class="mkt-card" href="/market-product?id=${Number(p.id)}">
        <div class="mkt-thumb">${thumb(p.image_key)}</div>
        <div class="mkt-body">
          <div class="mkt-title">${esc(p.title)}</div>
          <div class="mkt-price">${money(p.price_msc)} MSC</div>
          <div class="mkt-meta"><span>${esc(p.seller)} <span class="mkt-star">★</span> ${(Number(p.seller_rep) / 20 || 0).toFixed(1)}</span><span>${esc(p.city || '')}</span></div>
        </div>
      </a>`;
    }

    async function load() {
      const q = (qEl && qEl.value || '').trim();
      const params = new URLSearchParams();
      if (category !== 'all') params.set('category', category);
      if (q) params.set('q', q);
      const r = await WE.api(`/api/market/products?${params.toString()}`, { auth: false });
      const list = (r.ok && r.data.products) || [];
      grid.innerHTML = list.map(card).join('');
      if (emptyEl) emptyEl.hidden = list.length > 0;
    }

    async function gate() {
      const box = document.getElementById('gate');
      if (!box || !WE.getToken()) return;
      const r = await WE.api('/api/market/eligibility');
      if (!r.ok) return;
      if (r.data.eligible) { box.hidden = true; return; }
      box.innerHTML = gateHtml(r.data, { cta: true });
      box.hidden = false;
    }

    if (qEl) qEl.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(load, 300); });
    document.getElementById('refresh')?.addEventListener('click', (e) => { e.preventDefault(); load(); });
    document.getElementById('add-btn')?.addEventListener('click', (e) => {
      e.preventDefault();
      if (!WE.requireLogin()) return;
      location.href = '/market-new';
    });
    document.addEventListener('DOMContentLoaded', () => { chips(); load(); gate(); });
  }

  // ---------- product ----------
  const root = document.getElementById('root');
  if (root && page.endsWith('market-product')) {
    const id = Number(qs.get('id'));
    const stars = (rep) => (Number(rep) / 20 || 0).toFixed(1);

    async function loadProduct() {
      if (!id) { root.innerHTML = `<div class="mkt-empty">${t('shop.notFound')}</div>`; return; }
      const r = await WE.api(`/api/market/products/get?id=${id}`, { auth: !!WE.getToken() });
      if (!r.ok) { root.innerHTML = `<div class="mkt-empty">${esc(r.data.error || t('shop.notFound'))}</div>`; return; }
      const p = r.data.product;
      const s = r.data.seller;
      const v = r.data.viewer || {};
      const soldOut = p.available <= 0;
      const blocked = !v.eligible && !v.is_owner;
      root.innerHTML = `
        <div class="mkt-gallery"><div class="mkt-shot">${thumb(p.image_key)}</div></div>
        <h1 class="mkt-h1">${esc(p.title)}</h1>
        <div class="mkt-price-lg">${money(p.price_msc)} MSC</div>
        <div class="mkt-pills">
          <span class="mkt-pill gold">${t('shop.qtyLeft', { n: p.available })}</span>
          <span class="mkt-pill">${p.delivery === 'hand' ? t('shop.hand') : t('shop.shipping')}</span>
          ${p.city ? `<span class="mkt-pill">${esc(p.city)}</span>` : ''}
        </div>
        <p class="mkt-desc">${esc(p.description || '')}</p>
        <div class="mkt-seller">
          <div class="mkt-avatar">${esc((s.username || '?').slice(0, 1))}</div>
          <div class="who">
            <b>${esc(s.username)}</b>
            <span><span class="mkt-star">★</span> ${stars(s.reputation)} · ${t('shop.deals', { n: s.deals })} · ${t('shop.since', { d: fmtDate(s.since).split(' · ')[0] })}</span>
            ${Number(s.kyc) >= 1 ? `<span class="mkt-verified">${t('shop.verified')}</span>` : ''}
          </div>
        </div>
        <div class="mkt-kv">
          <div><span>${t('shop.quantity')}</span><b>${t('shop.qtyLeft', { n: p.available })}</b></div>
          <div><span>${t('shop.delivery')}</span><b>${p.delivery === 'hand' ? t('shop.hand') : t('shop.shipping')}</b></div>
          ${p.city ? `<div><span>${t('shop.pickup')}</span><b>${esc(p.city)}</b></div>` : ''}
        </div>
        <div class="mkt-gate">
          <b>${t('shop.escrowTitle')}</b>
          <p style="margin:8px 0 0;color:var(--muted)">${t('shop.escrowNote', { h: 24 })}</p>
        </div>
        ${blocked ? `<div class="mkt-gate" id="gate-box">${gateHtml(v, { cta: true })}</div>` : ''}
        <div class="mkt-actions">
          ${v.is_owner
            ? `<button class="btn" type="button" disabled style="opacity:.55">${t('shop.ownListing')}</button>`
            : `<button class="btn" id="buy" type="button" ${soldOut || blocked ? 'disabled style="opacity:.55"' : ''}>${soldOut ? t('shop.soldOut') : t('shop.buyWithEscrow')}</button>`}
          ${v.is_owner ? '' : `<button class="btn-outline btn" id="ask" type="button">${t('shop.askSeller')}</button>`}
        </div>
        <p class="mkt-foot">${t('shop.directNote')}</p>`;

      document.getElementById('buy')?.addEventListener('click', () => buy(p));
      document.getElementById('ask')?.addEventListener('click', () => ask(p));
    }

    async function buy(p) {
      if (!WE.requireLogin()) return;
      let qty = 1;
      if (p.available > 1) {
        const ans = window.prompt(t('shop.howMany', { n: p.available }), '1');
        if (ans === null) return;
        qty = Math.max(1, Math.min(Math.trunc(Number(ans)) || 1, p.available));
      }
      const btn = document.getElementById('buy');
      if (btn) { btn.disabled = true; btn.textContent = t('shop.working'); }
      const r = await WE.api('/api/market/orders/create', { method: 'POST', body: { productId: p.id, quantity: qty, idempotencyKey: `mkt-${p.id}-${Date.now()}` } });
      if (!r.ok) {
        if (btn) { btn.disabled = false; btn.textContent = t('shop.buyWithEscrow'); }
        alert(r.data.error === 'MARKET_GATE' ? t('shop.gateBlocked') : (r.data.error || t('shop.failed')));
        return;
      }
      location.href = `/market-order?id=${r.data.orderId}`;
    }

    async function ask(p) {
      if (!WE.requireLogin()) return;
      const q = window.prompt(t('shop.askPrompt'));
      if (!q) return;
      const r = await WE.api('/api/market/ask', { method: 'POST', body: { productId: p.id, question: q } });
      alert(r.ok ? t('shop.askSent') : (r.data.error || t('shop.failed')));
    }

    document.addEventListener('DOMContentLoaded', loadProduct);
  }

  // ---------- new listing ----------
  const form = document.getElementById('form');
  if (form) {
    const catEl = document.getElementById('category');
    const photoEl = document.getElementById('photo');
    const prev = document.getElementById('preview');

    function fillCats() {
      catEl.innerHTML = CATS.map((c) => `<option value="${c}">${esc(t(`shop.cat.${c}`))}</option>`).join('');
    }
    function deliveryPick() {
      document.querySelectorAll('#delivery label').forEach((l) => {
        l.onclick = () => {
          document.querySelectorAll('#delivery label').forEach((x) => x.classList.remove('on'));
          l.classList.add('on');
          l.querySelector('input').checked = true;
        };
      });
    }
    photoEl?.addEventListener('change', () => {
      const f = photoEl.files && photoEl.files[0];
      if (!f) { prev.hidden = true; return; }
      if (f.size > 3 * 1024 * 1024) { alert(t('shop.photoTooBig')); photoEl.value = ''; return; }
      const url = URL.createObjectURL(f);
      prev.innerHTML = `<img src="${url}" alt="">`;
      prev.hidden = false;
    });

    async function gate() {
      const box = document.getElementById('gate');
      if (!WE.getToken()) { box.innerHTML = `<b>${t('shop.gateTitle')}</b><p style="margin:8px 0 0;color:var(--muted)">${t('shop.loginFirst')}</p>`; return; }
      const r = await WE.api('/api/market/eligibility');
      if (!r.ok) return;
      box.innerHTML = r.data.eligible ? gateHtml({ missing: [] }) : gateHtml(r.data, { cta: true });
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!WE.requireLogin()) return;
      const fd = new FormData();
      fd.append('title', document.getElementById('title').value.trim());
      fd.append('description', document.getElementById('description').value.trim());
      fd.append('category', catEl.value);
      fd.append('quantity', document.getElementById('quantity').value || '1');
      fd.append('price', document.getElementById('price').value || '0');
      fd.append('city', document.getElementById('city').value.trim());
      const dl = document.querySelector('#delivery input:checked');
      fd.append('delivery', dl ? dl.value : 'shipping');
      const f = photoEl.files && photoEl.files[0];
      if (f) fd.append('photo', f);
      const btn = document.getElementById('publish');
      btn.disabled = true;
      const r = await WE.api('/api/market/products/create', { method: 'POST', form: fd });
      btn.disabled = false;
      if (!r.ok) {
        WE.say('msg', r.data.error === 'MARKET_GATE' ? t('shop.gateBlocked') : (r.data.error || t('shop.failed')));
        return;
      }
      location.href = `/market-product?id=${r.data.productId}`;
    });

    document.addEventListener('DOMContentLoaded', () => { fillCats(); deliveryPick(); gate(); });
  }

  // ---------- order / escrow ----------
  if (root && page.endsWith('market-order')) {
    const id = Number(qs.get('id'));
    let tick = null;

    function step(cls, n, title, sub) {
      return `<li class="mkt-step ${cls}"><span class="mkt-dot">${n}</span><span class="txt"><b>${title}</b><span>${sub}</span></span></li>`;
    }

    function clock(seconds) {
      const s = Math.max(seconds, 0);
      return `${p2(Math.floor(s / 3600))}:${p2(Math.floor((s % 3600) / 60))}:${p2(s % 60)}`;
    }

    async function loadOrder() {
      if (!id) { root.innerHTML = `<div class="mkt-empty">${t('shop.notFound')}</div>`; return; }
      if (!WE.getToken()) { root.innerHTML = `<div class="mkt-empty">${t('shop.loginFirst')}</div>`; return; }
      const r = await WE.api(`/api/market/orders/get?id=${id}`);
      if (!r.ok) { root.innerHTML = `<div class="mkt-empty">${esc(r.data.error || t('shop.notFound'))}</div>`; return; }
      const o = r.data.order;
      const st = o.status;
      const heading = document.getElementById('heading');
      if (heading) heading.textContent = t('shop.orderN', { n: o.id });

      const s1 = 'done';
      const s2 = ['delivered', 'disputed', 'released'].includes(st) || o.delivered_at ? 'done' : '';
      const s3 = st === 'released' ? 'done' : (st === 'delivered' ? 'now' : (st === 'disputed' ? '' : ''));
      const s4 = st === 'released' ? 'now' : '';

      const steps = `<ul class="mkt-steps">
        ${step(s1, '✓', t('shop.stepHeld'), o.created_at ? `${fmtDate(o.created_at)} · ${t('shop.stepHeldSub')}` : t('shop.stepHeldSub'))}
        ${step(s2, s2 ? '✓' : '2', t('shop.stepDelivered'), o.delivered_at ? `${t('shop.stepDeliveredSub')} · ${fmtDate(o.delivered_at)}` : t('shop.stepDeliveredWait'))}
        ${step(s3, '3', t('shop.stepReceived'), st === 'delivered' ? t('shop.stepReceivedWait') : (st === 'released' ? t('shop.stepReceivedDone') : t('shop.stepReceivedLater')))}
        ${step(s4, '4', t('shop.stepReleased'), st === 'released' ? `${fmtDate(o.released_at)} · ${t('shop.stepReleasedDone')}` : t('shop.stepReleasedLater'))}
      </ul>`;

      let count = '';
      if (st === 'delivered' && r.data.seconds_left !== null) {
        const total = (r.data.release_hours || 24) * 3600;
        const pct = Math.min(100, Math.max(0, 100 - (r.data.seconds_left / total) * 100));
        count = `<div class="mkt-count">
          <div class="label">${t('shop.countdownLabel')}</div>
          <div class="clock" id="clock">${clock(r.data.seconds_left)}</div>
          <p>${t('shop.countdownNote', { h: r.data.release_hours || 24 })}</p>
          <div class="mkt-bar"><i id="bar" style="width:${pct}%"></i></div>
        </div>`;
      }

      const disputeBox = st === 'disputed'
        ? `<div class="mkt-warn"><b>${t('shop.disputeOpen')}</b><p style="margin:6px 0 0">${t('shop.disputeOpenNote')}</p>
             ${o.dispute_id ? `<p style="margin:8px 0 0"><a href="/dispute?id=${o.dispute_id}" style="color:var(--gold)">${t('shop.openCase')}</a></p>` : ''}</div>`
        : (st === 'released' || st === 'refunded' || st === 'cancelled' ? '' : `<div class="mkt-warn"><b>${t('shop.disputeTitle')}</b><p style="margin:6px 0 0">${t('shop.disputeNote')}</p>
             <div id="dispute-form" hidden style="margin-top:10px">
               <textarea id="dispute-reason" style="width:100%;min-height:70px;background:#0f0f0f;border:1px solid var(--border);border-radius:10px;color:#fff;padding:10px;font-family:inherit" placeholder="${t('shop.disputePh')}"></textarea>
               <button class="btn" type="button" id="dispute-send" style="margin-top:8px;width:100%">${t('shop.disputeSend')}</button>
             </div>
             <button class="btn" type="button" id="dispute-start" style="margin-top:10px;width:100%;background:transparent;color:#f87171;border:1px solid rgba(239,68,68,.5)">${t('shop.disputeOpenBtn')}</button>
           </div>`);

      const actions = [];
      if (r.data.can_confirm) actions.push(`<button class="btn" type="button" id="confirm">${t('shop.confirmReceived')}</button>`);
      if (r.data.can_deliver) actions.push(`<button class="btn" type="button" id="deliver">${t('shop.markDelivered')}</button>`);
      if (r.data.can_cancel) actions.push(`<button class="btn" type="button" id="cancel" style="background:transparent;color:var(--muted);border:1px solid var(--border)">${t('shop.cancelOrder')}</button>`);

      root.innerHTML = `
        <div class="mkt-count" style="text-align:center">
          <div class="label">${st === 'released' ? t('shop.releasedLabel') : (st === 'refunded' ? t('shop.refundedLabel') : t('shop.heldLabel'))}</div>
          <div class="clock">${money(o.amount)} MSC</div>
          <p>${t('shop.orderLine', { d: fmtDate(o.created_at), q: o.quantity })}</p>
        </div>
        <div class="card" style="padding:16px;margin-bottom:14px">${steps}</div>
        ${count}
        ${disputeBox}
        <div class="mkt-mini">
          <div class="thumb">${thumb(o.image_key)}</div>
          <div style="flex:1;min-width:0">
            <b>${esc(o.title || t('shop.productGone'))}</b>
            <span>${money(o.amount)} MSC</span>
            <div style="font-size:12px;color:var(--muted)">${t('shop.qtyN', { n: o.quantity })}</div>
          </div>
        </div>
        <div class="mkt-kv">
          <div><span>${t('shop.sellerLabel')}</span><b>${esc(o.seller_name || '-')}</b></div>
          <div><span>${t('shop.buyerLabel')}</span><b>${esc(o.buyer_name || '-')}</b></div>
        </div>
        <div class="mkt-actions">${actions.join('')}</div>
        <p class="mkt-foot">${t('shop.directNote')}</p>`;

      document.getElementById('confirm')?.addEventListener('click', () => act('/api/market/orders/confirm', t('shop.confirmed')));
      document.getElementById('deliver')?.addEventListener('click', () => act('/api/market/orders/deliver', t('shop.delivered')));
      document.getElementById('cancel')?.addEventListener('click', () => act('/api/market/orders/cancel', t('shop.cancelled')));
      const startBtn = document.getElementById('dispute-start');
      const formBox = document.getElementById('dispute-form');
      if (startBtn) startBtn.onclick = () => { formBox.hidden = false; startBtn.hidden = true; };
      const sendBtn = document.getElementById('dispute-send');
      if (sendBtn) sendBtn.onclick = async () => {
        const reason = (document.getElementById('dispute-reason').value || '').trim();
        if (!reason) { alert(t('shop.disputePh')); return; }
        const res = await WE.api('/api/market/orders/dispute', { method: 'POST', body: { orderId: id, reason } });
        if (!res.ok) { alert(res.data.error || t('shop.failed')); return; }
        loadOrder();
      };

      if (tick) clearInterval(tick);
      if (st === 'delivered' && r.data.seconds_left !== null) {
        let left = r.data.seconds_left;
        const total = (r.data.release_hours || 24) * 3600;
        const el = document.getElementById('clock');
        const bar = document.getElementById('bar');
        tick = setInterval(() => {
          left -= 1;
          if (el) el.textContent = clock(left);
          if (bar) bar.style.width = `${Math.min(100, Math.max(0, 100 - (left / total) * 100))}%`;
          if (left <= 0) { clearInterval(tick); loadOrder(); }
        }, 1000);
      }
    }

    async function act(path, okText) {
      const r = await WE.api(path, { method: 'POST', body: { orderId: id } });
      if (!r.ok) { alert(r.data.error || t('shop.failed')); return; }
      WE.paintBalance();
      loadOrder();
    }

    document.addEventListener('DOMContentLoaded', loadOrder);
  }
})();
