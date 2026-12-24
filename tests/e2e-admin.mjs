// Admin end-to-end: register the bootstrap admin, set up 2FA, load the dashboard.
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';

const PORT = 9223;
const BASE = 'http://127.0.0.1:8791';
const NS_OTP = '4f6a848499544649ba83896db0f13260';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn('google-chrome', ['--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
  `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/cdp-profile-admin', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });

async function target() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const p = list.find((t) => t.type === 'page');
      if (p) return p;
    } catch {}
    await sleep(500);
  }
  throw new Error('chrome did not start');
}
const page = await target();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0;
const pending = new Map();
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise((res) => { const mid = ++id; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
async function ev(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 200));
  return r.result && r.result.result ? r.result.result.value : undefined;
}
async function goto(path) { await send('Page.navigate', { url: BASE + path }); await sleep(1300); }
async function waitFor(expr, ms = 10000) { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(expr)) return true; } catch {} await sleep(300); } return false; }
async function shot(name) { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(`/downloads/${name}.png`, Buffer.from(r.result.data, 'base64')); }
function kvGet(key) { return execSync(`npx wrangler kv key get --local --namespace-id=${NS_OTP} "${key}"`, { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
function kvKeys() { const out = execSync(`npx wrangler kv key list --local --namespace-id=${NS_OTP}`, { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); return [...out.matchAll(/"name":\s*"([^"]+)"/g)].map((m) => m[1]); }
function totp(secret) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.toUpperCase()) { const i = alpha.indexOf(c); if (i === -1) continue; bits += i.toString(2).padStart(5, '0'); }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeUInt32BE(Math.floor(Date.now() / 1000 / 30), 4);
  const h = crypto.createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const off = h[h.length - 1] & 0x0f;
  const code = ((h[off] & 0x7f) << 24) | ((h[off + 1] & 0xff) << 16) | ((h[off + 2] & 0xff) << 8) | (h[off + 3] & 0xff);
  return String(code % 1e6).padStart(6, '0');
}

const results = [];
const check = (n, ok, note = '') => { results.push({ n, ok, note }); console.log(`${ok ? 'PASS' : 'FAIL'} | ${n}${note ? ' | ' + note : ''}`); };

try {
  await send('Page.enable'); await send('Runtime.enable');

  await goto('/register');
  await ev(`document.getElementById('reg-user').value='adminui';document.getElementById('reg-email').value='adminui@test.local';document.getElementById('reg-pass').value='Passw0rd!1';document.getElementById('reg-btn').click();true`);
  await waitFor(`location.pathname.indexOf('verify-email')>=0`);
  const key = kvKeys().find((k) => k.startsWith('otp:'));
  const otp = key ? JSON.parse(kvGet(key)).otp : '';
  await ev(`document.getElementById('ve-code').value='${otp}';document.getElementById('ve-btn').click();true`);
  check('admin account verified', await waitFor(`location.pathname.indexOf('login')>=0`), '');

  await goto('/admin-login');
  await ev(`document.getElementById('admin-email').value='adminui';document.getElementById('admin-pass').value='Passw0rd!1';document.getElementById('admin-login-btn').click();true`);
  const atAdmin = await waitFor(`location.pathname.indexOf('/admin')>=0 && location.pathname.indexOf('admin-login')<0`, 10000);
  check('admin login reaches the dashboard route', atAdmin, await ev('location.pathname'));
  await sleep(1500);

  const guardText = await ev(`(document.getElementById('admin-guard')||{}).textContent||''`);
  check('first visit asks to set up 2FA', /Authenticator|المفتاح/.test(guardText), guardText.slice(0, 60));
  const secret = (guardText.match(/[A-Z2-7]{32}/) || [''])[0];
  check('setup screen shows a TOTP secret', secret.length === 32, secret);
  await shot('we99-5-admin-2fa');

  const code = totp(secret);
  await ev(`document.getElementById('adm-2fa-code').value='${code}';document.getElementById('adm-2fa-verify').click();true`);
  const loaded = await waitFor(`(document.getElementById('stat-users')||{}).textContent && document.getElementById('stat-users').textContent!==''`, 10000);
  check('2FA code unlocks the dashboard', loaded, `users=${await ev(`(document.getElementById('stat-users')||{}).textContent`)}`);
  await sleep(1500);
  const usersPanel = await ev(`(document.getElementById('admin-users')||{}).textContent||''`);
  check('users panel renders', /adminui/.test(usersPanel), usersPanel.slice(0, 40));
  const kycPanel = await ev(`(document.getElementById('admin-kyc')||{}).textContent||''`);
  check('KYC panel renders', kycPanel.length > 0, kycPanel.slice(0, 30));
  const errPanel = await ev(`(document.getElementById('admin-errors')||{}).textContent||''`);
  check('errors panel renders', errPanel.length > 0, errPanel.slice(0, 30));
  await shot('we99-6-admin-dashboard');

  const pass = results.filter((r) => r.ok).length;
  console.log(`\nADMIN E2E TOTAL=${results.length} PASS=${pass}`);
} catch (e) {
  console.log('ADMIN E2E ERROR', e.message);
} finally {
  ws.close(); chrome.kill('SIGKILL');
}
