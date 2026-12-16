const SW_BUILD_VERSION = 'db5f68745172';
const CACHE_PREFIX = 'mellary-offline-';
const MANIFEST_URL = './offline-manifest.json';
const APP_SHELL_NETWORK_TIMEOUT_MS = 8000;
const CORE_PRECACHE_URLS = [
  './',
  './index.html',
  './flutter_bootstrap.js',
  './manifest.json',
  './sqlite3.wasm',
  './drift_worker.js',
  './apple-touch-icon.png',
  './icons/apple-touch-icon.png',
];

let activeCacheName = null;

async function cleanResponse(response) {
  if (!response || !response.redirected) {
    return response;
  }
  const body = await response.blob();
  const headers = new Headers(response.headers);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function fetchWithTimeout(request, options, timeoutMs) {
  if (typeof AbortController === 'undefined') {
    return fetch(request, options);
  }
  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timerId);
  }
}

async function resolveActiveCacheName(useNetworkFirst) {
  const manifest = await loadOfflineManifest(useNetworkFirst);
  if (manifest && manifest.version) {
    activeCacheName = `${CACHE_PREFIX}${manifest.version}`;
  }
  return activeCacheName;
}

async function cleanupOldCaches(keepCacheName) {
  if (!keepCacheName) return;
  const keys = await caches.keys();
  await Promise.all(
    keys.map((key) => {
      if (key.startsWith(CACHE_PREFIX) && key !== keepCacheName) {
        return caches.delete(key);
      }
      return Promise.resolve(false);
    }),
  );
}

async function loadOfflineManifestFromCache() {
  const cacheNames = await caches.keys();
  for (const name of cacheNames) {
    if (!name.startsWith(CACHE_PREFIX)) continue;
    const cache = await caches.open(name);
    const cached = await cache.match(MANIFEST_URL, { ignoreSearch: true });
    if (cached) {
      try {
        return await cached.json();
      } catch (_) {}
    }
  }
  return null;
}

async function loadOfflineManifest(useNetworkFirst) {
  if (!useNetworkFirst) {
    const cached = await loadOfflineManifestFromCache();
    if (cached) return cached;
  }

  try {
    const response = await fetchWithTimeout(
      `${MANIFEST_URL}?t=${Date.now()}`,
      { cache: 'no-store' },
      APP_SHELL_NETWORK_TIMEOUT_MS,
    );
    if (response.ok) {
      return await response.json();
    }
  } catch (_) {}

  // Offline fallback: look for a cached manifest if we ever stored one.
  return await loadOfflineManifestFromCache();
}

function sendReply(event, payload) {
  if (event.ports && event.ports[0]) {
    event.ports[0].postMessage(payload);
  } else if (event.source) {
    event.source.postMessage(payload);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const manifest = await loadOfflineManifest(true);
        if (manifest && manifest.version) {
          const cacheName = `${CACHE_PREFIX}${manifest.version}`;
          activeCacheName = cacheName;
          const cache = await caches.open(cacheName);
          try {
            const manifestResp = await fetch(`${MANIFEST_URL}?t=${Date.now()}`, {
              cache: 'no-store',
            });
            if (manifestResp.ok) {
              await cache.put(MANIFEST_URL, await cleanResponse(manifestResp));
            }
          } catch (_) {}
          await Promise.all(
            CORE_PRECACHE_URLS.map(async (url) => {
              try {
                const resp = await fetch(url, { cache: 'no-store' });
                if (resp && resp.ok) {
                  await cache.put(url, await cleanResponse(resp));
                }
              } catch (_) {}
            }),
          );
        }
      } catch (_) {}
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Point new requests at the current cache, but keep any previous cache
      // available as an offline fallback until the new version is fully cached.
      await resolveActiveCacheName(true);
      await self.clients.claim();
    })(),
  );
});

