// Login and registration. Uses WE from /js/app.js
async function doLogin() {
  const id = (document.getElementById('login-email') || {}).value || '';
  const pass = (document.getElementById('login-pass') || {}).value || '';
  const btn = document.getElementById('login-btn');
  if (!id || !pass) return WE.say('login-msg', 'اكتب اسم المستخدم أو الإيميل و كلمة المرور');
  if (btn) btn.disabled = true;
  const r = await WE.api('/api/auth/login', { method: 'POST', body: { username: id.trim(), password: pass }, auth: false });
  if (btn) btn.disabled = false;
  if (!r.ok || !r.data.token) return WE.say('login-msg', r.data.error || 'فشل الدخول');
  WE.setToken(r.data.token);
  WE.say('login-msg', 'تم الدخول', true);
  location.href = r.data.user && r.data.user.role === 'superadmin' ? '/admin' : '/';
}

async function doRegister() {
  const username = (document.getElementById('reg-user') || {}).value || '';
  const email = (document.getElementById('reg-email') || {}).value || '';
  const password = (document.getElementById('reg-pass') || {}).value || '';
  const btn = document.getElementById('reg-btn');
  if (!username || username.length < 3) return WE.say('reg-msg', 'اسم المستخدم 3 أحرف على الأقل');
  if (!password || password.length < 8) return WE.say('reg-msg', 'كلمة المرور 8 أحرف على الأقل');
  if (btn) btn.disabled = true;
  const r = await WE.api('/api/auth/register', { method: 'POST', body: { username, email, password }, auth: false });
  if (btn) btn.disabled = false;
  if (!r.ok || !r.data.success) return WE.say('reg-msg', r.data.error || 'فشل التسجيل');
  localStorage.setItem('pendingUserId', String(r.data.userId));
  localStorage.setItem('pendingEmail', email);
  WE.say('reg-msg', 'تم إنشاء الحساب. هنروح لتأكيد الإيميل', true);
  setTimeout(() => (location.href = `/verify-email?userId=${r.data.userId}`), 900);
}

document.getElementById('login-btn')?.addEventListener('click', doLogin);
document.getElementById('reg-btn')?.addEventListener('click', doRegister);
document.getElementById('login-pass')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
