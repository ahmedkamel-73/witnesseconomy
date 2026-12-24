// Forgot password: request a code, then reset with it.
async function sendCode() {
  const email = (document.getElementById('fp-email') || {}).value || '';
  if (!email) return WE.say('fp-msg', 'اكتب إيميلك');
  const r = await WE.api('/api/auth/forgot-password', { method: 'POST', body: { email }, auth: false });
  WE.say('fp-msg', r.ok ? 'لو الإيميل موجود، هيوصلك كود' : r.data.error || 'فشل', r.ok);
}

async function resetPassword() {
  const email = (document.getElementById('fp-email') || {}).value || '';
  const code = (document.getElementById('fp-code') || {}).value || '';
  const password = (document.getElementById('fp-new') || {}).value || '';
  if (!email || !code || !password) return WE.say('fp-msg', 'اكمل البيانات');
  if (password.length < 8) return WE.say('fp-msg', 'كلمة المرور 8 أحرف على الأقل');
  const r = await WE.api('/api/auth/reset-password', { method: 'POST', body: { email, code, password }, auth: false });
  if (!r.ok) return WE.say('fp-msg', r.data.error || 'فشل');
  WE.say('fp-msg', 'تم تغيير كلمة المرور، سجل دخول', true);
  setTimeout(() => (location.href = '/login'), 900);
}

document.getElementById('fp-send')?.addEventListener('click', sendCode);
document.getElementById('fp-reset')?.addEventListener('click', resetPassword);
