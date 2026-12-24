// Transfer by wallet address: check the recipient first, then confirm.
(() => {
  const $ = (id) => document.getElementById(id);
  const say = (id, text, ok) => {
    const el = $(id); if (!el) return;
    el.textContent = text || '';
    el.style.color = ok ? 'var(--gold)' : '#f87171';
  };
  let recipient = null;

  function drawQr(target, text, px) {
    if (!target || typeof qrcode !== 'function' || !text) return;
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    target.innerHTML = qr.createImgTag(4, 0);
    const img = target.querySelector('img');
    if (img) { img.alt = text; img.style.width = px + 'px'; img.style.height = px + 'px'; img.style.display = 'block'; }
  }

  async function loadMine() {
    const r = await WE.api('/api/wallet/address');
    if (!r.ok) { $('tr-my-address').textContent = 'سجّل الدخول أولًا لعرض عنوانك.'; return; }
    $('tr-my-address').textContent = r.data.address;
    drawQr($('tr-my-qr'), r.data.address, 140);
  }

  function resetRecipient() {
    recipient = null;
    $('tr-recipient').hidden = true;
    $('tr-submit').disabled = true;
  }

  async function checkAddress() {
    const raw = $('tr-address').value.trim();
    if (!raw) { say('tr-check-msg', 'أدخل عنوان المحفظة أولًا.'); return; }
    say('tr-check-msg', 'جارٍ التحقق…', true);
    resetRecipient();
    const r = await WE.api('/api/wallet/lookup?address=' + encodeURIComponent(raw));
    if (!r.ok) { say('tr-check-msg', r.data.message_ar || 'تعذر التحقق من العنوان.'); return; }
    recipient = r.data;
    say('tr-check-msg', 'تم التحقق من العنوان.', true);
    $('tr-recipient-name').textContent = r.data.username;
    $('tr-recipient-address').textContent = r.data.address;
    $('tr-recipient').hidden = false;
    drawQr($('tr-recipient-qr'), r.data.address, 96);
    $('tr-submit').disabled = false;
    $('tr-amount').focus();
  }

  async function submit() {
    if (!recipient) { say('tr-msg', 'تحقق من عنوان المستلم أولًا.'); return; }
    const amount = Number(String($('tr-amount').value).replace(/,/g, ''));
    if (!(amount > 0)) { say('tr-msg', 'أدخل مبلغًا صحيحًا.'); return; }
    if (amount < 30) { say('tr-msg', 'الحد الأدنى للتحويل 30 MSC.'); return; }
    const btn = $('tr-submit');
    btn.disabled = true;
    say('tr-msg', 'جارٍ إنشاء التحويل…', true);
    const r = await WE.api('/api/transfers/create', {
      method: 'POST',
      body: { toAddress: recipient.address, amount, note: $('tr-note').value.trim() },
    });
    if (!r.ok) {
      say('tr-msg', r.data.message_ar || 'تعذر إنشاء التحويل. حاول مرة أخرى.');
      btn.disabled = false;
      return;
    }
    say('tr-msg', `تم حجز ${r.data.amount} MSC للمستلم ${recipient.username}. التحويل رقم ${r.data.transferId} بانتظار شهادة 3 شهود، وينتهي بعد 24 ساعة.`, true);
    $('tr-amount').value = '';
    $('tr-note').value = '';
    resetRecipient();
    if (WE.paintBalance) WE.paintBalance();
  }

  $('tr-check').onclick = checkAddress;
  $('tr-address').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); checkAddress(); } });
  $('tr-address').addEventListener('input', () => { if (recipient) { resetRecipient(); say('tr-check-msg', ''); } });
  $('tr-submit').onclick = submit;
  $('tr-copy-mine').onclick = async () => {
    const text = $('tr-my-address').textContent.trim();
    try { await navigator.clipboard.writeText(text); say('tr-check-msg', 'تم نسخ عنوانك.', true); }
    catch { say('tr-check-msg', 'تعذر النسخ. انسخ العنوان يدويًا.', false); }
  };

  document.addEventListener('DOMContentLoaded', () => {
    if (!WE.getToken()) { location.href = '/login.html'; return; }
    loadMine();
    WE.paintBalance && WE.paintBalance();
  });
})();
