const APP_CACHE_NAME = 'vs-test-app-v38';
const PAPERS_CACHE_NAME = 'vs-test-papers-offline-v4';
const VALID_CACHES = [APP_CACHE_NAME, PAPERS_CACHE_NAME];

async function isPoisonedErrorResponse(res) {
  try {
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('html')) return false;
    const text = await res.clone().text();
    return (
      text.includes('Your application failed to start') ||
      text.includes('error during the build process') ||
      text.includes('VS_CBT_HTML_NOT_FOUND') ||
      (text.length < 4000 && text.includes('Cannot GET /'))
    );
  } catch {
    return false;
  }
}

const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/manifest.webmanifest?v=3',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png',
  '/favicon.png',
  '/assets/aistudio/Screenshot_2026-11-11-14-19-47-09_40deb401b9ffe8e1df2f1cc5ba480b12_d6e28b87.jpg',
  '/assets/aistudio/Screenshot_2026-11-11-14-19-47-09_40deb401b9ffe8e1df2f1cc5ba480b12_d6e28b87.jpg?v=3',
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(APP_CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        PRECACHE_URLS.map((u) =>
          fetch(u, { cache: 'reload' })
            .then((res) => {
              if (res && res.ok) return cache.put(u, res);
            })
            .catch(() => {})
        )
      );
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.map((key) => {
            if (!VALID_CACHES.includes(key)) {
              return caches.delete(key);
            }
            return Promise.resolve();
          })
        )
      )
      .then(() =>
        caches
          .open(PAPERS_CACHE_NAME)
          .then(async (paperCache) => {
            const reqs = await paperCache.keys();
            await Promise.all(
              reqs.map(async (r) => {
                if (!r.url.includes('/qimg/')) return;
                try {
                  const m = await paperCache.match(r);
                  if (!m) return;
                  const blob = await m.clone().blob();
                  if (blob.size <= 120) {
                    await paperCache.delete(r);
                  }
                } catch {}
              })
            );
          })
          .catch(() => {})
      )
      .then(() => self.clients.claim())
  );
});

function isTestPaperOrAssetPath(pathname) {
  return (
    pathname.endsWith('/paper.html') ||
    pathname.endsWith('/html') ||
    pathname.startsWith('/api/store/test/') ||
    pathname.startsWith('/api/store/pdf/') ||
    pathname.startsWith('/static-store/paper/') ||
    pathname.startsWith('/static-store/test/') ||
    pathname.startsWith('/static-store/pdf/') ||
    pathname.startsWith('/assets/aistudio/')
  );
}

function isBootstrapPath(pathname) {
  return (
    pathname === '/api/store/bootstrap' ||
    pathname === '/static-store/bootstrap.json' ||
    pathname === '/api/store/students'
  );
}

