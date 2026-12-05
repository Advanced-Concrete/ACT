// =========================================================================
// ACT MASTER - APP CORE (RESTRICTED ADMIN JOB CREATION & EDITING)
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

        // 1. Strip all thinkingConfig parameters so v1beta never throws a 503/400 schema error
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

          // Only on 404 (slug mismatch, e.g. preview suffix), check /v1beta/models strictly for a Hydrogen model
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
                  .sort((a, b) => {
                    const aIs4 = /gemini-4/i.test(a) ? 0 : 1;
                    const bIs4 = /gemini-4/i.test(b) ? 0 : 1;
                    return aIs4 - bIs4;
                  });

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
        let candidateModels = [STRICT_OCR_MODEL, 'gemini-3.8-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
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

    // FULLSCREEN INTERACTIVE ZOOM VIEWER LOGIC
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
        const delta = e.deltaY < 0 ? 0.25 : -0.25;
        adjustFullscreenZoom(delta);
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

    // OCR API KEY ADMIN SETUP FUNCTIONS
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
      if (inputEl.type === 'password') {
        inputEl.type = 'text';
        btnEl.textContent = 'Hide';
      } else {
        inputEl.type = 'password';
        btnEl.textContent = 'Show';
      }
    }

    function toggleSbKeyVisibility() {
      const inputEl = document.getElementById('sbKeyInput');
      const btnEl = document.getElementById('btnToggleSbKeyVis');
      if (!inputEl || !btnEl) return;
      if (inputEl.type === 'password') {
        inputEl.type = 'text';
        btnEl.textContent = 'Hide';
      } else {
        inputEl.type = 'password';
        btnEl.textContent = 'Show';
      }
    }

    async function saveCanvasKey() {
      const val = document.getElementById('canvasKeyInput').value.trim();
      state.ocrApiKey = val;
      cachedWorkingModel = null;
      cachedHydrogenModel = null;
      try { localStorage.setItem('fieldops_canvas_key', val); } catch (e) {}

      // Push the OCR key to Supabase so all crew phones receive it automatically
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
    // STORAGE ENGINE: HYBRID SUPABASE + INDEXEDDB (LIVE CLOUD ROSTER)
    // =========================================================================
    const DB_NAME = 'FieldOps_Canvas_DB_v1';
    const STORE_NAME = 'app_state';

    function resolveCoreEmployeeRole(emp) {
      if (!emp) return 'crew';
      // Check localStorage roles_pm_meta if explicitly saved by Admin
      try {
        const raw = localStorage.getItem('fieldops_roles_pm_meta');
        if (raw) {
          const meta = JSON.parse(raw);
          const saved = meta?.empRoles?.[emp.id] || meta?.empRoles?.[emp.full_name];
          if (saved && saved.role) {
            if (saved.role !== 'crew' || saved.explicitly_saved) {
              return saved.role;
            }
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
      // Keep state.jobs strictly as Active jobs so Receipts, PDF Forms, PM Hub & Time Cards never show inactive jobs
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
    let stagedReceiptsList = [];
    let lastProcessedMedia = null;
    let toastTimer = null;
    const modalNotListedItems = new Set();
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
      if (!supabaseClient || !isOnline || !imageStr) {
        return imageStr;
      }
      // Strictly upload verified browser-safe raster data URLs (never raw HEIC)
      if (!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(imageStr)) {
        return imageStr;
      }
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

    // Fast single-row background persistence so receipt edits never block the UI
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

    // Roster card verification & bogus vendor store-number detection
    function isKnownRosterCard(last4, cardsList = state.cards) {
      if (!last4) return false;
      const clean = String(last4).replace(/\D/g, '');
      if (clean.length !== 4) return false;
      return Array.isArray(cardsList) && cardsList.some(c => c.last_four === clean);
    }

    function isStoreNumberFromVendor(last4, vendor, cardsList = state.cards) {
      if (!last4 || !vendor || !Array.isArray(cardsList) || cardsList.length === 0) return false;
      const clean4 = String(last4).replace(/\D/g, '');
      if (clean4.length !== 4) return false;
      if (isKnownRosterCard(clean4, cardsList)) return false;
      const re = new RegExp(`(?:#|\\b)${clean4}\\b`);
      return re.test(String(vendor));
    }

    function scrubBogusStatementCardNumbers(lines = state.statementLines, cardsList = state.cards) {
      if (!Array.isArray(lines) || !Array.isArray(cardsList) || cardsList.length === 0) return [];
      const touched = [];
      for (const s of lines) {
        let changed = false;
        if (isStoreNumberFromVendor(s.last_four, s.vendor, cardsList)) {
          if (s.reconciled_with_statement && isKnownRosterCard(s.ocr_last_four, cardsList)) {
            s.last_four = s.ocr_last_four;
            const c = cardsList.find(x => x.last_four === s.last_four);
            s.card_id = c ? c.id : null;
          } else {
            s.last_four = null;
            s.card_id = null;
          }
          changed = true;
        }
        if (isStoreNumberFromVendor(s.ocr_last_four, s.ocr_vendor || s.vendor, cardsList)) {
          s.ocr_last_four = isKnownRosterCard(s.last_four, cardsList) ? s.last_four : null;
          changed = true;
        }
        if (changed) {
          touched.push(s);
        }
      }
      return touched;
    }

    // Ensures linked records inherit clean statement Date, Amount, Vendor & real roster Card Last 4
    function hydrateLinkedStatementFields(item, cardsList = state.cards) {
      if (!item) return item;
      if (item.post_date) item.post_date = normalizeOcrDate(item.post_date) || item.post_date;
      if (item.ocr_post_date) item.ocr_post_date = normalizeOcrDate(item.ocr_post_date) || item.ocr_post_date;

      if (item.reconciled_with_statement) {
        item.vendor = item.vendor || item.ocr_vendor || null;
        item.amount = (item.amount !== null && item.amount !== undefined) ? item.amount : item.ocr_amount;
        item.post_date = item.post_date || item.ocr_post_date || null;

        const stmtCardKnown = isKnownRosterCard(item.last_four, cardsList);
        const ocrCardKnown = isKnownRosterCard(item.ocr_last_four, cardsList);
        const stmtCardBogus = isStoreNumberFromVendor(item.last_four, item.vendor, cardsList);
        const ocrCardBogus = isStoreNumberFromVendor(item.ocr_last_four, item.ocr_vendor || item.vendor, cardsList);

        let bestLast4 = null;
        if (stmtCardKnown) bestLast4 = item.last_four;
        else if (ocrCardKnown) bestLast4 = item.ocr_last_four;
        else if (!stmtCardBogus && item.last_four) bestLast4 = item.last_four;
        else if (!ocrCardBogus && item.ocr_last_four) bestLast4 = item.ocr_last_four;

        item.last_four = bestLast4;
        if (bestLast4 && Array.isArray(cardsList)) {
          const card = cardsList.find(c => c.last_four === bestLast4);
          if (card) item.card_id = card.id;
        }

        if (item.vendor) item.ocr_vendor = item.vendor;
        if (item.amount !== null && item.amount !== undefined) item.ocr_amount = item.amount;
        if (item.post_date) item.ocr_post_date = item.post_date;
        item.ocr_last_four = bestLast4;
      }
      return item;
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
            supabaseClient.from('employees').select('*').order('full_name'),
            supabaseClient.from('cards').select('*'),
            supabaseClient.from('jobs').select('*').order('name').limit(5000),
            supabaseClient.from('cost_codes').select('*').eq('active', true).order('name').limit(10000),
            supabaseClient.from('statement_lines').select('*').order('post_date', { ascending: false }),
            supabaseClient.from('app_settings').select('ocr_api_key').eq('id', 'global').maybeSingle()
          ]);

          if (!empRes.error && empRes.data?.length) localState.employees = empRes.data;
          if (!cardRes.error && cardRes.data?.length) localState.cards = cardRes.data;
          if (!jobRes.error && jobRes.data) {
            localState.allJobs = jobRes.data.map(j => ({ ...j, active: j.active !== false }));
            localState.jobs = localState.allJobs.filter(j => j.active !== false);
            // Sync Sage Job PM assignments into localStorage roles_pm_meta so PM Hub immediately reflects them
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
            localState.statementLines = stmtRes.data.map(row => hydrateLinkedStatementFields({
              ...row,
              amount: row.amount !== null && row.amount !== undefined ? Number(row.amount) : null,
              ocr_amount: row.ocr_amount !== null && row.ocr_amount !== undefined ? Number(row.ocr_amount) : null
            }, localState.cards));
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
      scrubBogusStatementCardNumbers(finalized.statementLines, finalized.cards);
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

      try {
        for (const line of state.statementLines) {
          if (line.receipt_image && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(line.receipt_image)) {
            line.receipt_image = await ensureReceiptUploadedToStorage(line.id, line.receipt_image);
          }
        }

        await Promise.all([
          state.employees.length ? supabaseClient.from('employees').upsert(
            state.employees.map(e => ({
              id: e.id,
              sage_emp_id: e.sage_emp_id || null,
              full_name: e.full_name,
              pin: e.pin || '1234',
              role: resolveCoreEmployeeRole(e),
              email: e.email || null,
              active: e.active !== false
            }))
          ) : Promise.resolve(),

          state.cards.length ? supabaseClient.from('cards').upsert(
            state.cards.map(c => ({
              id: c.id,
              last_four: c.last_four,
              assigned_employee_id: c.assigned_employee_id
            }))
          ) : Promise.resolve(),

          (state.jobs.length && state.jobs.length <= 100) ? supabaseClient.from('jobs').upsert(
            state.jobs.map(j => ({
              id: j.id,
              sage_job_number: j.sage_job_number || null,
              name: j.name,
              pm_employee_id: j.pm_employee_id || null,
              pm_name: j.pm_name || null,
              pm_email: j.pm_email || null,
              active: j.active !== false
            }))
          ) : Promise.resolve(),

          (state.costCodes.length && state.costCodes.length <= 250) ? supabaseClient.from('cost_codes').upsert(
            state.costCodes.map(c => ({
              id: c.id,
              job_id: c.job_id || null,
              sage_job_number: c.sage_job_number || null,
              sage_cost_code: c.sage_cost_code || null,
              name: c.name,
              active: true
            }))
          ) : Promise.resolve(),

          state.statementLines.length ? supabaseClient.from('statement_lines').upsert(
            state.statementLines.map(mapStatementLineForSupabase)
          ) : Promise.resolve()
        ]);
      } catch (err) {
        console.warn('Supabase background sync warning:', err);
      }
    }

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
          const existing = state.jobs.find(j => (j.sage_job_number && j.sage_job_number === jobNum) || j.name.toLowerCase() === combinedName.toLowerCase());
          if (existing) {
            existing.name = combinedName;
            existing.sage_job_number = jobNum;
          } else {
            state.jobs.push({
              id: `job-sage-${jobNum.replace(/[^a-zA-Z0-9_-]/g, '') || (Date.now() + '-' + i)}`,
              sage_job_number: jobNum,
              name: combinedName
            });
          }
          upserted++;
        }
      } else if (type === 'cost_codes') {
        for (let i = startIdx; i < rows.length; i++) {
          const cols = rows[i];
          if (!cols.length || !cols[0]) continue;
          const codeNum = cols[0].trim();
          const codeDesc = (cols[1] || '').trim();
          const combinedName = codeDesc && !codeNum.toLowerCase().includes(codeDesc.toLowerCase()) ? `${codeNum} ${codeDesc}` : codeNum;

          const existing = state.costCodes.find(c => (c.sage_cost_code && c.sage_cost_code === codeNum) || c.name.toLowerCase() === combinedName.toLowerCase());
          if (existing) {
            existing.name = combinedName;
            existing.sage_cost_code = codeNum;
          } else {
            state.costCodes.push({
              id: `cc-sage-${codeNum.replace(/[^a-zA-Z0-9_-]/g, '') || (Date.now() + '-' + i)}`,
              sage_cost_code: codeNum,
              name: combinedName
            });
          }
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

      await saveState();
      populateLoginUserDropdown();
      renderAll();
      const statusText = document.getElementById('sageImportStatusText');
      if (statusText) statusText.textContent = `✓ Synced ${upserted} Sage ${type.replace('_', ' ')} record(s).`;
      showSimpleToast(`Synced ${upserted} Sage ${type.replace('_', ' ')}`, false);
    }

    // LOGIN & DEDICATED PAGE NAVIGATION
    function populateLoginUserDropdown() {
      const sel = document.getElementById('loginUserSelect');
      if (!sel) return;
      const activeEmployees = (state.employees || []).filter(e => e.active !== false);

      if (activeEmployees.length > 0) {
        const crewOptions = activeEmployees.map(e => `<option value="${e.id}">${e.full_name}</option>`).join('');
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
          document.getElementById('topBarPageTitle').textContent = 'Receipts';
          updateTopBarIndicators();
          selectMenuFeature('receipts');
        } else {
          currentRole = 'crew';
          document.getElementById('topBarUserName').textContent = empRecord ? empRecord.full_name : 'Crew Member';
          document.getElementById('drawerUserName').textContent = empRecord ? empRecord.full_name : 'Crew Member';
          if (roleEl) {
            roleEl.textContent = 'Crew Member';
            roleEl.className = 'text-[11px] font-semibold text-slate-400';
          }
          document.getElementById('topBarPageTitle').textContent = 'Receipts';
          updateTopBarIndicators();
          selectMenuFeature('receipts');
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
      resetCrewFormInputs();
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

    // IMAGE PROCESSING, MULTI-TIER HEIC DECODER & SINGLE-PASS MULTI-RECEIPT SPLIT + BLIND OCR
    function scaleCanvasMax(sourceEl, maxDim) {
      let w = sourceEl.width || sourceEl.naturalWidth || 1000;
      let h = sourceEl.height || sourceEl.naturalHeight || 1000;
      if (w > maxDim || h > maxDim) {
        if (w > h) { h = Math.round((h * maxDim) / w); w = maxDim; }
        else { w = Math.round((w * maxDim) / h); h = maxDim; }
      }
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d').drawImage(sourceEl, 0, 0, w, h);
      return c;
    }

    function cropCanvasNormalized(sourceEl, box) {
      const sw = sourceEl.width || sourceEl.naturalWidth;
      const sh = sourceEl.height || sourceEl.naturalHeight;
      let [ymin, xmin, ymax, xmax] = box;
      const padY = (ymax - ymin) * 0.025;
      const padX = (xmax - xmin) * 0.025;
      ymin = Math.max(0, ymin - padY);
      xmin = Math.max(0, xmin - padX);
      ymax = Math.min(1000, ymax + padY);
      xmax = Math.min(1000, xmax + padX);

      const sx = Math.floor((xmin / 1000) * sw);
      const sy = Math.floor((ymin / 1000) * sh);
      const cw = Math.max(60, Math.floor(((xmax - xmin) / 1000) * sw));
      const ch = Math.max(60, Math.floor(((ymax - ymin) / 1000) * sh));

      const c = document.createElement('canvas');
      c.width = cw;
      c.height = ch;
      c.getContext('2d').drawImage(sourceEl, sx, sy, cw, ch, 0, 0, cw, ch);
      return c;
    }

    async function inspectImageMagicBytes(blob) {
      try {
        const buf = await blob.slice(0, 16).arrayBuffer();
        const b = new Uint8Array(buf);
        if (b.length >= 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'jpeg';
        if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'png';
        if (b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'pdf';
        if (b.length >= 12) {
          const riff = String.fromCharCode(b[0], b[1], b[2], b[3]);
          const webp = String.fromCharCode(b[8], b[9], b[10], b[11]);
          if (riff === 'RIFF' && webp === 'WEBP') return 'webp';
          const box = String.fromCharCode(b[4], b[5], b[6], b[7]);
          const brand = String.fromCharCode(b[8], b[9], b[10], b[11]).toLowerCase();
          if (
            box === 'ftyp' &&
            ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1'].includes(brand)
          ) {
            return 'heic';
          }
        }
      } catch (e) {}
      return 'unknown';
    }

    function decodeBlobToCanvas(blob, maxDim = 2400) {
      return new Promise((resolve, reject) => {
        const objUrl = URL.createObjectURL(blob);
        const img = new Image();
        img.colorSpace = 'srgb';
        img.onload = () => {
          URL.revokeObjectURL(objUrl);
          if (!img.naturalWidth || !img.naturalHeight) {
            return reject(new Error('Image decoded with zero dimensions'));
          }
          try {
            resolve(scaleCanvasMax(img, maxDim));
          } catch (err) {
            reject(err);
          }
        };
        img.onerror = () => {
          URL.revokeObjectURL(objUrl);
          reject(new Error('Browser cannot natively decode this image'));
        };
        img.src = objUrl;
      });
    }

    // Shared multi-tier iPhone HEIC -> JPEG converter (Native -> heic-to/libheif 1.23 -> heic2any)
    window.actConvertHeicToJpegBlob = async function actConvertHeicToJpegBlob(file, quality = 0.90) {
      // Tier 1: Native browser decode (instant hardware decode on Safari/iOS/macOS)
      try {
        const nativeCanvas = await decodeBlobToCanvas(file, 2400);
        const nativeBlob = await new Promise(res => nativeCanvas.toBlob(res, 'image/jpeg', quality));
        if (nativeBlob && nativeBlob.size > 0) return nativeBlob;
      } catch (e) {}

      // Tier 2: Modern heic-to (libheif 1.23+, handles iOS 17/18/26 HDR & Gain Map HEICs)
      const heicToFn = typeof window.HeicTo === 'function'
        ? window.HeicTo
        : (window.HeicTo && typeof window.HeicTo.heicTo === 'function' ? window.HeicTo.heicTo : null);
      if (heicToFn) {
        try {
          const out = await heicToFn({ blob: file, type: 'image/jpeg', quality });
          if (out && out.size > 0) return out;
        } catch (e) {
          console.warn('[HEIC] HeicTo decode failed, trying fallback:', e);
        }
      }

      // Tier 3: Legacy heic2any fallback
      if (typeof window.heic2any === 'function') {
        try {
          const out = await window.heic2any({ blob: file, toType: 'image/jpeg', quality });
          const first = Array.isArray(out) ? out[0] : out;
          if (first && first.size > 0) return first;
        } catch (e) {
          console.warn('[HEIC] heic2any fallback failed:', e);
        }
      }

      throw new Error('Could not convert iPhone HEIC image to JPEG.');
    };

    async function processFileToDataUrl(file) {
      const lowerName = (file.name || '').toLowerCase();
      const magic = await inspectImageMagicBytes(file);

      if ((file.type === 'application/pdf' || lowerName.endsWith('.pdf') || magic === 'pdf') && window.pdfjsLib) {
        try {
          const arrayBuffer = await file.arrayBuffer();
          const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
          const page = await pdf.getPage(1);
          const viewport = page.getViewport({ scale: 2.2 });
          const canvas = document.createElement('canvas');
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
          return {
            ok: true,
            sourceCanvas: canvas,
            displayDataUrl: scaleCanvasMax(canvas, 2200).toDataURL('image/jpeg', 0.88),
            ocrBase64: scaleCanvasMax(canvas, 1500).toDataURL('image/jpeg', 0.82).split(',')[1],
            mimeType: 'image/jpeg'
          };
        } catch (e) {
          return { ok: false, error: `Could not render PDF "${file.name}": ${e.message}` };
        }
      }

      const looksHeicByMeta = lowerName.endsWith('.heic') || lowerName.endsWith('.heif') || /heic|heif/i.test(file.type || '');
      const isHeic = magic === 'heic' || (magic === 'unknown' && looksHeicByMeta);

      let workingBlob = file;
      let triedHeicConvert = false;

      if (isHeic) {
        triedHeicConvert = true;
        try {
          workingBlob = await window.actConvertHeicToJpegBlob(file, 0.90);
        } catch (heicErr) {
          return {
            ok: false,
            error: `Could not convert HEIC photo "${file.name}". Refresh the page or retake as JPEG.`
          };
        }
      }

      let masterCanvas = null;
      try {
        masterCanvas = await decodeBlobToCanvas(workingBlob, 2400);
      } catch (firstErr) {
        // Last-chance recovery if an iPhone HEIC had a disguised .jpg extension or unusual box header
        if (!triedHeicConvert) {
          try {
            const converted = await window.actConvertHeicToJpegBlob(file, 0.90);
            masterCanvas = await decodeBlobToCanvas(converted, 2400);
          } catch (retryErr) {
            return {
              ok: false,
              error: `Image "${file.name}" could not be decoded as a valid photo.`
            };
          }
        } else {
          return {
            ok: false,
            error: `Converted HEIC "${file.name}" could not be rendered.`
          };
        }
      }

      const displayDataUrl = masterCanvas.toDataURL('image/jpeg', 0.88);
      const ocrBase64 = scaleCanvasMax(masterCanvas, 1500).toDataURL('image/jpeg', 0.82).split(',')[1];
      return {
        ok: true,
        sourceCanvas: masterCanvas,
        displayDataUrl,
        ocrBase64,
        mimeType: 'image/jpeg'
      };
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

    function normalizeOcrAmount(raw) {
      if (raw === null || raw === undefined || raw === '') return null;
      const val = parseFloat(String(raw).replace(/[^0-9.]/g, ''));
      return (!isNaN(val) && val > 0) ? val : null;
    }

    function normalizeOcrLastFour(raw) {
      if (!raw) return null;
      const str = String(raw).trim();
      if (!str || str.toLowerCase() === 'null') return null;
      const d = str.replace(/\D/g, '');
      return d.length === 4 ? d : (d.length > 4 ? d.slice(-4) : null);
    }

    async function extractReceiptOcrStrict(processedMedia) {
      const promptText = `You are a strict, high-precision blind receipt OCR engine. Read ONLY the text visibly printed on this receipt image. Do NOT guess or fabricate any value.
Extract these 4 fields and return ONLY a valid JSON object:
{
  "vendor": "Merchant/Store name printed at the top of the receipt (e.g. 'MAVERIK', 'HOME DEPOT', 'ROST FORM & SUPPLY, LLC') or null",
  "amount": 0.00,
  "date": "YYYY-MM-DD or null",
  "last_four": "4-digit credit/debit card number or null"
}
CRITICAL RULES:
1. "vendor": Read the primary store/business name header.
2. "amount": Read the final TOTAL charged (e.g. 'TOTAL', 'TOTAL PURCHASES', 'AMOUNT TENDERED', 'BALANCE DUE'). Do NOT use subtotal or tax alone.
3. "date": Read the transaction date printed on the receipt (e.g. '07-31-2026' -> '2026-07-31').
4. "last_four": Look ONLY for a masked payment card number such as 'XXXX2862', '************2862', 'CARD # 2862', 'VISA 2862', 'MC 2862', or 'ACCT # ...2862'. NEVER use store numbers (like '#5087'), zip codes (like '65806'), invoice numbers, or auth codes.`;

      try {
        const apiResult = await callGeminiWithFallback({
          contents: [{
            role: 'user',
            parts: [
              { text: promptText },
              { inlineData: { mimeType: processedMedia.mimeType, data: processedMedia.ocrBase64 } }
            ]
          }],
          generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingBudget: 0 }
          }
        }, { strictHydrogen: true });

        if (!apiResult.ok) {
          return { vendor: null, amount: null, post_date: null, last_four: null, errorReason: apiResult.errorReason };
        }

        const rawText = (apiResult.data?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought && p.text).map(p => p.text).join('\n');
        const cleaned = rawText.replace(/```json|```/gi, '').trim();
        const parsed = JSON.parse(cleaned.match(/\{[\s\S]*\}/)?.[0] || cleaned);

        const vendor = (typeof parsed.vendor === 'string' && parsed.vendor.trim() && parsed.vendor.trim().toLowerCase() !== 'null')
          ? parsed.vendor.trim().toUpperCase() : null;

        return {
          vendor,
          amount: normalizeOcrAmount(parsed.amount),
          post_date: normalizeOcrDate(parsed.date),
          last_four: normalizeOcrLastFour(parsed.last_four),
          errorReason: null
        };
      } catch (err) {
        return { vendor: null, amount: null, post_date: null, last_four: null, errorReason: `OCR Error: ${err.message}` };
      }
    }

    async function detectAndScanReceiptsFast(processedMedia) {
      const prompt = `Examine this image for physical paper receipts or invoices.
If multiple separate receipts are laid out side-by-side or in a grid, return an entry for EACH separate receipt ordered left-to-right, top-to-bottom. If there is only 1 receipt, return 1 entry.
For each receipt, provide its tight 2D bounding box [ymin, xmin, ymax, xmax] scaled 0 to 1000 AND read the visible text on that receipt:
Return ONLY JSON in this exact format:
{
  "receipts": [
    {
      "box_2d": [ymin, xmin, ymax, xmax],
      "vendor": "Store/Merchant name or null",
      "amount": 0.00,
      "date": "YYYY-MM-DD or null",
      "last_four": "4-digit masked payment card number (e.g. from XXXX2862) or null"
    }
  ]
}
Rules: Never use store numbers, zip codes, or invoice numbers as last_four. Read the final total for amount.`;

      try {
        const res = await callGeminiWithFallback({
          contents: [{
            role: 'user',
            parts: [
              { text: prompt },
              { inlineData: { mimeType: processedMedia.mimeType, data: processedMedia.ocrBase64 } }
            ]
          }],
          generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingBudget: 0 }
          }
        }, { strictHydrogen: true });

        if (!res.ok) return { ok: false, receipts: null, errorReason: res.errorReason };
        const rawText = (res.data?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought && p.text).map(p => p.text).join('\n');
        const cleaned = rawText.replace(/```json|```/gi, '').trim();
        const parsed = JSON.parse(cleaned.match(/\{[\s\S]*\}/)?.[0] || cleaned);
        if (Array.isArray(parsed.receipts) && parsed.receipts.length > 0) {
          return { ok: true, receipts: parsed.receipts, errorReason: null };
        }
        return { ok: true, receipts: null, errorReason: null };
      } catch (e) {
        return { ok: true, receipts: null, errorReason: null };
      }
    }

    async function splitAndScanReceipts(processedMedia) {
      const detRes = await detectAndScanReceiptsFast(processedMedia);
      if (!detRes.ok) {
        return [{
          index: 1,
          totalSplit: 1,
          displayDataUrl: processedMedia.displayDataUrl,
          ocr: { vendor: null, amount: null, post_date: null, last_four: null, errorReason: detRes.errorReason }
        }];
      }

      const detected = detRes.receipts;

      if (detected && detected.length > 1 && processedMedia.sourceCanvas) {
        const validBoxes = detected.filter(r =>
          Array.isArray(r.box_2d) &&
          r.box_2d.length === 4 &&
          (r.box_2d[2] - r.box_2d[0]) > 70 &&
          (r.box_2d[3] - r.box_2d[1]) > 60
        );

        if (validBoxes.length > 1) {
          const results = await Promise.all(validBoxes.map(async (item, idx) => {
            const cropCan = cropCanvasNormalized(processedMedia.sourceCanvas, item.box_2d);
            const cropMedia = {
              sourceCanvas: cropCan,
              displayDataUrl: scaleCanvasMax(cropCan, 1800).toDataURL('image/jpeg', 0.88),
              ocrBase64: scaleCanvasMax(cropCan, 1100).toDataURL('image/jpeg', 0.82).split(',')[1],
              mimeType: 'image/jpeg'
            };

            const initialOcr = {
              vendor: (typeof item.vendor === 'string' && item.vendor.trim() && item.vendor.trim().toLowerCase() !== 'null') ? item.vendor.trim().toUpperCase() : null,
              amount: normalizeOcrAmount(item.amount),
              post_date: normalizeOcrDate(item.date),
              last_four: normalizeOcrLastFour(item.last_four),
              errorReason: null
            };

            if (!initialOcr.vendor || initialOcr.amount === null || !initialOcr.post_date) {
              const refined = await extractReceiptOcrStrict(cropMedia);
              return {
                index: idx + 1,
                totalSplit: validBoxes.length,
                displayDataUrl: cropMedia.displayDataUrl,
                ocr: {
                  vendor: refined.vendor || initialOcr.vendor,
                  amount: refined.amount !== null ? refined.amount : initialOcr.amount,
                  post_date: refined.post_date || initialOcr.post_date,
                  last_four: refined.last_four || initialOcr.last_four,
                  errorReason: refined.errorReason
                }
              };
            }

            return {
              index: idx + 1,
              totalSplit: validBoxes.length,
              displayDataUrl: cropMedia.displayDataUrl,
              ocr: initialOcr
            };
          }));

          return results;
        }
      }

      if (detected && detected.length === 1) {
        const d0 = detected[0];
        const fastSingle = {
          vendor: (typeof d0.vendor === 'string' && d0.vendor.trim() && d0.vendor.trim().toLowerCase() !== 'null') ? d0.vendor.trim().toUpperCase() : null,
          amount: normalizeOcrAmount(d0.amount),
          post_date: normalizeOcrDate(d0.date),
          last_four: normalizeOcrLastFour(d0.last_four),
          errorReason: null
        };
        if (fastSingle.vendor && fastSingle.amount !== null && fastSingle.post_date) {
          return [{
            index: 1,
            totalSplit: 1,
            displayDataUrl: processedMedia.displayDataUrl,
            ocr: fastSingle
          }];
        }
      }

      const singleOcr = await extractReceiptOcrStrict(processedMedia);
      return [{
        index: 1,
        totalSplit: 1,
        displayDataUrl: processedMedia.displayDataUrl,
        ocr: singleOcr
      }];
    }

    function styleFieldForOcrStatus(inputEl, isExtracted, placeholder) {
      inputEl.className = isExtracted
        ? 'w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white font-semibold focus:outline-none focus:border-emerald-500'
        : 'w-full bg-red-950/90 border-2 border-red-500 rounded-lg px-2.5 py-2 text-xs text-red-100 placeholder-red-300 font-bold focus:outline-none';
      inputEl.placeholder = isExtracted ? '' : (placeholder || 'Missing');
    }

    // CREW SINGLE OR MULTI-RECEIPT WORKFLOW
    async function handleCrewSingleFile(event) {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;

      document.getElementById('captureButtonsGrid').classList.add('hidden');
      document.getElementById('crewInspectionBox').classList.remove('hidden');

      const statusBadge = document.getElementById('ocrStatusBadge');
      const container = document.getElementById('crewStagedReceiptsContainer');
      const submitBtn = document.getElementById('submitReceiptBtn');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Converting & Scanning Receipt(s)...';
      if (statusBadge) {
        statusBadge.textContent = 'Converting Photo to JPEG...';
        statusBadge.className = 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-indigo-500/20 text-indigo-300 animate-pulse';
      }
      if (container) {
        container.innerHTML = `<div class="p-6 text-center text-xs text-slate-400">Preparing image (converting HEIC if needed)...</div>`;
      }

      const processed = await processFileToDataUrl(file);
      if (!processed || !processed.ok) {
        resetCrewFormInputs();
        showSimpleToast(processed?.error || 'Could not process receipt image.', true);
        return;
      }

      lastProcessedMedia = { file, processed };
      await runOcrAndPopulateCrewStaged(file.name, processed);
    }

    async function retryCurrentReceiptOcr() {
      if (lastProcessedMedia) {
        await runOcrAndPopulateCrewStaged(lastProcessedMedia.file.name, lastProcessedMedia.processed);
      }
    }

    async function runOcrAndPopulateCrewStaged(fileName, processed) {
      const statusBadge = document.getElementById('ocrStatusBadge');
      const container = document.getElementById('crewStagedReceiptsContainer');
      const submitBtn = document.getElementById('submitReceiptBtn');

      statusBadge.textContent = 'Scanning via Gemini 4 Hydrogen...';
      statusBadge.className = 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-indigo-500/20 text-indigo-300 animate-pulse';
      container.innerHTML = `<div class="p-6 text-center text-xs text-slate-400">Checking for single or multiple receipts & reading printed values...</div>`;

      const splitItems = await splitAndScanReceipts(processed);

      stagedReceiptsList = splitItems.map((item, i) => ({
        fileName: splitItems.length > 1 ? `${fileName} (Receipt ${i + 1} of ${splitItems.length})` : fileName,
        receipt_image: item.displayDataUrl,
        vendor: item.ocr.vendor,
        amount: item.ocr.amount,
        post_date: item.ocr.post_date,
        last_four: item.ocr.last_four,
        errorReason: item.ocr.errorReason
      }));

      renderCrewStagedReceiptsUI();

      const firstErr = stagedReceiptsList.find(r => r.errorReason)?.errorReason;
      const totalCount = stagedReceiptsList.length;
      const anyMissing = stagedReceiptsList.some(r => !r.vendor || r.amount === null || !r.post_date || !r.last_four);

      if (firstErr) {
        statusBadge.textContent = 'Hydrogen OCR Error';
        statusBadge.className = 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300 border border-red-500/40';
        showSimpleToast(firstErr, true);
      } else if (totalCount > 1) {
        statusBadge.textContent = `Split into ${totalCount} Receipts • ${anyMissing ? 'Review Highlighted Fields' : 'All Complete'}`;
        statusBadge.className = anyMissing
          ? 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40'
          : 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-emerald-500/20 text-emerald-300';
      } else {
        statusBadge.textContent = anyMissing ? 'OCR Incomplete' : 'OCR Complete (4 Hydrogen)';
        statusBadge.className = anyMissing
          ? 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300 border border-red-500/40'
          : 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-emerald-500/20 text-emerald-300';
      }

      submitBtn.disabled = false;
      submitBtn.className = 'w-full py-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.99] text-white font-bold text-sm shadow-lg transition cursor-pointer';
      submitBtn.textContent = totalCount > 1 ? `Submit All ${totalCount} Split Receipts` : 'Submit Receipt';
    }

    function renderCrewStagedReceiptsUI() {
      const container = document.getElementById('crewStagedReceiptsContainer');
      container.innerHTML = stagedReceiptsList.map((r, idx) => {
        const vClass = r.vendor !== null
          ? 'w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white font-semibold'
          : 'w-full bg-red-950/90 border-2 border-red-500 rounded-lg px-2.5 py-2 text-xs text-red-100 placeholder-red-300 font-bold';
        const aClass = r.amount !== null
          ? 'w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white font-mono font-bold'
          : 'w-full bg-red-950/90 border-2 border-red-500 rounded-lg px-2.5 py-2 text-xs text-red-100 placeholder-red-300 font-mono font-bold';
        const dClass = r.post_date !== null
          ? 'w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white'
          : 'w-full bg-red-950/90 border-2 border-red-500 rounded-lg px-2.5 py-2 text-xs text-red-100 placeholder-red-300 font-bold';
        const cClass = r.last_four !== null
          ? 'w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white font-mono font-bold'
          : 'w-full bg-red-950/90 border-2 border-red-500 rounded-lg px-2.5 py-2 text-xs text-red-100 placeholder-red-300 font-mono font-bold';

        return `
          <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2.5">
            ${stagedReceiptsList.length > 1 ? `<div class="text-xs font-bold text-emerald-400">Receipt ${idx + 1} of ${stagedReceiptsList.length}</div>` : ''}
            ${r.errorReason ? `<div class="p-2 rounded-lg bg-red-950 border border-red-500/60 text-[11px] text-red-200 font-semibold">${escCoreHtml(r.errorReason)}</div>` : ''}
            <div onclick="openFullscreenZoom(stagedReceiptsList[${idx}].receipt_image)" class="relative cursor-pointer rounded-xl overflow-auto border border-slate-800 bg-black flex items-center justify-center max-h-72">
              <img src="${r.receipt_image}" class="w-auto h-auto max-h-64 object-contain mx-auto" alt="Receipt Preview" />
              <div class="sticky bottom-2 right-2 bg-black/80 text-white text-[11px] font-semibold px-2.5 py-1 rounded-lg pointer-events-none border border-slate-700">Tap to Full-Screen Zoom</div>
            </div>
            <div class="grid grid-cols-3 gap-2 pt-1">
              <div class="col-span-2">
                <label class="block text-[11px] text-slate-400 mb-0.5">Vendor (Scanned)</label>
                <input type="text" value="${r.vendor || ''}" placeholder="Missing: Vendor" oninput="handleStagedFieldFix(${idx}, 'vendor', this)" class="${vClass}" />
              </div>
              <div>
                <label class="block text-[11px] text-slate-400 mb-0.5">Total ($)</label>
                <input type="number" step="0.01" value="${r.amount !== null ? r.amount.toFixed(2) : ''}" placeholder="Missing" oninput="handleStagedFieldFix(${idx}, 'amount', this)" class="${aClass}" />
              </div>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="block text-[11px] text-slate-400 mb-0.5">Receipt Date</label>
                <input type="date" value="${r.post_date || ''}" onchange="handleStagedFieldFix(${idx}, 'post_date', this)" class="${dClass}" />
              </div>
              <div>
                <label class="block text-[11px] text-slate-400 mb-0.5">Card Last 4</label>
                <input type="text" maxlength="4" value="${r.last_four || ''}" placeholder="Missing" oninput="handleStagedFieldFix(${idx}, 'last_four', this)" class="${cClass}" />
              </div>
            </div>
          </div>
        `;
      }).join('');
    }

    function handleStagedFieldFix(idx, key, inputEl) {
      const target = stagedReceiptsList[idx];
      if (!target) return;
      const val = inputEl.value.trim();
      if (key === 'amount') {
        const n = parseFloat(val);
        target.amount = (!isNaN(n) && n > 0) ? n : null;
        styleFieldForOcrStatus(inputEl, target.amount !== null, 'Missing');
      } else if (key === 'last_four') {
        const d = val.replace(/\D/g, '').slice(0, 4);
        inputEl.value = d;
        target.last_four = d.length === 4 ? d : null;
        styleFieldForOcrStatus(inputEl, target.last_four !== null, 'Missing');
      } else {
        target[key] = val ? val.toUpperCase() : null;
        styleFieldForOcrStatus(inputEl, target[key] !== null, 'Missing');
      }
    }

    async function submitCrewReceipt() {
      if (!stagedReceiptsList.length) return;
      const jobSelectVal = document.getElementById('crewJobSelect')?.value || '';
      let jobId = null;
      let costCodeId = null;

      if (jobSelectVal === window.NOT_LISTED_JOB_ID) {
        const customJob = (document.getElementById('crewCustomJobInput')?.value || '').trim();
        const customCc = (document.getElementById('crewCustomCostCodeInput')?.value || '').trim();
        jobId = window.makeCustomEntryId(customJob);
        costCodeId = window.makeCustomEntryId(customCc);
      } else {
        jobId = jobSelectVal || null;
        costCodeId = document.getElementById('crewCostCodeSelect')?.value || null;
      }

      const createdOrUpdated = [];
      for (let i = 0; i < stagedReceiptsList.length; i++) {
        const r = stagedReceiptsList[i];
        const matchedCard = r.last_four ? state.cards.find(c => c.last_four === r.last_four) : null;
        const payload = {
          id: 'rcpt-' + Date.now() + '-' + i,
          employee_id: activeCrewEmployeeId,
          card_id: matchedCard ? matchedCard.id : null,
          last_four: r.last_four,
          post_date: r.post_date,
          vendor: r.vendor,
          amount: r.amount,
          job_id: jobId,
          cost_code_id: costCodeId,
          receipt_image: r.receipt_image
        };

        if (!isOnline) {
          state.offlineQueue.unshift(payload);
        } else {
          const item = integrateUploadedReceipt(payload);
          if (item) createdOrUpdated.push(item);
        }
      }

      resetCrewFormInputs();
      renderAll();
      showSimpleToast(isOnline ? 'Upload Complete' : 'Upload Queued Offline', !isOnline);

      if (!isOnline) {
        saveState();
      } else {
        for (const item of createdOrUpdated) {
          await saveSingleStatementLine(item);
        }
      }
    }

    function resetCrewFormInputs() {
      stagedReceiptsList = [];
      lastProcessedMedia = null;
      const box = document.getElementById('crewInspectionBox');
      if (box) box.classList.add('hidden');
      const grid = document.getElementById('captureButtonsGrid');
      if (grid) grid.classList.remove('hidden');
      const cont = document.getElementById('crewStagedReceiptsContainer');
      if (cont) cont.innerHTML = '';
      const customJobInp = document.getElementById('crewCustomJobInput');
      if (customJobInp) customJobInp.value = '';
      const customCcInp = document.getElementById('crewCustomCostCodeInput');
      if (customCcInp) customCcInp.value = '';
      const btn = document.getElementById('submitReceiptBtn');
      if (btn) {
        btn.disabled = true;
        btn.className = 'w-full py-4 rounded-xl bg-slate-700 text-slate-400 font-bold text-sm transition cursor-not-allowed';
        btn.textContent = 'Take Picture to Submit';
      }
    }

    // STRICT RECONCILIATION ENGINE
    function vendorSimilarityScore(v1, v2) {
      if (!v1 || !v2) return 0;
      const clean = s => s.toUpperCase().replace(/[^A-Z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3);
      const words1 = clean(v1);
      const words2 = clean(v2);
      if (!words1.length || !words2.length) return 0;
      if (v1.toUpperCase().includes(words2[0]) || v2.toUpperCase().includes(words1[0])) return 25;
      for (const w1 of words1) {
        for (const w2 of words2) {
          if (w1 === w2 || w1.startsWith(w2) || w2.startsWith(w1)) return 20;
        }
      }
      return 0;
    }

    function dateProximityScore(d1, d2) {
      if (!d1 || !d2) return 0;
      const t1 = Date.parse(d1);
      const t2 = Date.parse(d2);
      if (isNaN(t1) || isNaN(t2)) return 0;
      const diffDays = Math.abs(t1 - t2) / (1000 * 60 * 60 * 24);
      if (diffDays === 0) return 30;
      if (diffDays <= 4) return 20;
      if (diffDays <= 7) return 10;
      return -40;
    }

    function getDisplayAmountNum(item) {
      const raw = item.reconciled_with_statement
        ? ((item.amount !== null && item.amount !== undefined) ? item.amount : item.ocr_amount)
        : ((item.ocr_amount !== null && item.ocr_amount !== undefined) ? item.ocr_amount : item.amount);
      return Number(raw) || 0;
    }

    function getResolvedDisplayFields(item) {
      if (item.reconciled_with_statement) {
        return {
          vendor: item.vendor || item.ocr_vendor || null,
          amount: (item.amount !== null && item.amount !== undefined) ? item.amount : item.ocr_amount,
          date: normalizeOcrDate(item.post_date || item.ocr_post_date) || null,
          last4: item.last_four || item.ocr_last_four || null
        };
      }
      return {
        vendor: item.ocr_vendor || item.vendor || null,
        amount: (item.ocr_amount !== null && item.ocr_amount !== undefined) ? item.ocr_amount : item.amount,
        date: normalizeOcrDate(item.ocr_post_date || item.post_date) || null,
        last4: item.ocr_last_four || item.last_four || null
      };
    }

    // True once all 7 receipt fields are present (sufficient for green status for Crew/Supervisors/PMs)
    function hasAllReceiptInfo(item) {
      const fields = getResolvedDisplayFields(item);
      const hasImage = Boolean(item.receipt_image);
      const hasVendor = Boolean(fields.vendor);
      const hasAmount = fields.amount !== null && fields.amount !== undefined;
      const hasDate = Boolean(fields.date);
      const hasCard = Boolean(fields.last4);
      const hasJob = Boolean(item.job_id && (!window.isCustomEntryId(item.job_id) || window.getCustomEntryText(item.job_id)));
      const hasCostCode = Boolean(item.cost_code_id && (!window.isCustomEntryId(item.cost_code_id) || window.getCustomEntryText(item.cost_code_id)));
      return hasImage && hasVendor && hasAmount && hasDate && hasCard && hasJob && hasCostCode;
    }

    // True only when 100% of receipt info AND bank statement link are in place (Admin green status)
    function isItemFullyReconciled(item) {
      return hasAllReceiptInfo(item) && Boolean(item.reconciled_with_statement);
    }

    // Mutually exclusive visual stage per role:
    // - Admin:
    //   'matched'        (Green)  = all 7 fields + linked to statement
    //   'unlinked_ready' (Yellow) = all 7 fields filled out, awaiting statement link
    //   'linked_missing' (Blue)   = linked to statement line, still missing info
    //   'missing'        (Red)    = neither a statement link nor all 7 info fields
    // - Crew/Supervisor/PM:
    //   'matched'        (Green)  = all 7 fields filled out
    //   'missing'        (Red)    = missing any required field
    function getReceiptVisualStage(item, forAdmin = (currentRole === 'admin')) {
      const allInfo = hasAllReceiptInfo(item);
      if (forAdmin) {
        if (allInfo && item.reconciled_with_statement) return 'matched';
        if (allInfo && !item.reconciled_with_statement) return 'unlinked_ready';
        if (!allInfo && item.reconciled_with_statement) return 'linked_missing';
        return 'missing';
      }
      return allInfo ? 'matched' : 'missing';
    }

    function getReceiptBannerConfig(item) {
      const stage = getReceiptVisualStage(item, currentRole === 'admin');
      if (stage === 'matched') {
        return {
          bannerClass: 'p-2.5 rounded-xl bg-emerald-950/60 border border-emerald-500/40 text-emerald-200 text-xs flex items-center justify-between gap-2',
          text: currentRole === 'admin'
            ? '✓ Fully Reconciled & Linked to Statement'
            : '✓ Complete — All Receipt Information Entered'
        };
      }
      if (stage === 'unlinked_ready') {
        return {
          bannerClass: 'p-2.5 rounded-xl bg-amber-950/60 border border-amber-500/50 text-amber-200 text-xs flex items-center justify-between gap-2',
          text: '⏳ All Info Complete — Awaiting Statement Link'
        };
      }
      if (stage === 'linked_missing') {
        return {
          bannerClass: 'p-2.5 rounded-xl bg-sky-950/60 border border-sky-500/50 text-sky-200 text-xs flex items-center justify-between gap-2',
          text: 'ℹ Linked to Statement — Missing Required Field(s)'
        };
      }
      return {
        bannerClass: 'p-2.5 rounded-xl bg-red-950/60 border border-red-500/40 text-red-200 text-xs flex items-center justify-between gap-2',
        text: '⚠ Incomplete — Requires All 4 Fields + Job Name & Cost Code'
      };
    }

    function refreshItemStatus(item) {
      hydrateLinkedStatementFields(item);
      item.status = isItemFullyReconciled(item) ? 'matched' : 'missing';
    }

    function findBestStatementMatchDetailed(payload, excludeId = null) {
      if (payload.amount === null || payload.amount === undefined) return null;

      const knownCards = new Set((state.cards || []).map(c => c.last_four).filter(Boolean));
      const hasRoster = knownCards.size > 0;
      const payloadLast4 = isStoreNumberFromVendor(payload.last_four, payload.vendor) ? null : payload.last_four;
      const payloadCardIsKnown = Boolean(payloadLast4 && knownCards.has(payloadLast4));

      let bestScore = -999;
      let topMatches = [];

      for (const s of state.statementLines) {
        if (excludeId && s.id === excludeId) continue;
        if (s.receipt_image) continue; // Never overwrite an already-linked statement line
        if (s.amount === null || s.amount === undefined) continue;

        const amtDiff = Math.abs(Number(s.amount) - Number(payload.amount));
        if (amtDiff > 0.02) continue;

        const vScore = vendorSimilarityScore(payload.vendor, s.vendor);
        const dScore = dateProximityScore(payload.post_date, s.post_date);
        if (dScore < 0) continue; // > 7 days apart

        const stmtLast4 = isStoreNumberFromVendor(s.last_four, s.vendor) ? null : s.last_four;
        const stmtCardIsKnown = Boolean(stmtLast4 && knownCards.has(stmtLast4));

        let cardExactMatch = false;
        let score = 50 + dScore + vScore;

        if (payloadLast4 && stmtLast4) {
          if (payloadLast4 === stmtLast4) {
            cardExactMatch = true;
            score += 40;
          } else if (!hasRoster || (payloadCardIsKnown && stmtCardIsKnown)) {
            // Hard reject mismatch between two real company cards (protects same-amount/same-day collisions)
            continue;
          } else if (vScore < 20) {
            // Non-roster/misread card number on one side -> require strong vendor match
            continue;
          }
        }

        if (score > bestScore) {
          bestScore = score;
          topMatches = [{ line: s, cardExactMatch, score }];
        } else if (score === bestScore) {
          topMatches.push({ line: s, cardExactMatch, score });
        }
      }

      if (bestScore < 50 || topMatches.length === 0) return null;

      // Ambiguity protection: if 2+ open statement lines tie for the top score without a unique card match, do not guess
      if (topMatches.length > 1) {
        const cardMatchedTies = topMatches.filter(m => m.cardExactMatch);
        if (cardMatchedTies.length === 1) {
          return cardMatchedTies[0];
        }
        return null;
      }

      return topMatches[0];
    }

    function findBestStatementMatch(payload, excludeId = null) {
      const res = findBestStatementMatchDetailed(payload, excludeId);
      return res ? res.line : null;
    }

    function applyReceiptOntoStatementLine(targetStmt, receiptData) {
      targetStmt.receipt_image = receiptData.receipt_image;
      targetStmt.job_id = receiptData.job_id || targetStmt.job_id;
      targetStmt.cost_code_id = receiptData.cost_code_id || targetStmt.cost_code_id;

      // Bank statement values backfill missing/misread OCR fields; real roster card always wins over a bogus store #
      targetStmt.vendor = targetStmt.vendor || receiptData.vendor || null;
      targetStmt.amount = (targetStmt.amount !== null && targetStmt.amount !== undefined)
        ? targetStmt.amount
        : receiptData.amount;
      targetStmt.post_date = normalizeOcrDate(targetStmt.post_date) || normalizeOcrDate(receiptData.post_date) || null;

      const stmtCardKnown = isKnownRosterCard(targetStmt.last_four);
      const rcptCardKnown = isKnownRosterCard(receiptData.last_four);
      const stmtCardBogus = isStoreNumberFromVendor(targetStmt.last_four, targetStmt.vendor);
      const rcptCardBogus = isStoreNumberFromVendor(receiptData.last_four, receiptData.vendor || targetStmt.vendor);

      let resolvedLast4 = null;
      if (stmtCardKnown) resolvedLast4 = targetStmt.last_four;
      else if (rcptCardKnown) resolvedLast4 = receiptData.last_four;
      else if (!stmtCardBogus && targetStmt.last_four) resolvedLast4 = targetStmt.last_four;
      else if (!rcptCardBogus && receiptData.last_four) resolvedLast4 = receiptData.last_four;

      targetStmt.last_four = resolvedLast4;
      if (resolvedLast4) {
        const matchedCard = state.cards.find(c => c.last_four === resolvedLast4);
        if (matchedCard) targetStmt.card_id = matchedCard.id;
      }

      targetStmt.ocr_vendor = targetStmt.vendor;
      targetStmt.ocr_amount = targetStmt.amount;
      targetStmt.ocr_post_date = targetStmt.post_date;
      targetStmt.ocr_last_four = resolvedLast4;
      targetStmt.is_statement_row = true;
      targetStmt.reconciled_with_statement = true;
      refreshItemStatus(targetStmt);
      return targetStmt;
    }

    function integrateUploadedReceipt(payload) {
      const match = findBestStatementMatch(payload);

      if (match) {
        return applyReceiptOntoStatementLine(match, payload);
      } else {
        const newItem = {
          id: payload.id || ('stmt-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)),
          post_date: normalizeOcrDate(payload.post_date) || null,
          card_id: payload.card_id,
          last_four: payload.last_four,
          vendor: payload.vendor,
          amount: payload.amount,
          ocr_vendor: payload.vendor,
          ocr_amount: payload.amount,
          ocr_post_date: normalizeOcrDate(payload.post_date) || null,
          ocr_last_four: payload.last_four,
          reconciled_with_statement: false,
          status: 'missing',
          job_id: payload.job_id || null,
          cost_code_id: payload.cost_code_id || null,
          receipt_image: payload.receipt_image
        };
        refreshItemStatus(newItem);
        state.statementLines.unshift(newItem);
        return newItem;
      }
    }

    function reconcileAllExistingItems() {
      const standaloneReceipts = state.statementLines.filter(s => s.receipt_image && !s.reconciled_with_statement && !s.is_statement_row);
      const removedIds = new Set();
      const matchedItems = [];

      for (const rcpt of standaloneReceipts) {
        const payload = {
          vendor: rcpt.ocr_vendor || rcpt.vendor,
          amount: rcpt.ocr_amount !== undefined ? rcpt.ocr_amount : rcpt.amount,
          post_date: rcpt.ocr_post_date || rcpt.post_date,
          last_four: rcpt.ocr_last_four || rcpt.last_four,
          job_id: rcpt.job_id,
          cost_code_id: rcpt.cost_code_id,
          receipt_image: rcpt.receipt_image
        };
        const matchRes = findBestStatementMatchDetailed(payload, rcpt.id);
        if (matchRes && matchRes.line && matchRes.line.id !== rcpt.id) {
          const match = matchRes.line;

          // If this match is not card-verified, refuse to auto-link if another unlinked receipt from a different real card competes for the same line
          const hasCompetingReceipt = !matchRes.cardExactMatch && standaloneReceipts.some(other => {
            if (other.id === rcpt.id || removedIds.has(other.id)) return false;
            const oAmt = (other.ocr_amount !== undefined && other.ocr_amount !== null) ? other.ocr_amount : other.amount;
            if (oAmt === null || oAmt === undefined || Math.abs(Number(oAmt) - Number(payload.amount)) > 0.02) return false;
            const oDate = other.ocr_post_date || other.post_date;
            if (dateProximityScore(oDate, match.post_date) < 0) return false;
            const oCard = other.ocr_last_four || other.last_four;
            return Boolean(oCard && payload.last_four && oCard !== payload.last_four && isKnownRosterCard(oCard));
          });

          if (hasCompetingReceipt) {
            refreshItemStatus(rcpt);
            continue;
          }

          applyReceiptOntoStatementLine(match, payload);
          matchedItems.push(match);
          removedIds.add(rcpt.id);
          deleteSupabaseRecord('statement_lines', rcpt.id);
        } else {
          refreshItemStatus(rcpt);
        }
      }

      if (removedIds.size > 0) {
        state.statementLines = state.statementLines.filter(s => !removedIds.has(s.id));
      }
      state.statementLines.forEach(s => refreshItemStatus(s));
      return { matchedCount: matchedItems.length, matchedItems };
    }

    // Fast zero-OCR cleanup & re-match pass (scrubs bogus #store numbers and links open receipts)
    async function reconcileOpenReceiptsNow() {
      const btn = document.getElementById('btnRematchOpenReceipts');
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Matching...';
      }

      try {
        const scrubbed = scrubBogusStatementCardNumbers(state.statementLines, state.cards);
        const { matchedCount, matchedItems } = reconcileAllExistingItems();

        const touchedMap = new Map();
        scrubbed.forEach(item => {
          if (state.statementLines.some(s => s.id === item.id)) touchedMap.set(item.id, item);
        });
        matchedItems.forEach(item => touchedMap.set(item.id, item));
        const touchedList = Array.from(touchedMap.values());

        renderAll();

        try {
          const db = await openDatabase();
          db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(state, 'main');
        } catch (e) {}

        if (supabaseClient && isOnline && touchedList.length > 0) {
          try {
            for (const item of touchedList) {
              if (item.receipt_image && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(item.receipt_image)) {
                item.receipt_image = await ensureReceiptUploadedToStorage(item.id, item.receipt_image);
              }
            }
            await supabaseClient
              .from('statement_lines')
              .upsert(touchedList.map(mapStatementLineForSupabase));
          } catch (err) {
            console.warn('Re-match sync warning:', err);
          }
        }

        if (matchedCount > 0 || scrubbed.length > 0) {
          const parts = [];
          if (matchedCount > 0) parts.push(`Linked ${matchedCount} receipt${matchedCount === 1 ? '' : 's'}`);
          if (scrubbed.length > 0) parts.push(`Cleaned ${scrubbed.length} store #${scrubbed.length === 1 ? '' : 's'}`);
          showSimpleToast(parts.join(' • '), false);
        } else {
          showSimpleToast('All Open Receipts Already Checked', false);
        }
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = '⚡ Re-Match Open';
        }
      }
    }

    async function loadExistingReceiptImageToMedia(imgSrc) {
      try {
        const media = await new Promise((resolve, reject) => {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = () => {
            const masterCanvas = scaleCanvasMax(img, 2400);
            resolve({
              ok: true,
              sourceCanvas: masterCanvas,
              displayDataUrl: imgSrc,
              ocrBase64: scaleCanvasMax(masterCanvas, 1500).toDataURL('image/jpeg', 0.82).split(',')[1],
              mimeType: 'image/jpeg'
            });
          };
          img.onerror = () => reject(new Error('Image failed to load natively'));
          img.src = imgSrc;
        });
        return media;
      } catch (e) {
        // Attempt live recovery if an older uploaded URL actually contains raw HEIC bytes
        try {
          const resp = await fetch(imgSrc);
          const blob = await resp.blob();
          const jpegBlob = await window.actConvertHeicToJpegBlob(blob, 0.90);
          const masterCanvas = await decodeBlobToCanvas(jpegBlob, 2400);
          return {
            ok: true,
            recovered: true,
            sourceCanvas: masterCanvas,
            displayDataUrl: masterCanvas.toDataURL('image/jpeg', 0.88),
            ocrBase64: scaleCanvasMax(masterCanvas, 1500).toDataURL('image/jpeg', 0.82).split(',')[1],
            mimeType: 'image/jpeg'
          };
        } catch (recErr) {
          return { ok: false, error: 'Existing image could not be decoded. Please delete and re-upload it.' };
        }
      }
    }

    async function rescanAndReconcileAllReceipts() {
      const itemsWithPhotos = state.statementLines.filter(s => Boolean(s.receipt_image));
      if (!itemsWithPhotos.length) {
        showSimpleToast('No Uploaded Receipt Photos to Rescan', true);
        return;
      }

      const prog = document.getElementById('reconcileRescanProgress');
      const btn = document.getElementById('btnRescanAllReceipts');
      prog.classList.remove('hidden');
      btn.disabled = true;

      scrubBogusStatementCardNumbers(state.statementLines, state.cards);

      const savedPhotos = itemsWithPhotos.map(item => ({
        oldId: item.id,
        isStmt: item.is_statement_row || item.reconciled_with_statement,
        receipt_image: item.receipt_image,
        job_id: item.job_id,
        cost_code_id: item.cost_code_id
      }));

      state.statementLines = state.statementLines.filter(s => {
        if (!s.receipt_image) return true;
        if (s.is_statement_row || s.reconciled_with_statement) {
          s.receipt_image = null;
          s.ocr_vendor = null;
          s.ocr_amount = null;
          s.ocr_post_date = null;
          s.ocr_last_four = null;
          s.reconciled_with_statement = false;
          s.status = 'missing';
          return true;
        }
        deleteSupabaseRecord('statement_lines', s.id);
        return false;
      });

      const CONCURRENCY = 3;
      let completed = 0;

      for (let i = 0; i < savedPhotos.length; i += CONCURRENCY) {
        const chunk = savedPhotos.slice(i, i + CONCURRENCY);
        prog.textContent = `Scanning photos ${i + 1}–${Math.min(i + chunk.length, savedPhotos.length)} of ${savedPhotos.length} (Gemini 4 Hydrogen)...`;

        const chunkResults = await Promise.all(chunk.map(async photo => {
          const media = await loadExistingReceiptImageToMedia(photo.receipt_image);
          if (!media.ok) return { photo, splitResults: [] };
          const splitResults = await splitAndScanReceipts(media);
          return { photo, splitResults };
        }));

        chunkResults.forEach(({ photo, splitResults }, cIdx) => {
          splitResults.forEach((part, pIdx) => {
            const card = part.ocr.last_four ? state.cards.find(c => c.last_four === part.ocr.last_four) : null;
            integrateUploadedReceipt({
              id: `rescan-${Date.now()}-${i + cIdx}-${pIdx}`,
              post_date: part.ocr.post_date,
              card_id: card ? card.id : null,
              last_four: part.ocr.last_four,
              vendor: part.ocr.vendor,
              amount: part.ocr.amount,
              job_id: photo.job_id,
              cost_code_id: photo.cost_code_id,
              receipt_image: part.displayDataUrl
            });
          });
          completed++;
        });
        renderAdminView();
      }

      prog.classList.add('hidden');
      btn.disabled = false;
      await saveState();
      renderAll();
      showSimpleToast(`Rescanned & Reconciled ${completed} Photo(s)`, false);
    }

    async function rescanSingleExistingReceipt(itemId) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item || !item.receipt_image) return;

      const savedImg = item.receipt_image;
      const savedJob = item.job_id;
      const savedCc = item.cost_code_id;

      document.getElementById('modalBody').innerHTML = `<div class="p-6 text-center text-indigo-300 font-bold animate-pulse">Running Gemini 4 Hydrogen Blind OCR & re-comparing against statement lines...</div>`;

      const media = await loadExistingReceiptImageToMedia(savedImg);
      if (!media.ok) {
        closeModal();
        showSimpleToast(media.error, true);
        return;
      }

      const ocr = await extractReceiptOcrStrict(media);
      if (ocr.errorReason) {
        viewReceiptModal(itemId);
        showSimpleToast(ocr.errorReason, true);
        return;
      }

      if (item.is_statement_row || item.reconciled_with_statement) {
        item.receipt_image = null;
        item.ocr_vendor = null;
        item.ocr_amount = null;
        item.ocr_post_date = null;
        item.ocr_last_four = null;
        item.reconciled_with_statement = false;
        item.status = 'missing';
        saveSingleStatementLine(item);
      } else {
        state.statementLines = state.statementLines.filter(x => x.id !== itemId);
        deleteSupabaseRecord('statement_lines', itemId);
      }

      const card = ocr.last_four ? state.cards.find(c => c.last_four === ocr.last_four) : null;
      const newId = 'rcpt-single-' + Date.now();

      const updatedItem = integrateUploadedReceipt({
        id: newId,
        post_date: ocr.post_date,
        card_id: card ? card.id : null,
        last_four: ocr.last_four,
        vendor: ocr.vendor,
        amount: ocr.amount,
        job_id: savedJob,
        cost_code_id: savedCc,
        receipt_image: media.displayDataUrl
      });

      renderAll();
      closeModal();
      showSimpleToast(media.recovered ? 'Recovered HEIC & Rescanned (4 Hydrogen)!' : 'Blind OCR Rescan Complete (4 Hydrogen)', false);
      if (updatedItem) saveSingleStatementLine(updatedItem);
    }

    async function splitExistingReceiptModal(itemId) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item || !item.receipt_image) return;

      const modalBody = document.getElementById('modalBody');
      modalBody.innerHTML = `<div class="p-6 text-center text-indigo-300 font-bold animate-pulse">Detecting multiple receipts via Gemini 4 Hydrogen, cropping, and scanning each individually...</div>`;

      const processed = await loadExistingReceiptImageToMedia(item.receipt_image);
      if (!processed.ok) {
        closeModal();
        showSimpleToast(processed.error, true);
        return;
      }

      const splitResults = await splitAndScanReceipts(processed);
      if (splitResults.length === 1 && splitResults[0].ocr.errorReason) {
        viewReceiptModal(itemId);
        showSimpleToast(splitResults[0].ocr.errorReason, true);
        return;
      }

      if (item.is_statement_row || item.reconciled_with_statement) {
        item.receipt_image = null;
        item.ocr_vendor = null;
        item.ocr_amount = null;
        item.ocr_post_date = null;
        item.ocr_last_four = null;
        item.reconciled_with_statement = false;
        item.status = 'missing';
        saveSingleStatementLine(item);
      } else {
        state.statementLines = state.statementLines.filter(x => x.id !== itemId);
        deleteSupabaseRecord('statement_lines', itemId);
      }

      const touched = [];
      splitResults.forEach((part, idx) => {
        const card = part.ocr.last_four ? state.cards.find(c => c.last_four === part.ocr.last_four) : null;
        const created = integrateUploadedReceipt({
          id: `split-${Date.now()}-${idx}`,
          post_date: part.ocr.post_date,
          card_id: card ? card.id : null,
          last_four: part.ocr.last_four,
          vendor: part.ocr.vendor,
          amount: part.ocr.amount,
          job_id: item.job_id,
          cost_code_id: item.cost_code_id,
          receipt_image: part.displayDataUrl
        });
        if (created) touched.push(created);
      });

      closeModal();
      renderAll();
      showSimpleToast(splitResults.length > 1 ? `Split into ${splitResults.length} Receipts` : 'Rescanned Receipt', false);
      for (const rec of touched) {
        saveSingleStatementLine(rec);
      }
    }

    // ADMIN ROSTER, BATCH IMPORTERS & RECEIPT VIEWER
    function redFieldBadge(label) {
      return `<span class="inline-block px-2 py-0.5 rounded bg-red-950 border border-red-500 text-red-200 font-bold text-[10px]">Missing: ${label}</span>`;
    }

    function openReceiptZoomById(itemId) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (item && item.receipt_image) openFullscreenZoom(item.receipt_image);
    }

    function viewReceiptModal(itemId) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item) return;

      hydrateLinkedStatementFields(item);
      const resolved = getResolvedDisplayFields(item);
      const displayVendor = resolved.vendor;
      const displayAmount = resolved.amount;
      const displayDate = resolved.date;
      const displayLast4 = resolved.last4;

      const card = displayLast4 ? state.cards.find(c => c.last_four === displayLast4) : null;
      const emp = card ? state.employees.find(e => e.id === card.assigned_employee_id) : null;

      const isCustomJob = window.isCustomEntryId(item.job_id);
      const isNotListed = isCustomJob || modalNotListedItems.has(item.id);
      const customJobText = isCustomJob ? window.getCustomEntryText(item.job_id) : '';
      const customCcText = window.isCustomEntryId(item.cost_code_id) ? window.getCustomEntryText(item.cost_code_id) : '';

      const currentAssignedJob = (!isCustomJob && item.job_id) ? findJobAnywhere(item.job_id) : null;
      const modalJobsPool = [...state.jobs];
      if (currentAssignedJob && !modalJobsPool.some(j => j.id === currentAssignedJob.id)) {
        modalJobsPool.unshift(currentAssignedJob);
      }
      const jobOptions = `<option value="">-- Select Job Name (Required) --</option>` +
        modalJobsPool.map(j => `<option value="${j.id}" ${!isNotListed && item.job_id === j.id ? 'selected' : ''}>${escCoreHtml(j.name)}${j.active === false ? ' (Inactive)' : ''}</option>`).join('') +
        `<option value="${window.NOT_LISTED_JOB_ID}" ${isNotListed ? 'selected' : ''}>Not Listed</option>`;

      const jobCostCodes = (!isNotListed && item.job_id) ? getCostCodesForJob(item.job_id) : [];
      const ccOptions = (!isNotListed && item.job_id)
        ? (`<option value="">-- Select Cost Code (${jobCostCodes.length} for this Job) --</option>` +
           jobCostCodes.map(c => `<option value="${c.id}" ${item.cost_code_id === c.id ? 'selected' : ''}>${escCoreHtml(c.name)}</option>`).join(''))
        : `<option value="">-- Select a Job Name First --</option>`;

      // Rank open statement lines so exact amount / vendor / card matches float to the top
      const openStatements = state.statementLines
        .filter(s => s.id !== item.id && !s.receipt_image)
        .sort((a, b) => {
          const scoreLine = (s) => {
            let sc = 0;
            if (displayAmount !== null && displayAmount !== undefined && s.amount !== null && s.amount !== undefined) {
              const diff = Math.abs(Number(s.amount) - Number(displayAmount));
              if (diff <= 0.02) sc += 100;
              else if (diff <= 5) sc += 30;
            }
            if (displayLast4 && s.last_four && displayLast4 === s.last_four) sc += 40;
            sc += vendorSimilarityScore(displayVendor, s.vendor);
            const ds = dateProximityScore(displayDate, s.post_date);
            if (ds > 0) sc += ds;
            return sc;
          };
          return scoreLine(b) - scoreLine(a);
        });

      const linkedStmtDate = displayDate || 'No Date';
      const linkedStmtVendor = displayVendor || 'Unknown Vendor';
      const linkedStmtAmtStr = (displayAmount !== null && displayAmount !== undefined) ? `$${Number(displayAmount).toFixed(2)}` : 'No Amt';
      const linkedStmtLast4 = displayLast4 || '----';
      const shortLinkedVendor = linkedStmtVendor.length > 22 ? linkedStmtVendor.slice(0, 22) + '…' : linkedStmtVendor;

      const defaultOptionLabel = item.reconciled_with_statement
        ? `Linked: ${linkedStmtDate} • ${shortLinkedVendor} • ${linkedStmtAmtStr} (•••• ${linkedStmtLast4})`
        : `-- Select Open Statement Line (${openStatements.length} open) --`;

      const manualAssignOptions = `<option value="">${escCoreHtml(defaultOptionLabel)}</option>` +
        openStatements.map(s => {
          const sCard = s.last_four ? state.cards.find(c => c.last_four === s.last_four) : null;
          const sEmp = sCard ? state.employees.find(e => e.id === sCard.assigned_employee_id) : null;
          const amtStr = s.amount !== null ? `$${Number(s.amount).toFixed(2)}` : 'No Amt';
          const rawV = s.vendor || 'Unknown';
          const shortV = rawV.length > 24 ? rawV.slice(0, 24) + '…' : rawV;
          const cardLabel = s.last_four ? `•••• ${s.last_four}${sEmp ? ' ' + escCoreHtml(sEmp.full_name) : ''}` : 'No Card #';
          return `<option value="${s.id}">${s.post_date || 'No Date'} • ${escCoreHtml(shortV)} • ${amtStr} (${cardLabel})</option>`;
        }).join('');

      const bannerCfg = getReceiptBannerConfig(item);

      document.getElementById('modalTitle').textContent = 'Receipt, Coding & Statement Assignment';
      document.getElementById('modalBody').innerHTML = `
        <div class="space-y-3 min-w-0 overflow-x-hidden">
          ${item.receipt_image
            ? `<div class="space-y-2">
                 <div onclick="openReceiptZoomById('${item.id}')" class="relative cursor-pointer rounded-xl overflow-auto border border-slate-700 bg-black max-h-[42vh] flex items-center justify-center p-1">
                   <img src="${item.receipt_image}" class="w-auto h-auto max-h-[40vh] object-contain mx-auto rounded-lg" />
                   <div class="sticky bottom-2 right-2 bg-slate-900/90 text-emerald-300 border border-emerald-500/40 px-3 py-1.5 rounded-xl font-bold text-xs shadow-lg pointer-events-none">
                     🔍 Tap Image for Full-Screen Zoom
                   </div>
                 </div>
                 <div class="grid grid-cols-3 gap-2">
                   <button onclick="openReceiptZoomById('${item.id}')" class="py-2 px-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold text-[11px] border border-slate-700">
                     Full-Screen Zoom
                   </button>
                   <button onclick="rescanSingleExistingReceipt('${item.id}')" class="py-2 px-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-[11px] shadow">
                     Rescan Blind OCR
                   </button>
                   <button onclick="splitExistingReceiptModal('${item.id}')" class="py-2 px-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-[11px] shadow">
                     Split Multi-Receipt
                   </button>
                 </div>
               </div>`
            : `<div class="p-6 bg-slate-950 border border-slate-800 rounded-xl text-center text-slate-500">No receipt image attached to this statement transaction yet.</div>`
          }

          <div id="modalReconcileBanner_${item.id}" class="${bannerCfg.bannerClass}">
            <span id="modalReconcileText_${item.id}" class="font-bold">${bannerCfg.text}</span>
            ${currentRole === 'admin' ? `<span class="text-[10px] font-mono uppercase px-2 py-0.5 rounded bg-black/30 shrink-0">${item.reconciled_with_statement ? 'Linked to Statement' : 'Unlinked'}</span>` : ''}
          </div>

          <div class="bg-slate-950 rounded-xl p-3 border border-slate-800 space-y-2.5 text-xs">
            <div class="grid grid-cols-2 gap-2.5">
              <div>
                <label class="text-slate-400 block mb-1">Vendor</label>
                <input type="text" value="${escCoreHtml(displayVendor || '')}" placeholder="Enter Vendor" onchange="updateItemField('${item.id}', 'vendor', this.value)" class="w-full bg-slate-900 border ${displayVendor ? 'border-slate-700 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-1.5 text-xs font-bold" />
              </div>
              <div>
                <label class="text-slate-400 block mb-1">Total ($)</label>
                <input type="number" step="0.01" value="${displayAmount !== null && displayAmount !== undefined ? Number(displayAmount).toFixed(2) : ''}" placeholder="0.00" onchange="updateItemField('${item.id}', 'amount', this.value)" class="w-full bg-slate-900 border ${displayAmount !== null && displayAmount !== undefined ? 'border-slate-700 text-emerald-400' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-1.5 text-xs font-mono font-bold" />
              </div>
              <div>
                <label class="text-slate-400 block mb-1">Date</label>
                <input type="date" value="${displayDate || ''}" onchange="updateItemField('${item.id}', 'post_date', this.value)" class="w-full bg-slate-900 border ${displayDate ? 'border-slate-700 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-1.5 text-xs font-mono" />
              </div>
              <div>
                <label class="text-slate-400 block mb-1">Card Last 4 ${emp ? `(${escCoreHtml(emp.full_name)})` : ''}</label>
                <input type="text" maxlength="4" value="${displayLast4 || ''}" placeholder="1234" onchange="updateItemField('${item.id}', 'last_four', this.value)" class="w-full bg-slate-900 border ${displayLast4 ? 'border-slate-700 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-1.5 text-xs font-mono font-bold" />
              </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-slate-800/80">
              <div>
                <label class="text-slate-300 font-semibold block mb-1">Job Name <span class="text-red-400">*</span></label>
                <select onchange="updateItemCoding('${item.id}', 'job_id', this.value)" class="w-full bg-slate-900 border ${item.job_id || isNotListed ? 'border-slate-700 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2 py-2 text-xs">
                  ${jobOptions}
                </select>
                ${isNotListed ? `
                  <input type="text" id="modalCustomJobInput_${item.id}" value="${escCoreHtml(customJobText)}" placeholder="Enter Job Name..."
                    oninput="updateModalCustomCoding('${item.id}', 'job_id', this, false)"
                    onchange="updateModalCustomCoding('${item.id}', 'job_id', this, true)"
                    class="mt-1.5 w-full bg-slate-900 border ${customJobText ? 'border-emerald-500/60 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-2 text-xs font-semibold focus:outline-none focus:border-emerald-400" />
                ` : ''}
              </div>
              <div>
                <label class="text-slate-300 font-semibold block mb-1">Cost Code <span class="text-red-400">*</span></label>
                ${isNotListed ? `
                  <input type="text" id="modalCustomCcInput_${item.id}" value="${escCoreHtml(customCcText)}" placeholder="Enter Cost Code..."
                    oninput="updateModalCustomCoding('${item.id}', 'cost_code_id', this, false)"
                    onchange="updateModalCustomCoding('${item.id}', 'cost_code_id', this, true)"
                    class="w-full bg-slate-900 border ${customCcText ? 'border-emerald-500/60 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-2 text-xs font-semibold focus:outline-none focus:border-emerald-400" />
                ` : `
                  <select onchange="updateItemCoding('${item.id}', 'cost_code_id', this.value)" class="w-full bg-slate-900 border ${item.cost_code_id ? 'border-slate-700 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2 py-2 text-xs">
                    ${ccOptions}
                  </select>
                `}
              </div>
            </div>
          </div>

          ${item.receipt_image && currentRole === 'admin' ? `
            <div class="bg-slate-950 rounded-xl p-3 border border-slate-800 space-y-2.5 text-xs min-w-0 overflow-hidden">
              <div class="flex items-center justify-between gap-2">
                <label class="font-bold text-indigo-300">Statement Line Assignment</label>
                ${item.reconciled_with_statement ? `<button onclick="unlinkReceiptFromStatement('${item.id}')" class="text-[11px] text-amber-400 hover:underline font-semibold shrink-0">Unlink from Statement</button>` : ''}
              </div>
              ${item.reconciled_with_statement ? `
                <div class="p-2.5 rounded-lg bg-slate-900 border border-emerald-500/40 space-y-1">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-[10px] font-bold uppercase tracking-wider text-emerald-400">Currently Linked Statement Line</span>
                    <span class="font-mono font-bold text-emerald-400 text-xs shrink-0">${escCoreHtml(linkedStmtAmtStr)}</span>
                  </div>
                  <div class="text-xs font-bold text-white break-words">${escCoreHtml(linkedStmtVendor)}</div>
                  <div class="text-[11px] text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span class="font-mono">${escCoreHtml(linkedStmtDate)}</span>
                    <span>• •••• ${escCoreHtml(linkedStmtLast4)}${emp ? ' — ' + escCoreHtml(emp.full_name) : ''}</span>
                  </div>
                </div>
              ` : `
                <p class="text-[11px] text-slate-400">Select an open statement line below (closest matches listed first) and tap the button to link and auto-fill Date, Card #, Vendor &amp; Total:</p>
              `}
              <div class="space-y-2 min-w-0">
                <select id="manualStmtSelect_${item.id}" class="w-full max-w-full min-w-0 truncate bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2.5 text-xs text-white">
                  ${manualAssignOptions}
                </select>
                <button type="button" onclick="manuallyLinkReceiptToStatement('${item.id}')" class="w-full py-2.5 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs shadow transition">
                  ${item.reconciled_with_statement ? 'Reassign to Selected Statement Line' : 'Link Receipt & Auto-Fill from Statement'}
                </button>
              </div>
            </div>
          ` : ''}

          <div class="pt-2 border-t border-slate-800 space-y-2">
            <div id="deleteConfirmBox_${item.id}" class="hidden p-3 rounded-xl bg-red-950 border border-red-500 space-y-2">
              <p id="deleteConfirmText_${item.id}" class="text-xs font-bold text-red-200">Are you sure you want to delete this item?</p>
              <div class="flex gap-2">
                <button id="deleteConfirmYesBtn_${item.id}" class="flex-1 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-white font-bold text-xs">Yes, Confirm Delete</button>
                <button onclick="cancelDeleteConfirmation('${item.id}')" class="flex-1 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-xs">Cancel</button>
              </div>
            </div>

            <div class="flex flex-wrap gap-2">
              ${item.receipt_image ? `
                <button onclick="promptDeleteConfirmation('${item.id}', 'photo')" class="flex-1 py-2.5 px-3 rounded-xl bg-red-950/70 hover:bg-red-900/80 text-red-200 border border-red-500/40 font-bold text-xs transition">
                  Delete Receipt Photo
                </button>
              ` : ''}
              ${currentRole === 'admin' ? `
                <button onclick="promptDeleteConfirmation('${item.id}', 'entire')" class="flex-1 py-2.5 px-3 rounded-xl bg-red-900/40 hover:bg-red-900/70 text-red-300 border border-red-500/30 font-bold text-xs transition">
                  Delete Entire Record
                </button>
              ` : ''}
            </div>
          </div>
        </div>
      `;
      document.getElementById('appModal').classList.remove('hidden');
    }

    function updateItemField(itemId, fieldKey, rawValue) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item) return;
      const val = String(rawValue || '').trim();

      if (fieldKey === 'amount') {
        const num = parseFloat(val);
        const parsed = (!isNaN(num) && num >= 0) ? num : null;
        item.amount = parsed;
        if (item.receipt_image) item.ocr_amount = parsed;
      } else if (fieldKey === 'last_four') {
        const d = val.replace(/\D/g, '').slice(-4);
        const clean4 = d.length === 4 ? d : null;
        item.last_four = clean4;
        if (item.receipt_image) item.ocr_last_four = clean4;
        const card = clean4 ? state.cards.find(c => c.last_four === clean4) : null;
        item.card_id = card ? card.id : null;
      } else if (fieldKey === 'post_date') {
        const norm = normalizeOcrDate(val) || val || null;
        item.post_date = norm;
        if (item.receipt_image) item.ocr_post_date = norm;
      } else if (fieldKey === 'vendor') {
        const v = val ? val.toUpperCase() : null;
        item.vendor = v;
        if (item.receipt_image) item.ocr_vendor = v;
      }

      refreshItemStatus(item);
      viewReceiptModal(itemId);
      renderAll();
      scheduleSingleLineSave(item, true);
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
        supabaseClient
          .from('cost_codes')
          .select('*')
          .or(`job_id.eq.${job.id}${job.sage_job_number ? `,sage_job_number.eq.${job.sage_job_number}` : ''}`)
          .order('name')
          .then(({ data }) => {
            if (Array.isArray(data) && data.length) {
              const existingIds = new Set((state.costCodes || []).map(c => c.id));
              data.forEach(c => {
                if (!existingIds.has(c.id)) state.costCodes.push(c);
              });
              updateCrewCostCodeDropdown();
              renderAdminView();
            }
          })
          .catch(() => {});
      }

      return matching;
    };

    function updateItemCoding(itemId, key, val) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item) return;

      if (key === 'job_id' && val === window.NOT_LISTED_JOB_ID) {
        modalNotListedItems.add(itemId);
        if (!window.isCustomEntryId(item.job_id)) {
          item.job_id = null;
          item.cost_code_id = null;
        }
        refreshItemStatus(item);
        // Instant UI redraw first (0ms), then sync this single row in background
        viewReceiptModal(itemId);
        document.getElementById(`modalCustomJobInput_${itemId}`)?.focus();
        renderAll();
        scheduleSingleLineSave(item, true);
        return;
      }

      if (key === 'job_id') {
        modalNotListedItems.delete(itemId);
      }

      item[key] = val || null;

      if (key === 'job_id') {
        const validCodes = getCostCodesForJob(item.job_id);
        if (item.cost_code_id && (window.isCustomEntryId(item.cost_code_id) || !validCodes.some(c => c.id === item.cost_code_id))) {
          const prevCc = state.costCodes.find(c => c.id === item.cost_code_id);
          const sameCodeInNewJob = prevCc && prevCc.sage_cost_code
            ? validCodes.find(c => c.sage_cost_code === prevCc.sage_cost_code)
            : null;
          item.cost_code_id = sameCodeInNewJob ? sameCodeInNewJob.id : null;
        }
      }

      refreshItemStatus(item);
      viewReceiptModal(itemId);
      renderAll();
      scheduleSingleLineSave(item, true);
    }

    function updateModalCustomCoding(itemId, key, inputEl, isCommit = true) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item) return;
      modalNotListedItems.add(itemId);
      const clean = String(inputEl?.value || '').trim();
      item[key] = window.makeCustomEntryId(clean);

      if (inputEl) {
        inputEl.className = `${key === 'job_id' ? 'mt-1.5 ' : ''}w-full bg-slate-900 border ${clean ? 'border-emerald-500/60 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-2 text-xs font-semibold focus:outline-none focus:border-emerald-400`;
      }

      refreshItemStatus(item);
      const bannerCfg = getReceiptBannerConfig(item);
      const banner = document.getElementById(`modalReconcileBanner_${item.id}`);
      const bannerText = document.getElementById(`modalReconcileText_${item.id}`);
      if (banner) banner.className = bannerCfg.bannerClass;
      if (bannerText) bannerText.textContent = bannerCfg.text;

      if (isCommit) {
        renderAll();
        scheduleSingleLineSave(item, true);
      } else {
        scheduleSingleLineSave(item, false);
      }
    }

    async function manuallyLinkReceiptToStatement(sourceId) {
      const sourceItem = state.statementLines.find(x => x.id === sourceId);
      const selectEl = document.getElementById(`manualStmtSelect_${sourceId}`);
      if (!sourceItem || !selectEl || !selectEl.value) {
        showSimpleToast('Select a Statement Line First', true);
        return;
      }
      const targetStmtId = selectEl.value;
      const targetStmt = state.statementLines.find(x => x.id === targetStmtId);
      if (!targetStmt) return;

      const wasStatementLine = Boolean(sourceItem.is_statement_row || sourceItem.reconciled_with_statement);

      applyReceiptOntoStatementLine(targetStmt, {
        receipt_image: sourceItem.receipt_image,
        vendor: sourceItem.ocr_vendor || sourceItem.vendor,
        amount: (sourceItem.ocr_amount !== null && sourceItem.ocr_amount !== undefined) ? sourceItem.ocr_amount : sourceItem.amount,
        post_date: sourceItem.ocr_post_date || sourceItem.post_date,
        last_four: sourceItem.ocr_last_four || sourceItem.last_four,
        job_id: sourceItem.job_id,
        cost_code_id: sourceItem.cost_code_id
      });

      if (wasStatementLine) {
        sourceItem.receipt_image = null;
        sourceItem.ocr_vendor = null;
        sourceItem.ocr_amount = null;
        sourceItem.ocr_post_date = null;
        sourceItem.ocr_last_four = null;
        sourceItem.is_statement_row = true;
        sourceItem.reconciled_with_statement = false;
        refreshItemStatus(sourceItem);
        saveSingleStatementLine(sourceItem);
      } else {
        state.statementLines = state.statementLines.filter(x => x.id !== sourceId);
        deleteSupabaseRecord('statement_lines', sourceId);
      }

      renderAll();
      viewReceiptModal(targetStmt.id);
      showSimpleToast('Receipt Linked & Auto-Filled from Statement', false);
      saveSingleStatementLine(targetStmt);
    }

    async function unlinkReceiptFromStatement(itemId) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item || !item.receipt_image) return;

      const detachedId = 'rcpt-unlinked-' + Date.now();
      const detachedReceipt = {
        id: detachedId,
        post_date: item.ocr_post_date || item.post_date,
        card_id: item.card_id,
        last_four: item.ocr_last_four || item.last_four,
        vendor: item.ocr_vendor || item.vendor,
        amount: item.ocr_amount !== null && item.ocr_amount !== undefined ? item.ocr_amount : item.amount,
        ocr_vendor: item.ocr_vendor || item.vendor,
        ocr_amount: item.ocr_amount !== null && item.ocr_amount !== undefined ? item.ocr_amount : item.amount,
        ocr_post_date: item.ocr_post_date || item.post_date,
        ocr_last_four: item.ocr_last_four || item.last_four,
        reconciled_with_statement: false,
        is_statement_row: false,
        status: 'missing',
        job_id: item.job_id,
        cost_code_id: item.cost_code_id,
        receipt_image: item.receipt_image
      };
      refreshItemStatus(detachedReceipt);

      item.receipt_image = null;
      item.ocr_vendor = null;
      item.ocr_amount = null;
      item.ocr_post_date = null;
      item.ocr_last_four = null;
      item.reconciled_with_statement = false;
      item.is_statement_row = true;
      refreshItemStatus(item);

      state.statementLines.unshift(detachedReceipt);
      renderAll();
      viewReceiptModal(detachedId);
      showSimpleToast('Receipt Unlinked from Statement', true);
      saveSingleStatementLine(item);
      saveSingleStatementLine(detachedReceipt);
    }

    function promptDeleteConfirmation(itemId, mode) {
      const box = document.getElementById(`deleteConfirmBox_${itemId}`);
      const txt = document.getElementById(`deleteConfirmText_${itemId}`);
      const yesBtn = document.getElementById(`deleteConfirmYesBtn_${itemId}`);
      if (!box || !txt || !yesBtn) return;

      txt.textContent = mode === 'photo'
        ? 'Confirm Delete: Remove this uploaded receipt image?'
        : 'Confirm Delete: Permanently remove this entire record?';
      yesBtn.onclick = () => executeConfirmedDelete(itemId, mode);
      box.classList.remove('hidden');
    }

    function cancelDeleteConfirmation(itemId) {
      const box = document.getElementById(`deleteConfirmBox_${itemId}`);
      if (box) box.classList.add('hidden');
    }

    async function executeConfirmedDelete(itemId, mode) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item) return;

      if (mode === 'photo') {
        if (item.is_statement_row || item.reconciled_with_statement) {
          item.receipt_image = null;
          item.ocr_vendor = null;
          item.ocr_amount = null;
          item.ocr_post_date = null;
          item.ocr_last_four = null;
          item.reconciled_with_statement = false;
          refreshItemStatus(item);
          saveSingleStatementLine(item);
        } else {
          state.statementLines = state.statementLines.filter(x => x.id !== itemId);
          deleteSupabaseRecord('statement_lines', itemId);
          try {
            const db = await openDatabase();
            db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(state, 'main');
          } catch (e) {}
        }
        showSimpleToast('Receipt Photo Deleted', true);
      } else {
        state.statementLines = state.statementLines.filter(x => x.id !== itemId);
        deleteSupabaseRecord('statement_lines', itemId);
        try {
          const db = await openDatabase();
          db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(state, 'main');
        } catch (e) {}
        showSimpleToast('Record Deleted', true);
      }

      closeModal();
      renderAll();
    }

    function closeModal() {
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
      modalNotListedItems.clear();
      document.getElementById('appModal').classList.add('hidden');
    }

    // EMPLOYEE ROSTER MANAGEMENT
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
                <label class="block text-xs font-bold text-slate-300 mb-1">Card Last 4 Digits</label>
                <input type="text" maxlength="4" id="editEmpCard_${emp.id}" value="${card ? card.last_four : ''}" placeholder="1234" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-emerald-400 font-mono font-bold" />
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
      const newCard4 = document.getElementById(`editEmpCard_${empId}`).value.replace(/\D/g, '').slice(-4);
      const newPin = document.getElementById(`editEmpPin_${empId}`).value.replace(/\D/g, '').slice(0, 4);

      if (!newName) return showSimpleToast('Employee Name Required', true);
      if (newCard4.length !== 4) return showSimpleToast('Enter 4-Digit Card Number', true);
      if (newPin.length !== 4) return showSimpleToast('Enter 4-Digit Login PIN', true);

      emp.full_name = newName;
      emp.sage_emp_id = newSageId;
      emp.pin = newPin;

      let card = state.cards.find(c => c.assigned_employee_id === emp.id);
      const oldLast4 = card ? card.last_four : null;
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
          }
        });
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
      const last4 = document.getElementById('newCardLastFour').value.replace(/\D/g, '').slice(-4);
      const pinRaw = document.getElementById('newEmpPin').value.replace(/\D/g, '').slice(0, 4);
      const pin = pinRaw.length === 4 ? pinRaw : '1234';

      if (!name || last4.length !== 4) return showSimpleToast('Enter Name & 4-Digit Card #', true);
      const empId = 'emp-' + Date.now();
      state.employees.push({ id: empId, sage_emp_id: null, full_name: name, pin, active: true });
      state.cards.push({ id: 'card-' + Date.now(), last_four: last4, assigned_employee_id: empId });
      document.getElementById('newEmpName').value = '';
      document.getElementById('newCardLastFour').value = '';
      document.getElementById('newEmpPin').value = '';
      if (!activeCrewEmployeeId) activeCrewEmployeeId = empId;
      await saveState();
      populateLoginUserDropdown();
      renderAll();
      showSimpleToast(`Added ${name} (PIN: ${pin})`, false);
    }

    async function bulkImportRoster() {
      const lines = document.getElementById('bulkPasteRoster').value.trim().split('\n');
      let count = 0;
      lines.forEach((line, idx) => {
        const m = line.trim().match(/^(.+?)[,\s\-]+(\d{4})$/);
        if (m) {
          const empId = 'emp-' + Date.now() + '-' + idx;
          state.employees.push({ id: empId, sage_emp_id: null, full_name: m[1].trim(), pin: '1234', active: true });
          state.cards.push({ id: 'card-' + Date.now() + '-' + idx, last_four: m[2], assigned_employee_id: empId });
          if (!activeCrewEmployeeId) activeCrewEmployeeId = empId;
          count++;
        }
      });
      document.getElementById('bulkPasteRoster').value = '';
      await saveState();
      populateLoginUserDropdown();
      renderAll();
      showSimpleToast(`Imported ${count} Employees`, false);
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

    let adminJobStatusFilter = 'active';
    let adminJobSearchQuery = '';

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
            const { data: ccs } = await supabaseClient
              .from('cost_codes')
              .select('*')
              .or(`job_id.eq.${job.id}${job.sage_job_number ? `,sage_job_number.eq.${job.sage_job_number}` : ''}`)
              .order('name');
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

    // ROBUST CSV BANK STATEMENT PARSER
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

    function parseStrictDateCell(str) {
      if (!str) return null;
      const s = String(str).trim();
      let m = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
      if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
      m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
      if (m) {
        let yr = m[3].length === 2 ? (parseInt(m[3], 10) > 50 ? '19' : '20') + m[3] : m[3];
        return `${yr}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
      }
      return null;
    }

    function parseStrictCurrencyCell(str) {
      if (str === null || str === undefined) return null;
      const s = String(str).trim();
      if (!s) return null;
      if (parseStrictDateCell(s)) return null;
      let isNeg = false;
      let clean = s;
      if (/^\(.*\)$/.test(clean)) { isNeg = true; clean = clean.slice(1, -1); }
      if (clean.startsWith('-')) { isNeg = true; clean = clean.slice(1); }
      clean = clean.replace(/[$,\s]/g, '');
      if (!/^\d+(\.\d{1,4})?$/.test(clean)) return null;
      const num = parseFloat(clean);
      if (isNaN(num)) return null;
      return isNeg ? -num : num;
    }

    async function handleStatementImport(event) {
      const files = Array.from(event.target.files || []);
      event.target.value = '';
      if (!files.length) return;

      let added = 0;
      for (const file of files) {
        const rawText = await file.text();
        const cleanText = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        const lines = cleanText.split('\n').map(l => l.trim()).filter(Boolean);
        if (!lines.length) continue;

        const firstLine = lines[0];
        const delimiter = firstLine.includes('\t') ? '\t' : (firstLine.split(';').length > firstLine.split(',').length ? ';' : ',');
        const rows = lines.map(l => splitCsvRow(l, delimiter));

        let headerIdx = -1;
        let colMap = { date: -1, card: -1, vendor: -1, amount: -1, debit: -1 };

        for (let r = 0; r < Math.min(10, rows.length); r++) {
          const lowerCols = rows[r].map(c => c.toLowerCase());
          const hasDate = lowerCols.some(c => c.includes('date') || c.includes('post'));
          const hasAmt = lowerCols.some(c => c.includes('amount') || c.includes('total') || c.includes('debit') || c.includes('charge'));
          if (hasDate || hasAmt) {
            headerIdx = r;
            lowerCols.forEach((col, idx) => {
              if (colMap.date === -1 && (col.includes('post date') || col.includes('trans date') || col.includes('transaction date') || col === 'date' || col.includes('date'))) colMap.date = idx;
              if (colMap.card === -1 && (col.includes('card') || col.includes('last 4') || col.includes('last four') || col.includes('account') || col.includes('acct'))) colMap.card = idx;
              if (colMap.vendor === -1 && (col.includes('vendor') || col.includes('merchant') || col.includes('description') || col.includes('payee') || col.includes('name') || col.includes('memo'))) colMap.vendor = idx;
              if (colMap.amount === -1 && (col.includes('amount') || col.includes('total') || col.includes('charge'))) colMap.amount = idx;
              if (colMap.debit === -1 && col.includes('debit')) colMap.debit = idx;
            });
            break;
          }
        }

        const startRow = headerIdx >= 0 ? headerIdx + 1 : 0;
        for (let i = startRow; i < rows.length; i++) {
          const cols = rows[i];
          if (cols.length < 2) continue;

          let postDate = colMap.date >= 0 ? parseStrictDateCell(cols[colMap.date]) : null;
          let amount = colMap.amount >= 0 ? parseStrictCurrencyCell(cols[colMap.amount]) : (colMap.debit >= 0 ? parseStrictCurrencyCell(cols[colMap.debit]) : null);
          let vendor = colMap.vendor >= 0 ? cols[colMap.vendor] : null;
          let last4 = null;

          if (colMap.card >= 0 && cols[colMap.card]) {
            const rawCardCell = cols[colMap.card].trim();
            const digits = rawCardCell.replace(/\D/g, '');
            if (digits.length >= 4) {
              last4 = digits.slice(-4);
            } else if (digits.length >= 1 && digits.length <= 3 && !/[a-zA-Z]/.test(rawCardCell) && !rawCardCell.includes('.')) {
              // Restore leading zeros stripped by Excel / Capital One CSV (e.g. 762 -> 0762, 926 -> 0926)
              last4 = digits.padStart(4, '0');
            }
          }

          if (!postDate) {
            for (let c = 0; c < cols.length; c++) {
              const d = parseStrictDateCell(cols[c]);
              if (d) { postDate = d; break; }
            }
          }

          if (amount === null) {
            for (let c = cols.length - 1; c >= 0; c--) {
              if (c === colMap.date || c === colMap.card) continue;
              const a = parseStrictCurrencyCell(cols[c]);
              if (a !== null && Math.abs(a) > 0) { amount = Math.abs(a); break; }
            }
          } else {
            amount = Math.abs(amount);
          }

          if (!vendor) {
            for (let c = 0; c < cols.length; c++) {
              if (c === colMap.date || c === colMap.card || c === colMap.amount || c === colMap.debit) continue;
              const cell = cols[c];
              if (!cell || parseStrictDateCell(cell) || parseStrictCurrencyCell(cell) !== null) continue;
              if (/[a-zA-Z]{2,}/.test(cell)) { vendor = cell; break; }
            }
          }

          // Only run fallback card scan when CSV had no Card column, and strictly ignore Vendor cells, letters & #store numbers
          if (!last4 && colMap.card === -1) {
            for (let c = 0; c < cols.length; c++) {
              if (c === colMap.date || c === colMap.amount || c === colMap.debit || c === colMap.vendor) continue;
              const cell = (cols[c] || '').trim();
              if (!cell || parseStrictDateCell(cell) || cell.includes('.') || cell.includes('#') || /[a-zA-Z]/.test(cell)) continue;
              const d = cell.replace(/\D/g, '');
              if (d.length === 4 || (d.length >= 12 && d.length <= 19)) {
                last4 = d.slice(-4);
                break;
              }
              if (d.length >= 1 && d.length <= 3) {
                const padded = d.padStart(4, '0');
                if (isKnownRosterCard(padded)) {
                  last4 = padded;
                  break;
                }
              }
            }
          }

          if (last4 && isStoreNumberFromVendor(last4, vendor)) {
            last4 = null;
          }

          if (amount === null && !postDate) continue;

          const card = last4 ? state.cards.find(c => c.last_four === last4) : null;
          state.statementLines.push({
            id: `stmt-${Date.now()}-${added}-${i}`,
            post_date: postDate,
            card_id: card ? card.id : null,
            last_four: last4,
            vendor: vendor ? vendor.toUpperCase() : null,
            amount: amount,
            is_statement_row: true,
            reconciled_with_statement: false,
            status: 'missing',
            job_id: null,
            cost_code_id: null,
            receipt_image: null
          });
          added++;
        }
      }

      scrubBogusStatementCardNumbers(state.statementLines, state.cards);
      reconcileAllExistingItems();
      await saveState();
      openAdminPage('reconcile');
      showSimpleToast(`Imported ${added} Statement Lines`, added === 0);
    }

    async function handleReceiptBatchImport(event) {
      const files = Array.from(event.target.files || []).filter(f =>
        f && !f.name.startsWith('.') && (/\.(jpe?g|png|webp|heic|heif|pdf)$/i.test(f.name) || f.type.startsWith('image/') || f.type === 'application/pdf')
      );
      event.target.value = '';
      if (!files.length) return;

      const statusEl = document.getElementById('importBatchStatus');
      let filesProcessed = 0;
      let filesFailed = 0;
      let totalReceiptsCreated = 0;
      const CONCURRENCY = 3;

      for (let i = 0; i < files.length; i += CONCURRENCY) {
        const chunk = files.slice(i, i + CONCURRENCY);
        statusEl.textContent = `Converting & scanning files ${i + 1}–${Math.min(i + chunk.length, files.length)} of ${files.length} (Gemini 4 Hydrogen)...`;

        // Decode HEIC/images sequentially per chunk to prevent mobile WASM out-of-memory crashes
        const decodedChunk = [];
        for (const file of chunk) {
          const processed = await processFileToDataUrl(file);
          if (processed && processed.ok) {
            decodedChunk.push({ file, processed });
          } else {
            filesFailed++;
            console.warn('[Batch Import] Skipped unreadable file:', file.name, processed?.error);
          }
        }

        // Run Gemini 4 Hydrogen OCR in parallel on the successfully decoded JPEG canvases
        const chunkData = await Promise.all(decodedChunk.map(async ({ file, processed }) => {
          const splitItems = await splitAndScanReceipts(processed);
          return { file, splitItems };
        }));

        chunkData.forEach(({ splitItems }, cIdx) => {
          splitItems.forEach((item, sIdx) => {
            const card = item.ocr.last_four ? state.cards.find(c => c.last_four === item.ocr.last_four) : null;
            integrateUploadedReceipt({
              id: `batch-${Date.now()}-${i + cIdx}-${sIdx}`,
              post_date: item.ocr.post_date,
              card_id: card ? card.id : null,
              last_four: item.ocr.last_four,
              vendor: item.ocr.vendor,
              amount: item.ocr.amount,
              job_id: null,
              cost_code_id: null,
              receipt_image: item.displayDataUrl
            });
            totalReceiptsCreated++;
          });
          filesProcessed++;
        });
      }

      await saveState();
      const failNote = filesFailed > 0 ? ` (${filesFailed} unreadable file(s) skipped)` : '';
      statusEl.textContent = `Completed: Scanned ${filesProcessed} file(s) into ${totalReceiptsCreated} receipt(s).${failNote}`;
      openAdminPage('reconcile');
      showSimpleToast(`Scanned ${totalReceiptsCreated} Receipt(s)${failNote}`, filesFailed > 0);
    }

    // UI RENDERERS & INDICATORS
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
      if (isOnline && state.offlineQueue.length > 0) {
        state.offlineQueue.forEach(item => integrateUploadedReceipt(item));
        state.offlineQueue = [];
        await saveState();
        showSimpleToast('Offline Queue Synced', false);
      }
      renderAll();
    }
    window.addEventListener('online', handleRealNetworkChange);
    window.addEventListener('offline', handleRealNetworkChange);

    function updateTopBarIndicators() {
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
      const isAssignedPmOnAnyJob = emp && (state.jobs || []).some(
        j => (j.pm_name || '').trim().toLowerCase() === (emp.full_name || '').trim().toLowerCase()
      );
      const canSeePmAndForms = (isAdmin || isPm || isSupv || isAssignedPmOnAnyJob);

      // Admin-only sections
      ['drawerAdminSection', 'drawerOptionsSection', 'menuFeatUserRoles'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('hidden', !isAdmin);
      });

      // My Personal Card shortcut for appointed Admins who hold a personal company card
      const myCardBtn = document.getElementById('menuFeatMyPersonalCard');
      if (myCardBtn) {
        if (isAdmin && emp) {
          const card = state.cards.find(c => c.assigned_employee_id === emp.id);
          const lbl = document.getElementById('menuMyCardLabel');
          if (lbl) lbl.textContent = `My Personal Card${card ? ' (•••• ' + card.last_four + ')' : ''}`;
          myCardBtn.classList.remove('hidden');
        } else {
          myCardBtn.classList.add('hidden');
        }
      }

      // Hide Field Forms, PM Hub, Time Cards, and Payroll from standard Crew Members
      const allowCrewForms = localStorage.getItem('fieldops_allow_crew_forms') === 'true';
      const formsBtn = document.getElementById('menuFeatForms');
      if (formsBtn) formsBtn.classList.toggle('hidden', !(canSeePmAndForms || allowCrewForms));

      const pmBtn = document.getElementById('menuFeatPmPortal');
      if (pmBtn) pmBtn.classList.toggle('hidden', !canSeePmAndForms);

      const futureWrap = document.getElementById('drawerAdminFutureFeatures');
      if (futureWrap) futureWrap.classList.toggle('hidden', !canSeePmAndForms);

      const tcBtn = document.getElementById('menuFeatTimecards');
      if (tcBtn) tcBtn.classList.toggle('hidden', !canSeePmAndForms);

      const prBtn = document.getElementById('menuFeatPayroll');
      if (prBtn) prBtn.classList.toggle('hidden', !(isAdmin || isPm || isAssignedPmOnAnyJob));
    }

    function setAdminFilter(f) {
      adminFilter = f;
      const inactiveStyles = {
        all: 'px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-800 text-slate-300 border border-slate-700',
        missing: 'px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-800 text-red-300 border border-red-500/30',
        linked_missing: 'px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-800 text-sky-300 border border-sky-500/30',
        unlinked_ready: 'px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-800 text-amber-300 border border-amber-500/40',
        matched: 'px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-800 text-emerald-300 border border-emerald-500/30'
      };
      ['all', 'missing', 'linked_missing', 'unlinked_ready', 'matched'].forEach(k => {
        const btn = document.getElementById(`filterBtn_${k}`);
        if (!btn) return;
        btn.className = k === f
          ? 'px-3 py-1.5 rounded-lg text-xs font-bold bg-indigo-600 text-white shadow'
          : inactiveStyles[k];
      });
      renderAdminView();
    }

    function renderAll() {
      updateTopBarIndicators();
      renderCrewView();
      renderAdminView();
    }

    let adminSelectedCostCodeJobId = '';

    function ensureCrewCustomJobInputs() {
      const crewJobEl = document.getElementById('crewJobSelect');
      if (crewJobEl && !document.getElementById('crewCustomJobWrap')) {
        const jobWrap = document.createElement('div');
        jobWrap.id = 'crewCustomJobWrap';
        jobWrap.className = 'hidden mt-2';
        jobWrap.innerHTML = `
          <input type="text" id="crewCustomJobInput" placeholder="Enter Job Name..."
            class="w-full bg-slate-950 border border-emerald-500/60 rounded-xl px-3 py-2.5 text-xs text-white font-semibold focus:outline-none focus:border-emerald-400" />
        `;
        crewJobEl.insertAdjacentElement('afterend', jobWrap);
      }

      const crewCcEl = document.getElementById('crewCostCodeSelect');
      if (crewCcEl && !document.getElementById('crewCustomCcWrap')) {
        const ccWrap = document.createElement('div');
        ccWrap.id = 'crewCustomCcWrap';
        ccWrap.className = 'hidden';
        ccWrap.innerHTML = `
          <input type="text" id="crewCustomCostCodeInput" placeholder="Enter Cost Code..."
            class="w-full bg-slate-950 border border-emerald-500/60 rounded-xl px-3 py-2.5 text-xs text-white font-semibold focus:outline-none focus:border-emerald-400" />
        `;
        crewCcEl.insertAdjacentElement('afterend', ccWrap);
      }
    }

    function updateCrewCostCodeDropdown() {
      ensureCrewCustomJobInputs();
      const crewJobEl = document.getElementById('crewJobSelect');
      const crewCcEl = document.getElementById('crewCostCodeSelect');
      const customJobWrap = document.getElementById('crewCustomJobWrap');
      const customCcWrap = document.getElementById('crewCustomCcWrap');
      if (!crewCcEl) return;

      const selectedJobId = crewJobEl ? crewJobEl.value : '';
      const isNotListed = selectedJobId === window.NOT_LISTED_JOB_ID;

      if (customJobWrap) customJobWrap.classList.toggle('hidden', !isNotListed);
      if (customCcWrap) customCcWrap.classList.toggle('hidden', !isNotListed);
      crewCcEl.classList.toggle('hidden', isNotListed);

      if (isNotListed) return;

      const prevCcId = crewCcEl.value;

      if (!selectedJobId) {
        crewCcEl.innerHTML = `<option value="">-- Select a Job Name First --</option>`;
        return;
      }

      const jobCodes = getCostCodesForJob(selectedJobId);
      crewCcEl.innerHTML = jobCodes.length
        ? `<option value="">-- Select Cost Code (${jobCodes.length} available) --</option>` +
          jobCodes.map(c => `<option value="${c.id}" ${c.id === prevCcId ? 'selected' : ''}>${escCoreHtml(c.name)}</option>`).join('')
        : `<option value="">-- No Cost Codes Found for This Job --</option>`;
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

    function renderCrewView() {
      const emp = state.employees.find(e => e.id === activeCrewEmployeeId) || state.employees.find(e => e.active !== false) || state.employees[0];
      const card = emp ? state.cards.find(c => c.assigned_employee_id === emp.id) : null;

      document.getElementById('crewHeaderName').textContent = emp ? emp.full_name : 'No Employee Selected';
      document.getElementById('crewHeaderCard').textContent = card ? `•••• ${card.last_four}` : '•••• ----';

      const myMissing = card ? state.statementLines.filter(s => !s.receipt_image && s.last_four === card.last_four) : [];
      document.getElementById('crewMissingAlert').classList.toggle('hidden', myMissing.length === 0);
      document.getElementById('crewMissingText').innerHTML = myMissing.map(m =>
        `<div>${escCoreHtml(m.vendor || 'Unknown')} — <strong>$${Number(m.amount || 0).toFixed(2)}</strong> (${m.post_date || 'No Date'})</div>`
      ).join('');

      const crewJobEl = document.getElementById('crewJobSelect');
      const prevCrewJobId = crewJobEl ? crewJobEl.value : '';
      if (crewJobEl) {
        const jobOpts = state.jobs.map(j => `<option value="${j.id}" ${j.id === prevCrewJobId ? 'selected' : ''}>${escCoreHtml(j.name)}</option>`).join('');
        crewJobEl.innerHTML =
          `<option value="">-- Select Job Name --</option>` +
          jobOpts +
          `<option value="${window.NOT_LISTED_JOB_ID}" ${prevCrewJobId === window.NOT_LISTED_JOB_ID ? 'selected' : ''}>Not Listed</option>`;
        crewJobEl.onchange = () => {
          updateCrewCostCodeDropdown();
          if (crewJobEl.value === window.NOT_LISTED_JOB_ID) {
            document.getElementById('crewCustomJobInput')?.focus();
          }
        };
      }
      updateCrewCostCodeDropdown();

      const myUploaded = state.statementLines.filter(s => s.receipt_image && (!card || !s.last_four || s.last_four === card.last_four));
      document.getElementById('crewHistoryList').innerHTML = myUploaded.map(s => {
        const fields = getResolvedDisplayFields(s);
        const v = fields.vendor;
        const a = fields.amount;
        const d = fields.date;
        const c4 = fields.last4;
        const job = findJobAnywhere(s.job_id);
        const cc = findCostCodeAnywhere(s.cost_code_id);
        const stage = getReceiptVisualStage(s, currentRole === 'admin');

        const cardStyle = stage === 'matched'
          ? 'bg-emerald-950/30 border-emerald-500/40 hover:bg-emerald-950/50'
          : stage === 'unlinked_ready'
            ? 'bg-amber-950/35 border-amber-500/50 hover:bg-amber-950/55'
            : stage === 'linked_missing'
              ? 'bg-sky-950/35 border-sky-500/45 hover:bg-sky-950/55'
              : 'bg-red-950/30 border-red-500/40 hover:bg-red-950/50';
        const amtStyle = stage === 'matched'
          ? 'text-emerald-400'
          : stage === 'unlinked_ready'
            ? 'text-amber-300'
            : stage === 'linked_missing'
              ? 'text-sky-400'
              : 'text-red-400';

        return `
          <div onclick="viewReceiptModal('${s.id}')" class="cursor-pointer p-2.5 rounded-xl border ${cardStyle} flex items-center justify-between gap-2 text-xs transition">
            <div class="flex items-center gap-2.5 truncate">
              <img src="${s.receipt_image}" class="w-10 h-10 rounded-lg object-cover border border-slate-700 shrink-0" />
              <div class="space-y-0.5 truncate">
                <div class="flex flex-wrap items-center gap-1.5">
                  ${v ? `<span class="font-bold text-white">${escCoreHtml(v)}</span>` : redFieldBadge('Vendor')}
                  ${stage === 'unlinked_ready' ? `<span class="inline-block px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/50 text-amber-200 font-bold text-[10px]">Awaiting Statement</span>` : ''}
                  ${stage === 'linked_missing' ? `<span class="inline-block px-1.5 py-0.5 rounded bg-sky-500/20 border border-sky-400/50 text-sky-200 font-bold text-[10px]">Linked to Statement</span>` : ''}
                </div>
                <div class="text-[11px] text-slate-400 flex flex-wrap gap-1 items-center">
                  ${d ? `<span>${d}</span>` : redFieldBadge('Date')}
                  ${c4 ? `<span>• •••• ${c4}</span>` : redFieldBadge('Card #')}
                  ${!job ? redFieldBadge('Job') : ''}
                  ${!cc ? redFieldBadge('Cost Code') : ''}
                </div>
              </div>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              ${a !== null && a !== undefined ? `<span class="font-mono font-bold ${amtStyle}">$${Number(a).toFixed(2)}</span>` : redFieldBadge('Total $')}
              <span class="px-2 py-1 rounded bg-slate-800 text-slate-300 text-[11px] font-semibold">Inspect</span>
            </div>
          </div>
        `;
      }).join('') || `<p class="text-xs text-slate-500 py-2">No receipts uploaded yet.</p>`;
    }

    function formatCurrencyKpi(num) {
      return '$' + Number(num || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function renderAdminView() {
      state.statementLines.forEach(s => refreshItemStatus(s));

      // Inject lightweight zero-OCR "Re-Match Open" button next to Rescan
      const rescanBtn = document.getElementById('btnRescanAllReceipts');
      if (rescanBtn && rescanBtn.parentNode && !document.getElementById('btnRematchOpenReceipts')) {
        const rematchBtn = document.createElement('button');
        rematchBtn.id = 'btnRematchOpenReceipts';
        rematchBtn.type = 'button';
        rematchBtn.onclick = reconcileOpenReceiptsNow;
        rematchBtn.className = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 border border-indigo-500/40 transition';
        rematchBtn.textContent = '⚡ Re-Match Open';
        rescanBtn.parentNode.insertBefore(rematchBtn, rescanBtn);
      }

      const matched = state.statementLines.filter(s => getReceiptVisualStage(s, true) === 'matched');
      const unlinkedReady = state.statementLines.filter(s => getReceiptVisualStage(s, true) === 'unlinked_ready');
      const linkedMissing = state.statementLines.filter(s => getReceiptVisualStage(s, true) === 'linked_missing');
      const missing = state.statementLines.filter(s => getReceiptVisualStage(s, true) === 'missing');
      const activeEmpCount = state.employees.filter(e => e.active !== false).length;

      const setTxt = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
      };

      setTxt('kpiMatchedCount', matched.length);
      setTxt('kpiMatchedDollars', formatCurrencyKpi(matched.reduce((a, b) => a + getDisplayAmountNum(b), 0)));
      setTxt('kpiUnlinkedReadyCount', unlinkedReady.length);
      setTxt('kpiUnlinkedReadyDollars', formatCurrencyKpi(unlinkedReady.reduce((a, b) => a + getDisplayAmountNum(b), 0)));
      setTxt('kpiLinkedMissingCount', linkedMissing.length);
      setTxt('kpiLinkedMissingDollars', formatCurrencyKpi(linkedMissing.reduce((a, b) => a + getDisplayAmountNum(b), 0)));
      setTxt('kpiMissingCount', missing.length);
      setTxt('kpiMissingDollars', formatCurrencyKpi(missing.reduce((a, b) => a + getDisplayAmountNum(b), 0)));

      setTxt('exportRecordCount', state.statementLines.length);

      const filtered = state.statementLines.filter(s => {
        if (adminFilter === 'all') return true;
        return getReceiptVisualStage(s, true) === adminFilter;
      });

      document.getElementById('reconcileFeedContainer').innerHTML = filtered.map(line => {
        const fields = getResolvedDisplayFields(line);
        const displayVendor = fields.vendor;
        const displayAmount = fields.amount;
        const displayDate = fields.date;
        const displayLast4 = fields.last4;

        const card = displayLast4 ? state.cards.find(c => c.last_four === displayLast4) : null;
        const emp = card ? state.employees.find(e => e.id === card.assigned_employee_id) : null;
        const job = findJobAnywhere(line.job_id);
        const cc = findCostCodeAnywhere(line.cost_code_id);
        const stage = getReceiptVisualStage(line, true);

        const rowStyle = stage === 'matched'
          ? 'bg-emerald-950/30 border border-emerald-500/30 hover:bg-emerald-950/50'
          : stage === 'unlinked_ready'
            ? 'bg-amber-950/40 border border-amber-500/50 hover:bg-amber-950/60'
            : stage === 'linked_missing'
              ? 'bg-sky-950/40 border border-sky-500/45 hover:bg-sky-950/60'
              : 'bg-red-950/40 border border-red-500/40 hover:bg-red-950/60';
        const amtStyle = stage === 'matched'
          ? 'text-emerald-400'
          : stage === 'unlinked_ready'
            ? 'text-amber-300'
            : stage === 'linked_missing'
              ? 'text-sky-400'
              : 'text-red-400';

        return `
          <div onclick="viewReceiptModal('${line.id}')" class="cursor-pointer p-3 rounded-xl ${rowStyle} flex flex-wrap justify-between items-center gap-2 text-xs transition">
            <div class="flex items-center gap-3 min-w-0">
              ${line.receipt_image
                ? `<img src="${line.receipt_image}" class="w-11 h-11 rounded-lg object-cover border border-slate-700 shrink-0" />`
                : `<div class="w-11 h-11 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-center text-[10px] font-bold text-red-400 shrink-0">NONE</div>`
              }
              <div class="space-y-1 min-w-0">
                <div class="flex flex-wrap items-center gap-1.5">
                  ${displayVendor ? `<span class="font-bold text-white">${escCoreHtml(displayVendor)}</span>` : redFieldBadge('Vendor')}
                  ${displayLast4 ? `<span class="text-slate-300">(•••• ${displayLast4}${emp ? ' — ' + escCoreHtml(emp.full_name) : ''})</span>` : redFieldBadge('Card Last 4')}
                  ${stage === 'unlinked_ready' ? `<span class="inline-block px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/50 text-amber-200 font-bold text-[10px]">Awaiting Statement Link</span>` : ''}
                  ${stage === 'linked_missing' ? `<span class="inline-block px-2 py-0.5 rounded bg-sky-500/20 border border-sky-400/50 text-sky-200 font-bold text-[10px]">Linked to Statement</span>` : ''}
                </div>
                <div class="text-[11px] text-slate-400 flex flex-wrap items-center gap-1.5">
                  ${displayDate ? `<span>${displayDate}</span>` : redFieldBadge('Date')}
                  ${job ? `<span class="text-emerald-300 font-semibold">• ${escCoreHtml(job.name)}${job.isCustom ? ' (Manual)' : ''}</span>` : redFieldBadge('Job Name')}
                  ${cc ? `<span class="text-indigo-300 font-semibold">• ${escCoreHtml(cc.name)}</span>` : redFieldBadge('Cost Code')}
                </div>
              </div>
            </div>
            <div class="flex items-center gap-2.5 shrink-0">
              ${displayAmount !== null && displayAmount !== undefined
                ? `<span class="font-mono font-bold text-sm ${amtStyle}">$${Number(displayAmount).toFixed(2)}</span>`
                : redFieldBadge('Total $')
              }
              <button onclick="event.stopPropagation(); viewReceiptModal('${line.id}')" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs border border-slate-700">
                ${line.receipt_image ? 'Inspect / Assign' : 'Edit / Code'}
              </button>
            </div>
          </div>
        `;
      }).join('') || `<div class="bg-slate-800 border border-slate-700 rounded-2xl p-6 text-center text-xs text-slate-400">No items match this view.</div>`;

      const inactiveCount = state.employees.length - activeEmpCount;
      const summaryBadge = document.getElementById('rosterSummaryBadge');
      if (summaryBadge) {
        summaryBadge.textContent = `${activeEmpCount} Active${inactiveCount > 0 ? ` • ${inactiveCount} Inactive` : ''}`;
      }

      document.getElementById('rosterTableBody').innerHTML = state.employees.map(e => {
        const card = state.cards.find(c => c.assigned_employee_id === e.id);
        const isActive = e.active !== false;
        return `<tr class="border-b border-slate-800 ${isActive ? '' : 'opacity-60 bg-slate-900/50'}">
          <td class="py-2.5 px-2">
            <div class="font-semibold text-white">${escCoreHtml(e.full_name)} ${e.sage_emp_id ? `<span class="text-[10px] font-mono text-indigo-300">(#${escCoreHtml(e.sage_emp_id)})</span>` : ''}</div>
            <span class="inline-block mt-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold ${isActive ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300'}">${isActive ? 'Active' : 'Inactive'}</span>
          </td>
          <td class="py-2.5 px-1.5 font-mono font-bold text-emerald-300">•••• ${card ? card.last_four : '----'}</td>
          <td class="py-2.5 px-1.5 font-mono text-slate-300">${e.pin || '1234'}</td>
          <td class="py-2.5 px-2 text-right space-x-1">
            <button onclick="openEditEmployeeModal('${e.id}')" class="px-2.5 py-1 rounded-lg bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 border border-indigo-500/40 font-bold text-[11px]">Edit</button>
            <button onclick="toggleEmployeeActiveStatus('${e.id}')" class="px-2 py-1 rounded-lg ${isActive ? 'bg-amber-950/70 text-amber-300 border border-amber-500/30' : 'bg-emerald-950/70 text-emerald-300 border border-emerald-500/30'} font-bold text-[11px]">
              ${isActive ? 'Deactivate' : 'Activate'}
            </button>
          </td>
        </tr>`;
      }).join('') || `<tr><td colspan="4" class="py-3 text-center text-slate-500">No employees loaded yet.</td></tr>`;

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

    function exportReconciledCsv() {
      const headers = [
        'Date',
        'Card_Last_4',
        'Sage_Emp_ID',
        'Employee',
        'Vendor',
        'Amount',
        'Status',
        'Sage_Job_Number',
        'Job_Name',
        'Sage_Cost_Code',
        'Cost_Code',
        'Receipt_Image_URL'
      ];
      const rows = state.statementLines.map(l => {
        const fields = getResolvedDisplayFields(l);
        const displayLast4 = fields.last4;
        const displayVendor = fields.vendor;
        const displayAmount = fields.amount;
        const displayDate = fields.date;

        const card = displayLast4 ? state.cards.find(c => c.last_four === displayLast4) : null;
        const emp = card ? state.employees.find(e => e.id === card.assigned_employee_id) : null;
        const job = findJobAnywhere(l.job_id);
        const cc = findCostCodeAnywhere(l.cost_code_id);

        const sageJobNum = job ? (job.sage_job_number || (job.name.match(/^([0-9]{2,4}[\-][0-9A-Za-z]+)/)?.[1] || '')) : '';
        const sageCcNum = cc ? (cc.sage_cost_code || (cc.name.match(/^([0-9A-Za-z.\-]+)/)?.[1] || '')) : '';
        const imgUrl = (l.receipt_image && l.receipt_image.startsWith('http')) ? l.receipt_image : (l.receipt_image ? 'LOCAL_BASE64_IMAGE' : '');

        const adminStage = getReceiptVisualStage(l, true);
        const exportStatus = adminStage === 'matched'
          ? 'COMPLETE'
          : adminStage === 'unlinked_ready'
            ? 'AWAITING_STATEMENT'
            : adminStage === 'linked_missing'
              ? 'LINKED_MISSING_INFO'
              : 'INCOMPLETE';

        return [
          displayDate || 'MISSING',
          displayLast4 || 'MISSING',
          `"${emp && emp.sage_emp_id ? emp.sage_emp_id : ''}"`,
          `"${emp ? emp.full_name : ''}"`,
          `"${(displayVendor || 'MISSING').replace(/"/g, '""')}"`,
          displayAmount !== null && displayAmount !== undefined ? Number(displayAmount).toFixed(2) : 'MISSING',
          exportStatus,
          `"${sageJobNum}"`,
          `"${job ? job.name.replace(/"/g, '""') : 'MISSING'}"`,
          `"${sageCcNum}"`,
          `"${cc ? cc.name.replace(/"/g, '""') : 'MISSING'}"`,
          `"${imgUrl}"`
        ].join(',');
      });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([[headers.join(','), ...rows].join('\n')], { type: 'text/csv' }));
      a.download = `FieldOps_Sage_Reconciled_${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
    }

    (async function init() {
      initSupabaseClient();
      state = await loadStateFromDB();
      populateLoginUserDropdown();
      renderAll();
    })();
