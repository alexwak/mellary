const SW_BUILD_VERSION = 'ee56a450bf06';
const IS_PROTECTED_BUILD = true;
const CACHE_PREFIX = 'mellary-offline-';
const LEGACY_UNLOCKED_CACHE_PREFIX = 'mellary-unlocked-';
const MANIFEST_URL = './offline-manifest.json';
const APP_SHELL_NETWORK_TIMEOUT_MS = 8000;
const ENCRYPTED_BUNDLE_NETWORK_TIMEOUT_MS = 60000;
const NOTIF_DB_NAME = 'mellary_notifications_db';
const NOTIF_STORE = 'state';
const NOTIF_KEY = 'scheduled';
const NOTIF_CATCH_UP_WINDOW_MS = 24 * 60 * 60 * 1000;
const CORE_PRECACHE_URLS = [
  './',
  './index.html',
  './flutter_bootstrap.js',
  './jsqr.min.js',
  './mellary_webrtc_sync.js',
  './manifest.json',
  './sqlite3.wasm',
  './drift_worker.js',
  './apple-touch-icon.png',
  './icons/apple-touch-icon.png',
  './icons/notification-badge-96.png',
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
      // Remove legacy passphrase-gate caches once running an open/public build.
      if (!IS_PROTECTED_BUILD && key.startsWith(LEGACY_UNLOCKED_CACHE_PREFIX)) {
        return caches.delete(key);
      }
      return Promise.resolve(false);
    }),
  );
}

async function countCachedFiles(cache, files) {
  let cachedCount = 0;
  const batchSize = 16;
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = files.slice(i, i + batchSize);
    const matches = await Promise.all(
      batch.map((file) => cache.match(file.url, { ignoreSearch: true })),
    );
    for (const match of matches) {
      if (match) cachedCount++;
    }
  }
  return cachedCount;
}

async function findReadyOfflineCache(variant, excludeCacheName) {
  const cacheNames = (await caches.keys()).reverse();
  for (const name of cacheNames) {
    if (!name.startsWith(CACHE_PREFIX) || name === excludeCacheName) continue;
    try {
      const cache = await caches.open(name);
      const cached = await cache.match(MANIFEST_URL, { ignoreSearch: true });
      if (!cached) continue;
      const manifest = await cached.json();
      if (!manifest || !Array.isArray(manifest.files)) continue;
      const files = filterFilesForVariant(manifest.files, variant);
      if (files.length === 0) continue;
      const cachedCount = await countCachedFiles(cache, files);
      if (cachedCount >= files.length) {
        return { cacheName: name, manifest, files, cachedCount };
      }
    } catch (_) {}
  }
  return null;
}

