/* Offline cache for LWH Offline Receiving. Bump VERSION with every deploy (must match APP_VERSION in app.js). */
const VERSION = '2.2.0';
const CACHE = 'lwh-receiving-' + VERSION;
const OCR = 'lwh-receiving-ocr';            // BOL text reader (~11 MB): kept across versions, filled on first use
const ASSETS = [
  './', 'index.html', 'app.css', 'app.js', 'config.js', 'items.js', 'bol.js', 'packet.js', 'manifest.json',
  'scanner.js', 'vendor/zxing/zxing-reader.js', 'vendor/zxing/zxing_reader.wasm', 'vendor/jspdf.umd.min.js', 'vendor/JsBarcode.all.min.js', 'vendor/tesseract/tesseract.min.js',
  'icons/icon-192.png', 'icons/icon-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('lwh-receiving-') && k !== CACHE && k !== OCR).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;   // Supabase and weather go straight to the network

  // Text reader files never change for a given path: cache first, forever.
  if (url.pathname.includes('/vendor/tesseract/') && !url.pathname.endsWith('tesseract.min.js')) {
    e.respondWith(caches.open(OCR).then(async (c) => {
      const hit = await c.match(req.url);
      if (hit) return hit;
      const res = await fetch(req);
      if (res && res.ok) c.put(req.url, res.clone());
      return res;
    }));
    return;
  }

  // App files: cache first so it opens with weak signal, refresh in the background.
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(req, { ignoreSearch: true });
      const net = fetch(req).then((res) => {
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      }).catch(() => null);
      if (hit) return hit;
      const res = await net;
      if (res) return res;
      if (req.mode === 'navigate') return cache.match('index.html');
      return new Response('Offline', { status: 503 });
    })
  );
});
