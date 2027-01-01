/* Sport Analyst service worker: shows alerts, and opens the app without a
 * connection. The network always comes first, so a saved copy is only used when
 * there is no connection, or one that does not answer: some phone networks take
 * a request and leave it hanging, which used to show a blank page. Prices and
 * codes (/api) are not saved: an old price is worse than none. */

const CACHE = 'sport-analyst-v1';
// What another app shared, until the Convert page takes it (see shared.js).
const SHARED = 'sa-shared';
// How long the network may keep a page waiting when there is a saved copy.
const PATIENCE = 4000;
// Pages opened from the saved copy: their files come from it too, so that one
// page is never made of two versions.
const saved = new Set();
// Everything the page needs to open (tests/offline.test.mjs checks the list).
const SHELL = [
  '/',
  '/style.css',
  '/design.css',
  '/img/logo.svg',
  '/manifest.webmanifest',
  '/app.js',
  '/edit-ui.js',
  '/feed-state.js',
  '/feed-ui.js',
  '/install-ui.js',
  '/live-ui.js',
  '/market-name.js',
  '/money.js',
  '/punters.js',
  '/record-store.js',
  '/request.js',
  '/shared.js',
  '/slip-picture.js',
  '/slip-view.js',
  '/slips-state.js',
  '/slips-ui.js',
  '/sync-code.js',
  '/sync-ui.js',
  '/tipsters-ui.js',
  '/track-record-ui.js',
  '/ui-behavior.js',
  '/views.js',
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(CACHE)
      // One by one: a file that fails must not lose the others.
      .then((cache) => Promise.allSettled(SHELL.map((file) => cache.add(file))))
      .catch(() => null),
  );
});

self.addEventListener('activate', (event) =>
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(names.filter((name) => name !== CACHE && name !== SHARED).map((name) => caches.delete(name))),
      )
      .then(() => self.clients.claim()),
  ),
);

/** Keeps a shared picture or text, then opens Convert. */
async function takeShare(request) {
  try {
    const form = await request.formData();
    await caches.delete(SHARED);
    const cache = await caches.open(SHARED);
    const pictures = form.getAll('pictures').filter((file) => file instanceof File && file.size);
    await Promise.all(
      pictures
        .slice(0, 4)
        .map((file, index) =>
          cache.put(`/shared/${index}`, new Response(file, { headers: { 'content-type': file.type } })),
        ),
    );
    const text = ['title', 'text', 'url'].map((name) => form.get(name) || '').join(' ');
    await cache.put('/shared/text', new Response(text));
  } catch {
    /* Convert still opens, and says nothing usable was shared */
  }
  return Response.redirect('/?shared=1#scan', 303);
}

async function load(event, key) {
  const { request } = event;
  const copy = await caches.match(key);
  const opening = request.mode === 'navigate';
  if (copy && !opening && saved.has(event.clientId)) return copy;
  const stop = new AbortController();
  const timer = copy ? setTimeout(() => stop.abort(), PATIENCE) : 0;
  try {
    const response = await fetch(request, { signal: stop.signal });
    if (response.ok && response.type === 'basic') {
      const fresh = response.clone();
      event.waitUntil(caches.open(CACHE).then((cache) => cache.put(key, fresh)));
    }
    return response;
  } catch {
    if (copy && opening) saved.add(event.resultingClientId);
    return copy || Response.error();
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method === 'POST' && url.origin === self.location.origin && url.pathname === '/share') {
    event.respondWith(takeShare(request));
    return;
  }
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (/^\/(api|go|convert)\//.test(url.pathname)) return;
  // A shared slip has its own address, but it is the same page.
  const key = request.mode === 'navigate' ? '/' : request;
  event.respondWith(load(event, key));
});

self.addEventListener('push', (event) => {
  let data;
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Sport Analyst', body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'Sport Analyst', {
      body: data.body || '',
      tag: data.tag || undefined,
      renotify: Boolean(data.tag),
      icon: '/img/icon-192.png',
      badge: '/img/icon-192.png',
      data: { url: data.url || '/#live' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/#live', self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      for (const client of windows) {
        if (new URL(client.url).origin === self.location.origin) {
          client.navigate(target).catch(() => null);
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
