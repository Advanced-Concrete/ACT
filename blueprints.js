// =========================================================================
// ACT MASTER - BLUEPRINTS MODULE (blueprints.js)
// Zero-conflict drop-in PDF blueprint & cross-sheet callout viewer
// - Uses local vendored PDF.js worker (`./vendor/pdf.worker.min.js`)
// - All Dropbox calls route through Supabase Edge Function `dropbox-proxy`
// - Blueprint AI Callout Scanner routes through `callGeminiWithFallback()`
//   (`gemini-proxy` Edge Function — zero client-side Gemini keys)
// - Shared callout overlays sync via paginated `supabaseClient` (`blueprint_callout_links`)
// - First-open Auto-Scan runs for ALL roles (strictly once per page across all
//   devices via `blueprint_scanned_pages`); manual Re-Scan & AI Model Settings
//   are Admin-only and sync to all devices via `app_settings`
// - Device-local Pinned Drawing Sets + Recursive Whole-Folder Offline Downloads
// - Offline Folder Browser mirroring `/Current Jobs/...` with search & sorting
// - Role guards:
//     Admin:      Dropbox setup, Re-Scan Links, Model Settings, Add/Edit/Delete links, View/Offline
//     PM/Supv:    Add/Edit/Delete links, View/Offline (triggers first-open Auto-Scan)
//     Crew:       View/Offline only (triggers first-open Auto-Scan)
// =========================================================================
(function () {
  'use strict';

  if (window.pdfjsLib && !window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';
  }

  const LINKS_TABLE = 'blueprint_callout_links';
  const SCANNED_PAGES_TABLE = 'blueprint_scanned_pages';
  const SCANNER_SETTINGS_ROW_ID = 'blueprint_scanner_settings';
  const PROXY_FN = 'dropbox-proxy';
  const DEFAULT_LOCKED_ROOT = '/Current Jobs';
  const PINNED_STORAGE_KEY = 'bp_pinned_sets_v1';
  const LOCAL_IMPORTS_VIRTUAL_PATH = '__local_imports__';

  // Official Structured Outputs schema for rock-solid JSON on Gemini models
  const CALLOUT_RESPONSE_SCHEMA = {
    type: 'OBJECT',
    properties: {
      callouts: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            label: { type: 'STRING' },
            target_filename: { type: 'STRING' },
            detail_title: { type: 'STRING' },
            box_2d: {
              type: 'ARRAY',
              items: { type: 'INTEGER' }
            }
          },
          required: ['label', 'target_filename', 'box_2d']
        }
      }
    },
    required: ['callouts']
  };

  // Non-sheet tokens to ignore during automatic sheet-number extraction
  const IGNORED_SHEET_TOKENS = new Set([
    'PDF', 'REV', 'REV1', 'REV2', 'REV3', 'REV4', 'ADD1', 'ADD2', 'RFI1', 'RFI2',
    'ASI1', 'ASI2', 'DWG', 'CAD', 'BIM', 'NTS', 'TYP', 'SIM', 'OPP', 'REF', 'MAX',
    'MIN', 'CL', 'EQ', 'TOC', 'TOS', 'BOF', 'TOF', 'FFL', 'FFE', 'NO', 'PG'
  ]);

  // -----------------------------------------------------------------------
  // 1. SAFE ACT BRIDGES (Read top-level ACT globals safely without coupling)
  // -----------------------------------------------------------------------
  function getSupabase() {
    return typeof supabaseClient !== 'undefined' ? supabaseClient : null;
  }

  function isAppOnline() {
    const actOnline = typeof isOnline !== 'undefined' ? Boolean(isOnline) : true;
    return actOnline && navigator.onLine;
  }

  function getEffectiveRole() {
    if (typeof getActiveUserEffectiveRole === 'function') {
      return getActiveUserEffectiveRole();
    }
    return typeof currentRole !== 'undefined' ? currentRole : 'crew';
  }

  function canEditCallouts() {
    const role = getEffectiveRole();
    return role === 'admin' || role === 'pm' || role === 'supervisor';
  }

  function isAdminUser() {
    return getEffectiveRole() === 'admin';
  }

  function isAutoScanEnabled() {
    return SafeStorage.get('bp_admin_autoscan_enabled', 'true') !== 'false';
  }

  function getBlueprintModelPreference() {
    const raw = String(SafeStorage.get('bp_admin_gemini_model', 'auto') || 'auto').trim().toLowerCase();
    if (raw === 'auto' || raw === 'fast' || raw === 'accurate') return raw;
    if (/neon|carbon|pro/.test(raw)) return 'accurate';
    if (/hydrogen|argon|flash|lite/.test(raw)) return 'fast';
    return 'auto';
  }

  function getBlueprintScanMode() {
    return SafeStorage.get('bp_admin_scan_mode', 'combined') || 'combined';
  }

  function releaseBpCanvas(canvas) {
    if (!canvas) return;
    try {
      canvas.width = 0;
      canvas.height = 0;
    } catch {}
  }

  async function loadScannerSettingsFromSupabase() {
    const sb = getSupabase();
    if (!sb || !isAppOnline()) return false;
    try {
      const { data, error } = await sb
        .from('app_settings')
        .select('ocr_api_key')
        .eq('id', SCANNER_SETTINGS_ROW_ID)
        .maybeSingle();
      if (error || !data?.ocr_api_key) return false;
      const cfg = JSON.parse(data.ocr_api_key);
      if (typeof cfg.autoScanEnabled === 'boolean') {
        SafeStorage.set('bp_admin_autoscan_enabled', cfg.autoScanEnabled ? 'true' : 'false');
      }
      if (typeof cfg.geminiModel === 'string' && cfg.geminiModel) {
        SafeStorage.set('bp_admin_gemini_model', cfg.geminiModel);
      }
      if (typeof cfg.scanMode === 'string' && cfg.scanMode) {
        SafeStorage.set('bp_admin_scan_mode', cfg.scanMode);
      }
      bpState.scannerSettingsLoaded = true;
      updateConnectionBadges();
      return true;
    } catch {
      return false;
    }
  }

  async function saveScannerSettingsToSupabase() {
    if (!isAdminUser()) return false;
    const sb = getSupabase();
    if (!sb || !isAppOnline()) return false;
    try {
      const payload = {
        autoScanEnabled: isAutoScanEnabled(),
        geminiModel: getBlueprintModelPreference(),
        scanMode: getBlueprintScanMode()
      };
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      const { data, error } = await sb.rpc('act_upsert_app_setting', {
        p_session_token: token,
        p_id: SCANNER_SETTINGS_ROW_ID,
        p_ocr_api_key: JSON.stringify(payload)
      });
      return !error && Boolean(data?.ok);
    } catch {
      return false;
    }
  }

  function getActiveUserDisplayName() {
    try {
      if (
        typeof activeCrewEmployeeId !== 'undefined' &&
        activeCrewEmployeeId &&
        typeof state !== 'undefined' &&
        Array.isArray(state.employees)
      ) {
        const emp = state.employees.find((e) => e.id === activeCrewEmployeeId);
        if (emp?.full_name) return emp.full_name;
      }
    } catch {}
    return isAdminUser() ? 'Administrator' : 'User';
  }

  function notify(msg, type = 'info') {
    if (typeof showSimpleToast === 'function') {
      showSimpleToast(msg, type === 'error' || type === 'warning');
      return;
    }
    console.log(`[Blueprints ${type}]`, msg);
  }

  const SafeStorage = {
    get(key, fallback = '') {
      try {
        return window.localStorage.getItem(key) ?? fallback;
      } catch {
        return fallback;
      }
    },
    set(key, val) {
      try {
        window.localStorage.setItem(key, String(val));
      } catch {}
    },
    remove(key) {
      try {
        window.localStorage.removeItem(key);
      } catch {}
    },
    getJSON(key, fallback = null) {
      try {
        const raw = window.localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch {
        return fallback;
      }
    },
    setJSON(key, val) {
      try {
        window.localStorage.setItem(key, JSON.stringify(val));
      } catch {}
    }
  };

  function requestPersistentDeviceStorage() {
    try {
      if (navigator.storage && typeof navigator.storage.persist === 'function') {
        navigator.storage.persist().catch(() => {});
      }
    } catch {}
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0.0 MB';
    const gb = n / (1024 * 1024 * 1024);
    if (gb >= 1) return `${gb.toFixed(2)} GB`;
    const mb = n / (1024 * 1024);
    return mb < 0.1 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${mb.toFixed(1)} MB`;
  }

  function normalizeSheetToken(name) {
    return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function canonicalSheetCode(raw) {
    return String(raw || '')
      .toUpperCase()
      .replace(/[\s\-_]+/g, '')
      .replace(/^\.+|\.+$/g, '')
      .trim();
  }

  // -----------------------------------------------------------------------
  // 2. ISOLATED INDEXEDDB OFFLINE CACHE (`ProDrawOfflineDB` v5)
  // -----------------------------------------------------------------------
  const ProDrawOfflineDB = {
    dbName: 'ProDrawOfflineDB',
    version: 5,
    db: null,
    _openingPromise: null,
    async open() {
      if (this.db) return this.db;
      if (this._openingPromise) return this._openingPromise;
      const openWithVersion = (ver) =>
        new Promise((resolve, reject) => {
          const req = ver ? indexedDB.open(this.dbName, ver) : indexedDB.open(this.dbName);
          req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains('documents')) {
              db.createObjectStore('documents', { keyPath: 'docId' });
            }
            if (!db.objectStoreNames.contains('blobs')) {
              db.createObjectStore('blobs');
            }
            if (!db.objectStoreNames.contains('overlays')) {
              db.createObjectStore('overlays', { keyPath: 'docId' });
            }
          };
          req.onblocked = () => {
            reject(new Error('Offline Blueprints storage is blocked by another open tab.'));
          };
          req.onsuccess = (e) => {
            const db = e.target.result;
            db.onversionchange = () => {
              try { db.close(); } catch {}
              if (this.db === db) this.db = null;
            };
            db.onclose = () => {
              if (this.db === db) this.db = null;
            };
            this.db = db;
            resolve(db);
          };
          req.onerror = (e) => reject(e.target.error || new Error('IndexedDB open failed'));
        });

      this._openingPromise = (async () => {
        try {
          return await openWithVersion(this.version);
        } catch (err) {
          if (err && err.name === 'VersionError') {
            return await openWithVersion(null);
          }
          throw err;
        } finally {
          this._openingPromise = null;
        }
      })();
      return this._openingPromise;
    },
    async getAllDocuments() {
      try {
        const db = await this.open();
        if (!db.objectStoreNames.contains('documents')) return [];
        return await new Promise((resolve) => {
          const tx = db.transaction('documents', 'readonly');
          const req = tx.objectStore('documents').getAll();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => resolve([]);
          tx.onabort = () => resolve([]);
        });
      } catch {
        return [];
      }
    },
    MAX_CACHE_BYTES: 180 * 1024 * 1024,
    async _getByteBudget() {
      let cap = this.MAX_CACHE_BYTES;
      try {
        if (navigator.storage && typeof navigator.storage.estimate === 'function') {
          const est = await navigator.storage.estimate();
          if (est && Number.isFinite(est.quota) && est.quota > 0) {
            cap = Math.min(cap, Math.max(32 * 1024 * 1024, Math.floor(est.quota * 0.25)));
          }
        }
      } catch {}
      return cap;
    },
    _markEvictedInState(docId) {
      if (!docId) return;
      try {
        if (bpState?.offlineSets) bpState.offlineSets.delete(docId);
        const pf = bpState?.projectFiles?.get?.(docId);
        if (pf) pf.isOffline = false;
      } catch {}
    },
    async _evictLruToFit(incomingBytes, keepDocId, protectedDocIds = null) {
      const budget = await this._getByteBudget();
      const docs = await this.getAllDocuments();
      const protectSet = new Set();
      if (keepDocId) protectSet.add(keepDocId);
      if (bpState?.activeDoc?.docId) protectSet.add(bpState.activeDoc.docId);
      if (protectedDocIds) {
        for (const id of protectedDocIds) {
          if (id) protectSet.add(id);
        }
      }
      const totalAll = docs.reduce((sum, d) => sum + (d?.docId === keepDocId ? 0 : (Number(d?.sizeBytes) || 0)), 0);
      const candidates = docs
        .filter((d) => d && d.docId && !protectSet.has(d.docId))
        .sort((a, b) => {
          const ta = Date.parse(a.lastAccessedAt || a.savedAt || 0) || 0;
          const tb = Date.parse(b.lastAccessedAt || b.savedAt || 0) || 0;
          return ta - tb;
        });
      let total = totalAll;
      const evicted = [];
      for (const victim of candidates) {
        if (total + incomingBytes <= budget) break;
        await this.removeDocument(victim.docId);
        this._markEvictedInState(victim.docId);
        total = Math.max(0, total - (Number(victim.sizeBytes) || 0));
        evicted.push(victim.docId);
      }
      return { evicted, fitsBudget: total + incomingBytes <= budget, budget, usedAfter: total };
    },
    async saveDocument(meta, arrayBuffer, { protectedDocIds = null, skipIfOverBudget = false } = {}) {
      const incomingBytes = (arrayBuffer && arrayBuffer.byteLength) || Number(meta?.sizeBytes) || 0;
      const stampedMeta = {
        ...meta,
        sizeBytes: incomingBytes || Number(meta?.sizeBytes) || 0,
        lastAccessedAt: new Date().toISOString()
      };
      const evictInfo = await this._evictLruToFit(incomingBytes, stampedMeta.docId, protectedDocIds);
      if (skipIfOverBudget && !evictInfo.fitsBudget) {
        return { saved: false, skippedBudget: true, evicted: evictInfo.evicted, budget: evictInfo.budget };
      }

      const writeOnce = async () => {
        const db = await this.open();
        return new Promise((resolve, reject) => {
          const tx = db.transaction(['blobs', 'documents'], 'readwrite');
          tx.objectStore('blobs').put(arrayBuffer, stampedMeta.docId);
          tx.objectStore('documents').put(stampedMeta);
          tx.oncomplete = () => resolve();
          tx.onerror = (e) => reject(tx.error || e.target.error || new Error('Failed to save offline PDF'));
          tx.onabort = (e) => reject(tx.error || e.target.error || new Error('Offline PDF save aborted (device storage full?)'));
        });
      };

      try {
        await writeOnce();
      } catch (err) {
        const isQuota =
          err &&
          (err.name === 'QuotaExceededError' || /quota|storage full|space/i.test(String(err.message || '')));
        if (!isQuota) throw err;
        // Evict oldest unprotected cached blueprint(s) on QuotaExceededError and retry once
        const protectSet = new Set([stampedMeta.docId]);
        if (bpState?.activeDoc?.docId) protectSet.add(bpState.activeDoc.docId);
        if (protectedDocIds) {
          for (const id of protectedDocIds) {
            if (id) protectSet.add(id);
          }
        }
        const docs = await this.getAllDocuments();
        const victims = docs
          .filter((d) => d && d.docId && !protectSet.has(d.docId))
          .sort((a, b) => (Date.parse(a.lastAccessedAt || a.savedAt || 0) || 0) - (Date.parse(b.lastAccessedAt || b.savedAt || 0) || 0));
        if (victims.length === 0) throw err;
        for (const v of victims.slice(0, Math.max(1, Math.ceil(victims.length / 2)))) {
          await this.removeDocument(v.docId);
          this._markEvictedInState(v.docId);
          evictInfo.evicted.push(v.docId);
        }
        await writeOnce();
      }
      return { saved: true, evicted: evictInfo.evicted, fitsBudget: evictInfo.fitsBudget, budget: evictInfo.budget };
    },
    async removeDocument(docId) {
      try {
        const db = await this.open();
        const stores = ['blobs', 'documents', 'overlays'].filter((s) => db.objectStoreNames.contains(s));
        if (!stores.length) return;
        await new Promise((resolve) => {
          const tx = db.transaction(stores, 'readwrite');
          stores.forEach((store) => tx.objectStore(store).delete(docId));
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      } catch {}
    },
    async getBlob(docId) {
      try {
        const db = await this.open();
        if (!db.objectStoreNames.contains('blobs')) return null;
        const blob = await new Promise((resolve) => {
          const tx = db.transaction('blobs', 'readonly');
          const req = tx.objectStore('blobs').get(docId);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        });
        if (blob && db.objectStoreNames.contains('documents')) {
          try {
            const touchTx = db.transaction('documents', 'readwrite');
            const store = touchTx.objectStore('documents');
            const gReq = store.get(docId);
            gReq.onsuccess = () => {
              if (gReq.result) {
                store.put({ ...gReq.result, lastAccessedAt: new Date().toISOString() });
              }
            };
          } catch {}
        }
        return blob;
      } catch {
        return null;
      }
    },
    async saveOverlays(docId, links) {
      try {
        const db = await this.open();
        if (!db.objectStoreNames.contains('overlays')) return;
        await new Promise((resolve) => {
          const tx = db.transaction('overlays', 'readwrite');
          tx.objectStore('overlays').put({
            docId,
            links: Array.isArray(links) ? links : [],
            syncedAt: new Date().toISOString()
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      } catch {}
    },
    async getOverlays(docId) {
      try {
        const db = await this.open();
        if (!db.objectStoreNames.contains('overlays')) return null;
        return await new Promise((resolve) => {
          const tx = db.transaction('overlays', 'readonly');
          const req = tx.objectStore('overlays').get(docId);
          req.onsuccess = () => resolve(req.result ? req.result.links : null);
          req.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        });
      } catch {
        return null;
      }
    },
    async getAllOverlays() {
      try {
        const db = await this.open();
        if (!db.objectStoreNames.contains('overlays')) return [];
        return await new Promise((resolve) => {
          const tx = db.transaction('overlays', 'readonly');
          const req = tx.objectStore('overlays').getAll();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => resolve([]);
          tx.onabort = () => resolve([]);
        });
      } catch {
        return [];
      }
    }
  };

  // -----------------------------------------------------------------------
  // 3. ISOLATED MODULE STATE
  // -----------------------------------------------------------------------
  const bpState = {
    initialized: false,
    isOpen: false,
    dropboxConnected: false,
    lockedRoot: DEFAULT_LOCKED_ROOT,
    dbxClientId: '',
    dbxUpdatedAt: null,
    pendingRedirectCode: '',

    activeDoc: null,
    activePage: 1,
    projectFiles: new Map(),
    folderCache: new Map(),
    offlineSets: new Map(),
    memoryBlobs: new Map(),
    pdfProxies: new Map(),
    calloutLinks: [],
    historyStack: [],
    scannedPagesCache: new Set(),
    inFlightScans: new Set(),
    isScanningNow: false,
    cachedBlueprintModel: null,
    scannerSettingsLoaded: false,

    // Device-local pins & offline folder browser state
    pinnedSets: [],
    offlineBrowserPath: '',
    offlineSearchQuery: '',
    offlineSortBy: 'name_asc',
    folderSyncOp: null,

    stageW: 1500,
    stageH: 1000,
    zoom: 1,
    minZoom: 0.12,
    maxZoom: 32.0,
    panX: 20,
    panY: 20,
    qualityMultiplier: 1.25,
    baseRenderScale: 0,
    detailSnap: null,
    isInteracting: false,
    detailDebounceTimer: null,
    activeBaseRenderTask: null,
    renderSerial: 0,
    detailRenderSerial: 0,
    openDocSerial: 0,
    _inFlightPdfLoads: new Map(),
    keyNav: {
      keys: new Set(),
      rafId: null,
      lastTs: 0,
      shiftHeld: false
    },

    addLinkMode: false,
    activePointers: new Map(),
    isDraggingPan: false,
    panStartX: 0,
    panStartY: 0,
    panOriginX: 0,
    panOriginY: 0,
    pinchStartDist: 0,
    pinchStartZoom: 1,
    isDrawingCallout: false,

    // Folder PDF search, in-viewer highlight & pull-past-edge swipe navigation
    dbxSearchQuery: '',
    dbxSearchResults: null,
    dbxSearchLoading: false,
    dbxSearchError: '',
    dbxSearchSerial: 0,
    swipeGesture: null,
    prefetchInFlight: new Set(),
    viewerSearch: {
      query: '',
      active: false,
      matches: [],
      activeIndex: -1,
      pageNum: 1,
      ocrOnly: false,
      searchSerial: 0
    },
    drawStartNormX: 0,
    drawStartNormY: 0,
    pendingRectNorm: null,
    editingCalloutId: null,
    selectedBadgeColor: 'blue',
    selectedTargetKey: null,

    calloutPickerPath: '',
    calloutPickerEntries: [],
    calloutPickerLoading: false,
    dbxPath: '',
    dbxEntries: []
  };

  // -----------------------------------------------------------------------
  // 4. PATH HELPERS & DEVICE-LOCAL PIN MANAGEMENT
  // -----------------------------------------------------------------------
  function getLockedRoot() {
    const base = (bpState.lockedRoot || DEFAULT_LOCKED_ROOT).trim();
    if (!base) return DEFAULT_LOCKED_ROOT;
    return (base.startsWith('/') ? base : `/${base}`).replace(/\/+$/, '');
  }

  function clampPath(path = '') {
    const root = getLockedRoot();
    if (!path || path.trim() === '' || path.trim() === '/') return root;
    const trimmed = String(path).trim();
    if (trimmed.includes('..') || trimmed.includes('\\') || trimmed.includes('\0')) return root;
    const norm = (trimmed.startsWith('/') ? trimmed : `/${trimmed}`).replace(/\/+$/, '');
    const lower = norm.toLowerCase();
    const rootLower = root.toLowerCase();
    if (lower === rootLower || lower.startsWith(`${rootLower}/`)) return norm;
    return root;
  }

  function getParentFolderPath(path = '') {
    const clamped = clampPath(path);
    const root = getLockedRoot();
    if (!clamped || clamped.toLowerCase() === root.toLowerCase()) return root;
    const idx = clamped.lastIndexOf('/');
    const parent = idx > 0 ? clamped.slice(0, idx) : '';
    return clampPath(parent);
  }

  function getDocFolderPath(docMeta) {
    if (!docMeta) return clampPath(bpState.dbxPath || '');
    const rawPath = docMeta.dropboxDisplayPath || docMeta.dropboxPath || '';
    if (!rawPath) return clampPath(bpState.dbxPath || '');
    const idx = rawPath.lastIndexOf('/');
    const folder = idx > 0 ? rawPath.slice(0, idx) : '';
    return clampPath(folder);
  }

  function getOfflineDocFolderPath(docMeta) {
    if (!docMeta) return LOCAL_IMPORTS_VIRTUAL_PATH;
    const raw = docMeta.dropboxDisplayPath || docMeta.dropboxPath || '';
    if (!raw || docMeta.source === 'local') return LOCAL_IMPORTS_VIRTUAL_PATH;
    const idx = raw.lastIndexOf('/');
    const folder = idx > 0 ? raw.slice(0, idx) : '';
    return clampPath(folder);
  }

  function getOfflineDocsInFolder(folderPath) {
    const targetLower = String(folderPath || '').toLowerCase();
    const out = [];
    bpState.offlineSets.forEach((doc) => {
      const docFolder = getOfflineDocFolderPath(doc).toLowerCase();
      if (targetLower === LOCAL_IMPORTS_VIRTUAL_PATH) {
        if (docFolder === LOCAL_IMPORTS_VIRTUAL_PATH) out.push(doc);
      } else if (docFolder === targetLower || docFolder.startsWith(`${targetLower}/`)) {
        out.push(doc);
      }
    });
    return out;
  }

  function loadPinnedSets() {
    const raw = SafeStorage.getJSON(PINNED_STORAGE_KEY, []);
    bpState.pinnedSets = Array.isArray(raw) ? raw.filter((p) => p && p.key && p.name) : [];
  }

  function savePinnedSets() {
    SafeStorage.setJSON(PINNED_STORAGE_KEY, bpState.pinnedSets);
  }

  function makePinKey(kind, identifier) {
    return `${kind}::${String(identifier || '').trim().toLowerCase()}`;
  }

  function isPinned(kind, identifier) {
    const key = makePinKey(kind, identifier);
    return bpState.pinnedSets.some((p) => p.key === key);
  }

  function togglePinItem({ kind, name, path = '', docId = '' }) {
    const identifier = kind === 'folder' ? clampPath(path) : docId || path;
    const key = makePinKey(kind, identifier);
    const existsIdx = bpState.pinnedSets.findIndex((p) => p.key === key);
    if (existsIdx >= 0) {
      bpState.pinnedSets.splice(existsIdx, 1);
      savePinnedSets();
      notify(`Unpinned "${name}"`, 'info');
    } else {
      bpState.pinnedSets.unshift({
        key,
        kind,
        name: String(name || 'Drawing Set').trim(),
        path: kind === 'folder' ? clampPath(path) : path,
        pathLower: String(path || '').toLowerCase(),
        docId: kind === 'file' ? docId : '',
        pinnedAt: new Date().toISOString()
      });
      savePinnedSets();
      notify(`Pinned "${name}" on this device`, 'success');
    }
    renderDropboxEntries();
    renderOfflineModalList();
  }

  function registerProjectSiblingFiles(entries, folderPath) {
    const rootLower = getLockedRoot().toLowerCase();
    if (folderPath) {
      bpState.folderCache.set(folderPath.toLowerCase(), entries);
    }

    (entries || []).forEach((entry) => {
      if (entry['.tag'] === 'file' && entry.name.toLowerCase().endsWith('.pdf')) {
        const pLower = String(entry.path_lower || '').toLowerCase();
        if (!pLower.startsWith(`${rootLower}/`) && pLower !== rootLower) return;
        const docId = `dbx_${pLower}`;
        const existing = bpState.projectFiles.get(docId);
        if (!existing) {
          bpState.projectFiles.set(docId, {
            docId,
            name: entry.name,
            source: 'dropbox',
            dropboxPath: pLower,
            dropboxDisplayPath: entry.path_display || entry.path_lower,
            size: entry.size || 0,
            numPages: 1,
            isOffline: bpState.offlineSets.has(docId)
          });
        } else {
          if (!existing.dropboxDisplayPath && entry.path_display) {
            existing.dropboxDisplayPath = entry.path_display;
          }
          if (!existing.size && entry.size) {
            existing.size = entry.size;
          }
        }
      }
    });

    bpState.offlineSets.forEach((offMeta, docId) => {
      if (!bpState.projectFiles.has(docId)) {
        bpState.projectFiles.set(docId, { ...offMeta });
      }
    });
  }

  // -----------------------------------------------------------------------
  // 5. SERVER-SIDE DROPBOX PROXY SERVICE (Zero tokens in browser!)
  // -----------------------------------------------------------------------
  async function extractFunctionError(error) {
    if (!error) return 'Unknown Dropbox proxy error';
    try {
      if (error.context && typeof error.context.json === 'function') {
        const body = await error.context.json();
        if (body && body.error) return body.error;
      }
    } catch {}
    return error.message || 'Dropbox proxy request failed';
  }

  function getDropboxSessionHeaders() {
    const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : '';
    if (!token) return null;
    return {
      'x-act-session': token,
      'x-act-session-token': token
    };
  }

  async function invokeDropboxProxy(payload) {
    const sb = getSupabase();
    if (!sb) throw new Error('Supabase client is not configured.');
    if (!isAppOnline()) throw new Error('Device is offline.');
    const headers = getDropboxSessionHeaders();
    if (!headers) throw new Error('Active ACT session required. Please sign in again.');

    const { data, error } = await sb.functions.invoke(PROXY_FN, {
      body: payload,
      headers
    });
    if (error) {
      throw new Error(await extractFunctionError(error));
    }
    if (data && typeof data === 'object' && data.error) {
      throw new Error(data.error);
    }
    return data;
  }

  const DropboxProxy = {
    getRedirectUri() {
      return window.location.origin + window.location.pathname;
    },
    generateCodeVerifier() {
      const arr = new Uint8Array(48);
      crypto.getRandomValues(arr);
      return btoa(String.fromCharCode(...arr)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    },
    async generateCodeChallenge(verifier) {
      const data = new TextEncoder().encode(verifier);
      const digest = await crypto.subtle.digest('SHA-256', data);
      return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    },

    async refreshStatus() {
      if (!getSupabase() || !isAppOnline() || !getDropboxSessionHeaders()) {
        updateConnectionBadges();
        return null;
      }
      try {
        const res = await invokeDropboxProxy({ action: 'status' });
        bpState.dropboxConnected = Boolean(res?.connected);
        if (res?.lockedRoot) bpState.lockedRoot = res.lockedRoot;
        if (res?.clientId) bpState.dbxClientId = res.clientId;
        bpState.dbxUpdatedAt = res?.updatedAt || null;
        updateConnectionBadges();
        return res;
      } catch {
        updateConnectionBadges();
        return null;
      }
    },

    async listFolder(path = '') {
      const target = clampPath(path);
      const res = await invokeDropboxProxy({ action: 'list_folder', path: target });
      if (res?.lockedRoot) bpState.lockedRoot = res.lockedRoot;
      bpState.dropboxConnected = true;
      updateConnectionBadges();
      return Array.isArray(res?.entries) ? res.entries : [];
    },

    async searchFolder(path = '', query = '', maxResults = 50) {
      const target = clampPath(path);
      const res = await invokeDropboxProxy({
        action: 'search_folder',
        path: target,
        query: String(query || '').trim(),
        maxResults
      });
      if (res?.lockedRoot) bpState.lockedRoot = res.lockedRoot;
      bpState.dropboxConnected = true;
      updateConnectionBadges();
      return {
        path: res?.path || target,
        query: res?.query || String(query || '').trim(),
        matches: Array.isArray(res?.matches) ? res.matches : [],
        hasMore: Boolean(res?.has_more)
      };
    },

    async downloadFile(path) {
      const target = clampPath(path);
      try {
        const linkRes = await invokeDropboxProxy({ action: 'get_temp_link', path: target });
        if (linkRes?.link) {
          const cdnRes = typeof window.fetchWithTimeout === 'function' ? await window.fetchWithTimeout(linkRes.link, {}, 90000) : await fetch(linkRes.link);
          if (cdnRes.ok) {
            return await cdnRes.arrayBuffer();
          }
        }
      } catch {}

      const sb = getSupabase();
      const headers = getDropboxSessionHeaders();
      if (!headers) throw new Error('Active ACT session required. Please sign in again.');
      const { data, error } = await sb.functions.invoke(PROXY_FN, {
        body: { action: 'download_file', path: target },
        headers
      });
      if (error) {
        throw new Error(await extractFunctionError(error));
      }
      if (data instanceof Blob) return await data.arrayBuffer();
      if (data instanceof ArrayBuffer) return data;
      throw new Error('Unexpected PDF download response.');
    },

    async startAdminDirectCodeFlow() {
      if (!isAdminUser()) throw new Error('Only Administrators can connect Dropbox.');
      const clientId = (document.getElementById('bpAdminClientIdInput')?.value || bpState.dbxClientId || '').trim();
      if (!clientId) throw new Error('Enter your Dropbox App Key (Client ID) first.');

      SafeStorage.set('bp_dbx_client_id_draft', clientId);
      const verifier = this.generateCodeVerifier();
      const challenge = await this.generateCodeChallenge(verifier);
      try { sessionStorage.setItem('bp_dbx_pkce_verifier', verifier); } catch {}
      SafeStorage.set('bp_dbx_pkce_verifier', verifier);

      const params = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        token_access_type: 'offline'
      });
      window.open(`https://www.dropbox.com/oauth2/authorize?${params.toString()}`, '_blank', 'noopener,noreferrer');
      notify('Dropbox opened in a new tab. Copy the code and paste it here to click Connect.', 'info');
    },

    async startAdminRedirectFlow() {
      if (!isAdminUser()) throw new Error('Only Administrators can connect Dropbox.');
      const clientId = (document.getElementById('bpAdminClientIdInput')?.value || bpState.dbxClientId || '').trim();
      if (!clientId) throw new Error('Enter your Dropbox App Key (Client ID) first.');

      SafeStorage.set('bp_dbx_client_id_draft', clientId);
      const verifier = this.generateCodeVerifier();
      const challenge = await this.generateCodeChallenge(verifier);
      const oauthState = this.generateCodeVerifier().slice(0, 32);
      try {
        sessionStorage.setItem('bp_dbx_pkce_verifier', verifier);
        sessionStorage.setItem('bp_dbx_oauth_state', oauthState);
        sessionStorage.setItem('bp_dbx_used_redirect', 'true');
      } catch {}
      SafeStorage.set('bp_dbx_pkce_verifier', verifier);
      SafeStorage.set('bp_dbx_oauth_state', oauthState);
      SafeStorage.set('bp_dbx_used_redirect', 'true');

      const params = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        redirect_uri: this.getRedirectUri(),
        token_access_type: 'offline',
        state: oauthState
      });
      window.location.href = `https://www.dropbox.com/oauth2/authorize?${params.toString()}`;
    },

    async exchangeAdminCode(code, useRedirectUri = false) {
      if (!isAdminUser()) throw new Error('Only Administrators can connect Dropbox.');
      const cleanCode = String(code || '').trim();
      const sessionToken = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : '';
      const clientId = (
        document.getElementById('bpAdminClientIdInput')?.value ||
        SafeStorage.get('bp_dbx_client_id_draft', '') ||
        bpState.dbxClientId
      ).trim();
      let verifier = '';
      try { verifier = sessionStorage.getItem('bp_dbx_pkce_verifier') || ''; } catch {}
      if (!verifier) verifier = SafeStorage.get('bp_dbx_pkce_verifier', '');

      if (!sessionToken) throw new Error('Active Admin session required. Please sign in again.');
      if (!clientId) throw new Error('Enter your Dropbox App Key (Client ID).');
      if (!cleanCode) throw new Error('Paste the authorization code from Dropbox.');
      if (!verifier) throw new Error('Missing PKCE session. Click "Step 1: Open Dropbox & Get Code" again.');

      const res = await invokeDropboxProxy({
        action: 'exchange_code',
        clientId,
        code: cleanCode,
        codeVerifier: verifier,
        redirectUri: useRedirectUri ? this.getRedirectUri() : '',
        sessionToken
      });

      try {
        sessionStorage.removeItem('bp_dbx_pkce_verifier');
        sessionStorage.removeItem('bp_dbx_oauth_state');
        sessionStorage.removeItem('bp_dbx_used_redirect');
      } catch {}
      SafeStorage.remove('bp_dbx_pkce_verifier');
      SafeStorage.remove('bp_dbx_oauth_state');
      SafeStorage.remove('bp_dbx_used_redirect');
      bpState.pendingRedirectCode = '';
      bpState.dropboxConnected = Boolean(res?.connected);
      bpState.dbxClientId = clientId;
      if (res?.lockedRoot) bpState.lockedRoot = res.lockedRoot;
      bpState.folderCache.clear();
      await this.refreshStatus();
      return true;
    },

    async disconnectAdmin() {
      if (!isAdminUser()) throw new Error('Only Administrators can disconnect Dropbox.');
      const sessionToken = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : '';
      if (!sessionToken) throw new Error('Active Admin session required. Please sign in again.');

      await invokeDropboxProxy({
        action: 'disconnect',
        sessionToken
      });
      bpState.dropboxConnected = false;
      bpState.dbxEntries = [];
      bpState.folderCache.clear();
      updateConnectionBadges();
      renderDropboxEntries();
      return true;
    },

    captureRedirectCodeOnBoot() {
      try {
        const url = new URL(window.location.href);
        const code = url.searchParams.get('code');
        const returnedState = url.searchParams.get('state') || '';
        const err = url.searchParams.get('error_description') || url.searchParams.get('error');
        if (!code && !err) return;

        url.searchParams.delete('code');
        url.searchParams.delete('state');
        url.searchParams.delete('error');
        url.searchParams.delete('error_description');
        window.history.replaceState({}, document.title, url.toString());

        if (code) {
          let expectedState = '';
          try { expectedState = sessionStorage.getItem('bp_dbx_oauth_state') || ''; } catch {}
          if (!expectedState) expectedState = SafeStorage.get('bp_dbx_oauth_state', '');
          if (!expectedState || returnedState !== expectedState) {
            try {
              sessionStorage.removeItem('bp_dbx_oauth_state');
              sessionStorage.removeItem('bp_dbx_pkce_verifier');
              sessionStorage.removeItem('bp_dbx_used_redirect');
            } catch {}
            SafeStorage.remove('bp_dbx_oauth_state');
            SafeStorage.remove('bp_dbx_pkce_verifier');
            SafeStorage.remove('bp_dbx_used_redirect');
            notify('Dropbox OAuth state mismatch — connection rejected for security. Please start again.', 'error');
            return;
          }
          bpState.pendingRedirectCode = code;
          notify('Dropbox redirect code received. Open Admin → Dropbox Blueprints Setup and click Connect to finish.', 'info');
        } else if (err) {
          notify(`Dropbox OAuth error: ${err}`, 'error');
        }
      } catch {}
    }
  };

  // -----------------------------------------------------------------------
  // 6. SUPABASE CALLOUT LINKS & SCANNED-PAGE TRACKING (PAGINATED)
  // -----------------------------------------------------------------------
  const CalloutRepo = {
    toDbRow(link) {
      return {
        id: link.id,
        source_doc_id: link.sourceDocId,
        source_path: link.sourcePath || (link.sourceDocId?.startsWith('dbx_') ? link.sourceDocId.slice(4) : null),
        source_page: Number(link.sourcePage) || 1,
        target_doc_id: link.targetDocId,
        target_path: link.targetPath || (link.targetDocId?.startsWith('dbx_') ? link.targetDocId.slice(4) : null),
        target_doc_name: link.targetDocName || 'Drawing.pdf',
        target_page: Number(link.targetPage) || 1,
        label: link.label || '',
        detail_title: link.detailTitle || '',
        color: link.color || 'blue',
        x: Number(link.x),
        y: Number(link.y),
        w: Number(link.w) || 0.018,
        h: Number(link.h) || 0.026,
        is_auto_scanned: Boolean(link.isAutoScanned),
        updated_at: new Date().toISOString()
      };
    },
    fromDbRow(row) {
      return {
        id: row.id,
        sourceDocId: row.source_doc_id,
        sourcePath: row.source_path || (row.source_doc_id?.startsWith('dbx_') ? row.source_doc_id.slice(4) : ''),
        sourcePage: Number(row.source_page) || 1,
        targetDocId: row.target_doc_id,
        targetPath: row.target_path || (row.target_doc_id?.startsWith('dbx_') ? row.target_doc_id.slice(4) : ''),
        targetDocName: row.target_doc_name || 'Drawing.pdf',
        targetPage: Number(row.target_page) || 1,
        label: row.label || '',
        detailTitle: row.detail_title || '',
        color: row.color || 'blue',
        x: Number(row.x),
        y: Number(row.y),
        w: Number(row.w) || 0.018,
        h: Number(row.h) || 0.026,
        isAutoScanned: Boolean(row.is_auto_scanned)
      };
    },

    async fetchAllLinks() {
      const sb = getSupabase();
      if (!sb || !isAppOnline()) return null;
      const { data, error } = typeof window.fetchAllSupabaseRows === 'function'
        ? await window.fetchAllSupabaseRows(LINKS_TABLE, {
            orders: [{ column: 'updated_at', ascending: false, nullsFirst: false }]
          })
        : await sb.from(LINKS_TABLE).select('*').order('updated_at', { ascending: false });
      if (error) throw error;
      return (data || []).map((r) => this.fromDbRow(r));
    },

    _QUEUE_KEY: 'bp_callout_queue_v1',
    _flushInFlight: false,
    _readQueue() {
      try {
        const raw = localStorage.getItem(this._QUEUE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    },
    _writeQueue(list) {
      try {
        if (!Array.isArray(list) || list.length === 0) localStorage.removeItem(this._QUEUE_KEY);
        else localStorage.setItem(this._QUEUE_KEY, JSON.stringify(list.slice(-150)));
      } catch {}
    },
    _enqueueOp(op) {
      const q = this._readQueue().filter((x) => !(x && x.id === op.id));
      q.push({ ...op, queuedAt: Date.now() });
      this._writeQueue(q);
    },
    async flushPendingQueue() {
      if (this._flushInFlight) return 0;
      const sb = getSupabase();
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!sb || !isAppOnline() || !token) return 0;
      const queue = this._readQueue();
      if (!queue.length) return 0;
      this._flushInFlight = true;
      let synced = 0;
      const remaining = [];
      try {
        for (let i = 0; i < queue.length; i++) {
          const op = queue[i];
          if (!op || !op.id) continue;
          try {
            if (op.type === 'upsert' && op.row) {
              const { data, error } = await sb.rpc('act_upsert_blueprint_callout_links', {
                p_session_token: token,
                p_rows: [op.row]
              });
              if (error || (data && data.ok === false)) {
                const code = String(error?.code || data?.code || '');
                if (!/^(22|23|42)/.test(code)) remaining.push(op);
              } else {
                synced += 1;
              }
            } else if (op.type === 'delete') {
              const { data, error } = await sb.rpc('act_delete_blueprint_callout_link', {
                p_session_token: token,
                p_id: op.id
              });
              if (error || (data && data.ok === false)) {
                const code = String(error?.code || data?.code || '');
                if (!/^(22|23|42)/.test(code)) remaining.push(op);
              } else {
                synced += 1;
              }
            }
          } catch {
            remaining.push(...queue.slice(i));
            break;
          }
        }
        this._writeQueue(remaining);
      } finally {
        this._flushInFlight = false;
      }
      return synced;
    },

    async fetchLinksForDoc(sourceDocId) {
      const sb = getSupabase();
      if (!sb || !isAppOnline()) return null;
      await this.flushPendingQueue().catch(() => {});
      const { data, error } = typeof window.fetchAllSupabaseRows === 'function'
        ? await window.fetchAllSupabaseRows(LINKS_TABLE, {
            filter: (q) => q.eq('source_doc_id', sourceDocId),
            orders: [{ column: 'updated_at', ascending: false, nullsFirst: false }]
          })
        : await sb.from(LINKS_TABLE).select('*').eq('source_doc_id', sourceDocId);
      if (error) throw error;
      const pending = this._readQueue();
      const map = new Map((data || []).map((r) => {
        const mapped = this.fromDbRow(r);
        return [mapped.id, mapped];
      }));
      pending.forEach((op) => {
        if (op.type === 'delete') map.delete(op.id);
        else if (op.type === 'upsert' && op.row && op.row.source_doc_id === sourceDocId) {
          map.set(op.id, this.fromDbRow(op.row));
        }
      });
      return Array.from(map.values());
    },

    async upsertLink(link) {
      const sb = getSupabase();
      const row = this.toDbRow(link);
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!sb || !isAppOnline() || !token) {
        this._enqueueOp({ type: 'upsert', id: row.id, row });
        return false;
      }
      try {
        const { data, error } = await sb.rpc('act_upsert_blueprint_callout_links', {
          p_session_token: token,
          p_rows: [row]
        });
        if (error) throw error;
        if (data && data.ok === false) throw new Error(data.error || 'Failed to save callout link');
        this._writeQueue(this._readQueue().filter((x) => x.id !== row.id));
        return true;
      } catch (err) {
        const isPermDenied = /permission|denied|unauthorized|admin|supervisor/i.test(String(err?.message || ''));
        if (!isPermDenied) {
          this._enqueueOp({ type: 'upsert', id: row.id, row });
        }
        throw err;
      }
    },

    async upsertManyLinks(links) {
      const sb = getSupabase();
      if (!sb || !isAppOnline() || !Array.isArray(links) || links.length === 0) return false;
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      const rows = links.map((l) => this.toDbRow(l));
      for (let i = 0; i < rows.length; i += 100) {
        const slice = rows.slice(i, i + 100);
        const { data, error } = await sb.rpc('act_upsert_blueprint_callout_links', {
          p_session_token: token,
          p_rows: slice
        });
        if (error) throw error;
        if (data && data.ok === false) throw new Error(data.error || 'Failed to save callout links');
      }
      return true;
    },

    async deleteLink(linkId) {
      const sb = getSupabase();
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!sb || !isAppOnline() || !token) {
        this._enqueueOp({ type: 'delete', id: String(linkId) });
        return false;
      }
      try {
        const { data, error } = await sb.rpc('act_delete_blueprint_callout_link', {
          p_session_token: token,
          p_id: linkId
        });
        if (error) throw error;
        if (data && data.ok === false) throw new Error(data.error || 'Failed to delete callout link');
        this._writeQueue(this._readQueue().filter((x) => x.id !== String(linkId)));
        return true;
      } catch (err) {
        const isPermDenied = /permission|denied|unauthorized|admin|supervisor/i.test(String(err?.message || ''));
        if (!isPermDenied) {
          this._enqueueOp({ type: 'delete', id: String(linkId) });
        }
        throw err;
      }
    },

    async deleteAutoScannedForPage(sourceDocId, sourcePage) {
      const sb = getSupabase();
      if (!sb || !isAppOnline()) return false;
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      const { data, error } = await sb.rpc('act_delete_blueprint_auto_links', {
        p_session_token: token,
        p_source_doc_id: sourceDocId,
        p_source_page: Number(sourcePage) || 1
      });
      if (error) throw error;
      if (data && data.ok === false) throw new Error(data.error || 'Failed to clear auto-scanned links');
      return true;
    },

    async hasPageBeenScanned(docId, pageNum) {
      const key = `${docId}::${Number(pageNum) || 1}`;
      if (bpState.scannedPagesCache.has(key)) return true;

      const sb = getSupabase();
      if (!sb || !isAppOnline()) return true;

      const { data, error } = await sb
        .from(SCANNED_PAGES_TABLE)
        .select('doc_id')
        .eq('doc_id', docId)
        .eq('page_number', Number(pageNum) || 1)
        .maybeSingle();

      if (error) {
        return true;
      }
      if (data) {
        bpState.scannedPagesCache.add(key);
        return true;
      }
      return false;
    },

    async markPageScanned({ docId, pageNum, sourcePath, folderPath, scanMethod, linksFound }) {
      const key = `${docId}::${Number(pageNum) || 1}`;
      bpState.scannedPagesCache.add(key);

      const sb = getSupabase();
      if (!sb || !isAppOnline()) return false;
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      const { data, error } = await sb.rpc('act_upsert_blueprint_scanned_page', {
        p_session_token: token,
        p_row: {
          doc_id: docId,
          page_number: Number(pageNum) || 1,
          source_path: sourcePath || null,
          folder_path: folderPath || null,
          scan_method: scanMethod || 'hybrid',
          links_found: Number(linksFound) || 0,
          scanned_by: getActiveUserDisplayName(),
          scanned_at: new Date().toISOString()
        }
      });
      if (error || (data && data.ok === false)) {
        console.warn('Could not record scanned page:', error?.message || data?.error);
        return false;
      }
      return true;
    }
  };

  const MAX_LOCALSTORAGE_CALLOUT_LINKS = 250;

  function persistCalloutLinksLocalCapped() {
    const activeDocId = bpState.activeDoc?.docId || null;
    let list = Array.isArray(bpState.calloutLinks) ? bpState.calloutLinks : [];
    if (list.length > MAX_LOCALSTORAGE_CALLOUT_LINKS) {
      const activeLinks = activeDocId ? list.filter((l) => l && l.sourceDocId === activeDocId) : [];
      const others = activeDocId ? list.filter((l) => l && l.sourceDocId !== activeDocId) : list;
      const room = Math.max(0, MAX_LOCALSTORAGE_CALLOUT_LINKS - activeLinks.length);
      list = [...activeLinks, ...others.slice(-room)];
    }
    SafeStorage.setJSON('prodraw_callout_links', list);
  }

  function mergeLinksIntoState(incomingLinks, replaceSourceDocId = null, skipPersist = false) {
    if (!Array.isArray(incomingLinks)) return;
    const map = new Map();
    bpState.calloutLinks.forEach((l) => {
      if (replaceSourceDocId && l.sourceDocId === replaceSourceDocId) return;
      map.set(l.id, l);
    });
    incomingLinks.forEach((l) => {
      if (l && l.id) map.set(l.id, l);
    });
    bpState.calloutLinks = Array.from(map.values());
    if (!skipPersist) {
      persistCalloutLinksLocalCapped();
    }
  }

  async function syncDocOverlays(docId) {
    if (!docId) return [];
    if (getSupabase() && isAppOnline()) {
      try {
        const remote = await CalloutRepo.fetchLinksForDoc(docId);
        if (Array.isArray(remote)) {
          mergeLinksIntoState(remote, docId);
          ProDrawOfflineDB.saveOverlays(docId, remote).catch(() => {});
          return remote;
        }
      } catch {}
    }
    const cached = await ProDrawOfflineDB.getOverlays(docId);
    if (Array.isArray(cached) && cached.length > 0) {
      mergeLinksIntoState(cached, docId);
      return cached;
    }
    return bpState.calloutLinks.filter((l) => l.sourceDocId === docId);
  }

  function ensureDocMetaRegistered(docId, fallbackLink = null) {
    const existing = bpState.projectFiles.get(docId) || bpState.offlineSets.get(docId);
    if (existing) return existing;

    const dbxPath = fallbackLink?.targetPath || (docId?.startsWith('dbx_') ? docId.slice(4) : '');
    if (!dbxPath) return null;

    const rootLower = getLockedRoot().toLowerCase();
    const pathLower = dbxPath.toLowerCase();
    if (pathLower !== rootLower && !pathLower.startsWith(`${rootLower}/`)) {
      notify('Referenced drawing is outside the permitted folder.', 'warning');
      return null;
    }

    const fileName = fallbackLink?.targetDocName || dbxPath.split('/').pop() || 'Drawing.pdf';
    const synthesized = {
      docId: `dbx_${pathLower}`,
      name: fileName,
      source: 'dropbox',
      dropboxPath: pathLower,
      dropboxDisplayPath: dbxPath,
      size: 0,
      numPages: 1
    };
    bpState.projectFiles.set(synthesized.docId, synthesized);
    return synthesized;
  }

  async function saveDocAndOverlaysOffline(docMeta, includeLinkedTargets = true, { silent = false, retainInRam = true, protectedDocIds = null, skipIfOverBudget = false } = {}) {
    if (!docMeta) return { saved: false };
    requestPersistentDeviceStorage();

    let buf = null;
    if (bpState.memoryBlobs.has(docMeta.docId)) {
      buf = bpState.memoryBlobs.get(docMeta.docId);
    } else {
      buf = await ProDrawOfflineDB.getBlob(docMeta.docId);
      if (!buf) {
        if (docMeta.source === 'dropbox' && docMeta.dropboxPath) {
          if (!isAppOnline()) {
            throw new Error(`"${docMeta.name}" is not saved offline on this device.`);
          }
          buf = await DropboxProxy.downloadFile(docMeta.dropboxPath);
          if (retainInRam) {
            bpState.memoryBlobs.set(docMeta.docId, buf);
          }
        }
      }
    }
    if (!buf) throw new Error(`Could not download "${docMeta.name}".`);

    const docLinks = await syncDocOverlays(docMeta.docId);
    docMeta.isOffline = true;
    docMeta.savedAt = new Date().toISOString();
    if (!docMeta.size && buf.byteLength) docMeta.size = buf.byteLength;

    const saveRes = await ProDrawOfflineDB.saveDocument(docMeta, buf, { protectedDocIds, skipIfOverBudget });
    if (saveRes && saveRes.saved === false) {
      docMeta.isOffline = false;
      return saveRes;
    }
    await ProDrawOfflineDB.saveOverlays(docMeta.docId, docLinks);
    bpState.offlineSets.set(docMeta.docId, docMeta);
    bpState.projectFiles.set(docMeta.docId, docMeta);

    let linkedSaved = 0;
    if (includeLinkedTargets && docLinks.length > 0) {
      const uniqueTargets = new Map();
      docLinks.forEach((l) => {
        if (l.targetDocId && l.targetDocId !== docMeta.docId && !bpState.offlineSets.has(l.targetDocId)) {
          uniqueTargets.set(l.targetDocId, l);
        }
      });
      for (const [targetId, linkRef] of uniqueTargets.entries()) {
        try {
          const targetMeta = ensureDocMetaRegistered(targetId, linkRef);
          if (targetMeta) {
            await saveDocAndOverlaysOffline(targetMeta, false, { silent: true, retainInRam: false, protectedDocIds });
            linkedSaved += 1;
          }
        } catch {}
      }
    }

    if (!silent) {
      const suffix = linkedSaved > 0
        ? ` + ${linkedSaved} linked sheet(s) & overlays saved offline`
        : ` & ${docLinks.length} overlay(s) saved offline`;
      notify(`"${docMeta.name}"${suffix}`, 'success');
    }
    return saveRes || { saved: true };
  }

  async function removeDocAndOverlaysOffline(docId, { silent = false } = {}) {
    const meta = bpState.projectFiles.get(docId) || bpState.offlineSets.get(docId);
    await ProDrawOfflineDB.removeDocument(docId);
    if (meta) meta.isOffline = false;
    bpState.offlineSets.delete(docId);
    if (!silent) {
      notify(`Removed "${meta?.name || 'drawing'}" from offline cache`, 'info');
    }
  }

  async function removeFolderOffline(folderPath, folderLabel) {
    const docs = getOfflineDocsInFolder(folderPath);
    if (docs.length === 0) return;
    const totalBytes = docs.reduce((s, d) => s + (Number(d.size) || 0), 0);
    const ok = confirm(
      `Remove offline folder "${folderLabel}" from this device?\n\nDocuments: ${docs.length} PDF(s)\nSpace Freed: ${formatBytes(totalBytes)}`
    );
    if (!ok) return;

    for (const d of docs) {
      await removeDocAndOverlaysOffline(d.docId, { silent: true });
    }
    notify(`Removed ${docs.length} offline PDF(s) (${formatBytes(totalBytes)}) from this device`, 'info');
    renderOfflineModalList();
    renderDropboxEntries();
    updateViewerHeaderBar();
  }

  // -----------------------------------------------------------------------
  // 6B. RECURSIVE WHOLE-FOLDER OFFLINE DOWNLOAD (WITH UNIFORM CONFIRM MODAL)
  // -----------------------------------------------------------------------
  function ensureFolderOfflineModal() {
    let modal = document.getElementById('bpFolderOfflineModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'bpFolderOfflineModal';
    modal.className =
      'hidden fixed inset-0 z-[72] bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-3 text-slate-900';
    modal.innerHTML = `
      <div class="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden flex flex-col">
        <div class="px-4 py-3 bg-slate-900 text-white flex items-center justify-between gap-2">
          <div class="min-w-0">
            <h3 id="bpFolderOfflineTitle" class="font-bold text-sm truncate">Download Folder Offline</h3>
            <p id="bpFolderOfflinePathSub" class="text-[11px] text-slate-400 font-mono truncate"></p>
          </div>
          <button id="bpFolderOfflineCloseX" type="button" aria-label="Close"
            class="text-slate-400 hover:text-white p-1 rounded-lg">✕</button>
        </div>
        <div id="bpFolderOfflineBody" class="p-4 space-y-3.5 text-xs"></div>
      </div>
    `;
    document.body.appendChild(modal);

    const cancelOrClose = () => {
      if (bpState.folderSyncOp && !bpState.folderSyncOp.done) {
        bpState.folderSyncOp.cancelled = true;
      }
      modal.classList.add('hidden');
    };

    modal.addEventListener('click', (e) => {
      if (e.target === modal) cancelOrClose();
    });
    document.getElementById('bpFolderOfflineCloseX').onclick = cancelOrClose;
    return modal;
  }

  async function collectFolderPdfsRecursive(rootFolderPath, token, onScanUpdate) {
    const startPath = clampPath(rootFolderPath);
    const visited = new Set();
    const queue = [startPath];
    const pdfMetas = [];
    const seenDocIds = new Set();
    let foldersScanned = 0;
    let totalBytes = 0;

    while (queue.length > 0) {
      if (token.cancelled) return { cancelled: true, pdfMetas, foldersScanned, totalBytes };

      const batch = [];
      while (queue.length > 0 && batch.length < 3) {
        const next = queue.shift();
        const key = next.toLowerCase();
        if (!visited.has(key)) {
          visited.add(key);
          batch.push(next);
        }
      }
      if (batch.length === 0) break;

      const results = await Promise.all(
        batch.map(async (dirPath) => {
          const entries = await DropboxProxy.listFolder(dirPath);
          registerProjectSiblingFiles(entries, dirPath);
          return { dirPath, entries };
        })
      );

      for (const { entries } of results) {
        foldersScanned += 1;
        for (const entry of entries) {
          if (entry['.tag'] === 'folder') {
            const subPath = clampPath(entry.path_display || entry.path_lower);
            if (!visited.has(subPath.toLowerCase())) {
              queue.push(subPath);
            }
          } else if (entry['.tag'] === 'file' && String(entry.name || '').toLowerCase().endsWith('.pdf')) {
            const pLower = String(entry.path_lower || '').toLowerCase();
            const docId = `dbx_${pLower}`;
            if (seenDocIds.has(docId)) continue;
            seenDocIds.add(docId);
            const meta = bpState.projectFiles.get(docId) || {
              docId,
              name: entry.name,
              source: 'dropbox',
              dropboxPath: pLower,
              dropboxDisplayPath: entry.path_display || entry.path_lower,
              size: Number(entry.size) || 0,
              numPages: 1
            };
            if (!meta.size && entry.size) meta.size = Number(entry.size) || 0;
            pdfMetas.push(meta);
            totalBytes += Number(meta.size) || 0;
          }
        }
      }

      if (typeof onScanUpdate === 'function') {
        onScanUpdate({ foldersScanned, queued: queue.length, pdfCount: pdfMetas.length, totalBytes });
      }
    }

    pdfMetas.sort((a, b) =>
      String(a.dropboxDisplayPath || a.name).localeCompare(String(b.dropboxDisplayPath || b.name), undefined, {
        numeric: true,
        sensitivity: 'base'
      })
    );

    return { cancelled: false, pdfMetas, foldersScanned, totalBytes };
  }

  async function startFolderOfflineDownloadFlow(folderPath, folderName) {
    if (!isAppOnline()) {
      notify('Connect to the internet to download folders for offline use.', 'warning');
      return;
    }

    const targetPath = clampPath(folderPath);
    const displayName = folderName || targetPath.split('/').filter(Boolean).pop() || getLockedRoot();

    const modal = ensureFolderOfflineModal();
    const titleEl = document.getElementById('bpFolderOfflineTitle');
    const pathEl = document.getElementById('bpFolderOfflinePathSub');
    const bodyEl = document.getElementById('bpFolderOfflineBody');

    if (titleEl) titleEl.textContent = `Download "${displayName}" Offline`;
    if (pathEl) pathEl.textContent = targetPath;

    const token = { cancelled: false, done: false };
    bpState.folderSyncOp = token;

    const renderScanning = (info) => {
      bodyEl.innerHTML = `
        <div class="py-4 text-center space-y-2.5">
          <div class="w-7 h-7 mx-auto border-2 border-sky-600 border-t-transparent rounded-full animate-spin"></div>
          <div class="text-xs font-bold text-slate-900">Scanning folder and subfolders...</div>
          <div class="text-[11px] font-mono text-slate-500">
            ${info.foldersScanned} folder(s) scanned • ${info.pdfCount} PDF(s) found (${formatBytes(info.totalBytes)})
          </div>
        </div>
        <div class="flex justify-end pt-1 border-t border-slate-200">
          <button id="bpFolderOfflineCancelBtn" type="button"
            class="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs">
            Cancel
          </button>
        </div>
      `;
      document.getElementById('bpFolderOfflineCancelBtn').onclick = () => {
        token.cancelled = true;
        modal.classList.add('hidden');
      };
    };

    renderScanning({ foldersScanned: 0, queued: 1, pdfCount: 0, totalBytes: 0 });
    modal.classList.remove('hidden');

    let scan;
    try {
      scan = await collectFolderPdfsRecursive(targetPath, token, renderScanning);
    } catch (err) {
      token.done = true;
      bodyEl.innerHTML = `
        <div class="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">
          Error scanning folder: ${escapeHtml(err.message)}
        </div>
        <div class="flex justify-end">
          <button id="bpFolderOfflineCancelBtn" type="button"
            class="px-3.5 py-2 rounded-xl bg-slate-900 text-white font-bold text-xs">Close</button>
        </div>
      `;
      document.getElementById('bpFolderOfflineCancelBtn').onclick = () => modal.classList.add('hidden');
      return;
    }

    if (scan.cancelled) {
      token.done = true;
      modal.classList.add('hidden');
      return;
    }

    const allPdfs = scan.pdfMetas;
    const toDownload = allPdfs.filter((m) => !bpState.offlineSets.has(m.docId));
    const alreadyOfflineCount = allPdfs.length - toDownload.length;
    const downloadBytes = toDownload.reduce((s, m) => s + (Number(m.size) || 0), 0);
    const deviceBudget = await ProDrawOfflineDB._getByteBudget();
    const exceedsBudget = downloadBytes > deviceBudget;
    const largeWarning = !exceedsBudget && downloadBytes > 150 * 1024 * 1024;

    if (allPdfs.length === 0) {
      token.done = true;
      bodyEl.innerHTML = `
        <div class="p-3.5 rounded-xl bg-slate-100 border border-slate-200 text-slate-700 text-xs text-center">
          No PDF drawings were found inside <strong>${escapeHtml(displayName)}</strong> or its subfolders.
        </div>
        <div class="flex justify-end">
          <button id="bpFolderOfflineCancelBtn" type="button"
            class="px-3.5 py-2 rounded-xl bg-slate-900 text-white font-bold text-xs">Close</button>
        </div>
      `;
      document.getElementById('bpFolderOfflineCancelBtn').onclick = () => modal.classList.add('hidden');
      return;
    }

    // Uniform confirmation prompt (identical layout for single folders or massive nested trees)
    bodyEl.innerHTML = `
      <div class="grid grid-cols-2 gap-2.5">
        <div class="p-3 rounded-xl bg-slate-100 border border-slate-200">
          <div class="text-[10px] font-bold uppercase tracking-wider text-slate-500">Documents to Download</div>
          <div class="text-xl font-extrabold font-mono text-slate-900 mt-0.5">${toDownload.length} <span class="text-xs font-bold text-slate-600">PDF${toDownload.length === 1 ? '' : 's'}</span></div>
        </div>
        <div class="p-3 rounded-xl bg-slate-100 border border-slate-200">
          <div class="text-[10px] font-bold uppercase tracking-wider text-slate-500">Overall Download Size</div>
          <div class="text-xl font-extrabold font-mono text-sky-700 mt-0.5">${escapeHtml(formatBytes(downloadBytes))}</div>
        </div>
      </div>

      <div class="text-[11px] text-slate-600 space-y-1">
        <div>
          Includes <strong>${scan.foldersScanned}</strong> folder${scan.foldersScanned === 1 ? '' : 's'} (${allPdfs.length} total PDF${allPdfs.length === 1 ? '' : 's'})${
            alreadyOfflineCount > 0 ? ` • <strong>${alreadyOfflineCount}</strong> already saved on this device` : ''
          }.
        </div>
        <div>Saved strictly to this device (cache budget: <strong>${escapeHtml(formatBytes(deviceBudget))}</strong>) with folder structure &amp; callout links preserved for offline browsing.</div>
      </div>

      ${
        exceedsBudget
          ? `<div class="p-2.5 rounded-xl bg-rose-50 border border-rose-300 text-rose-900 text-[11px] font-semibold">
              Folder size (${escapeHtml(formatBytes(downloadBytes))}) exceeds this device's offline blueprint cache budget (${escapeHtml(formatBytes(deviceBudget))}). Download will save as many sheets as fit without evicting earlier sheets in this folder — consider downloading individual subfolders instead.
            </div>`
          : largeWarning
          ? `<div class="p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 text-[11px] font-semibold">
              Large download (${escapeHtml(formatBytes(downloadBytes))}) — Wi-Fi recommended.
            </div>`
          : ''
      }

      <div class="flex items-center justify-between gap-2 pt-2 border-t border-slate-200">
        ${
          alreadyOfflineCount > 0
            ? `<button id="bpFolderOfflineRemoveBtn" type="button"
                class="px-3 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-bold text-xs">
                Remove Offline
              </button>`
            : '<span></span>'
        }
        <div class="flex items-center gap-2">
          <button id="bpFolderOfflineCancelBtn" type="button"
            class="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs">
            ${toDownload.length === 0 ? 'Close' : 'Cancel'}
          </button>
          ${
            toDownload.length > 0
              ? `<button id="bpFolderOfflineConfirmBtn" type="button"
                  class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs shadow-sm">
                  Download ${toDownload.length} PDF${toDownload.length === 1 ? '' : 's'}
                </button>`
              : ''
          }
        </div>
      </div>
    `;

    document.getElementById('bpFolderOfflineCancelBtn').onclick = () => {
      token.done = true;
      modal.classList.add('hidden');
    };

    const removeBtn = document.getElementById('bpFolderOfflineRemoveBtn');
    if (removeBtn) {
      removeBtn.onclick = async () => {
        token.done = true;
        modal.classList.add('hidden');
        await removeFolderOffline(targetPath, displayName);
      };
    }

    const confirmBtn = document.getElementById('bpFolderOfflineConfirmBtn');
    if (!confirmBtn) {
      token.done = true;
      return;
    }

    confirmBtn.onclick = async () => {
      requestPersistentDeviceStorage();
      let completed = 0;
      let downloadedBytes = 0;
      let failedCount = 0;
      let budgetStopped = false;
      let activeName = toDownload[0]?.name || '';
      const batchProtectedIds = new Set(allPdfs.map((m) => m.docId).filter(Boolean));

      const renderProgress = () => {
        const pct = toDownload.length > 0 ? Math.round((completed / toDownload.length) * 100) : 100;
        bodyEl.innerHTML = `
          <div class="space-y-2.5">
            <div class="flex items-center justify-between text-xs font-bold text-slate-900">
              <span>Downloading ${completed} of ${toDownload.length} PDFs...</span>
              <span class="font-mono text-sky-700">${pct}%</span>
            </div>
            <div class="w-full h-2.5 rounded-full bg-slate-200 overflow-hidden">
              <div class="h-full bg-emerald-500 transition-all duration-150" style="width:${pct}%"></div>
            </div>
            <div class="flex items-center justify-between gap-2 text-[11px] font-mono text-slate-500">
              <span class="truncate">${escapeHtml(activeName)}</span>
              <span class="shrink-0">${formatBytes(downloadedBytes)} / ${formatBytes(downloadBytes)}</span>
            </div>
          </div>
          <div class="flex justify-end pt-2 border-t border-slate-200">
            <button id="bpFolderOfflineCancelBtn" type="button"
              class="px-3.5 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-bold text-xs">
              Cancel Download
            </button>
          </div>
        `;
        document.getElementById('bpFolderOfflineCancelBtn').onclick = () => {
          token.cancelled = true;
        };
      };

      renderProgress();

      let cursor = 0;
      const workerCount = Math.min(2, toDownload.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < toDownload.length && !token.cancelled && !budgetStopped) {
          const meta = toDownload[cursor++];
          activeName = meta.name;
          renderProgress();
          try {
            const res = await saveDocAndOverlaysOffline(meta, false, {
              silent: true,
              retainInRam: false,
              protectedDocIds: batchProtectedIds,
              skipIfOverBudget: true
            });
            if (res && res.skippedBudget) {
              budgetStopped = true;
              failedCount += 1;
              break;
            }
            downloadedBytes += Number(meta.size) || 0;
          } catch (err) {
            failedCount += 1;
            const isQuota = err && (err.name === 'QuotaExceededError' || /quota|storage full|space/i.test(String(err.message || '')));
            if (isQuota) budgetStopped = true;
            console.warn(`Failed offline download for ${meta.name}:`, err);
          }
          completed += 1;
          renderProgress();
        }
      });

      await Promise.all(workers);
      token.done = true;
      modal.classList.add('hidden');

      renderDropboxEntries();
      renderOfflineModalList();
      updateViewerHeaderBar();

      const savedOk = completed - failedCount;
      if (budgetStopped) {
        notify(`Offline blueprint cache limit (${formatBytes(deviceBudget)}) reached — saved ${savedOk} PDF(s) without overwriting earlier sheets.`, 'warning');
      } else if (token.cancelled) {
        notify(`Download cancelled — ${savedOk} PDF(s) saved offline.`, 'info');
      } else if (failedCount > 0) {
        notify(`Saved ${savedOk} PDF(s) offline (${failedCount} failed — tap folder again to retry).`, 'warning');
      } else {
        notify(`Saved "${displayName}" offline (${savedOk} PDF${savedOk === 1 ? '' : 's'} • ${formatBytes(downloadedBytes)})`, 'success');
      }
    };
  }

  // -----------------------------------------------------------------------
  // 7. SERVER-PROXIED GEMINI CALLOUT SCANNER (ROUTES VIA `gemini-proxy`)
  // -----------------------------------------------------------------------
 async function callGeminiForBlueprints(contents) {
    if (typeof callGeminiWithFallback !== 'function') {
      return {
        ok: false,
        errorReason: 'Server Gemini proxy (callGeminiWithFallback) is not available.'
      };
    }

    const pref = getBlueprintModelPreference();
    const proxyOpts = { strictHydrogen: false };
    if (pref && pref !== 'auto') {
      proxyOpts.preferredModel = pref;
      proxyOpts.model = pref;
    }

    const buildPayload = ({ includeSchema, includeThinkingCap }) => {
      const generationConfig = {
        temperature: 0,
        responseMimeType: 'application/json',
        maxOutputTokens: 16384
      };
      if (includeSchema) {
        generationConfig.responseSchema = CALLOUT_RESPONSE_SCHEMA;
      }
      if (includeThinkingCap) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }
      return { contents, generationConfig };
    };

    try {
      let res = await callGeminiWithFallback(
        buildPayload({ includeSchema: true, includeThinkingCap: true }),
        proxyOpts
      );

      if (!res?.ok && /thinking|budget|400|invalid/i.test(String(res?.errorReason || ''))) {
        res = await callGeminiWithFallback(
          buildPayload({ includeSchema: true, includeThinkingCap: false }),
          proxyOpts
        );
      }

      if (!res?.ok && /schema|400|invalid/i.test(String(res?.errorReason || ''))) {
        res = await callGeminiWithFallback(
          buildPayload({ includeSchema: false, includeThinkingCap: false }),
          proxyOpts
        );
      }

      if (res?.ok && res.data?.candidates?.length) {
        const modelUsed = res.modelUsed || res.model || 'gemini-proxy';
        bpState.cachedBlueprintModel = modelUsed;
        return { ok: true, data: res.data, modelUsed };
      }

      return {
        ok: false,
        errorReason: res?.errorReason || 'Server Gemini proxy failed for blueprint scan.'
      };
    } catch (err) {
      return {
        ok: false,
        errorReason: err?.message || 'Blueprint AI scan request failed.'
      };
    }
  }
  function extractSheetCodesFromFilename(filename) {
    const base = String(filename || '').replace(/\.pdf$/i, '').trim();
    const codes = new Set();

    const sheetRegex = /(?:^|[^A-Z0-9])([A-Z]{1,3}[-.\s]?\d{1,3}(?:[.\-]\d{1,3})?[A-Z]?)(?=$|[^A-Z0-9])/gi;
    let m;
    while ((m = sheetRegex.exec(base)) !== null) {
      const canon = canonicalSheetCode(m[1]);
      if (canon.length >= 2 && /[A-Z]/.test(canon) && /\d/.test(canon) && !IGNORED_SHEET_TOKENS.has(canon)) {
        codes.add(canon);
        if (/\.\d+$/.test(canon)) {
          codes.add(canon.replace(/\.0+$/, '.0'));
        }
      }
    }

    const leadToken = base.split(/[\s_]+|\s+-\s+/)[0] || '';
    const leadCanon = canonicalSheetCode(leadToken);
    if (leadCanon.length >= 2 && !IGNORED_SHEET_TOKENS.has(leadCanon)) {
      if (/[A-Z]/.test(leadCanon) && /\d/.test(leadCanon)) {
        codes.add(leadCanon);
      } else if (/^\d{2,4}(?:\.\d+)?$/.test(leadCanon)) {
        codes.add(`NUM:${leadCanon}`);
      }
    }

    return Array.from(codes);
  }

  function buildSiblingSheetIndex(activeDocMeta, siblingDocs) {
    const selfCodes = new Set(extractSheetCodesFromFilename(activeDocMeta.name));
    const codeToDoc = new Map();
    const numericToDoc = new Map();
    const filenameToDoc = new Map();

    siblingDocs.forEach((doc) => {
      if (!doc || doc.docId === activeDocMeta.docId) return;
      filenameToDoc.set(doc.name.toLowerCase(), doc);
      filenameToDoc.set(normalizeSheetToken(doc.name.replace(/\.pdf$/i, '')), doc);

      const codes = extractSheetCodesFromFilename(doc.name);
      codes.forEach((c) => {
        if (selfCodes.has(c)) return;
        if (c.startsWith('NUM:')) {
          const num = c.slice(4);
          if (!numericToDoc.has(num)) numericToDoc.set(num, doc);
        } else if (!codeToDoc.has(c)) {
          codeToDoc.set(c, doc);
        }
      });
    });

    return { selfCodes, codeToDoc, numericToDoc, filenameToDoc, siblingDocs };
  }

  function resolveSheetCodeToSibling(rawSheetCode, siblingIndex, allowNumericOnly = false) {
    const canon = canonicalSheetCode(rawSheetCode);
    if (!canon || siblingIndex.selfCodes.has(canon)) return null;

    if (siblingIndex.codeToDoc.has(canon)) {
      return siblingIndex.codeToDoc.get(canon);
    }
    if (/\.\d+$/.test(canon)) {
      const normalizedZero = canon.replace(/\.0+$/, '.0');
      if (siblingIndex.codeToDoc.has(normalizedZero)) {
        return siblingIndex.codeToDoc.get(normalizedZero);
      }
    }
    if (allowNumericOnly && /^\d{2,4}(?:\.\d+)?$/.test(canon) && siblingIndex.numericToDoc.has(canon)) {
      return siblingIndex.numericToDoc.get(canon);
    }
    return null;
  }

  function isLikelyTitleBlockPosition(x, y) {
    if (x > 0.80 && y > 0.80) return true;
    if (x > 0.92) return true;
    return false;
  }

  function normalizeHotspotBox(x, y, w, h) {
    const MIN_W = 0.016;
    const MIN_H = 0.022;
    const MAX_W = 0.085;
    const MAX_H = 0.085;

    const cx = x + w / 2;
    const cy = y + h / 2;
    const finalW = Math.min(MAX_W, Math.max(MIN_W, w + 0.004));
    const finalH = Math.min(MAX_H, Math.max(MIN_H, h + 0.005));

    return {
      x: Math.max(0, Math.min(1 - finalW, cx - finalW / 2)),
      y: Math.max(0, Math.min(1 - finalH, cy - finalH / 2)),
      w: finalW,
      h: finalH
    };
  }

  function deduplicateDetections(candidates, existingManualLinks) {
    const accepted = [];
    const dist = (a, b) => Math.hypot((a.x + a.w / 2) - (b.x + b.w / 2), (a.y + a.h / 2) - (b.y + b.h / 2));

    for (const c of candidates) {
      const hitsManual = existingManualLinks.some((m) => dist(c, m) < 0.024);
      if (hitsManual) continue;

      const dup = accepted.find((a) => a.targetDoc.docId === c.targetDoc.docId && dist(a, c) < 0.032);
      if (dup) {
        if (c.label.includes('/') && !dup.label.includes('/')) {
          dup.label = c.label;
          if (c.detailTitle && !dup.detailTitle) dup.detailTitle = c.detailTitle;
        }
        continue;
      }
      accepted.push(c);
    }
    return accepted;
  }

  async function scanPageVectorText(page, siblingIndex) {
    const unscaled = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();
    const rawItems = textContent?.items || [];
    if (rawItems.length < 5) {
      return { hasVectorText: false, detections: [] };
    }

    const items = [];
    for (const item of rawItems) {
      const str = String(item.str || '').trim();
      if (!str || !Array.isArray(item.transform) || item.transform.length < 6) continue;

      const tx = pdfjsLib.Util.transform(unscaled.transform, item.transform);
      const fontH = Math.hypot(tx[2], tx[3]) || Math.abs(item.height) || 10;
      const textW = item.width && item.width > 0 ? item.width : Math.max(fontH * 0.58 * str.length, 8);
      const angle = Math.atan2(tx[1], tx[0]);
      const isVertical = Math.abs(Math.sin(angle)) > 0.65;

      let vx, vy, vw, vh;
      if (isVertical) {
        vw = fontH * 1.15;
        vh = textW;
        vx = tx[4] - vw / 2;
        vy = tx[5] - (Math.sin(angle) < 0 ? vh : 0);
      } else {
        vw = textW;
        vh = fontH * 1.15;
        vx = tx[4];
        vy = tx[5] - fontH;
      }

      const x = Math.max(0, Math.min(1, vx / (unscaled.width || 1)));
      const y = Math.max(0, Math.min(1, vy / (unscaled.height || 1)));
      const w = Math.max(0.002, Math.min(0.4, vw / (unscaled.width || 1)));
      const h = Math.max(0.003, Math.min(0.2, vh / (unscaled.height || 1)));

      items.push({ str, x, y, w, h, cx: x + w / 2, cy: y + h / 2 });
    }

    const detections = [];
    const inlineFractionRe = /\b([A-Z0-9]{1,3})\s*\/\s*([A-Z]{1,3}[-.\s]?\d{1,3}(?:[.\-]\d{1,3})?[A-Z]?|\d{2,4}(?:\.\d+)?)\b/gi;
    const standaloneSheetRe = /(?:^|[^A-Z0-9])([A-Z]{1,3}[-.\s]?\d{1,3}(?:[.\-]\d{1,3})?[A-Z]?)(?=$|[^A-Z0-9])/gi;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      let matchedInline = false;

      inlineFractionRe.lastIndex = 0;
      let fm;
      while ((fm = inlineFractionRe.exec(it.str)) !== null) {
        const detailNum = fm[1].toUpperCase();
        const sheetRaw = fm[2].toUpperCase();
        const targetDoc = resolveSheetCodeToSibling(sheetRaw, siblingIndex, true);
        if (!targetDoc) continue;

        matchedInline = true;
        const box = normalizeHotspotBox(it.x, it.y, it.w, it.h);
        detections.push({
          ...box,
          label: `${detailNum}/${canonicalSheetCode(sheetRaw)}`,
          detailTitle: 'Auto-linked callout',
          targetDoc
        });
      }
      if (matchedInline) continue;

      if (isLikelyTitleBlockPosition(it.x, it.y)) continue;

      standaloneSheetRe.lastIndex = 0;
      let sm;
      while ((sm = standaloneSheetRe.exec(it.str)) !== null) {
        const sheetRaw = sm[1].toUpperCase();
        const targetDoc = resolveSheetCodeToSibling(sheetRaw, siblingIndex, false);
        if (!targetDoc) continue;

        let detailAbove = null;
        for (let j = 0; j < items.length; j++) {
          if (i === j) continue;
          const cand = items[j];
          if (!/^[A-Z0-9]{1,3}$/i.test(cand.str)) continue;
          const dx = Math.abs(cand.cx - it.cx);
          const dy = it.cy - cand.cy;
          const maxDx = Math.max(it.w * 0.9, 0.015);
          const maxDy = Math.max(it.h * 3.2, 0.025);
          if (dx <= maxDx && dy > 0.002 && dy <= maxDy) {
            detailAbove = cand;
            break;
          }
        }

        let bx = it.x;
        let by = it.y;
        let bw = it.w;
        let bh = it.h;
        let label = canonicalSheetCode(sheetRaw);

        if (detailAbove) {
          bx = Math.min(it.x, detailAbove.x);
          by = Math.min(it.y, detailAbove.y);
          const maxX = Math.max(it.x + it.w, detailAbove.x + detailAbove.w);
          const maxY = Math.max(it.y + it.h, detailAbove.y + detailAbove.h);
          bw = maxX - bx;
          bh = maxY - by;
          label = `${detailAbove.str.toUpperCase()}/${label}`;
        }

        const box = normalizeHotspotBox(bx, by, bw, bh);
        detections.push({
          ...box,
          label,
          detailTitle: 'Auto-linked callout',
          targetDoc
        });
      }
    }

    return { hasVectorText: items.length >= 15, detections };
  }

  function tryRecoverPartialCalloutsJson(rawText) {
    const cleaned = String(rawText || '').replace(/```json|```/gi, '').trim();
    if (!cleaned) return null;
    try {
      const direct = JSON.parse(cleaned.match(/\{[\s\S]*\}/)?.[0] || cleaned);
      if (direct && typeof direct === 'object') return direct;
    } catch {}

    // Partial recovery if MAX_TOKENS truncated the trailing array bracket
    const arrStart = cleaned.indexOf('"callouts"');
    if (arrStart < 0) return null;
    const bracketIdx = cleaned.indexOf('[', arrStart);
    if (bracketIdx < 0) return null;
    const slice = cleaned.slice(bracketIdx + 1);
    const recovered = [];
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let objStart = -1;

    for (let i = 0; i < slice.length; i++) {
      const ch = slice[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        if (depth === 0) objStart = i;
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0 && objStart >= 0) {
          try {
            const parsedObj = JSON.parse(slice.slice(objStart, i + 1));
            if (parsedObj && typeof parsedObj === 'object') recovered.push(parsedObj);
          } catch {}
          objStart = -1;
        }
      }
    }

    return recovered.length > 0 ? { callouts: recovered, _partialRecovered: true } : null;
  }

  async function scanPageGeminiVisionTiled(page, siblingIndex, onProgress, shouldAbort = null) {
    if (typeof callGeminiWithFallback !== 'function') {
      return {
        ok: false,
        reason: 'Server Gemini proxy (callGeminiWithFallback) is not available.',
        detections: [],
        failedTiles: [],
        modelUsed: ''
      };
    }

    const isAborted = () => Boolean(typeof shouldAbort === 'function' && shouldAbort());
    if (isAborted()) {
      return { ok: false, aborted: true, reason: 'Scan cancelled', detections: [], failedTiles: [], modelUsed: '' };
    }

    const siblingCatalog = siblingIndex.siblingDocs.map((doc) => ({
      filename: doc.name,
      codes: extractSheetCodesFromFilename(doc.name).map((c) => c.replace(/^NUM:/, ''))
    }));

    const isCoarseMobile = isMobileBlueprintViewport();
    const unscaled = page.getViewport({ scale: 1 });
    const aspectRatio = unscaled.width / Math.max(1, unscaled.height);
    const isDenseSheet = aspectRatio >= 1.32 || unscaled.width >= 1800 || siblingCatalog.length >= 12;

    const iosDevice = isIosMobileDevice();
    const maxDim = iosDevice ? 2048 : (isCoarseMobile ? 2400 : (isDenseSheet ? 3400 : 3000));
    const maxPixels = iosDevice ? 4000000 : (isCoarseMobile ? 5500000 : 10000000);
    const renderScale = Math.min(
      2.6,
      maxDim / Math.max(1, Math.max(unscaled.width, unscaled.height)),
      Math.sqrt(maxPixels / Math.max(1, unscaled.width * unscaled.height))
    );
    const vp = page.getViewport({ scale: Math.max(0.1, renderScale) });

    const fullCanvas = document.createElement('canvas');
    fullCanvas.width = Math.max(1, Math.floor(vp.width));
    fullCanvas.height = Math.max(1, Math.floor(vp.height));
    const fullCtx = fullCanvas.getContext('2d', { alpha: false });
    if (!fullCtx) {
      releaseBpCanvas(fullCanvas);
      return { ok: false, reason: 'Low device memory — could not allocate canvas for callout scan.', detections: [], failedTiles: [], modelUsed: '' };
    }
    try {
      await page.render({ canvasContext: fullCtx, viewport: vp }).promise;
    } catch (renderErr) {
      releaseBpCanvas(fullCanvas);
      return { ok: false, reason: `Could not render page for scan: ${renderErr?.message || renderErr}`, detections: [], failedTiles: [], modelUsed: '' };
    }

    const overlap = 0.08;
    const cols = isDenseSheet ? 3 : 2;
    const rows = 2;
    const tiles = [];
    const rowLabels = ['Top', 'Bottom'];
    const colLabels = cols === 3 ? ['Left', 'Center', 'Right'] : ['Left', 'Right'];

    for (let r = 0; r < rows; r++) {
      const y0 = r === 0 ? 0 : Math.max(0, (r / rows) - overlap / 2);
      const y1 = r === rows - 1 ? 1 : Math.min(1, ((r + 1) / rows) + overlap / 2);
      for (let c = 0; c < cols; c++) {
        const x0 = c === 0 ? 0 : Math.max(0, (c / cols) - overlap / 2);
        const x1 = c === cols - 1 ? 1 : Math.min(1, ((c + 1) / cols) + overlap / 2);
        tiles.push({
          name: `${rowLabels[r]}-${colLabels[c]}`,
          x0,
          y0,
          x1,
          y1,
          depth: 0
        });
      }
    }

    const catalogText = siblingCatalog
      .map((s) => `- "${s.filename}" (sheet codes: ${s.codes.join(', ') || 'filename match'})`)
      .join('\n');

    const promptText = `You are an expert construction blueprint callout detector inspecting a cropped section of an architectural, structural, or civil drawing.
Locate EVERY detail callout bubble, section cut bubble, elevation marker, enlarged plan callout, or sheet reference note (e.g. "3/S2.0", stacked circle with "3" over "S2.0", "SEE SHEET S2.1") that points to one of the sibling PDF drawings in the same folder listed below.

VALID TARGET DRAWINGS IN THIS FOLDER (ONLY return callouts that match one of these exact filenames):
${catalogText}

STRICT RULES:
1. Ignore the drawing's own title block, revision table, and general sheet index tables.
2. Only return callouts whose referenced sheet number matches one of the valid target drawings listed above. Do NOT invent filenames.
3. For each callout, provide a tight bounding box [ymin, xmin, ymax, xmax] scaled 0 to 1000 relative to THIS image crop, centered directly on the callout bubble or reference text.
4. Keep detail_title short (e.g., "Wall Footing Section") or empty string if none is printed nearby.
5. Return ONLY JSON matching the response schema (empty "callouts" array if none are present in this crop).`;

    const detections = [];
    const failedTiles = [];
    let completedTiles = 0;
    let totalPlannedTiles = tiles.length;
    let succeededTiles = 0;
    let modelUsed = '';
    let lastErrorReason = '';
    let fatalAuthOrQuota = false;

    const extractCalloutsFromTile = (callouts, tile) => {
      for (const c of callouts) {
        if (!Array.isArray(c.box_2d) || c.box_2d.length !== 4) continue;
        const [rawY1, rawX1, rawY2, rawX2] = c.box_2d.map(Number);
        if ([rawY1, rawX1, rawY2, rawX2].some((n) => isNaN(n))) continue;
        const ymin = Math.min(rawY1, rawY2);
        const ymax = Math.max(rawY1, rawY2);
        const xmin = Math.min(rawX1, rawX2);
        const xmax = Math.max(rawX1, rawX2);

        const fnameLower = String(c.target_filename || '').trim().toLowerCase();
        let targetDoc =
          siblingIndex.filenameToDoc.get(fnameLower) ||
          siblingIndex.filenameToDoc.get(normalizeSheetToken(fnameLower.replace(/\.pdf$/i, '')));

        if (!targetDoc && c.label) {
          const sheetPart = String(c.label).includes('/') ? String(c.label).split('/').pop() : String(c.label);
          targetDoc = resolveSheetCodeToSibling(sheetPart, siblingIndex, true);
        }
        if (!targetDoc) continue;

        const tileW = tile.x1 - tile.x0;
        const tileH = tile.y1 - tile.y0;
        const gx = tile.x0 + (Math.max(0, Math.min(1000, xmin)) / 1000) * tileW;
        const gy = tile.y0 + (Math.max(0, Math.min(1000, ymin)) / 1000) * tileH;
        const gw = (Math.max(1, Math.min(1000, xmax) - Math.max(0, xmin)) / 1000) * tileW;
        const gh = (Math.max(1, Math.min(1000, ymax) - Math.max(0, ymin)) / 1000) * tileH;

        if (isLikelyTitleBlockPosition(gx, gy) && !String(c.label || '').includes('/')) continue;

        const box = normalizeHotspotBox(gx, gy, gw, gh);
        detections.push({
          ...box,
          label: String(c.label || targetDoc.name.replace(/\.pdf$/i, '')).trim(),
          detailTitle: String(c.detail_title || 'AI callout').trim(),
          targetDoc
        });
      }
    };

    const scanSingleTile = async (tile) => {
      if (isAborted() || fatalAuthOrQuota) return;
      const sx = Math.floor(tile.x0 * fullCanvas.width);
      const sy = Math.floor(tile.y0 * fullCanvas.height);
      const sw = Math.max(1, Math.min(fullCanvas.width - sx, Math.max(100, Math.floor((tile.x1 - tile.x0) * fullCanvas.width))));
      const sh = Math.max(1, Math.min(fullCanvas.height - sy, Math.max(100, Math.floor((tile.y1 - tile.y0) * fullCanvas.height))));

      const tileCanvas = document.createElement('canvas');
      tileCanvas.width = sw;
      tileCanvas.height = sh;
      const tileCtx = tileCanvas.getContext('2d', { alpha: false });
      if (!tileCtx) {
        releaseBpCanvas(tileCanvas);
        failedTiles.push({ name: tile.name, reason: 'Low memory allocating tile canvas' });
        return;
      }
      tileCtx.drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
      const tileDataUrl = tileCanvas.toDataURL('image/jpeg', 0.88);
      releaseBpCanvas(tileCanvas);
      if (!tileDataUrl || tileDataUrl === 'data:,') {
        failedTiles.push({ name: tile.name, reason: 'Tile image encoding failed' });
        return;
      }
      const b64 = tileDataUrl.split(',')[1];

      const contents = [
        {
          role: 'user',
          parts: [
            { text: promptText },
            { inlineData: { mimeType: 'image/jpeg', data: b64 } }
          ]
        }
      ];

      let parsed = null;
      let tileErr = '';
      let hitTokenCap = false;

      for (let attempt = 0; attempt < 3; attempt++) {
        if (isAborted() || fatalAuthOrQuota) return;
        if (attempt > 0) {
          if (typeof onProgress === 'function') {
            onProgress(completedTiles, totalPlannedTiles, modelUsed, `retrying ${tile.name}`);
          }
          const backoffMs = (attempt === 1 ? 1200 : 2600) + Math.round(Math.random() * 450);
          await new Promise((r) => setTimeout(r, backoffMs));
          if (isAborted() || fatalAuthOrQuota) return;
        }

        const res = await callGeminiForBlueprints(contents);
        if (!res.ok) {
          tileErr = res.errorReason || 'Gemini Vision scan failed.';
          if (/API Key|not available|rejected|401|403|429|quota|exhausted/i.test(tileErr)) {
            fatalAuthOrQuota = true;
            lastErrorReason = tileErr;
            break;
          }
          continue;
        }

        if (res.modelUsed) modelUsed = res.modelUsed;
        const finishReason = String(res.data?.candidates?.[0]?.finishReason || '');
        if (finishReason === 'MAX_TOKENS') hitTokenCap = true;

        const rawText = (res.data?.candidates?.[0]?.content?.parts || [])
          .filter((p) => !p.thought && p.text)
          .map((p) => p.text)
          .join('\n');

        const recovered = tryRecoverPartialCalloutsJson(rawText);
        if (recovered && typeof recovered === 'object') {
          parsed = recovered;
          if (recovered._partialRecovered) hitTokenCap = true;
          break;
        }
        tileErr = hitTokenCap ? 'Dense tile hit output token limit.' : 'Malformed or truncated JSON response.';
      }

      if (isAborted()) return;

      // If a dense tile hit MAX_TOKENS on depth 0, split it into two overlapping sub-tiles to capture every callout
      if (hitTokenCap && tile.depth === 0 && !fatalAuthOrQuota) {
        const midX = (tile.x0 + tile.x1) / 2;
        const subOverlap = (tile.x1 - tile.x0) * 0.08;
        const subA = { name: `${tile.name} (A)`, x0: tile.x0, y0: tile.y0, x1: Math.min(tile.x1, midX + subOverlap), y1: tile.y1, depth: 1 };
        const subB = { name: `${tile.name} (B)`, x0: Math.max(tile.x0, midX - subOverlap), y0: tile.y0, x1: tile.x1, y1: tile.y1, depth: 1 };
        totalPlannedTiles += 1;
        if (typeof onProgress === 'function') {
          onProgress(completedTiles, totalPlannedTiles, modelUsed, `splitting dense ${tile.name}`);
        }
        await scanSingleTile(subA);
        await scanSingleTile(subB);
        return;
      }

      completedTiles += 1;
      if (typeof onProgress === 'function') {
        onProgress(completedTiles, totalPlannedTiles, modelUsed, '');
      }

      if (!parsed) {
        lastErrorReason = tileErr || 'Gemini Vision scan failed.';
        failedTiles.push({ name: tile.name, reason: lastErrorReason });
        console.warn(`[Blueprints] ${tile.name} tile failed after retries:`, lastErrorReason);
        return;
      }

      succeededTiles += 1;
      const callouts = Array.isArray(parsed.callouts) ? parsed.callouts : [];
      extractCalloutsFromTile(callouts, tile);
    };

    try {
      const batchSize = (iosDevice || isCoarseMobile) ? 1 : 2;
      for (let i = 0; i < tiles.length; i += batchSize) {
        if (isAborted() || fatalAuthOrQuota) break;
        const batch = tiles.slice(i, i + batchSize);
        await Promise.all(batch.map((t) => scanSingleTile(t)));
        if (isAborted() || fatalAuthOrQuota) break;
        if (i + batchSize < tiles.length) {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
    } finally {
      releaseBpCanvas(fullCanvas);
    }

    if (isAborted()) {
      return {
        ok: false,
        aborted: true,
        reason: 'Scan cancelled because viewer navigated away.',
        detections: [],
        failedTiles: [],
        partialFailure: false,
        modelUsed: ''
      };
    }

    if (succeededTiles === 0) {
      return {
        ok: false,
        reason: lastErrorReason || 'Gemini Vision scan failed.',
        detections: [],
        failedTiles,
        partialFailure: false,
        modelUsed: ''
      };
    }

    return {
      ok: true,
      detections,
      failedTiles,
      partialFailure: failedTiles.length > 0,
      modelUsed
    };
  }

  async function scanActivePageForCallouts({ isManualRescan = false } = {}) {
    if (isManualRescan && !isAdminUser()) {
      notify('Only Administrators can manually re-scan drawings for callout links.', 'warning');
      return;
    }
    if (!bpState.activeDoc || !isAppOnline()) {
      if (isManualRescan) notify('Open a drawing while online to scan callout links.', 'warning');
      return;
    }

    const docMeta = bpState.activeDoc;
    const pageNum = bpState.activePage;
    const scanKey = `${docMeta.docId}::${pageNum}`;

    if (bpState.inFlightScans.has(scanKey)) return;
    // Acquire in-flight lock synchronously before any await to prevent duplicate concurrent scans
    bpState.inFlightScans.add(scanKey);

    const busy = document.getElementById('bpPdfBusyIndicator');
    const busyText = document.getElementById('bpPdfBusyText');
    const isStaleNavigation = () => !bpState.isOpen || bpState.activeDoc?.docId !== docMeta.docId || bpState.activePage !== pageNum;
    const setBusy = (msg) => {
      if (isStaleNavigation()) return;
      if (busyText) busyText.textContent = msg;
      busy?.classList.remove('hidden');
    };

    try {
      if (!bpState.scannerSettingsLoaded) {
        await loadScannerSettingsFromSupabase();
      }
      if (!isManualRescan) {
        if (!isAutoScanEnabled()) return;
        const alreadyScanned = await CalloutRepo.hasPageBeenScanned(docMeta.docId, pageNum);
        if (alreadyScanned) return;
      }

      bpState.isScanningNow = true;
      updateRescanButtonUI();

      setBusy(isManualRescan ? 'Re-scanning folder & sheet callouts...' : 'First-open Auto-Scan: checking sibling drawings...');

      const folderPath = getDocFolderPath(docMeta);
      let folderEntries = [];
      if (docMeta.source === 'dropbox' && bpState.dropboxConnected) {
        const cacheKey = folderPath.toLowerCase();
        if (!isManualRescan && bpState.folderCache.has(cacheKey)) {
          folderEntries = bpState.folderCache.get(cacheKey);
        } else {
          folderEntries = await DropboxProxy.listFolder(folderPath);
          registerProjectSiblingFiles(folderEntries, folderPath);
        }
      }

      const siblingDocs = folderEntries
        .filter((e) => e['.tag'] === 'file' && String(e.name || '').toLowerCase().endsWith('.pdf'))
        .map((e) => bpState.projectFiles.get(`dbx_${String(e.path_lower || '').toLowerCase()}`))
        .filter((d) => d && d.docId !== docMeta.docId);

      if (siblingDocs.length === 0) {
        if (docMeta.source === 'dropbox' && bpState.dropboxConnected) {
          await CalloutRepo.markPageScanned({
            docId: docMeta.docId,
            pageNum,
            sourcePath: docMeta.dropboxPath || '',
            folderPath,
            scanMethod: 'skipped_no_siblings',
            linksFound: 0
          });
        }
        if (isManualRescan) {
          notify(
            bpState.dropboxConnected
              ? 'No other PDF drawings found in this folder to link to.'
              : 'Dropbox is not connected — connect Dropbox to scan sibling drawings.',
            'info'
          );
        }
        return;
      }

      if (isStaleNavigation()) return;

      const siblingIndex = buildSiblingSheetIndex(docMeta, siblingDocs);
      const proxy = await getOrLoadPdfProxy(docMeta.docId);
      const page = await proxy.getPage(pageNum);
      let vectorDetections = [];
      let ocrDetections = [];
      let ocrModelUsed = '';
      let scanMethod = 'vector_text';
      let failedTiles = [];
      try {
        if (isStaleNavigation()) return;
        const scanMode = getBlueprintScanMode();

        if (scanMode !== 'vision_only') {
          setBusy('Scanning PDF vector text for callouts...');
          const vectorResult = await scanPageVectorText(page, siblingIndex);
          vectorDetections = vectorResult.detections || [];
        }

        if (isStaleNavigation()) return;

        const shouldRunVision =
          scanMode === 'combined' ||
          scanMode === 'vision_only' ||
          isManualRescan ||
          vectorDetections.length === 0;

        if (shouldRunVision) {
          setBusy('Running Gemini Vision callout scan (tile 0/4)...');
          const ocrResult = await scanPageGeminiVisionTiled(
            page,
            siblingIndex,
            (done, total, activeModel, note) => {
              const tag = activeModel ? ` [${activeModel}]` : '';
              const noteSuffix = note ? ` — ${note}` : '';
              setBusy(`Gemini Vision callout scan${tag} (tile ${done}/${total}${noteSuffix})...`);
            },
            isStaleNavigation
          );
          if (ocrResult.aborted) return;
          failedTiles = Array.isArray(ocrResult.failedTiles) ? ocrResult.failedTiles : [];
          if (ocrResult.ok) {
            ocrDetections = ocrResult.detections || [];
            ocrModelUsed = ocrResult.modelUsed || 'gemini-vision';
            scanMethod = vectorDetections.length > 0 ? `vector+${ocrModelUsed}` : ocrModelUsed;
          } else {
            scanMethod = vectorDetections.length > 0 ? 'vector_only_ocr_error' : 'failed_ocr';
            if (isManualRescan) {
              notify(ocrResult.reason || 'Gemini Vision scan unavailable.', 'warning');
            }
          }
        }
      } finally {
        try { page?.cleanup?.(); } catch {}
      }

      const combinedDetections = [...vectorDetections, ...ocrDetections];

      // On manual rescan, preserve existing valid auto-links if the Vision scan failed completely
      const canReplaceExistingAuto = isManualRescan && scanMethod !== 'failed_ocr';

      const existingLinksOnPage = bpState.calloutLinks.filter(
        (l) => l.sourceDocId === docMeta.docId && Number(l.sourcePage) === Number(pageNum) && (!canReplaceExistingAuto || !l.isAutoScanned)
      );
      const finalDetections = deduplicateDetections(combinedDetections, existingLinksOnPage);

      if (canReplaceExistingAuto) {
        try {
          await CalloutRepo.deleteAutoScannedForPage(docMeta.docId, pageNum);
        } catch (delErr) {
          console.warn('Could not clear old auto-scanned links:', delErr);
        }
        bpState.calloutLinks = bpState.calloutLinks.filter(
          (l) => !(l.sourceDocId === docMeta.docId && Number(l.sourcePage) === Number(pageNum) && l.isAutoScanned)
        );
      }

      const deterministicAutoId = (d) => {
        const keyStr = [
          String(docMeta.docId || ''),
          String(Number(pageNum) || 1),
          String(d.targetDoc?.docId || ''),
          String(d.label || '').trim().toUpperCase(),
          String(Math.round((Number(d.x) || 0) * 100)),
          String(Math.round((Number(d.y) || 0) * 100))
        ].join('|');
        let h1 = 0x811c9dc5;
        let h2 = 0x9e3779b1;
        for (let i = 0; i < keyStr.length; i++) {
          h1 = Math.imul(h1 ^ keyStr.charCodeAt(i), 0x01000193) >>> 0;
          h2 = Math.imul(h2 ^ keyStr.charCodeAt(i), 0x85ebca6b) >>> 0;
        }
        return `auto_${h1.toString(36)}${h2.toString(36)}`;
      };

      const usedAutoIds = new Set();
      const newLinkObjects = finalDetections.map((d) => {
        let baseId = deterministicAutoId(d);
        let id = baseId;
        let bump = 1;
        while (usedAutoIds.has(id)) {
          id = `${baseId}_${bump++}`;
        }
        usedAutoIds.add(id);
        return {
          id,
          sourceDocId: docMeta.docId,
          sourcePath: docMeta.dropboxPath || '',
          sourcePage: pageNum,
          targetDocId: d.targetDoc.docId,
          targetPath: d.targetDoc.dropboxPath || '',
          targetDocName: d.targetDoc.name,
          targetPage: 1,
          label: d.label,
          detailTitle: d.detailTitle || '',
          color: 'blue',
          x: d.x,
          y: d.y,
          w: d.w,
          h: d.h,
          isAutoScanned: true
        };
      });

      if (newLinkObjects.length > 0) {
        bpState.calloutLinks.push(...newLinkObjects);
        persistCalloutLinksLocalCapped();
        await CalloutRepo.upsertManyLinks(newLinkObjects);

        const docLinks = bpState.calloutLinks.filter((l) => l.sourceDocId === docMeta.docId);
        await ProDrawOfflineDB.saveOverlays(docMeta.docId, docLinks).catch(() => {});
      } else if (canReplaceExistingAuto) {
        persistCalloutLinksLocalCapped();
        const docLinks = bpState.calloutLinks.filter((l) => l.sourceDocId === docMeta.docId);
        await ProDrawOfflineDB.saveOverlays(docMeta.docId, docLinks).catch(() => {});
      }

      const hadTileFailures = failedTiles.length > 0;

      if (scanMethod !== 'failed_ocr' && !hadTileFailures) {
        await CalloutRepo.markPageScanned({
          docId: docMeta.docId,
          pageNum,
          sourcePath: docMeta.dropboxPath || '',
          folderPath,
          scanMethod,
          linksFound: newLinkObjects.length
        });
      } else {
        // Prevent runaway Gemini Vision loops within this session when a dense sheet fails tiles; Admin can still tap Re-Scan Links
        bpState.scannedPagesCache.add(scanKey);
      }

      if (bpState.activeDoc?.docId === docMeta.docId && bpState.activePage === pageNum) {
        renderCalloutOverlays();
      }

      const engineTag = ocrModelUsed ? `Gemini (${ocrModelUsed})` : 'Vector Scan';
      if (hadTileFailures) {
        const failedNames = failedTiles.map((t) => t.name).join(', ');
        notify(
          `${engineTag}: linked ${newLinkObjects.length} callout(s), but ${failedNames} tile(s) failed — tap Re-Scan Links to retry.`,
          'warning'
        );
      } else if (newLinkObjects.length > 0) {
        notify(`${engineTag}: auto-linked ${newLinkObjects.length} callout(s) to sibling drawings!`, 'success');
      } else if (isManualRescan) {
        notify(`${engineTag} complete: no matching sibling callouts found on this page.`, 'info');
      }
    } catch (err) {
      console.error('Blueprint callout scan error:', err);
      if (isManualRescan) {
        notify(`Scan error: ${err.message}`, 'error');
      }
    } finally {
      bpState.inFlightScans.delete(scanKey);
      bpState.isScanningNow = bpState.inFlightScans.size > 0;
      if (!bpState.isScanningNow) {
        busy?.classList.add('hidden');
      }
      updateRescanButtonUI();
    }
  }

  function updateRescanButtonUI() {
    const btn = document.getElementById('bpRescanPageBtn');
    const lbl = document.getElementById('bpRescanPageLabel');
    if (!btn) return;
    if (!isAdminUser()) {
      btn.classList.add('hidden');
      return;
    }
    btn.classList.remove('hidden');
    btn.disabled = bpState.isScanningNow || !bpState.activeDoc;
    if (lbl) lbl.textContent = bpState.isScanningNow ? 'Scanning...' : 'Re-Scan Links';
  }

  // -----------------------------------------------------------------------
  // 8. PDF LOADING, RENDERING & VIEWPORT INTERACTION
  // -----------------------------------------------------------------------
  function isMobileBlueprintViewport() {
    return Boolean(
      isIosMobileDevice() ||
      (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
      window.innerWidth <= 900
    );
  }

  function touchLruMap(map, key, value) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
  }

  function isIosMobileDevice() {
    try {
      const ua = navigator.userAgent || '';
      const isIos = /iPhone|iPod|iPad/i.test(ua) ||
        (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
      return isIos;
    } catch {
      return false;
    }
  }

  function evictPdfMemoryCaches(keepDocId = null) {
    const mobile = isMobileBlueprintViewport();
    const maxProxies = mobile ? 2 : 6;
    const maxBlobs = mobile ? 2 : 8;
    const maxTotalBytes = mobile ? 48 * 1024 * 1024 : 160 * 1024 * 1024;
    const activeId = keepDocId || bpState.activeDoc?.docId || null;

    while (bpState.pdfProxies.size > maxProxies) {
      let victimKey = null;
      for (const k of bpState.pdfProxies.keys()) {
        if (k !== activeId) {
          victimKey = k;
          break;
        }
      }
      if (!victimKey) break;
      const oldProxy = bpState.pdfProxies.get(victimKey);
      bpState.pdfProxies.delete(victimKey);
      try {
        oldProxy?.destroy?.();
      } catch {}
    }

    const computeBlobBytes = () => {
      let total = 0;
      for (const buf of bpState.memoryBlobs.values()) {
        total += Number(buf?.byteLength || buf?.size || 0);
      }
      return total;
    };

    while (bpState.memoryBlobs.size > maxBlobs || computeBlobBytes() > maxTotalBytes) {
      let victimKey = null;
      for (const k of bpState.memoryBlobs.keys()) {
        if (k !== activeId) {
          victimKey = k;
          break;
        }
      }
      if (!victimKey) break;
      bpState.memoryBlobs.delete(victimKey);
    }
  }

  async function getDocumentBuffer(docMeta) {
    if (!docMeta || !docMeta.docId) return null;
    if (bpState.memoryBlobs.has(docMeta.docId)) {
      const existing = bpState.memoryBlobs.get(docMeta.docId);
      touchLruMap(bpState.memoryBlobs, docMeta.docId, existing);
      return existing;
    }
    const cached = await ProDrawOfflineDB.getBlob(docMeta.docId);
    if (cached) {
      touchLruMap(bpState.memoryBlobs, docMeta.docId, cached);
      evictPdfMemoryCaches(docMeta.docId);
      return cached;
    }
    if (docMeta.source === 'dropbox' && docMeta.dropboxPath) {
      if (!isAppOnline()) {
        throw new Error(`"${docMeta.name}" is not saved offline on this device.`);
      }
      const buf = await DropboxProxy.downloadFile(docMeta.dropboxPath);
      touchLruMap(bpState.memoryBlobs, docMeta.docId, buf);
      evictPdfMemoryCaches(docMeta.docId);
      // Opportunistically cache viewed sheets (<25 MB) offline if within cache budget without evicting pinned sheets
      if (buf && buf.byteLength > 0 && buf.byteLength <= 25 * 1024 * 1024 && !bpState.offlineSets.has(docMeta.docId)) {
        const autoMeta = {
          ...docMeta,
          size: docMeta.size || buf.byteLength,
          isOffline: true,
          savedAt: new Date().toISOString()
        };
        ProDrawOfflineDB.saveDocument(autoMeta, buf, { skipIfOverBudget: true })
          .then((res) => {
            if (res && res.saved) {
              bpState.offlineSets.set(autoMeta.docId, autoMeta);
              const existing = bpState.projectFiles.get(autoMeta.docId);
              if (existing) existing.isOffline = true;
            }
          })
          .catch(() => {});
      }
      return buf;
    }
    throw new Error(`Unable to load PDF binary for "${docMeta.name}".`);
  }

  function computeBlueprintRenderProfile({ mobile = false, iosPhone = false, rawDpr = 1, deviceMemoryGb = 0 } = {}) {
    const dpr = Math.max(1, Number(rawDpr) || 1);
    const mem = Number(deviceMemoryGb) || 0;
    const isLowRamMobile = Boolean(mobile && mem > 0 && mem <= 3);

    if (isLowRamMobile) {
      return {
        lowRam: true,
        canvasMaxAreaInBytes: 16 * 1024 * 1024,
        baseDpr: Math.min(dpr, 1.75),
        baseMaxSide: 1800,
        baseMaxPixels: 3200000,
        detailPixelRatio: Math.min(Math.max(dpr, 1.25), 2.0),
        detailMaxSide: 2200,
        detailMaxPixels: 4200000,
        overscan: 0.05,
        detailDelayMs: 150
      };
    }

    if (mobile) {
      return {
        lowRam: false,
        canvasMaxAreaInBytes: (iosPhone ? 28 : 36) * 1024 * 1024,
        baseDpr: Math.min(dpr, iosPhone ? 2.0 : 2.25),
        baseMaxSide: iosPhone ? 2200 : 2560,
        baseMaxPixels: iosPhone ? 4500000 : 6000000,
        detailPixelRatio: Math.min(Math.max(dpr, 1.5), iosPhone ? 2.75 : 3.0),
        detailMaxSide: iosPhone ? 2800 : 3200,
        detailMaxPixels: iosPhone ? 6200000 : 7500000,
        overscan: 0.06,
        detailDelayMs: 120
      };
    }

    return {
      lowRam: false,
      canvasMaxAreaInBytes: 96 * 1024 * 1024,
      baseDpr: Math.min(Math.max(dpr, 1.5), 2.5),
      baseMaxSide: 3840,
      baseMaxPixels: 12000000,
      detailPixelRatio: Math.min(Math.max(dpr, 1.6), 2.5),
      detailMaxSide: 4096,
      detailMaxPixels: 12500000,
      overscan: 0.06,
      detailDelayMs: 85
    };
  }

  function getBlueprintRenderProfile() {
    const mobile = isMobileBlueprintViewport();
    const iosPhone = isIosMobileDevice() && mobile;
    const rawDpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const deviceMemoryGb = (typeof navigator !== 'undefined' && Number(navigator.deviceMemory)) || 0;
    return computeBlueprintRenderProfile({ mobile, iosPhone, rawDpr, deviceMemoryGb });
  }

  function shouldUseCrispViewportOverlay({ zoom = 1, baseRenderScale = 0, targetPixelRatio = 1 } = {}) {
    if (!(zoom > 0) || !(targetPixelRatio > 0)) return false;
    const desiredScale = zoom * targetPixelRatio;
    return desiredScale > Math.max(0, Number(baseRenderScale) || 0) * 1.06;
  }

  function computeBlueprintViewportTilePlan({ panX, panY, zoom, stageW, stageH, vw, vh, profile } = {}) {
    if (!(zoom > 0) || !(stageW > 0) || !(stageH > 0) || !(vw > 0) || !(vh > 0) || !profile) return null;
    const sheetCssLeft = panX;
    const sheetCssTop = panY;
    const sheetCssRight = panX + stageW * zoom;
    const sheetCssBottom = panY + stageH * zoom;

    const padCss = Math.round(Math.min(vw, vh) * (profile.overscan ?? 0.06));
    const rectLeft = Math.max(sheetCssLeft, -padCss);
    const rectTop = Math.max(sheetCssTop, -padCss);
    const rectRight = Math.min(sheetCssRight, vw + padCss);
    const rectBottom = Math.min(sheetCssBottom, vh + padCss);

    const cssW = rectRight - rectLeft;
    const cssH = rectBottom - rectTop;
    if (cssW <= 2 || cssH <= 2) return null;

    const sideCapRatio = profile.detailMaxSide / Math.max(cssW, cssH);
    const pixelCapRatio = Math.sqrt(profile.detailMaxPixels / Math.max(1, cssW * cssH));
    const pixelRatio = Math.min(profile.detailPixelRatio, sideCapRatio, pixelCapRatio);
    if (!(pixelRatio > 0)) return null;

    const outW = Math.max(1, Math.floor(cssW * pixelRatio));
    const outH = Math.max(1, Math.floor(cssH * pixelRatio));
    const displayCssW = outW / pixelRatio;
    const displayCssH = outH / pixelRatio;

    const stageLeft = (rectLeft - panX) / zoom;
    const stageTop = (rectTop - panY) / zoom;
    const stageRight = stageLeft + displayCssW / zoom;
    const stageBottom = stageTop + displayCssH / zoom;
    const effScale = zoom * pixelRatio;

    return {
      rectLeft,
      rectTop,
      cssW: displayCssW,
      cssH: displayCssH,
      outW,
      outH,
      pixelRatio,
      effScale,
      stageLeft,
      stageTop,
      stageRight,
      stageBottom
    };
  }

  function clearViewportDetailOverlay() {
    clearTimeout(bpState.detailDebounceTimer);
    if (bpState.activeDetailRenderTask) {
      try { bpState.activeDetailRenderTask.cancel(); } catch {}
      bpState.activeDetailRenderTask = null;
    }
    bpState.detailSnap = null;
    const stage = document.getElementById('bpDrawingStage');
    if (stage) stage.classList.remove('bp-crisp-active');
    const dc = document.getElementById('bpPdfDetailCanvas');
    if (dc) {
      dc.classList.add('hidden');
      dc.style.transform = 'none';
      releaseBpCanvas(dc);
    }
  }

  function syncViewportDetailTransform() {
    const stage = document.getElementById('bpDrawingStage');
    const dc = document.getElementById('bpPdfDetailCanvas');
    const snap = bpState.detailSnap;
    if (!stage || !dc) return;
    if (
      !snap ||
      !bpState.activeDoc ||
      snap.docId !== bpState.activeDoc.docId ||
      snap.page !== bpState.activePage ||
      dc.width === 0 ||
      dc.height === 0
    ) {
      stage.classList.remove('bp-crisp-active');
      dc.classList.add('hidden');
      return;
    }

    const exactMatch =
      Math.abs(bpState.panX - snap.panX) < 0.01 &&
      Math.abs(bpState.panY - snap.panY) < 0.01 &&
      Math.abs(bpState.zoom - snap.zoom) < 1e-6;

    if (exactMatch) {
      dc.style.transform = 'none';
      dc.classList.remove('hidden');
      stage.classList.add('bp-crisp-active');
      return;
    }

    const viewport = document.getElementById('bpCanvasViewport');
    const vw = viewport ? viewport.clientWidth : 0;
    const vh = viewport ? viewport.clientHeight : 0;
    const zoomRatio = bpState.zoom / Math.max(1e-6, snap.zoom);

    const visStageLeft = Math.max(0, -bpState.panX / bpState.zoom);
    const visStageTop = Math.max(0, -bpState.panY / bpState.zoom);
    const visStageRight = Math.min(bpState.stageW, (vw - bpState.panX) / bpState.zoom);
    const visStageBottom = Math.min(bpState.stageH, (vh - bpState.panY) / bpState.zoom);
    const eps = 1.5 / Math.max(0.1, bpState.zoom);

    const stillCovered =
      vw > 0 &&
      vh > 0 &&
      zoomRatio >= 0.55 &&
      zoomRatio <= 2.2 &&
      visStageLeft >= snap.stageLeft - eps &&
      visStageTop >= snap.stageTop - eps &&
      visStageRight <= snap.stageRight + eps &&
      visStageBottom <= snap.stageBottom + eps;

    if (stillCovered) {
      const dx = (bpState.panX + snap.stageLeft * bpState.zoom) - snap.rectLeft;
      const dy = (bpState.panY + snap.stageTop * bpState.zoom) - snap.rectTop;
      dc.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${zoomRatio})`;
      dc.classList.remove('hidden');
      stage.classList.add('bp-crisp-active');
    } else {
      stage.classList.remove('bp-crisp-active');
      dc.classList.add('hidden');
    }
  }

  async function getOrLoadPdfProxy(docId) {
    if (bpState.pdfProxies.has(docId)) {
      const existing = bpState.pdfProxies.get(docId);
      touchLruMap(bpState.pdfProxies, docId, existing);
      return existing;
    }
    if (bpState._inFlightPdfLoads.has(docId)) {
      return bpState._inFlightPdfLoads.get(docId);
    }
    const meta = bpState.projectFiles.get(docId) || bpState.offlineSets.get(docId);
    if (!meta) throw new Error('Drawing metadata not found.');
    if (!window.pdfjsLib) throw new Error('PDF.js engine is not loaded.');

    const loadPromise = (async () => {
      const buf = await getDocumentBuffer(meta);
      if (!buf) throw new Error(`Could not retrieve PDF data for "${meta.name}".`);

      const profile = getBlueprintRenderProfile();
      const loadingTask = window.pdfjsLib.getDocument({
        data: buf.slice(0),
        isEvalSupported: false,
        canvasMaxAreaInBytes: profile.canvasMaxAreaInBytes
      });
      const proxy = await loadingTask.promise;
      meta.numPages = proxy.numPages || 1;
      touchLruMap(bpState.pdfProxies, docId, proxy);
      evictPdfMemoryCaches(docId);
      return proxy;
    })();

    bpState._inFlightPdfLoads.set(docId, loadPromise);
    try {
      return await loadPromise;
    } finally {
      if (bpState._inFlightPdfLoads.get(docId) === loadPromise) {
        bpState._inFlightPdfLoads.delete(docId);
      }
    }
  }

  async function openBlueprintDocument(docId, pageNum = 1, pushHistory = false, linkFallback = null, options = null) {
    const meta = ensureDocMetaRegistered(docId, linkFallback);
    if (!meta) {
      notify('Target drawing not found.', 'error');
      return;
    }
    const openSerial = ++bpState.openDocSerial;
    const openEpoch = Number(window._actAuthEpoch) || 0;

    if (pushHistory && bpState.activeDoc) {
      bpState.historyStack.push({
        doc: bpState.activeDoc,
        page: bpState.activePage,
        zoom: bpState.zoom,
        panX: bpState.panX,
        panY: bpState.panY
      });
    }

    clearViewportDetailOverlay();

    const busy = document.getElementById('bpPdfBusyIndicator');
    const busyText = document.getElementById('bpPdfBusyText');
    if (busyText) busyText.textContent = `Opening ${meta.name}...`;
    busy?.classList.remove('hidden');

    let openedOk = false;
    try {
      const [proxy] = await Promise.all([
        getOrLoadPdfProxy(meta.docId),
        syncDocOverlays(meta.docId)
      ]);
      if (
        openSerial !== bpState.openDocSerial ||
        openEpoch !== (Number(window._actAuthEpoch) || 0) ||
        !bpState.isOpen
      ) {
        return;
      }
      bpState.activeDoc = meta;
      bpState.activePage = Math.min(Math.max(1, Number(pageNum) || 1), proxy.numPages || 1);
      await renderActivePageBase(true);
      if (openSerial !== bpState.openDocSerial || !bpState.isOpen) return;
      updateViewerHeaderBar();
      openedOk = true;
    } catch (err) {
      if (openSerial === bpState.openDocSerial && bpState.isOpen) {
        notify(`Error opening PDF: ${err.message}`, 'error');
      }
    } finally {
      if (openSerial === bpState.openDocSerial && !bpState.isScanningNow) {
        busy?.classList.add('hidden');
      }
    }

    if (openedOk && openSerial === bpState.openDocSerial && bpState.isOpen) {
      if (options && options.highlightQuery) {
        runViewerTextSearch(options.highlightQuery, {
          fromDropboxSearch: Boolean(options.fromDropboxSearch),
          allowCrossPage: true
        }).catch(() => {});
      } else {
        clearViewerSearch();
      }
      ensureActiveFolderSiblingsLoaded().then(() => {
        if (openSerial !== bpState.openDocSerial || !bpState.isOpen) return;
        updateSheetNavButtons();
        prefetchAdjacentSheets();
      }).catch(() => {});
      if (isAppOnline()) {
        const openedDocId = meta.docId;
        const openedPageNum = bpState.activePage;
        const delayMs = 900;
        setTimeout(() => {
          if (!bpState.isOpen || openSerial !== bpState.openDocSerial) return;
          if (openEpoch !== (Number(window._actAuthEpoch) || 0)) return;
          if (bpState.activeDoc?.docId !== openedDocId || bpState.activePage !== openedPageNum) return;
          scanActivePageForCallouts({ isManualRescan: false }).catch(() => {});
        }, delayMs);
      }
    }
  }

  async function renderActivePageBase(shouldFit = true) {
    const stage = document.getElementById('bpDrawingStage');
    const emptyEl = document.getElementById('bpEmptyViewportState');
    const baseCanvas = document.getElementById('bpPdfBaseCanvas');

    if (!bpState.activeDoc) {
      stage?.classList.add('hidden');
      emptyEl?.classList.remove('hidden');
      bpState.baseRenderScale = 0;
      clearViewportDetailOverlay();
      updateViewerHeaderBar();
      return;
    }

    stage?.classList.remove('hidden');
    emptyEl?.classList.add('hidden');
    clearViewportDetailOverlay();

    const serial = ++bpState.renderSerial;

    // Cancel and await previous base canvas render BEFORE resizing baseCanvas
    if (bpState.activeBaseRenderTask) {
      const prevTask = bpState.activeBaseRenderTask;
      bpState.activeBaseRenderTask = null;
      try { prevTask.cancel(); } catch {}
      try { await prevTask.promise; } catch {}
      if (serial !== bpState.renderSerial) return;
    }

    const proxy = await getOrLoadPdfProxy(bpState.activeDoc.docId);
    if (serial !== bpState.renderSerial) return;

    const page = await proxy.getPage(bpState.activePage);
    let renderTask = null;
    try {
      if (serial !== bpState.renderSerial) return;

      const unscaled = page.getViewport({ scale: 1 });
      bpState.stageW = unscaled.width;
      bpState.stageH = unscaled.height;
      bpState.pageUserUnit = Number(page.userUnit) || 1;

      stage.style.width = `${bpState.stageW}px`;
      stage.style.height = `${bpState.stageH}px`;

      if (shouldFit) fitViewport('page');
      else applyStageTransform();

      const profile = getBlueprintRenderProfile();
      const sideCapScale = profile.baseMaxSide / Math.max(1, Math.max(bpState.stageW, bpState.stageH));
      const pixelCapScale = Math.sqrt(profile.baseMaxPixels / Math.max(1, bpState.stageW * bpState.stageH));
      const targetScale = Math.min(
        profile.baseDpr * bpState.qualityMultiplier,
        sideCapScale,
        pixelCapScale
      );
      const vp = page.getViewport({ scale: Math.max(0.05, targetScale) });

      if (serial !== bpState.renderSerial) return;
      if (bpState.activeBaseRenderTask) {
        const prevTask2 = bpState.activeBaseRenderTask;
        bpState.activeBaseRenderTask = null;
        try { prevTask2.cancel(); } catch {}
        try { await prevTask2.promise; } catch {}
        if (serial !== bpState.renderSerial) return;
      }

      baseCanvas.width = Math.max(1, Math.floor(vp.width));
      baseCanvas.height = Math.max(1, Math.floor(vp.height));
      baseCanvas.style.width = `${bpState.stageW}px`;
      baseCanvas.style.height = `${bpState.stageH}px`;
      bpState.baseRenderScale = baseCanvas.width / Math.max(1, bpState.stageW);

      const ctx = baseCanvas.getContext('2d', { alpha: false });
      if (!ctx) {
        notify('Device ran out of graphics memory rendering this sheet.', 'error');
        return;
      }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, baseCanvas.width, baseCanvas.height);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      renderTask = page.render({ canvasContext: ctx, viewport: vp, intent: 'display' });
      bpState.activeBaseRenderTask = renderTask;

      try {
        await renderTask.promise;
      } catch (err) {
        if (err?.name !== 'RenderingCancelledException') throw err;
        return;
      }
    } finally {
      if (renderTask && bpState.activeBaseRenderTask === renderTask) {
        bpState.activeBaseRenderTask = null;
      }
      try { page?.cleanup?.(); } catch {}
    }

    if (serial !== bpState.renderSerial) return;
    renderCalloutOverlays();
    window.ACTBlueprintMeasure?.onPageRendered?.();
    updateViewerHeaderBar();
    scheduleViewportDetailRender();
  }

  function scheduleViewportDetailRender() {
    clearTimeout(bpState.detailDebounceTimer);
    if (!bpState.activeDoc || !bpState.isOpen) {
      clearViewportDetailOverlay();
      return;
    }
    const profile = getBlueprintRenderProfile();
    const needDetail = shouldUseCrispViewportOverlay({
      zoom: bpState.zoom,
      baseRenderScale: bpState.baseRenderScale,
      targetPixelRatio: profile.detailPixelRatio
    });
    if (!needDetail) {
      clearViewportDetailOverlay();
      return;
    }
    bpState.detailDebounceTimer = setTimeout(() => renderViewportDetailOverlay(), profile.detailDelayMs);
  }

  async function renderViewportDetailOverlay() {
    if (!bpState.activeDoc || bpState.isInteracting || !bpState.isOpen) return;
    const viewport = document.getElementById('bpCanvasViewport');
    const stage = document.getElementById('bpDrawingStage');
    const detailCanvas = document.getElementById('bpPdfDetailCanvas');
    if (!viewport || !stage || !detailCanvas) return;

    const profile = getBlueprintRenderProfile();
    if (
      !shouldUseCrispViewportOverlay({
        zoom: bpState.zoom,
        baseRenderScale: bpState.baseRenderScale,
        targetPixelRatio: profile.detailPixelRatio
      })
    ) {
      clearViewportDetailOverlay();
      return;
    }

    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    const snapDocId = bpState.activeDoc.docId;
    const snapPage = bpState.activePage;
    const snapPanX = bpState.panX;
    const snapPanY = bpState.panY;
    const snapZoom = bpState.zoom;

    // Skip redundant re-render when the current 1:1 Retina canvas already matches this exact view
    const prevSnap = bpState.detailSnap;
    if (
      prevSnap &&
      prevSnap.docId === snapDocId &&
      prevSnap.page === snapPage &&
      prevSnap.vw === vw &&
      prevSnap.vh === vh &&
      Math.abs(prevSnap.panX - snapPanX) < 0.01 &&
      Math.abs(prevSnap.panY - snapPanY) < 0.01 &&
      Math.abs(prevSnap.zoom - snapZoom) < 1e-6 &&
      detailCanvas.width > 0 &&
      detailCanvas.height > 0
    ) {
      syncViewportDetailTransform();
      return;
    }

    const plan = computeBlueprintViewportTilePlan({
      panX: snapPanX,
      panY: snapPanY,
      zoom: snapZoom,
      stageW: bpState.stageW,
      stageH: bpState.stageH,
      vw,
      vh,
      profile
    });
    if (!plan) return;

    if (bpState.activeDetailRenderTask) {
      try { bpState.activeDetailRenderTask.cancel(); } catch {}
      bpState.activeDetailRenderTask = null;
    }

    // On low-RAM devices, release hidden stale canvas pixels before allocating the next buffer
    if (profile.lowRam && detailCanvas.classList.contains('hidden')) {
      releaseBpCanvas(detailCanvas);
      bpState.detailSnap = null;
    }

    const serial = ++bpState.detailRenderSerial;
    const proxy = await getOrLoadPdfProxy(snapDocId);
    const page = await proxy.getPage(snapPage);
    let offscreen = null;
    let task = null;
    try {
      if (
        serial !== bpState.detailRenderSerial ||
        !bpState.isOpen ||
        bpState.isInteracting ||
        bpState.activeDoc?.docId !== snapDocId ||
        bpState.activePage !== snapPage
      ) {
        return;
      }

      offscreen = document.createElement('canvas');
      offscreen.width = plan.outW;
      offscreen.height = plan.outH;
      const offCtx = offscreen.getContext('2d', { alpha: false });
      if (!offCtx) return;

      offCtx.fillStyle = '#ffffff';
      offCtx.fillRect(0, 0, plan.outW, plan.outH);
      offCtx.imageSmoothingEnabled = true;
      offCtx.imageSmoothingQuality = 'high';

      const vp = page.getViewport({
        scale: plan.effScale,
        offsetX: -plan.stageLeft * plan.effScale,
        offsetY: -plan.stageTop * plan.effScale
      });

      task = page.render({ canvasContext: offCtx, viewport: vp, intent: 'display' });
      bpState.activeDetailRenderTask = task;

      await task.promise;
      if (
        serial !== bpState.detailRenderSerial ||
        !bpState.isOpen ||
        bpState.isInteracting ||
        bpState.activeDoc?.docId !== snapDocId ||
        bpState.activePage !== snapPage ||
        Math.abs(bpState.panX - snapPanX) > 0.5 ||
        Math.abs(bpState.panY - snapPanY) > 0.5 ||
        Math.abs(bpState.zoom - snapZoom) > 1e-5
      ) {
        return;
      }

      // Atomic zero-copy DOM canvas swap directly into 1:1 viewport space (zero drawImage copy, zero CSS scale blur)
      const currentLiveCanvas = document.getElementById('bpPdfDetailCanvas');
      if (!currentLiveCanvas) return;

      offscreen.id = 'bpPdfDetailCanvas';
      offscreen.className = 'absolute top-0 left-0 block pointer-events-none origin-top-left';
      offscreen.style.zIndex = '2';
      offscreen.style.left = `${plan.rectLeft}px`;
      offscreen.style.top = `${plan.rectTop}px`;
      offscreen.style.width = `${plan.cssW}px`;
      offscreen.style.height = `${plan.cssH}px`;
      offscreen.style.transform = 'none';

      currentLiveCanvas.replaceWith(offscreen);
      offscreen = null; // Ownership transferred to live DOM; do not release in finally
      releaseBpCanvas(currentLiveCanvas);

      bpState.detailSnap = {
        docId: snapDocId,
        page: snapPage,
        panX: snapPanX,
        panY: snapPanY,
        zoom: snapZoom,
        vw,
        vh,
        rectLeft: plan.rectLeft,
        rectTop: plan.rectTop,
        cssW: plan.cssW,
        cssH: plan.cssH,
        stageLeft: plan.stageLeft,
        stageTop: plan.stageTop,
        stageRight: plan.stageRight,
        stageBottom: plan.stageBottom,
        pixelRatio: plan.pixelRatio
      };
      stage.classList.add('bp-crisp-active');
    } catch {
      return;
    } finally {
      if (task && bpState.activeDetailRenderTask === task) {
        bpState.activeDetailRenderTask = null;
      }
      if (offscreen) releaseBpCanvas(offscreen);
      try { page?.cleanup?.(); } catch {}
    }
  }

  function fitViewport(mode = 'page') {
    const viewport = document.getElementById('bpCanvasViewport');
    if (!viewport || !bpState.stageW || !bpState.stageH) return;
    const pad = 24;
    const availW = Math.max(100, viewport.clientWidth - pad * 2);
    const availH = Math.max(100, viewport.clientHeight - pad * 2);
    const nextZoom = mode === 'width'
      ? availW / bpState.stageW
      : Math.min(availW / bpState.stageW, availH / bpState.stageH);
    bpState.zoom = Math.min(bpState.maxZoom, Math.max(bpState.minZoom, nextZoom));
    bpState.panX = (viewport.clientWidth - bpState.stageW * bpState.zoom) / 2;
    bpState.panY = (viewport.clientHeight - bpState.stageH * bpState.zoom) / 2;
    applyStageTransform();
    scheduleViewportDetailRender();
  }

  function zoomViewportAroundCenter(factor) {
    const viewport = document.getElementById('bpCanvasViewport');
    if (!viewport || !bpState.activeDoc) return;
    const cx = viewport.clientWidth / 2;
    const cy = viewport.clientHeight / 2;
    const nextZoom = Math.min(bpState.maxZoom, Math.max(bpState.minZoom, bpState.zoom * factor));
    if (nextZoom === bpState.zoom) return;
    bpState.panX = cx - (cx - bpState.panX) * (nextZoom / bpState.zoom);
    bpState.panY = cy - (cy - bpState.panY) * (nextZoom / bpState.zoom);
    bpState.zoom = nextZoom;
    applyStageTransform();
    scheduleViewportDetailRender();
  }

  function panViewportBy(dx, dy) {
    const viewport = document.getElementById('bpCanvasViewport');
    if (!viewport || !bpState.activeDoc) return;
    const vw = viewport.clientWidth || 360;
    const vh = viewport.clientHeight || 360;
    const sheetW = (bpState.stageW || 0) * (bpState.zoom || 1);
    const sheetH = (bpState.stageH || 0) * (bpState.zoom || 1);
    const minPanX = vw * 0.5 - sheetW - 80;
    const maxPanX = vw * 0.5 + 80;
    const minPanY = vh * 0.5 - sheetH - 80;
    const maxPanY = vh * 0.5 + 80;
    bpState.panX = Math.max(minPanX, Math.min(maxPanX, bpState.panX + dx));
    bpState.panY = Math.max(minPanY, Math.min(maxPanY, bpState.panY + dy));
    applyStageTransform();
  }

  function stopKeyboardPan(triggerDetailRender = false) {
    const kn = bpState.keyNav;
    if (!kn) return;
    const hadKeys = kn.keys.size > 0 || kn.rafId !== null;
    kn.keys.clear();
    kn.shiftHeld = false;
    kn.lastTs = 0;
    if (kn.rafId !== null) {
      cancelAnimationFrame(kn.rafId);
      kn.rafId = null;
    }
    if (bpState.activePointers.size === 0 && !bpState.isDraggingPan) {
      bpState.isInteracting = false;
    }
    if (triggerDetailRender && hadKeys && bpState.isOpen && bpState.activeDoc) {
      scheduleViewportDetailRender();
    }
  }

  function applyStageTransform() {
    const stage = document.getElementById('bpDrawingStage');
    if (stage) {
      stage.style.transform = `translate3d(${bpState.panX}px, ${bpState.panY}px, 0) scale(${bpState.zoom})`;
      stage.style.setProperty('--bp-inv-zoom', String(1 / Math.max(bpState.zoom || 1, 0.15)));
    }
    syncViewportDetailTransform();
    const zoomLabel = document.getElementById('bpZoomPercentLabel');
    if (zoomLabel) zoomLabel.textContent = `${Math.round(bpState.zoom * 100)}%`;
    window.ACTBlueprintMeasure?.onTransformChanged?.(bpState.zoom);
  }

  function renderCalloutOverlays() {
    const layer = document.getElementById('bpCalloutOverlayLayer');
    if (!layer) return;
    layer.innerHTML = '';
    if (!bpState.activeDoc) return;

    const pageLinks = bpState.calloutLinks.filter(
      (l) => l.sourceDocId === bpState.activeDoc.docId && Number(l.sourcePage) === Number(bpState.activePage)
    );

    pageLinks.forEach((link) => {
      const badge = document.createElement('div');
      const colorCls = link.color === 'amber' ? 'bp-callout-amber'
        : link.color === 'emerald' ? 'bp-callout-emerald'
        : 'bp-callout-blue';
      badge.className = `bp-callout-badge ${colorCls}`;
      badge.style.left = `${(link.x * 100).toFixed(4)}%`;
      badge.style.top = `${(link.y * 100).toFixed(4)}%`;
      badge.style.width = `${((link.w || 0.018) * 100).toFixed(4)}%`;
      badge.style.height = `${((link.h || 0.026) * 100).toFixed(4)}%`;
      const autoTag = link.isAutoScanned ? ' [Auto-Scanned]' : '';
      badge.title = `${link.label}${link.detailTitle ? ` — ${link.detailTitle}` : ''} → ${link.targetDocName} (Pg ${link.targetPage})${autoTag}`;

      const rawDesc = String(link.detailTitle || '').trim();
      const isGenericAutoDesc = /^(auto-linked callout|ai callout)$/i.test(rawDesc);
      if (!link.isAutoScanned && rawDesc && !isGenericAutoDesc) {
        const tag = document.createElement('span');
        const posClasses = ['bp-callout-desc-tag', `bp-callout-desc-${link.color || 'blue'}`];
        if (link.y < 0.04) posClasses.push('bp-desc-below');
        if (link.x < 0.06) posClasses.push('bp-desc-left');
        else if (link.x + (link.w || 0.018) > 0.94) posClasses.push('bp-desc-right');
        tag.className = posClasses.join(' ');
        tag.textContent = rawDesc;
        badge.appendChild(tag);
      }

      badge.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (bpState.addLinkMode && canEditCallouts()) {
          openCalloutModalForEdit(link);
          return;
        }
        await openBlueprintDocument(link.targetDocId, link.targetPage || 1, true, link);
      });
      layer.appendChild(badge);
    });
  }

  function bindViewportInteractions() {
    const viewport = document.getElementById('bpCanvasViewport');
    const rubberband = document.getElementById('bpCalloutRubberband');
    if (!viewport) return;

    const clientToNorm = (clientX, clientY) => {
      const rect = viewport.getBoundingClientRect();
      const stageX = (clientX - rect.left - bpState.panX) / bpState.zoom;
      const stageY = (clientY - rect.top - bpState.panY) / bpState.zoom;
      return {
        x: Math.max(0, Math.min(1, stageX / (bpState.stageW || 1))),
        y: Math.max(0, Math.min(1, stageY / (bpState.stageH || 1)))
      };
    };

    viewport.addEventListener('wheel', (e) => {
      if (!bpState.activeDoc || !bpState.isOpen) return;
      e.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      const nextZoom = Math.min(bpState.maxZoom, Math.max(bpState.minZoom, bpState.zoom * factor));
      bpState.panX = mx - (mx - bpState.panX) * (nextZoom / bpState.zoom);
      bpState.panY = my - (my - bpState.panY) * (nextZoom / bpState.zoom);
      bpState.zoom = nextZoom;
      applyStageTransform();
      scheduleViewportDetailRender();
    }, { passive: false });

    // -------------------------------------------------------------------
    // PULL-PAST-EDGE SWIPE NAVIGATION & IN-VIEWER SEARCH HIGHLIGHTING
    // -------------------------------------------------------------------
    function ensureSwipeAndSearchStyles() {
      if (document.getElementById('bpSwipeSearchStyles')) return;
      const st = document.createElement('style');
      st.id = 'bpSwipeSearchStyles';
      st.textContent = `
        .bp-search-highlight {
          position: absolute;
          background: rgba(251, 191, 36, 0.36);
          border: 2px solid rgba(217, 119, 6, 0.88);
          border-radius: 3px;
          box-sizing: border-box;
          pointer-events: none;
        }
        .bp-search-highlight-active {
          background: rgba(249, 115, 22, 0.42);
          border: 2.5px solid rgba(234, 88, 12, 0.98);
          box-shadow: 0 0 0 4px rgba(251, 146, 60, 0.42);
          z-index: 2;
        }
        #bpSwipePreviewPill {
          transition: transform 0.14s ease, background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease, opacity 0.14s ease;
        }
        #bpSwipePreviewPill.is-ready {
          background-color: #0ea5e9;
          border-color: #38bdf8;
          color: #020617;
          transform: translateY(-50%) scale(1.04);
        }
        #bpSwipePreviewPill.is-boundary {
          background-color: rgba(30, 41, 59, 0.9);
          border-color: rgba(100, 116, 139, 0.65);
          color: #cbd5e1;
        }
      `;
      document.head.appendChild(st);
    }
    ensureSwipeAndSearchStyles();

    function isMeasureModeActive() {
      const dock = document.getElementById('bpMeasureDock');
      return Boolean(dock && !dock.classList.contains('hidden'));
    }

    function hideSwipePreviewPill() {
      const pill = document.getElementById('bpSwipePreviewPill');
      if (!pill) return;
      pill.classList.add('hidden');
      pill.classList.remove('is-ready', 'is-boundary');
      pill.style.left = '';
      pill.style.right = '';
    }

    function updateSwipePreviewPill(direction, target, pullPx, thresholdPx) {
      const pill = document.getElementById('bpSwipePreviewPill');
      const iconEl = document.getElementById('bpSwipePreviewIcon');
      const actEl = document.getElementById('bpSwipePreviewAction');
      const nameEl = document.getElementById('bpSwipePreviewName');
      if (!pill) return;

      pill.classList.remove('hidden', 'is-ready', 'is-boundary');
      if (direction === 'next') {
        pill.style.right = '12px';
        pill.style.left = '';
      } else {
        pill.style.left = '12px';
        pill.style.right = '';
      }

      if (!target) {
        pill.classList.add('is-boundary');
        if (iconEl) iconEl.textContent = direction === 'next' ? '⇥' : '⇤';
        if (actEl) actEl.textContent = direction === 'next' ? 'End of Folder' : 'First Sheet';
        if (nameEl) nameEl.textContent = 'No more PDFs';
        return;
      }

      const ready = pullPx >= thresholdPx;
      if (ready) pill.classList.add('is-ready');
      if (iconEl) iconEl.textContent = direction === 'next' ? '→' : '←';
      if (actEl) {
        if (target.type === 'page') {
          actEl.textContent = ready
            ? (direction === 'next' ? 'Release for Next Page' : 'Release for Prev Page')
            : (direction === 'next' ? 'Pull for Next Page' : 'Pull for Prev Page');
        } else {
          actEl.textContent = ready
            ? (direction === 'next' ? 'Release for Next Sheet' : 'Release for Prev Sheet')
            : (direction === 'next' ? 'Pull for Next Sheet' : 'Pull for Prev Sheet');
        }
      }
      if (nameEl) nameEl.textContent = target.label || '';
    }

    viewport.addEventListener('pointerdown', (e) => {
      if (!bpState.activeDoc || !bpState.isOpen) return;
      if (e.target.closest('.bp-callout-badge') || e.target.closest('button')) return;
      if (e.target.closest('[data-bp-measure-ui]') || e.target.closest('.bp-m-handle')) return;

      viewport.setPointerCapture(e.pointerId);
      bpState.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (bpState.addLinkMode && canEditCallouts() && bpState.activePointers.size === 1) {
        bpState.isDrawingCallout = true;
        const pt = clientToNorm(e.clientX, e.clientY);
        bpState.drawStartNormX = pt.x;
        bpState.drawStartNormY = pt.y;
        if (rubberband) {
          rubberband.style.left = `${pt.x * 100}%`;
          rubberband.style.top = `${pt.y * 100}%`;
          rubberband.style.width = '0%';
          rubberband.style.height = '0%';
          rubberband.classList.remove('hidden');
        }
        return;
      }

      if (bpState.activePointers.size === 1) {
        bpState.isDraggingPan = true;
        bpState.isInteracting = true;
        bpState.panStartX = e.clientX;
        bpState.panStartY = e.clientY;
        bpState.panOriginX = bpState.panX;
        bpState.panOriginY = bpState.panY;
        bpState.swipeGesture = {
          hadPinch: false,
          committed: false,
          direction: null,
          target: null,
          vibrated: false
        };
        viewport.classList.replace('cursor-grab', 'cursor-grabbing');
      } else if (bpState.activePointers.size === 2) {
        bpState.isDraggingPan = false;
        if (bpState.swipeGesture) bpState.swipeGesture.hadPinch = true;
        hideSwipePreviewPill();
        const pts = Array.from(bpState.activePointers.values());
        const rect = viewport.getBoundingClientRect();
        bpState.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
        bpState.pinchStartZoom = bpState.zoom;
        bpState.pinchLastMidX = ((pts[0].x + pts[1].x) / 2) - rect.left;
        bpState.pinchLastMidY = ((pts[0].y + pts[1].y) / 2) - rect.top;
      }
    });

    viewport.addEventListener('pointermove', (e) => {
      if (!bpState.activePointers.has(e.pointerId)) return;
      bpState.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (bpState.isDrawingCallout) {
        const pt = clientToNorm(e.clientX, e.clientY);
        const x = Math.min(bpState.drawStartNormX, pt.x);
        const y = Math.min(bpState.drawStartNormY, pt.y);
        const w = Math.abs(pt.x - bpState.drawStartNormX);
        const h = Math.abs(pt.y - bpState.drawStartNormY);
        if (rubberband) {
          rubberband.style.left = `${x * 100}%`;
          rubberband.style.top = `${y * 100}%`;
          rubberband.style.width = `${w * 100}%`;
          rubberband.style.height = `${h * 100}%`;
        }
        return;
      }

      if (bpState.activePointers.size === 2) {
        const pts = Array.from(bpState.activePointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const midX = (pts[0].x + pts[1].x) / 2;
        const midY = (pts[0].y + pts[1].y) / 2;
        const rect = viewport.getBoundingClientRect();
        const vx = midX - rect.left;
        const vy = midY - rect.top;
        const prevMidX = Number.isFinite(bpState.pinchLastMidX) ? bpState.pinchLastMidX : vx;
        const prevMidY = Number.isFinite(bpState.pinchLastMidY) ? bpState.pinchLastMidY : vy;
        bpState.panX += (vx - prevMidX);
        bpState.panY += (vy - prevMidY);
        bpState.pinchLastMidX = vx;
        bpState.pinchLastMidY = vy;
        const nextZoom = Math.min(
          bpState.maxZoom,
          Math.max(bpState.minZoom, bpState.pinchStartZoom * (dist / bpState.pinchStartDist))
        );
        bpState.panX = vx - (vx - bpState.panX) * (nextZoom / bpState.zoom);
        bpState.panY = vy - (vy - bpState.panY) * (nextZoom / bpState.zoom);
        bpState.zoom = nextZoom;
        applyStageTransform();
        return;
      }

      if (bpState.isDraggingPan) {
        const dx = e.clientX - bpState.panStartX;
        const dy = e.clientY - bpState.panStartY;
        bpState.panX = bpState.panOriginX + dx;
        bpState.panY = bpState.panOriginY + dy;
        applyStageTransform();

        const sg = bpState.swipeGesture;
        if (sg && !sg.hadPinch && !bpState.addLinkMode && !bpState.isDrawingCallout && !isMeasureModeActive()) {
          const vw = viewport.clientWidth || 360;
          const sheetW = (bpState.stageW || 0) * (bpState.zoom || 1);
          const restGap = Math.max(0, (vw - sheetW) / 2);
          const pullNext = dx < -30 ? Math.max(0, (vw - (bpState.panX + sheetW)) - restGap) : 0;
          const pullPrev = dx > 30 ? Math.max(0, bpState.panX - restGap) : 0;
          const horizDominant = Math.abs(dx) >= Math.abs(dy) * 0.85;
          const threshold = Math.min(150, Math.max(82, vw * 0.26));

          if (horizDominant && (pullNext > 28 || pullPrev > 28)) {
            const dir = pullNext >= pullPrev ? 'next' : 'prev';
            const pullPx = dir === 'next' ? pullNext : pullPrev;
            const target = getAdjacentNavTarget(dir);
            sg.direction = dir;
            sg.target = target;
            sg.committed = Boolean(target && pullPx >= threshold);
            updateSwipePreviewPill(dir, target, pullPx, threshold);
            if (sg.committed && !sg.vibrated) {
              sg.vibrated = true;
              try { navigator.vibrate?.(10); } catch {}
            } else if (!sg.committed) {
              sg.vibrated = false;
            }
          } else {
            sg.direction = null;
            sg.target = null;
            sg.committed = false;
            sg.vibrated = false;
            hideSwipePreviewPill();
          }
        }
      }
    });

    const endPointer = (e, isCancelled = false) => {
      const wasTracked = bpState.activePointers.delete(e.pointerId);
      if (!wasTracked && !bpState.isDrawingCallout) return;

      if (bpState.isDrawingCallout) {
        bpState.isDrawingCallout = false;
        rubberband?.classList.add('hidden');
        if (!isCancelled) {
          const pt = clientToNorm(e.clientX, e.clientY);
          const rawW = Math.abs(pt.x - bpState.drawStartNormX);
          const rawH = Math.abs(pt.y - bpState.drawStartNormY);
          const STANDARD_W = 0.018;
          const STANDARD_H = 0.026;

          let rect;
          if (rawW < 0.005 && rawH < 0.005) {
            rect = {
              x: Math.max(0, Math.min(1 - STANDARD_W, pt.x - STANDARD_W / 2)),
              y: Math.max(0, Math.min(1 - STANDARD_H, pt.y - STANDARD_H / 2)),
              w: STANDARD_W,
              h: STANDARD_H
            };
          } else {
            rect = {
              x: Math.min(bpState.drawStartNormX, pt.x),
              y: Math.min(bpState.drawStartNormY, pt.y),
              w: Math.max(0.005, rawW),
              h: Math.max(0.005, rawH)
            };
          }
          openCalloutModalForNewLink(rect);
        }
      }

      if (bpState.activePointers.size === 1 && !bpState.addLinkMode) {
        // Smoothly transition from 2-finger pinch back into 1-finger pan without triggering a sheet swipe
        const remaining = Array.from(bpState.activePointers.values())[0];
        if (remaining) {
          bpState.isDraggingPan = true;
          bpState.panStartX = remaining.x;
          bpState.panStartY = remaining.y;
          bpState.panOriginX = bpState.panX;
          bpState.panOriginY = bpState.panY;
          bpState.swipeGesture = { hadPinch: true, committed: false, direction: null, target: null, vibrated: false };
        }
        return;
      }

      if (bpState.activePointers.size === 0) {
        const sg = bpState.swipeGesture;
        const shouldFlip = Boolean(!isCancelled && sg && sg.committed && sg.target && sg.direction);
        const flipDir = sg?.direction || null;
        bpState.swipeGesture = null;
        bpState.pinchLastMidX = NaN;
        bpState.pinchLastMidY = NaN;
        hideSwipePreviewPill();
        bpState.isDraggingPan = false;
        bpState.isInteracting = false;
        viewport.classList.replace('cursor-grabbing', 'cursor-grab');
        if (shouldFlip && flipDir) {
          navigateAdjacentSheet(flipDir);
        } else {
          scheduleViewportDetailRender();
        }
      }
    };

    const resetViewportPointers = () => {
      bpState.activePointers.clear();
      bpState.isDrawingCallout = false;
      rubberband?.classList.add('hidden');
      bpState.swipeGesture = null;
      bpState.pinchLastMidX = NaN;
      bpState.pinchLastMidY = NaN;
      hideSwipePreviewPill();
      bpState.isDraggingPan = false;
      bpState.isInteracting = false;
      viewport.classList.replace('cursor-grabbing', 'cursor-grab');
      stopKeyboardPan(false);
    };

    viewport.addEventListener('pointerup', (e) => endPointer(e, false));
    viewport.addEventListener('pointercancel', (e) => endPointer(e, true));
    viewport.addEventListener('lostpointercapture', (e) => endPointer(e, true));
    window.addEventListener('blur', resetViewportPointers);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') resetViewportPointers();
    });

    // -------------------------------------------------------------------
    // ALWAYS-ON KEYBOARD NAVIGATION (Works during viewing, callout linking,
    // scale calibration, distance, and area measurement placement)
    // -------------------------------------------------------------------
    const ARROW_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
    const BLOCKING_MODAL_IDS = [
      'bpDropboxModal',
      'bpCalloutModal',
      'bpFolderOfflineModal',
      'bpScaleModal',
      'bpCalLengthModal',
      'pinLoginModal',
      'calcModal',
      'receiptModal',
      'timeModal'
    ];

    const isBlueprintTextInputTarget = (el) => {
      if (!el || el === document.body || el === document.documentElement) return false;
      if (el.isContentEditable) return true;
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (tag === 'INPUT') {
        const type = String(el.type || 'text').toLowerCase();
        // Never block arrow-key panning for non-text inputs (buttons/checkboxes/radios)
        return !['button', 'submit', 'reset', 'checkbox', 'radio'].includes(type);
      }
      return false;
    };

    const hasBlockingBlueprintModalOpen = () => {
      for (const id of BLOCKING_MODAL_IDS) {
        const el = document.getElementById(id);
        if (el && !el.classList.contains('hidden')) return true;
      }
      return false;
    };

    const stepKeyboardPan = (nowTs) => {
      const kn = bpState.keyNav;
      if (!bpState.isOpen || !bpState.activeDoc || kn.keys.size === 0 || hasBlockingBlueprintModalOpen()) {
        stopKeyboardPan(true);
        return;
      }
      const prevTs = kn.lastTs || nowTs;
      kn.lastTs = nowTs;
      const dtSec = Math.min(0.06, Math.max(0.001, (nowTs - prevTs) / 1000));

      let dirX = 0;
      let dirY = 0;
      if (kn.keys.has('ArrowLeft')) dirX += 1;
      if (kn.keys.has('ArrowRight')) dirX -= 1;
      if (kn.keys.has('ArrowUp')) dirY += 1;
      if (kn.keys.has('ArrowDown')) dirY -= 1;

      if (dirX !== 0 || dirY !== 0) {
        if (dirX !== 0 && dirY !== 0) {
          dirX *= Math.SQRT1_2;
          dirY *= Math.SQRT1_2;
        }
        const speedPxPerSec = kn.shiftHeld ? 1400 : 560;
        panViewportBy(dirX * speedPxPerSec * dtSec, dirY * speedPxPerSec * dtSec);
      }

      kn.rafId = requestAnimationFrame(stepKeyboardPan);
    };

    document.addEventListener('keydown', (e) => {
      if (!bpState.isOpen || !bpState.activeDoc) return;
      if (e.ctrlKey || e.metaKey) return;
      if (hasBlockingBlueprintModalOpen()) return;
      const activeEl = document.activeElement;
      if (isBlueprintTextInputTarget(e.target) || isBlueprintTextInputTarget(activeEl)) return;

      // Alt + Left/Right flips adjacent sheet/page
      if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        if (!e.repeat) {
          navigateAdjacentSheet(e.key === 'ArrowLeft' ? 'prev' : 'next');
        }
        return;
      }
      if (e.altKey) return;

      // Arrow keys ALWAYS pan the blueprint sheet — including while marking
      // scale calibration, distance, area, or callout points
      if (ARROW_KEYS.has(e.key)) {
        e.preventDefault();
        const kn = bpState.keyNav;
        kn.shiftHeld = Boolean(e.shiftKey);
        const wasEmpty = kn.keys.size === 0;
        const isNewKey = !kn.keys.has(e.key);
        kn.keys.add(e.key);
        bpState.isInteracting = true;

        // Immediate tactile nudge on initial key press for precision alignment
        if (isNewKey && !e.repeat) {
          const nudge = kn.shiftHeld ? 60 : 24;
          const dx = e.key === 'ArrowLeft' ? nudge : e.key === 'ArrowRight' ? -nudge : 0;
          const dy = e.key === 'ArrowUp' ? nudge : e.key === 'ArrowDown' ? -nudge : 0;
          panViewportBy(dx, dy);
        }

        if (wasEmpty || kn.rafId === null) {
          kn.lastTs = performance.now();
          kn.rafId = requestAnimationFrame(stepKeyboardPan);
        }
        return;
      }

      // Keyboard zoom & fit shortcuts (centered on viewport)
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomViewportAroundCenter(1.2);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomViewportAroundCenter(1 / 1.2);
      } else if (e.key === '0') {
        e.preventDefault();
        fitViewport('page');
      } else if (e.key === 'PageUp' && !e.repeat) {
        e.preventDefault();
        navigateAdjacentSheet('prev');
      } else if (e.key === 'PageDown' && !e.repeat) {
        e.preventDefault();
        navigateAdjacentSheet('next');
      }
    });

    document.addEventListener('keyup', (e) => {
      const kn = bpState.keyNav;
      if (!kn) return;
      if (e.key === 'Shift') {
        kn.shiftHeld = false;
      }
      if (ARROW_KEYS.has(e.key)) {
        kn.keys.delete(e.key);
        kn.shiftHeld = Boolean(e.shiftKey);
        if (kn.keys.size === 0) {
          stopKeyboardPan(true);
        }
      }
    });

    window.addEventListener('resize', () => {
      if (bpState.isOpen) {
        positionBlueprintsSection();
        if (bpState.activeDoc) scheduleViewportDetailRender();
      }
    });
  }

  // -----------------------------------------------------------------------
  // 9. DROPBOX BROWSER, PINNED SETS STRIP & OFFLINE FOLDER BROWSER UI
  // -----------------------------------------------------------------------
  function switchDropboxModalTab(tabName) {
    const isOffline = tabName === 'offline';
    const dropboxPanel = document.getElementById('bpModalPanelDropbox');
    const offlinePanel = document.getElementById('bpModalPanelOffline');
    const dropboxBtn = document.getElementById('bpModalTabDropboxBtn');
    const offlineBtn = document.getElementById('bpModalTabOfflineBtn');

    if (isOffline) {
      dropboxPanel?.classList.add('hidden');
      offlinePanel?.classList.remove('hidden');
      if (offlineBtn) {
        offlineBtn.className = 'px-3 py-1.5 rounded-t-lg text-xs font-bold bg-white text-slate-900 border-t border-x border-slate-200';
      }
      if (dropboxBtn) {
        dropboxBtn.className = 'px-3 py-1.5 rounded-t-lg text-xs font-semibold text-slate-600 hover:text-slate-900';
      }
      renderOfflineModalList();
    } else {
      offlinePanel?.classList.add('hidden');
      dropboxPanel?.classList.remove('hidden');
      if (dropboxBtn) {
        dropboxBtn.className = 'px-3 py-1.5 rounded-t-lg text-xs font-bold bg-white text-slate-900 border-t border-x border-slate-200';
      }
      if (offlineBtn) {
        offlineBtn.className = 'px-3 py-1.5 rounded-t-lg text-xs font-semibold text-slate-600 hover:text-slate-900';
      }
    }
    updateDropboxBackButton();
  }

  function ensureDropboxBackButton() {
    let btn = document.getElementById('bpDbxModalBackBtn');
    if (btn) return btn;

    const modal = document.getElementById('bpDropboxModal');
    const closeBtn = document.getElementById('bpCloseDropboxModalBtn');
    const localBtn = document.getElementById('bpOpenLocalPdfPickerBtn');
    const dot = document.getElementById('bpModalDbxStatusDot');
    const sub = document.getElementById('bpModalDbxAccountSubtitle');
    if (!modal || (!dot && !sub)) return null;

    let notifierBlock = dot || sub;
    while (notifierBlock && notifierBlock.parentElement && notifierBlock.parentElement !== modal) {
      const parent = notifierBlock.parentElement;
      if ((closeBtn && parent.contains(closeBtn)) || (localBtn && parent.contains(localBtn))) {
        break;
      }
      notifierBlock = parent;
    }

    if (!notifierBlock || !notifierBlock.parentNode) return null;

    notifierBlock.classList.add('hidden');
    if (sub && !notifierBlock.contains(sub)) {
      let subBlock = sub;
      while (subBlock && subBlock.parentElement && subBlock.parentElement !== notifierBlock.parentElement) {
        subBlock = subBlock.parentElement;
      }
      if (subBlock && subBlock !== notifierBlock) subBlock.classList.add('hidden');
    }

    btn = document.createElement('button');
    btn.id = 'bpDbxModalBackBtn';
    btn.type = 'button';
    btn.innerHTML = `<span class="text-sm leading-none">←</span><span>Back</span>`;
    btn.addEventListener('click', () => {
      const onOfflineTab = !document.getElementById('bpModalPanelOffline')?.classList.contains('hidden');
      const rootPath = getLockedRoot();

      if (onOfflineTab) {
        const curOff = bpState.offlineBrowserPath || '';
        if (curOff === LOCAL_IMPORTS_VIRTUAL_PATH) {
          bpState.offlineBrowserPath = '';
          renderOfflineModalList();
          return;
        }
        if (curOff && curOff.toLowerCase() !== rootPath.toLowerCase()) {
          bpState.offlineBrowserPath = getParentFolderPath(curOff);
          renderOfflineModalList();
          return;
        }
        if (curOff && curOff.toLowerCase() === rootPath.toLowerCase() && getOfflineDocsInFolder(LOCAL_IMPORTS_VIRTUAL_PATH).length > 0) {
          bpState.offlineBrowserPath = '';
          renderOfflineModalList();
          return;
        }
        if (isAppOnline()) {
          switchDropboxModalTab('dropbox');
        }
        return;
      }

      const curPath = clampPath(bpState.dbxPath || '');
      if (curPath && curPath.toLowerCase() !== rootPath.toLowerCase()) {
        loadDropboxFolder(getParentFolderPath(curPath));
      }
    });

    notifierBlock.parentNode.insertBefore(btn, notifierBlock);
    return btn;
  }

  function updateDropboxBackButton() {
    const btn = ensureDropboxBackButton();
    if (!btn) return;

    const onOfflineTab = !document.getElementById('bpModalPanelOffline')?.classList.contains('hidden');
    const rootPath = getLockedRoot();

    let enabled = false;
    let tooltip = `At top folder (${rootPath})`;

    if (onOfflineTab) {
      const curOff = bpState.offlineBrowserPath || '';
      const hasLocal = getOfflineDocsInFolder(LOCAL_IMPORTS_VIRTUAL_PATH).length > 0;
      const canStepUpOffline =
        curOff === LOCAL_IMPORTS_VIRTUAL_PATH ||
        Boolean(curOff && curOff.toLowerCase() !== rootPath.toLowerCase()) ||
        Boolean(curOff && curOff.toLowerCase() === rootPath.toLowerCase() && hasLocal);

      if (canStepUpOffline) {
        enabled = true;
        tooltip = 'Up one offline folder';
      } else if (isAppOnline()) {
        enabled = true;
        tooltip = 'Back to Dropbox Browser';
      }
    } else {
      const curPath = clampPath(bpState.dbxPath || '');
      const canGoUp = Boolean(curPath && curPath.toLowerCase() !== rootPath.toLowerCase());
      enabled = canGoUp;
      if (canGoUp) tooltip = `Back to ${getParentFolderPath(curPath)}`;
    }

    btn.disabled = !enabled;
    btn.title = tooltip;
    btn.className = enabled
      ? 'h-8 px-3 rounded-lg text-xs font-extrabold bg-sky-600 hover:bg-sky-700 active:scale-[0.98] text-white border border-sky-700 shadow-sm inline-flex items-center gap-1.5 shrink-0 transition cursor-pointer'
      : 'h-8 px-3 rounded-lg text-xs font-bold bg-slate-100 text-slate-400 border border-slate-200 inline-flex items-center gap-1.5 shrink-0 opacity-50 cursor-not-allowed';
  }

  function buildPinnedSetsStrip(mode) {
    if (!bpState.pinnedSets.length) return null;

    const box = document.createElement('div');
    box.className = 'rounded-xl bg-amber-50/80 border border-amber-300/80 p-2.5 space-y-2';
    box.innerHTML = `
      <div class="flex items-center justify-between gap-2">
        <span class="text-[10px] font-extrabold uppercase tracking-wider text-amber-900">★ Pinned Drawing Sets (${bpState.pinnedSets.length})</span>
        <span class="text-[10px] font-semibold text-amber-800/80">This device</span>
      </div>
      <div class="flex flex-wrap gap-1.5" data-pin-chips="1"></div>
    `;

    const chipsWrap = box.querySelector('[data-pin-chips]');
    bpState.pinnedSets.forEach((pin) => {
      const isFolder = pin.kind === 'folder';
      const offlineCount = isFolder ? getOfflineDocsInFolder(pin.path).length : bpState.offlineSets.has(pin.docId) ? 1 : 0;
      const chip = document.createElement('div');
      chip.className =
        'inline-flex items-center rounded-lg bg-white border border-amber-300 shadow-sm overflow-hidden max-w-full';
      chip.innerHTML = `
        <button type="button" data-open-pin="1"
          class="px-2.5 py-1.5 text-xs font-bold text-slate-900 hover:bg-amber-100/60 flex items-center gap-1.5 min-w-0 transition">
          <span class="shrink-0">${isFolder ? '📁' : '📄'}</span>
          <span class="truncate max-w-[180px]">${escapeHtml(pin.name)}</span>
          ${
            offlineCount > 0
              ? `<span class="text-[9px] font-mono px-1 py-0.5 rounded bg-emerald-100 text-emerald-800 shrink-0">${isFolder ? `${offlineCount} off` : '✓'}</span>`
              : ''
          }
        </button>
        <button type="button" data-unpin="1" title="Unpin"
          class="px-2 py-1.5 text-[11px] font-bold text-slate-400 hover:text-rose-600 hover:bg-rose-50 border-l border-amber-200 transition">
          ✕
        </button>
      `;

      chip.querySelector('[data-open-pin]').addEventListener('click', async () => {
        if (isFolder) {
          if (mode === 'offline' || !isAppOnline()) {
            bpState.offlineBrowserPath = clampPath(pin.path);
            bpState.offlineSearchQuery = '';
            switchDropboxModalTab('offline');
          } else {
            loadDropboxFolder(pin.path);
          }
        } else {
          if (!isAppOnline() && !bpState.offlineSets.has(pin.docId)) {
            notify(`"${pin.name}" is not saved offline on this device.`, 'warning');
            return;
          }
          document.getElementById('bpDropboxModal')?.classList.add('hidden');
          await openBlueprintDocument(pin.docId, 1, false, { targetPath: pin.path, targetDocName: pin.name });
        }
      });

      chip.querySelector('[data-unpin]').addEventListener('click', (e) => {
        e.stopPropagation();
        togglePinItem(pin);
      });

      chipsWrap.appendChild(chip);
    });

    return box;
  }

  function ensureDropboxFolderActionBar() {
    let bar = document.getElementById('bpDbxFolderActionBar');
    if (bar) return bar;

    const crumbBar = document.getElementById('bpDbxBreadcrumbBar');
    if (!crumbBar || !crumbBar.parentNode) return null;

    bar = document.createElement('div');
    bar.id = 'bpDbxFolderActionBar';
    bar.className = 'px-3 py-1.5 bg-slate-100 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 shrink-0';
    crumbBar.parentNode.insertBefore(bar, crumbBar.nextSibling);
    return bar;
  }

  function renderDropboxFolderActionBar() {
    const bar = ensureDropboxFolderActionBar();
    if (!bar) return;

    const curPath = clampPath(bpState.dbxPath || '');
    const curName = curPath.split('/').filter(Boolean).pop() || getLockedRoot();
    const pinned = isPinned('folder', curPath);
    const offlineDocs = getOfflineDocsInFolder(curPath);
    const offlineBytes = offlineDocs.reduce((s, d) => s + (Number(d.size) || 0), 0);

    bar.innerHTML = `
      <div class="text-[11px] font-semibold text-slate-600 truncate min-w-0">
        ${
          offlineDocs.length > 0
            ? `<span class="text-emerald-700 font-bold">✓ ${offlineDocs.length} PDF${offlineDocs.length === 1 ? '' : 's'} offline</span> (${formatBytes(offlineBytes)})`
            : `<span>Folder actions for <strong class="text-slate-800">${escapeHtml(curName)}</strong></span>`
        }
      </div>
      <div class="flex items-center gap-1.5 shrink-0">
        <button id="bpCurFolderPinBtn" type="button"
          class="px-2.5 py-1 rounded-lg text-[11px] font-bold border transition ${
            pinned
              ? 'bg-amber-100 text-amber-900 border-amber-400'
              : 'bg-white hover:bg-amber-50 text-slate-700 border-slate-300'
          }">
          ${pinned ? '★ Pinned' : '☆ Pin Set'}
        </button>
        <button id="bpCurFolderOfflineBtn" type="button" ${!isAppOnline() ? 'disabled' : ''}
          class="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-45 text-white border border-emerald-700 shadow-sm transition">
          ⬇ Download Folder Offline
        </button>
      </div>
    `;

    document.getElementById('bpCurFolderPinBtn').onclick = () => {
      togglePinItem({ kind: 'folder', name: curName, path: curPath });
      renderDropboxFolderActionBar();
    };
    document.getElementById('bpCurFolderOfflineBtn').onclick = () => {
      startFolderOfflineDownloadFlow(curPath, curName);
    };
  }

  function updateConnectionBadges() {
    const connected = bpState.dropboxConnected;
    const dot1 = document.getElementById('bpStatusDot');
    const dot2 = document.getElementById('bpModalDbxStatusDot');
    const sub = document.getElementById('bpModalDbxAccountSubtitle');
    const drawerBadge = document.getElementById('drawerDbxBpStatus');
    const adminBadge = document.getElementById('bpAdminConnBadge');
    const adminInfo = document.getElementById('bpAdminStatusInfo');
    const adminRootLbl = document.getElementById('bpAdminLockedRootLabel');
    const adminDiscBtn = document.getElementById('bpAdminDisconnectBtn');
    const adminClientInput = document.getElementById('bpAdminClientIdInput');
    const adminRedirInput = document.getElementById('bpAdminRedirectUriInput');
    const autoScanToggle = document.getElementById('bpAdminAutoScanToggle');
    const modelSelect = document.getElementById('bpAdminGeminiModelSelect');
    const scanModeSelect = document.getElementById('bpAdminScanModeSelect');

    if (adminRootLbl) adminRootLbl.textContent = getLockedRoot();
    if (adminRedirInput) adminRedirInput.value = DropboxProxy.getRedirectUri();
    if (autoScanToggle) autoScanToggle.checked = isAutoScanEnabled();
    if (modelSelect) modelSelect.value = getBlueprintModelPreference();
    if (scanModeSelect) scanModeSelect.value = getBlueprintScanMode();
    if (adminClientInput && !adminClientInput.value) {
      adminClientInput.value = bpState.dbxClientId || SafeStorage.get('bp_dbx_client_id_draft', '');
    }

    if (connected) {
      dot1?.classList.remove('bg-amber-300');
      dot1?.classList.add('bg-emerald-400');
      dot2?.classList.remove('bg-amber-400');
      dot2?.classList.add('bg-emerald-400');
      if (sub) sub.textContent = `Connected via Server Proxy • Locked to ${getLockedRoot()}`;
      if (drawerBadge) {
        drawerBadge.textContent = 'Synced';
        drawerBadge.className = 'text-[10px] text-emerald-400 font-mono font-bold';
      }
      if (adminBadge) {
        adminBadge.textContent = 'Connected';
        adminBadge.className = 'text-[11px] font-mono px-2.5 py-1 rounded-lg bg-emerald-950 text-emerald-300 border border-emerald-500/40 shrink-0';
      }
      if (adminInfo) {
        const ts = bpState.dbxUpdatedAt ? new Date(bpState.dbxUpdatedAt).toLocaleString() : 'Active';
        adminInfo.textContent = `Server-side Dropbox token is active (last refreshed: ${ts}). Re-authorizing below rotates the stored token for all devices.`;
      }
      adminDiscBtn?.classList.remove('hidden');
    } else {
      dot1?.classList.remove('bg-emerald-400');
      dot1?.classList.add('bg-amber-300');
      dot2?.classList.remove('bg-emerald-400');
      dot2?.classList.add('bg-amber-400');
      if (sub) {
        sub.textContent = isAdminUser()
          ? 'Not Connected • Click Admin Setup to authorize Dropbox'
          : 'Not Connected • Ask an ACT Administrator to connect Dropbox';
      }
      if (drawerBadge) {
        drawerBadge.textContent = 'Setup';
        drawerBadge.className = 'text-[10px] text-amber-400 font-mono font-bold';
      }
      if (adminBadge) {
        adminBadge.textContent = 'Not Connected';
        adminBadge.className = 'text-[11px] font-mono px-2.5 py-1 rounded-lg bg-slate-900 text-amber-400 shrink-0';
      }
      if (adminInfo) {
        adminInfo.textContent = bpState.pendingRedirectCode
          ? 'Redirect authorization code captured! Click Connect below to finish.'
          : 'Not connected yet. Enter your Dropbox App Key below to authorize read-only access for all ACT users.';
      }
      adminDiscBtn?.classList.add('hidden');
    }
  }

  // -----------------------------------------------------------------------
  // SIBLING SHEET NAVIGATION, PREFETCH & IN-VIEWER TEXT SEARCH / HIGHLIGHT
  // -----------------------------------------------------------------------
  function getSiblingDocsForActive() {
    if (!bpState.activeDoc) return [];
    const active = bpState.activeDoc;
    const isLocal = active.source !== 'dropbox';
    const folderPath = isLocal ? LOCAL_IMPORTS_VIRTUAL_PATH : getDocFolderPath(active);
    const folderLower = String(folderPath || '').toLowerCase();

    const byId = new Map();
    const consider = (doc) => {
      if (!doc || !doc.docId || !doc.name) return;
      if (!String(doc.name).toLowerCase().endsWith('.pdf')) return;
      if (isLocal) {
        if (doc.source === 'dropbox') return;
        byId.set(doc.docId, doc);
      } else {
        if (doc.source !== 'dropbox') return;
        if (getDocFolderPath(doc).toLowerCase() !== folderLower) return;
        byId.set(doc.docId, doc);
      }
    };

    if (!isLocal && folderLower && bpState.folderCache.has(folderLower)) {
      const cachedEntries = bpState.folderCache.get(folderLower) || [];
      cachedEntries.forEach((entry) => {
        if (entry['.tag'] === 'file' && String(entry.name || '').toLowerCase().endsWith('.pdf')) {
          const pLower = String(entry.path_lower || '').toLowerCase();
          const docId = `dbx_${pLower}`;
          const existing = bpState.projectFiles.get(docId) || bpState.offlineSets.get(docId);
          if (existing) {
            consider(existing);
          } else {
            consider({
              docId,
              name: entry.name,
              source: 'dropbox',
              dropboxPath: pLower,
              dropboxDisplayPath: entry.path_display || entry.path_lower,
              size: entry.size || 0,
              numPages: 1,
              isOffline: bpState.offlineSets.has(docId)
            });
          }
        }
      });
    }

    bpState.projectFiles.forEach((doc) => consider(doc));
    bpState.offlineSets.forEach((doc) => consider(doc));
    consider(active);

    return Array.from(byId.values()).sort((a, b) =>
      String(a.name || '').localeCompare(String(b.name || ''), undefined, {
        numeric: true,
        sensitivity: 'base'
      })
    );
  }

  async function ensureActiveFolderSiblingsLoaded() {
    if (!bpState.activeDoc || bpState.activeDoc.source !== 'dropbox') return;
    if (!isAppOnline()) return;
    const folderPath = getDocFolderPath(bpState.activeDoc);
    if (!folderPath) return;
    const key = folderPath.toLowerCase();
    if (bpState.folderCache.has(key)) return;
    try {
      const entries = await DropboxProxy.listFolder(folderPath);
      registerProjectSiblingFiles(entries, folderPath);
    } catch {}
  }

  function getAdjacentNavTarget(direction) {
    if (!bpState.activeDoc) return null;
    const active = bpState.activeDoc;
    const totalPages = active.numPages || 1;

    if (direction === 'next' && bpState.activePage < totalPages) {
      const nextPg = bpState.activePage + 1;
      return {
        type: 'page',
        doc: active,
        page: nextPg,
        label: `${active.name} (Pg ${nextPg}/${totalPages})`
      };
    }
    if (direction === 'prev' && bpState.activePage > 1) {
      const prevPg = bpState.activePage - 1;
      return {
        type: 'page',
        doc: active,
        page: prevPg,
        label: `${active.name} (Pg ${prevPg}/${totalPages})`
      };
    }

    const siblings = getSiblingDocsForActive();
    if (siblings.length <= 1) return null;
    const idx = siblings.findIndex((d) => d.docId === active.docId);
    if (idx < 0) return null;

    const nextIdx = direction === 'next' ? idx + 1 : idx - 1;
    if (nextIdx < 0 || nextIdx >= siblings.length) return null;
    const nextDoc = siblings[nextIdx];
    return {
      type: 'doc',
      doc: nextDoc,
      page: 1,
      label: nextDoc.name
    };
  }

  function updateSheetNavButtons() {
    const prevBtn = document.getElementById('bpPrevSheetBtn');
    const nextBtn = document.getElementById('bpNextSheetBtn');
    const findBtn = document.getElementById('bpInSheetSearchBtn');

    if (!bpState.activeDoc) {
      prevBtn?.classList.add('hidden');
      prevBtn?.classList.remove('flex');
      nextBtn?.classList.add('hidden');
      nextBtn?.classList.remove('flex');
      findBtn?.classList.add('hidden');
      findBtn?.classList.remove('flex');
      return;
    }

    findBtn?.classList.remove('hidden');
    findBtn?.classList.add('flex');

    const siblings = getSiblingDocsForActive();
    const totalPages = bpState.activeDoc.numPages || 1;
    const hasNav = siblings.length > 1 || totalPages > 1;
    const prevTarget = hasNav ? getAdjacentNavTarget('prev') : null;
    const nextTarget = hasNav ? getAdjacentNavTarget('next') : null;

    if (prevBtn) {
      prevBtn.classList.toggle('hidden', !hasNav);
      prevBtn.classList.toggle('flex', hasNav);
      prevBtn.disabled = !prevTarget;
      prevBtn.title = prevTarget ? `Previous: ${prevTarget.label}` : 'First sheet in folder';
    }
    if (nextBtn) {
      nextBtn.classList.toggle('hidden', !hasNav);
      nextBtn.classList.toggle('flex', hasNav);
      nextBtn.disabled = !nextTarget;
      nextBtn.title = nextTarget ? `Next: ${nextTarget.label}` : 'Last sheet in folder';
    }
  }

  async function navigateAdjacentSheet(direction) {
    const target = getAdjacentNavTarget(direction);
    if (!target) return;
    if (target.type === 'page') {
      bpState.activePage = target.page;
      try {
        await renderActivePageBase(true);
      } catch (err) {
        if (err?.name !== 'RenderingCancelledException') {
          notify(`Failed to render page: ${err?.message || 'Unknown error'}`, 'error');
        }
        return;
      }
      updateViewerHeaderBar();
      if (bpState.viewerSearch.active && bpState.viewerSearch.query) {
        runViewerTextSearch(bpState.viewerSearch.query, { allowCrossPage: false }).catch(() => {});
      }
      if (isAppOnline()) {
        scanActivePageForCallouts({ isManualRescan: false }).catch(() => {});
      }
      return;
    }
    await openBlueprintDocument(target.doc.docId, target.page, false, target.doc);
  }

  function prefetchAdjacentSheets() {
    if (!bpState.activeDoc || !isAppOnline()) return;
    const nextTarget = getAdjacentNavTarget('next');
    if (!nextTarget || nextTarget.type !== 'doc' || !nextTarget.doc) return;
    const doc = nextTarget.doc;
    if (doc.source !== 'dropbox' || !doc.dropboxPath) return;
    if (doc.size && doc.size > 20 * 1024 * 1024) return;
    if (bpState.memoryBlobs.has(doc.docId) || bpState.offlineSets.has(doc.docId)) return;
    if (bpState.prefetchInFlight.has(doc.docId)) return;

    bpState.prefetchInFlight.add(doc.docId);
    setTimeout(async () => {
      try {
        if (!bpState.isOpen || !isAppOnline()) return;
        const cached = await ProDrawOfflineDB.getBlob(doc.docId);
        if (cached) return;
        const buf = await DropboxProxy.downloadFile(doc.dropboxPath);
        if (buf && !bpState.memoryBlobs.has(doc.docId)) {
          touchLruMap(bpState.memoryBlobs, doc.docId, buf);
          evictPdfMemoryCaches(bpState.activeDoc?.docId || null);
        }
      } catch {
      } finally {
        bpState.prefetchInFlight.delete(doc.docId);
      }
    }, 600);
  }

  function clearViewerSearch() {
    bpState.viewerSearch.searchSerial += 1;
    bpState.viewerSearch.query = '';
    bpState.viewerSearch.active = false;
    bpState.viewerSearch.matches = [];
    bpState.viewerSearch.activeIndex = -1;
    bpState.viewerSearch.ocrOnly = false;
    const layer = document.getElementById('bpSearchHighlightLayer');
    if (layer) layer.innerHTML = '';
    const bar = document.getElementById('bpSearchMatchBar');
    if (bar) bar.classList.add('hidden');
  }

  function updateViewerSearchBarUI(customStatusText = '') {
    const bar = document.getElementById('bpSearchMatchBar');
    const input = document.getElementById('bpInSheetSearchInput');
    const countEl = document.getElementById('bpSearchMatchCount');
    const prevBtn = document.getElementById('bpSearchPrevHitBtn');
    const nextBtn = document.getElementById('bpSearchNextHitBtn');
    if (!bar) return;

    const vs = bpState.viewerSearch;
    if (!vs.active) {
      bar.classList.add('hidden');
      return;
    }

    bar.classList.remove('hidden');
    if (input && document.activeElement !== input) {
      input.value = vs.query || '';
    }

    const total = vs.matches.length;
    if (customStatusText) {
      if (countEl) countEl.textContent = customStatusText;
    } else if (total > 0) {
      if (countEl) countEl.textContent = `${vs.activeIndex + 1} / ${total}`;
    } else if (vs.ocrOnly) {
      if (countEl) countEl.textContent = 'Dropbox OCR (no text layer)';
    } else if (vs.query) {
      if (countEl) countEl.textContent = '0 hits';
    } else {
      if (countEl) countEl.textContent = '';
    }

    if (prevBtn) prevBtn.disabled = total <= 1;
    if (nextBtn) nextBtn.disabled = total <= 1;
  }

  function renderSearchHighlights() {
    const layer = document.getElementById('bpSearchHighlightLayer');
    if (!layer) return;
    layer.innerHTML = '';
    const vs = bpState.viewerSearch;
    if (!vs.active || !vs.matches.length) return;
    if (Number(vs.pageNum) !== Number(bpState.activePage)) return;

    vs.matches.forEach((m, idx) => {
      const box = document.createElement('div');
      box.className = idx === vs.activeIndex
        ? 'bp-search-highlight bp-search-highlight-active'
        : 'bp-search-highlight';
      box.style.left = `${m.x}px`;
      box.style.top = `${m.y}px`;
      box.style.width = `${m.w}px`;
      box.style.height = `${m.h}px`;
      layer.appendChild(box);
    });
  }

  function focusSearchMatch(index) {
    const vs = bpState.viewerSearch;
    if (!vs.matches.length) return;
    const total = vs.matches.length;
    const safeIdx = ((index % total) + total) % total;
    vs.activeIndex = safeIdx;
    renderSearchHighlights();
    updateViewerSearchBarUI();

    const m = vs.matches[safeIdx];
    const viewport = document.getElementById('bpCanvasViewport');
    if (!viewport || !m) return;

    const vw = viewport.clientWidth || 360;
    const vh = viewport.clientHeight || 500;
    const fitZoom = Math.min(
      Math.max(100, vw - 48) / Math.max(1, bpState.stageW),
      Math.max(100, vh - 48) / Math.max(1, bpState.stageH)
    );
    const idealZoom = Math.min(
      3.5,
      Math.max(fitZoom * 2.3, Math.min(2.6, (vw * 0.42) / Math.max(m.w, 60)))
    );
    bpState.zoom = Math.min(bpState.maxZoom, Math.max(bpState.minZoom, idealZoom));

    const cx = m.x + m.w / 2;
    const cy = m.y + m.h / 2;
    bpState.panX = vw / 2 - cx * bpState.zoom;
    bpState.panY = vh / 2 - cy * bpState.zoom;
    applyStageTransform();
    scheduleViewportDetailRender();
  }

  async function findTextMatchesOnPage(page, rawQuery) {
    const cleanQuery = String(rawQuery || '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (!cleanQuery) return [];

    const unscaled = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();
    const rawItems = (textContent?.items || []).filter((it) => it && typeof it.str === 'string' && it.str.length > 0);
    if (!rawItems.length) return [];

    const mapped = rawItems.map((it) => {
      const tr = it.transform || [1, 0, 0, 1, 0, 0];
      const fontH = Math.max(4, Math.hypot(tr[2], tr[3]) || Math.abs(it.height) || 10);
      const w = Math.max(1, Number(it.width) || fontH * 0.55 * it.str.length);
      return {
        str: it.str,
        x: tr[4],
        y: tr[5],
        w,
        h: fontH,
        vertical: Math.abs(tr[1]) > Math.abs(tr[0])
      };
    });

    const lines = [];
    mapped.forEach((item) => {
      const tol = Math.max(4, item.h * 0.45);
      let line = lines.find((ln) => ln.vertical === item.vertical && Math.abs((item.vertical ? item.x : item.y) - ln.key) <= tol);
      if (!line) {
        line = { key: item.vertical ? item.x : item.y, vertical: item.vertical, items: [] };
        lines.push(line);
      }
      line.items.push(item);
    });

    const results = [];
    const pad = 3;

    lines.forEach((line) => {
      line.items.sort((a, b) => (line.vertical ? a.y - b.y : a.x - b.x));
      let combined = '';
      const charMap = [];

      line.items.forEach((item, idx) => {
        if (idx > 0 && combined.length > 0 && !combined.endsWith(' ') && !item.str.startsWith(' ')) {
          combined += ' ';
          charMap.push(null);
        }
        const len = item.str.length;
        for (let c = 0; c < len; c++) {
          const ch = item.str[c];
          if (/\s/.test(ch)) {
            if (!combined.endsWith(' ')) {
              combined += ' ';
              charMap.push({ item, charIdx: c, len });
            }
          } else {
            combined += ch.toLowerCase();
            charMap.push({ item, charIdx: c, len });
          }
        }
      });

      let pos = 0;
      while (pos < combined.length) {
        const hitIdx = combined.indexOf(cleanQuery, pos);
        if (hitIdx < 0) break;
        const endIdx = hitIdx + cleanQuery.length;

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (let k = hitIdx; k < endIdx; k++) {
          const ref = charMap[k];
          if (!ref) continue;
          const it = ref.item;
          const frac0 = ref.charIdx / Math.max(1, ref.len);
          const frac1 = (ref.charIdx + 1) / Math.max(1, ref.len);
          let ix0, iy0, ix1, iy1;
          if (it.vertical) {
            ix0 = it.x - it.h;
            ix1 = it.x + it.h * 0.25;
            iy0 = it.y + it.w * frac0;
            iy1 = it.y + it.w * frac1;
          } else {
            ix0 = it.x + it.w * frac0;
            ix1 = it.x + it.w * frac1;
            iy0 = it.y - it.h * 0.22;
            iy1 = it.y + it.h * 0.95;
          }
          if (ix0 < minX) minX = ix0;
          if (iy0 < minY) minY = iy0;
          if (ix1 > maxX) maxX = ix1;
          if (iy1 > maxY) maxY = iy1;
        }

        if (Number.isFinite(minX) && Number.isFinite(minY)) {
          const rect = unscaled.convertToViewportRectangle([minX, minY, maxX, maxY]);
          const rx = Math.min(rect[0], rect[2]) - pad;
          const ry = Math.min(rect[1], rect[3]) - pad;
          const rw = Math.max(10, Math.abs(rect[2] - rect[0]) + pad * 2);
          const rh = Math.max(10, Math.abs(rect[3] - rect[1]) + pad * 2);
          results.push({ x: rx, y: ry, w: rw, h: rh });
        }

        pos = hitIdx + Math.max(1, cleanQuery.length);
      }
    });

    results.sort((a, b) => (Math.abs(a.y - b.y) > 12 ? a.y - b.y : a.x - b.x));
    return results;
  }

  async function runViewerTextSearch(rawQuery, { fromDropboxSearch = false, allowCrossPage = true } = {}) {
    const query = String(rawQuery || '').trim();
    if (!bpState.activeDoc) return;

    const serial = ++bpState.viewerSearch.searchSerial;
    bpState.viewerSearch.query = query;
    bpState.viewerSearch.active = true;
    bpState.viewerSearch.matches = [];
    bpState.viewerSearch.activeIndex = -1;
    bpState.viewerSearch.ocrOnly = false;
    bpState.viewerSearch.pageNum = bpState.activePage;

    if (!query) {
      renderSearchHighlights();
      updateViewerSearchBarUI('');
      return;
    }

    updateViewerSearchBarUI('Scanning...');
    try {
      const proxy = await getOrLoadPdfProxy(bpState.activeDoc.docId);
      if (serial !== bpState.viewerSearch.searchSerial) return;

      let targetPage = bpState.activePage;
      let pageObj = await proxy.getPage(targetPage);
      let matches = [];
      try {
        matches = await findTextMatchesOnPage(pageObj, query);
      } finally {
        try { pageObj?.cleanup?.(); } catch {}
      }
      if (serial !== bpState.viewerSearch.searchSerial) return;

      if (matches.length === 0 && allowCrossPage && (proxy.numPages || 1) > 1) {
        const limit = Math.min(proxy.numPages, 25);
        for (let p = 1; p <= limit; p++) {
          if (p === targetPage) continue;
          const candidatePage = await proxy.getPage(p);
          let candidateMatches = [];
          try {
            candidateMatches = await findTextMatchesOnPage(candidatePage, query);
          } finally {
            try { candidatePage?.cleanup?.(); } catch {}
          }
          if (serial !== bpState.viewerSearch.searchSerial) return;
          if (candidateMatches.length > 0) {
            targetPage = p;
            matches = candidateMatches;
            break;
          }
        }
      }

      if (targetPage !== bpState.activePage) {
        bpState.activePage = targetPage;
        await renderActivePageBase(true);
        updateViewerHeaderBar();
        if (serial !== bpState.viewerSearch.searchSerial) return;
      }

      bpState.viewerSearch.pageNum = bpState.activePage;
      bpState.viewerSearch.matches = matches;

      if (matches.length > 0) {
        focusSearchMatch(0);
      } else {
        bpState.viewerSearch.ocrOnly = Boolean(fromDropboxSearch);
        renderSearchHighlights();
        updateViewerSearchBarUI();
      }
    } catch {
      if (serial !== bpState.viewerSearch.searchSerial) return;
      bpState.viewerSearch.ocrOnly = Boolean(fromDropboxSearch);
      renderSearchHighlights();
      updateViewerSearchBarUI();
    }
  }

  function openInSheetSearchBar() {
    if (!bpState.activeDoc) return;
    bpState.viewerSearch.active = true;
    updateViewerSearchBarUI();
    const input = document.getElementById('bpInSheetSearchInput');
    if (input) {
      input.focus();
      input.select();
    }
  }

  // -----------------------------------------------------------------------
  // DROPBOX FOLDER FULL-TEXT PDF SEARCH
  // -----------------------------------------------------------------------
  function syncDbxSearchBarClearBtn() {
    const input = document.getElementById('bpDbxSearchInput');
    const clearBtn = document.getElementById('bpDbxSearchClearBtn');
    if (!clearBtn) return;
    const hasVal = Boolean((input?.value || '').trim() || bpState.dbxSearchQuery);
    clearBtn.classList.toggle('hidden', !hasVal);
  }

  function clearDropboxFolderSearch(shouldRender = true) {
    bpState.dbxSearchSerial += 1;
    bpState.dbxSearchQuery = '';
    bpState.dbxSearchResults = null;
    bpState.dbxSearchLoading = false;
    bpState.dbxSearchError = '';
    const input = document.getElementById('bpDbxSearchInput');
    if (input) input.value = '';
    syncDbxSearchBarClearBtn();
    if (shouldRender) renderDropboxEntries();
  }

  async function runDropboxFolderSearch(rawQuery) {
    const q = String(rawQuery || '').trim();
    if (q.length < 2) {
      notify('Enter at least 2 characters to search PDFs in this folder.', 'warning');
      return;
    }
    if (!isAppOnline()) {
      notify('Dropbox search requires an internet connection. Use Offline Saved PDFs for offline search.', 'warning');
      return;
    }

    const serial = ++bpState.dbxSearchSerial;
    bpState.dbxSearchQuery = q;
    bpState.dbxSearchLoading = true;
    bpState.dbxSearchError = '';
    bpState.dbxSearchResults = null;
    syncDbxSearchBarClearBtn();

    const container = document.getElementById('bpDbxEntriesContainer');
    if (container) {
      container.innerHTML = `
        <div class="p-6 text-center text-xs text-slate-600 flex flex-col items-center gap-2">
          <div class="w-4 h-4 border-2 border-sky-500 border-t-transparent rounded-full animate-spin"></div>
          <div>Searching inside PDFs in <strong>${escapeHtml((bpState.dbxPath || getLockedRoot()).split('/').pop() || 'folder')}</strong> for "<strong>${escapeHtml(q)}</strong>"...</div>
        </div>
      `;
    }

    try {
      const res = await DropboxProxy.searchFolder(bpState.dbxPath || getLockedRoot(), q, 50);
      if (serial !== bpState.dbxSearchSerial) return;
      bpState.dbxSearchLoading = false;
      bpState.dbxSearchResults = res.matches || [];
      registerProjectSiblingFiles(bpState.dbxSearchResults, '');
      renderDropboxSearchResults();
    } catch (err) {
      if (serial !== bpState.dbxSearchSerial) return;
      bpState.dbxSearchLoading = false;
      bpState.dbxSearchError = err?.message || 'Folder search failed.';
      renderDropboxSearchResults();
    }
  }

  function renderDropboxSearchResults() {
    const container = document.getElementById('bpDbxEntriesContainer');
    if (!container) return;
    container.innerHTML = '';

    const q = bpState.dbxSearchQuery;
    const folderLabel = (bpState.dbxPath || getLockedRoot()).split('/').filter(Boolean).pop() || 'Folder';
    const matches = bpState.dbxSearchResults || [];

    const header = document.createElement('div');
    header.className = 'p-2.5 rounded-xl bg-sky-50 border border-sky-200 flex items-center justify-between gap-2 text-xs';
    header.innerHTML = `
      <div class="min-w-0 text-sky-950">
        <span class="font-bold">${matches.length} PDF${matches.length === 1 ? '' : 's'}</span>
        matching <span class="font-mono font-bold bg-amber-100 text-amber-900 px-1.5 py-0.5 rounded">${escapeHtml(q)}</span>
        in <span class="font-semibold">${escapeHtml(folderLabel)}</span>
      </div>
      <button type="button" data-clear-dbx-search
        class="px-2.5 py-1 rounded-lg bg-white hover:bg-slate-100 border border-sky-300 text-sky-900 text-[11px] font-bold shrink-0 transition">
        Back to Folder
      </button>
    `;
    header.querySelector('[data-clear-dbx-search]')?.addEventListener('click', () => clearDropboxFolderSearch(true));
    container.appendChild(header);

    if (bpState.dbxSearchError) {
      const errBox = document.createElement('div');
      errBox.className = 'p-4 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800';
      errBox.textContent = bpState.dbxSearchError;
      container.appendChild(errBox);
      return;
    }

    if (matches.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'p-6 text-center text-xs text-slate-500';
      empty.innerHTML = `No PDFs in <strong>${escapeHtml(folderLabel)}</strong> matched "${escapeHtml(q)}".`;
      container.appendChild(empty);
      return;
    }

    matches.forEach((m) => {
      const docId = `dbx_${String(m.path_lower || '').toLowerCase()}`;
      const isOff = bpState.offlineSets.has(docId);
      const matchBadge = m.match_type === 'filename'
        ? '<span class="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200 shrink-0">Filename</span>'
        : '<span class="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-sky-100 text-sky-800 border border-sky-200 shrink-0">Content</span>';

      const snippetHtml = Array.isArray(m.highlight_spans) && m.highlight_spans.length > 0
        ? `<div class="text-[11px] text-slate-600 mt-1 line-clamp-2">${m.highlight_spans.map((sp) =>
            sp.isHighlighted
              ? `<mark class="bg-amber-200 text-slate-950 font-semibold px-0.5 rounded">${escapeHtml(sp.text)}</mark>`
              : escapeHtml(sp.text)
          ).join('')}</div>`
        : '';

      const subFolderHtml = m.in_subfolder && m.relative_folder
        ? `<div class="text-[10px] font-mono text-slate-500 truncate">📁 ${escapeHtml(m.relative_folder)}</div>`
        : '';

      const row = document.createElement('div');
      row.className = 'p-2.5 rounded-xl bg-white hover:bg-sky-50/70 border border-slate-200 flex items-center justify-between gap-2 cursor-pointer transition';
      row.innerHTML = `
        <div class="flex items-start gap-2.5 min-w-0 flex-1">
          <span class="text-rose-500 font-bold text-sm shrink-0 mt-0.5">📄</span>
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-xs font-mono font-bold text-slate-900 truncate">${escapeHtml(m.name)}</span>
              ${matchBadge}
              ${isOff ? '<span class="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200 shrink-0">Offline</span>' : ''}
            </div>
            ${subFolderHtml}
            ${snippetHtml}
          </div>
        </div>
        <span class="text-[11px] font-mono text-slate-400 shrink-0">${formatBytes(m.size || 0)}</span>
      `;

      row.addEventListener('click', () => {
        document.getElementById('bpDropboxModal')?.classList.add('hidden');
        const fallback = {
          docId,
          name: m.name,
          source: 'dropbox',
          dropboxPath: m.path_lower,
          dropboxDisplayPath: m.path_display || m.path_lower,
          size: m.size || 0,
          numPages: 1
        };
        openBlueprintDocument(docId, 1, false, fallback, {
          highlightQuery: q,
          fromDropboxSearch: true
        });
      });

      container.appendChild(row);
    });
  }

  async function runOfflineFolderTextSearch(rawQuery, listWrap, docsToScan) {
    const q = String(rawQuery || '').trim();
    if (q.length < 2) {
      notify('Enter at least 2 characters to search inside offline PDFs.', 'warning');
      return;
    }
    if (!window.pdfjsLib) {
      notify('PDF.js engine is not loaded.', 'error');
      return;
    }

    listWrap.innerHTML = `
      <div class="p-4 rounded-xl bg-sky-50 border border-sky-200 text-xs text-sky-900 flex items-center gap-2">
        <div class="w-3.5 h-3.5 border-2 border-sky-500 border-t-transparent rounded-full animate-spin shrink-0"></div>
        <span id="bpOfflineScanProgress">Scanning 0 / ${docsToScan.length} offline PDFs for "${escapeHtml(q)}"...</span>
      </div>
    `;
    const progEl = document.getElementById('bpOfflineScanProgress');
    const qLower = q.replace(/\s+/g, ' ').toLowerCase();
    const hits = [];

    for (let i = 0; i < docsToScan.length; i++) {
      const doc = docsToScan[i];
      if (progEl) progEl.textContent = `Scanning ${i + 1} / ${docsToScan.length}: ${doc.name}...`;
      let pdf = null;
      try {
        const buf = await ProDrawOfflineDB.getBlob(doc.docId);
        if (!buf) continue;
        const task = window.pdfjsLib.getDocument({ data: buf.slice(0), isEvalSupported: false });
        pdf = await task.promise;
        const maxPg = Math.min(pdf.numPages || 1, 20);
        let firstPage = 0;
        let hitCount = 0;
        for (let p = 1; p <= maxPg; p++) {
          const pg = await pdf.getPage(p);
          try {
            const tc = await pg.getTextContent();
            const txt = (tc?.items || []).map((it) => it.str || '').join(' ').replace(/\s+/g, ' ').toLowerCase();
            if (txt.includes(qLower)) {
              if (!firstPage) firstPage = p;
              hitCount += 1;
            }
          } finally {
            try { pg.cleanup?.(); } catch {}
          }
        }
        if (firstPage > 0) {
          hits.push({ doc, firstPage, matchedPages: hitCount });
        }
      } catch {
      } finally {
        if (pdf) {
          try { await pdf.destroy(); } catch {}
        }
      }
    }

    listWrap.innerHTML = '';
    const hdr = document.createElement('div');
    hdr.className = 'p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-950 font-semibold';
    hdr.innerHTML = `Found <strong>${hits.length}</strong> offline PDF${hits.length === 1 ? '' : 's'} containing <span class="font-mono bg-amber-100 text-amber-900 px-1 rounded">${escapeHtml(q)}</span>`;
    listWrap.appendChild(hdr);

    if (hits.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'p-6 text-center text-xs text-slate-500';
      empty.textContent = 'No selectable text matches found in these offline PDFs.';
      listWrap.appendChild(empty);
      return;
    }

    hits.forEach(({ doc, firstPage, matchedPages }) => {
      const row = document.createElement('div');
      row.className = 'p-2.5 rounded-xl bg-white hover:bg-emerald-50/60 border border-slate-200 flex items-center justify-between gap-2 cursor-pointer transition';
      row.innerHTML = `
        <div class="flex items-center gap-2.5 min-w-0 flex-1">
          <span class="text-rose-500 font-bold text-sm shrink-0">📄</span>
          <div class="min-w-0 flex-1">
            <div class="text-xs font-mono font-bold text-slate-900 truncate">${escapeHtml(doc.name)}</div>
            <div class="text-[10px] text-emerald-700 font-semibold">Match on Page ${firstPage}${matchedPages > 1 ? ` (+${matchedPages - 1} more pg)` : ''}</div>
          </div>
        </div>
        <span class="text-[11px] font-mono text-slate-400 shrink-0">${formatBytes(doc.size || 0)}</span>
      `;
      row.addEventListener('click', () => {
        document.getElementById('bpDropboxModal')?.classList.add('hidden');
        openBlueprintDocument(doc.docId, firstPage, false, doc, {
          highlightQuery: q,
          fromDropboxSearch: false
        });
      });
      listWrap.appendChild(row);
    });
  }

  async function loadDropboxFolder(path = '') {
    const targetPath = clampPath(path);
    bpState.dbxPath = targetPath;
    clearDropboxFolderSearch(false);
    updateDropboxBackButton();

    const container = document.getElementById('bpDbxEntriesContainer');
    const crumbBar = document.getElementById('bpDbxBreadcrumbBar');

    if (crumbBar) {
      crumbBar.innerHTML = '';
      const lockedRoot = getLockedRoot();
      const parts = targetPath.split('/').filter(Boolean);
      let running = '';

      parts.forEach((seg) => {
        running += '/' + seg;
        const segPath = running;
        if (segPath.toLowerCase().length < lockedRoot.toLowerCase().length) return;
        if (crumbBar.children.length > 0) {
          const sep = document.createElement('span');
          sep.className = 'text-slate-400';
          sep.textContent = '/';
          crumbBar.appendChild(sep);
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-900 shrink-0';
        btn.textContent = seg;
        btn.addEventListener('click', () => loadDropboxFolder(segPath));
        crumbBar.appendChild(btn);
      });
      crumbBar.scrollLeft = crumbBar.scrollWidth;
    }

    renderDropboxFolderActionBar();

    if (!isAppOnline()) {
      if (container) {
        container.innerHTML = '';
        const pinStrip = buildPinnedSetsStrip('offline');
        if (pinStrip) container.appendChild(pinStrip);
        const msg = document.createElement('div');
        msg.className = 'p-6 text-center text-xs text-slate-500';
        msg.innerHTML = `Device is offline. Switch to the <strong>Offline Saved PDFs</strong> tab above to browse your cached folders.`;
        container.appendChild(msg);
      }
      return;
    }

    if (container) {
      container.innerHTML = `<div class="p-6 text-center text-xs text-slate-500">Loading folder...</div>`;
    }

    try {
      const entries = await DropboxProxy.listFolder(targetPath);
      bpState.dbxEntries = entries;
      registerProjectSiblingFiles(entries, targetPath);
      renderDropboxEntries();
      updateViewerHeaderBar();
    } catch (err) {
      if (container) {
        container.innerHTML = `<div class="p-4 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">${escapeHtml(err.message)}</div>`;
      }
    }
  }

  function renderDropboxEntries() {
    const container = document.getElementById('bpDbxEntriesContainer');
    if (!container) return;

    renderDropboxFolderActionBar();

    const filtered = (bpState.dbxEntries || [])
      .filter((e) => e['.tag'] === 'folder' || (e['.tag'] === 'file' && e.name.toLowerCase().endsWith('.pdf')))
      .sort((a, b) => (a['.tag'] !== b['.tag']
        ? (a['.tag'] === 'folder' ? -1 : 1)
        : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })));

    container.innerHTML = '';
    const pinStrip = buildPinnedSetsStrip('dropbox');
    if (pinStrip) container.appendChild(pinStrip);

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'p-6 text-center text-xs text-slate-500';
      empty.textContent = 'No subfolders or PDF blueprints found in this folder.';
      container.appendChild(empty);
      return;
    }

    filtered.forEach((entry) => {
      const isFolder = entry['.tag'] === 'folder';
      const row = document.createElement('div');
      row.className = 'p-2.5 rounded-xl bg-white hover:bg-sky-50/60 border border-slate-200 flex items-center justify-between gap-2 cursor-pointer transition';

      if (isFolder) {
        const folderDisplayPath = clampPath(entry.path_display || entry.path_lower);
        const pinned = isPinned('folder', folderDisplayPath);
        const offlineDocs = getOfflineDocsInFolder(folderDisplayPath);

        row.innerHTML = `
          <div class="flex items-center gap-2.5 min-w-0 flex-1">
            <span class="text-amber-500 font-bold text-sm shrink-0">📁</span>
            <div class="min-w-0 flex-1">
              <div class="text-xs font-bold text-slate-900 truncate">${escapeHtml(entry.name)}</div>
              ${
                offlineDocs.length > 0
                  ? `<div class="text-[10px] font-mono text-emerald-700 font-semibold">${offlineDocs.length} PDF${offlineDocs.length === 1 ? '' : 's'} saved offline</div>`
                  : ''
              }
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" data-pin-folder="1" title="${pinned ? 'Unpin drawing set' : 'Pin drawing set'}"
              class="w-7 h-7 rounded-lg text-sm font-bold border flex items-center justify-center transition ${
                pinned
                  ? 'bg-amber-100 text-amber-600 border-amber-400'
                  : 'bg-slate-50 hover:bg-amber-50 text-slate-400 hover:text-amber-600 border-slate-200'
              }">
              ${pinned ? '★' : '☆'}
            </button>
            <button type="button" data-dl-folder="1" title="Download entire folder & subfolders offline"
              class="px-2 py-1 rounded-lg text-[11px] font-bold border transition ${
                offlineDocs.length > 0
                  ? 'bg-emerald-100 hover:bg-emerald-200 text-emerald-800 border-emerald-300'
                  : 'bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-300'
              }">
              ${offlineDocs.length > 0 ? '⬇ Sync' : '⬇ Offline'}
            </button>
            <span class="text-xs text-slate-400 pl-0.5">→</span>
          </div>
        `;

        row.addEventListener('click', (e) => {
          if (e.target.closest('[data-pin-folder]') || e.target.closest('[data-dl-folder]')) return;
          loadDropboxFolder(folderDisplayPath);
        });
        row.querySelector('[data-pin-folder]').addEventListener('click', (e) => {
          e.stopPropagation();
          togglePinItem({ kind: 'folder', name: entry.name, path: folderDisplayPath });
        });
        row.querySelector('[data-dl-folder]').addEventListener('click', (e) => {
          e.stopPropagation();
          startFolderOfflineDownloadFlow(folderDisplayPath, entry.name);
        });
      } else {
        const docId = `dbx_${String(entry.path_lower || '').toLowerCase()}`;
        const filePath = entry.path_display || entry.path_lower || '';
        const isOff = bpState.offlineSets.has(docId);
        const pinned = isPinned('file', docId);

        row.innerHTML = `
          <div class="flex items-center gap-2.5 min-w-0 flex-1">
            <span class="text-sky-600 font-bold text-sm shrink-0">📄</span>
            <div class="min-w-0 flex-1">
              <div class="text-xs font-bold text-slate-900 truncate">${escapeHtml(entry.name)}</div>
              <div class="text-[10px] font-mono text-slate-500">${formatBytes(entry.size)} ${isOff ? '• Available Offline' : ''}</div>
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" data-pin-file="1" title="${pinned ? 'Unpin PDF' : 'Pin PDF'}"
              class="w-7 h-7 rounded-lg text-sm font-bold border flex items-center justify-center transition ${
                pinned
                  ? 'bg-amber-100 text-amber-600 border-amber-400'
                  : 'bg-slate-50 hover:bg-amber-50 text-slate-400 hover:text-amber-600 border-slate-200'
              }">
              ${pinned ? '★' : '☆'}
            </button>
            <button type="button" data-off-btn="1"
              class="px-2.5 py-1 rounded-lg text-[11px] font-bold border shrink-0 ${isOff ? 'bg-emerald-100 text-emerald-800 border-emerald-300' : 'bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-300'}">
              ${isOff ? '✓ Offline' : 'Make Offline'}
            </button>
          </div>
        `;
        row.addEventListener('click', async (e) => {
          if (e.target.closest('[data-off-btn]') || e.target.closest('[data-pin-file]')) return;
          document.getElementById('bpDropboxModal')?.classList.add('hidden');
          await openBlueprintDocument(docId, 1);
        });
        row.querySelector('[data-pin-file]').addEventListener('click', (e) => {
          e.stopPropagation();
          togglePinItem({ kind: 'file', name: entry.name, path: filePath, docId });
        });
        row.querySelector('[data-off-btn]')?.addEventListener('click', async (e) => {
          e.stopPropagation();
          const meta = bpState.projectFiles.get(docId);
          if (!meta) return;
          try {
            if (bpState.offlineSets.has(docId)) {
              await removeDocAndOverlaysOffline(docId);
            } else {
              await saveDocAndOverlaysOffline(meta, true);
            }
          } catch (err) {
            notify(err.message, 'error');
          }
          renderDropboxEntries();
          renderOfflineModalList();
          updateViewerHeaderBar();
        });
      }
      container.appendChild(row);
    });
  }

  function sortOfflineItems(list) {
    const mode = bpState.offlineSortBy || 'name_asc';
    return [...list].sort((a, b) => {
      if (mode === 'name_desc') {
        return b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' });
      }
      if (mode === 'size_desc') {
        return (Number(b.size || b.totalBytes) || 0) - (Number(a.size || a.totalBytes) || 0);
      }
      if (mode === 'size_asc') {
        return (Number(a.size || a.totalBytes) || 0) - (Number(b.size || b.totalBytes) || 0);
      }
      if (mode === 'recent') {
        const ta = Date.parse(a.savedAt || a.latestSavedAt || 0) || 0;
        const tb = Date.parse(b.savedAt || b.latestSavedAt || 0) || 0;
        if (tb !== ta) return tb - ta;
      }
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
  }

  function buildOfflineViewForPath(currentPath) {
    const allDocs = Array.from(bpState.offlineSets.values());
    const root = getLockedRoot();
    const rootLower = root.toLowerCase();

    const dropboxDocs = allDocs.filter((d) => getOfflineDocFolderPath(d) !== LOCAL_IMPORTS_VIRTUAL_PATH);
    const localDocs = allDocs.filter((d) => getOfflineDocFolderPath(d) === LOCAL_IMPORTS_VIRTUAL_PATH);

    // Virtual top level when both Dropbox folders and Local Imports exist
    if (!currentPath) {
      const folders = [];
      if (dropboxDocs.length > 0) {
        const totalBytes = dropboxDocs.reduce((s, d) => s + (Number(d.size) || 0), 0);
        const latestSavedAt = dropboxDocs.reduce((m, d) => ((d.savedAt || '') > m ? d.savedAt : m), '');
        folders.push({
          name: root.replace(/^\//, ''),
          path: root,
          count: dropboxDocs.length,
          totalBytes,
          latestSavedAt
        });
      }
      if (localDocs.length > 0) {
        const totalBytes = localDocs.reduce((s, d) => s + (Number(d.size) || 0), 0);
        const latestSavedAt = localDocs.reduce((m, d) => ((d.savedAt || '') > m ? d.savedAt : m), '');
        folders.push({
          name: 'Local Imports',
          path: LOCAL_IMPORTS_VIRTUAL_PATH,
          count: localDocs.length,
          totalBytes,
          latestSavedAt
        });
      }
      return { folders, files: [] };
    }

    if (currentPath === LOCAL_IMPORTS_VIRTUAL_PATH) {
      return { folders: [], files: localDocs };
    }

    const curClamped = clampPath(currentPath);
    const curLower = curClamped.toLowerCase();
    const prefix = `${curLower}/`;

    const childFoldersMap = new Map();
    const directFiles = [];

    dropboxDocs.forEach((doc) => {
      const docFolder = getOfflineDocFolderPath(doc);
      const docFolderLower = docFolder.toLowerCase();

      if (docFolderLower === curLower) {
        directFiles.push(doc);
      } else if (docFolderLower.startsWith(prefix)) {
        const rel = docFolder.slice(curClamped.length + 1);
        const nextSeg = rel.split('/')[0];
        if (!nextSeg) return;
        const childPath = `${curClamped}/${nextSeg}`;
        const childKey = childPath.toLowerCase();
        const existing = childFoldersMap.get(childKey);
        if (!existing) {
          childFoldersMap.set(childKey, {
            name: nextSeg,
            path: childPath,
            count: 1,
            totalBytes: Number(doc.size) || 0,
            latestSavedAt: doc.savedAt || ''
          });
        } else {
          existing.count += 1;
          existing.totalBytes += Number(doc.size) || 0;
          if ((doc.savedAt || '') > existing.latestSavedAt) {
            existing.latestSavedAt = doc.savedAt || '';
          }
        }
      }
    });

    if (curLower !== rootLower && childFoldersMap.size === 0 && directFiles.length === 0) {
      return { folders: [], files: [], isEmptySubfolder: true };
    }

    return {
      folders: Array.from(childFoldersMap.values()),
      files: directFiles
    };
  }

  function renderOfflineModalList() {
    const modalList = document.getElementById('bpModalPanelOffline');
    const allDocs = Array.from(bpState.offlineSets.values());
    const countEl = document.getElementById('bpModalOfflineCount');
    if (countEl) countEl.textContent = String(allDocs.length);
    if (!modalList) return;

    const root = getLockedRoot();
    const hasDropbox = allDocs.some((d) => getOfflineDocFolderPath(d) !== LOCAL_IMPORTS_VIRTUAL_PATH);
    const hasLocal = allDocs.some((d) => getOfflineDocFolderPath(d) === LOCAL_IMPORTS_VIRTUAL_PATH);

    if (!bpState.offlineBrowserPath) {
      if (hasDropbox && !hasLocal) {
        bpState.offlineBrowserPath = root;
      } else if (!hasDropbox && hasLocal) {
        bpState.offlineBrowserPath = LOCAL_IMPORTS_VIRTUAL_PATH;
      }
    } else if (bpState.offlineBrowserPath === LOCAL_IMPORTS_VIRTUAL_PATH && !hasLocal) {
      bpState.offlineBrowserPath = hasDropbox ? root : '';
    }

    updateDropboxBackButton();

    modalList.innerHTML = '';

    // 1. Pinned Sets Strip
    const pinStrip = buildPinnedSetsStrip('offline');
    if (pinStrip) modalList.appendChild(pinStrip);

    if (allDocs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'p-6 text-center text-xs text-slate-500';
      empty.innerHTML = `No blueprints saved offline on this device yet.<br><span class="text-[11px] text-slate-400">Open the Dropbox Browser tab to save individual PDFs or whole folders offline.</span>`;
      modalList.appendChild(empty);
      return;
    }

    const totalOfflineBytes = allDocs.reduce((s, d) => s + (Number(d.size) || 0), 0);

    // 2. Offline Breadcrumb + Storage Summary Bar
    const navBar = document.createElement('div');
    navBar.className = 'p-2 rounded-xl bg-white border border-slate-200 space-y-2';

    const crumbRow = document.createElement('div');
    crumbRow.className = 'flex items-center justify-between gap-2';

    const crumbs = document.createElement('div');
    crumbs.className = 'flex items-center gap-1 text-xs font-semibold overflow-x-auto min-w-0';

    const addCrumb = (label, targetPath) => {
      if (crumbs.children.length > 0) {
        const sep = document.createElement('span');
        sep.className = 'text-slate-400 shrink-0';
        sep.textContent = '/';
        crumbs.appendChild(sep);
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-900 shrink-0';
      b.textContent = label;
      b.addEventListener('click', () => {
        bpState.offlineBrowserPath = targetPath;
        bpState.offlineSearchQuery = '';
        renderOfflineModalList();
      });
      crumbs.appendChild(b);
    };

    if (hasDropbox && hasLocal) {
      addCrumb('Offline', '');
    }

    const curPath = bpState.offlineBrowserPath || '';
    if (curPath === LOCAL_IMPORTS_VIRTUAL_PATH) {
      addCrumb('Local Imports', LOCAL_IMPORTS_VIRTUAL_PATH);
    } else if (curPath) {
      const parts = clampPath(curPath).split('/').filter(Boolean);
      let running = '';
      parts.forEach((seg) => {
        running += '/' + seg;
        const segPath = running;
        if (segPath.toLowerCase().length < root.toLowerCase().length) return;
        addCrumb(seg, segPath);
      });
    }

    const storagePill = document.createElement('span');
    storagePill.className = 'text-[10px] font-mono font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 px-2 py-1 rounded-lg shrink-0';
    storagePill.textContent = `${allDocs.length} PDF${allDocs.length === 1 ? '' : 's'} • ${formatBytes(totalOfflineBytes)}`;

    crumbRow.appendChild(crumbs);
    crumbRow.appendChild(storagePill);
    navBar.appendChild(crumbRow);

    // 3. Search & Sort Controls
    const controlsRow = document.createElement('div');
    controlsRow.className = 'flex items-center gap-1.5';
    controlsRow.innerHTML = `
      <input id="bpOfflineSearchInput" type="text" placeholder="Filter filenames or search inside PDFs..."
        value="${escapeHtml(bpState.offlineSearchQuery || '')}"
        class="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-sky-500" />
      <button id="bpOfflineDeepSearchBtn" type="button" title="Search text inside offline PDFs"
        class="px-2.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold shrink-0 transition">
        Search Text
      </button>
      <select id="bpOfflineSortSelect" aria-label="Sort offline blueprints"
        class="px-2 py-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-500 shrink-0">
        <option value="name_asc" ${bpState.offlineSortBy === 'name_asc' ? 'selected' : ''}>Name A–Z</option>
        <option value="name_desc" ${bpState.offlineSortBy === 'name_desc' ? 'selected' : ''}>Name Z–A</option>
        <option value="size_desc" ${bpState.offlineSortBy === 'size_desc' ? 'selected' : ''}>Largest</option>
        <option value="size_asc" ${bpState.offlineSortBy === 'size_asc' ? 'selected' : ''}>Smallest</option>
        <option value="recent" ${bpState.offlineSortBy === 'recent' ? 'selected' : ''}>Newest</option>
      </select>
    `;
    navBar.appendChild(controlsRow);
    modalList.appendChild(navBar);

    const listWrap = document.createElement('div');
    listWrap.id = 'bpOfflineEntriesListWrap';
    listWrap.className = 'space-y-2';
    modalList.appendChild(listWrap);

    const renderOfflineRows = () => {
      listWrap.innerHTML = '';
      const q = (bpState.offlineSearchQuery || '').trim().toLowerCase();

      if (q) {
        const matches = sortOfflineItems(
          allDocs.filter(
            (d) =>
              d.name.toLowerCase().includes(q) ||
              String(d.dropboxDisplayPath || d.dropboxPath || '').toLowerCase().includes(q)
          )
        );
        if (matches.length === 0) {
          listWrap.innerHTML = `<div class="p-6 text-center text-xs text-slate-500">No offline PDFs match "${escapeHtml(bpState.offlineSearchQuery)}".</div>`;
          return;
        }
        matches.forEach((doc) => listWrap.appendChild(createOfflineFileRow(doc, true)));
        return;
      }

      const view = buildOfflineViewForPath(bpState.offlineBrowserPath || '');
      const folders = sortOfflineItems(view.folders);
      const files = sortOfflineItems(view.files);

      if (folders.length === 0 && files.length === 0) {
        listWrap.innerHTML = `<div class="p-6 text-center text-xs text-slate-500">No offline PDFs saved in this folder yet.</div>`;
        return;
      }

      folders.forEach((folder) => {
        const isVirtualLocal = folder.path === LOCAL_IMPORTS_VIRTUAL_PATH;
        const pinned = !isVirtualLocal && isPinned('folder', folder.path);

        const row = document.createElement('div');
        row.className = 'p-2.5 rounded-xl bg-white hover:bg-sky-50/60 border border-slate-200 flex items-center justify-between gap-2 cursor-pointer transition';
        row.innerHTML = `
          <div class="flex items-center gap-2.5 min-w-0 flex-1">
            <span class="text-amber-500 font-bold text-sm shrink-0">📁</span>
            <div class="min-w-0 flex-1">
              <div class="text-xs font-bold text-slate-900 truncate">${escapeHtml(folder.name)}</div>
              <div class="text-[10px] font-mono text-slate-500">${folder.count} PDF${folder.count === 1 ? '' : 's'} • ${formatBytes(folder.totalBytes)}</div>
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            ${
              !isVirtualLocal
                ? `<button type="button" data-pin-off-folder="1" title="${pinned ? 'Unpin set' : 'Pin set'}"
                    class="w-7 h-7 rounded-lg text-sm font-bold border flex items-center justify-center transition ${
                      pinned
                        ? 'bg-amber-100 text-amber-600 border-amber-400'
                        : 'bg-slate-50 hover:bg-amber-50 text-slate-400 hover:text-amber-600 border-slate-200'
                    }">
                    ${pinned ? '★' : '☆'}
                  </button>`
                : ''
            }
            <button type="button" data-rm-off-folder="1" title="Remove entire folder from offline cache"
              class="px-2 py-1 rounded-lg text-[10px] font-bold bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200">
              Remove
            </button>
            <span class="text-xs text-slate-400 pl-0.5">→</span>
          </div>
        `;

        row.addEventListener('click', (e) => {
          if (e.target.closest('[data-pin-off-folder]') || e.target.closest('[data-rm-off-folder]')) return;
          bpState.offlineBrowserPath = folder.path;
          renderOfflineModalList();
        });
        row.querySelector('[data-pin-off-folder]')?.addEventListener('click', (e) => {
          e.stopPropagation();
          togglePinItem({ kind: 'folder', name: folder.name, path: folder.path });
        });
        row.querySelector('[data-rm-off-folder]')?.addEventListener('click', async (e) => {
          e.stopPropagation();
          await removeFolderOffline(folder.path, folder.name);
        });
        listWrap.appendChild(row);
      });

      files.forEach((doc) => listWrap.appendChild(createOfflineFileRow(doc, false)));
    };

    const createOfflineFileRow = (doc, showFolderSub) => {
      const pinned = isPinned('file', doc.docId);
      const folderSub = showFolderSub ? getOfflineDocFolderPath(doc) : '';
      const row = document.createElement('div');
      row.className = 'p-2.5 rounded-xl bg-white hover:bg-sky-50/60 border border-slate-200 flex items-center justify-between gap-2 cursor-pointer transition';
      row.innerHTML = `
        <div class="flex items-center gap-2.5 min-w-0 flex-1">
          <span class="text-sky-600 font-bold text-sm shrink-0">📄</span>
          <div class="min-w-0 flex-1">
            <div class="text-xs font-bold truncate text-slate-900">${escapeHtml(doc.name)}</div>
            <div class="text-[10px] font-mono text-slate-500 truncate">
              Offline Ready • ${formatBytes(doc.size)}${folderSub && folderSub !== LOCAL_IMPORTS_VIRTUAL_PATH ? ` • ${escapeHtml(folderSub)}` : ''}
            </div>
          </div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button type="button" data-pin-off-file="1" title="${pinned ? 'Unpin PDF' : 'Pin PDF'}"
            class="w-7 h-7 rounded-lg text-sm font-bold border flex items-center justify-center transition ${
              pinned
                ? 'bg-amber-100 text-amber-600 border-amber-400'
                : 'bg-slate-50 hover:bg-amber-50 text-slate-400 hover:text-amber-600 border-slate-200'
            }">
            ${pinned ? '★' : '☆'}
          </button>
          <button type="button" data-rm-off="1"
            class="px-2 py-1 rounded-lg text-[10px] font-bold shrink-0 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200">
            Remove
          </button>
        </div>
      `;
      row.addEventListener('click', async (e) => {
        if (e.target.closest('[data-rm-off]') || e.target.closest('[data-pin-off-file]')) return;
        document.getElementById('bpDropboxModal')?.classList.add('hidden');
        await openBlueprintDocument(doc.docId, 1);
      });
      row.querySelector('[data-pin-off-file]').addEventListener('click', (e) => {
        e.stopPropagation();
        togglePinItem({
          kind: 'file',
          name: doc.name,
          path: doc.dropboxDisplayPath || doc.dropboxPath || '',
          docId: doc.docId
        });
      });
      row.querySelector('[data-rm-off]').addEventListener('click', async (e) => {
        e.stopPropagation();
        await removeDocAndOverlaysOffline(doc.docId);
        renderOfflineModalList();
        renderDropboxEntries();
        updateViewerHeaderBar();
      });
      return row;
    };

    const searchInput = document.getElementById('bpOfflineSearchInput');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        bpState.offlineSearchQuery = e.target.value;
        renderOfflineRows();
      });
    }
    document.getElementById('bpOfflineDeepSearchBtn')?.addEventListener('click', () => {
      const q = (document.getElementById('bpOfflineSearchInput')?.value || '').trim();
      const curOffPath = bpState.offlineBrowserPath || '';
      const scopedDocs = curOffPath ? getOfflineDocsInFolder(curOffPath) : allDocs;
      runOfflineFolderTextSearch(q, listWrap, scopedDocs.length ? scopedDocs : allDocs);
    });
    const sortSelect = document.getElementById('bpOfflineSortSelect');
    if (sortSelect) {
      sortSelect.addEventListener('change', (e) => {
        bpState.offlineSortBy = e.target.value;
        renderOfflineRows();
      });
    }

    renderOfflineRows();
  }

  function openDropboxModal() {
    document.getElementById('bpDropboxModal')?.classList.remove('hidden');
    const adminBtn = document.getElementById('bpOpenAdminSetupShortcutBtn');
    if (adminBtn) adminBtn.classList.toggle('hidden', !isAdminUser());
    ensureDropboxBackButton();
    updateConnectionBadges();
    renderOfflineModalList();

    if (!isAppOnline()) {
      switchDropboxModalTab('offline');
      return;
    }

    switchDropboxModalTab('dropbox');
    const startPath = bpState.dbxPath || getDocFolderPath(bpState.activeDoc) || getLockedRoot();
    loadDropboxFolder(startPath);
  }

  // -----------------------------------------------------------------------
  // 10. CALLOUT LINK MODAL (CURRENT-FOLDER-FIRST PICKER, ROLE-GUARDED)
  // -----------------------------------------------------------------------
  function setModalBadgeColor(color) {
    bpState.selectedBadgeColor = color || 'blue';
    document.querySelectorAll('.bp-callout-color-choice').forEach((btn) => {
      const active = btn.getAttribute('data-badge-color') === bpState.selectedBadgeColor;
      btn.className = active
        ? 'bp-callout-color-choice py-1.5 px-1 rounded-lg border-2 border-slate-900 bg-slate-900 text-white font-bold text-[10px]'
        : 'bp-callout-color-choice py-1.5 px-1 rounded-lg border border-slate-300 bg-white text-slate-700 font-bold text-[10px]';
    });
  }

  function updateSelectedTargetSummary() {
    const summaryEl = document.getElementById('bpSelectedTargetSummaryText');
    const folderEl = document.getElementById('bpSelectedTargetFolderText');
    const pageVal = Math.max(1, Number(document.getElementById('bpCalloutTargetPageInput')?.value) || 1);
    const selectedDoc = bpState.selectedTargetKey ? bpState.projectFiles.get(bpState.selectedTargetKey) : null;

    if (summaryEl) {
      summaryEl.textContent = selectedDoc ? `${selectedDoc.name} (Pg ${pageVal})` : 'None selected';
    }
    if (folderEl) {
      folderEl.textContent = selectedDoc && selectedDoc.dropboxPath ? getDocFolderPath(selectedDoc) : '';
    }
  }

  async function loadCalloutPickerFolder(folderPath) {
    const clamped = clampPath(folderPath);
    bpState.calloutPickerPath = clamped;
    const root = getLockedRoot();
    const activeDocFolder = getDocFolderPath(bpState.activeDoc);

    const pathLabel = document.getElementById('bpCalloutFolderPathLabel');
    const upBtn = document.getElementById('bpCalloutFolderUpBtn');
    const rootBtn = document.getElementById('bpCalloutFolderRootBtn');
    const resetBtn = document.getElementById('bpCalloutFolderResetToCurrentBtn');

    if (pathLabel) pathLabel.textContent = clamped || '/';

    const canGoUp = Boolean(clamped && clamped.toLowerCase() !== root.toLowerCase());
    upBtn?.classList.toggle('hidden', !canGoUp);
    rootBtn?.classList.toggle('hidden', !canGoUp);
    resetBtn?.classList.toggle('hidden', !(activeDocFolder && clamped.toLowerCase() !== activeDocFolder.toLowerCase()));

    if (!isAppOnline()) {
      const localMatches = Array.from(bpState.projectFiles.values()).filter((d) => {
        if (!d.dropboxPath) return true;
        return getDocFolderPath(d).toLowerCase() === clamped.toLowerCase();
      });
      bpState.calloutPickerEntries = localMatches.map((d) => ({
        '.tag': 'file',
        name: d.name,
        path_lower: d.dropboxPath || '',
        docId: d.docId,
        size: d.size || 0
      }));
      bpState.calloutPickerLoading = false;
      renderCalloutTargetCandidates();
      return;
    }

    const cacheKey = clamped.toLowerCase();
    if (bpState.folderCache.has(cacheKey)) {
      bpState.calloutPickerEntries = bpState.folderCache.get(cacheKey);
      bpState.calloutPickerLoading = false;
      renderCalloutTargetCandidates();
    } else {
      bpState.calloutPickerLoading = true;
      renderCalloutTargetCandidates();
    }

    try {
      const entries = await DropboxProxy.listFolder(clamped);
      registerProjectSiblingFiles(entries, clamped);
      if (bpState.calloutPickerPath.toLowerCase() === cacheKey) {
        bpState.calloutPickerEntries = entries;
        bpState.calloutPickerLoading = false;
        renderCalloutTargetCandidates();
      }
    } catch (err) {
      if (bpState.calloutPickerPath.toLowerCase() === cacheKey) {
        bpState.calloutPickerLoading = false;
        const listEl = document.getElementById('bpCalloutTargetListContainer');
        if (listEl) {
          listEl.innerHTML = `<div class="p-3 text-center text-[11px] text-rose-700">${escapeHtml(err.message)}</div>`;
        }
      }
    }
  }

  function renderCalloutTargetCandidates() {
    const listEl = document.getElementById('bpCalloutTargetListContainer');
    updateSelectedTargetSummary();
    if (!listEl) return;

    if (bpState.calloutPickerLoading) {
      listEl.innerHTML = `<div class="p-4 text-center text-[11px] text-slate-500">Loading folder...</div>`;
      return;
    }

    const q = (document.getElementById('bpTargetSearchInput')?.value || '').trim().toLowerCase();
    const items = (bpState.calloutPickerEntries || [])
      .filter((e) => e['.tag'] === 'folder' || (e['.tag'] === 'file' && e.name.toLowerCase().endsWith('.pdf')))
      .filter((e) => !q || e.name.toLowerCase().includes(q))
      .sort((a, b) => (a['.tag'] !== b['.tag']
        ? (a['.tag'] === 'folder' ? -1 : 1)
        : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })));

    listEl.innerHTML = '';
    if (items.length === 0) {
      listEl.innerHTML = `<div class="p-3 text-center text-[11px] text-slate-500">No PDFs or subfolders found here. Use "↑ Up Folder" above to browse another folder.</div>`;
      return;
    }

    items.forEach((entry) => {
      const isFolder = entry['.tag'] === 'folder';
      const row = document.createElement('button');
      row.type = 'button';

      if (isFolder) {
        row.className = 'w-full text-left px-3 py-2 flex items-center justify-between gap-2 bg-amber-50/40 hover:bg-amber-50 text-slate-800 transition';
        row.innerHTML = `
          <div class="flex items-center gap-2 min-w-0 flex-1">
            <span class="text-amber-500 text-xs shrink-0">📁</span>
            <span class="text-xs font-bold truncate">${escapeHtml(entry.name)}</span>
          </div>
          <span class="text-[10px] font-semibold text-slate-500 shrink-0">Open →</span>
        `;
        row.addEventListener('click', () => {
          const inp = document.getElementById('bpTargetSearchInput');
          if (inp) inp.value = '';
          loadCalloutPickerFolder(entry.path_display || entry.path_lower);
        });
      } else {
        const docId = entry.docId || `dbx_${String(entry.path_lower || '').toLowerCase()}`;
        const isSelected = docId === bpState.selectedTargetKey;
        const isCurrent = bpState.activeDoc && docId === bpState.activeDoc.docId;
        const isOffline = bpState.offlineSets.has(docId);

        row.className = `w-full text-left px-3 py-2 flex items-center justify-between gap-2 transition ${
          isSelected ? 'bg-sky-100 text-sky-950 font-bold' : 'hover:bg-slate-50 text-slate-800'
        }`;
        row.innerHTML = `
          <div class="min-w-0 flex-1">
            <div class="text-xs truncate">📄 ${escapeHtml(entry.name)}</div>
            <div class="text-[10px] font-mono text-slate-500">${isOffline ? 'Offline Ready' : 'Dropbox'}${isCurrent ? ' • Current Sheet' : ''}</div>
          </div>
          ${isSelected ? '<span class="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-sky-600 text-white shrink-0">Selected</span>' : ''}
        `;
        row.addEventListener('click', () => {
          bpState.selectedTargetKey = docId;
          renderCalloutTargetCandidates();
        });
      }
      listEl.appendChild(row);
    });
  }

  function openCalloutModalForNewLink(normRect) {
    if (!canEditCallouts()) return;
    bpState.editingCalloutId = null;
    bpState.pendingRectNorm = normRect;
    bpState.selectedTargetKey = null;
    document.getElementById('bpCalloutModalTitle').textContent = 'Create Callout Link';
    document.getElementById('bpDeleteCalloutBtn')?.classList.add('hidden');
    const srcSub = document.getElementById('bpCalloutModalSourceSubtitle');
    if (srcSub && bpState.activeDoc) {
      srcSub.textContent = `From: ${bpState.activeDoc.name} (Page ${bpState.activePage})`;
    }
    document.getElementById('bpCalloutLabelInput').value = '';
    document.getElementById('bpCalloutDetailTitleInput').value = '';
    document.getElementById('bpCalloutTargetPageInput').value = '1';
    document.getElementById('bpTargetSearchInput').value = '';
    document.getElementById('bpSmartMatchBanner')?.classList.add('hidden');
    setModalBadgeColor('blue');
    document.getElementById('bpCalloutModal').classList.remove('hidden');

    loadCalloutPickerFolder(getDocFolderPath(bpState.activeDoc));
  }

  function openCalloutModalForEdit(link) {
    if (!canEditCallouts()) return;
    bpState.editingCalloutId = link.id;
    bpState.pendingRectNorm = { x: link.x, y: link.y, w: link.w || 0.018, h: link.h || 0.026 };
    bpState.selectedTargetKey = link.targetDocId;
    ensureDocMetaRegistered(link.targetDocId, link);
    document.getElementById('bpCalloutModalTitle').textContent = link.isAutoScanned
      ? 'Edit Auto-Scanned Callout Link'
      : 'Edit Callout Link';
    document.getElementById('bpDeleteCalloutBtn')?.classList.remove('hidden');
    const srcSub = document.getElementById('bpCalloutModalSourceSubtitle');
    if (srcSub && bpState.activeDoc) {
      srcSub.textContent = `From: ${bpState.activeDoc.name} (Page ${bpState.activePage})`;
    }
    document.getElementById('bpCalloutLabelInput').value = link.label || '';
    document.getElementById('bpCalloutDetailTitleInput').value = link.detailTitle || '';
    document.getElementById('bpCalloutTargetPageInput').value = String(link.targetPage || 1);
    document.getElementById('bpTargetSearchInput').value = '';
    document.getElementById('bpSmartMatchBanner')?.classList.add('hidden');
    setModalBadgeColor(link.color || 'blue');
    document.getElementById('bpCalloutModal').classList.remove('hidden');

    loadCalloutPickerFolder(getDocFolderPath(bpState.activeDoc));
  }

  function closeCalloutModal() {
    document.getElementById('bpCalloutModal')?.classList.add('hidden');
    document.getElementById('bpSmartMatchBanner')?.classList.add('hidden');
    bpState.pendingRectNorm = null;
    bpState.editingCalloutId = null;
  }

  async function deleteCalloutLinkById(linkId) {
    if (!canEditCallouts()) return;
    const existing = bpState.calloutLinks.find((l) => l.id === linkId);
    bpState.calloutLinks = bpState.calloutLinks.filter((l) => l.id !== linkId);
    persistCalloutLinksLocalCapped();
    if (existing) {
      const remaining = bpState.calloutLinks.filter((l) => l.sourceDocId === existing.sourceDocId);
      await ProDrawOfflineDB.saveOverlays(existing.sourceDocId, remaining);
    }
    try {
      await CalloutRepo.deleteLink(linkId);
    } catch (err) {
      notify(`Deleted locally (cloud sync pending): ${err.message}`, 'warning');
    }
    renderCalloutOverlays();
    notify('Callout link deleted.', 'info');
  }

  // -----------------------------------------------------------------------
  // 11. HEADER BAR, ROLE VISIBILITY & ACT LAYOUT MOUNTING
  // -----------------------------------------------------------------------
  function setAddLinkMode(enabled) {
    bpState.addLinkMode = Boolean(enabled) && canEditCallouts();
    const btn = document.getElementById('bpToggleAddLinkBtn');
    const banner = document.getElementById('bpAddLinkBanner');
    if (bpState.addLinkMode) {
      btn?.classList.add('bg-amber-500', 'text-slate-950');
      banner?.classList.remove('hidden');
      window.ACTBlueprintMeasure?.setActive?.(false);
    } else {
      btn?.classList.remove('bg-amber-500', 'text-slate-950');
      banner?.classList.add('hidden');
    }
  }

  function updateViewerHeaderBar() {
    const pillText = document.getElementById('bpActiveSheetPillText');
    const sourceTag = document.getElementById('bpActiveSetSourceTag');
    const stepper = document.getElementById('bpMultiPageStepperWrap');
    const pageInd = document.getElementById('bpMultiPageIndicatorText');
    const offPill = document.getElementById('bpOfflineBadgePill');
    const backBtn = document.getElementById('bpBackHistoryPillBtn');
    const backText = document.getElementById('bpBackHistoryPillText');
    const addLinkBtn = document.getElementById('bpToggleAddLinkBtn');

    if (addLinkBtn) {
      addLinkBtn.classList.toggle('hidden', !canEditCallouts());
    }
    if (!canEditCallouts() && bpState.addLinkMode) {
      setAddLinkMode(false);
    }
    updateRescanButtonUI();

    if (!bpState.activeDoc) {
      if (pillText) pillText.textContent = 'Select Blueprint...';
      if (sourceTag) sourceTag.textContent = 'PDF';
      stepper?.classList.add('hidden');
      offPill?.classList.add('hidden');
    } else {
      if (pillText) pillText.textContent = bpState.activeDoc.name;
      if (sourceTag) sourceTag.textContent = bpState.activeDoc.source === 'dropbox' ? 'DBX' : 'PDF';
      const total = bpState.activeDoc.numPages || 1;
      if (total > 1) {
        stepper?.classList.remove('hidden');
        stepper?.classList.add('flex');
        if (pageInd) pageInd.textContent = `${bpState.activePage}/${total}`;
      } else {
        stepper?.classList.add('hidden');
      }

      const isOff = bpState.offlineSets.has(bpState.activeDoc.docId);
      if (offPill) {
        offPill.classList.remove('hidden');
        offPill.textContent = isOff ? 'ON' : 'OFF';
        offPill.className = isOff
          ? 'text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-emerald-500/25 text-emerald-300 border border-emerald-500/50'
          : 'text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-700 text-slate-300 border border-slate-600';
      }
    }

    if (bpState.historyStack.length > 0) {
      const prev = bpState.historyStack[bpState.historyStack.length - 1];
      backBtn?.classList.remove('hidden');
      backBtn?.classList.add('flex');
      if (backText) backText.textContent = `← Back to ${prev.doc.name} (Pg ${prev.page})`;
    } else {
      backBtn?.classList.add('hidden');
      backBtn?.classList.remove('flex');
    }
    updateSheetNavButtons();
    window.ACTBlueprintMeasure?.onHeaderUpdated?.();
  }

  function positionBlueprintsSection() {
    const view = document.getElementById('viewBlueprints');
    const actHeader = document.querySelector('body > header');
    if (!view) return;
    const topPx = actHeader ? Math.round(actHeader.getBoundingClientRect().height) : 53;
    view.style.top = `${topPx}px`;
  }

  async function openBlueprintsView() {
    await ensureInitialized();
    bpState.isOpen = true;

    ['viewCrew', 'viewAdmin', 'viewOtherModule', 'viewPmPortal', 'roleWorkspaceQuickBar'].forEach((id) => {
      document.getElementById(id)?.classList.add('hidden');
    });

    const view = document.getElementById('viewBlueprints');
    positionBlueprintsSection();
    view?.classList.remove('hidden');
    document.body.classList.add('bp-viewer-open');

    const titleEl = document.getElementById('topBarPageTitle');
    if (titleEl) titleEl.textContent = 'Blueprints';

    if (typeof closeSideMenu === 'function') closeSideMenu();

    updateViewerHeaderBar();
    updateConnectionBadges();

    DropboxProxy.refreshStatus().catch(() => {});
    loadScannerSettingsFromSupabase().catch(() => {});

    if (bpState.activeDoc) {
      if (getSupabase() && isAppOnline()) {
        syncDocOverlays(bpState.activeDoc.docId)
          .then(() => {
            if (bpState.isOpen) renderCalloutOverlays();
          })
          .catch(() => {});
      }
      const baseCanvas = document.getElementById('bpPdfBaseCanvas');
      if (!baseCanvas || baseCanvas.width === 0 || baseCanvas.height === 0) {
        renderActivePageBase(true).catch(() => {});
      } else {
        fitViewport('page');
      }
    }
  }

  function closeBlueprintsView() {
    bpState.isOpen = false;
    bpState.openDocSerial += 1;
    bpState.renderSerial += 1;
    bpState.detailRenderSerial += 1;
    stopKeyboardPan(false);
    setAddLinkMode(false);
    if (bpState.folderSyncOp && !bpState.folderSyncOp.done) {
      bpState.folderSyncOp.cancelled = true;
    }
    window.ACTBlueprintMeasure?.onViewerClosed?.();
    document.getElementById('viewBlueprints')?.classList.add('hidden');
    document.getElementById('bpDropboxModal')?.classList.add('hidden');
    document.getElementById('bpCalloutModal')?.classList.add('hidden');
    document.getElementById('bpFolderOfflineModal')?.classList.add('hidden');
    document.getElementById('bpCalloutRubberband')?.classList.add('hidden');
    document.getElementById('bpSwipePreviewPill')?.classList.add('hidden');
    document.body.classList.remove('bp-viewer-open');
    clearViewportDetailOverlay();
    if (bpState.activeBaseRenderTask) {
      try { bpState.activeBaseRenderTask.cancel(); } catch {}
      bpState.activeBaseRenderTask = null;
    }
    if (bpState.activePointers && typeof bpState.activePointers.clear === 'function') {
      bpState.activePointers.clear();
    }
    bpState.isDraggingPan = false;
    bpState.isDrawingCallout = false;
    bpState.isInteracting = false;
    bpState.swipeGesture = null;
    bpState.pinchStartDist = 0;
    bpState.baseRenderScale = 0;
    const baseCanvas = document.getElementById('bpPdfBaseCanvas');
    if (baseCanvas) releaseBpCanvas(baseCanvas);
    // Free 48-160 MB of decoded PDF buffers and PDF.js worker caches while user is outside Blueprints
    bpState.memoryBlobs.clear();
    for (const proxy of bpState.pdfProxies.values()) {
      try { proxy?.destroy?.(); } catch {}
    }
    bpState.pdfProxies.clear();
  }

  function openAdminDropboxSetupPage() {
    if (!isAdminUser()) {
      notify('Only Administrators can manage Dropbox connection setup.', 'warning');
      return;
    }
    closeBlueprintsView();
    document.getElementById('viewOtherModule')?.classList.add('hidden');
    document.getElementById('viewCrew')?.classList.add('hidden');
    document.getElementById('viewPmPortal')?.classList.add('hidden');
    document.getElementById('viewAdmin')?.classList.remove('hidden');

    document.querySelectorAll('[id^="adminPage_"]').forEach((el) => {
      el.classList.toggle('hidden', el.id !== 'adminPage_dropbox_setup');
    });
    document.querySelectorAll('[id^="navAdmin_"]').forEach((btn) => {
      const active = btn.id === 'navAdmin_dropbox_setup';
      btn.className = active
        ? 'w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-xs font-bold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 transition'
        : 'w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-xs font-semibold text-slate-300 hover:bg-slate-800 hover:text-white transition';
    });

    const titleEl = document.getElementById('topBarPageTitle');
    if (titleEl) titleEl.textContent = 'Dropbox Blueprints Setup';

    const codeInp = document.getElementById('bpAdminDirectCodeInput');
    if (codeInp && bpState.pendingRedirectCode && !codeInp.value) {
      codeInp.value = bpState.pendingRedirectCode;
    }

    if (typeof closeSideMenu === 'function') closeSideMenu();
    ensureInitialized().then(() =>
      Promise.all([
        DropboxProxy.refreshStatus(),
        loadScannerSettingsFromSupabase()
      ])
    );
  }

  async function copyTextToClipboard(text, successMsg) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        notify(successMsg, 'success');
        return;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      notify(successMsg, 'success');
    } catch {
      notify('Unable to copy automatically.', 'warning');
    }
  }

  // -----------------------------------------------------------------------
  // 12. UI EVENT BINDINGS
  // -----------------------------------------------------------------------
  function bindUIEvents() {
    document.getElementById('bpOpenDropboxModalBtn')?.addEventListener('click', openDropboxModal);
    document.getElementById('bpActiveSheetPillBtn')?.addEventListener('click', openDropboxModal);
    document.getElementById('bpEmptyOpenDropboxBtn')?.addEventListener('click', openDropboxModal);
    document.getElementById('bpCloseDropboxModalBtn')?.addEventListener('click', () => {
      document.getElementById('bpDropboxModal')?.classList.add('hidden');
    });
    document.getElementById('bpOpenAdminSetupShortcutBtn')?.addEventListener('click', () => {
      document.getElementById('bpDropboxModal')?.classList.add('hidden');
      openAdminDropboxSetupPage();
    });

    // Dropbox Modal Tabs
    document.getElementById('bpModalTabDropboxBtn')?.addEventListener('click', () => {
      switchDropboxModalTab('dropbox');
    });
    document.getElementById('bpModalTabOfflineBtn')?.addEventListener('click', () => {
      switchDropboxModalTab('offline');
    });

    // Local PDF Import
    document.getElementById('bpOpenLocalPdfPickerBtn')?.addEventListener('click', () => {
      document.getElementById('bpLocalPdfInput')?.click();
    });
    document.getElementById('bpLocalPdfInput')?.addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      for (const file of files) {
        const buf = await file.arrayBuffer();
        const docId = `local_${file.name}_${file.size}`;
        const meta = {
          docId,
          name: file.name,
          source: 'local',
          size: file.size,
          numPages: 1,
          isOffline: true,
          savedAt: new Date().toISOString()
        };
        bpState.memoryBlobs.set(docId, buf);
        await ProDrawOfflineDB.saveDocument(meta, buf);
        bpState.offlineSets.set(docId, meta);
        bpState.projectFiles.set(docId, meta);
        document.getElementById('bpDropboxModal')?.classList.add('hidden');
        await openBlueprintDocument(docId, 1);
      }
      renderOfflineModalList();
      e.target.value = '';
    });

    // Offline Toggle
    document.getElementById('bpSaveOfflineBtn')?.addEventListener('click', async () => {
      if (!bpState.activeDoc) {
        notify('Open a blueprint first.', 'info');
        return;
      }
      try {
        if (bpState.offlineSets.has(bpState.activeDoc.docId)) {
          await removeDocAndOverlaysOffline(bpState.activeDoc.docId);
        } else {
          await saveDocAndOverlaysOffline(bpState.activeDoc, true);
        }
      } catch (err) {
        notify(err.message, 'error');
      }
      updateViewerHeaderBar();
      renderOfflineModalList();
      renderDropboxEntries();
    });

    // Admin-Only Manual Re-Scan Button
    document.getElementById('bpRescanPageBtn')?.addEventListener('click', () => {
      scanActivePageForCallouts({ isManualRescan: true });
    });

    // Zoom & Multi-Page Controls
    document.getElementById('bpZoomInBtn')?.addEventListener('click', () => {
      zoomViewportAroundCenter(1.25);
    });
    document.getElementById('bpZoomOutBtn')?.addEventListener('click', () => {
      zoomViewportAroundCenter(1 / 1.25);
    });
    document.getElementById('bpZoomFitBtn')?.addEventListener('click', () => fitViewport('page'));

    // Quick Prev/Next Sheet Buttons & Find-on-Sheet Button
    document.getElementById('bpPrevSheetBtn')?.addEventListener('click', () => navigateAdjacentSheet('prev'));
    document.getElementById('bpNextSheetBtn')?.addEventListener('click', () => navigateAdjacentSheet('next'));
    document.getElementById('bpInSheetSearchBtn')?.addEventListener('click', openInSheetSearchBar);

    // In-Viewer Search Match Bar Controls
    const inSheetInput = document.getElementById('bpInSheetSearchInput');
    let inSheetDebounce = null;
    inSheetInput?.addEventListener('input', (e) => {
      const val = e.target.value;
      if (inSheetDebounce) clearTimeout(inSheetDebounce);
      inSheetDebounce = setTimeout(() => {
        runViewerTextSearch(val, { fromDropboxSearch: false, allowCrossPage: true });
      }, 240);
    });
    inSheetInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (bpState.viewerSearch.matches.length > 0 && bpState.viewerSearch.query === inSheetInput.value.trim()) {
          focusSearchMatch(bpState.viewerSearch.activeIndex + (e.shiftKey ? -1 : 1));
        } else {
          runViewerTextSearch(inSheetInput.value, { fromDropboxSearch: false, allowCrossPage: true });
        }
      } else if (e.key === 'Escape') {
        clearViewerSearch();
      }
    });
    document.getElementById('bpSearchPrevHitBtn')?.addEventListener('click', () => {
      focusSearchMatch(bpState.viewerSearch.activeIndex - 1);
    });
    document.getElementById('bpSearchNextHitBtn')?.addEventListener('click', () => {
      focusSearchMatch(bpState.viewerSearch.activeIndex + 1);
    });
    document.getElementById('bpSearchClearBtn')?.addEventListener('click', clearViewerSearch);

    // Dropbox Folder Search Bar Controls
    const dbxSearchInput = document.getElementById('bpDbxSearchInput');
    dbxSearchInput?.addEventListener('input', () => {
      syncDbxSearchBarClearBtn();
      if (!dbxSearchInput.value.trim() && bpState.dbxSearchQuery) {
        clearDropboxFolderSearch(true);
      }
    });
    dbxSearchInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runDropboxFolderSearch(dbxSearchInput.value);
      } else if (e.key === 'Escape') {
        clearDropboxFolderSearch(true);
      }
    });
    document.getElementById('bpDbxSearchSubmitBtn')?.addEventListener('click', () => {
      runDropboxFolderSearch(dbxSearchInput?.value || '');
    });
    document.getElementById('bpDbxSearchClearBtn')?.addEventListener('click', () => {
      clearDropboxFolderSearch(true);
    });

    document.getElementById('bpPrevPageBtn')?.addEventListener('click', async () => {
      if (!bpState.activeDoc || bpState.activePage <= 1) return;
      bpState.activePage -= 1;
      try {
        await renderActivePageBase(true);
      } catch (err) {
        if (err?.name !== 'RenderingCancelledException') {
          notify(`Failed to render page: ${err?.message || 'Unknown error'}`, 'error');
        }
        return;
      }
      if (isAppOnline()) {
        scanActivePageForCallouts({ isManualRescan: false }).catch(() => {});
      }
    });
    document.getElementById('bpNextPageBtn')?.addEventListener('click', async () => {
      if (!bpState.activeDoc || bpState.activePage >= (bpState.activeDoc.numPages || 1)) return;
      bpState.activePage += 1;
      try {
        await renderActivePageBase(true);
      } catch (err) {
        if (err?.name !== 'RenderingCancelledException') {
          notify(`Failed to render page: ${err?.message || 'Unknown error'}`, 'error');
        }
        return;
      }
      if (isAppOnline()) {
        scanActivePageForCallouts({ isManualRescan: false }).catch(() => {});
      }
    });

    // Add / Edit Callout Link Mode Toggle
    document.getElementById('bpToggleAddLinkBtn')?.addEventListener('click', () => {
      if (!canEditCallouts()) return;
      setAddLinkMode(!bpState.addLinkMode);
    });
    document.getElementById('bpCancelAddLinkBannerBtn')?.addEventListener('click', () => setAddLinkMode(false));

    // Back Navigation History Pill
    document.getElementById('bpBackHistoryPillBtn')?.addEventListener('click', async () => {
      if (bpState.historyStack.length === 0) return;
      const prev = bpState.historyStack.pop();
      bpState.activeDoc = prev.doc;
      bpState.activePage = prev.page;
      bpState.zoom = prev.zoom;
      bpState.panX = prev.panX;
      bpState.panY = prev.panY;
      try {
        await renderActivePageBase(false);
        applyStageTransform();
      } catch (err) {
        if (err?.name !== 'RenderingCancelledException') {
          notify(`Failed to restore previous sheet: ${err?.message || 'Unknown error'}`, 'error');
        }
      }
    });

    // Callout Link Modal Folder Navigation
    document.getElementById('bpCalloutFolderUpBtn')?.addEventListener('click', () => {
      const inp = document.getElementById('bpTargetSearchInput');
      if (inp) inp.value = '';
      loadCalloutPickerFolder(getParentFolderPath(bpState.calloutPickerPath));
    });
    document.getElementById('bpCalloutFolderRootBtn')?.addEventListener('click', () => {
      const inp = document.getElementById('bpTargetSearchInput');
      if (inp) inp.value = '';
      loadCalloutPickerFolder(getLockedRoot());
    });
    document.getElementById('bpCalloutFolderResetToCurrentBtn')?.addEventListener('click', () => {
      const inp = document.getElementById('bpTargetSearchInput');
      if (inp) inp.value = '';
      loadCalloutPickerFolder(getDocFolderPath(bpState.activeDoc));
    });

    // Smart Auto-Match on Callout Label Input
    document.getElementById('bpCalloutLabelInput')?.addEventListener('input', (e) => {
      const val = String(e.target.value || '').trim();
      const banner = document.getElementById('bpSmartMatchBanner');
      const bannerText = document.getElementById('bpSmartMatchBannerText');
      const sheetPart = val.includes('/') ? val.split('/').pop().trim() : val;
      const token = normalizeSheetToken(sheetPart);
      if (!token || token.length < 2) {
        banner?.classList.add('hidden');
        return;
      }

      const currentFolderPdfs = (bpState.calloutPickerEntries || [])
        .filter((entry) => entry['.tag'] === 'file' && entry.name.toLowerCase().endsWith('.pdf'))
        .map((entry) => bpState.projectFiles.get(entry.docId || `dbx_${String(entry.path_lower || '').toLowerCase()}`))
        .filter(Boolean);

      const match =
        currentFolderPdfs.find((d) => normalizeSheetToken(d.name.replace(/\.pdf$/i, '')).includes(token)) ||
        Array.from(bpState.projectFiles.values()).find((d) => normalizeSheetToken(d.name.replace(/\.pdf$/i, '')).includes(token));

      if (match) {
        bpState.selectedTargetKey = match.docId;
        if (bannerText) bannerText.textContent = `Auto-matched: ${match.name}`;
        banner?.classList.remove('hidden');
        renderCalloutTargetCandidates();
      } else {
        banner?.classList.add('hidden');
      }
    });

    document.getElementById('bpTargetSearchInput')?.addEventListener('input', renderCalloutTargetCandidates);
    document.getElementById('bpCalloutTargetPageInput')?.addEventListener('input', updateSelectedTargetSummary);
    document.querySelectorAll('.bp-callout-color-choice').forEach((btn) => {
      btn.addEventListener('click', () => setModalBadgeColor(btn.getAttribute('data-badge-color')));
    });

    document.getElementById('bpCloseCalloutModalBtn')?.addEventListener('click', closeCalloutModal);
    document.getElementById('bpCancelCalloutModalBtn')?.addEventListener('click', closeCalloutModal);
    document.getElementById('bpDeleteCalloutBtn')?.addEventListener('click', async () => {
      if (!bpState.editingCalloutId) return;
      const id = bpState.editingCalloutId;
      closeCalloutModal();
      await deleteCalloutLinkById(id);
    });
    document.getElementById('bpSaveCalloutModalBtn')?.addEventListener('click', async () => {
      if (!canEditCallouts() || !bpState.activeDoc || !bpState.pendingRectNorm) {
        closeCalloutModal();
        return;
      }
      const targetDoc = bpState.selectedTargetKey ? bpState.projectFiles.get(bpState.selectedTargetKey) : null;
      if (!targetDoc) {
        notify('Select a target PDF from the list first.', 'warning');
        return;
      }

      const targetPage = Math.max(1, Number(document.getElementById('bpCalloutTargetPageInput')?.value) || 1);
      const label = document.getElementById('bpCalloutLabelInput')?.value.trim() || targetDoc.name.replace(/\.pdf$/i, '');
      const detailTitle = document.getElementById('bpCalloutDetailTitleInput')?.value.trim() || '';

      const linkObj = {
        id: bpState.editingCalloutId || `link_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        sourceDocId: bpState.activeDoc.docId,
        sourcePath: bpState.activeDoc.dropboxPath || '',
        sourcePage: bpState.activePage,
        targetDocId: targetDoc.docId,
        targetPath: targetDoc.dropboxPath || '',
        targetDocName: targetDoc.name,
        targetPage,
        label,
        detailTitle,
        color: bpState.selectedBadgeColor || 'blue',
        x: bpState.pendingRectNorm.x,
        y: bpState.pendingRectNorm.y,
        w: bpState.pendingRectNorm.w,
        h: bpState.pendingRectNorm.h,
        isAutoScanned: false
      };

      bpState.calloutLinks = bpState.calloutLinks.filter((l) => l.id !== linkObj.id);
      bpState.calloutLinks.push(linkObj);
      persistCalloutLinksLocalCapped();

      const docLinks = bpState.calloutLinks.filter((l) => l.sourceDocId === bpState.activeDoc.docId);
      await ProDrawOfflineDB.saveOverlays(bpState.activeDoc.docId, docLinks);

      let synced = false;
      try {
        synced = await CalloutRepo.upsertLink(linkObj);
      } catch (err) {
        notify(`Saved locally (cloud sync warning: ${err.message})`, 'warning');
      }

      renderCalloutOverlays();
      closeCalloutModal();
      notify(
        synced ? `Callout to "${targetDoc.name}" synced to Supabase!` : `Callout to "${targetDoc.name}" saved locally!`,
        'success'
      );
    });

    // Admin Dropbox Setup Page Events (Session-verified — no Admin PIN input)
    const showAdminErr = (msg) => {
      const el = document.getElementById('bpAdminErrorBanner');
      if (!el) return;
      if (!msg) {
        el.classList.add('hidden');
        el.textContent = '';
      } else {
        el.textContent = msg;
        el.classList.remove('hidden');
      }
    };

    document.getElementById('bpAdminStartDirectAuthBtn')?.addEventListener('click', async () => {
      showAdminErr('');
      try {
        await DropboxProxy.startAdminDirectCodeFlow();
      } catch (err) {
        showAdminErr(err.message);
      }
    });

    document.getElementById('bpAdminCompleteDirectBtn')?.addEventListener('click', async () => {
      showAdminErr('');
      const code = document.getElementById('bpAdminDirectCodeInput')?.value || '';
      const usedRedirect = Boolean(bpState.pendingRedirectCode && code.trim() === bpState.pendingRedirectCode.trim());
      try {
        await DropboxProxy.exchangeAdminCode(code, usedRedirect);
        const codeInp = document.getElementById('bpAdminDirectCodeInput');
        if (codeInp) codeInp.value = '';
        notify('Dropbox connected & saved securely on server!', 'success');
      } catch (err) {
        showAdminErr(err.message);
      }
    });

    document.getElementById('bpAdminCopyRedirectUriBtn')?.addEventListener('click', () => {
      copyTextToClipboard(DropboxProxy.getRedirectUri(), 'Redirect URI copied!');
    });

    document.getElementById('bpAdminStartRedirectBtn')?.addEventListener('click', async () => {
      showAdminErr('');
      try {
        await DropboxProxy.startAdminRedirectFlow();
      } catch (err) {
        showAdminErr(err.message);
      }
    });

    document.getElementById('bpAdminDisconnectBtn')?.addEventListener('click', async () => {
      showAdminErr('');
      if (!confirm('Disconnect Dropbox for all ACT users?')) return;
      try {
        await DropboxProxy.disconnectAdmin();
        notify('Dropbox disconnected on server.', 'info');
      } catch (err) {
        showAdminErr(err.message);
      }
    });

    document.getElementById('bpAdminAutoScanToggle')?.addEventListener('change', async (e) => {
      if (!isAdminUser()) return;
      const enabled = Boolean(e.target.checked);
      SafeStorage.set('bp_admin_autoscan_enabled', enabled ? 'true' : 'false');
      const synced = await saveScannerSettingsToSupabase();
      notify(
        enabled
          ? `First-open callout Auto-Scan enabled for all users${synced ? ' (synced to all devices)' : ''}.`
          : `First-open callout Auto-Scan paused${synced ? ' (synced to all devices)' : ''}. Admins can still use Re-Scan Links manually.`,
        'info'
      );
    });

    document.getElementById('bpAdminGeminiModelSelect')?.addEventListener('change', async (e) => {
      if (!isAdminUser()) return;
      const val = String(e.target.value || 'auto');
      SafeStorage.set('bp_admin_gemini_model', val);
      bpState.cachedBlueprintModel = null;
      const synced = await saveScannerSettingsToSupabase();
      notify(
        `Blueprint Callout AI Model set to: ${val === 'auto' ? 'Auto (Gemini 4 Best Available)' : val}${synced ? ' (synced to all devices)' : ''}`,
        'success'
      );
    });

    document.getElementById('bpAdminScanModeSelect')?.addEventListener('change', async (e) => {
      if (!isAdminUser()) return;
      const val = String(e.target.value || 'combined');
      SafeStorage.set('bp_admin_scan_mode', val);
      const synced = await saveScannerSettingsToSupabase();
      notify(`Blueprint Scan Engine Mode updated${synced ? ' & synced to all devices' : ''}.`, 'info');
    });
  }

  // -----------------------------------------------------------------------
  // 13. INITIALIZATION & CLEAN ACT HOOK WRAPPERS
  // -----------------------------------------------------------------------
  let initPromise = null;
  async function ensureInitialized() {
    if (bpState.initialized) return;
    if (initPromise) return initPromise;
    initPromise = (async () => {
      bpState.calloutLinks = SafeStorage.getJSON('prodraw_callout_links', []);
      loadPinnedSets();
      bindViewportInteractions();
      bindUIEvents();
      ensureDropboxBackButton();
      DropboxProxy.captureRedirectCodeOnBoot();

      const [offlineDocs, offlineOverlays] = await Promise.all([
        ProDrawOfflineDB.getAllDocuments(),
        ProDrawOfflineDB.getAllOverlays()
      ]);

      offlineDocs.forEach((d) => {
        d.isOffline = true;
        bpState.offlineSets.set(d.docId, d);
        bpState.projectFiles.set(d.docId, d);
      });
      let mergedAnyOverlay = false;
      offlineOverlays.forEach((entry) => {
        if (Array.isArray(entry.links) && entry.links.length > 0) {
          mergeLinksIntoState(entry.links, null, true);
          mergedAnyOverlay = true;
        }
      });
      if (mergedAnyOverlay) {
        persistCalloutLinksLocalCapped();
      }

      bpState.initialized = true;
      updateConnectionBadges();
      updateViewerHeaderBar();
      renderOfflineModalList();
      updateDropboxBackButton();
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
    return initPromise;
  }

  function clearBlueprintSensitiveSessionCaches() {
    closeBlueprintsView();
    bpState.initialized = false;
    bpState.scannerSettingsLoaded = false;
    bpState.activeDoc = null;
    bpState.activePage = 1;
    bpState.historyStack = [];
    bpState.dbxPath = '';
    bpState.dbxEntries = [];
    bpState.folderCache.clear();
    bpState.projectFiles.clear();
    bpState.calloutLinks = [];
    bpState.pinnedSets = [];
    bpState.inFlightScans.clear();
    bpState.scannedPagesCache.clear();
    bpState._inFlightPdfLoads.clear();
    bpState.prefetchInFlight.clear();
    bpState.dbxSearchQuery = '';
    bpState.dbxSearchResults = null;
    bpState.dbxSearchError = '';
    bpState.viewerSearch = {
      query: '',
      active: false,
      matches: [],
      activeIndex: -1,
      pageNum: 1,
      ocrOnly: false,
      searchSerial: (bpState.viewerSearch?.searchSerial || 0) + 1
    };
    bpState.pendingRedirectCode = '';
    bpState.memoryBlobs.clear();
    for (const proxy of bpState.pdfProxies.values()) {
      try { proxy?.destroy?.(); } catch {}
    }
    bpState.pdfProxies.clear();
    const clientInp = document.getElementById('bpAdminClientIdInput');
    if (clientInp) clientInp.value = '';
    const codeInp = document.getElementById('bpAdminDirectCodeInput');
    if (codeInp) codeInp.value = '';
    try {
      sessionStorage.removeItem('bp_dbx_pkce_verifier');
      sessionStorage.removeItem('bp_dbx_oauth_state');
    } catch {}
    SafeStorage.remove('bp_dbx_pkce_verifier');
    SafeStorage.remove('bp_dbx_oauth_state');
    SafeStorage.remove('bp_dbx_used_redirect');
  }

  function installActNavigationHooks() {
    const prevSelectMenu = window.selectMenuFeature;
    window.selectMenuFeature = function (featureKey) {
      if (featureKey === 'blueprints') {
        openBlueprintsView();
        return;
      }
      closeBlueprintsView();
      if (typeof prevSelectMenu === 'function') {
        return prevSelectMenu.apply(this, arguments);
      }
    };

    const prevOpenAdmin = window.openAdminPage;
    window.openAdminPage = function (pageKey) {
      if (pageKey === 'dropbox_setup') {
        openAdminDropboxSetupPage();
        return;
      }
      closeBlueprintsView();
      document.getElementById('adminPage_dropbox_setup')?.classList.add('hidden');
      const navBtn = document.getElementById('navAdmin_dropbox_setup');
      if (navBtn) {
        navBtn.className = 'w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-xs font-semibold text-slate-300 hover:bg-slate-800 hover:text-white transition';
      }
      if (typeof prevOpenAdmin === 'function') {
        return prevOpenAdmin.apply(this, arguments);
      }
    };

    const prevPersonalCard = window.openMyPersonalCardView;
    if (typeof prevPersonalCard === 'function') {
      window.openMyPersonalCardView = function () {
        closeBlueprintsView();
        return prevPersonalCard.apply(this, arguments);
      };
    }

    const prevLogout = window.logoutUser;
    if (typeof prevLogout === 'function') {
      window.logoutUser = function () {
        clearBlueprintSensitiveSessionCaches();
        return prevLogout.apply(this, arguments);
      };
    }

    const syncRoleControls = () => {
      const bpBtn = document.getElementById('menuFeatBlueprints');
      if (bpBtn) bpBtn.classList.remove('hidden');
      updateViewerHeaderBar();
      updateConnectionBadges();
    };

    const prevRefreshRole = window.refreshRoleUiVisibility;
    if (typeof prevRefreshRole === 'function') {
      window.refreshRoleUiVisibility = function () {
        const res = prevRefreshRole.apply(this, arguments);
        syncRoleControls();
        return res;
      };
    }

    const prevUpdateTopBar = window.updateTopBarIndicators;
    if (typeof prevUpdateTopBar === 'function') {
      window.updateTopBarIndicators = function () {
        const res = prevUpdateTopBar.apply(this, arguments);
        syncRoleControls();
        return res;
      };
    }

    syncRoleControls();
  }

  window.ACTBlueprints = {
    open: openBlueprintsView,
    close: closeBlueprintsView,
    openAdminSetup: openAdminDropboxSetupPage,
    rescanActivePage: () => scanActivePageForCallouts({ isManualRescan: true }),
    refreshStatus: () => DropboxProxy.refreshStatus(),
    _bridge: {
      getState: () => ({
        activeDoc: bpState.activeDoc,
        activePage: bpState.activePage,
        pageUserUnit: bpState.pageUserUnit || 1,
        stageW: bpState.stageW,
        stageH: bpState.stageH,
        zoom: bpState.zoom,
        panX: bpState.panX,
        panY: bpState.panY,
        isOpen: bpState.isOpen,
        canCalibrate: canEditCallouts(),
        userName: getActiveUserDisplayName(),
        supabase: getSupabase(),
        isOnline: isAppOnline()
      }),
      disableAddLinkMode: () => setAddLinkMode(false),
      notify: (msg, type) => notify(msg, type)
    }
  };

  window.addEventListener('act:login', () => {
    DropboxProxy.refreshStatus().catch(() => {});
    CalloutRepo.flushPendingQueue().catch(() => {});
  });

  window.addEventListener('act:logout', () => {
    clearBlueprintSensitiveSessionCaches();
  });

  window.addEventListener('online', () => {
    updateConnectionBadges();
    DropboxProxy.refreshStatus().catch(() => {});
    CalloutRepo.flushPendingQueue().catch(() => {});
  });
  window.addEventListener('offline', () => {
    updateConnectionBadges();
  });

  installActNavigationHooks();
  ensureInitialized()
    .then(() => {
      setTimeout(() => {
        if (getDropboxSessionHeaders()) {
          DropboxProxy.refreshStatus().catch(() => {});
        } else {
          updateConnectionBadges();
        }
      }, 350);
    })
    .catch((err) => console.error('ACT Blueprints init error:', err));
})();
