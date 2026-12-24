// Email OTP verification.
function pendingUserId() {
  const q = new URLSearchParams(location.search).get('userId');
  return q || localStorage.getItem('pendingUserId') || '';
}

async function verifyEmail() {
  const userId = pendingUserId();
  const code = (document.getElementById('ve-code') || {}).value || '';
  if (!userId) return WE.say('ve-msg', I18N.t('js.verify.noPending'));
  if (!/^[0-9]{6}$/.test(code)) return WE.say('ve-msg', I18N.t('js.verify.code6'));
  const r = await WE.api('/api/auth/verify-email', { method: 'POST', body: { userId: Number(userId), otp: code }, auth: false });
  if (!r.ok || !r.data.success) return WE.say('ve-msg', r.data.error || I18N.t('js.kyc.badCode'));
  WE.say('ve-msg', I18N.t('js.verify.confirmed'), true);
  setTimeout(() => (location.href = '/login'), 800);
}

async function resend() {
  const userId = pendingUserId();
  if (!userId) return WE.say('ve-msg', I18N.t('js.verify.noPendingShort'));
  const r = await WE.api('/api/auth/resend-otp', { method: 'POST', body: { userId: Number(userId) }, auth: false });
  WE.say('ve-msg', r.ok ? I18N.t('js.verify.sent') : r.data.error || I18N.t('js.verify.sendFailed'), r.ok);
}

document.getElementById('ve-btn')?.addEventListener('click', verifyEmail);
document.getElementById('ve-resend')?.addEventListener('click', resend);
