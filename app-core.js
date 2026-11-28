// =========================================================================
// ACT MASTER - APP CORE (RESTRICTED ADMIN JOB CREATION & EDITING)
// =========================================================================

    // GEMINI API KEY (Managed by Admin via UI)
    const GEMINI_API_KEY = "";

    if (window.pdfjsLib) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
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

    async function callGeminiWithFallback(payload) {
      try {
        const key = getCleanApiKey();
        if (!key) {
          return { ok: false, errorReason: 'No API Key configured. Please paste and save your Gemini API Key.' };
        }

        // 1. Strip all thinkingConfig parameters so v1beta never throws a 503/400 schema error
        const cleanPayload = { ...payload };
        if (cleanPayload.generationConfig) {
          cleanPayload.generationConfig = { ...cleanPayload.generationConfig };
          delete cleanPayload.generationConfig.thinkingConfig;
        }

        // 2. Query /v1beta/models to get the exact live Flash models enabled for this key
        let candidateModels = ['gemini-3.8-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
        try {
          const listResp = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`
          );
          if (listResp.ok) {
            const listData = await listResp.json();
            const liveFlashModels = (listData.models || [])
              .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
              .map(m => m.name.replace(/^models\//, ''))
              .filter(name => /flash/i.test(name) && !/^gemini-2\.5-flash$/i.test(name));

            if (liveFlashModels.length > 0) {
              candidateModels = [...new Set(['gemini-3.8-flash', ...liveFlashModels])];
            }
          } else {
            const errData = await listResp.json().catch(() => ({}));
            return {
              ok: false,
              errorReason: errData?.error?.message || `API Key rejected (HTTP ${listResp.status})`
            };
          }
        } catch (e) {
          // If model list fetch fails, continue with default candidateModels
        }

        // Prioritize the last model that succeeded during this session
        if (cachedWorkingModel && candidateModels.includes(cachedWorkingModel)) {
          candidateModels = [
            cachedWorkingModel,
            ...candidateModels.filter(m => m !== cachedWorkingModel)
          ];
        }

        // 3. Try candidate models with a 12-second timeout per model
        const errors = [];
        for (const modelName of candidateModels) {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(key)}`;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 12000);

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
              cachedWorkingModel = modelName;
              return { ok: true, data };
            }

            errors.push(`${modelName}: ${data?.error?.message || 'HTTP ' + resp.status}`);
          } catch (fetchErr) {
            clearTimeout(timer);
            const msg = fetchErr.name === 'AbortError' ? 'Timed out (12s)' : (fetchErr.message || 'Network error');
            errors.push(`${modelName}: ${msg}`);
          }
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
      out.innerHTML = `<p class="text-indigo-300 animate-pulse">Verifying OCR connection with Gemini API...</p>`;
      const res = await callGeminiWithFallback({
        contents: [{ role: 'user', parts: [{ text: 'Return JSON: {"ok":true}' }] }]
      });
      out.innerHTML = res.ok
        ? `<div class="p-3 rounded-xl bg-emerald-950 border border-emerald-500 text-emerald-200 font-semibold">✓ OCR API Key Verified & Ready!</div>`
        : `<div class="p-3 rounded-xl bg-red-950 border border-red-500 text-red-200">Error: ${res.errorReason}</div>`;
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
    let isOnline = true;
    let activeCrewEmployeeId = null;
    let stagedReceiptsList = [];
    let lastProcessedMedia = null;
    let toastTimer = null;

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
      if (!supabaseClient || !isOnline || !imageStr || !imageStr.startsWith('data:image/')) {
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
      return ensurePreloadedRoster(localState);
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
          if (line.receipt_image && line.receipt_image.startsWith('data:image/')) {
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
            state.statementLines.map(s => ({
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
            }))
          ) : Promise.resolve()
        ]);
      } catch (err) {
        console.warn('Supabase background sync warning:', err);
      }
    }

    async function confirmClearAllData() {
      const preservedKey = state.ocrApiKey || '';
      state = getDefaultRosterState();
      state.ocrApiKey = preservedKey;
      stagedReceiptsList = [];
      lastProcessedMedia = null;
      await saveState();
      openAdminPage('reconcile');
      showSimpleToast('Local Cache Cleared', true);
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
        // Enforce Admin-only restriction check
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
          const possibleCard = (hasIdFirst ? (cols[2] || '') : (cols[1] || '')).replace(/\D/g, '').slice(-4);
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
        // Fallback Admin profile shown ONLY when the Supabase/cached roster is unavailable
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

      const allPages = ['reconcile', 'employees', 'jobs', 'statement_csv', 'batch_receipts', 'supabase_sage', 'ocr_key', 'export_csv', 'network', 'reset_data'];
      const pageTitles = {
        reconcile: 'Statement Reconciler',
        employees: 'Employees & Cards',
        jobs: 'Jobs & Cost Codes',
        statement_csv: 'Upload Statement CSV',
        batch_receipts: 'Batch Upload Receipts',
        supabase_sage: 'Supabase & Sage Sync',
        ocr_key: 'OCR API Key Setup',
        export_csv: 'Export Sage / CSV',
        network: 'Network / Offline Mode',
        reset_data: 'Reset App Data'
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

    // IMAGE PROCESSING & FAST SINGLE-PASS MULTI-RECEIPT SPLIT + BLIND OCR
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

    async function processFileToDataUrl(file) {
      const lowerName = (file.name || '').toLowerCase();

      if ((file.type === 'application/pdf' || lowerName.endsWith('.pdf')) && window.pdfjsLib) {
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
            sourceCanvas: canvas,
            displayDataUrl: scaleCanvasMax(canvas, 2200).toDataURL('image/jpeg', 0.88),
            ocrBase64: scaleCanvasMax(canvas, 1500).toDataURL('image/jpeg', 0.82).split(',')[1],
            mimeType: 'image/jpeg'
          };
        } catch (e) {}
      }

      let workingBlob = file;
      if ((lowerName.endsWith('.heic') || lowerName.endsWith('.heif')) && window.heic2any) {
        try {
          const converted = await window.heic2any({ blob: file, toType: 'image/jpeg', quality: 0.90 });
          workingBlob = Array.isArray(converted) ? converted[0] : converted;
        } catch (e) {}
      }

      return new Promise(resolve => {
        const reader = new FileReader();
        reader.onload = e => {
          const img = new Image();
          img.colorSpace = 'srgb';
          img.onload = () => {
            const masterCanvas = scaleCanvasMax(img, 2400);
            resolve({
              sourceCanvas: masterCanvas,
              displayDataUrl: masterCanvas.toDataURL('image/jpeg', 0.88),
              ocrBase64: scaleCanvasMax(masterCanvas, 1500).toDataURL('image/jpeg', 0.82).split(',')[1],
              mimeType: 'image/jpeg'
            });
          };
          img.onerror = () => {
            const raw = e.target.result || '';
            resolve({ sourceCanvas: null, displayDataUrl: raw, ocrBase64: raw.split(',')[1] || '', mimeType: 'image/jpeg' });
          };
          img.src = e.target.result;
        };
        reader.readAsDataURL(workingBlob);
      });
    }

    function normalizeOcrDate(rawDate) {
      if (!rawDate || typeof rawDate !== 'string') return null;
      const t = rawDate.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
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
        });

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
        });

        if (!res.ok) return null;
        const rawText = (res.data?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought && p.text).map(p => p.text).join('\n');
        const cleaned = rawText.replace(/```json|```/gi, '').trim();
        const parsed = JSON.parse(cleaned.match(/\{[\s\S]*\}/)?.[0] || cleaned);
        if (Array.isArray(parsed.receipts) && parsed.receipts.length > 0) {
          return parsed.receipts;
        }
      } catch (e) {}
      return null;
    }

    async function splitAndScanReceipts(processedMedia) {
      const detected = await detectAndScanReceiptsFast(processedMedia);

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

      const submitBtn = document.getElementById('submitReceiptBtn');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Analyzing & Scanning Receipt(s)...';

      const processed = await processFileToDataUrl(file);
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

      statusBadge.textContent = 'Detecting & Scanning via Blind OCR...';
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

      const totalCount = stagedReceiptsList.length;
      const anyMissing = stagedReceiptsList.some(r => !r.vendor || r.amount === null || !r.post_date || !r.last_four);

      if (totalCount > 1) {
        statusBadge.textContent = `Split into ${totalCount} Receipts • ${anyMissing ? 'Review Highlighted Fields' : 'All Complete'}`;
        statusBadge.className = anyMissing
          ? 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40'
          : 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-emerald-500/20 text-emerald-300';
      } else {
        statusBadge.textContent = anyMissing ? 'OCR Incomplete' : 'OCR Complete';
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
