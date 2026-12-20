// Caches the app so it opens even with bad venue Wi-Fi. Bump VERSION on every release.
const VERSION = 'booth360-v19';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'manifest.json', 'qrcode.js', 'v.html', 'get.html', 'station.html', 'station.js', 'station.json', 'link.js', 'peerjs.min.js', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
  'frames/grinch.webp', 'frames/grinch-s.webp', 'frames/candy-cane.webp', 'frames/candy-cane-s.webp', 'frames/winter-wonderland.webp', 'frames/winter-wonderland-s.webp', 'frames/feliz-navidad.webp', 'frames/feliz-navidad-s.webp', 'frames/santas-nice-list.webp', 'frames/santas-nice-list-s.webp', 'frames/christmas-river.webp', 'frames/christmas-river-s.webp', 'frames/peoria-downtown.webp', 'frames/peoria-downtown-s.webp'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', (e) => {
  // Only the app's own files; never cache uploads, videos or email calls.
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  // network first, cache fallback (so updates show up when online)
  e.respondWith(fetch(e.request).then((r) => {
    const copy = r.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); return r;
  }).catch(() => caches.match(e.request)));
});
