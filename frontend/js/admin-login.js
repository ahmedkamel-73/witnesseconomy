// Admin login: password first, then the 2FA code if the account has it enabled.
async function adminLogin() {
  const id = (document.getElementById('admin-email') || {}).value || '';
  const password = (document.getElementById('admin-pass') || {}).value || '';
  const totp = (document.getElementById('admin-totp') || {}).value || '';
  const msg = document.getElementById('admin-login-msg');
  const say = (t) => { if (msg) msg.textContent = t; };
  if (!id || !password) return say(I18N.t('js.admin.emailPassRequired'));

  const r = await WE.api('/api/auth/login', { method: 'POST', body: { username: id.trim(), password }, auth: false });
  if (!r.ok) return say(r.data.error || I18N.t('js.auth.loginFailed'));
  if (!r.data.user || r.data.user.role !== 'superadmin') return say(I18N.t('js.admin.notAdmin'));
  WE.setToken(r.data.token);

  if (r.data.user.totp_enabled) {
    if (!/^[0-9]{6}$/.test(totp)) { say(I18N.t('js.admin.needs2fa')); return; }
    const v = await WE.api('/api/admin/2fa/verify', { method: 'POST', body: { code: totp } });
    if (!v.ok) { WE.setToken(''); return say(v.data.error || I18N.t('js.admin.bad2fa')); }
  }
  location.href = '/admin';
}

document.getElementById('admin-login-btn')?.addEventListener('click', adminLogin);
