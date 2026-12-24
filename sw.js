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

const APP_VERSION = '2026.12.24-1';
const VENDOR_CACHE = 'act-vendor-v1';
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

// Cache immutable vendor libs only if not already cached (prevents 6.6 MB re-downloads per release)
async function precacheMissingVendorFiles(cacheName, urls) {
  const cache = await caches.open(cacheName);
  await Promise.allSettled(
    urls.map(async (url) => {
      const existing = await cache.match(url, { ignoreSearch: true });
      if (existing) return;
      const res = await fetch(url, { cache: 'no-cache' });
      if (res && res.status === 200) {
        await cache.put(url, res.clone());
      }
    })
  );
}

// Strict atomic shell precache: aborts install if any core file fails so old offline cache is never wiped
async function atomicPrecacheShell(cacheName, urls) {
  const cache = await caches.open(cacheName);
  const results = await Promise.all(
    urls.map(async (url) => {
      const res = await fetch(url, { cache: 'no-cache' });
      if (!res || res.status !== 200) {
        throw new Error(`Failed to precache ${url} (HTTP ${res ? res.status : 'network'})`);
      }
      await cache.put(url, res.clone());
      return true;
    })
  );
  return results;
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
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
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

  // 1. Pinned /vendor/ libraries: Cache-First (including lazy-loaded HEIC decoders)
  if (url.pathname.startsWith(vendorPrefix)) {
    event.respondWith(
      caches.open(VENDOR_CACHE).then(async (cache) => {
        const cached = await cache.match(req, { ignoreSearch: true });
        if (cached) return cached;

        const netRes = await fetch(req);
        if (netRes && netRes.status === 200) {
          cache.put(req, netRes.clone()).catch(() => {});
        }
        return netRes;
      })
    );
    return;
  }

  // 2. Versioned App Shell Assets (?v=APP_VERSION) & Static Icons: Cache-First (zero stall on weak LTE)
  const isVersionedAsset = url.searchParams.get('v') === APP_VERSION;
  const isStaticIcon =
    url.pathname.endsWith('/icon-192.png') ||
    url.pathname.endsWith('/icon-512.png') ||
    url.pathname.endsWith('/manifest.json');

  if (isVersionedAsset || isStaticIcon) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;

        try {
          const netRes = await fetch(req);
          if (netRes && netRes.status === 200 && netRes.type === 'basic') {
            cache.put(req, netRes.clone()).catch(() => {});
          }
          return netRes;
        } catch (_) {
          const loose = await cache.match(req, { ignoreSearch: true });
          if (loose) return loose;
          return new Response('Offline — resource not cached yet.', {
            status: 503,
            statusText: 'Offline',
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        }
      })
    );
    return;
  }

  // 3. HTML / Navigation & Other Same-Origin Shell Requests: Network-First with 3.5s Timeout Fallback
  const isNavOrHtml =
    req.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('/index.html');

  event.respondWith(
    (async () => {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 3500) : null;
      try {
        const fetchOpts = isNavOrHtml ? { cache: 'no-cache' } : {};
        if (controller) fetchOpts.signal = controller.signal;
        const netRes = await fetch(req, fetchOpts);
        if (timer) clearTimeout(timer);
        if (netRes && netRes.status === 200 && netRes.type === 'basic') {
          const copy = netRes.clone();
          caches
            .open(SHELL_CACHE)
            .then((cache) => cache.put(req, copy))
            .catch(() => {});
        }
        return netRes;
      } catch (_) {
        if (timer) clearTimeout(timer);
        const cache = await caches.open(SHELL_CACHE);
        const exact = await cache.match(req);
        if (exact) return exact;

        const loose = await cache.match(req, { ignoreSearch: true });
        if (loose) return loose;

        if (req.mode === 'navigate') {
          const indexFallback =
            (await cache.match(new URL('index.html', scopeUrl).href)) ||
            (await cache.match(new URL('', scopeUrl).href));
          if (indexFallback) return indexFallback;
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
  const targetUrl = (event.notification.data && event.notification.data.url) || scopeUrl;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.startsWith(scopeUrl) && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
