// Order detail: confirm payment, release escrow, cancel, open a dispute.
(() => {
  const id = new URLSearchParams(location.search).get('id');
  const info = document.getElementById('order-info');

  async function load() {
    if (!info) return;
    if (!id) { info.textContent = 'مفيش رقم طلب'; return; }
    if (!WE.getToken()) { info.textContent = 'سجل دخول الأول'; return; }
    const r = await WE.api(`/api/p2p/orders/get?id=${encodeURIComponent(id)}`);
    if (!r.ok) { info.innerHTML = `<p>${WE.esc(r.data.error || 'فشل')}</p>`; return; }
    const o = r.data.order;
    info.innerHTML = `
      <div>طلب #${Number(o.id)} · <b>${WE.esc(o.status)}</b></div>
      <div style="margin-top:6px">${WE.money(o.amount)} MSC بسعر ${WE.money(o.total)} ج.م</div>
      <div style="font-size:13px;color:var(--muted);margin-top:6px">البائع: ${WE.esc(o.seller_name)} · المشتري: ${WE.esc(o.buyer_name)}</div>
      <div style="font-size:13px;color:var(--muted)">طريقة الدفع: ${WE.esc(o.payment_method || '-')}</div>
      <div style="font-size:13px;color:var(--muted)">في الضمان: ${WE.money(o.escrow_amount)} MSC</div>`;
    document.getElementById('order-paid').style.display = r.data.can_confirm ? 'block' : 'none';
    document.getElementById('order-release').style.display = r.data.can_release ? 'block' : 'none';
    let cancel = document.getElementById('order-cancel');
    if (!cancel && r.data.can_cancel) {
      cancel = document.createElement('button');
      cancel.id = 'order-cancel';
      cancel.className = 'btn btn-outline';
      cancel.textContent = 'إلغاء الطلب';
      cancel.style.marginTop = '8px';
      document.getElementById('order-paid').insertAdjacentElement('afterend', cancel);
      cancel.addEventListener('click', () => act('/api/p2p/orders/cancel', 'تم إلغاء الطلب و إرجاع الضمان'));
    }
    if (cancel) cancel.style.display = r.data.can_cancel ? 'block' : 'none';
    document.getElementById('order-dispute').style.display = r.data.can_dispute ? 'block' : 'none';
  }

  async function act(path, okText) {
    const r = await WE.api(path, { method: 'POST', body: { orderId: Number(id) } });
    if (!r.ok) return WE.say('order-msg', r.data.error || 'فشل');
    WE.say('order-msg', okText, true);
    WE.paintBalance();
    load();
  }

  document.getElementById('order-paid')?.addEventListener('click', () => act('/api/p2p/orders/confirm-payment', 'تم إبلاغ البائع بالدفع'));
  document.getElementById('order-release')?.addEventListener('click', () => act('/api/p2p/orders/release', 'تم تحرير الضمان للمشتري'));
  document.getElementById('order-cancel')?.addEventListener('click', () => act('/api/p2p/orders/cancel', 'تم إلغاء الطلب و إرجاع الضمان'));
  document.getElementById('order-dispute')?.addEventListener('click', () => (location.href = `/dispute?id=${encodeURIComponent(id)}`));
  document.addEventListener('DOMContentLoaded', load);
})();
