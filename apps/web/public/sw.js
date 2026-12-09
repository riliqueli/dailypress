// Static shell only. Reading content and pending operations live in IndexedDB.
const SHELL_PREFIX = 'dailypress-shell-';
const SHELL_CACHE = SHELL_PREFIX + 'v9';
const SHELL_URLS = ['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];
const DIGEST_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_URLS).catch(() => undefined)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((key) => key.startsWith(SHELL_PREFIX) && key !== SHELL_CACHE).map((key) => caches.delete(key))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/v1/')) return;
  const shellAsset = !url.search && (SHELL_URLS.includes(url.pathname) || /^\/assets\/[^/]+$/.test(url.pathname));
  if (!shellAsset && req.mode !== 'navigate') return;

  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    let res;
    try {
      const fetchReq = req.mode === 'navigate' || url.pathname === '/'
        ? new Request(req, { cache: 'no-cache' })
        : req;
      res = await fetch(fetchReq);
    } catch {
      return (shellAsset ? await cache.match(req) : undefined) ??
        (req.mode === 'navigate' ? await cache.match('/') : undefined) ??
        new Response('Offline', { status: 503 });
    }
    if (shellAsset && res.ok && res.type === 'basic' && !res.redirected &&
        !/\b(?:private|no-store)\b/i.test(res.headers.get('Cache-Control') || '')) {
      await cache.put(req, res.clone()).catch(() => undefined);
    }
    return res;
  })());
});

function notificationTarget(digestId, url) {
  if (typeof digestId === 'string' && DIGEST_ID.test(digestId)) return '/digest/' + digestId;
  if (typeof url === 'string' && /^\/digest\/[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(url)) return url;
  return '/';
}

// Worker payload: title, body, digestId, ackTicket, url.
self.addEventListener('push', (event) => {
  let data = {};
  try {
    const json = event.data?.json();
    if (json && typeof json === 'object') data = json;
  } catch {
    // Use a generic notification when the payload cannot be decoded.
  }
  const digestId = typeof data.digestId === 'string' && DIGEST_ID.test(data.digestId) ? data.digestId : '';
  const target = notificationTarget(digestId, data.url);

  event.waitUntil((async () => {
    await self.registration.showNotification(
      typeof data.title === 'string' && data.title ? data.title.slice(0, 160) : '每日三报 · 晚报汇总',
      {
        body: typeof data.body === 'string' && data.body ? data.body.slice(0, 320) : '点击阅读最新一期日报汇总',
        icon: '/icons/icon-192.png',
        badge: '/icons/icon-192.png',
        tag: digestId ? 'digest-' + digestId : 'dailypress-daily',
        renotify: false,
        data: { url: target, digestId },
      },
    );
    if (digestId && typeof data.ackTicket === 'string' && data.ackTicket.length <= 2048) {
      await fetch('/v1/push/ack', {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ackTicket: data.ackTicket }),
      }).catch(() => undefined);
    }
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data;
  const target = notificationTarget(data?.digestId, data?.url);
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if (new URL(client.url).origin !== self.location.origin) continue;
      const navigated = await client.navigate(target).catch(() => null);
      if (navigated) return navigated.focus();
    }
    return self.clients.openWindow(target);
  })());
});
