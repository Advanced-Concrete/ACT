// =========================================================================
// ACT Service Worker — Unified Release Cache + Web Push
// To ship a new release:
//   1. Bump APP_VERSION below (e.g. '2026.12.08-6' -> '2026.12.09-1')
//   2. Find & Replace that same ?v= string in index.html
//
// Caching strategy:
//   - ./vendor/*  : Cache-First (immutable pinned libs; zero re-downloads)
//   - App Shell   : Versioned cache per release, precaches all 19 CSS/JS
//                   modules atomically, deletes prior release cache on
//                   activate so phones never mix mismatched file versions
//   - Cross-origin (Supabase, Dropbox, Gemini): Passed straight through
// =========================================================================

const APP_VERSION = '2026.12.09-10';
const VENDOR_CACHE = 'act-vendor-v1';
const SHELL_CACHE = `act-shell-${APP_VERSION}`;
const ACTIVE_CACHES = [VENDOR_CACHE, SHELL_CACHE];

const VENDOR_FILES = [
  'vendor/supabase.js',
  'vendor/heic-to.js',
  'vendor/heic2any.min.js',
  'vendor/pdf.min.js',
  'vendor/pdf.worker.min.js',
  'vendor/pdf-lib.min.js',
  'vendor/jszip.min.js'
];

const STATIC_SHELL_FILES = [
  '',
  'index.html',
  'manifest.json',
  'ACT%20Master%20App%20Icon.png'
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

async function safePrecache(cacheName, urls) {
  const cache = await caches.open(cacheName);
  await Promise.allSettled(
    urls.map(async (url) => {
      try {
        const res = await fetch(url, { cache: 'no-cache' });
        if (res && res.status === 200) {
          await cache.put(url, res.clone());
        }
      } catch (_) {}
    })
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      safePrecache(VENDOR_CACHE, resolveScopeUrls(VENDOR_FILES)),
      safePrecache(SHELL_CACHE, resolveScopeUrls(SHELL_PRECACHE_FILES))
    ]).then(() => self.skipWaiting())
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

  // 1. Pinned /vendor/ libraries: Cache-First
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

  // 2. App Shell (HTML, CSS, JS, icons): Network-First with Versioned Offline Fallback
  const isNavOrHtml =
    req.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('/index.html');

  event.respondWith(
    fetch(req, isNavOrHtml ? { cache: 'no-cache' } : undefined)
      .then((netRes) => {
        if (netRes && netRes.status === 200 && netRes.type === 'basic') {
          const copy = netRes.clone();
          caches
            .open(SHELL_CACHE)
            .then((cache) => cache.put(req, copy))
            .catch(() => {});
        }
        return netRes;
      })
      .catch(async () => {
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
      })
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
  const iconUrl = new URL('ACT%20Master%20App%20Icon.png', scopeUrl).href;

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