self.addEventListener('fetch', (event) => {
  const method = event.request.method;
  if (method !== 'GET' && method !== 'HEAD') return;
  const url = new URL(event.request.url);

  // Never intercept Firebase Auth / Google OAuth handler routes or cross-origin requests (except Google Fonts)
  const isGoogleFont =
    url.hostname.includes('fonts.googleapis.com') ||
    url.hostname.includes('fonts.gstatic.com');
  if (url.origin !== self.location.origin && !isGoogleFont) {
    return;
  }
  if (
    url.pathname.startsWith('/__/auth/') ||
    url.pathname.startsWith('/__/firebase/') ||
    url.pathname === '/api/store/stream' ||
    url.pathname.startsWith('/api/battle/')
  ) {
    return;
  }

  // 1. Test papers, HTML, questions JSON, PDFs, and question images (/qimg):
  //    Cache-first + version validation (for GET), and network-first/cached fallback for HEAD.
  if (isTestPaperOrAssetPath(url.pathname)) {
    const canonicalPathKey = url.origin + url.pathname;
    const isExplicitOfflineInline = url.searchParams.get('offline') === '1';
    const isSkipHtml =
      url.searchParams.get('skipHtml') === '1' || url.searchParams.get('skipHtml') === 'true';
    const isPaperHtml =
      url.pathname.endsWith('/paper.html') || url.pathname.startsWith('/static-store/paper/');
    const reqPaperVer = url.searchParams.get('v') || '';

    if (method === 'HEAD') {
      event.respondWith(
        caches.open(PAPERS_CACHE_NAME).then(async (cache) => {
          // Online: prefer live server HEAD so 404/updates are always accurate; offline: serve cached 200 OK
          if (navigator.onLine !== false) {
            try {
              const liveHead = await fetch(event.request);
              if (liveHead && liveHead.status !== 503) {
                return liveHead;
              }
            } catch {
              // fall through to cache
            }
          }
          const cached =
            (await cache.match(canonicalPathKey)) ||
            (await cache.match(event.request.url, { ignoreSearch: true })) ||
            (await caches.match(canonicalPathKey));
          if (cached) {
            return new Response(null, {
              status: 200,
              headers: {
                'Content-Type': cached.headers.get('content-type') || 'text/html; charset=utf-8',
                'X-VS-Offline-Cache': '1',
              },
            });
          }
          return new Response(null, { status: 503 });
        })
      );
      return;
    }

    event.respondWith(
      caches.open(PAPERS_CACHE_NAME).then(async (cache) => {
        const cacheKey = isSkipHtml ? canonicalPathKey + '?skipHtml=1' : canonicalPathKey;

        if (!isExplicitOfflineInline) {
          // Never cross-match ?skipHtml=1 JSON against full /api/store/test/:id JSON requests
          let cachedMatch = (await cache.match(cacheKey)) || (await cache.match(event.request));
          if (!cachedMatch && isPaperHtml) {
            cachedMatch = await cache.match(event.request, { ignoreSearch: true });
          }

          if (cachedMatch) {
            const cachedPaperVer = cachedMatch.headers.get('x-vs-paper-version') || '';
            const isVersionStale =
              isPaperHtml &&
              navigator.onLine !== false &&
              Boolean(reqPaperVer) &&
              Boolean(cachedPaperVer) &&
              cachedPaperVer !== reqPaperVer;

            if (!isVersionStale) {
              // Serve cached test paper & immutable /pimg/ + /qimg/ images instantly in 0ms without re-fetching!
              const isImmutableImg =
                url.pathname.includes('/pimg/') || url.pathname.includes('/qimg/');
              if (!isPaperHtml && !isImmutableImg && navigator.onLine !== false) {
                fetch(event.request)
                  .then((fresh) => {
                    if (fresh && fresh.status === 200) {
                      cache.put(cacheKey, fresh).catch(() => {});
                    }
                  })
                  .catch(() => {});
              }
              return cachedMatch;
            }
          }
        }

        try {
          const response = await fetch(event.request);
          const respCC = (response.headers.get('cache-control') || '').toLowerCase();
          const isEmptyQimg = response.headers.get('x-vs-qimg-empty') === '1';
          if (response && response.status === 200 && !isEmptyQimg && !respCC.includes('no-store')) {
            const ct = (response.headers.get('content-type') || '').toLowerCase();
            if (
              ct.includes('html') ||
              ct.includes('json') ||
              ct.includes('image') ||
              ct.includes('pdf') ||
              ct.includes('octet-stream')
            ) {
              // Never cache a SPA index.html fallback or proxy startup error page under a paper.html key
              const isExpressPaper = response.headers.get('x-vs-express-store') === '1';
              if (!isPaperHtml || isExpressPaper || url.pathname.startsWith('/static-store/paper/')) {
                const poisoned = await isPoisonedErrorResponse(response);
                if (!poisoned) {
                  const singleClone = response.clone();
                  cache.put(cacheKey, singleClone).catch(() => {});
                }
              }
            }
          }
          return response;
        } catch {
          const fallbackAny =
            (await cache.match(cacheKey)) ||
            (isPaperHtml ? await cache.match(event.request, { ignoreSearch: true }) : null) ||
            (await caches.match(cacheKey));
          if (fallbackAny) return fallbackAny;

          if (isSkipHtml || url.pathname.endsWith('.json')) {
            return new Response(JSON.stringify({ offline: true, questions: [] }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            });
          }

          return new Response(
            '<!doctype html><html><body style="font-family:system-ui;padding:24px;text-align:center;"><h3>Offline Mode — Checking saved test on device...</h3><script>try{window.parent.postMessage({type:"VS_CBT_HTML_NOT_FOUND"},"*")}catch(e){}</script></body></html>',
            { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
          );
        }
      })
    );
    return;
  }

  if (method !== 'GET') return;

  // 2. Portal Bootstrap (/api/store/bootstrap & /static-store/bootstrap.json):
  //    Network-first when online (stores latest full snapshot under canonical key), falls back to cached snapshot offline.
  if (isBootstrapPath(url.pathname)) {
    const canonicalKey = url.origin + url.pathname;
    event.respondWith(
      caches.open(APP_CACHE_NAME).then(async (cache) => {
        try {
          const response = await fetch(event.request, { cache: 'no-store' });
          if (response && response.status === 200) {
            if (!url.search.includes('sinceVersion=')) {
              cache.put(canonicalKey, response.clone()).catch(() => {});
            }
          }
          return response;
        } catch {
          const cachedFull =
            (await cache.match(canonicalKey)) ||
            (await cache.match(event.request, { ignoreSearch: true }));
          if (cachedFull) return cachedFull;
          const staticBoot = await cache.match(url.origin + '/static-store/bootstrap.json');
          if (staticBoot) return staticBoot;
          return new Response(JSON.stringify({ unchanged: true, offline: true }), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'X-VS-Offline-Fallback': '1',
            },
          });
        }
      })
    );
    return;
  }

  // 3. Google Fonts & static CDN assets: Cache-first for offline typography
  if (
    url.hostname.includes('fonts.googleapis.com') ||
    url.hostname.includes('fonts.gstatic.com')
  ) {
    event.respondWith(
      caches.open(APP_CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(event.request);
        if (cached) return cached;
        try {
          const res = await fetch(event.request);
          if (res && (res.status === 200 || res.type === 'opaque')) {
            cache.put(event.request, res.clone()).catch(() => {});
          }
          return res;
        } catch {
          return new Response('', { status: 200 });
        }
      })
    );
    return;
  }

  // 4. App Shell, Vite bundles (/assets/*, /src/*, /node_modules/*) & Navigation:
  //    Network-first with full Cache Storage fallback so refreshing or opening the app offline always works!
  event.respondWith(
    fetch(event.request)
      .then(async (response) => {
        if (response && response.status === 200 && (response.type === 'basic' || response.type === 'cors')) {
          const isBattleInviteNav =
            url.pathname.startsWith('/battle/') ||
            url.searchParams.has('battle') ||
            url.searchParams.has('room');
          const poisoned = await isPoisonedErrorResponse(response);
          if (!poisoned && !isBattleInviteNav) {
            const isRootShell = url.pathname === '/' || url.pathname === '/index.html';
            const responseClone = response.clone();
            const rootClone = isRootShell ? response.clone() : null;
            const indexClone = isRootShell ? response.clone() : null;
            caches.open(APP_CACHE_NAME).then((cache) => {
              cache.put(event.request, responseClone).catch(() => {});
              if (rootClone) cache.put(url.origin + '/', rootClone).catch(() => {});
              if (indexClone) cache.put(url.origin + '/index.html', indexClone).catch(() => {});
            });
          }
        }
        return response;
      })
      .catch(async () => {
        const cache = await caches.open(APP_CACHE_NAME);
        const exact =
          (await cache.match(event.request)) ||
          (await cache.match(event.request, { ignoreSearch: true }));
        if (exact) return exact;
        if (event.request.mode === 'navigate') {
          const rootMatch =
            (await cache.match(url.origin + '/')) ||
            (await cache.match(url.origin + '/index.html')) ||
            (await caches.match('/'));
          if (rootMatch) return rootMatch;
        }
        return Response.error();
      })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow('/');
      }
    })
  );
});
