// =========================================================================
// FIELD FORMS: ZOOMABLE DRAG-MAPPER, AI SCANNER, SIGNER, RULED-LINE WRAPPER,
// SILENT BACKGROUND EMAILER & INDEXEDDB LOCAL DRAFTS (pdf-forms.js)
// =========================================================================
const FORM_SUBMISSIONS_PAGE_SIZE = 50;
let formTemplates = [];
let formSubmissions = [];
let formSubmissionsHasMore = false;
let formSubmissionsLoadingMore = false;
let activeFillerTemplate = null;
let signaturePads = {};
let actEmailWebhookUrl = '';
let emailWebhookLoaded = false;

// Builder state for Admin uploading/editing a PDF template
let editingTemplateId = null;
let builderPdfDoc = null;
let builderPdfBytes = null;
let builderPdfExistingUrl = null;
let builderCurrentPage = 1;
let builderTotalPages = 1;
let builderFields = [];
let builderZoom = 1.0;
let draggingFieldId = null;
let justFinishedPinDrag = false;

function makeUniqueFormId(prefix) {
  let suffix = '';
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
    } else if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(6);
      crypto.getRandomValues(bytes);
      suffix = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {}
  if (!suffix) suffix = Math.random().toString(36).slice(2, 12);
  return `${prefix}_${Date.now()}_${suffix}`;
}

// Persistent Local Drafts & Offline Template PDFs (IndexedDB-backed)
const DRAFTS_IDB_NAME = 'ACT_FormDrafts_v1';
const DRAFTS_IDB_VERSION = 2;
const DRAFTS_IDB_STORE = 'drafts';
const TEMPLATE_PDFS_IDB_STORE = 'template_pdfs';
const LEGACY_DRAFTS_LS_KEY = 'act_field_form_drafts_v1';
const MAX_LOCAL_DRAFTS = 40;
let _draftsDb = null;
let _draftsDbOpening = null;

let formDraftsCache = [];
let formDraftsReadyPromise = null;
const draftState = {
  activeTemplateId: null,
  activeDraftId: null,
  pendingResumeDraftId: null,
  initialSnapshotJson: '',
  currentSubView: 'list',
  autosaveTimer: null,
  isRestoring: false
};

function getPdfNotListedJobId() {
  return (typeof window !== 'undefined' && window.NOT_LISTED_JOB_ID) || '__NOT_LISTED__';
}

function getFillerJobFieldValue(fieldId) {
  const sel = document.getElementById(`fill_${fieldId}`);
  if (!sel) return '';
  if (sel.value === getPdfNotListedJobId()) {
    const customInp = document.getElementById(`fill_custom_${fieldId}`);
    return customInp ? customInp.value.trim() : '';
  }
  return sel.value.trim();
}

const PDF_ROUTING_PM_PREFIX = '__ASSIGNED_PM__';

function parseTemplateEmailRouting(rawVal) {
  const s = String(rawVal || '').trim();
  if (s === PDF_ROUTING_PM_PREFIX) {
    return { mode: 'pm', email: '' };
  }
  if (s.startsWith(PDF_ROUTING_PM_PREFIX + '|')) {
    return { mode: 'pm', email: s.slice(PDF_ROUTING_PM_PREFIX.length + 1).trim() };
  }
  return { mode: 'fixed', email: s };
}

function serializeTemplateEmailRouting(mode, email) {
  const cleanEmail = String(email || '').trim();
  if (mode === 'pm') {
    return cleanEmail ? `${PDF_ROUTING_PM_PREFIX}|${cleanEmail}` : PDF_ROUTING_PM_PREFIX;
  }
  return cleanEmail || null;
}

function updateAdminTemplateEmailModeUi() {
  const modeEl = document.getElementById('adminTemplateEmailMode');
  const lblEl = document.getElementById('adminTemplateEmailLabel');
  const inpEl = document.getElementById('adminTemplateEmail');
  const helpEl = document.getElementById('adminTemplateEmailHelp');
  const mode = modeEl ? modeEl.value : 'fixed';
  if (mode === 'pm') {
    if (lblEl) lblEl.textContent = 'Fallback Email if Job Has No PM Email (Optional)';
    if (inpEl) inpEl.placeholder = 'office@company.com';
    if (helpEl) helpEl.textContent = "Automatically emails the selected job's assigned Project Manager (uses fallback if job is unlisted or has no PM email).";
  } else {
    if (lblEl) lblEl.textContent = 'Designated Email Recipient (Optional)';
    if (inpEl) inpEl.placeholder = 'hr@company.com';
    if (helpEl) helpEl.textContent = 'Always pre-fills this recipient even when a Job is selected on the form.';
  }
}

function resolveJobPmInfo(jobName) {
  const cleanName = String(jobName || '').trim();
  if (!cleanName || cleanName === getPdfNotListedJobId()) return { pmName: '', pmEmail: '' };
  const pool = (Array.isArray(state.jobs) && state.jobs.length ? state.jobs : (state.allJobs || []));
  const job = pool.find(j => String(j.name || '').trim() === cleanName)
    || (state.allJobs || []).find(j => String(j.name || '').trim() === cleanName);
  if (!job) return { pmName: '', pmEmail: '' };

  let pmName = typeof window.getJobPmName === 'function'
    ? window.getJobPmName(job)
    : String(job.pm_name || job.project_manager || '').trim();
  let pmEmail = String(job.pm_email || '').trim();

  if (!pmEmail && Array.isArray(state.employees)) {
    let matchedEmp = null;
    if (job.pm_employee_id) {
      matchedEmp = state.employees.find(e => String(e.id) === String(job.pm_employee_id));
    }
    if (!matchedEmp && typeof window.jobMatchesEmployeePm === 'function') {
      matchedEmp = state.employees.find(e => window.jobMatchesEmployeePm(job, e));
    }
    if (matchedEmp) {
      if (!pmName) pmName = String(matchedEmp.full_name || '').trim();
      pmEmail = String(matchedEmp.email || '').trim();
    }
  }
  return { pmName, pmEmail };
}

function applyFillerEmailRoutingForJob(jobValue) {
  if (!activeFillerTemplate) return;
  const routing = parseTemplateEmailRouting(activeFillerTemplate.default_email);
  const emailInp = document.getElementById('fillerRecipientEmail');
  const hintEl = document.getElementById('fillerRoutingHint');
  if (!emailInp) return;

  if (routing.mode !== 'pm') {
    if (hintEl) {
      if (routing.email) {
        hintEl.textContent = `Designated recipient: ${routing.email}`;
        hintEl.className = 'text-[11px] font-semibold text-sky-300';
      } else {
        hintEl.textContent = '';
        hintEl.className = 'hidden text-[11px] font-semibold';
      }
    }
    return;
  }

  const val = String(jobValue || '').trim();
  if (!val) {
    emailInp.value = routing.email || '';
    if (hintEl) {
      hintEl.textContent = routing.email
        ? `Routes to assigned PM once a Job is selected (fallback: ${routing.email}).`
        : "Routes automatically to the selected job's assigned Project Manager.";
      hintEl.className = 'text-[11px] font-semibold text-sky-300';
    }
    return;
  }

  if (val === getPdfNotListedJobId()) {
    emailInp.value = routing.email || '';
    if (hintEl) {
      hintEl.textContent = routing.email
        ? `Job not listed — using fallback email (${routing.email}).`
        : 'Job not listed — enter a recipient email above.';
      hintEl.className = 'text-[11px] font-semibold text-amber-300';
    }
    return;
  }

  const { pmName, pmEmail } = resolveJobPmInfo(val);
  if (pmEmail) {
    emailInp.value = pmEmail;
    if (hintEl) {
      hintEl.textContent = `✓ Assigned PM: ${pmName ? `${pmName} (${pmEmail})` : pmEmail}`;
      hintEl.className = 'text-[11px] font-semibold text-emerald-400';
    }
  } else {
    emailInp.value = routing.email || '';
    if (hintEl) {
      hintEl.textContent = routing.email
        ? `No PM email on file for this job${pmName ? ` (${pmName})` : ''} — using fallback (${routing.email}).`
        : `No PM email on file for this job${pmName ? ` (${pmName})` : ''} — enter a recipient email above.`;
      hintEl.className = 'text-[11px] font-semibold text-amber-300';
    }
  }
}

function handleFillerJobSelectChange(fieldId, shouldFocus = true) {
  const sel = document.getElementById(`fill_${fieldId}`);
  const wrap = document.getElementById(`fill_custom_wrap_${fieldId}`);
  const inp = document.getElementById(`fill_custom_${fieldId}`);
  if (!sel || !wrap) return;

  const isNotListed = sel.value === getPdfNotListedJobId();
  wrap.classList.toggle('hidden', !isNotListed);
  if (isNotListed && shouldFocus && inp) {
    inp.focus();
  }
  applyFillerEmailRoutingForJob(sel.value);
}

function selectMenuFeature(featureKey) {
  if (currentRole !== 'admin' && currentRole !== 'pm' && currentRole !== 'supervisor' && featureKey !== 'receipts' && featureKey !== 'forms') {
    closeSideMenu();
    return;
  }
  const otherView = document.getElementById('viewOtherModule');
  const crewView = document.getElementById('viewCrew');
  const adminView = document.getElementById('viewAdmin');
  const pmView = document.getElementById('viewPmPortal');
  const placeholderCard = document.getElementById('otherModulePlaceholderCard');
  const formsWorkspace = document.getElementById('fieldFormsWorkspace');

  if (pmView) pmView.classList.add('hidden');

  if (featureKey === 'receipts') {
    otherView.classList.add('hidden');
    if (currentRole === 'admin') {
      openAdminPage(currentAdminPage || 'reconcile');
      return;
    }
    crewView.classList.remove('hidden');
    adminView.classList.add('hidden');
  } else if (featureKey === 'forms') {
    document.getElementById('topBarPageTitle').textContent = 'Field Forms (PDF)';
    crewView.classList.add('hidden');
    adminView.classList.add('hidden');
    otherView.classList.remove('hidden');
    if (placeholderCard) placeholderCard.classList.add('hidden');
    if (formsWorkspace) formsWorkspace.classList.remove('hidden');
    const adminTabBtn = document.getElementById('btnFormsAdminTab');
    if (adminTabBtn) adminTabBtn.classList.toggle('hidden', currentRole !== 'admin');
    showFormsSubView('list');
    loadFormTemplatesFromSupabase();
    injectEmailWebhookAdminButton();
  } else if (featureKey === 'pm_portal' || featureKey === 'timecards' || featureKey === 'payroll') {
    const titlesMap = {
      pm_portal: { top: 'PM Project Hub', eye: 'Project Manager Workspace', h1: 'PM Project Hub — Docs, Receipts, Hours & Payroll', tab: 'docs' },
      timecards: { top: 'Time Cards',     eye: 'Crew Timekeeping & Hours',  h1: 'Time Cards — Crew Hours Logged',                    tab: 'hours' },
      payroll:   { top: 'Payroll',        eye: 'Labor Cost & Payroll',      h1: 'Payroll — Project Labor Breakdown',                 tab: 'payroll' }
    };
    const cfg = titlesMap[featureKey] || titlesMap.pm_portal;
    document.getElementById('topBarPageTitle').textContent = cfg.top;
    const eyeEl = document.getElementById('pmHubEyebrow');
    const h1El = document.getElementById('pmHubMainHeading');
    if (eyeEl) eyeEl.textContent = cfg.eye;
    if (h1El) h1El.textContent = cfg.h1;

    crewView.classList.add('hidden');
    adminView.classList.add('hidden');
    otherView.classList.add('hidden');
    if (placeholderCard) placeholderCard.classList.add('hidden');
    if (pmView) pmView.classList.remove('hidden');
    if (typeof window.switchPmPortalTab === 'function') {
      window.switchPmPortalTab(cfg.tab);
    }
    if (typeof window.initPmPortalView === 'function') {
      window.initPmPortalView();
    }
  }
  closeSideMenu();
  renderAll();
}

function showFormsSubView(subView) {
  const prevSubView = draftState.currentSubView;
  draftState.currentSubView = String(subView || 'list').toLowerCase();
  if (prevSubView === 'admin_builder' && draftState.currentSubView !== 'admin_builder') {
    if (typeof builderRenderTask !== 'undefined' && builderRenderTask) {
      try { builderRenderTask.cancel(); } catch {}
      builderRenderTask = null;
    }
    const bCanvas = document.getElementById('pdfBuilderCanvas');
    if (bCanvas) {
      try {
        const bCtx = bCanvas.getContext('2d');
        if (bCtx) bCtx.clearRect(0, 0, bCanvas.width, bCanvas.height);
      } catch {}
      bCanvas.width = 0;
      bCanvas.height = 0;
    }
  }
  ['list', 'filler', 'admin_builder'].forEach(k => {
    const el = document.getElementById(`formsSubView_${k}`);
    if (el) el.classList.toggle('hidden', k !== subView);
  });
  renderDraftsPanel();
}

function extractFormsStoragePath(publicUrl) {
  if (!publicUrl || typeof publicUrl !== 'string') return null;
  const m = publicUrl.match(/\/storage\/v1\/object\/(?:public|sign|authenticated)\/forms\/([^?#]+)/i);
  if (!m || !m[1]) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

function escapeFormHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// =========================================================================
// INDEXEDDB LOCAL DRAFTS & OFFLINE TEMPLATE PDF CACHE (SINGLE CACHED HANDLE)
// =========================================================================
function requestDraftPersistentStorage() {
  try {
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      navigator.storage.persist().catch(() => {});
    }
  } catch {}
}

function openDraftsIdb() {
  if (_draftsDb) return Promise.resolve(_draftsDb);
  if (_draftsDbOpening) return _draftsDbOpening;
  _draftsDbOpening = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      _draftsDbOpening = null;
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      _draftsDbOpening = null;
      reject(new Error('IndexedDB open timed out'));
    }, 6000);

    const req = indexedDB.open(DRAFTS_IDB_NAME, DRAFTS_IDB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(DRAFTS_IDB_STORE)) {
        db.createObjectStore(DRAFTS_IDB_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(TEMPLATE_PDFS_IDB_STORE)) {
        db.createObjectStore(TEMPLATE_PDFS_IDB_STORE, { keyPath: 'id' });
      }
    };
    req.onblocked = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      _draftsDbOpening = null;
      reject(new Error('Form drafts database blocked by another tab'));
    };
    req.onsuccess = (e) => {
      const db = e.target.result;
      if (settled) {
        try { db.close(); } catch {}
        return;
      }
      settled = true;
      clearTimeout(timer);
      _draftsDb = db;
      _draftsDbOpening = null;
      db.onversionchange = () => {
        try { db.close(); } catch {}
        if (_draftsDb === db) _draftsDb = null;
      };
      db.onclose = () => {
        if (_draftsDb === db) _draftsDb = null;
      };
      resolve(db);
    };
    req.onerror = (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      _draftsDbOpening = null;
      reject(e.target.error || new Error('IndexedDB open failed'));
    };
  });
  return _draftsDbOpening;
}

