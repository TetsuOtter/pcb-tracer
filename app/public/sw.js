/*
 * PWA の service worker。オフラインで使うためではなく、インストール（ホーム画面に追加）できるようにするためのもの。
 * - /assets/（名前にハッシュの付いた JS・CSS）だけを cache-first で持つ。中身が変われば名前も変わるので古くならない
 * - ページ・API・写真は素通し（常に最新。データはサーバーが正）
 */
const CACHE = 'pcbt-assets-v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || !url.pathname.startsWith('/assets/')) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const hit = await c.match(e.request);
    if (hit) return hit;
    const res = await fetch(e.request);
    if (res.ok) c.put(e.request, res.clone());
    return res;
  })());
});
