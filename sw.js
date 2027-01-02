// =========================================================================
// ACT Service Worker — Unified Release Cache + Web Push (Hardened)
// To ship a new release:
//   1. Bump APP_VERSION below (e.g. '2026.12.11-5' -> '2026.12.11-6')
//   2. Find & Replace that same ?v= string in index.html
//
// Caching strategy:
//   - ./vendor/*  : Cache-First (immutable pinned libs; skipped if already cached)
//                   Heavy HEIC decoders (heic-to.js, heic2any.min.js) are NOT
//                   eagerly precached — cached automatically on first use.
//   - App Shell   : Atomic versioned cache per release; if any core file fails
//                   to download on weak signal, install aborts cleanly so the
//                   prior working offline cache stays intact.
//   - Cross-origin (Supabase, Dropbox, Gemini): Passed straight through
// =========================================================================

const APP_VERSION = '2027.01.01-2';
const VENDOR_CACHE = 'act-vendor-v2';
const SHELL_CACHE = `act-shell-${APP_VERSION}`;
const ACTIVE_CACHES = [VENDOR_CACHE, SHELL_CACHE];

// Core vendor libs needed on boot (HEIC decoders are lazy-cached on first use)
const VENDOR_FILES = [
  'vendor/supabase.js',
  'vendor/pdf.min.js',
  'vendor/pdf.worker.min.js',
  'vendor/pdf-lib.min.js',
  'vendor/jszip.min.js'
];

const STATIC_SHELL_FILES = [
  '',
  'index.html',
  'manifest.json',
  'icon-192.png',
  'icon-512.png',
  'icon-192-maskable.png',
  'icon-512-maskable.png',
  'assets/hilti-hde-500-a22.jpg',
  'assets/hilti-hde-500-22.jpg',
  'assets/hilti-hdm-500.jpg'
];

const VERSIONED_APP_FILES = [
  'tailwind.min.css',
  'styles.css',
  'error-logger.js',
  'app-core.js',
  'receipts-engine.js',
  'receipts-ui.js',
  'receipts-export.js',
  'pdf-forms.js',
  'pm-hub-roles.js',
  'blueprints.js',
  'blueprint-measure.js',
  'session-persist.js',
  'push-notify.js',
  'calendar.js',
  'documents.js',
  'calc.js',
  'timekeeping-engine.js',
  'timekeeping-ui.js',
  'ui-shell.js'
].map((file) => `${file}?v=${APP_VERSION}`);

const SHELL_PRECACHE_FILES = [...STATIC_SHELL_FILES, ...VERSIONED_APP_FILES];

function resolveScopeUrls(paths) {
  const scope = self.registration.scope || self.location.href;
  return paths.map((p) => new URL(p, scope).href);
}

async function safeOpenCache(name) {
  try {
    return await caches.open(name);
  } catch (_) {
    return null;
  }
}

// Run async tasks with bounded concurrency so weak LTE / budget phones don't stall on 27 simultaneous connections
async function runInBatches(items, batchSize, workerFn) {
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    await Promise.all(chunk.map(workerFn));
  }
}

function htmlMatchesAppVersion(htmlText) {
  if (typeof htmlText !== 'string') return false;
  return htmlText.includes(`?v=${APP_VERSION}`);
}

