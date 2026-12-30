/**
 * MangaVault Service Worker
 * GitHub Pages（サブディレクトリ含む）で安全に動作する相対パス構成。
 * - アプリ本体（HTML / manifest / icon）: Network First（更新を優先しつつオフライン起動を保証）
 * - 外部CDN（PDF.js / Tailwind / Google Fonts）: Stale-While-Revalidate（高速起動＆オフライン対応）
 */

const CACHE_VERSION = 'mangavault-v1.0.0';
const APP_CACHE = `${CACHE_VERSION}-app`;
const RUNTIME_CACHE = `${CACHE_VERSION}-runtime`;

// 相対パスで同一オリジンの必須ファイルをプリキャッシュ
const APP_SHELL_URLS = [
  './',
  './index.html',
  './manifest.json',
  './icon.svg'
];

// 初回オンライン時にキャッシュを試みる外部CDNリソース
const EXTERNAL_PRECACHE_URLS = [
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://cdn.tailwindcss.com'
];

/** 1件単位で安全にキャッシュへ追加（1つの失敗でSW全体が壊れないようにする） */
async function safeCacheUrl(cache, url) {
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (res && (res.ok || res.type === 'opaque')) {
      await cache.put(url, res.clone());
      return;
    }
  } catch (_) {
    // 通常CORS取得に失敗した場合はno-cors（opaque）で再試行
  }
  try {
    const opaqueRes = await fetch(url, { mode: 'no-cors' });
    if (opaqueRes) {
      await cache.put(url, opaqueRes);
    }
  } catch (err) {
    console.warn('[SW] キャッシュスキップ:', url, err);
  }
}

// インストールイベント：アプリシェルと主要ライブラリをキャッシュ
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const appCache = await caches.open(APP_CACHE);
    const runtimeCache = await caches.open(RUNTIME_CACHE);

    await Promise.allSettled(APP_SHELL_URLS.map((url) => safeCacheUrl(appCache, url)));
    await Promise.allSettled(EXTERNAL_PRECACHE_URLS.map((url) => safeCacheUrl(runtimeCache, url)));

    await self.skipWaiting();
  })());
});

// アクティベートイベント：古いバージョンのキャッシュを掃除
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k !== APP_CACHE && k !== RUNTIME_CACHE)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

// クライアントからのメッセージで即時更新に対応
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

// 同一オリジン向け: Network First（オンラインは最新取得、オフラインはキャッシュ）
async function networkFirst(request, cacheName, isNavigation = false) {
  const cache = await caches.open(cacheName);
  try {
    const networkResponse = await fetch(request);
    if (networkResponse && networkResponse.ok) {
      cache.put(request, networkResponse.clone());
    }
    return networkResponse;
  } catch (_) {
    const cached = await cache.match(request);
    if (cached) return cached;
    if (isNavigation) {
      // GitHub Pagesサブディレクトリ配下のフォールバック
      return (await cache.match('./index.html')) || (await cache.match('./'));
    }
    return new Response('オフラインのため読み込めませんでした。', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
}

// 外部CDN向け: Stale-While-Revalidate（キャッシュを即返ししつつ裏で更新）
async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);

  const fetchPromise = fetch(request)
    .then((networkResponse) => {
      if (networkResponse && (networkResponse.ok || networkResponse.type === 'opaque')) {
        cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    })
    .catch(() => null);

  if (cached) return cached;
  const fresh = await fetchPromise;
  if (fresh) return fresh;
  return new Response('', { status: 504 });
}

// フェッチインターセプト
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // 同一オリジン（アプリ本体）
  if (url.origin === self.location.origin) {
    event.respondWith(networkFirst(request, APP_CACHE, request.mode === 'navigate'));
    return;
  }

  // 信頼済み外部CDN（PDF.js / Tailwind / Google Fonts）
  const cacheableHosts = [
    'cdnjs.cloudflare.com',
    'cdn.tailwindcss.com',
    'fonts.googleapis.com',
    'fonts.gstatic.com'
  ];
  if (cacheableHosts.includes(url.hostname)) {
    event.respondWith(staleWhileRevalidate(request, RUNTIME_CACHE));
  }
});