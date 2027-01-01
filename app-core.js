// =========================================================================
// ACT MASTER - APP CORE (app-core.js)
// Shared core infrastructure: Server-Proxied Gemini OCR/AI Client
// (`gemini-proxy` Edge Function), Fullscreen Zoom viewer,
// Paginated Supabase & IndexedDB storage (zero 1,000-row truncation),
// Server-Verified Username/Password Auth, Common/Less-Common & Per-Job
// Cost Codes, Receipts-Only Office/Shop GL Jobs, Stale Sage Sync
// Monitoring, and RPC-Backed Employee / Job / Cost Code Management.
// Receipt OCR, UI & Exports live in receipts-engine.js, receipts-ui.js,
// and receipts-export.js.
// =========================================================================

    const FIELDOPS_SHOP_CODE = '@dvc0ncr3te!';

    // Explicit safe column list for `employees` (NEVER queries pin, pin_hash, password_hash, ssn_last4)
    window.SAFE_EMPLOYEE_COLUMNS = [
      'id',
      'sage_emp_id',
      'full_name',
      'sage_name',
      'username',
      'role',
      'active',
      'app_status_override',
      'email',
      'can_self_clock',
      'default_work_class_id',
      'hire_date',
      'rehire_date',
      'termination_date',
      'last_check_date',
      'pto_bal',
      'pto_override',
      'last_anniversary_grant_year',
      'must_change_password',
      'updated_at',
      'sage_synced_at'
    ].join(', ');

    if (window.pdfjsLib) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';
    }

    // Active server session token (in-memory; persisted via session-persist.js when "Keep me signed in" is checked)
    let activeSessionToken = null;
    window.getActSessionToken = function getActSessionToken() {
      return activeSessionToken;
    };
    window.setActSessionToken = function setActSessionToken(token) {
      activeSessionToken = (typeof token === 'string' && token.trim()) ? token.trim() : null;
    };

    // Hardwired "Not Listed" manual Job & Cost Code helpers (shared across modules)
    window.NOT_LISTED_JOB_ID = '__NOT_LISTED__';
    window.CUSTOM_ENTRY_PREFIX = 'CUSTOM::';
    window.isCustomEntryId = function isCustomEntryId(val) {
      return typeof val === 'string' && val.startsWith('CUSTOM::');
    };
    window.getCustomEntryText = function getCustomEntryText(val) {
      return window.isCustomEntryId(val) ? val.slice(8).trim() : '';
    };
    window.makeCustomEntryId = function makeCustomEntryId(text) {
      const clean = String(text || '').trim();
      return clean ? `CUSTOM::${clean}` : null;
    };

    window.getJobPmName = function getJobPmName(job) {
      if (!job) return '';
      return String(job.pm_name || job.project_manager || '').trim();
    };

    window.jobMatchesEmployeePm = function jobMatchesEmployeePm(job, emp) {
      if (!job || !emp) return false;
      if (job.pm_employee_id && String(job.pm_employee_id) === String(emp.id)) return true;
      const jobPm = window.getJobPmName(job).toLowerCase();
      if (!jobPm) return false;
      const fullLower = String(emp.full_name || '').trim().toLowerCase();
      const sageLower = String(emp.sage_name || '').trim().toLowerCase();
      return (fullLower && jobPm === fullLower) || (sageLower && jobPm === sageLower);
    };

    function escCoreHtml(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    window.getLocalIsoDate = function getLocalIsoDate(dateObj = new Date()) {
      const d = dateObj instanceof Date && !Number.isNaN(dateObj.getTime()) ? dateObj : new Date();
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    };

    window.fetchWithTimeout = async function fetchWithTimeout(url, options = {}, timeoutMs = 30000) {
      if (typeof AbortController === 'undefined' || !timeoutMs || timeoutMs <= 0) {
        return fetch(url, options);
      }
      const controller = new AbortController();
      const externalSignal = options && options.signal;
      let onExternalAbort = null;
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort();
        } else {
          onExternalAbort = () => controller.abort();
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await fetch(url, { ...options, signal: controller.signal });
      } finally {
        clearTimeout(timer);
        if (externalSignal && onExternalAbort) {
          try { externalSignal.removeEventListener('abort', onExternalAbort); } catch (_) {}
        }
      }
    };

    // Monotonic authentication epoch bumped on every login and logout so stale
    // async fetches or IDB clears from a prior session can never overwrite active state
    window._actAuthEpoch = window._actAuthEpoch || 0;
    window.bumpActAuthEpoch = function bumpActAuthEpoch() {
      window._actAuthEpoch = (Number(window._actAuthEpoch) || 0) + 1;
      return window._actAuthEpoch;
    };

    function escCoreJsArg(str) {
      return String(str ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/&/g, '\\x26')
        .replace(/'/g, '\\x27')
        .replace(/"/g, '\\x22')
        .replace(/</g, '\\x3c')
        .replace(/>/g, '\\x3e')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
    }

    // Automatically attach x-fieldops-code to every Supabase client created by any module
    if (window.supabase && typeof window.supabase.createClient === 'function' && !window.supabase._wrappedWithShopCode) {
      const _origCreateClient = window.supabase.createClient.bind(window.supabase);
      window.supabase.createClient = function (url, key, options = {}) {
        return _origCreateClient(url, key, {
          ...options,
          global: {
            ...(options.global || {}),
            headers: {
              ...((options.global && options.global.headers) || {}),
              'x-fieldops-code': FIELDOPS_SHOP_CODE
            }
          }
        });
      };
      window.supabase._wrappedWithShopCode = true;
    }

    // Scrub retired client-side API key and legacy role/PM localStorage blobs
    try {
      localStorage.removeItem('fieldops_canvas_key');
      localStorage.removeItem('fieldops_roles_pm_meta');
    } catch (e) {}

    function getGeminiProxyUrl() {
      if (!_sbActiveUrl) return '';
      return `${_sbActiveUrl.replace(/\/+$/, '')}/functions/v1/gemini-proxy`;
    }

    async function callGeminiWithFallback(payload, options = {}) {
      try {
        if (!isOnline) {
          return { ok: false, errorReason: 'Internet connection required for AI scanning.' };
        }
        if (!initSupabaseClient() || !_sbActiveUrl || !_sbActiveKey) {
          return { ok: false, errorReason: 'Server connection is not configured.' };
        }

        const sessionToken = window.getActSessionToken();
        if (!sessionToken) {
          return { ok: false, errorReason: 'Session expired. Please sign in again.' };
        }

        const strictHydrogen = Boolean(options && options.strictHydrogen);
        const foregroundInteractive = Boolean(options && options.foregroundInteractive);
        const cleanPayload = { ...(payload || {}) };
        if (cleanPayload.generationConfig && typeof cleanPayload.generationConfig === 'object') {
          cleanPayload.generationConfig = { ...cleanPayload.generationConfig };
        }

        const preferredModel = (options && (options.preferredModel || options.model))
          ? String(options.preferredModel || options.model).trim()
          : undefined;
        const proxyUrl = getGeminiProxyUrl();
        const customTimeout = Number(options && options.timeoutMs);
        const timeoutMs = (Number.isFinite(customTimeout) && customTimeout >= 3000)
          ? customTimeout
          : (foregroundInteractive ? 15000 : (strictHydrogen ? 32000 : 60000));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        const reqBody = {
          payload: cleanPayload,
          strictHydrogen,
          sessionToken
        };
        if (preferredModel) reqBody.preferredModel = preferredModel;

        try {
          const resp = await fetch(proxyUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'apikey': _sbActiveKey,
              'x-fieldops-code': FIELDOPS_SHOP_CODE,
              'x-act-session': sessionToken,
              'x-act-session-token': sessionToken
            },
            body: JSON.stringify(reqBody),
            signal: controller.signal
          });
          clearTimeout(timer);

          const data = await resp.json().catch(() => ({}));
          if (resp.ok && data && data.ok === true && data.data) {
            window._actLastLieFiDetectedAt = 0;
            return {
              ok: true,
              data: data.data,
              model: data.model || 'Server Configured'
            };
          }

          const errMsg =
            data?.errorReason ||
            data?.error ||
            data?.message ||
            `AI proxy request failed (HTTP ${resp.status})`;

          return { ok: false, timedOut: false, errorReason: errMsg };
        } catch (fetchErr) {
          clearTimeout(timer);
          const isTimeout = fetchErr && fetchErr.name === 'AbortError';
          if (isTimeout && navigator.onLine !== false) {
            window._actLastLieFiDetectedAt = Date.now();
          }
          const msg = isTimeout
            ? `Weak signal — AI scan timed out (${Math.round(timeoutMs / 1000)}s)`
            : (fetchErr.message || 'Network error reaching AI proxy');
          return { ok: false, timedOut: Boolean(isTimeout), errorReason: msg };
        }
      } catch (fatalErr) {
        return { ok: false, timedOut: false, errorReason: `JS Error: ${fatalErr.message}` };
      }
    }

    window.markActLieFiDetected = function markActLieFiDetected() {
      if (navigator.onLine !== false) {
        window._actLastLieFiDetectedAt = Date.now();
      }
    };
    window.isActInLieFiCooldown = function isActInLieFiCooldown() {
      const ts = Number(window._actLastLieFiDetectedAt) || 0;
      return ts > 0 && (Date.now() - ts) < 45000;
    };

    // =========================================================================
    // FULLSCREEN INTERACTIVE ZOOM VIEWER
    // =========================================================================
    let zoomState = { scale: 1, x: 0, y: 0, isDragging: false, startX: 0, startY: 0, initialPinchDist: null, initialScale: 1, lastTap: 0 };

    // =========================================================================
    // PRIVATE STORAGE SIGNED-URL RESOLVER (receipts, forms, daily-log-photos, time-punch-photos)
    // Automatically upgrades stored bucket URLs into short-lived authenticated signed URLs
    // and re-signs transparently if a cached URL expires on long-lived tabs.
    // =========================================================================
    const PRIVATE_STORAGE_BUCKETS = new Set([
      'receipts',
      'forms',
      'daily-log-photos',
      'time-punch-photos',
      'company-documents'
    ]);
    const _privateSignedUrlCache = new Map();
    const _privateSignedUrlInFlight = new Map();
    let _privateSignedUrlCacheGen = 0;

    function parsePrivateStorageTarget(rawUrl) {
      if (typeof rawUrl !== 'string') return null;
      const trimmed = rawUrl.trim();
      if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return null;
      const m = trimmed.match(/\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/?#]+)\/([^?#]+)/);
      if (!m) return null;
      let bucket = '';
      let path = '';
      try {
        bucket = decodeURIComponent(m[1]);
        path = decodeURIComponent(m[2]);
      } catch (_) {
        return null;
      }
      if (!PRIVATE_STORAGE_BUCKETS.has(bucket) || !path) return null;
      return { bucket, path, cacheKey: `${bucket}/${path}` };
    }

    const MAX_SIGNED_URL_CACHE = 800;

    function storePrivateSignedUrl(cacheKey, signedUrl, ttlSeconds, expectedGen = null) {
      if (expectedGen !== null && expectedGen !== _privateSignedUrlCacheGen) return;
      if (_privateSignedUrlCache.size >= MAX_SIGNED_URL_CACHE && !_privateSignedUrlCache.has(cacheKey)) {
        const oldestKey = _privateSignedUrlCache.keys().next().value;
        if (oldestKey !== undefined) _privateSignedUrlCache.delete(oldestKey);
      }
      _privateSignedUrlCache.set(cacheKey, {
        signedUrl,
        expiresAt: Date.now() + ttlSeconds * 1000
      });
    }

    window.actClearPrivateStorageUrlCache = function actClearPrivateStorageUrlCache() {
      _privateSignedUrlCacheGen += 1;
      _privateSignedUrlCache.clear();
      _privateSignedUrlInFlight.clear();
    };

    window.actGetCachedPrivateStorageUrl = function actGetCachedPrivateStorageUrl(rawUrl) {
      const target = parsePrivateStorageTarget(rawUrl);
      if (!target) return rawUrl;
      const cached = _privateSignedUrlCache.get(target.cacheKey);
      if (cached && cached.expiresAt > Date.now() + 120000) {
        return cached.signedUrl;
      }
      return rawUrl;
    };

    const ACT_TRANSPARENT_IMG_PX =
      'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    let _privateImgHydrateTimer = null;

    window.actSchedulePrivateImgHydration = function actSchedulePrivateImgHydration() {
      if (_privateImgHydrateTimer || typeof document === 'undefined') return;
      _privateImgHydrateTimer = setTimeout(() => {
        _privateImgHydrateTimer = null;
        window.actHydratePrivateImages().catch(() => {});
      }, 25);
    };

    window.actHydratePrivateImages = async function actHydratePrivateImages(rootEl) {
      if (typeof document === 'undefined') return;
      const root = rootEl || document;
      const imgs = Array.from(root.querySelectorAll('img[data-act-private-src]'));
      if (imgs.length === 0) return;

      const reqGen = _privateSignedUrlCacheGen;
      const visibleImgs = [];
      const toSign = [];
      for (const img of imgs) {
        if (!rootEl && typeof img.closest === 'function' && img.closest('.hidden')) {
          continue;
        }
        const raw = img.getAttribute('data-act-private-src') || '';
        const target = parsePrivateStorageTarget(raw);
        if (!target) {
          img.removeAttribute('data-act-private-src');
          continue;
        }
        const cached = _privateSignedUrlCache.get(target.cacheKey);
        if (cached && cached.expiresAt > Date.now() + 120000) {
          img.src = cached.signedUrl;
          img.removeAttribute('data-act-private-src');
        } else {
          visibleImgs.push(img);
          toSign.push(raw);
        }
      }

      if (toSign.length === 0) return;
      await window.actPreSignPrivateStorageUrls(toSign, 7200);
      if (reqGen !== _privateSignedUrlCacheGen) return;

      for (const img of visibleImgs) {
        if (!img.isConnected) continue;
        const raw = img.getAttribute('data-act-private-src') || '';
        const target = parsePrivateStorageTarget(raw);
        if (!target) continue;
        const cached = _privateSignedUrlCache.get(target.cacheKey);
        if (cached && cached.signedUrl) {
          img.src = cached.signedUrl;
          img.removeAttribute('data-act-private-src');
        }
      }
    };

    window.actBuildPrivateImgAttr = function actBuildPrivateImgAttr(rawUrl) {
      if (!rawUrl || typeof rawUrl !== 'string') return '';
      const trimmed = rawUrl.trim();
      if (!trimmed) return '';
      const target = parsePrivateStorageTarget(trimmed);
      if (!target) {
        return `src="${escCoreHtml(trimmed)}"`;
      }
      const cached = _privateSignedUrlCache.get(target.cacheKey);
      if (cached && cached.expiresAt > Date.now() + 120000) {
        return `src="${escCoreHtml(cached.signedUrl)}"`;
      }
      window.actSchedulePrivateImgHydration();
      return `src="${ACT_TRANSPARENT_IMG_PX}" data-act-private-src="${escCoreHtml(trimmed)}"`;
    };

    window.actPreSignPrivateStorageUrls = async function actPreSignPrivateStorageUrls(rawUrls, ttlSeconds = 7200) {
      if (!Array.isArray(rawUrls) || rawUrls.length === 0) return;
      if (!initSupabaseClient() || !supabaseClient || !isOnline) return;

      const reqGen = _privateSignedUrlCacheGen;
      const now = Date.now();
      const byBucket = new Map();
      for (const raw of rawUrls) {
        const target = parsePrivateStorageTarget(raw);
        if (!target) continue;
        const cached = _privateSignedUrlCache.get(target.cacheKey);
        if (cached && cached.expiresAt > now + 120000) continue;
        if (!byBucket.has(target.bucket)) byBucket.set(target.bucket, new Set());
        byBucket.get(target.bucket).add(target.path);
      }

      for (const [bucket, pathSet] of byBucket.entries()) {
        if (reqGen !== _privateSignedUrlCacheGen) return;
        const paths = Array.from(pathSet);
        const bucketApi = supabaseClient.storage.from(bucket);
        if (!bucketApi || typeof bucketApi.createSignedUrls !== 'function') continue;
        for (let i = 0; i < paths.length; i += 50) {
          if (reqGen !== _privateSignedUrlCacheGen) return;
          const slice = paths.slice(i, i + 50);
          try {
            const { data, error } = await bucketApi.createSignedUrls(slice, ttlSeconds);
            if (reqGen !== _privateSignedUrlCacheGen) return;
            if (!error && Array.isArray(data)) {
              data.forEach((entry, idx) => {
                const p = entry?.path || slice[idx];
                if (p && entry?.signedUrl) {
                  storePrivateSignedUrl(`${bucket}/${p}`, entry.signedUrl, ttlSeconds, reqGen);
                }
              });
            }
          } catch (_) {}
        }
      }
      if (reqGen === _privateSignedUrlCacheGen && typeof document !== 'undefined') {
        document.querySelectorAll('img[data-act-private-src]').forEach((img) => {
          const raw = img.getAttribute('data-act-private-src') || '';
          const target = parsePrivateStorageTarget(raw);
          if (!target) return;
          const cached = _privateSignedUrlCache.get(target.cacheKey);
          if (cached && cached.signedUrl) {
            img.src = cached.signedUrl;
            img.removeAttribute('data-act-private-src');
          }
        });
      }
    };

    window.actResolvePrivateStorageUrl = async function actResolvePrivateStorageUrl(rawUrl, ttlSeconds = 7200) {
      const target = parsePrivateStorageTarget(rawUrl);
      if (!target) return rawUrl;

      const now = Date.now();
      const cached = _privateSignedUrlCache.get(target.cacheKey);
      if (cached && cached.expiresAt > now + 120000) {
        return cached.signedUrl;
      }

      if (_privateSignedUrlInFlight.has(target.cacheKey)) {
        return _privateSignedUrlInFlight.get(target.cacheKey);
      }

      const reqGen = _privateSignedUrlCacheGen;
      const promise = (async () => {
        try {
          if (!initSupabaseClient() || !supabaseClient) return rawUrl;
          const { data, error } = await supabaseClient.storage
            .from(target.bucket)
            .createSignedUrl(target.path, ttlSeconds);
          if (reqGen !== _privateSignedUrlCacheGen) return rawUrl;
          if (!error && data && data.signedUrl) {
            storePrivateSignedUrl(target.cacheKey, data.signedUrl, ttlSeconds, reqGen);
            return data.signedUrl;
          }
        } catch (_) {}
        return rawUrl;
      })().finally(() => {
        if (_privateSignedUrlInFlight.get(target.cacheKey) === promise) {
          _privateSignedUrlInFlight.delete(target.cacheKey);
        }
      });

      _privateSignedUrlInFlight.set(target.cacheKey, promise);
      return promise;
    };

    // Automatic capture-phase upgrade for any <img> pointing to a private bucket (or expired signed URL)
    if (typeof document !== 'undefined' && !window._actPrivateImgErrorHookInstalled) {
      window._actPrivateImgErrorHookInstalled = true;
      document.addEventListener('error', (event) => {
        const el = event && event.target;
        if (!el || el.tagName !== 'IMG') return;
        const rawSrc = el.getAttribute('src') || el.src || '';
        const target = parsePrivateStorageTarget(rawSrc);
        if (!target) return;
        const lastSignedAt = Number(el.dataset.actSignedAt || 0);
        const isExpiredSignedRetry = rawSrc.includes('/object/sign/') && (Date.now() - lastSignedAt > 30000);
        if (el.dataset.actSignedKey === target.cacheKey && !isExpiredSignedRetry) return;
        el.dataset.actSignedKey = target.cacheKey;
        el.dataset.actSignedAt = String(Date.now());
        // Evict stale entry if an existing signed URL expired
        if (rawSrc.includes('/object/sign/')) {
          _privateSignedUrlCache.delete(target.cacheKey);
        }
        const reqGen = _privateSignedUrlCacheGen;
        window.actResolvePrivateStorageUrl(rawSrc).then((signedUrl) => {
          if (reqGen !== _privateSignedUrlCacheGen) return;
          if (!el.isConnected) return;
          const currentSrc = el.getAttribute('src') || el.src || '';
          if (currentSrc !== rawSrc) return;
          if (signedUrl && signedUrl !== rawSrc) {
            el.src = signedUrl;
          }
        }).catch(() => {});
      }, true);
    }

    let _fullscreenZoomSeq = 0;

    function openFullscreenZoom(imgSrc) {
      if (!imgSrc) return;
      const reqSeq = ++_fullscreenZoomSeq;
      const modal = document.getElementById('fullscreenZoomModal');
      const img = document.getElementById('fullscreenZoomImg');
      if (img) {
        img.onload = null;
        img.onerror = null;
        img.removeAttribute('src');
        img.style.visibility = 'hidden';
        img.style.width = '';
        img.style.height = '';
        img.style.transform = '';
      }
      modal.classList.remove('hidden');
      const applySrc = (resolved) => {
        if (reqSeq !== _fullscreenZoomSeq || !img) return;
        img.onload = () => {
          if (reqSeq !== _fullscreenZoomSeq) return;
          const vp = document.getElementById('zoomViewport');
          const vw = vp.clientWidth || window.innerWidth;
          const vh = vp.clientHeight || (window.innerHeight - 100);
          const nw = img.naturalWidth || 1000;
          const nh = img.naturalHeight || 1000;
          const fitScale = Math.min((vw * 0.96) / nw, (vh * 0.96) / nh, 1);
          img.style.width = `${nw}px`;
          img.style.height = `${nh}px`;
          zoomState.baseFit = fitScale > 0 ? fitScale : 1;
          resetFullscreenZoom();
          img.style.visibility = 'visible';
        };
        img.onerror = () => {
          if (reqSeq !== _fullscreenZoomSeq) return;
          img.style.visibility = 'visible';
        };
        img.src = resolved || imgSrc;
      };
      if (parsePrivateStorageTarget(imgSrc)) {
        window.actResolvePrivateStorageUrl(imgSrc).then(applySrc).catch(() => applySrc(imgSrc));
      } else {
        applySrc(imgSrc);
      }
    }

    function closeFullscreenZoom() {
      ++_fullscreenZoomSeq;
      const modal = document.getElementById('fullscreenZoomModal');
      const img = document.getElementById('fullscreenZoomImg');
      if (modal) modal.classList.add('hidden');
      if (img) {
        img.onload = null;
        img.onerror = null;
        img.removeAttribute('src');
        img.style.visibility = 'hidden';
        img.style.width = '';
        img.style.height = '';
        img.style.transform = '';
      }
    }

    function applyZoomTransform() {
      const img = document.getElementById('fullscreenZoomImg');
      if (!img) return;
      const totalScale = (zoomState.baseFit || 1) * zoomState.scale;
      img.style.transform = `translate(${zoomState.x}px, ${zoomState.y}px) scale(${totalScale})`;
      const ind = document.getElementById('zoomLevelIndicator');
      if (ind) ind.textContent = `${Math.round(zoomState.scale * 100)}%`;
    }

    function adjustFullscreenZoom(delta) {
      zoomState.scale = Math.min(Math.max(0.5, zoomState.scale + delta), 6);
      applyZoomTransform();
    }

    function resetFullscreenZoom() {
      zoomState.scale = 1;
      zoomState.x = 0;
      zoomState.y = 0;
      applyZoomTransform();
    }

    (function initZoomViewport() {
      const vp = document.getElementById('zoomViewport');
      if (!vp) return;

      vp.addEventListener('wheel', e => {
        e.preventDefault();
        adjustFullscreenZoom(e.deltaY < 0 ? 0.25 : -0.25);
      }, { passive: false });

      vp.addEventListener('mousedown', e => {
        zoomState.isDragging = true;
        zoomState.startX = e.clientX - zoomState.x;
        zoomState.startY = e.clientY - zoomState.y;
      });
      window.addEventListener('mousemove', e => {
        if (!zoomState.isDragging) return;
        zoomState.x = e.clientX - zoomState.startX;
        zoomState.y = e.clientY - zoomState.startY;
        applyZoomTransform();
      });
      window.addEventListener('mouseup', () => { zoomState.isDragging = false; });

      vp.addEventListener('touchstart', e => {
        if (e.touches.length === 2) {
          zoomState.isDragging = false;
          const dx = e.touches[0].clientX - e.touches[1].clientX;
          const dy = e.touches[0].clientY - e.touches[1].clientY;
          zoomState.initialPinchDist = Math.hypot(dx, dy);
          zoomState.initialScale = zoomState.scale;
        } else if (e.touches.length === 1) {
          const now = Date.now();
          if (now - zoomState.lastTap < 280) {
            zoomState.scale = zoomState.scale > 1.5 ? 1 : 2.5;
            zoomState.x = 0;
            zoomState.y = 0;
            applyZoomTransform();
          }
          zoomState.lastTap = now;
          zoomState.isDragging = true;
          zoomState.startX = e.touches[0].clientX - zoomState.x;
          zoomState.startY = e.touches[0].clientY - zoomState.y;
        }
      }, { passive: true });

      vp.addEventListener('touchmove', e => {
        e.preventDefault();
        if (e.touches.length === 2 && zoomState.initialPinchDist) {
          const dx = e.touches[0].clientX - e.touches[1].clientX;
          const dy = e.touches[0].clientY - e.touches[1].clientY;
          const dist = Math.hypot(dx, dy);
          zoomState.scale = Math.min(Math.max(0.5, zoomState.initialScale * (dist / zoomState.initialPinchDist)), 6);
          applyZoomTransform();
        } else if (e.touches.length === 1 && zoomState.isDragging) {
          zoomState.x = e.touches[0].clientX - zoomState.startX;
          zoomState.y = e.touches[0].clientY - zoomState.startY;
          applyZoomTransform();
        }
      }, { passive: false });

      const endTouch = () => {
        zoomState.isDragging = false;
        zoomState.initialPinchDist = null;
      };
      vp.addEventListener('touchend', endTouch);
      vp.addEventListener('touchcancel', endTouch);
    })();

    // =========================================================================
    // SERVER-MANAGED OCR PROXY STATUS & DIAGNOSTIC (ADMIN PAGE)
    // =========================================================================
    function renderOcrKeyPage() {
      const proxyReady = Boolean(initSupabaseClient() && _sbActiveUrl);
      const statusEl = document.getElementById('pageKeyStatusText');
      if (statusEl) {
        if (proxyReady) {
          statusEl.textContent = 'Server-Managed Proxy Active (gemini-proxy)';
          statusEl.className = 'text-emerald-300 font-mono font-bold text-right';
        } else {
          statusEl.textContent = 'Supabase Connection Required';
          statusEl.className = 'text-amber-300 font-mono font-bold text-right';
        }
      }

      const testBtn = document.getElementById('btnTestOcrProxy');
      if (testBtn) testBtn.disabled = !proxyReady;
    }

    function toggleSbKeyVisibility() {
      const inputEl = document.getElementById('sbKeyInput');
      const btnEl = document.getElementById('btnToggleSbKeyVis');
      if (!inputEl || !btnEl) return;
      const realKey = inputEl.dataset.realKey || '';
      const showing = inputEl.dataset.revealed === '1';
      inputEl.dataset.revealed = showing ? '0' : '1';
      inputEl.value = showing ? (realKey ? '•'.repeat(Math.min(realKey.length, 32)) : '') : realKey;
      btnEl.textContent = showing ? 'Show' : 'Hide';
    }

    async function testActiveKeyConnection() {
      const out = document.getElementById('keyDiagnosticResult');
      if (!out) return;
      out.innerHTML = `<p class="text-indigo-300 animate-pulse">Testing server-side gemini-proxy OCR connection...</p>`;
      const res = await callGeminiWithFallback({
        contents: [{ role: 'user', parts: [{ text: 'Return JSON: {"ok":true}' }] }]
      }, { strictHydrogen: true });
      out.innerHTML = res.ok
        ? `<div class="p-3 rounded-xl bg-emerald-950 border border-emerald-500 text-emerald-200 font-semibold">✓ Server OCR Proxy Verified &amp; Ready! (Model: ${escCoreHtml(res.model || 'Server Configured')})</div>`
        : `<div class="p-3 rounded-xl bg-red-950 border border-red-500 text-red-200">Error: ${escCoreHtml(res.errorReason)}</div>`;
    }

    // =========================================================================
    // STORAGE ENGINE: HYBRID SUPABASE + INDEXEDDB (PAGINATED / CHUNKED)
    // =========================================================================
    const DB_NAME = 'FieldOps_Canvas_DB_v1';
    const STORE_NAME = 'app_state';

    const CORE_ROLE_BADGES = {
      admin:      { label: 'Admin',      cls: 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40' },
      pm:         { label: 'PM',         cls: 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40' },
      supervisor: { label: 'Supervisor', cls: 'bg-amber-500/20 text-amber-300 border border-amber-500/40' },
      crew:       { label: 'Crew',       cls: 'bg-slate-800 text-slate-300 border border-slate-700' }
    };

    const CC_RECEIPTS_ADMIN_PAGES = ['batch_receipts', 'statement_csv', 'reconcile', 'export_csv'];
    let adminCcReceiptsMenuOpen = false;

    const CLOUD_TOOLS_ADMIN_PAGES = ['supabase_sage', 'dropbox_setup', 'ocr_key'];
    let adminCloudToolsMenuOpen = false;

    function resolveCoreEmployeeRole(emp) {
      if (!emp) return 'crew';
      const r = (emp.role || '').toLowerCase().trim();
      if (r === 'admin' || r === 'pm' || r === 'supervisor') return r;
      return 'crew';
    }

    function getDefaultRosterState() {
      return {
        jobs: [],
        allJobs: [],
        costCodes: [],
        employees: [],
        cards: [],
        statementLines: [],
        offlineQueue: [],
        ocrApiKey: '',
        sageSyncStatus: null
      };
    }

    function stripSensitiveEmployeeFields(emp) {
      if (!emp || typeof emp !== 'object') return emp;
      delete emp.pin;
      delete emp.pin_hash;
      delete emp.password_hash;
      delete emp.ssn_last4;
      return emp;
    }

    function normalizeJobRecord(j) {
      if (!j || typeof j !== 'object') return j;
      return {
        ...j,
        active: j.active !== false,
        receipts_only: Boolean(j.receipts_only),
        is_app_managed: Boolean(j.is_app_managed),
        allowed_cost_code_ids: Array.isArray(j.allowed_cost_code_ids) ? j.allowed_cost_code_ids.map(String) : null
      };
    }

    function normalizeCostCodeRecord(c) {
      if (!c || typeof c !== 'object') return c;
      return {
        ...c,
        active: c.active !== false,
        category: c.category === 'office_shop' ? 'office_shop' : 'project',
        is_common: Boolean(c.is_common),
        requires_sub_input: Boolean(c.requires_sub_input),
        sub_input_placeholder: c.sub_input_placeholder || (c.requires_sub_input ? 'Equipment Number' : null),
        is_app_managed: Boolean(c.is_app_managed)
      };
    }

    function rebuildActiveLaborJobsList(targetState) {
      if (!targetState) return;
      targetState.allJobs = (Array.isArray(targetState.allJobs) ? targetState.allJobs : []).map(normalizeJobRecord);
      // `state.jobs` intentionally excludes `receipts_only` GL jobs (Office/Shop) so labor/time/PM tools stay clean
      targetState.jobs = targetState.allJobs.filter(j => j.active !== false && !j.receipts_only);
    }

    function ensurePreloadedRoster(loadedState) {
      if (!loadedState || typeof loadedState !== 'object') return getDefaultRosterState();
      if (!Array.isArray(loadedState.employees)) loadedState.employees = [];
      if (!Array.isArray(loadedState.cards)) loadedState.cards = [];

      loadedState.employees.forEach(e => {
        stripSensitiveEmployeeFields(e);
        if (typeof e.active !== 'boolean') e.active = true;
        e.role = resolveCoreEmployeeRole(e);
      });

      if (!Array.isArray(loadedState.jobs)) loadedState.jobs = [];
      if (!Array.isArray(loadedState.allJobs) || loadedState.allJobs.length === 0) {
        loadedState.allJobs = loadedState.jobs.map(normalizeJobRecord);
      }
      rebuildActiveLaborJobsList(loadedState);

      if (!Array.isArray(loadedState.costCodes)) loadedState.costCodes = [];
      else loadedState.costCodes = loadedState.costCodes.map(normalizeCostCodeRecord);

      if (!Array.isArray(loadedState.statementLines)) loadedState.statementLines = [];
      if (!Array.isArray(loadedState.offlineQueue)) loadedState.offlineQueue = [];
      loadedState.ocrApiKey = '';
      if (!('sageSyncStatus' in loadedState)) {
        loadedState.sageSyncStatus = null;
      }
      return loadedState;
    }

    let state = getDefaultRosterState();
    let supabaseClient = null;
    let _sbActiveUrl = '';
    let _sbActiveKey = '';
    let currentRole = 'crew';
    let currentAdminPage = 'reconcile';
    let adminFilter = 'all';
    let isOnline = navigator.onLine !== false;
    let activeCrewEmployeeId = null;
    let toastTimer = null;
    let pendingSingleLineSaveTimer = null;
    const pendingSingleLineItems = new Map();
    let loginInFlight = false;
    let _coreDb = null;
    let _coreDbOpening = null;
    let _lastQuotaToastAt = 0;

    function openDatabase() {
      if (_coreDb) return Promise.resolve(_coreDb);
      if (_coreDbOpening) return _coreDbOpening;
      _coreDbOpening = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
          _coreDbOpening = null;
          reject(new Error('IndexedDB unavailable'));
          return;
        }
        let settled = false;
        let openTimer = null;
        const finishResolve = (db) => {
          if (settled) return;
          settled = true;
          if (openTimer) { clearTimeout(openTimer); openTimer = null; }
          _coreDbOpening = null;
          resolve(db);
        };
        const finishReject = (err) => {
          if (settled) return;
          settled = true;
          if (openTimer) { clearTimeout(openTimer); openTimer = null; }
          _coreDbOpening = null;
          reject(err);
        };
        openTimer = setTimeout(() => {
          finishReject(new Error('IndexedDB open timed out after 6000ms'));
        }, 6000);
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = e => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
        };
        req.onblocked = () => {
          finishReject(new Error('IndexedDB blocked by another tab'));
        };
        req.onsuccess = e => {
          const db = e.target.result;
          if (settled) {
            try { db.close(); } catch (_) {}
            return;
          }
          _coreDb = db;
          db.onversionchange = () => {
            try { db.close(); } catch (_) {}
            if (_coreDb === db) _coreDb = null;
          };
          db.onclose = () => {
            if (_coreDb === db) _coreDb = null;
          };
          finishResolve(db);
        };
        req.onerror = e => {
          finishReject(e.target.error || new Error('IndexedDB open error'));
        };
      });
      return _coreDbOpening;
    }

    const CORE_IDB_TX_TIMEOUT_MS = 6000;
    const RECEIPTS_QUEUE_DB_NAME = 'ACT_OfflineReceiptsQueue_v1';
    const RECEIPTS_QUEUE_STORE = 'items';
    const RECEIPTS_DRAFTS_STORE = 'drafts';
    let _rcptQueueDb = null;
    let _rcptQueueOpening = null;

    function openReceiptsOfflineQueueDb() {
      if (_rcptQueueDb) return Promise.resolve(_rcptQueueDb);
      if (_rcptQueueOpening) return _rcptQueueOpening;
      _rcptQueueOpening = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
          _rcptQueueOpening = null;
          reject(new Error('IndexedDB unavailable'));
          return;
        }
        let settled = false;
        let timer = null;
        const done = (fn, val) => {
          if (settled) return;
          settled = true;
          if (timer) { clearTimeout(timer); timer = null; }
          _rcptQueueOpening = null;
          fn(val);
        };
        timer = setTimeout(() => done(reject, new Error('Receipts queue IDB open timed out')), 5000);
        const req = indexedDB.open(RECEIPTS_QUEUE_DB_NAME, 1);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(RECEIPTS_QUEUE_STORE)) {
            db.createObjectStore(RECEIPTS_QUEUE_STORE, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(RECEIPTS_DRAFTS_STORE)) {
            db.createObjectStore(RECEIPTS_DRAFTS_STORE, { keyPath: 'owner_id' });
          }
        };
        req.onblocked = () => done(reject, new Error('Receipts queue IDB blocked'));
        req.onerror = (e) => done(reject, e.target?.error || new Error('Receipts queue IDB open error'));
        req.onsuccess = (e) => {
          const db = e.target.result;
          if (settled) {
            try { db.close(); } catch (_) {}
            return;
          }
          _rcptQueueDb = db;
          db.onversionchange = () => {
            try { db.close(); } catch (_) {}
            if (_rcptQueueDb === db) _rcptQueueDb = null;
          };
          db.onclose = () => {
            if (_rcptQueueDb === db) _rcptQueueDb = null;
          };
          done(resolve, db);
        };
      });
      return _rcptQueueOpening;
    }

    const ACTReceiptsOfflineDB = {
      async loadAllItems() {
        try {
          const db = await openReceiptsOfflineQueueDb();
          return await new Promise((resolve) => {
            let settled = false;
            const finish = (items) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve(Array.isArray(items) ? items : []);
            };
            const tx = db.transaction(RECEIPTS_QUEUE_STORE, 'readonly');
            const timer = setTimeout(() => {
              _rcptQueueDb = null;
              try { tx.abort(); } catch (_) {}
              finish([]);
            }, 5000);
            const req = tx.objectStore(RECEIPTS_QUEUE_STORE).getAll();
            req.onsuccess = () => finish(req.result || []);
            req.onerror = () => finish([]);
            tx.onabort = () => finish([]);
          });
        } catch (_) {
          return [];
        }
      },

      async syncActiveOwnerQueue(queueList, activeOwnerId) {
        try {
          const db = await openReceiptsOfflineQueueDb();
          const normalized = (Array.isArray(queueList) ? queueList : [])
            .filter(Boolean)
            .map((item, idx) => {
              if (!item.id) {
                item.id = `OFF_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`;
              }
              if (!item.owner_employee_id && (item.uploaded_by_employee_id || item.employee_id || activeOwnerId)) {
                item.owner_employee_id = String(item.uploaded_by_employee_id || item.employee_id || activeOwnerId);
              }
              return item;
            });
          const keepIds = new Set(normalized.map(it => String(it.id)));
          const ownerStr = activeOwnerId ? String(activeOwnerId) : '';

          return await new Promise((resolve) => {
            let settled = false;
            const finish = (ok, err) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (!ok && err) {
                console.warn('[ReceiptsOfflineDB] syncActiveOwnerQueue warning:', err);
              }
              resolve(ok);
            };
            const tx = db.transaction(RECEIPTS_QUEUE_STORE, 'readwrite');
            const timer = setTimeout(() => {
              _rcptQueueDb = null;
              try { tx.abort(); } catch (_) {}
              finish(false, new Error('Receipts queue IDB write timed out'));
            }, CORE_IDB_TX_TIMEOUT_MS);
            const store = tx.objectStore(RECEIPTS_QUEUE_STORE);
            const getAllReq = store.getAll();
            getAllReq.onsuccess = () => {
              const existing = Array.isArray(getAllReq.result) ? getAllReq.result : [];
              for (const oldItem of existing) {
                if (!oldItem || !oldItem.id) continue;
                const oldId = String(oldItem.id);
                if (keepIds.has(oldId)) continue;
                const oldOwner = String(oldItem.owner_employee_id || oldItem.uploaded_by_employee_id || oldItem.employee_id || '').trim();
                // Delete ONLY items belonging to the active session (never touch another employee's offline queue!)
                if ((ownerStr && oldOwner === ownerStr) || (!oldOwner && currentRole === 'admin')) {
                  store.delete(oldItem.id);
                }
              }
              for (const item of normalized) {
                store.put(item);
              }
            };
            tx.oncomplete = () => finish(true);
            tx.onerror = () => finish(false, tx.error);
            tx.onabort = () => finish(false, tx.error || new Error('Transaction aborted'));
          });
        } catch (err) {
          _rcptQueueDb = null;
          console.warn('[ReceiptsOfflineDB] syncActiveOwnerQueue error:', err);
          return false;
        }
      },

      async removeItem(id) {
        if (!id) return true;
        try {
          const db = await openReceiptsOfflineQueueDb();
          return await new Promise((resolve) => {
            const tx = db.transaction(RECEIPTS_QUEUE_STORE, 'readwrite');
            tx.objectStore(RECEIPTS_QUEUE_STORE).delete(String(id));
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);
          });
        } catch (_) {
          return false;
        }
      },

      async saveDraft(ownerId, draftObj) {
        if (!ownerId || !draftObj) return false;
        try {
          const db = await openReceiptsOfflineQueueDb();
          return await new Promise((resolve) => {
            const tx = db.transaction(RECEIPTS_DRAFTS_STORE, 'readwrite');
            tx.objectStore(RECEIPTS_DRAFTS_STORE).put({ ...draftObj, owner_id: String(ownerId) });
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);
          });
        } catch (_) {
          return false;
        }
      },

      async loadDraft(ownerId) {
        if (!ownerId) return null;
        try {
          const db = await openReceiptsOfflineQueueDb();
          return await new Promise((resolve) => {
            const tx = db.transaction(RECEIPTS_DRAFTS_STORE, 'readonly');
            const req = tx.objectStore(RECEIPTS_DRAFTS_STORE).get(String(ownerId));
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
            tx.onabort = () => resolve(null);
          });
        } catch (_) {
          return null;
        }
      },

      async clearDraft(ownerId) {
        if (!ownerId) return true;
        try {
          const db = await openReceiptsOfflineQueueDb();
          return await new Promise((resolve) => {
            const tx = db.transaction(RECEIPTS_DRAFTS_STORE, 'readwrite');
            tx.objectStore(RECEIPTS_DRAFTS_STORE).delete(String(ownerId));
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);
          });
        } catch (_) {
          return false;
        }
      }
    };
    window.ACTReceiptsOfflineDB = ACTReceiptsOfflineDB;

    async function persistStateToIndexedDb() {
      try {
        state.ocrApiKey = '';
        const hasOfflineItems = Array.isArray(state.offlineQueue) && state.offlineQueue.length > 0;
        let queueSyncedToDedicatedDb = true;
        if (Array.isArray(state.offlineQueue)) {
          queueSyncedToDedicatedDb = await ACTReceiptsOfflineDB.syncActiveOwnerQueue(
            state.offlineQueue,
            activeCrewEmployeeId || null
          );
        }

        // If dedicated per-item queue DB succeeded, strip bulky inline base64 data URLs out of the
        // monolithic 'main' state snapshot so 2 GB RAM devices don't serialize multi-MB strings on every save.
        const snapshotForMain = (queueSyncedToDedicatedDb && hasOfflineItems)
          ? {
              ...state,
              offlineQueue: state.offlineQueue.map(q =>
                (q && typeof q.receipt_image === 'string' && q.receipt_image.startsWith('data:'))
                  ? { ...q, receipt_image: '', _storedInReceiptsOfflineDb: true }
                  : q
              )
            }
          : state;

        const db = await openDatabase();
        const mainOk = await new Promise((resolve) => {
          let settled = false;
          let timer = null;
          const finish = (ok, err) => {
            if (settled) return;
            settled = true;
            if (timer) { clearTimeout(timer); timer = null; }
            if (!ok && err) {
              console.warn('[IndexedDB] persistStateToIndexedDb warning:', err);
              const isQuota = err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || ''));
              if (isQuota && Date.now() - _lastQuotaToastAt > 15000 && typeof showSimpleToast === 'function') {
                _lastQuotaToastAt = Date.now();
                showSimpleToast('Device storage is full — offline save may be incomplete. Free space or sync online.', true);
              }
            }
            resolve(ok);
          };
          const tx = db.transaction(STORE_NAME, 'readwrite');
          timer = setTimeout(() => {
            _coreDb = null;
            try { tx.abort(); } catch (_) {}
            finish(false, new Error('IndexedDB write transaction timed out'));
          }, CORE_IDB_TX_TIMEOUT_MS);
          tx.objectStore(STORE_NAME).put(snapshotForMain, 'main');
          tx.oncomplete = () => finish(true);
          tx.onerror = () => finish(false, tx.error);
          tx.onabort = () => finish(false, tx.error || new Error('Transaction aborted'));
        });
        // An offline queue save is durable if EITHER the dedicated queue DB OR full main snapshot stored it
        return hasOfflineItems ? Boolean(queueSyncedToDedicatedDb || mainOk) : Boolean(mainOk);
      } catch (e) {
        _coreDb = null;
        console.warn('[IndexedDB] persistStateToIndexedDb error:', e);
        return false;
      }
    }

    async function clearLocalUserDataOnLogout(expectedEpoch = null) {
      // Preserve any unsynced offlineQueue items into ACT_OfflineReceiptsQueue_v1 BEFORE resetting memory
      try {
        if (Array.isArray(state?.offlineQueue) && state.offlineQueue.length > 0) {
          await ACTReceiptsOfflineDB.syncActiveOwnerQueue(state.offlineQueue, activeCrewEmployeeId || null);
        }
      } catch (_) {}

      // Reset in-memory application state and archive pointers immediately
      state = getDefaultRosterState();
      if (typeof window.actClearPrivateStorageUrlCache === 'function') {
        window.actClearPrivateStorageUrlCache();
      }
      if (window._actStatementArchive) {
        window._actStatementArchive.closedMonths = [];
        window._actStatementArchive.closedMonthExportedAt = {};
        window._actStatementArchive.archivedMonths = [];
        if (window._actStatementArchive.loadedMonths && typeof window._actStatementArchive.loadedMonths.clear === 'function') {
          window._actStatementArchive.loadedMonths.clear();
        }
      }
      if (typeof stagedReceiptsList !== 'undefined' && Array.isArray(stagedReceiptsList)) {
        stagedReceiptsList.length = 0;
      }

      // Scrub sensitive DOM containers & sessionStorage immediately on shared devices
      try { window.sessionStorage.clear(); } catch (_) {}
      try {
        ['modalBody', 'actDocsBody', 'actPushModalBody'].forEach((elId) => {
          const el = document.getElementById(elId);
          if (el) el.innerHTML = '';
        });
        const calFeedUrlEl = document.getElementById('actCalFeedUrl');
        if (calFeedUrlEl && 'value' in calFeedUrlEl) calFeedUrlEl.value = '';
      } catch (_) {}

      // Clear all user/company localStorage caches synchronously BEFORE any async IDB work
      // (do NOT retain act_pending_error_logs_v1 across users on shared devices)
      const SAFE_DEVICE_KEYS = new Set([
        'act_theme_mode',
        'act_device_id',
        'act_device_nav_prefs_v1',
        'act_calc_state_v1',
        'act_missing_receipt_halfday_v1',
        'act_keep_signed_in_pref',
        'act_logout_signal_v1'
      ]);
      try {
        const keysToRemove = [];
        for (let i = 0; i < window.localStorage.length; i++) {
          const k = window.localStorage.key(i);
          if (k && !SAFE_DEVICE_KEYS.has(k)) keysToRemove.push(k);
        }
        keysToRemove.forEach((k) => {
          try { window.localStorage.removeItem(k); } catch (_) {}
        });
      } catch (_) {}

      // Dispatch act:logout synchronously so all modules clear memory before next user can log in
      try {
        window.dispatchEvent(new CustomEvent('act:logout'));
      } catch (_) {}

      // Always clear User A's main IndexedDB cache (ACT_OfflineReceiptsQueue_v1 remains intact per owner_employee_id);
      // completeAuthenticatedLogin & loadStateFromDB await window._actLogoutCleanupPromise.
      const prevClear = window._actLogoutCleanupPromise || Promise.resolve();
      const clearPromise = prevClear.catch(() => {}).then(async () => {
        try {
          const db = await openDatabase();
          await new Promise((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve();
            };
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const timer = setTimeout(() => {
              _coreDb = null;
              try { tx.abort(); } catch (_) {}
              done();
            }, CORE_IDB_TX_TIMEOUT_MS);
            tx.objectStore(STORE_NAME).clear();
            tx.oncomplete = () => done();
            tx.onerror = () => done();
            tx.onabort = () => done();
          });
        } catch (_) {}
      });
      window._actLogoutCleanupPromise = clearPromise;
      await clearPromise;
    }

    function initSupabaseClient() {
      const DEFAULT_SB_URL = "https://vvrhtbhpzkvslwqrhsam.supabase.co";
      const DEFAULT_SB_KEY = "sb_publishable_RnNFl0h-qmZOqoSFJgvO8w_kmzbv9zk";

      // Security: always pin to the official ACT Supabase project (ignore/clean any localStorage overrides)
      try {
        localStorage.removeItem('fieldops_sb_url');
        localStorage.removeItem('fieldops_sb_key');
      } catch (_) {}
      const url = DEFAULT_SB_URL;
      const key = DEFAULT_SB_KEY;

      const urlInp = document.getElementById("sbUrlInput");
      const keyInp = document.getElementById("sbKeyInput");
      if (urlInp) urlInp.value = url;
      if (keyInp) {
        keyInp.dataset.realKey = key;
        if (keyInp.dataset.revealed !== '1') {
          keyInp.value = key ? '•'.repeat(Math.min(key.length, 32)) : '';
        } else {
          keyInp.value = key;
        }
      }

      if (supabaseClient && _sbActiveUrl === url && _sbActiveKey === key) {
        return true;
      }

      if (url && key && window.supabase) {
        try {
          supabaseClient = window.supabase.createClient(url, key, {
            global: {
              headers: {
                'x-fieldops-code': FIELDOPS_SHOP_CODE
              },
              fetch: (input, init = {}) => {
                const reqUrl = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                const isSlowEndpoint = /\/storage\/v1\/|\/functions\/v1\//.test(reqUrl);
                const customOverrideMs = Number(window._actNextSupabaseFetchTimeoutMs) || 0;
                if (customOverrideMs > 0) window._actNextSupabaseFetchTimeoutMs = 0;
                const timeoutMs = customOverrideMs > 0
                  ? customOverrideMs
                  : (isSlowEndpoint ? 45000 : 20000);
                const token = typeof window.getActSessionToken === 'function'
                  ? window.getActSessionToken()
                  : activeSessionToken;
                const fetchInit = { ...init };
                if (token) {
                  const headers = new Headers(
                    init.headers || (input instanceof Request ? input.headers : undefined)
                  );
                  headers.set('x-act-session-token', token);
                  if (/\/functions\/v1\//.test(reqUrl)) {
                    headers.set('x-act-session', token);
                  }
                  fetchInit.headers = headers;
                }
                return window.fetchWithTimeout(input, fetchInit, timeoutMs);
              }
            }
          });
          _sbActiveUrl = url;
          _sbActiveKey = key;
          return true;
        } catch (e) {
          supabaseClient = null;
          _sbActiveUrl = '';
          _sbActiveKey = '';
          return false;
        }
      }
      supabaseClient = null;
      _sbActiveUrl = '';
      _sbActiveKey = '';
      return false;
    }

    // Paginates past Supabase PostgREST's 1,000-row cap with deterministic tie-breaking & deduplication
    window.fetchAllSupabaseRows = async function fetchAllSupabaseRows(table, options = {}) {
      if (!supabaseClient) return { data: null, error: new Error('Supabase client not initialized') };

      const pageSize = Math.max(100, Math.min(1000, Number(options.pageSize) || 1000));
      const maxRows = Number(options.maxRows) || 50000;
      const selectCols = options.select || '*';
      const orders = Array.isArray(options.orders) ? options.orders : [];
      const applyFilter = typeof options.filter === 'function' ? options.filter : null;

      const collected = [];
      const seenIds = new Set();
      let from = 0;
      let pages = 0;
      const maxPages = Math.ceil(maxRows / pageSize) + 5;
      const tieCol = options.tieBreakerColumn === undefined ? 'id' : options.tieBreakerColumn;

      while (pages < maxPages && collected.length < maxRows) {
        pages++;
        let query = supabaseClient
          .from(table)
          .select(selectCols);

        if (applyFilter) query = applyFilter(query);

        let hasTieOrder = !tieCol;
        for (const ord of orders) {
          if (tieCol && ord.column === tieCol) hasTieOrder = true;
          const ordOpts = { ascending: ord.ascending !== false };
          if (typeof ord.nullsFirst === 'boolean') ordOpts.nullsFirst = ord.nullsFirst;
          query = query.order(ord.column, ordOpts);
        }
        if (!hasTieOrder && tieCol) {
          query = query.order(tieCol, { ascending: true });
        }

        const { data, error } = await query.range(from, from + pageSize - 1);
        if (error) return { data: null, error };

        const batch = Array.isArray(data) ? data : [];
        if (batch.length === 0) break;

        for (const row of batch) {
          if (row) {
            const rawKey = (tieCol && row[tieCol] !== undefined && row[tieCol] !== null)
              ? row[tieCol]
              : (row.id !== undefined && row.id !== null ? row.id : null);
            if (rawKey !== null) {
              const key = String(rawKey);
              if (seenIds.has(key)) continue;
              seenIds.add(key);
            }
          }
          collected.push(row);
        }

        from += batch.length;
        if (batch.length < pageSize) {
          break;
        }
      }

      return { data: collected, error: null };
    };

    window.upsertSupabaseInChunks = async function upsertSupabaseInChunks(table, rows, chunkSize = 100) {
      if (!supabaseClient || !isOnline || !Array.isArray(rows) || rows.length === 0) return { error: null };
      const size = Math.max(10, Math.min(500, Number(chunkSize) || 100));
      for (let i = 0; i < rows.length; i += size) {
        const slice = rows.slice(i, i + size);
        const { error } = await supabaseClient.from(table).upsert(slice);
        if (error) {
          console.warn(`[Supabase] Chunk upsert warning on ${table}:`, error);
          return { error };
        }
      }
      return { error: null };
    };

    // =========================================================================
    // SERVER-SIDE RPC HELPERS (Safe after Phase 3 Table Lockdown)
    // =========================================================================
    window.actUpdateEmployee = async function actUpdateEmployee(employeeId, patch) {
      if (!supabaseClient || !isOnline) {
        return { ok: false, error: 'Internet connection required to update employee records.' };
      }
      const token = window.getActSessionToken();
      if (!token) {
        return { ok: false, error: 'Session expired. Please sign in again.' };
      }
      try {
        const { data, error } = await supabaseClient.rpc('act_app_update_employee', {
          p_session_token: token,
          p_employee_id: employeeId,
          p_patch: patch || {}
        });
        if (error) return { ok: false, error: error.message || 'Could not update employee.' };
        if (!data || data.ok !== true) {
          return { ok: false, error: data?.error || 'Update denied.' };
        }
        if (data.employee && data.employee.id) {
          const clean = stripSensitiveEmployeeFields({ ...data.employee });
          clean.role = resolveCoreEmployeeRole(clean);
          const idx = state.employees.findIndex(e => e.id === clean.id);
          if (idx >= 0) state.employees[idx] = { ...state.employees[idx], ...clean };
          else state.employees.push(clean);
          await persistStateToIndexedDb();
        }
        return { ok: true, employee: data.employee };
      } catch (err) {
        return { ok: false, error: err?.message || 'Network error updating employee.' };
      }
    };

    window.actCreateJob = async function actCreateJob(payload) {
      if (!supabaseClient || !isOnline) {
        return { ok: false, error: 'Internet connection required to create a job.' };
      }
      const token = window.getActSessionToken();
      if (!token) {
        return { ok: false, error: 'Session expired. Please sign in again.' };
      }
      try {
        const { data, error } = await supabaseClient.rpc('act_app_create_job', {
          p_session_token: token,
          p_payload: payload || {}
        });
        if (error) return { ok: false, error: error.message || 'Could not create job.' };
        if (!data || data.ok !== true || !data.job) {
          return { ok: false, error: data?.error || 'Create job denied.' };
        }
        const created = normalizeJobRecord(data.job);
        state.allJobs.push(created);
        rebuildActiveLaborJobsList(state);
        await persistStateToIndexedDb();
        return { ok: true, job: created };
      } catch (err) {
        return { ok: false, error: err?.message || 'Network error creating job.' };
      }
    };

    window.actUpdateJob = async function actUpdateJob(jobId, patch) {
      if (!supabaseClient || !isOnline) {
        return { ok: false, error: 'Internet connection required to update job metadata.' };
      }
      const token = window.getActSessionToken();
      if (!token) {
        return { ok: false, error: 'Session expired. Please sign in again.' };
      }
      try {
        const { data, error } = await supabaseClient.rpc('act_app_update_job', {
          p_session_token: token,
          p_job_id: jobId,
          p_patch: patch || {}
        });
        if (error) return { ok: false, error: error.message || 'Could not update job.' };
        if (!data || data.ok !== true) {
          return { ok: false, error: data?.error || 'Update denied.' };
        }
        if (data.job && data.job.id) {
          const updatedJob = normalizeJobRecord(data.job);
          const allIdx = (state.allJobs || []).findIndex(j => j.id === updatedJob.id);
          if (allIdx >= 0) state.allJobs[allIdx] = { ...state.allJobs[allIdx], ...updatedJob };
          else state.allJobs.push(updatedJob);
          rebuildActiveLaborJobsList(state);
          await persistStateToIndexedDb();
        }
        return { ok: true, job: data.job };
      } catch (err) {
        return { ok: false, error: err?.message || 'Network error updating job.' };
      }
    };

    window.actUpsertCostCode = async function actUpsertCostCode(payload) {
      if (!supabaseClient || !isOnline) {
        return { ok: false, error: 'Internet connection required to save cost code.' };
      }
      const token = window.getActSessionToken();
      if (!token) {
        return { ok: false, error: 'Session expired. Please sign in again.' };
      }
      try {
        const { data, error } = await supabaseClient.rpc('act_app_upsert_cost_code', {
          p_session_token: token,
          p_payload: payload || {}
        });
        if (error) return { ok: false, error: error.message || 'Could not save cost code.' };
        if (!data || data.ok !== true || !data.cost_code) {
          return { ok: false, error: data?.error || 'Cost code save denied.' };
        }
        const saved = normalizeCostCodeRecord(data.cost_code);
        const idx = (state.costCodes || []).findIndex(c => c.id === saved.id);
        if (idx >= 0) state.costCodes[idx] = { ...state.costCodes[idx], ...saved };
        else state.costCodes.push(saved);
        await persistStateToIndexedDb();
        return { ok: true, cost_code: saved };
      } catch (err) {
        return { ok: false, error: err?.message || 'Network error saving cost code.' };
      }
    };

    window.actVerifyKioskPin = async function actVerifyKioskPin(employeeId, pin) {
      if (!supabaseClient || !isOnline) {
        return { ok: false, offline: true, error: 'Internet connection required for Kiosk PIN check.' };
      }
      const cleanPin = String(pin || '').trim();
      if (!/^\d{4,6}$/.test(cleanPin)) {
        return { ok: false, error: 'Enter your 4 to 6 digit Kiosk PIN.' };
      }
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) {
        return { ok: false, error: 'Active session required for Kiosk PIN check.' };
      }
      try {
        const v2 = await supabaseClient.rpc('act_verify_kiosk_pin_v2', {
          p_session_token: token,
          p_employee_id: employeeId,
          p_pin: cleanPin
        });
        if (!v2.error && v2.data && typeof v2.data === 'object') {
          return {
            ok: v2.data.ok === true,
            locked: Boolean(v2.data.locked),
            retry_after_sec: Number(v2.data.retry_after_sec) || 0,
            using_legacy_ssn: Boolean(v2.data.using_legacy_ssn),
            error: v2.data.error || ''
          };
        }
        const v2Code = String(v2.error?.code || '');
        const v2Status = Number(v2.error?.status || 0);
        const v2Msg = String(v2.error?.message || '').toLowerCase();
        const isMissingV2 =
          v2Code === 'PGRST202' ||
          v2Status === 404 ||
          v2Msg.includes('could not find the function') ||
          v2Msg.includes('act_verify_kiosk_pin_v2');
        if (!isMissingV2) {
          return { ok: false, error: v2.error?.message || 'Kiosk PIN verification failed.' };
        }
        // Zero-downtime fallback while Step 4 SQL is pending
        if (cleanPin.length !== 4) {
          return { ok: false, error: '4-digit PIN required until Step 4 server update is applied.' };
        }
        const { data, error } = await supabaseClient.rpc('act_verify_kiosk_pin', {
          p_employee_id: employeeId,
          p_pin: cleanPin
        });
        if (error) return { ok: false, error: error.message || 'Kiosk PIN verification failed.' };
        return { ok: data === true };
      } catch (err) {
        return { ok: false, error: err?.message || 'Network error verifying Kiosk PIN.' };
      }
    };

    window.actAdminSetKioskPin = async function actAdminSetKioskPin(employeeId, { pin = null, generateRandom = false } = {}) {
      if (!supabaseClient || !isOnline) {
        return { ok: false, error: 'Must be online to update Kiosk PINs.' };
      }
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) return { ok: false, error: 'Session expired. Sign in again.' };
      const cleanPin = generateRandom ? null : String(pin || '').trim();
      if (!generateRandom && !/^\d{4,6}$/.test(cleanPin)) {
        return { ok: false, error: 'Kiosk PIN must be 4 to 6 numeric digits.' };
      }
      try {
        const { data, error } = await supabaseClient.rpc('act_admin_set_kiosk_pin', {
          p_session_token: token,
          p_employee_id: employeeId,
          p_new_pin: cleanPin,
          p_generate_random: Boolean(generateRandom)
        });
        if (error) return { ok: false, error: error.message || 'Could not update Kiosk PIN.' };
        if (!data || data.ok !== true) {
          return { ok: false, error: data?.error || 'Could not update Kiosk PIN.' };
        }
        return { ok: true, generated_pin: data.generated_pin || null };
      } catch (err) {
        return { ok: false, error: err?.message || 'Network error updating Kiosk PIN.' };
      }
    };

    window.actAdminUnlockKioskPin = async function actAdminUnlockKioskPin(employeeId) {
      if (!supabaseClient || !isOnline) {
        return { ok: false, error: 'Must be online to unlock Kiosk PINs.' };
      }
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) return { ok: false, error: 'Session expired. Sign in again.' };
      try {
        const { data, error } = await supabaseClient.rpc('act_admin_unlock_kiosk_pin', {
          p_session_token: token,
          p_employee_id: employeeId
        });
        if (error) return { ok: false, error: error.message || 'Could not clear Kiosk lockout.' };
        if (!data || data.ok !== true) {
          return { ok: false, error: data?.error || 'Could not clear Kiosk lockout.' };
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err?.message || 'Network error clearing Kiosk lockout.' };
      }
    };

    async function saveSupabaseCredentials() {
      const diag = document.getElementById('sbDiagnosticResult');
      if (initSupabaseClient()) {
        if (diag) diag.innerHTML = `<p class="text-indigo-300 animate-pulse">Verifying connection &amp; syncing tables with Supabase...</p>`;
        const ok = await pullFromSupabase(true);
        if (diag) {
          diag.innerHTML = ok
            ? `<div class="p-3 rounded-xl bg-emerald-950 border border-emerald-500 text-emerald-200 font-semibold">✓ Connected to official ACT Supabase project! Employees, Cards, Jobs, Cost Codes &amp; Receipts synced.</div>`
            : `<div class="p-3 rounded-xl bg-amber-950 border border-amber-500 text-amber-200 font-semibold">Connected, but check your network or Supabase SQL policies.</div>`;
        }
      } else {
        updateTopBarIndicators();
        if (diag) diag.innerHTML = `<div class="p-3 rounded-xl bg-slate-900 border border-slate-700 text-slate-300">Operating in Local IndexedDB mode.</div>`;
        showSimpleToast('Local Mode Active', true);
      }
    }

    async function loadAdminSystemHealth() {
      const listEl = document.getElementById('adminErrorLogsList');
      const sageAlertEl = document.getElementById('adminHealthSageAlert');
      if (sageAlertEl) {
        const sync = state.sageSyncStatus;
        const lastDate = sync?.last_run_at ? new Date(sync.last_run_at) : null;
        const ageHours = (lastDate && !isNaN(lastDate.getTime())) ? (Date.now() - lastDate.getTime()) / 3600000 : null;
        if (sync && sync.ok === false) {
          sageAlertEl.textContent = `⚠ Last Sage 300 CRE sync failed: ${sync.message || 'Check office PC Task Scheduler.'}`;
          sageAlertEl.classList.remove('hidden');
        } else if (ageHours !== null && ageHours > 24) {
          sageAlertEl.textContent = `⚠ Sage 300 CRE has not synced in ${Math.floor(ageHours)} hours. Verify the office PC sync task.`;
          sageAlertEl.classList.remove('hidden');
        } else {
          sageAlertEl.classList.add('hidden');
        }
      }
      if (!listEl) return;
      if (!supabaseClient || !isOnline) {
        listEl.innerHTML = `<div class="p-3 rounded-xl bg-slate-900 border border-slate-700 text-slate-400">Offline — connect to view recent error logs.</div>`;
        return;
      }
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) return;
      listEl.innerHTML = `<div class="p-3 rounded-xl bg-slate-900 border border-slate-700 text-indigo-300 animate-pulse">Loading latest error logs...</div>`;
      try {
        const { data, error } = await supabaseClient.rpc('act_list_error_logs', {
          p_session_token: token,
          p_limit: 25
        });
        if (error || !data?.ok) {
          listEl.innerHTML = `<div class="p-3 rounded-xl bg-amber-950/40 border border-amber-500/40 text-amber-200">${escCoreHtml(error?.message || data?.error || 'Could not load error logs.')}</div>`;
          return;
        }
        const logs = Array.isArray(data.logs) ? data.logs : [];
        if (logs.length === 0) {
          listEl.innerHTML = `<div class="p-3 rounded-xl bg-emerald-950/40 border border-emerald-500/40 text-emerald-300 font-semibold">✓ Zero client errors logged.</div>`;
          return;
        }
        listEl.innerHTML = logs.map((l) => {
          const ts = l.created_at ? new Date(l.created_at).toLocaleString() : '';
          const who = [l.user_name, l.user_role].filter(Boolean).join(' · ') || 'Unknown';
          const appVer = l.context && typeof l.context === 'object' && l.context.appVersion ? String(l.context.appVersion) : '';
          return `<div class="p-2.5 rounded-xl bg-slate-900 border border-slate-700/80 space-y-1">
            <div class="flex items-center justify-between gap-2 text-[11px]">
              <span class="font-bold text-rose-300">${escCoreHtml(l.module || 'app')} · ${escCoreHtml(l.action || 'error')}${appVer ? ` <span class="ml-1 px-1.5 py-0.5 rounded bg-slate-800 text-sky-300 font-mono text-[10px]">v${escCoreHtml(appVer)}</span>` : ''}</span>
              <span class="text-slate-400 font-mono">${escCoreHtml(ts)}</span>
            </div>
            <div class="text-slate-200 break-words">${escCoreHtml(l.message || '')}</div>
            <div class="text-[10px] text-slate-400">${escCoreHtml(who)} · ${l.online === false ? 'Offline' : 'Online'}</div>
          </div>`;
        }).join('');
      } catch (err) {
        listEl.innerHTML = `<div class="p-3 rounded-xl bg-amber-950/40 border border-amber-500/40 text-amber-200">${escCoreHtml(err?.message || 'Error loading logs.')}</div>`;
      }
    }

    async function pruneAdminErrorLogs() {
      if (!supabaseClient || !isOnline) return showSimpleToast('Connect online to prune logs.', true);
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) return showSimpleToast('Active Admin session required.', true);
      try {
        const { data, error } = await supabaseClient.rpc('act_prune_error_logs', {
          p_session_token: token,
          p_days: 90
        });
        if (error || !data?.ok) {
          return showSimpleToast(error?.message || data?.error || 'Prune failed.', true);
        }
        showSimpleToast(`Pruned ${data.deleted || 0} log(s) older than 90 days.`, false);
        loadAdminSystemHealth();
      } catch (err) {
        showSimpleToast(err?.message || 'Prune failed.', true);
      }
    }

    function dataUrlToImageBlob(imageStr) {
      const m = String(imageStr || '').match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([\s\S]+)$/i);
      if (!m) return null;
      const rawMime = m[1].toLowerCase();
      const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
      const b64 = m[2].replace(/\s+/g, '');
      const binary = atob(b64);
      const len = binary.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new Blob([bytes], { type: mime });
    }

    async function actUploadReceiptImageDetailed(itemId, imageStr) {
      if (!imageStr) return { ok: false, url: imageStr, error: 'Missing receipt image data.' };
      if (!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(imageStr)) {
        return { ok: true, url: imageStr, error: null };
      }
      if (!supabaseClient || !isOnline) {
        return { ok: false, url: imageStr, error: 'Device is offline — photo will upload when connection returns.' };
      }

      let blob = null;
      try {
        blob = dataUrlToImageBlob(imageStr);
        if (!blob || !blob.size) {
          const res = await fetch(imageStr);
          blob = await res.blob();
        }
      } catch (decodeErr) {
        const msg = `Could not prepare receipt photo for upload: ${decodeErr?.message || decodeErr}`;
        console.warn('[Receipts] Photo blob decode error:', decodeErr);
        try { window.ACTErrorLogger?.log?.('receipts', 'photo_blob_decode_failed', msg, { itemId }); } catch (_) {}
        return { ok: false, url: imageStr, error: msg };
      }

      if (!blob || !blob.size) {
        return { ok: false, url: imageStr, error: 'Receipt image was empty after encoding.' };
      }

      const mime = (blob.type && /^image\/(jpeg|png|webp)$/i.test(blob.type)) ? blob.type : 'image/jpeg';
      const ext = mime === 'image/webp' ? 'webp' : (mime === 'image/png' ? 'png' : 'jpg');
      const safeItemId = String(itemId || 'rcpt').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'rcpt';
      const filePath = `receipt_${safeItemId}_${Date.now()}.${ext}`;

      const retryDelays = [700, 1500];
      let lastErrorMsg = 'Photo upload failed.';

      for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
        try {
          window._actNextSupabaseFetchTimeoutMs = 20000;
          const { error } = await supabaseClient.storage
            .from('receipts')
            .upload(filePath, blob, { contentType: mime, cacheControl: '31536000', upsert: true });

          if (!error) {
            const { data: pub } = supabaseClient.storage.from('receipts').getPublicUrl(filePath);
            if (pub?.publicUrl) {
              window._actLastReceiptUploadError = null;
              window._actLastLieFiDetectedAt = 0;
              return { ok: true, url: pub.publicUrl, error: null };
            }
            lastErrorMsg = 'Photo uploaded but storage URL could not be resolved.';
            break;
          }

          lastErrorMsg = error.message || error.error || 'Storage upload rejected.';
          const status = Number(error.statusCode || error.status || 0);
          const isTimeoutErr = /timed out|timeout|abort/i.test(lastErrorMsg);
          if (isTimeoutErr) {
            window.markActLieFiDetected?.();
            break;
          }
          const isAuthOrPolicyErr =
            status === 401 ||
            status === 403 ||
            /row-level security|unauthorized|permission|jwt|session|expired/i.test(lastErrorMsg);
          if (isAuthOrPolicyErr || attempt === retryDelays.length) {
            break;
          }
          await new Promise(r => setTimeout(r, retryDelays[attempt]));
        } catch (uploadErr) {
          window._actNextSupabaseFetchTimeoutMs = 0;
          const isTimeoutErr = uploadErr?.name === 'AbortError' || /timed out|timeout|abort/i.test(String(uploadErr?.message || ''));
          lastErrorMsg = isTimeoutErr
            ? 'Weak cellular signal — photo upload timed out (saved safely for auto-retry).'
            : (uploadErr?.message || 'Network error uploading receipt photo.');
          if (isTimeoutErr) {
            window.markActLieFiDetected?.();
            break;
          }
          if (attempt === retryDelays.length) break;
          await new Promise(r => setTimeout(r, retryDelays[attempt]));
        }
      }

      window._actLastReceiptUploadError = lastErrorMsg;
      console.warn('[Receipts] Storage upload failed for', itemId, ':', lastErrorMsg);
      try {
        window.ACTErrorLogger?.log?.('receipts', 'storage_upload_failed', lastErrorMsg, {
          itemId,
          sizeBytes: blob.size,
          mime
        });
      } catch (_) {}
      return { ok: false, url: imageStr, error: lastErrorMsg };
    }
    window.actUploadReceiptImageDetailed = actUploadReceiptImageDetailed;

    async function ensureReceiptUploadedToStorage(itemId, imageStr) {
      const res = await actUploadReceiptImageDetailed(itemId, imageStr);
      return res.ok ? res.url : imageStr;
    }

    function mapStatementLineForSupabase(s) {
      return {
        id: s.id,
        post_date: s.post_date || null,
        statement_month: (typeof normalizeStatementMonth === 'function')
          ? normalizeStatementMonth(s.statement_month)
          : (s.statement_month || null),
        card_id: s.card_id || null,
        last_four: s.last_four || null,
        vendor: s.vendor || null,
        amount: s.amount !== undefined ? s.amount : null,
        ocr_vendor: s.ocr_vendor || null,
        ocr_amount: s.ocr_amount !== undefined ? s.ocr_amount : null,
        ocr_post_date: s.ocr_post_date || null,
        ocr_last_four: s.ocr_last_four || null,
        is_statement_row: Boolean(s.is_statement_row),
        reconciled_with_statement: Boolean(s.reconciled_with_statement),
        status: s.status || 'missing',
        job_id: s.job_id || null,
        cost_code_id: s.cost_code_id || null,
        equipment_number: s.equipment_number ? String(s.equipment_number).trim() : null,
        receipt_image: s.receipt_image || null,
        admin_review_status: s.admin_review_status || 'none',
        manual_entry_fields: Array.isArray(s.manual_entry_fields) ? s.manual_entry_fields : [],
        ocr_raw_snapshot: (s.ocr_raw_snapshot && typeof s.ocr_raw_snapshot === 'object' && !Array.isArray(s.ocr_raw_snapshot))
          ? s.ocr_raw_snapshot
          : null,
        admin_reviewed_by: s.admin_reviewed_by || null,
        admin_reviewed_at: s.admin_reviewed_at || null,
        admin_review_note: s.admin_review_note || null,
        uploaded_by_employee_id: s.uploaded_by_employee_id || s.employee_id || null
      };
    }

    async function saveSingleStatementLine(item) {
      if (!item || !item.id) return;

      const queueForOfflineRetry = async () => {
        if (typeof window.queueOfflineStatementCoding === 'function') {
          window.queueOfflineStatementCoding(item);
        }
        await persistStateToIndexedDb();
      };

      if (!supabaseClient || !isOnline) {
        await queueForOfflineRetry();
        return;
      }

      if (typeof window.bumpActiveReceiptWriteCount === 'function') {
        window.bumpActiveReceiptWriteCount(1);
      }
      try {
        await persistStateToIndexedDb();

        if (item.receipt_image && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(item.receipt_image)) {
          const uploadRes = await actUploadReceiptImageDetailed(item.id, item.receipt_image);
          const uploadedUrl = uploadRes.ok ? uploadRes.url : null;
          if (!uploadedUrl || /^data:image\//i.test(uploadedUrl)) {
            console.warn('Skipping statement_lines cloud upsert: receipt photo Storage upload did not complete for', item.id, uploadRes.error);
            await queueForOfflineRetry();
            if (typeof showSimpleToast === 'function') {
              showSimpleToast(`Photo upload failed (${uploadRes.error || 'network error'}) — saved locally for retry.`, true);
            }
            return;
          }
          item.receipt_image = uploadedUrl;
          await persistStateToIndexedDb();
        }
        const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
        if (!token) {
          await queueForOfflineRetry();
          return;
        }
        const { data: rpcRes, error: rpcErr } = await supabaseClient.rpc('act_upsert_statement_lines', {
          p_session_token: token,
          p_rows: [mapStatementLineForSupabase(item)]
        });
        if (rpcErr || (rpcRes && rpcRes.ok === false)) {
          const errMsg = rpcErr?.message || rpcRes?.error || 'Sync rejected';
          console.warn('Single receipt sync warning:', errMsg);
          try {
            window.ACTErrorLogger?.log?.('receipts', 'single_line_upsert_failed', errMsg, { itemId: item.id });
          } catch (_) {}
          const isPermDenied = /permission denied|unauthorized/i.test(errMsg);
          if (!isPermDenied) {
            await queueForOfflineRetry();
          }
          if (typeof showSimpleToast === 'function') {
            showSimpleToast(`Could not sync receipt change: ${errMsg}`, true);
          }
        } else {
          if (typeof window.clearQueuedStatementCoding === 'function') {
            window.clearQueuedStatementCoding(item.id);
          }
          await persistStateToIndexedDb();
          if (typeof window.broadcastReceiptsChange === 'function') {
            window.broadcastReceiptsChange();
          }
        }
      } catch (err) {
        const errMsg = err?.message || 'Network error';
        console.warn('Single receipt sync warning:', err);
        try {
          window.ACTErrorLogger?.log?.('receipts', 'single_line_upsert_exception', errMsg, { itemId: item.id });
        } catch (_) {}
        await queueForOfflineRetry();
        if (typeof showSimpleToast === 'function') {
          showSimpleToast('Receipt change saved locally — will auto-sync when connection stabilizes.', true);
        }
      } finally {
        if (typeof window.bumpActiveReceiptWriteCount === 'function') {
          window.bumpActiveReceiptWriteCount(-1);
        }
      }
    }

    function flushQueuedSingleLineItems(renderFirst = false) {
      if (pendingSingleLineItems.size === 0) return;
      const items = Array.from(pendingSingleLineItems.values());
      pendingSingleLineItems.clear();
      if (renderFirst) renderAll();
      items.forEach((it) => {
        saveSingleStatementLine(it);
      });
    }

    function scheduleSingleLineSave(item, immediate = false) {
      if (!item) return;
      const key = String(item.id || `_tmp_${pendingSingleLineItems.size}`);
      pendingSingleLineItems.set(key, item);
      if (pendingSingleLineSaveTimer) {
        clearTimeout(pendingSingleLineSaveTimer);
        pendingSingleLineSaveTimer = null;
      }
      if (immediate) {
        flushQueuedSingleLineItems(false);
      } else {
        pendingSingleLineSaveTimer = setTimeout(() => {
          pendingSingleLineSaveTimer = null;
          flushQueuedSingleLineItems(true);
        }, 350);
      }
    }

    function flushPendingSingleLineSave() {
      if (pendingSingleLineSaveTimer) {
        clearTimeout(pendingSingleLineSaveTimer);
        pendingSingleLineSaveTimer = null;
      }
      flushQueuedSingleLineItems(true);
    }

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushPendingSingleLineSave();
      }
    });
    window.addEventListener('pagehide', () => {
      flushPendingSingleLineSave();
    });

    // =========================================================================
    // PHASE 4: STATEMENT ARCHIVE SCALING (BOOT OPEN + RECENT 2 CLOSED MONTHS)
    // =========================================================================
    const KEEP_RECENT_CLOSED_MONTHS = 2;
    window._actStatementArchive = {
      closedMonths: [],
      closedMonthExportedAt: {},
      archivedMonths: [],
      loadedMonths: new Set(),
      loadingMonths: new Set()
    };

    function isStatementLineInClosedBatch(item) {
      if (!item) return false;
      const arch = window._actStatementArchive;
      const closedMonths = arch?.closedMonths;
      if (!Array.isArray(closedMonths) || closedMonths.length === 0) return false;
      const sm = typeof normalizeStatementMonth === 'function'
        ? normalizeStatementMonth(item.statement_month)
        : String(item.statement_month || '').trim();
      if (!sm || !closedMonths.includes(sm)) return false;
      if (item.discrepancy_dismissed === true) return true;
      const exportedAt = arch?.closedMonthExportedAt?.[sm];
      if (exportedAt && item.created_at) {
        const expMs = Date.parse(exportedAt);
        const createdMs = Date.parse(item.created_at);
        if (!isNaN(expMs) && !isNaN(createdMs) && createdMs > expMs) {
          return false;
        }
      }
      return true;
    }
    window.isStatementLineInClosedBatch = isStatementLineInClosedBatch;

    function findPreferredCardByLast4(last4, preferredEmpId = null, cardsList = null) {
      const clean4 = String(last4 || '').replace(/\D/g, '').slice(-4);
      if (clean4.length !== 4) return null;
      const pool = Array.isArray(cardsList)
        ? cardsList
        : (typeof state !== 'undefined' && Array.isArray(state.cards) ? state.cards : []);
      const matches = pool.filter(c => {
        if (!c) return false;
        const c4 = String(c.last_four || '').replace(/\D/g, '').slice(-4);
        return c4 === clean4;
      });
      if (matches.length === 0) return null;
      if (preferredEmpId) {
        const mine = matches.find(c => String(c.assigned_employee_id || '') === String(preferredEmpId));
        if (mine) return mine;
      }
      const assigned = matches.find(c => Boolean(c.assigned_employee_id));
      return assigned || matches[0];
    }
    window.findPreferredCardByLast4 = findPreferredCardByLast4;

    window.getUnloadedArchivedMonths = function getUnloadedArchivedMonths() {
      const arch = window._actStatementArchive;
      if (!arch || !Array.isArray(arch.archivedMonths)) return [];
      return arch.archivedMonths.filter(m => !arch.loadedMonths.has(m));
    };

    window.buildActiveStatementLinesFilter = function buildActiveStatementLinesFilter() {
      const unloaded = window.getUnloadedArchivedMonths().filter(m => /^\d{4}-\d{2}$/.test(m));
      if (unloaded.length === 0) return null;
      return (q) => q.or(`statement_month.is.null,statement_month.not.in.(${unloaded.join(',')})`);
    };

    window.loadArchivedStatementMonth = async function loadArchivedStatementMonth(monthKey) {
      const cleanMonth = String(monthKey || '').trim();
      if (!/^\d{4}-\d{2}$/.test(cleanMonth)) return false;
      const arch = window._actStatementArchive;
      if (arch.loadedMonths.has(cleanMonth)) return true;
      if (arch.loadingMonths.has(cleanMonth)) return false;
      if (!supabaseClient || !isOnline) {
        showSimpleToast('Offline — connect to load archived statement month.', true);
        return false;
      }

      arch.loadingMonths.add(cleanMonth);
      renderAll();

      try {
        const { data, error } = await fetchAllSupabaseRows('statement_lines', {
          filter: (q) => q.eq('statement_month', cleanMonth),
          orders: [{ column: 'post_date', ascending: false, nullsFirst: false }]
        });
        if (error) throw error;

        const fetched = (Array.isArray(data) ? data : []).map(row => ({
          ...row,
          amount: row.amount !== null && row.amount !== undefined ? Number(row.amount) : null,
          ocr_amount: row.ocr_amount !== null && row.ocr_amount !== undefined ? Number(row.ocr_amount) : null,
          equipment_number: row.equipment_number ? String(row.equipment_number).trim() : null,
          admin_review_status: row.admin_review_status || 'none',
          manual_entry_fields: Array.isArray(row.manual_entry_fields) ? row.manual_entry_fields : [],
          ocr_raw_snapshot: (row.ocr_raw_snapshot && typeof row.ocr_raw_snapshot === 'object' && !Array.isArray(row.ocr_raw_snapshot)) ? row.ocr_raw_snapshot : null,
          rejected_receipt_history: Array.isArray(row.rejected_receipt_history) ? row.rejected_receipt_history : [],
          employee_id: row.employee_id || row.uploaded_by_employee_id || null
        }));

        const byId = new Map((state.statementLines || []).map(l => [String(l.id), l]));
        fetched.forEach(row => byId.set(String(row.id), row));
        state.statementLines = Array.from(byId.values());

        if (typeof window.postLoadReceiptsCleanup === 'function') {
          window.postLoadReceiptsCleanup(state);
        }

        arch.loadedMonths.add(cleanMonth);
        await persistStateToIndexedDb();
        return true;
      } catch (err) {
        console.warn('[Archive] Failed to load month:', cleanMonth, err);
        showSimpleToast(`Failed to load ${cleanMonth}: ${err?.message || 'Network error'}`, true);
        return false;
      } finally {
        arch.loadingMonths.delete(cleanMonth);
        renderAll();
      }
    };

    window.loadAllArchivedStatementMonths = async function loadAllArchivedStatementMonths() {
      const remaining = window.getUnloadedArchivedMonths();
      for (const m of remaining) {
        await window.loadArchivedStatementMonth(m);
      }
      return true;
    };

    async function loadStateFromDB() {
      try {
        if (window._actLogoutCleanupPromise) {
          await window._actLogoutCleanupPromise;
        }
      } catch (_) {}
      let localState = getDefaultRosterState();
      try {
        const db = await openDatabase();
        localState = await new Promise(resolve => {
          let settled = false;
          const done = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(val);
          };
          const tx = db.transaction(STORE_NAME, 'readonly');
          const timer = setTimeout(() => {
            _coreDb = null;
            try { tx.abort(); } catch (_) {}
            done(getDefaultRosterState());
          }, CORE_IDB_TX_TIMEOUT_MS);
          const req = tx.objectStore(STORE_NAME).get('main');
          req.onsuccess = () => done(ensurePreloadedRoster(req.result));
          req.onerror = () => done(getDefaultRosterState());
          tx.onabort = () => done(getDefaultRosterState());
        });
      } catch (e) {}

      // Hydrate durable per-owner offline receipt queue from ACT_OfflineReceiptsQueue_v1
      // (survives manual Switch User, automatic 30-day session expiry, and multi-tab saves)
      try {
        const dedicatedQueue = await ACTReceiptsOfflineDB.loadAllItems();
        const mergedById = new Map();
        for (const item of dedicatedQueue) {
          if (item && item.id) mergedById.set(String(item.id), item);
        }
        let migratedLegacyCount = 0;
        if (Array.isArray(localState.offlineQueue)) {
          localState.offlineQueue.forEach((legacyItem, idx) => {
            if (!legacyItem) return;
            if (!legacyItem.id) {
              legacyItem.id = `OFF_MIG_${Date.now()}_${idx}`;
            }
            const key = String(legacyItem.id);
            const existing = mergedById.get(key);
            if (!existing) {
              if (!legacyItem._storedInReceiptsOfflineDb) {
                mergedById.set(key, legacyItem);
                migratedLegacyCount++;
              }
            } else if (!existing.receipt_image && legacyItem.receipt_image) {
              existing.receipt_image = legacyItem.receipt_image;
              migratedLegacyCount++;
            }
          });
        }
        localState.offlineQueue = Array.from(mergedById.values());
        if (migratedLegacyCount > 0) {
          ACTReceiptsOfflineDB.syncActiveOwnerQueue(localState.offlineQueue, activeCrewEmployeeId || null).catch(() => {});
        }
      } catch (_) {}

      const activeToken = typeof window.getActSessionToken === 'function'
        ? window.getActSessionToken()
        : activeSessionToken;

      if (activeToken && initSupabaseClient() && isOnline) {
        try {
          const [empRes, cardRes, jobRes, ccRes, closeoutRes, syncRes] = await Promise.all([
            fetchAllSupabaseRows('employees', {
              select: window.SAFE_EMPLOYEE_COLUMNS,
              orders: [{ column: 'full_name', ascending: true }]
            }),
            fetchAllSupabaseRows('cards', {
              orders: [{ column: 'id', ascending: true }]
            }),
            fetchAllSupabaseRows('jobs', {
              orders: [{ column: 'name', ascending: true }]
            }),
            fetchAllSupabaseRows('cost_codes', {
              orders: [{ column: 'sage_cost_code', ascending: true, nullsFirst: false }, { column: 'name', ascending: true }]
            }),
            supabaseClient
              .from('receipt_month_closeouts')
              .select('statement_month, exported_at')
              .order('statement_month', { ascending: false }),
            supabaseClient.from('sync_status').select('id, last_run_at, ok, message').eq('id', 'sage').maybeSingle()
          ]);

          if (activeToken !== (typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : activeSessionToken)) {
            return ensurePreloadedRoster(getDefaultRosterState());
          }

          const closedMonthExportedAt = {};
          const closedMonths = (!closeoutRes.error && Array.isArray(closeoutRes.data))
            ? Array.from(new Set(
                closeoutRes.data
                  .map(r => {
                    const sm = String(r.statement_month || '').trim();
                    if (/^\d{4}-\d{2}$/.test(sm) && r.exported_at) {
                      closedMonthExportedAt[sm] = r.exported_at;
                    }
                    return sm;
                  })
                  .filter(m => /^\d{4}-\d{2}$/.test(m))
              )).sort((a, b) => b.localeCompare(a))
            : [];

          window._actStatementArchive.closedMonths = closedMonths;
          window._actStatementArchive.closedMonthExportedAt = closedMonthExportedAt;
          window._actStatementArchive.archivedMonths = closedMonths.slice(KEEP_RECENT_CLOSED_MONTHS);

          const stmtFilter = window.buildActiveStatementLinesFilter();
          const stmtRes = await fetchAllSupabaseRows('statement_lines', {
            filter: stmtFilter,
            orders: [{ column: 'post_date', ascending: false, nullsFirst: false }]
          });

          if (activeToken !== (typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : activeSessionToken)) {
            return ensurePreloadedRoster(getDefaultRosterState());
          }

          let masterPulled = false;
          if (!empRes.error && Array.isArray(empRes.data)) {
            localState.employees = empRes.data.map(stripSensitiveEmployeeFields);
            masterPulled = true;
          }
          if (!cardRes.error && Array.isArray(cardRes.data)) {
            localState.cards = cardRes.data;
            masterPulled = true;
          }
          if (!jobRes.error && Array.isArray(jobRes.data)) {
            localState.allJobs = jobRes.data.map(normalizeJobRecord);
            rebuildActiveLaborJobsList(localState);
            masterPulled = true;
          }
          if (!ccRes.error && Array.isArray(ccRes.data)) {
            localState.costCodes = ccRes.data.map(normalizeCostCodeRecord);
            masterPulled = true;
          }
          if (!stmtRes.error && Array.isArray(stmtRes.data)) {
            localState.statementLines = stmtRes.data.map(row => ({
              ...row,
              amount: row.amount !== null && row.amount !== undefined ? Number(row.amount) : null,
              ocr_amount: row.ocr_amount !== null && row.ocr_amount !== undefined ? Number(row.ocr_amount) : null,
              equipment_number: row.equipment_number ? String(row.equipment_number).trim() : null,
              admin_review_status: row.admin_review_status || 'none',
              manual_entry_fields: Array.isArray(row.manual_entry_fields) ? row.manual_entry_fields : [],
              ocr_raw_snapshot: (row.ocr_raw_snapshot && typeof row.ocr_raw_snapshot === 'object' && !Array.isArray(row.ocr_raw_snapshot)) ? row.ocr_raw_snapshot : null,
              rejected_receipt_history: Array.isArray(row.rejected_receipt_history) ? row.rejected_receipt_history : [],
              employee_id: row.employee_id || row.uploaded_by_employee_id || null
            }));
            const recentImgs = localState.statementLines
              .map(r => r.receipt_image)
              .filter(u => typeof u === 'string' && u.includes('/storage/v1/object/'))
              .slice(0, 50);
            if (recentImgs.length && typeof window.actPreSignPrivateStorageUrls === 'function') {
              window.actPreSignPrivateStorageUrls(recentImgs, 7200).catch(() => {});
            }
          }
          if (!syncRes.error && syncRes.data) {
            localState.sageSyncStatus = syncRes.data;
          }
          if (masterPulled && typeof window._markActMasterDataFresh === 'function') {
            window._markActMasterDataFresh();
          }
        } catch (err) {
          console.warn('Supabase pull fallback to IndexedDB:', err);
        }
      }

      const finalized = ensurePreloadedRoster(localState);
      if (typeof window.postLoadReceiptsCleanup === 'function') {
        window.postLoadReceiptsCleanup(finalized);
      }
      return finalized;
    }

    async function pullFromSupabase(showToast = false) {
      if (!initSupabaseClient()) {
        if (showToast) showSimpleToast('Database Not Configured', true);
        return false;
      }
      if (!showToast && typeof window.isReceiptUploadOrInspectionActive === 'function' && window.isReceiptUploadOrInspectionActive()) {
        return false;
      }
      const pullEpoch = Number(window._actAuthEpoch) || 0;
      const pullToken = typeof window.getActSessionToken === 'function'
        ? window.getActSessionToken()
        : activeSessionToken;
      const nextState = await loadStateFromDB();
      if (!showToast && typeof window.isReceiptUploadOrInspectionActive === 'function' && window.isReceiptUploadOrInspectionActive()) {
        return false;
      }
      const curToken = typeof window.getActSessionToken === 'function'
        ? window.getActSessionToken()
        : activeSessionToken;
      if ((Number(window._actAuthEpoch) || 0) !== pullEpoch || curToken !== pullToken) {
        return false;
      }
      state = nextState;
      await persistStateToIndexedDb();
      if ((Number(window._actAuthEpoch) || 0) !== pullEpoch || (typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : activeSessionToken) !== pullToken) {
        return false;
      }
      renderAll();
      if (showToast) showSimpleToast('Data Synced', false);
      return true;
    }

    async function saveState(opts = {}) {
      if (!Array.isArray(state.allJobs)) state.allJobs = [];
      (state.jobs || []).forEach(j => {
        const existing = state.allJobs.find(aj => aj.id === j.id);
        if (!existing) {
          state.allJobs.push(normalizeJobRecord(j));
        } else {
          if (j.pm_name !== undefined) existing.pm_name = j.pm_name;
          if (j.project_manager !== undefined) existing.project_manager = j.project_manager;
          if (j.pm_email !== undefined) existing.pm_email = j.pm_email;
          if (j.pm_employee_id !== undefined) existing.pm_employee_id = j.pm_employee_id;
        }
      });
      rebuildActiveLaborJobsList(state);
      updateTopBarIndicators();
      await persistStateToIndexedDb();

      if (!supabaseClient || !isOnline) {
        return opts && opts.requireCloudCards
          ? { ok: false, error: 'Internet connection required to sync credit card assignments.' }
          : { ok: true };
      }

      try {
        if (state.cards.length && currentRole === 'admin') {
          const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
          if (!token) {
            return opts && opts.requireCloudCards
              ? { ok: false, error: 'Session expired. Please sign in again.' }
              : { ok: false, error: 'Missing session token' };
          }
          const payload = state.cards.map(c => ({
            id: c.id,
            last_four: c.last_four,
            assigned_employee_id: c.assigned_employee_id
          }));
          for (let i = 0; i < payload.length; i += 100) {
            const { data: rpcRes, error: rpcErr } = await supabaseClient.rpc('act_upsert_cards', {
              p_session_token: token,
              p_cards: payload.slice(i, i + 100)
            });
            if (rpcErr || (rpcRes && rpcRes.ok === false)) {
              const errMsg = rpcRes?.error || rpcErr?.message || 'Could not sync card changes to Supabase.';
              console.warn('Supabase cards sync warning:', rpcErr || rpcRes?.error);
              return { ok: false, error: errMsg };
            }
          }
        }
        return { ok: true };
      } catch (err) {
        console.warn('Supabase cards background sync warning:', err);
        return { ok: false, error: err?.message || 'Network error syncing cards.' };
      }
    }

    // =========================================================================
    // SHARED CSV, DATE, CURRENCY & JOB / COST CODE HELPERS
    // =========================================================================
    function splitCsvRow(line, delimiter = ',') {
      const result = [];
      let current = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') { current += '"'; i++; }
          else { inQuotes = !inQuotes; }
        } else if (ch === delimiter && !inQuotes) {
          result.push(current.trim());
          current = '';
        } else {
          current += ch;
        }
      }
      result.push(current.trim());
      return result.map(c => c.replace(/^["']|["']$/g, '').trim());
    }

    function parseCsvRecords(rawText, delimiter = ',') {
      const text = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const rows = [];
      let row = [];
      let field = '';
      let inQuotes = false;

      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuotes) {
          if (ch === '"') {
            if (text[i + 1] === '"') {
              field += '"';
              i++;
            } else {
              inQuotes = false;
            }
          } else {
            field += ch;
          }
        } else if (ch === '"' && field.trim() === '') {
          inQuotes = true;
        } else if (ch === delimiter) {
          row.push(field.replace(/[\r\n]+/g, ' ').trim());
          field = '';
        } else if (ch === '\n') {
          row.push(field.replace(/[\r\n]+/g, ' ').trim());
          if (row.some(cell => cell.length > 0)) {
            rows.push(row.map(c => c.replace(/^["']|["']$/g, '').trim()));
          }
          row = [];
          field = '';
        } else {
          field += ch;
        }
      }
      row.push(field.replace(/[\r\n]+/g, ' ').trim());
      if (row.some(cell => cell.length > 0)) {
        rows.push(row.map(c => c.replace(/^["']|["']$/g, '').trim()));
      }
      return rows;
    }
    window.parseCsvRecords = parseCsvRecords;

    function isValidCalendarYmd(y, m, d) {
      const yr = Number(y), mo = Number(m), dy = Number(d);
      if (!Number.isInteger(yr) || !Number.isInteger(mo) || !Number.isInteger(dy)) return false;
      if (yr < 1970 || yr > 2100 || mo < 1 || mo > 12 || dy < 1 || dy > 31) return false;
      const dt = new Date(Date.UTC(yr, mo - 1, dy));
      return dt.getUTCFullYear() === yr && (dt.getUTCMonth() + 1) === mo && dt.getUTCDate() === dy;
    }

    function normalizeOcrDate(rawDate) {
      if (!rawDate || typeof rawDate !== 'string') return null;
      const t = rawDate.trim();
      let y, mo, dy;
      let m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
      if (m) {
        [, y, mo, dy] = m;
      } else if ((m = t.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/))) {
        [, y, mo, dy] = m;
      } else if ((m = t.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/))) {
        const yr = m[3].length === 2 ? (parseInt(m[3], 10) > 50 ? '19' : '20') + m[3] : m[3];
        y = yr;
        mo = m[1];
        dy = m[2];
      } else {
        return null;
      }
      if (!isValidCalendarYmd(y, mo, dy)) return null;
      return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`;
    }

    function formatCurrencyKpi(num) {
      const val = Number(num || 0);
      const sign = val < 0 ? '-' : '';
      return sign + '$' + Math.abs(val).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function formatSyncTimestamp(isoStr) {
      if (!isoStr) return 'Not synced yet';
      const d = new Date(isoStr);
      if (isNaN(d.getTime())) return 'Unknown';
      return d.toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit'
      });
    }

    function sortEmployeesAlphabetically(empList) {
      return [...(empList || [])].sort((a, b) =>
        String(a?.full_name || '').trim().localeCompare(
          String(b?.full_name || '').trim(),
          undefined,
          { sensitivity: 'base' }
        )
      );
    }

    function employeeHasAssignedCard(empId) {
      if (!empId || !Array.isArray(state.cards)) return false;
      return state.cards.some(c => c && c.assigned_employee_id === empId && String(c.last_four || '').trim().length > 0);
    }

    window.findJobAnywhere = function findJobAnywhere(jobIdOrName) {
      if (!jobIdOrName) return null;
      if (window.isCustomEntryId(jobIdOrName)) {
        const name = window.getCustomEntryText(jobIdOrName);
        if (!name) return null;
        return {
          id: jobIdOrName,
          name,
          sage_job_number: null,
          active: true,
          receipts_only: false,
          isCustom: true,
          is_prevailing_wage: false
        };
      }
      const targetStr = String(jobIdOrName).trim().toLowerCase();
      const pool = (Array.isArray(state.allJobs) && state.allJobs.length) ? state.allJobs : (state.jobs || []);
      return pool.find(j =>
        String(j.id || '').trim().toLowerCase() === targetStr ||
        String(j.name || '').trim().toLowerCase() === targetStr ||
        (j.sage_job_number && String(j.sage_job_number).trim().toLowerCase() === targetStr)
      ) || null;
    };

    window.findCostCodeAnywhere = function findCostCodeAnywhere(ccId) {
      if (!ccId) return null;
      if (window.isCustomEntryId(ccId)) {
        const name = window.getCustomEntryText(ccId);
        if (!name) return null;
        return {
          id: ccId,
          name,
          sage_cost_code: null,
          isCustom: true
        };
      }
      return (state.costCodes || []).find(c => c.id === ccId) || null;
    };

    window.formatCostCodeLabel = function formatCostCodeLabel(cc) {
      if (!cc) return '';
      const code = String(cc.sage_cost_code || '').trim();
      const name = String(cc.name || '').trim();
      if (!code) return name;
      if (!name) return code;
      if (name.toLowerCase().startsWith(code.toLowerCase())) return name;
      return `${code} — ${name}`;
    };

    window.sortCostCodesNumeric = function sortCostCodesNumeric(list) {
      return [...(list || [])].sort((a, b) => {
        const ca = String(a?.sage_cost_code || a?.name || '').trim();
        const cb = String(b?.sage_cost_code || b?.name || '').trim();
        const cmp = ca.localeCompare(cb, undefined, { numeric: true, sensitivity: 'base' });
        if (cmp !== 0) return cmp;
        return String(a?.name || '').trim().localeCompare(
          String(b?.name || '').trim(),
          undefined,
          { numeric: true, sensitivity: 'base' }
        );
      });
    };

    // Active jobs available on Receipts (includes Office & Shop GL accounts)
    window.getReceiptJobs = function getReceiptJobs() {
      const pool = (Array.isArray(state.allJobs) && state.allJobs.length) ? state.allJobs : (state.jobs || []);
      return pool.filter(j => j && j.active !== false);
    };

    window.buildReceiptJobOptionsHtml = function buildReceiptJobOptionsHtml(selectedJobId = '', options = {}) {
      const includeNotListed = options.includeNotListed !== false;
      const isNotListedSelected = Boolean(options.isNotListedSelected || selectedJobId === window.NOT_LISTED_JOB_ID);
      const emptyLabel = options.emptyLabel || '-- Select Job Name --';
      const extraJob = options.extraJob || null;

      const pool = [...window.getReceiptJobs()];
      if (extraJob && !extraJob.isCustom && !pool.some(j => j.id === extraJob.id)) {
        pool.push(extraJob);
      }

      const sortAlpha = (arr) => [...arr].sort((a, b) =>
        String(a?.name || '').trim().localeCompare(String(b?.name || '').trim(), undefined, { numeric: true, sensitivity: 'base' })
      );

      const glJobs = sortAlpha(pool.filter(j => j.receipts_only === true));
      const projectJobs = sortAlpha(pool.filter(j => !j.receipts_only));

      const renderOpt = (j) => {
        const sel = (!isNotListedSelected && selectedJobId === j.id) ? 'selected' : '';
        const suffix = j.active === false ? ' (Inactive)' : '';
        return `<option value="${escCoreHtml(j.id)}" ${sel}>${escCoreHtml(j.name)}${suffix}</option>`;
      };

      let html = `<option value="">${escCoreHtml(emptyLabel)}</option>`;
      if (glJobs.length > 0) {
        html += `<optgroup label="Office / Shop (GL Accounts)">${glJobs.map(renderOpt).join('')}</optgroup>`;
      }
      if (projectJobs.length > 0) {
        html += `<optgroup label="Projects">${projectJobs.map(renderOpt).join('')}</optgroup>`;
      }
      if (includeNotListed) {
        html += `<option value="${window.NOT_LISTED_JOB_ID}" ${isNotListedSelected ? 'selected' : ''}>Not Listed</option>`;
      }
      return html;
    };

    window.getStandardCostCodes = function getStandardCostCodes(category = 'project') {
      const targetCat = category === 'office_shop' ? 'office_shop' : 'project';
      const activeCodes = (state.costCodes || []).filter(c =>
        c && c.active !== false && (c.category || 'project') === targetCat
      );
      return window.sortCostCodesNumeric(activeCodes);
    };

    // Resolves cost codes for a job:
    // - If job has explicit `allowed_cost_code_ids`, restrict to those active codes.
    // - Otherwise, Office/Shop GL jobs use active `office_shop` codes; regular projects use active `project` codes.
    window.getCostCodesForJob = function getCostCodesForJob(jobIdOrName) {
      if (jobIdOrName === 'ALL' || jobIdOrName === window.NOT_LISTED_JOB_ID || window.isCustomEntryId(jobIdOrName)) {
        return [];
      }
      if (!jobIdOrName) return [];
      const job = findJobAnywhere(jobIdOrName);
      if (!job || job.isCustom) return [];

      if (Array.isArray(job.allowed_cost_code_ids) && job.allowed_cost_code_ids.length > 0) {
        const allowedSet = new Set(job.allowed_cost_code_ids.map(String));
        const assigned = (state.costCodes || []).filter(c =>
          c && c.active !== false && allowedSet.has(String(c.id))
        );
        return window.sortCostCodesNumeric(assigned);
      }

      return window.getStandardCostCodes(job.receipts_only ? 'office_shop' : 'project');
    };

    // Separates cost codes into Common (top) and Less Common (below), each sorted numerically
    window.buildGroupedCostCodeOptionsHtml = function buildGroupedCostCodeOptionsHtml(
      codesList,
      selectedVal = '',
      options = {}
    ) {
      const emptyLabel = options.emptyLabel || `-- Select Cost Code (${(codesList || []).length} available) --`;
      const useLabelAsValue = Boolean(options.useLabelAsValue);
      const includeHistoricalInactive = options.includeHistoricalInactive !== false;

      const list = Array.isArray(codesList) ? codesList : [];
      const common = window.sortCostCodesNumeric(list.filter(c => c.is_common === true));
      const lessCommon = window.sortCostCodesNumeric(list.filter(c => !c.is_common));

      const optHtml = (c, suffix = '') => {
        const lbl = window.formatCostCodeLabel(c);
        const val = useLabelAsValue ? lbl : c.id;
        const isSel = selectedVal && String(selectedVal) === String(val);
        return `<option value="${escCoreHtml(val)}" ${isSel ? 'selected' : ''}>${escCoreHtml(lbl)}${suffix}</option>`;
      };

      let html = `<option value="">${escCoreHtml(emptyLabel)}</option>`;

      if (common.length > 0 && lessCommon.length > 0) {
        html += `<optgroup label="Common Cost Codes">${common.map(c => optHtml(c)).join('')}</optgroup>`;
        html += `<optgroup label="Less Common Cost Codes">${lessCommon.map(c => optHtml(c)).join('')}</optgroup>`;
      } else {
        const flat = window.sortCostCodesNumeric(list);
        html += flat.map(c => optHtml(c)).join('');
      }

      // Preserve a historical inactive/unassigned cost code when inspecting an older receipt
      if (includeHistoricalInactive && selectedVal && !useLabelAsValue && !window.isCustomEntryId(selectedVal)) {
        const alreadyPresent = list.some(c => String(c.id) === String(selectedVal));
        if (!alreadyPresent) {
          const histCc = window.findCostCodeAnywhere(selectedVal);
          if (histCc && !histCc.isCustom) {
            const suffix = histCc.active === false ? ' (Inactive)' : ' (Not Assigned to Job)';
            html += `<optgroup label="Current Assignment">${optHtml(histCc, suffix)}</optgroup>`;
          }
        }
      }

      return html;
    };

    window.costCodeRequiresSubInput = function costCodeRequiresSubInput(ccId) {
      if (!ccId || window.isCustomEntryId(ccId)) return false;
      const cc = window.findCostCodeAnywhere(ccId);
      return Boolean(cc && cc.requires_sub_input === true);
    };

    window.getCostCodeSubInputPlaceholder = function getCostCodeSubInputPlaceholder(ccId) {
      const cc = window.findCostCodeAnywhere(ccId);
      return (cc && cc.sub_input_placeholder) ? cc.sub_input_placeholder : 'Equipment Number';
    };

    // =========================================================================
    // SIDE MENU ACCESS CONTROL & ADMIN DROPDOWNS
    // =========================================================================
    function updateAdminCloudToolsDropdownUi() {
      const toggleBtn = document.getElementById('adminCloudToolsToggleBtn');
      const submenu = document.getElementById('adminCloudToolsSubmenu');
      const chevron = document.getElementById('adminCloudToolsChevron');
      if (!toggleBtn || !submenu) return;

      submenu.classList.toggle('hidden', !adminCloudToolsMenuOpen);
      toggleBtn.setAttribute('aria-expanded', adminCloudToolsMenuOpen ? 'true' : 'false');
      if (chevron) {
        chevron.style.transform = adminCloudToolsMenuOpen ? 'rotate(180deg)' : 'rotate(0deg)';
      }

      const adminVisible = !document.getElementById('viewAdmin')?.classList.contains('hidden');
      const isCloudPageVisible = CLOUD_TOOLS_ADMIN_PAGES.some(k => {
        const el = document.getElementById(`adminPage_${k}`);
        return Boolean(el && !el.classList.contains('hidden'));
      });
      const isCloudPageActive = currentRole === 'admin' && adminVisible && isCloudPageVisible;

      toggleBtn.className = isCloudPageActive
        ? 'w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-xs font-bold text-left bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 transition'
        : 'w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-xs font-semibold text-left text-slate-300 hover:bg-slate-800 hover:text-white transition';
    }

    function updateAdminCcReceiptsDropdownUi() {
      const toggleBtn = document.getElementById('adminCcReceiptsToggleBtn');
      const submenu = document.getElementById('adminCcReceiptsSubmenu');
      const chevron = document.getElementById('adminCcReceiptsChevron');
      if (toggleBtn && submenu) {
        submenu.classList.toggle('hidden', !adminCcReceiptsMenuOpen);
        toggleBtn.setAttribute('aria-expanded', adminCcReceiptsMenuOpen ? 'true' : 'false');
        if (chevron) {
          chevron.style.transform = adminCcReceiptsMenuOpen ? 'rotate(180deg)' : 'rotate(0deg)';
        }

        const adminVisible = !document.getElementById('viewAdmin')?.classList.contains('hidden');
        const isCcPageVisible = CC_RECEIPTS_ADMIN_PAGES.some(k => {
          const el = document.getElementById(`adminPage_${k}`);
          return Boolean(el && !el.classList.contains('hidden'));
        });
        const isCcPageActive = currentRole === 'admin' && adminVisible && isCcPageVisible;

        toggleBtn.className = isCcPageActive
          ? 'w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-xs font-bold text-left bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 transition'
          : 'w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-xs font-semibold text-left text-slate-300 hover:bg-slate-800 hover:text-white transition';
      }

      updateAdminCloudToolsDropdownUi();
    }

    window.toggleAdminCcReceiptsMenu = function toggleAdminCcReceiptsMenu(forceState) {
      adminCcReceiptsMenuOpen = typeof forceState === 'boolean' ? forceState : !adminCcReceiptsMenuOpen;
      updateAdminCcReceiptsDropdownUi();
    };

    window.toggleAdminCloudToolsMenu = function toggleAdminCloudToolsMenu(forceState) {
      adminCloudToolsMenuOpen = typeof forceState === 'boolean' ? forceState : !adminCloudToolsMenuOpen;
      updateAdminCloudToolsDropdownUi();
    };

    function syncSideMenuLabels() {
      const drawer = document.getElementById('sideMenuDrawer');
      if (!drawer) return;
      const walker = document.createTreeWalker(drawer, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (node.nodeValue && /receipt\s+alerts/i.test(node.nodeValue)) {
          node.nodeValue = node.nodeValue.replace(/receipt\s+alerts/gi, 'Notifications');
        }
      }
    }

    function openTimeCardsLandingPage(targetTab = 'timecards') {
      const isAdmin = typeof getActiveUserEffectiveRole === 'function'
        ? getActiveUserEffectiveRole() === 'admin'
        : (typeof currentRole !== 'undefined' && currentRole === 'admin');
      const hasCustomLanding = Boolean(window.ACTNavPrefs?.hasCustomLanding?.());

      if (window.ACT_TIME_CARDS_ADMIN_ONLY !== false && !isAdmin) {
        window._actPendingTimecardsTab = null;
        if (!hasCustomLanding && typeof window.selectMenuFeature === 'function') {
          window.selectMenuFeature('blueprints');
        }
        return;
      }

      if (hasCustomLanding) return;

      ['viewCrew', 'viewAdmin', 'viewPmPortal', 'viewBlueprints'].forEach(id => {
        document.getElementById(id)?.classList.add('hidden');
      });
      window.ACTBlueprints?.close?.();

      if (window.ACTTimekeeping && typeof window.ACTTimekeeping.open === 'function') {
        window.ACTTimekeeping.open(targetTab);
        closeSideMenu();
        return;
      }

      window._actPendingTimecardsTab = targetTab;
      if (typeof window.selectMenuFeature === 'function') {
        window.selectMenuFeature('timecards', targetTab);
      }
    }

    function installReceiptsAccessGuard() {
      if (typeof window.selectMenuFeature !== 'function' || window.selectMenuFeature._actCardGuardWrapped) return;
      const origSelect = window.selectMenuFeature;
      const wrapped = function (featureKey) {
        if (featureKey === 'receipts' && currentRole !== 'admin' && !employeeHasAssignedCard(activeCrewEmployeeId)) {
          openTimeCardsLandingPage('timecards');
          return;
        }
        return origSelect.apply(this, arguments);
      };
      wrapped._actCardGuardWrapped = true;
      window.selectMenuFeature = wrapped;
    }

    // =========================================================================
    // AUTHENTICATION (USERNAME + PASSWORD) & CHANGE PASSWORD
    // =========================================================================
    function setLoginFormError(msg) {
      const errEl = document.getElementById('loginErrorMsg');
      if (!errEl) return;
      if (!msg) {
        errEl.classList.add('hidden');
        errEl.textContent = '';
      } else {
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
      }
    }

    function toggleLoginPasswordVisibility() {
      const inp = document.getElementById('loginPasswordInput');
      const btn = document.getElementById('btnToggleLoginPwdVis');
      if (!inp || !btn) return;
      inp.type = inp.type === 'password' ? 'text' : 'password';
      btn.textContent = inp.type === 'password' ? 'Show' : 'Hide';
    }

    window.completeAuthenticatedLogin = async function completeAuthenticatedLogin(empRecord, sessionToken, options = {}) {
      if (!empRecord || !empRecord.id) return false;
      const loginEpoch = window.bumpActAuthEpoch();
      installReceiptsAccessGuard();

      try {
        if (window._actLogoutCleanupPromise) {
          await window._actLogoutCleanupPromise;
          if (window._actAuthEpoch !== loginEpoch) return false;
        }
      } catch (_) {}

      const cleanEmp = stripSensitiveEmployeeFields({ ...empRecord });
      cleanEmp.role = resolveCoreEmployeeRole(cleanEmp);

      const idx = state.employees.findIndex(e => e.id === cleanEmp.id);
      if (idx >= 0) {
        state.employees[idx] = { ...state.employees[idx], ...cleanEmp };
      } else {
        state.employees.push(cleanEmp);
      }

      window.setActSessionToken(sessionToken);
      activeCrewEmployeeId = cleanEmp.id;

      if (!options.offlineFallback && isOnline && initSupabaseClient()) {
        try {
          const loadedState = await loadStateFromDB();
          if (window._actAuthEpoch !== loginEpoch) return false;
          state = loadedState;
          await persistStateToIndexedDb();
          if (window._actAuthEpoch !== loginEpoch) return false;
          const postIdx = state.employees.findIndex(e => e.id === cleanEmp.id);
          if (postIdx >= 0) {
            state.employees[postIdx] = { ...state.employees[postIdx], ...cleanEmp };
          } else {
            state.employees.push(cleanEmp);
          }
          if (typeof window.flushOfflineReceiptsQueue === 'function') {
            window.flushOfflineReceiptsQueue(false).catch(() => {});
          }
          renderAll();
        } catch (syncErr) {
          console.warn('Authenticated sync warning:', syncErr);
        }
      }

      if (window._actAuthEpoch !== loginEpoch) return false;

      const effRole = resolveCoreEmployeeRole(cleanEmp);
      const hasCard = employeeHasAssignedCard(cleanEmp.id);
      const roleEl = document.getElementById('drawerUserRole');
      const loginScreen = document.getElementById('loginScreen');
      const pwdInp = document.getElementById('loginPasswordInput');

      setLoginFormError('');
      if (pwdInp) pwdInp.value = '';
      if (loginScreen) loginScreen.classList.add('hidden');

      if (!options.isRestore) {
        window.ACTSession?.markManualLogin?.();
        if (options.shouldKeep) {
          window.ACTSession?.save?.(sessionToken, cleanEmp);
        } else {
          window.ACTSession?.clear?.();
        }
      }

      if (effRole === 'admin') {
        currentRole = 'admin';
        document.getElementById('topBarUserName').textContent = `Admin: ${cleanEmp.full_name}`;
        document.getElementById('drawerUserName').textContent = cleanEmp.full_name;
        if (roleEl) {
          roleEl.textContent = 'Administrator';
          roleEl.className = 'text-[11px] font-semibold text-emerald-400';
        }
      } else if (effRole === 'pm') {
        currentRole = 'pm';
        document.getElementById('topBarUserName').textContent = `PM: ${cleanEmp.full_name}`;
        document.getElementById('drawerUserName').textContent = cleanEmp.full_name;
        if (roleEl) {
          roleEl.textContent = 'Project Manager';
          roleEl.className = 'text-[11px] font-semibold text-indigo-400';
        }
      } else if (effRole === 'supervisor') {
        currentRole = 'supervisor';
        document.getElementById('topBarUserName').textContent = `Supervisor: ${cleanEmp.full_name}`;
        document.getElementById('drawerUserName').textContent = cleanEmp.full_name;
        if (roleEl) {
          roleEl.textContent = 'Supervisor';
          roleEl.className = 'text-[11px] font-semibold text-amber-400';
        }
      } else {
        currentRole = 'crew';
        document.getElementById('topBarUserName').textContent = cleanEmp.full_name || 'Crew Member';
        document.getElementById('drawerUserName').textContent = cleanEmp.full_name || 'Crew Member';
        if (roleEl) {
          roleEl.textContent = 'Crew Member';
          roleEl.className = 'text-[11px] font-semibold text-slate-400';
        }
      }

      updateTopBarIndicators();

      const openedCustomLanding = Boolean(window.ACTNavPrefs?.openLandingPage?.());
      if (!openedCustomLanding) {
        if (effRole === 'admin') {
          openAdminPage('reconcile');
        } else if (effRole === 'pm') {
          selectMenuFeature('pm_portal');
        } else if (hasCard && effRole !== 'crew') {
          document.getElementById('topBarPageTitle').textContent = 'Receipts';
          selectMenuFeature('receipts');
        } else {
          selectMenuFeature('blueprints');
        }
      }

      if (cleanEmp.must_change_password === true && !options.offlineFallback) {
        setTimeout(() => openChangePasswordModal(true), 250);
      } else {
        setTimeout(() => {
          window.ACTMissingReceiptAlert?.checkOnOpen?.('login');
        }, 200);
      }

      try {
        window.dispatchEvent(new CustomEvent('act:login', {
          detail: { employeeId: cleanEmp.id, role: effRole, isRestore: Boolean(options.isRestore) }
        }));
      } catch (_) {}

      return true;
    };

    async function handleLoginSubmit(event) {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      if (loginInFlight) return;

      const userInp = document.getElementById('loginUsernameInput');
      const pwdInp = document.getElementById('loginPasswordInput');
      const submitBtn = document.getElementById('loginSubmitBtn');
      const keepBox = document.getElementById('loginKeepSignedIn');

      const username = (userInp?.value || '').trim();
      const password = pwdInp?.value || '';
      const shouldKeep = keepBox ? Boolean(keepBox.checked) : true;

      if (!username || !password) {
        setLoginFormError('Enter your username and password.');
        return;
      }

      if (!initSupabaseClient() || !isOnline) {
        setLoginFormError('Internet connection required to sign in.');
        return;
      }

      loginInFlight = true;
      setLoginFormError('');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Signing In...';
      }

      try {
        const { data, error } = await supabaseClient.rpc('act_login', {
          p_username: username,
          p_password: password
        });

        if (error) {
          setLoginFormError(error.message || 'Sign-in failed. Please try again.');
          return;
        }
        if (!data || data.ok !== true || !data.employee || !data.session_token) {
          setLoginFormError(data?.error || 'Invalid username or password.');
          return;
        }

        if (userInp) userInp.value = '';
        await window.completeAuthenticatedLogin(data.employee, data.session_token, {
          shouldKeep,
          isRestore: false
        });
      } catch (err) {
        setLoginFormError(err?.message || 'Unable to reach server. Check your connection.');
      } finally {
        loginInFlight = false;
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Sign In';
        }
      }
    }

    window.actApplyLiveSessionEmployee = function actApplyLiveSessionEmployee(liveEmp) {
      if (!liveEmp || !liveEmp.id) return false;
      const cleanEmp = stripSensitiveEmployeeFields(liveEmp);
      if (activeCrewEmployeeId && String(activeCrewEmployeeId) !== String(cleanEmp.id)) return false;

      const idx = state.employees.findIndex(e => String(e.id) === String(cleanEmp.id));
      if (idx >= 0) {
        state.employees[idx] = { ...state.employees[idx], ...cleanEmp };
      } else {
        state.employees.push(cleanEmp);
      }

      const prevRole = currentRole;
      const nextRole = resolveCoreEmployeeRole(cleanEmp);
      currentRole = nextRole;

      const topUserEl = document.getElementById('topBarUserName');
      const drawerNameEl = document.getElementById('drawerUserName');
      const roleEl = document.getElementById('drawerUserRole');
      if (nextRole === 'admin') {
        if (topUserEl) topUserEl.textContent = `Admin: ${cleanEmp.full_name}`;
        if (drawerNameEl) drawerNameEl.textContent = cleanEmp.full_name;
        if (roleEl) {
          roleEl.textContent = 'Administrator';
          roleEl.className = 'text-[11px] font-semibold text-emerald-400';
        }
      } else if (nextRole === 'pm') {
        if (topUserEl) topUserEl.textContent = `PM: ${cleanEmp.full_name}`;
        if (drawerNameEl) drawerNameEl.textContent = cleanEmp.full_name;
        if (roleEl) {
          roleEl.textContent = 'Project Manager';
          roleEl.className = 'text-[11px] font-semibold text-indigo-400';
        }
      } else if (nextRole === 'supervisor') {
        if (topUserEl) topUserEl.textContent = `Supervisor: ${cleanEmp.full_name}`;
        if (drawerNameEl) drawerNameEl.textContent = cleanEmp.full_name;
        if (roleEl) {
          roleEl.textContent = 'Supervisor';
          roleEl.className = 'text-[11px] font-semibold text-amber-400';
        }
      } else {
        if (topUserEl) topUserEl.textContent = cleanEmp.full_name || 'Crew Member';
        if (drawerNameEl) drawerNameEl.textContent = cleanEmp.full_name || 'Crew Member';
        if (roleEl) {
          roleEl.textContent = 'Crew Member';
          roleEl.className = 'text-[11px] font-semibold text-slate-400';
        }
      }

      updateTopBarIndicators();

      const adminVisible = !document.getElementById('viewAdmin')?.classList.contains('hidden');
      if (nextRole !== 'admin' && adminVisible) {
        if (typeof selectMenuFeature === 'function') {
          selectMenuFeature(nextRole === 'pm' ? 'pm_portal' : 'timecards');
        } else {
          document.getElementById('viewAdmin')?.classList.add('hidden');
        }
        if (prevRole === 'admin') {
          showSimpleToast('Your access level changed. Switched out of Admin view.', true);
        }
      }
      return true;
    };

    function logoutUser(opts = {}) {
      const logoutEpoch = window.bumpActAuthEpoch();
      const token = window.getActSessionToken();
      window.setActSessionToken(null);
      window.ACTSession?.markManualLogout?.(opts);

      if (pendingSingleLineSaveTimer) {
        clearTimeout(pendingSingleLineSaveTimer);
        pendingSingleLineSaveTimer = null;
      }
      pendingSingleLineItems.clear();

      const preLogoutPush = window._actPreLogoutPushPromise;
      window._actPreLogoutPushPromise = null;
      if (token && supabaseClient && isOnline) {
        (async () => {
          try {
            if (preLogoutPush) {
              await Promise.race([
                Promise.resolve(preLogoutPush).catch(() => {}),
                new Promise((resolve) => setTimeout(resolve, 1200))
              ]);
            }
          } catch (_) {}
          try {
            await supabaseClient.rpc('act_logout', { p_session_token: token });
          } catch (_) {}
        })();
      }

      activeCrewEmployeeId = null;
      currentRole = 'crew';

      if (typeof closeSideMenu === 'function') closeSideMenu();
      const topUserEl = document.getElementById('topBarUserName');
      const drawerNameEl = document.getElementById('drawerUserName');
      const drawerRoleEl = document.getElementById('drawerUserRole');
      if (topUserEl) topUserEl.textContent = 'Signed Out';
      if (drawerNameEl) drawerNameEl.textContent = 'Not Signed In';
      if (drawerRoleEl) {
        drawerRoleEl.textContent = '';
        drawerRoleEl.className = 'text-[11px] font-semibold text-slate-400';
      }

      closeModal();
      closeFullscreenZoom();
      document.getElementById('actPushOptInBanner')?.remove();
      const userInp = document.getElementById('loginUsernameInput');
      const pwdInp = document.getElementById('loginPasswordInput');
      if (userInp) userInp.value = '';
      if (pwdInp) pwdInp.value = '';
      setLoginFormError('');
      clearLocalUserDataOnLogout(logoutEpoch).finally(() => {
        if (window._actAuthEpoch === logoutEpoch) {
          try { renderAll(); } catch (_) {}
        }
      });
      document.getElementById('loginScreen')?.classList.remove('hidden');
      if (typeof resetCrewFormInputs === 'function') resetCrewFormInputs(false);
    }

    function openChangePasswordModal(isRequired = false) {
      closeSideMenu();
      const emp = activeCrewEmployeeId ? state.employees.find(e => e.id === activeCrewEmployeeId) : null;
      document.getElementById('modalTitle').textContent = isRequired ? 'Set Your New Password' : 'Change Password';
      document.getElementById('modalBody').innerHTML = `
        <form onsubmit="submitChangePassword(event)" autocomplete="off" class="space-y-3.5">
          <div class="p-3 rounded-xl bg-slate-950/80 border border-slate-800 text-[11px] text-slate-300">
            Signed in as <strong class="text-white">${escCoreHtml(emp?.full_name || 'Current User')}</strong>${emp?.username ? ` (<span class="font-mono text-emerald-300">${escCoreHtml(emp.username)}</span>)` : ''}.
            ${isRequired ? '<div class="text-amber-300 font-semibold mt-1">Please choose a personal password (at least 6 characters).</div>' : ''}
          </div>
          <div>
            <label class="block text-xs font-bold text-slate-300 mb-1">Current Password</label>
            <input type="text" id="changePwdCurrent" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" required
              class="act-masked-secret w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-emerald-500" />
          </div>
          <div>
            <label class="block text-xs font-bold text-slate-300 mb-1">New Password (min 6 characters)</label>
            <input type="text" id="changePwdNew" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" minlength="6" required
              class="act-masked-secret w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-emerald-500" />
          </div>
          <div>
            <label class="block text-xs font-bold text-slate-300 mb-1">Confirm New Password</label>
            <input type="text" id="changePwdConfirm" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" minlength="6" required
              class="act-masked-secret w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-emerald-500" />
          </div>
          <div id="changePwdErr" class="hidden p-2.5 rounded-xl bg-red-950 border border-red-500/60 text-red-200 text-xs font-semibold"></div>
          <button type="submit" id="btnSubmitChangePwd" class="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow transition">
            Update Password
          </button>
        </form>
      `;
      document.getElementById('appModal').classList.remove('hidden');
    }

    async function submitChangePassword(event) {
      event.preventDefault();
      const curPwd = document.getElementById('changePwdCurrent')?.value || '';
      const newPwd = document.getElementById('changePwdNew')?.value || '';
      const confPwd = document.getElementById('changePwdConfirm')?.value || '';
      const errEl = document.getElementById('changePwdErr');
      const btn = document.getElementById('btnSubmitChangePwd');

      const showErr = (msg) => {
        if (!errEl) return;
        errEl.textContent = msg;
        errEl.classList.toggle('hidden', !msg);
      };

      showErr('');
      if (newPwd.length < 6) return showErr('New password must be at least 6 characters.');
      if (newPwd !== confPwd) return showErr('New passwords do not match.');
      if (!supabaseClient || !isOnline) return showErr('Internet connection required to change password.');

      const token = window.getActSessionToken();
      if (!token) return showErr('Session expired. Please sign in again.');

      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Updating...';
      }

      try {
        const { data, error } = await supabaseClient.rpc('act_change_password', {
          p_session_token: token,
          p_current_password: curPwd,
          p_new_password: newPwd
        });
        if (error) return showErr(error.message || 'Could not update password.');
        if (!data || data.ok !== true) return showErr(data?.error || 'Could not update password.');

        const emp = state.employees.find(e => e.id === activeCrewEmployeeId);
        if (emp) emp.must_change_password = false;
        closeModal();
        showSimpleToast('Password Updated Successfully', false);
      } catch (err) {
        showErr(err?.message || 'Network error updating password.');
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = 'Update Password';
        }
      }
    }

    function openSideMenu() {
      updateTopBarIndicators();
      updateAdminCcReceiptsDropdownUi();
      document.getElementById('sideMenuBackdrop').classList.remove('hidden');
      document.getElementById('sideMenuDrawer').classList.remove('-translate-x-full');
    }

    function closeSideMenu() {
      document.getElementById('sideMenuBackdrop').classList.add('hidden');
      document.getElementById('sideMenuDrawer').classList.add('-translate-x-full');
    }

    function openAdminPage(pageKey) {
      if (currentRole !== 'admin') return;
      pageKey = pageKey || currentAdminPage || 'reconcile';
      currentAdminPage = pageKey;
      updateTopBarIndicators();

      document.getElementById('viewOtherModule').classList.add('hidden');
      document.getElementById('viewCrew').classList.add('hidden');
      document.getElementById('viewAdmin').classList.remove('hidden');

      const allPages = ['reconcile', 'employees', 'jobs', 'statement_csv', 'batch_receipts', 'supabase_sage', 'ocr_key', 'export_csv'];
      const pageTitles = {
        reconcile: 'Statement Reconciler',
        employees: 'Employees & Cards',
        jobs: 'Jobs & Cost Codes',
        statement_csv: 'Upload Statement CSV',
        batch_receipts: 'Batch Upload Receipts',
        supabase_sage: 'Supabase & Sage Sync',
        ocr_key: 'OCR Proxy Status',
        export_csv: 'Export Sage / CSV'
      };

      document.getElementById('topBarPageTitle').textContent = pageTitles[pageKey] || 'Admin';

      allPages.forEach(k => {
        const pageEl = document.getElementById(`adminPage_${k}`);
        if (pageEl) pageEl.classList.toggle('hidden', k !== pageKey);

        const navBtn = document.getElementById(`navAdmin_${k}`);
        if (navBtn) {
          navBtn.className = k === pageKey
            ? 'w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-xs font-bold text-left bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 transition'
            : 'w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-xs font-semibold text-left text-slate-300 hover:bg-slate-800 hover:text-white transition';
        }
      });

      updateAdminCcReceiptsDropdownUi();
      if (pageKey === 'ocr_key') renderOcrKeyPage();
      if (pageKey === 'supabase_sage') { initSupabaseClient(); loadAdminSystemHealth(); }
      closeSideMenu();
      renderAdminView();
    }

    function closeModal() {
      flushPendingSingleLineSave();
      if (typeof window.onReceiptsModalClose === 'function') {
        window.onReceiptsModalClose();
      }
      document.getElementById('appModal').classList.add('hidden');
    }

    // =========================================================================
    // EMPLOYEE ROSTER MANAGEMENT (PROFILE, USER LEVEL, CARD, STATUS & PASSWORD)
    // =========================================================================
    function openEditEmployeeModal(empId) {
      if (currentRole !== 'admin') return;
      const emp = state.employees.find(e => e.id === empId);
      if (!emp) return;
      const card = state.cards.find(c => c.assigned_employee_id === emp.id);
      const isActive = emp.active !== false;
      const isSelf = activeCrewEmployeeId && emp.id === activeCrewEmployeeId;
      const currentEmpRole = resolveCoreEmployeeRole(emp);
      const safeEmpIdAttr = escCoreHtml(emp.id);
      const safeEmpIdJs = escCoreJsArg(emp.id);

      document.getElementById('modalTitle').textContent = `Edit Employee — ${emp.full_name}`;
      document.getElementById('modalBody').innerHTML = `
        <div class="space-y-4">
          <div class="p-3 rounded-xl ${isActive ? 'bg-emerald-950/50 border border-emerald-500/40' : 'bg-amber-950/50 border border-amber-500/40'} space-y-2">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0 space-y-0.5">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-xs font-bold ${isActive ? 'text-emerald-300' : 'text-amber-300'}">${isActive ? 'Active (Login Enabled)' : 'Inactive (Login Disabled)'}</span>
                  ${emp.username ? `<span class="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-900 text-sky-300 border border-slate-700">${escCoreHtml(emp.username)}</span>` : ''}
                  ${emp.app_status_override ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-900 text-slate-300 border border-slate-700">Manual Override</span>` : ''}
                </div>
                <p class="text-[11px] text-slate-400">
                  Sage Legal Name: <strong class="text-slate-200">${escCoreHtml(emp.sage_name || emp.full_name)}</strong>${emp.termination_date ? ` • Terminated: <strong class="text-amber-300 font-mono">${escCoreHtml(String(emp.termination_date).slice(0, 10))}</strong>` : ''}
                </p>
                <p class="text-[11px] text-slate-400">
                  Marking inactive revokes their login immediately without deleting any receipts, cards, or time history.
                </p>
              </div>
              <button
                type="button"
                id="btnToggleEmpActive_${safeEmpIdAttr}"
                ${isSelf ? 'disabled title="You cannot deactivate your own signed-in account"' : `onclick="toggleEmployeeActiveStatus('${safeEmpIdJs}')"`}
                class="px-3 py-1.5 rounded-lg font-bold text-xs shrink-0 transition disabled:opacity-40 disabled:cursor-not-allowed ${isActive ? 'bg-amber-600 hover:bg-amber-500 text-white' : 'bg-emerald-600 hover:bg-emerald-500 text-white'}">
                ${isSelf ? 'Current User' : (isActive ? 'Set Inactive' : 'Set Active')}
              </button>
            </div>
          </div>

          <div class="space-y-3">
            <div class="grid grid-cols-3 gap-2">
              <div class="col-span-2">
                <label class="block text-xs font-bold text-slate-300 mb-1">Display Name <span class="text-slate-400 font-normal">(Nickname safe)</span></label>
                <input type="text" id="editEmpName_${safeEmpIdAttr}" value="${escCoreHtml(emp.full_name)}" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white font-semibold" />
              </div>
              <div>
                <label class="block text-xs font-bold text-slate-300 mb-1">Sage Emp ID</label>
                <input type="text" id="editEmpSageId_${safeEmpIdAttr}" value="${escCoreHtml(emp.sage_emp_id || '')}" placeholder="e.g. 214" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-indigo-300 font-mono" />
              </div>
            </div>

            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="block text-xs font-bold text-slate-300 mb-1">User Level ${isSelf ? '<span class="text-slate-400 font-normal">(Locked)</span>' : ''}</label>
                <select id="editEmpRole_${safeEmpIdAttr}" ${isSelf ? 'disabled title="You cannot change your own Admin level"' : ''}
                  class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white font-semibold disabled:opacity-60 disabled:cursor-not-allowed focus:outline-none focus:border-emerald-500">
                  <option value="crew" ${currentEmpRole === 'crew' ? 'selected' : ''}>Crew</option>
                  <option value="supervisor" ${currentEmpRole === 'supervisor' ? 'selected' : ''}>Supervisor</option>
                  <option value="pm" ${currentEmpRole === 'pm' ? 'selected' : ''}>Project Manager</option>
                  <option value="admin" ${currentEmpRole === 'admin' ? 'selected' : ''}>Admin</option>
                </select>
              </div>
              <div>
                <label class="block text-xs font-bold text-slate-300 mb-1">Card Last 4 <span class="text-slate-400 font-normal">(Optional)</span></label>
                <input type="text" maxlength="4" id="editEmpCard_${safeEmpIdAttr}" value="${card ? escCoreHtml(card.last_four) : ''}" placeholder="No Card" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-emerald-400 font-mono font-bold" />
              </div>
            </div>

            <div>
              <label class="block text-xs font-bold text-slate-300 mb-1">Email <span class="text-slate-400 font-normal">(PM / Admin PDF routing)</span></label>
              <input type="text" inputmode="email" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" id="editEmpEmail_${safeEmpIdAttr}" value="${escCoreHtml(emp.email || '')}" placeholder="name@advconcrete.com" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white" />
            </div>
          </div>

          <button onclick="saveEditedEmployee('${safeEmpIdJs}')" class="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow transition">
            Save Profile, Level &amp; Card Changes
          </button>

          <div class="pt-3 border-t border-slate-800 space-y-2.5">
            <div class="text-xs font-bold text-amber-300">Reset Login Password (Admin Tool)</div>
            <p class="text-[11px] text-slate-400">Set a new login password for this employee if they forgot theirs. Never affects their Kiosk PIN.</p>
            <div class="flex gap-2">
              <input type="text" id="adminResetPwdInput_${safeEmpIdAttr}" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" minlength="6" placeholder="New password (min 6 chars)"
                class="act-masked-secret flex-1 bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-amber-500" />
              <button type="button" onclick="adminResetEmployeePassword('${safeEmpIdJs}')"
                class="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-slate-950 font-bold text-xs shrink-0 transition">
                Reset Password
              </button>
            </div>
          </div>

          <div class="pt-3 border-t border-slate-800 space-y-2.5">
            <div class="text-xs font-bold text-sky-300">Kiosk PIN Security (Admin Tool)</div>
            <p class="text-[11px] text-slate-400">Assign a dedicated 4–6 digit non-SSN Kiosk PIN (replaces legacy SSN-4) or clear a 5-attempt lockout.</p>
            <div class="flex gap-2">
              <input type="text" inputmode="numeric" maxlength="6" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" id="adminKioskPinInput_${safeEmpIdAttr}" placeholder="4–6 digit Kiosk PIN"
                class="act-masked-secret flex-1 bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-sky-500" />
              <button type="button" onclick="adminSetEmployeeKioskPin('${safeEmpIdJs}', false)"
                class="px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-bold text-xs shrink-0 transition">
                Set PIN
              </button>
            </div>
            <div class="flex flex-wrap gap-2">
              <button type="button" onclick="adminSetEmployeeKioskPin('${safeEmpIdJs}', true)"
                class="flex-1 py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-sky-300 border border-sky-500/40 font-bold text-[11px] transition">
                Generate 6-Digit PIN
              </button>
              <button type="button" onclick="adminUnlockEmployeeKioskPin('${safeEmpIdJs}')"
                class="py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 border border-amber-500/40 font-bold text-[11px] transition">
                Clear Lockout
              </button>
            </div>
            <div id="adminKioskPinReveal_${safeEmpIdAttr}" class="hidden p-2.5 rounded-xl bg-sky-950/60 border border-sky-500/50 text-xs text-sky-200"></div>
          </div>
        </div>
      `;
      document.getElementById('appModal').classList.remove('hidden');
    }

    async function toggleEmployeeActiveStatus(empId) {
      if (currentRole !== 'admin') return;
      const emp = state.employees.find(e => e.id === empId);
      if (!emp) return;

      const nextActive = emp.active === false;
      if (!nextActive) {
        const ok = confirm(
          `Mark ${emp.full_name} inactive?\n\nTheir login will be deactivated immediately on all devices. No receipts, cards, or time entries will be deleted.`
        );
        if (!ok) return;
      }

      const btn = document.getElementById(`btnToggleEmpActive_${empId}`);
      if (btn) {
        btn.disabled = true;
        btn.textContent = nextActive ? 'Activating...' : 'Deactivating...';
      }

      const res = await window.actUpdateEmployee(empId, { active: nextActive });
      if (!res.ok) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = nextActive ? 'Set Active' : 'Set Inactive';
        }
        return showSimpleToast(res.error || 'Could not update employee status', true);
      }

      renderAll();
      openEditEmployeeModal(empId);
      showSimpleToast(
        nextActive
          ? `${emp.full_name} is now Active`
          : `${emp.full_name} marked Inactive & signed out`,
        !nextActive
      );
    }

    async function saveEditedEmployee(empId) {
      if (currentRole !== 'admin') return;
      const emp = state.employees.find(e => e.id === empId);
      if (!emp) return;

      const isSelf = activeCrewEmployeeId && emp.id === activeCrewEmployeeId;
      const newName = document.getElementById(`editEmpName_${empId}`).value.trim();
      const newSageId = document.getElementById(`editEmpSageId_${empId}`).value.trim() || null;
      const newEmail = document.getElementById(`editEmpEmail_${empId}`).value.trim() || null;
      const roleEl = document.getElementById(`editEmpRole_${empId}`);
      const newRole = isSelf ? resolveCoreEmployeeRole(emp) : (roleEl ? roleEl.value : resolveCoreEmployeeRole(emp));
      const rawCardDigits = document.getElementById(`editEmpCard_${empId}`).value.replace(/\D/g, '');

      if (!newName) return showSimpleToast('Employee Display Name Required', true);
      if (rawCardDigits.length > 0 && rawCardDigits.length < 4) {
        return showSimpleToast('Enter 4-Digit Card # or Leave Blank', true);
      }

      const empRes = await window.actUpdateEmployee(empId, {
        full_name: newName,
        sage_emp_id: newSageId,
        email: newEmail,
        role: newRole
      });
      if (!empRes.ok) {
        return showSimpleToast(empRes.error || 'Could not save employee profile', true);
      }

      if (newEmail) {
        const updatedEmp = state.employees.find(e => e.id === empId) || emp;
        const jobsToEmail = (state.jobs || []).filter(j => !j.pm_email && window.jobMatchesEmployeePm(j, updatedEmp));
        for (const j of jobsToEmail) {
          j.pm_email = newEmail;
          await window.actUpdateJob(j.id, { pm_email: newEmail });
        }
      }

      const newCard4 = rawCardDigits.length >= 4 ? rawCardDigits.slice(-4) : '';
      let card = state.cards.find(c => c.assigned_employee_id === emp.id);
      const oldLast4 = card ? card.last_four : null;
      const cardChanged = Boolean((card && !newCard4) || (!card && newCard4) || (card && oldLast4 !== newCard4));
      if (cardChanged && (!supabaseClient || !isOnline)) {
        return showSimpleToast('Internet connection required to add, update, or remove a credit card.', true);
      }

      const prevCardsSnapshot = state.cards.map(c => ({ ...c }));
      const prevStmtSnapshot = state.statementLines.map(s => ({ ...s }));
      const touchedStmtLines = [];
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;

      if (!newCard4) {
        if (card) {
          if (!token) {
            return showSimpleToast('Session expired. Please sign in again.', true);
          }
          const { data: delData, error: delErr } = await supabaseClient.rpc('act_delete_card', {
            p_session_token: token,
            p_card_id: card.id
          });
          if (delErr || (delData && delData.ok === false)) {
            return showSimpleToast(delData?.error || delErr?.message || 'Could not remove card in database.', true);
          }
          state.cards = state.cards.filter(c => c.id !== card.id);
        }
      } else {
        if (card) {
          card.last_four = newCard4;
        } else {
          card = { id: 'card-' + Date.now(), last_four: newCard4, assigned_employee_id: emp.id };
          state.cards.push(card);
        }

        if (oldLast4 && oldLast4 !== newCard4) {
          // Only update open, unreconciled lines belonging to this card so historical closed audit statements stay intact
          const closedSet = new Set(window._actStatementArchive?.closedMonths || []);
          state.statementLines.forEach(s => {
            if (!s || s.reconciled_with_statement === true) return;
            if (s.statement_month && closedSet.has(String(s.statement_month).trim())) return;
            if (s.card_id === card.id) {
              s.last_four = newCard4;
              touchedStmtLines.push(s);
            }
          });
        }
      }

      const saveRes = await saveState({ requireCloudCards: Boolean(cardChanged && newCard4) });
      if (cardChanged && saveRes && saveRes.ok === false) {
        state.cards = prevCardsSnapshot;
        state.statementLines = prevStmtSnapshot;
        await persistStateToIndexedDb();
        renderAll();
        return showSimpleToast(saveRes.error || 'Could not save card changes to database — reverted safely.', true);
      }

      if (touchedStmtLines.length > 0 && supabaseClient && isOnline && token) {
        const mapped = touchedStmtLines.map(mapStatementLineForSupabase);
        for (let i = 0; i < mapped.length; i += 50) {
          const { data: upData, error: upErr } = await supabaseClient.rpc('act_upsert_statement_lines', {
            p_session_token: token,
            p_rows: mapped.slice(i, i + 50)
          });
          if (upErr || (upData && upData.ok === false)) {
            console.warn('[Core] Statement card last4 backfill warning:', upErr || upData?.error);
          }
        }
      }

      closeModal();
      renderAll();
      showSimpleToast('Employee Profile, Level & Card Updated', false);
    }

    async function adminResetEmployeePassword(empId) {
      if (currentRole !== 'admin') return;
      const inp = document.getElementById(`adminResetPwdInput_${empId}`);
      const newPwd = (inp?.value || '').trim();
      if (newPwd.length < 6) {
        return showSimpleToast('Password must be at least 6 characters', true);
      }
      if (!supabaseClient || !isOnline) {
        return showSimpleToast('Must be online to reset passwords', true);
      }
      const token = window.getActSessionToken();
      if (!token) return showSimpleToast('Session expired. Sign in again.', true);

      try {
        const { data, error } = await supabaseClient.rpc('act_admin_reset_password', {
          p_session_token: token,
          p_target_employee_id: empId,
          p_new_password: newPwd
        });
        if (error || !data?.ok) {
          return showSimpleToast(data?.error || error?.message || 'Password reset failed', true);
        }
        if (inp) inp.value = '';
        showSimpleToast('Employee Password Reset', false);
      } catch (err) {
        showSimpleToast(err?.message || 'Network error resetting password', true);
      }
    }

    async function adminSetEmployeeKioskPin(empId, generateRandom = false) {
      if (currentRole !== 'admin') return;
      const inp = document.getElementById(`adminKioskPinInput_${empId}`);
      const revealEl = document.getElementById(`adminKioskPinReveal_${empId}`);
      const pinVal = generateRandom ? null : (inp?.value || '').trim();
      if (!generateRandom && !/^\d{4,6}$/.test(pinVal)) {
        return showSimpleToast('Kiosk PIN must be 4 to 6 numeric digits', true);
      }
      const res = await window.actAdminSetKioskPin(empId, { pin: pinVal, generateRandom: Boolean(generateRandom) });
      if (!res.ok) {
        return showSimpleToast(res.error || 'Could not update Kiosk PIN', true);
      }
      if (inp) inp.value = '';
      if (revealEl) {
        if (res.generated_pin) {
          revealEl.innerHTML = `<div class="flex items-center justify-between gap-2"><span>New 6-digit Kiosk PIN (shown once): <strong class="font-mono text-sm text-white tracking-widest">${escCoreHtml(res.generated_pin)}</strong></span></div>`;
          revealEl.classList.remove('hidden');
        } else {
          revealEl.textContent = 'Dedicated Kiosk PIN saved (replaces legacy SSN-4).';
          revealEl.classList.remove('hidden');
        }
      }
      showSimpleToast(res.generated_pin ? 'New 6-Digit Kiosk PIN Generated' : 'Dedicated Kiosk PIN Saved', false);
    }

    async function adminUnlockEmployeeKioskPin(empId) {
      if (currentRole !== 'admin') return;
      const res = await window.actAdminUnlockKioskPin(empId);
      if (!res.ok) {
        return showSimpleToast(res.error || 'Could not clear Kiosk lockout', true);
      }
      const revealEl = document.getElementById(`adminKioskPinReveal_${empId}`);
      if (revealEl) {
        revealEl.textContent = 'Kiosk PIN lockout cleared — employee can sign in immediately.';
        revealEl.classList.remove('hidden');
      }
      showSimpleToast('Kiosk PIN Lockout Cleared', false);
    }

    // =========================================================================
    // ADMIN JOBS & COST CODES MANAGEMENT (CRUD, COMMON TOGGLE & PER-JOB LISTS)
    // =========================================================================
    let adminJobStatusFilter = 'active';
    let adminJobSearchQuery = '';
    let adminEmpStatusFilter = 'active';
    let adminEmpSearchQuery = '';
    let adminCostCodeFilter = 'project'; // 'project' | 'office_shop' | 'inactive' | 'all'
    let adminCostCodeSearchQuery = '';

    window.setAdminJobStatusFilter = function setAdminJobStatusFilter(filterKey) {
      adminJobStatusFilter = filterKey;
      renderAdminJobsListOnly();
    };

    window.handleAdminJobSearchInput = function handleAdminJobSearchInput(val) {
      adminJobSearchQuery = (val || '').trim();
      renderAdminJobsListOnly();
    };

    window.setAdminCostCodeFilter = function setAdminCostCodeFilter(filterKey) {
      adminCostCodeFilter = filterKey;
      renderAdminCostCodesListOnly();
    };

    window.handleAdminCostCodeSearchInput = function handleAdminCostCodeSearchInput(val) {
      adminCostCodeSearchQuery = (val || '').trim();
      renderAdminCostCodesListOnly();
    };

    window.toggleAdminJobActiveStatus = async function toggleAdminJobActiveStatus(jobId) {
      if (currentRole !== 'admin') {
        return showSimpleToast('Only Administrators can change job status.', true);
      }
      const allPool = Array.isArray(state.allJobs) && state.allJobs.length ? state.allJobs : (state.jobs || []);
      const job = allPool.find(j => j.id === jobId);
      if (!job) return;

      const nextActive = job.active === false;
      if (!nextActive) {
        const ok = confirm(
          `Mark "${job.name}" inactive?\n\nIt will be hidden from active job pickers while keeping all past receipts, forms, and time entries intact. Sage sync will not re-open it unless you set it active again.`
        );
        if (!ok) return;
      }

      const btn = document.getElementById(`btnToggleJobActive_${jobId}`);
      if (btn) {
        btn.disabled = true;
        btn.textContent = nextActive ? 'Activating...' : 'Updating...';
      }

      const res = await window.actUpdateJob(jobId, { active: nextActive });
      if (!res.ok) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = nextActive ? 'Set Active' : 'Set Inactive';
        }
        return showSimpleToast(res.error || 'Could not update job status', true);
      }

      renderAll();
      showSimpleToast(
        nextActive ? `"${job.name}" set Active` : `"${job.name}" marked Inactive`,
        !nextActive
      );
    };

    window.openJobEditorModal = function openJobEditorModal(jobId = null) {
      if (currentRole !== 'admin') return;
      const isEdit = Boolean(jobId);
      const job = isEdit ? (state.allJobs || []).find(j => j.id === jobId) : null;
      if (isEdit && !job) return;

      const isActive = job ? job.active !== false : true;
      const isReceiptsOnly = job ? Boolean(job.receipts_only) : false;
      const hasRestrictedCodes = Boolean(job && Array.isArray(job.allowed_cost_code_ids) && job.allowed_cost_code_ids.length > 0);
      const selectedCodeIds = hasRestrictedCodes ? job.allowed_cost_code_ids.map(String) : [];

      document.getElementById('modalTitle').textContent = isEdit ? `Edit Job — ${job.name}` : 'Create New Job';
      document.getElementById('modalBody').innerHTML = `
        <form onsubmit="saveJobEditorForm(event, '${isEdit ? escCoreJsArg(job.id) : ''}')" class="space-y-3.5 text-xs">
          <div class="grid grid-cols-3 gap-2">
            <div class="col-span-2">
              <label class="block text-xs font-bold text-slate-300 mb-1">Job Name <span class="text-red-400">*</span></label>
              <input type="text" id="jobEdName" required value="${escCoreHtml(job?.name || '')}" placeholder="e.g. 26-045 New Warehouse"
                class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white font-semibold focus:outline-none focus:border-emerald-500" />
            </div>
            <div>
              <label class="block text-xs font-bold text-slate-300 mb-1">Sage Job #</label>
              <input type="text" id="jobEdSageNum" value="${escCoreHtml(job?.sage_job_number || '')}" placeholder="Optional"
                class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-indigo-300 font-mono focus:outline-none focus:border-emerald-500" />
            </div>
          </div>

          <div class="grid grid-cols-2 gap-2">
            <label class="flex items-center gap-2 p-2.5 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer">
              <input type="checkbox" id="jobEdActive" ${isActive ? 'checked' : ''} class="rounded text-emerald-500" />
              <span class="font-semibold text-slate-200">Active Job</span>
            </label>
            <label class="flex items-center gap-2 p-2.5 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer">
              <input type="checkbox" id="jobEdReceiptsOnly" ${isReceiptsOnly ? 'checked' : ''} onchange="refreshJobEditorCostCodeChecklist()" class="rounded text-sky-500" />
              <span class="font-semibold text-slate-200">Receipts Only (GL)</span>
            </label>
          </div>

          <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <div>
                <div class="font-bold text-white">Cost Code Assignment</div>
                <p class="text-[11px] text-slate-400">Leave unchecked to show all standard codes, or restrict field pickers on this job.</p>
              </div>
            </div>

            <label class="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" id="jobEdRestrictCodes" ${hasRestrictedCodes ? 'checked' : ''} onchange="refreshJobEditorCostCodeChecklist()" class="rounded text-indigo-500" />
              <span class="font-bold text-indigo-300">Restrict to Specific Cost Codes Only</span>
            </label>

            <div id="jobEdCodesChecklistWrap" class="${hasRestrictedCodes ? '' : 'hidden'} space-y-2 pt-1">
              <div class="flex flex-wrap items-center justify-between gap-1.5">
                <span id="jobEdSelectedCount" class="text-[11px] font-mono text-emerald-400"></span>
                <div class="flex items-center gap-1">
                  <button type="button" onclick="jobEditorSelectCodesPreset('common')" class="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-emerald-300 font-bold text-[10px] border border-slate-700">Common Only</button>
                  <button type="button" onclick="jobEditorSelectCodesPreset('all')" class="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-white font-bold text-[10px] border border-slate-700">All</button>
                  <button type="button" onclick="jobEditorSelectCodesPreset('none')" class="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-400 font-bold text-[10px] border border-slate-700">Clear</button>
                </div>
              </div>
              <div id="jobEdCodesChecklist" data-initial-ids="${escCoreHtml(JSON.stringify(selectedCodeIds))}" class="max-h-56 overflow-y-auto custom-scroll space-y-1 pr-1"></div>
            </div>
          </div>

          <div class="flex gap-2 pt-1">
            <button type="submit" id="btnSaveJobEditor" class="flex-1 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow transition">
              ${isEdit ? 'Save Job Changes' : 'Create Job'}
            </button>
            <button type="button" onclick="closeModal()" class="px-4 py-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-xs transition">
              Cancel
            </button>
          </div>
        </form>
      `;

      document.getElementById('appModal').classList.remove('hidden');
      refreshJobEditorCostCodeChecklist(selectedCodeIds);
    };

    window.refreshJobEditorCostCodeChecklist = function refreshJobEditorCostCodeChecklist(presetIds = null) {
      const restrictBox = document.getElementById('jobEdRestrictCodes');
      const wrap = document.getElementById('jobEdCodesChecklistWrap');
      const listEl = document.getElementById('jobEdCodesChecklist');
      const receiptsOnlyBox = document.getElementById('jobEdReceiptsOnly');
      if (!restrictBox || !wrap || !listEl) return;

      const isRestricted = Boolean(restrictBox.checked);
      wrap.classList.toggle('hidden', !isRestricted);
      if (!isRestricted) return;

      let checkedSet;
      if (Array.isArray(presetIds)) {
        checkedSet = new Set(presetIds.map(String));
      } else {
        const existingBoxes = listEl.querySelectorAll('input[type="checkbox"][data-cc-id]');
        if (existingBoxes.length > 0) {
          checkedSet = new Set(Array.from(existingBoxes).filter(b => b.checked).map(b => b.dataset.ccId));
        } else {
          try {
            checkedSet = new Set(JSON.parse(listEl.dataset.initialIds || '[]').map(String));
          } catch {
            checkedSet = new Set();
          }
        }
      }

      const targetCategory = receiptsOnlyBox?.checked ? 'office_shop' : 'project';
      const availableCodes = window.getStandardCostCodes(targetCategory);
      const common = availableCodes.filter(c => c.is_common);
      const lessCommon = availableCodes.filter(c => !c.is_common);

      const renderRow = (c) => `
        <label class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800/80 border border-slate-800 cursor-pointer">
          <div class="flex items-center gap-2 min-w-0">
            <input type="checkbox" data-cc-id="${escCoreHtml(c.id)}" data-cc-common="${c.is_common ? '1' : '0'}" ${checkedSet.has(String(c.id)) ? 'checked' : ''} onchange="updateJobEditorSelectedCodeCount()" class="rounded text-emerald-500 shrink-0" />
            <span class="text-[11px] text-white font-medium truncate">${escCoreHtml(window.formatCostCodeLabel(c))}</span>
          </div>
          ${c.is_common ? `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 shrink-0">Common</span>` : ''}
        </label>
      `;

      let html = '';
      if (common.length > 0 && lessCommon.length > 0) {
        html += `<div class="text-[10px] font-bold uppercase tracking-wider text-emerald-400 pt-1">Common Cost Codes</div>` + common.map(renderRow).join('');
        html += `<div class="text-[10px] font-bold uppercase tracking-wider text-slate-400 pt-2">Less Common Cost Codes</div>` + lessCommon.map(renderRow).join('');
      } else {
        html = availableCodes.map(renderRow).join('') || `<p class="text-[11px] text-slate-500 py-2 text-center">No active cost codes in this category.</p>`;
      }

      listEl.innerHTML = html;
      updateJobEditorSelectedCodeCount();
    };

    window.updateJobEditorSelectedCodeCount = function updateJobEditorSelectedCodeCount() {
      const listEl = document.getElementById('jobEdCodesChecklist');
      const countEl = document.getElementById('jobEdSelectedCount');
      if (!listEl || !countEl) return;
      const all = listEl.querySelectorAll('input[type="checkbox"][data-cc-id]');
      const checked = Array.from(all).filter(b => b.checked).length;
      countEl.textContent = `${checked} of ${all.length} selected`;
    };

    window.jobEditorSelectCodesPreset = function jobEditorSelectCodesPreset(mode) {
      const listEl = document.getElementById('jobEdCodesChecklist');
      if (!listEl) return;
      listEl.querySelectorAll('input[type="checkbox"][data-cc-id]').forEach(box => {
        if (mode === 'all') box.checked = true;
        else if (mode === 'none') box.checked = false;
        else if (mode === 'common') box.checked = box.dataset.ccCommon === '1';
      });
      updateJobEditorSelectedCodeCount();
    };

    window.saveJobEditorForm = async function saveJobEditorForm(event, jobId) {
      event.preventDefault();
      if (currentRole !== 'admin') return;

      const name = (document.getElementById('jobEdName')?.value || '').trim();
      const sageJobNumber = (document.getElementById('jobEdSageNum')?.value || '').trim() || null;
      const active = Boolean(document.getElementById('jobEdActive')?.checked);
      const receiptsOnly = Boolean(document.getElementById('jobEdReceiptsOnly')?.checked);
      const restrictCodes = Boolean(document.getElementById('jobEdRestrictCodes')?.checked);

      if (!name) return showSimpleToast('Job Name is required', true);

      let allowedCostCodeIds = null;
      if (restrictCodes) {
        const listEl = document.getElementById('jobEdCodesChecklist');
        const checkedIds = Array.from(listEl?.querySelectorAll('input[type="checkbox"][data-cc-id]:checked') || [])
          .map(b => b.dataset.ccId);
        if (checkedIds.length === 0) {
          return showSimpleToast('Select at least 1 cost code or uncheck Restrict', true);
        }
        allowedCostCodeIds = checkedIds;
      }

      const btn = document.getElementById('btnSaveJobEditor');
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Saving...';
      }

      const payload = {
        name,
        sage_job_number: sageJobNumber,
        active,
        receipts_only: receiptsOnly,
        allowed_cost_code_ids: allowedCostCodeIds
      };

      const res = jobId
        ? await window.actUpdateJob(jobId, payload)
        : await window.actCreateJob(payload);

      if (!res.ok) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = jobId ? 'Save Job Changes' : 'Create Job';
        }
        return showSimpleToast(res.error || 'Could not save job', true);
      }

      closeModal();
      renderAll();
      showSimpleToast(jobId ? `Updated "${name}"` : `Created Job "${name}"`, false);
    };

    window.openCostCodeEditorModal = function openCostCodeEditorModal(ccId = null) {
      if (currentRole !== 'admin') return;
      const isEdit = Boolean(ccId);
      const cc = isEdit ? (state.costCodes || []).find(c => c.id === ccId) : null;
      if (isEdit && !cc) return;

      const isActive = cc ? cc.active !== false : true;
      const category = cc ? (cc.category === 'office_shop' ? 'office_shop' : 'project') : (adminCostCodeFilter === 'office_shop' ? 'office_shop' : 'project');
      const isCommon = Boolean(cc?.is_common);
      const reqSub = Boolean(cc?.requires_sub_input);
      const subPlaceholder = cc?.sub_input_placeholder || 'Equipment Number';

      document.getElementById('modalTitle').textContent = isEdit ? `Edit Cost Code — ${window.formatCostCodeLabel(cc)}` : 'Create New Cost Code';
      document.getElementById('modalBody').innerHTML = `
        <form onsubmit="saveCostCodeEditorForm(event, '${isEdit ? escCoreJsArg(cc.id) : ''}')" class="space-y-3.5 text-xs">
          <div class="grid grid-cols-3 gap-2">
            <div>
              <label class="block text-xs font-bold text-slate-300 mb-1">Code #</label>
              <input type="text" id="ccEdNumber" value="${escCoreHtml(cc?.sage_cost_code || '')}" placeholder="e.g. 3-900"
                class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-indigo-300 font-mono font-bold focus:outline-none focus:border-indigo-500" />
            </div>
            <div class="col-span-2">
              <label class="block text-xs font-bold text-slate-300 mb-1">Description <span class="text-red-400">*</span></label>
              <input type="text" id="ccEdName" required value="${escCoreHtml(cc?.name || '')}" placeholder="e.g. Waterproofing"
                class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white font-semibold focus:outline-none focus:border-indigo-500" />
            </div>
          </div>

          <div>
            <label class="block text-xs font-bold text-slate-300 mb-1">Cost Code Group</label>
            <select id="ccEdCategory" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white font-semibold">
              <option value="project" ${category === 'project' ? 'selected' : ''}>Project Cost Code (Construction Jobs)</option>
              <option value="office_shop" ${category === 'office_shop' ? 'selected' : ''}>Office / Shop GL Code (Receipts Only)</option>
            </select>
          </div>

          <div class="grid grid-cols-2 gap-2">
            <label class="flex items-center gap-2 p-2.5 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer">
              <input type="checkbox" id="ccEdCommon" ${isCommon ? 'checked' : ''} class="rounded text-emerald-500" />
              <span class="font-semibold text-emerald-300">Common (Top List)</span>
            </label>
            <label class="flex items-center gap-2 p-2.5 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer">
              <input type="checkbox" id="ccEdActive" ${isActive ? 'checked' : ''} class="rounded text-emerald-500" />
              <span class="font-semibold text-slate-200">Active</span>
            </label>
          </div>

          <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-2">
            <label class="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" id="ccEdReqSub" ${reqSub ? 'checked' : ''} onchange="document.getElementById('ccEdSubPhWrap')?.classList.toggle('hidden', !this.checked)" class="rounded text-sky-500" />
              <span class="font-bold text-sky-300">Show Hidden Text Box on Receipt Entry</span>
            </label>
            <div id="ccEdSubPhWrap" class="${reqSub ? '' : 'hidden'}">
              <label class="block text-[11px] text-slate-400 mb-1">Text Box Prompt / Placeholder</label>
              <input type="text" id="ccEdSubPh" value="${escCoreHtml(subPlaceholder)}" placeholder="Equipment Number"
                class="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white font-semibold" />
            </div>
          </div>

          <div class="flex gap-2 pt-1">
            <button type="submit" id="btnSaveCcEditor" class="flex-1 py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs shadow transition">
              ${isEdit ? 'Save Cost Code Changes' : 'Create Cost Code'}
            </button>
            <button type="button" onclick="closeModal()" class="px-4 py-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-xs transition">
              Cancel
            </button>
          </div>
        </form>
      `;
      document.getElementById('appModal').classList.remove('hidden');
    };

    window.saveCostCodeEditorForm = async function saveCostCodeEditorForm(event, ccId) {
      event.preventDefault();
      if (currentRole !== 'admin') return;

      const sage_cost_code = (document.getElementById('ccEdNumber')?.value || '').trim() || null;
      const name = (document.getElementById('ccEdName')?.value || '').trim();
      const category = document.getElementById('ccEdCategory')?.value === 'office_shop' ? 'office_shop' : 'project';
      const is_common = Boolean(document.getElementById('ccEdCommon')?.checked);
      const active = Boolean(document.getElementById('ccEdActive')?.checked);
      const requires_sub_input = Boolean(document.getElementById('ccEdReqSub')?.checked);
      const sub_input_placeholder = requires_sub_input
        ? ((document.getElementById('ccEdSubPh')?.value || '').trim() || 'Equipment Number')
        : null;

      if (!name) return showSimpleToast('Cost code description is required', true);

      const btn = document.getElementById('btnSaveCcEditor');
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Saving...';
      }

      const payload = {
        sage_cost_code,
        name,
        category,
        is_common,
        active,
        requires_sub_input,
        sub_input_placeholder
      };
      if (ccId) payload.id = ccId;

      const res = await window.actUpsertCostCode(payload);
      if (!res.ok) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = ccId ? 'Save Cost Code Changes' : 'Create Cost Code';
        }
        return showSimpleToast(res.error || 'Could not save cost code', true);
      }

      closeModal();
      renderAll();
      showSimpleToast(ccId ? 'Cost Code Updated' : 'Cost Code Created', false);
    };

    window.toggleAdminCostCodeCommon = async function toggleAdminCostCodeCommon(ccId) {
      if (currentRole !== 'admin') return;
      const cc = (state.costCodes || []).find(c => c.id === ccId);
      if (!cc) return;
      const nextCommon = !cc.is_common;
      const res = await window.actUpsertCostCode({ id: ccId, is_common: nextCommon });
      if (!res.ok) return showSimpleToast(res.error || 'Could not update Common flag', true);
      renderAll();
      showSimpleToast(
        `${window.formatCostCodeLabel(cc)} → ${nextCommon ? 'Common (Top)' : 'Less Common'}`,
        false
      );
    };

    window.toggleAdminCostCodeActive = async function toggleAdminCostCodeActive(ccId) {
      if (currentRole !== 'admin') return;
      const cc = (state.costCodes || []).find(c => c.id === ccId);
      if (!cc) return;
      const nextActive = cc.active === false;
      const res = await window.actUpsertCostCode({ id: ccId, active: nextActive });
      if (!res.ok) return showSimpleToast(res.error || 'Could not update cost code status', true);
      renderAll();
      showSimpleToast(
        `${window.formatCostCodeLabel(cc)} marked ${nextActive ? 'Active' : 'Inactive'}`,
        !nextActive
      );
    };

    window.setAdminEmpStatusFilter = function setAdminEmpStatusFilter(filterKey) {
      adminEmpStatusFilter = filterKey;
      renderAdminRosterTableOnly();
    };

    window.handleAdminEmpSearchInput = function handleAdminEmpSearchInput(val) {
      adminEmpSearchQuery = (val || '').trim();
      renderAdminRosterTableOnly();
    };

    function getFilteredAdminJobs() {
      const all = Array.isArray(state.allJobs) && state.allJobs.length ? state.allJobs : (state.jobs || []);
      const q = (adminJobSearchQuery || '').toLowerCase();
      return all.filter(j => {
        const isAct = j.active !== false;
        if (adminJobStatusFilter === 'active' && (!isAct || j.receipts_only)) return false;
        if (adminJobStatusFilter === 'gl' && !j.receipts_only) return false;
        if (adminJobStatusFilter === 'inactive' && isAct) return false;
        if (q) {
          const hay = `${j.name || ''} ${j.sage_job_number || ''} ${j.pm_name || ''} ${j.project_manager || ''} ${j.sage_status || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
    }

    // Populate #logHrCc in Log Project Hours modal whenever #logHrJob changes
    document.addEventListener('change', e => {
      if (e.target && e.target.id === 'logHrJob') {
        const ccSel = document.getElementById('logHrCc');
        if (!ccSel) return;
        const jobCodes = getCostCodesForJob(e.target.value);
        ccSel.innerHTML = jobCodes.length
          ? window.buildGroupedCostCodeOptionsHtml(jobCodes, '', {
              emptyLabel: `-- Cost Code (${jobCodes.length}) --`,
              useLabelAsValue: true,
              includeHistoricalInactive: false
            })
          : `<option value="">-- Select a Job First --</option>`;
      }
    });

    // =========================================================================
    // UI INDICATORS, NETWORK EVENTS & ADMIN RENDERERS
    // =========================================================================
    function showSimpleToast(msg, isWarning = false) {
      const t = document.getElementById('statusToast');
      if (!t) return;
      t.textContent = msg;
      t.className = `fixed top-16 left-1/2 -translate-x-1/2 z-[110] px-5 py-2.5 rounded-xl font-bold text-sm shadow-2xl transition-all ${isWarning ? 'bg-amber-500 text-slate-950' : 'bg-emerald-500 text-slate-950'}`;
      t.classList.remove('hidden');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => t.classList.add('hidden'), 2400);
    }

    function handleRealNetworkChange() {
      isOnline = navigator.onLine !== false;
      renderAll();
    }
    window.addEventListener('online', handleRealNetworkChange);
    window.addEventListener('offline', handleRealNetworkChange);

    function updateSageSyncStatusBadges() {
      const sync = state.sageSyncStatus;
      const el = document.getElementById('sageSyncStatusText');
      const now = new Date();
      const lastDate = sync?.last_run_at ? new Date(sync.last_run_at) : null;
      const hasValidTime = Boolean(lastDate && !isNaN(lastDate.getTime()));
      const ageMs = hasValidTime ? Math.max(0, now.getTime() - lastDate.getTime()) : null;
      const ageMinutes = ageMs !== null ? Math.floor(ageMs / 60000) : null;
      const ageHours = ageMs !== null ? ageMs / 3600000 : null;

      const day = now.getDay();
      const hour = now.getHours();
      const isWeekdayWorkHours = day >= 1 && day <= 5 && hour >= 8 && hour < 17;

      const isFailed = Boolean(sync && sync.ok === false);
      const isStaleWeekday = Boolean(hasValidTime && isWeekdayWorkHours && ageHours > 2);
      const isStaleAnyday = Boolean(hasValidTime && ageHours > 72);
      const isStale = isStaleWeekday || isStaleAnyday;

      const formatAgeShort = (mins) => {
        if (mins === null) return '';
        if (mins < 60) return `${mins}m ago`;
        const hrs = Math.floor(mins / 60);
        const rem = mins % 60;
        if (hrs < 24) return rem > 0 ? `${hrs}h ${rem}m ago` : `${hrs}h ago`;
        const days = Math.floor(hrs / 24);
        const remH = hrs % 24;
        return remH > 0 ? `${days}d ${remH}h ago` : `${days}d ago`;
      };

      if (el) {
        if (!hasValidTime) {
          el.textContent = 'Waiting for first automatic Sage 300 CRE sync...';
          el.className = 'text-xs text-amber-300 font-semibold';
        } else {
          const when = formatSyncTimestamp(sync.last_run_at);
          if (isFailed) {
            el.textContent = `Last Sage sync failed (${when}): ${sync.message || 'Check office PC sync'}`;
            el.className = 'text-xs text-red-300 font-semibold';
          } else if (isStale) {
            el.textContent = `⚠ Sage 300 CRE sync overdue — last ran ${when} (${formatAgeShort(ageMinutes)}). Check office PC.`;
            el.className = 'text-xs text-amber-300 font-semibold';
          } else {
            el.textContent = `✓ Sage 300 CRE synced ${when}${sync.message ? ` — ${sync.message}` : ''}`;
            el.className = 'text-xs text-emerald-300 font-semibold';
          }
        }
      }

      const banner = document.getElementById('adminSageStaleBanner');
      if (!banner) return;

      const shouldWarn = currentRole === 'admin' && isOnline && Boolean(supabaseClient) && (isFailed || isStale);
      if (!shouldWarn) {
        banner.classList.add('hidden');
        return;
      }

      const when = hasValidTime ? formatSyncTimestamp(sync.last_run_at) : 'Unknown';
      const titleText = isFailed ? 'Sage 300 CRE Sync Failed' : 'Sage 300 CRE Sync Overdue';
      const detailText = isFailed
        ? `Last run ${when}: ${sync.message || 'Check the office PC scheduled task.'}`
        : `Last successful sync was ${when} (${formatAgeShort(ageMinutes)}). Check the office PC scheduled task.`;

      banner.className = isFailed
        ? 'p-3 rounded-xl bg-red-950/85 border border-red-500/60 text-red-100 flex flex-wrap items-center justify-between gap-2 text-xs'
        : 'p-3 rounded-xl bg-amber-950/85 border border-amber-500/60 text-amber-100 flex flex-wrap items-center justify-between gap-2 text-xs';

      banner.innerHTML = `
        <div class="min-w-0 flex-1">
          <div class="font-bold ${isFailed ? 'text-red-300' : 'text-amber-300'}">⚠ ${escCoreHtml(titleText)}</div>
          <div class="text-[11px] opacity-90 mt-0.5">${escCoreHtml(detailText)}</div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button type="button" onclick="pullFromSupabase(true)"
            class="px-2.5 py-1.5 rounded-lg bg-slate-900/90 hover:bg-slate-800 text-white border border-slate-600 text-[11px] font-bold transition">
            ↻ Refresh
          </button>
          <button type="button" onclick="openAdminPage('supabase_sage')"
            class="px-2.5 py-1.5 rounded-lg ${isFailed ? 'bg-red-600 hover:bg-red-500 text-white' : 'bg-amber-500 hover:bg-amber-400 text-slate-950'} text-[11px] font-bold transition">
            Sync Details
          </button>
        </div>
      `;
    }

    function updateTopBarIndicators() {
      installReceiptsAccessGuard();
      syncSideMenuLabels();
      updateSageSyncStatusBadges();

      const sbActive = Boolean(supabaseClient);

      const drawerKey = document.getElementById('drawerKeyStatus');
      if (drawerKey) {
        drawerKey.textContent = sbActive ? 'Proxy' : 'Offline';
        drawerKey.className = sbActive ? 'text-[10px] text-emerald-400 font-mono font-bold' : 'text-[10px] text-amber-400 font-mono font-bold';
      }

      const drawerSb = document.getElementById('drawerSbStatus');
      if (drawerSb) {
        drawerSb.textContent = sbActive ? 'Synced' : 'Local';
        drawerSb.className = sbActive ? 'text-[10px] text-emerald-400 font-mono font-bold' : 'text-[10px] text-amber-400 font-mono font-bold';
      }

      const sbPageBadge = document.getElementById('supabaseConnBadge');
      if (sbPageBadge) {
        sbPageBadge.textContent = sbActive ? 'Supabase Connected' : 'Local IndexedDB Mode';
        sbPageBadge.className = sbActive
          ? 'text-[11px] font-mono px-2.5 py-1 rounded-lg bg-emerald-950 text-emerald-300 border border-emerald-500/40 shrink-0'
          : 'text-[11px] font-mono px-2.5 py-1 rounded-lg bg-slate-900 text-amber-400 shrink-0';
      }

      const topDot = document.getElementById('topBarStatusDot');
      if (topDot) {
        topDot.className = isOnline ? 'w-2 h-2 rounded-full bg-emerald-400' : 'w-2 h-2 rounded-full bg-amber-400';
      }

      const emp = activeCrewEmployeeId ? state.employees.find(e => e.id === activeCrewEmployeeId) : null;
      const effRole = emp ? resolveCoreEmployeeRole(emp) : (currentRole || 'crew');
      if (currentRole !== effRole) currentRole = effRole;

      const isAdmin = (effRole === 'admin');
      const isPm = (effRole === 'pm');
      const isSupv = (effRole === 'supervisor');
      const hasCard = emp ? employeeHasAssignedCard(emp.id) : false;
      const isAssignedPmOnAnyJob = emp && (state.jobs || []).some(j => window.jobMatchesEmployeePm(j, emp));
      const canSeePmAndForms = (isAdmin || isPm || isSupv || isAssignedPmOnAnyJob);

      ['drawerAdminSection', 'drawerOptionsSection'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('hidden', !isAdmin);
      });

      const receiptsBtn = document.getElementById('menuFeatReceipts');
      if (receiptsBtn) {
        receiptsBtn.classList.toggle('hidden', isAdmin || !hasCard);
      }

      const myCardBtn = document.getElementById('menuFeatMyPersonalCard');
      if (myCardBtn) {
        if (isAdmin && emp && hasCard) {
          const card = state.cards.find(c => c.assigned_employee_id === emp.id);
          const lbl = document.getElementById('menuMyCardLabel');
          if (lbl) lbl.textContent = `My Personal Card (•••• ${card.last_four})`;
          myCardBtn.classList.remove('hidden');
        } else {
          myCardBtn.classList.add('hidden');
        }
      }

      let allowCrewForms = false;
      try { allowCrewForms = localStorage.getItem('fieldops_allow_crew_forms') === 'true'; } catch (_) {}
      const formsBtn = document.getElementById('menuFeatForms');
      if (formsBtn) formsBtn.classList.toggle('hidden', !(canSeePmAndForms || allowCrewForms));

      const pmBtn = document.getElementById('menuFeatPmPortal');
      if (pmBtn) pmBtn.classList.toggle('hidden', !canSeePmAndForms);

      const futureWrap = document.getElementById('drawerAdminFutureFeatures');
      if (futureWrap) futureWrap.classList.toggle('hidden', !canSeePmAndForms);

      const tcBtn = document.getElementById('menuFeatTimecards');
      if (tcBtn) tcBtn.classList.remove('hidden');

      const prBtn = document.getElementById('menuFeatPayroll');
      if (prBtn) prBtn.classList.toggle('hidden', !(isAdmin || isPm || isAssignedPmOnAnyJob));

      updateAdminCcReceiptsDropdownUi();

      const loginHidden = document.getElementById('loginScreen')?.classList.contains('hidden');
      const crewVisible = !document.getElementById('viewCrew')?.classList.contains('hidden');
      if (loginHidden && crewVisible && !isAdmin && !hasCard) {
        openTimeCardsLandingPage('timecards');
      }
    }

    function renderAll() {
      updateTopBarIndicators();
      if (typeof renderCrewView === 'function') renderCrewView();
      renderAdminView();
    }

    function renderAdminRosterTableOnly() {
      const allEmps = state.employees || [];
      const activeCount = allEmps.filter(e => e.active !== false).length;
      const inactiveCount = allEmps.length - activeCount;

      const pillsEl = document.getElementById('adminEmpFilterPills');
      if (pillsEl) {
        const pillClass = (key, activeColor) =>
          adminEmpStatusFilter === key
            ? `px-2.5 py-1 rounded-lg text-[11px] font-bold ${activeColor} shadow`
            : 'px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-900 text-slate-400 hover:text-white border border-slate-700';

        pillsEl.innerHTML = `
          <button type="button" onclick="setAdminEmpStatusFilter('active')" class="${pillClass('active', 'bg-emerald-600 text-white')}">
            Active (${activeCount})
          </button>
          <button type="button" onclick="setAdminEmpStatusFilter('inactive')" class="${pillClass('inactive', 'bg-amber-600 text-slate-950')}">
            Inactive (${inactiveCount})
          </button>
          <button type="button" onclick="setAdminEmpStatusFilter('all')" class="${pillClass('all', 'bg-indigo-600 text-white')}">
            All (${allEmps.length})
          </button>
        `;
      }

      const rosterBody = document.getElementById('rosterTableBody');
      if (!rosterBody) return;

      const q = (adminEmpSearchQuery || '').toLowerCase();
      const sortedEmps = sortEmployeesAlphabetically(allEmps).filter(e => {
        const isAct = e.active !== false;
        if (adminEmpStatusFilter === 'active' && !isAct) return false;
        if (adminEmpStatusFilter === 'inactive' && isAct) return false;
        if (!q) return true;
        const card = state.cards.find(c => c.assigned_employee_id === e.id);
        const roleKey = resolveCoreEmployeeRole(e);
        const roleBadge = CORE_ROLE_BADGES[roleKey] || CORE_ROLE_BADGES.crew;
        const hay = `${e.full_name || ''} ${e.sage_name || ''} ${e.username || ''} ${e.sage_emp_id || ''} ${roleKey} ${roleBadge.label} ${card?.last_four || ''}`.toLowerCase();
        return hay.includes(q);
      });

      rosterBody.innerHTML = sortedEmps.map(e => {
        const card = state.cards.find(c => c.assigned_employee_id === e.id);
        const isActive = e.active !== false;
        const roleKey = resolveCoreEmployeeRole(e);
        const roleBadge = CORE_ROLE_BADGES[roleKey] || CORE_ROLE_BADGES.crew;
        return `<tr class="border-b border-slate-800 ${isActive ? '' : 'opacity-60 bg-slate-900/50'}">
          <td class="py-2.5 px-2">
            <div class="font-semibold text-white">${escCoreHtml(e.full_name)} ${e.sage_emp_id ? `<span class="text-[10px] font-mono text-indigo-300">(#${escCoreHtml(e.sage_emp_id)})</span>` : ''}</div>
            <div class="flex flex-wrap items-center gap-1 mt-0.5">
              <span class="inline-block px-1.5 py-0.5 rounded text-[10px] font-bold ${isActive ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300'}">${isActive ? 'Active' : 'Inactive'}</span>
              <span class="inline-block px-1.5 py-0.5 rounded text-[10px] font-bold ${roleBadge.cls}">${roleBadge.label}</span>
              ${e.username ? `<span class="inline-block px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-900 text-sky-300 border border-slate-700">${escCoreHtml(e.username)}</span>` : ''}
            </div>
          </td>
          <td class="py-2.5 px-1.5 font-mono font-bold ${card ? 'text-emerald-300' : 'text-slate-500'}">
            ${card ? `•••• ${escCoreHtml(card.last_four)}` : `<span class="font-sans text-[11px] font-semibold">No Card</span>`}
          </td>
          <td class="py-2.5 px-1.5 text-[11px] text-slate-400 font-mono">4–6 Digit</td>
          <td class="py-2.5 px-2 text-right">
            <button onclick="openEditEmployeeModal('${escCoreJsArg(e.id)}')" class="px-2.5 py-1 rounded-lg bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 border border-indigo-500/40 font-bold text-[11px]">Edit</button>
          </td>
        </tr>`;
      }).join('') || `<tr><td colspan="4" class="py-3 text-center text-slate-500">No ${adminEmpStatusFilter !== 'all' ? adminEmpStatusFilter : ''} employees match your search.</td></tr>`;
    }

    function renderAdminView() {
      if (currentRole !== 'admin') return;
      if (typeof window.renderReceiptsAdminView === 'function') {
        window.renderReceiptsAdminView();
      }

      const activeEmpCount = state.employees.filter(e => e.active !== false).length;
      const inactiveCount = state.employees.length - activeEmpCount;
      const summaryBadge = document.getElementById('rosterSummaryBadge');
      if (summaryBadge) {
        summaryBadge.textContent = `${activeEmpCount} Active${inactiveCount > 0 ? ` • ${inactiveCount} Inactive` : ''}`;
      }

      renderAdminRosterTableOnly();
      renderAdminJobsListOnly();
      renderAdminCostCodesListOnly();
    }

    function renderAdminJobsListOnly() {
      const jobsListEl = document.getElementById('adminJobsList');
      if (!jobsListEl) return;

      const isAdmin = currentRole === 'admin';
      const allPool = Array.isArray(state.allJobs) && state.allJobs.length ? state.allJobs : (state.jobs || []);
      const activeProjectCount = allPool.filter(j => j.active !== false && !j.receipts_only).length;
      const glCount = allPool.filter(j => j.receipts_only === true).length;
      const inactiveCount = allPool.filter(j => j.active === false).length;

      const pillsEl = document.getElementById('adminJobsFilterPills');
      if (pillsEl) {
        const pillClass = (key, activeColor) =>
          adminJobStatusFilter === key
            ? `px-2.5 py-1 rounded-lg text-[11px] font-bold ${activeColor} shadow`
            : 'px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-900 text-slate-400 hover:text-white border border-slate-700';

        pillsEl.innerHTML = `
          <button type="button" onclick="setAdminJobStatusFilter('active')" class="${pillClass('active', 'bg-emerald-600 text-white')}">
            Active (${activeProjectCount})
          </button>
          <button type="button" onclick="setAdminJobStatusFilter('gl')" class="${pillClass('gl', 'bg-sky-600 text-white')}">
            Office / Shop (${glCount})
          </button>
          <button type="button" onclick="setAdminJobStatusFilter('inactive')" class="${pillClass('inactive', 'bg-amber-600 text-slate-950')}">
            Inactive (${inactiveCount})
          </button>
          <button type="button" onclick="setAdminJobStatusFilter('all')" class="${pillClass('all', 'bg-indigo-600 text-white')}">
            All (${allPool.length})
          </button>
        `;
      }

      const filteredJobs = getFilteredAdminJobs();

      jobsListEl.innerHTML = filteredJobs.map(j => {
        const isActive = j.active !== false;
        const hasOverride = j.app_status_override === 'active' || j.app_status_override === 'inactive';
        const statusLabel = j.receipts_only
          ? (isActive ? 'GL / Receipts Only' : 'Inactive GL')
          : (j.app_status_override === 'inactive'
            ? 'Inactive'
            : (j.app_status_override === 'active'
              ? 'Active'
              : (j.sage_status || (isActive ? 'Active' : 'Closed'))));
        const pmLabel = window.getJobPmName(j);
        const restrictedCount = Array.isArray(j.allowed_cost_code_ids) && j.allowed_cost_code_ids.length > 0
          ? j.allowed_cost_code_ids.length
          : 0;
        const safeJobIdAttr = escCoreHtml(j.id);
        const safeJobIdJs = escCoreJsArg(j.id);

        return `
          <div class="flex justify-between items-center gap-2 bg-slate-900 border border-slate-800 ${isActive ? '' : 'opacity-70'} px-3 py-2 rounded-xl text-xs">
            <div class="min-w-0 flex-1 space-y-1">
              <div class="text-white font-semibold truncate">${escCoreHtml(j.name)}</div>
              <div class="flex flex-wrap items-center gap-1">
                <span class="px-1.5 py-0.5 rounded text-[10px] font-bold ${j.receipts_only ? 'bg-sky-500/20 text-sky-300' : (isActive ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300')}">${escCoreHtml(statusLabel)}</span>
                ${restrictedCount > 0 ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-500/20 text-indigo-300 border border-indigo-500/40">${restrictedCount} Assigned Code${restrictedCount === 1 ? '' : 's'}</span>` : ''}
                ${hasOverride && !j.is_app_managed ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-800 text-slate-300 border border-slate-700">Manual</span>` : ''}
                ${pmLabel ? `<span class="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300">PM: ${escCoreHtml(pmLabel)}</span>` : ''}
              </div>
            </div>
            ${isAdmin ? `
              <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" onclick="openJobEditorModal('${safeJobIdJs}')"
                  class="px-2.5 py-1.5 rounded-lg bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 border border-indigo-500/40 font-bold text-[11px] transition">
                  Edit
                </button>
                <button
                  type="button"
                  id="btnToggleJobActive_${safeJobIdAttr}"
                  onclick="toggleAdminJobActiveStatus('${safeJobIdJs}')"
                  class="px-2.5 py-1.5 rounded-lg font-bold text-[11px] transition disabled:opacity-50 ${isActive ? 'bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40' : 'bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/40'}">
                  ${isActive ? 'Inactive' : 'Active'}
                </button>
              </div>
            ` : ''}
          </div>
        `;
      }).join('') || `<p class="text-xs text-slate-500 py-3 text-center">No jobs match this filter.</p>`;
    }

    function renderAdminCostCodesListOnly() {
      const ccListEl = document.getElementById('adminCostCodesList');
      if (!ccListEl) return;

      const isAdmin = currentRole === 'admin';
      const allCodes = (state.costCodes || []).map(normalizeCostCodeRecord);
      const projActive = allCodes.filter(c => c.active !== false && c.category === 'project');
      const glActive = allCodes.filter(c => c.active !== false && c.category === 'office_shop');
      const inactiveCodes = allCodes.filter(c => c.active === false);
      const commonCount = projActive.filter(c => c.is_common).length;

      const countBadge = document.getElementById('adminCostCodesCountBadge');
      if (countBadge) {
        countBadge.textContent = `${projActive.length} Project (${commonCount} Common) • ${glActive.length} Office/Shop • ${inactiveCodes.length} Inactive`;
      }

      const pillsEl = document.getElementById('adminCostCodesFilterPills');
      if (pillsEl) {
        const pillClass = (key, activeColor) =>
          adminCostCodeFilter === key
            ? `px-2.5 py-1 rounded-lg text-[11px] font-bold ${activeColor} shadow`
            : 'px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-900 text-slate-400 hover:text-white border border-slate-700';

        pillsEl.innerHTML = `
          <button type="button" onclick="setAdminCostCodeFilter('project')" class="${pillClass('project', 'bg-emerald-600 text-white')}">
            Project (${projActive.length})
          </button>
          <button type="button" onclick="setAdminCostCodeFilter('office_shop')" class="${pillClass('office_shop', 'bg-sky-600 text-white')}">
            Office / Shop (${glActive.length})
          </button>
          <button type="button" onclick="setAdminCostCodeFilter('inactive')" class="${pillClass('inactive', 'bg-amber-600 text-slate-950')}">
            Inactive (${inactiveCodes.length})
          </button>
          <button type="button" onclick="setAdminCostCodeFilter('all')" class="${pillClass('all', 'bg-indigo-600 text-white')}">
            All (${allCodes.length})
          </button>
        `;
      }

      const q = (adminCostCodeSearchQuery || '').toLowerCase();
      const filtered = allCodes.filter(c => {
        if (adminCostCodeFilter === 'project' && (c.active === false || c.category !== 'project')) return false;
        if (adminCostCodeFilter === 'office_shop' && (c.active === false || c.category !== 'office_shop')) return false;
        if (adminCostCodeFilter === 'inactive' && c.active !== false) return false;
        if (q) {
          const hay = `${c.sage_cost_code || ''} ${c.name || ''} ${c.category || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const sorted = [
        ...window.sortCostCodesNumeric(filtered.filter(c => c.active !== false && c.is_common)),
        ...window.sortCostCodesNumeric(filtered.filter(c => c.active !== false && !c.is_common)),
        ...window.sortCostCodesNumeric(filtered.filter(c => c.active === false))
      ];

      ccListEl.innerHTML = sorted.map(c => {
        const isActive = c.active !== false;
        const safeIdJs = escCoreJsArg(c.id);
        return `
          <div class="flex justify-between items-center gap-2 bg-slate-900 border border-slate-800 ${isActive ? '' : 'opacity-65'} px-3 py-2 rounded-xl text-xs">
            <div class="min-w-0 flex-1 space-y-1">
              <div class="text-white font-semibold truncate">${escCoreHtml(formatCostCodeLabel(c))}</div>
              <div class="flex flex-wrap items-center gap-1">
                ${c.category === 'office_shop'
                  ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-sky-500/20 text-sky-300">Office/Shop</span>`
                  : `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-800 text-slate-300">Project</span>`
                }
                ${c.requires_sub_input
                  ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-500/20 text-indigo-300 border border-indigo-500/40">Sub: ${escCoreHtml(c.sub_input_placeholder || 'Equipment Number')}</span>`
                  : ''
                }
                ${!isActive ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-300">Inactive</span>` : ''}
              </div>
            </div>
            ${isAdmin ? `
              <div class="flex items-center gap-1 shrink-0">
                ${isActive ? `
                  <button type="button" onclick="toggleAdminCostCodeCommon('${safeIdJs}')" title="Toggle Common (Top of Dropdown)"
                    class="px-2 py-1.5 rounded-lg font-bold text-[10px] transition ${c.is_common ? 'bg-emerald-500/25 text-emerald-300 border border-emerald-500/50' : 'bg-slate-800 hover:bg-slate-700 text-slate-400 border border-slate-700'}">
                    ${c.is_common ? '★ Common' : 'Common'}
                  </button>
                ` : ''}
                <button type="button" onclick="openCostCodeEditorModal('${safeIdJs}')"
                  class="px-2 py-1.5 rounded-lg bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 border border-indigo-500/40 font-bold text-[10px] transition">
                  Edit
                </button>
                <button type="button" onclick="toggleAdminCostCodeActive('${safeIdJs}')"
                  class="px-2 py-1.5 rounded-lg font-bold text-[10px] transition ${isActive ? 'bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40' : 'bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/40'}">
                  ${isActive ? 'Inactive' : 'Active'}
                </button>
              </div>
            ` : ''}
          </div>
        `;
      }).join('') || `<p class="text-xs text-slate-500 py-3 text-center">No cost codes match this filter.</p>`;
    }


    // =========================================================================
    // ADMIN STORAGE ORPHAN AUDIT (receipts & company-documents buckets)
    // =========================================================================
    let storageOrphanAuditState = {
      loading: false,
      purging: false,
      error: '',
      summary: null,
      orphans: [],
      lastScannedAt: null
    };

    function formatOrphanBytes(bytes) {
      const n = Number(bytes || 0);
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    }

    window.renderStorageOrphanAuditCard = function renderStorageOrphanAuditCard() {
      const host = document.getElementById('adminPage_supabase_sage');
      if (!host) return;

      let card = document.getElementById('actStorageOrphanAuditCard');
      if (!card) {
        card = document.createElement('div');
        card.id = 'actStorageOrphanAuditCard';
        card.className = 'bg-slate-800 border border-slate-700 rounded-2xl p-5 space-y-4';
        host.appendChild(card);
      }

      const st = storageOrphanAuditState;
      const sum = st.summary;
      const totalOrphans = sum ? (Number(sum.receipts_orphans || 0) + Number(sum.docs_orphans || 0)) : 0;
      const totalOrphanBytes = sum ? (Number(sum.receipts_orphan_bytes || 0) + Number(sum.docs_orphan_bytes || 0)) : 0;

      let resultHtml = '';
      if (st.error) {
        resultHtml = `<div class="p-3 rounded-xl bg-amber-950/50 border border-amber-500/40 text-xs text-amber-200">${escCoreHtml(st.error)}</div>`;
      } else if (sum) {
        const listHtml = st.orphans.length > 0
          ? `<div class="max-h-56 overflow-y-auto space-y-1.5 pr-1">` +
            st.orphans.map(o => `
              <div class="p-2 rounded-lg bg-slate-950/80 border border-slate-800 flex items-center justify-between gap-2 text-[11px]">
                <div class="min-w-0 flex-1">
                  <span class="px-1.5 py-0.5 rounded font-mono text-[10px] font-bold mr-1.5 ${
                    o.bucket_id === 'receipts'
                      ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                      : 'bg-indigo-500/15 text-indigo-300 border border-indigo-500/30'
                  }">${escCoreHtml(o.bucket_id)}</span>
                  <span class="font-mono text-slate-200 break-all">${escCoreHtml(o.name)}</span>
                </div>
                <span class="font-mono text-slate-400 shrink-0">${escCoreHtml(formatOrphanBytes(o.size_bytes))}</span>
              </div>
            `).join('') +
            `</div>`
          : `<div class="p-3 rounded-xl bg-emerald-950/40 border border-emerald-500/30 text-xs text-emerald-300 font-semibold text-center">No orphaned files found (60+ min age threshold). Both buckets are clean.</div>`;

        resultHtml = `
          <div class="grid grid-cols-2 gap-2.5 text-xs">
            <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800">
              <div class="text-[10px] font-bold uppercase text-slate-400">receipts Bucket</div>
              <div class="text-sm font-mono font-bold text-white mt-0.5">${Number(sum.receipts_orphans || 0)} orphan${Number(sum.receipts_orphans || 0) === 1 ? '' : 's'}</div>
              <div class="text-[11px] font-mono text-slate-400">${Number(sum.receipts_total || 0)} total • ${escCoreHtml(formatOrphanBytes(sum.receipts_orphan_bytes))}</div>
            </div>
            <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800">
              <div class="text-[10px] font-bold uppercase text-slate-400">company-documents</div>
              <div class="text-sm font-mono font-bold text-white mt-0.5">${Number(sum.docs_orphans || 0)} orphan${Number(sum.docs_orphans || 0) === 1 ? '' : 's'}</div>
              <div class="text-[11px] font-mono text-slate-400">${Number(sum.docs_total || 0)} total • ${escCoreHtml(formatOrphanBytes(sum.docs_orphan_bytes))}</div>
            </div>
          </div>
          ${listHtml}
        `;
      }

      card.innerHTML = `
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 class="text-base font-bold text-white">Storage Orphan Audit</h2>
            <p class="text-xs text-slate-400 mt-0.5">Finds unreferenced files (60+ min old) in <code class="text-slate-300">receipts</code> and <code class="text-slate-300">company-documents</code> Storage buckets.</p>
          </div>
          ${st.lastScannedAt ? `<span class="text-[10px] font-mono text-slate-400">Scanned ${escCoreHtml(st.lastScannedAt)}</span>` : ''}
        </div>
        <div class="flex flex-wrap gap-2">
          <button type="button" onclick="runStorageOrphanAudit()" ${st.loading || st.purging ? 'disabled' : ''}
            class="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs shadow transition">
            ${st.loading ? 'Scanning...' : 'Scan Storage Orphans (Dry Run)'}
          </button>
          ${totalOrphans > 0 ? `
            <button type="button" onclick="purgeStorageOrphans()" ${st.loading || st.purging ? 'disabled' : ''}
              class="px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs shadow transition">
              ${st.purging ? 'Purging...' : `Purge ${st.orphans.length} Orphan${st.orphans.length === 1 ? '' : 's'} (${escCoreHtml(formatOrphanBytes(totalOrphanBytes))})`}
            </button>
          ` : ''}
        </div>
        ${resultHtml}
      `;
    };

    window.runStorageOrphanAudit = async function runStorageOrphanAudit() {
      if (currentRole !== 'admin') {
        showSimpleToast('Only Administrators can run Storage Orphan Audit.', true);
        return;
      }
      if (!supabaseClient || !isOnline) {
        storageOrphanAuditState.error = 'Must be online to scan Supabase Storage.';
        window.renderStorageOrphanAuditCard();
        return;
      }
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) {
        storageOrphanAuditState.error = 'Session expired — sign in again.';
        window.renderStorageOrphanAuditCard();
        return;
      }

      storageOrphanAuditState.loading = true;
      storageOrphanAuditState.error = '';
      window.renderStorageOrphanAuditCard();

      try {
        const { data, error } = await supabaseClient.rpc('act_audit_storage_orphans', {
          p_session_token: token,
          p_min_age_minutes: 60
        });
        if (error) throw error;
        if (!data || data.ok !== true) throw new Error(data?.error || 'Audit denied.');

        storageOrphanAuditState.summary = data.summary || null;
        storageOrphanAuditState.orphans = Array.isArray(data.orphans) ? data.orphans : [];
        storageOrphanAuditState.lastScannedAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      } catch (err) {
        storageOrphanAuditState.error = err?.message || 'Storage orphan audit failed.';
      } finally {
        storageOrphanAuditState.loading = false;
        window.renderStorageOrphanAuditCard();
      }
    };

    window.purgeStorageOrphans = async function purgeStorageOrphans() {
      if (currentRole !== 'admin') return;
      const list = storageOrphanAuditState.orphans || [];
      if (!list.length || !supabaseClient || !isOnline) return;

      if (!confirm(`Permanently delete ${list.length} orphaned file(s) from Supabase Storage? This cannot be undone.`)) {
        return;
      }

      storageOrphanAuditState.purging = true;
      storageOrphanAuditState.error = '';
      window.renderStorageOrphanAuditCard();

      try {
        const byBucket = { receipts: [], 'company-documents': [] };
        list.forEach(o => {
          if (byBucket[o.bucket_id] && o.name) byBucket[o.bucket_id].push(o.name);
        });

        let removed = 0;
        for (const [bucket, paths] of Object.entries(byBucket)) {
          for (let i = 0; i < paths.length; i += 50) {
            const slice = paths.slice(i, i + 50);
            const { error } = await supabaseClient.storage.from(bucket).remove(slice);
            if (error) throw new Error(`${bucket}: ${error.message}`);
            removed += slice.length;
          }
        }

        showSimpleToast(`Purged ${removed} orphaned storage file(s).`, false);
        storageOrphanAuditState.purging = false;
        await window.runStorageOrphanAudit();
      } catch (err) {
        storageOrphanAuditState.purging = false;
        storageOrphanAuditState.error = err?.message || 'Storage purge failed.';
        window.renderStorageOrphanAuditCard();
      }
    };

    // Initialize Supabase synchronously for downstream modules, then boot data after receipt modules load
    initSupabaseClient();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        installReceiptsAccessGuard();
        syncSideMenuLabels();
        window.renderStorageOrphanAuditCard();
      });
    } else {
      installReceiptsAccessGuard();
      syncSideMenuLabels();
      window.renderStorageOrphanAuditCard();
    }

    window._actBootReadyPromise = Promise.resolve().then(async () => {
      state = await loadStateFromDB();
      if (isOnline && window.getActSessionToken() && typeof window.flushOfflineReceiptsQueue === 'function') {
        await window.flushOfflineReceiptsQueue(false);
      }
      installReceiptsAccessGuard();
      syncSideMenuLabels();
      renderAll();
      return state;
    });


// =========================================================================
// THROTTLED FOREGROUND MASTER-DATA REFRESH (jobs, employees, cost_codes, cards)
// =========================================================================
(function initActMasterDataForegroundRefresh() {
  const MASTER_REFRESH_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes
  let lastMasterRefreshAt = 0;
  let masterRefreshInFlight = false;

  window._markActMasterDataFresh = function _markActMasterDataFresh() {
    lastMasterRefreshAt = Date.now();
  };

  window.addEventListener('act:logout', () => {
    lastMasterRefreshAt = 0;
  });

  window.refreshActMasterDataIfStale = async function refreshActMasterDataIfStale(force = false) {
    if (masterRefreshInFlight) return false;
    if (!force && lastMasterRefreshAt > 0 && (Date.now() - lastMasterRefreshAt) < MASTER_REFRESH_COOLDOWN_MS) return false;
    if (typeof isOnline === 'undefined' || !isOnline) return false;
    const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
    if (!token || typeof supabaseClient === 'undefined' || !supabaseClient) return false;
    if (typeof fetchAllSupabaseRows !== 'function' || typeof state === 'undefined' || !state) return false;

    const reqEpoch = window._actAuthEpoch;
    masterRefreshInFlight = true;
    try {
      const [empRes, cardRes, jobRes, ccRes, syncRes] = await Promise.all([
        fetchAllSupabaseRows('employees', {
          select: window.SAFE_EMPLOYEE_COLUMNS,
          orders: [{ column: 'full_name', ascending: true }]
        }),
        fetchAllSupabaseRows('cards', {
          orders: [{ column: 'id', ascending: true }]
        }),
        fetchAllSupabaseRows('jobs', {
          orders: [{ column: 'name', ascending: true }]
        }),
        fetchAllSupabaseRows('cost_codes', {
          orders: [{ column: 'sage_cost_code', ascending: true, nullsFirst: false }, { column: 'name', ascending: true }]
        }),
        supabaseClient.from('sync_status').select('id, last_run_at, ok, message').eq('id', 'sage').maybeSingle()
      ]);

      const liveToken = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (reqEpoch !== window._actAuthEpoch || liveToken !== token) {
        return false;
      }

      let changed = false;
      if (!empRes.error && Array.isArray(empRes.data)) {
        state.employees = typeof stripSensitiveEmployeeFields === 'function'
          ? empRes.data.map(stripSensitiveEmployeeFields)
          : empRes.data;
        changed = true;
      }
      if (!cardRes.error && Array.isArray(cardRes.data)) {
        state.cards = cardRes.data;
        changed = true;
      }
      if (!jobRes.error && Array.isArray(jobRes.data)) {
        state.allJobs = typeof normalizeJobRecord === 'function'
          ? jobRes.data.map(normalizeJobRecord)
          : jobRes.data;
        if (typeof rebuildActiveLaborJobsList === 'function') rebuildActiveLaborJobsList(state);
        changed = true;
      }
      if (!ccRes.error && Array.isArray(ccRes.data)) {
        state.costCodes = typeof normalizeCostCodeRecord === 'function'
          ? ccRes.data.map(normalizeCostCodeRecord)
          : ccRes.data;
        changed = true;
      }
      if (!syncRes.error && syncRes.data) {
        state.sageSyncStatus = syncRes.data;
        window._actSageSyncStatus = syncRes.data;
        changed = true;
      }

      if (changed) {
        lastMasterRefreshAt = Date.now();
        await persistStateToIndexedDb();
        if (reqEpoch !== window._actAuthEpoch) return false;
        if (typeof updateSageSyncStatusBadges === 'function') updateSageSyncStatusBadges();
        if (typeof updateTopBarIndicators === 'function') updateTopBarIndicators();
        window.dispatchEvent(new CustomEvent('act:master-data-refreshed'));
      }
      return changed;
    } catch (e) {
      console.warn('Background master-data refresh warning:', e);
      return false;
    } finally {
      masterRefreshInFlight = false;
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      window.refreshActMasterDataIfStale(false).catch(() => {});
    }
  });
  window.addEventListener('online', () => {
    window.refreshActMasterDataIfStale(false).catch(() => {});
  });
})();