async function loadOfflineManifestFromCache(variant) {
  const ready = await findReadyOfflineCache(variant, null);
  if (ready) return ready.manifest;

  const cacheNames = (await caches.keys()).reverse();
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

async function loadOfflineManifest(useNetworkFirst, variant) {
  if (!useNetworkFirst) {
    const cached = await loadOfflineManifestFromCache(variant);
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

  // Offline fallback: prefer a complete cached manifest if we ever stored one.
  return await loadOfflineManifestFromCache(variant);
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
      await checkAndDeliverDueNotifications().catch(() => {});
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
      fetch(request, { cache: 'no-store' }).catch(async () => {
        const cachedManifest = await loadOfflineManifestFromCache(null);
        if (cachedManifest) {
          return new Response(JSON.stringify(cachedManifest), {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          });
        }
        return caches.match(request, { ignoreSearch: true });
      }),
    );
    return;
  }

  event.respondWith(
    (async () => {
      const targetCacheName =
        activeCacheName || (await resolveActiveCacheName(false));

      if (request.mode === 'navigate' || isAppShellAsset(url.pathname)) {
        const isEncryptedBundle = url.pathname.endsWith('/main.dart.js.enc');
        const forceNetworkOnly = isEncryptedBundle && url.searchParams.has('t');
        const timeoutMs = isEncryptedBundle
          ? ENCRYPTED_BUNDLE_NETWORK_TIMEOUT_MS
          : APP_SHELL_NETWORK_TIMEOUT_MS;

        let cachedFallback = null;
        if (!forceNetworkOnly) {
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
        }

        try {
          const networkResponse = cachedFallback || forceNetworkOnly
            ? await fetchWithTimeout(
                request,
                { cache: 'no-store' },
                timeoutMs,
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
              const cacheKey = isEncryptedBundle ? './main.dart.js.enc' : request;
              cache.put(cacheKey, cleaned.clone()).catch(() => {});
              if (request.mode === 'navigate' && url.search) {
                cache.put('./index.html', cleaned.clone()).catch(() => {});
              }
            }
          }
          return networkResponse;
        } catch (err) {
          if (cachedFallback && !forceNetworkOnly) {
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
  } else if (data.type === 'SYNC_SCHEDULED_NOTIFICATIONS') {
    const scheduled = Array.isArray(data.scheduled) ? data.scheduled : [];
    event.waitUntil(
      saveScheduledNotifications(scheduled).then(() =>
        checkAndDeliverDueNotifications(),
      ),
    );
  } else if (data.type === 'SHOW_NOTIFICATION') {
    if (data.item && typeof data.item === 'object') {
      event.waitUntil(showMellaryNotification(data.item));
    }
  } else if (data.type === 'CLOSE_NOTIFICATION') {
    event.waitUntil(closeMellaryNotification(data.notificationId));
  }
});

// Web reminders run best-effort only (while the app is open, on SW activate,
// or catch-up when returning). Periodic Background Sync is intentionally not
// used because it is never registered, unsupported on iOS Safari, and not
// reliable as a closed-app alarm on Chromium.

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const payload = typeof data.payload === 'string' ? data.payload : '';
  const notificationId =
    typeof data.notificationId === 'number' ? data.notificationId : null;

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      for (const client of windowClients) {
        if ('focus' in client) {
          await client.focus();
          client.postMessage({
            type: 'NOTIFICATION_CLICK',
            payload,
            notificationId,
          });
          return;
        }
      }
      const targetUrl = new URL('./', self.registration.scope);
      if (payload) {
        targetUrl.searchParams.set('notification_payload', payload);
      }
      if (notificationId !== null) {
        targetUrl.searchParams.set('notification_id', String(notificationId));
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl.href);
      }
    })(),
  );
});

function openNotificationsDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(NOTIF_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(NOTIF_STORE)) {
        db.createObjectStore(NOTIF_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IDB open failed'));
  });
}

async function loadScheduledNotifications() {
  let db;
  try {
    db = await openNotificationsDb();
    return await new Promise((resolve) => {
      let result = [];
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const tx = db.transaction(NOTIF_STORE, 'readonly');
      const store = tx.objectStore(NOTIF_STORE);
      const req = store.get(NOTIF_KEY);
      req.onsuccess = () => {
        result = Array.isArray(req.result) ? req.result : [];
      };
      req.onerror = () => {
        result = [];
      };
      tx.oncomplete = () => finish(result);
      tx.onerror = () => finish([]);
      tx.onabort = () => finish([]);
    });
  } catch (_) {
    return [];
  } finally {
    if (db) {
      db.close();
    }
  }
}

async function saveScheduledNotifications(list) {
  let db;
  try {
    db = await openNotificationsDb();
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const tx = db.transaction(NOTIF_STORE, 'readwrite');
      const store = tx.objectStore(NOTIF_STORE);
      store.put(list, NOTIF_KEY);
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
    });
  } catch (_) {
  } finally {
    if (db) {
      db.close();
    }
  }
}

async function showMellaryNotification(item) {
  if (
    typeof Notification === 'undefined' ||
    Notification.permission !== 'granted'
  ) {
    return;
  }
  const title = typeof item.title === 'string' && item.title ? item.title : 'Mellary';
  const body = typeof item.body === 'string' ? item.body : '';
  const id = typeof item.id === 'number' ? item.id : 0;
  await self.registration.showNotification(title, {
    body,
    icon: './icons/Icon-192.png',
    badge: './icons/notification-badge-96.png',
    tag: `mellary-notif-${id}`,
    data: {
      notificationId: id,
      payload: typeof item.payload === 'string' ? item.payload : '',
      channelId: typeof item.channelId === 'string' ? item.channelId : '',
      title,
      body,
      triggerAtMillis:
        typeof item.triggerAtMillis === 'number' ? item.triggerAtMillis : 0,
    },
  });
}

