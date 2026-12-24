// Witness Economy service worker.
// Caches the app shell so the site opens offline. API responses are never
// cached: every /api/* request goes straight to the network.
const VERSION = 'witness-shell-9.9.5-3';

const SHELL = [
  '/',
  '/index.html',
  '/login.html',
  '/register.html',
  '/forgot-password.html',
  '/verify-email.html',
  '/admin-login.html',
  '/admin.html',
  '/p2p-market.html',
  '/order-detail.html',
  '/token-explorer.html',
  '/wallet.html',
  '/kyc-dashboard.html',
  '/witness-dashboard.html',
  '/dispute.html',
  '/profile.html',
  '/settings.html',
  '/staking.html',
  '/faq.html',
  '/terms.html',
  '/privacy.html',
  '/whitepaper-one-pager.html',
  '/404.html',
  '/css/styles.css',
  '/css/admin.css',
  '/css/responsive.css',
  '/js/app.js',
  '/js/ui.js',
  '/js/pwa.js',
  '/js/auth.js',
  '/js/daily-reward.js',
  '/js/wallet.js',
  '/js/staking.js',
  '/js/p2p-market.js',
  '/js/order.js',
  '/js/dispute.js',
  '/js/kyc.js',
  '/js/witness.js',
  '/js/token-explorer.js',
  '/js/profile.js',
  '/js/telegram.js',
  '/js/settings.js',
  '/js/admin-dashboard.js',
  '/js/admin-login.js',
  '/js/verify.js',
  '/js/forgot.js',
  '/locales/ar.json',
  '/locales/en.json',
  '/locales/fr.json',
  '/locales/tr.json',
  '/locales/ur.json',
  '/locales/id.json',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-1024.png',
  '/icons/maskable-512.png',
  '/icons/apple-touch-icon-180.png',
  '/icons/favicon-32.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION);
      // one missing file must not abort the whole install
      await Promise.all(
        SHELL.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => {}))
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k.startsWith('witness-shell-') && k !== VERSION).map((k) => caches.delete(k))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // third parties: network only
  if (url.pathname.startsWith('/api/')) return; // data is never cached

  // pages: network first, cached copy when offline
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          if (fresh && fresh.ok) {
            const cache = await caches.open(VERSION);
            cache.put(request, fresh.clone());
          }
          return fresh;
        } catch {
          const cached = await caches.match(request, { ignoreSearch: true });
          if (cached) return cached;
          const shell = await caches.match('/index.html');
          if (shell) return shell;
          return new Response('لا يوجد اتصال بالإنترنت', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        }
      })()
    );
    return;
  }

  // static files: network first, cache only as the offline fallback.
  // Cache-first here meant a fresh deploy kept losing to the copy stored at
  // install time, so a phone could run yesterday's CSS for days.
  event.respondWith(
    (async () => {
      try {
        const fresh = await fetch(request);
        if (fresh && fresh.ok) {
          const cache = await caches.open(VERSION);
          cache.put(request, fresh.clone()).catch(() => {});
        }
        return fresh;
      } catch {
        const cached = await caches.match(request);
        return cached || new Response('', { status: 504 });
      }
    })()
  );
});

// --- Web Push (9.9.5) ---------------------------------------------------
// Notifications are an extra: if the browser cannot show them the witness
// still sees the queue on /witness-desk.
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : '' }; }
  const title = data.title || 'Witness Economy';
  const options = {
    body: data.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/favicon-32.png',
    dir: 'rtl',
    lang: 'ar',
    tag: 'witness-queue',
    data: { url: data.url || '/witness-desk' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/witness-desk';
  event.waitUntil((async () => {
    const all = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (c.url.includes(target) && 'focus' in c) return c.focus();
    }
    return clients.openWindow(new URL(target, self.location.origin).href);
  })());
});
