/* RiDisc Web PWA Service Worker (100% Static / Cloudflare Pages) */
const CACHE_NAME = 'ridisc-web-v2.1.0';
const BUILD = self.__RIDISC_BUILD;
const BUILD_ASSETS = new Set(BUILD?.assets);
const ACTIVE_CACHE = `${CACHE_NAME}-${BUILD?.revision ?? 'dev'}`;
const ORIGIN_PREFIX = `${self.location.origin}/`;

const APP_SHELL_URLS = [
  '/index.html',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/richard-avatar.jpg',
  '/voice-sound-icon.jpg',
  '/icons/icon-192.png',
  '/wasm/ridisc_dsp.wasm',
  '/wasm/ridisc_dsp_simd.wasm',
  '/js/gtcrn-worklet.js',
  '/js/gtcrn-worker.js',
  ...BUILD_ASSETS,
];

// Truly content-hashed or versioned assets safe for Cache-First
const IMMUTABLE_PREFIXES = [
  '/assets/',
  '/vendor/ort/',
  '/models/',
  '/icons/',
];

const IMMUTABLE_EXACT = new Set([
  '/favicon.svg',
  '/richard-avatar.jpg',
  '/voice-sound-icon.jpg',
]);

// Unhashed runtime scripts/WASM: Stale-While-Revalidate so deploys update cleanly without stale worklets
const SWR_PREFIXES = [
  '/js/',
  '/wasm/',
];

let cachePromise = null;
function getCache() {
  if (!cachePromise) {
    cachePromise = caches.open(ACTIVE_CACHE).catch((err) => {
      cachePromise = null;
      throw err;
    });
  }
  return cachePromise;
}

function isImmutableAsset(pathname) {
  if (IMMUTABLE_EXACT.has(pathname)) return true;
  for (let i = 0; i < IMMUTABLE_PREFIXES.length; i += 1) {
    if (pathname.startsWith(IMMUTABLE_PREFIXES[i])) return true;
  }
  return false;
}

function isSwrAsset(pathname) {
  for (let i = 0; i < SWR_PREFIXES.length; i += 1) {
    if (pathname.startsWith(SWR_PREFIXES[i])) return true;
  }
  return false;
}

function validAsset(pathname, response) {
  if (!response || !response.ok || response.status === 206) return false;
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (pathname === '/index.html') return type === 'text/html';
  if (type === 'text/html') return false;
  if (pathname.endsWith('.wasm')) return type === 'application/wasm';
  if (pathname.endsWith('.js') || pathname.endsWith('.mjs')) return /javascript|ecmascript/.test(type);
  if (pathname.endsWith('.css')) return type === 'text/css';
  return true;
}

function cachePutSafe(key, response, pathname) {
  if (!validAsset(pathname, response) || response.type !== 'basic') return Promise.resolve();
  const copy = response.clone();
  return getCache()
    .then((cache) => cache.put(key, copy))
    .catch(() => {
      // Non-fatal in quota-restricted/private browsing contexts
    });
}

async function precacheShell() {
  const cache = await getCache();
  // A SPA host can return index.html with HTTP 200 for a missing chunk.
  // Check all responses first. A broken update must leave the old worker active.
  const entries = await Promise.all(APP_SHELL_URLS.map(async (url) => {
    const response = await fetch(url, { cache: 'reload' });
    if (!validAsset(url, response)) {
      throw new Error(`PWA asset unavailable: ${url}`);
    }
    if (url === '/index.html' && BUILD) {
      const html = await response.clone().text();
      const entry = BUILD.assets.find((asset) => /^\/assets\/index-.*\.js$/.test(asset));
      if (!entry || !html.includes(entry)) throw new Error('PWA build changed during installation');
    }
    return [url, response];
  }));
  await Promise.all(entries.map(([url, response]) => cache.put(url, response)));
}

self.addEventListener('install', (event) => {
  event.waitUntil(precacheShell());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('ridisc-web-v') && key !== ACTIVE_CACHE)
            .map((staleKey) => caches.delete(staleKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  // Fast-path origin check avoids allocating URL objects for third-party requests
  const rawUrl = request.url;
  if (!rawUrl.startsWith(ORIGIN_PREFIX)) return;

  const qIdx = rawUrl.indexOf('?', ORIGIN_PREFIX.length);
  const hIdx = rawUrl.indexOf('#', ORIGIN_PREFIX.length);
  const endIdx =
    qIdx !== -1 && hIdx !== -1
      ? Math.min(qIdx, hIdx)
      : qIdx !== -1
        ? qIdx
        : hIdx !== -1
          ? hIdx
          : rawUrl.length;
  const pathname = rawUrl.slice(ORIGIN_PREFIX.length - 1, endIdx);

  if (pathname === '/sw.js' || pathname.startsWith('/soundboard/') || request.headers.has('range')) return;

  // Only installation may replace the offline HTML, together with its matching chunks.
  if (request.mode === 'navigate' || pathname === '/' || pathname === '/index.html') {
    event.respondWith(
      fetch(request).catch(() => null).then(async (response) => {
        if (response && response.status < 500) return response;
        return (await cachedResponse('/index.html')) || response || Response.error();
      })
    );
    return;
  }

  // Immutable content-hashed / versioned assets: Cache-First directly against active cache
  if (isImmutableAsset(pathname)) {
    // Module preloads can include Origin while the install fetch doesn't. Only
    // the public, hashed bundle is identical across those Vary: Origin variants.
    const options = BUILD_ASSETS.has(pathname)
      ? { ignoreVary: true }
      : { ignoreSearch: IMMUTABLE_EXACT.has(pathname) || pathname.startsWith('/icons/') };
    event.respondWith(
      cachedResponse(request, options).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          event.waitUntil(cachePutSafe(request, response, pathname));
          return response;
        });
      })
    );
    return;
  }

  // Unhashed runtime assets (/js/*, /wasm/*): Stale-While-Revalidate (instant + always self-healing)
  if (isSwrAsset(pathname)) {
    const network = fetch(request);
    event.waitUntil(network.then((response) => cachePutSafe(request, response, pathname)).catch(() => {}));
    event.respondWith(cachedResponse(request, { ignoreVary: APP_SHELL_URLS.includes(pathname) })
      .then((cached) => cached || network));
    return;
  }

  if (pathname === '/manifest.webmanifest') {
    event.respondWith(fetch(request).catch(() => cachedResponse(pathname)));
  }
});

async function cachedResponse(key, options) {
  try {
    return await (await getCache()).match(key, options);
  } catch {
    return undefined; // Cache storage may be blocked or evicted while online.
  }
}
