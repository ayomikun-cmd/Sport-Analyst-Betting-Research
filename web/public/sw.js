/* Sport Analyst service worker: shows alerts, and opens the app without a
 * connection. The network always comes first, so a saved copy is only ever used
 * when there is no connection and never holds back an update. Prices and codes
 * (/api) are not saved: an old price is worse than none. */

const CACHE = 'sport-analyst-v1';
// What another app shared, until the Convert page takes it (see shared.js).
const SHARED = 'sa-shared';
const SHELL = ['/', '/style.css', '/design.css', '/img/logo.svg', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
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
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok && response.type === 'basic') {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE).then((cache) => cache.put(key, copy)));
        }
        return response;
      })
      .catch(async () => (await caches.match(key)) || Response.error()),
  );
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
