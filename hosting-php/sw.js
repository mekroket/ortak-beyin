/* OmniBase Cloud PWA Service Worker */
const CACHE = 'omnibase-cloud-v21';
const ASSETS = ['/', '/app.html', '/guide.html', '/hakkimizda.html', '/landing.css', '/landing.js', '/pages.js', '/styles.css', '/icons.js', '/i18n.js', '/e2e.js', '/app.js', '/manifest.json', '/hero-landscape.jpg', '/footer-dome.jpg', '/bento-chat.jpg', '/bento-layers.jpg', '/bento-vault.jpg', '/icon.svg', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' })))).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (
    url.origin !== self.location.origin ||
    url.pathname.endsWith('api.php') ||
    url.pathname.startsWith('/admin') ||
    url.pathname.startsWith('/indir/') ||
    url.pathname.startsWith('/downloads/')
  ) {
    return;
  }
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      // Offline: the exact file, or the installed copy of it under another ?v=
      .catch(async () => (await caches.match(req)) || caches.match(req, { ignoreSearch: true }))
  );
});
