// 第一次開啟時把整個 APP 和地圖存進手機，之後不需要網路。改檔案時要把 VERSION 加一。
const VERSION = 'meter-map-app-1';
const FILES = ['index.html', 'style.css', 'app.js', 'lib.js', 'db.js', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png', 'data/map.json',
  'vendor/maplibre-gl.css', 'vendor/maplibre-gl.mjs', 'vendor/maplibre-gl-worker.mjs', 'vendor/maplibre-gl-shared.mjs'];
addEventListener('install', e => e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))));
addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('meter-map-app-') && k !== VERSION) await caches.delete(k);
  await clients.claim();
})()));
addEventListener('message', e => { if (e.data === 'update') skipWaiting(); });
addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(registration.scope)) return;
  e.respondWith((async () => {
    const c = await caches.open(VERSION);
    const hit = await c.match(e.request.mode === 'navigate' ? 'index.html' : e.request, { ignoreSearch: true });
    return hit || fetch(e.request);
  })());
});
