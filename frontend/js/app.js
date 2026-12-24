// Witness Economy v9.9.0 - shared browser core.
// Safety net: page scripts call I18N.t() and js/i18n.js loads right after this
// file. If it is missing, return the key instead of throwing.
window.I18N = window.I18N || { t: (key) => key, lang: 'ar', dir: 'rtl' };
const WE = (() => {
  const API = localStorage.getItem('API_URL') || '';
  const KEY = 'session';

  // Stable per-browser id used for the three-accounts-per-device rule.
  const deviceId = () => {
    try {
      let d = localStorage.getItem('device_id');
      if (!d) {
        d = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
        localStorage.setItem('device_id', d);
      }
      return d;
    } catch { return ''; }
  };

  const getToken = () => localStorage.getItem(KEY) || '';
  const setToken = (t) => (t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY));

  const esc = (s) =>
    String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const money = (n) => (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);

  async function api(path, opts = {}) {
    const { method = 'GET', body, auth = true, form } = opts;
    const headers = {};
    if (auth && getToken()) headers.Authorization = `Bearer ${getToken()}`;
    let payload = form;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(`${API}${path}`, { method, headers, body: payload });
    } catch (e) {
      return { ok: false, status: 0, data: { error: 'Network error' } };
    }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { error: text || `HTTP ${res.status}` }; }
    if (res.status === 401 && auth) setToken('');
    return { ok: res.ok, status: res.status, data };
  }

  async function me() {
    if (!getToken()) return null;
    const r = await api('/api/auth/me');
    return r.ok ? r.data : null;
  }

  async function paintBalance() {
    const pill = document.getElementById('balance-pill');
    if (!getToken()) {
      if (pill) pill.textContent = '0.00 MSC';
      return null;
    }
    const r = await api('/api/balance');
    if (!r.ok) return null;
    const b = r.data;
    if (pill) pill.textContent = `${money(b.balance)} MSC`;
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    set('wallet-balance', `${money(b.balance)} MSC`);
    set('wallet-available', `${money(b.available)} MSC`);
    set('wallet-reserved', `${money(b.in_escrow)} MSC`);
    set('user-balance', `${money(b.balance)} MSC`);
    return b;
  }

  function requireLogin() {
    if (!getToken()) { location.href = '/login'; return false; }
    return true;
  }

  function logout() {
    const t = getToken();
    if (t) fetch(`${API}/api/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${t}` } }).catch(() => {});
    setToken('');
    location.href = '/';
  }

  function say(id, text, ok = false) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.style.color = ok ? 'var(--gold)' : '#f87171';
  }

  document.addEventListener('DOMContentLoaded', () => {
    paintBalance();
    document.querySelectorAll('[data-logout]').forEach((b) => (b.onclick = logout));
  });

  return { API, getToken, setToken, esc, money, api, me, paintBalance, requireLogin, logout, say, deviceId };
})();
