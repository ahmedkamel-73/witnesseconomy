// KYC: level 1 by phone OTP, level 2 by document upload.
(() => {
  const msg = (id, t, ok) => WE.say(id, t, ok);

  async function loadStatus() {
    const el = document.getElementById('kyc-status');
    if (!el || !WE.getToken()) return;
    const r = await WE.api('/api/kyc/status');
    if (!r.ok) return (el.textContent = 'سجل دخول الأول');
    const s = r.data;
    el.innerHTML = `<div>المستوى: <b>${WE.esc(s.level)}</b></div>` +
      `<div>الهاتف: ${s.level1 ? `${WE.esc(s.level1.phone)} ${s.level1.verified ? '✓' : '(غير مؤكد)'}` : 'لسه'}</div>` +
      `<div>المستندات: ${s.level2 ? WE.esc(s.level2.status) : 'لسه'}</div>`;
  }

  async function startLevel1() {
    if (!WE.requireLogin()) return;
    const phone = (document.getElementById('kyc-phone') || {}).value || '';
    const r = await WE.api('/api/kyc/level1/start', { method: 'POST', body: { phone } });
    if (!r.ok) return msg('kyc-l1-msg', r.data.error || 'فشل');
    msg('kyc-l1-msg', 'اتبعت كود على رقمك. اكتبه هنا:', true);
    const box = document.getElementById('kyc-l1-msg');
    if (box && !document.getElementById('kyc-code')) {
      const input = document.createElement('input');
      input.id = 'kyc-code';
      input.placeholder = 'الكود (6 أرقام)';
      input.style.cssText = 'display:block;margin-top:8px;width:100%';
      const b = document.createElement('button');
      b.textContent = 'تأكيد الكود';
      b.className = 'btn';
      b.style.cssText = 'margin-top:8px;width:100%';
      b.onclick = verifyLevel1;
      box.insertAdjacentElement('afterend', input);
      input.insertAdjacentElement('afterend', b);
    }
  }

  async function verifyLevel1() {
    const code = (document.getElementById('kyc-code') || {}).value || '';
    const r = await WE.api('/api/kyc/level1/verify', { method: 'POST', body: { code } });
    if (!r.ok) return msg('kyc-l1-msg', r.data.error || 'كود غير صحيح');
    msg('kyc-l1-msg', r.data.reward ? `تم التأكيد، +${r.data.reward} MSC` : 'تم التأكيد', true);
    WE.paintBalance();
    loadStatus();
  }

  async function uploadLevel2() {
    if (!WE.requireLogin()) return;
    const front = document.getElementById('kyc-front');
    const back = document.getElementById('kyc-back');
    const file = (front && front.files[0]) || (back && back.files[0]);
    const type = (front && front.files[0]) ? 'front' : 'back';
    if (!file) return msg('kyc-l2-msg', 'اختار صورة أو PDF');
    if (file.size > 5 * 1024 * 1024) return msg('kyc-l2-msg', 'الملف أكبر من 5 ميجا');
    const fd = new FormData();
    fd.append('type', type);
    fd.append('file', file);
    const r = await WE.api('/api/kyc/level2/upload', { method: 'POST', form: fd });
    if (!r.ok) return msg('kyc-l2-msg', r.data.error || 'فشل الرفع');
    msg('kyc-l2-msg', 'تم رفع الملف و تشفيره', true);
    loadStatus();
  }

  document.getElementById('kyc-l1-btn')?.addEventListener('click', startLevel1);
  document.getElementById('kyc-l2-btn')?.addEventListener('click', uploadLevel2);
  document.addEventListener('DOMContentLoaded', loadStatus);
})();
