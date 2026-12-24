import { Hono } from 'hono';
import { handleTelegramVerify } from './routes/telegram';
import { handleAuth } from './routes/auth';
import { handleP2P } from './routes/p2p';
import { handleMarket, releaseDueMarketOrders } from './routes/market';
import { handleKYC } from './routes/kyc';
import { handleToken } from './routes/tokens';
import { handleEconomy } from './routes/daily';
import { handleStaking } from './routes/staking';
import { handleAdmin } from './routes/admin';
import { handleBalance } from './routes/balance';
import { handleDisputes } from './routes/disputes';
import { handleWitness, expirePendingTransfers } from './routes/witness';
import { handlePush } from './routes/push';
import { handleWalletAddress } from './routes/wallet-address';
import { handlePublicEconomy } from './routes/public-economy';
import { listNotifications, listTransactions } from './routes/notifications';
import { handleBackupCron, handleDailyRewardCleanup } from './cron/backup';
import { auditLedger } from './utils/ledger';
import { logError, pruneErrors } from './utils/errors';
import type { Env } from './types';

const app = new Hono<{ Bindings: Env; Variables: { errorLogged?: boolean } }>();

app.onError((err, c) => {
  c.set('errorLogged', true);
  c.executionCtx.waitUntil(logError(c.env, err, { path: c.req.path, method: c.req.method, status: 500 }));
  return c.json({ error: 'Internal server error' }, 500);
});

// Per-IP rate limit. CF-Connecting-IP only: X-Forwarded-For is client controlled.
// NOTE: this limiter counts in KV. If KV writes fail (daily quota, outage) the
// counter is skipped and the limiter is nominal, not real protection. Anything
// that must actually hold needs its own counter (see routes/public-economy.ts,
// which counts in D1).
app.use('*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
  // API answers are live state, never cacheable at the edge.
  if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store');
  if (c.req.method === 'OPTIONS') return c.body(null, 204);
  const ip = c.req.header('CF-Connecting-IP') || 'unknown';
  const key = `global:${ip}`;
  const kv: any = (c.env as any).RATE_LIMIT_KV;
  if (kv) {
    try {
      const cur = await kv.get(key, { type: 'json' }) as any;
      const now = Date.now();
      if (cur && now - cur.start < 60000) {
        if (cur.count >= 120) return c.json({ error: 'Rate limit - 120/min' }, { status: 429 });
        await kv.put(key, JSON.stringify({ count: cur.count + 1, start: cur.start }), { expirationTtl: 60 });
      } else {
        await kv.put(key, JSON.stringify({ count: 1, start: now }), { expirationTtl: 60 });
      }
    } catch (e) {
      console.error('rate limit unavailable', e);
    }
  }
  await next();
  if (c.res && c.res.status >= 500 && !c.get('errorLogged')) {
    await logError(c.env, new Error(`HTTP ${c.res.status} ${c.req.method} ${c.req.path}`), {
      path: c.req.path, method: c.req.method, status: c.res.status,
    });
  }
});

app.get('/api/health', (c) => c.json({
  status: 'ok',
  version: '9.9.7',
  msc: { maxTotal: 300000000, maxWallet: 300000, note: 'MSC only, fixed supply, minted once at genesis, admin exempt' },
  tokens: { fee: 0.1, burned: true, maxPerUser: 3, tiered: '45d/10H, 90d/50H' },
}));

app.post('/api/telegram/verify', async (c) => handleTelegramVerify(c.req.raw, c.env));
app.all('/api/auth/*', async (c) => handleAuth(c.req.raw, c.env));
app.all('/api/p2p/*', async (c) => handleP2P(c.req.raw, c.env));
// السوق: the products marketplace. Separate from /api/p2p, which stays the
// MSC↔EGP exchange.
app.all('/api/market/*', async (c) => handleMarket(c.req.raw, c.env));
app.all('/api/kyc/*', async (c) => handleKYC(c.req.raw, c.env));
app.all('/api/tokens/*', async (c) => handleToken(c.req.raw, c.env));
app.get('/api/economy/public', async (c) => handlePublicEconomy(c.req.raw, c.env));
app.all('/api/economy/*', async (c) => handleEconomy(c.req.raw, c.env));
app.all('/api/staking/*', async (c) => handleStaking(c.req.raw, c.env));
app.all('/api/balance*', async (c) => handleBalance(c.req.raw, c.env));
app.all('/api/disputes/*', async (c) => handleDisputes(c.req.raw, c.env));
app.all('/api/admin/*', async (c) => handleAdmin(c.req.raw, c.env));
app.all('/api/witness/*', async (c) => handleWitness(c.req.raw, c.env));
app.all('/api/transfers/*', async (c) => handleWitness(c.req.raw, c.env));
app.all('/api/push/*', async (c) => handlePush(c.req.raw, c.env));
app.all('/api/wallet/*', async (c) => handleWalletAddress(c.req.raw, c.env));
app.get('/api/notifications', async (c) => listNotifications(c));
app.get('/api/transactions', async (c) => listTransactions(c));
app.get('*', async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  // Cloudflare's own 404 page is English and unbranded: serve ours instead.
  if (res.status === 404 && !c.req.path.startsWith('/api/')) {
    try {
      const page = await c.env.ASSETS.fetch(new URL('/404.html', c.req.url).toString());
      if (page.ok) return new Response(page.body, { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    } catch (e) { console.error('404 page', e); }
  }
  return res;
});

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx),
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil((async () => {
      // The cron fires hourly so expired holds come back within the hour; the
      // once-a-day jobs stay on the 02:00 UTC tick.
      const utcHour = new Date(event.scheduledTime || Date.now()).getUTCHours();
      if (utcHour === 2) {
        await handleBackupCron(env);
        await handleDailyRewardCleanup(env);
        await pruneErrors(env);
      }
      await expirePendingTransfers(env, 100);
      // 24 hours after a delivery notice, a silent buyer releases the escrow.
      const market = await releaseDueMarketOrders(env, 50);
      const audit = await auditLedger(env, 10);
      if (!audit.balanced) console.error('LEDGER IMBALANCE', JSON.stringify(audit.imbalanced));
      console.log('cron done', new Date(event.scheduledTime || Date.now()).toISOString(), JSON.stringify({ transactions: audit.transactions, market_released: market.released }));
    })());
  },
} satisfies ExportedHandler<Env>;

export { P2POrderRoom } from './durable/P2POrderRoom';
