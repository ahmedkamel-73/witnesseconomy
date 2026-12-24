// The wallet address card: address, copy button and a locally drawn QR.
(() => {
  const $ = (id) => document.getElementById(id);

  function drawQr(target, text) {
    if (!target || typeof qrcode !== 'function' || !text) return;
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    target.innerHTML = qr.createImgTag(4, 0);
    const img = target.querySelector('img');
    if (img) { img.alt = text; img.style.width = '132px'; img.style.height = '132px'; img.style.display = 'block'; }
  }

  document.addEventListener('DOMContentLoaded', async () => {
    const card = $('wallet-address-card');
    if (!card || !WE.getToken()) return;
    const out = $('wallet-address');
    const r = await WE.api('/api/wallet/address');
    if (!r.ok) { out.textContent = 'تعذر تحميل العنوان.'; return; }
    out.textContent = r.data.address;
    drawQr($('wallet-qr'), r.data.address);
    $('wallet-address-copy').onclick = async () => {
      try { await navigator.clipboard.writeText(r.data.address); $('wallet-address-copy').textContent = 'تم النسخ'; }
      catch { $('wallet-address-copy').textContent = 'انسخ يدويًا'; }
      setTimeout(() => { $('wallet-address-copy').textContent = 'نسخ'; }, 1800);
    };
  });
})();
