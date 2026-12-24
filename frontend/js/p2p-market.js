// P2P market: browse offers, create a sell/buy offer, take an offer.
(() => {
  const listEl = document.getElementById('p2p-list');
  const emptyEl = document.getElementById('p2p-empty');

  async function load() {
    if (!listEl) return;
    const side = (document.getElementById('p2p-side') || {}).value || '';
    const q = side ? `?side=${encodeURIComponent(side)}` : '';
    const r = await WE.api(`/api/p2p/offers${q}`, { auth: false });
    if (!r.ok) { listEl.innerHTML = `<p>${WE.esc(r.data.error || I18N.t('common.loadFailed'))}</p>`; return; }
    const offers = r.data.offers || [];
    if (emptyEl) emptyEl.style.display = offers.length ? 'none' : 'block';
    listEl.innerHTML = offers.map((o) => `
      <div class="card" style="margin-bottom:10px">
        <div style="display:flex;justify-content:space-between">
          <b>${o.side === 'sell' ? I18N.t('common.sell') : I18N.t('common.buy')} ${WE.money(o.remaining)} MSC</b>
          <span class="badge">${WE.esc(o.payment_method)}</span>
        </div>
        <div style="margin:8px 0;font-size:14px;color:var(--muted)">
          ${I18N.t('market.priceLine', { price: WE.money(o.price), user: WE.esc(o.username), rep: WE.esc(o.reputation) })}
        </div>
        <div style="display:flex;gap:8px">
          <input id="take-${Number(o.id)}" type="number" min="1" max="${Number(o.remaining)}" value="${Number(o.remaining)}" style="width:110px">
          <button class="btn" data-take="${Number(o.id)}">${I18N.t('market.take')}</button>
        </div>
      </div>`).join('');
    listEl.querySelectorAll('[data-take]').forEach((b) => {
      b.onclick = () => take(b.dataset.take);
    });
  }

  async function take(offerId) {
    if (!WE.requireLogin()) return;
    const input = document.getElementById(`take-${offerId}`);
    const amount = Number(input && input.value);
    if (!(amount > 0)) return alert(I18N.t('market.badAmount'));
    const r = await WE.api('/api/p2p/orders/create', { method: 'POST', body: { offerId: Number(offerId), amount } });
    if (!r.ok) return alert(r.data.error || I18N.t('market.createOrderFailed'));
    location.href = `/order-detail?id=${r.data.orderId}`;
  }

  async function createOffer() {
    if (!WE.requireLogin()) return;
    const side = (document.getElementById('offer-side') || {}).value || 'sell';
    const amount = Number((document.getElementById('offer-amount') || {}).value || 0);
    const price = Number((document.getElementById('offer-price') || {}).value || 0);
    const payment_method = (document.getElementById('offer-method') || {}).value || '';
    if (!(amount > 0) || !(price > 0)) return WE.say('offer-msg', I18N.t('market.badAmountPrice'));
    const r = await WE.api('/api/p2p/offers/create', { method: 'POST', body: { side, amount, price, payment_method } });
    if (!r.ok) return WE.say('offer-msg', r.data.error || I18N.t('market.createOfferFailed'));
    WE.say('offer-msg', side === 'sell' ? I18N.t('market.escrowHeld', { amount: WE.money(r.data.held) }) : I18N.t('market.offerCreated'), true);
    WE.paintBalance();
    load();
  }

  document.getElementById('p2p-refresh')?.addEventListener('click', load);
  document.getElementById('p2p-side')?.addEventListener('change', load);
  document.getElementById('offer-create')?.addEventListener('click', createOffer);
  document.addEventListener('DOMContentLoaded', load);
})();
