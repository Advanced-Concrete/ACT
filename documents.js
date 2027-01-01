// =========================================================================
// ACT MASTER - COMPANY & PER-EMPLOYEE DOCUMENTS MODULE (documents.js)
// Unified document library on the Company Docs tab:
//   - Company-Wide Documents (Handbook, Insurance, Safety, Benefits, Forms)
//   - Per-Employee Signed Agreements (Credit Card Policy, Cell Phone Policy,
//     Distracted Driving Policy, Employment / Custom Agreements)
// - Files stored in private Supabase Storage bucket `company-documents`
// - Metadata synced via `company_documents` table (`employee_id`, `doc_type`)
// - Role guards:
//     Admin:            Upload, Edit, Delete, Filter by Employee, View & Download
//     PM / Supv / Crew: View & Download Company-Wide + Own Personal Docs only
// =========================================================================
(function initACTDocuments() {
  'use strict';

  if (window.pdfjsLib && !window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';
  }

  const DOCS_TABLE = 'company_documents';
  const STORAGE_BUCKET = 'company-documents';
  const CACHE_KEY_PREFIX = 'act_company_docs_v2_';
  const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB

  const CATEGORIES = [
    'Handbook',
    'Insurance',
    'Safety',
    'Benefits',
    'Forms',
    'Other'
  ];

  const CATEGORY_BADGES = {
    Handbook:  'bg-sky-500/20 text-sky-300 border-sky-400/40',
    Insurance: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/40',
    Safety:    'bg-amber-500/20 text-amber-300 border-amber-400/40',
    Benefits:  'bg-violet-500/20 text-violet-300 border-violet-400/40',
    Forms:     'bg-cyan-500/20 text-cyan-300 border-cyan-400/40',
    Other:     'bg-slate-600/30 text-slate-300 border-slate-500/40'
  };

  const PERSONAL_DOC_TYPES = [
    { key: 'credit_card_policy',        label: 'Credit Card Policy / Agreement', badge: 'CC Policy',          cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/40' },
    { key: 'cell_phone_policy',         label: 'Signed Cell Phone Policy',       badge: 'Cell Phone Policy',  cls: 'bg-sky-500/20 text-sky-300 border-sky-400/40' },
    { key: 'distracted_driving_policy', label: 'Signed Distracted Driving Policy', badge: 'Distracted Driving', cls: 'bg-amber-500/20 text-amber-300 border-amber-400/40' },
    { key: 'employment_agreement',      label: 'Employment / Custom Agreement',  badge: 'Agreement',          cls: 'bg-violet-500/20 text-violet-300 border-violet-400/40' },
    { key: 'other_personal',            label: 'Other Personal Document',        badge: 'Personal Doc',       cls: 'bg-indigo-500/20 text-indigo-300 border-indigo-400/40' }
  ];

  const docState = {
    isOpen: false,
    docs: [],
    loading: false,
    errorMsg: '',
    scopeFilter: 'all',          // 'all' | 'company' | 'personal'
    activeCategory: 'All',       // company doc category filter
    selectedEmployeeId: 'ALL',   // admin filter for employee docs
    searchQuery: '',
    editingDocId: null,
    loadSerial: 0,
    viewerRenderSerial: 0,
    activeObjectUrls: []
  };

  // =========================================================================
  // 1. SAFE ACT BRIDGES & HELPERS
  // =========================================================================
  function getSupabase() {
    return typeof supabaseClient !== 'undefined' ? supabaseClient : null;
  }

  function isAppOnline() {
    const actOnline = typeof isOnline !== 'undefined' ? Boolean(isOnline) : true;
    return actOnline && navigator.onLine;
  }

  function getEffectiveRole() {
    if (typeof getActiveUserEffectiveRole === 'function') {
      return String(getActiveUserEffectiveRole() || 'crew').toLowerCase();
    }
    return typeof currentRole !== 'undefined' ? String(currentRole || 'crew').toLowerCase() : 'crew';
  }

  function isAdminUser() {
    return getEffectiveRole() === 'admin';
  }

  function getActiveEmployeeId() {
    return typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId
      ? String(activeCrewEmployeeId)
      : '';
  }

  function getCacheKey() {
    const empId = getActiveEmployeeId();
    return `${CACHE_KEY_PREFIX}${isAdminUser() ? 'admin' : (empId || 'anon')}`;
  }

  function getAllEmployeesSorted() {
    const list =
      typeof state !== 'undefined' && Array.isArray(state.employees)
        ? state.employees
        : [];
    return [...list].sort((a, b) => {
      const aAct = a?.active !== false ? 0 : 1;
      const bAct = b?.active !== false ? 0 : 1;
      if (aAct !== bAct) return aAct - bAct;
      return String(a?.full_name || '').localeCompare(
        String(b?.full_name || ''),
        undefined,
        { sensitivity: 'base' }
      );
    });
  }

  function getEmployeeNameById(empId) {
    if (!empId) return '';
    const list =
      typeof state !== 'undefined' && Array.isArray(state.employees)
        ? state.employees
        : [];
    const emp = list.find((e) => String(e.id) === String(empId));
    return emp?.full_name ? String(emp.full_name) : String(empId);
  }

  function getActiveUserDisplayName() {
    const empId = getActiveEmployeeId();
    if (empId) {
      const name = getEmployeeNameById(empId);
      if (name && name !== empId) return name;
    }
    return isAdminUser() ? 'Administrator' : 'User';
  }

  function getPersonalDocTypeMeta(docTypeKey) {
    return (
      PERSONAL_DOC_TYPES.find((t) => t.key === docTypeKey) ||
      PERSONAL_DOC_TYPES[PERSONAL_DOC_TYPES.length - 1]
    );
  }

  function isPersonalDoc(doc) {
    return Boolean(doc && doc.employee_id && String(doc.employee_id).trim().length > 0);
  }

  function toast(msg, isError = false) {
    if (typeof showSimpleToast === 'function') {
      showSimpleToast(msg, isError);
    } else {
      console.log(`[Documents${isError ? ' Error' : ''}]`, msg);
    }
  }

  function loadJSON(key, fallback) {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJSON(key, val) {
    try {
      window.localStorage.setItem(key, JSON.stringify(val));
    } catch {}
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 KB';
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatDateShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function sanitizeFileName(name) {
    return String(name || 'document')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 120) || 'document';
  }

  function getFileKind(doc) {
    const mime = String(doc.mime_type || '').toLowerCase();
    const fname = String(doc.file_name || '').toLowerCase();
    if (mime === 'application/pdf' || fname.endsWith('.pdf')) {
      return { kind: 'pdf', badge: 'PDF', cls: 'bg-rose-500/20 text-rose-300 border-rose-400/40' };
    }
    if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(fname)) {
      return { kind: 'image', badge: 'IMG', cls: 'bg-sky-500/20 text-sky-300 border-sky-400/40' };
    }
    if (/\.(docx?|rtf)$/i.test(fname)) {
      return { kind: 'other', badge: 'DOC', cls: 'bg-blue-500/20 text-blue-300 border-blue-400/40' };
    }
    if (/\.(xlsx?|csv)$/i.test(fname)) {
      return { kind: 'other', badge: 'XLS', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/40' };
    }
    return { kind: 'other', badge: 'FILE', cls: 'bg-slate-700 text-slate-200 border-slate-500/50' };
  }

  function revokeActiveObjectUrls() {
    docState.activeObjectUrls.forEach((u) => {
      try { URL.revokeObjectURL(u); } catch {}
    });
    docState.activeObjectUrls = [];
  }

  function filterDocsForCurrentUser(rows) {
    const admin = isAdminUser();
    const myEmpId = getActiveEmployeeId();
    return (Array.isArray(rows) ? rows : []).filter((d) => {
      if (!d) return false;
      if (!isPersonalDoc(d)) return true;
      if (admin) return true;
      return Boolean(myEmpId && String(d.employee_id) === myEmpId);
    });
  }

  // =========================================================================
  // 2. SUPABASE DATA & STORAGE OPERATIONS
  // =========================================================================
  async function loadDocuments(force = false) {
    const sb = getSupabase();
    const cacheKey = getCacheKey();
    const reqSerial = ++docState.loadSerial;
    const reqEpoch = Number(window._actAuthEpoch) || 0;

    // Always hydrate cached docs when memory is empty (even when force=true) so offline crews see cached docs immediately
    if (docState.docs.length === 0) {
      const cached = loadJSON(cacheKey, []);
      if (Array.isArray(cached) && cached.length > 0) {
        docState.docs = filterDocsForCurrentUser(cached);
        renderDocumentsBody();
      }
    }

    if (!sb || !isAppOnline()) {
      docState.loading = false;
      renderDocumentsBody();
      return docState.docs;
    }

    docState.loading = true;
    docState.errorMsg = '';
    if (docState.isOpen) renderDocumentsBody();

    try {
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) {
        if (reqSerial === docState.loadSerial && reqEpoch === (Number(window._actAuthEpoch) || 0)) {
          docState.docs = [];
          docState.errorMsg = 'Sign in to view company documents.';
        }
        return docState.docs;
      }

      const { data, error } = await sb.rpc('act_list_company_documents', {
        p_session_token: token
      });
      if (reqSerial !== docState.loadSerial || reqEpoch !== (Number(window._actAuthEpoch) || 0)) {
        return docState.docs;
      }
      if (error) throw error;
      if (!data || data.ok !== true) {
        throw new Error(data?.error || 'Could not load documents.');
      }

      const rows = Array.isArray(data.documents) ? data.documents : [];
      docState.docs = filterDocsForCurrentUser(rows);
      saveJSON(cacheKey, docState.docs);
      warmOfflineDocsCache(docState.docs).catch(() => {});
    } catch (err) {
      if (reqSerial === docState.loadSerial && reqEpoch === (Number(window._actAuthEpoch) || 0)) {
        docState.errorMsg = err.message || 'Could not load documents.';
      }
    } finally {
      if (reqSerial === docState.loadSerial && reqEpoch === (Number(window._actAuthEpoch) || 0)) {
        docState.loading = false;
        if (docState.isOpen) renderDocumentsBody();
      }
    }

    return docState.docs;
  }

  // Offline Document Blob Cache (IndexedDB LRU, ~40 MB cap)
  const DOCS_CACHE_DB = 'ACT_CompanyDocsCache_v1';
  const DOCS_CACHE_STORE = 'blobs';
  const DOCS_CACHE_MAX_BYTES = 40 * 1024 * 1024;
  let _docsCacheDb = null;
  let _docsCacheDbOpening = null;
  let _docsWarmInFlight = false;

  function openDocsCacheDb() {
    if (_docsCacheDb) return Promise.resolve(_docsCacheDb);
    if (_docsCacheDbOpening) return _docsCacheDbOpening;
    _docsCacheDbOpening = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') {
        _docsCacheDbOpening = null;
        return resolve(null);
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        _docsCacheDbOpening = null;
        resolve(null);
      }, 5000);
      try {
        const req = indexedDB.open(DOCS_CACHE_DB, 1);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(DOCS_CACHE_STORE)) {
            db.createObjectStore(DOCS_CACHE_STORE, { keyPath: 'id' });
          }
        };
        req.onblocked = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          _docsCacheDbOpening = null;
          resolve(null);
        };
        req.onsuccess = (e) => {
          const db = e.target.result;
          if (settled) {
            try { db.close(); } catch {}
            return;
          }
          settled = true;
          clearTimeout(timer);
          _docsCacheDb = db;
          _docsCacheDbOpening = null;
          db.onversionchange = () => {
            try { db.close(); } catch {}
            if (_docsCacheDb === db) _docsCacheDb = null;
          };
          db.onclose = () => {
            if (_docsCacheDb === db) _docsCacheDb = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          _docsCacheDbOpening = null;
          resolve(null);
        };
      } catch {
        settled = true;
        clearTimeout(timer);
        _docsCacheDbOpening = null;
        resolve(null);
      }
    });
    return _docsCacheDbOpening;
  }

  async function getCachedDocBlob(doc) {
    if (!doc || (!doc.id && !doc.storage_path)) return null;
    const db = await openDocsCacheDb();
    if (!db) return null;
    const key = String(doc.id || doc.storage_path);
    try {
      const rec = await new Promise((resolve) => {
        const tx = db.transaction(DOCS_CACHE_STORE, 'readonly');
        const req = tx.objectStore(DOCS_CACHE_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      });
      if (!rec || !rec.blob) return null;
      const versionKey = `${doc.storage_path || ''}|${doc.updated_at || ''}`;
      if (rec.versionKey && rec.versionKey !== versionKey && isAppOnline()) {
        return null;
      }
      // Touch lastAccessAt asynchronously for LRU accuracy
      try {
        const tx = db.transaction(DOCS_CACHE_STORE, 'readwrite');
        tx.objectStore(DOCS_CACHE_STORE).put({ ...rec, lastAccessAt: Date.now() });
      } catch {}
      return rec.blob instanceof Blob
        ? rec.blob
        : new Blob([rec.blob], { type: rec.mimeType || doc.mime_type || 'application/octet-stream' });
    } catch {
      return null;
    }
  }

  async function putCachedDocBlob(doc, blob) {
    if (!doc || !blob || !(blob.size > 0) || blob.size > DOCS_CACHE_MAX_BYTES) return false;
    const db = await openDocsCacheDb();
    if (!db) return false;
    const key = String(doc.id || doc.storage_path);
    const versionKey = `${doc.storage_path || ''}|${doc.updated_at || ''}`;
    try {
      // Enforce 40 MB LRU budget before inserting
      const all = await new Promise((resolve) => {
        const tx = db.transaction(DOCS_CACHE_STORE, 'readonly');
        const req = tx.objectStore(DOCS_CACHE_STORE).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
        tx.onabort = () => resolve([]);
      });
      let total = all.reduce((sum, r) => sum + (String(r?.id) === key ? 0 : (Number(r?.size) || 0)), 0) + blob.size;
      if (total > DOCS_CACHE_MAX_BYTES) {
        const victims = all
          .filter((r) => r && String(r.id) !== key)
          .sort((a, b) => (Number(a.lastAccessAt) || 0) - (Number(b.lastAccessAt) || 0));
        for (const v of victims) {
          if (total <= DOCS_CACHE_MAX_BYTES) break;
          await new Promise((resolve) => {
            const tx = db.transaction(DOCS_CACHE_STORE, 'readwrite');
            tx.objectStore(DOCS_CACHE_STORE).delete(String(v.id));
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
          });
          total -= Number(v.size) || 0;
        }
      }
      return await new Promise((resolve) => {
        const tx = db.transaction(DOCS_CACHE_STORE, 'readwrite');
        tx.objectStore(DOCS_CACHE_STORE).put({
          id: key,
          storagePath: String(doc.storage_path || ''),
          versionKey,
          isPersonal: isPersonalDoc(doc),
          employeeId: doc.employee_id ? String(doc.employee_id) : null,
          mimeType: blob.type || doc.mime_type || 'application/octet-stream',
          size: blob.size,
          lastAccessAt: Date.now(),
          blob
        });
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      });
    } catch {
      return false;
    }
  }

  async function purgePersonalDocBlobs() {
    const db = await openDocsCacheDb();
    if (!db) return;
    try {
      const all = await new Promise((resolve) => {
        const tx = db.transaction(DOCS_CACHE_STORE, 'readonly');
        const req = tx.objectStore(DOCS_CACHE_STORE).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
        tx.onabort = () => resolve([]);
      });
      const personalIds = all.filter((r) => r && (r.isPersonal || r.employeeId != null)).map((r) => String(r.id));
      if (!personalIds.length) return;
      await new Promise((resolve) => {
        const tx = db.transaction(DOCS_CACHE_STORE, 'readwrite');
        const store = tx.objectStore(DOCS_CACHE_STORE);
        personalIds.forEach((id) => store.delete(id));
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    } catch {}
  }

  async function warmOfflineDocsCache(docsList) {
    if (_docsWarmInFlight || !isAppOnline() || !Array.isArray(docsList) || !docsList.length) return;
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (conn && (conn.saveData || /^(slow-2g|2g)$/i.test(String(conn.effectiveType || '')))) return;
    const activeEmpId = getActiveEmployeeId();
    const warmEpoch = Number(window._actAuthEpoch) || 0;
    _docsWarmInFlight = true;
    try {
      // Prioritize active user's own Credit Card Policy + compact general company manuals/policies (<= 5 MB each)
      const prioritized = [
        ...docsList.filter((d) => d && isPersonalDoc(d) && activeEmpId && String(d.employee_id) === String(activeEmpId) && (Number(d.file_size) || 0) <= 6 * 1024 * 1024),
        ...docsList.filter((d) => d && !isPersonalDoc(d) && (Number(d.file_size) || 0) <= 5 * 1024 * 1024)
      ].slice(0, 12);
      for (const d of prioritized) {
        if (!isAppOnline() || (Number(window._actAuthEpoch) || 0) !== warmEpoch) break;
        const hit = await getCachedDocBlob(d);
        if (hit) continue;
        try {
          await downloadBlobForDoc(d.storage_path, d);
        } catch {}
      }
    } finally {
      _docsWarmInFlight = false;
    }
  }

  async function createSignedUrlForDoc(storagePath, options = undefined) {
    const sb = getSupabase();
    if (!sb) throw new Error('Supabase client not configured.');
    const { data, error } = await sb.storage
      .from(STORAGE_BUCKET)
      .createSignedUrl(storagePath, 3600, options);
    if (error || !data?.signedUrl) {
      throw new Error(error?.message || 'Could not generate file link.');
    }
    return data.signedUrl;
  }

  async function downloadBlobForDoc(storagePath, docMeta = null) {
    const meta = docMeta || (docState.docs || []).find((d) => d && d.storage_path === storagePath) || null;
    if (meta) {
      const cached = await getCachedDocBlob(meta);
      if (cached) return cached;
    }
    if (!isAppOnline()) {
      throw new Error('This document is not cached offline yet. Open Company Docs once while online to cache it.');
    }
    const sb = getSupabase();
    if (!sb) throw new Error('Supabase client not configured.');
    const { data, error } = await sb.storage.from(STORAGE_BUCKET).download(storagePath);
    if (error || !data) {
      throw new Error(error?.message || 'Could not download document.');
    }
    if (meta) {
      putCachedDocBlob(meta, data).catch(() => {});
    }
    return data;
  }

  async function saveDocumentFromForm({ id, scope, employeeId, docType, title, category, description, file }) {
    if (!isAdminUser()) throw new Error('Only Administrators can upload or edit documents.');
    const sb = getSupabase();
    if (!sb || !isAppOnline()) throw new Error('Must be online to upload documents.');

    const isPersonal = scope === 'personal';
    const cleanEmpId = isPersonal ? String(employeeId || '').trim() : null;
    if (isPersonal && !cleanEmpId) {
      throw new Error('Select an employee for this personal document.');
    }

    const existing = id ? docState.docs.find((d) => d.id === id) : null;
    if (!existing && !file) {
      throw new Error('Choose a file to upload.');
    }
    if (file && file.size > MAX_FILE_BYTES) {
      throw new Error(`File is too large (${formatBytes(file.size)}). Maximum size is 25 MB.`);
    }

    const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
    if (!token) {
      throw new Error('Your session has expired. Please sign in again before uploading.');
    }

    let storagePath = existing?.storage_path || '';
    let fileName = existing?.file_name || '';
    let mimeType = existing?.mime_type || 'application/octet-stream';
    let fileSize = existing?.file_size || 0;
    let newlyUploadedPath = '';
    const oldStoragePathToReplace = existing && file ? existing.storage_path : '';

    if (file) {
      const cleanName = sanitizeFileName(file.name);
      const prefix = isPersonal ? `emp_${sanitizeFileName(cleanEmpId)}_${Date.now()}` : `${Date.now()}`;
      const uniquePath = `${prefix}_${Math.random().toString(36).slice(2, 7)}_${cleanName}`;
      const inferredMime =
        file.type ||
        (file.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream');
      const { error: uploadErr } = await sb.storage
        .from(STORAGE_BUCKET)
        .upload(uniquePath, file, {
          contentType: inferredMime,
          upsert: false
        });
      if (uploadErr) {
        throw new Error(`Upload failed: ${uploadErr.message}`);
      }
      newlyUploadedPath = uniquePath;
      storagePath = uniquePath;
      fileName = file.name;
      mimeType = inferredMime;
      fileSize = file.size || 0;
    }

    const nowIso = new Date().toISOString();
    const cleanDocType = isPersonal
      ? (PERSONAL_DOC_TYPES.some((t) => t.key === docType) ? docType : 'other_personal')
      : null;

    const record = {
      id: existing?.id || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: title.trim(),
      category: isPersonal ? 'Forms' : (CATEGORIES.includes(category) ? category : 'Other'),
      employee_id: cleanEmpId,
      doc_type: cleanDocType,
      description: description.trim(),
      file_name: fileName,
      storage_path: storagePath,
      mime_type: mimeType,
      file_size: fileSize,
      uploaded_by: existing?.uploaded_by || getActiveUserDisplayName(),
      created_at: existing?.created_at || nowIso,
      updated_at: nowIso
    };

    const { data: rpcData, error: dbErr } = await sb.rpc('act_upsert_company_document', {
      p_session_token: token,
      p_payload: record
    });
    if (dbErr || !rpcData || rpcData.ok !== true) {
      if (newlyUploadedPath) {
        sb.storage.from(STORAGE_BUCKET).remove([newlyUploadedPath]).then(({ error: rmErr }) => {
          if (rmErr) console.warn('[Docs] Orphan storage cleanup warning:', rmErr.message);
        }).catch(() => {});
      }
      throw new Error(`Database save failed: ${dbErr?.message || rpcData?.error || 'Permission denied.'}`);
    }

    if (oldStoragePathToReplace && oldStoragePathToReplace !== storagePath) {
      sb.storage.from(STORAGE_BUCKET).remove([oldStoragePathToReplace]).then(({ error: rmErr }) => {
        if (rmErr) console.warn('[Docs] Replaced file cleanup warning:', rmErr.message);
      }).catch(() => {});
    }

    return rpcData.document || record;
  }

  async function deleteDocumentById(docId) {
    if (!isAdminUser()) {
      toast('Only Administrators can delete documents.', true);
      return;
    }
    const sb = getSupabase();
    if (!sb || !isAppOnline()) {
      toast('Must be online to delete documents.', true);
      return;
    }

    const target = docState.docs.find((d) => d.id === docId);
    if (!target) return;

    const ownerNote = isPersonalDoc(target)
      ? ` for ${getEmployeeNameById(target.employee_id)}`
      : ' for all employees';

    if (!confirm(`Delete "${target.title}"${ownerNote}? This cannot be undone.`)) {
      return;
    }

    try {
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) throw new Error('Session expired — sign in again to delete documents.');

      const { data: rpcData, error: dbErr } = await sb.rpc('act_delete_company_document', {
        p_session_token: token,
        p_doc_id: docId
      });
      if (dbErr) throw dbErr;
      if (!rpcData || rpcData.ok !== true) {
        throw new Error(rpcData?.error || 'Delete denied.');
      }

      const pathToRemove = rpcData.storage_path || target.storage_path;
      let storageCleanupWarn = '';
      if (pathToRemove) {
        try {
          const { error: rmErr } = await sb.storage.from(STORAGE_BUCKET).remove([pathToRemove]);
          if (rmErr) {
            storageCleanupWarn = rmErr.message || 'storage cleanup pending';
            console.warn('[Docs] Storage remove warning:', storageCleanupWarn);
          }
        } catch (rmEx) {
          storageCleanupWarn = rmEx?.message || 'storage cleanup pending';
          console.warn('[Docs] Storage remove warning:', storageCleanupWarn);
        }
      }

      docState.docs = docState.docs.filter((d) => d.id !== docId);
      saveJSON(getCacheKey(), docState.docs);
      renderDocumentsBody();
      toast(
        storageCleanupWarn
          ? `Deleted "${target.title}" (note: file cleanup warning — ${storageCleanupWarn}).`
          : `Deleted "${target.title}".`,
        false
      );
    } catch (err) {
      toast(`Delete failed: ${err.message}`, true);
    }
  }

  // =========================================================================
  // 3. PERSONAL CREDIT CARD POLICY LOOKUP (USED BY 24-HOUR POST-EXPORT ALERT)
  // =========================================================================
  function pickNewestDoc(list) {
    if (!list.length) return null;
    return [...list].sort((a, b) =>
      String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || ''))
    )[0];
  }

  async function findEmployeeCreditCardPolicy(targetEmpId = getActiveEmployeeId()) {
    const empId = String(targetEmpId || '').trim();
    if (!empId) return null;

    let docs = docState.docs;
    if (!Array.isArray(docs) || docs.length === 0) {
      docs = await loadDocuments(true);
    }

    const myPersonal = docs.filter((d) => isPersonalDoc(d) && String(d.employee_id) === empId);

    // 1. Exact doc_type match on employee's personal signed policy
    const exactMatch = pickNewestDoc(myPersonal.filter((d) => d.doc_type === 'credit_card_policy'));
    if (exactMatch) return { doc: exactMatch, isPersonal: true };

    // 2. Title/filename match on employee's personal documents
    const fuzzyPersonal = pickNewestDoc(
      myPersonal.filter((d) => /credit\s*card|cc\s*policy|card\s*agreement/i.test(`${d.title || ''} ${d.file_name || ''}`))
    );
    if (fuzzyPersonal) return { doc: fuzzyPersonal, isPersonal: true };

    // 3. Fallback to general company Credit Card Policy if personal signed copy isn't uploaded yet
    const generalPolicy = pickNewestDoc(
      docs.filter((d) => !isPersonalDoc(d) && /credit\s*card|card\s*policy|card\s*agreement/i.test(`${d.title || ''} ${d.file_name || ''}`))
    );
    if (generalPolicy) return { doc: generalPolicy, isPersonal: false };

    return null;
  }

  async function openEmployeeCreditCardPolicy(targetEmpId = getActiveEmployeeId()) {
    const match = await findEmployeeCreditCardPolicy(targetEmpId);
    if (!match || !match.doc) {
      toast(
        isAppOnline()
          ? 'Your signed Credit Card Policy is not on file yet. Check Company Docs or contact the office.'
          : 'Your Credit Card Policy is not cached offline yet. Open Company Docs once while online.',
        true
      );
      return false;
    }

    await openDocumentViewer(match.doc);
    return true;
  }

  // =========================================================================
  // 4. DOM INJECTION (SIDE MENU + MAIN VIEW + VIEWER & UPLOAD MODALS)
  // =========================================================================
  function injectStyles() {
    if (document.getElementById('actDocsStyles')) return;
    const style = document.createElement('style');
    style.id = 'actDocsStyles';
    style.textContent = `
      .act-docs-no-scrollbar::-webkit-scrollbar { display: none; }
      .act-docs-no-scrollbar { -ms-overflow-style: none; scrollbar-width: none; }
      #viewCompanyDocuments {
        padding-bottom: env(safe-area-inset-bottom, 0px);
      }
    `;
    document.head.appendChild(style);
  }

  function ensureMenuButton() {
    let btn = document.getElementById('menuFeatDocuments');
    if (!btn) {
      const anchor =
        document.getElementById('menuFeatCalendar') ||
        document.getElementById('menuFeatBlueprints');
      if (!anchor || !anchor.parentNode) return null;

      btn = document.createElement('button');
      btn.id = 'menuFeatDocuments';
      btn.type = 'button';
      btn.className = anchor.className.replace(/\bhidden\b/g, '').trim();
      btn.innerHTML = `
        <span class="flex items-center gap-2.5 min-w-0">
          <span class="text-base leading-none">📄</span>
          <span class="truncate">Company Docs</span>
        </span>
        <span class="text-[10px] font-mono text-slate-400">PDF</span>
      `;
      btn.addEventListener('click', () => {
        if (typeof window.selectMenuFeature === 'function') {
          window.selectMenuFeature('documents');
        } else {
          openDocumentsView();
        }
      });

      anchor.parentNode.insertBefore(btn, anchor.nextSibling);
    }

    btn.classList.remove('hidden');
    return btn;
  }

  function positionDocumentsSection() {
    const view = document.getElementById('viewCompanyDocuments');
    const actHeader = document.querySelector('body > header');
    if (!view) return;
    const topPx = actHeader ? Math.round(actHeader.getBoundingClientRect().height) : 53;
    view.style.top = `${topPx}px`;
  }

  function ensureDocumentsView() {
    injectStyles();
    let view = document.getElementById('viewCompanyDocuments');
    if (view) return view;

    view = document.createElement('section');
    view.id = 'viewCompanyDocuments';
    view.className =
      'hidden fixed inset-x-0 bottom-0 z-30 bg-slate-950 text-slate-100 flex flex-col overflow-hidden';
    view.innerHTML = `
      <div id="actDocsToolbar" class="shrink-0 bg-slate-900/95 border-b border-slate-800 px-3 py-2 space-y-2"></div>
      <div id="actDocsBody" class="flex-1 min-h-0 overflow-y-auto p-2.5 sm:p-4"></div>
    `;
    document.body.appendChild(view);

    window.addEventListener('resize', () => {
      if (docState.isOpen) positionDocumentsSection();
    });

    return view;
  }

  function ensureViewerModal() {
    if (document.getElementById('actDocsViewerModal')) return;
    const modal = document.createElement('div');
    modal.id = 'actDocsViewerModal';
    // z-[99] ensures viewing a signed policy directly from an alert modal always sits cleanly on top
    modal.className =
      'hidden fixed inset-0 z-[99] bg-slate-950/95 flex flex-col overflow-hidden text-slate-100';
    modal.innerHTML = `
      <div class="shrink-0 bg-slate-900 border-b border-slate-800 px-3 py-2 flex items-center justify-between gap-2">
        <div class="min-w-0 flex-1">
          <div id="actDocsViewerTitle" class="text-sm font-extrabold text-white truncate"></div>
          <div id="actDocsViewerSub" class="text-[11px] text-slate-400 truncate"></div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button id="actDocsViewerDownloadBtn" type="button"
            class="h-8 px-2.5 sm:px-3 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-extrabold flex items-center gap-1">
            <span>↓</span><span class="hidden sm:inline">Download</span>
          </button>
          <button id="actDocsViewerCloseBtn" type="button"
            class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-lg leading-none text-slate-200 flex items-center justify-center">&times;</button>
        </div>
      </div>
      <div id="actDocsViewerZoomBar" class="hidden shrink-0 bg-slate-900/95 border-b border-slate-800 px-3 py-1.5 flex items-center justify-between gap-2">
        <span class="text-[11px] text-slate-400 truncate">Double-tap page or use + / − for sharp zoom</span>
        <div class="flex items-center gap-1 shrink-0">
          <button id="actDocsZoomOutBtn" type="button" title="Zoom Out (-)"
            class="w-8 h-7 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white font-extrabold text-sm leading-none flex items-center justify-center">−</button>
          <button id="actDocsZoomResetBtn" type="button" title="Reset to Fit (0)"
            class="min-w-[3.4rem] h-7 px-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-sky-300 font-mono font-bold text-xs flex items-center justify-center">100%</button>
          <button id="actDocsZoomInBtn" type="button" title="Zoom In (+)"
            class="w-8 h-7 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white font-extrabold text-sm leading-none flex items-center justify-center">+</button>
          <button id="actDocsZoomFitBtn" type="button" title="Fit to Screen"
            class="h-7 px-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold text-[11px] flex items-center justify-center">Fit</button>
        </div>
      </div>
      <div id="actDocsViewerBody" class="flex-1 min-h-0 overflow-auto p-3 sm:p-5"></div>
    `;
    document.body.appendChild(modal);

    document.getElementById('actDocsViewerCloseBtn').onclick = closeViewerModal;
    document.addEventListener('keydown', (e) => {
      if (modal.classList.contains('hidden')) return;
      if (e.key === 'Escape') {
        closeViewerModal();
      } else if (e.key === '+' || e.key === '=') {
        if (typeof activeViewerZoomHandlers.zoomIn === 'function') {
          e.preventDefault();
          activeViewerZoomHandlers.zoomIn();
        }
      } else if (e.key === '-' || e.key === '_') {
        if (typeof activeViewerZoomHandlers.zoomOut === 'function') {
          e.preventDefault();
          activeViewerZoomHandlers.zoomOut();
        }
      } else if (e.key === '0') {
        if (typeof activeViewerZoomHandlers.reset === 'function') {
          e.preventDefault();
          activeViewerZoomHandlers.reset();
        }
      }
    });
  }

  function ensureUploadModal() {
    if (document.getElementById('actDocsUploadModal')) return;
    const modal = document.createElement('div');
    modal.id = 'actDocsUploadModal';
    modal.className =
      'hidden fixed inset-0 z-[94] bg-slate-950/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4';
    modal.innerHTML = `
      <div class="w-full max-w-md rounded-t-2xl sm:rounded-xl bg-slate-900 border border-slate-700 shadow-2xl overflow-hidden text-slate-100">
        <div class="flex items-center justify-between px-4 py-3 border-b border-slate-800">
          <div>
            <h3 id="actDocsUploadHeading" class="text-base font-extrabold text-white">Upload Document</h3>
            <p id="actDocsUploadSub" class="text-[11px] text-slate-400">Company-wide or private per-employee agreement</p>
          </div>
          <button id="actDocsUploadCloseBtn" type="button"
            class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-lg leading-none text-slate-300">&times;</button>
        </div>
        <form id="actDocsUploadForm" class="p-4 space-y-3 max-h-[82vh] overflow-y-auto"></form>
      </div>
    `;
    document.body.appendChild(modal);

    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.add('hidden');
    });
    document.getElementById('actDocsUploadCloseBtn').onclick = () => modal.classList.add('hidden');
  }

  // =========================================================================
  // 5. RENDER COMPACT TOOLBAR & SPLIT COMPANY / EMPLOYEE DOCUMENT SECTIONS
  // =========================================================================
  function renderToolbar() {
    const bar = document.getElementById('actDocsToolbar');
    if (!bar) return;

    const admin = isAdminUser();
    const companyDocs = docState.docs.filter((d) => !isPersonalDoc(d));
    const personalDocs = docState.docs.filter((d) => isPersonalDoc(d));

    const usedCategories = new Set(companyDocs.map((d) => d.category || 'Other'));
    if (docState.activeCategory !== 'All' && !usedCategories.has(docState.activeCategory)) {
      docState.activeCategory = 'All';
    }

    const showScopeTabs = admin || personalDocs.length > 0;
    const scopeTabsHtml = showScopeTabs
      ? `
        <div class="flex items-center gap-1.5 flex-wrap max-w-4xl mx-auto w-full">
          <button type="button" data-doc-scope="all"
            class="h-7 px-2.5 rounded-md border text-[11px] font-bold transition ${
              docState.scopeFilter === 'all'
                ? 'bg-sky-500 text-slate-950 border-sky-400'
                : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-600'
            }">
            All (${docState.docs.length})
          </button>
          <button type="button" data-doc-scope="personal"
            class="h-7 px-2.5 rounded-md border text-[11px] font-bold transition ${
              docState.scopeFilter === 'personal'
                ? 'bg-emerald-500 text-slate-950 border-emerald-400'
                : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-600'
            }">
            ${admin ? `Employee Docs (${personalDocs.length})` : `My Personal Docs (${personalDocs.length})`}
          </button>
          <button type="button" data-doc-scope="company"
            class="h-7 px-2.5 rounded-md border text-[11px] font-bold transition ${
              docState.scopeFilter === 'company'
                ? 'bg-indigo-500 text-white border-indigo-400'
                : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-600'
            }">
            Company Docs (${companyDocs.length})
          </button>
        </div>
      `
      : '';

    const showEmployeeFilter = admin && docState.scopeFilter !== 'company';
    const empWithDocsCounts = new Map();
    personalDocs.forEach((d) => {
      const eid = String(d.employee_id);
      empWithDocsCounts.set(eid, (empWithDocsCounts.get(eid) || 0) + 1);
    });

    const empFilterOptions = showEmployeeFilter
      ? `<option value="ALL" ${docState.selectedEmployeeId === 'ALL' ? 'selected' : ''}>All Employees (${personalDocs.length} doc${personalDocs.length === 1 ? '' : 's'})</option>` +
        getAllEmployeesSorted()
          .map((e) => {
            const cnt = empWithDocsCounts.get(String(e.id)) || 0;
            return `<option value="${esc(e.id)}" ${String(docState.selectedEmployeeId) === String(e.id) ? 'selected' : ''}>${esc(e.full_name)}${cnt > 0 ? ` (${cnt})` : ''}${e.active === false ? ' [Inactive]' : ''}</option>`;
          })
          .join('')
      : '';

    const showCategoryRow = docState.scopeFilter !== 'personal' && usedCategories.size > 1;
    const pillCategories = ['All', ...CATEGORIES.filter((c) => usedCategories.has(c))];

    const pillsHtml = pillCategories
      .map((cat) => {
        const active = docState.activeCategory === cat;
        return `
          <button type="button" data-doc-cat="${esc(cat)}"
            class="h-7 px-2.5 rounded-md border text-[11px] font-bold shrink-0 transition ${
              active
                ? 'bg-sky-500 text-slate-950 border-sky-400'
                : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-600'
            }">
            ${esc(cat)}
          </button>
        `;
      })
      .join('');

    bar.innerHTML = `
      <div class="flex items-center gap-1.5 max-w-4xl mx-auto w-full">
        <div class="relative flex-1 min-w-0">
          <input id="actDocsSearchInput" type="search" placeholder="Search documents${admin ? ' or employee' : ''}…"
            value="${esc(docState.searchQuery)}"
            class="w-full h-9 pl-3 pr-2.5 rounded-lg bg-slate-950 border border-slate-700/80 text-xs sm:text-sm text-white placeholder-slate-500 focus:outline-none focus:border-sky-500" />
        </div>
        <button id="actDocsRefreshBtn" type="button" title="Refresh list" ${docState.loading ? 'disabled' : ''}
          class="w-9 h-9 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 border border-slate-700/80 text-xs font-bold text-slate-200 flex items-center justify-center shrink-0">
          ${docState.loading ? '…' : '↻'}
        </button>
        ${
          admin
            ? `<button id="actDocsOpenUploadBtn" type="button"
                class="h-9 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold flex items-center gap-1 shrink-0">
                <span>+</span><span>Upload</span>
              </button>`
            : ''
        }
      </div>

      ${scopeTabsHtml}

      ${
        showEmployeeFilter
          ? `<div class="max-w-4xl mx-auto w-full">
              <select id="actDocsEmpFilterSelect"
                class="w-full h-8 px-2.5 rounded-lg bg-slate-950 border border-slate-700/80 text-xs font-semibold text-white focus:outline-none focus:border-emerald-500">
                ${empFilterOptions}
              </select>
            </div>`
          : ''
      }

      ${
        showCategoryRow
          ? `<div class="act-docs-no-scrollbar flex items-center gap-1.5 overflow-x-auto max-w-4xl mx-auto w-full">${pillsHtml}</div>`
          : ''
      }
    `;

    const searchInput = document.getElementById('actDocsSearchInput');
    let docsSearchTimer = null;
    searchInput.oninput = (e) => {
      docState.searchQuery = e.target.value || '';
      clearTimeout(docsSearchTimer);
      docsSearchTimer = setTimeout(renderDocumentsListOnly, 200);
    };

    document.getElementById('actDocsRefreshBtn').onclick = () => loadDocuments(true);

    const upBtn = document.getElementById('actDocsOpenUploadBtn');
    if (upBtn) {
      upBtn.onclick = () => {
        const defaultScope = docState.scopeFilter === 'personal' ? 'personal' : 'company';
        const defaultEmpId = docState.selectedEmployeeId !== 'ALL' ? docState.selectedEmployeeId : '';
        openUploadModal(null, { defaultScope, defaultEmpId });
      };
    }

    bar.querySelectorAll('[data-doc-scope]').forEach((btn) => {
      btn.onclick = () => {
        docState.scopeFilter = btn.getAttribute('data-doc-scope');
        renderDocumentsBody();
      };
    });

    const empSel = document.getElementById('actDocsEmpFilterSelect');
    if (empSel) {
      empSel.onchange = (e) => {
        docState.selectedEmployeeId = e.target.value || 'ALL';
        renderDocumentsListOnly();
      };
    }

    bar.querySelectorAll('[data-doc-cat]').forEach((btn) => {
      btn.onclick = () => {
        docState.activeCategory = btn.getAttribute('data-doc-cat');
        renderDocumentsBody();
      };
    });
  }

  function renderDocumentsBody() {
    const activeEl = document.activeElement;
    if (activeEl && activeEl.id === 'actDocsSearchInput') {
      const refBtn = document.getElementById('actDocsRefreshBtn');
      if (refBtn) {
        refBtn.disabled = Boolean(docState.loading);
        refBtn.textContent = docState.loading ? '…' : '↻';
      }
      renderDocumentsListOnly();
      return;
    }
    renderToolbar();
    renderDocumentsListOnly();
  }

  function buildDocRowHtml(doc, options = {}) {
    const admin = isAdminUser();
    const fk = getFileKind(doc);
    const personal = isPersonalDoc(doc);
    const typeMeta = personal ? getPersonalDocTypeMeta(doc.doc_type) : null;
    const cat = doc.category || 'Other';
    const catCls = CATEGORY_BADGES[cat] || CATEGORY_BADGES.Other;
    const empName = personal
      ? (options.empNameMap?.get(String(doc.employee_id)) || getEmployeeNameById(doc.employee_id))
      : '';

    return `
      <div class="flex items-center gap-2 px-3 py-2.5 border-b border-slate-800 last:border-b-0 hover:bg-slate-800/60 transition">
        <button type="button" data-view-doc="${esc(doc.id)}"
          class="flex items-center gap-2.5 min-w-0 flex-1 text-left">
          <div class="w-9 h-9 rounded-lg border ${fk.cls} flex items-center justify-center text-[10px] font-extrabold shrink-0">
            ${fk.badge}
          </div>
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-1.5 min-w-0">
              <span class="text-sm font-bold text-white truncate">${esc(doc.title)}</span>
              ${
                personal
                  ? `<span class="px-1.5 py-0.5 rounded border text-[9px] font-bold shrink-0 ${typeMeta.cls}">${esc(typeMeta.badge)}</span>`
                  : (options.showRowCategoryPill
                      ? `<span class="px-1.5 py-0.5 rounded border text-[9px] font-bold shrink-0 ${catCls}">${esc(cat)}</span>`
                      : '')
              }
              ${
                personal && admin
                  ? `<span class="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-emerald-300 text-[9px] font-bold shrink-0">${esc(empName)}</span>`
                  : ''
              }
            </div>
            <div class="text-[11px] text-slate-400 truncate mt-0.5">
              ${
                doc.description
                  ? `${esc(doc.description)} • `
                  : ''
              }<span class="font-mono text-slate-500">${esc(formatBytes(doc.file_size))}${doc.updated_at ? ` • ${esc(formatDateShort(doc.updated_at))}` : ''}</span>
            </div>
          </div>
        </button>

        ${
          admin
            ? `
              <div class="flex items-center gap-1 shrink-0">
                <button type="button" data-edit-doc="${esc(doc.id)}" title="Edit document"
                  class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-bold flex items-center justify-center">
                  ✎
                </button>
                <button type="button" data-delete-doc="${esc(doc.id)}" title="Delete document"
                  class="w-8 h-8 rounded-lg bg-rose-500/15 hover:bg-rose-500/30 border border-rose-500/30 text-rose-300 text-xs font-bold flex items-center justify-center">
                  ✕
                </button>
              </div>
            `
            : `<span class="text-slate-500 text-sm font-bold px-1 shrink-0 pointer-events-none">›</span>`
        }
      </div>
    `;
  }

  function renderDocumentsListOnly() {
    const body = document.getElementById('actDocsBody');
    if (!body) return;

    const admin = isAdminUser();
    const notes = [];
    if (!isAppOnline()) {
      notes.push('Offline mode — showing cached list. Connect to open or download files.');
    }
    if (docState.errorMsg) notes.push(docState.errorMsg);

    const bannerHtml = notes.length
      ? `
        <div class="max-w-4xl mx-auto mb-2.5 rounded-lg bg-amber-500/15 border border-amber-400/40 px-3 py-2 text-xs text-amber-200 space-y-1">
          ${notes.map((n) => `<div>${esc(n)}</div>`).join('')}
        </div>
      `
      : '';

    if (docState.loading && docState.docs.length === 0) {
      body.innerHTML = `${bannerHtml}<div class="py-16 text-center text-sm text-slate-400">Loading documents…</div>`;
      return;
    }

    const empNameMap = new Map();
    const emps = typeof state !== 'undefined' && Array.isArray(state.employees) ? state.employees : [];
    for (let i = 0; i < emps.length; i++) {
      if (emps[i]?.id) empNameMap.set(String(emps[i].id), emps[i].full_name || String(emps[i].id));
    }
    const fastEmpName = (empId) => empNameMap.get(String(empId)) || getEmployeeNameById(empId);

    const q = docState.searchQuery.trim().toLowerCase();
    const matchesSearch = (d) => {
      if (!q) return true;
      const empName = isPersonalDoc(d) ? fastEmpName(d.employee_id) : '';
      const typeLabel = isPersonalDoc(d) ? getPersonalDocTypeMeta(d.doc_type).label : '';
      return (
        String(d.title || '').toLowerCase().includes(q) ||
        String(d.category || '').toLowerCase().includes(q) ||
        String(d.description || '').toLowerCase().includes(q) ||
        String(d.file_name || '').toLowerCase().includes(q) ||
        empName.toLowerCase().includes(q) ||
        typeLabel.toLowerCase().includes(q)
      );
    };

    const allCompanyDocs = docState.docs.filter((d) => !isPersonalDoc(d));
    const allPersonalDocs = docState.docs.filter((d) => isPersonalDoc(d));

    const filteredPersonal =
      docState.scopeFilter === 'company'
        ? []
        : allPersonalDocs
            .filter((d) => {
              if (admin && docState.selectedEmployeeId !== 'ALL' && String(d.employee_id) !== String(docState.selectedEmployeeId)) {
                return false;
              }
              return matchesSearch(d);
            })
            .sort((a, b) => {
              const nameCmp = fastEmpName(a.employee_id).localeCompare(fastEmpName(b.employee_id));
              if (nameCmp !== 0) return nameCmp;
              return String(a.title || '').localeCompare(String(b.title || ''));
            });

    const filteredCompany =
      docState.scopeFilter === 'personal'
        ? []
        : allCompanyDocs.filter((d) => {
            const catMatch = docState.activeCategory === 'All' || (d.category || 'Other') === docState.activeCategory;
            if (!catMatch) return false;
            return matchesSearch(d);
          });

    const totalShown = filteredPersonal.length + filteredCompany.length;

    if (totalShown === 0) {
      const hasAny = docState.docs.length > 0;
      const isPersonalTab = docState.scopeFilter === 'personal';
      body.innerHTML = `
        ${bannerHtml}
        <div class="max-w-md mx-auto mt-10 rounded-xl bg-slate-900 border border-slate-800 p-6 text-center space-y-3">
          <div class="text-3xl">📄</div>
          <h3 class="text-base font-extrabold text-white">
            ${hasAny ? 'No Matching Documents' : 'No Documents Yet'}
          </h3>
          <p class="text-xs text-slate-400">
            ${
              isPersonalTab && admin
                ? 'Upload signed Credit Card Policies, Cell Phone Policies, Distracted Driving Policies, or other employee agreements here.'
                : hasAny
                ? 'Try clearing your search or switching filter tabs.'
                : admin
                ? 'Upload your Employee Handbook, policies, or per-employee signed agreements.'
                : 'Company handbooks, policies, and your personal signed agreements will appear here once uploaded.'
            }
          </p>
          ${
            admin
              ? `<button id="actDocsEmptyUploadBtn" type="button"
                  class="px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs">
                  + Upload ${isPersonalTab ? 'Employee Document' : 'Document'}
                </button>`
              : ''
          }
        </div>
      `;
      const emptyBtn = document.getElementById('actDocsEmptyUploadBtn');
      if (emptyBtn) {
        emptyBtn.onclick = () =>
          openUploadModal(null, {
            defaultScope: isPersonalTab ? 'personal' : 'company',
            defaultEmpId: docState.selectedEmployeeId !== 'ALL' ? docState.selectedEmployeeId : ''
          });
      }
      return;
    }

    const usedCategories = new Set(allCompanyDocs.map((d) => d.category || 'Other'));
    const showRowCategoryPill = docState.activeCategory === 'All' && usedCategories.size > 1;
    const sections = [];

    if (filteredPersonal.length > 0) {
      const personalHeading = admin
        ? (docState.selectedEmployeeId !== 'ALL'
            ? `Employee Documents — ${getEmployeeNameById(docState.selectedEmployeeId)}`
            : 'Employee Personal Documents')
        : 'My Personal Signed Documents';

      sections.push(`
        <div class="max-w-4xl mx-auto space-y-1.5">
          <div class="flex items-center justify-between px-1">
            <span class="text-[11px] font-extrabold uppercase tracking-wider text-emerald-400">
              ${esc(personalHeading)} (${filteredPersonal.length})
            </span>
            ${
              admin
                ? `<button type="button" id="actDocsQuickAddPersonalBtn"
                    class="text-[11px] font-bold text-emerald-400 hover:underline">
                    + Add Employee Doc
                  </button>`
                : `<span class="text-[10px] text-slate-500 font-semibold">Private to you</span>`
            }
          </div>
          <div class="rounded-xl bg-slate-900 border border-emerald-500/30 overflow-hidden">
            ${filteredPersonal.map((doc) => buildDocRowHtml(doc)).join('')}
          </div>
        </div>
      `);
    }

    if (filteredCompany.length > 0) {
      sections.push(`
        <div class="max-w-4xl mx-auto space-y-1.5">
          <div class="flex items-center justify-between px-1">
            <span class="text-[11px] font-extrabold uppercase tracking-wider text-slate-400">
              Company-Wide Documents (${filteredCompany.length})
            </span>
          </div>
          <div class="rounded-xl bg-slate-900 border border-slate-800 overflow-hidden">
            ${filteredCompany.map((doc) => buildDocRowHtml(doc, { showRowCategoryPill })).join('')}
          </div>
        </div>
      `);
    }

    body.innerHTML = `${bannerHtml}<div class="space-y-4">${sections.join('')}</div>`;

    const quickAddPersonal = document.getElementById('actDocsQuickAddPersonalBtn');
    if (quickAddPersonal) {
      quickAddPersonal.onclick = () =>
        openUploadModal(null, {
          defaultScope: 'personal',
          defaultEmpId: docState.selectedEmployeeId !== 'ALL' ? docState.selectedEmployeeId : ''
        });
    }

    body.querySelectorAll('[data-view-doc]').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.getAttribute('data-view-doc');
        const doc = docState.docs.find((d) => d.id === id);
        if (doc) openDocumentViewer(doc);
      };
    });

    body.querySelectorAll('[data-edit-doc]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-edit-doc');
        const doc = docState.docs.find((d) => d.id === id);
        if (doc) openUploadModal(doc);
      };
    });

    body.querySelectorAll('[data-delete-doc]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-delete-doc');
        deleteDocumentById(id);
      };
    });
  }

  // =========================================================================
  // 6. BUILT-IN DOCUMENT VIEWER MODAL (PDF.JS + IMAGE + DOWNLOAD)
  // =========================================================================
  let activePdfDoc = null;
  let activePdfObserver = null;
  const activePdfRenderTasks = new Set();
  let activeViewerCleanupFns = [];
  let activeViewerZoomHandlers = { zoomIn: null, zoomOut: null, reset: null };

  const PDF_ZOOM_STEPS = [0.75, 1, 1.25, 1.5, 2, 2.5, 3];

  function computeCrispPdfRenderScale({
    unscaledW,
    unscaledH,
    availCssWidth,
    zoomFactor = 1,
    devicePixelRatio = 1,
    isSmallMobile = false
  }) {
    const safeW = Math.max(1, Number(unscaledW) || 612);
    const safeH = Math.max(1, Number(unscaledH) || 792);
    const safeAvailW = Math.max(240, Number(availCssWidth) || 360);
    const clampedZoom = Math.max(0.75, Math.min(3.0, Number(zoomFactor) || 1));

    const fitScale = Math.max(0.4, safeAvailW / safeW);
    const cssScale = fitScale * clampedZoom;
    const cssW = Math.max(1, Math.floor(safeW * cssScale));
    const cssH = Math.max(1, Math.floor(safeH * cssScale));

    // Oversample backing canvas so small print is razor-sharp even at Fit-Width and stays sharp on pinch/button zoom
    const effectiveDpr = Math.max(isSmallMobile ? 2.5 : 2, Math.min(Number(devicePixelRatio) || 1, 3));
    const minCrispWidth = isSmallMobile ? 1200 : 1600;
    const desiredRenderWidth = Math.max(cssW * effectiveDpr, minCrispWidth);
    const rawRenderScale = desiredRenderWidth / safeW;

    // Hard OOM & iOS Safari 16.7 MP single-canvas safety clamps
    const maxCanvasPixels = isSmallMobile ? 6500000 : 14000000;
    const maxCanvasDim = isSmallMobile ? 3072 : 4096;
    const areaScaleCap = Math.sqrt(maxCanvasPixels / (safeW * safeH));
    const dimScaleCap = maxCanvasDim / Math.max(safeW, safeH);
    const renderScale = Math.max(0.5, Math.min(rawRenderScale, areaScaleCap, dimScaleCap));

    return {
      cssScale,
      cssW,
      cssH,
      renderScale,
      renderW: Math.max(1, Math.floor(safeW * renderScale)),
      renderH: Math.max(1, Math.floor(safeH * renderScale))
    };
  }

  function releaseViewerPdfResources() {
    if (activePdfObserver) {
      try { activePdfObserver.disconnect(); } catch {}
      activePdfObserver = null;
    }
    activeViewerCleanupFns.forEach((fn) => {
      try { fn(); } catch {}
    });
    activeViewerCleanupFns = [];
    activeViewerZoomHandlers = { zoomIn: null, zoomOut: null, reset: null };
    const zoomBar = document.getElementById('actDocsViewerZoomBar');
    if (zoomBar) zoomBar.classList.add('hidden');
    activePdfRenderTasks.forEach((task) => {
      try { task?.cancel?.(); } catch {}
    });
    activePdfRenderTasks.clear();
    const body = document.getElementById('actDocsViewerBody');
    if (body) {
      body.querySelectorAll('canvas').forEach((c) => {
        try { c.width = 0; c.height = 0; } catch {}
      });
    }
    if (activePdfDoc) {
      const toDestroy = activePdfDoc;
      activePdfDoc = null;
      try { toDestroy.destroy?.(); } catch {}
    }
  }

  function closeViewerModal() {
    docState.viewerRenderSerial += 1;
    releaseViewerPdfResources();
    revokeActiveObjectUrls();
    const modal = document.getElementById('actDocsViewerModal');
    const body = document.getElementById('actDocsViewerBody');
    if (body) body.innerHTML = '';
    modal?.classList.add('hidden');
  }

  async function triggerExternalDownload(doc) {
    const fileName = doc.file_name || `${sanitizeFileName(doc.title)}.pdf`;
    try {
      const signedUrl = await createSignedUrlForDoc(doc.storage_path, { download: fileName });
      const a = document.createElement('a');
      a.href = signedUrl;
      a.download = fileName;
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      // Fallback: fetch private blob and trigger same-origin download if signed download header failed
      try {
        const blob = await downloadBlobForDoc(doc.storage_path);
        const objUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => { try { URL.revokeObjectURL(objUrl); } catch {} }, 15000);
      } catch (blobErr) {
        toast(`Download failed: ${blobErr?.message || err.message}`, true);
      }
    }
  }

  async function renderPdfBufferIntoViewer({ buf, serial, subPrefix, fileSize, body, subEl }) {
    const isSmallMobile = (window.innerWidth || 0) < 768 || (navigator.maxTouchPoints > 1 && /iPhone|iPad|Android|MacIntel/i.test(navigator.userAgent || ''));
    const pdf = await window.pdfjsLib.getDocument({
      data: buf,
      isEvalSupported: false,
      canvasMaxAreaInBytes: isSmallMobile ? 28 * 1024 * 1024 : 64 * 1024 * 1024
    }).promise;
    if (serial !== docState.viewerRenderSerial) {
      try { await pdf.destroy?.(); } catch {}
      return;
    }
    activePdfDoc = pdf;

    const totalPages = pdf.numPages || 1;
    const sizeLabel = Number(fileSize) > 0 ? ` • ${formatBytes(fileSize)}` : '';
    subEl.textContent = `${subPrefix} • ${totalPages} page${totalPages === 1 ? '' : 's'}${sizeLabel}`;
    body.innerHTML = '';

    const computeAvailWidth = () =>
      Math.max(240, Math.min((body.clientWidth || window.innerWidth || 360) - 24, 960));
    let currentAvailWidth = computeAvailWidth();
    let zoomFactor = 1.0;
    let renderGeneration = 0;
    const MAX_CONCURRENT_RENDERS = isSmallMobile ? 1 : 2;
    const getMaxActiveCanvases = () => {
      if (isSmallMobile) return zoomFactor > 1.35 ? 2 : 3;
      return zoomFactor > 1.5 ? 3 : 5;
    };

    // Read page 1 dimensions for realistic initial placeholder sizing
    let defaultUnscaledW = 612;
    let defaultUnscaledH = 792;
    try {
      const p1 = await pdf.getPage(1);
      if (serial !== docState.viewerRenderSerial) {
        try { p1.cleanup?.(); } catch {}
        return;
      }
      const vp1 = p1.getViewport({ scale: 1 });
      if (vp1.width > 0 && vp1.height > 0) {
        defaultUnscaledW = vp1.width;
        defaultUnscaledH = vp1.height;
      }
      try { p1.cleanup?.(); } catch {}
    } catch {}

    const initialMetrics = computeCrispPdfRenderScale({
      unscaledW: defaultUnscaledW,
      unscaledH: defaultUnscaledH,
      availCssWidth: currentAvailWidth,
      zoomFactor,
      devicePixelRatio: window.devicePixelRatio || 1,
      isSmallMobile
    });

    const renderedQueue = [];
    const pageSlots = new Map();
    const intersectingPages = new Set();
    const pendingRenderQueue = [];
    const pendingRenderSet = new Set();
    let activeRenderCount = 0;
    let zoomRerenderTimer = null;

    const evictOldCanvases = (keepPageNum) => {
      const maxActive = getMaxActiveCanvases();
      let guard = renderedQueue.length + 2;
      while (renderedQueue.length > maxActive && guard-- > 0) {
        const victimIdx = renderedQueue.findIndex(
          (pNum) => pNum !== keepPageNum && !intersectingPages.has(pNum) && !pageSlots.get(pNum)?.rendering
        );
        if (victimIdx < 0) break;
        const [oldestNum] = renderedQueue.splice(victimIdx, 1);
        const slot = pageSlots.get(oldestNum);
        if (slot && slot.canvas && !slot.rendering) {
          slot.canvas.width = 0;
          slot.canvas.height = 0;
          slot.rendered = false;
        }
      }
    };

    const renderSlotPageNow = async (pageNum) => {
      const slot = pageSlots.get(pageNum);
      const myGen = renderGeneration;
      if (!slot || slot.rendered || slot.rendering || serial !== docState.viewerRenderSerial || activePdfDoc !== pdf) return;
      slot.rendering = true;
      let page = null;
      let renderTask = null;
      try {
        page = await pdf.getPage(pageNum);
        if (serial !== docState.viewerRenderSerial || activePdfDoc !== pdf || myGen !== renderGeneration) return;
        const unscaled = page.getViewport({ scale: 1 });
        slot.unscaledW = unscaled.width || defaultUnscaledW;
        slot.unscaledH = unscaled.height || defaultUnscaledH;

        const m = computeCrispPdfRenderScale({
          unscaledW: slot.unscaledW,
          unscaledH: slot.unscaledH,
          availCssWidth: currentAvailWidth,
          zoomFactor,
          devicePixelRatio: window.devicePixelRatio || 1,
          isSmallMobile
        });
        const renderVp = page.getViewport({ scale: m.renderScale });
        slot.frame.style.width = `${m.cssW}px`;
        slot.frame.style.height = `${m.cssH}px`;
        slot.canvas.width = Math.max(1, Math.floor(renderVp.width));
        slot.canvas.height = Math.max(1, Math.floor(renderVp.height));
        slot.canvas.style.width = `${m.cssW}px`;
        slot.canvas.style.height = `${m.cssH}px`;
        const ctx = slot.canvas.getContext('2d', { alpha: false });
        if (!ctx) return;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        renderTask = page.render({ canvasContext: ctx, viewport: renderVp });
        activePdfRenderTasks.add(renderTask);
        await renderTask.promise;
        if (serial !== docState.viewerRenderSerial || myGen !== renderGeneration) {
          return;
        }
        slot.rendered = true;
        const existingIdx = renderedQueue.indexOf(pageNum);
        if (existingIdx >= 0) renderedQueue.splice(existingIdx, 1);
        renderedQueue.push(pageNum);
        evictOldCanvases(pageNum);
      } catch (renderErr) {
        if (renderErr?.name !== 'RenderingCancelledException') {
          console.warn(`[Docs] Page ${pageNum} render warning:`, renderErr);
        }
      } finally {
        if (renderTask) activePdfRenderTasks.delete(renderTask);
        slot.rendering = false;
        try { page?.cleanup?.(); } catch {}
      }
    };

    const drainRenderQueue = () => {
      while (activeRenderCount < MAX_CONCURRENT_RENDERS && pendingRenderQueue.length > 0) {
        if (serial !== docState.viewerRenderSerial || activePdfDoc !== pdf) {
          pendingRenderQueue.length = 0;
          pendingRenderSet.clear();
          return;
        }
        // Prefer currently intersecting pages first
        let nextIdx = pendingRenderQueue.findIndex((p) => intersectingPages.has(p));
        if (nextIdx < 0) nextIdx = 0;
        const [pNum] = pendingRenderQueue.splice(nextIdx, 1);
        pendingRenderSet.delete(pNum);
        const slot = pageSlots.get(pNum);
        if (!slot || slot.rendered || slot.rendering) continue;
        activeRenderCount += 1;
        renderSlotPageNow(pNum).finally(() => {
          activeRenderCount = Math.max(0, activeRenderCount - 1);
          drainRenderQueue();
        });
      }
    };

    const enqueueSlotRender = (pageNum) => {
      const slot = pageSlots.get(pageNum);
      if (!slot || slot.rendered || slot.rendering || pendingRenderSet.has(pageNum)) return;
      pendingRenderSet.add(pageNum);
      pendingRenderQueue.push(pageNum);
      drainRenderQueue();
    };

    const queueVisibleSlotsByRect = () => {
      if (serial !== docState.viewerRenderSerial || activePdfDoc !== pdf) return;
      const bodyRect = body.getBoundingClientRect();
      const pad = 600;
      pageSlots.forEach((slot, pNum) => {
        const r = slot.wrap.getBoundingClientRect();
        const isVis = r.bottom >= bodyRect.top - pad && r.top <= bodyRect.bottom + pad;
        if (isVis) {
          intersectingPages.add(pNum);
          if (!slot.rendered && !slot.rendering) enqueueSlotRender(pNum);
        } else {
          intersectingPages.delete(pNum);
        }
      });
    };

    const updateZoomUiButtons = () => {
      const zoomBar = document.getElementById('actDocsViewerZoomBar');
      const outBtn = document.getElementById('actDocsZoomOutBtn');
      const inBtn = document.getElementById('actDocsZoomInBtn');
      const resetBtn = document.getElementById('actDocsZoomResetBtn');
      const fitBtn = document.getElementById('actDocsZoomFitBtn');
      if (zoomBar) zoomBar.classList.remove('hidden');
      const pct = Math.round(zoomFactor * 100);
      if (resetBtn) resetBtn.textContent = `${pct}%`;
      if (outBtn) {
        const atMin = zoomFactor <= PDF_ZOOM_STEPS[0] + 0.01;
        outBtn.disabled = atMin;
        outBtn.classList.toggle('opacity-40', atMin);
      }
      if (inBtn) {
        const atMax = zoomFactor >= PDF_ZOOM_STEPS[PDF_ZOOM_STEPS.length - 1] - 0.01;
        inBtn.disabled = atMax;
        inBtn.classList.toggle('opacity-40', atMax);
      }
      if (fitBtn) {
        const isZoomed = Math.abs(zoomFactor - 1.0) > 0.02;
        fitBtn.className = isZoomed
          ? 'h-7 px-2 rounded-lg bg-sky-500/25 hover:bg-sky-500/35 border border-sky-400/60 text-sky-200 font-bold text-[11px] flex items-center justify-center'
          : 'h-7 px-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 font-bold text-[11px] flex items-center justify-center';
      }
    };

    const applyZoomFactor = (nextZoom, focusClientPt = null) => {
      if (serial !== docState.viewerRenderSerial || activePdfDoc !== pdf) return;
      const clamped = Math.max(PDF_ZOOM_STEPS[0], Math.min(PDF_ZOOM_STEPS[PDF_ZOOM_STEPS.length - 1], Number(nextZoom) || 1));
      if (Math.abs(clamped - zoomFactor) < 0.01) return;

      // Capture exact scroll focal point before resizing pages so zoom centers on what the user is reading
      const rect = body.getBoundingClientRect();
      const relX = focusClientPt ? Math.max(0, Math.min(body.clientWidth, focusClientPt.x - rect.left)) : (body.clientWidth / 2);
      const relY = focusClientPt ? Math.max(0, Math.min(body.clientHeight, focusClientPt.y - rect.top)) : (body.clientHeight / 2);
      const prevScrollW = Math.max(1, body.scrollWidth);
      const prevScrollH = Math.max(1, body.scrollHeight);
      const ratioX = (body.scrollLeft + relX) / prevScrollW;
      const ratioY = (body.scrollTop + relY) / prevScrollH;

      zoomFactor = clamped;
      renderGeneration += 1;
      updateZoomUiButtons();

      // Cancel stale render tasks so the new sharp zoom renders immediately
      activePdfRenderTasks.forEach((task) => {
        try { task?.cancel?.(); } catch {}
      });
      activePdfRenderTasks.clear();

      // Resize page CSS boxes immediately; release offscreen canvas buffers to prevent memory spikes during zoom
      const bodyRect = body.getBoundingClientRect();
      pageSlots.forEach((slot) => {
        const slotRect = slot.frame.getBoundingClientRect();
        const isOffscreen = slotRect.bottom < (bodyRect.top - 400) || slotRect.top > (bodyRect.bottom + 400);
        if (isOffscreen && slot.canvas && (slot.canvas.width > 0 || slot.canvas.height > 0)) {
          slot.canvas.width = 0;
          slot.canvas.height = 0;
        }
        const m = computeCrispPdfRenderScale({
          unscaledW: slot.unscaledW,
          unscaledH: slot.unscaledH,
          availCssWidth: currentAvailWidth,
          zoomFactor,
          devicePixelRatio: window.devicePixelRatio || 1,
          isSmallMobile
        });
        slot.frame.style.width = `${m.cssW}px`;
        slot.frame.style.height = `${m.cssH}px`;
        slot.canvas.style.width = `${m.cssW}px`;
        slot.canvas.style.height = `${m.cssH}px`;
        slot.rendered = false;
      });

      // Restore focal point
      const nextScrollW = Math.max(1, body.scrollWidth);
      const nextScrollH = Math.max(1, body.scrollHeight);
      body.scrollLeft = Math.max(0, Math.round((ratioX * nextScrollW) - relX));
      body.scrollTop = Math.max(0, Math.round((ratioY * nextScrollH) - relY));

      renderedQueue.length = 0;
      pendingRenderQueue.length = 0;
      pendingRenderSet.clear();

      if (zoomRerenderTimer) clearTimeout(zoomRerenderTimer);
      zoomRerenderTimer = setTimeout(() => {
        zoomRerenderTimer = null;
        queueVisibleSlotsByRect();
      }, 130);
    };

    const stepZoomIn = (focusPt = null) => {
      const next = PDF_ZOOM_STEPS.find((z) => z > zoomFactor + 0.02) || PDF_ZOOM_STEPS[PDF_ZOOM_STEPS.length - 1];
      applyZoomFactor(next, focusPt);
    };
    const stepZoomOut = (focusPt = null) => {
      let prev = PDF_ZOOM_STEPS[0];
      for (const z of PDF_ZOOM_STEPS) {
        if (z < zoomFactor - 0.02) prev = z;
      }
      applyZoomFactor(prev, focusPt);
    };
    const resetZoom = () => applyZoomFactor(1.0);

    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      const wrap = document.createElement('div');
      wrap.className = 'flex flex-col items-center gap-1 mb-3';
      wrap.style.minWidth = '100%';
      wrap.style.width = 'max-content';
      wrap.dataset.docPageNum = String(pageNum);

      const frame = document.createElement('div');
      frame.style.width = `${initialMetrics.cssW}px`;
      frame.style.height = `${initialMetrics.cssH}px`;
      frame.className = 'rounded shadow-xl bg-white relative overflow-hidden flex items-center justify-center';

      const canvas = document.createElement('canvas');
      canvas.className = 'block bg-white';
      canvas.style.width = `${initialMetrics.cssW}px`;
      canvas.style.height = `${initialMetrics.cssH}px`;
      frame.appendChild(canvas);
      wrap.appendChild(frame);

      if (totalPages > 1) {
        const cap = document.createElement('div');
        cap.className = 'text-[10px] font-mono text-slate-500';
        cap.textContent = `Page ${pageNum} of ${totalPages}`;
        wrap.appendChild(cap);
      }
      body.appendChild(wrap);
      pageSlots.set(pageNum, {
        wrap,
        frame,
        canvas,
        unscaledW: defaultUnscaledW,
        unscaledH: defaultUnscaledH,
        rendered: false,
        rendering: false
      });
    }

    // Wire zoom toolbar buttons, Ctrl+Wheel zoom, and double-tap/double-click crisp zoom
    updateZoomUiButtons();
    const outBtn = document.getElementById('actDocsZoomOutBtn');
    const inBtn = document.getElementById('actDocsZoomInBtn');
    const resetBtn = document.getElementById('actDocsZoomResetBtn');
    const fitBtn = document.getElementById('actDocsZoomFitBtn');
    if (outBtn) outBtn.onclick = () => stepZoomOut();
    if (inBtn) inBtn.onclick = () => stepZoomIn();
    if (resetBtn) resetBtn.onclick = resetZoom;
    if (fitBtn) fitBtn.onclick = resetZoom;
    activeViewerZoomHandlers = { zoomIn: () => stepZoomIn(), zoomOut: () => stepZoomOut(), reset: resetZoom };

    const onViewerDblClick = (e) => {
      if (!e.target || e.target.tagName !== 'CANVAS') return;
      const targetZoom = zoomFactor > 1.15 ? 1.0 : 2.0;
      applyZoomFactor(targetZoom, { x: e.clientX, y: e.clientY });
    };
    let lastTouchTapTime = 0;
    let lastTouchTapX = 0;
    let lastTouchTapY = 0;
    let pinchStartDist = 0;
    let pinchStartZoom = 1;
    let pinchMidPt = null;
    let pinchUsed = false;

    const prevTouchAction = body.style.touchAction;
    body.style.touchAction = 'pan-x pan-y';

    const onViewerTouchStart = (e) => {
      if (e.touches && e.touches.length === 2) {
        const t1 = e.touches[0];
        const t2 = e.touches[1];
        pinchStartDist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
        pinchStartZoom = zoomFactor;
        pinchMidPt = { x: (t1.clientX + t2.clientX) / 2, y: (t1.clientY + t2.clientY) / 2 };
        pinchUsed = true;
        lastTouchTapTime = 0;
      } else if (!e.touches || e.touches.length <= 1) {
        pinchStartDist = 0;
      }
    };
    const onViewerTouchMove = (e) => {
      if (pinchStartDist > 12 && e.touches && e.touches.length === 2) {
        e.preventDefault();
        const t1 = e.touches[0];
        const t2 = e.touches[1];
        const curDist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
        const ratio = curDist / pinchStartDist;
        const nextZoom = Math.round(pinchStartZoom * ratio * 20) / 20;
        pinchMidPt = { x: (t1.clientX + t2.clientX) / 2, y: (t1.clientY + t2.clientY) / 2 };
        applyZoomFactor(nextZoom, pinchMidPt);
      }
    };
    const onViewerTouchEnd = (e) => {
      if (!e.touches || e.touches.length < 2) {
        pinchStartDist = 0;
      }
      if (pinchUsed) {
        if (!e.touches || e.touches.length === 0) pinchUsed = false;
        return;
      }
      if (!e.target || e.target.tagName !== 'CANVAS') return;
      if (e.touches && e.touches.length > 0) return;
      const t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      const now = Date.now();
      const dist = Math.hypot(t.clientX - lastTouchTapX, t.clientY - lastTouchTapY);
      if (now - lastTouchTapTime < 320 && dist < 36) {
        lastTouchTapTime = 0;
        e.preventDefault();
        const targetZoom = zoomFactor > 1.15 ? 1.0 : 2.0;
        applyZoomFactor(targetZoom, { x: t.clientX, y: t.clientY });
      } else {
        lastTouchTapTime = now;
        lastTouchTapX = t.clientX;
        lastTouchTapY = t.clientY;
      }
    };
    const onViewerTouchCancel = () => {
      pinchStartDist = 0;
      pinchUsed = false;
    };
    const onViewerWheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (e.deltaY < 0) stepZoomIn({ x: e.clientX, y: e.clientY });
      else if (e.deltaY > 0) stepZoomOut({ x: e.clientX, y: e.clientY });
    };
    body.addEventListener('dblclick', onViewerDblClick);
    body.addEventListener('touchstart', onViewerTouchStart, { passive: true });
    body.addEventListener('touchmove', onViewerTouchMove, { passive: false });
    body.addEventListener('touchend', onViewerTouchEnd, { passive: false });
    body.addEventListener('touchcancel', onViewerTouchCancel, { passive: true });
    body.addEventListener('wheel', onViewerWheel, { passive: false });

    activeViewerCleanupFns.push(() => {
      if (zoomRerenderTimer) clearTimeout(zoomRerenderTimer);
      body.style.touchAction = prevTouchAction;
      body.removeEventListener('dblclick', onViewerDblClick);
      body.removeEventListener('touchstart', onViewerTouchStart);
      body.removeEventListener('touchmove', onViewerTouchMove);
      body.removeEventListener('touchend', onViewerTouchEnd);
      body.removeEventListener('touchcancel', onViewerTouchCancel);
      body.removeEventListener('wheel', onViewerWheel);
      if (outBtn) outBtn.onclick = null;
      if (inBtn) inBtn.onclick = null;
      if (resetBtn) resetBtn.onclick = null;
      if (fitBtn) fitBtn.onclick = null;
    });

    if (typeof IntersectionObserver === 'function') {
      activePdfObserver = new IntersectionObserver(
        (entries) => {
          if (serial !== docState.viewerRenderSerial) return;
          entries.forEach((entry) => {
            const pNum = Number(entry.target.dataset.docPageNum);
            if (!pNum) return;
            if (entry.isIntersecting) {
              intersectingPages.add(pNum);
              enqueueSlotRender(pNum);
            } else {
              intersectingPages.delete(pNum);
            }
          });
        },
        { root: body, rootMargin: '600px 0px', threshold: 0.01 }
      );
      pageSlots.forEach((slot) => activePdfObserver.observe(slot.wrap));

      let scrollSafetyTimer = null;
      const onViewerScroll = () => {
        if (scrollSafetyTimer) clearTimeout(scrollSafetyTimer);
        scrollSafetyTimer = setTimeout(queueVisibleSlotsByRect, 180);
      };
      body.addEventListener('scroll', onViewerScroll, { passive: true });

      let resizeTimer = null;
      const onViewerResize = () => {
        if (serial !== docState.viewerRenderSerial || activePdfDoc !== pdf) return;
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (serial !== docState.viewerRenderSerial || activePdfDoc !== pdf) return;
          const nextW = computeAvailWidth();
          if (Math.abs(nextW - currentAvailWidth) <= 24) return;
          currentAvailWidth = nextW;
          renderGeneration += 1;
          renderedQueue.length = 0;
          pendingRenderQueue.length = 0;
          pendingRenderSet.clear();
          pageSlots.forEach((slot) => {
            const m = computeCrispPdfRenderScale({
              unscaledW: slot.unscaledW,
              unscaledH: slot.unscaledH,
              availCssWidth: currentAvailWidth,
              zoomFactor,
              devicePixelRatio: window.devicePixelRatio || 1,
              isSmallMobile
            });
            slot.frame.style.width = `${m.cssW}px`;
            slot.frame.style.height = `${m.cssH}px`;
            slot.canvas.style.width = `${m.cssW}px`;
            slot.canvas.style.height = `${m.cssH}px`;
            if (!slot.rendering) {
              slot.rendered = false;
            }
          });
          queueVisibleSlotsByRect();
        }, 220);
      };
      window.addEventListener('resize', onViewerResize);
      window.addEventListener('orientationchange', onViewerResize);

      activeViewerCleanupFns.push(() => {
        if (scrollSafetyTimer) clearTimeout(scrollSafetyTimer);
        if (resizeTimer) clearTimeout(resizeTimer);
        body.removeEventListener('scroll', onViewerScroll);
        window.removeEventListener('resize', onViewerResize);
        window.removeEventListener('orientationchange', onViewerResize);
      });

      // Render initial visible pages immediately
      intersectingPages.add(1);
      enqueueSlotRender(1);
      if (totalPages >= 2) {
        intersectingPages.add(2);
        enqueueSlotRender(2);
      }
    } else {
      // Legacy fallback without IntersectionObserver: cap to first 12 pages
      const capPages = Math.min(totalPages, 12);
      for (let pageNum = 1; pageNum <= capPages; pageNum++) {
        await renderSlotPageNow(pageNum);
      }
    }
  }

  function triggerBlobDownload(blob, fileName) {
    const cleanName = sanitizeFileName(fileName || 'completed_form.pdf');
    const finalName = /\.pdf$/i.test(cleanName) ? cleanName : `${cleanName}.pdf`;
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = finalName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(objUrl); } catch {} }, 15000);
  }

  async function openExternalPdf({ title, subtitle, fileName, loadBlob } = {}) {
    if (typeof loadBlob !== 'function') {
      toast('Could not load PDF.', true);
      return;
    }
    ensureViewerModal();
    const modal = document.getElementById('actDocsViewerModal');
    const titleEl = document.getElementById('actDocsViewerTitle');
    const subEl = document.getElementById('actDocsViewerSub');
    const body = document.getElementById('actDocsViewerBody');
    const dlBtn = document.getElementById('actDocsViewerDownloadBtn');

    releaseViewerPdfResources();
    revokeActiveObjectUrls();
    const serial = ++docState.viewerRenderSerial;

    const cleanTitle = title || 'Completed Form PDF';
    const subPrefix = subtitle || 'Completed Field Form';
    const safeFileName = fileName || `${sanitizeFileName(cleanTitle)}.pdf`;
    let cachedBlob = null;

    titleEl.textContent = cleanTitle;
    subEl.textContent = `${subPrefix} • Loading…`;
    dlBtn.onclick = async () => {
      try {
        const b = cachedBlob || (await loadBlob());
        if (b) triggerBlobDownload(b, safeFileName);
      } catch (dlErr) {
        toast(`Download failed: ${dlErr?.message || 'Unable to download PDF.'}`, true);
      }
    };
    body.innerHTML = `<div class="py-16 text-center text-sm text-slate-400">Loading PDF inside ACT…</div>`;
    modal.classList.remove('hidden');

    try {
      const blob = await loadBlob();
      if (serial !== docState.viewerRenderSerial) return;
      if (!blob) throw new Error('PDF file could not be retrieved.');
      cachedBlob = blob;

      if (!window.pdfjsLib) {
        throw new Error('In-app PDF renderer is still loading. Tap Download to save a copy.');
      }

      const buf = await blob.arrayBuffer();
      if (serial !== docState.viewerRenderSerial) return;

      await renderPdfBufferIntoViewer({
        buf,
        serial,
        subPrefix,
        fileSize: blob.size || buf.byteLength || 0,
        body,
        subEl
      });
    } catch (err) {
      if (serial !== docState.viewerRenderSerial) return;
      subEl.textContent = subPrefix;
      body.innerHTML = `
        <div class="max-w-md w-full mx-auto mt-8 rounded-xl bg-rose-500/15 border border-rose-400/40 p-5 text-center space-y-3">
          <div class="text-xs text-rose-200">${esc(err?.message || 'Could not display PDF.')}</div>
          <div class="flex items-center justify-center gap-2">
            <button id="actDocsRetryExternalBtn" type="button"
              class="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-600 font-bold text-xs">
              Retry
            </button>
            ${cachedBlob ? `
              <button id="actDocsFallbackDlBtn" type="button"
                class="px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 font-extrabold text-xs">
                Download Copy
              </button>
            ` : ''}
          </div>
        </div>
      `;
      const retryBtn = document.getElementById('actDocsRetryExternalBtn');
      if (retryBtn) retryBtn.onclick = () => openExternalPdf({ title, subtitle, fileName, loadBlob });
      const dlFallback = document.getElementById('actDocsFallbackDlBtn');
      if (dlFallback && cachedBlob) dlFallback.onclick = () => triggerBlobDownload(cachedBlob, safeFileName);
    }
  }

  async function openDocumentViewer(doc) {
    const cachedOfflineBlob = await getCachedDocBlob(doc);
    if (!isAppOnline() && !cachedOfflineBlob) {
      toast('This document is not cached offline yet. Connect to the internet to open it.', true);
      return;
    }

    ensureViewerModal();
    const modal = document.getElementById('actDocsViewerModal');
    const titleEl = document.getElementById('actDocsViewerTitle');
    const subEl = document.getElementById('actDocsViewerSub');
    const body = document.getElementById('actDocsViewerBody');
    const dlBtn = document.getElementById('actDocsViewerDownloadBtn');

    releaseViewerPdfResources();
    revokeActiveObjectUrls();
    const serial = ++docState.viewerRenderSerial;

    const personal = isPersonalDoc(doc);
    const subPrefix = personal
      ? `${getEmployeeNameById(doc.employee_id)} • ${getPersonalDocTypeMeta(doc.doc_type).badge}`
      : (doc.category || 'Document');

    titleEl.textContent = doc.title;
    subEl.textContent = `${subPrefix} • ${formatBytes(doc.file_size)}${!isAppOnline() && cachedOfflineBlob ? ' • Offline Copy' : ''}`;
    dlBtn.onclick = () => triggerExternalDownload(doc);
    body.innerHTML = `<div class="py-16 text-center text-sm text-slate-400">Loading document…</div>`;
    modal.classList.remove('hidden');

    const fk = getFileKind(doc);

    try {
      if (fk.kind === 'image') {
        const blob = cachedOfflineBlob || await downloadBlobForDoc(doc.storage_path, doc);
        if (serial !== docState.viewerRenderSerial) return;
        const objUrl = URL.createObjectURL(blob);
        docState.activeObjectUrls.push(objUrl);
        body.innerHTML = `
          <img src="${objUrl}" alt="${esc(doc.title)}"
            class="max-w-full mx-auto block rounded-lg border border-slate-800 shadow-2xl" />
        `;
        return;
      }

      if (fk.kind === 'pdf' && window.pdfjsLib) {
        const blob = cachedOfflineBlob || await downloadBlobForDoc(doc.storage_path, doc);
        if (serial !== docState.viewerRenderSerial) return;
        const buf = await blob.arrayBuffer();
        if (serial !== docState.viewerRenderSerial) return;

        await renderPdfBufferIntoViewer({
          buf,
          serial,
          subPrefix,
          fileSize: doc.file_size || blob.size || 0,
          body,
          subEl
        });
        return;
      }

      body.innerHTML = `
        <div class="max-w-sm w-full mx-auto mt-10 rounded-xl bg-slate-900 border border-slate-800 p-6 text-center space-y-3">
          <div class="text-3xl">📎</div>
          <div class="text-sm font-extrabold text-white">${esc(doc.file_name)}</div>
          <p class="text-xs text-slate-400">
            This file type opens using your device's native viewer. Tap below to open or save a copy.
          </p>
          <button id="actDocsOpenNativeBtn" type="button"
            class="w-full py-2.5 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 font-extrabold text-xs">
            Open / Download File
          </button>
        </div>
      `;
      document.getElementById('actDocsOpenNativeBtn').onclick = () => triggerExternalDownload(doc);
    } catch (err) {
      if (serial !== docState.viewerRenderSerial) return;
      body.innerHTML = `
        <div class="max-w-md w-full mx-auto mt-8 rounded-xl bg-rose-500/15 border border-rose-400/40 p-5 text-center space-y-3">
          <div class="text-xs text-rose-200">${esc(err.message)}</div>
          <button id="actDocsFallbackDlBtn" type="button"
            class="px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 font-extrabold text-xs">
            Try Direct Download
          </button>
        </div>
      `;
      document.getElementById('actDocsFallbackDlBtn').onclick = () => triggerExternalDownload(doc);
    }
  }

  // =========================================================================
  // 7. ADMIN UPLOAD / EDIT MODAL (COMPANY-WIDE OR PER-EMPLOYEE AGREEMENT)
  // =========================================================================
  function openUploadModal(docToEdit = null, options = {}) {
    if (!isAdminUser()) {
      toast('Only Administrators can upload or edit documents.', true);
      return;
    }

    ensureUploadModal();
    docState.editingDocId = docToEdit?.id || null;

    const modal = document.getElementById('actDocsUploadModal');
    const heading = document.getElementById('actDocsUploadHeading');
    const sub = document.getElementById('actDocsUploadSub');
    const form = document.getElementById('actDocsUploadForm');

    const initialScope = docToEdit
      ? (isPersonalDoc(docToEdit) ? 'personal' : 'company')
      : (options.defaultScope === 'personal' ? 'personal' : 'company');
    const initialEmpId = docToEdit?.employee_id || options.defaultEmpId || '';
    const initialDocType = docToEdit?.doc_type || 'credit_card_policy';

    heading.textContent = docToEdit ? 'Edit Document' : 'Upload Document';
    if (sub) {
      sub.textContent = initialScope === 'personal'
        ? 'Private — visible only to this employee and Admins'
        : 'Visible to all employees (read-only)';
    }

    const catOptions = CATEGORIES.map(
      (c) => `<option value="${esc(c)}" ${(docToEdit?.category || 'Handbook') === c ? 'selected' : ''}>${esc(c)}</option>`
    ).join('');

    const empOptions = `<option value="">-- Select Employee --</option>` +
      getAllEmployeesSorted()
        .map(
          (e) => `<option value="${esc(e.id)}" ${String(initialEmpId) === String(e.id) ? 'selected' : ''}>${esc(e.full_name)}${e.active === false ? ' (Inactive)' : ''}</option>`
        )
        .join('');

    const personalTypeOptions = PERSONAL_DOC_TYPES.map(
      (t) => `<option value="${esc(t.key)}" ${initialDocType === t.key ? 'selected' : ''}>${esc(t.label)}</option>`
    ).join('');

    form.innerHTML = `
      <div>
        <label class="block text-[11px] font-bold text-slate-400 mb-1">Document Visibility</label>
        <select id="actDocsScopeSelect"
          class="w-full h-9 px-3 rounded-lg bg-slate-950 border border-slate-700 text-xs font-bold text-white focus:outline-none focus:border-emerald-500">
          <option value="company" ${initialScope === 'company' ? 'selected' : ''}>Company-Wide (All Employees)</option>
          <option value="personal" ${initialScope === 'personal' ? 'selected' : ''}>Individual Employee (Private Signed Agreement / Policy)</option>
        </select>
      </div>

      <div id="actDocsPersonalFields" class="${initialScope === 'personal' ? '' : 'hidden'} space-y-3 p-3 rounded-xl bg-slate-950/70 border border-emerald-500/30">
        <div>
          <label class="block text-[11px] font-bold text-emerald-300 mb-1">Employee <span class="text-rose-400">*</span></label>
          <select id="actDocsEmployeeSelect"
            class="w-full h-9 px-3 rounded-lg bg-slate-900 border border-slate-700 text-xs font-semibold text-white focus:outline-none focus:border-emerald-500">
            ${empOptions}
          </select>
        </div>
        <div>
          <label class="block text-[11px] font-bold text-emerald-300 mb-1">Agreement / Policy Type</label>
          <select id="actDocsTypeSelect"
            class="w-full h-9 px-3 rounded-lg bg-slate-900 border border-slate-700 text-xs font-semibold text-white focus:outline-none focus:border-emerald-500">
            ${personalTypeOptions}
          </select>
        </div>
      </div>

      <div>
        <label class="block text-[11px] font-bold text-slate-400 mb-1">
          ${docToEdit ? 'Replace File (optional)' : 'Select File (PDF, Image, Word, Excel — max 25 MB)'}
        </label>
        <input id="actDocsFileInput" type="file" ${docToEdit ? '' : 'required'}
          accept=".pdf,.png,.jpg,.jpeg,.webp,.doc,.docx,.xls,.xlsx,.txt"
          class="w-full text-xs text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:text-xs file:font-bold file:bg-slate-800 file:text-slate-100 hover:file:bg-slate-700 bg-slate-950 border border-slate-700 rounded-lg p-1.5" />
        ${
          docToEdit
            ? `<div class="text-[10px] font-mono text-slate-500 mt-1 truncate">Current: ${esc(docToEdit.file_name)} (${formatBytes(docToEdit.file_size)})</div>`
            : ''
        }
      </div>

      <div>
        <label class="block text-[11px] font-bold text-slate-400 mb-1">Document Title</label>
        <input id="actDocsTitleInput" type="text" required placeholder="e.g. Signed Credit Card Policy, 2026 Employee Handbook"
          value="${esc(docToEdit?.title || '')}"
          class="w-full h-9 px-3 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white focus:outline-none focus:border-sky-500" />
      </div>

      <div id="actDocsCompanyCatWrap" class="${initialScope === 'personal' ? 'hidden' : ''}">
        <label class="block text-[11px] font-bold text-slate-400 mb-1">Category</label>
        <select id="actDocsCategorySelect"
          class="w-full h-9 px-3 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white focus:outline-none focus:border-sky-500">
          ${catOptions}
        </select>
      </div>

      <div>
        <label class="block text-[11px] font-bold text-slate-400 mb-1">Short Note (optional)</label>
        <textarea id="actDocsDescInput" rows="2" placeholder="e.g. Signed Dec 2026"
          class="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white focus:outline-none focus:border-sky-500">${esc(docToEdit?.description || '')}</textarea>
      </div>

      <div id="actDocsUploadErr" class="hidden rounded-lg bg-rose-500/15 border border-rose-400/40 px-3 py-2 text-xs text-rose-200"></div>

      <button id="actDocsUploadSubmitBtn" type="submit"
        class="w-full h-10 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-extrabold text-xs transition">
        ${docToEdit ? 'Save Changes' : 'Upload Document'}
      </button>
    `;

    const scopeSel = document.getElementById('actDocsScopeSelect');
    const personalFields = document.getElementById('actDocsPersonalFields');
    const companyCatWrap = document.getElementById('actDocsCompanyCatWrap');
    const typeSel = document.getElementById('actDocsTypeSelect');
    const fileInp = document.getElementById('actDocsFileInput');
    const titleInp = document.getElementById('actDocsTitleInput');

    const syncScopeUi = () => {
      const isPers = scopeSel.value === 'personal';
      personalFields.classList.toggle('hidden', !isPers);
      companyCatWrap.classList.toggle('hidden', isPers);
      if (sub) {
        sub.textContent = isPers
          ? 'Private — visible only to this employee and Admins'
          : 'Visible to all employees (read-only)';
      }
      if (isPers && !titleInp.value.trim()) {
        titleInp.value = getPersonalDocTypeMeta(typeSel.value).label;
      }
    };

    scopeSel.onchange = syncScopeUi;
    typeSel.onchange = () => {
      const knownLabels = new Set(PERSONAL_DOC_TYPES.map((t) => t.label));
      if (!titleInp.value.trim() || knownLabels.has(titleInp.value.trim())) {
        titleInp.value = getPersonalDocTypeMeta(typeSel.value).label;
      }
    };

    fileInp.onchange = () => {
      const f = fileInp.files?.[0];
      if (f && !titleInp.value.trim()) {
        titleInp.value = f.name
          .replace(/\.[^.]+$/, '')
          .replace(/[_-]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
      }
    };

    form.onsubmit = async (e) => {
      e.preventDefault();
      const submitBtn = document.getElementById('actDocsUploadSubmitBtn');
      const errBox = document.getElementById('actDocsUploadErr');
      errBox.classList.add('hidden');
      errBox.textContent = '';

      const scope = scopeSel.value;
      const employeeId = document.getElementById('actDocsEmployeeSelect').value;
      const docType = typeSel.value;
      const title = titleInp.value.trim();
      const category = document.getElementById('actDocsCategorySelect').value;
      const description = document.getElementById('actDocsDescInput').value;
      const file = fileInp.files?.[0] || null;

      if (scope === 'personal' && !employeeId) {
        errBox.textContent = 'Select an employee for this document.';
        errBox.classList.remove('hidden');
        return;
      }
      if (!title) {
        errBox.textContent = 'Enter a document title.';
        errBox.classList.remove('hidden');
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = file ? 'Uploading…' : 'Saving…';

      try {
        await saveDocumentFromForm({
          id: docState.editingDocId,
          scope,
          employeeId,
          docType,
          title,
          category,
          description,
          file
        });
        modal.classList.add('hidden');
        toast(docState.editingDocId ? `Updated "${title}".` : `Uploaded "${title}".`, false);
        await loadDocuments(true);
      } catch (err) {
        errBox.textContent = err.message || 'Upload failed.';
        errBox.classList.remove('hidden');
        submitBtn.disabled = false;
        submitBtn.textContent = docToEdit ? 'Save Changes' : 'Upload Document';
      }
    };

    modal.classList.remove('hidden');
  }

  // =========================================================================
  // 8. VIEW LIFECYCLE & ACT NAVIGATION HOOKS
  // =========================================================================
  async function openDocumentsView() {
    window.ACTBlueprints?.close?.();
    window.ACTCalendar?.close?.();
    window.ACTCalc?.close?.();
    window.ACTTimekeeping?.close?.();
    ['viewCrew', 'viewAdmin', 'viewOtherModule', 'viewPmPortal', 'roleWorkspaceQuickBar'].forEach(
      (id) => document.getElementById(id)?.classList.add('hidden')
    );

    const view = ensureDocumentsView();
    positionDocumentsSection();
    view.classList.remove('hidden');
    docState.isOpen = true;

    const titleEl = document.getElementById('topBarPageTitle');
    if (titleEl) titleEl.textContent = 'Company Docs';

    if (typeof closeSideMenu === 'function') closeSideMenu();

    renderDocumentsBody();
    await loadDocuments(true);
  }

  function closeDocumentsView() {
    docState.isOpen = false;
    closeViewerModal();
    document.getElementById('viewCompanyDocuments')?.classList.add('hidden');
    document.getElementById('actDocsUploadModal')?.classList.add('hidden');
  }

  function syncRoleUI() {
    ensureMenuButton();
    if (docState.isOpen) {
      if (!isAdminUser()) {
        document.getElementById('actDocsUploadModal')?.classList.add('hidden');
      }
      renderDocumentsBody();
    }
  }

  function installNavigationHooks() {
    const prevSelectMenu = window.selectMenuFeature;
    window.selectMenuFeature = function (featureKey) {
      if (featureKey === 'documents') {
        openDocumentsView();
        return;
      }
      closeDocumentsView();
      if (typeof prevSelectMenu === 'function') {
        return prevSelectMenu.apply(this, arguments);
      }
    };

    const prevOpenAdmin = window.openAdminPage;
    if (typeof prevOpenAdmin === 'function') {
      window.openAdminPage = function () {
        closeDocumentsView();
        return prevOpenAdmin.apply(this, arguments);
      };
    }

    const prevPersonalCard = window.openMyPersonalCardView;
    if (typeof prevPersonalCard === 'function') {
      window.openMyPersonalCardView = function () {
        closeDocumentsView();
        return prevPersonalCard.apply(this, arguments);
      };
    }

    const prevLogout = window.logoutUser;
    if (typeof prevLogout === 'function') {
      window.logoutUser = function () {
        closeDocumentsView();
        docState.docs = [];
        docState.scopeFilter = 'all';
        docState.selectedEmployeeId = 'ALL';
        return prevLogout.apply(this, arguments);
      };
    }

    const prevRefreshRole = window.refreshRoleUiVisibility;
    if (typeof prevRefreshRole === 'function') {
      window.refreshRoleUiVisibility = function () {
        const res = prevRefreshRole.apply(this, arguments);
        syncRoleUI();
        return res;
      };
    }

    const prevUpdateTopBar = window.updateTopBarIndicators;
    if (typeof prevUpdateTopBar === 'function') {
      window.updateTopBarIndicators = function () {
        const res = prevUpdateTopBar.apply(this, arguments);
        syncRoleUI();
        return res;
      };
    }

    syncRoleUI();
  }

  window.ACTDocuments = {
    open: openDocumentsView,
    close: closeDocumentsView,
    refresh: () => loadDocuments(true),
    findEmployeeCreditCardPolicy,
    openEmployeeCreditCardPolicy,
    openExternalPdf,
    closeViewer: closeViewerModal
  };

  let _docsIdleWarmTimer = null;

  function boot() {
    installNavigationHooks();
    ensureMenuButton();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  window.addEventListener('act:login', () => {
    clearTimeout(_docsIdleWarmTimer);
    const loginEpoch = Number(window._actAuthEpoch) || 0;
    _docsIdleWarmTimer = setTimeout(() => {
      if ((Number(window._actAuthEpoch) || 0) !== loginEpoch || !isAppOnline()) return;
      const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      if (conn && (conn.saveData || /^(slow-2g|2g)$/i.test(String(conn.effectiveType || '')))) return;
      loadDocuments(false).catch(() => {});
    }, 5000);
  });

  window.addEventListener('act:logout', () => {
    try {
      clearTimeout(_docsIdleWarmTimer);
      _docsIdleWarmTimer = null;
      closeViewerModal();
      closeDocumentsView();
      docState.docs = [];
      docState.editingDocId = null;
      docState.errorMsg = '';
      docState.searchQuery = '';
      if (Array.isArray(docState.activeObjectUrls)) {
        docState.activeObjectUrls.forEach((u) => { try { URL.revokeObjectURL(u); } catch (_) {} });
        docState.activeObjectUrls = [];
      }
      // Scrub cached company/personal document metadata from localStorage on shared devices
      try {
        const toRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith(CACHE_KEY_PREFIX)) toRemove.push(k);
        }
        toRemove.forEach((k) => { try { localStorage.removeItem(k); } catch {} });
      } catch {}
      // Purge personal employee documents (e.g. signed Credit Card Policies) from IndexedDB
      purgePersonalDocBlobs().catch(() => {});
    } catch (_) {}
  });
})();