async function closeMellaryNotification(notificationId) {
  if (typeof notificationId !== 'number') return;
  try {
    const notifications = await self.registration.getNotifications({
      tag: `mellary-notif-${notificationId}`,
    });
    for (const notification of notifications) {
      notification.close();
    }
  } catch (_) {}
}

async function checkAndDeliverDueNotifications() {
  try {
    if (
      typeof Notification === 'undefined' ||
      Notification.permission !== 'granted'
    ) {
      return;
    }
    const scheduled = await loadScheduledNotifications();
    if (!Array.isArray(scheduled) || scheduled.length === 0) return;

    const now = Date.now();
    const due = [];
    const remaining = [];
    for (const item of scheduled) {
      if (!item || typeof item.triggerAtMillis !== 'number') continue;
      if (item.triggerAtMillis <= now) {
        if (now - item.triggerAtMillis <= NOTIF_CATCH_UP_WINDOW_MS) {
          due.push(item);
        }
      } else {
        remaining.push(item);
      }
    }

    if (due.length === 0 && remaining.length === scheduled.length) return;
    await saveScheduledNotifications(remaining);
    if (due.length === 0) return;

    const clients = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    });
    for (const item of due) {
      await showMellaryNotification(item);
      const deliveredItem = { ...item, firedAtMillis: now };
      for (const client of clients) {
        client.postMessage({
          type: 'NOTIFICATION_DELIVERED',
          item: deliveredItem,
        });
      }
    }
  } catch (_) {}
}

function resolveCanvasKitVariant(data) {
  if (
    data &&
    (data.canvasKitVariant === 'chromium' || data.canvasKitVariant === 'full')
  ) {
    return data.canvasKitVariant;
  }
  return null;
}

function filterFilesForVariant(files, variant) {
  if (!Array.isArray(files)) return [];
  if (!variant) return files;
  return files.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (typeof entry.variant !== 'string' || entry.variant.length === 0) {
      return true;
    }
    return entry.variant === variant;
  });
}

async function handleCheckCacheStatus(event) {
  try {
    const variant = resolveCanvasKitVariant(event.data);
    const manifest = await loadOfflineManifest(true, variant);
    if (!manifest || !Array.isArray(manifest.files)) {
      sendReply(event, {
        type: 'CACHE_STATUS',
        isReady: false,
        cachedCount: 0,
        totalCount: 0,
        totalBytes: 0,
        version: '',
        readyVersion: '',
      });
      return;
    }

    const files = filterFilesForVariant(manifest.files, variant);
    const totalBytes = files.reduce((sum, file) => sum + (file.bytes || 0), 0);

    const cacheName = `${CACHE_PREFIX}${manifest.version}`;
    let cachedCount = 0;
    if (await caches.has(cacheName)) {
      const cache = await caches.open(cacheName);
      cachedCount = await countCachedFiles(cache, files);
    }
    const isReady = files.length > 0 && cachedCount >= files.length;
    let readyVersion = '';
    if (isReady) {
      readyVersion = manifest.version || '';
      activeCacheName = cacheName;
      cleanupOldCaches(cacheName).catch(() => {});
    } else {
      const fallbackReady = await findReadyOfflineCache(variant, cacheName);
      if (fallbackReady && fallbackReady.manifest) {
        readyVersion = fallbackReady.manifest.version || '';
      }
    }

    sendReply(event, {
      type: 'CACHE_STATUS',
      isReady,
      cachedCount,
      totalCount: files.length,
      totalBytes,
      version: manifest.version || '',
      readyVersion,
    });
  } catch (error) {
    sendReply(event, {
      type: 'ERROR',
      message: error && error.message ? error.message : String(error),
    });
  }
}

