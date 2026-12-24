// Real browser end-to-end test through Chrome DevTools Protocol.
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';

const PORT = 9222;
const BASE = 'http://127.0.0.1:8790';
const NS = '4f6a848499544649ba83896db0f13260';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn('google-chrome', [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
  `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/cdp-profile-we', '--window-size=1280,900', 'about:blank',
], { stdio: 'ignore' });

async function targets() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page;
    } catch {}
    await sleep(500);
  }
  throw new Error('chrome did not start');
}

const page = await targets();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
};
function send(method, params = {}) {
  const mid = ++id;
  return new Promise((res) => { pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
}
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 200));
  return r.result && r.result.result ? r.result.result.value : undefined;
}
async function goto(path) {
  await send('Page.navigate', { url: BASE + path });
  await sleep(1200);
}
async function waitFor(expr, ms = 8000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try { if (await evaluate(expr)) return true; } catch {}
    await sleep(300);
  }
  return false;
}
async function shot(name) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(`/downloads/${name}.png`, Buffer.from(r.result.data, 'base64'));
}
function kvGet(key) {
  return execSync(`npx wrangler kv key get --local --namespace-id=${NS} "${key}"`, { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}
function kvKeys() {
  const out = execSync(`npx wrangler kv key list --local --namespace-id=${NS}`, { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return [...out.matchAll(/"name":\s*"([^"]+)"/g)].map((m) => m[1]);
}

const results = [];
const check = (name, ok, note = '') => { results.push({ name, ok, note }); console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${note ? ' | ' + note : ''}`); };

