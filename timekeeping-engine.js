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
  const IDB_VERSION = 2;
  const PHOTO_BLOB_STORE = 'photo_blobs';
  const MAX_DAILY_LOG_PHOTOS = 10;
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
    if (jobId === 'PTO') {
      return {
        id: 'PTO',
        name: 'Paid Time Off (PTO)',
        sage_job_number: 'PTO',
        active: true,
        is_prevailing_wage: false
      };
    }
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
    return null;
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
  function isSafeTkPhotoUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return false;
    if (/^https?:\/\//i.test(s)) return true;
    if (/^data:image\/(jpeg|jpg|png|webp|gif);base64,/i.test(s)) return true;
    if (/^blob:/i.test(s)) return true;
    return false;
  }

  function normalizeDailyLogPhotos(photos) {
    if (!Array.isArray(photos)) return [];
    return photos
      .filter((p) => p && ((typeof p.url === 'string' && isSafeTkPhotoUrl(p.url)) || p._blobId))
      .slice(0, MAX_DAILY_LOG_PHOTOS)
      .map((p) => ({
        id: p.id || p._blobId || makeId('PH'),
        url: typeof p.url === 'string' ? p.url.trim() : '',
        storagePath: p.storagePath || p.storage_path || '',
        caption: String(p.caption || '').trim(),
        takenAt: p.takenAt || p.taken_at || new Date().toISOString(),
        ...(p._blobId ? { _blobId: String(p._blobId) } : {})
      }));
  }

  function normalizePunchPhotos(photos) {
    if (!Array.isArray(photos)) return [];
    return photos
      .filter((p) => p && ((typeof p.url === 'string' && isSafeTkPhotoUrl(p.url)) || p._blobId))
      .map((p) => ({
        id: p.id || p._blobId || makeId('PP'),
        kind: p.kind === 'end_break' ? 'end_break' : 'clock_in',
        url: typeof p.url === 'string' ? p.url.trim() : '',
        storagePath: p.storagePath || p.storage_path || '',
        takenAt: p.takenAt || p.taken_at || new Date().toISOString(),
        ...(p._blobId ? { _blobId: String(p._blobId) } : {})
      }));
  }

  function stripPhotoLocalMeta(p) {
    if (!p || typeof p !== 'object') return p;
    const { _blobId, ...rest } = p;
    return rest;
  }

  function dataUrlToBlob(dataUrl) {
    try {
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
    } catch (e) {
      console.warn('[Timekeeping] dataUrlToBlob failed:', e);
      return null;
    }
  }

  async function peekTkImageDimensions(blob) {
    try {
      if (!blob || typeof blob.slice !== 'function') return null;
      const head = new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
      if (head.length >= 24 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47) {
        const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
        const w = dv.getUint32(16, false);
        const h = dv.getUint32(20, false);
        if (w > 0 && h > 0) return { width: w, height: h };
      }
      if (head.length >= 4 && head[0] === 0xFF && head[1] === 0xD8) {
        let offset = 2;
        while (offset + 9 < head.length) {
          if (head[offset] !== 0xFF) { offset++; continue; }
          let marker = head[offset + 1];
          while (marker === 0xFF && offset + 2 < head.length) { offset++; marker = head[offset + 1]; }
          if (marker === 0xD9 || marker === 0xDA) break;
          if (marker === 0x00 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) { offset += 2; continue; }
          if (offset + 4 >= head.length) break;
          const segLen = (head[offset + 2] << 8) | head[offset + 3];
          if (segLen < 2) break;
          const isSof = marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC;
          if (isSof && offset + 8 < head.length) {
            const h = (head[offset + 5] << 8) | head[offset + 6];
            const w = (head[offset + 7] << 8) | head[offset + 8];
            if (w > 0 && h > 0) return { width: w, height: h };
          }
          offset += 2 + segLen;
        }
      }
    } catch (_) {}
    return null;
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

    let dataUrl = '';
    if (typeof window.createImageBitmap === 'function') {
      let bmp = null;
      try {
        // Peek natural dimensions so we only pass resizeWidth on oversized images (avoids upscaling and EXIF stretch)
        const dims = await peekTkImageDimensions(workingBlob);
        const shouldPreResize = Boolean(
          (dims && Math.max(dims.width, dims.height) > maxDim) ||
          (!dims && (workingBlob.size || 0) > 1200 * 1024)
        );
        try {
          if (shouldPreResize) {
            const targetW = dims && dims.height > dims.width
              ? Math.max(320, Math.round((dims.width / dims.height) * maxDim))
              : maxDim;
            bmp = await window.createImageBitmap(workingBlob, {
              resizeWidth: Math.min(maxDim, targetW),
              resizeQuality: 'high'
            });
          } else {
            bmp = await window.createImageBitmap(workingBlob);
          }
        } catch {
          bmp = await window.createImageBitmap(workingBlob);
        }
        let w = bmp.width || 1200;
        let h = bmp.height || 1200;
        if (w > maxDim || h > maxDim) {
          if (w >= h) {
            h = Math.max(1, Math.round((h * maxDim) / w));
            w = maxDim;
          } else {
            w = Math.max(1, Math.round((w * maxDim) / h));
            h = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas 2D context unavailable.');
        try {
          ctx.drawImage(bmp, 0, 0, w, h);
          dataUrl = canvas.toDataURL('image/jpeg', quality);
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      } catch {
        dataUrl = '';
      } finally {
        try { bmp?.close?.(); } catch {}
      }
    }

    if (!dataUrl || dataUrl === 'data:,') {
      dataUrl = await new Promise((resolve, reject) => {
        const useObjectUrl = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
        let objUrl = '';
        const cleanupObjUrl = () => {
          if (objUrl) {
            try { URL.revokeObjectURL(objUrl); } catch {}
            objUrl = '';
          }
        };
        const decodeSrc = (srcUrl) => {
          const img = new Image();
          img.onload = () => {
            const canvas = document.createElement('canvas');
            try {
              let w = img.naturalWidth || img.width || 1200;
              let h = img.naturalHeight || img.height || 1200;
              if (w > maxDim || h > maxDim) {
                if (w >= h) {
                  h = Math.max(1, Math.round((h * maxDim) / w));
                  w = maxDim;
                } else {
                  w = Math.max(1, Math.round((w * maxDim) / h));
                  h = maxDim;
                }
              }
              canvas.width = w;
              canvas.height = h;
              const ctx = canvas.getContext('2d');
              if (!ctx) {
                reject(new Error('Canvas 2D context unavailable on this device.'));
                return;
              }
              ctx.drawImage(img, 0, 0, w, h);
              const out = canvas.toDataURL('image/jpeg', quality);
              if (!out || out === 'data:,') {
                reject(new Error('Image encoding failed (low memory).'));
                return;
              }
              resolve(out);
            } catch (err) {
              reject(err);
            } finally {
              canvas.width = 0;
              canvas.height = 0;
              cleanupObjUrl();
            }
          };
          img.onerror = () => {
            cleanupObjUrl();
            reject(new Error(isHeic
              ? 'Could not decode HEIC photo on this device. Please take a JPEG photo or try again.'
              : 'Could not decode image file.'));
          };
          img.src = srcUrl;
        };

        if (useObjectUrl) {
          try {
            objUrl = URL.createObjectURL(workingBlob);
            decodeSrc(objUrl);
            return;
          } catch {
            cleanupObjUrl();
          }
        }
        const reader = new FileReader();
        reader.onload = (ev) => decodeSrc(ev.target.result);
        reader.onerror = () => reject(new Error('Could not read image file.'));
        reader.readAsDataURL(workingBlob);
      });
    }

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

  function withStorageTimeout(promise, ms = 25000, label = 'Photo upload timed out') {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`${label} (${Math.round(ms / 1000)}s)`));
      }, ms);
      Promise.resolve(promise).then(
        (val) => { if (!settled) { settled = true; clearTimeout(timer); resolve(val); } },
        (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } }
      );
    });
  }

  async function uploadDailyLogPhotosToStorage(sb, log) {
    const photos = normalizeDailyLogPhotos(log?.photos);
    if (photos.length === 0) return [];

    const uploaded = [];
    for (const ph of photos) {
      let resolvedUrl = ph.url || '';
      if (!resolvedUrl && ph._blobId) {
        resolvedUrl = (await LocalStore.getPhotoBlob(ph._blobId)) || '';
      }
      if (resolvedUrl.startsWith('data:image/')) {
        const blob = dataUrlToBlob(resolvedUrl);
        if (!blob) continue;
        const safeLogId = String(log.id || 'log').replace(/[^a-zA-Z0-9_-]/g, '');
        const safePhId = String(ph.id || makeId('PH')).replace(/[^a-zA-Z0-9_-]/g, '');
        const storagePath = `logs/${safeLogId}/${safePhId}.jpg`;

        try {
          const { error } = await withStorageTimeout(
            sb.storage
              .from(DAILY_LOG_PHOTO_BUCKET)
              .upload(storagePath, blob, {
                contentType: 'image/jpeg',
                cacheControl: '31536000',
                upsert: true
              }),
            25000,
            'Daily log photo upload timed out'
          );

          if (error) throw error;

          const { data: pub } = sb.storage
            .from(DAILY_LOG_PHOTO_BUCKET)
            .getPublicUrl(storagePath);

          if (!pub?.publicUrl) {
            throw new Error('Could not resolve uploaded photo URL.');
          }

          await LocalStore.deletePhotoBlob(ph._blobId || ph.id).catch(() => {});
          uploaded.push({
            id: ph.id,
            url: pub.publicUrl,
            storagePath,
            caption: ph.caption || '',
            takenAt: ph.takenAt || new Date().toISOString()
          });
        } catch (phErr) {
          console.warn('[Timekeeping] Daily log photo deferred:', ph.id, phErr?.message || phErr);
          uploaded.push(ph._blobId ? { ...ph, url: resolvedUrl } : ph);
        }
      } else if (resolvedUrl) {
        uploaded.push(stripPhotoLocalMeta({ ...ph, url: resolvedUrl }));
      } else {
        // Blob permanently evicted from IndexedDB; skip dead stub so log metadata sync never deadlocks
        console.warn('[Timekeeping] Missing evicted daily log photo blob skipped:', ph.id);
      }
    }
    return uploaded;
  }

  async function uploadPunchPhotosToStorage(sb, entryId, rawPhotos) {
    const photos = normalizePunchPhotos(rawPhotos);
    if (photos.length === 0) return [];

    const uploaded = [];
    for (const ph of photos) {
      let resolvedUrl = ph.url || '';
      if (!resolvedUrl && ph._blobId) {
        resolvedUrl = (await LocalStore.getPhotoBlob(ph._blobId)) || '';
      }
      if (resolvedUrl.startsWith('data:image/')) {
        const blob = dataUrlToBlob(resolvedUrl);
        if (!blob) continue;
        const safeEntryId = String(entryId || 'punch').replace(/[^a-zA-Z0-9_-]/g, '');
        const safePhId = String(ph.id || makeId('PP')).replace(/[^a-zA-Z0-9_-]/g, '');
        const storagePath = `punches/${safeEntryId}/${safePhId}.jpg`;

        try {
          const { error } = await withStorageTimeout(
            sb.storage
              .from(PUNCH_PHOTO_BUCKET)
              .upload(storagePath, blob, {
                contentType: 'image/jpeg',
                cacheControl: '31536000',
                upsert: true
              }),
            25000,
            'Punch photo upload timed out'
          );

          if (error) throw error;

          const { data: pub } = sb.storage
            .from(PUNCH_PHOTO_BUCKET)
            .getPublicUrl(storagePath);

          if (!pub?.publicUrl) {
            throw new Error('Could not resolve uploaded punch photo URL.');
          }

          await LocalStore.deletePhotoBlob(ph._blobId || ph.id).catch(() => {});
          uploaded.push({
            id: ph.id,
            kind: ph.kind,
            url: pub.publicUrl,
            storagePath,
            takenAt: ph.takenAt || new Date().toISOString()
          });
        } catch (phErr) {
          console.warn('[Timekeeping] Punch photo upload deferred:', ph.id, phErr?.message || phErr);
          uploaded.push(ph._blobId ? { ...ph, url: resolvedUrl } : ph);
        }
      } else if (resolvedUrl) {
        uploaded.push(stripPhotoLocalMeta({ ...ph, url: resolvedUrl }));
      } else {
        console.warn('[Timekeeping] Missing evicted punch photo blob skipped:', ph.id);
      }
    }
    return uploaded;
  }

  function syncUploadedPunchPhotosIntoLocalState(entryId, empId, uploadedPhotos) {
    const byId = new Map(uploadedPhotos.map((p) => [p.id, p]));
    const replaceInList = (list) =>
      normalizePunchPhotos(list).map((p) => (byId.has(p.id) ? byId.get(p.id) : p));

    if (entryId && tkState.activeClocksByEntry[entryId]) {
      tkState.activeClocksByEntry[entryId].punchPhotos = replaceInList(tkState.activeClocksByEntry[entryId].punchPhotos);
    }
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
      } else if (op.type === 'UPLOAD_PUNCH_PHOTOS' && op.entryId === entryId) {
        op.punchPhotos = replaceInList(op.punchPhotos);
      }
    });
  }

  // =========================================================================
  // 2. INDEXEDDB LOCAL CACHE (v2 WITH DEDICATED photo_blobs) & OFFLINE OUTBOX
  // =========================================================================
  const LocalStore = {
    db: null,
    _openingPromise: null,
    _quotaWarned: false,
    loadedFromLsFallback: false,
    async open() {
      if (this.db) return this.db;
      if (this._openingPromise) return this._openingPromise;
      this._openingPromise = new Promise((resolve) => {
        let settled = false;
        let openTimer = null;
        const done = (val) => {
          if (settled) return;
          settled = true;
          if (openTimer) { clearTimeout(openTimer); openTimer = null; }
          this._openingPromise = null;
          resolve(val);
        };
        try {
          if (!window.indexedDB) return done(null);
          openTimer = setTimeout(() => {
            console.warn('[Timekeeping] IndexedDB open timed out after 6000ms; falling back.');
            done(null);
          }, 6000);
          const req = window.indexedDB.open(IDB_NAME, IDB_VERSION);
          req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains('kv')) {
              db.createObjectStore('kv', { keyPath: 'key' });
            }
            if (!db.objectStoreNames.contains(PHOTO_BLOB_STORE)) {
              db.createObjectStore(PHOTO_BLOB_STORE, { keyPath: 'id' });
            }
          };
          req.onblocked = () => {
            console.warn('[Timekeeping] IndexedDB open blocked by another tab.');
            done(null);
          };
          req.onsuccess = (e) => {
            const db = e.target.result;
            if (settled) {
              try { db.close(); } catch {}
              return;
            }
            this.db = db;
            db.onversionchange = () => {
              try { db.close(); } catch {}
              if (this.db === db) this.db = null;
            };
            db.onclose = () => {
              if (this.db === db) this.db = null;
            };
            done(db);
          };
          req.onerror = () => done(null);
        } catch {
          done(null);
        }
      });
      return this._openingPromise;
    },

    close() {
      if (this.db) {
        try { this.db.close(); } catch {}
        this.db = null;
      }
      this._openingPromise = null;
    },

    async getPhotoBlob(id) {
      if (!id) return null;
      const db = await this.open();
      if (!db || !db.objectStoreNames.contains(PHOTO_BLOB_STORE)) return null;
      try {
        return await new Promise((resolve) => {
          const tx = db.transaction(PHOTO_BLOB_STORE, 'readonly');
          const req = tx.objectStore(PHOTO_BLOB_STORE).get(String(id));
          req.onsuccess = () => resolve(req.result?.dataUrl || null);
          req.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        });
      } catch {
        return null;
      }
    },

    async deletePhotoBlob(id) {
      if (!id) return;
      const db = await this.open();
      if (!db || !db.objectStoreNames.contains(PHOTO_BLOB_STORE)) return;
      try {
        await new Promise((resolve) => {
          const tx = db.transaction(PHOTO_BLOB_STORE, 'readwrite');
          tx.objectStore(PHOTO_BLOB_STORE).delete(String(id));
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      } catch {}
    },

    async _hydrateBlobPhotos(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return snapshot;
      const db = await this.open();
      if (!db || !db.objectStoreNames.contains(PHOTO_BLOB_STORE)) return snapshot;
      const neededIds = new Set();
      const collectList = (arr) => {
        if (!Array.isArray(arr)) return;
        arr.forEach((p) => {
          if (p && !p.url && p._blobId) neededIds.add(String(p._blobId));
        });
      };
      Object.values(snapshot.activeClocks || {}).forEach((ac) => collectList(ac?.punchPhotos));
      Object.values(snapshot.activeClocksByEntry || {}).forEach((ac) => collectList(ac?.punchPhotos));
      (snapshot.timeEntries || []).slice(0, 60).forEach((te) => collectList(te?.punchPhotos));
      (snapshot.dailyLogs || []).slice(0, 40).forEach((dl) => collectList(dl?.photos));
      (snapshot.outbox || []).forEach((op) => {
        collectList(op?.punchPhotos);
        collectList(op?.clock?.punchPhotos);
        collectList(op?.entry?.punchPhotos);
        collectList(op?.log?.photos);
      });
      if (neededIds.size === 0) return snapshot;

      const loadedMap = new Map();
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(PHOTO_BLOB_STORE, 'readonly');
          const store = tx.objectStore(PHOTO_BLOB_STORE);
          neededIds.forEach((id) => {
            const req = store.get(id);
            req.onsuccess = () => {
              if (req.result?.dataUrl) loadedMap.set(id, req.result.dataUrl);
            };
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });

      const applyList = (arr) => {
        if (!Array.isArray(arr)) return;
        arr.forEach((p) => {
          if (p && !p.url && p._blobId && loadedMap.has(String(p._blobId))) {
            p.url = loadedMap.get(String(p._blobId));
          }
        });
      };
      Object.values(snapshot.activeClocks || {}).forEach((ac) => applyList(ac?.punchPhotos));
      Object.values(snapshot.activeClocksByEntry || {}).forEach((ac) => applyList(ac?.punchPhotos));
      (snapshot.timeEntries || []).slice(0, 60).forEach((te) => applyList(te?.punchPhotos));
      (snapshot.dailyLogs || []).slice(0, 40).forEach((dl) => applyList(dl?.photos));
      (snapshot.outbox || []).forEach((op) => {
        applyList(op?.punchPhotos);
        applyList(op?.clock?.punchPhotos);
        applyList(op?.entry?.punchPhotos);
        applyList(op?.log?.photos);
      });
      return snapshot;
    },

    async load() {
      try { await this._saveChain; } catch {}
      const db = await this.open();
      if (db) {
        try {
          const val = await new Promise((resolve) => {
            const tx = db.transaction('kv', 'readonly');
            const req = tx.objectStore('kv').get('snapshot');
            req.onsuccess = () => resolve(req.result ? req.result.value : null);
            req.onerror = () => resolve(null);
            tx.onabort = () => resolve(null);
            tx.onerror = () => resolve(null);
          });
          if (val) {
            this.loadedFromLsFallback = false;
            return await this._hydrateBlobPhotos(val);
          }
        } catch {}
      }
      try {
        const raw = window.localStorage.getItem(LS_CACHE_KEY);
        if (raw) {
          this.loadedFromLsFallback = !db;
          const parsed = JSON.parse(raw);
          return db ? await this._hydrateBlobPhotos(parsed) : parsed;
        }
      } catch {}
      return null;
    },

    clearForLogout(clearBlobs = true) {
      try { window.localStorage.removeItem(LS_CACHE_KEY); } catch {}
      const run = async () => {
        const db = await this.open();
        if (db) {
          try {
            const stores = ['kv'];
            if (clearBlobs && db.objectStoreNames.contains(PHOTO_BLOB_STORE)) {
              stores.push(PHOTO_BLOB_STORE);
            }
            await new Promise((resolve) => {
              const tx = db.transaction(stores, 'readwrite');
              tx.objectStore('kv').clear();
              if (clearBlobs && db.objectStoreNames.contains(PHOTO_BLOB_STORE)) {
                tx.objectStore(PHOTO_BLOB_STORE).clear();
              }
              tx.oncomplete = () => resolve();
              tx.onerror = () => resolve();
              tx.onabort = () => resolve();
            });
          } catch {}
        }
        this.loadedFromLsFallback = false;
        this.close();
      };
      this._saveChain = this._saveChain.then(run, run);
      return this._saveChain;
    },

    _saveChain: Promise.resolve(),

    _extractInlinePhotos(snapshot) {
      const blobs = new Map();
      const dehydrateList = (arr) =>
        Array.isArray(arr)
          ? arr.map((p) => {
              if (p && typeof p === 'object' && typeof p.url === 'string' && p.url.startsWith('data:')) {
                const bid = String(p._blobId || p.id || makeId('PHB'));
                blobs.set(bid, p.url);
                return { ...p, url: '', _blobId: bid };
              }
              return p;
            })
          : arr;

      const compact = {
        ...snapshot,
        activeClocks: Object.fromEntries(
          Object.entries(snapshot.activeClocks || {}).map(([k, v]) => [
            k,
            v ? { ...v, punchPhotos: dehydrateList(v.punchPhotos) } : v
          ])
        ),
        activeClocksByEntry: Object.fromEntries(
          Object.entries(snapshot.activeClocksByEntry || {}).map(([k, v]) => [
            k,
            v ? { ...v, punchPhotos: dehydrateList(v.punchPhotos) } : v
          ])
        ),
        timeEntries: (snapshot.timeEntries || []).map((te) => ({
          ...te,
          punchPhotos: dehydrateList(te.punchPhotos)
        })),
        dailyLogs: (snapshot.dailyLogs || []).map((dl) => ({
          ...dl,
          photos: dehydrateList(dl.photos)
        })),
        outbox: (snapshot.outbox || []).map((op) => {
          if (!op || typeof op !== 'object') return op;
          if (op.type === 'UPLOAD_PUNCH_PHOTOS') {
            return { ...op, punchPhotos: dehydrateList(op.punchPhotos), _photosInIdb: false };
          }
          if (op.type === 'UPLOAD_DAILY_LOG_PHOTOS') {
            return {
              ...op,
              log: op.log ? { ...op.log, photos: dehydrateList(op.log.photos) } : op.log,
              _photosInIdb: false
            };
          }
          if (op.type === 'UPSERT_DAILY_LOG' && op.log) {
            return { ...op, log: { ...op.log, photos: dehydrateList(op.log.photos) } };
          }
          if (op.type === 'UPSERT_TIME_ENTRY' && op.entry) {
            return { ...op, entry: { ...op.entry, punchPhotos: dehydrateList(op.entry.punchPhotos) } };
          }
          if (op.type === 'UPSERT_ACTIVE_CLOCK' && op.clock) {
            return { ...op, clock: { ...op.clock, punchPhotos: dehydrateList(op.clock.punchPhotos) } };
          }
          return op;
        })
      };

      return { compact, blobs };
    },

    _stripInlinePhotosForLs(compactSnapshot) {
      return {
        ...compactSnapshot,
        timeEntries: (compactSnapshot.timeEntries || []).slice(0, 250),
        dailyLogs: (compactSnapshot.dailyLogs || []).slice(0, 120)
      };
    },

    save(snapshot) {
      // Extract inline data:image/ URLs into dedicated photo_blobs store without expensive JSON deep cloning
      const { compact, blobs } = this._extractInlinePhotos(snapshot);
      const run = async () => {
        const db = await this.open();
        let idbQuotaErr = false;
        if (db) {
          try {
            // Never overwrite IDB snapshot with degraded localStorage fallback state if IDB timed out at boot
            if (this.loadedFromLsFallback) {
              const existingSnap = await new Promise((resolve) => {
                const tx = db.transaction('kv', 'readonly');
                const req = tx.objectStore('kv').get('snapshot');
                req.onsuccess = () => resolve(req.result?.value || null);
                req.onerror = () => resolve(null);
                tx.onabort = () => resolve(null);
              });
              if (existingSnap && Array.isArray(existingSnap.outbox) && existingSnap.outbox.length > 0) {
                const curIds = new Set((compact.outbox || []).map((o) => o?.opId).filter(Boolean));
                const preserved = existingSnap.outbox.filter((o) => o && o.opId && !curIds.has(o.opId));
                if (preserved.length > 0) {
                  compact.outbox = [...preserved, ...(compact.outbox || [])];
                }
              }
              this.loadedFromLsFallback = false;
            }

            const hasBlobStore = db.objectStoreNames.contains(PHOTO_BLOB_STORE);
            const storeNames = hasBlobStore && blobs.size > 0 ? ['kv', PHOTO_BLOB_STORE] : ['kv'];
            await new Promise((resolve) => {
              const tx = db.transaction(storeNames, 'readwrite');
              tx.objectStore('kv').put({ key: 'snapshot', value: compact, updatedAt: Date.now() });
              if (hasBlobStore && blobs.size > 0) {
                const bStore = tx.objectStore(PHOTO_BLOB_STORE);
                const nowTs = Date.now();
                blobs.forEach((dataUrl, id) => {
                  bStore.put({ id, dataUrl, savedAt: nowTs });
                });
              }
              tx.oncomplete = () => resolve();
              tx.onerror = (ev) => {
                const err = ev?.target?.error || tx.error;
                if (err && (err.name === 'QuotaExceededError' || err.code === 22)) idbQuotaErr = true;
                resolve();
              };
              tx.onabort = (ev) => {
                const err = ev?.target?.error || tx.error;
                if (err && (err.name === 'QuotaExceededError' || err.code === 22)) idbQuotaErr = true;
                resolve();
              };
            });
          } catch (err) {
            if (err && (err.name === 'QuotaExceededError' || err.code === 22)) idbQuotaErr = true;
          }
        }
        try {
          const light = this._stripInlinePhotosForLs(compact);
          window.localStorage.setItem(LS_CACHE_KEY, JSON.stringify(light));
        } catch (err) {
          if (err && (err.name === 'QuotaExceededError' || err.code === 22)) idbQuotaErr = true;
        }
        if (idbQuotaErr && !this._quotaWarned) {
          this._quotaWarned = true;
          notify('Device storage is nearly full — please sync online and free space so punches save safely.', true);
        }
      };
      this._saveChain = this._saveChain.then(run, run);
      return this._saveChain;
    }
  };

  // =========================================================================
  // 3. ENGINE STATE & LISTENERS
  // =========================================================================
  const DEVICE_ID_KEY = 'act_device_id';
  const DEFAULT_BOOT_WINDOW_DAYS = 180;
  const MAX_SHIFT_HOURS_FLAG = 12;
  const CLOCK_DRIFT_FLAG_MS = 5 * 60 * 1000;

  function getDeviceId() {
    try {
      let id = window.localStorage.getItem(DEVICE_ID_KEY);
      if (!id) {
        id = 'DEV-' + Math.random().toString(36).slice(2, 8).toUpperCase() + '-' + Date.now().toString(36).slice(-4).toUpperCase();
        window.localStorage.setItem(DEVICE_ID_KEY, id);
      }
      return id;
    } catch {
      return 'DEV-SESSION';
    }
  }

  function getSessionToken() {
    return typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
  }

  const tkState = {
    initialized: false,
    localInitialized: false,
    remoteInitialized: false,
    syncing: false,
    lastSyncedAt: null,
    kioskLocked: false,
    loadedOlderEntries: false,
    loadedOlderDailyLogs: false,
    entriesArchiveStartDate: null,
    logsArchiveStartDate: null,
    bootWindowDays: DEFAULT_BOOT_WINDOW_DAYS,
    rules: JSON.parse(JSON.stringify(DEFAULT_RULES)),
    workClassifications: JSON.parse(JSON.stringify(DEFAULT_WORK_CLASSES)),
    activeClocks: {},        // { [employeeId]: latest activeClockObj } (UI compat view)
    activeClocksByEntry: {}, // { [entryId]: activeClockObj } (never-overwrite source of truth)
    timeEntries: [],         // newest first
    dailyLogs: [],           // newest first
    supervisorCrews: {},     // { [supervisorId]: [empId, ...] }
    auditLogs: [],           // newest first
    ptoLedgerByEmp: {},      // { [employeeId]: { workedHours, tier1WorkedHours, tier2WorkedHours, accruedHours, usedHours, entryCount, computedAt } }
    outbox: []               // queued offline mutations for active signed-in user
  };
  let _otherUserOutbox = []; // sidelined offline ops belonging to another user on a shared device
  let _pendingForceFlush = false;

  function rebuildActiveClocksView() {
    const byEmp = {};
    Object.values(tkState.activeClocksByEntry || {}).forEach((ac) => {
      if (!ac || !ac.employeeId) return;
      const prev = byEmp[ac.employeeId];
      if (!prev || String(ac.clockInIso || '') >= String(prev.clockInIso || '')) {
        byEmp[ac.employeeId] = ac;
      }
    });
    tkState.activeClocks = byEmp;
  }

  function getActiveClocksForEmployee(empId) {
    return Object.values(tkState.activeClocksByEntry || {})
      .filter((ac) => ac && ac.employeeId === empId)
      .sort((a, b) => String(a.clockInIso || '').localeCompare(String(b.clockInIso || '')));
  }

  const listeners = new Set();
  let realtimeChannel = null;
  let realtimePullTimer = null;
  let flushInFlight = false;

  function emitChange() {
    listeners.forEach((fn) => {
      try { fn(tkState); } catch (err) { console.error('[Timekeeping] listener error:', err); }
    });
  }

  function getCurrentOutboxOwnerId() {
    const emp = getActiveEmployee();
    if (emp && emp.id) return String(emp.id);
    if (typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId) return String(activeCrewEmployeeId);
    return null;
  }

  function partitionOutboxForActiveUser(allOps = null) {
    const combined = Array.isArray(allOps) ? allOps : [...tkState.outbox, ..._otherUserOutbox];
    const ownerId = getCurrentOutboxOwnerId();
    if (!ownerId) {
      // No signed-in user yet: hold all ops sidelined so none display or leak while signed out
      tkState.outbox = [];
      _otherUserOutbox = combined;
      return;
    }
    const mine = [];
    const others = [];
    combined.forEach((op) => {
      if (!op || typeof op !== 'object') return;
      if (!op.ownerEmployeeId || String(op.ownerEmployeeId) === ownerId) {
        mine.push(op);
      } else {
        others.push(op);
      }
    });
    tkState.outbox = mine;
    _otherUserOutbox = others;
  }

  function persistLocal() {
    return LocalStore.save({
      kioskLocked: tkState.kioskLocked,
      rules: tkState.rules,
      workClassifications: tkState.workClassifications,
      activeClocks: tkState.activeClocks,
      activeClocksByEntry: tkState.activeClocksByEntry,
      timeEntries: tkState.timeEntries,
      dailyLogs: tkState.dailyLogs,
      supervisorCrews: tkState.supervisorCrews,
      auditLogs: tkState.auditLogs.slice(0, 150),
      ptoLedgerByEmp: tkState.ptoLedgerByEmp,
      outbox: [...tkState.outbox, ..._otherUserOutbox]
    });
  }

  function queueOutboxOp(op) {
    const ownerEmployeeId = op.ownerEmployeeId || getCurrentOutboxOwnerId();
    tkState.outbox.push({
      opId: makeId('OP'),
      idempotencyKey: op.idempotencyKey || makeId('IDEM'),
      createdAt: new Date().toISOString(),
      ...(ownerEmployeeId ? { ownerEmployeeId } : {}),
      ...op
    });
  }

  // Coalesce repeated offline edits to the same time_entry while preserving both
  // original queue position (FIFO) and oldest expectedVersion (prevents self-inflicted conflict_copy rows)
  function replaceQueuedTimeEntryOp(entry, fallbackExpectedVersion) {
    let preservedExpectedVersion = fallbackExpectedVersion;
    let firstIdx = -1;
    for (let i = 0; i < tkState.outbox.length; i++) {
      const o = tkState.outbox[i];
      if (o.type === 'UPSERT_TIME_ENTRY' && o.entry?.id === entry.id) {
        if (firstIdx === -1) {
          firstIdx = i;
          preservedExpectedVersion = o.expectedVersion !== undefined ? o.expectedVersion : null;
        }
      }
    }
    const ownerEmployeeId = getCurrentOutboxOwnerId();
    const nextOp = {
      opId: makeId('OP'),
      idempotencyKey: makeId('IDEM'),
      createdAt: new Date().toISOString(),
      ...(ownerEmployeeId ? { ownerEmployeeId } : {}),
      type: 'UPSERT_TIME_ENTRY',
      entry: { ...entry, punchPhotos: normalizePunchPhotos(entry.punchPhotos) },
      expectedVersion: preservedExpectedVersion
    };
    if (firstIdx === -1) {
      tkState.outbox.push(nextOp);
      return;
    }
    const filtered = [];
    for (let i = 0; i < tkState.outbox.length; i++) {
      const o = tkState.outbox[i];
      if (i === firstIdx) {
        filtered.push(nextOp);
        continue;
      }
      if (o.type === 'UPSERT_TIME_ENTRY' && o.entry?.id === entry.id) continue;
      filtered.push(o);
    }
    tkState.outbox = filtered;
  }

  // Strict per-entity FIFO key derivation so dependent ops (e.g., clock-in -> clock-out -> edit -> delete)
  // never execute out of order if an earlier op for the same entity is backed off or failed.
  // Only ACTIVE_CLOCK ops key on clock_emp:<id> so an unrelated past timecard edit never blocks live punches.
  function getOutboxEntityKeys(op) {
    if (!op || !op.type) return [];
    const keys = [];
    if (op.type === 'UPSERT_ACTIVE_CLOCK') {
      if (op.clock?.entryId) keys.push(`punch:${op.clock.entryId}`);
      if (op.clock?.employeeId) keys.push(`clock_emp:${op.clock.employeeId}`);
    } else if (op.type === 'DELETE_ACTIVE_CLOCK') {
      if (op.entryId) keys.push(`punch:${op.entryId}`);
      if (op.employeeId) keys.push(`clock_emp:${op.employeeId}`);
    } else if (op.type === 'UPSERT_TIME_ENTRY') {
      if (op.entry?.id) keys.push(`punch:${op.entry.id}`);
    } else if (op.type === 'DELETE_TIME_ENTRY') {
      if (op.entryId) keys.push(`punch:${op.entryId}`);
    } else if (op.type === 'UPLOAD_PUNCH_PHOTOS') {
      if (op.entryId) keys.push(`punch:${op.entryId}`);
    } else if (op.type === 'UPSERT_DAILY_LOG') {
      if (op.log?.id) keys.push(`log:${op.log.id}`);
    } else if (op.type === 'UPLOAD_DAILY_LOG_PHOTOS' || op.type === 'DELETE_DAILY_LOG' || op.type === 'DELETE_LOG_PHOTOS') {
      if (op.logId) keys.push(`log:${op.logId}`);
    } else if (op.type === 'UPSERT_SUPERVISOR_CREW') {
      if (op.supervisorId) keys.push(`crew:${op.supervisorId}`);
    } else if (op.type === 'UPDATE_EMPLOYEE') {
      if (op.empId) keys.push(`emp:${op.empId}`);
    } else if (op.type === 'UPDATE_JOB') {
      if (op.jobId) keys.push(`job:${op.jobId}`);
    } else if (op.type === 'UPSERT_WORK_CLASS') {
      if (op.wc?.id) keys.push(`wc:${op.wc.id}`);
    } else if (op.type === 'DELETE_WORK_CLASS') {
      if (op.wcId) keys.push(`wc:${op.wcId}`);
    } else if (op.type === 'UPSERT_RULES') {
      keys.push('rules:default');
    }
    return keys;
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
    let rawMin = 0;
    if (!isPtoPayId(entry.payId) && entry.clockInIso && entry.clockOutIso) {
      const startMs = Date.parse(entry.clockInIso);
      const endMs = Date.parse(entry.clockOutIso);
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        rawMin = Math.round((endMs - startMs) / 60000);
      } else {
        const start = parseTimeToMinutes(entry.startTime);
        const end = parseTimeToMinutes(entry.endTime);
        rawMin = end >= start ? end - start : (1440 - start) + end;
      }
    } else {
      const start = parseTimeToMinutes(entry.startTime);
      const end = parseTimeToMinutes(entry.endTime);
      rawMin = end >= start ? end - start : (1440 - start) + end;
    }

    if (isPtoPayId(entry.payId)) {
      return Math.max(0, +(rawMin / 60).toFixed(2));
    }

    const unpaidBreak = Math.max(0, Number(entry.unpaidBreakMin) || 0);
    const netMin = Math.max(0, rawMin - unpaidBreak);
    return +(netMin / 60).toFixed(2);
  }

  function hoursToPtoWindow(hours) {
    const clampedMin = Math.min(24 * 60 - 1, Math.max(1, Math.round((Number(hours) || 0) * 60)));
    const startMin = clampedMin <= (15 * 60 + 59) ? 8 * 60 : 0;
    const endMin = Math.min(24 * 60 - 1, startMin + clampedMin);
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
    const parts = String(hireDateStr).slice(0, 10).split('-').map(Number);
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
    const parts = String(hireDateStr).slice(0, 10).split('-').map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return '';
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
      if (te.employeeId !== empId || te.date !== isoDateStr || te.conflictOfId) return;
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
      if (te.employeeId !== empId || te.conflictOfId) return;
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

  function getEmployeeTier2StartIso(hireDateStr, tier1MaxYears) {
    if (!hireDateStr) return '';
    const parts = String(hireDateStr).slice(0, 10).split('-').map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return '';
    const yearsInt = Math.max(0, Math.floor(Number.isFinite(tier1MaxYears) ? tier1MaxYears : 5));
    const cutoff = new Date(parts[0] + yearsInt, parts[1] - 1, parts[2]);
    return Number.isNaN(cutoff.getTime()) ? '' : formatIsoDateLocal(cutoff);
  }

  function applyPtoLedgerRows(rows, computedAt) {
    if (!Array.isArray(rows)) return false;
    const nextLedger = {};
    const stamp = computedAt || new Date().toISOString();
    const coreEmps = typeof window !== 'undefined' && Array.isArray(window.state?.employees) ? window.state.employees : [];
    const empById = new Map(coreEmps.map((e) => [String(e.id), e]));
    rows.forEach((row) => {
      if (!row || !row.employee_id) return;
      const eid = String(row.employee_id);
      nextLedger[eid] = {
        workedHours: Number(row.worked_hours) || 0,
        tier1WorkedHours: Number(row.tier1_worked_hours) || 0,
        tier2WorkedHours: Number(row.tier2_worked_hours) || 0,
        accruedHours: Number(row.accrued_hours) || 0,
        usedHours: Number(row.used_hours) || 0,
        entryCount: Number(row.entry_count) || 0,
        computedAt: stamp
      };
      const emp = empById.get(eid);
      if (emp) {
        if (row.pto_bal !== undefined && row.pto_bal !== null && Number.isFinite(Number(row.pto_bal))) {
          emp.pto_bal = Number(row.pto_bal);
        }
        if (row.last_anniversary_grant_year !== undefined && row.last_anniversary_grant_year !== null) {
          emp.last_anniversary_grant_year = Number(row.last_anniversary_grant_year);
        }
      }
    });
    tkState.ptoLedgerByEmp = nextLedger;
    return true;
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
        nextAnniversary: '',
        ledgerSource: 'window'
      };
    }

    const pol = getEmployeePtoPolicy(emp);
    const years = getYearsOfService(emp.hire_date);
    const tier1Max = Number.isFinite(Number(pol.tier1MaxYears)) ? Number(pol.tier1MaxYears) : 5;
    const tier1Rate = Number.isFinite(Number(pol.tier1Rate)) ? Number(pol.tier1Rate) : 0.02;
    const tier2Rate = Number.isFinite(Number(pol.tier2Rate)) ? Number(pol.tier2Rate) : 0.04;
    const activeRate = years < tier1Max ? tier1Rate : tier2Rate;
    const tier2StartIso = getEmployeeTier2StartIso(emp.hire_date, tier1Max);

    const rateForEntry = (te) =>
      (tier2StartIso && te?.date && String(te.date) >= tier2StartIso) ? tier2Rate : tier1Rate;

    const serverLedger = tkState.ptoLedgerByEmp && tkState.ptoLedgerByEmp[emp.id];
    let workedHours = 0;
    let accruedHoursRaw = 0;
    let usedHours = 0;
    let ledgerSource = 'window';

    if (serverLedger && typeof serverLedger === 'object') {
      ledgerSource = 'server';
      workedHours = Number(serverLedger.workedHours) || 0;
      accruedHoursRaw = Number(serverLedger.accruedHours) || 0;
      usedHours = Number(serverLedger.usedHours) || 0;

      // Blend brand-new unsynced offline entries (expectedVersion === null) not yet in Postgres ledger
      const seenPendingIds = new Set();
      (tkState.outbox || []).forEach((op) => {
        if (!op || op.type !== 'UPSERT_TIME_ENTRY' || !op.entry) return;
        if (op.expectedVersion !== null && op.expectedVersion !== undefined) return;
        const te = op.entry;
        if (te.employeeId !== emp.id || te.conflictOfId || !te.id || seenPendingIds.has(te.id)) return;
        seenPendingIds.add(te.id);
        const hrs = calcEntryHours(te);
        if (isPtoPayId(te.payId)) {
          usedHours += hrs;
        } else {
          workedHours += hrs;
          accruedHoursRaw += hrs * rateForEntry(te);
        }
      });
    } else {
      // Fallback when offline before first server sync or before Step 4 RPC is deployed
      tkState.timeEntries.forEach((te) => {
        if (te.employeeId !== emp.id || te.conflictOfId) return;
        const hrs = calcEntryHours(te);
        if (isPtoPayId(te.payId)) {
          usedHours += hrs;
        } else {
          workedHours += hrs;
          accruedHoursRaw += hrs * rateForEntry(te);
        }
      });
    }

    const ac = tkState.activeClocks[emp.id];
    if (ac) {
      const liveHrs = getActiveClockHours(ac);
      workedHours += liveHrs;
      accruedHoursRaw += liveHrs * activeRate;
    }

    const accruedHours = +accruedHoursRaw.toFixed(2);
    const rawBal = Number(emp.pto_bal ?? 40);
    const baseBalance = +(Number.isFinite(rawBal) ? rawBal : 40).toFixed(2);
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
      nextAnniversary: getNextAnniversary(emp.hire_date),
      ledgerSource
    };
  }

  async function applyAnniversaryPtoGrants(refDate = new Date()) {
    // Anniversary grants are now executed atomically on the server via act_grant_due_anniversary_pto()
    // (daily cron + inside act_get_pto_ledger). Skip client mutation whenever server ledger is active.
    if (tkState.ptoLedgerByEmp && Object.keys(tkState.ptoLedgerByEmp).length > 0) {
      return 0;
    }
    const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
    if (!token || getEffectiveRole() !== 'admin') return 0;

    const curYear = refDate.getFullYear();
    const today = new Date(curYear, refDate.getMonth(), refDate.getDate());
    const updatedEmps = [];

    getEmployees(true).forEach((emp) => {
      if (!emp.hire_date) return;
      const parts = String(emp.hire_date).slice(0, 10).split('-').map(Number);
      if (parts.length !== 3 || parts.some(Number.isNaN)) return;
      const [hy, hm, hd] = parts;
      if (curYear <= hy) return;
      const thisYearAnniv = new Date(curYear, hm - 1, hd);
      const lastGrantYear = Number(emp.last_anniversary_grant_year) || hy;
      if (today >= thisYearAnniv && lastGrantYear < curYear) {
        const pol = getEmployeePtoPolicy(emp);
        const grant = Number(pol.annualGrantHours) || 0;
        const baseBal = (emp.pto_bal !== null && emp.pto_bal !== undefined && emp.pto_bal !== '' && Number.isFinite(Number(emp.pto_bal)))
          ? Number(emp.pto_bal)
          : 40;
        emp.pto_bal = +(baseBal + grant).toFixed(2);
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
  function computeWeeklyHoursSummary(weekOffset = 0, { includeLiveClocks = true } = {}) {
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

    if (includeLiveClocks && bounds.isCurrentWeek) {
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
    const jobEntries = tkState.timeEntries.filter((te) => te.jobId === jobId && te.status !== 'Requested' && !isPtoPayId(te.payId));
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
            buildQuery(false).range(from, Math.min(from + step - 1, maxRows - 1))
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

  function haversineMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function computeSoftGeofenceFlag(job, gpsIn, gpsOut) {
    if (!job) return '';
    const jLat = Number(job.lat ?? job.latitude ?? job.site_lat);
    const jLng = Number(job.lng ?? job.longitude ?? job.site_lng);
    if (!Number.isFinite(jLat) || !Number.isFinite(jLng) || (jLat === 0 && jLng === 0)) return '';
    const radiusM = Number(job.geofence_radius_m || job.geofenceRadiusM || 500);
    const flags = [];
    const checkFix = (gps, label) => {
      if (!gps || !Number.isFinite(Number(gps.lat)) || !Number.isFinite(Number(gps.lng))) return;
      const dist = Math.round(haversineMeters(jLat, jLng, Number(gps.lat), Number(gps.lng)));
      const acc = Math.max(0, Number(gps.accuracyM) || 0);
      // Account for GPS horizontal uncertainty circle so indoor/cell-tower fixes do not false-alarm
      if (dist - acc > radiusM) {
        flags.push(`${label} ${dist}m off-site${acc > 100 ? ` (±${Math.round(acc)}m)` : ''}`);
      }
    };
    checkFix(gpsIn, 'Clock-in');
    checkFix(gpsOut, 'Clock-out');
    return flags.join(' · ');
  }

  function computeClockDriftFlag(deviceIso, serverIso, { futureOnly = false } = {}) {
    if (!deviceIso || !serverIso) return '';
    const dMs = new Date(deviceIso).getTime();
    const sMs = new Date(serverIso).getTime();
    if (!Number.isFinite(dMs) || !Number.isFinite(sMs)) return '';
    const diffMs = dMs - sMs;
    if (futureOnly && diffMs <= CLOCK_DRIFT_FLAG_MS) return '';
    if (Math.abs(diffMs) <= CLOCK_DRIFT_FLAG_MS) return '';
    const mins = Math.round(Math.abs(diffMs) / 60000);
    return diffMs > 0 ? `Future device clock (+${mins}m)` : `Slow device clock (-${mins}m)`;
  }

  function isLongOrForgottenClock(ac) {
    if (!ac || !ac.clockInIso) return false;
    const hrs = getActiveClockHours(ac);
    if (hrs >= MAX_SHIFT_HOURS_FLAG) return true;
    const startDate = formatIsoDateLocal(new Date(ac.clockInIso));
    const todayDate = formatIsoDateLocal(new Date());
    return Boolean(startDate && todayDate && startDate < todayDate);
  }

  function toDbTimeEntry(te) {
    return {
      id: te.id,
      employee_id: te.employeeId,
      work_date: te.date,
      start_time: te.startTime,
      end_time: te.endTime,
      clock_in_iso: te.clockInIso || null,
      clock_out_iso: te.clockOutIso || null,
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
      gps_out: te.gpsOut || null,
      notes: te.notes || '',
      punch_photos: normalizePunchPhotos(te.punchPhotos)
        .filter((p) => p.url && !p.url.startsWith('data:'))
        .map(stripPhotoLocalMeta),
      version: Number(te.version) || 1,
      idempotency_key: te.idempotencyKey || te.id,
      device_id: te.deviceId || getDeviceId(),
      device_timestamp: te.deviceTimestamp || new Date().toISOString(),
      conflict_of_id: te.conflictOfId || null,
      conflict_reason: te.conflictReason || null,
      late_submission_flag: Boolean(te.lateSubmissionFlag),
      geofence_flag: te.geofenceFlag || null,
      clock_drift_flag: te.clockDriftFlag || null,
      overlap_override_note: te.overlapOverrideNote || null,
      updated_at: new Date().toISOString()
    };
  }

  function fromDbTimeEntry(r) {
    const deviceTs = r.device_timestamp || null;
    const serverTs = r.server_received_at || null;
    // Offline-queued punches legitimately have device_timestamp hours earlier than server_received_at;
    // only derive future-clock drift from stored timestamps (live slow-clock drift is stamped at RPC dispatch time).
    const driftFlag = r.clock_drift_flag || computeClockDriftFlag(deviceTs, serverTs, { futureOnly: true });
    return {
      id: r.id,
      employeeId: r.employee_id,
      date: r.work_date,
      startTime: r.start_time,
      endTime: r.end_time,
      clockInIso: r.clock_in_iso || '',
      clockOutIso: r.clock_out_iso || '',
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
      gpsOut: r.gps_out || null,
      notes: r.notes || '',
      punchPhotos: normalizePunchPhotos(r.punch_photos),
      version: Number(r.version) || 1,
      idempotencyKey: r.idempotency_key || r.id,
      deviceId: r.device_id || '',
      deviceTimestamp: deviceTs,
      serverReceivedAt: serverTs,
      conflictOfId: r.conflict_of_id || '',
      conflictReason: r.conflict_reason || '',
      lateSubmissionFlag: Boolean(r.late_submission_flag),
      geofenceFlag: r.geofence_flag || '',
      clockDriftFlag: driftFlag || '',
      overlapOverrideNote: r.overlap_override_note || '',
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
      punch_photos: normalizePunchPhotos(ac.punchPhotos)
        .filter((p) => p.url && !p.url.startsWith('data:'))
        .map(stripPhotoLocalMeta),
      device_id: ac.deviceId || getDeviceId(),
      device_timestamp: ac.deviceTimestamp || ac.clockInIso || new Date().toISOString(),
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
      punchPhotos: normalizePunchPhotos(r.punch_photos),
      deviceId: r.device_id || '',
      deviceTimestamp: r.device_timestamp || null,
      serverReceivedAt: r.server_received_at || null
    };
  }

  function isTransientNetworkError(errMsg) {
    return /timed out|timeout|network|failed to fetch|load failed|abort|502|503|504|500|offline|econn|socket|rate|429/i.test(String(errMsg || ''));
  }

  async function flushOutbox({ silent = true, force = false } = {}) {
    if (flushInFlight) {
      if (force) _pendingForceFlush = true;
      return { ok: false, busy: true, flushed: 0 };
    }
    if (!isAppOnline() || tkState.outbox.length === 0) return { ok: true, flushed: 0 };
    const sb = getSupabase();
    if (!sb) return { ok: false, flushed: 0 };
    const token = getSessionToken();
    if (!token) return { ok: false, flushed: 0 };

    const flushEpoch = Number(window._actAuthEpoch) || 0;
    const activeOwnerId = getCurrentOutboxOwnerId();

    flushInFlight = true;
    let flushed = 0;
    let failedInPass = 0;
    let consecutiveNetErrors = 0;
    let needsRefreshAfterFlush = false;
    let needsPtoLedgerRefresh = false;
    let spawnedFollowUp = false;
    const nowMs = Date.now();
    if (force) {
      tkState.outbox.forEach((o) => {
        o.nextRetryAt = 0;
        if (o.quarantined) {
          o.quarantined = false;
          o.attempts = 0;
        }
      });
    }
    const snapshot = tkState.outbox.slice();
    const succeededOpIds = new Set();
    const failedMetaByOpId = new Map();
    const blockedEntities = new Set();

    const checkRpc = (res, fallbackMsg) => {
      if (res.error) return res.error;
      if (res.data && res.data.ok === false) return new Error(res.data.error || fallbackMsg);
      return null;
    };

    const checkpointFollowUp = async (followOp) => {
      spawnedFollowUp = true;
      tkState.outbox.push(followOp);
      try { await persistLocal(); } catch (_) {}
    };

    try {
      for (let i = 0; i < snapshot.length; i++) {
        if ((Number(window._actAuthEpoch) || 0) !== flushEpoch || getSessionToken() !== token) {
          break;
        }
        if (consecutiveNetErrors >= 2) {
          // Lie-Fi fast abort: stop hanging serial outbox RPCs after 2 consecutive network/timeout failures
          break;
        }
        const op = snapshot[i];
        // Cross-user isolation: never replay another user's queued ops under current user's session token
        if (op.ownerEmployeeId && activeOwnerId && String(op.ownerEmployeeId) !== activeOwnerId) {
          continue;
        }
        if (!force && op.quarantined) {
          // Quarantined op after 5 permanent rejections: skip without blocking unrelated future punches
          continue;
        }
        const entityKeys = getOutboxEntityKeys(op);
        if (entityKeys.some((k) => blockedEntities.has(k))) {
          entityKeys.forEach((k) => blockedEntities.add(k));
          continue;
        }
        if (!force && op.nextRetryAt && Number(op.nextRetryAt) > nowMs) {
          entityKeys.forEach((k) => blockedEntities.add(k));
          continue;
        }
        try {
          let err = null;

          if (op.type === 'UPSERT_ACTIVE_CLOCK') {
            const allPhotos = normalizePunchPhotos(op.clock.punchPhotos);
            const hasPendingLocalPhotos = allPhotos.some((p) => (typeof p.url === 'string' && p.url.startsWith('data:')) || (!p.url && p._blobId));
            const lightClock = hasPendingLocalPhotos
              ? { ...op.clock, punchPhotos: allPhotos.filter((p) => p.url && !p.url.startsWith('data:')) }
              : op.clock;
            const res = await sb.rpc('act_upsert_active_clock', {
              p_session_token: token,
              p_clock: toDbActiveClock(lightClock)
            });
            err = checkRpc(res, 'Active clock sync failed');
            if (!err && hasPendingLocalPhotos) {
              await checkpointFollowUp({
                opId: makeId('OP'),
                idempotencyKey: makeId('IDEM'),
                createdAt: new Date().toISOString(),
                ...(op.ownerEmployeeId ? { ownerEmployeeId: op.ownerEmployeeId } : {}),
                type: 'UPLOAD_PUNCH_PHOTOS',
                target: 'active_clock',
                entryId: op.clock.entryId,
                employeeId: op.clock.employeeId,
                punchPhotos: allPhotos
              });
            }
          } else if (op.type === 'DELETE_ACTIVE_CLOCK') {
            const res = await sb.rpc('act_delete_active_clock', {
              p_session_token: token,
              p_entry_id: op.entryId || null,
              p_employee_id: op.entryId ? null : (op.employeeId || null)
            });
            err = checkRpc(res, 'Delete active clock failed');
          } else if (op.type === 'UPSERT_TIME_ENTRY') {
            const allPhotos = normalizePunchPhotos(op.entry.punchPhotos);
            const hasPendingLocalPhotos = allPhotos.some((p) => (typeof p.url === 'string' && p.url.startsWith('data:')) || (!p.url && p._blobId));
            const lightEntry = hasPendingLocalPhotos
              ? { ...op.entry, punchPhotos: allPhotos.filter((p) => p.url && !p.url.startsWith('data:')) }
              : op.entry;
            const requestSentAt = new Date().toISOString();
            const res = await sb.rpc('act_upsert_time_entry', {
              p_session_token: token,
              p_entry: toDbTimeEntry(lightEntry),
              p_expected_version: op.expectedVersion != null ? Number(op.expectedVersion) : null
            });
            err = checkRpc(res, 'Time entry sync failed');
            if (!err) {
              const resolution = res.data?.resolution || 'saved';
              const newVersion = typeof res.data?.version === 'number' ? res.data.version : null;
              const local = tkState.timeEntries.find((t) => t.id === op.entry.id);
              if (local) {
                local.syncStatus = 'synced';
                if (newVersion !== null) local.version = newVersion;
                if (res.data?.server_received_at) {
                  local.serverReceivedAt = res.data.server_received_at;
                  // Compare dispatch time (not stale offline creation time) against server clock
                  const drift = computeClockDriftFlag(requestSentAt, res.data.server_received_at);
                  if (drift) local.clockDriftFlag = drift;
                }
              }
              // Propagate confirmed server version onto any coalesced follow-up UPSERT_TIME_ENTRY queued mid-flush
              if (newVersion !== null) {
                tkState.outbox.forEach((o) => {
                  if (o.opId !== op.opId && o.type === 'UPSERT_TIME_ENTRY' && o.entry?.id === op.entry.id) {
                    o.expectedVersion = newVersion;
                  }
                });
              }
              if (resolution === 'conflict_copy') {
                needsRefreshAfterFlush = true;
                notify('Offline edit conflicted with a newer save — preserved as a Conflict Copy for Supervisor review.', true);
              } else if (resolution === 'quarantined') {
                needsRefreshAfterFlush = true;
                notify('Late offline punch targeted a Locked pay period — quarantined for Admin review without altering locked payroll.', true);
              }
              if (hasPendingLocalPhotos) {
                await checkpointFollowUp({
                  opId: makeId('OP'),
                  idempotencyKey: makeId('IDEM'),
                  createdAt: new Date().toISOString(),
                  ...(op.ownerEmployeeId ? { ownerEmployeeId: op.ownerEmployeeId } : {}),
                  type: 'UPLOAD_PUNCH_PHOTOS',
                  target: 'time_entry',
                  entryId: op.entry.id,
                  employeeId: op.entry.employeeId,
                  punchPhotos: allPhotos
                });
              }
            }
          } else if (op.type === 'UPLOAD_PUNCH_PHOTOS') {
            const rawPhotos = Array.isArray(op.punchPhotos) && op.punchPhotos.length > 0
              ? op.punchPhotos
              : (tkState.activeClocksByEntry[op.entryId]?.punchPhotos || tkState.timeEntries.find((t) => t.id === op.entryId)?.punchPhotos || []);
            if (rawPhotos.length === 0) {
              console.warn('[Timekeeping] Skipping empty/evicted UPLOAD_PUNCH_PHOTOS op:', op.entryId);
            } else {
              const uploadedPunchPhotos = await uploadPunchPhotosToStorage(
                sb,
                op.entryId || op.employeeId,
                rawPhotos
              );
              syncUploadedPunchPhotosIntoLocalState(op.entryId, op.employeeId, uploadedPunchPhotos);
              const stillHasLocal = uploadedPunchPhotos.some((p) => (typeof p.url === 'string' && p.url.startsWith('data:')) || (!p.url && p._blobId));
              const mergePunchPhotosById = (existingList, nextList) => {
                const byId = new Map();
                normalizePunchPhotos(existingList).forEach((p) => { if (p && p.id) byId.set(p.id, p); });
                normalizePunchPhotos(nextList).forEach((p) => { if (p && p.id) byId.set(p.id, p); });
                return Array.from(byId.values());
              };
              const remoteOnly = uploadedPunchPhotos.filter((p) => p.url && !p.url.startsWith('data:')).map(stripPhotoLocalMeta);
              if (remoteOnly.length > 0 && op.target === 'active_clock') {
                const curClock = tkState.activeClocksByEntry[op.entryId];
                if (curClock) {
                  const merged = mergePunchPhotosById(curClock.punchPhotos, uploadedPunchPhotos);
                  curClock.punchPhotos = merged;
                  const remoteMerged = merged.filter((p) => p.url && !p.url.startsWith('data:')).map(stripPhotoLocalMeta);
                  const res = await sb.rpc('act_upsert_active_clock', {
                    p_session_token: token,
                    p_clock: toDbActiveClock({ ...curClock, punchPhotos: remoteMerged })
                  });
                  err = checkRpc(res, 'Active clock photo patch failed');
                }
              } else if (remoteOnly.length > 0 && op.target === 'time_entry') {
                const curEntry = tkState.timeEntries.find((t) => t.id === op.entryId);
                if (curEntry) {
                  const merged = mergePunchPhotosById(curEntry.punchPhotos, uploadedPunchPhotos);
                  curEntry.punchPhotos = merged;
                  const remoteMerged = merged.filter((p) => p.url && !p.url.startsWith('data:')).map(stripPhotoLocalMeta);
                  // Use act_attach_time_entry_photos so photo attachment NEVER bumps version or triggers conflict copies
                  const res = await sb.rpc('act_attach_time_entry_photos', {
                    p_session_token: token,
                    p_entry_id: op.entryId,
                    p_punch_photos: remoteMerged
                  });
                  err = checkRpc(res, 'Time entry photo attach failed');
                }
              }
              if (!err && stillHasLocal) {
                err = new Error('Punch photo upload deferred');
              }
            }
          } else if (op.type === 'DELETE_TIME_ENTRY') {
            const res = await sb.rpc('act_delete_time_entry', {
              p_session_token: token,
              p_entry_id: op.entryId
            });
            err = checkRpc(res, 'Delete time entry failed');
            if (!err && Array.isArray(op.storagePaths) && op.storagePaths.length > 0) {
              try {
                await sb.storage.from(PUNCH_PHOTO_BUCKET).remove(op.storagePaths);
              } catch (stErr) {
                console.warn('[Timekeeping] Punch photo cleanup skipped:', stErr?.message || stErr);
              }
            }
          } else if (op.type === 'UPSERT_DAILY_LOG') {
            const allPhotos = normalizeDailyLogPhotos(op.log.photos);
            const hasPendingLocalPhotos = allPhotos.some((p) => (typeof p.url === 'string' && p.url.startsWith('data:')) || (!p.url && p._blobId));
            const remotePhotos = allPhotos.filter((p) => p.url && !p.url.startsWith('data:')).map(stripPhotoLocalMeta);

            const res = await sb.rpc('act_upsert_daily_log', {
              p_session_token: token,
              p_log: {
                id: op.log.id,
                log_date: op.log.date,
                job_id: op.log.jobId,
                author_id: op.log.authorId || null,
                author: op.log.author,
                weather: op.log.weather || '',
                crew_count: Number(op.log.crewCount) || 1,
                concrete_yards: Number(op.log.concreteYards) || 0,
                notes: op.log.notes || '',
                photos: remotePhotos,
                created_at: op.log.createdAt || new Date().toISOString()
              }
            });
            err = checkRpc(res, 'Daily log sync failed');
            if (!err && hasPendingLocalPhotos) {
              await checkpointFollowUp({
                opId: makeId('OP'),
                idempotencyKey: makeId('IDEM'),
                createdAt: new Date().toISOString(),
                ...(op.ownerEmployeeId ? { ownerEmployeeId: op.ownerEmployeeId } : {}),
                type: 'UPLOAD_DAILY_LOG_PHOTOS',
                logId: op.log.id,
                log: { ...op.log, photos: allPhotos }
              });
            }
          } else if (op.type === 'UPLOAD_DAILY_LOG_PHOTOS') {
            const localLog = tkState.dailyLogs.find((dl) => dl.id === op.logId);
            const mergedSourcePhotos = normalizeDailyLogPhotos(
              localLog?.photos?.length ? localLog.photos : op.log?.photos
            );
            const sourceLog = localLog ? { ...localLog, photos: mergedSourcePhotos } : (op.log ? { ...op.log, photos: mergedSourcePhotos } : null);
            if (!sourceLog || sourceLog.photos.length === 0) {
              console.warn('[Timekeeping] Skipping empty/evicted UPLOAD_DAILY_LOG_PHOTOS op:', op.logId);
            } else {
              const uploadedPhotos = await uploadDailyLogPhotosToStorage(sb, sourceLog);
              if (op.log) op.log.photos = uploadedPhotos;
              if (localLog) localLog.photos = uploadedPhotos;

              const stillHasLocal = uploadedPhotos.some((p) => (typeof p.url === 'string' && p.url.startsWith('data:')) || (!p.url && p._blobId));
              const remotePhotos = uploadedPhotos.filter((p) => p.url && !p.url.startsWith('data:')).map(stripPhotoLocalMeta);
              if (remotePhotos.length > 0) {
                const patchRes = await sb.rpc('act_upsert_daily_log', {
                  p_session_token: token,
                  p_log: {
                    id: sourceLog.id,
                    log_date: sourceLog.date,
                    job_id: sourceLog.jobId,
                    author_id: sourceLog.authorId || null,
                    author: sourceLog.author,
                    weather: sourceLog.weather || '',
                    crew_count: Number(sourceLog.crewCount) || 1,
                    concrete_yards: Number(sourceLog.concreteYards) || 0,
                    notes: sourceLog.notes || '',
                    photos: remotePhotos,
                    created_at: sourceLog.createdAt || new Date().toISOString()
                  }
                });
                err = checkRpc(patchRes, 'Daily log photo patch failed');
              }
              if (!err && stillHasLocal) {
                err = new Error('Some daily log photos deferred for retry');
              }
            }
          } else if (op.type === 'DELETE_DAILY_LOG') {
            const res = await sb.rpc('act_delete_daily_log', {
              p_session_token: token,
              p_log_id: op.logId
            });
            err = checkRpc(res, 'Delete daily log failed');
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
            const res = await sb.rpc('act_upsert_supervisor_crew', {
              p_session_token: token,
              p_supervisor_id: op.supervisorId,
              p_member_ids: op.memberIds
            });
            err = checkRpc(res, 'Supervisor crew sync failed');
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
            const res = await sb.rpc('act_upsert_work_class', {
              p_session_token: token,
              p_wc: { id: op.wc.id, code: op.wc.code, name: op.wc.name }
            });
            err = checkRpc(res, 'Work classification sync failed');
          } else if (op.type === 'DELETE_WORK_CLASS') {
            const res = await sb.rpc('act_delete_work_class', {
              p_session_token: token,
              p_id: op.wcId
            });
            err = checkRpc(res, 'Delete work classification failed');
          } else if (op.type === 'UPSERT_RULES') {
            const res = await sb.rpc('act_upsert_app_setting', {
              p_session_token: token,
              p_id: RULES_SETTINGS_ID,
              p_ocr_api_key: JSON.stringify(op.rules)
            });
            err = checkRpc(res, 'Timekeeping rules sync failed');
          } else if (op.type === 'UPSERT_AUDIT') {
            const res = await sb.rpc('act_insert_time_audit_log', {
              p_session_token: token,
              p_row: op.row
            });
            err = checkRpc(res, 'Audit log sync failed');
          }

          if (err) throw err;
          consecutiveNetErrors = 0;
          succeededOpIds.add(op.opId);
          flushed += 1;
          if (
            op.type === 'UPSERT_TIME_ENTRY' ||
            op.type === 'DELETE_TIME_ENTRY' ||
            op.type === 'UPSERT_RULES' ||
            op.type === 'UPDATE_EMPLOYEE'
          ) {
            needsPtoLedgerRefresh = true;
          }
        } catch (opErr) {
          failedInPass += 1;
          const errMsg = String(opErr?.message || opErr || 'Sync failed').slice(0, 180);
          const transient = isTransientNetworkError(errMsg);
          if (transient) {
            consecutiveNetErrors += 1;
          } else {
            consecutiveNetErrors = 0;
          }
          const prevAttempts = Number(op.attempts) || 0;
          const nextAttempts = prevAttempts + 1;
          const shouldQuarantine = !transient && nextAttempts >= 5;
          if (!shouldQuarantine) {
            entityKeys.forEach((k) => blockedEntities.add(k));
          }
          const backoffMs = Math.min(5 * 60 * 1000, 10000 * Math.pow(2, Math.min(nextAttempts - 1, 5)));
          failedMetaByOpId.set(op.opId, {
            attempts: nextAttempts,
            lastError: errMsg,
            quarantined: shouldQuarantine,
            nextRetryAt: Date.now() + backoffMs
          });
          console.warn('[Timekeeping] Outbox op deferred:', op.type, `(attempt ${nextAttempts}${shouldQuarantine ? ', quarantined' : ''})`, errMsg);
        }
      }

      if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) {
        return { ok: false, flushed, failed: failedInPass };
      }

      // Race-safe removal: only strip succeeded opIds so punches added mid-flush are never dropped
      tkState.outbox = tkState.outbox
        .filter((o) => !succeededOpIds.has(o.opId))
        .map((o) => {
          const meta = failedMetaByOpId.get(o.opId);
          return meta ? { ...o, ...meta } : o;
        });

      if (flushed > 0 || spawnedFollowUp || failedInPass > 0) {
        if (flushed > 0) tkState.lastSyncedAt = new Date().toISOString();
        await persistLocal();
        emitChange();
        if (!silent && flushed > 0) notify(`Synced ${flushed} queued time update(s)`, false);
      }
      if (needsRefreshAfterFlush) {
        setTimeout(() => syncFromSupabase({ includeAll: false }), 250);
      } else if (needsPtoLedgerRefresh) {
        setTimeout(() => refreshPtoLedgerFromServer().catch(() => {}), 300);
      }
      if (spawnedFollowUp) {
        setTimeout(() => flushOutbox({ silent: true }), 400);
      }
      return { ok: tkState.outbox.length === 0, flushed, failed: failedInPass };
    } finally {
      flushInFlight = false;
      if (_pendingForceFlush) {
        _pendingForceFlush = false;
        setTimeout(() => flushOutbox({ silent: false, force: true }), 150);
      }
    }
  }

  let _ptoLedgerRefreshInFlight = null;
  async function refreshPtoLedgerFromServer() {
    const sb = getSupabase();
    const token = getSessionToken();
    if (!sb || !isAppOnline() || !token) return false;
    if (_ptoLedgerRefreshInFlight) return _ptoLedgerRefreshInFlight;
    const reqEpoch = Number(window._actAuthEpoch) || 0;
    _ptoLedgerRefreshInFlight = (async () => {
      try {
        const res = await sb.rpc('act_get_pto_ledger', { p_session_token: token });
        if ((Number(window._actAuthEpoch) || 0) !== reqEpoch || getSessionToken() !== token) return false;
        if (!res.error && res.data?.ok === true && Array.isArray(res.data.ledger)) {
          applyPtoLedgerRows(res.data.ledger, res.data.computed_at);
          await persistLocal();
          emitChange();
          return true;
        }
        return false;
      } catch {
        return false;
      }
    })().finally(() => {
      _ptoLedgerRefreshInFlight = null;
    });
    return _ptoLedgerRefreshInFlight;
  }

  function applyPendingEntityPatchesToCoreState() {
    const allOps = [...(tkState.outbox || []), ..._otherUserOutbox];
    const coreEmps = typeof window !== 'undefined' && Array.isArray(window.state?.employees) ? window.state.employees : [];
    const coreJobs = typeof window !== 'undefined' && Array.isArray(window.state?.jobs) ? window.state.jobs : [];
    const coreAllJobs = typeof window !== 'undefined' && Array.isArray(window.state?.allJobs) ? window.state.allJobs : [];
    allOps.forEach((op) => {
      if (!op || !op.patch) return;
      if (op.type === 'UPDATE_EMPLOYEE' && op.empId) {
        const emp = coreEmps.find((e) => e.id === op.empId);
        if (emp) Object.assign(emp, op.patch);
      } else if (op.type === 'UPDATE_JOB' && op.jobId) {
        const j1 = coreJobs.find((j) => j.id === op.jobId);
        if (j1) Object.assign(j1, op.patch);
        const j2 = coreAllJobs.find((j) => j.id === op.jobId);
        if (j2) Object.assign(j2, op.patch);
      }
    });
  }

  let _syncInFlightPromise = null;
  let _syncInFlightScope = null;
  let _pendingFollowupSync = null;
  let _lastRealtimePullAt = 0;
  let _lastDeltaCursorIso = null;

  async function syncFromSupabase({ includeAll = true, includeDailyLogs = false, force = false, deltaOnly = false } = {}) {
    const sb = getSupabase();
    if (!sb || !isAppOnline()) return false;
    const syncToken = getSessionToken();
    if (!syncToken) return false;

    const reqWantLogs = Boolean(includeAll || includeDailyLogs);
    const useDelta = Boolean(deltaOnly && !includeAll && !force && _lastDeltaCursorIso && tkState.remoteInitialized);

    if (_syncInFlightPromise) {
      const scope = _syncInFlightScope || {};
      const alreadyCovered =
        !force &&
        (!includeAll || scope.includeAll) &&
        (!reqWantLogs || scope.includeDailyLogs) &&
        (useDelta || !scope.deltaOnly) &&
        (!tkState.loadedOlderEntries || scope.loadedOlderEntries) &&
        (!tkState.loadedOlderDailyLogs || scope.loadedOlderDailyLogs);
      if (alreadyCovered) return _syncInFlightPromise;

      _pendingFollowupSync = {
        includeAll: Boolean(_pendingFollowupSync?.includeAll || includeAll),
        includeDailyLogs: Boolean(_pendingFollowupSync?.includeDailyLogs || reqWantLogs),
        force: Boolean(_pendingFollowupSync?.force || force),
        deltaOnly: Boolean((_pendingFollowupSync ? _pendingFollowupSync.deltaOnly : true) && useDelta)
      };
      await _syncInFlightPromise;
      if (_pendingFollowupSync) {
        const nextOpts = _pendingFollowupSync;
        _pendingFollowupSync = null;
        return syncFromSupabase(nextOpts);
      }
      return true;
    }

    const syncEpoch = Number(window._actAuthEpoch) || 0;
    const isStaleSync = () => (Number(window._actAuthEpoch) || 0) !== syncEpoch || getSessionToken() !== syncToken;

    _syncInFlightScope = {
      includeAll: Boolean(includeAll),
      includeDailyLogs: reqWantLogs,
      deltaOnly: useDelta,
      loadedOlderEntries: Boolean(tkState.loadedOlderEntries),
      loadedOlderDailyLogs: Boolean(tkState.loadedOlderDailyLogs)
    };

    _syncInFlightPromise = (async () => {
      if (tkState.outbox.length > 0) {
        await flushOutbox({ silent: true });
      }
      if (isStaleSync()) return false;

      tkState.syncing = true;
      const syncStartIso = new Date().toISOString();
      try {
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - (tkState.bootWindowDays || DEFAULT_BOOT_WINDOW_DAYS));
        const cutoffIso = formatIsoDateLocal(cutoffDate);
        const deltaCursorWithSkew = useDelta
          ? new Date(Math.max(0, Date.parse(_lastDeltaCursorIso) - 60000)).toISOString()
          : null;

        const calls = [
          fetchAllTkRows(sb, 'active_clocks', {
            keyCol: 'entry_id',
            orders: [{ column: 'entry_id', ascending: true }]
          }),
          fetchAllTkRows(sb, 'time_entries', {
            keyCol: 'id',
            filter: useDelta
              ? (q) => q.gte('updated_at', deltaCursorWithSkew)
              : (tkState.loadedOlderEntries && tkState.entriesArchiveStartDate
                  ? (q) => q.or(`work_date.gte.${tkState.entriesArchiveStartDate},status.eq.Needs Review,conflict_of_id.not.is.null,late_submission_flag.eq.true`)
                  : (q) => q.or(`work_date.gte.${cutoffIso},status.eq.Needs Review,conflict_of_id.not.is.null,late_submission_flag.eq.true`)),
            orders: [
              { column: 'work_date', ascending: false, nullsFirst: false },
              { column: 'start_time', ascending: false, nullsFirst: false }
            ]
          }),
          useDelta
            ? Promise.resolve({ data: null, error: null })
            : sb.rpc('act_get_pto_ledger', { p_session_token: syncToken })
                .then((r) => r, () => ({ data: null, error: { code: 'RPC_UNAVAILABLE' } }))
        ];

        const wantDailyLogs = includeAll || includeDailyLogs;
        let logsResIdx = -1;
        let wcResIdx = -1;
        let crewsResIdx = -1;
        let rulesResIdx = -1;
        let auditResIdx = -1;

        if (wantDailyLogs) {
          logsResIdx = calls.length;
          calls.push(
            fetchAllTkRows(sb, 'daily_logs', {
              keyCol: 'id',
              filter: useDelta
                ? (q) => q.gte('updated_at', deltaCursorWithSkew)
                : (tkState.loadedOlderDailyLogs && tkState.logsArchiveStartDate
                    ? (q) => q.gte('log_date', tkState.logsArchiveStartDate)
                    : (q) => q.gte('log_date', cutoffIso)),
              orders: [
                { column: 'log_date', ascending: false, nullsFirst: false },
                { column: 'created_at', ascending: false, nullsFirst: false }
              ]
            })
          );
        }

        if (includeAll) {
          wcResIdx = calls.length;
          calls.push(
            fetchAllTkRows(sb, 'work_classifications', {
              keyCol: 'id',
              orders: [{ column: 'code', ascending: true }]
            })
          );
          crewsResIdx = calls.length;
          calls.push(
            fetchAllTkRows(sb, 'supervisor_crews', {
              keyCol: 'supervisor_id',
              orders: [{ column: 'supervisor_id', ascending: true }]
            })
          );
          rulesResIdx = calls.length;
          calls.push(
            sb.from('app_settings').select('ocr_api_key').eq('id', RULES_SETTINGS_ID).maybeSingle()
          );
          auditResIdx = calls.length;
          calls.push(
            sb.from('time_audit_logs')
              .select('id, ts, actor, entity, action, summary')
              .order('ts', { ascending: false })
              .limit(200)
              .then((r) => r, () => ({ data: null, error: null }))
          );
        }

        const results = await Promise.all(calls);
        if (isStaleSync()) return false;

        // Recompute pending outbox IDs AFTER the network fetch so any punch, edit,
        // or daily log created while syncFromSupabase was in flight is preserved.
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
        const pendingUpsertClockIds = new Set(
          tkState.outbox
            .filter((o) => o.type === 'UPSERT_ACTIVE_CLOCK' && o.clock?.entryId)
            .map((o) => o.clock.entryId)
        );
        const pendingDeletedClockIds = new Set(
          tkState.outbox
            .filter((o) => o.type === 'DELETE_ACTIVE_CLOCK' && o.entryId)
            .map((o) => o.entryId)
        );
        const pendingLogIds = new Set(
          tkState.outbox
            .filter((o) => (o.type === 'UPSERT_DAILY_LOG' && o.log) || (o.type === 'UPLOAD_DAILY_LOG_PHOTOS' && o.logId))
            .map((o) => o.log?.id || o.logId)
        );
        const pendingPhotoEntryIds = new Set(
          tkState.outbox
            .filter((o) => o.type === 'UPLOAD_PUNCH_PHOTOS' && o.entryId)
            .map((o) => o.entryId)
        );
        const pendingDeletedLogIds = new Set(
          tkState.outbox
            .filter((o) => o.type === 'DELETE_DAILY_LOG' && o.logId)
            .map((o) => o.logId)
        );

        const clocksRes = results[0];
        const entriesRes = results[1];
        const ledgerRes = results[2];
        const logsRes = logsResIdx >= 0 ? results[logsResIdx] : null;
        const wcRes = wcResIdx >= 0 ? results[wcResIdx] : null;
        const crewsRes = crewsResIdx >= 0 ? results[crewsResIdx] : null;
        const rulesRes = rulesResIdx >= 0 ? results[rulesResIdx] : null;
        const auditRes = auditResIdx >= 0 ? results[auditResIdx] : null;

        if (ledgerRes && !ledgerRes.error && ledgerRes.data?.ok === true && Array.isArray(ledgerRes.data.ledger)) {
          applyPtoLedgerRows(ledgerRes.data.ledger, ledgerRes.data.computed_at);
        }

        if (!clocksRes.error && Array.isArray(clocksRes.data)) {
          const nextByEntry = {};
          clocksRes.data.forEach((r) => {
            if (!r.entry_id || pendingDeletedClockIds.has(r.entry_id)) return;
            nextByEntry[r.entry_id] = fromDbActiveClock(r);
          });
          pendingUpsertClockIds.forEach((entryId) => {
            if (tkState.activeClocksByEntry[entryId]) {
              nextByEntry[entryId] = tkState.activeClocksByEntry[entryId];
            }
          });
          pendingPhotoEntryIds.forEach((entryId) => {
            if (nextByEntry[entryId] && tkState.activeClocksByEntry[entryId]?.punchPhotos?.length) {
              nextByEntry[entryId].punchPhotos = tkState.activeClocksByEntry[entryId].punchPhotos;
            }
          });
          tkState.activeClocksByEntry = nextByEntry;
          rebuildActiveClocksView();
        }

        if (!entriesRes.error && Array.isArray(entriesRes.data)) {
          const prevIsoById = new Map();
          const merged = new Map();
          tkState.timeEntries.forEach((localTe) => {
            if (localTe?.id && localTe.clockInIso && localTe.clockOutIso) {
              prevIsoById.set(localTe.id, {
                clockInIso: localTe.clockInIso,
                clockOutIso: localTe.clockOutIso,
                startTime: localTe.startTime,
                endTime: localTe.endTime,
                date: localTe.date
              });
            }
            if (useDelta && localTe?.id && !pendingDeletedEntryIds.has(localTe.id)) {
              merged.set(localTe.id, localTe);
            }
          });
          entriesRes.data.forEach((r) => {
            if (pendingDeletedEntryIds.has(r.id)) return;
            const item = fromDbTimeEntry(r);
            const prevIso = prevIsoById.get(item.id);
            if (!item.clockInIso && prevIso && prevIso.date === item.date && prevIso.startTime === item.startTime && prevIso.endTime === item.endTime) {
              item.clockInIso = prevIso.clockInIso;
              item.clockOutIso = prevIso.clockOutIso;
            }
            merged.set(item.id, item);
          });
          tkState.timeEntries.forEach((localTe) => {
            if (pendingEntryIds.has(localTe.id)) {
              merged.set(localTe.id, localTe);
            } else if (pendingPhotoEntryIds.has(localTe.id) && merged.has(localTe.id) && localTe.punchPhotos?.length) {
              merged.get(localTe.id).punchPhotos = localTe.punchPhotos;
            }
          });
          tkState.timeEntries = Array.from(merged.values());
          sortTimeEntriesInPlace();
        }

        if (wantDailyLogs && logsRes && !logsRes.error && Array.isArray(logsRes.data)) {
          const mergedLogs = new Map();
          if (useDelta) {
            tkState.dailyLogs.forEach((localLog) => {
              if (localLog?.id && !pendingDeletedLogIds.has(localLog.id)) {
                mergedLogs.set(localLog.id, localLog);
              }
            });
          }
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

        if (typeof window.actPreSignPrivateStorageUrls === 'function') {
          const recentPhotoUrls = [];
          for (const te of tkState.timeEntries) {
            for (const ph of te.punchPhotos || []) {
              if (ph?.url && ph.url.includes('/storage/v1/object/')) recentPhotoUrls.push(ph.url);
              if (recentPhotoUrls.length >= 25) break;
            }
            if (recentPhotoUrls.length >= 25) break;
          }
          for (const dl of tkState.dailyLogs) {
            for (const ph of dl.photos || []) {
              if (ph?.url && ph.url.includes('/storage/v1/object/')) recentPhotoUrls.push(ph.url);
              if (recentPhotoUrls.length >= 50) break;
            }
            if (recentPhotoUrls.length >= 50) break;
          }
          if (recentPhotoUrls.length > 0) {
            window.actPreSignPrivateStorageUrls(recentPhotoUrls, 7200).catch(() => {});
          }
        }

        if (includeAll) {
          if (wcRes && !wcRes.error && Array.isArray(wcRes.data) && wcRes.data.length > 0) {
            const wcMap = new Map(wcRes.data.map((w) => [w.id, { id: w.id, code: w.code, name: w.name }]));
            tkState.outbox.forEach((o) => {
              if (o.type === 'UPSERT_WORK_CLASS' && o.wc?.id) wcMap.set(o.wc.id, { ...o.wc });
              else if (o.type === 'DELETE_WORK_CLASS' && o.wcId) wcMap.delete(o.wcId);
            });
            tkState.workClassifications = Array.from(wcMap.values());
          }
          if (auditRes && !auditRes.error && Array.isArray(auditRes.data)) {
            const auditMap = new Map();
            auditRes.data.forEach((r) => {
              if (r && r.id) auditMap.set(r.id, r);
            });
            tkState.outbox
              .filter((o) => o.type === 'UPSERT_AUDIT' && o.row?.id)
              .forEach((o) => auditMap.set(o.row.id, o.row));
            tkState.auditLogs = Array.from(auditMap.values())
              .sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')))
              .slice(0, 200);
          }
          if (crewsRes && !crewsRes.error && Array.isArray(crewsRes.data)) {
            const map = {};
            crewsRes.data.forEach((r) => {
              map[r.supervisor_id] = Array.isArray(r.member_ids) ? r.member_ids : [];
            });
            tkState.outbox.forEach((o) => {
              if (o.type === 'UPSERT_SUPERVISOR_CREW' && o.supervisorId) {
                map[o.supervisorId] = Array.isArray(o.memberIds) ? [...o.memberIds] : [];
              }
            });
            tkState.supervisorCrews = map;
          }
          const hasPendingRules = tkState.outbox.some((o) => o.type === 'UPSERT_RULES');
          if (!hasPendingRules && rulesRes && !rulesRes.error && rulesRes.data?.ocr_api_key) {
            try {
              const parsed = JSON.parse(rulesRes.data.ocr_api_key);
              tkState.rules = {
                ...DEFAULT_RULES,
                ...parsed,
                ptoPolicy: { ...DEFAULT_RULES.ptoPolicy, ...(parsed.ptoPolicy || {}) }
              };
            } catch {}
          }
          applyPendingEntityPatchesToCoreState();
        }

        if (isStaleSync()) return false;
        tkState.lastSyncedAt = new Date().toISOString();
        _lastDeltaCursorIso = syncStartIso;
        _lastRealtimePullAt = Date.now();
        await persistLocal();
        emitChange();
        return true;
      } catch (err) {
        console.warn('[Timekeeping] Supabase pull skipped/error:', err?.message || err);
        return false;
      } finally {
        tkState.syncing = false;
      }
    })().finally(() => {
      _syncInFlightPromise = null;
      _syncInFlightScope = null;
    });
    return _syncInFlightPromise;
  }

  async function fetchAuditLogsForEntity(entityId) {
    const cleanId = String(entityId || '').trim();
    if (!cleanId) return [];
    const sb = getSupabase();
    if (sb && isAppOnline() && getSessionToken()) {
      try {
        const { data, error } = await sb
          .from('time_audit_logs')
          .select('id, ts, actor, entity, action, summary')
          .eq('entity', cleanId)
          .order('ts', { ascending: false })
          .limit(50);
        if (!error && Array.isArray(data)) {
          const byId = new Map((tkState.auditLogs || []).map((a) => [a.id, a]));
          data.forEach((r) => { if (r && r.id) byId.set(r.id, r); });
          tkState.auditLogs = Array.from(byId.values())
            .sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')))
            .slice(0, 300);
          emitChange();
        }
      } catch (_) {}
    }
    return (tkState.auditLogs || []).filter((a) => String(a.entity || '') === cleanId);
  }

  function teardownRealtimeChannel(sb, ch, { defer = false } = {}) {
    if (!ch || ch._actCleaningUp) return;
    ch._actCleaningUp = true;
    if (realtimeChannel === ch) realtimeChannel = null;
    if (!sb || typeof sb.removeChannel !== 'function') return;
    const doRemove = () => {
      try {
        Promise.resolve(sb.removeChannel(ch)).catch(() => {});
      } catch (_) {}
    };
    if (defer) {
      setTimeout(doRemove, 0);
    } else {
      doRemove();
    }
  }

  function ensureRealtimeConnected() {
    const sb = getSupabase();
    if (!sb || !isAppOnline() || !getSessionToken()) return;
    if (realtimeChannel) {
      const chState = String(realtimeChannel.state || '').toLowerCase();
      if (chState === 'closed' || chState === 'errored' || chState === 'leaving') {
        teardownRealtimeChannel(sb, realtimeChannel);
      }
    }
    if (!realtimeChannel) {
      subscribeRealtime();
    }
  }

  function subscribeRealtime() {
    const sb = getSupabase();
    if (!sb || realtimeChannel || !getSessionToken()) return;
    try {
      let pullNeedsLogs = false;
      let pullNeedsFull = false;
      const MIN_REALTIME_PULL_GAP_MS = 15000;
      const schedulePull = (withLogs = false, isDelete = false) => {
        if (!getSessionToken() || !isAppOnline()) return;
        if (withLogs) pullNeedsLogs = true;
        if (isDelete) pullNeedsFull = true;
        if (realtimePullTimer) return;
        const elapsed = Date.now() - _lastRealtimePullAt;
        const delay = elapsed >= MIN_REALTIME_PULL_GAP_MS ? 2000 : (MIN_REALTIME_PULL_GAP_MS - elapsed);
        realtimePullTimer = setTimeout(() => {
          realtimePullTimer = null;
          const dl = pullNeedsLogs;
          const full = pullNeedsFull;
          pullNeedsLogs = false;
          pullNeedsFull = false;
          if (!getSessionToken() || !isAppOnline()) return;
          syncFromSupabase({ includeAll: false, includeDailyLogs: dl, deltaOnly: !full });
        }, delay);
      };
      const ch = sb
        .channel('act-timekeeping-live')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'active_clocks' }, () => schedulePull(false, false))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'time_entries' }, (payload) => schedulePull(false, payload?.eventType === 'DELETE'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'daily_logs' }, (payload) => schedulePull(true, payload?.eventType === 'DELETE'))
        .subscribe((status) => {
          if (status === 'CLOSED') {
            if (realtimeChannel === ch) realtimeChannel = null;
            return;
          }
          if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            if (realtimeChannel === ch) {
              teardownRealtimeChannel(sb, ch, { defer: true });
            }
          }
        });
      realtimeChannel = ch;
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
      try {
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
      } catch {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      }
    });
  }

  const _clockActionLocks = new Set();

  async function commitBatchMutations() {
    await persistLocal();
    emitChange();
    flushOutbox();
  }

  async function _clockInCore(empId, { jobId, workClassId = '', costCodeId = '', atIso = null, punchPhoto = null, gps = undefined, deferPersist = false }) {
    let punchDate = new Date();
    const isBackdated = Boolean(atIso);

    if (!isBackdated && tkState.activeClocks[empId]) {
      return { ok: false, error: 'Already clocked in. Clock out or switch job first.' };
    }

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
    const resolvedGps = isBackdated ? null : (gps !== undefined ? gps : await captureGpsNonBlocking());
    if (!isBackdated && tkState.activeClocks[empId]) {
      return { ok: false, error: 'Already clocked in. Clock out or switch job first.' };
    }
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
      gpsIn: resolvedGps,
      punchPhotos,
      deviceId: getDeviceId(),
      deviceTimestamp: new Date().toISOString()
    };
    tkState.activeClocksByEntry[clockObj.entryId] = clockObj;
    rebuildActiveClocksView();
    queueOutboxOp({ type: 'UPSERT_ACTIVE_CLOCK', clock: { ...clockObj, punchPhotos: [...punchPhotos] } });
    recordAudit(
      empId,
      isBackdated ? 'CLOCK_IN_AT' : 'CLOCK_IN',
      `Clocked in on ${check.job.name}${isBackdated ? ` (set to ${formatStampShort(punchDate)})` : ''}${punchPhotos.length ? ' (Photo Verified)' : ''}`
    );
    if (!deferPersist) {
      await persistLocal();
      emitChange();
      flushOutbox();
    }
    return { ok: true, clock: clockObj };
  }

  async function clockIn(empId, payload) {
    if (!empId) return { ok: false, error: 'Employee required to clock in.' };
    if (_clockActionLocks.has(empId)) {
      return { ok: false, error: 'Punch already in progress — please wait a moment.' };
    }
    _clockActionLocks.add(empId);
    try {
      return await _clockInCore(empId, payload || {});
    } finally {
      _clockActionLocks.delete(empId);
    }
  }

  async function startBreak(empId, paid = false, { atIso = null, deferPersist = false } = {}) {
    if (!empId || _clockActionLocks.has(empId)) return false;
    _clockActionLocks.add(empId);
    try {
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
      if (!deferPersist) {
        await persistLocal();
        emitChange();
        flushOutbox();
      }
      return true;
    } finally {
      _clockActionLocks.delete(empId);
    }
  }

  async function endBreak(empId, { punchPhoto = null, atIso = null, deferPersist = false } = {}) {
    if (!empId || _clockActionLocks.has(empId)) return null;
    _clockActionLocks.add(empId);
    try {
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
      if (!deferPersist) {
        await persistLocal();
        emitChange();
        flushOutbox();
      }
      return mins;
    } finally {
      _clockActionLocks.delete(empId);
    }
  }

  async function _clockOutCore(empId, { injuryReported = false, injuryNotes = '', notes = '', signed = true, atIso = null, gps = undefined, deferPersist = false } = {}) {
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

    const closedBreaks = (ac.breaks || [])
      .filter((b) => {
        if (!b.start) return true;
        return new Date(b.start).getTime() < endD.getTime();
      })
      .map((b) => {
        if (!b || !b.start) return b;
        const bStartMs = new Date(b.start).getTime();
        const bEndMs = b.end ? new Date(b.end).getTime() : NaN;
        if (Number.isFinite(bStartMs) && Number.isFinite(bEndMs) && bEndMs > endD.getTime()) {
          const clampedMin = Math.max(1, Math.round((endD.getTime() - bStartMs) / 60000));
          return { ...b, end: endD.toISOString(), minutes: clampedMin };
        }
        return b;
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
    if (endD.getTime() < startD.getTime()) {
      endD = new Date(startD.getTime() + 60000);
    }

    const startTime = `${pad2(startD.getHours())}:${pad2(startD.getMinutes())}`;
    const endTime = `${pad2(endD.getHours())}:${pad2(endD.getMinutes())}`;
    const unpaidBreakMin = closedBreaks.filter((b) => !b.paid).reduce((s, b) => s + (Number(b.minutes) || 0), 0);
    const paidBreakMin = closedBreaks.filter((b) => b.paid).reduce((s, b) => s + (Number(b.minutes) || 0), 0);
    const punchPhotos = normalizePunchPhotos(ac.punchPhotos);
    const gpsOut = isBackdated ? null : (gps !== undefined ? gps : await captureGpsNonBlocking());
    const jobObj = findJob(ac.jobId);
    const geofenceFlag = computeSoftGeofenceFlag(jobObj, ac.gpsIn || null, gpsOut);

    const entry = {
      id: ac.entryId || makeId('TE'),
      employeeId: empId,
      date: formatIsoDateLocal(startD),
      startTime,
      endTime,
      clockInIso: startD.toISOString(),
      clockOutIso: endD.toISOString(),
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
      gpsOut,
      notes: notes || (injuryReported ? `INJURY REPORTED: ${injuryNotes}` : ''),
      punchPhotos,
      version: 1,
      idempotencyKey: makeId('IDEM'),
      deviceId: getDeviceId(),
      deviceTimestamp: new Date().toISOString(),
      geofenceFlag,
      syncStatus: 'pending'
    };

    tkState.timeEntries = tkState.timeEntries.filter((t) => t.id !== entry.id);
    tkState.timeEntries.unshift(entry);
    sortTimeEntriesInPlace();
    if (ac.entryId && tkState.activeClocksByEntry[ac.entryId]) {
      delete tkState.activeClocksByEntry[ac.entryId];
    }
    rebuildActiveClocksView();

    queueOutboxOp({ type: 'UPSERT_TIME_ENTRY', entry: { ...entry, punchPhotos: [...punchPhotos] }, expectedVersion: null });
    queueOutboxOp({ type: 'DELETE_ACTIVE_CLOCK', entryId: ac.entryId || null, employeeId: empId });
    recordAudit(
      entry.id,
      isBackdated ? 'CLOCK_OUT_AT' : 'CLOCK_OUT',
      `Clocked out ${startTime}–${endTime}${isBackdated ? ` (set to ${formatStampShort(endD)})` : ''}${injuryReported ? ' (INJURY FLAGGED)' : ''}`
    );
    if (!deferPersist) {
      await persistLocal();
      emitChange();
      flushOutbox();
    }
    return entry;
  }

  async function clockOut(empId, opts = {}) {
    if (!empId || _clockActionLocks.has(empId)) return null;
    _clockActionLocks.add(empId);
    try {
      return await _clockOutCore(empId, opts);
    } finally {
      _clockActionLocks.delete(empId);
    }
  }

  async function switchJobCode(empId, payload, note = 'Job / Cost Code switch') {
    if (!empId) return { ok: false, error: 'Employee required to switch jobs.' };
    if (_clockActionLocks.has(empId)) {
      return { ok: false, error: 'Punch already in progress — please wait a moment.' };
    }
    _clockActionLocks.add(empId);
    try {
      const atIso = payload?.atIso || null;
      const deferPersist = Boolean(payload?.deferPersist);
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
        deferPersist,
        costCodeId: normalizeCustomCostCode(payload.jobId, payload.costCodeId)
      };
      const check = validateHierarchy(normPayload);
      if (!check.ok) return { ok: false, error: check.errors[0] };

      const closed = await _clockOutCore(empId, { notes: note, signed: false, atIso, gps: payload?.gps, deferPersist: true });
      if (!closed) {
        return { ok: false, error: 'Could not close current shift for switch.' };
      }
      return await _clockInCore(empId, normPayload);
    } finally {
      _clockActionLocks.delete(empId);
    }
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

    const defaultJobId = 'PTO';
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
        syncStatus: 'pending'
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

    const prevVersion = Number(entry.version) || 1;
    entry.status = 'Approved';
    entry.version = prevVersion + 1;
    entry.syncStatus = 'pending';
    replaceQueuedTimeEntryOp(entry, prevVersion);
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
      (o) => !((o.type === 'UPSERT_TIME_ENTRY' && o.entry?.id === entryId) || (o.type === 'UPLOAD_PUNCH_PHOTOS' && o.entryId === entryId))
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
      jobId = 'PTO';
      workClassId = '';
      costCodeId = '';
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
      syncStatus: 'pending'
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

    const prevVersion = Number(entry.version) || 1;
    const timingChanged =
      nextPay === 'PTO' ||
      nextDate !== entry.date ||
      nextStart !== entry.startTime ||
      nextEnd !== entry.endTime;
    Object.assign(entry, {
      employeeId: nextEmpId,
      date: nextDate,
      startTime: nextStart,
      endTime: nextEnd,
      clockInIso: timingChanged ? '' : (entry.clockInIso || ''),
      clockOutIso: timingChanged ? '' : (entry.clockOutIso || ''),
      unpaidBreakMin: nextPay === 'PTO' ? 0 : Math.max(0, Number(updates.unpaidBreakMin) || 0),
      payId: nextPay,
      jobId: nextPay === 'PTO' ? 'PTO' : nextJobId,
      workClassId: nextWcId,
      costCodeId: nextPay === 'PTO' ? '' : (nextCcId || ''),
      notes: updates.notes != null ? String(updates.notes).trim() : entry.notes,
      version: prevVersion + 1,
      deviceId: getDeviceId(),
      deviceTimestamp: new Date().toISOString(),
      syncStatus: 'pending'
    });

    sortTimeEntriesInPlace();
    replaceQueuedTimeEntryOp(entry, prevVersion);
    recordAudit(entry.id, 'EDIT', `Edited timecard: ${reason || 'Adjusted hours'}`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true, entry };
  }

  async function setEntryStatus(entryId, nextStatus) {
    const entry = tkState.timeEntries.find((t) => t.id === entryId);
    if (!entry) return false;
    if (nextStatus === 'Approved' || nextStatus === 'Locked') {
      const diag = detectTimeConflictsAndOverlaps(null);
      if (diag.entryOverlapMap.has(entry.id) || (entry.conflictOfId && entry.status === 'Needs Review') || (entry.lateSubmissionFlag && entry.status === 'Needs Review')) {
        notify('Resolve overlaps or conflict flags on this timecard before approving or locking.', true);
        return false;
      }
    }
    if (entry.status === 'Requested' && nextStatus === 'Approved') {
      const res = await approvePtoRequest(entryId);
      if (!res.ok) {
        notify(res.error, true);
        return false;
      }
      return true;
    }
    const prevVersion = Number(entry.version) || 1;
    entry.status = nextStatus;
    if (nextStatus === 'Signed') entry.signedByEmp = true;
    entry.version = prevVersion + 1;
    entry.syncStatus = 'pending';
    replaceQueuedTimeEntryOp(entry, prevVersion);
    recordAudit(entry.id, nextStatus.toUpperCase(), `Timecard marked ${nextStatus}`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return true;
  }

  async function bulkAdvanceStatus(weekOffset, fromStatus, toStatus) {
    if (!canManageCrewTime()) return 0;
    if (toStatus === 'Approved' || toStatus === 'Locked') {
      const diag = detectTimeConflictsAndOverlaps(weekOffset);
      if (diag.blockingCount > 0) {
        notify(`Resolve ${diag.blockingCount} overlap/conflict exception(s) before advancing this week to ${toStatus}.`, true);
        return 0;
      }
    }
    const targets = getEntriesForWeek(weekOffset).filter((te) => te.status === fromStatus);
    if (targets.length === 0) return 0;
    targets.forEach((te) => {
      const prevVersion = Number(te.version) || 1;
      te.status = toStatus;
      te.version = prevVersion + 1;
      te.syncStatus = 'pending';
      replaceQueuedTimeEntryOp(te, prevVersion);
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

    const normPhotos = normalizePunchPhotos(target.punchPhotos);
    const storagePaths = normPhotos
      .map((p) => p.storagePath)
      .filter(Boolean);
    normPhotos.forEach((p) => { if (p._blobId || p.id) LocalStore.deletePhotoBlob(p._blobId || p.id).catch(() => {}); });

    tkState.timeEntries.splice(idx, 1);
    tkState.outbox = tkState.outbox.filter(
      (o) => !((o.type === 'UPSERT_TIME_ENTRY' && o.entry?.id === entryId) || (o.type === 'UPLOAD_PUNCH_PHOTOS' && o.entryId === entryId))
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
    if (Array.isArray(photos) && photos.length > MAX_DAILY_LOG_PHOTOS) {
      notify(`Maximum ${MAX_DAILY_LOG_PHOTOS} photos per Daily Field Log — keeping the first ${MAX_DAILY_LOG_PHOTOS}.`, true);
    }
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
    if (updates.photos != null && Array.isArray(updates.photos) && updates.photos.length > MAX_DAILY_LOG_PHOTOS) {
      return { ok: false, error: `Maximum ${MAX_DAILY_LOG_PHOTOS} photos allowed per Daily Field Log.` };
    }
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
      (o) => !((o.type === 'UPSERT_DAILY_LOG' && o.log?.id === log.id) || (o.type === 'UPLOAD_DAILY_LOG_PHOTOS' && o.logId === log.id))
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
      (o) => !((o.type === 'UPSERT_DAILY_LOG' && o.log?.id === logId) || (o.type === 'UPLOAD_DAILY_LOG_PHOTOS' && o.logId === logId))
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
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function escSafeCsvCell(val) {
    let s = String(val ?? '');
    if (/^[=+\-@\t\r]/.test(s)) {
      s = `'${s}`;
    }
    return `"${s.replace(/"/g, '""')}"`;
  }

  function cleanSageCell(str) {
    return String(str || '').replace(/,/g, ';').replace(/\r?\n/g, ' ').trim();
  }


  // =========================================================================
  // 10B. OVERLAP DETECTOR, BUSYBUSY EXCEPTIONS & SUPERVISOR RESOLUTION
  // =========================================================================
  function getEntryEpochRange(te) {
    if (!te || te.payId === 'PTO') return null;
    if (te.clockInIso && te.clockOutIso) {
      const inMs = Date.parse(te.clockInIso);
      const outMs = Date.parse(te.clockOutIso);
      if (Number.isFinite(inMs) && Number.isFinite(outMs) && outMs > inMs) {
        return { startMs: inMs, endMs: outMs };
      }
    }
    const parts = String(te.date || '').split('-').map(Number);
    if (parts.length !== 3 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1]) || !Number.isFinite(parts[2])) {
      return null;
    }
    const [y, m, d] = parts;
    const s = parseTimeToMinutes(te.startTime);
    const e = parseTimeToMinutes(te.endTime);
    if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
    const startMs = new Date(y, m - 1, d, Math.floor(s / 60), s % 60, 0, 0).getTime();
    const endDayOffset = e <= s ? 1 : 0;
    const endMs = new Date(y, m - 1, d + endDayOffset, Math.floor(e / 60), e % 60, 0, 0).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
    return { startMs, endMs };
  }

  function shiftIsoDateDays(ymd, deltaDays) {
    const parts = String(ymd || '').split('-').map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return '';
    return formatIsoDateLocal(new Date(parts[0], parts[1] - 1, parts[2] + deltaDays));
  }

  function detectTimeConflictsAndOverlaps(weekOffset = null) {
    const entries = weekOffset === null ? tkState.timeEntries : getEntriesForWeek(weekOffset);
    const bounds = weekOffset === null ? null : getWeekBounds(weekOffset);
    const inWeekIds = bounds ? new Set(entries.map((te) => te.id)) : null;
    const prevBoundDate = bounds ? shiftIsoDateDays(bounds.startDate, -1) : '';
    const nextBoundDate = bounds ? shiftIsoDateDays(bounds.endDate, 1) : '';
    const scanEntries = bounds
      ? (tkState.timeEntries || []).filter((te) => te && te.date && te.date >= prevBoundDate && te.date <= nextBoundDate)
      : entries;

    const byEmp = new Map();
    const entryOverlapMap = new Map();
    const overlappingPairs = [];
    const conflictCopies = [];
    const lateQuarantines = [];

    entries.forEach((te) => {
      if (te.conflictOfId && te.status === 'Needs Review') conflictCopies.push(te);
      if (te.lateSubmissionFlag && te.status === 'Needs Review') lateQuarantines.push(te);
    });

    scanEntries.forEach((te) => {
      if (!te || te.payId === 'PTO' || te.status === 'Requested') return;
      const key = String(te.employeeId || '');
      if (!key) return;
      if (!byEmp.has(key)) byEmp.set(key, []);
      byEmp.get(key).push(te);
    });

    byEmp.forEach((list) => {
      if (list.length < 2) return;
      const sorted = list
        .map((te) => ({ te, range: getEntryEpochRange(te) }))
        .filter((x) => x.range !== null)
        .sort((a, b) => a.range.startMs - b.range.startMs);

      for (let i = 0; i < sorted.length; i++) {
        const a = sorted[i];
        for (let j = i + 1; j < sorted.length; j++) {
          const b = sorted[j];
          if (b.range.startMs >= a.range.endMs) break;
          if (inWeekIds && !inWeekIds.has(a.te.id) && !inWeekIds.has(b.te.id)) continue;
          // Skip if supervisor explicitly overrode both entries with a reason
          if (a.te.overlapOverrideNote && b.te.overlapOverrideNote) continue;
          const overlapMs = Math.min(a.range.endMs, b.range.endMs) - b.range.startMs;
          const overlapMin = Math.max(1, Math.round(overlapMs / 60000));
          const pair = {
            id: `${a.te.id}__${b.te.id}`,
            employeeId: a.te.employeeId,
            date: a.te.date,
            entryA: a.te,
            entryB: b.te,
            entryAStartMs: a.range.startMs,
            entryAEndMs: a.range.endMs,
            entryBStartMs: b.range.startMs,
            entryBEndMs: b.range.endMs,
            overlapMin
          };
          overlappingPairs.push(pair);
          if (!entryOverlapMap.has(a.te.id)) entryOverlapMap.set(a.te.id, []);
          if (!entryOverlapMap.has(b.te.id)) entryOverlapMap.set(b.te.id, []);
          entryOverlapMap.get(a.te.id).push(pair);
          entryOverlapMap.get(b.te.id).push(pair);
        }
      }
    });

    // Simultaneous open active clocks for the same employee across multiple iPads
    const clocksByEmp = new Map();
    const forgottenClocks = [];
    Object.values(tkState.activeClocksByEntry || {}).forEach((ac) => {
      if (!ac || !ac.employeeId) return;
      if (!clocksByEmp.has(ac.employeeId)) clocksByEmp.set(ac.employeeId, []);
      clocksByEmp.get(ac.employeeId).push(ac);
      if (isLongOrForgottenClock(ac)) {
        if (!bounds) {
          forgottenClocks.push(ac);
        } else {
          const acDate = ac.clockInIso ? formatIsoDateLocal(new Date(ac.clockInIso)) : '';
          if (acDate && acDate >= bounds.startDate && acDate <= bounds.endDate) {
            forgottenClocks.push(ac);
          }
        }
      }
    });
    const duplicateActiveClocks = [];
    clocksByEmp.forEach((clocks, employeeId) => {
      if (clocks.length >= 2) {
        clocks.sort((a, b) => String(a.clockInIso || '').localeCompare(String(b.clockInIso || '')));
        if (!bounds || bounds.isCurrentWeek) {
          duplicateActiveClocks.push({ employeeId, clocks });
        } else {
          const hitsWeek = clocks.some((ac) => {
            const acDate = ac.clockInIso ? formatIsoDateLocal(new Date(ac.clockInIso)) : '';
            return Boolean(acDate && acDate >= bounds.startDate && acDate <= bounds.endDate);
          });
          if (hitsWeek) duplicateActiveClocks.push({ employeeId, clocks });
        }
      }
    });

    const blockingCount =
      overlappingPairs.length +
      conflictCopies.length +
      lateQuarantines.length +
      duplicateActiveClocks.length +
      forgottenClocks.length;

    return {
      duplicateActiveClocks,
      forgottenClocks,
      overlappingPairs,
      conflictCopies,
      lateQuarantines,
      blockingCount,
      entryOverlapMap
    };
  }

  function getEntryExceptionBadges(te, overlapMap = null) {
    const badges = [];
    if (!te) return badges;
    if (overlapMap && overlapMap.has(te.id)) {
      badges.push({ key: 'overlap', label: 'Overlap', severity: 'danger' });
    }
    if (te.conflictOfId && te.status === 'Needs Review') {
      badges.push({ key: 'conflict', label: 'Conflict Copy', severity: 'danger' });
    }
    if (te.lateSubmissionFlag && te.status === 'Needs Review') {
      badges.push({ key: 'late', label: 'Late Locked-Period', severity: 'danger' });
    }
    if (te.payId !== 'PTO' && calcEntryHours(te) > MAX_SHIFT_HOURS_FLAG) {
      badges.push({ key: 'long_shift', label: `Long Shift (>12h)`, severity: 'warn' });
    }
    if (te.geofenceFlag) {
      badges.push({ key: 'geofence', label: te.geofenceFlag, severity: 'warn' });
    }
    if (te.clockDriftFlag) {
      badges.push({ key: 'drift', label: te.clockDriftFlag, severity: 'warn' });
    }
    if (te.injuryReported) {
      badges.push({ key: 'injury', label: 'Injury Reported', severity: 'danger' });
    }
    return badges;
  }

  function getWeekExceptionsSummary(weekOffset = 0) {
    const diag = detectTimeConflictsAndOverlaps(weekOffset);
    const forgottenClocks = diag.forgottenClocks || [];
    const entries = getEntriesForWeek(weekOffset);
    const flaggedEntryIds = new Set();
    entries.forEach((te) => {
      if (getEntryExceptionBadges(te, diag.entryOverlapMap).length > 0) {
        flaggedEntryIds.add(te.id);
      }
    });
    return {
      ...diag,
      forgottenClocks,
      flaggedEntryIds,
      totalExceptions: flaggedEntryIds.size + diag.duplicateActiveClocks.length + forgottenClocks.length
    };
  }

  async function resolveOverlapKeepEntry(keepId, dropId, reason = 'Supervisor resolved overlap') {
    if (!canManageCrewTime()) return { ok: false, error: 'Supervisor or Admin role required.' };
    const idx = tkState.timeEntries.findIndex((t) => t.id === dropId);
    if (idx === -1) return { ok: false, error: 'Entry to drop not found.' };
    const dropTe = tkState.timeEntries[idx];
    if (dropTe.status === 'Locked' && getEffectiveRole() !== 'admin') {
      return { ok: false, error: 'Only Administrators can remove locked entries.' };
    }
    const normDropPhotos = normalizePunchPhotos(dropTe.punchPhotos);
    const storagePaths = normDropPhotos.map((p) => p.storagePath).filter(Boolean);
    normDropPhotos.forEach((p) => { if (p._blobId || p.id) LocalStore.deletePhotoBlob(p._blobId || p.id).catch(() => {}); });
    tkState.timeEntries.splice(idx, 1);
    tkState.outbox = tkState.outbox.filter((o) => {
      if (o.type === 'UPSERT_TIME_ENTRY' && o.entry?.id === dropId) return false;
      if (o.type === 'UPLOAD_PUNCH_PHOTOS' && (o.entryId === dropId || o.targetId === dropId)) {
        normalizePunchPhotos(o.punchPhotos).forEach((p) => { if (p._blobId || p.id) LocalStore.deletePhotoBlob(p._blobId || p.id).catch(() => {}); });
        return false;
      }
      return true;
    });
    queueOutboxOp({ type: 'DELETE_TIME_ENTRY', entryId: dropId, storagePaths });
    recordAudit(keepId, 'RESOLVE_OVERLAP_KEEP', `Kept ${keepId}, removed overlapping ${dropId}: ${reason}`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true };
  }

  async function resolveOverlapAutoTrim(earlierId, laterId, reason = 'Auto-trimmed overlapping shift') {
    if (!canManageCrewTime()) return { ok: false, error: 'Supervisor or Admin role required.' };
    const earlier = tkState.timeEntries.find((t) => t.id === earlierId);
    const later = tkState.timeEntries.find((t) => t.id === laterId);
    if (!earlier || !later) return { ok: false, error: 'Overlapping entries not found.' };
    if (earlier.status === 'Locked' && getEffectiveRole() !== 'admin') {
      return { ok: false, error: 'Cannot trim a locked entry.' };
    }
    const prevVersion = Number(earlier.version) || 1;
    earlier.endTime = later.startTime;
    const earlierInMs = earlier.clockInIso ? new Date(earlier.clockInIso).getTime() : NaN;
    const laterInMs = later.clockInIso ? new Date(later.clockInIso).getTime() : NaN;
    if (Number.isFinite(earlierInMs) && Number.isFinite(laterInMs) && laterInMs > earlierInMs) {
      earlier.clockOutIso = later.clockInIso;
    } else {
      earlier.clockInIso = '';
      earlier.clockOutIso = '';
    }
    earlier.version = prevVersion + 1;
    earlier.notes = [earlier.notes, `[Auto-trimmed to ${later.startTime}: ${reason}]`].filter(Boolean).join(' ');
    replaceQueuedTimeEntryOp(earlier, prevVersion);
    recordAudit(earlier.id, 'RESOLVE_OVERLAP_TRIM', `Trimmed ${earlier.id} end time to ${later.startTime} before ${later.id}`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true };
  }

  async function resolveOverlapOverride(entryAId, entryBId, note) {
    if (!canManageCrewTime()) return { ok: false, error: 'Supervisor or Admin role required.' };
    const cleanNote = String(note || '').trim();
    if (!cleanNote) return { ok: false, error: 'An override explanation note is required.' };
    const a = tkState.timeEntries.find((t) => t.id === entryAId);
    const b = tkState.timeEntries.find((t) => t.id === entryBId);
    if (!a || !b) return { ok: false, error: 'Entries not found.' };
    if ((a.status === 'Locked' || b.status === 'Locked') && getEffectiveRole() !== 'admin') {
      return { ok: false, error: 'Cannot override an overlap involving a locked entry.' };
    }
    [a, b].forEach((te) => {
      const prevVersion = Number(te.version) || 1;
      te.overlapOverrideNote = cleanNote;
      te.version = prevVersion + 1;
      replaceQueuedTimeEntryOp(te, prevVersion);
    });
    recordAudit(entryAId, 'RESOLVE_OVERLAP_OVERRIDE', `Overrode overlap (${entryAId} & ${entryBId}): ${cleanNote}`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true };
  }

  async function resolveDuplicateActiveClock(keepEntryId, dropEntryId, reason = 'Supervisor removed duplicate active clock') {
    if (!canManageCrewTime()) return { ok: false, error: 'Supervisor or Admin role required.' };
    const dropClock = tkState.activeClocksByEntry[dropEntryId];
    if (!dropClock) return { ok: false, error: 'Duplicate clock not found.' };
    normalizePunchPhotos(dropClock.punchPhotos).forEach((p) => { if (p._blobId || p.id) LocalStore.deletePhotoBlob(p._blobId || p.id).catch(() => {}); });
    delete tkState.activeClocksByEntry[dropEntryId];
    rebuildActiveClocksView();
    tkState.outbox = tkState.outbox.filter((o) => {
      if (o.type === 'UPSERT_ACTIVE_CLOCK' && o.clock?.entryId === dropEntryId) return false;
      if (o.type === 'UPLOAD_PUNCH_PHOTOS' && (o.entryId === dropEntryId || o.targetId === dropEntryId)) {
        normalizePunchPhotos(o.punchPhotos).forEach((p) => { if (p._blobId || p.id) LocalStore.deletePhotoBlob(p._blobId || p.id).catch(() => {}); });
        return false;
      }
      return true;
    });
    queueOutboxOp({ type: 'DELETE_ACTIVE_CLOCK', entryId: dropEntryId, employeeId: dropClock.employeeId });
    recordAudit(keepEntryId, 'RESOLVE_DUP_CLOCK', `Kept active clock ${keepEntryId}, dropped ${dropEntryId}: ${reason}`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true };
  }

  async function resolveConflictEntry(entryId, action = 'approve_copy', reason = 'Supervisor resolved conflict') {
    if (!canManageCrewTime()) return { ok: false, error: 'Supervisor or Admin role required.' };
    const entry = tkState.timeEntries.find((t) => t.id === entryId);
    if (!entry) return { ok: false, error: 'Conflict entry not found.' };
    if (action === 'dismiss') {
      return resolveOverlapKeepEntry(entry.conflictOfId || entryId, entryId, reason);
    }
    const prevVersion = Number(entry.version) || 1;
    entry.status = 'Signed';
    entry.conflictOfId = '';
    entry.conflictReason = '';
    entry.lateSubmissionFlag = false;
    entry.version = prevVersion + 1;
    replaceQueuedTimeEntryOp(entry, prevVersion);
    recordAudit(entry.id, 'RESOLVE_CONFLICT', `Cleared conflict/quarantine flag on ${entry.id}: ${reason}`);
    await persistLocal();
    emitChange();
    flushOutbox();
    return { ok: true };
  }

  function computeNextArchiveStartDate(currentStartIso, stepDaysOrDate = 180) {
    if (typeof stepDaysOrDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(stepDaysOrDate.trim())) {
      return stepDaysOrDate.trim();
    }
    const stepDays = Math.max(30, Math.min(3650, Number(stepDaysOrDate) || 180));
    const base = currentStartIso
      ? (parseIsoDateLocal(currentStartIso) || new Date())
      : (() => {
          const d = new Date();
          d.setDate(d.getDate() - (tkState.bootWindowDays || DEFAULT_BOOT_WINDOW_DAYS));
          return d;
        })();
    base.setDate(base.getDate() - stepDays);
    return formatIsoDateLocal(base);
  }

  async function loadOlderTimeEntries(stepDaysOrDate = 180) {
    const prevStart = tkState.entriesArchiveStartDate;
    const prevFlag = tkState.loadedOlderEntries;
    const nextStart = computeNextArchiveStartDate(prevStart, stepDaysOrDate);
    tkState.entriesArchiveStartDate = nextStart;
    tkState.loadedOlderEntries = true;
    const ok = await syncFromSupabase({ includeAll: false, force: true });
    if (ok) {
      notify(`Loaded timecards back to ${nextStart}.`, false);
    } else {
      tkState.entriesArchiveStartDate = prevStart;
      tkState.loadedOlderEntries = prevFlag;
    }
    return ok;
  }

  async function loadOlderDailyLogs(stepDaysOrDate = 180) {
    const prevStart = tkState.logsArchiveStartDate;
    const prevFlag = tkState.loadedOlderDailyLogs;
    const nextStart = computeNextArchiveStartDate(prevStart, stepDaysOrDate);
    tkState.logsArchiveStartDate = nextStart;
    tkState.loadedOlderDailyLogs = true;
    const ok = await syncFromSupabase({ includeAll: false, includeDailyLogs: true, force: true });
    if (ok) {
      notify(`Loaded daily field logs back to ${nextStart}.`, false);
    } else {
      tkState.logsArchiveStartDate = prevStart;
      tkState.loadedOlderDailyLogs = prevFlag;
    }
    return ok;
  }

  function getOutboxSummary() {
    const outbox = Array.isArray(tkState.outbox) ? tkState.outbox : [];
    let punches = 0;
    let dailyLogs = 0;
    let photos = 0;
    let other = 0;
    let failedCount = 0;
    const pendingLogIds = new Set();
    const pendingPhotoLogIds = new Set();

    outbox.forEach((op) => {
      if ((Number(op.attempts) || 0) >= 2) failedCount += 1;
      if (op.type === 'UPSERT_ACTIVE_CLOCK' || op.type === 'DELETE_ACTIVE_CLOCK' || op.type === 'UPSERT_TIME_ENTRY' || op.type === 'DELETE_TIME_ENTRY') {
        punches += 1;
      } else if (op.type === 'UPSERT_DAILY_LOG' || op.type === 'DELETE_DAILY_LOG') {
        dailyLogs += 1;
        if (op.log?.id) pendingLogIds.add(op.log.id);
      } else if (op.type === 'UPLOAD_PUNCH_PHOTOS' || op.type === 'UPLOAD_DAILY_LOG_PHOTOS') {
        photos += 1;
        if (op.logId) pendingPhotoLogIds.add(op.logId);
      } else {
        other += 1;
      }
    });

    return {
      total: outbox.length,
      punches,
      dailyLogs,
      photos,
      other,
      failedCount,
      pendingLogIds,
      pendingPhotoLogIds
    };
  }

  async function dismissOutboxOp(opId) {
    if (tkState.kioskLocked) {
      return { ok: false, error: 'Unlock Kiosk Mode to remove queued items.' };
    }
    const before = tkState.outbox.length;
    tkState.outbox = tkState.outbox.filter((o) => o.opId !== opId);
    if (tkState.outbox.length !== before) {
      await persistLocal();
      emitChange();
      return { ok: true };
    }
    return { ok: false, error: 'Queued item not found.' };
  }

  function getDailyLogAuditTrail(logId) {
    return (tkState.auditLogs || []).filter((a) => String(a.entity || '') === String(logId || ''));
  }

  function exportDailyLogsCsv(logsList = null) {
    const rows = Array.isArray(logsList) ? logsList : tkState.dailyLogs;
    const header = ['Date', 'Job', 'Author', 'Weather', 'Crew Count', 'Concrete CY', 'Photos', 'Notes'];
    const lines = [header.map(escSafeCsvCell).join(',')];
    rows.forEach((dl) => {
      const job = findJob(dl.jobId);
      const photos = normalizeDailyLogPhotos(dl.photos);
      lines.push([
        escSafeCsvCell(dl.date || ''),
        escSafeCsvCell(job ? job.name : dl.jobId || ''),
        escSafeCsvCell(dl.author || ''),
        escSafeCsvCell(dl.weather || ''),
        Number(dl.crewCount) || 1,
        (Number(dl.concreteYards) || 0).toFixed(1),
        photos.length,
        escSafeCsvCell(dl.notes || '')
      ].join(','));
    });
    const stamp = formatIsoDateLocal(new Date());
    downloadTextFile(`ACT_Daily_Field_Logs_${stamp}.csv`, '\uFEFF' + lines.join('\r\n'), 'text/csv;charset=utf-8');
    recordAudit('DAILY_LOGS', 'EXPORT_CSV', `Exported ${rows.length} daily field log(s) to CSV`);
    persistLocal();
    flushOutbox();
    return { ok: true, count: rows.length };
  }

  function exportSageTimeTxt(weekOffset = 0) {
    const diag = detectTimeConflictsAndOverlaps(weekOffset);
    if (diag.blockingCount > 0) {
      notify(`Export blocked: resolve ${diag.blockingCount} overlap/conflict/forgotten-clock exception(s) in this week first.`, true);
      return 0;
    }
    const { bounds, entries } = computeWeeklyHoursSummary(weekOffset, { includeLiveClocks: false });
    const isInternalUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || '').trim());
    let draftCount = 0;
    let missingEmpSage = 0;
    let missingJobSage = 0;
    entries.forEach((te) => {
      if (te.status === 'Draft') draftCount++;
      const emp = findEmployee(te.employeeId);
      const job = findJob(te.jobId);
      if (!emp?.sage_emp_id) missingEmpSage++;
      if (job && !job.isCustom && !job.sage_job_number) missingJobSage++;
    });
    if ((draftCount > 0 || missingEmpSage > 0 || missingJobSage > 0) && typeof window !== 'undefined' && typeof window.confirm === 'function') {
      const notes = [];
      if (draftCount > 0) notes.push(`• ${draftCount} Draft (unapproved) time entry/entries`);
      if (missingEmpSage > 0) notes.push(`• ${missingEmpSage} entry/entries missing a Sage Employee ID`);
      if (missingJobSage > 0) notes.push(`• ${missingJobSage} entry/entries missing a Sage Job Number`);
      const proceed = window.confirm(
        `Sage 300 CRE Export Warning:\n\n${notes.join('\n')}\n\nProceed with downloading the Sage export file?`
      );
      if (!proceed) return 0;
    }
    const lines = entries.map((te) => {
      const emp = findEmployee(te.employeeId);
      const job = findJob(te.jobId);
      const cc = findCostCode(te.costCodeId);
      const wc = findWorkClass(te.jobId, te.workClassId);
      const hrs = calcEntryHours(te);
      const [y, m, d] = String(te.date || '').split('-');
      const sageDate = (m && d && y) ? `${m}/${d}/${y}` : te.date;
      const fallbackEmp = isInternalUuid(te.employeeId) ? '' : (te.employeeId || '');
      const sageEmp = cleanSageCell(emp?.sage_emp_id || fallbackEmp);
      const fallbackJob = isInternalUuid(te.jobId) ? '' : (te.jobId || '');
      const sageJob = cleanSageCell(
        job?.isCustom ? job.name : (job?.sage_job_number || fallbackJob)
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
    const diag = detectTimeConflictsAndOverlaps(weekOffset);
    if (diag.blockingCount > 0) {
      notify(`Export blocked: resolve ${diag.blockingCount} overlap/conflict/forgotten-clock exception(s) in this week first.`, true);
      return 0;
    }
    const { bounds, rows } = computeWeeklyHoursSummary(weekOffset, { includeLiveClocks: false });
    const header = ['Sage_Emp_ID', 'Employee_Name', 'Worked_Hrs', 'PTO_Hrs', 'Prevailing_Wage_Hrs', 'Total_Hrs'];
    const body = rows.map((r) => [
      escSafeCsvCell(r.employee.sage_emp_id || r.employee.id),
      escSafeCsvCell(r.employee.full_name || ''),
      r.workedHours.toFixed(2),
      r.ptoHours.toFixed(2),
      r.pwHours.toFixed(2),
      r.totalHours.toFixed(2)
    ].join(','));
    downloadTextFile(
      `ACT_Weekly_Hours_${bounds.startDate}_to_${bounds.endDate}.csv`,
      '\uFEFF' + [header.map(escSafeCsvCell).join(','), ...body].join('\r\n'),
      'text/csv;charset=utf-8'
    );
    return rows.length;
  }

  function exportCertifiedPwCsv(weekOffset = 0) {
    const diag = detectTimeConflictsAndOverlaps(weekOffset);
    if (diag.blockingCount > 0) {
      notify(`Export blocked: resolve ${diag.blockingCount} overlap/conflict/forgotten-clock exception(s) in this week first.`, true);
      return 0;
    }
    const { bounds, pwLines } = computeWeeklyHoursSummary(weekOffset, { includeLiveClocks: false });
    const header = ['Date', 'Sage_Job_Number', 'Job_Name', 'Sage_Emp_ID', 'Employee_Name', 'Work_Class_Code', 'Work_Class_Name', 'Cost_Code', 'Hours'];
    const body = pwLines.map((l) => [
      escSafeCsvCell(l.date),
      escSafeCsvCell(l.sageJobNumber),
      escSafeCsvCell(l.jobName || ''),
      escSafeCsvCell(l.sageEmpId),
      escSafeCsvCell(l.employeeName || ''),
      escSafeCsvCell(l.workClassCode),
      escSafeCsvCell(l.workClassName || ''),
      escSafeCsvCell(l.costCode),
      l.hours.toFixed(2)
    ].join(','));
    downloadTextFile(
      `ACT_PrevailingWage_Hours_${bounds.startDate}_to_${bounds.endDate}.csv`,
      '\uFEFF' + [header.map(escSafeCsvCell).join(','), ...body].join('\r\n'),
      'text/csv;charset=utf-8'
    );
    return pwLines.length;
  }

  // =========================================================================
  // 11. BOOTSTRAP & PUBLIC API
  // =========================================================================
  let _remoteInitPromise = null;

  async function ensureRemoteInit() {
    if (!tkState.localInitialized) {
      await init();
    }
    partitionOutboxForActiveUser();
    emitChange();

    if (tkState.remoteInitialized) return;
    if (!isAppOnline() || !getSessionToken()) return;
    if (_remoteInitPromise) return _remoteInitPromise;

    const initEpoch = Number(window._actAuthEpoch) || 0;
    const initToken = getSessionToken();

    _remoteInitPromise = (async () => {
      tkState.remoteInitialized = true;
      try {
        await flushOutbox({ silent: true });
        if ((Number(window._actAuthEpoch) || 0) !== initEpoch || getSessionToken() !== initToken) {
          tkState.remoteInitialized = false;
          return;
        }
        const ok = await syncFromSupabase({ includeAll: true });
        if ((Number(window._actAuthEpoch) || 0) !== initEpoch || getSessionToken() !== initToken) {
          tkState.remoteInitialized = false;
          return;
        }
        if (!ok) {
          tkState.remoteInitialized = false;
          return;
        }
        await applyAnniversaryPtoGrants();
        if ((Number(window._actAuthEpoch) || 0) !== initEpoch || getSessionToken() !== initToken) {
          tkState.remoteInitialized = false;
          return;
        }
        subscribeRealtime();
      } catch (_) {
        tkState.remoteInitialized = false;
      }
    })().finally(() => {
      _remoteInitPromise = null;
    });

    return _remoteInitPromise;
  }

  async function init() {
    if (!tkState.localInitialized) {
      tkState.localInitialized = true;
      tkState.initialized = true;

      try {
        if (navigator.storage && typeof navigator.storage.persist === 'function') {
          navigator.storage.persist().catch(() => {});
        }
      } catch {}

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
        if (cached.activeClocksByEntry && typeof cached.activeClocksByEntry === 'object') {
          const cleanByEntry = {};
          Object.entries(cached.activeClocksByEntry).forEach(([k, v]) => {
            if (v) cleanByEntry[k] = { ...v, punchPhotos: normalizePunchPhotos(v.punchPhotos) };
          });
          tkState.activeClocksByEntry = cleanByEntry;
          rebuildActiveClocksView();
        } else if (cached.activeClocks && typeof cached.activeClocks === 'object') {
          const cleanByEntry = {};
          Object.entries(cached.activeClocks).forEach(([k, v]) => {
            if (v) {
              const eid = v.entryId || k;
              cleanByEntry[eid] = { ...v, entryId: eid, punchPhotos: normalizePunchPhotos(v.punchPhotos) };
            }
          });
          tkState.activeClocksByEntry = cleanByEntry;
          rebuildActiveClocksView();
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
        if (cached.ptoLedgerByEmp && typeof cached.ptoLedgerByEmp === 'object') tkState.ptoLedgerByEmp = cached.ptoLedgerByEmp;
        if (Array.isArray(cached.outbox)) {
          partitionOutboxForActiveUser(cached.outbox);
          applyPendingEntityPatchesToCoreState();
        }
        tkState.kioskLocked = Boolean(cached.kioskLocked);
        document.body.classList.toggle('act-kiosk-locked', tkState.kioskLocked);
      }

      emitChange();
    }

    if (isAppOnline() && getSessionToken()) {
      await ensureRemoteInit();
    }
  }

  let _lastVisibilitySyncAt = 0;

  window.addEventListener('act:login', () => {
    ensureRemoteInit().catch(() => {});
  });

  window.addEventListener('online', () => {
    if (!getSessionToken()) return;
    if (!tkState.remoteInitialized) {
      ensureRemoteInit().catch(() => {});
      return;
    }
    flushOutbox({ silent: false, force: true }).then(() => syncFromSupabase({ includeAll: false, includeDailyLogs: true }));
    ensureRealtimeConnected();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isAppOnline() && getSessionToken()) {
      if (!tkState.remoteInitialized) {
        ensureRemoteInit().catch(() => {});
        return;
      }
      ensureRealtimeConnected();
      const now = Date.now();
      if (tkState.outbox.length > 0) {
        _lastVisibilitySyncAt = now;
        flushOutbox({ silent: true }).then(() => syncFromSupabase({ includeAll: false, includeDailyLogs: true }));
      } else if (now - _lastVisibilitySyncAt >= 30000) {
        _lastVisibilitySyncAt = now;
        syncFromSupabase({ includeAll: false, includeDailyLogs: true });
      }
    }
  });

  window.addEventListener('act:logout', () => {
    try {
      clearTimeout(realtimePullTimer);
      realtimePullTimer = null;
      _syncInFlightPromise = null;
      _syncInFlightScope = null;
      _pendingFollowupSync = null;
      _remoteInitPromise = null;
      _ptoLedgerRefreshInFlight = null;
      _lastRealtimePullAt = 0;
      _lastVisibilitySyncAt = 0;
      _lastDeltaCursorIso = null;
      const sb = getSupabase();
      if (realtimeChannel) {
        teardownRealtimeChannel(sb, realtimeChannel);
      }

      const preservedOutbox = [...(Array.isArray(tkState.outbox) ? tkState.outbox : []), ..._otherUserOutbox];
      tkState.initialized = false;
      tkState.localInitialized = false;
      tkState.remoteInitialized = false;
      tkState.loadedOlderEntries = false;
      tkState.loadedOlderDailyLogs = false;
      tkState.entriesArchiveStartDate = null;
      tkState.logsArchiveStartDate = null;
      tkState.lastSyncedAt = null;
      tkState.kioskLocked = false;
      document.body.classList.remove('act-kiosk-locked');
      tkState.activeClocks = {};
      tkState.activeClocksByEntry = {};
      tkState.timeEntries = [];
      tkState.dailyLogs = [];
      tkState.supervisorCrews = {};
      tkState.auditLogs = [];
      tkState.ptoLedgerByEmp = {};
      tkState.outbox = [];
      _otherUserOutbox = [];
      emitChange();

      // Scrub all cached company history on logout. If unsynced offline ops exist,
      // persist ONLY the minimal owner-tagged outbox so they replay when their owner signs back in.
      if (preservedOutbox.length > 0) {
        LocalStore.save({ outbox: preservedOutbox }).catch(() => {});
      } else {
        LocalStore.clearForLogout(true).catch(() => {});
      }
    } catch (_) {}
  });

  setInterval(() => {
    if (isAppOnline() && getSessionToken() && tkState.outbox.length > 0) {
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
    captureGpsNonBlocking,
    computeSoftGeofenceFlag,
    init,
    syncFromSupabase,
    refreshPtoLedgerFromServer,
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
    commitBatchMutations,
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

    // Offline Reliability, Overlaps, BusyBusy Exceptions & Archive
    getDeviceId,
    getActiveClocksForEmployee,
    isLongOrForgottenClock,
    detectTimeConflictsAndOverlaps,
    getEntryExceptionBadges,
    getWeekExceptionsSummary,
    resolveOverlapKeepEntry,
    resolveOverlapAutoTrim,
    resolveOverlapOverride,
    resolveDuplicateActiveClock,
    resolveConflictEntry,
    loadOlderTimeEntries,
    loadOlderDailyLogs,
    getOutboxSummary,
    dismissOutboxOp,
    getDailyLogAuditTrail,
    fetchAuditLogsForEntity,

    // Exports (Hours Only & Field Logs)
    exportSageTimeTxt,
    exportWeeklyHoursCsv,
    exportCertifiedPwCsv,
    exportDailyLogsCsv
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(init, 250));
  } else {
    setTimeout(init, 250);
  }
})();