async function loadPreviousOfflineCaches(excludeCacheName) {
  const keys = (await caches.keys()).reverse();
  const previous = [];
  for (const key of keys) {
    if (!key.startsWith(CACHE_PREFIX) || key === excludeCacheName) continue;
    try {
      const oldCache = await caches.open(key);
      const manifestResp = await oldCache.match(MANIFEST_URL, {
        ignoreSearch: true,
      });
      if (!manifestResp) continue;
      const oldManifest = await manifestResp.json();
      if (!oldManifest || !Array.isArray(oldManifest.files)) continue;
      const hashByUrl = new Map();
      for (const item of oldManifest.files) {
        if (
          item &&
          typeof item.url === 'string' &&
          item.url.length > 0 &&
          typeof item.hash === 'string' &&
          item.hash.length > 0
        ) {
          hashByUrl.set(item.url, item.hash);
        }
      }
      if (hashByUrl.size > 0) {
        previous.push({ cache: oldCache, hashByUrl });
      }
    } catch (_) {}
  }
  return previous;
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

    // Cache the manifest itself for offline CHECK_CACHE_STATUS.
    try {
      const manifestResp = await fetch(`${MANIFEST_URL}?t=${Date.now()}`, {
        cache: 'no-store',
      });
      if (manifestResp.ok) {
        await cache.put(MANIFEST_URL, await cleanResponse(manifestResp));
      }
    } catch (_) {}

    const variant = resolveCanvasKitVariant(event.data);
    const files = filterFilesForVariant(manifest.files, variant);
    if (files.length === 0) {
      sendReply(event, {
        type: 'PRECACHE_ERROR',
        message: 'Offline manifest has no files for this browser variant.',
      });
      return;
    }
    const total = files.length;
    const totalBytes = files.reduce((sum, file) => sum + (file.bytes || 0), 0);
    const previousCaches = await loadPreviousOfflineCaches(cacheName);

    let completed = 0;
    let reusedCount = 0;
    let reusedBytes = 0;
    let bytesLoaded = 0;
    let downloadBytesTotal = 0;
    const toFetch = [];

    // Reuse unchanged files (matching url + hash) from older offline caches.
    const copyBatchSize = 8;
    for (let i = 0; i < total; i += copyBatchSize) {
      const batch = files.slice(i, i + copyBatchSize);
      await Promise.all(
        batch.map(async (entry) => {
          const entryHash =
            typeof entry.hash === 'string' && entry.hash.length > 0
              ? entry.hash
              : null;
          if (entryHash && previousCaches.length > 0) {
            for (const prev of previousCaches) {
              if (prev.hashByUrl.get(entry.url) !== entryHash) continue;
              let storable = null;
              try {
                const cachedResp = await prev.cache.match(entry.url, {
                  ignoreSearch: true,
                });
                if (cachedResp && cachedResp.ok) {
                  storable = await cleanResponse(cachedResp.clone());
                }
              } catch (_) {}
              if (storable) {
                await cache.put(entry.url, storable);
                completed += 1;
                reusedCount += 1;
                reusedBytes += entry.bytes || 0;
                return;
              }
            }
          }
          toFetch.push(entry);
          downloadBytesTotal += entry.bytes || 0;
        }),
      );
    }

    if (reusedCount > 0 || toFetch.length === 0) {
      sendReply(event, {
        type: 'PRECACHE_PROGRESS',
        completed,
        total,
        bytesLoaded: 0,
        bytesTotal: downloadBytesTotal,
        reusedCount,
        reusedBytes,
      });
    }

    const batchSize = 4;
    for (let i = 0; i < toFetch.length; i += batchSize) {
      const batch = toFetch.slice(i, i + batchSize);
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
        bytesTotal: downloadBytesTotal,
        reusedCount,
        reusedBytes,
      });
    }

    activeCacheName = cacheName;

    // Clean up older cache versions once the new version is fully cached.
    await cleanupOldCaches(cacheName);

    sendReply(event, {
      type: 'PRECACHE_DONE',
      version: manifest.version || '',
      total,
      totalBytes,
      bytesLoaded,
      bytesTotal: downloadBytesTotal,
      reusedCount,
      reusedBytes,
    });
  } catch (error) {
    sendReply(event, {
      type: 'PRECACHE_ERROR',
      message: error && error.message ? error.message : String(error),
    });
  }
}