try {
  await send('Page.enable');
  await send('Runtime.enable');

  // 1. register through the form
  await goto('/register');
  await evaluate(`document.getElementById('reg-user').value='smokeui';
    document.getElementById('reg-email').value='smokeui@test.local';
    document.getElementById('reg-pass').value='Passw0rd!1';
    document.getElementById('reg-btn').click(); true`);
  const wentToVerify = await waitFor(`location.pathname.indexOf('verify-email') >= 0`, 8000);
  check('register form navigates to verify-email', wentToVerify, await evaluate('location.pathname'));
  await shot('we99-1-register');

  // 2. read the OTP from the local KV, fill it
  const key = kvKeys().find((k) => k.startsWith('otp:'));
  const otp = key ? JSON.parse(kvGet(key)).otp : '';
  check('OTP was written to KV', !!otp, key || 'none');
  await evaluate(`document.getElementById('ve-code').value='${otp}'; document.getElementById('ve-btn').click(); true`);
  const toLogin = await waitFor(`location.pathname.indexOf('login') >= 0`, 8000);
  check('email verification redirects to login', toLogin, await evaluate('location.pathname'));

  // 3. login
  await goto('/login');
  await evaluate(`document.getElementById('login-email').value='smokeui';
    document.getElementById('login-pass').value='Passw0rd!1';
    document.getElementById('login-btn').click(); true`);
  const loggedIn = await waitFor(`!!localStorage.getItem('session')`, 8000);
  const token = await evaluate(`localStorage.getItem('session') || ''`);
  check('login stores a real session token', loggedIn && token.length > 30, `${token.slice(0, 12)}...`);
  await sleep(2500);
  const where = await evaluate('location.pathname');
  const pillNow = await evaluate(`(document.getElementById('balance-pill')||{}).textContent || 'no-pill'`);
  check('login redirects to the home page', where === '/', `${where} pill=${pillNow}`);
  await goto('/');
  await sleep(1800);
  const pill = await evaluate(`(document.getElementById('balance-pill')||{}).textContent || ''`);
  check('header shows the balance after login', /\d/.test(pill), pill);
  await shot('we99-2-home');

  // 4. daily reward through the UI
  await goto('/');
  await evaluate(`(document.getElementById('start-timer-btn')||{click(){}}).click(); true`);
  await sleep(16500);
  const ready = await evaluate(`!(document.getElementById('claim-btn')||{}).disabled`);
  check('timer enables the claim button after 15s', ready === true, String(ready));
  await evaluate(`document.getElementById('claim-btn').click(); true`);
  await sleep(2500);
  const timerText = await evaluate(`(document.getElementById('timer-text')||{}).textContent || ''`);
  check('claim through the UI succeeds', /تم|MSC/.test(timerText), timerText);
  await shot('we99-3-claim');

  // 5. wallet page shows the balance from the API
  await goto('/wallet');
  await sleep(1500);
  const wallet = await evaluate(`(document.getElementById('wallet-balance')||{}).textContent || ''`);
  check('wallet page shows balance', /\d/.test(wallet), wallet);
  await shot('we99-4-wallet');

  // 6. disputes screen: open a dispute, read it, reply
  const me = await evaluate(`fetch('/api/auth/me',{headers:{Authorization:'Bearer '+localStorage.getItem('session')}}).then(r=>r.json())`);
  const buyerId = me && me.user ? me.user.id : 0;
  const seller = await evaluate(`fetch('/api/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'sellerui',email:'sellerui@test.local',password:'Passw0rd!9'})}).then(r=>r.json())`);
  const sellerId = seller && seller.userId ? seller.userId : 0;
  const sql = `INSERT OR REPLACE INTO p2p_offers (id,user_id,side,amount,remaining,price,payment_method,status,held_amount) VALUES (9001,${sellerId},'sell',20,0,2,'vc','completed',0); INSERT OR REPLACE INTO p2p_orders (id,offer_id,buyer_id,seller_id,amount,total,status,escrow_amount) VALUES (9001,9001,${buyerId},${sellerId},20,40,'paid',20);`;
  execSync(`npx wrangler d1 execute witness-economy-db --local --command "${sql}"`, { cwd: process.cwd(), stdio: 'ignore' });
  const created = await evaluate(`fetch('/api/disputes/create',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+localStorage.getItem('session')},body:JSON.stringify({orderId:9001,reason:'البائع ماردّش'})}).then(r=>r.json())`);
  const disputeId = created && created.disputeId;
  check('dispute opens through the API', !!disputeId, `disputeId=${disputeId}`);
  await goto(`/dispute?dispute=${disputeId}`);
  await sleep(1500);
  const info = await evaluate(`(document.getElementById('dispute-info')||{}).textContent||''`);
  check('dispute page shows the case', /نزاع/.test(info), info.slice(0, 50));
  await evaluate(`document.getElementById('dispute-reply').value='رد من المشتري'; document.getElementById('dispute-send').click(); true`);
  await sleep(1800);
  const thread = await evaluate(`(document.getElementById('dispute-messages')||{}).textContent||''`);
  check('reply appears in the dispute thread', /رد من المشتري/.test(thread), thread.slice(0, 60));
  await shot('we99-7-dispute');
  const mine = await evaluate(`fetch('/api/disputes/mine',{headers:{Authorization:'Bearer '+localStorage.getItem('session')}}).then(r=>r.json())`);
  check('dispute shows up in my list', (mine.disputes || []).length >= 1, `count=${(mine.disputes || []).length}`);

  // 7. a protected page without a session bounces to login
  await evaluate(`localStorage.removeItem('session'); true`);
  await goto('/staking');
  await sleep(1200);
  const stakingMsg = await evaluate(`(document.getElementById('stake-list')||{}).textContent || ''`);
  check('staking page asks for login when there is no session', /سجل دخول/.test(stakingMsg), stakingMsg.slice(0, 40));

  const pass = results.filter((r) => r.ok).length;
  console.log(`\nE2E TOTAL=${results.length} PASS=${pass}`);
  fs.writeFileSync(`${process.cwd()}/e2e.json`, JSON.stringify(results, null, 2));
} catch (e) {
  console.log('E2E ERROR', e.message);
} finally {
  ws.close();
  chrome.kill('SIGKILL');
}
