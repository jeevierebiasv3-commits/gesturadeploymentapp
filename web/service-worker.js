/* service-worker.js — offline app shell for the static (in-browser) Gestura PWA.

   Unlike the Flask build, there are NO live server streams to exclude — all
   recognition runs in the browser. We cache the same-origin app shell + TF.js
   model on install, and opportunistically runtime-cache the CDN assets (TF.js,
   MediaPipe wasm, the hand-landmark model, fonts) so a second visit works fully
   offline. Camera access itself never touches the SW. */

const CACHE = 'gestura-web-v1';

// same-origin core to precache on install
const SHELL = [
  '/',
  '/index.html',
  '/css/style.css',
  '/css/sequence.css',
  '/js/app.js',
  '/js/engine.js',
  '/js/hand_features.js',
  '/model/model.json',
  '/model/seq_labels.json',
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
];

// cross-origin hosts whose GET responses we runtime-cache (CORS-enabled CDNs)
function runtimeCacheable(url) {
  return url.origin === location.origin ||
    url.host.endsWith('jsdelivr.net') ||
    url.host.endsWith('googleapis.com') ||
    url.host.endsWith('gstatic.com');
}

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      // addAll fails the whole install if any single URL 404s; add individually
      .then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;                 // POST/etc → network

  const url = new URL(req.url);

  // navigations: network-first for fresh HTML, fall back to cached shell
  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        const c = await caches.open(CACHE);
        c.put('/', res.clone());
        return res;
      } catch (_) {
        return (await caches.match('/')) || (await caches.match('/index.html')) || Response.error();
      }
    })());
    return;
  }

  // everything else: cache-first (these assets are versioned/immutable enough),
  // falling back to network and caching what succeeds.
  e.respondWith((async () => {
    const cached = await caches.match(req);
    if (cached) return cached;
    try {
      const res = await fetch(req);
      // cache successful same-origin + allowed-CDN responses (incl. opaque CDN)
      if (res && (res.ok || res.type === 'opaque') && runtimeCacheable(url)) {
        const c = await caches.open(CACHE);
        c.put(req, res.clone());
      }
      return res;
    } catch (_) {
      return cached || Response.error();
    }
  })());
});
