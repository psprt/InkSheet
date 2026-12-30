const CACHE = 'inksheet-shell-v38';
const SHELL = [
  './',
  './index.html',
  './inksheet-i18n.js',
  './inksheet-store.js',
  './inksheet-zip.js',
  './inksheet-ink.js',
  './inksheet-comments.js',
  './inksheet-textedit.js',
  './inksheet-tools.js',
  './inksheet-translate.js',
  './inksheet-office.js',
  './inksheet-pdf.js',
  './inksheet-image.js',
  './vendor/pdf-lib.min.js',
  './vendor/pdf.min.mjs',
  './vendor/pdf.worker.min.mjs',
  './manifest.webmanifest',
  './icon.svg',
  './favicon-32.png',
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png'
];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL).catch(() => {})).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('inksheet-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  if (u.pathname.startsWith('/api/')) return;
  if (e.request.mode === 'navigate' || u.pathname === '/' || u.pathname.endsWith('/index.html')) {
    e.respondWith(
      caches.open(CACHE).then((cache) =>
        fetch(e.request).then((res) => {
          if (res && res.ok) cache.put(e.request, res.clone()).catch(() => {});
          return res;
        }).catch(() => cache.match(e.request).then((c) => c || cache.match('./index.html') || cache.match('./')))
      )
    );
    return;
  }
  e.respondWith(caches.match(e.request).then((c) => c || fetch(e.request)));
});