async function idbGetCachedTemplatePdf(templateId) {
  if (!templateId) return null;
  try {
    const db = await openDraftsIdb();
    if (!db.objectStoreNames.contains(TEMPLATE_PDFS_IDB_STORE)) return null;
    return await new Promise((resolve) => {
      const tx = db.transaction(TEMPLATE_PDFS_IDB_STORE, 'readonly');
      const req = tx.objectStore(TEMPLATE_PDFS_IDB_STORE).get(String(templateId));
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function idbEvictOldestTemplatePdf(db, excludeId = '') {
  try {
    const all = await new Promise((resolve) => {
      const tx = db.transaction(TEMPLATE_PDFS_IDB_STORE, 'readonly');
      const req = tx.objectStore(TEMPLATE_PDFS_IDB_STORE).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
      tx.onabort = () => resolve([]);
    });
    const candidates = all
      .filter((r) => r && String(r.id) !== String(excludeId))
      .sort((a, b) => (Number(a.cachedAt) || 0) - (Number(b.cachedAt) || 0));
    if (!candidates.length) return false;
    const victimId = String(candidates[0].id);
    await new Promise((resolve) => {
      const tx = db.transaction(TEMPLATE_PDFS_IDB_STORE, 'readwrite');
      tx.objectStore(TEMPLATE_PDFS_IDB_STORE).delete(victimId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
    return true;
  } catch {
    return false;
  }
}

async function idbPutCachedTemplatePdf(tpl, arrayBuffer) {
  if (!tpl || !tpl.id || !arrayBuffer || !(arrayBuffer.byteLength > 0)) return false;
  try {
    const db = await openDraftsIdb();
    if (!db.objectStoreNames.contains(TEMPLATE_PDFS_IDB_STORE)) return false;
    const copy = arrayBuffer.slice(0);
    const attemptPut = () => new Promise((resolve) => {
      const tx = db.transaction(TEMPLATE_PDFS_IDB_STORE, 'readwrite');
      tx.objectStore(TEMPLATE_PDFS_IDB_STORE).put({
        id: String(tpl.id),
        pdfUrl: String(tpl.pdf_url || ''),
        createdAt: String(tpl.created_at || ''),
        cachedAt: Date.now(),
        bytes: copy
      });
      tx.oncomplete = () => resolve({ ok: true });
      tx.onerror = () => resolve({ ok: false, err: tx.error });
      tx.onabort = () => resolve({ ok: false, err: tx.error });
    });
    let res = await attemptPut();
    if (!res.ok) {
      const isQuota = res.err?.name === 'QuotaExceededError' || /quota/i.test(String(res.err?.message || ''));
      if (isQuota) {
        for (let i = 0; i < 3; i++) {
          const evicted = await idbEvictOldestTemplatePdf(db, tpl.id);
          if (!evicted) break;
          res = await attemptPut();
          if (res.ok) break;
        }
      }
    }
    return Boolean(res.ok);
  } catch {
    return false;
  }
}

async function idbDeleteCachedTemplatePdf(templateId) {
  if (!templateId) return;
  try {
    const db = await openDraftsIdb();
    if (!db.objectStoreNames.contains(TEMPLATE_PDFS_IDB_STORE)) return;
    await new Promise((resolve) => {
      const tx = db.transaction(TEMPLATE_PDFS_IDB_STORE, 'readwrite');
      tx.objectStore(TEMPLATE_PDFS_IDB_STORE).delete(String(templateId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {}
}

async function fetchAndCacheTemplatePdfBytes(tpl, { allowStaleOffline = true } = {}) {
  if (!tpl || !tpl.id) throw new Error('Form template metadata missing.');

  const cached = await idbGetCachedTemplatePdf(tpl.id);
  const cachedValid = Boolean(cached && cached.bytes && cached.bytes.byteLength > 0);
  const cacheIsFresh =
    cachedValid &&
    String(cached.pdfUrl || '') === String(tpl.pdf_url || '') &&
    String(cached.createdAt || '') === String(tpl.created_at || '');

  if (cacheIsFresh) {
    return cached.bytes.slice(0);
  }

  const onlineNow = typeof isOnline !== 'undefined' ? Boolean(isOnline) && navigator.onLine !== false : navigator.onLine !== false;
  if (!onlineNow) {
    if (allowStaleOffline && cachedValid) {
      return cached.bytes.slice(0);
    }
    throw new Error('This blank form PDF is not cached offline yet. Open Field Forms once while online so it can be stored on this device.');
  }

  try {
    const resolvedUrl = typeof window.actResolvePrivateStorageUrl === 'function'
      ? await window.actResolvePrivateStorageUrl(tpl.pdf_url)
      : tpl.pdf_url;
    const fetchFn = typeof window.fetchWithTimeout === 'function' ? window.fetchWithTimeout : fetch;
    const resp = await fetchFn(resolvedUrl, {}, 45000);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText || ''}`.trim());
    const bytes = await resp.arrayBuffer();
    if (!bytes || bytes.byteLength === 0) throw new Error('Empty template PDF received.');
    await idbPutCachedTemplatePdf(tpl, bytes);
    return bytes;
  } catch (err) {
    if (allowStaleOffline && cachedValid) {
      return cached.bytes.slice(0);
    }
    throw err;
  }
}

let _templateWarmInFlight = false;
async function warmOfflineTemplatePdfCache(templates) {
  if (_templateWarmInFlight || !Array.isArray(templates)) return;
  const onlineNow = typeof isOnline !== 'undefined' ? Boolean(isOnline) && navigator.onLine !== false : navigator.onLine !== false;
  if (!onlineNow) return;
  _templateWarmInFlight = true;
  try {
    // Prune cached PDFs for deleted templates so IndexedDB stays clean
    try {
      const activeIds = new Set(templates.map((t) => String(t?.id || '')).filter(Boolean));
      const db = await openDraftsIdb();
      if (db.objectStoreNames.contains(TEMPLATE_PDFS_IDB_STORE)) {
        const cachedKeys = await new Promise((resolve) => {
          const tx = db.transaction(TEMPLATE_PDFS_IDB_STORE, 'readonly');
          const req = tx.objectStore(TEMPLATE_PDFS_IDB_STORE).getAllKeys();
          req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
          req.onerror = () => resolve([]);
          tx.onabort = () => resolve([]);
        });
        for (const k of cachedKeys) {
          if (!activeIds.has(String(k))) {
            await idbDeleteCachedTemplatePdf(k);
          }
        }
      }
    } catch {}

    const targets = templates.slice(0, 15);
    for (const tpl of targets) {
      if (!tpl || !tpl.id || !tpl.pdf_url) continue;
      const cached = await idbGetCachedTemplatePdf(tpl.id);
      const isFresh = Boolean(
        cached &&
        cached.bytes &&
        cached.bytes.byteLength > 0 &&
        String(cached.pdfUrl || '') === String(tpl.pdf_url || '') &&
        String(cached.createdAt || '') === String(tpl.created_at || '')
      );
      if (!isFresh) {
        await fetchAndCacheTemplatePdfBytes(tpl, { allowStaleOffline: false }).catch(() => {});
      }
    }
  } finally {
    _templateWarmInFlight = false;
  }
}

async function idbGetAllDrafts() {
  const db = await openDraftsIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFTS_IDB_STORE, 'readonly');
    const req = tx.objectStore(DRAFTS_IDB_STORE).getAll();
    req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
    req.onerror = (e) => reject(e.target.error);
  });
}

async function idbPutDraft(draft) {
  const db = await openDraftsIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFTS_IDB_STORE, 'readwrite');
    tx.objectStore(DRAFTS_IDB_STORE).put(draft);
    tx.oncomplete = () => resolve(true);
    tx.onerror = (e) => reject(e.target.error);
  });
}

async function idbDeleteDraft(id) {
  const db = await openDraftsIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFTS_IDB_STORE, 'readwrite');
    tx.objectStore(DRAFTS_IDB_STORE).delete(id);
    tx.oncomplete = () => resolve(true);
    tx.onerror = (e) => reject(e.target.error);
  });
}

function sortDraftsNewestFirst(list) {
  return list.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
}

function ensureDraftsLoaded() {
  if (formDraftsReadyPromise) return formDraftsReadyPromise;
  formDraftsReadyPromise = (async () => {
    requestDraftPersistentStorage();
    let legacyList = [];
    try {
      const raw = window.localStorage.getItem(LEGACY_DRAFTS_LS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) legacyList = parsed;
    } catch {}

    try {
      const existing = await idbGetAllDrafts();
      const mergedMap = new Map();
      existing.forEach((d) => { if (d && d.id) mergedMap.set(d.id, d); });

      if (legacyList.length > 0) {
        for (const d of legacyList) {
          if (d && d.id && !mergedMap.has(d.id)) {
            mergedMap.set(d.id, d);
            await idbPutDraft(d).catch(() => {});
          }
        }
        try { window.localStorage.removeItem(LEGACY_DRAFTS_LS_KEY); } catch {}
      }

      formDraftsCache = sortDraftsNewestFirst(Array.from(mergedMap.values())).slice(0, MAX_LOCAL_DRAFTS);
    } catch {
      // Fallback to localStorage if IndexedDB is blocked in private mode
      formDraftsCache = sortDraftsNewestFirst(legacyList).slice(0, MAX_LOCAL_DRAFTS);
    }

    renderDraftsPanel();
    return formDraftsCache;
  })();
  return formDraftsReadyPromise;
}

function getDraftById(id) {
  if (!id) return null;
  return formDraftsCache.find((d) => d.id === id) || null;
}

function serializeDraftsForLocalStorage(list) {
  return JSON.stringify((Array.isArray(list) ? list : []).map((d) => (
    d && typeof d === 'object' ? { ...d, canvases: {} } : d
  )));
}

function upsertDraftLocal(draft) {
  const next = formDraftsCache.filter((d) => d.id !== draft.id);
  next.unshift(draft);
  const evicted = next.slice(MAX_LOCAL_DRAFTS);
  formDraftsCache = next.slice(0, MAX_LOCAL_DRAFTS);

  idbPutDraft(draft)
    .then(() => {
      evicted.forEach((old) => idbDeleteDraft(old.id).catch(() => {}));
    })
    .catch(() => {
      try {
        window.localStorage.setItem(LEGACY_DRAFTS_LS_KEY, serializeDraftsForLocalStorage(formDraftsCache));
      } catch {
        showSimpleToast('Device storage is full — delete old drafts before saving more.', true);
      }
    });
  return true;
}

function removeDraftByIdLocal(id) {
  if (!id) return false;
  const before = formDraftsCache.length;
  formDraftsCache = formDraftsCache.filter((d) => d.id !== id);
  if (formDraftsCache.length === before) return false;

  idbDeleteDraft(id).catch(() => {
    try {
      window.localStorage.setItem(LEGACY_DRAFTS_LS_KEY, serializeDraftsForLocalStorage(formDraftsCache));
    } catch {}
  });
  return true;
}

function formatDraftStamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

function getFillerContainerEl() {
  return document.getElementById('formsSubView_filler');
}

function isFillerViewVisible() {
  const filler = getFillerContainerEl();
  const ws = document.getElementById('fieldFormsWorkspace');
  if (!filler || !ws) return false;
  if (filler.classList.contains('hidden') || ws.classList.contains('hidden')) return false;
  const style = window.getComputedStyle(filler);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

function getDraftTrackableControls(container) {
  if (!container) return [];
  return Array.from(container.querySelectorAll('input, select, textarea')).filter((el) => {
    if (el.closest('#actFormDraftBanner')) return false;
    const type = String(el.type || '').toLowerCase();
    if (type === 'file' || type === 'button' || type === 'submit' || type === 'reset') return false;
    return Boolean(el.id || el.name);
  });
}

function getDraftControlKey(el, idx) {
  if (el.id) return `id::${el.id}`;
  if (el.name && (el.type === 'radio' || el.type === 'checkbox')) {
    return `name::${el.name}::${el.value || idx}`;
  }
  if (el.name) return `name::${el.name}`;
  return `idx::${idx}`;
}

function captureDraftControls(container) {
  const controls = getDraftTrackableControls(container);
  const values = {};
  const nlId = getPdfNotListedJobId();
  let filledCount = 0;
  let totalCount = 0;

  controls.forEach((el, idx) => {
    const key = getDraftControlKey(el, idx);
    const type = String(el.type || '').toLowerCase();
    const isHiddenCustomJob = Boolean(el.id && el.id.startsWith('fill_custom_') && el.closest('.hidden'));

    if (type === 'checkbox' || type === 'radio') {
      values[key] = { kind: 'checked', checked: Boolean(el.checked) };
      totalCount += 1;
      if (el.checked) filledCount += 1;
    } else {
      const val = String(el.value ?? '');
      values[key] = { kind: 'value', value: val };
      if (type !== 'hidden' && !isHiddenCustomJob) {
        // When "Not Listed" is chosen, count the manual Job Name input instead of the select placeholder
        if (val === nlId && el.tagName === 'SELECT') return;
        totalCount += 1;
        if (val.trim() !== '') filledCount += 1;
      }
    }
  });

  return { values, filledCount, totalCount };
}

function captureSignedDraftCanvases() {
  const signed = {};
  Object.entries(signaturePads).forEach(([fieldId, pad]) => {
    if (pad && pad.canvas && pad.hasInk && pad.hasInk()) {
      try {
        signed[`id::sigCanvas_${fieldId}`] = typeof pad.getDataUrl === 'function'
          ? pad.getDataUrl()
          : pad.canvas.toDataURL('image/png');
      } catch {}
    }
  });
  return signed;
}

function extractDraftJobName(container, template) {
  if (!container) return '';
  if (template && Array.isArray(template.fields)) {
    const jobField = template.fields.find(
      (f) => f.type === 'job' || /\b(job\s*name|project\s*name|job\s*#?)\b/i.test(f.label || '')
    );
    if (jobField) {
      if (jobField.type === 'job') {
        const val = getFillerJobFieldValue(jobField.id);
        if (val) return val;
      } else {
        const el = document.getElementById(`fill_${jobField.id}`);
        if (el && String(el.value || '').trim()) return String(el.value).trim();
      }
    }
  }
  return '';
}

function buildCurrentDraft(forceCreate = false) {
  const container = getFillerContainerEl();
  if (!container || !draftState.activeTemplateId) return null;

  const { values, filledCount, totalCount } = captureDraftControls(container);
  const canvases = captureSignedDraftCanvases();
  const signedCount = Object.keys(canvases).length;

  const currentSignature = JSON.stringify({ values, canvases });
  if (!forceCreate && currentSignature === draftState.initialSnapshotJson) return null;
  if (!forceCreate && filledCount === 0 && signedCount === 0) return null;

  const template = formTemplates.find((t) => String(t.id) === String(draftState.activeTemplateId)) || activeFillerTemplate;
  const existing = getDraftById(draftState.activeDraftId);
  const draftId =
    draftState.activeDraftId ||
    `draft_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  draftState.activeDraftId = draftId;

  const emp = (state.employees || []).find((e) => e.id === activeCrewEmployeeId);
  const savedBy = emp ? emp.full_name : (currentRole === 'admin' ? 'Administrator' : '');

  return {
    id: draftId,
    templateId: String(draftState.activeTemplateId),
    templateTitle: template?.title || existing?.templateTitle || 'Field PDF Form',
    jobName: extractDraftJobName(container, template) || existing?.jobName || '',
    savedBy: savedBy || existing?.savedBy || '',
    filledCount: filledCount + signedCount,
    totalCount: Math.max(totalCount + signedCount, filledCount + signedCount),
    hasSignature: signedCount > 0,
    values,
    canvases,
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

function restoreDraftIntoFiller(draft) {
  const container = getFillerContainerEl();
  if (!container || !draft) return;

  draftState.isRestoring = true;
  try {
    const controls = getDraftTrackableControls(container);
    const savedValues = draft.values || {};
    let recipientEmailEntry = null;

    controls.forEach((el, idx) => {
      const key = getDraftControlKey(el, idx);
      const entry = savedValues[key];
      if (!entry) return;

      if (el.id === 'fillerRecipientEmail') {
        recipientEmailEntry = { el, entry };
        return;
      }

      if (entry.kind === 'checked') {
        el.checked = Boolean(entry.checked);
      } else if (entry.kind === 'value') {
        el.value = entry.value ?? '';
      }

      if (el.tagName === 'SELECT' && el.id && el.id.startsWith('fill_')) {
        handleFillerJobSelectChange(el.id.slice(5), false);
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    if (recipientEmailEntry && recipientEmailEntry.entry.kind === 'value') {
      recipientEmailEntry.el.value = recipientEmailEntry.entry.value ?? '';
      recipientEmailEntry.el.dispatchEvent(new Event('input', { bubbles: true }));
    }

    // Restore drawn signature canvases directly through signaturePads so hasInk() becomes true
    const savedCanvases = draft.canvases || {};
    Object.entries(signaturePads).forEach(([fieldId, pad]) => {
      const dataUrl = savedCanvases[`id::sigCanvas_${fieldId}`];
      if (dataUrl && pad && typeof pad.loadDataUrl === 'function') {
        pad.loadDataUrl(dataUrl);
      }
    });
  } finally {
    draftState.isRestoring = false;
  }
}

function persistCurrentFormDraft(forceCreate = false, showToastMsg = false) {
  if (draftState.isRestoring || !draftState.activeTemplateId || !isFillerViewVisible()) return null;
  const draft = buildCurrentDraft(forceCreate);
  if (!draft) {
    if (showToastMsg) showSimpleToast('Fill in at least one field before saving a draft.', true);
    return null;
  }
  upsertDraftLocal(draft);
  updateFillerDraftBanner(draft);
  renderDraftsPanel();
  if (showToastMsg) {
    showSimpleToast('Draft saved to this device — resume anytime.', false);
  }
  return draft;
}

function scheduleFormDraftAutosave() {
  if (draftState.isRestoring || !draftState.activeTemplateId) return;
  if (draftState.autosaveTimer) clearTimeout(draftState.autosaveTimer);
  draftState.autosaveTimer = setTimeout(() => {
    draftState.autosaveTimer = null;
    persistCurrentFormDraft(false, false);
  }, 450);
}

function clearActiveDraftAfterSend() {
  if (draftState.autosaveTimer) {
    clearTimeout(draftState.autosaveTimer);
    draftState.autosaveTimer = null;
  }
  if (draftState.activeDraftId) {
    removeDraftByIdLocal(draftState.activeDraftId);
  }
  draftState.activeDraftId = null;
  draftState.activeTemplateId = null;
  renderDraftsPanel();
}

function ensureDraftsPanelEl() {
  const listView = document.getElementById('formsSubView_list') || document.getElementById('fieldFormsWorkspace');
  if (!listView) return null;

  let panel = document.getElementById('actFormDraftsPanel');
  if (panel) return panel;

  panel = document.createElement('div');
  panel.id = 'actFormDraftsPanel';
  panel.className = 'hidden mb-3';
  listView.insertBefore(panel, listView.firstChild);
  return panel;
}

function renderDraftsPanel() {
  const panel = ensureDraftsPanelEl();
  if (!panel) return;

  const shouldShow =
    draftState.currentSubView === 'list' &&
    !isFillerViewVisible() &&
    formDraftsCache.length > 0;

  panel.classList.toggle('hidden', !shouldShow);
  if (!shouldShow) return;

  const rowsHtml = formDraftsCache
    .map((draft) => {
      const stamp = formatDraftStamp(draft.updatedAt);
      const progress =
        draft.totalCount > 0 ? `${draft.filledCount}/${draft.totalCount} filled` : 'In progress';
      return `
        <div class="flex items-center gap-2 px-3 py-2.5 border-b border-slate-800 last:border-b-0 hover:bg-slate-800/60 transition">
          <button type="button" data-resume-draft="${escapeFormHtml(draft.id)}"
            class="min-w-0 flex-1 text-left">
            <div class="flex items-center gap-1.5 min-w-0">
              <span class="w-2 h-2 rounded-full bg-amber-400 shrink-0"></span>
              <span class="text-sm font-bold text-white truncate">${escapeFormHtml(draft.templateTitle)}</span>
            </div>
            <div class="text-[11px] text-slate-400 truncate mt-0.5">
              ${draft.jobName ? `<span class="text-emerald-300 font-semibold">${escapeFormHtml(draft.jobName)}</span> • ` : ''}
              <span>${escapeFormHtml(progress)}</span>${draft.hasSignature ? ' • Signed' : ' • Needs signature'}${stamp ? ` • ${escapeFormHtml(stamp)}` : ''}
            </div>
          </button>

          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" data-resume-draft="${escapeFormHtml(draft.id)}"
              class="h-8 px-3 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-extrabold">
              Resume
            </button>
            <button type="button" data-delete-draft="${escapeFormHtml(draft.id)}" title="Delete draft"
              class="w-8 h-8 rounded-lg bg-rose-500/15 hover:bg-rose-500/30 border border-rose-500/30 text-rose-300 text-xs font-bold flex items-center justify-center">
              ✕
            </button>
          </div>
        </div>
      `;
    })
    .join('');

  panel.innerHTML = `
    <div class="rounded-xl bg-slate-900 border border-amber-500/40 overflow-hidden">
      <div class="px-3 py-2 bg-amber-500/10 border-b border-slate-800 flex items-center justify-between gap-2">
        <span class="text-xs font-extrabold uppercase tracking-wider text-amber-300 truncate">
          In-Progress Drafts (${formDraftsCache.length})
        </span>
        <span class="text-[10px] font-semibold text-slate-400 shrink-0">Saved on this device</span>
      </div>
      <div>${rowsHtml}</div>
    </div>
  `;

  panel.querySelectorAll('[data-resume-draft]').forEach((btn) => {
    btn.onclick = () => resumeDraftById(btn.getAttribute('data-resume-draft'));
  });

  panel.querySelectorAll('[data-delete-draft]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-delete-draft');
      const target = getDraftById(id);
      if (!target) return;
      const label = target.jobName
        ? `${target.templateTitle} (${target.jobName})`
        : target.templateTitle;
      if (!confirm(`Delete saved draft "${label}" from this device? This cannot be undone.`)) return;
      removeDraftByIdLocal(id);
      if (draftState.activeDraftId === id) draftState.activeDraftId = null;
      renderDraftsPanel();
      showSimpleToast('Draft deleted from this device.', false);
    };
  });
}

function ensureFillerDraftBannerEl() {
  const filler = getFillerContainerEl();
  if (!filler) return null;

  let bar = document.getElementById('actFormDraftBanner');
  if (bar && filler.contains(bar)) return bar;
  if (bar) bar.remove();

  bar = document.createElement('div');
  bar.id = 'actFormDraftBanner';
  bar.className =
    'mb-3 px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 flex items-center justify-between gap-2';
  filler.insertBefore(bar, filler.firstChild);
  return bar;
}

function updateFillerDraftBanner(draft) {
  const bar = ensureFillerDraftBannerEl();
  if (!bar) return;

  const statusHtml = draft
    ? `<span class="w-2 h-2 rounded-full bg-emerald-400 shrink-0"></span>
       <span class="text-xs font-semibold text-slate-200 truncate">Saved on device • ${escapeFormHtml(formatDraftStamp(draft.updatedAt))}</span>`
    : `<span class="w-2 h-2 rounded-full bg-amber-400 shrink-0"></span>
       <span class="text-xs font-semibold text-slate-300 truncate">Autosaves on this device until sent</span>`;

  bar.innerHTML = `
    <div class="flex items-center gap-2 min-w-0 flex-1">${statusHtml}</div>
    <div class="flex items-center gap-1.5 shrink-0">
      <button id="actFormSaveDraftBtn" type="button"
        class="h-8 px-3 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-extrabold">
        Save Draft
      </button>
      ${
        draft
          ? `<button id="actFormDiscardDraftBtn" type="button" title="Delete this draft"
              class="w-8 h-8 rounded-lg bg-rose-500/15 hover:bg-rose-500/30 border border-rose-500/30 text-rose-300 text-xs font-bold flex items-center justify-center">
              ✕
            </button>`
          : ''
      }
    </div>
  `;

  document.getElementById('actFormSaveDraftBtn').onclick = () => {
    const saved = persistCurrentFormDraft(true, true);
    if (saved) showFormsSubView('list');
  };

  const discardBtn = document.getElementById('actFormDiscardDraftBtn');
  if (discardBtn && draft) {
    discardBtn.onclick = () => {
      if (!confirm(`Discard saved draft "${draft.templateTitle}" from this device?`)) return;
      removeDraftByIdLocal(draft.id);
      draftState.activeDraftId = null;
      draftState.activeTemplateId = null;
      showFormsSubView('list');
      showSimpleToast('Draft discarded.', false);
    };
  }
}

function bindFillerAutosaveListeners() {
  const filler = getFillerContainerEl();
  if (!filler || filler.dataset.actDraftBound === '1') return;
  filler.dataset.actDraftBound = '1';

  filler.addEventListener('input', (e) => {
    if (e.target.closest('#actFormDraftBanner')) return;
    scheduleFormDraftAutosave();
  });

  filler.addEventListener('change', (e) => {
    if (e.target.closest('#actFormDraftBanner')) return;
    scheduleFormDraftAutosave();
  });
}

function resumeDraftById(draftId) {
  const draft = getDraftById(draftId);
  if (!draft) {
    showSimpleToast('That draft could not be found.', true);
    renderDraftsPanel();
    return;
  }
  const tpl = formTemplates.find((t) => String(t.id) === String(draft.templateId));
  if (!tpl) {
    showSimpleToast('That form template is no longer available.', true);
    return;
  }
  draftState.pendingResumeDraftId = draft.id;
  if (typeof window.openFormFiller === 'function') {
    window.openFormFiller(draft.templateId);
  }
}

window.ACTFormDrafts = {
  list: () => [...formDraftsCache],
  resume: resumeDraftById,
  saveNow: () => persistCurrentFormDraft(true, true),
  clearActive: clearActiveDraftAfterSend,
  refresh: renderDraftsPanel
};

// =========================================================================
// SILENT BACKGROUND EMAIL CONFIG (SERVER-PROXIED VIA `email-proxy`)
// =========================================================================
async function loadEmailWebhookFromSupabase() {
  // Scrub any legacy cached webhook secret from localStorage so browsers never retain it
  try { localStorage.removeItem('fieldops_email_webhook_url'); } catch (e) {}
  emailWebhookLoaded = true;
  injectEmailWebhookAdminButton();
}

function injectEmailWebhookAdminButton() {
  const adminTabBtn = document.getElementById('btnFormsAdminTab');
  if (!adminTabBtn || !adminTabBtn.parentNode) return;

  let hookBtn = document.getElementById('btnFormsEmailWebhookConfig');
  if (!hookBtn) {
    hookBtn = document.createElement('button');
    hookBtn.id = 'btnFormsEmailWebhookConfig';
    hookBtn.setAttribute('onclick', 'openEmailWebhookConfigModal()');
    hookBtn.className = 'px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-700 text-emerald-300 border border-emerald-500/40 font-bold text-xs';
    adminTabBtn.parentNode.appendChild(hookBtn);
  }

  const isAdmin = (typeof getActiveUserEffectiveRole === 'function')
    ? getActiveUserEffectiveRole() === 'admin'
    : (typeof currentRole !== 'undefined' && currentRole === 'admin');

  hookBtn.classList.toggle('hidden', !isAdmin);
  hookBtn.textContent = '✉ Auto-Email (Proxy)';
}

window.openEmailWebhookConfigModal = async function() {
  const isAdmin = (typeof getActiveUserEffectiveRole === 'function')
    ? getActiveUserEffectiveRole() === 'admin'
    : (typeof currentRole !== 'undefined' && currentRole === 'admin');
  if (!isAdmin) return;

  // Only Admins fetch the legacy app_settings fallback URL when explicitly opening setup
  if (typeof supabaseClient !== 'undefined' && supabaseClient && isOnline) {
    try {
      const { data, error } = await supabaseClient
        .from('app_settings')
        .select('ocr_api_key')
        .eq('id', 'email_webhook_url')
        .maybeSingle();
      if (!error && data?.ocr_api_key) {
        actEmailWebhookUrl = data.ocr_api_key.trim();
      }
    } catch (e) {}
  }

  document.getElementById('modalTitle').textContent = 'Silent Background PDF Email Setup';
  document.getElementById('modalBody').innerHTML = `
    <div class="space-y-3.5 text-xs">
      <p class="text-slate-300 leading-relaxed">
        All completed Field Forms are emailed strictly through the authenticated <strong>email-proxy</strong> Supabase Edge Function. Configure <span class="font-mono text-emerald-400">EMAIL_WEBHOOK_URL</span> in Supabase Edge Function Secrets (recommended) or save a server fallback URL below.
      </p>
      <div>
        <label class="block font-bold text-slate-300 mb-1">Google Apps Script Web App URL (<span class="font-mono text-emerald-400">.../exec</span>)</label>
        <input type="url" id="inpEmailWebhookUrl" value="${(actEmailWebhookUrl || '').replace(/"/g, '&quot;')}" placeholder="https://script.google.com/macros/s/.../exec" class="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2.5 text-white font-mono text-[11px]" />
      </div>
      <div class="flex flex-wrap gap-2 pt-2">
        <button onclick="saveEmailWebhookUrl(false)" class="flex-1 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold shadow">
          💾 Save Server Fallback URL
        </button>
        <button onclick="saveEmailWebhookUrl(true)" id="btnTestEmailWebhook" class="px-4 py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold shadow">
          ✉ Test email-proxy
        </button>
        <button onclick="closeModal()" class="px-4 py-3 rounded-xl bg-slate-800 text-slate-300 font-bold border border-slate-700">
          Cancel
        </button>
      </div>
    </div>
  `;
  document.getElementById('appModal').classList.remove('hidden');
};

window.saveEmailWebhookUrl = async function(sendTest) {
  const val = (document.getElementById('inpEmailWebhookUrl')?.value || '').trim();
  actEmailWebhookUrl = val;
  try { localStorage.removeItem('fieldops_email_webhook_url'); } catch (e) {}

  let dbSaveFailed = false;
  if (typeof supabaseClient !== 'undefined' && supabaseClient && isOnline) {
    try {
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      const { data: rpcData, error: rpcErr } = await supabaseClient.rpc('act_upsert_app_setting', {
        p_session_token: token,
        p_id: 'email_webhook_url',
        p_ocr_api_key: val
      });
      if (rpcErr || (rpcData && rpcData.ok === false)) {
        dbSaveFailed = true;
      }
    } catch (e) {
      dbSaveFailed = true;
    }
  }

  injectEmailWebhookAdminButton();

  if (!sendTest) {
    closeModal();
    if (dbSaveFailed) {
      return showSimpleToast('Could not save Server Email Fallback to Supabase (Admin session required).', true);
    }
    return showSimpleToast(val ? 'Server Email Fallback Saved!' : 'Server Fallback Cleared', false);
  }

  const hasProxyAuth = Boolean(
    typeof supabaseClient !== 'undefined' &&
    supabaseClient &&
    typeof window.getActSessionToken === 'function' &&
    window.getActSessionToken()
  );
  if (!hasProxyAuth) {
    return showSimpleToast('Sign in as an Admin online to test the server email-proxy.', true);
  }

  const testBtn = document.getElementById('btnTestEmailWebhook');
  if (testBtn) {
    testBtn.disabled = true;
    testBtn.textContent = 'Sending Test...';
  }

  try {
    const delivered = await window.sendFormEmailViaProxyOrWebhook({
      recipientEmail: 'jake@advconcrete.com',
      subject: 'ACT App — Silent Background Email Test',
      body: 'Your ACT Silent Background Emailer is connected and working!',
      senderName: 'ACT Field Forms'
    });
    if (delivered) {
      closeModal();
      showSimpleToast('Test Email Sent Successfully!', false);
    } else {
      showSimpleToast('Email delivery not configured. Set EMAIL_WEBHOOK_URL or RESEND_API_KEY in Supabase Secrets.', true);
    }
  } catch (err) {
    showSimpleToast(`Email Error: ${err.message}`, true);
  } finally {
    if (testBtn) {
      testBtn.disabled = false;
      testBtn.textContent = '✉ Save & Send Test Email';
    }
  }
};

function uint8ToBase64(uint8) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < uint8.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, uint8.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// =========================================================================
// TEMPLATES & SUBMISSIONS DATA LOADING
// =========================================================================
async function loadFormTemplatesFromSupabase() {
  ensureDraftsLoaded();
  try {
    const cachedTpl = localStorage.getItem('fieldops_form_templates');
    if (cachedTpl) formTemplates = JSON.parse(cachedTpl);
    const cachedSub = localStorage.getItem('fieldops_form_submissions');
    if (cachedSub) formSubmissions = JSON.parse(cachedSub);
  } catch (e) {}

  if (!emailWebhookLoaded) {
    loadEmailWebhookFromSupabase();
  } else {
    injectEmailWebhookAdminButton();
  }

  if (supabaseClient && isOnline) {
    try {
      const fetchRows = typeof window.fetchAllSupabaseRows === 'function' ? window.fetchAllSupabaseRows : null;
      const [tplRes, subRes] = await Promise.all([
        fetchRows
          ? fetchRows('form_templates', { orders: [{ column: 'created_at', ascending: false }] })
          : supabaseClient.from('form_templates').select('*').order('created_at', { ascending: false }),
        supabaseClient
          .from('form_submissions')
          .select('*')
          .order('created_at', { ascending: false })
          .range(0, FORM_SUBMISSIONS_PAGE_SIZE - 1)
      ]);
      if (!tplRes.error && tplRes.data) {
        formTemplates = tplRes.data;
        try { localStorage.setItem('fieldops_form_templates', JSON.stringify(formTemplates)); } catch (e) {}
        warmOfflineTemplatePdfCache(formTemplates).catch(() => {});
      }
      if (!subRes.error && Array.isArray(subRes.data)) {
        formSubmissions = subRes.data;
        formSubmissionsHasMore = subRes.data.length === FORM_SUBMISSIONS_PAGE_SIZE;
      }
    } catch (err) {
      console.warn('Forms load warning:', err);
    }
  }
  if (typeof window.syncQueuedFormState === 'function') {
    await window.syncQueuedFormState();
  }
  try {
    localStorage.setItem('fieldops_form_submissions', JSON.stringify(formSubmissions.slice(0, FORM_SUBMISSIONS_PAGE_SIZE)));
  } catch (e) {}
  renderAvailableFormsList();
}

window.loadMoreFormSubmissions = async function loadMoreFormSubmissions() {
  if (formSubmissionsLoadingMore || !formSubmissionsHasMore) return;
  if (!supabaseClient || !isOnline) {
    return showSimpleToast('Connect to the internet to load older forms.', true);
  }
  formSubmissionsLoadingMore = true;
  renderAvailableFormsList();
  try {
    const queuedIds = window._actQueuedFormIds instanceof Set ? window._actQueuedFormIds : new Set();
    const syncedCount = formSubmissions.filter(s => s && !queuedIds.has(s.id)).length;
    const { data, error } = await supabaseClient
      .from('form_submissions')
      .select('*')
      .order('created_at', { ascending: false })
      .range(syncedCount, syncedCount + FORM_SUBMISSIONS_PAGE_SIZE - 1);
    if (error) throw error;
    const batch = Array.isArray(data) ? data : [];
    const seen = new Set(formSubmissions.map(s => String(s.id)));
    batch.forEach(row => {
      if (row && !seen.has(String(row.id))) {
        seen.add(String(row.id));
        formSubmissions.push(row);
      }
    });
    formSubmissionsHasMore = batch.length === FORM_SUBMISSIONS_PAGE_SIZE;
  } catch (err) {
    showSimpleToast(`Could not load older forms: ${err?.message || 'Network error'}`, true);
  } finally {
    formSubmissionsLoadingMore = false;
    renderAvailableFormsList();
    if (typeof renderPmPortalContent === 'function' && !document.getElementById('viewPmPortal')?.classList.contains('hidden')) {
      try { renderPmPortalContent(); } catch {}
    }
  }
};

function renderAvailableFormsList() {
  injectEmailWebhookAdminButton();
  renderDraftsPanel();
  const listEl = document.getElementById('availableFormsList');
  const subEl = document.getElementById('completedFormsList');
  if (!listEl || !subEl) return;

  const safeJsArg = (v) => (typeof escCoreJsArg === 'function' ? escCoreJsArg(v) : escapeFormHtml(v));

  listEl.innerHTML = formTemplates.map(t => {
    const fieldCount = Array.isArray(t.fields) ? t.fields.length : 0;
    const tidJs = safeJsArg(t.id);
    return `
      <div class="p-3 rounded-xl bg-slate-900 border border-slate-700 flex items-center justify-between gap-2">
        <div class="min-w-0">
          <div class="text-xs font-bold text-white truncate">${escapeFormHtml(t.title)}</div>
          <div class="text-[11px] text-slate-400">${fieldCount} input field(s) ${(() => { const r = parseTemplateEmailRouting(t.default_email); if (r.mode === 'pm') return `• Sends to Assigned PM${r.email ? ` (fallback: ${escapeFormHtml(r.email)})` : ''}`; return r.email ? `• Sends to ${escapeFormHtml(r.email)}` : ''; })()}</div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button onclick="openFormFiller('${tidJs}')" class="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow">
            Fill & Sign
          </button>
          ${currentRole === 'admin' ? `
            <button onclick="openEditFormTemplate('${tidJs}')" title="Edit Pin Locations" class="px-2.5 py-2 rounded-xl bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 border border-indigo-500/40 font-bold text-xs">
              Edit
            </button>
            <button onclick="promptDeleteFormItem('template', '${tidJs}')" title="Delete Template" class="px-2.5 py-2 rounded-xl bg-red-950/60 hover:bg-red-900 text-red-300 border border-red-500/30 font-bold text-xs">
              ✕
            </button>
          ` : ''}
        </div>
      </div>
    `;
  }).join('') || `<p class="text-xs text-slate-500 py-3">No PDF form templates uploaded yet. ${currentRole === 'admin' ? 'Click "+ Upload / Map PDF Template" above to add one.' : ''}</p>`;

  const queuedIds = window._actQueuedFormIds instanceof Set ? window._actQueuedFormIds : new Set();
  const sortedSubs = [...formSubmissions].sort((a, b) => {
    const ta = a && a.created_at ? new Date(a.created_at).getTime() : 0;
    const tb = b && b.created_at ? new Date(b.created_at).getTime() : 0;
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });

  const recentIds = window._actRecentFormPdfIds instanceof Set ? window._actRecentFormPdfIds : new Set();
  const rowsHtml = sortedSubs.map(s => {
    const dateStr = s.created_at ? new Date(s.created_at).toLocaleDateString() : '';
    const isQueued = queuedIds.has(s.id);
    const hasLocalPdf = isQueued || recentIds.has(s.id);
    const sidJs = safeJsArg(s.id);
    const titleJs = safeJsArg(s.template_title || 'Completed Form');
    const urlJs = safeJsArg(s.filled_pdf_url || '');
    const statusBadge = isQueued
      ? `<span class="inline-flex items-center px-1.5 py-0.5 rounded-md bg-amber-500/20 text-amber-300 border border-amber-500/40 font-bold text-[10px] uppercase tracking-wide shrink-0">Queued</span>`
      : `<span class="inline-flex items-center px-1.5 py-0.5 rounded-md bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-bold text-[10px] uppercase tracking-wide shrink-0">Sent</span>`;
    return `
      <div class="p-3 rounded-xl bg-slate-900 border ${isQueued ? 'border-amber-500/40' : 'border-slate-800'} flex items-center justify-between gap-2 text-xs">
        <div class="min-w-0">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="font-bold text-white truncate">${escapeFormHtml(s.template_title || 'Completed Form')}</span>
            ${statusBadge}
          </div>
          <div class="text-[11px] text-slate-400 truncate">${escapeFormHtml(s.submitted_by || 'Crew')} • ${dateStr} ${s.job_name ? `• ${escapeFormHtml(s.job_name)}` : ''}</div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          ${isQueued && typeof isOnline !== 'undefined' && isOnline ? `<button type="button" onclick="window.flushOfflineFormQueue && window.flushOfflineFormQueue(true, { manualRetry: true })" class="px-2 py-1.5 rounded-lg bg-amber-600/30 hover:bg-amber-600/50 text-amber-200 border border-amber-500/40 font-bold text-[11px]">Retry</button>` : ''}
          ${(s.filled_pdf_url || hasLocalPdf) ? `<button type="button" onclick="openPrivateFormPdf(event, '${urlJs}', { submissionId: '${sidJs}', title: '${titleJs}' })" class="px-2.5 py-1.5 rounded-lg bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 border border-indigo-500/40 font-bold text-[11px]">View PDF</button>` : ''}
          <button onclick="promptDeleteFormItem('submission', '${sidJs}')" title="Delete Completed Form" class="px-2.5 py-1.5 rounded-lg bg-red-950/60 hover:bg-red-900 text-red-300 border border-red-500/30 font-bold text-[11px]">
            ✕
          </button>
        </div>
      </div>
    `;
  }).join('');

  const loadMoreHtml = formSubmissionsHasMore
    ? `<button type="button" onclick="window.loadMoreFormSubmissions && window.loadMoreFormSubmissions()" ${formSubmissionsLoadingMore ? 'disabled' : ''} class="w-full py-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 font-bold text-xs transition">${formSubmissionsLoadingMore ? 'Loading Older Forms...' : 'Load Older Forms'}</button>`
    : '';

  subEl.innerHTML = rowsHtml
    ? `${rowsHtml}${loadMoreHtml}`
    : `<p class="text-xs text-slate-500 py-3">No completed forms submitted yet.</p>`;
}

function promptDeleteFormItem(mode, id) {
  const isTemplate = mode === 'template';
  const item = isTemplate
    ? formTemplates.find(t => t.id === id)
    : formSubmissions.find(s => s.id === id);
  if (!item) return;

  const safeJsArg = (v) => (typeof escCoreJsArg === 'function' ? escCoreJsArg(v) : escapeFormHtml(v));
  const label = isTemplate ? item.title : `${item.template_title || 'Form'} (${item.submitted_by || 'Crew'})`;
  document.getElementById('modalTitle').textContent = isTemplate ? 'Confirm Delete PDF Template' : 'Confirm Delete Completed Form';
  document.getElementById('modalBody').innerHTML = `
    <div class="space-y-4">
      <div class="p-3.5 rounded-xl bg-red-950/80 border border-red-500/60 text-red-100 space-y-1.5">
        <p class="text-xs font-bold">Are you sure you want to permanently delete "${escapeFormHtml(label)}"?</p>
        <p class="text-[11px] text-red-200/90">
          ${isTemplate
            ? 'This will remove the mapped PDF template and delete its file from Supabase cloud storage.'
            : 'This will remove this completed form record and delete its generated PDF file from Supabase cloud storage to free up space.'}
        </p>
      </div>
      <div class="flex gap-2.5">
        <button onclick="executeDeleteFormItem('${safeJsArg(mode)}', '${safeJsArg(id)}')" class="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-xs shadow">
          Yes, Delete Permanently
        </button>
        <button onclick="closeModal()" class="flex-1 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-xs border border-slate-700">
          Cancel
        </button>
      </div>
    </div>
  `;
  document.getElementById('appModal').classList.remove('hidden');
}

async function executeDeleteFormItem(mode, id) {
  if (mode === 'template') {
    if (!supabaseClient || !isOnline) {
      closeModal();
      return showSimpleToast('Connect to the internet to delete a PDF template.', true);
    }
    const target = formTemplates.find(t => t.id === id);
    let rpcFailed = false;
    try {
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      const { data: rpcData, error: rpcErr } = await supabaseClient.rpc('act_delete_form_template', { p_session_token: token, p_id: id });
      if (rpcErr || (rpcData && rpcData.ok === false)) {
        rpcFailed = true;
      }
    } catch (e) {
      rpcFailed = true;
    }
    if (!rpcFailed) {
      try {
        const storagePath = target ? extractFormsStoragePath(target.pdf_url) : `templates/${id}.pdf`;
        if (storagePath) await supabaseClient.storage.from('forms').remove([storagePath]);
      } catch (e) {}
    }
    if (rpcFailed) {
      closeModal();
      return showSimpleToast('Could not delete template in Supabase (Admin permission required).', true);
    }
    formTemplates = formTemplates.filter(t => t.id !== id);
    try { localStorage.setItem('fieldops_form_templates', JSON.stringify(formTemplates)); } catch (e) {}
    idbDeleteCachedTemplatePdf(id).catch(() => {});
    closeModal();
    renderAvailableFormsList();
    showSimpleToast('Template Deleted from App & Supabase', true);
  } else {
    const target = formSubmissions.find(s => s.id === id);
    const isQueuedOnly = Boolean(
      window._actQueuedFormIds instanceof Set &&
      window._actQueuedFormIds.has(id) &&
      (!target || !target.filled_pdf_url)
    );
    if (!isQueuedOnly && (!supabaseClient || !isOnline)) {
      closeModal();
      return showSimpleToast('Connect to the internet to delete a synced completed form.', true);
    }
    let rpcFailed = false;
    if (!isQueuedOnly && supabaseClient && isOnline) {
      try {
        const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
        const { data: rpcData, error: rpcErr } = await supabaseClient.rpc('act_delete_form_submission', { p_session_token: token, p_id: id });
        if (rpcErr || (rpcData && rpcData.ok === false)) {
          rpcFailed = true;
        }
      } catch (e) {
        rpcFailed = true;
      }
      if (!rpcFailed) {
        try {
          const storagePath = target ? extractFormsStoragePath(target.filled_pdf_url) : null;
          if (storagePath) await supabaseClient.storage.from('forms').remove([storagePath]);
        } catch (e) {}
      }
    }
    if (rpcFailed) {
      closeModal();
      return showSimpleToast('Could not delete completed form in Supabase (permission denied or offline).', true);
    }
    if (window._actCanceledFormQueueIds instanceof Set) {
      window._actCanceledFormQueueIds.add(String(id));
    }
    formSubmissions = formSubmissions.filter(s => s.id !== id);
    if (typeof window.removeQueuedFormSubmission === 'function') {
      await window.removeQueuedFormSubmission(id);
    }
    if (typeof window.deleteRecentFormPdf === 'function') {
      window.deleteRecentFormPdf(id).catch(() => {});
    }
    try { localStorage.setItem('fieldops_form_submissions', JSON.stringify(formSubmissions.slice(0, FORM_SUBMISSIONS_PAGE_SIZE))); } catch (e) {}
    closeModal();
    renderAvailableFormsList();
    showSimpleToast(isQueuedOnly ? 'Queued Form Removed' : 'Completed Form Deleted from Supabase', true);
  }
}

// =========================================================================
// MULTI-LINE METRICS & PDF WORD-WRAPPING ENGINE
// =========================================================================
function getTextareaMetrics(f) {
  const x = Math.min(Math.max(5, Number(f.x) || 100), 960);
  const maxAvailW = Math.max(80, 980 - x);
  const defaultW = Math.min(maxAvailW, Math.max(200, 885 - x));
  const w = Math.min(maxAvailW, Math.max(80, Number(f.w) > 0 ? Number(f.w) : defaultW));
  const lineGap = Math.min(120, Math.max(12, Number(f.lineGap) > 0 ? Number(f.lineGap) : 28));
  const fontSize = Math.min(16, Math.max(7, Number(f.fontSize) > 0 ? Number(f.fontSize) : 9.5));
  const maxLines = Math.min(30, Math.max(0, Math.round(Number(f.maxLines) || 0)));
  return { w, lineGap, fontSize, maxLines };
}

function sanitizeForPdfWinAnsi(raw) {
  let s = String(raw || '');
  try {
    if (typeof s.normalize === 'function') s = s.normalize('NFC');
  } catch {}
  return s
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u2022/g, '-')
    .replace(/\u00BC/g, '1/4')
    .replace(/\u00BD/g, '1/2')
    .replace(/\u00BE/g, '3/4')
    .replace(/\u215B/g, '1/8')
    .replace(/\u215C/g, '3/8')
    .replace(/\u215D/g, '5/8')
    .replace(/\u215E/g, '7/8')
    .replace(/\u00D7/g, 'x')
    .replace(/\u00B0/g, ' deg')
    .replace(/\u00A0/g, ' ')
    .replace(/\t/g, '  ')
    .replace(/[^\x0A\x20-\x7E\xA0-\xFF]/g, '');
}

function wrapPdfTextLines(rawText, font, fontSize, maxWidth) {
  const clean = sanitizeForPdfWinAnsi(rawText).trim();
  if (!clean) return [];
  const safeMaxW = Math.max(30, Number(maxWidth) || 200);
  const paragraphs = clean.split('\n');
  const lines = [];

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      lines.push('');
      continue;
    }

    const words = trimmed.split(/\s+/);
    let currentLine = '';

    for (const word of words) {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, fontSize) <= safeMaxW) {
        currentLine = candidate;
        continue;
      }

      if (currentLine) {
        lines.push(currentLine);
        currentLine = '';
      }

      if (font.widthOfTextAtSize(word, fontSize) <= safeMaxW) {
        currentLine = word;
      } else {
        let chunk = '';
        for (const ch of word) {
          if (font.widthOfTextAtSize(chunk + ch, fontSize) <= safeMaxW) {
            chunk += ch;
          } else {
            if (chunk) lines.push(chunk);
            chunk = ch;
          }
        }
        currentLine = chunk;
      }
    }

    if (currentLine) lines.push(currentLine);
  }

  return lines;
}

function autoFitWrappedLines(rawText, font, baseFontSize, maxWidth, maxLines) {
  let size = baseFontSize;
  let lines = wrapPdfTextLines(rawText, font, size, maxWidth);

  if (maxLines > 0 && lines.length > maxLines) {
    while (size > 7.0 && lines.length > maxLines) {
      size = +(size - 0.5).toFixed(1);
      lines = wrapPdfTextLines(rawText, font, size, maxWidth);
    }
  }
  return { lines, fontSize: size };
}

// =========================================================================
// ADMIN TEMPLATE BUILDER: ZOOM, DRAG PINS, MULTI-LINE GUIDES & AI AUTO-SCAN
// =========================================================================
function resetTemplateBuilder() {
  editingTemplateId = null;
  if (builderPdfDoc) {
    try { builderPdfDoc.destroy?.(); } catch {}
  }
  builderPdfDoc = null;
  builderPdfBytes = null;
  builderPdfExistingUrl = null;
  builderCurrentPage = 1;
  builderTotalPages = 1;
  builderFields = [];
  builderZoom = 1.0;
  document.getElementById('adminPdfTemplateFile').value = '';
  document.getElementById('adminTemplateTitle').value = '';
  const modeEl = document.getElementById('adminTemplateEmailMode');
  if (modeEl) modeEl.value = 'fixed';
  document.getElementById('adminTemplateEmail').value = '';
  updateAdminTemplateEmailModeUi();
  const saveBtn = document.getElementById('btnSaveFormTemplate');
  if (saveBtn) saveBtn.textContent = '💾 Save & Publish PDF Template';
  const canvas = document.getElementById('pdfBuilderCanvas');
  if (canvas) {
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    canvas.width = 0;
    canvas.height = 0;
  }
  applyBuilderZoomStyle();
  renderBuilderPinsAndList();
}

async function openEditFormTemplate(templateId) {
  const tpl = formTemplates.find(t => t.id === templateId);
  if (!tpl) return;

  editingTemplateId = tpl.id;
  builderPdfExistingUrl = tpl.pdf_url;
  builderFields = JSON.parse(JSON.stringify(tpl.fields || []));
  builderZoom = 1.0;

  document.getElementById('adminTemplateTitle').value = tpl.title || '';
  const parsedRouting = parseTemplateEmailRouting(tpl.default_email);
  const editModeEl = document.getElementById('adminTemplateEmailMode');
  if (editModeEl) editModeEl.value = parsedRouting.mode;
  document.getElementById('adminTemplateEmail').value = parsedRouting.email || '';
  updateAdminTemplateEmailModeUi();
  const saveBtn = document.getElementById('btnSaveFormTemplate');
  if (saveBtn) saveBtn.textContent = '💾 Save Updated Pin Locations';

  showFormsSubView('admin_builder');
  showSimpleToast('Loading PDF for Pin Editing...', false);

  try {
    builderPdfBytes = await fetchAndCacheTemplatePdfBytes(tpl, { allowStaleOffline: true });
    if (window.pdfjsLib) {
      if (builderPdfDoc) {
        try { await builderPdfDoc.destroy?.(); } catch {}
      }
      builderPdfDoc = await window.pdfjsLib.getDocument({ data: builderPdfBytes.slice(0), isEvalSupported: false }).promise;
      builderTotalPages = builderPdfDoc.numPages;
      builderCurrentPage = 1;
      await renderBuilderPdfPage(1);
    }
  } catch (err) {
    showSimpleToast(`Failed to load PDF: ${err.message}`, true);
  }
}

async function handleAdminTemplatePdfUpload(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  const rawBytes = await file.arrayBuffer();

  // Reject encrypted or password-protected PDFs before mapping/publishing
  if (window.PDFLib && window.PDFLib.PDFDocument) {
    try {
      const checkDoc = await window.PDFLib.PDFDocument.load(rawBytes.slice(0));
      if (checkDoc && checkDoc.isEncrypted) {
        throw new Error('PDF is encrypted');
      }
    } catch (encErr) {
      const msg = String(encErr?.message || '');
      if (/encrypt|password/i.test(msg)) {
        event.target.value = '';
        showSimpleToast(
          'This PDF is password-protected or encrypted. Export an unlocked PDF copy before uploading as a template.',
          true
        );
        return;
      }
      event.target.value = '';
      showSimpleToast(`Invalid or unreadable PDF file: ${msg || 'Could not parse PDF'}`, true);
      return;
    }
  }

  editingTemplateId = null;
  const saveBtn = document.getElementById('btnSaveFormTemplate');
  if (saveBtn) saveBtn.textContent = '💾 Save & Publish PDF Template';

  const titleInp = document.getElementById('adminTemplateTitle');
  if (titleInp && !titleInp.value) {
    titleInp.value = file.name.replace(/\.pdf$/i, '');
  }

  builderPdfBytes = rawBytes;
  builderPdfExistingUrl = null;

  if (window.pdfjsLib) {
    if (builderPdfDoc) {
      try { await builderPdfDoc.destroy?.(); } catch {}
    }
    builderPdfDoc = await window.pdfjsLib.getDocument({ data: builderPdfBytes.slice(0), isEvalSupported: false }).promise;
    builderTotalPages = builderPdfDoc.numPages;
    builderCurrentPage = 1;
    builderFields = [];
    builderZoom = 1.0;
    await renderBuilderPdfPage(1);
  }
}

let builderRenderTask = null;
let builderRenderSerial = 0;
const MAX_BUILDER_CANVAS_PIXELS = 12000000;

async function renderBuilderPdfPage(pageNum) {
  if (!builderPdfDoc) return;
  const serial = ++builderRenderSerial;
  builderCurrentPage = pageNum;
  document.getElementById('builderPageIndicator').textContent = `P. ${pageNum}/${builderTotalPages}`;

  if (builderRenderTask) {
    try { builderRenderTask.cancel(); } catch {}
    builderRenderTask = null;
  }

  let page = null;
  try {
    page = await builderPdfDoc.getPage(pageNum);
    if (serial !== builderRenderSerial) return;
    const baseVp = page.getViewport({ scale: 1.0 });
    const rawArea = Math.max(1, baseVp.width * baseVp.height);
    const safeScale = Math.min(1.8, Math.sqrt(MAX_BUILDER_CANVAS_PIXELS / rawArea));
    const viewport = page.getViewport({ scale: safeScale });
    const canvas = document.getElementById('pdfBuilderCanvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const task = page.render({ canvasContext: canvas.getContext('2d'), viewport });
    builderRenderTask = task;
    await task.promise;
    if (builderRenderTask === task) builderRenderTask = null;
    if (serial !== builderRenderSerial) return;
    applyBuilderZoomStyle();
    renderBuilderPinsAndList();
  } catch (err) {
    if (err && err.name === 'RenderingCancelledException') return;
    throw err;
  } finally {
    try { page?.cleanup?.(); } catch {}
  }
}

function adjustBuilderZoom(delta) {
  builderZoom = Math.min(Math.max(0.5, +(builderZoom + delta).toFixed(2)), 3.0);
  applyBuilderZoomStyle();
}

function resetBuilderZoom() {
  builderZoom = 1.0;
  applyBuilderZoomStyle();
}

function applyBuilderZoomStyle() {
  const canvas = document.getElementById('pdfBuilderCanvas');
  const ind = document.getElementById('builderZoomIndicator');
  if (ind) ind.textContent = `${Math.round(builderZoom * 100)}%`;
  if (!canvas || !canvas.width) return;
  const displayWidth = Math.round(680 * builderZoom);
  canvas.style.width = `${displayWidth}px`;
  canvas.style.height = 'auto';
}

function changeBuilderPdfPage(delta) {
  if (!builderPdfDoc) return;
  const next = builderCurrentPage + delta;
  if (next >= 1 && next <= builderTotalPages) {
    renderBuilderPdfPage(next);
  }
}

function handlePdfCanvasTap(event) {
  if (justFinishedPinDrag) {
    justFinishedPinDrag = false;
    return;
  }
  if (!builderPdfDoc) return showSimpleToast('Upload a Blank PDF First', true);
  const canvas = document.getElementById('pdfBuilderCanvas');
  const rect = canvas.getBoundingClientRect();
  const normX = Math.round(((event.clientX - rect.left) / rect.width) * 1000);
  const normY = Math.round(((event.clientY - rect.top) / rect.height) * 1000);

  builderFields.push({
    id: 'fld_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
    page: builderCurrentPage,
    label: `Field ${builderFields.length + 1}`,
    type: 'text',
    required: true,
    x: Math.min(Math.max(5, normX), 960),
    y: Math.min(Math.max(10, normY), 990)
  });
  renderBuilderPinsAndList();
}

function startPinDrag(event, fieldId) {
  event.stopPropagation();
  if (event.cancelable) event.preventDefault();
  draggingFieldId = fieldId;

  const canvas = document.getElementById('pdfBuilderCanvas');
  if (!canvas) return;

  const moveHandler = moveEvt => {
    if (!draggingFieldId) return;
    if (moveEvt.cancelable) moveEvt.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const clientX = moveEvt.touches ? moveEvt.touches[0].clientX : moveEvt.clientX;
    const clientY = moveEvt.touches ? moveEvt.touches[0].clientY : moveEvt.clientY;

    const normX = Math.min(Math.max(5, Math.round(((clientX - rect.left) / rect.width) * 1000)), 975);
    const normY = Math.min(Math.max(10, Math.round(((clientY - rect.top) / rect.height) * 1000)), 990);

    const target = builderFields.find(f => f.id === draggingFieldId);
    if (target) {
      target.x = normX;
      target.y = normY;
      renderBuilderPinsOnly();
      const xInp = document.getElementById(`fldX_${target.id}`);
      const yInp = document.getElementById(`fldY_${target.id}`);
      if (xInp) xInp.value = normX;
      if (yInp) yInp.value = normY;
    }
  };

  const upHandler = () => {
    draggingFieldId = null;
    justFinishedPinDrag = true;
    setTimeout(() => { justFinishedPinDrag = false; }, 120);
    window.removeEventListener('mousemove', moveHandler);
    window.removeEventListener('mouseup', upHandler);
    window.removeEventListener('touchmove', moveHandler);
    window.removeEventListener('touchend', upHandler);
  };

  window.addEventListener('mousemove', moveHandler, { passive: false });
  window.addEventListener('mouseup', upHandler);
  window.addEventListener('touchmove', moveHandler, { passive: false });
  window.addEventListener('touchend', upHandler);
}

async function aiAutoDetectPdfFormFields() {
  if (!builderPdfDoc) return showSimpleToast('Upload a Blank PDF First', true);
  const btn = document.getElementById('btnAiScanFormFields');
  btn.disabled = true;
  btn.textContent = 'Scanning Blank Spaces with Gemini AI...';

  const canvas = document.getElementById('pdfBuilderCanvas');
  const base64Img = scaleCanvasMax(canvas, 1600).toDataURL('image/jpeg', 0.88).split(',')[1];

  const prompt = `You are a precision PDF form coordinate mapper. Examine this form page and detect every writable blank line, cell, multi-line ruled section, or signature line.
CRITICAL PLACEMENT RULES SO TEXT NEVER OVERLAPS PRINTED LABELS:
1. NEVER place "x" on top of printed label words (such as "JOB NAME", "CITY", "STATE", "Labor hrs:", "Date:").
2. For "Label: _________" lines, place "x" in the BLANK WHITE SPACE strictly to the RIGHT of the label/colon (at least 15 to 25 units after the colon), and place "y" directly on the horizontal line baseline.
3. For multi-line ruled sections ("textarea", e.g., "Describe the incident in detail" followed by multiple blank horizontal lines), place "x" at the LEFT start of the FIRST ruled line, "y" directly ON the FIRST ruled line baseline, "w" as the horizontal width of the ruled line (0-1000), "lineGap" as the vertical spacing between consecutive ruled lines (0-1000, typically 24-35), and "maxLines" as the count of ruled lines.
4. For boxed cells where a small caption sits at the bottom-left, place "y" in the open white space above that small caption.
Scale "x" and "w" (0=left edge, 1000=right edge) and "y" and "lineGap" (0=top edge, 1000=bottom edge).
Choose "type" from: ["text", "date", "job", "employee", "checkbox", "signature", "textarea"].
Return ONLY valid JSON:
{
  "fields": [
    { "label": "Job Name", "type": "job", "x": 185, "y": 388, "required": true },
    { "label": "Incident Description", "type": "textarea", "x": 118, "y": 585, "w": 765, "lineGap": 29, "maxLines": 7, "required": true }
  ]
}`;

  const res = await callGeminiWithFallback({
    contents: [{
      role: 'user',
      parts: [
        { text: prompt },
        { inlineData: { mimeType: 'image/jpeg', data: base64Img } }
      ]
    }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json' }
  });

  btn.disabled = false;
  btn.textContent = '✨ AI Auto-Detect Inputs on This Page';

  if (!res.ok) return showSimpleToast(`AI Scan Error: ${res.errorReason}`, true);

  try {
    const rawText = (res.data?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought && p.text).map(p => p.text).join('\n');
    const cleaned = rawText.replace(/```json|```/gi, '').trim();
    const parsed = JSON.parse(cleaned.match(/\{[\s\S]*\}/)?.[0] || cleaned);
    if (Array.isArray(parsed.fields) && parsed.fields.length) {
      builderFields = builderFields.filter(f => f.page !== builderCurrentPage);
      parsed.fields.forEach((f, idx) => {
        const type = ['text', 'date', 'job', 'employee', 'checkbox', 'signature', 'textarea'].includes(f.type) ? f.type : 'text';
        const fieldObj = {
          id: 'fld_' + Date.now() + '_' + idx,
          page: builderCurrentPage,
          label: f.label || `Field ${idx + 1}`,
          type,
          required: f.required !== false,
          x: Math.min(Math.max(10, Math.round(Number(f.x) || 150)), 960),
          y: Math.min(Math.max(10, Math.round(Number(f.y) || 150)), 985)
        };
        if (type === 'textarea') {
          if (Number(f.w) > 0) fieldObj.w = Math.min(950, Math.max(100, Math.round(Number(f.w))));
          if (Number(f.lineGap) > 0) fieldObj.lineGap = Math.min(100, Math.max(12, Math.round(Number(f.lineGap))));
          if (Number(f.maxLines) > 0) fieldObj.maxLines = Math.min(30, Math.max(2, Math.round(Number(f.maxLines))));
        }
        builderFields.push(fieldObj);
      });
      renderBuilderPinsAndList();
      showSimpleToast(`Mapped ${parsed.fields.length} Fields — Drag any pin to fine-tune!`, false);
    } else {
      showSimpleToast('No fields detected — tap on the PDF to add manually', true);
    }
  } catch (e) {
    showSimpleToast('Could not parse AI fields — tap PDF to add manually', true);
  }
}

function renderBuilderPinsOnly() {
  const overlay = document.getElementById('pdfOverlayPinsContainer');
  if (!overlay) return;
  const pageFields = builderFields.filter(f => f.page === builderCurrentPage);
  const fontPx = Math.max(9, Math.round(10.5 * (builderZoom || 1)));
  const escJs = (v) => (typeof escCoreJsArg === 'function' ? escCoreJsArg(v) : escapeFormHtml(v));

  overlay.innerHTML = pageFields.map(f => {
    const globalIdx = builderFields.indexOf(f) + 1;
    const safeLabel = escapeFormHtml(f.label || `Field ${globalIdx}`);
    const safeFid = escJs(f.id);

    if (f.type === 'signature') {
      return `
        <div
          onmousedown="startPinDrag(event, '${safeFid}')"
          ontouchstart="startPinDrag(event, '${safeFid}')"
          style="position:absolute; left:${f.x / 10}%; top:${f.y / 10}%; width:18%; height:4.2%; transform:translateY(-70%); font-size:${fontPx}px;"
          title="Drag to move #${globalIdx} ${safeLabel}"
          class="pointer-events-auto cursor-move select-none flex items-center justify-center rounded border-2 border-dashed border-indigo-500 bg-indigo-500/15 hover:bg-indigo-500/30 text-indigo-950 font-bold shadow-sm overflow-hidden whitespace-nowrap px-1"
        >
          <span class="px-1 py-0.2 rounded bg-indigo-600 text-white text-[9px] mr-1 shrink-0">#${globalIdx}</span>
          <span class="truncate italic">✍ ${safeLabel}</span>
        </div>`;
    }

    if (f.type === 'checkbox') {
      return `
        <div
          onmousedown="startPinDrag(event, '${safeFid}')"
          ontouchstart="startPinDrag(event, '${safeFid}')"
          style="position:absolute; left:${f.x / 10}%; top:${f.y / 10}%; transform:translateY(-85%); font-size:${fontPx}px;"
          title="Drag to move #${globalIdx} ${safeLabel}"
          class="pointer-events-auto cursor-move select-none inline-flex items-center gap-1 px-1 py-0.5 rounded border-2 border-emerald-600 bg-emerald-500/20 hover:bg-emerald-500/35 text-slate-900 font-extrabold shadow-sm whitespace-nowrap"
        >
          <span>✓</span>
          <span class="px-1 rounded bg-emerald-700 text-white text-[9px]">#${globalIdx}</span>
        </div>`;
    }

    if (f.type === 'textarea') {
      const m = getTextareaMetrics(f);
      const previewLines = m.maxLines > 0 ? Math.min(m.maxLines, 14) : 5;
      const totalSpanY = Math.max(1, (previewLines - 1) * m.lineGap);
      const guideLinesHtml = Array.from({ length: previewLines }, (_, i) => {
        const pctTop = previewLines > 1 ? (i / (previewLines - 1)) * 100 : 0;
        const borderCls = i === 0
          ? 'border-b-2 border-emerald-600'
          : 'border-b border-dashed border-emerald-600/80';
        return `<div style="position:absolute; left:0; right:0; top:${pctTop}%; height:0;" class="${borderCls}">
          <span style="position:absolute; right:2px; bottom:1px; font-size:8px;" class="font-mono font-bold text-emerald-800/90 bg-white/70 px-0.5 rounded">L${i + 1}</span>
        </div>`;
      }).join('');

      return `
        <div
          onmousedown="startPinDrag(event, '${safeFid}')"
          ontouchstart="startPinDrag(event, '${safeFid}')"
          style="position:absolute; left:${f.x / 10}%; top:${f.y / 10}%; width:${m.w / 10}%; height:${totalSpanY / 10}%; font-size:${fontPx}px;"
          title="Drag so L1 sits on the first printed line, then adjust Width & Line Spacing below"
          class="pointer-events-auto cursor-move select-none border-x border-dashed border-emerald-600/70 bg-emerald-400/10 hover:bg-emerald-400/20"
        >
          <div style="position:absolute; left:-1px; bottom:100%;" class="inline-flex items-baseline gap-1 px-1.5 py-0.5 rounded-t bg-emerald-700 text-white font-bold whitespace-nowrap shadow-sm">
            <span class="font-mono text-[9px]">#${globalIdx}</span>
            <span class="text-[10px]">${safeLabel}</span>
          </div>
          ${guideLinesHtml}
        </div>`;
    }

    return `
      <div
        onmousedown="startPinDrag(event, '${safeFid}')"
        ontouchstart="startPinDrag(event, '${safeFid}')"
        style="position:absolute; left:${f.x / 10}%; top:${f.y / 10}%; transform:translateY(-100%); font-size:${fontPx}px; line-height:1.15;"
        title="Drag to move #${globalIdx} ${safeLabel} (Bottom-left corner = exact text start)"
        class="pointer-events-auto cursor-move select-none inline-flex items-baseline gap-1 px-1 pt-0.5 pb-0 rounded-t border-b-2 border-l-2 border-emerald-600 bg-emerald-400/20 hover:bg-emerald-400/35 text-slate-900 font-bold whitespace-nowrap"
      >
        <span class="px-1 rounded bg-emerald-700 text-white text-[9px] font-mono leading-tight shrink-0">#${globalIdx}</span>
        <span class="tracking-tight">${safeLabel}</span>
      </div>`;
  }).join('');
}

function nudgeBuilderField(id, key, delta, min, max) {
  const target = builderFields.find(f => f.id === id);
  if (!target) return;
  const m = getTextareaMetrics(target);
  const current = target[key] !== undefined && target[key] !== null ? Number(target[key]) : (m[key] ?? 0);
  const next = +(Math.min(max, Math.max(min, current + delta))).toFixed(1);
  target[key] = next;
  const inp = document.getElementById(`fld_${key}_${id}`);
  if (inp) inp.value = next;
  renderBuilderPinsOnly();
}

function renderBuilderPinsAndList() {
  const listEl = document.getElementById('adminMappedFieldsList');
  const badgeEl = document.getElementById('builderFieldCountBadge');
  if (!listEl) return;

  if (badgeEl) badgeEl.textContent = `${builderFields.length} field(s)`;
  renderBuilderPinsOnly();

  const safeJsArg = (v) => (typeof escCoreJsArg === 'function' ? escCoreJsArg(v) : escapeFormHtml(v));
  listEl.innerHTML = builderFields.map((f, idx) => {
    const isMulti = f.type === 'textarea';
    const m = isMulti ? getTextareaMetrics(f) : null;
    const fidJs = safeJsArg(f.id);
    const fidAttr = escapeFormHtml(f.id);

    return `
      <div class="p-2.5 rounded-xl bg-slate-900 border ${isMulti ? 'border-emerald-500/40' : 'border-slate-700'} space-y-2 text-xs">
        <div class="flex items-center justify-between gap-2">
          <span class="font-mono font-bold text-emerald-400">#${idx + 1} (Page ${Number(f.page) || 1})</span>
          <div class="flex items-center gap-2">
            <label class="flex items-center gap-1 text-[11px] text-slate-300">
              <input type="checkbox" ${f.required ? 'checked' : ''} onchange="updateBuilderField('${fidJs}', 'required', this.checked)" /> Req
            </label>
            <button type="button" onclick="removeBuilderField('${fidJs}')" class="text-red-400 hover:text-red-300 font-bold px-1.5">✕</button>
          </div>
        </div>

        <div class="grid grid-cols-5 gap-1.5">
          <input type="text" value="${escapeFormHtml(f.label || '')}" oninput="updateBuilderField('${fidJs}', 'label', this.value)" class="col-span-3 bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-white font-semibold" placeholder="Field Label" />
          <select onchange="updateBuilderField('${fidJs}', 'type', this.value)" class="col-span-2 bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-indigo-300 font-semibold">
            <option value="text" ${f.type === 'text' ? 'selected' : ''}>Text Input</option>
            <option value="date" ${f.type === 'date' ? 'selected' : ''}>Date</option>
            <option value="job" ${f.type === 'job' ? 'selected' : ''}>Sage Job List</option>
            <option value="employee" ${f.type === 'employee' ? 'selected' : ''}>Employee Name</option>
            <option value="checkbox" ${f.type === 'checkbox' ? 'selected' : ''}>Checkbox (✓)</option>
            <option value="signature" ${f.type === 'signature' ? 'selected' : ''}>Signature Pad</option>
            <option value="textarea" ${f.type === 'textarea' ? 'selected' : ''}>Multi-line Note</option>
          </select>
        </div>

        <div class="grid grid-cols-2 gap-2 pt-1">
          <div class="flex items-center gap-1.5 bg-slate-950 border border-slate-800 rounded-lg px-2 py-1">
            <span class="text-[10px] font-mono text-slate-400">X:</span>
            <input type="number" id="fldX_${fidAttr}" min="0" max="1000" value="${Number(f.x) || 0}" oninput="updateBuilderField('${fidJs}', 'x', Number(this.value))" class="w-full bg-transparent text-right font-mono font-bold text-emerald-400 focus:outline-none" />
          </div>
          <div class="flex items-center gap-1.5 bg-slate-950 border border-slate-800 rounded-lg px-2 py-1">
            <span class="text-[10px] font-mono text-slate-400">Y:</span>
            <input type="number" id="fldY_${fidAttr}" min="0" max="1000" value="${Number(f.y) || 0}" oninput="updateBuilderField('${fidJs}', 'y', Number(this.value))" class="w-full bg-transparent text-right font-mono font-bold text-emerald-400 focus:outline-none" />
          </div>
        </div>

        ${isMulti ? `
          <div class="p-2 rounded-lg bg-slate-950/90 border border-emerald-500/30 space-y-2">
            <div class="text-[10px] font-bold uppercase tracking-wider text-emerald-400">
              Multi-Line Wrapping & Ruled Line Alignment
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div class="space-y-1">
                <span class="block text-[10px] text-slate-400">Box Width (0–1000)</span>
                <div class="flex items-center gap-1">
                  <button type="button" onclick="nudgeBuilderField('${fidJs}', 'w', -15, 80, 960)" class="w-7 h-7 rounded bg-slate-800 hover:bg-slate-700 text-white font-bold">−</button>
                  <input type="number" id="fld_w_${fidAttr}" min="80" max="960" value="${m.w}" oninput="updateBuilderField('${fidJs}', 'w', Number(this.value))" class="w-full h-7 bg-slate-900 border border-slate-700 rounded text-center font-mono font-bold text-emerald-300 text-[11px]" />
                  <button type="button" onclick="nudgeBuilderField('${fidJs}', 'w', 15, 80, 960)" class="w-7 h-7 rounded bg-slate-800 hover:bg-slate-700 text-white font-bold">+</button>
                </div>
              </div>
              <div class="space-y-1">
                <span class="block text-[10px] text-slate-400">Line Spacing (L1→L2)</span>
                <div class="flex items-center gap-1">
                  <button type="button" onclick="nudgeBuilderField('${fidJs}', 'lineGap', -1, 12, 120)" class="w-7 h-7 rounded bg-slate-800 hover:bg-slate-700 text-white font-bold">−</button>
                  <input type="number" id="fld_lineGap_${fidAttr}" min="12" max="120" value="${m.lineGap}" oninput="updateBuilderField('${fidJs}', 'lineGap', Number(this.value))" class="w-full h-7 bg-slate-900 border border-slate-700 rounded text-center font-mono font-bold text-emerald-300 text-[11px]" />
                  <button type="button" onclick="nudgeBuilderField('${fidJs}', 'lineGap', 1, 12, 120)" class="w-7 h-7 rounded bg-slate-800 hover:bg-slate-700 text-white font-bold">+</button>
                </div>
              </div>
              <div class="space-y-1">
                <span class="block text-[10px] text-slate-400">Font Size (pt)</span>
                <div class="flex items-center gap-1">
                  <button type="button" onclick="nudgeBuilderField('${fidJs}', 'fontSize', -0.5, 7, 16)" class="w-7 h-7 rounded bg-slate-800 hover:bg-slate-700 text-white font-bold">−</button>
                  <input type="number" id="fld_fontSize_${fidAttr}" step="0.5" min="7" max="16" value="${m.fontSize}" oninput="updateBuilderField('${fidJs}', 'fontSize', Number(this.value))" class="w-full h-7 bg-slate-900 border border-slate-700 rounded text-center font-mono font-bold text-slate-200 text-[11px]" />
                  <button type="button" onclick="nudgeBuilderField('${fidJs}', 'fontSize', 0.5, 7, 16)" class="w-7 h-7 rounded bg-slate-800 hover:bg-slate-700 text-white font-bold">+</button>
                </div>
              </div>
              <div class="space-y-1">
                <span class="block text-[10px] text-slate-400">Printed Lines (0=auto)</span>
                <div class="flex items-center gap-1">
                  <button type="button" onclick="nudgeBuilderField('${fidJs}', 'maxLines', -1, 0, 30)" class="w-7 h-7 rounded bg-slate-800 hover:bg-slate-700 text-white font-bold">−</button>
                  <input type="number" id="fld_maxLines_${fidAttr}" min="0" max="30" value="${m.maxLines}" oninput="updateBuilderField('${fidJs}', 'maxLines', Number(this.value))" class="w-full h-7 bg-slate-900 border border-slate-700 rounded text-center font-mono font-bold text-slate-200 text-[11px]" />
                  <button type="button" onclick="nudgeBuilderField('${fidJs}', 'maxLines', 1, 0, 30)" class="w-7 h-7 rounded bg-slate-800 hover:bg-slate-700 text-white font-bold">+</button>
                </div>
              </div>
            </div>
          </div>
        ` : ''}
      </div>
    `;
  }).join('') || `<p class="text-xs text-slate-500 py-2">Tap on the PDF preview or click AI Auto-Detect to add inputs.</p>`;
}

function updateBuilderField(id, key, val) {
  const target = builderFields.find(f => f.id === id);
  if (!target) return;
  target[key] = val;
  if (key === 'type' && val === 'textarea') {
    const m = getTextareaMetrics(target);
    if (!target.w) target.w = m.w;
    if (!target.lineGap) target.lineGap = m.lineGap;
    if (!target.fontSize) target.fontSize = m.fontSize;
    renderBuilderPinsAndList();
    return;
  }
  if (['label', 'x', 'y', 'w', 'lineGap', 'fontSize', 'maxLines'].includes(key)) {
    renderBuilderPinsOnly();
  } else {
    renderBuilderPinsAndList();
  }
}

function removeBuilderField(id) {
  builderFields = builderFields.filter(f => f.id !== id);
  renderBuilderPinsAndList();
}

async function saveAdminPdfTemplate() {
  const title = document.getElementById('adminTemplateTitle').value.trim();
  const emailMode = (document.getElementById('adminTemplateEmailMode')?.value || 'fixed');
  const rawEmail = document.getElementById('adminTemplateEmail').value.trim();
  const defaultEmail = serializeTemplateEmailRouting(emailMode, rawEmail);
  const hasPdfSource = Boolean((builderPdfBytes && builderPdfBytes.byteLength > 0) || builderPdfExistingUrl);
  if (!hasPdfSource || !title) {
    return showSimpleToast('Upload a PDF and enter a Form Title', true);
  }
  if (!builderFields.length) {
    return showSimpleToast('Add at least 1 input field to the PDF', true);
  }

  const btn = document.getElementById('btnSaveFormTemplate');
  btn.disabled = true;
  btn.textContent = 'Saving Template to Cloud...';

  const tplId = editingTemplateId || makeUniqueFormId('tpl');
  let storedPdfUrl = builderPdfExistingUrl;

  if (!storedPdfUrl) {
    if (!supabaseClient || !isOnline) {
      btn.disabled = false;
      btn.textContent = '💾 Save & Publish PDF Template';
      return showSimpleToast('Connect to the internet to upload a new PDF template.', true);
    }
    try {
      const blob = new Blob([builderPdfBytes], { type: 'application/pdf' });
      const path = `templates/${tplId}.pdf`;
      const { error } = await supabaseClient.storage.from('forms').upload(path, blob, { contentType: 'application/pdf', upsert: true });
      if (error) throw error;
      const { data: pub } = supabaseClient.storage.from('forms').getPublicUrl(path);
      if (!pub?.publicUrl) throw new Error('Could not resolve template storage URL');
      storedPdfUrl = pub.publicUrl;
    } catch (e) {
      btn.disabled = false;
      btn.textContent = '💾 Save & Publish PDF Template';
      return showSimpleToast(`Template PDF upload failed: ${e?.message || 'Check connection and retry.'}`, true);
    }
  }

  const updatedTemplate = {
    id: tplId,
    title,
    default_email: defaultEmail || null,
    pdf_url: storedPdfUrl,
    fields: builderFields,
    created_at: new Date().toISOString()
  };

  if (supabaseClient && isOnline) {
    try {
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      const { data: rpcRes, error: rpcErr } = await supabaseClient.rpc('act_upsert_form_template', {
        p_session_token: token,
        p_template: updatedTemplate
      });
      if (rpcErr || (rpcRes && rpcRes.ok === false)) {
        throw new Error(rpcErr?.message || rpcRes?.error || 'Could not save template to database.');
      }
    } catch (e) {
      btn.disabled = false;
      btn.textContent = '💾 Save & Publish PDF Template';
      return showSimpleToast(`Save failed: ${e?.message || 'Database error'}`, true);
    }
  }

  const existingIdx = formTemplates.findIndex(t => t.id === tplId);
  if (existingIdx >= 0) {
    formTemplates[existingIdx] = updatedTemplate;
  } else {
    formTemplates.unshift(updatedTemplate);
  }
  try { localStorage.setItem('fieldops_form_templates', JSON.stringify(formTemplates)); } catch (e) {}
  if (builderPdfBytes && builderPdfBytes.byteLength > 0) {
    idbPutCachedTemplatePdf(updatedTemplate, builderPdfBytes).catch(() => {});
  }

  btn.disabled = false;
  btn.textContent = '💾 Save & Publish PDF Template';
  resetTemplateBuilder();
  showFormsSubView('list');
  renderAvailableFormsList();
  showSimpleToast('Form Template Saved!', false);
}

// =========================================================================
// CREW FORM FILLER, TOUCH SIGNATURE PAD & PDF-LIB GENERATOR + AUTO-EMAILER
// =========================================================================
function cleanupSignaturePads() {
  Object.values(signaturePads).forEach(pad => {
    if (pad && typeof pad.destroy === 'function') pad.destroy();
  });
  signaturePads = {};
}

function openFormFiller(templateId) {
  const tpl = formTemplates.find(t => t.id === templateId);
  if (!tpl) return;
  activeFillerTemplate = tpl;
  cleanupSignaturePads();
  fetchAndCacheTemplatePdfBytes(tpl, { allowStaleOffline: true }).catch(() => {});

  const resumeId = draftState.pendingResumeDraftId;
  draftState.pendingResumeDraftId = null;
  draftState.activeTemplateId = String(templateId);

  document.getElementById('fillerFormTitle').textContent = tpl.title;
  const openRouting = parseTemplateEmailRouting(tpl.default_email);
  document.getElementById('fillerRecipientEmail').value = openRouting.email || '';
  applyFillerEmailRoutingForJob('');

  const emp = state.employees.find(e => e.id === activeCrewEmployeeId);
  const currentEmpName = emp ? emp.full_name : (currentRole === 'admin' ? 'Administrator' : '');
  const todayIso = typeof window.getLocalIsoDate === 'function' ? window.getLocalIsoDate() : new Date().toLocaleDateString('en-CA');
  const nlId = getPdfNotListedJobId();

  const jobOptions =
    `<option value="">-- Select Job --</option>` +
    state.jobs.map(j => `<option value="${escapeFormHtml(j.name)}">${escapeFormHtml(j.name)}</option>`).join('') +
    `<option value="${escapeFormHtml(nlId)}">Not Listed</option>`;

  const container = document.getElementById('fillerDynamicInputs');
  const safeJsArg = (v) => (typeof escCoreJsArg === 'function' ? escCoreJsArg(v) : escapeFormHtml(v));
  container.innerHTML = (tpl.fields || []).map(f => {
    const reqBadge = f.required ? `<span class="text-emerald-400">*</span>` : '';
    const fidJs = safeJsArg(f.id);
    const fidAttr = escapeFormHtml(f.id);
    if (f.type === 'date') {
      return `
        <div>
          <label class="block text-xs font-bold text-slate-300 mb-1">${escapeFormHtml(f.label)} ${reqBadge}</label>
          <input type="date" id="fill_${fidAttr}" value="${todayIso}" class="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white" />
        </div>`;
    }
    if (f.type === 'employee') {
      return `
        <div>
          <label class="block text-xs font-bold text-slate-300 mb-1">${escapeFormHtml(f.label)} ${reqBadge}</label>
          <input type="text" id="fill_${fidAttr}" value="${escapeFormHtml(currentEmpName)}" class="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white font-semibold" />
        </div>`;
    }
    if (f.type === 'job') {
      return `
        <div>
          <label class="block text-xs font-bold text-slate-300 mb-1">${escapeFormHtml(f.label)} ${reqBadge}</label>
          <select id="fill_${fidAttr}" onchange="handleFillerJobSelectChange('${fidJs}')" class="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white">
            ${jobOptions}
          </select>
          <div id="fill_custom_wrap_${fidAttr}" class="hidden mt-2">
            <input type="text" id="fill_custom_${fidAttr}" placeholder="Enter Job Name..."
              class="w-full bg-slate-900 border border-emerald-500/60 rounded-xl px-3 py-2.5 text-xs text-white font-semibold focus:outline-none focus:border-emerald-400" />
          </div>
        </div>`;
    }
    if (f.type === 'checkbox') {
      return `
        <label class="flex items-center justify-between p-3 rounded-xl bg-slate-900 border border-slate-700 cursor-pointer">
          <span class="text-xs font-bold text-white">${escapeFormHtml(f.label)}</span>
          <input type="checkbox" id="fill_${fidAttr}" class="w-5 h-5 accent-emerald-500 rounded" />
        </label>`;
    }
    if (f.type === 'textarea') {
      return `
        <div>
          <label class="block text-xs font-bold text-slate-300 mb-1">${escapeFormHtml(f.label)} ${reqBadge}</label>
          <textarea id="fill_${fidAttr}" rows="5" placeholder="Enter ${escapeFormHtml(f.label)}..." class="w-full bg-slate-900 border border-slate-700 rounded-xl p-3 text-xs text-white leading-relaxed"></textarea>
        </div>`;
    }
    if (f.type === 'signature') {
      return `
        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <label class="text-xs font-bold text-emerald-300">${escapeFormHtml(f.label)} (Sign in box below) ${reqBadge}</label>
            <button type="button" onclick="clearSignaturePad('${fidJs}')" class="text-[11px] text-slate-400 hover:text-white underline">Clear Signature</button>
          </div>
          <div class="bg-white rounded-xl overflow-hidden border-2 border-slate-600">
            <canvas id="sigCanvas_${fidAttr}" width="500" height="150" class="w-full h-32 touch-none cursor-crosshair"></canvas>
          </div>
        </div>`;
    }
    return `
      <div>
        <label class="block text-xs font-bold text-slate-300 mb-1">${escapeFormHtml(f.label)} ${reqBadge}</label>
        <input type="text" id="fill_${fidAttr}" placeholder="Enter ${escapeFormHtml(f.label)}" class="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white" />
      </div>`;
  }).join('');

  showFormsSubView('filler');
  bindFillerAutosaveListeners();

  // Initialize signature pads immediately, capture baseline, then restore draft if resuming
  (tpl.fields || []).filter(f => f.type === 'signature').forEach(f => initSignaturePad(f.id));

  const fillerEl = getFillerContainerEl();
  const initControls = captureDraftControls(fillerEl);
  draftState.initialSnapshotJson = JSON.stringify({ values: initControls.values, canvases: {} });

  if (resumeId) {
    const draft = getDraftById(resumeId);
    if (draft) {
      draftState.activeDraftId = draft.id;
      restoreDraftIntoFiller(draft);
      updateFillerDraftBanner(draft);
      showSimpleToast(`Resumed draft: ${draft.templateTitle}`, false);
    } else {
      draftState.activeDraftId = null;
      updateFillerDraftBanner(null);
    }
  } else {
    draftState.activeDraftId = null;
    updateFillerDraftBanner(null);
  }
}

function initSignaturePad(fieldId) {
  const canvas = document.getElementById(`sigCanvas_${fieldId}`);
  if (!canvas) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
  const cssW = Math.max(300, Math.round((rect && rect.width) ? rect.width : 500));
  const cssH = Math.max(120, Math.round((rect && rect.height) ? rect.height : 150));
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.6 * dpr;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  let drawing = false;
  let hasInk = false;
  let pendingDataUrl = '';
  let startPt = null;
  let lastPt = null;
  let loadSerial = 0;

  const getPos = e => {
    const r = canvas.getBoundingClientRect();
    const rw = r.width || canvas.width || 1;
    const rh = r.height || canvas.height || 1;
    const touch = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]);
    const clientX = touch ? touch.clientX : e.clientX;
    const clientY = touch ? touch.clientY : e.clientY;
    return {
      x: ((clientX - r.left) / rw) * canvas.width,
      y: ((clientY - r.top) / rh) * canvas.height
    };
  };

  const start = e => {
    e.preventDefault();
    drawing = true;
    const p = getPos(e);
    startPt = p;
    lastPt = p;
  };
  const move = e => {
    if (!drawing) return;
    e.preventDefault();
    const p = getPos(e);
    if (startPt && Math.hypot(p.x - startPt.x, p.y - startPt.y) >= 2 * dpr) {
      hasInk = true;
      pendingDataUrl = '';
    }
    const prev = lastPt || p;
    ctx.beginPath();
    ctx.moveTo(prev.x, prev.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    lastPt = p;
  };
  const end = () => {
    if (!drawing) return;
    drawing = false;
    startPt = null;
    lastPt = null;
    if (hasInk) scheduleFormDraftAutosave();
  };

  canvas.addEventListener('mousedown', start);
  canvas.addEventListener('mousemove', move);
  window.addEventListener('mouseup', end);
  canvas.addEventListener('touchstart', start, { passive: false });
  canvas.addEventListener('touchmove', move, { passive: false });
  canvas.addEventListener('touchend', end);
  canvas.addEventListener('touchcancel', end);

  signaturePads[fieldId] = {
    canvas,
    hasInk: () => hasInk || Boolean(pendingDataUrl),
    getDataUrl: () => {
      if (pendingDataUrl) return pendingDataUrl;
      return canvas.toDataURL('image/png');
    },
    loadDataUrl: (dataUrl) => {
      if (!dataUrl) return;
      const mySerial = ++loadSerial;
      pendingDataUrl = String(dataUrl);
      const img = new Image();
      img.onload = () => {
        if (mySerial !== loadSerial) return;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        hasInk = true;
        pendingDataUrl = '';
      };
      img.onerror = () => {
        if (mySerial === loadSerial) {
          hasInk = false;
          pendingDataUrl = '';
        }
      };
      img.src = dataUrl;
    },
    clear: () => {
      loadSerial += 1;
      pendingDataUrl = '';
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      hasInk = false;
      scheduleFormDraftAutosave();
    },
    destroy: () => {
      loadSerial += 1;
      pendingDataUrl = '';
      canvas.removeEventListener('mousedown', start);
      canvas.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', end);
      canvas.removeEventListener('touchstart', start);
      canvas.removeEventListener('touchmove', move);
      canvas.removeEventListener('touchend', end);
      canvas.removeEventListener('touchcancel', end);
    }
  };
}

function clearSignaturePad(fieldId) {
  if (signaturePads[fieldId]) signaturePads[fieldId].clear();
}

/**
 * Maps visual normalized coordinates (normX 0..1 left->right, normY 0..1 top->bottom)
 * plus optional visual point offsets (offsetVisX right+, offsetVisY up+) into
 * unrotated PDF user-space coordinates respecting CropBox origin and /Rotate (0/90/180/270).
 */
function mapVisualPointToPdf(page, normX, normY, offsetVisX = 0, offsetVisY = 0) {
  const box = (typeof page.getCropBox === 'function' ? page.getCropBox() : null) ||
    (typeof page.getMediaBox === 'function' ? page.getMediaBox() : null) ||
    page.getSize();
  const bx = Number(box?.x) || 0;
  const by = Number(box?.y) || 0;
  const bw = Number(box?.width) || Number(page.getSize?.().width) || 612;
  const bh = Number(box?.height) || Number(page.getSize?.().height) || 792;
  const rawRot = typeof page.getRotation === 'function' ? (Number(page.getRotation()?.angle) || 0) : 0;
  const rot = ((Math.round(rawRot) % 360) + 360) % 360;

  const isSwapped = rot === 90 || rot === 270;
  const visW = isSwapped ? bh : bw;
  const visH = isSwapped ? bw : bh;

  const vx = (Number(normX) || 0) * visW + (Number(offsetVisX) || 0);
  const vy = (1 - (Number(normY) || 0)) * visH + (Number(offsetVisY) || 0);

  let x = bx + vx;
  let y = by + vy;
  if (rot === 90) {
    x = bx + bw - vy;
    y = by + vx;
  } else if (rot === 180) {
    x = bx + bw - vx;
    y = by + bh - vy;
  } else if (rot === 270) {
    x = bx + vy;
    y = by + bh - vx;
  }

  return { x, y, rot, visW, visH, vx, vy };
}
if (typeof window !== 'undefined') window.mapVisualPointToPdf = mapVisualPointToPdf;

async function generateAndSendFilledPdf(mode) {
  if (!activeFillerTemplate || !window.PDFLib) return;

  const fields = activeFillerTemplate.fields || [];
  const answers = {};
  let detectedJobName = '';

  for (const f of fields) {
    if (f.type === 'signature') {
      const pad = signaturePads[f.id];
      if (f.required && (!pad || !pad.hasInk())) {
        return showSimpleToast(`Signature Required: ${f.label}`, true);
      }
      answers[f.label] = '[Signed]';
    } else if (f.type === 'checkbox') {
      const el = document.getElementById(`fill_${f.id}`);
      answers[f.label] = el && el.checked ? 'Yes' : 'No';
    } else if (f.type === 'job') {
      const val = getFillerJobFieldValue(f.id);
      if (f.required && !val) {
        return showSimpleToast(`Required Field: ${f.label}`, true);
      }
      answers[f.label] = val;
      if (val) detectedJobName = val;
    } else {
      const el = document.getElementById(`fill_${f.id}`);
      const val = el ? el.value.trim() : '';
      if (f.required && !val) {
        return showSimpleToast(`Required Field: ${f.label}`, true);
      }
      answers[f.label] = val;
    }
  }

  const recipientEmail = document.getElementById('fillerRecipientEmail').value.trim();
  if (mode === 'share_or_email' && !recipientEmail) {
    return showSimpleToast('Enter a Recipient Email Address', true);
  }

  const btn = document.getElementById('btnGenerateAndEmailPdf');
  const actionButtons = Array.from(document.querySelectorAll('#fieldFormsWorkspace button[onclick*="generateAndSendFilledPdf"]'));
  if (btn && btn.disabled) return;
  actionButtons.forEach((b) => { b.disabled = true; });
  if (btn) {
    btn.disabled = true;
    btn.textContent = mode === 'share_or_email'
      ? 'Stamping PDF & Emailing in Background...'
      : 'Stamping & Saving PDF...';
  }

  const triggerPdfBlobDownload = (blob, filename) => {
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
  };

  try {
    const existingPdfBytes = await fetchAndCacheTemplatePdfBytes(activeFillerTemplate, { allowStaleOffline: true });
    const pdfDoc = await window.PDFLib.PDFDocument.load(existingPdfBytes, { ignoreEncryption: true });
    // Flatten any pre-existing AcroForm widgets cleanly so stamped content never sits underneath form overlays
    try { pdfDoc.getForm().flatten(); } catch (_) {}
    const font = await pdfDoc.embedFont(window.PDFLib.StandardFonts.HelveticaBold);
    const pages = pdfDoc.getPages();
    const toDegrees = typeof window.PDFLib.degrees === 'function' ? window.PDFLib.degrees : null;

    for (const f of fields) {
      const pageIdx = Math.max(0, Math.min((f.page || 1) - 1, pages.length - 1));
      const page = pages[pageIdx];
      const normX = (Number(f.x) || 0) / 1000;
      const normY = (Number(f.y) || 0) / 1000;
      const basePos = mapVisualPointToPdf(page, normX, normY, 0, 0);
      const rotOpt = basePos.rot && toDegrees ? { rotate: toDegrees(basePos.rot) } : {};

      if (f.type === 'signature') {
        const pad = signaturePads[f.id];
        if (pad && pad.hasInk()) {
          const pngDataUrl = typeof pad.getDataUrl === 'function' ? pad.getDataUrl() : pad.canvas.toDataURL('image/png');
          const pngImage = await pdfDoc.embedPng(pngDataUrl);
          // Match Builder preview box (width:18%, height:4.2%, translateY(-70%): 70% above line, 30% below)
          const sigW = Math.max(95, Math.min(160, basePos.visW * 0.18));
          const sigH = Math.max(26, Math.min(44, basePos.visH * 0.042));
          const offsetY = -sigH * 0.30;
          const clampedOffsetY = basePos.vy + offsetY < 8 ? (8 - basePos.vy) : offsetY;
          const sigPos = mapVisualPointToPdf(page, normX, normY, 0, clampedOffsetY);
          page.drawImage(pngImage, {
            x: sigPos.x,
            y: sigPos.y,
            width: sigW,
            height: sigH,
            ...rotOpt
          });
        }
      } else if (f.type === 'checkbox') {
        const el = document.getElementById(`fill_${f.id}`);
        if (el && el.checked) {
          const chkPos = mapVisualPointToPdf(page, normX, normY, 0, -2);
          page.drawText('X', { x: chkPos.x, y: chkPos.y, size: 11, font, ...rotOpt });
        }
      } else if (f.type === 'textarea') {
        const el = document.getElementById(`fill_${f.id}`);
        const textVal = el ? el.value.trim() : '';
        if (textVal) {
          const m = getTextareaMetrics(f);
          const boxWidthPts = Math.min((m.w / 1000) * basePos.visW, Math.max(40, basePos.visW - basePos.vx - 18));
          const lineStepPts = (m.lineGap / 1000) * basePos.visH;
          const fitted = autoFitWrappedLines(textVal, font, m.fontSize, boxWidthPts, m.maxLines);

          fitted.lines.forEach((lineText, idx) => {
            if (!lineText) return;
            const offsetY = 1.5 - (idx * lineStepPts);
            if (basePos.vy + offsetY < 10) return;
            const linePos = mapVisualPointToPdf(page, normX, normY, 0, offsetY);
            page.drawText(lineText, {
              x: linePos.x,
              y: linePos.y,
              size: fitted.fontSize,
              font,
              ...rotOpt
            });
          });
        }
      } else {
        const rawVal = f.type === 'job'
          ? getFillerJobFieldValue(f.id)
          : (document.getElementById(`fill_${f.id}`)?.value.trim() || '');
        const textVal = sanitizeForPdfWinAnsi(rawVal).replace(/\n+/g, ' ');
        if (textVal) {
          const rightPad = basePos.vx < basePos.visW * 0.7 ? 42 : 18;
          const maxW = Math.max(40, basePos.visW - basePos.vx - rightPad);
          let size = Number(f.fontSize) > 0 ? Number(f.fontSize) : 9.5;
          while (size > 7.0 && font.widthOfTextAtSize(textVal, size) > maxW) {
            size = +(size - 0.5).toFixed(1);
          }
          const txtPos = mapVisualPointToPdf(page, normX, normY, 0, 1.5);
          page.drawText(textVal, {
            x: txtPos.x,
            y: txtPos.y,
            size,
            font,
            maxWidth: maxW,
            lineHeight: size + 2.5,
            ...rotOpt
          });
        }
      }
    }

    const pdfBytes = await pdfDoc.save();
    const pdfBlob = new Blob([pdfBytes], { type: 'application/pdf' });
    const localDateStamp = typeof window.getLocalIsoDate === 'function' ? window.getLocalIsoDate() : new Date().toLocaleDateString('en-CA');
    const safeFileName = `${activeFillerTemplate.title.replace(/[^a-zA-Z0-9_-]/g, '_')}_${localDateStamp}.pdf`;

    const subId = makeUniqueFormId('sub');
    const storagePath = `completed/${subId}_${safeFileName}`;
    let publicPdfUrl = null;
    let uploadedToCloud = false;
    let savedToDb = false;

    // Immediately cache the generated PDF locally so it can be viewed offline right away
    if (typeof window.cacheRecentFormPdf === 'function') {
      window.cacheRecentFormPdf(subId, new Uint8Array(pdfBytes), {
        title: activeFillerTemplate.title,
        fileName: safeFileName
      }).catch(() => {});
    }

    const raceForeground = (promise, timeoutMs = 12000) => {
      let timer = null;
      return Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            if (typeof window.markActLieFiDetected === 'function') {
              window.markActLieFiDetected('Field Forms foreground sync timed out');
            }
            const err = new Error('Connection slow — moved to offline upload queue.');
            err.name = 'AbortError';
            err.isForegroundTimeout = true;
            reject(err);
          }, timeoutMs);
        })
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    };

    const inLieFiCooldown = typeof window.isActInLieFiCooldown === 'function' && window.isActInLieFiCooldown();
    const allowForegroundCloud = Boolean(
      typeof supabaseClient !== 'undefined' && supabaseClient && isOnline && !inLieFiCooldown
    );

    if (allowForegroundCloud) {
      try {
        const { error } = await raceForeground(
          supabaseClient.storage.from('forms').upload(storagePath, pdfBlob, { contentType: 'application/pdf', upsert: true }),
          12000
        );
        if (!error) {
          const { data: pub } = supabaseClient.storage.from('forms').getPublicUrl(storagePath);
          publicPdfUrl = pub?.publicUrl || null;
          uploadedToCloud = Boolean(publicPdfUrl);
        }
      } catch (e) {}
    }

    const emp = (state.employees || []).find(e => e.id === activeCrewEmployeeId);
    const submitterName = emp ? emp.full_name : (currentRole === 'admin' ? 'Administrator' : 'Crew Member');

    const submissionRecord = {
      id: subId,
      template_id: activeFillerTemplate.id,
      template_title: activeFillerTemplate.title,
      submitted_by: submitterName,
      recipient_email: recipientEmail || null,
      job_name: detectedJobName || null,
      filled_pdf_url: publicPdfUrl,
      answers,
      created_at: new Date().toISOString()
    };

    formSubmissions.unshift(submissionRecord);
    try { localStorage.setItem('fieldops_form_submissions', JSON.stringify(formSubmissions.slice(0, FORM_SUBMISSIONS_PAGE_SIZE))); } catch (e) {}

    // Gate initial DB insert strictly on uploadedToCloud so form_submissions never persists filled_pdf_url = NULL
    if (allowForegroundCloud && uploadedToCloud) {
      try {
        const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
        const { data: subRes, error: subErr } = await raceForeground(
          supabaseClient.rpc('act_insert_form_submission', { p_session_token: token, p_submission: submissionRecord }),
          12000
        );
        if (!subErr && (!subRes || subRes.ok !== false)) savedToDb = true;
      } catch (e) {}
    }

    const buildFormEmailPayload = (pdfUrlForBody, pdfBase64Str, storagePathForProxy = null) => {
      const summaryRows = Object.entries(answers)
        .map(([k, v]) => `<tr><td style="padding:4px 8px;border:1px solid #cbd5e1;font-weight:bold;">${escapeFormHtml(k)}</td><td style="padding:4px 8px;border:1px solid #cbd5e1;">${escapeFormHtml(v)}</td></tr>`)
        .join('');
      const emailSubject = `${activeFillerTemplate.title}${detectedJobName ? ' — ' + detectedJobName : ''} (${submitterName})`;
      // Private Supabase buckets return 400 on /object/public/forms/ links; rely on attached PDF & in-app archive instead
      const isBrokenPrivatePublicLink = Boolean(pdfUrlForBody && /\/storage\/v1\/object\/public\/forms\//i.test(pdfUrlForBody));
      const safeHref = pdfUrlForBody && !isBrokenPrivatePublicLink && /^https?:\/\//i.test(pdfUrlForBody)
        ? escapeFormHtml(pdfUrlForBody)
        : '';
      const htmlBody = `
        <div style="font-family:Arial,sans-serif;font-size:13px;color:#0f172a;">
          <h3 style="margin:0 0 8px 0;color:#059669;">ACT Completed Field Form: ${escapeFormHtml(activeFillerTemplate.title)}</h3>
          <p style="margin:0 0 12px 0;">
            <strong>Submitted By:</strong> ${escapeFormHtml(submitterName)}<br>
            ${detectedJobName ? `<strong>Job:</strong> ${escapeFormHtml(detectedJobName)}<br>` : ''}
            <strong>Date:</strong> ${new Date().toLocaleString()}<br>
            ${safeHref ? `<strong>Cloud PDF Link:</strong> <a href="${safeHref}">View / Download PDF</a>` : `<strong>Archive:</strong> Saved in ACT Field Forms (signed copy attached)`}
          </p>
          <table style="border-collapse:collapse;width:100%;max-width:540px;font-size:12px;">
            ${summaryRows}
          </table>
          <p style="margin-top:12px;font-size:11px;color:#64748b;">The signed PDF copy (${escapeFormHtml(safeFileName)}) is attached to this email.</p>
        </div>
      `;
      const payload = {
        submissionId: subId,
        recipientEmail,
        subject: emailSubject,
        body: `Completed form "${activeFillerTemplate.title}" submitted by ${submitterName}. Signed PDF is attached.`,
        htmlBody,
        fileName: safeFileName,
        senderName: 'ACT Field Forms'
      };
      if (storagePathForProxy) {
        payload.storagePath = storagePathForProxy;
      } else if (pdfBase64Str) {
        payload.pdfBase64 = pdfBase64Str;
      }
      return payload;
    };

    const shareOrDownloadFallback = async () => {
      const pdfFile = new File([pdfBlob], safeFileName, { type: 'application/pdf' });
      if (navigator.canShare && navigator.canShare({ files: [pdfFile] })) {
        try {
          await navigator.share({
            title: `${activeFillerTemplate.title} — ${submitterName}`,
            text: `Completed form "${activeFillerTemplate.title}" submitted by ${submitterName}.`,
            files: [pdfFile]
          });
          return true;
        } catch (shareErr) {
          if (shareErr && shareErr.name === 'AbortError') return false;
        }
      }
      triggerPdfBlobDownload(pdfBlob, safeFileName);
      return true;
    };

    const enqueueWithSafetyCheck = async (jobPayload) => {
      const queued = typeof window.enqueueOfflineFormSubmission === 'function'
        ? await window.enqueueOfflineFormSubmission(jobPayload)
        : false;
      if (queued !== true) {
        // Storage full or IndexedDB unavailable: emergency local download & keep active draft intact
        try { triggerPdfBlobDownload(pdfBlob, safeFileName); } catch {}
        showSimpleToast('Could not save to offline queue (device storage full) — downloaded signed PDF locally and kept your draft open.', true);
        return false;
      }
      return true;
    };

    if (mode === 'download_only') {
      triggerPdfBlobDownload(pdfBlob, safeFileName);
      if (!uploadedToCloud || !savedToDb) {
        const queued = await enqueueWithSafetyCheck({
          id: subId,
          storagePath,
          safeFileName,
          pdfBytes: new Uint8Array(pdfBytes),
          submissionRecord,
          emailPayload: null,
          needsUpload: !uploadedToCloud,
          needsDb: true,
          needsEmail: false
        });
        if (!queued) return;
        showSimpleToast('PDF Downloaded! Cloud backup queued for next reconnect.', false);
      } else {
        showSimpleToast('Completed PDF Downloaded!', false);
      }
    } else if (!allowForegroundCloud) {
      const queued = await enqueueWithSafetyCheck({
        id: subId,
        storagePath,
        safeFileName,
        pdfBytes: new Uint8Array(pdfBytes),
        submissionRecord,
        emailPayload: recipientEmail ? buildFormEmailPayload(null, null, storagePath) : null,
        needsUpload: true,
        needsDb: true,
        needsEmail: Boolean(recipientEmail)
      });
      if (!queued) return;
      showSimpleToast(
        isOnline
          ? 'Saved Locally — slow signal detected, PDF will upload & email automatically.'
          : 'Saved Offline — PDF will upload & email automatically when back online.',
        false
      );
    } else if (recipientEmail) {
      const emailPayload = uploadedToCloud
        ? buildFormEmailPayload(publicPdfUrl, null, storagePath)
        : buildFormEmailPayload(null, uint8ToBase64(pdfBytes), null);
      try {
        const sent = await raceForeground(window.sendFormEmailViaProxyOrWebhook(emailPayload), 12000);
        if (sent) {
          if (!uploadedToCloud || !savedToDb) {
            const queued = await enqueueWithSafetyCheck({
              id: subId,
              storagePath,
              safeFileName,
              pdfBytes: new Uint8Array(pdfBytes),
              submissionRecord,
              emailPayload: null,
              needsUpload: !uploadedToCloud,
              needsDb: true,
              needsEmail: false
            });
            if (!queued) return;
          }
          showSimpleToast(`✉ PDF Emailed to ${recipientEmail}!`, false);
        } else {
          // Neither email-proxy nor direct webhook configured: fall back to native share/download
          await shareOrDownloadFallback();
          if (!uploadedToCloud || !savedToDb) {
            const queued = await enqueueWithSafetyCheck({
              id: subId,
              storagePath,
              safeFileName,
              pdfBytes: new Uint8Array(pdfBytes),
              submissionRecord,
              emailPayload: null,
              needsUpload: !uploadedToCloud,
              needsDb: true,
              needsEmail: false
            });
            if (!queued) return;
            showSimpleToast('Saved! Cloud backup queued for reconnect.', false);
          } else {
            showSimpleToast('Saved! (Configure Auto-Email Proxy/Webhook for silent sending)', false);
          }
        }
      } catch (mailErr) {
        const queuedEmailPayload = buildFormEmailPayload(publicPdfUrl, null, storagePath);
        const queued = await enqueueWithSafetyCheck({
          id: subId,
          storagePath,
          safeFileName,
          pdfBytes: new Uint8Array(pdfBytes),
          submissionRecord,
          emailPayload: queuedEmailPayload,
          needsUpload: !uploadedToCloud,
          needsDb: !savedToDb,
          needsEmail: true
        });
        if (!queued) return;
        showSimpleToast(`Saved & queued for auto-retry (${mailErr.message})`, !mailErr?.isForegroundTimeout);
      }
    } else {
      await shareOrDownloadFallback();
      if (!uploadedToCloud || !savedToDb) {
        const queued = await enqueueWithSafetyCheck({
          id: subId,
          storagePath,
          safeFileName,
          pdfBytes: new Uint8Array(pdfBytes),
          submissionRecord,
          emailPayload: null,
          needsUpload: !uploadedToCloud,
          needsDb: true,
          needsEmail: false
        });
        if (!queued) return;
        showSimpleToast('Saved! Cloud backup queued for next reconnect.', false);
      } else {
        showSimpleToast('Saved!', false);
      }
    }

    clearActiveDraftAfterSend();
    cleanupSignaturePads();
    showFormsSubView('list');
    renderAvailableFormsList();
  } catch (err) {
    showSimpleToast(`Email / PDF Error: ${err.message}`, true);
  } finally {
    actionButtons.forEach((b) => { b.disabled = false; });
    if (btn) {
      btn.disabled = false;
      btn.textContent = '✉ Complete & Email PDF';
    }
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && isFillerViewVisible()) {
    persistCurrentFormDraft(false, false);
  }
});

window.addEventListener('pagehide', () => {
  if (isFillerViewVisible()) {
    persistCurrentFormDraft(false, false);
  }
});

window.addEventListener('DOMContentLoaded', () => {
  ensureDraftsLoaded();
  setTimeout(loadEmailWebhookFromSupabase, 700);
});

window.openPrivateFormPdf = async function openPrivateFormPdf(event, rawUrl, meta = null) {
  if (event && typeof event.preventDefault === 'function') event.preventDefault();
  if (event && typeof event.stopPropagation === 'function') event.stopPropagation();

  const matchedSub = (Array.isArray(formSubmissions) ? formSubmissions : []).find(
    (s) => s && (
      (meta?.submissionId && s.id === meta.submissionId) ||
      (rawUrl && s.filled_pdf_url && s.filled_pdf_url === rawUrl)
    )
  ) || null;
  const resolvedSubId = meta?.submissionId || matchedSub?.id || null;
  const effectiveUrl = rawUrl || matchedSub?.filled_pdf_url || '';
  if (!effectiveUrl && !resolvedSubId) return;

  // Check local offline queue + bounded recent_pdfs cache BEFORE checking online state
  let localPdfBlob = null;
  if (resolvedSubId && typeof window.getLocalFormPdfBlob === 'function') {
    try {
      localPdfBlob = await window.getLocalFormPdfBlob(resolvedSubId);
    } catch {}
  }

  if (!localPdfBlob && typeof isOnline !== 'undefined' && !isOnline) {
    if (typeof showSimpleToast === 'function') {
      showSimpleToast('This completed PDF is not cached locally yet. Connect to the internet to view it.', true);
    }
    return;
  }

  const title = meta?.title || matchedSub?.template_title || 'Completed Form PDF';
  const subParts = [];
  if (meta?.subtitle) {
    subParts.push(meta.subtitle);
  } else if (matchedSub) {
    if (matchedSub.submitted_by) subParts.push(matchedSub.submitted_by);
    if (matchedSub.created_at) {
      const dt = new Date(matchedSub.created_at);
      if (!isNaN(dt.getTime())) subParts.push(dt.toLocaleDateString());
    }
    if (matchedSub.job_name) subParts.push(matchedSub.job_name);
  }
  const subtitle = (subParts.join(' • ') || 'Completed Field Form') + (localPdfBlob && typeof isOnline !== 'undefined' && !isOnline ? ' • Offline Copy' : '');
  const rawBaseName = String(title || 'completed_form')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 100) || 'completed_form';
  const fileName = meta?.fileName || `${rawBaseName}.pdf`;

  const loadBlob = async () => {
    if (localPdfBlob) return localPdfBlob;
    if (!effectiveUrl) throw new Error('PDF file not uploaded yet and unavailable locally.');
    const storagePath = extractFormsStoragePath(effectiveUrl);
    let fetchedBlob = null;
    if (storagePath && typeof supabaseClient !== 'undefined' && supabaseClient?.storage) {
      try {
        const { data, error } = await supabaseClient.storage.from('forms').download(storagePath);
        if (!error && data) fetchedBlob = data;
      } catch (dlErr) {
        console.warn('[Forms] Direct private storage download fallback:', dlErr?.message || dlErr);
      }
    }

    if (!fetchedBlob) {
      const resolved = typeof window.actResolvePrivateStorageUrl === 'function'
        ? await window.actResolvePrivateStorageUrl(effectiveUrl)
        : effectiveUrl;
      if (!/^https?:\/\//i.test(String(resolved || ''))) {
        throw new Error('Blocked unsafe PDF URL');
      }
      const resp = typeof window.fetchWithTimeout === 'function'
        ? await window.fetchWithTimeout(resolved, {}, 30000)
        : await fetch(resolved);
      if (!resp.ok) throw new Error(`Could not download PDF (HTTP ${resp.status}).`);
      fetchedBlob = await resp.blob();
    }

    if (fetchedBlob && resolvedSubId && typeof window.cacheRecentFormPdf === 'function') {
      fetchedBlob.arrayBuffer()
        .then((buf) => window.cacheRecentFormPdf(resolvedSubId, new Uint8Array(buf), { title, fileName }))
        .catch(() => {});
    }
    return fetchedBlob;
  };

  try {
    if (window.ACTDocuments && typeof window.ACTDocuments.openExternalPdf === 'function') {
      await window.ACTDocuments.openExternalPdf({ title, subtitle, fileName, loadBlob });
      return;
    }

    // Defensive fallback if documents.js viewer is unavailable: single same-origin blob download (never window.open popup)
    const blob = await loadBlob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(objUrl); } catch (_) {} }, 15000);
  } catch (e) {
    if (typeof showSimpleToast === 'function') {
      showSimpleToast(`Could not open PDF: ${e?.message || 'Unexpected error'}`, true);
    }
  }
};

// Selective logout cleanup: clear in-memory and local personal form drafts on shared devices
if (typeof window !== 'undefined' && !window._actPdfFormsLogoutHookInstalled) {
  window._actPdfFormsLogoutHookInstalled = true;
  window.addEventListener('act:logout', () => {
    try {
      actEmailWebhookUrl = '';
      emailWebhookLoaded = false;
      try { localStorage.removeItem('fieldops_email_webhook_url'); } catch {}
      cleanupSignaturePads();
      if (typeof resetTemplateBuilder === 'function') {
        try { resetTemplateBuilder(); } catch {}
      }
      formDraftsCache = [];
      formDraftsReadyPromise = null;
      if (Array.isArray(formSubmissions)) formSubmissions.length = 0;
      if (typeof draftState === 'object' && draftState) {
        draftState.activeTemplateId = null;
        draftState.activeDraftId = null;
        draftState.pendingResumeDraftId = null;
        draftState.initialSnapshotJson = '';
      }
      openDraftsIdb()
        .then((db) => {
          try {
            if (db.objectStoreNames.contains(DRAFTS_IDB_STORE)) {
              const tx = db.transaction(DRAFTS_IDB_STORE, 'readwrite');
              tx.objectStore(DRAFTS_IDB_STORE).clear();
              tx.oncomplete = () => {
                try { db.close(); } catch {}
                if (_draftsDb === db) _draftsDb = null;
              };
            } else {
              try { db.close(); } catch {}
              if (_draftsDb === db) _draftsDb = null;
            }
          } catch (_) {}
        })
        .catch(() => {
          if (_draftsDb) {
            try { _draftsDb.close(); } catch {}
            _draftsDb = null;
          }
          _draftsDbOpening = null;
        });
    } catch (_) {}
  });
}


// =========================================================================
// ACT OFFLINE FORM QUEUE (IndexedDB v2: pending + recent_pdfs) + EMAIL-PROXY
// =========================================================================
(function initActOfflineFormQueue() {
  const FORM_QUEUE_DB = 'ACT_OfflineFormQueue_v1';
  const FORM_QUEUE_DB_VERSION = 2;
  const FORM_QUEUE_STORE = 'pending';
  const RECENT_PDFS_STORE = 'recent_pdfs';
  const RECENT_PDFS_MAX_COUNT = 15;
  const RECENT_PDFS_MAX_BYTES = 25 * 1024 * 1024;
  const MAX_FORM_QUEUE_ATTEMPTS = 5;
  let formsFlushInFlight = false;
  let _queueDb = null;
  let _queueDbOpening = null;
  let _idleWarmTimer = null;
  window._actQueuedFormIds = new Set();
  window._actRecentFormPdfIds = new Set();
  window._actCanceledFormQueueIds = new Set();

  function openFormQueueDb() {
    if (_queueDb) return Promise.resolve(_queueDb);
    if (_queueDbOpening) return _queueDbOpening;
    _queueDbOpening = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        _queueDbOpening = null;
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        _queueDbOpening = null;
        reject(new Error('Form queue database timed out'));
      }, 6000);

      const req = indexedDB.open(FORM_QUEUE_DB, FORM_QUEUE_DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(FORM_QUEUE_STORE)) {
          db.createObjectStore(FORM_QUEUE_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(RECENT_PDFS_STORE)) {
          db.createObjectStore(RECENT_PDFS_STORE, { keyPath: 'id' });
        }
      };
      req.onblocked = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        _queueDbOpening = null;
        reject(new Error('Form queue database blocked'));
      };
      req.onsuccess = (e) => {
        const db = e.target.result;
        if (settled) {
          try { db.close(); } catch {}
          return;
        }
        settled = true;
        clearTimeout(timer);
        _queueDb = db;
        _queueDbOpening = null;
        db.onversionchange = () => {
          try { db.close(); } catch {}
          if (_queueDb === db) _queueDb = null;
        };
        db.onclose = () => {
          if (_queueDb === db) _queueDb = null;
        };
        resolve(db);
      };
      req.onerror = (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        _queueDbOpening = null;
        reject(e.target.error || new Error('Form queue open failed'));
      };
    });
    return _queueDbOpening;
  }

  window.cacheRecentFormPdf = async function cacheRecentFormPdf(id, pdfBytes, meta = {}) {
    if (!id || !pdfBytes || !(pdfBytes.byteLength > 0) || pdfBytes.byteLength > RECENT_PDFS_MAX_BYTES) return false;
    try {
      const db = await openFormQueueDb();
      if (!db.objectStoreNames.contains(RECENT_PDFS_STORE)) return false;
      const bytesCopy = pdfBytes instanceof Uint8Array ? pdfBytes.slice(0) : new Uint8Array(pdfBytes);
      const all = await new Promise((resolve) => {
        const tx = db.transaction(RECENT_PDFS_STORE, 'readonly');
        const req = tx.objectStore(RECENT_PDFS_STORE).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
        tx.onabort = () => resolve([]);
      });
      const key = String(id);
      const others = all
        .filter((r) => r && String(r.id) !== key)
        .sort((a, b) => (Number(a.cachedAt) || 0) - (Number(b.cachedAt) || 0));
      let totalBytes = others.reduce((sum, r) => sum + (Number(r.size) || 0), 0) + bytesCopy.byteLength;
      const toEvict = [];
      while (others.length > 0 && (others.length >= RECENT_PDFS_MAX_COUNT || totalBytes > RECENT_PDFS_MAX_BYTES)) {
        const victim = others.shift();
        toEvict.push(String(victim.id));
        totalBytes -= Number(victim.size) || 0;
      }
      await new Promise((resolve, reject) => {
        const tx = db.transaction(RECENT_PDFS_STORE, 'readwrite');
        const store = tx.objectStore(RECENT_PDFS_STORE);
        toEvict.forEach((vid) => {
          store.delete(vid);
          window._actRecentFormPdfIds.delete(vid);
        });
        store.put({
          id: key,
          title: String(meta?.title || ''),
          fileName: String(meta?.fileName || ''),
          size: bytesCopy.byteLength,
          cachedAt: Date.now(),
          pdfBytes: bytesCopy
        });
        tx.oncomplete = () => resolve();
        tx.onerror = (e) => reject(e.target.error || tx.error);
        tx.onabort = (e) => reject(e.target.error || tx.error);
      });
      window._actRecentFormPdfIds.add(key);
      return true;
    } catch {
      return false;
    }
  };

  window.deleteRecentFormPdf = async function deleteRecentFormPdf(id) {
    if (!id) return;
    const key = String(id);
    window._actRecentFormPdfIds.delete(key);
    try {
      const db = await openFormQueueDb();
      if (!db.objectStoreNames.contains(RECENT_PDFS_STORE)) return;
      await new Promise((resolve) => {
        const tx = db.transaction(RECENT_PDFS_STORE, 'readwrite');
        tx.objectStore(RECENT_PDFS_STORE).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    } catch {}
  };

  window.getLocalFormPdfBlob = async function getLocalFormPdfBlob(id) {
    if (!id) return null;
    const key = String(id);
    try {
      const db = await openFormQueueDb();
      const pendingRec = await new Promise((resolve) => {
        const tx = db.transaction(FORM_QUEUE_STORE, 'readonly');
        const req = tx.objectStore(FORM_QUEUE_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      });
      if (pendingRec?.pdfBytes && pendingRec.pdfBytes.byteLength > 0) {
        return new Blob([pendingRec.pdfBytes], { type: 'application/pdf' });
      }
      if (db.objectStoreNames.contains(RECENT_PDFS_STORE)) {
        const recentRec = await new Promise((resolve) => {
          const tx = db.transaction(RECENT_PDFS_STORE, 'readonly');
          const req = tx.objectStore(RECENT_PDFS_STORE).get(key);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        });
        if (recentRec?.pdfBytes && recentRec.pdfBytes.byteLength > 0) {
          return new Blob([recentRec.pdfBytes], { type: 'application/pdf' });
        }
      }
    } catch {}
    return null;
  };

  window.sendFormEmailViaProxyOrWebhook = async function sendFormEmailViaProxyOrWebhook(emailPayload) {
    if (!emailPayload || !emailPayload.recipientEmail) return false;
    const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
    if (typeof supabaseClient === 'undefined' || !supabaseClient || !token) {
      throw new Error('Active authenticated session required to send email via email-proxy.');
    }

    // All Field Form emails flow exclusively through the authenticated `email-proxy` Edge Function
    const { data, error } = await supabaseClient.functions.invoke('email-proxy', {
      body: { ...emailPayload, sessionToken: token },
      headers: {
        'x-act-session': token,
        'x-act-session-token': token
      }
    });
    if (!error && data && data.ok === true) {
      return true;
    }

    const status = error?.context?.status;
    let bodyMsg = data?.error || null;
    if (!bodyMsg && error?.context && typeof error.context.json === 'function') {
      try {
        const errJson = await error.context.json();
        bodyMsg = errJson?.error || errJson?.message || null;
      } catch {}
    }
    throw new Error(bodyMsg || error?.message || (status ? `email-proxy HTTP ${status}` : 'email-proxy did not confirm delivery'));
  };

  window.enqueueOfflineFormSubmission = async function enqueueOfflineFormSubmission(job) {
    if (!job || !job.id) return false;
    try {
      const ownerEmpId = (typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId)
        ? String(activeCrewEmployeeId)
        : null;
      const db = await openFormQueueDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(FORM_QUEUE_STORE, 'readwrite');
        tx.objectStore(FORM_QUEUE_STORE).put({
          ...job,
          ownerEmployeeId: job.ownerEmployeeId || ownerEmpId,
          attempts: Number(job.attempts) || 0,
          queuedAt: Date.now()
        });
        tx.oncomplete = () => resolve();
        tx.onerror = (e) => reject(e.target.error || tx.error);
        tx.onabort = (e) => reject(e.target.error || tx.error || new Error('Form queue write aborted'));
      });
      window._actQueuedFormIds.add(job.id);
      return true;
    } catch (e) {
      console.warn('Could not enqueue offline form submission:', e);
      const isQuota = e?.name === 'QuotaExceededError' || /quota/i.test(String(e?.message || ''));
      if (isQuota && typeof showSimpleToast === 'function') {
        showSimpleToast('Device storage is full — clear old drafts or offline blueprints to queue this PDF.', true);
      }
      return false;
    }
  };

  window.removeQueuedFormSubmission = async function removeQueuedFormSubmission(id) {
    if (!id) return;
    window._actQueuedFormIds.delete(id);
    try {
      const db = await openFormQueueDb();
      await new Promise((resolve) => {
        const tx = db.transaction(FORM_QUEUE_STORE, 'readwrite');
        tx.objectStore(FORM_QUEUE_STORE).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    } catch {}
  };

  window.syncQueuedFormState = async function syncQueuedFormState() {
    try {
      const syncEpoch = Number(window._actAuthEpoch) || 0;
      const curEmpId = (typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId)
        ? String(activeCrewEmployeeId)
        : null;
      const db = await openFormQueueDb();
      const allJobs = await new Promise((resolve) => {
        const tx = db.transaction(FORM_QUEUE_STORE, 'readonly');
        const req = tx.objectStore(FORM_QUEUE_STORE).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
        tx.onabort = () => resolve([]);
      });
      if (db.objectStoreNames.contains(RECENT_PDFS_STORE)) {
        const recentKeys = await new Promise((resolve) => {
          const tx = db.transaction(RECENT_PDFS_STORE, 'readonly');
          const req = tx.objectStore(RECENT_PDFS_STORE).getAllKeys();
          req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
          req.onerror = () => resolve([]);
          tx.onabort = () => resolve([]);
        });
        if ((Number(window._actAuthEpoch) || 0) === syncEpoch) {
          window._actRecentFormPdfIds = new Set(recentKeys.map(String));
        }
      }
      if ((Number(window._actAuthEpoch) || 0) !== syncEpoch) return;
      const jobs = allJobs.filter(j => !j?.ownerEmployeeId || !curEmpId || String(j.ownerEmployeeId) === curEmpId);
      window._actQueuedFormIds = new Set(jobs.map(j => j.id).filter(Boolean));
      const existingIds = new Set((formSubmissions || []).map(s => s.id));
      jobs.forEach(j => {
        if (j?.submissionRecord?.id && !existingIds.has(j.submissionRecord.id)) {
          formSubmissions.unshift(j.submissionRecord);
          existingIds.add(j.submissionRecord.id);
        }
      });
    } catch {}
  };

  window.flushOfflineFormQueue = async function flushOfflineFormQueue(showToast = false, options = {}) {
    if (formsFlushInFlight || typeof isOnline === 'undefined' || !isOnline) return;
    if (typeof supabaseClient === 'undefined' || !supabaseClient) return;
    const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
    if (!token) return;

    const flushEpoch = Number(window._actAuthEpoch) || 0;
    const curEmpId = (typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId)
      ? String(activeCrewEmployeeId)
      : null;
    const manualRetry = Boolean(options && options.manualRetry);
    formsFlushInFlight = true;
    try {
      const db = await openFormQueueDb();
      const allJobs = await new Promise((resolve) => {
        const tx = db.transaction(FORM_QUEUE_STORE, 'readonly');
        const req = tx.objectStore(FORM_QUEUE_STORE).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
        tx.onabort = () => resolve([]);
      });
      if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;
      const jobs = allJobs.filter(j => !j?.ownerEmployeeId || !curEmpId || String(j.ownerEmployeeId) === curEmpId);
      if (!jobs.length) return;

      const persistJobCheckpoint = (updatedJob) =>
        new Promise((resolve) => {
          const tx = db.transaction(FORM_QUEUE_STORE, 'readwrite');
          tx.objectStore(FORM_QUEUE_STORE).put(updatedJob);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });

      let completedCount = 0;
      for (const job of jobs) {
        if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;
        if (window._actCanceledFormQueueIds.has(String(job.id))) {
          await window.removeQueuedFormSubmission(job.id);
          continue;
        }
        let attempts = manualRetry ? 0 : (Number(job.attempts) || 0);
        if (!manualRetry && attempts >= MAX_FORM_QUEUE_ATTEMPTS) continue;

        let needsUpload = Boolean(job.needsUpload);
        let needsDb = Boolean(job.needsDb);
        let needsEmail = Boolean(job.needsEmail);
        const rec = { ...(job.submissionRecord || {}) };

        if (needsUpload && job.pdfBytes && job.storagePath) {
          try {
            const blob = new Blob([job.pdfBytes], { type: 'application/pdf' });
            const { error } = await supabaseClient.storage.from('forms').upload(job.storagePath, blob, {
              contentType: 'application/pdf',
              upsert: true
            });
            if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;
            if (window._actCanceledFormQueueIds.has(String(job.id))) {
              try { await supabaseClient.storage.from('forms').remove([job.storagePath]); } catch {}
              await window.removeQueuedFormSubmission(job.id);
              continue;
            }
            if (!error) {
              const { data: pub } = supabaseClient.storage.from('forms').getPublicUrl(job.storagePath);
              rec.filled_pdf_url = pub?.publicUrl || rec.filled_pdf_url || null;
              needsUpload = false;
              // Always ensure DB row receives the uploaded filled_pdf_url (fixes legacy NULL backfill too)
              needsDb = true;
              await persistJobCheckpoint({
                ...job,
                submissionRecord: rec,
                needsUpload,
                needsDb,
                needsEmail,
                attempts,
                lastAttemptAt: Date.now()
              });
            }
          } catch {}
        }

        if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;
        if (window._actCanceledFormQueueIds.has(String(job.id))) {
          await window.removeQueuedFormSubmission(job.id);
          continue;
        }

        if (needsDb && rec.id && !needsUpload) {
          try {
            const { data: subRes, error: subErr } = await supabaseClient.rpc('act_insert_form_submission', {
              p_session_token: token,
              p_submission: rec
            });
            if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;
            if (!subErr && (!subRes || subRes.ok !== false)) {
              needsDb = false;
              // Checkpoint needsDb = false BEFORE email-proxy so email retry never re-runs DB insert
              await persistJobCheckpoint({
                ...job,
                submissionRecord: rec,
                needsUpload,
                needsDb,
                needsEmail,
                attempts,
                lastAttemptAt: Date.now()
              });
            }
          } catch {}
        }

        if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;
        if (window._actCanceledFormQueueIds.has(String(job.id))) {
          await window.removeQueuedFormSubmission(job.id);
          continue;
        }

        if (needsEmail && job.emailPayload) {
          try {
            const payload = { ...job.emailPayload, submissionId: job.emailPayload.submissionId || job.id };
            if (!needsUpload && job.storagePath) {
              payload.storagePath = job.storagePath;
              delete payload.pdfBase64;
            } else if (!payload.pdfBase64 && job.pdfBytes) {
              payload.pdfBase64 = uint8ToBase64(new Uint8Array(job.pdfBytes));
            }
            const sent = await window.sendFormEmailViaProxyOrWebhook(payload);
            if (sent) needsEmail = false;
          } catch {}
        }

        if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;
        if (window._actCanceledFormQueueIds.has(String(job.id))) {
          await window.removeQueuedFormSubmission(job.id);
          continue;
        }

        const done = !needsUpload && !needsDb && !needsEmail;
        await new Promise((resolve) => {
          const tx = db.transaction(FORM_QUEUE_STORE, 'readwrite');
          if (done) {
            tx.objectStore(FORM_QUEUE_STORE).delete(job.id);
          } else {
            tx.objectStore(FORM_QUEUE_STORE).put({
              ...job,
              submissionRecord: rec,
              needsUpload,
              needsDb,
              needsEmail,
              attempts: attempts + 1,
              lastAttemptAt: Date.now()
            });
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });

        if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;

        if (done) {
          window._actQueuedFormIds.delete(job.id);
          const idx = (formSubmissions || []).findIndex(s => s.id === job.id);
          if (idx >= 0) {
            formSubmissions[idx] = { ...formSubmissions[idx], ...rec };
          } else if (rec.id) {
            formSubmissions.unshift(rec);
          }
          completedCount++;
        } else {
          window._actQueuedFormIds.add(job.id);
        }
      }

      if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;

      if (completedCount > 0) {
        try { localStorage.setItem('fieldops_form_submissions', JSON.stringify(formSubmissions.slice(0, FORM_SUBMISSIONS_PAGE_SIZE))); } catch (e) {}
        if (typeof renderAvailableFormsList === 'function') renderAvailableFormsList();
        if (showToast && typeof showSimpleToast === 'function') {
          showSimpleToast(`Synced ${completedCount} queued field form(s)!`, false);
        }
      } else if (manualRetry && showToast && typeof showSimpleToast === 'function') {
        showSimpleToast('Queued form retry attempted — check connection or session and try again.', true);
      }
    } catch (e) {
      console.warn('Offline form queue flush warning:', e);
    } finally {
      formsFlushInFlight = false;
    }
  };

  window.addEventListener('act:logout', () => {
    try {
      clearTimeout(_idleWarmTimer);
      _idleWarmTimer = null;
      // Clear in-memory form caches immediately so the next user on a shared device sees nothing
      if (Array.isArray(formSubmissions)) formSubmissions.length = 0;
      if (Array.isArray(formTemplates)) formTemplates.length = 0;
      if (window._actQueuedFormIds && typeof window._actQueuedFormIds.clear === 'function') {
        window._actQueuedFormIds.clear();
      }
      if (window._actRecentFormPdfIds && typeof window._actRecentFormPdfIds.clear === 'function') {
        window._actRecentFormPdfIds.clear();
      }
      if (window._actCanceledFormQueueIds && typeof window._actCanceledFormQueueIds.clear === 'function') {
        window._actCanceledFormQueueIds.clear();
      }
      if (_queueDb) {
        try { _queueDb.close(); } catch {}
        _queueDb = null;
      }
      _queueDbOpening = null;

      // Always scrub recent_pdfs (signed personal/job forms) on logout, while preserving any pending
      // ownerEmployeeId-tagged offline submissions in FORM_QUEUE_STORE until their owner signs back in.
      if (typeof indexedDB !== 'undefined') {
        const req = indexedDB.open(FORM_QUEUE_DB, FORM_QUEUE_DB_VERSION);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(FORM_QUEUE_STORE)) {
            db.createObjectStore(FORM_QUEUE_STORE, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(RECENT_PDFS_STORE)) {
            db.createObjectStore(RECENT_PDFS_STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => {
          try {
            const db = req.result;
            const stores = [];
            if (db.objectStoreNames.contains(RECENT_PDFS_STORE)) stores.push(RECENT_PDFS_STORE);
            if (db.objectStoreNames.contains(FORM_QUEUE_STORE)) stores.push(FORM_QUEUE_STORE);
            if (!stores.length) { db.close(); return; }
            const tx = db.transaction(stores, 'readwrite');
            if (db.objectStoreNames.contains(RECENT_PDFS_STORE)) {
              tx.objectStore(RECENT_PDFS_STORE).clear();
            }
            if (db.objectStoreNames.contains(FORM_QUEUE_STORE)) {
              const countReq = tx.objectStore(FORM_QUEUE_STORE).count();
              countReq.onsuccess = () => {
                if (Number(countReq.result || 0) === 0) {
                  try { tx.objectStore(FORM_QUEUE_STORE).clear(); } catch {}
                }
              };
            }
            tx.oncomplete = () => { try { db.close(); } catch {} };
            tx.onerror = () => { try { db.close(); } catch {} };
            tx.onabort = () => { try { db.close(); } catch {} };
          } catch {}
        };
      }
    } catch {}
  });

  window.addEventListener('act:login', () => {
    window.flushOfflineFormQueue(false).catch(() => {});
    clearTimeout(_idleWarmTimer);
    const loginEpoch = Number(window._actAuthEpoch) || 0;
    _idleWarmTimer = setTimeout(() => {
      if ((Number(window._actAuthEpoch) || 0) !== loginEpoch) return;
      if (typeof isOnline !== 'undefined' && !isOnline) return;
      const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      if (conn && (conn.saveData || /^(slow-2g|2g)$/i.test(String(conn.effectiveType || '')))) return;
      if (typeof loadFormTemplatesFromSupabase === 'function') {
        loadFormTemplatesFromSupabase().catch(() => {});
      }
    }, 3500);
  });
  window.addEventListener('online', () => {
    window.flushOfflineFormQueue(true).catch(() => {});
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      window.flushOfflineFormQueue(false).catch(() => {});
    }
  });
})();
