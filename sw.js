/* Universal Doc offline helper (web version and Windows app only; the phone apps don't need it).
   Keeps a copy of the app on the device after the first visit, keeps each library once it has been
   used (or once "Get ready for no signal" runs), and receives files shared from other apps on Android. */
const VERSION = '20261221204724';
const SHELL = 'ud-shell-' + VERSION;
const LIBS = 'ud-libs';
const SHELL_FILES = ['./', 'index.html', 'app.js', 'manifest.webmanifest', 'fonts/fonts.css',
  'fonts/chakra-petch-latin-600-normal.woff2', 'fonts/chakra-petch-latin-700-normal.woff2',
  'fonts/inter-latin-400-normal.woff2', 'fonts/inter-latin-500-normal.woff2',
  'fonts/inter-latin-600-normal.woff2', 'fonts/inter-latin-700-normal.woff2',
  'icons/favicon-192.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('ud-shell-') && k !== SHELL).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  // Files shared from another app (Android "Share > Universal Doc")
  if (req.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const form = await req.formData();
        const c = await caches.open('ud-shared');
        let i = 0;
        for (const f of form.getAll('files')) {
          if (!f || typeof f === 'string') continue;
          await c.put(new Request('./shared/' + Date.now() + '-' + (i++)), new Response(f, {
            headers: { 'content-type': f.type || 'application/octet-stream', 'x-name': encodeURIComponent(f.name || 'shared') }
          }));
        }
      } catch (err) { /* nothing usable was shared */ }
      return Response.redirect('./?shared=1', 303);
    })());
    return;
  }
  if (req.method !== 'GET') return;

  // Libraries never change for a given version folder, so the saved copy is always right.
  if (url.pathname.includes('/vendor/')) {
    e.respondWith(caches.open(LIBS).then(async c => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) c.put(req, res.clone());
      return res;
    }));
    return;
  }

  // The app itself: use the newest copy when online, the saved copy when not.
  e.respondWith((async () => {
    const c = await caches.open(SHELL);
    try {
      const res = await fetch(req);
      if (res.ok) c.put(req, res.clone());
      return res;
    } catch (err) {
      return (await c.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' ? c.match('index.html') : Response.error());
    }
  })());
});
