// Order detail: confirm payment, release escrow, cancel, open a dispute.
(() => {
  const id = new URLSearchParams(location.search).get('id');
  const info = document.getElementById('order-info');

  async function load() {
    if (!info) return;
    if (!id) { info.textContent = I18N.t('order.noId'); return; }
    if (!WE.getToken()) { info.textContent = I18N.t('common.loginFirst'); return; }
    const r = await WE.api(`/api/p2p/orders/get?id=${encodeURIComponent(id)}`);
    if (!r.ok) { info.innerHTML = `<p>${WE.esc(r.data.error || I18N.t('common.failed'))}</p>`; return; }
    const o = r.data.order;
    info.innerHTML = `
      <div>${I18N.t('order.idLine', { id: Number(o.id), status: `<b>${WE.esc(o.status)}</b>` })}</div>
      <div style="margin-top:6px">${I18N.t('order.amountLine', { amount: WE.money(o.amount), total: WE.money(o.total) })}</div>
      <div style="font-size:14px;color:var(--muted);margin-top:6px">${I18N.t('order.parties', { seller: WE.esc(o.seller_name), buyer: WE.esc(o.buyer_name) })}</div>
      <div style="font-size:14px;color:var(--muted)">${I18N.t('order.methodLine', { method: WE.esc(o.payment_method || '-') })}</div>
      <div style="font-size:14px;color:var(--muted)">${I18N.t('order.escrowLine', { amount: WE.money(o.escrow_amount) })}</div>`;
    document.getElementById('order-paid').style.display = r.data.can_confirm ? 'block' : 'none';
    document.getElementById('order-release').style.display = r.data.can_release ? 'block' : 'none';
    let cancel = document.getElementById('order-cancel');
    if (!cancel && r.data.can_cancel) {
      cancel = document.createElement('button');
      cancel.id = 'order-cancel';
      cancel.className = 'btn btn-outline';
      cancel.textContent = I18N.t('order.cancel');
      cancel.style.marginTop = '8px';
      document.getElementById('order-paid').insertAdjacentElement('afterend', cancel);
      cancel.addEventListener('click', () => act('/api/p2p/orders/cancel', I18N.t('order.cancelled')));
    }
    if (cancel) cancel.style.display = r.data.can_cancel ? 'block' : 'none';
    document.getElementById('order-dispute').style.display = r.data.can_dispute ? 'block' : 'none';
  }

  async function act(path, okText) {
    const r = await WE.api(path, { method: 'POST', body: { orderId: Number(id) } });
    if (!r.ok) return WE.say('order-msg', r.data.error || I18N.t('common.failed'));
    WE.say('order-msg', okText, true);
    WE.paintBalance();
    load();
  }

  document.getElementById('order-paid')?.addEventListener('click', () => act('/api/p2p/orders/confirm-payment', I18N.t('order.paidReported')));
  document.getElementById('order-release')?.addEventListener('click', () => act('/api/p2p/orders/release', I18N.t('order.released')));
  document.getElementById('order-cancel')?.addEventListener('click', () => act('/api/p2p/orders/cancel', I18N.t('order.cancelled')));
  document.getElementById('order-dispute')?.addEventListener('click', () => (location.href = `/dispute?id=${encodeURIComponent(id)}`));
  document.addEventListener('DOMContentLoaded', load);
})();
