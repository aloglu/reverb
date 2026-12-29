// The app shell for opening reverb without a connection: the page and every file it needs.
// Cards and answers are never here: they come from /api/, which this file leaves alone.
// The app keeps card recordings in a store of its own (src/lib/speech.ts).
const CACHE_NAME = 'reverb-shell-v4';
const FIXED_URLS = ['/manifest.webmanifest', '/icon.svg?v=2', '/icon-192.png?v=2', '/apple-touch-icon.png?v=2'];

/** The /assets/ files that a page or a stylesheet names. */
const assetsIn = (text, base) =>
  [...text.matchAll(/(?:src|href)="([^"]+)"|url\(\s*["']?([^"')]+)["']?\s*\)/g)]
    .map((m) => new URL(m[1] || m[2], base))
    .filter((url) => url.origin === self.location.origin && url.pathname.startsWith('/assets/'))
    .map((url) => url.href);

/**
 * Keep one version of the app: the files of this page go in first, then the page,
 * then the files of the old version go out. If a file cannot be loaded, nothing
 * changes and the old version stays complete.
 */
async function keepShell(html, headers) {
  const cache = await caches.open(CACHE_NAME);
  const wanted = new Set();
  const add = async (href) => {
    if (wanted.has(href)) return;
    wanted.add(href);
    let res = await cache.match(href);
    if (!res) {
      res = await fetch(href);
      const type = res.headers.get('content-type') || '';
      if (!res.ok || type.includes('text/html')) throw new Error(`No ${href}`);
      await cache.put(href, res.clone());
    }
    if (href.endsWith('.css')) await Promise.all(assetsIn(await res.text(), href).map(add));
  };
  await Promise.all(assetsIn(html, self.location.origin).map(add));
  // The page keeps its headers, because the security policy is one of them. The text is no longer compressed.
  const kept = new Headers(headers);
  kept.delete('content-encoding');
  kept.delete('content-length');
  await cache.put('/', new Response(html, { headers: kept }));
  for (const request of await cache.keys()) {
    if (new URL(request.url).pathname.startsWith('/assets/') && !wanted.has(request.url)) await cache.delete(request);
  }
}

/** After a page load: keep the new version if there is one. */
async function refreshShell(res) {
  const html = await res.text();
  const kept = await caches.match('/', { cacheName: CACHE_NAME });
  if (!kept || (await kept.text()) !== html) await keepShell(html, res.headers);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await cache.addAll(FIXED_URLS.map((url) => new Request(url, { cache: 'no-cache' })));
      const page = await fetch('/', { cache: 'no-cache' });
      if (!page.ok) throw new Error('No page');
      await keepShell(await page.text(), page.headers);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('reverb-shell-') && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Never cache API calls so auth and FSRS state stay fresh
  if (['/api/', '/oauth/', '/.well-known/', '/mcp'].some((path) => url.pathname.startsWith(path))) return;
  if (url.searchParams.has('authorize') || url.searchParams.has('approval')) return;

  // The name of an /assets/ file changes with its content, so a kept copy is always right.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(caches.match(request).then((kept) => kept || fetch(request)));
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(async (res) => {
          // 502 to 504: a proxy answers, but reverb does not. The app says so better than the proxy's page.
          if (res.status >= 502 && res.status <= 504) return (await caches.match('/')) || res;
          const type = res.headers.get('content-type') || '';
          if (res.ok && !res.redirected && type.includes('text/html')) event.waitUntil(refreshShell(res.clone()).catch(() => undefined));
          return res;
        })
        .catch(async () => (await caches.match('/')) || Response.error()),
    );
    return;
  }

  event.respondWith(fetch(request).catch(async () => (await caches.match(request)) || Response.error()));
});

// A push always has a visible notification. The payload contains no card or stack text.
self.addEventListener('push', (event) => {
  const { body, path, tag, badge } = event.data.json();
  const tasks = [self.registration.showNotification('reverb', {
    body, tag, data: { path }, icon: '/icon-192.png?v=2',
  })];
  if (Number.isSafeInteger(badge) && badge >= 0 && self.navigator.setAppBadge) {
    tasks.push(badge ? self.navigator.setAppBadge(badge) : self.navigator.clearAppBadge());
  }
  event.waitUntil(Promise.all(tasks));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data.path, self.location.origin);
  if (target.origin !== self.location.origin) return;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const exact = windows.find(client => client.url === target.href);
    if (exact) return exact.focus();
    // Do not navigate an unrelated tab away from an unfinished review.
    return self.clients.openWindow(target.href);
  })());
});
