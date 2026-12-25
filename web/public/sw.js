/// <reference lib="webworker" />
/* CryptionChat Web Service Worker — offline shell only; NEVER caches backend API or encrypted payloads */

const CACHE_NAME = 'cryptionchat-web-shell-v3';
const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './favicon.png',
  './icon-192.png',
  './icon-512.png',
];

const NETWORK_ONLY_PREFIXES = [
  '/cc-backend/',
  '/cc-proxy',
  '/pollinations-proxy/',
  '/pollinations-gen-proxy/',
  '/mymemory-proxy/',
  '/emoji-proxy/',
];

const NETWORK_ONLY_FILES = [
  'api.php',
  'download.php',
  'update.json',
  'beta_update.json',
  'get_broadcast.php',
  'send_feedback.php',
  'update_version.php',
  'predefinedimage.json',
  'join.php',
];

function shouldBypassCache(request) {
  if (request.method !== 'GET') return true;
  if (request.headers.has('Authorization') || request.headers.has('Range')) return true;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return true;

  for (const prefix of NETWORK_ONLY_PREFIXES) {
    if (url.pathname.startsWith(prefix)) return true;
  }

  for (const file of NETWORK_ONLY_FILES) {
    if (url.pathname.endsWith('/' + file) || url.pathname === '/' + file) return true;
  }

  return false;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS).catch(() => undefined))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  if (shouldBypassCache(event.request)) {
    return;
  }

  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
          }
          return response;
        })
        .catch(() => caches.match('./index.html').then((r) => r || Response.error())),
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      const networkFetch = fetch(event.request)
        .then((response) => {
          if (response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => cached);
      return cached || networkFetch;
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow('./');
      }
      return undefined;
    }),
  );
});
