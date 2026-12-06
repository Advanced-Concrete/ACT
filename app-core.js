// =========================================================================
// ACT MASTER - APP CORE (app-core.js)
// Shared core infrastructure: Gemini API client, Fullscreen Zoom viewer,
// Paginated Supabase & IndexedDB storage (zero 1,000-row truncation),
// Auth/Navigation, Roster/Jobs/Cost Codes.
// Receipt OCR, UI & Exports live in receipts-engine.js, receipts-ui.js,
// and receipts-export.js.
// =========================================================================

    // GEMINI API KEY (Managed by Admin via UI)
    const GEMINI_API_KEY = "";
    const STRICT_OCR_MODEL = 'gemini-4-hydrogen';

    if (window.pdfjsLib) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    }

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

    function escCoreHtml(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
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
              'x-fieldops-code': '@dvc0ncr3te!'
            }
          }
        });
      };
      window.supabase._wrappedWithShopCode = true;
    }

    try {
      const cachedKey = localStorage.getItem('fieldops_canvas_key');
      if (cachedKey && cachedKey.startsWith('AQAb8')) {
        localStorage.removeItem('fieldops_canvas_key');
      }
    } catch (e) {}

    function getCleanApiKey() {
      const stored = (typeof state !== 'undefined' && state && state.ocrApiKey) || localStorage.getItem('fieldops_canvas_key');
      const source = ((stored && stored.trim()) ? stored : GEMINI_API_KEY || '').trim();
      if (!source) return '';
      const aizaMatch = source.match(/AIza[0-9A-Za-z_\-]{35}/);
      if (aizaMatch) return aizaMatch[0];
      const aqMatch = source.match(/AQ\.[0-9A-Za-z._\-]+/);
      if (aqMatch) return aqMatch[0];
      return source.replace(/[^a-zA-Z0-9._\-]/g, '');
    }

    let cachedWorkingModel = null;
    let cachedHydrogenModel = null;

    async function postGeminiModelRequest(modelName, cleanPayload, key, timeoutMs = 20000) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(key)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cleanPayload),
          signal: controller.signal
        });
        clearTimeout(timer);

        const data = await resp.json().catch(() => ({}));
        if (resp.ok && data?.candidates?.length) {
          return { ok: true, status: resp.status, data, model: modelName };
        }
        return {
          ok: false,
          status: resp.status,
          errorReason: `${modelName}: ${data?.error?.message || 'HTTP ' + resp.status}`
        };
      } catch (fetchErr) {
        clearTimeout(timer);
        const msg = fetchErr.name === 'AbortError' ? `Timed out (${Math.round(timeoutMs / 1000)}s)` : (fetchErr.message || 'Network error');
        return { ok: false, status: 0, errorReason: `${modelName}: ${msg}` };
      }
    }

    async function callGeminiWithFallback(payload, options = {}) {
      try {
        const key = getCleanApiKey();
        if (!key) {
          return { ok: false, errorReason: 'No API Key configured. Please paste and save your Gemini API Key.' };
        }

        const strictHydrogen = Boolean(options && options.strictHydrogen);

        const cleanPayload = { ...payload };
        if (cleanPayload.generationConfig) {
          cleanPayload.generationConfig = { ...cleanPayload.generationConfig };
          delete cleanPayload.generationConfig.thinkingConfig;
        }

        // STRICT MODE: Receipt OCR runs exclusively on Gemini 4 Hydrogen (zero fallback to Flash)
        if (strictHydrogen) {
          const primaryModel = cachedHydrogenModel || STRICT_OCR_MODEL;
          const firstTry = await postGeminiModelRequest(primaryModel, cleanPayload, key, 20000);
          if (firstTry.ok) {
            cachedHydrogenModel = primaryModel;
            return { ok: true, data: firstTry.data, model: primaryModel };
          }

          if (firstTry.status === 404) {
            try {
              const listResp = await fetch(
                `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`
              );
              if (listResp.ok) {
                const listData = await listResp.json();
                const hydrogenModels = (listData.models || [])
                  .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
                  .map(m => m.name.replace(/^models\//, ''))
                  .filter(name => /hydrogen/i.test(name) && name !== primaryModel)
                  .sort((a, b) => ((/gemini-4/i.test(a) ? 0 : 1) - (/gemini-4/i.test(b) ? 0 : 1)));

                const errors = [firstTry.errorReason];
                for (const altHydrogen of hydrogenModels) {
                  const res = await postGeminiModelRequest(altHydrogen, cleanPayload, key, 20000);
                  if (res.ok) {
                    cachedHydrogenModel = altHydrogen;
                    return { ok: true, data: res.data, model: altHydrogen };
                  }
                  errors.push(res.errorReason);
                }

                if (hydrogenModels.length === 0) {
                  return {
                    ok: false,
                    errorReason: `Gemini 4 Hydrogen (${STRICT_OCR_MODEL}) is not available on this API key.`
                  };
                }
                return { ok: false, errorReason: errors.join(' | ') };
              }
            } catch (e) {}
          }

          return { ok: false, errorReason: firstTry.errorReason };
        }

        // STANDARD MODE (PDF Form Mapper & non-receipt helpers): prefers Hydrogen, falls back to Flash
        let candidateModels = [STRICT_OCR_MODEL, 'gemini-3.8-flash', 'gemini-2.5-flash-lite'];
        try {
          const listResp = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`
          );
          if (listResp.ok) {
            const listData = await listResp.json();
            const liveFastModels = (listData.models || [])
              .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
              .map(m => m.name.replace(/^models\//, ''))
              .filter(name => (/hydrogen/i.test(name) || /flash/i.test(name)) && !/^gemini-2\.5-flash$/i.test(name));

            if (liveFastModels.length > 0) {
              candidateModels = [...new Set([STRICT_OCR_MODEL, ...liveFastModels])];
            }
          } else {
            const errData = await listResp.json().catch(() => ({}));
            return {
              ok: false,
              errorReason: errData?.error?.message || `API Key rejected (HTTP ${listResp.status})`
            };
          }
        } catch (e) {}

        if (cachedWorkingModel && candidateModels.includes(cachedWorkingModel)) {
          candidateModels = [
            cachedWorkingModel,
            ...candidateModels.filter(m => m !== cachedWorkingModel)
          ];
        }

        const errors = [];
        for (const modelName of candidateModels) {
          const res = await postGeminiModelRequest(modelName, cleanPayload, key, 15000);
          if (res.ok) {
            cachedWorkingModel = modelName;
            return { ok: true, data: res.data, model: modelName };
          }
          errors.push(res.errorReason);
        }

        return { ok: false, errorReason: errors.join(' | ') };
      } catch (fatalErr) {
        return { ok: false, errorReason: `JS Error: ${fatalErr.message}` };
      }
    }

    // =========================================================================
    // FULLSCREEN INTERACTIVE ZOOM VIEWER
    // =========================================================================
    let zoomState = { scale: 1, x: 0, y: 0, isDragging: false, startX: 0, startY: 0, initialPinchDist: null, initialScale: 1, lastTap: 0 };

    function openFullscreenZoom(imgSrc) {
      if (!imgSrc) return;
      const modal = document.getElementById('fullscreenZoomModal');
      const img = document.getElementById('fullscreenZoomImg');
      img.src = imgSrc;
      modal.classList.remove('hidden');
      img.onload = () => {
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
      };
    }

    function closeFullscreenZoom() {
      document.getElementById('fullscreenZoomModal').classList.add('hidden');
    }

    function applyZoomTransform() {
      const img = document.getElementById('fullscreenZoomImg');
      const totalScale = (zoomState.baseFit || 1) * zoomState.scale;
      img.style.transform = `translate(${zoomState.x}px, ${zoomState.y}px) scale(${totalScale})`;
      document.getElementById('zoomLevelIndicator').textContent = `${Math.round(zoomState.scale * 100)}%`;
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

      vp.addEventListener('touchend', () => {
        zoomState.isDragging = false;
        zoomState.initialPinchDist = null;
      });
    })();

    // =========================================================================
    // OCR API KEY ADMIN SETUP
    // =========================================================================
    function renderOcrKeyPage() {
      const current = getCleanApiKey();
      const statusEl = document.getElementById('pageKeyStatusText');
      if (statusEl) {
        if (current) {
          statusEl.textContent = `${current.slice(0, 6)}...${current.slice(-4)} (${current.length} chars — Saved)`;
          statusEl.className = 'text-emerald-300 font-mono font-bold';
        } else {
          statusEl.textContent = 'Not Configured';
          statusEl.className = 'text-amber-300 font-mono font-bold';
        }
      }
      const inputEl = document.getElementById('canvasKeyInput');
      if (inputEl) inputEl.value = current;
    }

    function toggleApiKeyVisibility() {
      const inputEl = document.getElementById('canvasKeyInput');
      const btnEl = document.getElementById('btnToggleKeyVis');
      if (!inputEl || !btnEl) return;
      inputEl.type = inputEl.type === 'password' ? 'text' : 'password';
      btnEl.textContent = inputEl.type === 'password' ? 'Show' : 'Hide';
    }

    function toggleSbKeyVisibility() {
      const inputEl = document.getElementById('sbKeyInput');
      const btnEl = document.getElementById('btnToggleSbKeyVis');
      if (!inputEl || !btnEl) return;
      inputEl.type = inputEl.type === 'password' ? 'text' : 'password';
      btnEl.textContent = inputEl.type === 'password' ? 'Show' : 'Hide';
    }

    async function saveCanvasKey() {
      const val = document.getElementById('canvasKeyInput').value.trim();
      state.ocrApiKey = val;
      cachedWorkingModel = null;
      cachedHydrogenModel = null;
      try { localStorage.setItem('fieldops_canvas_key', val); } catch (e) {}

      if (supabaseClient && isOnline) {
        try {
          await supabaseClient.from('app_settings').upsert({
            id: 'global',
            ocr_api_key: val,
            updated_at: new Date().toISOString()
          });
        } catch (e) {}
      }

      await saveState();
      updateTopBarIndicators();
      renderOcrKeyPage();
      if (!val) {
        const out = document.getElementById('keyDiagnosticResult');
        if (out) out.innerHTML = `<div class="p-3 rounded-xl bg-amber-950 border border-amber-500 text-amber-200 font-semibold">API key cleared. Please enter a valid Gemini API key for OCR scanning.</div>`;
        return;
      }
      testActiveKeyConnection();
    }

    async function clearSavedApiKey() {
      state.ocrApiKey = '';
      cachedWorkingModel = null;
      cachedHydrogenModel = null;
      try { localStorage.removeItem('fieldops_canvas_key'); } catch (e) {}

      if (supabaseClient && isOnline) {
        try {
          await supabaseClient.from('app_settings').upsert({
            id: 'global',
            ocr_api_key: '',
            updated_at: new Date().toISOString()
          });
        } catch (e) {}
      }

      const inputEl = document.getElementById('canvasKeyInput');
      if (inputEl) inputEl.value = '';
      await saveState();
      updateTopBarIndicators();
      renderOcrKeyPage();
      const out = document.getElementById('keyDiagnosticResult');
      if (out) out.innerHTML = `<div class="p-3 rounded-xl bg-slate-900 border border-slate-700 text-slate-300">Saved API key removed from cloud & device.</div>`;
      showSimpleToast('OCR API Key Removed', true);
    }

    async function testActiveKeyConnection() {
      const out = document.getElementById('keyDiagnosticResult');
      if (!out) return;
      out.innerHTML = `<p class="text-indigo-300 animate-pulse">Verifying Gemini 4 Hydrogen OCR connection...</p>`;
      const res = await callGeminiWithFallback({
        contents: [{ role: 'user', parts: [{ text: 'Return JSON: {"ok":true}' }] }]
      }, { strictHydrogen: true });
      out.innerHTML = res.ok
        ? `<div class="p-3 rounded-xl bg-emerald-950 border border-emerald-500 text-emerald-200 font-semibold">✓ OCR API Key Verified & Ready! (Model: ${escCoreHtml(res.model || STRICT_OCR_MODEL)})</div>`
        : `<div class="p-3 rounded-xl bg-red-950 border border-red-500 text-red-200">Error: ${escCoreHtml(res.errorReason)}</div>`;
    }

    // =========================================================================
    // STORAGE ENGINE: HYBRID SUPABASE + INDEXEDDB (PAGINATED / CHUNKED)
    // =========================================================================
    const DB_NAME = 'FieldOps_Canvas_DB_v1';
    const STORE_NAME = 'app_state';

    function resolveCoreEmployeeRole(emp) {
      if (!emp) return 'crew';
      try {
        const raw = localStorage.getItem('fieldops_roles_pm_meta');
        if (raw) {
          const meta = JSON.parse(raw);
          const saved = meta?.empRoles?.[emp.id] || meta?.empRoles?.[emp.full_name];
          if (saved && saved.role && (saved.role !== 'crew' || saved.explicitly_saved)) {
            return saved.role;
          }
        }
      } catch (e) {}

      const r = (emp.role || '').toLowerCase().trim();
      if (r === 'admin' || r === 'pm' || r === 'supervisor') return r;
      return 'crew';
    }

    function getDefaultRosterState() {
      return { jobs: [], allJobs: [], costCodes: [], employees: [], cards: [], statementLines: [], offlineQueue: [], ocrApiKey: '' };
    }

    function ensurePreloadedRoster(loadedState) {
      if (!loadedState || typeof loadedState !== 'object') return getDefaultRosterState();
      if (!Array.isArray(loadedState.employees)) loadedState.employees = [];
      if (!Array.isArray(loadedState.cards)) loadedState.cards = [];

      loadedState.employees.forEach(e => {
        if (!e.pin) e.pin = '1234';
        if (typeof e.active !== 'boolean') e.active = true;
        e.role = resolveCoreEmployeeRole(e);
      });

      if (!Array.isArray(loadedState.jobs)) loadedState.jobs = [];
      if (!Array.isArray(loadedState.allJobs) || loadedState.allJobs.length === 0) {
        loadedState.allJobs = loadedState.jobs.map(j => ({ ...j, active: j.active !== false }));
      } else {
        loadedState.allJobs.forEach(j => {
          if (typeof j.active !== 'boolean') j.active = true;
        });
      }
      loadedState.jobs = loadedState.allJobs.filter(j => j.active !== false);
      if (!Array.isArray(loadedState.costCodes)) loadedState.costCodes = [];
      if (!Array.isArray(loadedState.statementLines)) loadedState.statementLines = [];
      if (!Array.isArray(loadedState.offlineQueue)) loadedState.offlineQueue = [];
      if (typeof loadedState.ocrApiKey !== 'string') {
        loadedState.ocrApiKey = localStorage.getItem('fieldops_canvas_key') || '';
      }
      return loadedState;
    }

    let state = getDefaultRosterState();
    let supabaseClient = null;
    let currentRole = 'crew';
    let currentAdminPage = 'reconcile';
    let adminFilter = 'all';
    let isOnline = navigator.onLine !== false;
    let activeCrewEmployeeId = null;
    let toastTimer = null;
    let pendingSingleLineSaveTimer = null;
    let pendingSingleLineItem = null;

    function openDatabase() {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = e => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
        };
        req.onsuccess = e => resolve(e.target.result);
        req.onerror = e => reject(e.target.error);
      });
    }

    function initSupabaseClient() {
      const DEFAULT_SB_URL = "https://vvrhtbhpzkvslwqrhsam.supabase.co";
      const DEFAULT_SB_KEY = "sb_publishable_RnNFl0h-qmZOqoSFJgvO8w_kmzbv9zk";

      const url = (localStorage.getItem("fieldops_sb_url") || DEFAULT_SB_URL).trim();
      const key = (localStorage.getItem("fieldops_sb_key") || DEFAULT_SB_KEY).trim();

      const urlInp = document.getElementById("sbUrlInput");
      const keyInp = document.getElementById("sbKeyInput");
      if (urlInp && !urlInp.value) urlInp.value = url;
      if (keyInp && !keyInp.value) keyInp.value = key;

      if (url && key && window.supabase) {
        try {
          supabaseClient = window.supabase.createClient(url, key, {
            global: {
              headers: {
                'x-fieldops-code': '@dvc0ncr3te!'
              }
            }
          });
          return true;
        } catch (e) {
          supabaseClient = null;
          return false;
        }
      }
      supabaseClient = null;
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
      let totalCount = null;
      let pages = 0;
      const maxPages = Math.ceil(maxRows / pageSize) + 5;

      while (pages < maxPages && collected.length < maxRows) {
        pages++;
        let query = supabaseClient
          .from(table)
          .select(selectCols, pages === 1 ? { count: 'exact' } : undefined);

        if (applyFilter) query = applyFilter(query);

        let hasIdOrder = false;
        for (const ord of orders) {
          if (ord.column === 'id') hasIdOrder = true;
          const ordOpts = { ascending: ord.ascending !== false };
          if (typeof ord.nullsFirst === 'boolean') ordOpts.nullsFirst = ord.nullsFirst;
          query = query.order(ord.column, ordOpts);
        }
        if (!hasIdOrder) {
          query = query.order('id', { ascending: true });
        }

        const { data, error, count } = await query.range(from, from + pageSize - 1);
        if (error) return { data: null, error };
        if (pages === 1 && typeof count === 'number') totalCount = count;

        const batch = Array.isArray(data) ? data : [];
        if (batch.length === 0) break;

        for (const row of batch) {
          if (row && row.id !== undefined && row.id !== null) {
            const key = String(row.id);
            if (seenIds.has(key)) continue;
            seenIds.add(key);
          }
          collected.push(row);
        }

        from += batch.length;
        if (totalCount !== null) {
          if (from >= totalCount) break;
        } else if (batch.length < pageSize) {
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

    async function saveSupabaseCredentials() {
      const url = document.getElementById('sbUrlInput').value.trim();
      const key = document.getElementById('sbKeyInput').value.trim();
      const diag = document.getElementById('sbDiagnosticResult');
      try {
        localStorage.setItem('fieldops_sb_url', url);
        localStorage.setItem('fieldops_sb_key', key);
      } catch (e) {}

      if (initSupabaseClient()) {
        if (diag) diag.innerHTML = `<p class="text-indigo-300 animate-pulse">Connecting & syncing tables with Supabase...</p>`;
        await saveState();
        const ok = await pullFromSupabase(true);
        if (diag) {
          diag.innerHTML = ok
            ? `<div class="p-3 rounded-xl bg-emerald-950 border border-emerald-500 text-emerald-200 font-semibold">✓ Connected to Supabase! Employees, Cards, Jobs, Cost Codes & Receipts synced.</div>`
            : `<div class="p-3 rounded-xl bg-amber-950 border border-amber-500 text-amber-200 font-semibold">Connected, but check your Supabase SQL policies.</div>`;
        }
      } else {
        updateTopBarIndicators();
        if (diag) diag.innerHTML = `<div class="p-3 rounded-xl bg-slate-900 border border-slate-700 text-slate-300">Supabase credentials cleared. Operating in Local IndexedDB mode.</div>`;
        showSimpleToast('Local IndexedDB Mode Active', true);
      }
    }

    async function ensureReceiptUploadedToStorage(itemId, imageStr) {
      if (!supabaseClient || !isOnline || !imageStr) return imageStr;
      if (!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(imageStr)) return imageStr;
      try {
        const res = await fetch(imageStr);
        const blob = await res.blob();
        const filePath = `receipt_${itemId}_${Date.now()}.jpg`;
        const { error } = await supabaseClient.storage
          .from('receipts')
          .upload(filePath, blob, { contentType: 'image/jpeg', upsert: true });
        if (error) return imageStr;

        const { data: pub } = supabaseClient.storage.from('receipts').getPublicUrl(filePath);
        return pub?.publicUrl || imageStr;
      } catch (e) {
        return imageStr;
      }
    }

    async function deleteSupabaseRecord(table, id) {
      if (!supabaseClient || !isOnline || !id) return;
      try {
        await supabaseClient.from(table).delete().eq('id', id);
      } catch (e) {}
    }

    function mapStatementLineForSupabase(s) {
      return {
        id: s.id,
        post_date: s.post_date || null,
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
        receipt_image: s.receipt_image || null
      };
    }

    async function saveSingleStatementLine(item) {
      if (!item) return;
      try {
        const db = await openDatabase();
        db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(state, 'main');
      } catch (e) {}

      if (!supabaseClient || !isOnline) return;

      try {
        if (item.receipt_image && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(item.receipt_image)) {
          item.receipt_image = await ensureReceiptUploadedToStorage(item.id, item.receipt_image);
        }
        await supabaseClient
          .from('statement_lines')
          .upsert(mapStatementLineForSupabase(item));
      } catch (err) {
        console.warn('Single receipt sync warning:', err);
      }
    }

    function scheduleSingleLineSave(item, immediate = false) {
      if (pendingSingleLineSaveTimer) {
        clearTimeout(pendingSingleLineSaveTimer);
        pendingSingleLineSaveTimer = null;
      }
      pendingSingleLineItem = item;
      if (immediate) {
        const toSave = pendingSingleLineItem;
        pendingSingleLineItem = null;
        saveSingleStatementLine(toSave);
      } else {
        pendingSingleLineSaveTimer = setTimeout(() => {
          pendingSingleLineSaveTimer = null;
          const toSave = pendingSingleLineItem;
          pendingSingleLineItem = null;
          if (toSave) {
            renderAll();
            saveSingleStatementLine(toSave);
          }
        }, 350);
      }
    }

    function flushPendingSingleLineSave() {
      if (pendingSingleLineSaveTimer) {
        clearTimeout(pendingSingleLineSaveTimer);
        pendingSingleLineSaveTimer = null;
      }
      if (pendingSingleLineItem) {
        const toSave = pendingSingleLineItem;
        pendingSingleLineItem = null;
        renderAll();
        saveSingleStatementLine(toSave);
      }
    }

    async function loadStateFromDB() {
      let localState = getDefaultRosterState();
      try {
        const db = await openDatabase();
        localState = await new Promise(resolve => {
          const req = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get('main');
          req.onsuccess = () => resolve(ensurePreloadedRoster(req.result));
          req.onerror = () => resolve(getDefaultRosterState());
        });
      } catch (e) {}

      if (initSupabaseClient() && isOnline) {
        try {
          try { await supabaseClient.rpc('sync_sage_master_to_app'); } catch (e) {}

          const [empRes, cardRes, jobRes, ccRes, stmtRes, cfgRes] = await Promise.all([
            fetchAllSupabaseRows('employees', {
              orders: [{ column: 'full_name', ascending: true }]
            }),
            fetchAllSupabaseRows('cards', {
              orders: [{ column: 'id', ascending: true }]
            }),
            fetchAllSupabaseRows('jobs', {
              orders: [{ column: 'name', ascending: true }]
            }),
            fetchAllSupabaseRows('cost_codes', {
              filter: q => q.eq('active', true),
              orders: [{ column: 'name', ascending: true }]
            }),
            fetchAllSupabaseRows('statement_lines', {
              orders: [{ column: 'post_date', ascending: false, nullsFirst: false }]
            }),
            supabaseClient.from('app_settings').select('ocr_api_key').eq('id', 'global').maybeSingle()
          ]);

          if (!empRes.error && empRes.data?.length) localState.employees = empRes.data;
          if (!cardRes.error && cardRes.data?.length) localState.cards = cardRes.data;
          if (!jobRes.error && jobRes.data) {
            localState.allJobs = jobRes.data.map(j => ({ ...j, active: j.active !== false }));
            localState.jobs = localState.allJobs.filter(j => j.active !== false);
            try {
              const rawMeta = localStorage.getItem('fieldops_roles_pm_meta');
              const meta = rawMeta ? JSON.parse(rawMeta) : { v3_fixed: true, empRoles: {}, jobPms: {} };
              meta.jobPms = meta.jobPms || {};
              localState.allJobs.forEach(j => {
                if (j.pm_name) {
                  const entry = { pm_name: j.pm_name, pm_email: j.pm_email || '', pm_employee_id: j.pm_employee_id || '' };
                  meta.jobPms[j.id] = entry;
                  meta.jobPms[j.name] = entry;
                }
              });
              localStorage.setItem('fieldops_roles_pm_meta', JSON.stringify(meta));
            } catch (e) {}
          }
          if (!ccRes.error && ccRes.data) localState.costCodes = ccRes.data;
          if (!stmtRes.error && stmtRes.data) {
            localState.statementLines = stmtRes.data.map(row => ({
              ...row,
              amount: row.amount !== null && row.amount !== undefined ? Number(row.amount) : null,
              ocr_amount: row.ocr_amount !== null && row.ocr_amount !== undefined ? Number(row.ocr_amount) : null
            }));
          }
          if (!cfgRes.error && cfgRes.data?.ocr_api_key) {
            localState.ocrApiKey = cfgRes.data.ocr_api_key;
            try { localStorage.setItem('fieldops_canvas_key', cfgRes.data.ocr_api_key); } catch (e) {}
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
        if (showToast) showSimpleToast('Configure Supabase URL & Key First', true);
        return false;
      }
      state = await loadStateFromDB();
      try {
        const db = await openDatabase();
        db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(state, 'main');
      } catch (e) {}
      populateLoginUserDropdown();
      renderAll();
      if (showToast) showSimpleToast('Synced with Supabase Cloud', false);
      return true;
    }

    async function saveState() {
      if (!Array.isArray(state.allJobs)) state.allJobs = [];
      (state.jobs || []).forEach(j => {
        const existing = state.allJobs.find(aj => aj.id === j.id);
        if (!existing) {
          state.allJobs.push({ ...j, active: j.active !== false });
        } else {
          if (j.pm_name !== undefined) existing.pm_name = j.pm_name;
          if (j.pm_email !== undefined) existing.pm_email = j.pm_email;
          if (j.pm_employee_id !== undefined) existing.pm_employee_id = j.pm_employee_id;
        }
      });
      state.jobs = state.allJobs.filter(j => j.active !== false);
      updateTopBarIndicators();
      try {
        const db = await openDatabase();
        db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(state, 'main');
      } catch (e) {}

      if (!supabaseClient || !isOnline) return;

      // Note: statement_lines are persisted per-row / per-batch by receipts-engine.js & saveSingleStatementLine()
      // so saveState() never overwrites concurrent edits or hits bulk payload limits.
      try {
        await Promise.all([
          state.employees.length ? upsertSupabaseInChunks(
            'employees',
            state.employees.map(e => ({
              id: e.id,
              sage_emp_id: e.sage_emp_id || null,
              full_name: e.full_name,
              pin: e.pin || '1234',
              role: resolveCoreEmployeeRole(e),
              email: e.email || null,
              active: e.active !== false
            })),
            100
          ) : Promise.resolve(),

          state.cards.length ? upsertSupabaseInChunks(
            'cards',
            state.cards.map(c => ({
              id: c.id,
              last_four: c.last_four,
              assigned_employee_id: c.assigned_employee_id
            })),
            100
          ) : Promise.resolve(),

          (state.jobs.length && state.jobs.length <= 100) ? upsertSupabaseInChunks(
            'jobs',
            state.jobs.map(j => ({
              id: j.id,
              sage_job_number: j.sage_job_number || null,
              name: j.name,
              pm_employee_id: j.pm_employee_id || null,
              pm_name: j.pm_name || null,
              pm_email: j.pm_email || null,
              active: j.active !== false
            })),
            100
          ) : Promise.resolve(),

          (state.costCodes.length && state.costCodes.length <= 250) ? upsertSupabaseInChunks(
            'cost_codes',
            state.costCodes.map(c => ({
              id: c.id,
              job_id: c.job_id || null,
              sage_job_number: c.sage_job_number || null,
              sage_cost_code: c.sage_cost_code || null,
              name: c.name,
              active: true
            })),
            100
          ) : Promise.resolve()
        ]);
      } catch (err) {
        console.warn('Supabase background sync warning:', err);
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

    function normalizeOcrDate(rawDate) {
      if (!rawDate || typeof rawDate !== 'string') return null;
      const t = rawDate.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
      const isoPrefix = t.match(/^(\d{4}-\d{2}-\d{2})[T\s]/);
      if (isoPrefix) return isoPrefix[1];
      let m = t.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
      if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
      m = t.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
      if (m) {
        let yr = m[3].length === 2 ? (parseInt(m[3], 10) > 50 ? '19' : '20') + m[3] : m[3];
        return `${yr}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
      }
      return null;
    }

    function formatCurrencyKpi(num) {
      const val = Number(num || 0);
      const sign = val < 0 ? '-' : '';
      return sign + '$' + Math.abs(val).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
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

    window.getCostCodesForJob = function getCostCodesForJob(jobIdOrName) {
      if (!jobIdOrName || jobIdOrName === 'ALL' || jobIdOrName === window.NOT_LISTED_JOB_ID || window.isCustomEntryId(jobIdOrName)) {
        return [];
      }
      const job = findJobAnywhere(jobIdOrName);
      if (!job || job.isCustom) return [];
      const jobIdLower = String(job.id || '').trim().toLowerCase();
      const sageJobLower = job.sage_job_number ? String(job.sage_job_number).trim().toLowerCase() : '';

      const matching = (state.costCodes || []).filter(c => {
        const cJobId = String(c.job_id || '').trim().toLowerCase();
        const cSageJob = String(c.sage_job_number || '').trim().toLowerCase();
        if (cJobId && cJobId === jobIdLower) return true;
        if (sageJobLower && cSageJob && cSageJob === sageJobLower) return true;
        return false;
      });

      if (matching.length === 0 && supabaseClient && isOnline && !job._fetchedCodesOnce) {
        job._fetchedCodesOnce = true;
        fetchAllSupabaseRows('cost_codes', {
          filter: q => q.or(`job_id.eq.${job.id}${job.sage_job_number ? `,sage_job_number.eq.${job.sage_job_number}` : ''}`),
          orders: [{ column: 'name', ascending: true }]
        })
          .then(({ data }) => {
            if (Array.isArray(data) && data.length) {
              const existingIds = new Set((state.costCodes || []).map(c => c.id));
              data.forEach(c => {
                if (!existingIds.has(c.id)) state.costCodes.push(c);
              });
              if (typeof updateCrewCostCodeDropdown === 'function') updateCrewCostCodeDropdown();
              renderAdminView();
            }
          })
          .catch(() => {});
      }

      return matching;
    };

    // =========================================================================
    // SAGE ACCOUNTING CSV IMPORTER (JOBS, COST CODES, EMPLOYEES)
    // =========================================================================
    async function handleSageCsvImport(event, type) {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;

      const rawText = await file.text();
      const lines = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
        .split('\n').map(l => l.trim()).filter(Boolean);
      if (!lines.length) return;

      const delimiter = lines[0].includes('\t') ? '\t' : (lines[0].split(';').length > lines[0].split(',').length ? ';' : ',');
      const rows = lines.map(l => splitCsvRow(l, delimiter));

      const firstRowLower = rows[0].map(c => c.toLowerCase()).join(' ');
      const hasHeader = /job|code|phase|description|name|employee|status|id|number/.test(firstRowLower);
      const startIdx = hasHeader ? 1 : 0;

      let upserted = 0;
      const touchedJobs = [];
      const touchedCostCodes = [];

      if (type === 'jobs') {
        if (currentRole !== 'admin') {
          showSimpleToast('Access Denied: Only Admins can import or create jobs.', true);
          return;
        }
        for (let i = startIdx; i < rows.length; i++) {
          const cols = rows[i];
          if (!cols.length || !cols[0]) continue;
          const jobNum = cols[0].trim();
          const jobDesc = (cols[1] || '').trim();
          const statusCol = (cols[2] || '').toLowerCase();

          if (statusCol && (statusCol.includes('closed') || statusCol.includes('inactive') || statusCol.includes('archive') || statusCol === '5' || statusCol === '6')) {
            continue;
          }

          const combinedName = jobDesc || jobNum;
          let existing = state.jobs.find(j => (j.sage_job_number && j.sage_job_number === jobNum) || j.name.toLowerCase() === combinedName.toLowerCase());
          if (existing) {
            existing.name = combinedName;
            existing.sage_job_number = jobNum;
            existing.active = true;
          } else {
            existing = {
              id: `job-sage-${jobNum.replace(/[^a-zA-Z0-9_-]/g, '') || (Date.now() + '-' + i)}`,
              sage_job_number: jobNum,
              name: combinedName,
              active: true
            };
            state.jobs.push(existing);
          }
          touchedJobs.push(existing);
          upserted++;
        }
      } else if (type === 'cost_codes') {
        for (let i = startIdx; i < rows.length; i++) {
          const cols = rows[i];
          if (!cols.length || !cols[0]) continue;
          const codeNum = cols[0].trim();
          const codeDesc = (cols[1] || '').trim();
          const combinedName = codeDesc && !codeNum.toLowerCase().includes(codeDesc.toLowerCase()) ? `${codeNum} ${codeDesc}` : codeNum;

          let existing = state.costCodes.find(c => (c.sage_cost_code && c.sage_cost_code === codeNum) || c.name.toLowerCase() === combinedName.toLowerCase());
          if (existing) {
            existing.name = combinedName;
            existing.sage_cost_code = codeNum;
          } else {
            existing = {
              id: `cc-sage-${codeNum.replace(/[^a-zA-Z0-9_-]/g, '') || (Date.now() + '-' + i)}`,
              sage_cost_code: codeNum,
              name: combinedName,
              active: true
            };
            state.costCodes.push(existing);
          }
          touchedCostCodes.push(existing);
          upserted++;
        }
      } else if (type === 'employees') {
        for (let i = startIdx; i < rows.length; i++) {
          const cols = rows[i];
          if (!cols.length) continue;
          const hasIdFirst = /^[A-Za-z0-9_-]{1,10}$/.test(cols[0]) && /\d/.test(cols[0]) && cols[1] && /[a-zA-Z]{2,}/.test(cols[1]);
          const sageId = hasIdFirst ? cols[0].trim() : null;
          const fullName = (hasIdFirst ? cols[1] : cols[0] || '').trim();
          const rawCardDigits = (hasIdFirst ? (cols[2] || '') : (cols[1] || '')).replace(/\D/g, '');
          const possibleCard = rawCardDigits.length >= 4
            ? rawCardDigits.slice(-4)
            : (rawCardDigits.length >= 1 ? rawCardDigits.padStart(4, '0') : '');
          if (!fullName) continue;

          let emp = state.employees.find(e =>
            (sageId && e.sage_emp_id === sageId) || e.full_name.toLowerCase() === fullName.toLowerCase()
          );

          if (emp) {
            emp.full_name = fullName;
            if (sageId) emp.sage_emp_id = sageId;
          } else {
            emp = {
              id: sageId ? `emp-sage-${sageId.replace(/[^a-zA-Z0-9_-]/g, '')}` : `emp-${Date.now()}-${i}`,
              sage_emp_id: sageId,
              full_name: fullName,
              pin: '1234',
              active: true
            };
            state.employees.push(emp);
          }

          if (possibleCard && possibleCard.length === 4) {
            let card = state.cards.find(c => c.assigned_employee_id === emp.id);
            if (card) card.last_four = possibleCard;
            else state.cards.push({ id: `card-${Date.now()}-${i}`, last_four: possibleCard, assigned_employee_id: emp.id });
          }
          upserted++;
        }
      }

      if (touchedJobs.length > 0) {
        await upsertSupabaseInChunks(
          'jobs',
          touchedJobs.map(j => ({
            id: j.id,
            sage_job_number: j.sage_job_number || null,
            name: j.name,
            pm_employee_id: j.pm_employee_id || null,
            pm_name: j.pm_name || null,
            pm_email: j.pm_email || null,
            active: j.active !== false
          })),
          100
        );
      }

      if (touchedCostCodes.length > 0) {
        await upsertSupabaseInChunks(
          'cost_codes',
          touchedCostCodes.map(c => ({
            id: c.id,
            job_id: c.job_id || null,
            sage_job_number: c.sage_job_number || null,
            sage_cost_code: c.sage_cost_code || null,
            name: c.name,
            active: true
          })),
          100
        );
      }

      await saveState();
      populateLoginUserDropdown();
      renderAll();
      const statusText = document.getElementById('sageImportStatusText');
      if (statusText) statusText.textContent = `✓ Synced ${upserted} Sage ${type.replace('_', ' ')} record(s).`;
      showSimpleToast(`Synced ${upserted} Sage ${type.replace('_', ' ')}`, false);
    }

    // =========================================================================
    // SIDE MENU ACCESS CONTROL, LABEL SYNC & TIME CARDS LANDING ROUTER
    // =========================================================================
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

    function getReceiptsMenuButtons() {
      const drawer = document.getElementById('sideMenuDrawer');
      const matches = new Set();
      const byId = document.getElementById('menuFeatReceipts');
      if (byId) matches.add(byId);

      if (drawer) {
        drawer.querySelectorAll('button, a').forEach(el => {
          if (el.id === 'menuFeatMyPersonalCard') return;
          const oc = el.getAttribute('onclick') || '';
          const txt = (el.textContent || '').trim();
          if (
            /selectMenuFeature\(\s*['"]receipts['"]\s*\)/.test(oc) ||
            /^receipts(\s*(&|and)\s*reconciler)?$/i.test(txt)
          ) {
            matches.add(el);
          }
        });
      }
      return Array.from(matches);
    }

    function openTimeCardsLandingPage(targetTab = 'timecards') {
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
      closeSideMenu();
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

    let sideMenuObserverInstalled = false;
    function initSideMenuObserver() {
      if (sideMenuObserverInstalled) return;
      const drawer = document.getElementById('sideMenuDrawer');
      if (!drawer || typeof MutationObserver === 'undefined') return;
      sideMenuObserverInstalled = true;
      const obs = new MutationObserver(() => {
        syncSideMenuLabels();
        const isAdmin = currentRole === 'admin';
        const hasCard = employeeHasAssignedCard(activeCrewEmployeeId);
        const shouldHideReceipts = !(isAdmin || hasCard);
        getReceiptsMenuButtons().forEach(btn => {
          if (btn.classList.contains('hidden') !== shouldHideReceipts) {
            btn.classList.toggle('hidden', shouldHideReceipts);
          }
        });
      });
      obs.observe(drawer, { childList: true, subtree: true, characterData: true });
    }

    // =========================================================================
    // LOGIN & DEDICATED PAGE NAVIGATION
    // =========================================================================
    function populateLoginUserDropdown() {
      const sel = document.getElementById('loginUserSelect');
      if (!sel) return;
      const activeEmployees = sortEmployeesAlphabetically((state.employees || []).filter(e => e.active !== false));

      if (activeEmployees.length > 0) {
        const crewOptions = activeEmployees.map(e => `<option value="${e.id}">${escCoreHtml(e.full_name)}</option>`).join('');
        sel.innerHTML = `
          <option value="" disabled selected>-- Choose Your Name --</option>
          ${crewOptions}
        `;
      } else {
        sel.innerHTML = `
          <option value="" disabled selected>-- Roster Unavailable --</option>
          <option value="ADMIN">Administrator (Offline Fallback)</option>
        `;
      }
    }

    function handleLoginSubmit(event) {
      event.preventDefault();
      installReceiptsAccessGuard();

      const selectedUser = document.getElementById('loginUserSelect').value;
      const pinInput = document.getElementById('loginPinInput').value.trim();
      const errEl = document.getElementById('loginErrorMsg');

      if (!selectedUser) return;

      let expectedPin = '1234';
      let empRecord = null;
      if (selectedUser !== 'ADMIN') {
        empRecord = state.employees.find(e => e.id === selectedUser);
        if (!empRecord || empRecord.active === false) {
          errEl.textContent = 'This user profile is inactive. Please contact an administrator.';
          errEl.classList.remove('hidden');
          return;
        }
        expectedPin = empRecord.pin || '1234';
      }

      if (pinInput !== expectedPin) {
        errEl.textContent = 'Invalid PIN. Please check your 4-digit PIN.';
        errEl.classList.remove('hidden');
        return;
      }

      errEl.classList.add('hidden');
      document.getElementById('loginPinInput').value = '';
      document.getElementById('loginScreen').classList.add('hidden');

      if (selectedUser === 'ADMIN') {
        currentRole = 'admin';
        activeCrewEmployeeId = null;
        document.getElementById('topBarUserName').textContent = 'Administrator';
        document.getElementById('drawerUserName').textContent = 'Administrator';
        const roleEl = document.getElementById('drawerUserRole');
        if (roleEl) {
          roleEl.textContent = 'Admin Portal';
          roleEl.className = 'text-[11px] font-semibold text-emerald-400';
        }
        updateTopBarIndicators();
        openAdminPage('reconcile');
      } else {
        activeCrewEmployeeId = selectedUser;
        const effRole = resolveCoreEmployeeRole(empRecord);
        const hasCard = employeeHasAssignedCard(empRecord.id);
        const roleEl = document.getElementById('drawerUserRole');

        if (effRole === 'admin') {
          currentRole = 'admin';
          document.getElementById('topBarUserName').textContent = `Admin: ${empRecord.full_name}`;
          document.getElementById('drawerUserName').textContent = empRecord.full_name;
          if (roleEl) {
            roleEl.textContent = 'Administrator';
            roleEl.className = 'text-[11px] font-semibold text-emerald-400';
          }
          updateTopBarIndicators();
          openAdminPage('reconcile');
        } else if (effRole === 'pm') {
          currentRole = 'pm';
          document.getElementById('topBarUserName').textContent = `PM: ${empRecord.full_name}`;
          document.getElementById('drawerUserName').textContent = empRecord.full_name;
          if (roleEl) {
            roleEl.textContent = 'Project Manager';
            roleEl.className = 'text-[11px] font-semibold text-indigo-400';
          }
          updateTopBarIndicators();
          selectMenuFeature('pm_portal');
        } else if (effRole === 'supervisor') {
          currentRole = 'supervisor';
          document.getElementById('topBarUserName').textContent = `Supervisor: ${empRecord.full_name}`;
          document.getElementById('drawerUserName').textContent = empRecord.full_name;
          if (roleEl) {
            roleEl.textContent = 'Supervisor';
            roleEl.className = 'text-[11px] font-semibold text-amber-400';
          }
          updateTopBarIndicators();
          if (hasCard) {
            document.getElementById('topBarPageTitle').textContent = 'Receipts';
            selectMenuFeature('receipts');
          } else {
            openTimeCardsLandingPage('timecards');
            setTimeout(() => {
              const tkView = document.getElementById('viewTimekeeping');
              if (currentRole !== 'admin' && !employeeHasAssignedCard(activeCrewEmployeeId) && (!tkView || tkView.classList.contains('hidden'))) {
                openTimeCardsLandingPage('timecards');
              }
            }, 150);
          }
        } else {
          currentRole = 'crew';
          document.getElementById('topBarUserName').textContent = empRecord ? empRecord.full_name : 'Crew Member';
          document.getElementById('drawerUserName').textContent = empRecord ? empRecord.full_name : 'Crew Member';
          if (roleEl) {
            roleEl.textContent = 'Crew Member';
            roleEl.className = 'text-[11px] font-semibold text-slate-400';
          }
          updateTopBarIndicators();
          if (hasCard) {
            document.getElementById('topBarPageTitle').textContent = 'Receipts';
            selectMenuFeature('receipts');
          } else {
            openTimeCardsLandingPage('timecards');
            setTimeout(() => {
              const tkView = document.getElementById('viewTimekeeping');
              if (currentRole !== 'admin' && !employeeHasAssignedCard(activeCrewEmployeeId) && (!tkView || tkView.classList.contains('hidden'))) {
                openTimeCardsLandingPage('timecards');
              }
            }, 150);
          }
        }
      }
    }

    function logoutUser() {
      closeModal();
      closeFullscreenZoom();
      populateLoginUserDropdown();
      document.getElementById('loginPinInput').value = '';
      document.getElementById('loginErrorMsg').classList.add('hidden');
      document.getElementById('loginScreen').classList.remove('hidden');
      if (typeof resetCrewFormInputs === 'function') resetCrewFormInputs();
    }

    function openSideMenu() {
      updateTopBarIndicators();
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
        ocr_key: 'OCR API Key Setup',
        export_csv: 'Export Sage / CSV'
      };

      document.getElementById('topBarPageTitle').textContent = pageTitles[pageKey] || 'Admin';

      allPages.forEach(k => {
        const pageEl = document.getElementById(`adminPage_${k}`);
        if (pageEl) pageEl.classList.toggle('hidden', k !== pageKey);

        const navBtn = document.getElementById(`navAdmin_${k}`);
        if (navBtn) {
          navBtn.className = k === pageKey
            ? 'w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-xs font-bold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 transition'
            : 'w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-xs font-semibold text-slate-300 hover:bg-slate-800 hover:text-white transition';
        }
      });

      if (pageKey === 'ocr_key') renderOcrKeyPage();
      if (pageKey === 'supabase_sage') initSupabaseClient();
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
    // EMPLOYEE ROSTER MANAGEMENT (CARD LAST 4 IS OPTIONAL)
    // =========================================================================
    function openEditEmployeeModal(empId) {
      const emp = state.employees.find(e => e.id === empId);
      if (!emp) return;
      const card = state.cards.find(c => c.assigned_employee_id === emp.id);
      const isActive = emp.active !== false;

      document.getElementById('modalTitle').textContent = `Edit Employee — ${emp.full_name}`;
      document.getElementById('modalBody').innerHTML = `
        <div class="space-y-4">
          <div class="p-3 rounded-xl ${isActive ? 'bg-emerald-950/50 border border-emerald-500/40' : 'bg-amber-950/50 border border-amber-500/40'} flex items-center justify-between">
            <div>
              <span class="text-xs font-bold ${isActive ? 'text-emerald-300' : 'text-amber-300'}">${isActive ? 'Active Profile (Login Enabled)' : 'Inactive Profile (Login Disabled)'}</span>
              <p class="text-[11px] text-slate-400">Inactive users cannot sign in, but their historical receipts and card data remain intact.</p>
            </div>
            <button onclick="toggleEmployeeActiveStatus('${emp.id}')" class="px-3 py-1.5 rounded-lg font-bold text-xs ${isActive ? 'bg-amber-600 hover:bg-amber-500 text-white' : 'bg-emerald-600 hover:bg-emerald-500 text-white'} shrink-0">
              ${isActive ? 'Set Inactive' : 'Set Active'}
            </button>
          </div>

          <div class="space-y-3">
            <div class="grid grid-cols-3 gap-2">
              <div class="col-span-2">
                <label class="block text-xs font-bold text-slate-300 mb-1">Employee Full Name</label>
                <input type="text" id="editEmpName_${emp.id}" value="${escCoreHtml(emp.full_name)}" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white font-semibold" />
              </div>
              <div>
                <label class="block text-xs font-bold text-slate-300 mb-1">Sage Emp ID</label>
                <input type="text" id="editEmpSageId_${emp.id}" value="${escCoreHtml(emp.sage_emp_id || '')}" placeholder="Optional" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-indigo-300 font-mono" />
              </div>
            </div>
            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="block text-xs font-bold text-slate-300 mb-1">Card Last 4 <span class="text-slate-400 font-normal">(Optional)</span></label>
                <input type="text" maxlength="4" id="editEmpCard_${emp.id}" value="${card ? card.last_four : ''}" placeholder="No Card" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-emerald-400 font-mono font-bold" />
              </div>
              <div>
                <label class="block text-xs font-bold text-slate-300 mb-1">4-Digit Login PIN</label>
                <input type="text" maxlength="4" id="editEmpPin_${emp.id}" value="${emp.pin || '1234'}" placeholder="1234" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-amber-300 font-mono font-bold" />
              </div>
            </div>
          </div>

          <button onclick="saveEditedEmployee('${emp.id}')" class="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow transition">
            Save Changes
          </button>

          <div class="pt-3 border-t border-slate-800 space-y-2">
            <div id="empDeleteConfirm_${emp.id}" class="hidden p-3 rounded-xl bg-red-950 border border-red-500 space-y-2">
              <p class="text-xs font-bold text-red-200">Permanently delete ${escCoreHtml(emp.full_name)}? (Tip: Use "Set Inactive" above if you want to keep their history.)</p>
              <div class="flex gap-2">
                <button onclick="deleteEmployeeCard('${emp.id}')" class="flex-1 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-white font-bold text-xs">Confirm Permanent Delete</button>
                <button onclick="document.getElementById('empDeleteConfirm_${emp.id}').classList.add('hidden')" class="flex-1 py-2 rounded-lg bg-slate-800 text-slate-300 font-bold text-xs">Cancel</button>
              </div>
            </div>
            <button onclick="document.getElementById('empDeleteConfirm_${emp.id}').classList.remove('hidden')" class="w-full py-2 rounded-xl bg-red-950/50 hover:bg-red-900/60 text-red-300 border border-red-500/30 font-bold text-xs">
              Permanently Delete Employee...
            </button>
          </div>
        </div>
      `;
      document.getElementById('appModal').classList.remove('hidden');
    }

    async function saveEditedEmployee(empId) {
      const emp = state.employees.find(e => e.id === empId);
      if (!emp) return;

      const newName = document.getElementById(`editEmpName_${empId}`).value.trim();
      const newSageId = document.getElementById(`editEmpSageId_${empId}`).value.trim() || null;
      const rawCardDigits = document.getElementById(`editEmpCard_${empId}`).value.replace(/\D/g, '');
      const newPin = document.getElementById(`editEmpPin_${empId}`).value.replace(/\D/g, '').slice(0, 4);

      if (!newName) return showSimpleToast('Employee Name Required', true);
      if (rawCardDigits.length > 0 && rawCardDigits.length < 4) {
        return showSimpleToast('Enter 4-Digit Card # or Leave Blank', true);
      }
      if (newPin.length !== 4) return showSimpleToast('Enter 4-Digit Login PIN', true);

      const newCard4 = rawCardDigits.length >= 4 ? rawCardDigits.slice(-4) : '';
      emp.full_name = newName;
      emp.sage_emp_id = newSageId;
      emp.pin = newPin;

      let card = state.cards.find(c => c.assigned_employee_id === emp.id);
      const oldLast4 = card ? card.last_four : null;
      const touchedStmtLines = [];

      if (!newCard4) {
        if (card) {
          state.cards = state.cards.filter(c => c.id !== card.id);
          await deleteSupabaseRecord('cards', card.id);
        }
      } else {
        if (card) {
          card.last_four = newCard4;
        } else {
          card = { id: 'card-' + Date.now(), last_four: newCard4, assigned_employee_id: emp.id };
          state.cards.push(card);
        }

        if (oldLast4 && oldLast4 !== newCard4) {
          state.statementLines.forEach(s => {
            if (s.card_id === card.id || s.last_four === oldLast4) {
              s.last_four = newCard4;
              s.card_id = card.id;
              if (s.reconciled_with_statement) s.ocr_last_four = newCard4;
              touchedStmtLines.push(s);
            }
          });
        }
      }

      if (touchedStmtLines.length > 0) {
        await upsertSupabaseInChunks(
          'statement_lines',
          touchedStmtLines.map(mapStatementLineForSupabase),
          50
        );
      }

      await saveState();
      populateLoginUserDropdown();
      closeModal();
      renderAll();
      showSimpleToast('Employee Profile Updated', false);
    }

    async function toggleEmployeeActiveStatus(empId) {
      const emp = state.employees.find(e => e.id === empId);
      if (!emp) return;
      emp.active = emp.active === false ? true : false;
      await saveState();
      populateLoginUserDropdown();
      renderAll();
      openEditEmployeeModal(empId);
      showSimpleToast(`${emp.full_name} is now ${emp.active ? 'Active' : 'Inactive'}`, !emp.active);
    }

    async function addNewEmployeeCard() {
      const name = document.getElementById('newEmpName').value.trim();
      const rawCardDigits = document.getElementById('newCardLastFour').value.replace(/\D/g, '');
      const pinRaw = document.getElementById('newEmpPin').value.replace(/\D/g, '').slice(0, 4);
      const pin = pinRaw.length === 4 ? pinRaw : '1234';

      if (!name) return showSimpleToast('Enter Employee Name', true);
      if (rawCardDigits.length > 0 && rawCardDigits.length < 4) {
        return showSimpleToast('Enter 4-Digit Card # or Leave Blank', true);
      }

      const last4 = rawCardDigits.length >= 4 ? rawCardDigits.slice(-4) : '';
      const empId = 'emp-' + Date.now();
      state.employees.push({ id: empId, sage_emp_id: null, full_name: name, pin, active: true });
      if (last4) {
        state.cards.push({ id: 'card-' + Date.now(), last_four: last4, assigned_employee_id: empId });
      }
      document.getElementById('newEmpName').value = '';
      document.getElementById('newCardLastFour').value = '';
      document.getElementById('newEmpPin').value = '';
      if (!activeCrewEmployeeId) activeCrewEmployeeId = empId;
      await saveState();
      populateLoginUserDropdown();
      renderAll();
      showSimpleToast(`Added ${name} (${last4 ? 'Card •••• ' + last4 : 'No Card'}, PIN: ${pin})`, false);
    }

    async function bulkImportRoster() {
      const lines = document.getElementById('bulkPasteRoster').value.trim().split('\n');
      let empCount = 0;
      let cardCount = 0;

      lines.forEach((rawLine, idx) => {
        const line = rawLine.trim();
        if (!line) return;
        const m = line.match(/^(.+?)[,\s\-]+(\d{4})$/);
        const empName = (m ? m[1] : line).replace(/[,\-\s]+$/, '').trim();
        const last4 = m ? m[2] : '';
        if (!empName) return;

        const empId = 'emp-' + Date.now() + '-' + idx;
        state.employees.push({ id: empId, sage_emp_id: null, full_name: empName, pin: '1234', active: true });
        empCount++;
        if (last4) {
          state.cards.push({ id: 'card-' + Date.now() + '-' + idx, last_four: last4, assigned_employee_id: empId });
          cardCount++;
        }
        if (!activeCrewEmployeeId) activeCrewEmployeeId = empId;
      });

      document.getElementById('bulkPasteRoster').value = '';
      await saveState();
      populateLoginUserDropdown();
      renderAll();
      showSimpleToast(
        empCount > 0
          ? `Imported ${empCount} Employee${empCount === 1 ? '' : 's'}${cardCount < empCount ? ` (${cardCount} with cards)` : ''}`
          : 'No Valid Employee Names Found',
        empCount === 0
      );
    }

    async function deleteEmployeeCard(empId) {
      const cardsToDelete = state.cards.filter(c => c.assigned_employee_id === empId);
      state.employees = state.employees.filter(e => e.id !== empId);
      state.cards = state.cards.filter(c => c.assigned_employee_id !== empId);
      for (const c of cardsToDelete) {
        await deleteSupabaseRecord('cards', c.id);
      }
      await deleteSupabaseRecord('employees', empId);
      if (activeCrewEmployeeId === empId) activeCrewEmployeeId = state.employees[0]?.id || null;
      await saveState();
      populateLoginUserDropdown();
      closeModal();
      renderAll();
      showSimpleToast('Employee Removed', true);
    }

    // =========================================================================
    // ADMIN JOBS & COST CODES MANAGEMENT
    // =========================================================================
    let adminJobStatusFilter = 'active';
    let adminJobSearchQuery = '';
    let adminSelectedCostCodeJobId = '';

    window.setAdminJobStatusFilter = function setAdminJobStatusFilter(filterKey) {
      adminJobStatusFilter = filterKey;
      renderAdminView();
    };

    window.handleAdminJobSearchInput = function handleAdminJobSearchInput(val) {
      adminJobSearchQuery = (val || '').trim();
      renderAdminJobsListOnly();
    };

    window.toggleJobActiveStatus = async function toggleJobActiveStatus(jobId) {
      if (currentRole !== 'admin') {
        showSimpleToast('Access Denied: Only Admins can modify jobs.', true);
        return;
      }
      if (!Array.isArray(state.allJobs)) state.allJobs = [...(state.jobs || [])];
      const job = state.allJobs.find(j => j.id === jobId);
      if (!job) return;

      const nextActive = job.active === false ? true : false;
      job.active = nextActive;
      state.jobs = state.allJobs.filter(j => j.active !== false);

      if (supabaseClient && isOnline) {
        try {
          await supabaseClient.from('jobs').update({ active: nextActive }).eq('id', jobId);
          await supabaseClient.from('cost_codes').update({ active: nextActive }).eq('job_id', jobId);
          if (nextActive) {
            const { data: ccs } = await fetchAllSupabaseRows('cost_codes', {
              filter: q => q.or(`job_id.eq.${job.id}${job.sage_job_number ? `,sage_job_number.eq.${job.sage_job_number}` : ''}`),
              orders: [{ column: 'name', ascending: true }]
            });
            if (Array.isArray(ccs) && ccs.length) {
              const existingIds = new Set((state.costCodes || []).map(c => c.id));
              ccs.forEach(c => {
                c.active = true;
                if (!existingIds.has(c.id)) state.costCodes.push(c);
              });
            }
          } else {
            state.costCodes = (state.costCodes || []).filter(c => c.job_id !== jobId && (!job.sage_job_number || c.sage_job_number !== job.sage_job_number));
          }
        } catch (e) {}
      }

      if (nextActive) {
        adminSelectedCostCodeJobId = job.id;
      } else if (adminSelectedCostCodeJobId === job.id) {
        adminSelectedCostCodeJobId = state.jobs[0]?.id || '';
      }

      await saveState();
      renderAll();
      showSimpleToast(`"${job.name}" is now ${nextActive ? 'Active' : 'Inactive'}`, !nextActive);
    };

    function getFilteredAdminJobs() {
      const all = Array.isArray(state.allJobs) && state.allJobs.length ? state.allJobs : (state.jobs || []);
      const q = (adminJobSearchQuery || '').toLowerCase();
      return all.filter(j => {
        const isAct = j.active !== false;
        if (adminJobStatusFilter === 'active' && !isAct) return false;
        if (adminJobStatusFilter === 'inactive' && isAct) return false;
        if (q) {
          const hay = `${j.name || ''} ${j.sage_job_number || ''} ${j.pm_name || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
    }

    async function addJobName() {
      if (currentRole !== 'admin') {
        showSimpleToast('Access Denied: Only Administrators can create jobs.', true);
        return;
      }
      const v = document.getElementById('newJobNameInput').value.trim();
      if (!v) return;
      const numMatch = v.match(/^([0-9]{2,4}[\-][0-9A-Za-z]+)\s+(.+)$/);
      const newJob = {
        id: 'job-' + Date.now(),
        sage_job_number: numMatch ? numMatch[1] : null,
        name: numMatch ? numMatch[2].trim() : v,
        active: true
      };
      if (!Array.isArray(state.allJobs)) state.allJobs = [...(state.jobs || [])];
      state.allJobs.unshift(newJob);
      state.jobs = state.allJobs.filter(j => j.active !== false);
      adminSelectedCostCodeJobId = newJob.id;
      document.getElementById('newJobNameInput').value = '';
      if (supabaseClient && isOnline) {
        try { await supabaseClient.from('jobs').upsert(newJob); } catch (e) {}
      }
      await saveState();
      renderAll();
    }

    async function removeJobName(id) {
      if (currentRole !== 'admin') {
        showSimpleToast('Access Denied: Only Administrators can remove jobs.', true);
        return;
      }
      if (Array.isArray(state.allJobs)) {
        state.allJobs = state.allJobs.filter(j => j.id !== id);
      }
      state.jobs = (state.jobs || []).filter(j => j.id !== id);
      state.costCodes = (state.costCodes || []).filter(c => c.job_id !== id);
      await deleteSupabaseRecord('jobs', id);
      await saveState();
      renderAll();
    }

    async function addCostCode() {
      const v = document.getElementById('newCostCodeInput').value.trim();
      if (!v) return;
      const codeMatch = v.match(/^([0-9A-Za-z.\-]+)\s+(.+)$/);
      const jobObj = findJobAnywhere(adminSelectedCostCodeJobId);
      const newCc = {
        id: 'cc-' + Date.now(),
        job_id: jobObj ? jobObj.id : null,
        sage_job_number: jobObj ? (jobObj.sage_job_number || null) : null,
        sage_cost_code: codeMatch ? codeMatch[1] : null,
        name: v,
        active: true
      };
      state.costCodes.push(newCc);
      document.getElementById('newCostCodeInput').value = '';
      if (supabaseClient && isOnline) {
        try { await supabaseClient.from('cost_codes').upsert(newCc); } catch (e) {}
      }
      await saveState();
      renderAll();
    }

    async function removeCostCode(id) {
      state.costCodes = state.costCodes.filter(c => c.id !== id);
      await deleteSupabaseRecord('cost_codes', id);
      await saveState();
      renderAll();
    }

    // Automatically filter #logHrCc in Log Project Hours modal whenever #logHrJob changes
    document.addEventListener('change', e => {
      if (e.target && e.target.id === 'logHrJob') {
        const ccSel = document.getElementById('logHrCc');
        if (!ccSel) return;
        const jobCodes = getCostCodesForJob(e.target.value);
        ccSel.innerHTML = jobCodes.length
          ? `<option value="">-- Cost Code (${jobCodes.length}) --</option>` +
            jobCodes.map(c => `<option value="${c.name.replace(/"/g, '&quot;')}">${escCoreHtml(c.name)}</option>`).join('')
          : `<option value="">-- No Cost Codes for Job --</option>`;
      }
    });

    // =========================================================================
    // UI INDICATORS, NETWORK EVENTS & ADMIN RENDERERS
    // =========================================================================
    function showSimpleToast(msg, isWarning = false) {
      const t = document.getElementById('statusToast');
      if (!t) return;
      t.textContent = msg;
      t.className = `fixed top-16 left-1/2 -translate-x-1/2 z-50 px-5 py-2.5 rounded-xl font-bold text-sm shadow-2xl transition-all ${isWarning ? 'bg-amber-500 text-slate-950' : 'bg-emerald-500 text-slate-950'}`;
      t.classList.remove('hidden');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => t.classList.add('hidden'), 2400);
    }

    async function handleRealNetworkChange() {
      isOnline = navigator.onLine !== false;
      if (isOnline && typeof window.flushOfflineReceiptsQueue === 'function') {
        await window.flushOfflineReceiptsQueue(true);
      }
      renderAll();
    }
    window.addEventListener('online', handleRealNetworkChange);
    window.addEventListener('offline', handleRealNetworkChange);

    function updateTopBarIndicators() {
      installReceiptsAccessGuard();
      initSideMenuObserver();
      syncSideMenuLabels();

      const k = getCleanApiKey();
      const keyConfigured = k.length > 10;
      const sbActive = Boolean(supabaseClient);

      const drawerKey = document.getElementById('drawerKeyStatus');
      if (drawerKey) {
        drawerKey.textContent = keyConfigured ? 'Active' : 'Set Key';
        drawerKey.className = keyConfigured ? 'text-[10px] text-emerald-400 font-mono font-bold' : 'text-[10px] text-amber-400 font-mono font-bold';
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

      const topSbBadge = document.getElementById('topBarSbBadge');
      if (topSbBadge) {
        topSbBadge.textContent = sbActive ? '☁ Supabase' : 'Local DB';
        topSbBadge.className = sbActive
          ? 'hidden sm:inline-block cursor-pointer text-[10px] font-mono px-2 py-1 rounded-lg bg-emerald-950/80 text-emerald-300 border border-emerald-500/40'
          : 'hidden sm:inline-block cursor-pointer text-[10px] font-mono px-2 py-1 rounded-lg bg-slate-800 text-amber-400 border border-slate-700';
      }

      const topDot = document.getElementById('topBarStatusDot');
      if (topDot) {
        topDot.className = isOnline ? 'w-2 h-2 rounded-full bg-emerald-400' : 'w-2 h-2 rounded-full bg-amber-400';
      }

      const emp = activeCrewEmployeeId ? state.employees.find(e => e.id === activeCrewEmployeeId) : null;
      const effRole = (currentRole === 'admin') ? 'admin' : (emp ? resolveCoreEmployeeRole(emp) : (currentRole || 'crew'));
      if (effRole === 'admin' && currentRole !== 'admin') currentRole = 'admin';

      const isAdmin = (effRole === 'admin');
      const isPm = (effRole === 'pm');
      const isSupv = (effRole === 'supervisor');
      const hasCard = emp ? employeeHasAssignedCard(emp.id) : false;
      const isAssignedPmOnAnyJob = emp && (state.jobs || []).some(
        j => (j.pm_name || '').trim().toLowerCase() === (emp.full_name || '').trim().toLowerCase()
      );
      const canSeePmAndForms = (isAdmin || isPm || isSupv || isAssignedPmOnAnyJob);

      ['drawerAdminSection', 'drawerOptionsSection', 'menuFeatUserRoles'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('hidden', !isAdmin);
      });

      // Hide "Receipts & Reconciler" completely for non-admin users who have no assigned card
      const shouldHideReceipts = !(isAdmin || hasCard);
      getReceiptsMenuButtons().forEach(btn => {
        if (btn.classList.contains('hidden') !== shouldHideReceipts) {
          btn.classList.toggle('hidden', shouldHideReceipts);
        }
      });

      // Hide "My Personal Card" for admins who do not have a card assigned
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

      const allowCrewForms = localStorage.getItem('fieldops_allow_crew_forms') === 'true';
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

      // If a cardless non-admin is ever stranded on #viewCrew, redirect straight to Time Cards viewing tab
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

    function renderAdminView() {
      if (typeof window.renderReceiptsAdminView === 'function') {
        window.renderReceiptsAdminView();
      }

      const cardInp = document.getElementById('newCardLastFour');
      if (cardInp) cardInp.placeholder = 'Card # (Opt.)';
      const bulkArea = document.getElementById('bulkPasteRoster');
      if (bulkArea) bulkArea.placeholder = 'John Doe, 1234\nJane Smith (no card)';

      const activeEmpCount = state.employees.filter(e => e.active !== false).length;
      const inactiveCount = state.employees.length - activeEmpCount;
      const summaryBadge = document.getElementById('rosterSummaryBadge');
      if (summaryBadge) {
        summaryBadge.textContent = `${activeEmpCount} Active${inactiveCount > 0 ? ` • ${inactiveCount} Inactive` : ''}`;
      }

      const rosterBody = document.getElementById('rosterTableBody');
      if (rosterBody) {
        const sortedEmps = sortEmployeesAlphabetically(state.employees);
        rosterBody.innerHTML = sortedEmps.map(e => {
          const card = state.cards.find(c => c.assigned_employee_id === e.id);
          const isActive = e.active !== false;
          return `<tr class="border-b border-slate-800 ${isActive ? '' : 'opacity-60 bg-slate-900/50'}">
            <td class="py-2.5 px-2">
              <div class="font-semibold text-white">${escCoreHtml(e.full_name)} ${e.sage_emp_id ? `<span class="text-[10px] font-mono text-indigo-300">(#${escCoreHtml(e.sage_emp_id)})</span>` : ''}</div>
              <span class="inline-block mt-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold ${isActive ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300'}">${isActive ? 'Active' : 'Inactive'}</span>
            </td>
            <td class="py-2.5 px-1.5 font-mono font-bold ${card ? 'text-emerald-300' : 'text-slate-500'}">
              ${card ? `•••• ${escCoreHtml(card.last_four)}` : `<span class="font-sans text-[11px] font-semibold">No Card</span>`}
            </td>
            <td class="py-2.5 px-1.5 font-mono text-slate-300">${e.pin || '1234'}</td>
            <td class="py-2.5 px-2 text-right space-x-1">
              <button onclick="openEditEmployeeModal('${e.id}')" class="px-2.5 py-1 rounded-lg bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 border border-indigo-500/40 font-bold text-[11px]">Edit</button>
              <button onclick="toggleEmployeeActiveStatus('${e.id}')" class="px-2 py-1 rounded-lg ${isActive ? 'bg-amber-950/70 text-amber-300 border border-amber-500/30' : 'bg-emerald-950/70 text-emerald-300 border border-emerald-500/30'} font-bold text-[11px]">
                ${isActive ? 'Deactivate' : 'Activate'}
              </button>
            </td>
          </tr>`;
        }).join('') || `<tr><td colspan="4" class="py-3 text-center text-slate-500">No employees loaded yet.</td></tr>`;
      }

      if (!adminSelectedCostCodeJobId && state.jobs.length) {
        adminSelectedCostCodeJobId = state.jobs[0].id;
      }

      ensureAdminJobsToolbarExists();
      renderAdminJobsListOnly();
      renderAdminCostCodesListOnly();
    }

    function ensureAdminJobsToolbarExists() {
      const jobsListEl = document.getElementById('adminJobsList');
      if (!jobsListEl || !jobsListEl.parentNode) return;
      jobsListEl.className = 'space-y-1.5 max-h-80 overflow-y-auto custom-scroll pt-1';

      if (!document.getElementById('adminJobsFilterToolbar')) {
        const bar = document.createElement('div');
        bar.id = 'adminJobsFilterToolbar';
        bar.className = 'space-y-2 pt-1';
        bar.innerHTML = `
          <div class="flex flex-wrap items-center justify-between gap-1.5">
            <div id="adminJobsFilterPills" class="flex flex-wrap items-center gap-1"></div>
          </div>
          <input
            type="text"
            id="adminJobsSearchInput"
            placeholder="Search jobs by description, Sage #, or PM..."
            oninput="handleAdminJobSearchInput(this.value)"
            class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500"
          />
        `;
        jobsListEl.parentNode.insertBefore(bar, jobsListEl);
      }
    }

    function renderAdminJobsListOnly() {
      const jobsListEl = document.getElementById('adminJobsList');
      if (!jobsListEl) return;

      const allPool = Array.isArray(state.allJobs) && state.allJobs.length ? state.allJobs : (state.jobs || []);
      const activeCount = allPool.filter(j => j.active !== false).length;
      const inactiveCount = allPool.length - activeCount;

      const pillsEl = document.getElementById('adminJobsFilterPills');
      if (pillsEl) {
        const pillClass = (key, activeColor) =>
          adminJobStatusFilter === key
            ? `px-2.5 py-1 rounded-lg text-[11px] font-bold ${activeColor} shadow`
            : 'px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-900 text-slate-400 hover:text-white border border-slate-700';

        pillsEl.innerHTML = `
          <button type="button" onclick="setAdminJobStatusFilter('active')" class="${pillClass('active', 'bg-emerald-600 text-white')}">
            Active (${activeCount})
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
        const ccCount = isActive ? getCostCodesForJob(j.id).length : 0;
        return `
          <div onclick="adminSelectedCostCodeJobId='${j.id}'; renderAdminView();" class="cursor-pointer flex justify-between items-center gap-2 bg-slate-900 hover:bg-slate-800/90 border ${adminSelectedCostCodeJobId === j.id ? 'border-emerald-500/50' : 'border-slate-800'} ${isActive ? '' : 'opacity-65'} px-3 py-2 rounded-xl text-xs transition">
            <div class="flex flex-wrap items-center gap-1.5 min-w-0">
              <span class="text-white font-semibold truncate">${escCoreHtml(j.name)}</span>
              ${j.sage_job_number ? `<span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300">#${escCoreHtml(j.sage_job_number)}</span>` : ''}
              ${j.pm_name ? `<span class="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300">PM: ${escCoreHtml(j.pm_name)}</span>` : ''}
              <span class="px-1.5 py-0.5 rounded text-[10px] font-bold ${isActive ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300'}">${isActive ? 'Active' : 'Inactive'}</span>
              ${isActive ? `<span class="text-[10px] font-mono text-slate-400">(${ccCount} codes)</span>` : ''}
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              ${currentRole === 'admin' ? `
                <button type="button" onclick="event.stopPropagation(); toggleJobActiveStatus('${j.id}')" class="px-2.5 py-1 rounded-lg ${isActive ? 'bg-amber-950/70 hover:bg-amber-900 text-amber-300 border border-amber-500/30' : 'bg-emerald-950/70 hover:bg-emerald-900 text-emerald-300 border border-emerald-500/30'} font-bold text-[11px]">
                  ${isActive ? 'Deactivate' : 'Activate'}
                </button>
                <button type="button" onclick="event.stopPropagation(); removeJobName('${j.id}')" class="text-red-400 hover:text-red-300 font-bold px-1.5">✕</button>
              ` : ''}
            </div>
          </div>
        `;
      }).join('') || `<p class="text-xs text-slate-500 py-3 text-center">No ${adminJobStatusFilter !== 'all' ? adminJobStatusFilter : ''} jobs match your search.</p>`;

      const createJobFormContainer = document.getElementById('adminCreateJobFormContainer');
      if (createJobFormContainer) {
        createJobFormContainer.style.display = (currentRole === 'admin') ? 'block' : 'none';
      }
    }

    function renderAdminCostCodesListOnly() {
      const ccListEl = document.getElementById('adminCostCodesList');
      if (!ccListEl) return;

      const selectedJobObj = findJobAnywhere(adminSelectedCostCodeJobId);
      const adminFilteredCodes = adminSelectedCostCodeJobId ? getCostCodesForJob(adminSelectedCostCodeJobId) : [];

      const dropdownPool = [...state.jobs];
      if (selectedJobObj && !selectedJobObj.isCustom && !dropdownPool.some(j => j.id === selectedJobObj.id)) {
        dropdownPool.unshift(selectedJobObj);
      }

      const jobFilterHeader = dropdownPool.length
        ? `<div class="mb-2">
             <label class="block text-[10px] font-bold uppercase text-emerald-400 mb-1">Viewing Cost Codes For Job:</label>
             <select onchange="adminSelectedCostCodeJobId=this.value; renderAdminCostCodesListOnly();" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-2.5 py-2 text-xs text-white font-semibold">
               ${dropdownPool.map(j => `<option value="${j.id}" ${j.id === adminSelectedCostCodeJobId ? 'selected' : ''}>${escCoreHtml(j.name)}${j.active === false ? ' (Inactive)' : ''} (${getCostCodesForJob(j.id).length} codes)</option>`).join('')}
             </select>
           </div>`
        : '';

      ccListEl.innerHTML = jobFilterHeader + (adminFilteredCodes.map(c =>
        `<div class="flex justify-between items-center bg-slate-900 px-3 py-2 rounded-xl text-xs">
          <div>
            <span class="text-white font-medium">${escCoreHtml(c.name)}</span>
          </div>
          ${currentRole === 'admin' ? `<button onclick="removeCostCode('${c.id}')" class="text-red-400 font-bold px-2">✕</button>` : ''}
        </div>`
      ).join('') || `<p class="text-xs text-slate-500 py-2">No cost codes linked to ${selectedJobObj ? escCoreHtml(selectedJobObj.name) : 'this job'}.</p>`);
    }

    // Initialize Supabase synchronously for downstream modules, then boot data after receipt modules load
    initSupabaseClient();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        installReceiptsAccessGuard();
        initSideMenuObserver();
        syncSideMenuLabels();
      });
    } else {
      installReceiptsAccessGuard();
      initSideMenuObserver();
      syncSideMenuLabels();
    }

    Promise.resolve().then(async () => {
      state = await loadStateFromDB();
      if (isOnline && typeof window.flushOfflineReceiptsQueue === 'function') {
        await window.flushOfflineReceiptsQueue(false);
      }
      installReceiptsAccessGuard();
      initSideMenuObserver();
      syncSideMenuLabels();
      populateLoginUserDropdown();
      renderAll();
    });
