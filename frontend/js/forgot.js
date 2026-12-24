// Forgot password: request a code, then reset with it.
async function sendCode() {
  const email = (document.getElementById('fp-email') || {}).value || '';
  if (!email) return WE.say('fp-msg', I18N.t('js.forgot.emailRequired'));
  const r = await WE.api('/api/auth/forgot-password', { method: 'POST', body: { email }, auth: false });
  WE.say('fp-msg', r.ok ? I18N.t('js.forgot.codeSent') : r.data.error || I18N.t('common.failed'), r.ok);
}

async function resetPassword() {
  const email = (document.getElementById('fp-email') || {}).value || '';
  const code = (document.getElementById('fp-code') || {}).value || '';
  const password = (document.getElementById('fp-new') || {}).value || '';
  if (!email || !code || !password) return WE.say('fp-msg', I18N.t('js.forgot.incomplete'));
  if (password.length < 8) return WE.say('fp-msg', I18N.t('js.auth.passwordShort'));
  const r = await WE.api('/api/auth/reset-password', { method: 'POST', body: { email, code, password }, auth: false });
  if (!r.ok) return WE.say('fp-msg', r.data.error || I18N.t('common.failed'));
  WE.say('fp-msg', I18N.t('js.forgot.changed'), true);
  setTimeout(() => (location.href = '/login'), 900);
}

document.getElementById('fp-send')?.addEventListener('click', sendCode);
document.getElementById('fp-reset')?.addEventListener('click', resetPassword);