function fetchWithTimeout(requestOrUrl, opts = {}, timeoutMs = 12000) {
  if (typeof AbortController === 'undefined') {
    return fetch(requestOrUrl, opts);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchOpts = Object.assign({}, opts, { signal: controller.signal });
  return fetch(requestOrUrl, fetchOpts).finally(() => clearTimeout(timer));
}

// Strict vendor precache: skips already-cached pinned libs, fails install if a missing required vendor lib cannot be downloaded
async function precacheMissingVendorFiles(cacheName, urls) {
  const cache = await caches.open(cacheName);
  await runInBatches(urls, 3, async (url) => {
    const existing = await cache.match(url, { ignoreSearch: true });
    if (existing) return;
    const res = await fetchWithTimeout(url, { cache: 'no-cache' }, 15000);
    if (!res || res.status !== 200) {
      throw new Error(`Failed to precache vendor ${url} (HTTP ${res ? res.status : 'network'})`);
    }
    await cache.put(url, res.clone());
  });
}

// Non-blocking background warm for optional HEIC decoder on non-Safari Wi-Fi/4G devices
function warmOptionalHeicDecoderInBackground() {
  try {
    const ua = String(self.navigator?.userAgent || '');
    // Safari decodes HEIC natively; no need to download heic-to.js on iOS/macOS Safari
    if (/^((?!chrome|android).)*safari/i.test(ua)) return;
    const conn = self.navigator?.connection;
    if (conn && (conn.saveData || /^(slow-2g|2g|3g)$/i.test(String(conn.effectiveType || '')))) return;
    const [heicUrl] = resolveScopeUrls(['vendor/heic-to.js']);
    if (!heicUrl) return;
    safeOpenCache(VENDOR_CACHE).then(async (cache) => {
      if (!cache) return;
      const existing = await cache.match(heicUrl, { ignoreSearch: true }).catch(() => null);
      if (existing) return;
      const res = await fetchWithTimeout(heicUrl, { cache: 'no-cache' }, 20000);
      if (res && res.status === 200) {
        await cache.put(heicUrl, res.clone());
      }
    }).catch(() => {});
  } catch (_) {}
}

// Strict atomic shell precache: aborts install (and cleans up partial cache) if any core file fails
// or if GitHub Pages CDN serves stale HTML not matching APP_VERSION
async function atomicPrecacheShell(cacheName, urls) {
  const scope = self.registration.scope || self.location.href;
  const htmlTargets = new Set([
    new URL('', scope).href,
    new URL('index.html', scope).href
  ]);
  const cache = await caches.open(cacheName);
  try {
    await runInBatches(urls, 4, async (url) => {
      const res = await fetchWithTimeout(url, { cache: 'no-cache' }, 10000);
      if (!res || res.status !== 200) {
        throw new Error(`Failed to precache ${url} (HTTP ${res ? res.status : 'network'})`);
      }
      if (htmlTargets.has(url)) {
        const htmlText = await res.text();
        if (!htmlMatchesAppVersion(htmlText)) {
          throw new Error(`Stale HTML from CDN for ${url} (expected ?v=${APP_VERSION}); aborting SW install.`);
        }
        // Reconstruct a clean non-redirected HTML response (Safari rejects redirected navigation responses from SW)
        const cleanHeaders = new Headers(res.headers);
        cleanHeaders.set('Content-Type', 'text/html; charset=utf-8');
        await cache.put(url, new Response(htmlText, { status: 200, statusText: 'OK', headers: cleanHeaders }));
        return;
      }
      await cache.put(url, res.clone());
    });
  } catch (err) {
    await caches.delete(cacheName).catch(() => {});
    throw err;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      precacheMissingVendorFiles(VENDOR_CACHE, resolveScopeUrls(VENDOR_FILES)),
      atomicPrecacheShell(SHELL_CACHE, resolveScopeUrls(SHELL_PRECACHE_FILES))
    ])
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => !ACTIVE_CACHES.includes(k))
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
      .then(() => {
        warmOptionalHeicDecoderInBackground();
      })
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(self.skipWaiting());
    } else {
      self.skipWaiting();
    }
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }

  // Only handle same-origin HTTP(S) requests; let Supabase/Dropbox/Gemini pass straight through
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/sw.js')) return;

  const scopeUrl = self.registration.scope || self.location.origin + '/';
  const vendorPrefix = new URL('vendor/', scopeUrl).pathname;
  const assetsPrefix = new URL('assets/', scopeUrl).pathname;

  // 1. Pinned /vendor/ libraries: Cache-First with safe offline fallback (including lazy-loaded HEIC decoders)
  if (url.pathname.startsWith(vendorPrefix)) {
    event.respondWith(
      (async () => {
        const cache = await safeOpenCache(VENDOR_CACHE);
        if (cache) {
          const cached = await cache.match(req, { ignoreSearch: true }).catch(() => null);
          if (cached) return cached;
        }

        try {
          const netRes = await fetchWithTimeout(req, {}, 15000);
          if (cache && netRes && netRes.status === 200) {
            cache.put(req, netRes.clone()).catch(() => {});
          }
          return netRes;
        } catch (_) {
          return new Response('Offline — library not cached yet.', {
            status: 503,
            statusText: 'Offline',
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        }
      })()
    );
    return;
  }

  // 2. Versioned App Shell Assets (?v=APP_VERSION), Static Icons & Bundled /assets/: Cache-First (zero stall on weak LTE)
  const reqVersion = url.searchParams.get('v');
  const isVersionedAsset = reqVersion === APP_VERSION;
  const isMismatchedVersionAsset = Boolean(reqVersion && reqVersion !== APP_VERSION);
  const isStaticAsset =
    url.pathname.endsWith('/icon-192.png') ||
    url.pathname.endsWith('/icon-512.png') ||
    url.pathname.endsWith('/icon-192-maskable.png') ||
    url.pathname.endsWith('/icon-512-maskable.png') ||
    url.pathname.endsWith('/manifest.json') ||
    url.pathname.startsWith(assetsPrefix);

  if (isVersionedAsset || isStaticAsset) {
    event.respondWith(
      (async () => {
        const cache = await safeOpenCache(SHELL_CACHE);
        if (cache) {
          const cached = await cache.match(req).catch(() => null);
          if (cached) return cached;
        }

        try {
          const netRes = await fetchWithTimeout(req, {}, 8000);
          if (cache && netRes && netRes.status === 200 && netRes.type === 'basic') {
            cache.put(req, netRes.clone()).catch(() => {});
          }
          return netRes;
        } catch (_) {
          if (cache && isStaticAsset) {
            const loose = await cache.match(req, { ignoreSearch: true }).catch(() => null);
            if (loose) return loose;
          }
          return new Response('Offline — resource not cached yet.', {
            status: 503,
            statusText: 'Offline',
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        }
      })()
    );
    return;
  }

  // 3. HTML / Navigation: Atomic version-locked App Shell (prevents mixed V1/V2 Frankenstein boots!)
  const isNavOrHtml =
    req.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('/index.html');

  if (isNavOrHtml) {
    event.respondWith(
      (async () => {
        const cache = await safeOpenCache(SHELL_CACHE);
        if (cache) {
          const cachedHtml =
            (await cache.match(new URL('index.html', scopeUrl).href).catch(() => null)) ||
            (await cache.match(new URL('', scopeUrl).href).catch(() => null));

          // Serve exact version-matched cached shell immediately so all ?v=APP_VERSION scripts load atomically.
          if (cachedHtml) {
            return cachedHtml;
          }
        }

        try {
          const netRes = await fetchWithTimeout(req, { cache: 'no-cache' }, 4500);
          if (cache && netRes && netRes.status === 200 && netRes.type === 'basic') {
            const text = await netRes.clone().text();
            if (htmlMatchesAppVersion(text)) {
              const cleanHeaders = new Headers(netRes.headers);
              cleanHeaders.set('Content-Type', 'text/html; charset=utf-8');
              cache
                .put(
                  new URL('index.html', scopeUrl).href,
                  new Response(text, { status: 200, statusText: 'OK', headers: cleanHeaders })
                )
                .catch(() => {});
            }
          }
          return netRes;
        } catch (_) {
          return new Response('Offline — app shell not cached yet.', {
            status: 503,
            statusText: 'Offline',
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        }
      })()
    );
    return;
  }

  // 4. Other same-origin requests: Network-First with timeout; never loosely mix mismatched ?v= scripts
  event.respondWith(
    (async () => {
      try {
        const netRes = await fetchWithTimeout(req, {}, 3500);
        if (!isMismatchedVersionAsset && netRes && netRes.status === 200 && netRes.type === 'basic') {
          const copy = netRes.clone();
          safeOpenCache(SHELL_CACHE)
            .then((cache) => (cache ? cache.put(req, copy) : null))
            .catch(() => {});
        }
        return netRes;
      } catch (_) {
        const cache = await safeOpenCache(SHELL_CACHE);
        if (cache) {
          const exact = await cache.match(req).catch(() => null);
          if (exact) return exact;

          if (!isMismatchedVersionAsset) {
            const loose = await cache.match(req, { ignoreSearch: true }).catch(() => null);
            if (loose) return loose;
          }
        }

        return new Response('Offline — resource not cached yet.', {
          status: 503,
          statusText: 'Offline',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      }
    })()
  );
});

// =========================================================================
// WEB PUSH NOTIFICATIONS
// =========================================================================
self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch (_) {
      payload = { body: event.data.text() };
    }
  }

  const scopeUrl = self.registration.scope || './';
  const iconUrl = new URL('icon-192.png', scopeUrl).href;

  const title = payload.title || 'ACT';
  const options = {
    body: payload.body || 'You have an update in ACT.',
    icon: payload.icon || iconUrl,
    badge: payload.badge || iconUrl,
    tag: payload.tag || 'act-receipt-alert',
    renotify: true,
    data: {
      url: payload.url || scopeUrl,
      mode: payload.mode || 'general'
    }
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const scopeUrl = self.registration.scope || './';
  const data = event.notification.data || {};
  const targetUrl = data.url || scopeUrl;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.startsWith(scopeUrl) && 'focus' in client) {
          try {
            client.postMessage({
              type: 'ACT_NOTIFICATION_CLICK',
              url: targetUrl,
              mode: data.mode || 'general'
            });
          } catch (_) {}
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});

function persistPendingPushRotation(record) {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve();
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 4000);
    try {
      const req = indexedDB.open('ACT_PushRotate_DB', 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv');
        }
      };
      req.onsuccess = () => {
        try {
          const db = req.result;
          const tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put(record, 'pendingRotation');
          tx.oncomplete = () => { try { db.close(); } catch (_) {} done(); };
          tx.onerror = () => { try { db.close(); } catch (_) {} done(); };
          tx.onabort = () => { try { db.close(); } catch (_) {} done(); };
        } catch (_) {
          done();
        }
      };
      req.onerror = () => done();
    } catch (_) {
      done();
    }
  });
}

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      const oldEndpoint = event.oldSubscription ? event.oldSubscription.endpoint || null : null;
      let newSub = event.newSubscription || null;
      if (!newSub) {
        try {
          const appServerKey = event.oldSubscription && event.oldSubscription.options
            ? event.oldSubscription.options.applicationServerKey
            : null;
          if (appServerKey && self.registration && self.registration.pushManager) {
            newSub = await self.registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: appServerKey
            });
          }
        } catch (_) {}
      }

      const newEndpoint = newSub ? newSub.endpoint || null : null;
      // Persist rotation metadata in IndexedDB so closed-app rotations still sync & clean up old endpoint on next boot
      await persistPendingPushRotation({
        oldEndpoint,
        newEndpoint,
        rotatedAt: Date.now()
      });

      try {
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        clients.forEach((client) => {
          try {
            client.postMessage({
              type: 'ACT_PUSH_SUBSCRIPTION_CHANGED',
              endpoint: newEndpoint,
              oldEndpoint
            });
          } catch (_) {}
        });
      } catch (_) {}
    })()
  );
});