function isAppShellAsset(pathname) {
  // Keep manifest.json network-first while online so an installed Android app
  // picks up theme_color updates instead of a stale cached manifest.
  return (
    pathname.endsWith('/') ||
    pathname.endsWith('/index.html') ||
    pathname.endsWith('/manifest.json') ||
    pathname.endsWith('/flutter_bootstrap.js') ||
    pathname.endsWith('/main.dart.js') ||
    pathname.endsWith('/main.dart.js.enc')
  );
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Protected Pages build: main.dart.js exists only in the unlocked cache
  // on a device where the access passphrase was verified. The plaintext
  // bundle is never published to the hosting origin.
  if (url.pathname.endsWith('/main.dart.js')) {
    event.respondWith(
      (async () => {
        const keys = await caches.keys();
        for (const key of keys) {
          if (!key.startsWith('mellary-unlocked-')) continue;
          const cache = await caches.open(key);
          const match = await cache.match(request, { ignoreSearch: true });
          if (match) return match;
        }
        return new Response('// Locked', {
          status: 404,
          headers: {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      })(),
    );
    return;
  }

  if (url.pathname.endsWith('/offline-manifest.json')) {
    event.respondWith(
      fetch(request, { cache: 'no-store' })
        .then(async (response) => {
          if (response.ok) {
            try {
              const data = await response.clone().json();
              if (data && data.version) {
                activeCacheName = `${CACHE_PREFIX}${data.version}`;
                const cache = await caches.open(activeCacheName);
                cache.put(MANIFEST_URL, response.clone()).catch(() => {});
              }
            } catch (_) {}
          }
          return response;
        })
        .catch(() => caches.match(request, { ignoreSearch: true })),
    );
    return;
  }

  event.respondWith(
    (async () => {
      const targetCacheName =
        activeCacheName || (await resolveActiveCacheName(false));

      if (request.mode === 'navigate' || isAppShellAsset(url.pathname)) {
        let cachedFallback = null;
        if (targetCacheName) {
          const cache = await caches.open(targetCacheName);
          cachedFallback = await cache.match(request, { ignoreSearch: true });
          if (!cachedFallback && request.mode === 'navigate') {
            cachedFallback =
              (await cache.match('./index.html', { ignoreSearch: true })) ||
              (await cache.match('./', { ignoreSearch: true }));
          }
        }
        if (!cachedFallback) {
          cachedFallback = await caches.match(request, { ignoreSearch: true });
          if (!cachedFallback && request.mode === 'navigate') {
            cachedFallback =
              (await caches.match('./index.html', { ignoreSearch: true })) ||
              (await caches.match('./', { ignoreSearch: true }));
          }
        }

        if (cachedFallback && self.navigator && self.navigator.onLine === false) {
          return cleanResponse(cachedFallback);
        }

        try {
          const networkResponse = cachedFallback
            ? await fetchWithTimeout(
                request,
                { cache: 'no-store' },
                APP_SHELL_NETWORK_TIMEOUT_MS,
              )
            : await fetch(request, { cache: 'no-store' });
          if (request.mode === 'navigate' && networkResponse && networkResponse.status === 404 && cachedFallback) {
            return cleanResponse(cachedFallback);
          }
          if (networkResponse && networkResponse.ok) {
            const cleaned = await cleanResponse(networkResponse.clone());
            const latestCacheName =
              targetCacheName || (await resolveActiveCacheName(false));
            if (latestCacheName) {
              const cache = await caches.open(latestCacheName);
              cache.put(request, cleaned.clone()).catch(() => {});
              if (request.mode === 'navigate' && url.search) {
                cache.put('./index.html', cleaned.clone()).catch(() => {});
              }
            }
          }
          return networkResponse;
        } catch (err) {
          if (cachedFallback) {
            return cleanResponse(cachedFallback);
          }
          throw err;
        }
      }

      if (targetCacheName) {
        const cache = await caches.open(targetCacheName);
        const cached = await cache.match(request, { ignoreSearch: true });
        if (cached) return cached;
      }

      // A previous app version's cache stays as an offline fallback, but when
      // online an asset missing from the current cache is fetched fresh so an
      // updated build never serves stale images, fonts, or scripts.
      const fallbackCached = await caches.match(request, {
        ignoreSearch: true,
      });
      if (fallbackCached && self.navigator && self.navigator.onLine === false) {
        return fallbackCached;
      }

      try {
        const networkResponse = await fetch(request);
        if (networkResponse && networkResponse.ok) {
          const cacheName =
            targetCacheName || (await resolveActiveCacheName(false));
          if (cacheName) {
            const cache = await caches.open(cacheName);
            cache.put(request, networkResponse.clone()).catch(() => {});
          }
        }
        return networkResponse;
      } catch (err) {
        if (fallbackCached) return fallbackCached;
        throw err;
      }
    })(),
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'CHECK_CACHE_STATUS') {
    event.waitUntil(handleCheckCacheStatus(event));
  } else if (data.type === 'PRECACHE_ALL') {
    event.waitUntil(handlePrecacheAll(event));
  } else if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

async function handleCheckCacheStatus(event) {
  try {
    const manifest = await loadOfflineManifest(true);
    if (!manifest || !Array.isArray(manifest.files)) {
      sendReply(event, {
        type: 'CACHE_STATUS',
        isReady: false,
        cachedCount: 0,
        totalCount: 0,
        totalBytes: 0,
        version: '',
      });
      return;
    }

    const cacheName = `${CACHE_PREFIX}${manifest.version}`;
    const cache = await caches.open(cacheName);
    let cachedCount = 0;
    for (const file of manifest.files) {
      const match = await cache.match(file.url, { ignoreSearch: true });
      if (match) cachedCount++;
    }
    const isReady =
      manifest.files.length > 0 && cachedCount >= manifest.files.length;
    if (isReady) {
      activeCacheName = cacheName;
      cleanupOldCaches(cacheName).catch(() => {});
    }

    sendReply(event, {
      type: 'CACHE_STATUS',
      isReady,
      cachedCount,
      totalCount: manifest.files.length,
      totalBytes: manifest.totalBytes || 0,
      version: manifest.version || '',
    });
  } catch (error) {
    sendReply(event, {
      type: 'ERROR',
      message: error && error.message ? error.message : String(error),
    });
  }
}

async function handlePrecacheAll(event) {
  try {
    const manifest = await loadOfflineManifest(true);
    if (!manifest || !Array.isArray(manifest.files) || manifest.files.length === 0) {
      sendReply(event, {
        type: 'PRECACHE_ERROR',
        message: 'Offline manifest is missing or empty.',
      });
      return;
    }

    const cacheName = `${CACHE_PREFIX}${manifest.version}`;
    const cache = await caches.open(cacheName);
    activeCacheName = cacheName;

    // Cache the manifest itself for offline CHECK_CACHE_STATUS.
    try {
      const manifestResp = await fetch(`${MANIFEST_URL}?t=${Date.now()}`, {
        cache: 'no-store',
      });
      if (manifestResp.ok) {
        await cache.put(MANIFEST_URL, await cleanResponse(manifestResp));
      }
    } catch (_) {}

    const files = manifest.files;
    const total = files.length;
    const totalBytes = manifest.totalBytes || 0;
    let completed = 0;
    let bytesLoaded = 0;

    const batchSize = 4;
    for (let i = 0; i < total; i += batchSize) {
      const batch = files.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (entry) => {
          const response = await fetch(entry.url, { cache: 'no-store' });
          if (!response.ok) {
            throw new Error(`Failed to fetch ${entry.url} (${response.status})`);
          }
          await cache.put(entry.url, await cleanResponse(response));
          completed += 1;
          bytesLoaded += entry.bytes || 0;
        }),
      );

      sendReply(event, {
        type: 'PRECACHE_PROGRESS',
        completed,
        total,
        bytesLoaded,
        bytesTotal: totalBytes,
      });
    }

    // Clean up older cache versions once the new version is fully cached.
    const keys = await caches.keys();
    await Promise.all(
      keys.map((key) => {
        if (key.startsWith(CACHE_PREFIX) && key !== cacheName) {
          return caches.delete(key);
        }
        return Promise.resolve(false);
      }),
    );

    sendReply(event, {
      type: 'PRECACHE_DONE',
      version: manifest.version || '',
      total,
      totalBytes,
    });
  } catch (error) {
    sendReply(event, {
      type: 'PRECACHE_ERROR',
      message: error && error.message ? error.message : String(error),
    });
  }
}
