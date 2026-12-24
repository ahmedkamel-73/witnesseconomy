// Email OTP verification.
function pendingUserId() {
  const q = new URLSearchParams(location.search).get('userId');
  return q || localStorage.getItem('pendingUserId') || '';
}

async function verifyEmail() {
  const userId = pendingUserId();
  const code = (document.getElementById('ve-code') || {}).value || '';
  if (!userId) return WE.say('ve-msg', 'مفيش حساب منتظر التأكيد. سجل من جديد');
  if (!/^[0-9]{6}$/.test(code)) return WE.say('ve-msg', 'الكود 6 أرقام');
  const r = await WE.api('/api/auth/verify-email', { method: 'POST', body: { userId: Number(userId), otp: code }, auth: false });
  if (!r.ok || !r.data.success) return WE.say('ve-msg', r.data.error || 'كود غير صحيح');
  WE.say('ve-msg', 'تم تأكيد الإيميل', true);
  setTimeout(() => (location.href = '/login'), 800);
}

async function resend() {
  const userId = pendingUserId();
  if (!userId) return WE.say('ve-msg', 'مفيش حساب منتظر التأكيد');
  const r = await WE.api('/api/auth/resend-otp', { method: 'POST', body: { userId: Number(userId) }, auth: false });
  WE.say('ve-msg', r.ok ? 'اتبعت كود جديد' : r.data.error || 'فشل الإرسال', r.ok);
}

document.getElementById('ve-btn')?.addEventListener('click', verifyEmail);
document.getElementById('ve-resend')?.addEventListener('click', resend);
