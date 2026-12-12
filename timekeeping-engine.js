// =========================================================================
// ACT MASTER - TIMEKEEPING ENGINE (timekeeping-engine.js)
// Hours-only field timekeeping, Prevailing Wage classification enforcement,
// tiered anniversary PTO tracking, Multi-Day PTO & PTO Requests (8h/day
// total default net of regular time, strict 40h/wk combined cap), Daily Field
// Logs (CRUD + permanent Supabase Storage photos + audit), Punch Verification
// Photos (Clock In & End Break for self-clock Crew + Kiosk), hardwired "Not
// Listed" manual Job & Cost Code support, Supervisor backdated crew punches,
// 39 shared Sage standard cost codes, RPC-backed employee/job metadata saves,
// paginated Supabase sync, offline IndexedDB outbox & Supabase Realtime.
// - Zero payroll math, zero OT tiers, zero wage rates / dollar figures
// - Exact punch-to-punch / minute-accurate hours with manual breaks only
// - Crew members (even with self-clock) can NEVER backdate or edit timecards
// =========================================================================
(function initACTTimekeepingEngine() {
  'use strict';

  const IDB_NAME = 'ACT_Timekeeping_DB_v1';
  const IDB_VERSION = 1;
  const LS_CACHE_KEY = 'act_timekeeping_cache_v1';
  const RULES_SETTINGS_ID = 'timekeeping_rules';
  const DAILY_LOG_PHOTO_BUCKET = 'daily-log-photos';
  const PUNCH_PHOTO_BUCKET = 'time-punch-photos';
  const PTO_DAILY_TARGET_HOURS = 8;
  const PTO_WEEKLY_COMBINED_CAP = 40;

  const NOT_LISTED_JOB_ID = window.NOT_LISTED_JOB_ID || '__NOT_LISTED__';
  const CUSTOM_ENTRY_PREFIX = window.CUSTOM_ENTRY_PREFIX || 'CUSTOM::';

  function isCustomEntryId(val) {
    return typeof val === 'string' && val.startsWith(CUSTOM_ENTRY_PREFIX);
  }

  function getCustomEntryText(val) {
    return isCustomEntryId(val) ? val.slice(CUSTOM_ENTRY_PREFIX.length).trim() : '';
  }

  function makeCustomEntryId(text) {
    const clean = String(text || '').trim();
    return clean ? `${CUSTOM_ENTRY_PREFIX}${clean}` : '';
  }

  const DEFAULT_RULES = {
    requireInjurySignOff: true,
    kioskRequirePhoto: true,
    ptoPolicy: {
      annualGrantHours: 40,
      tier1Rate: 0.02,
      tier1MaxYears: 5,
      tier2Rate: 0.04
    }
  };

  const DEFAULT_WORK_CLASSES = [
    { id: 'WC-FIN', code: 'CONC-FIN', name: 'Concrete Finisher' },
    { id: 'WC-CARP', code: 'CARP-FRM', name: 'Carpenter / Form Setter' },
    { id: 'WC-OPER', code: 'OPER-HVY', name: 'Heavy Equipment Operator' },
    { id: 'WC-LAB', code: 'LAB-GEN', name: 'Construction Laborer' },
    { id: 'WC-IRON', code: 'IRON-RBR', name: 'Ironworker / Rebar' }
  ];

  // =========================================================================
  // 1. SAFE ACT BRIDGES & RBAC
  // =========================================================================
  function getSupabase() {
    return typeof supabaseClient !== 'undefined' ? supabaseClient : null;
  }

  function isAppOnline() {
    const coreOnline = typeof isOnline !== 'undefined' ? Boolean(isOnline) : true;
    return coreOnline && navigator.onLine !== false;
  }

  function getCoreState() {
    return typeof state !== 'undefined' && state ? state : { employees: [], jobs: [], allJobs: [], costCodes: [] };
  }

  function getEffectiveRole() {
    if (typeof getActiveUserEffectiveRole === 'function') {
      return String(getActiveUserEffectiveRole() || 'crew').toLowerCase();
    }
    return typeof currentRole !== 'undefined' ? String(currentRole || 'crew').toLowerCase() : 'crew';
  }

  // Strictly blocks Crew (even with self-clock) from backdating or editing timecards
  function canManageCrewTime() {
    const role = getEffectiveRole();
    return role === 'admin' || role === 'pm' || role === 'supervisor';
  }

  // Crew members using self-clock must capture verification photos on Clock In & End Break
  function requiresSelfClockPhoto() {
    return getEffectiveRole() === 'crew';
  }

  function getEmployees(activeOnly = false) {
    const list = Array.isArray(getCoreState().employees) ? getCoreState().employees : [];
    return activeOnly ? list.filter((e) => e.active !== false) : list;
  }

  function getJobs(includeInactive = false) {
    const st = getCoreState();
    const pool = includeInactive
      ? (Array.isArray(st.allJobs) && st.allJobs.length ? st.allJobs : (st.jobs || []))
      : (Array.isArray(st.jobs) ? st.jobs : []);
    return pool;
  }

  function findJob(jobId) {
    if (!jobId) return null;
    if (isCustomEntryId(jobId)) {
      const name = getCustomEntryText(jobId);
      if (!name) return null;
      return {
        id: jobId,
        name,
        sage_job_number: null,
        active: true,
        isCustom: true,
        is_prevailing_wage: false
      };
    }
    if (typeof window.findJobAnywhere === 'function') {
      return window.findJobAnywhere(jobId);
    }
    return getJobs(true).find((j) => j.id === jobId) || null;
  }

  function findEmployee(empId) {
    if (!empId) return null;
    if (empId === 'ADMIN') {
      return {
        id: 'ADMIN',
        full_name: 'Administrator',
        role: 'admin',
        active: true,
        can_self_clock: true,
        pto_bal: 0
      };
    }
    return getEmployees(false).find((e) => e.id === empId) || null;
  }

  function getActiveEmployee() {
    const id = typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId ? activeCrewEmployeeId : null;
    if (id) {
      const found = findEmployee(id);
      if (found) return found;
    }
    if (getEffectiveRole() === 'admin') {
      return findEmployee('ADMIN');
    }
    return getEmployees(true)[0] || findEmployee('ADMIN');
  }

  function getEmployeeRole(emp) {
    if (!emp) return 'crew';
    if (emp.id === 'ADMIN') return 'admin';
    if (typeof resolveCoreEmployeeRole === 'function') {
      return String(resolveCoreEmployeeRole(emp) || 'crew').toLowerCase();
    }
    return String(emp.role || 'crew').toLowerCase();
  }

  function canSelfClock(emp = getActiveEmployee()) {
    if (!emp) return false;
    const role = getEmployeeRole(emp);
    if (role === 'admin' || role === 'pm' || role === 'supervisor') return true;
    return Boolean(emp.can_self_clock);
  }

  function canEditDailyLog(log, emp = getActiveEmployee()) {
    if (!log) return false;
    const role = getEffectiveRole();
    if (role === 'admin' || role === 'pm') return true;
    if (role === 'supervisor') {
      if (!log.authorId) return true;
      return Boolean(emp && log.authorId === emp.id);
    }
    return false;
  }

  function canDeleteDailyLog(log, emp = getActiveEmployee()) {
    return canEditDailyLog(log, emp);
  }

  // All jobs share the 39 active standard Sage 300 CRE cost codes
  function getCostCodesForJob(jobId) {
    if (!jobId || jobId === NOT_LISTED_JOB_ID || isCustomEntryId(jobId)) return [];
    if (typeof window.getCostCodesForJob === 'function') {
      return window.getCostCodesForJob(jobId) || [];
    }
    if (typeof window.getStandardCostCodes === 'function') {
      return window.getStandardCostCodes() || [];
    }
    const st = getCoreState();
    return (st.costCodes || []).filter((c) => c && c.active !== false);
  }

  function formatCostCodeLabel(cc) {
    if (!cc) return '';
    if (typeof window.formatCostCodeLabel === 'function') {
      return window.formatCostCodeLabel(cc);
    }
    const code = String(cc.sage_cost_code || '').trim();
    const name = String(cc.name || '').trim();
    if (!code) return name;
    if (!name) return code;
    if (name.toLowerCase().startsWith(code.toLowerCase())) return name;
    return `${code} — ${name}`;
  }

  function findCostCode(costCodeId) {
    if (!costCodeId) return null;
    if (isCustomEntryId(costCodeId)) {
      const name = getCustomEntryText(costCodeId);
      if (!name) return null;
      return {
        id: costCodeId,
        name,
        sage_cost_code: null,
        isCustom: true
      };
    }
    if (typeof window.findCostCodeAnywhere === 'function') {
      return window.findCostCodeAnywhere(costCodeId);
    }
    const st = getCoreState();
    return (st.costCodes || []).find((c) => c.id === costCodeId) || null;
  }

  function getCustomJobsFromHistory() {
    const map = new Map();
    const collect = (jobId) => {
      if (!isCustomEntryId(jobId)) return;
      const job = findJob(jobId);
      if (job && !map.has(job.id)) map.set(job.id, job);
    };
    tkState.timeEntries.forEach((te) => collect(te.jobId));
    tkState.dailyLogs.forEach((dl) => collect(dl.jobId));
    Object.values(tkState.activeClocks).forEach((ac) => collect(ac.jobId));
    return Array.from(map.values()).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  function notify(msg, isWarn = false) {
    if (typeof showSimpleToast === 'function') {
      showSimpleToast(msg, isWarn);
    } else {
      console.log(`[Timekeeping] ${msg}`);
    }
  }

  function makeId(prefix) {
    return `${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  }

  // =========================================================================
  // 1B. PHOTO COMPRESSION & SUPABASE STORAGE HELPERS (DAILY LOGS + PUNCHES)
  // =========================================================================
  function normalizeDailyLogPhotos(photos) {
    if (!Array.isArray(photos)) return [];
    return photos
      .filter((p) => p && typeof p.url === 'string' && p.url.trim())
      .map((p) => ({
        id: p.id || makeId('PH'),
        url: p.url.trim(),
        storagePath: p.storagePath || p.storage_path || '',
        caption: String(p.caption || '').trim(),
        takenAt: p.takenAt || p.taken_at || new Date().toISOString()
      }));
  }

  function normalizePunchPhotos(photos) {
    if (!Array.isArray(photos)) return [];
    return photos
      .filter((p) => p && typeof p.url === 'string' && p.url.trim())
      .map((p) => ({
        id: p.id || makeId('PP'),
        kind: p.kind === 'end_break' ? 'end_break' : 'clock_in',
        url: p.url.trim(),
        storagePath: p.storagePath || p.storage_path || '',
        takenAt: p.takenAt || p.taken_at || new Date().toISOString()
      }));
  }

  function dataUrlToBlob(dataUrl) {
    const parts = String(dataUrl || '').split(',');
    if (parts.length < 2) return null;
    const mimeMatch = parts[0].match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    const bstr = atob(parts[1]);
    let n = bstr.length;
    const u8 = new Uint8Array(n);
    while (n--) {
      u8[n] = bstr.charCodeAt(n);
    }
    return new Blob([u8], { type: mime });
  }

  async function compressPhotoFile(file, maxDim = 1600, quality = 0.8) {
    if (!file) return null;
    let workingBlob = file;
    const lowerName = String(file.name || '').toLowerCase();
    const isHeic =
      lowerName.endsWith('.heic') ||
      lowerName.endsWith('.heif') ||
      /heic|heif/i.test(String(file.type || ''));

    if (isHeic) {
      if (typeof window.actConvertHeicToJpegBlob === 'function') {
        try {
          workingBlob = await window.actConvertHeicToJpegBlob(file, 0.88);
        } catch (e) {
          console.warn('[Timekeeping] Unified HEIC conversion fallback:', e);
        }
      } else if (typeof window.heic2any === 'function') {
        try {
          const converted = await window.heic2any({ blob: file, toType: 'image/jpeg', quality: 0.88 });
          workingBlob = Array.isArray(converted) ? converted[0] : converted;
        } catch (e) {
          console.warn('[Timekeeping] HEIC conversion fallback:', e);
        }
      }
    }

    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (ev) => {
        const raw = ev.target.result;
        const img = new Image();
        img.onload = () => {
          let w = img.naturalWidth || img.width || 1200;
          let h = img.naturalHeight || img.height || 1200;
          if (w > maxDim || h > maxDim) {
            if (w >= h) {
              h = Math.round((h * maxDim) / w);
              w = maxDim;
            } else {
              w = Math.round((w * maxDim) / h);
              h = maxDim;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          const out = canvas.toDataURL('image/jpeg', quality);
          canvas.width = 0;
          canvas.height = 0;
          resolve(out);
        };
        img.onerror = () => resolve(raw);
        img.src = raw;
      };
      reader.onerror = () => reject(new Error('Could not read image file.'));
      reader.readAsDataURL(workingBlob);
    });

    return {
      id: makeId('PH'),
      url: dataUrl,
      storagePath: '',
      caption: '',
      takenAt: new Date().toISOString()
    };
  }

  async function compressPunchPhoto(fileOrDataUrl, kind = 'clock_in', maxDim = 960, quality = 0.76) {
    if (!fileOrDataUrl) return null;
    const cleanKind = kind === 'end_break' ? 'end_break' : 'clock_in';
    if (typeof fileOrDataUrl === 'string' && fileOrDataUrl.startsWith('data:image/')) {
      return {
        id: makeId('PP'),
        kind: cleanKind,
        url: fileOrDataUrl,
        storagePath: '',
        takenAt: new Date().toISOString()
      };
    }
    const base = await compressPhotoFile(fileOrDataUrl, maxDim, quality);
    if (!base) return null;
    return {
      id: makeId('PP'),
      kind: cleanKind,
      url: base.url,
      storagePath: '',
      takenAt: new Date().toISOString()
    };
  }

  async function uploadDailyLogPhotosToStorage(sb, log) {
    const photos = normalizeDailyLogPhotos(log.photos);
    if (photos.length === 0) return [];

    const uploaded = [];
    for (const ph of photos) {
      if (ph.url.startsWith('data:image/')) {
        const blob = dataUrlToBlob(ph.url);
        if (!blob) continue;
        const safeLogId = String(log.id || 'log').replace(/[^a-zA-Z0-9_-]/g, '');
        const safePhId = String(ph.id || makeId('PH')).replace(/[^a-zA-Z0-9_-]/g, '');
        const storagePath = `logs/${safeLogId}/${safePhId}.jpg`;

        const { error } = await sb.storage
          .from(DAILY_LOG_PHOTO_BUCKET)
          .upload(storagePath, blob, {
            contentType: 'image/jpeg',
            cacheControl: '31536000',
            upsert: true
          });

        if (error) throw error;

        const { data: pub } = sb.storage
          .from(DAILY_LOG_PHOTO_BUCKET)
          .getPublicUrl(storagePath);

        if (!pub?.publicUrl) {
          throw new Error('Could not resolve uploaded photo URL.');
        }

        uploaded.push({
          id: ph.id,
          url: pub.publicUrl,
          storagePath,
          caption: ph.caption || '',
          takenAt: ph.takenAt || new Date().toISOString()
        });
      } else {
        uploaded.push(ph);
      }
    }
    return uploaded;
  }

  async function uploadPunchPhotosToStorage(sb, entryId, rawPhotos) {
    const photos = normalizePunchPhotos(rawPhotos);
    if (photos.length === 0) return [];

    const uploaded = [];
    for (const ph of photos) {
      if (ph.url.startsWith('data:image/')) {
        const blob = dataUrlToBlob(ph.url);
        if (!blob) continue;
        const safeEntryId = String(entryId || 'punch').replace(/[^a-zA-Z0-9_-]/g, '');
        const safePhId = String(ph.id || makeId('PP')).replace(/[^a-zA-Z0-9_-]/g, '');
        const storagePath = `punches/${safeEntryId}/${safePhId}.jpg`;

        const { error } = await sb.storage
          .from(PUNCH_PHOTO_BUCKET)
          .upload(storagePath, blob, {
            contentType: 'image/jpeg',
            cacheControl: '31536000',
            upsert: true
          });

        if (error) throw error;

        const { data: pub } = sb.storage
          .from(PUNCH_PHOTO_BUCKET)
          .getPublicUrl(storagePath);

        if (!pub?.publicUrl) {
          throw new Error('Could not resolve uploaded punch photo URL.');
        }

        uploaded.push({
          id: ph.id,
          kind: ph.kind,
          url: pub.publicUrl,
          storagePath,
          takenAt: ph.takenAt || new Date().toISOString()
        });
      } else {
        uploaded.push(ph);
      }
    }
    return uploaded;
  }

  function syncUploadedPunchPhotosIntoLocalState(entryId, empId, uploadedPhotos) {
    const byId = new Map(uploadedPhotos.map((p) => [p.id, p]));
    const replaceInList = (list) =>
      normalizePunchPhotos(list).map((p) => (byId.has(p.id) ? byId.get(p.id) : p));

    if (empId && tkState.activeClocks[empId] && tkState.activeClocks[empId].entryId === entryId) {
      tkState.activeClocks[empId].punchPhotos = replaceInList(tkState.activeClocks[empId].punchPhotos);
    }
    const localTe = tkState.timeEntries.find((t) => t.id === entryId);
    if (localTe) {
      localTe.punchPhotos = replaceInList(localTe.punchPhotos);
    }
    tkState.outbox.forEach((op) => {
      if (op.type === 'UPSERT_ACTIVE_CLOCK' && op.clock?.entryId === entryId) {
        op.clock.punchPhotos = replaceInList(op.clock.punchPhotos);
      } else if (op.type === 'UPSERT_TIME_ENTRY' && op.entry?.id === entryId) {
        op.entry.punchPhotos = replaceInList(op.entry.punchPhotos);
      }
    });
  }

  // =========================================================================
  // 2. INDEXEDDB LOCAL CACHE & OFFLINE OUTBOX
  // =========================================================================
  const LocalStore = {
    db: null,
    async open() {
      if (this.db) return this.db;
      return new Promise((resolve) => {
        try {
          if (!window.indexedDB) return resolve(null);
          const req = window.indexedDB.open(IDB_NAME, IDB_VERSION);
          req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains('kv')) {
              db.createObjectStore('kv', { keyPath: 'key' });
            }
          };
          req.onsuccess = (e) => {
            this.db = e.target.result;
            resolve(this.db);
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    },

    async load() {
      const db = await this.open();
      if (db) {
        try {
          const val = await new Promise((resolve) => {
            const req = db.transaction('kv', 'readonly').objectStore('kv').get('snapshot');
            req.onsuccess = () => resolve(req.result ? req.result.value : null);
            req.onerror = () => resolve(null);
          });
          if (val) return val;
        } catch {}
      }
      try {
        const raw = window.localStorage.getItem(LS_CACHE_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    },

    async save(snapshot) {
      const clean = JSON.parse(JSON.stringify(snapshot));
      const db = await this.open();
      if (db) {
        try {
          await new Promise((resolve) => {
            const tx = db.transaction('kv', 'readwrite');
            tx.objectStore('kv').put({ key: 'snapshot', value: clean, updatedAt: Date.now() });
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          });
        } catch {}
      }
      try {
        window.localStorage.setItem(LS_CACHE_KEY, JSON.stringify(clean));
      } catch {}
    }
  };

  // =========================================================================
  // 3. ENGINE STATE & LISTENERS
  // =========================================================================
  const tkState = {
    initialized: false,
    syncing: false,
    lastSyncedAt: null,
    kioskLocked: false,
    rules: JSON.parse(JSON.stringify(DEFAULT_RULES)),
    workClassifications: JSON.parse(JSON.stringify(DEFAULT_WORK_CLASSES)),
    activeClocks: {},      // { [employeeId]: activeClockObj }
    timeEntries: [],       // newest first
    dailyLogs: [],         // newest first
    supervisorCrews: {},   // { [supervisorId]: [empId, ...] }
    auditLogs: [],         // newest first
    outbox: []             // queued offline mutations
  };

  const listeners = new Set();
  let realtimeChannel = null;
  let realtimePullTimer = null;
  let flushInFlight = false;

  function emitChange() {
    listeners.forEach((fn) => {
      try { fn(tkState); } catch (err) { console.error('[Timekeeping] listener error:', err); }
    });
  }

  function persistLocal() {
    return LocalStore.save({
      kioskLocked: tkState.kioskLocked,
      rules: tkState.rules,
      workClassifications: tkState.workClassifications,
      activeClocks: tkState.activeClocks,
      timeEntries: tkState.timeEntries,
      dailyLogs: tkState.dailyLogs,
      supervisorCrews: tkState.supervisorCrews,
      auditLogs: tkState.auditLogs.slice(0, 150),
      outbox: tkState.outbox
    });
  }

  function queueOutboxOp(op) {
    tkState.outbox.push({
      opId: makeId('OP'),
      idempotencyKey: op.idempotencyKey || makeId('IDEM'),
      createdAt: new Date().toISOString(),
      ...op
    });
  }

  function sortDailyLogsInPlace() {
    tkState.dailyLogs.sort((a, b) => {
      const dateCmp = String(b.date || '').localeCompare(String(a.date || ''));
      if (dateCmp !== 0) return dateCmp;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
  }

  function sortTimeEntriesInPlace() {
    tkState.timeEntries.sort((a, b) =>
      `${b.date}T${b.startTime}`.localeCompare(`${a.date}T${a.startTime}`)
    );
  }

  function recordAudit(entity, action, summary) {
    const actor = getActiveEmployee()?.full_name || 'System';
    const row = {
      id: makeId('AL'),
      ts: new Date().toISOString(),
      actor,
      entity: String(entity || ''),
      action: String(action || ''),
      summary: String(summary || '')
    };
    tkState.auditLogs.unshift(row);
    if (tkState.auditLogs.length > 150) tkState.auditLogs.length = 150;
    queueOutboxOp({ type: 'UPSERT_AUDIT', row });
    return row;
  }

  // =========================================================================
  // 4. DATE, PAY WEEK, BACKDATE VALIDATION & MINUTE-ACCURATE HOURS MATH
  // =========================================================================
  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatIsoDateLocal(d) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function parseIsoDateLocal(isoDateStr) {
    const parts = String(isoDateStr || '').split('-').map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
    const d = new Date(parts[0], parts[1] - 1, parts[2]);
    if (Number.isNaN(d.getTime())) return null;
    return d;
  }

  function formatStampShort(d) {
    return `${formatIsoDateLocal(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function parseAtIso(atIso) {
    if (!atIso) return null;
    const d = new Date(atIso);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function validateCrewActionTimestamp(empIds, mode, atIso) {
    if (!canManageCrewTime()) {
      return { ok: false, error: 'Only supervisors can set custom punch times.' };
    }
    const atD = parseAtIso(atIso);
    if (!atD) {
      return { ok: false, error: 'Enter a valid date and time.' };
    }
    if (atD.getTime() > Date.now() + 60000) {
      return { ok: false, error: 'Selected time cannot be in the future.' };
    }

    const ids = Array.isArray(empIds) ? empIds : [];
    const atMin = Math.floor(atD.getTime() / 60000);

    if (mode === 'clock_out_at' || mode === 'switch_at') {
      for (const eid of ids) {
        const ac = tkState.activeClocks[eid];
        if (!ac || !ac.clockInIso) continue;
        const startD = new Date(ac.clockInIso);
        const startMin = Math.floor(startD.getTime() / 60000);
        const empName = findEmployee(eid)?.full_name || eid;
        const diffMin = atMin - startMin;

        if (diffMin < 1) {
          return {
            ok: false,
            error: `Selected time must be after ${empName}'s clock-in (${formatStampShort(startD)}).`
          };
        }
        if (diffMin >= 24 * 60) {
          return {
            ok: false,
            error: `Selected time for ${empName} is 24+ hours after clock-in (${formatStampShort(startD)}). Pick the shift's actual date/time.`
          };
        }
      }
    } else if (mode === 'start_break_at') {
      for (const eid of ids) {
        const ac = tkState.activeClocks[eid];
        if (!ac || !ac.clockInIso) continue;
        const startD = new Date(ac.clockInIso);
        const startMin = Math.floor(startD.getTime() / 60000);
        const empName = findEmployee(eid)?.full_name || eid;
        const diffMin = atMin - startMin;

        if (diffMin < 0) {
          return {
            ok: false,
            error: `Break start cannot be before ${empName}'s clock-in (${formatStampShort(startD)}).`
          };
        }
        if (diffMin >= 24 * 60) {
          return {
            ok: false,
            error: `Break start for ${empName} is 24+ hours after clock-in (${formatStampShort(startD)}).`
          };
        }
        const prevBreaks = Array.isArray(ac.breaks) ? ac.breaks : [];
        for (const b of prevBreaks) {
          if (!b.end) continue;
          const prevEndD = new Date(b.end);
          if (!Number.isNaN(prevEndD.getTime()) && atMin < Math.floor(prevEndD.getTime() / 60000)) {
            return {
              ok: false,
              error: `Break start cannot be before ${empName}'s previous break ended (${formatStampShort(prevEndD)}).`
            };
          }
        }
      }
    } else if (mode === 'end_break_at') {
      for (const eid of ids) {
        const ac = tkState.activeClocks[eid];
        if (!ac || !ac.onBreak || !ac.currentBreakStart) continue;
        const brkStartD = new Date(ac.currentBreakStart);
        const brkStartMin = Math.floor(brkStartD.getTime() / 60000);
        const empName = findEmployee(eid)?.full_name || eid;
        const diffMin = atMin - brkStartMin;

        if (diffMin < 1) {
          return {
            ok: false,
            error: `Break end must be after ${empName}'s break start (${formatStampShort(brkStartD)}).`
          };
        }
        if (ac.clockInIso) {
          const shiftMin = atMin - Math.floor(new Date(ac.clockInIso).getTime() / 60000);
          if (shiftMin >= 24 * 60) {
            return {
              ok: false,
              error: `Break end for ${empName} is 24+ hours after clock-in.`
            };
          }
        }
      }
    }

    return { ok: true, date: atD };
  }

  function getWeekBounds(offsetWeeks = 0, refDate = new Date()) {
    const base = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate());
    const dayOfWeek = base.getDay(); // 0=Sun..6=Sat
    const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const mon = new Date(base);
    mon.setDate(base.getDate() + diffToMon + (Number(offsetWeeks) || 0) * 7);
    const sun = new Date(mon);
    sun.setDate(mon.getDate() + 6);

    const fmtShort = (dt) =>
      dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const label = `${fmtShort(mon)} – ${fmtShort(sun)}, ${sun.getFullYear()}`;
    return {
      startDate: formatIsoDateLocal(mon),
      endDate: formatIsoDateLocal(sun),
      label,
      isCurrentWeek: (Number(offsetWeeks) || 0) === 0
    };
  }

  function getWeekBoundsForDate(isoDateStr) {
    const d = parseIsoDateLocal(isoDateStr) || new Date();
    return getWeekBounds(0, d);
  }

  function parseTimeToMinutes(hhmm) {
    if (!hhmm || !String(hhmm).includes(':')) return 0;
    const [h, m] = String(hhmm).split(':').map(Number);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
  }

  function isPtoPayId(payId) {
    return payId === 'PTO' || payId === 'VAC' || payId === 'SICK';
  }

  // Exact punch-to-punch / minute-accurate hours (manual breaks only, zero rounding)
  function calcEntryHours(entry) {
    if (!entry) return 0;
    const start = parseTimeToMinutes(entry.startTime);
    const end = parseTimeToMinutes(entry.endTime);
    const rawMin = end >= start ? end - start : (1440 - start) + end;

    if (isPtoPayId(entry.payId)) {
      return Math.max(0, +(rawMin / 60).toFixed(2));
    }

    const unpaidBreak = Math.max(0, Number(entry.unpaidBreakMin) || 0);
    const netMin = Math.max(0, rawMin - unpaidBreak);
    return +(netMin / 60).toFixed(2);
  }

  function hoursToPtoWindow(hours) {
    const clampedMin = Math.min(24 * 60 - 1, Math.max(1, Math.round((Number(hours) || 0) * 60)));
    const startMin = clampedMin <= 16 * 60 ? 8 * 60 : 0;
    const endMin = startMin + clampedMin;
    return {
      startTime: `${pad2(Math.floor(startMin / 60))}:${pad2(startMin % 60)}`,
      endTime: `${pad2(Math.floor(endMin / 60))}:${pad2(endMin % 60)}`
    };
  }

  function getActiveClockHours(ac) {
    if (!ac || !ac.clockInIso) return 0;
    const now = Date.now();
    const elapsedMin = Math.max(0, (now - new Date(ac.clockInIso).getTime()) / 60000);
    let unpaidBreakMin = (ac.breaks || [])
      .filter((b) => !b.paid)
      .reduce((sum, b) => sum + (Number(b.minutes) || 0), 0);
    if (ac.onBreak && !ac.currentBreakPaid && ac.currentBreakStart) {
      unpaidBreakMin += Math.max(0, (now - new Date(ac.currentBreakStart).getTime()) / 60000);
    }
    const netMin = Math.max(0, elapsedMin - unpaidBreakMin);
    return +(netMin / 60).toFixed(2);
  }

  function getEntriesForWeek(weekOffset = 0) {
    const { startDate, endDate } = getWeekBounds(weekOffset);
    return tkState.timeEntries.filter((te) => te.date >= startDate && te.date <= endDate);
  }

  function getPendingPtoRequests() {
    return tkState.timeEntries
      .filter((te) => te.status === 'Requested' && isPtoPayId(te.payId))
      .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
  }

  // =========================================================================
  // 5. PREVAILING WAGE & JOB -> WORK CLASS -> COST CODE HIERARCHY
  // =========================================================================
  function getWorkClassificationsForJob(jobId) {
    const job = findJob(jobId);
    if (job && Array.isArray(job.work_class_overrides) && job.work_class_overrides.length > 0) {
      return job.work_class_overrides;
    }
    return tkState.workClassifications;
  }

  function findWorkClass(jobId, workClassId) {
    if (!workClassId) return null;
    const jobList = getWorkClassificationsForJob(jobId);
    return (
      jobList.find((w) => w.id === workClassId) ||
      tkState.workClassifications.find((w) => w.id === workClassId) ||
      null
    );
  }

  function normalizeCustomCostCode(jobId, costCodeId) {
    if (!isCustomEntryId(jobId)) return costCodeId || '';
    if (isCustomEntryId(costCodeId)) return makeCustomEntryId(getCustomEntryText(costCodeId));
    return makeCustomEntryId(costCodeId);
  }

  function validateHierarchy({ jobId, workClassId, costCodeId }) {
    const errors = [];

    if (jobId === NOT_LISTED_JOB_ID) {
      return { ok: false, errors: ['Enter a Job Name for "Not Listed".'], job: null };
    }

    if (isCustomEntryId(jobId)) {
      const customJobName = getCustomEntryText(jobId);
      if (!customJobName) {
        errors.push('Enter a Job Name.');
      }
      const customCcText = isCustomEntryId(costCodeId)
        ? getCustomEntryText(costCodeId)
        : String(costCodeId || '').trim();
      if (!customCcText) {
        errors.push('Enter a Cost Code.');
      }
      return {
        ok: errors.length === 0,
        errors,
        job: customJobName ? findJob(jobId) : null
      };
    }

    const job = findJob(jobId);
    if (!job) {
      return { ok: false, errors: ['Select a valid Job.'], job: null };
    }

    const isPW = Boolean(job.is_prevailing_wage);
    if (isPW) {
      if (!workClassId) {
        errors.push(`"${job.name}" is a Prevailing Wage job — select a Work Classification.`);
      } else if (!getWorkClassificationsForJob(jobId).some((w) => w.id === workClassId)) {
        errors.push('Selected Work Classification is not valid for this job.');
      }
    }

    const validCodes = getCostCodesForJob(jobId);
    if (validCodes.length > 0) {
      if (!costCodeId || !validCodes.some((c) => c.id === costCodeId)) {
        errors.push('Select a valid Cost Code for this job.');
      }
    }

    return { ok: errors.length === 0, errors, job };
  }

  // =========================================================================
  // 6. COMBINED PTO ENGINE (ANNIVERSARY GRANT, TIERED ACCRUAL & 8h/40h CAP)
  // =========================================================================
  function getEmployeePtoPolicy(emp) {
    const std = (tkState.rules && tkState.rules.ptoPolicy) ? tkState.rules.ptoPolicy : DEFAULT_RULES.ptoPolicy;
    return emp && emp.pto_override ? { ...std, ...emp.pto_override } : { ...std };
  }

  function getYearsOfService(hireDateStr, refDate = new Date()) {
    if (!hireDateStr) return 0;
    const parts = String(hireDateStr).split('-').map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return 0;
    const [hy, hm, hdDay] = parts;
    const hireDate = new Date(hy, hm - 1, hdDay);
    const today = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate());
    if (Number.isNaN(hireDate.getTime()) || today < hireDate) return 0;

    let fullYears = today.getFullYear() - hireDate.getFullYear();
    const annivThisYear = new Date(today.getFullYear(), hm - 1, hdDay);
    if (today < annivThisYear) fullYears -= 1;
    fullYears = Math.max(0, fullYears);

    const lastAnniv = new Date(hireDate.getFullYear() + fullYears, hm - 1, hdDay);
    const nextAnniv = new Date(hireDate.getFullYear() + fullYears + 1, hm - 1, hdDay);
    const spanMs = Math.max(1, nextAnniv.getTime() - lastAnniv.getTime());
    const frac = Math.max(0, Math.min(0.99, Math.floor(((today.getTime() - lastAnniv.getTime()) / spanMs) * 100) / 100));
    return +(fullYears + frac).toFixed(2);
  }

  function getNextAnniversary(hireDateStr, refDate = new Date()) {
    if (!hireDateStr) return '';
    const parts = String(hireDateStr).split('-').map(Number);
    if (parts.length !== 3) return '';
    const [, m, d] = parts;
    const today = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate());
    let next = new Date(today.getFullYear(), m - 1, d);
    if (next <= today) next = new Date(today.getFullYear() + 1, m - 1, d);
    return formatIsoDateLocal(next);
  }

  function getEmployeeDayHours(empId, isoDateStr, excludeEntryId = null) {
    let regHours = 0;
    let ptoHours = 0;

    tkState.timeEntries.forEach((te) => {
      if (te.employeeId !== empId || te.date !== isoDateStr) return;
      if (excludeEntryId && te.id === excludeEntryId) return;
      const hrs = calcEntryHours(te);
      if (isPtoPayId(te.payId)) ptoHours += hrs;
      else regHours += hrs;
    });

    const ac = tkState.activeClocks[empId];
    if (ac && ac.clockInIso && formatIsoDateLocal(new Date(ac.clockInIso)) === isoDateStr) {
      regHours += getActiveClockHours(ac);
    }

    regHours = +regHours.toFixed(2);
    ptoHours = +ptoHours.toFixed(2);
    const totalHours = +(regHours + ptoHours).toFixed(2);
    const defaultPtoHours = Math.max(0, +(PTO_DAILY_TARGET_HOURS - totalHours).toFixed(2));

    return { regHours, ptoHours, totalHours, defaultPtoHours };
  }

  function getEmployeeWeekHours(empId, isoDateStr, excludeEntryId = null) {
    const bounds = getWeekBoundsForDate(isoDateStr);
    let regHours = 0;
    let ptoHours = 0;

    tkState.timeEntries.forEach((te) => {
      if (te.employeeId !== empId) return;
      if (excludeEntryId && te.id === excludeEntryId) return;
      if (te.date < bounds.startDate || te.date > bounds.endDate) return;
      const hrs = calcEntryHours(te);
      if (isPtoPayId(te.payId)) ptoHours += hrs;
      else regHours += hrs;
    });

    const ac = tkState.activeClocks[empId];
    if (ac && ac.clockInIso) {
      const acDate = formatIsoDateLocal(new Date(ac.clockInIso));
      if (acDate >= bounds.startDate && acDate <= bounds.endDate) {
        regHours += getActiveClockHours(ac);
      }
    }

    regHours = +regHours.toFixed(2);
    ptoHours = +ptoHours.toFixed(2);
    const combinedHours = +(regHours + ptoHours).toFixed(2);
    const remainingPtoRoom = Math.max(0, +(PTO_WEEKLY_COMBINED_CAP - combinedHours).toFixed(2));

    return {
      bounds,
      regHours,
      ptoHours,
      combinedHours,
      remainingPtoRoom,
      weeklyCap: PTO_WEEKLY_COMBINED_CAP
    };
  }

  function planPtoEntries({
    employeeId,
    startDate,
    endDate = '',
    multiDay = false,
    skipWeekends = true,
    customSingleDayHours = null,
    excludeEntryId = null
  }) {
    if (!employeeId) return { ok: false, error: 'Select an employee.', days: [] };
    const startD = parseIsoDateLocal(startDate);
    if (!startD) return { ok: false, error: 'Select a valid start date.', days: [] };

    const endD = multiDay ? (parseIsoDateLocal(endDate || startDate) || startD) : startD;
    if (endD < startD) {
      return { ok: false, error: 'End date must be on or after the start date.', days: [] };
    }

    const totalCalDays = Math.round((endD.getTime() - startD.getTime()) / (24 * 3600 * 1000)) + 1;
    if (totalCalDays > 31) {
      return { ok: false, error: 'Multi-day PTO range cannot exceed 31 days at once.', days: [] };
    }

    const dates = [];
    for (let i = 0; i < totalCalDays; i++) {
      const cur = new Date(startD.getFullYear(), startD.getMonth(), startD.getDate() + i);
      const dow = cur.getDay();
      if (multiDay && skipWeekends && (dow === 0 || dow === 6)) continue;
      dates.push(formatIsoDateLocal(cur));
    }

    if (dates.length === 0) {
      return {
        ok: false,
        error: 'No workdays fall in that date range (uncheck "Skip Sat / Sun" to include weekends).',
        days: []
      };
    }

    const weekBatchAdded = new Map();
    const weekBaseCache = new Map();
    const days = [];
    let totalPlannedHours = 0;
    let totalTrimmedByCap = 0;

    for (const dateStr of dates) {
      const dayInfo = getEmployeeDayHours(employeeId, dateStr, excludeEntryId);
      const bounds = getWeekBoundsForDate(dateStr);
      const wkKey = bounds.startDate;
      if (!weekBaseCache.has(wkKey)) {
        weekBaseCache.set(wkKey, getEmployeeWeekHours(employeeId, dateStr, excludeEntryId));
      }
      const wkBase = weekBaseCache.get(wkKey);
      const addedSoFar = weekBatchAdded.get(wkKey) || 0;
      const weekCombinedBefore = +(wkBase.combinedHours + addedSoFar).toFixed(2);
      const weekRemaining = Math.max(0, +(PTO_WEEKLY_COMBINED_CAP - weekCombinedBefore).toFixed(2));

      const defaultHours = dayInfo.defaultPtoHours;
      let desiredHours = defaultHours;
      if (!multiDay && customSingleDayHours !== null && customSingleDayHours !== '' && Number.isFinite(Number(customSingleDayHours))) {
        desiredHours = Math.max(0, +Number(customSingleDayHours).toFixed(2));
      }

      const plannedHours = +Math.min(desiredHours, weekRemaining).toFixed(2);
      const trimmed = Math.max(0, +(desiredHours - plannedHours).toFixed(2));
      const cappedByWeek = trimmed > 0.001;

      weekBatchAdded.set(wkKey, +(addedSoFar + plannedHours).toFixed(2));
      totalPlannedHours = +(totalPlannedHours + plannedHours).toFixed(2);
      totalTrimmedByCap = +(totalTrimmedByCap + trimmed).toFixed(2);

      days.push({
        date: dateStr,
        weekStart: wkKey,
        weekLabel: bounds.label,
        existingReg: dayInfo.regHours,
        existingPto: dayInfo.ptoHours,
        existingDayTotal: dayInfo.totalHours,
        defaultHours,
        desiredHours,
        plannedHours,
        cappedByWeek,
        trimmedHours: trimmed,
        weekCombinedBefore,
        weekCombinedAfter: +(weekCombinedBefore + plannedHours).toFixed(2),
        weekRemainingBefore: weekRemaining
      });
    }

    const emp = findEmployee(employeeId);
    const ptoStatus = calcEmployeePtoStatus(emp);

    return {
      ok: true,
      employeeId,
      multiDay: Boolean(multiDay),
      days,
      billableDayCount: days.filter((d) => d.plannedHours > 0).length,
      totalPlannedHours,
      totalTrimmedByCap,
      anyCappedByWeek: totalTrimmedByCap > 0.001,
      availablePto: ptoStatus.availableHours,
      exceedsBalance: totalPlannedHours > ptoStatus.availableHours + 0.001
    };
  }

  function calcEmployeePtoStatus(emp) {
    if (!emp) {
      return {
        policy: DEFAULT_RULES.ptoPolicy,
        isCustom: false,
        yearsOfService: 0,
        activeRate: 0.02,
        workedHours: 0,
        accruedHours: 0,
        usedHours: 0,
        baseBalance: 0,
        availableHours: 0,
        nextAnniversary: ''
      };
    }

    const pol = getEmployeePtoPolicy(emp);
    const years = getYearsOfService(emp.hire_date);
    const activeRate = years < (Number(pol.tier1MaxYears) || 5)
      ? (Number(pol.tier1Rate) || 0.02)
      : (Number(pol.tier2Rate) || 0.04);

    let workedHours = 0;
    let usedHours = 0;

    tkState.timeEntries.forEach((te) => {
      if (te.employeeId !== emp.id) return;
      const hrs = calcEntryHours(te);
      if (isPtoPayId(te.payId)) {
        usedHours += hrs;
      } else {
        workedHours += hrs;
      }
    });

    const ac = tkState.activeClocks[emp.id];
    if (ac) workedHours += getActiveClockHours(ac);

    const accruedHours = +(workedHours * activeRate).toFixed(2);
    const baseBalance = +(Number(emp.pto_bal ?? 40) || 0).toFixed(2);
    const availableHours = Math.max(0, +(baseBalance + accruedHours - usedHours).toFixed(2));

    return {
      policy: pol,
      isCustom: Boolean(emp.pto_override),
      yearsOfService: years,
      activeRate,
      workedHours: +workedHours.toFixed(2),
      accruedHours,
      usedHours: +usedHours.toFixed(2),
      baseBalance,
      availableHours,
      nextAnniversary: getNextAnniversary(emp.hire_date)
    };
  }

  async function applyAnniversaryPtoGrants(refDate = new Date()) {
    // Only run anniversary grants when an authenticated Admin/PM/Supervisor session is active
    const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
    if (!token || !canManageCrewTime()) return 0;

    const curYear = refDate.getFullYear();
    const today = new Date(curYear, refDate.getMonth(), refDate.getDate());
    const updatedEmps = [];

    getEmployees(true).forEach((emp) => {
      if (!emp.hire_date) return;
      const parts = String(emp.hire_date).split('-').map(Number);
      if (parts.length !== 3) return;
      const [hy, hm, hd] = parts;
      if (curYear <= hy) return;
      const thisYearAnniv = new Date(curYear, hm - 1, hd);
      const lastGrantYear = Number(emp.last_anniversary_grant_year) || hy;
      if (today >= thisYearAnniv && lastGrantYear < curYear) {
        const pol = getEmployeePtoPolicy(emp);
        const grant = Number(pol.annualGrantHours) || 0;
        emp.pto_bal = +((Number(emp.pto_bal) || 0) + grant).toFixed(2);
        emp.last_anniversary_grant_year = curYear;
        updatedEmps.push(emp);
      }
    });

    for (const emp of updatedEmps) {
      queueOutboxOp({
        type: 'UPDATE_EMPLOYEE',
        empId: emp.id,
        patch: {
          pto_bal: emp.pto_bal,
          last_anniversary_grant_year: emp.last_anniversary_grant_year
        }
      });
    }

    if (updatedEmps.length > 0) {
      await persistLocal();
      flushOutbox();
    }
    return updatedEmps.length;
  }

  // =========================================================================
  // 7. WEEKLY HOURS SUMMARY & PM HUB DATA BRIDGE (HOURS ONLY)
  // =========================================================================
  function computeWeeklyHoursSummary(weekOffset = 0) {
    const bounds = getWeekBounds(weekOffset);
    const entries = getEntriesForWeek(weekOffset);
    const byEmp = new Map();

    getEmployees(true).forEach((emp) => {
      byEmp.set(emp.id, {
        employee: emp,
        workedHours: 0,
        ptoHours: 0,
        pwHours: 0,
        totalHours: 0,
        entryCount: 0,
        unsignedCount: 0,
        unapprovedCount: 0,
        isLive: false
      });
    });

    const pwLines = [];

    const addLine = (empId, jobId, wcId, ccId, payId, hrs, date, status, signed, entryId) => {
      let bucket = byEmp.get(empId);
      if (!bucket) {
        const emp = findEmployee(empId) || { id: empId, full_name: empId };
        bucket = {
          employee: emp,
          workedHours: 0,
          ptoHours: 0,
          pwHours: 0,
          totalHours: 0,
          entryCount: 0,
          unsignedCount: 0,
          unapprovedCount: 0,
          isLive: false
        };
        byEmp.set(empId, bucket);
      }

      bucket.entryCount += 1;
      if (!signed) bucket.unsignedCount += 1;
      if (status !== 'Approved' && status !== 'Locked' && status !== 'Live') bucket.unapprovedCount += 1;
      if (status === 'Live') bucket.isLive = true;

      if (isPtoPayId(payId)) {
        bucket.ptoHours = +(bucket.ptoHours + hrs).toFixed(2);
        bucket.totalHours = +(bucket.totalHours + hrs).toFixed(2);
        return;
      }

      bucket.workedHours = +(bucket.workedHours + hrs).toFixed(2);
      bucket.totalHours = +(bucket.totalHours + hrs).toFixed(2);

      const job = findJob(jobId);
      if (job && job.is_prevailing_wage) {
        const wc = findWorkClass(jobId, wcId);
        const cc = findCostCode(ccId);
        bucket.pwHours = +(bucket.pwHours + hrs).toFixed(2);
        pwLines.push({
          entryId,
          date,
          employeeId: empId,
          sageEmpId: bucket.employee.sage_emp_id || empId,
          employeeName: bucket.employee.full_name || empId,
          jobId,
          sageJobNumber: job.sage_job_number || job.id,
          jobName: job.name,
          workClassCode: wc ? wc.code : 'MISSING',
          workClassName: wc ? wc.name : 'Unassigned',
          costCode: cc ? (cc.sage_cost_code || cc.name) : '',
          hours: hrs
        });
      }
    };

    entries.forEach((te) => {
      if (te.status === 'Requested') return;
      const hrs = calcEntryHours(te);
      addLine(te.employeeId, te.jobId, te.workClassId, te.costCodeId, te.payId, hrs, te.date, te.status, te.signedByEmp, te.id);
    });

    if (bounds.isCurrentWeek) {
      Object.values(tkState.activeClocks).forEach((ac) => {
        const hrs = getActiveClockHours(ac);
        const dateStr = ac.clockInIso ? formatIsoDateLocal(new Date(ac.clockInIso)) : bounds.endDate;
        addLine(ac.employeeId, ac.jobId, ac.workClassId, ac.costCodeId, 'REG', hrs, dateStr, 'Live', true, ac.entryId);
      });
    }

    const rows = Array.from(byEmp.values())
      .filter((r) => r.entryCount > 0 || r.employee.active !== false)
      .sort((a, b) => (b.totalHours - a.totalHours) || String(a.employee.full_name).localeCompare(String(b.employee.full_name)));

    return { bounds, rows, pwLines, entries: entries.filter((te) => te.status !== 'Requested') };
  }

  function getJobHoursSummary(jobId) {
    let totalHours = 0;
    const jobEntries = tkState.timeEntries.filter((te) => te.jobId === jobId && te.status !== 'Requested');
    jobEntries.forEach((te) => { totalHours += calcEntryHours(te); });
    const liveClocks = Object.values(tkState.activeClocks).filter((ac) => ac.jobId === jobId);
    liveClocks.forEach((ac) => { totalHours += getActiveClockHours(ac); });
    const logs = tkState.dailyLogs.filter((dl) => dl.jobId === jobId);
    return {
      jobId,
      totalHours: +totalHours.toFixed(2),
      entryCount: jobEntries.length,
      activeCount: liveClocks.length,
      dailyLogs: logs
    };
  }

  // =========================================================================
  // 8. SUPABASE MAPPERS, PAGINATED SYNC & REALTIME
  // =========================================================================
  async function fetchAllTkRows(sb, table, options = {}) {
    const pageSize = Math.max(100, Math.min(1000, Number(options.pageSize) || 1000));
    const maxRows = Number(options.maxRows) || 50000;
    const selectCols = options.select || '*';
    const keyCol = options.keyCol || 'id';
    const orders = Array.isArray(options.orders) ? options.orders : [];
    const applyFilter = typeof options.filter === 'function' ? options.filter : null;

    const buildQuery = (withCount) => {
      let q = sb.from(table).select(selectCols, withCount ? { count: 'exact' } : undefined);
      if (applyFilter) q = applyFilter(q);
      let hasKeyOrder = false;
      for (const ord of orders) {
        if (ord.column === keyCol) hasKeyOrder = true;
        const ordOpts = { ascending: ord.ascending !== false };
        if (typeof ord.nullsFirst === 'boolean') ordOpts.nullsFirst = ord.nullsFirst;
        q = q.order(ord.column, ordOpts);
      }
      if (!hasKeyOrder) q = q.order(keyCol, { ascending: true });
      return q;
    };

    const firstRes = await buildQuery(true).range(0, pageSize - 1);
    if (firstRes.error) return { data: null, error: firstRes.error };

    const firstBatch = Array.isArray(firstRes.data) ? firstRes.data : [];
    const totalCount = typeof firstRes.count === 'number' ? Math.min(firstRes.count, maxRows) : null;

    const collected = [];
    const seenKeys = new Set();
    const appendBatch = (rows) => {
      for (const row of rows) {
        if (row && row[keyCol] !== undefined && row[keyCol] !== null) {
          const k = String(row[keyCol]);
          if (seenKeys.has(k)) continue;
          seenKeys.add(k);
        }
        collected.push(row);
      }
    };

    appendBatch(firstBatch);
    if (firstBatch.length === 0) return { data: collected, error: null };
    if (totalCount !== null && firstBatch.length >= totalCount) {
      return { data: collected, error: null };
    }

    if (totalCount !== null) {
      const step = Math.max(1, firstBatch.length);
      const offsets = [];
      for (let from = firstBatch.length; from < totalCount; from += step) {
        offsets.push(from);
      }
      for (let i = 0; i < offsets.length; i += 4) {
        const slice = offsets.slice(i, i + 4);
        const pageResults = await Promise.all(
          slice.map((from) =>
            buildQuery(false).range(from, Math.min(from + step - 1, totalCount - 1))
          )
        );
        for (const res of pageResults) {
          if (res.error) return { data: null, error: res.error };
          appendBatch(Array.isArray(res.data) ? res.data : []);
        }
      }
      return { data: collected, error: null };
    }

    let from = firstBatch.length;
    let pages = 1;
    const maxPages = Math.ceil(maxRows / pageSize) + 5;
    while (pages < maxPages && collected.length < maxRows && firstBatch.length === pageSize) {
      pages++;
      const res = await buildQuery(false).range(from, from + pageSize - 1);
      if (res.error) return { data: null, error: res.error };
      const batch = Array.isArray(res.data) ? res.data : [];
      if (batch.length === 0) break;
      appendBatch(batch);
      from += batch.length;
      if (batch.length < pageSize) break;
    }

    return { data: collected, error: null };
  }

  function toDbTimeEntry(te) {
    return {
      id: te.id,
      employee_id: te.employeeId,
      work_date: te.date,
      start_time: te.startTime,
      end_time: te.endTime,
      unpaid_break_min: Number(te.unpaidBreakMin) || 0,
      paid_break_min: Number(te.paidBreakMin) || 0,
      pay_id: te.payId || 'REG',
      job_id: te.jobId,
      work_class_id: te.workClassId || null,
      cost_code_id: te.costCodeId || null,
      status: te.status || 'Draft',
      signed_by_emp: Boolean(te.signedByEmp),
      injury_reported: Boolean(te.injuryReported),
      injury_notes: te.injuryNotes || '',
      gps_in: te.gpsIn || null,
      notes: te.notes || '',
      punch_photos: normalizePunchPhotos(te.punchPhotos),
      version: Number(te.version) || 1,
      idempotency_key: te.idempotencyKey || te.id,
      updated_at: new Date().toISOString()
    };
  }

  function fromDbTimeEntry(r) {
    return {
      id: r.id,
      employeeId: r.employee_id,
      date: r.work_date,
      startTime: r.start_time,
      endTime: r.end_time,
      unpaidBreakMin: Number(r.unpaid_break_min) || 0,
      paidBreakMin: Number(r.paid_break_min) || 0,
      payId: r.pay_id === 'VAC' || r.pay_id === 'SICK' ? 'PTO' : (r.pay_id || 'REG'),
      jobId: r.job_id,
      workClassId: r.work_class_id || '',
      costCodeId: r.cost_code_id || '',
      status: r.status || 'Draft',
      signedByEmp: Boolean(r.signed_by_emp),
      injuryReported: Boolean(r.injury_reported),
      injuryNotes: r.injury_notes || '',
      gpsIn: r.gps_in || null,
      notes: r.notes || '',
      punchPhotos: normalizePunchPhotos(r.punch_photos),
      version: Number(r.version) || 1,
      idempotencyKey: r.idempotency_key || r.id,
      syncStatus: 'synced'
    };
  }

  function toDbActiveClock(ac) {
    return {
      employee_id: ac.employeeId,
      entry_id: ac.entryId,
      job_id: ac.jobId,
      work_class_id: ac.workClassId || null,
      cost_code_id: ac.costCodeId || null,
      clock_in_iso: ac.clockInIso,
      breaks: Array.isArray(ac.breaks) ? ac.breaks : [],
      on_break: Boolean(ac.onBreak),
      current_break_start: ac.currentBreakStart || null,
      current_break_paid: Boolean(ac.currentBreakPaid),
      gps_in: ac.gpsIn || null,
      punch_photos: normalizePunchPhotos(ac.punchPhotos),
      updated_at: new Date().toISOString()
    };
  }

  function fromDbActiveClock(r) {
    return {
      employeeId: r.employee_id,
      entryId: r.entry_id,
      jobId: r.job_id,
      workClassId: r.work_class_id || '',
      costCodeId: r.cost_code_id || '',
      clockInIso: r.clock_in_iso,
      breaks: Array.isArray(r.breaks) ? r.breaks : [],
      onBreak: Boolean(r.on_break),
      currentBreakStart: r.current_break_start || null,
      currentBreakPaid: Boolean(r.current_break_paid),
      gpsIn: r.gps_in || null,
      punchPhotos: normalizePunchPhotos(r.punch_photos)
    };
  }

  async function flushOutbox({ silent = true } = {}) {
    if (flushInFlight || !isAppOnline() || tkState.outbox.length === 0) return { ok: true, flushed: 0 };
    const sb = getSupabase();
    if (!sb) return { ok: false, flushed: 0 };

    flushInFlight = true;
    let flushed = 0;
    const remaining = [];

    try {
      for (let i = 0; i < tkState.outbox.length; i++) {
        const op = tkState.outbox[i];
        try {
          let err = null;
          if (op.type === 'UPSERT_ACTIVE_CLOCK') {
            const uploadedPunchPhotos = await uploadPunchPhotosToStorage(
              sb,
              op.clock.entryId || op.clock.employeeId,
              op.clock.punchPhotos
            );
            op.clock.punchPhotos = uploadedPunchPhotos;
            syncUploadedPunchPhotosIntoLocalState(op.clock.entryId, op.clock.employeeId, uploadedPunchPhotos);

            ({ error: err } = await sb.from('active_clocks').upsert(toDbActiveClock(op.clock), { onConflict: 'employee_id' }));
          } else if (op.type === 'DELETE_ACTIVE_CLOCK') {
            ({ error: err } = await sb.from('active_clocks').delete().eq('employee_id', op.employeeId));
          } else if (op.type === 'UPSERT_TIME_ENTRY') {
            const uploadedPunchPhotos = await uploadPunchPhotosToStorage(
              sb,
              op.entry.id,
              op.entry.punchPhotos
            );
            op.entry.punchPhotos = uploadedPunchPhotos;
            syncUploadedPunchPhotosIntoLocalState(op.entry.id, op.entry.employeeId, uploadedPunchPhotos);

            ({ error: err } = await sb.from('time_entries').upsert(toDbTimeEntry(op.entry), { onConflict: 'id' }));
            if (!err) {
              const local = tkState.timeEntries.find((t) => t.id === op.entry.id);
              if (local) local.syncStatus = 'synced';
            }
          } else if (op.type === 'DELETE_TIME_ENTRY') {
            ({ error: err } = await sb.from('time_entries').delete().eq('id', op.entryId));
            if (!err && Array.isArray(op.storagePaths) && op.storagePaths.length > 0) {
              try {
                await sb.storage.from(PUNCH_PHOTO_BUCKET).remove(op.storagePaths);
              } catch (stErr) {
                console.warn('[Timekeeping] Punch photo cleanup skipped:', stErr?.message || stErr);
              }
            }
          } else if (op.type === 'UPSERT_DAILY_LOG') {
            const uploadedPhotos = await uploadDailyLogPhotosToStorage(sb, op.log);
            op.log.photos = uploadedPhotos;

            const localLog = tkState.dailyLogs.find((dl) => dl.id === op.log.id);
            if (localLog) localLog.photos = uploadedPhotos;

            ({ error: err } = await sb.from('daily_logs').upsert({
              id: op.log.id,
              log_date: op.log.date,
              job_id: op.log.jobId,
              author_id: op.log.authorId || null,
              author: op.log.author,
              weather: op.log.weather || '',
              crew_count: Number(op.log.crewCount) || 1,
              concrete_yards: Number(op.log.concreteYards) || 0,
              notes: op.log.notes || '',
              photos: uploadedPhotos
            }, { onConflict: 'id' }));
          } else if (op.type === 'DELETE_DAILY_LOG') {
            ({ error: err } = await sb.from('daily_logs').delete().eq('id', op.logId));
            if (!err && Array.isArray(op.storagePaths) && op.storagePaths.length > 0) {
              try {
                await sb.storage.from(DAILY_LOG_PHOTO_BUCKET).remove(op.storagePaths);
              } catch (stErr) {
                console.warn('[Timekeeping] Storage photo cleanup skipped:', stErr?.message || stErr);
              }
            }
          } else if (op.type === 'DELETE_LOG_PHOTOS') {
            if (Array.isArray(op.storagePaths) && op.storagePaths.length > 0) {
              try {
                await sb.storage.from(DAILY_LOG_PHOTO_BUCKET).remove(op.storagePaths);
              } catch (stErr) {
                console.warn('[Timekeeping] Removed photo cleanup skipped:', stErr?.message || stErr);
              }
            }
          } else if (op.type === 'UPSERT_SUPERVISOR_CREW') {
            ({ error: err } = await sb.from('supervisor_crews').upsert({
              supervisor_id: op.supervisorId,
              member_ids: op.memberIds,
              updated_at: new Date().toISOString()
            }, { onConflict: 'supervisor_id' }));
          } else if (op.type === 'UPDATE_EMPLOYEE') {
            if (typeof window.actUpdateEmployee === 'function') {
              const res = await window.actUpdateEmployee(op.empId, op.patch);
              if (!res.ok) err = new Error(res.error || 'Employee update RPC failed');
            } else {
              err = new Error('Employee update RPC helper unavailable');
            }
          } else if (op.type === 'UPDATE_JOB') {
            if (typeof window.actUpdateJob === 'function') {
              const res = await window.actUpdateJob(op.jobId, op.patch);
              if (!res.ok) err = new Error(res.error || 'Job update RPC failed');
            } else {
              err = new Error('Job update RPC helper unavailable');
            }
          } else if (op.type === 'UPSERT_WORK_CLASS') {
            ({ error: err } = await sb.from('work_classifications').upsert({
              id: op.wc.id,
              code: op.wc.code,
              name: op.wc.name,
              updated_at: new Date().toISOString()
            }, { onConflict: 'id' }));
          } else if (op.type === 'DELETE_WORK_CLASS') {
            ({ error: err } = await sb.from('work_classifications').delete().eq('id', op.wcId));
          } else if (op.type === 'UPSERT_RULES') {
            ({ error: err } = await sb.from('app_settings').upsert({
              id: RULES_SETTINGS_ID,
              ocr_api_key: JSON.stringify(op.rules),
              updated_at: new Date().toISOString()
            }, { onConflict: 'id' }));
          } else if (op.type === 'UPSERT_AUDIT') {
            ({ error: err } = await sb.from('time_audit_logs').upsert(op.row, { onConflict: 'id' }));
          }

          if (err) throw err;
          flushed += 1;
        } catch (opErr) {
          console.warn('[Timekeeping] Outbox op deferred:', op.type, opErr?.message || opErr);
          remaining.push(op);
        }
      }

      tkState.outbox = remaining;
      if (flushed > 0) {
        tkState.lastSyncedAt = new Date().toISOString();
        await persistLocal();
        emitChange();
        if (!silent) notify(`Synced ${flushed} queued time update(s)`, false);
      }
      return { ok: remaining.length === 0, flushed };
    } finally {
      flushInFlight = false;
    }
  }

  async function syncFromSupabase({ includeAll = true } = {}) {
    const sb = getSupabase();
    if (!sb || !isAppOnline()) return false;
    if (tkState.outbox.length > 0) {
      await flushOutbox({ silent: true });
    }

    tkState.syncing = true;
    try {
      const pendingEntryIds = new Set(
        tkState.outbox
          .filter((o) => o.type === 'UPSERT_TIME_ENTRY' && o.entry)
          .map((o) => o.entry.id)
      );
      const pendingDeletedEntryIds = new Set(
        tkState.outbox
          .filter((o) => o.type === 'DELETE_TIME_ENTRY' && o.entryId)
          .map((o) => o.entryId)
      );
      const pendingClockEmps = new Set(
        tkState.outbox
          .filter((o) => o.type === 'UPSERT_ACTIVE_CLOCK' || o.type === 'DELETE_ACTIVE_CLOCK')
          .map((o) => o.employeeId || o.clock?.employeeId)
      );
      const pendingLogIds = new Set(
        tkState.outbox
          .filter((o) => o.type === 'UPSERT_DAILY_LOG' && o.log)
          .map((o) => o.log.id)
      );
      const pendingDeletedLogIds = new Set(
        tkState.outbox
          .filter((o) => o.type === 'DELETE_DAILY_LOG' && o.logId)
          .map((o) => o.logId)
      );

      const calls = [
        fetchAllTkRows(sb, 'active_clocks', {
          keyCol: 'employee_id',
          orders: [{ column: 'employee_id', ascending: true }]
        }),
        fetchAllTkRows(sb, 'time_entries', {
          keyCol: 'id',
          orders: [
            { column: 'work_date', ascending: false, nullsFirst: false },
            { column: 'start_time', ascending: false, nullsFirst: false }
          ]
        })
      ];

      if (includeAll) {
        calls.push(
          fetchAllTkRows(sb, 'work_classifications', {
            keyCol: 'id',
            orders: [{ column: 'code', ascending: true }]
          }),
          fetchAllTkRows(sb, 'daily_logs', {
            keyCol: 'id',
            orders: [
              { column: 'log_date', ascending: false, nullsFirst: false },
              { column: 'created_at', ascending: false, nullsFirst: false }
            ]
          }),
          fetchAllTkRows(sb, 'supervisor_crews', {
            keyCol: 'supervisor_id',
            orders: [{ column: 'supervisor_id', ascending: true }]
          }),
          sb.from('app_settings').select('ocr_api_key').eq('id', RULES_SETTINGS_ID).maybeSingle()
        );
      }

      const results = await Promise.all(calls);
      const [clocksRes, entriesRes, wcRes, logsRes, crewsRes, rulesRes] = results;

      if (!clocksRes.error && Array.isArray(clocksRes.data)) {
        const nextClocks = {};
        clocksRes.data.forEach((r) => {
          nextClocks[r.employee_id] = fromDbActiveClock(r);
        });
        pendingClockEmps.forEach((eid) => {
          if (tkState.activeClocks[eid]) nextClocks[eid] = tkState.activeClocks[eid];
          else delete nextClocks[eid];
        });
        tkState.activeClocks = nextClocks;
      }

      if (!entriesRes.error && Array.isArray(entriesRes.data)) {
        const merged = new Map();
        entriesRes.data.forEach((r) => {
          if (pendingDeletedEntryIds.has(r.id)) return;
          const item = fromDbTimeEntry(r);
          merged.set(item.id, item);
        });
        tkState.timeEntries.forEach((localTe) => {
          if (pendingEntryIds.has(localTe.id)) merged.set(localTe.id, localTe);
        });
        tkState.timeEntries = Array.from(merged.values());
        sortTimeEntriesInPlace();
      }

      if (includeAll) {
        if (wcRes && !wcRes.error && Array.isArray(wcRes.data) && wcRes.data.length > 0) {
          tkState.workClassifications = wcRes.data.map((w) => ({ id: w.id, code: w.code, name: w.name }));
        }
        if (logsRes && !logsRes.error && Array.isArray(logsRes.data)) {
          const mergedLogs = new Map();
          logsRes.data.forEach((r) => {
            if (pendingDeletedLogIds.has(r.id)) return;
            mergedLogs.set(r.id, {
              id: r.id,
              date: r.log_date,
              jobId: r.job_id,
              authorId: r.author_id || '',
              author: r.author || '',
              weather: r.weather || '',
              crewCount: Number(r.crew_count) || 1,
              concreteYards: Number(r.concrete_yards) || 0,
              notes: r.notes || '',
              photos: normalizeDailyLogPhotos(r.photos),
              createdAt: r.created_at || ''
            });
          });
          tkState.dailyLogs.forEach((localLog) => {
            if (pendingLogIds.has(localLog.id) && !pendingDeletedLogIds.has(localLog.id)) {
              mergedLogs.set(localLog.id, localLog);
            }
          });
          tkState.dailyLogs = Array.from(mergedLogs.values());
          sortDailyLogsInPlace();
        }
        if (crewsRes && !crewsRes.error && Array.isArray(crewsRes.data)) {
          const map = {};
          crewsRes.data.forEach((r) => {
            map[r.supervisor_id] = Array.isArray(r.member_ids) ? r.member_ids : [];
          });
          tkState.supervisorCrews = map;
        }
        if (rulesRes && !rulesRes.error && rulesRes.data?.ocr_api_key) {
          try {
            const parsed = JSON.parse(rulesRes.data.ocr_api_key);
            tkState.rules = {
              ...DEFAULT_RULES,
              ...parsed,
              ptoPolicy: { ...DEFAULT_RULES.ptoPolicy, ...(parsed.ptoPolicy || {}) }
            };
          } catch {}
        }
      }

      tkState.lastSyncedAt = new Date().toISOString();
      await persistLocal();
      emitChange();
      return true;
    } catch (err) {
      console.warn('[Timekeeping] Supabase pull skipped/error:', err?.message || err);
      return false;
    } finally {
      tkState.syncing = false;
    }
  }

  function subscribeRealtime() {
    const sb = getSupabase();
    if (!sb || realtimeChannel) return;
    try {
      const schedulePull = () => {
        clearTimeout(realtimePullTimer);
        realtimePullTimer = setTimeout(() => syncFromSupabase({ includeAll: false }), 350);
      };
      realtimeChannel = sb
        .channel('act-timekeeping-live')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'active_clocks' }, schedulePull)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'time_entries' }, schedulePull)
        .subscribe();
    } catch {}
  }

  // =========================================================================
  // 9. PUNCHING, CREW ROSTER, TIMECARD, PTO, DAILY LOG & SETUP MUTATIONS
  // =========================================================================
  function captureGpsNonBlocking() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve(null);
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; resolve(null); } }, 1800);
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            lat: +pos.coords.latitude.toFixed(5),
            lng: +pos.coords.longitude.toFixed(5),
            accuracyM: Math.round(pos.coords.accuracy || 0)
          });
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(null);
        },
        { enableHighAccuracy: false, timeout: 1600, maximumAge: 120000 }
      );
    });
  }

  async function clockIn(empId, { jobId, workClassId = '', costCodeId = '', atIso = null, punchPhoto = null }) {
    let punchDate = new Date();
    const isBackdated = Boolean(atIso);

    if (isBackdated) {
      const tsCheck = validateCrewActionTimestamp([empId], 'clock_in_at', atIso);
      if (!tsCheck.ok) return { ok: false, error: tsCheck.error };
      punchDate = tsCheck.date;
    }

    if (requiresSelfClockPhoto() && !punchPhoto) {
      return { ok: false, error: 'A verification photo is required to clock in.' };
    }

    const normCc = normalizeCustomCostCode(jobId, costCodeId);
    const check = validateHierarchy({ jobId, workClassId, costCodeId: normCc });
    if (!check.ok) {
      return { ok: false, error: check.errors[0] };
    }
    const gps = isBackdated ? null : await captureGpsNonBlocking();
    const punchPhotos = punchPhoto
      ? normalizePunchPhotos([{ ...punchPhoto, kind: 'clock_in' }])
      : [];

    const clockObj = {
      employeeId: empId,
      entryId: makeId('TE'),
      jobId,
      workClassId: check.job.is_prevailing_wage ? workClassId : '',
      costCodeId: normCc || '',
      clockInIso: punchDate.toISOString(),
      breaks: [],
      onBreak: false,
      currentBreakStart: null,
      currentBreakPaid: false,
      gpsIn: gps,
      punchPhotos
    };
    tkState.activeClocks[empId] = clockObj;
    queueOutboxOp({ type: 'UPSERT_ACTIVE_CLOCK', clock: { ...clockObj, punchPhotos: [...punchPhotos] } });
    recordAudit(
      empId,
      isBackdated ? 'CLOCK_IN_AT' : 'CLOCK_IN',
      `Clocked in on ${check.job.name}${isBackdated ? ` (set to ${formatStampShort(punchDate)})` : ''}${punchPhotos.length ? ' (Photo Verified)' : ''}`
    );
    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true, clock: clockObj };
  }

  async function startBreak(empId, paid = false, { atIso = null } = {}) {
    const ac = tkState.activeClocks[empId];
    if (!ac || ac.onBreak) return false;

    const isBackdated = Boolean(atIso);
    let brkStartD = new Date();
    if (isBackdated) {
      const tsCheck = validateCrewActionTimestamp([empId], 'start_break_at', atIso);
      if (!tsCheck.ok) {
        notify(tsCheck.error, true);
        return false;
      }
      brkStartD = tsCheck.date;
    }

    ac.onBreak = true;
    ac.currentBreakStart = brkStartD.toISOString();
    ac.currentBreakPaid = Boolean(paid);
    queueOutboxOp({
      type: 'UPSERT_ACTIVE_CLOCK',
      clock: { ...ac, punchPhotos: normalizePunchPhotos(ac.punchPhotos) }
    });
    if (isBackdated) {
      recordAudit(
        empId,
        'START_BREAK_AT',
        `Started ${paid ? 'paid' : 'unpaid'} break (set to ${formatStampShort(brkStartD)})`
      );
    }
    await persistLocal();
    emitChange();
    flushOutbox();
    return true;
  }

  async function endBreak(empId, { punchPhoto = null, atIso = null } = {}) {
    const ac = tkState.activeClocks[empId];
    if (!ac || !ac.onBreak) return null;

    const isBackdated = Boolean(atIso);
    let endD = new Date();
    if (isBackdated) {
      const tsCheck = validateCrewActionTimestamp([empId], 'end_break_at', atIso);
      if (!tsCheck.ok) {
        notify(tsCheck.error, true);
        return null;
      }
      endD = tsCheck.date;
    }

    if (requiresSelfClockPhoto() && !punchPhoto) {
      notify('A verification photo is required to end your break.', true);
      return null;
    }

    const mins = Math.max(1, Math.round((endD.getTime() - new Date(ac.currentBreakStart).getTime()) / 60000));
    ac.breaks = Array.isArray(ac.breaks) ? ac.breaks : [];
    ac.breaks.push({
      start: ac.currentBreakStart,
      end: endD.toISOString(),
      minutes: mins,
      paid: Boolean(ac.currentBreakPaid)
    });
    ac.onBreak = false;
    ac.currentBreakStart = null;
    ac.currentBreakPaid = false;

    const existingPhotos = normalizePunchPhotos(ac.punchPhotos);
    if (punchPhoto) {
      const normalizedNew = normalizePunchPhotos([{ ...punchPhoto, kind: 'end_break' }]);
      existingPhotos.push(...normalizedNew);
    }
    ac.punchPhotos = existingPhotos;

    queueOutboxOp({
      type: 'UPSERT_ACTIVE_CLOCK',
      clock: { ...ac, punchPhotos: [...existingPhotos] }
    });
    if (isBackdated || punchPhoto) {
      recordAudit(
        empId,
        isBackdated ? 'END_BREAK_AT' : 'END_BREAK',
        `Ended break (${mins}m${isBackdated ? `, set to ${formatStampShort(endD)}` : ''}${punchPhoto ? ', Photo Verified' : ''})`
      );
    }
    await persistLocal();
    emitChange();
    flushOutbox();
    return mins;
  }

  async function clockOut(empId, { injuryReported = false, injuryNotes = '', notes = '', signed = true, atIso = null } = {}) {
    const ac = tkState.activeClocks[empId];
    if (!ac) return null;

    const isBackdated = Boolean(atIso);
    let endD = new Date();
    if (isBackdated) {
      const tsCheck = validateCrewActionTimestamp([empId], 'clock_out_at', atIso);
      if (!tsCheck.ok) {
        notify(tsCheck.error, true);
        return null;
      }
      endD = tsCheck.date;
    }

    const closedBreaks = (ac.breaks || []).filter((b) => {
      if (!b.start) return true;
      return new Date(b.start).getTime() < endD.getTime();
    });

    if (ac.onBreak && ac.currentBreakStart) {
      const brkStartMs = new Date(ac.currentBreakStart).getTime();
      if (endD.getTime() > brkStartMs) {
        const mins = Math.max(1, Math.round((endD.getTime() - brkStartMs) / 60000));
        closedBreaks.push({
          start: ac.currentBreakStart,
          end: endD.toISOString(),
          minutes: mins,
          paid: Boolean(ac.currentBreakPaid)
        });
      }
    }

    const startD = new Date(ac.clockInIso);
    if (!isBackdated &&
        formatIsoDateLocal(startD) === formatIsoDateLocal(endD) &&
        startD.getHours() === endD.getHours() &&
        startD.getMinutes() === endD.getMinutes()) {
      endD.setMinutes(endD.getMinutes() + 1);
    }

    const startTime = `${pad2(startD.getHours())}:${pad2(startD.getMinutes())}`;
    const endTime = `${pad2(endD.getHours())}:${pad2(endD.getMinutes())}`;
    const unpaidBreakMin = closedBreaks.filter((b) => !b.paid).reduce((s, b) => s + (Number(b.minutes) || 0), 0);
    const paidBreakMin = closedBreaks.filter((b) => b.paid).reduce((s, b) => s + (Number(b.minutes) || 0), 0);
    const punchPhotos = normalizePunchPhotos(ac.punchPhotos);

    const entry = {
      id: ac.entryId || makeId('TE'),
      employeeId: empId,
      date: formatIsoDateLocal(startD),
      startTime,
      endTime,
      unpaidBreakMin,
      paidBreakMin,
      payId: 'REG',
      jobId: ac.jobId,
      workClassId: ac.workClassId || '',
      costCodeId: ac.costCodeId || '',
      status: signed ? 'Signed' : 'Draft',
      signedByEmp: Boolean(signed),
      injuryReported: Boolean(injuryReported),
      injuryNotes: injuryNotes || '',
      gpsIn: ac.gpsIn || null,
      notes: notes || (injuryReported ? `INJURY REPORTED: ${injuryNotes}` : ''),
      punchPhotos,
      version: 1,
      idempotencyKey: makeId('IDEM'),
      syncStatus: isAppOnline() ? 'synced' : 'pending'
    };

    tkState.timeEntries.unshift(entry);
    sortTimeEntriesInPlace();
    delete tkState.activeClocks[empId];

    queueOutboxOp({ type: 'UPSERT_TIME_ENTRY', entry: { ...entry, punchPhotos: [...punchPhotos] } });
    queueOutboxOp({ type: 'DELETE_ACTIVE_CLOCK', employeeId: empId });
    recordAudit(
      entry.id,
      isBackdated ? 'CLOCK_OUT_AT' : 'CLOCK_OUT',
      `Clocked out ${startTime}–${endTime}${isBackdated ? ` (set to ${formatStampShort(endD)})` : ''}${injuryReported ? ' (INJURY FLAGGED)' : ''}`
    );
    await persistLocal();
    emitChange();
    flushOutbox();
    return entry;
  }

  async function switchJobCode(empId, payload, note = 'Job / Cost Code switch') {
    const atIso = payload?.atIso || null;
    if (atIso) {
      const tsCheck = validateCrewActionTimestamp([empId], 'switch_at', atIso);
      if (!tsCheck.ok) return { ok: false, error: tsCheck.error };
    }

    if (requiresSelfClockPhoto() && !payload?.punchPhoto) {
      return { ok: false, error: 'A verification photo is required to clock into the new job.' };
    }

    const normPayload = {
      ...payload,
      atIso,
      costCodeId: normalizeCustomCostCode(payload.jobId, payload.costCodeId)
    };
    const check = validateHierarchy(normPayload);
    if (!check.ok) return { ok: false, error: check.errors[0] };

    const closed = await clockOut(empId, { notes: note, signed: false, atIso });
    if (!closed) {
      return { ok: false, error: 'Could not close current shift for switch.' };
    }
    return clockIn(empId, normPayload);
  }

  // Multi-day or single-day PTO creation & Employee PTO Requests (8h/day default, 40h/wk cap)
  async function submitPtoBatch({
    employeeId,
    startDate,
    endDate = '',
    multiDay = false,
    skipWeekends = true,
    customSingleDayHours = null,
    notes = '',
    isRequest = false
  }) {
    const activeEmp = getActiveEmployee();
    const targetEmpId = isRequest ? (activeEmp?.id || employeeId) : employeeId;

    if (!isRequest && !canManageCrewTime()) {
      return { ok: false, error: 'Only supervisors or admins can directly add PTO. Use Request PTO instead.' };
    }
    if (isRequest && !canManageCrewTime() && targetEmpId !== activeEmp?.id) {
      return { ok: false, error: 'You can only submit PTO requests for yourself.' };
    }

    const plan = planPtoEntries({
      employeeId: targetEmpId,
      startDate,
      endDate,
      multiDay,
      skipWeekends,
      customSingleDayHours
    });
    if (!plan.ok) return plan;

    const billableDays = plan.days.filter((d) => d.plannedHours > 0);
    if (billableDays.length === 0) {
      const hitWeekCap = plan.days.some((d) => d.weekRemainingBefore <= 0.001);
      return {
        ok: false,
        error: hitWeekCap
          ? 'Already at or above 40.00 combined hours for the selected week(s) — no PTO room remaining.'
          : 'No PTO hours to add (selected day(s) already have 8.00+ hours recorded).'
      };
    }

    const defaultJobId = getJobs(false)[0]?.id || 'PTO';
    const cleanNote = String(notes || '').trim();
    const createdEntries = [];

    for (const d of billableDays) {
      const win = hoursToPtoWindow(d.plannedHours);
      const entry = {
        id: makeId('TE'),
        employeeId: targetEmpId,
        date: d.date,
        startTime: win.startTime,
        endTime: win.endTime,
        unpaidBreakMin: 0,
        paidBreakMin: 0,
        payId: 'PTO',
        jobId: defaultJobId,
        workClassId: '',
        costCodeId: '',
        status: isRequest ? 'Requested' : 'Draft',
        signedByEmp: Boolean(isRequest),
        injuryReported: false,
        injuryNotes: '',
        gpsIn: null,
        notes: cleanNote || (isRequest ? 'PTO Request' : 'PTO'),
        punchPhotos: [],
        version: 1,
        idempotencyKey: makeId('IDEM'),
        syncStatus: isAppOnline() ? 'synced' : 'pending'
      };
      tkState.timeEntries.unshift(entry);
      queueOutboxOp({ type: 'UPSERT_TIME_ENTRY', entry: { ...entry } });
      createdEntries.push(entry);
    }

    sortTimeEntriesInPlace();
    const empName = findEmployee(targetEmpId)?.full_name || targetEmpId;
    const rangeLabel = billableDays.length === 1
      ? billableDays[0].date
      : `${billableDays[0].date} to ${billableDays[billableDays.length - 1].date} (${billableDays.length} days)`;

    recordAudit(
      createdEntries[0].id,
      isRequest ? 'PTO_REQUEST' : 'PTO_ADD',
      `${isRequest ? 'Requested' : 'Added'} ${plan.totalPlannedHours.toFixed(2)}h PTO for ${empName} (${rangeLabel})${plan.anyCappedByWeek ? ' [40h/wk capped]' : ''}`
    );

    await persistLocal();
    emitChange();
    flushOutbox();

    return {
      ok: true,
      entries: createdEntries,
      totalHours: plan.totalPlannedHours,
      cappedByWeek: plan.anyCappedByWeek
    };
  }

  async function approvePtoRequest(entryId) {
    if (!canManageCrewTime()) {
      return { ok: false, error: 'Only supervisors or admins can approve PTO requests.' };
    }
    const entry = tkState.timeEntries.find((t) => t.id === entryId);
    if (!entry || entry.status !== 'Requested') {
      return { ok: false, error: 'Pending PTO request not found.' };
    }

    const hrs = calcEntryHours(entry);
    const wk = getEmployeeWeekHours(entry.employeeId, entry.date, entry.id);
    if (wk.combinedHours + hrs > PTO_WEEKLY_COMBINED_CAP + 0.001) {
      return {
        ok: false,
        error: `Cannot approve: would exceed 40.00 combined hours for ${wk.bounds.label} (currently ${wk.combinedHours.toFixed(2)}h; max ${wk.remainingPtoRoom.toFixed(2)}h PTO allowed). Edit hours first.`
      };
    }

    entry.status = 'Approved';
    entry.version = (Number(entry.version) || 1) + 1;
    tkState.outbox = tkState.outbox.filter(
      (o) => !(o.type === 'UPSERT_TIME_ENTRY' && o.entry?.id === entry.id)
    );
    queueOutboxOp({ type: 'UPSERT_TIME_ENTRY', entry: { ...entry } });
    recordAudit(entry.id, 'APPROVE_PTO', `Approved ${hrs.toFixed(2)}h PTO request (${entry.date})`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true, entry };
  }

  async function declinePtoRequest(entryId, reason = '') {
    if (!canManageCrewTime()) {
      return { ok: false, error: 'Only supervisors or admins can decline PTO requests.' };
    }
    const idx = tkState.timeEntries.findIndex((t) => t.id === entryId);
    if (idx === -1) return { ok: false, error: 'PTO request not found.' };
    const target = tkState.timeEntries[idx];
    if (target.status !== 'Requested' || !isPtoPayId(target.payId)) {
      return { ok: false, error: 'Only pending PTO requests can be declined.' };
    }

    tkState.timeEntries.splice(idx, 1);
    tkState.outbox = tkState.outbox.filter(
      (o) => !(o.type === 'UPSERT_TIME_ENTRY' && o.entry?.id === entryId)
    );
    queueOutboxOp({ type: 'DELETE_TIME_ENTRY', entryId, storagePaths: [] });
    recordAudit(
      entryId,
      'DECLINE_PTO',
      `Declined PTO request (${target.date})${reason ? `: ${reason}` : ''}`
    );
    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true };
  }

  async function addManualEntry(data) {
    if (!canManageCrewTime()) {
      return { ok: false, error: 'Only supervisors or admins can add manual time entries.' };
    }

    const payId = data.payId === 'PTO' ? 'PTO' : 'REG';
    const workDate = data.date || formatIsoDateLocal(new Date());
    let jobId = data.jobId || '';
    let workClassId = data.workClassId || '';
    let costCodeId = normalizeCustomCostCode(jobId, data.costCodeId || '');

    if (payId !== 'PTO') {
      const check = validateHierarchy({ jobId, workClassId, costCodeId });
      if (!check.ok) return { ok: false, error: check.errors[0] };
      if (!check.job.is_prevailing_wage) workClassId = '';
    } else {
      if (!jobId) {
        jobId = getJobs(false)[0]?.id || 'PTO';
        workClassId = '';
        costCodeId = '';
      }
      const reqHrs = calcEntryHours({
        startTime: data.startTime || '08:00',
        endTime: data.endTime || '16:00',
        payId: 'PTO',
        unpaidBreakMin: 0
      });
      const wk = getEmployeeWeekHours(data.employeeId, workDate);
      if (reqHrs <= 0) {
        return { ok: false, error: 'PTO hours must be greater than 0.' };
      }
      if (wk.combinedHours + reqHrs > PTO_WEEKLY_COMBINED_CAP + 0.001) {
        return {
          ok: false,
          error: `PTO is capped at 40.00 combined hours/week (${wk.combinedHours.toFixed(2)}h already logged; max ${wk.remainingPtoRoom.toFixed(2)}h PTO remaining).`
        };
      }
    }

    const entry = {
      id: makeId('TE'),
      employeeId: data.employeeId,
      date: workDate,
      startTime: data.startTime || (payId === 'PTO' ? '08:00' : '07:00'),
      endTime: data.endTime || (payId === 'PTO' ? '16:00' : '15:30'),
      unpaidBreakMin: payId === 'PTO' ? 0 : Math.max(0, Number(data.unpaidBreakMin) || 0),
      paidBreakMin: 0,
      payId,
      jobId,
      workClassId,
      costCodeId,
      status: 'Draft',
      signedByEmp: false,
      injuryReported: false,
      injuryNotes: '',
      gpsIn: null,
      notes: (data.notes || '').trim(),
      punchPhotos: [],
      version: 1,
      idempotencyKey: makeId('IDEM'),
      syncStatus: isAppOnline() ? 'synced' : 'pending'
    };

    tkState.timeEntries.unshift(entry);
    sortTimeEntriesInPlace();
    queueOutboxOp({ type: 'UPSERT_TIME_ENTRY', entry });
    recordAudit(entry.id, 'CREATE', `Added manual ${payId} entry (${calcEntryHours(entry).toFixed(2)}h)`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true, entry };
  }

  async function updateTimeEntry(entryId, updates, reason) {
    if (!canManageCrewTime()) {
      return { ok: false, error: 'Only supervisors or admins can edit timecards.' };
    }

    const entry = tkState.timeEntries.find((t) => t.id === entryId);
    if (!entry) return { ok: false, error: 'Time entry not found.' };
    if (entry.status === 'Locked') return { ok: false, error: 'Locked entries cannot be edited.' };

    const nextEmpId = updates.employeeId || entry.employeeId;
    const nextDate = updates.date || entry.date;
    const nextPay = updates.payId === 'PTO' ? 'PTO' : 'REG';
    const nextJobId = updates.jobId || entry.jobId;
    const nextCcId = normalizeCustomCostCode(nextJobId, updates.costCodeId);
    let nextWcId = updates.workClassId || '';
    let nextStart = updates.startTime || entry.startTime;
    let nextEnd = updates.endTime || entry.endTime;

    if (nextPay !== 'PTO') {
      const check = validateHierarchy({
        jobId: nextJobId,
        workClassId: nextWcId,
        costCodeId: nextCcId
      });
      if (!check.ok) return { ok: false, error: check.errors[0] };
      if (!check.job.is_prevailing_wage) nextWcId = '';
    } else {
      nextWcId = '';
      if (updates.ptoHours !== undefined && updates.ptoHours !== null && updates.ptoHours !== '') {
        const hrsNum = Math.max(0, +Number(updates.ptoHours).toFixed(2));
        if (hrsNum <= 0) return { ok: false, error: 'PTO hours must be greater than 0.' };
        const win = hoursToPtoWindow(hrsNum);
        nextStart = win.startTime;
        nextEnd = win.endTime;
      }
      const nextHrs = calcEntryHours({ startTime: nextStart, endTime: nextEnd, payId: 'PTO', unpaidBreakMin: 0 });
      const wk = getEmployeeWeekHours(nextEmpId, nextDate, entry.id);
      if (wk.combinedHours + nextHrs > PTO_WEEKLY_COMBINED_CAP + 0.001) {
        return {
          ok: false,
          error: `PTO is capped at 40.00 combined hours/week (${wk.combinedHours.toFixed(2)}h already logged; max ${wk.remainingPtoRoom.toFixed(2)}h PTO allowed).`
        };
      }
    }

    Object.assign(entry, {
      employeeId: nextEmpId,
      date: nextDate,
      startTime: nextStart,
      endTime: nextEnd,
      unpaidBreakMin: nextPay === 'PTO' ? 0 : Math.max(0, Number(updates.unpaidBreakMin) || 0),
      payId: nextPay,
      jobId: nextJobId,
      workClassId: nextWcId,
      costCodeId: nextPay === 'PTO' ? '' : (nextCcId || ''),
      notes: updates.notes != null ? String(updates.notes).trim() : entry.notes,
      version: (Number(entry.version) || 1) + 1,
      syncStatus: isAppOnline() ? 'synced' : 'pending'
    });

    sortTimeEntriesInPlace();
    tkState.outbox = tkState.outbox.filter(
      (o) => !(o.type === 'UPSERT_TIME_ENTRY' && o.entry?.id === entry.id)
    );
    queueOutboxOp({
      type: 'UPSERT_TIME_ENTRY',
      entry: { ...entry, punchPhotos: normalizePunchPhotos(entry.punchPhotos) }
    });
    recordAudit(entry.id, 'EDIT', `Edited timecard: ${reason || 'Adjusted hours'}`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true, entry };
  }

  async function setEntryStatus(entryId, nextStatus) {
    const entry = tkState.timeEntries.find((t) => t.id === entryId);
    if (!entry) return false;
    if (entry.status === 'Requested' && nextStatus === 'Approved') {
      const res = await approvePtoRequest(entryId);
      if (!res.ok) {
        notify(res.error, true);
        return false;
      }
      return true;
    }
    entry.status = nextStatus;
    if (nextStatus === 'Signed') entry.signedByEmp = true;
    entry.version = (Number(entry.version) || 1) + 1;
    tkState.outbox = tkState.outbox.filter(
      (o) => !(o.type === 'UPSERT_TIME_ENTRY' && o.entry?.id === entry.id)
    );
    queueOutboxOp({
      type: 'UPSERT_TIME_ENTRY',
      entry: { ...entry, punchPhotos: normalizePunchPhotos(entry.punchPhotos) }
    });
    recordAudit(entry.id, nextStatus.toUpperCase(), `Timecard marked ${nextStatus}`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return true;
  }

  async function bulkAdvanceStatus(weekOffset, fromStatus, toStatus) {
    if (!canManageCrewTime()) return 0;
    const targets = getEntriesForWeek(weekOffset).filter((te) => te.status === fromStatus);
    if (targets.length === 0) return 0;
    targets.forEach((te) => {
      te.status = toStatus;
      te.version = (Number(te.version) || 1) + 1;
      tkState.outbox = tkState.outbox.filter(
        (o) => !(o.type === 'UPSERT_TIME_ENTRY' && o.entry?.id === te.id)
      );
      queueOutboxOp({
        type: 'UPSERT_TIME_ENTRY',
        entry: { ...te, punchPhotos: normalizePunchPhotos(te.punchPhotos) }
      });
    });
    recordAudit('BULK', toStatus.toUpperCase(), `Bulk moved ${targets.length} entries to ${toStatus}`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return targets.length;
  }

  async function deleteTimeEntry(entryId, reason = '') {
    if (getEffectiveRole() !== 'admin') return false;
    const idx = tkState.timeEntries.findIndex((t) => t.id === entryId);
    if (idx === -1) return false;
    const target = tkState.timeEntries[idx];
    if (target.status === 'Locked') return false;

    const storagePaths = normalizePunchPhotos(target.punchPhotos)
      .map((p) => p.storagePath)
      .filter(Boolean);

    tkState.timeEntries.splice(idx, 1);
    tkState.outbox = tkState.outbox.filter(
      (o) => !(o.type === 'UPSERT_TIME_ENTRY' && o.entry?.id === entryId)
    );
    queueOutboxOp({ type: 'DELETE_TIME_ENTRY', entryId, storagePaths });
    recordAudit(entryId, 'DELETE', reason || 'Deleted time entry');
    await persistLocal();
    emitChange();
    flushOutbox();
    return true;
  }

  function getSupervisorCrewIds(supId = getActiveEmployee()?.id) {
    if (!supId) return [];
    const saved = tkState.supervisorCrews[supId];
    if (Array.isArray(saved)) return saved;
    return getEmployees(true).slice(0, 6).map((e) => e.id);
  }

  async function saveSupervisorCrew(supId, memberIds) {
    const clean = Array.from(new Set(Array.isArray(memberIds) ? memberIds : []));
    tkState.supervisorCrews[supId] = clean;
    queueOutboxOp({ type: 'UPSERT_SUPERVISOR_CREW', supervisorId: supId, memberIds: clean });
    await persistLocal();
    emitChange();
    flushOutbox();
  }

  async function addDailyLog({ date, jobId, authorId, author, weather, crewCount, concreteYards, notes, photos = [] }) {
    const cleanNotes = String(notes || '').trim();
    const cleanPhotos = normalizeDailyLogPhotos(photos);
    if (!cleanNotes && cleanPhotos.length === 0) return null;
    if (!jobId || jobId === NOT_LISTED_JOB_ID || (isCustomEntryId(jobId) && !getCustomEntryText(jobId))) {
      return null;
    }
    const log = {
      id: makeId('DL'),
      date: date || formatIsoDateLocal(new Date()),
      jobId,
      authorId: authorId || getActiveEmployee()?.id || '',
      author: author || getActiveEmployee()?.full_name || 'Supervisor',
      weather: String(weather || '').trim(),
      crewCount: Math.max(1, Number(crewCount) || 1),
      concreteYards: Math.max(0, Number(concreteYards) || 0),
      notes: cleanNotes,
      photos: cleanPhotos,
      createdAt: new Date().toISOString()
    };
    tkState.dailyLogs.unshift(log);
    sortDailyLogsInPlace();
    queueOutboxOp({ type: 'UPSERT_DAILY_LOG', log: { ...log, photos: [...cleanPhotos] } });
    const jobName = findJob(log.jobId)?.name || log.jobId;
    const photoSuffix = cleanPhotos.length > 0 ? `, ${cleanPhotos.length} photo${cleanPhotos.length === 1 ? '' : 's'}` : '';
    recordAudit(log.id, 'DAILY_LOG', `Daily field log on ${jobName} (${log.concreteYards} CY${photoSuffix})`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return log;
  }

  async function updateDailyLog(logId, updates = {}, reason = '') {
    const log = tkState.dailyLogs.find((dl) => dl.id === logId);
    if (!log) return { ok: false, error: 'Daily log not found.' };
    if (!canEditDailyLog(log)) {
      return { ok: false, error: 'You do not have permission to edit this daily log.' };
    }

    const nextNotes = updates.notes != null ? String(updates.notes).trim() : log.notes;
    const nextPhotos = updates.photos != null ? normalizeDailyLogPhotos(updates.photos) : normalizeDailyLogPhotos(log.photos);
    if (!nextNotes && nextPhotos.length === 0) {
      return { ok: false, error: 'Enter field notes or attach at least one photo.' };
    }

    const nextJobId = updates.jobId || log.jobId;
    if (!nextJobId || nextJobId === NOT_LISTED_JOB_ID || (isCustomEntryId(nextJobId) && !getCustomEntryText(nextJobId))) {
      return { ok: false, error: 'Select or enter a valid job name.' };
    }

    const prevPhotos = normalizeDailyLogPhotos(log.photos);
    const nextIds = new Set(nextPhotos.map((p) => p.id));
    const removedStoragePaths = prevPhotos
      .filter((p) => p.storagePath && !nextIds.has(p.id))
      .map((p) => p.storagePath);

    log.date = updates.date || log.date;
    log.jobId = nextJobId;
    log.weather = updates.weather != null ? String(updates.weather).trim() : log.weather;
    log.crewCount = Math.max(1, Number(updates.crewCount ?? log.crewCount) || 1);
    log.concreteYards = Math.max(0, Number(updates.concreteYards ?? log.concreteYards) || 0);
    log.notes = nextNotes;
    log.photos = nextPhotos;

    sortDailyLogsInPlace();

    tkState.outbox = tkState.outbox.filter(
      (o) => !(o.type === 'UPSERT_DAILY_LOG' && o.log?.id === log.id)
    );
    queueOutboxOp({ type: 'UPSERT_DAILY_LOG', log: { ...log, photos: [...nextPhotos] } });
    if (removedStoragePaths.length > 0) {
      queueOutboxOp({ type: 'DELETE_LOG_PHOTOS', storagePaths: removedStoragePaths });
    }
    recordAudit(
      log.id,
      'EDIT_DAILY_LOG',
      `Edited daily log (${log.date}, ${log.concreteYards} CY, ${nextPhotos.length} photo${nextPhotos.length === 1 ? '' : 's'})${reason ? `: ${reason}` : ''}`
    );

    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true, log };
  }

  async function deleteDailyLog(logId, reason = '') {
    const idx = tkState.dailyLogs.findIndex((dl) => dl.id === logId);
    if (idx === -1) return { ok: false, error: 'Daily log not found.' };

    const target = tkState.dailyLogs[idx];
    if (!canDeleteDailyLog(target)) {
      return { ok: false, error: 'You do not have permission to delete this daily log.' };
    }

    const storagePaths = normalizeDailyLogPhotos(target.photos)
      .map((p) => p.storagePath)
      .filter(Boolean);

    tkState.dailyLogs.splice(idx, 1);

    tkState.outbox = tkState.outbox.filter(
      (o) => !(o.type === 'UPSERT_DAILY_LOG' && o.log?.id === logId)
    );
    queueOutboxOp({ type: 'DELETE_DAILY_LOG', logId, storagePaths });
    recordAudit(
      logId,
      'DELETE_DAILY_LOG',
      `Deleted daily log (${target.date}, ${target.author || 'Unknown'})${reason ? `: ${reason}` : ''}`
    );

    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true };
  }

  async function toggleEmployeeSelfClock(empId) {
    const emp = findEmployee(empId);
    if (!emp || emp.id === 'ADMIN') return false;
    emp.can_self_clock = !emp.can_self_clock;
    queueOutboxOp({ type: 'UPDATE_EMPLOYEE', empId, patch: { can_self_clock: emp.can_self_clock } });
    recordAudit(empId, 'PERM_CHANGE', `${emp.full_name} self-clock set to ${emp.can_self_clock}`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return emp.can_self_clock;
  }

  // Note: hire_date is synced from Sage 300 CRE; only app-owned pto_bal & pto_override are updated here
  async function saveEmployeePto(empId, { ptoBal, ptoOverride }) {
    const emp = findEmployee(empId);
    if (!emp || emp.id === 'ADMIN') return false;
    emp.pto_bal = Math.max(0, +(Number(ptoBal) || 0).toFixed(2));
    emp.pto_override = ptoOverride || null;
    queueOutboxOp({
      type: 'UPDATE_EMPLOYEE',
      empId,
      patch: {
        pto_bal: emp.pto_bal,
        pto_override: emp.pto_override
      }
    });
    recordAudit(empId, 'PTO_UPDATE', `Updated PTO balance (${emp.pto_bal}h) for ${emp.full_name}`);
    await applyAnniversaryPtoGrants();
    await persistLocal();
    emitChange();
    flushOutbox();
    return true;
  }

  async function saveTimeRules(partialRules) {
    tkState.rules = {
      ...tkState.rules,
      ...partialRules,
      ptoPolicy: {
        ...(tkState.rules.ptoPolicy || DEFAULT_RULES.ptoPolicy),
        ...(partialRules.ptoPolicy || {})
      }
    };
    queueOutboxOp({ type: 'UPSERT_RULES', rules: tkState.rules });
    recordAudit('RULES', 'UPDATE_RULES', 'Updated timekeeping & PTO settings');
    await persistLocal();
    emitChange();
    flushOutbox();
  }

  async function toggleJobPrevailingWage(jobId) {
    const job = findJob(jobId);
    if (!job || job.isCustom) return false;
    job.is_prevailing_wage = !job.is_prevailing_wage;
    getJobs(true).forEach((j) => {
      if (j.id === jobId) j.is_prevailing_wage = job.is_prevailing_wage;
    });
    queueOutboxOp({ type: 'UPDATE_JOB', jobId, patch: { is_prevailing_wage: job.is_prevailing_wage } });
    recordAudit(jobId, 'PW_TOGGLE', `${job.name} Prevailing Wage set to ${job.is_prevailing_wage}`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return job.is_prevailing_wage;
  }

  async function saveJobWorkClassOverrides(jobId, listOrNull) {
    const job = findJob(jobId);
    if (!job || job.isCustom) return false;
    const clean = Array.isArray(listOrNull) ? listOrNull.map((w) => ({ id: w.id, code: w.code, name: w.name })) : null;
    job.work_class_overrides = clean;
    getJobs(true).forEach((j) => {
      if (j.id === jobId) j.work_class_overrides = clean;
    });
    queueOutboxOp({ type: 'UPDATE_JOB', jobId, patch: { work_class_overrides: clean } });
    await persistLocal();
    emitChange();
    flushOutbox();
    return true;
  }

  async function upsertWorkClassification(wc, scopeJobId = 'STANDARD') {
    const clean = { id: wc.id || makeId('WC'), code: wc.code.trim(), name: wc.name.trim() };
    if (scopeJobId && scopeJobId !== 'STANDARD') {
      const job = findJob(scopeJobId);
      if (!job || job.isCustom) return false;
      const list = Array.isArray(job.work_class_overrides)
        ? job.work_class_overrides.map((w) => ({ ...w }))
        : tkState.workClassifications.map((w) => ({ ...w }));
      const idx = list.findIndex((w) => w.id === clean.id);
      if (idx >= 0) list[idx] = clean;
      else list.push(clean);
      return saveJobWorkClassOverrides(scopeJobId, list);
    }

    const idx = tkState.workClassifications.findIndex((w) => w.id === clean.id);
    if (idx >= 0) tkState.workClassifications[idx] = clean;
    else tkState.workClassifications.push(clean);
    queueOutboxOp({ type: 'UPSERT_WORK_CLASS', wc: clean });
    await persistLocal();
    emitChange();
    flushOutbox();
    return true;
  }

  async function deleteWorkClassification(wcId, scopeJobId = 'STANDARD') {
    if (scopeJobId && scopeJobId !== 'STANDARD') {
      const job = findJob(scopeJobId);
      if (!job || !Array.isArray(job.work_class_overrides)) return false;
      const next = job.work_class_overrides.filter((w) => w.id !== wcId);
      return saveJobWorkClassOverrides(scopeJobId, next);
    }
    tkState.workClassifications = tkState.workClassifications.filter((w) => w.id !== wcId);
    queueOutboxOp({ type: 'DELETE_WORK_CLASS', wcId });
    await persistLocal();
    emitChange();
    flushOutbox();
    return true;
  }

  async function setKioskLocked(locked) {
    tkState.kioskLocked = Boolean(locked);
    document.body.classList.toggle('act-kiosk-locked', tkState.kioskLocked);
    await persistLocal();
    emitChange();
  }

  // =========================================================================
  // 10. SAGE 300 CRE HOURS-ONLY EXPORTS (ZERO DOLLARS, ZERO OT)
  // =========================================================================
  function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function cleanSageCell(str) {
    return String(str || '').replace(/,/g, ';').replace(/\r?\n/g, ' ').trim();
  }

  function exportSageTimeTxt(weekOffset = 0) {
    const { bounds, entries } = computeWeeklyHoursSummary(weekOffset);
    const lines = entries.map((te) => {
      const emp = findEmployee(te.employeeId);
      const job = findJob(te.jobId);
      const cc = findCostCode(te.costCodeId);
      const wc = findWorkClass(te.jobId, te.workClassId);
      const hrs = calcEntryHours(te);
      const [y, m, d] = String(te.date || '').split('-');
      const sageDate = (m && d && y) ? `${m}/${d}/${y}` : te.date;
      const sageEmp = cleanSageCell(emp?.sage_emp_id || te.employeeId || '');
      const sageJob = cleanSageCell(
        job?.isCustom ? job.name : (job?.sage_job_number || te.jobId || '')
      );
      const sageCc = cleanSageCell(
        cc?.isCustom ? cc.name : (cc?.sage_cost_code || (cc?.name ? cc.name.split(/\s+/)[0] : ''))
      );
      const cleanNote = cleanSageCell(te.notes || '');
      return [
        sageEmp,
        sageJob,
        '',
        sageCc,
        'L',
        te.payId || 'REG',
        hrs.toFixed(2),
        '',
        sageDate,
        (job && job.is_prevailing_wage && wc) ? cleanSageCell(wc.code) : '',
        '',
        cleanNote
      ].join(',');
    });
    downloadTextFile(`Sage300_Hours_${bounds.startDate}_to_${bounds.endDate}.txt`, lines.join('\r\n'));
    return lines.length;
  }

  function exportWeeklyHoursCsv(weekOffset = 0) {
    const { bounds, rows } = computeWeeklyHoursSummary(weekOffset);
    const header = ['Sage_Emp_ID', 'Employee_Name', 'Worked_Hrs', 'PTO_Hrs', 'Prevailing_Wage_Hrs', 'Total_Hrs'];
    const body = rows.map((r) => [
      `"${r.employee.sage_emp_id || r.employee.id}"`,
      `"${String(r.employee.full_name || '').replace(/"/g, '""')}"`,
      r.workedHours.toFixed(2),
      r.ptoHours.toFixed(2),
      r.pwHours.toFixed(2),
      r.totalHours.toFixed(2)
    ].join(','));
    downloadTextFile(
      `ACT_Weekly_Hours_${bounds.startDate}_to_${bounds.endDate}.csv`,
      [header.join(','), ...body].join('\r\n'),
      'text/csv;charset=utf-8'
    );
    return rows.length;
  }

  function exportCertifiedPwCsv(weekOffset = 0) {
    const { bounds, pwLines } = computeWeeklyHoursSummary(weekOffset);
    const header = ['Date', 'Sage_Job_Number', 'Job_Name', 'Sage_Emp_ID', 'Employee_Name', 'Work_Class_Code', 'Work_Class_Name', 'Cost_Code', 'Hours'];
    const body = pwLines.map((l) => [
      l.date,
      `"${l.sageJobNumber}"`,
      `"${String(l.jobName || '').replace(/"/g, '""')}"`,
      `"${l.sageEmpId}"`,
      `"${String(l.employeeName || '').replace(/"/g, '""')}"`,
      l.workClassCode,
      `"${String(l.workClassName || '').replace(/"/g, '""')}"`,
      `"${l.costCode}"`,
      l.hours.toFixed(2)
    ].join(','));
    downloadTextFile(
      `ACT_PrevailingWage_Hours_${bounds.startDate}_to_${bounds.endDate}.csv`,
      [header.join(','), ...body].join('\r\n'),
      'text/csv;charset=utf-8'
    );
    return pwLines.length;
  }

  // =========================================================================
  // 11. BOOTSTRAP & PUBLIC API
  // =========================================================================
  async function init() {
    if (tkState.initialized) return;
    tkState.initialized = true;

    const cached = await LocalStore.load();
    if (cached && typeof cached === 'object') {
      if (cached.rules) {
        tkState.rules = {
          ...DEFAULT_RULES,
          ...cached.rules,
          ptoPolicy: { ...DEFAULT_RULES.ptoPolicy, ...(cached.rules.ptoPolicy || {}) }
        };
      }
      if (Array.isArray(cached.workClassifications) && cached.workClassifications.length) {
        tkState.workClassifications = cached.workClassifications;
      }
      if (cached.activeClocks && typeof cached.activeClocks === 'object') {
        const cleanClocks = {};
        Object.entries(cached.activeClocks).forEach(([k, v]) => {
          if (v) cleanClocks[k] = { ...v, punchPhotos: normalizePunchPhotos(v.punchPhotos) };
        });
        tkState.activeClocks = cleanClocks;
      }
      if (Array.isArray(cached.timeEntries)) {
        tkState.timeEntries = cached.timeEntries.map((te) => ({
          ...te,
          punchPhotos: normalizePunchPhotos(te.punchPhotos)
        }));
      }
      if (Array.isArray(cached.dailyLogs)) {
        tkState.dailyLogs = cached.dailyLogs.map((dl) => ({
          ...dl,
          photos: normalizeDailyLogPhotos(dl.photos)
        }));
        sortDailyLogsInPlace();
      }
      if (cached.supervisorCrews && typeof cached.supervisorCrews === 'object') tkState.supervisorCrews = cached.supervisorCrews;
      if (Array.isArray(cached.auditLogs)) tkState.auditLogs = cached.auditLogs;
      if (Array.isArray(cached.outbox)) tkState.outbox = cached.outbox;
      tkState.kioskLocked = Boolean(cached.kioskLocked);
      document.body.classList.toggle('act-kiosk-locked', tkState.kioskLocked);
    }

    emitChange();

    if (isAppOnline()) {
      await flushOutbox({ silent: true });
      await syncFromSupabase({ includeAll: true });
      await applyAnniversaryPtoGrants();
      subscribeRealtime();
    }
  }

  window.addEventListener('online', () => {
    flushOutbox({ silent: false }).then(() => syncFromSupabase({ includeAll: false }));
    subscribeRealtime();
  });

  window.addEventListener('act:logout', () => {
    try {
      const hasPendingOutbox = Array.isArray(tkState.outbox) && tkState.outbox.length > 0;
      tkState.initialized = false;
      tkState.lastSyncedAt = null;
      tkState.activeClocks = {};
      tkState.timeEntries = [];
      tkState.dailyLogs = [];
      tkState.supervisorCrews = {};
      tkState.auditLogs = [];
      notify();
      // Preserve IndexedDB cache if unsynced offline punches are still queued in outbox
      if (!hasPendingOutbox && typeof indexedDB !== 'undefined') {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onsuccess = () => {
          try {
            const db = req.result;
            Array.from(db.objectStoreNames).forEach((storeName) => {
              try { db.transaction(storeName, 'readwrite').objectStore(storeName).clear(); } catch (_) {}
            });
            db.close();
          } catch (_) {}
        };
      }
    } catch (_) {}
  });

  setInterval(() => {
    if (isAppOnline() && tkState.outbox.length > 0) {
      flushOutbox({ silent: true });
    }
  }, 10000);

  window.ACTTimeEngine = {
    state: tkState,
    NOT_LISTED_JOB_ID,
    CUSTOM_ENTRY_PREFIX,
    PTO_DAILY_TARGET_HOURS,
    PTO_WEEKLY_COMBINED_CAP,
    isCustomEntryId,
    getCustomEntryText,
    makeCustomEntryId,
    compressPhotoFile,
    compressPunchPhoto,
    normalizeDailyLogPhotos,
    normalizePunchPhotos,
    init,
    syncFromSupabase,
    flushOutbox,
    applyAnniversaryPtoGrants,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    // Bridges & RBAC
    isOnline: isAppOnline,
    getEffectiveRole,
    canManageCrewTime,
    requiresSelfClockPhoto,
    getEmployees,
    getJobs,
    getCustomJobsFromHistory,
    findJob,
    findEmployee,
    getActiveEmployee,
    getEmployeeRole,
    canSelfClock,
    canEditDailyLog,
    canDeleteDailyLog,
    getCostCodesForJob,
    formatCostCodeLabel,
    findCostCode,

    // Math, PTO Planning & Validation
    getWeekBounds,
    getWeekBoundsForDate,
    getEntriesForWeek,
    getPendingPtoRequests,
    calcEntryHours,
    hoursToPtoWindow,
    getActiveClockHours,
    getEmployeeDayHours,
    getEmployeeWeekHours,
    planPtoEntries,
    getWorkClassificationsForJob,
    findWorkClass,
    validateHierarchy,
    validateCrewActionTimestamp,
    getEmployeePtoPolicy,
    calcEmployeePtoStatus,
    computeWeeklyHoursSummary,
    getJobHoursSummary,

    // Mutations
    clockIn,
    clockOut,
    startBreak,
    endBreak,
    switchJobCode,
    submitPtoBatch,
    approvePtoRequest,
    declinePtoRequest,
    addManualEntry,
    updateTimeEntry,
    setEntryStatus,
    bulkAdvanceStatus,
    deleteTimeEntry,
    getSupervisorCrewIds,
    saveSupervisorCrew,
    addDailyLog,
    updateDailyLog,
    deleteDailyLog,
    toggleEmployeeSelfClock,
    saveEmployeePto,
    saveTimeRules,
    toggleJobPrevailingWage,
    saveJobWorkClassOverrides,
    upsertWorkClassification,
    deleteWorkClassification,
    setKioskLocked,

    // Exports (Hours Only)
    exportSageTimeTxt,
    exportWeeklyHoursCsv,
    exportCertifiedPwCsv
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(init, 250));
  } else {
    setTimeout(init, 250);
  }
})();
