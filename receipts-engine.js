// =========================================================================
// ACT MASTER - RECEIPTS ENGINE (receipts-engine.js)
// Media processing (on-demand lazy-loaded HEIC decoders, vertical PDF
// stitching), 4x batched Gemini 4 Hydrogen OCR + splitter, signed
// Debit (+)/Credit (-) CSV importer prioritizing Transaction Date w/ manual
// statement_month tagging & duplicate protection, equipment_number support,
// roster-aware reconciliation, Storage orphan cleanup, parallel uploads,
// and paginated Broadcast + tab-focus live sync.
// Depends on globals from app-core.js.
// =========================================================================

    let bulkOperationInFlight = false;
    let activeReceiptWriteCount = 0;
    let receiptsBroadcastChannel = null;
    let receiptsLivePullTimer = null;
    let receiptsLivePullInFlight = false;
    let lastLocalReceiptWriteAt = 0;
    let lastFocusSyncAt = 0;

    function isReceiptUploadOrInspectionActive() {
      if (bulkOperationInFlight || activeReceiptWriteCount > 0 || receiptsFlushInFlight) return true;
      if (window._actCrewSubmitInFlight === true) return true;
      if (typeof stagedReceiptsList !== 'undefined' && Array.isArray(stagedReceiptsList) && stagedReceiptsList.length > 0) {
        return true;
      }
      if (typeof document !== 'undefined') {
        const box = document.getElementById('crewInspectionBox');
        if (box && !box.classList.contains('hidden')) return true;
      }
      return false;
    }
    window.isReceiptUploadOrInspectionActive = isReceiptUploadOrInspectionActive;

    const STATEMENT_MONTH_NAMES = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];

    // Shared visual styles per reconciliation stage (used by receipts-ui.js)
    const RECEIPT_STAGE_STYLES = {
      matched: {
        crewCard: 'bg-emerald-950/30 border-emerald-500/40 hover:bg-emerald-950/50',
        adminRow: 'bg-emerald-950/30 border border-emerald-500/30 hover:bg-emerald-950/50',
        amount: 'text-emerald-400',
        banner: 'p-2.5 rounded-xl bg-emerald-950/60 border border-emerald-500/40 text-emerald-200 text-xs flex items-center justify-between gap-2'
      },
      unlinked_ready: {
        crewCard: 'bg-amber-950/35 border-amber-500/50 hover:bg-amber-950/55',
        adminRow: 'bg-amber-950/40 border border-amber-500/50 hover:bg-amber-950/60',
        amount: 'text-amber-300',
        banner: 'p-2.5 rounded-xl bg-amber-950/60 border border-amber-500/50 text-amber-200 text-xs flex items-center justify-between gap-2'
      },
      linked_missing: {
        crewCard: 'bg-sky-950/35 border-sky-500/45 hover:bg-sky-950/55',
        adminRow: 'bg-sky-950/40 border border-sky-500/45 hover:bg-sky-950/60',
        amount: 'text-sky-400',
        banner: 'p-2.5 rounded-xl bg-sky-950/60 border border-sky-500/50 text-sky-200 text-xs flex items-center justify-between gap-2'
      },
      unmatched_image: {
        crewCard: 'bg-indigo-950/70 border-indigo-500/40 hover:bg-indigo-900',
        adminRow: 'bg-indigo-950/70 border border-indigo-500/40 hover:bg-indigo-900',
        amount: 'text-indigo-300',
        banner: 'p-2.5 rounded-xl bg-indigo-950/80 border border-indigo-500/50 text-indigo-200 text-xs flex items-center justify-between gap-2'
      },
      missing: {
        crewCard: 'bg-red-950/30 border-red-500/40 hover:bg-red-950/50',
        adminRow: 'bg-red-950/40 border border-red-500/40 hover:bg-red-950/60',
        amount: 'text-red-400',
        banner: 'p-2.5 rounded-xl bg-red-950/60 border border-red-500/40 text-red-200 text-xs flex items-center justify-between gap-2'
      }
    };

    // =========================================================================
    // 0. STATEMENT MONTH HELPERS & UPLOAD PICKER CONTROLS
    // =========================================================================
    function normalizeStatementMonth(raw) {
      if (raw === null || raw === undefined) return null;
      const clean = String(raw).trim();
      return /^\d{4}-(0[1-9]|1[0-2])$/.test(clean) ? clean : null;
    }

    function normalizeEquipmentNumber(raw) {
      if (raw === null || raw === undefined) return null;
      const clean = String(raw).trim();
      return clean ? clean : null;
    }

    function formatStatementMonthLabel(ym) {
      if (!ym || ym === 'UNASSIGNED') return 'Unassigned Statement Month';
      if (ym === 'UNLINKED_RECEIPTS') return 'Unlinked Receipt Uploads';
      const norm = normalizeStatementMonth(ym);
      if (!norm) return String(ym);
      const [yr, mo] = norm.split('-');
      const monthName = STATEMENT_MONTH_NAMES[parseInt(mo, 10) - 1] || mo;
      return `${monthName} ${yr}`;
    }

    function initStatementUploadPeriodControls() {
      const yearSel = document.getElementById('statementUploadYearSelect');
      if (!yearSel || yearSel.options.length > 0) return;

      const curYear = new Date().getFullYear();
      const years = [];
      for (let y = curYear + 1; y >= curYear - 5; y--) years.push(y);
      yearSel.innerHTML = years
        .map(y => `<option value="${y}" ${y === curYear ? 'selected' : ''}>${y}</option>`)
        .join('');
    }

    function getSelectedStatementUploadMonth() {
      initStatementUploadPeriodControls();
      const monthEl = document.getElementById('statementUploadMonthSelect');
      const yearEl = document.getElementById('statementUploadYearSelect');
      if (!monthEl || !yearEl) return null;
      const m = String(monthEl.value || '').trim();
      const y = String(yearEl.value || '').trim();
      if (!m || !y) return null;
      return normalizeStatementMonth(`${y}-${m}`);
    }

    function triggerStatementCsvUpload() {
      initStatementUploadPeriodControls();
      const sm = getSelectedStatementUploadMonth();
      const monthEl = document.getElementById('statementUploadMonthSelect');
      if (!sm) {
        if (monthEl) {
          monthEl.classList.add('border-red-500');
          monthEl.focus();
          setTimeout(() => monthEl.classList.remove('border-red-500'), 2500);
        }
        showSimpleToast('Select a Statement Month and Year first', true);
        return;
      }
      document.getElementById('statementFileDrop')?.click();
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initStatementUploadPeriodControls);
    } else {
      initStatementUploadPeriodControls();
    }

    // Serialize WASM HEIC decoding so concurrent bulk workers never OOM mobile browsers
    let heicDecodeTail = Promise.resolve();
    function withHeicDecodeLock(fn) {
      const next = heicDecodeTail.then(fn, fn);
      heicDecodeTail = next.catch(() => {});
      return next;
    }

    // Lazy-load heavy WASM HEIC decoders only when an iPhone HEIC photo is actually selected
    const heicScriptPromises = {};
    function ensureHeicDecoderScript(globalName, url) {
      if (window[globalName]) return Promise.resolve(window[globalName]);
      if (heicScriptPromises[globalName]) return heicScriptPromises[globalName];

      heicScriptPromises[globalName] = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = url;
        s.async = true;
        s.onload = () => {
          if (window[globalName]) {
            resolve(window[globalName]);
          } else {
            delete heicScriptPromises[globalName];
            s.remove();
            reject(new Error(`${globalName} did not initialize from ${url}`));
          }
        };
        s.onerror = () => {
          delete heicScriptPromises[globalName];
          s.remove();
          reject(new Error(`Could not load ${url}`));
        };
        document.head.appendChild(s);
      });

      return heicScriptPromises[globalName];
    }

    function releaseCanvas(canvas) {
      if (!canvas) return;
      try {
        canvas.width = 0;
        canvas.height = 0;
      } catch (e) {}
    }

    // =========================================================================
    // 1. SORTING, CURRENCY, ROSTER CARD & STATEMENT HYDRATION HELPERS
    // =========================================================================
    // Charge/Debit = positive ($23.58); Refund/Credit = negative (-$23.58)
    function formatSignedCurrency(val) {
      if (val === null || val === undefined || isNaN(Number(val))) return '';
      const num = Number(val);
      return `${num < 0 ? '-' : ''}$${Math.abs(num).toFixed(2)}`;
    }

    function getKnownCardSet(cardsList = state.cards) {
      const set = new Set();
      if (Array.isArray(cardsList)) {
        for (const c of cardsList) {
          if (c && c.last_four) set.add(String(c.last_four));
        }
      }
      return set;
    }

    function isKnownRosterCard(last4, cardsOrSet = state.cards) {
      if (!last4) return false;
      const clean = String(last4).replace(/\D/g, '');
      if (clean.length !== 4) return false;
      if (cardsOrSet instanceof Set) return cardsOrSet.has(clean);
      return Array.isArray(cardsOrSet) && cardsOrSet.some(c => c.last_four === clean);
    }

    function isStoreNumberFromVendor(last4, vendor, cardsOrSet = state.cards) {
      if (!last4 || !vendor) return false;
      const hasCards = cardsOrSet instanceof Set ? cardsOrSet.size > 0 : (Array.isArray(cardsOrSet) && cardsOrSet.length > 0);
      if (!hasCards) return false;
      const clean4 = String(last4).replace(/\D/g, '');
      if (clean4.length !== 4) return false;
      if (isKnownRosterCard(clean4, cardsOrSet)) return false;
      return new RegExp(`(?:#|\\b)${clean4}\\b`).test(String(vendor));
    }

    function isCardAssignedToAnyEmployee(last4, cardsList = state.cards) {
      const clean4 = String(last4 || '').replace(/\D/g, '');
      if (clean4.length !== 4 || !Array.isArray(cardsList)) return false;
      return cardsList.some(c => {
        if (!c || !c.assigned_employee_id) return false;
        const c4 = String(c.last_four || '').replace(/\D/g, '');
        return c4.length >= 4 && c4.slice(-4) === clean4;
      });
    }
    window.isCardAssignedToAnyEmployee = isCardAssignedToAnyEmployee;

    function computeReceiptReviewReasons(opts = {}) {
      const {
        ocrRaw = null,
        finalFields = {},
        manuallyEditedFields = [],
        errorReason = null,
        cardAutoFilled = false,
        uploaderEmployeeId = null,
        cardsList = (typeof state !== 'undefined' ? state.cards : []),
        knownSet = null
      } = opts || {};

      const cardSet = knownSet || getKnownCardSet(cardsList);
      const reasons = new Set();

      if (errorReason) reasons.add('ocr_failed');

      const rawVendor = ocrRaw?.vendor ? String(ocrRaw.vendor).trim().toUpperCase() : null;
      const rawAmount = (ocrRaw && ocrRaw.amount !== null && ocrRaw.amount !== undefined && ocrRaw.amount !== '')
        ? Number(ocrRaw.amount)
        : null;
      const rawDate = ocrRaw?.post_date ? (normalizeOcrDate(ocrRaw.post_date) || String(ocrRaw.post_date).trim()) : null;
      const rawLast4Clean = ocrRaw?.last_four ? String(ocrRaw.last_four).replace(/\D/g, '').slice(-4) : null;
      const rawLast4 = (rawLast4Clean && rawLast4Clean.length === 4) ? rawLast4Clean : null;

      if (!rawVendor) reasons.add('ocr_missing_vendor');
      if (rawAmount === null || isNaN(rawAmount)) reasons.add('ocr_missing_amount');
      if (!rawDate) reasons.add('ocr_missing_date');

      const finVendor = finalFields?.vendor ? String(finalFields.vendor).trim().toUpperCase() : null;
      const finAmount = (finalFields && finalFields.amount !== null && finalFields.amount !== undefined && finalFields.amount !== '')
        ? Number(finalFields.amount)
        : null;
      const finDate = finalFields?.post_date ? (normalizeOcrDate(finalFields.post_date) || String(finalFields.post_date).trim()) : null;
      const finLast4Clean = finalFields?.last_four ? String(finalFields.last_four).replace(/\D/g, '').slice(-4) : null;
      const finLast4 = (finLast4Clean && finLast4Clean.length === 4) ? finLast4Clean : null;

      // cardAutoFilled (when OCR finds no card digits) does NOT trigger review;
      // HOWEVER, if OCR extracts a 4-digit card number not assigned to any employee (and not a store #), trigger review.
      if (
        rawLast4 &&
        !isStoreNumberFromVendor(rawLast4, rawVendor || finVendor, cardSet) &&
        !isCardAssignedToAnyEmployee(rawLast4, cardsList)
      ) {
        reasons.add('unassigned_card');
      }
      if (
        finLast4 &&
        !cardAutoFilled &&
        !isStoreNumberFromVendor(finLast4, finVendor || rawVendor, cardSet) &&
        !isCardAssignedToAnyEmployee(finLast4, cardsList)
      ) {
        reasons.add('unassigned_card');
      }

      // If non-admin uploader submits a receipt whose card last 4 belongs exclusively to another employee,
      // flag card_mismatch for Admin Review instead of silently losing the upload.
      if (uploaderEmployeeId && finLast4 && Array.isArray(cardsList)) {
        const ownersOfCard = cardsList.filter(c => {
          if (!c || !c.assigned_employee_id) return false;
          const c4 = String(c.last_four || '').replace(/\D/g, '').slice(-4);
          return c4 === finLast4;
        });
        if (
          ownersOfCard.length > 0 &&
          !ownersOfCard.some(c => String(c.assigned_employee_id) === String(uploaderEmployeeId))
        ) {
          reasons.add('card_mismatch');
        }
      }

      const edited = Array.isArray(manuallyEditedFields)
        ? manuallyEditedFields
        : (manuallyEditedFields instanceof Set ? Array.from(manuallyEditedFields) : []);
      edited.forEach(f => {
        if (f && ['vendor', 'amount', 'post_date', 'last_four'].includes(f)) {
          reasons.add(f);
        }
      });

      if (finVendor !== rawVendor && (finVendor || rawVendor)) reasons.add('vendor');
      if (
        (finAmount === null) !== (rawAmount === null) ||
        (finAmount !== null && rawAmount !== null && Math.abs(finAmount - rawAmount) > 0.005)
      ) {
        reasons.add('amount');
      }
      if (finDate !== rawDate && (finDate || rawDate)) reasons.add('post_date');
      if (!cardAutoFilled && finLast4 !== rawLast4 && (finLast4 || rawLast4)) {
        reasons.add('last_four');
      }

      return Array.from(reasons);
    }
    window.computeReceiptReviewReasons = computeReceiptReviewReasons;

    function formatReviewReasonLabel(code) {
      const map = {
        vendor: 'Vendor Edited',
        amount: 'Amount Edited',
        post_date: 'Date Edited',
        last_four: 'Card # Edited',
        ocr_failed: 'OCR Failed',
        ocr_missing_vendor: 'OCR Missing Vendor',
        ocr_missing_amount: 'OCR Missing Total',
        ocr_missing_date: 'OCR Missing Date',
        unassigned_card: 'Unassigned Card #',
        card_mismatch: 'Card # Belongs to Another User'
      };
      return map[code] || String(code || 'Manual Entry');
    }
    window.formatReviewReasonLabel = formatReviewReasonLabel;

    function itemNeedsAdminReview(item) {
      if (!item) return false;
      const st = String(item.admin_review_status || 'none').toLowerCase();
      return st === 'pending' || st === 'rejected';
    }
    window.itemNeedsAdminReview = itemNeedsAdminReview;

    function isMissingLineCoded(item) {
      if (!item) return false;
      const hasJob = Boolean(item.job_id && (!window.isCustomEntryId?.(item.job_id) || window.getCustomEntryText?.(item.job_id)));
      const hasCc = Boolean(item.cost_code_id && (!window.isCustomEntryId?.(item.cost_code_id) || window.getCustomEntryText?.(item.cost_code_id)));
      return hasJob && hasCc;
    }
    window.isMissingLineCoded = isMissingLineCoded;

    function queueOfflineStatementCoding(line) {
      if (!line || !line.id || typeof state === 'undefined') return;
      if (!Array.isArray(state.offlineQueue)) state.offlineQueue = [];
      const activeEmpId = typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId
        ? String(activeCrewEmployeeId)
        : (window.currentLoggedInEmployee?.id ? String(window.currentLoggedInEmployee.id) : null);
      const activeRole = typeof currentRole !== 'undefined' && currentRole ? String(currentRole).toLowerCase() : 'crew';
      const patch = {
        id: `code_${line.id}`,
        kind: 'coding_patch',
        target_statement_id: line.id,
        owner_employee_id: activeEmpId || line.uploaded_by_employee_id || line.employee_id || null,
        owner_role: activeRole,
        is_statement_row: Boolean(line.is_statement_row),
        reconciled_with_statement: Boolean(line.reconciled_with_statement),
        status: line.status || 'missing',
        job_id: line.job_id || null,
        cost_code_id: line.cost_code_id || null,
        equipment_number: normalizeEquipmentNumber(line.equipment_number),
        vendor: line.vendor !== undefined ? (line.vendor || null) : undefined,
        amount: line.amount !== undefined ? line.amount : undefined,
        post_date: line.post_date !== undefined ? (line.post_date || null) : undefined,
        last_four: line.last_four !== undefined ? (line.last_four || null) : undefined,
        card_id: line.card_id !== undefined ? (line.card_id || null) : undefined,
        statement_month: line.statement_month !== undefined ? normalizeStatementMonth(line.statement_month) : undefined,
        ocr_vendor: line.ocr_vendor !== undefined ? (line.ocr_vendor || null) : undefined,
        ocr_amount: line.ocr_amount !== undefined ? line.ocr_amount : undefined,
        ocr_post_date: line.ocr_post_date !== undefined ? (line.ocr_post_date || null) : undefined,
        ocr_last_four: line.ocr_last_four !== undefined ? (line.ocr_last_four || null) : undefined,
        receipt_image: line.receipt_image || null,
        admin_review_status: line.admin_review_status || 'none',
        manual_entry_fields: Array.isArray(line.manual_entry_fields) ? [...line.manual_entry_fields] : [],
        ocr_raw_snapshot: (line.ocr_raw_snapshot && typeof line.ocr_raw_snapshot === 'object' && !Array.isArray(line.ocr_raw_snapshot))
          ? line.ocr_raw_snapshot
          : null,
        admin_reviewed_by: line.admin_reviewed_by || null,
        admin_reviewed_at: line.admin_reviewed_at || null,
        admin_review_note: line.admin_review_note || null,
        uploaded_by_employee_id: line.uploaded_by_employee_id || line.employee_id || null,
        updated_at: new Date().toISOString()
      };
      const existingIdx = state.offlineQueue.findIndex(
        q => q && q.kind === 'coding_patch' && q.target_statement_id === line.id
      );
      if (existingIdx >= 0) {
        state.offlineQueue[existingIdx] = patch;
      } else {
        state.offlineQueue.push(patch);
      }
    }
    window.queueOfflineStatementCoding = queueOfflineStatementCoding;

    window.clearQueuedStatementCoding = function clearQueuedStatementCoding(lineId) {
      if (!lineId || typeof state === 'undefined' || !Array.isArray(state.offlineQueue)) return;
      const before = state.offlineQueue.length;
      state.offlineQueue = state.offlineQueue.filter(
        q => !(q && q.kind === 'coding_patch' && String(q.target_statement_id) === String(lineId))
      );
      if (state.offlineQueue.length !== before && window.ACTReceiptsOfflineDB?.removeItem) {
        window.ACTReceiptsOfflineDB.removeItem(`code_${lineId}`).catch(() => {});
      }
    };

    function applyCodingPatchOntoLine(target, q, knownSet, cardsList = state?.cards) {
      if (!target || !q) return target;
      const isAdminPatch = String(q.owner_role || '').toLowerCase() === 'admin';
      const allowCoreFieldEdit = isAdminPatch || !target.is_statement_row;
      if (q.job_id !== undefined) target.job_id = q.job_id || null;
      if (q.cost_code_id !== undefined) target.cost_code_id = q.cost_code_id || null;
      if (q.equipment_number !== undefined) target.equipment_number = normalizeEquipmentNumber(q.equipment_number);
      if (allowCoreFieldEdit) {
        if (q.vendor !== undefined) target.vendor = q.vendor || null;
        if (q.amount !== undefined) target.amount = q.amount;
        if (q.post_date !== undefined) target.post_date = q.post_date || null;
        if (q.last_four !== undefined) target.last_four = q.last_four || null;
        if (q.card_id !== undefined) target.card_id = q.card_id || null;
        if (q.statement_month !== undefined) target.statement_month = normalizeStatementMonth(q.statement_month);
      }
      if (isAdminPatch || !target.reconciled_with_statement) {
        if (q.ocr_vendor !== undefined) target.ocr_vendor = q.ocr_vendor || null;
        if (q.ocr_amount !== undefined) target.ocr_amount = q.ocr_amount;
        if (q.ocr_post_date !== undefined) target.ocr_post_date = q.ocr_post_date || null;
        if (q.ocr_last_four !== undefined) target.ocr_last_four = q.ocr_last_four || null;
        if (q.receipt_image && !target.receipt_image) target.receipt_image = q.receipt_image;
      }
      if (Array.isArray(q.manual_entry_fields) && q.manual_entry_fields.length > 0) {
        target.manual_entry_fields = Array.from(new Set([...(target.manual_entry_fields || []), ...q.manual_entry_fields]));
      }
      if (q.ocr_raw_snapshot && !target.ocr_raw_snapshot) {
        target.ocr_raw_snapshot = q.ocr_raw_snapshot;
      }
      if (q.admin_review_status === 'pending' || (isAdminPatch && q.admin_review_status)) {
        target.admin_review_status = q.admin_review_status;
      }
      hydrateLinkedStatementFields(target, cardsList, knownSet);
      refreshItemStatus(target, knownSet);
      return target;
    }

    function applyQueuedCodingPatchesToLines(lines, cardsList, queueList) {
      if (!Array.isArray(lines) || !Array.isArray(queueList) || queueList.length === 0) return lines;
      const activeEmpId = typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId
        ? String(activeCrewEmployeeId)
        : (window.currentLoggedInEmployee?.id ? String(window.currentLoggedInEmployee.id) : '');
      const knownSet = getKnownCardSet(cardsList);
      const deletedSet = new Set();
      queueList.forEach(q => {
        if (q && q.kind === 'delete_lines' && Array.isArray(q.delete_ids)) {
          if (!q.owner_employee_id || !activeEmpId || String(q.owner_employee_id) === activeEmpId) {
            q.delete_ids.forEach(id => { if (id) deletedSet.add(String(id)); });
          }
        }
      });
      if (deletedSet.size > 0) {
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i] && deletedSet.has(String(lines[i].id))) lines.splice(i, 1);
        }
      }
      const byId = new Map(lines.map(r => [r.id, r]));
      queueList.forEach(q => {
        if (!q || q.kind !== 'coding_patch' || !q.target_statement_id) return;
        if (q.owner_employee_id && activeEmpId && String(q.owner_employee_id) !== activeEmpId && currentRole !== 'admin') {
          return;
        }
        let target = byId.get(q.target_statement_id);
        if (!target && q.is_statement_row === false && q.receipt_image) {
          target = hydrateLinkedStatementFields({
            id: q.target_statement_id,
            is_statement_row: false,
            reconciled_with_statement: Boolean(q.reconciled_with_statement),
            status: q.status || 'missing',
            post_date: q.post_date || null,
            statement_month: normalizeStatementMonth(q.statement_month),
            card_id: q.card_id || null,
            last_four: q.last_four || null,
            vendor: q.vendor || null,
            amount: q.amount !== undefined ? q.amount : null,
            ocr_vendor: q.ocr_vendor || null,
            ocr_amount: q.ocr_amount !== undefined ? q.ocr_amount : null,
            ocr_post_date: q.ocr_post_date || null,
            ocr_last_four: q.ocr_last_four || null,
            job_id: q.job_id || null,
            cost_code_id: q.cost_code_id || null,
            equipment_number: normalizeEquipmentNumber(q.equipment_number),
            receipt_image: q.receipt_image || null,
            admin_review_status: q.admin_review_status || 'none',
            manual_entry_fields: Array.isArray(q.manual_entry_fields) ? [...q.manual_entry_fields] : [],
            ocr_raw_snapshot: q.ocr_raw_snapshot || null,
            uploaded_by_employee_id: q.uploaded_by_employee_id || q.owner_employee_id || null,
            employee_id: q.uploaded_by_employee_id || q.owner_employee_id || null
          }, cardsList, knownSet);
          refreshItemStatus(target, knownSet);
          lines.unshift(target);
          byId.set(target.id, target);
          return;
        }
        if (!target) return;
        applyCodingPatchOntoLine(target, q, knownSet, cardsList);
      });
      return lines;
    }
    window.applyQueuedCodingPatchesToLines = applyQueuedCodingPatchesToLines;

    function detachReceiptFromStatementRow(item) {
      if (!item) return;
      item.receipt_image = null;
      item.ocr_vendor = null;
      item.ocr_amount = null;
      item.ocr_post_date = null;
      item.ocr_last_four = null;
      item.reconciled_with_statement = false;
      item.is_statement_row = true;
      item.statement_month = normalizeStatementMonth(item.statement_month);
      item.status = 'missing';
      item.admin_review_status = 'none';
      item.manual_entry_fields = [];
      item.ocr_raw_snapshot = null;
      item.admin_reviewed_by = null;
      item.admin_reviewed_at = null;
      item.admin_review_note = null;
    }

    function scrubBogusStatementCardNumbers(lines = state.statementLines, cardsList = state.cards) {
      const knownSet = getKnownCardSet(cardsList);
      if (!Array.isArray(lines) || knownSet.size === 0) return [];
      const touched = [];
      for (const s of lines) {
        let changed = false;
        if (isStoreNumberFromVendor(s.last_four, s.vendor, knownSet)) {
          if (s.reconciled_with_statement && isKnownRosterCard(s.ocr_last_four, knownSet)) {
            s.last_four = s.ocr_last_four;
            const c = typeof window.findPreferredCardByLast4 === 'function'
              ? window.findPreferredCardByLast4(s.last_four, s.uploaded_by_employee_id || s.employee_id || null, cardsList)
              : cardsList.find(x => x.last_four === s.last_four);
            s.card_id = c ? c.id : null;
          } else {
            s.last_four = null;
            s.card_id = null;
          }
          changed = true;
        }
        if (isStoreNumberFromVendor(s.ocr_last_four, s.ocr_vendor || s.vendor, knownSet)) {
          s.ocr_last_four = isKnownRosterCard(s.last_four, knownSet) ? s.last_four : null;
          changed = true;
        }
        if (changed) touched.push(s);
      }
      return touched;
    }

    function hydrateLinkedStatementFields(item, cardsList = state.cards, knownSet = null) {
      if (!item) return item;
      item.statement_month = normalizeStatementMonth(item.statement_month);
      item.equipment_number = normalizeEquipmentNumber(item.equipment_number);
      if (item.post_date) item.post_date = normalizeOcrDate(item.post_date) || item.post_date;
      if (item.ocr_post_date) item.ocr_post_date = normalizeOcrDate(item.ocr_post_date) || item.ocr_post_date;
      if (!item.admin_review_status) item.admin_review_status = 'none';
      if (!Array.isArray(item.manual_entry_fields)) item.manual_entry_fields = [];

      if (item.reconciled_with_statement) {
        const cardSet = knownSet || getKnownCardSet(cardsList);
        item.vendor = item.vendor || item.ocr_vendor || null;
        item.amount = (item.amount !== null && item.amount !== undefined) ? item.amount : item.ocr_amount;
        item.post_date = item.post_date || item.ocr_post_date || null;

        const stmtCardKnown = isKnownRosterCard(item.last_four, cardSet);
        const ocrCardKnown = isKnownRosterCard(item.ocr_last_four, cardSet);
        const stmtCardBogus = isStoreNumberFromVendor(item.last_four, item.vendor, cardSet);
        const ocrCardBogus = isStoreNumberFromVendor(item.ocr_last_four, item.ocr_vendor || item.vendor, cardSet);

        let bestLast4 = null;
        if (stmtCardKnown) bestLast4 = item.last_four;
        else if (ocrCardKnown) bestLast4 = item.ocr_last_four;
        else if (!stmtCardBogus && item.last_four) bestLast4 = item.last_four;
        else if (!ocrCardBogus && item.ocr_last_four) bestLast4 = item.ocr_last_four;

        item.last_four = bestLast4;
        if (bestLast4 && Array.isArray(cardsList)) {
          const card = typeof window.findPreferredCardByLast4 === 'function'
            ? window.findPreferredCardByLast4(bestLast4, item.uploaded_by_employee_id || item.employee_id || null, cardsList)
            : cardsList.find(c => c.last_four === bestLast4);
          if (card) item.card_id = card.id;
        }

        if (!item.ocr_vendor && item.vendor) item.ocr_vendor = item.vendor;
        if ((item.ocr_amount === null || item.ocr_amount === undefined) && item.amount !== null && item.amount !== undefined) {
          item.ocr_amount = item.amount;
        }
        if (!item.ocr_post_date && item.post_date) item.ocr_post_date = item.post_date;
        if (!item.ocr_last_four && bestLast4) item.ocr_last_four = bestLast4;
      }
      return item;
    }

    // Hooks invoked by app-core.js
    window.postLoadReceiptsCleanup = function postLoadReceiptsCleanup(loadedState) {
      initStatementUploadPeriodControls();
      if (!loadedState || !Array.isArray(loadedState.statementLines)) return;
      const knownSet = getKnownCardSet(loadedState.cards);
      loadedState.statementLines.forEach(row => hydrateLinkedStatementFields(row, loadedState.cards, knownSet));
      scrubBogusStatementCardNumbers(loadedState.statementLines, loadedState.cards);

      // Re-apply any unsynced offline line patches & pending deletes so remote pulls never clobber offline work
      if (Array.isArray(loadedState.offlineQueue) && loadedState.offlineQueue.length > 0) {
        applyQueuedCodingPatchesToLines(loadedState.statementLines, loadedState.cards, loadedState.offlineQueue);
      }

      initReceiptsRealtime();
    };

    function queueItemBelongsToActiveSession(q, activeEmpId) {
      if (!q) return false;
      const ownerId = String(q.owner_employee_id || q.uploaded_by_employee_id || q.employee_id || '').trim();
      if (ownerId) {
        return Boolean(activeEmpId && ownerId === String(activeEmpId));
      }
      // Legacy untagged items: claim only if card_id matches active user's card or active user is admin with no employee tag
      if (activeEmpId && q.card_id && Array.isArray(state?.cards)) {
        return state.cards.some(c => c && c.id === q.card_id && String(c.assigned_employee_id) === String(activeEmpId));
      }
      return currentRole === 'admin';
    }

    function isTransientOcrFailureMessage(msg) {
      if (!msg) return false;
      return /timed out|timeout|weak signal|network|failed to fetch|load failed|abort|429|quota|rate|exhausted|500|502|503|504|overloaded|internet connection/i.test(String(msg));
    }

    async function withCrossTabReceiptsLock(fn) {
      if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
        let ran = false;
        await navigator.locks.request('act_receipts_offline_flush_v1', { ifAvailable: true }, async (lock) => {
          if (!lock) return;
          ran = true;
          await fn();
        });
        return ran;
      }
      await fn();
      return true;
    }

    let receiptsFlushInFlight = false;
    window.flushOfflineReceiptsQueue = async function flushOfflineReceiptsQueue(showToast = false, opts = {}) {
      if (receiptsFlushInFlight || !isOnline || !Array.isArray(state.offlineQueue) || state.offlineQueue.length === 0) return;
      const activeToken = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!activeToken) return;

      await withCrossTabReceiptsLock(async () => {
        if (receiptsFlushInFlight || !isOnline || !Array.isArray(state.offlineQueue) || state.offlineQueue.length === 0) return;
        const flushEpoch = Number(window._actAuthEpoch) || 0;
        const activeEmpId = typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId
          ? String(activeCrewEmployeeId)
          : (window.currentLoggedInEmployee?.id ? String(window.currentLoggedInEmployee.id) : '');
        const includeErrored = opts && typeof opts.includeErrored === 'boolean' ? opts.includeErrored : Boolean(showToast);

        const allQueued = state.offlineQueue.slice();
        const otherUsersItems = [];
        const myQueued = [];
        for (const q of allQueued) {
          if (!q) continue;
          if (queueItemBelongsToActiveSession(q, activeEmpId)) {
            myQueued.push(q);
          } else {
            otherUsersItems.push(q);
          }
        }

        const pending = includeErrored
          ? myQueued
          : myQueued.filter(q => q && !q.permanent_error);
        if (pending.length === 0) return;
        const skippedPermanent = includeErrored
          ? []
          : myQueued.filter(q => q && q.permanent_error);

        receiptsFlushInFlight = true;
        const prevBulkInFlight = bulkOperationInFlight;
        bulkOperationInFlight = true;
        if (typeof renderAll === 'function') renderAll();
        try {
          pending.forEach((item, idx) => {
            if (item && !item.id) {
              item.id = `OFF_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`;
            }
            if (item && !item.owner_employee_id && activeEmpId) {
              item.owner_employee_id = activeEmpId;
            }
          });
          const knownSet = getKnownCardSet(state.cards);
          const touched = [];
          const deleteIdsToFlush = [];
          const deleteQueueItems = [];
          const deferredTransientItems = [];
          const itemResults = [];
          let ocrTimedOutThisPass = false;

          for (const item of pending) {
            if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;

            if (item && item.kind === 'delete_lines' && Array.isArray(item.delete_ids)) {
              item.delete_ids.forEach(id => { if (id) deleteIdsToFlush.push(String(id)); });
              deleteQueueItems.push(item);
              continue;
            }

            // Offline line patches apply edits onto statement rows OR standalone uploaded receipts
            if (item && item.kind === 'coding_patch' && item.target_statement_id) {
              let target = state.statementLines.find(s => s.id === item.target_statement_id);
              if (!target && item.is_statement_row === false && item.receipt_image) {
                applyQueuedCodingPatchesToLines(state.statementLines, state.cards, [item]);
                target = state.statementLines.find(s => s.id === item.target_statement_id) || null;
              }
              if (target) {
                applyCodingPatchOntoLine(target, item, knownSet, state.cards);
                touched.push(target);
                itemResults.push({ item, targetLine: target, targetId: target.id, wasInsertedLocally: false });
              } else {
                itemResults.push({ item, targetLine: null, targetId: item.target_statement_id, dropIfMissing: true });
              }
              continue;
            }

            const itemOwnerRole = String(item.owner_role || '').toLowerCase();
            const itemOwnerIsAdmin = itemOwnerRole
              ? (itemOwnerRole === 'admin' && currentRole === 'admin')
              : (currentRole === 'admin' && (!item.uploaded_by_employee_id || String(item.uploaded_by_employee_id) === activeEmpId));

            // Run Gemini OCR on offline-queued receipts that were captured without a connection
            const needsOcr =
              Boolean(item.receipt_image) &&
              !item.vendor &&
              (item.amount === null || item.amount === undefined || item.amount === '') &&
              !item.post_date;

            if (needsOcr) {
              if (ocrTimedOutThisPass && !showToast) {
                deferredTransientItems.push(item);
                continue;
              }
              let media = null;
              let deferDueToTransientOcr = false;
              try {
                media = await loadExistingReceiptImageToMedia(item.receipt_image);
                if (media && media.ok) {
                  const ocr = await extractReceiptOcrStrict(media, { maxRetries: showToast ? 1 : 0, timeoutMs: 18000 });
                  if (ocr) {
                    const prevAttempts = Number(item.ocr_attempts) || 0;
                    if (ocr.errorReason && isTransientOcrFailureMessage(ocr.errorReason) && !showToast && prevAttempts < 3) {
                      item.ocr_attempts = prevAttempts + 1;
                      item.last_error = `Waiting for stronger signal to scan receipt (${ocr.errorReason})`;
                      item.last_attempt_at = new Date().toISOString();
                      if (/timed out|timeout|weak signal/i.test(ocr.errorReason)) {
                        ocrTimedOutThisPass = true;
                      }
                      deferDueToTransientOcr = true;
                    } else {
                      const hadCardAutoFill = Boolean(item.cardAutoFilled);
                      const ocrRaw = {
                        vendor: ocr.vendor || null,
                        amount: (ocr.amount !== null && ocr.amount !== undefined) ? ocr.amount : null,
                        post_date: ocr.post_date || null,
                        last_four: ocr.last_four || null,
                        cardAutoFilled: hadCardAutoFill,
                        errorReason: ocr.errorReason || null
                      };
                      if (!ocr.errorReason) {
                        if (ocr.vendor) item.vendor = ocr.vendor;
                        if (ocr.amount !== null && ocr.amount !== undefined) item.amount = ocr.amount;
                        if (ocr.post_date) item.post_date = ocr.post_date;
                        if (ocr.last_four && !item.last_four) {
                          item.last_four = ocr.last_four;
                          const matchedCard = typeof window.findPreferredCardByLast4 === 'function'
                            ? window.findPreferredCardByLast4(ocr.last_four, item.uploaded_by_employee_id || item.employee_id || null)
                            : (state.cards || []).find(c => c.last_four === ocr.last_four);
                          if (matchedCard && !item.card_id) item.card_id = matchedCard.id;
                        }
                      }
                      const userEdits = Array.isArray(item.user_edited_fields) ? item.user_edited_fields : [];
                      const reasons = computeReceiptReviewReasons({
                        ocrRaw,
                        finalFields: {
                          vendor: item.vendor,
                          amount: item.amount,
                          post_date: item.post_date,
                          last_four: item.last_four
                        },
                        manuallyEditedFields: userEdits,
                        errorReason: ocr.errorReason || null,
                        cardAutoFilled: Boolean(!ocr.last_four && item.last_four && hadCardAutoFill),
                        uploaderEmployeeId: itemOwnerIsAdmin ? null : (item.uploaded_by_employee_id || item.employee_id || item.owner_employee_id || null),
                        cardsList: state.cards,
                        knownSet
                      });
                      item.ocr_raw_snapshot = ocrRaw;
                      item.manual_entry_fields = reasons;
                      item.admin_review_status = reasons.length > 0
                        ? (itemOwnerIsAdmin ? 'approved' : 'pending')
                        : 'none';
                      if (!itemOwnerIsAdmin && reasons.includes('card_mismatch')) {
                        item.card_id = null;
                      }
                    }
                  }
                }
              } catch (ocrErr) {
                const prevAttempts = Number(item.ocr_attempts) || 0;
                const errMsg = ocrErr?.message || String(ocrErr || '');
                if (isTransientOcrFailureMessage(errMsg) && !showToast && prevAttempts < 3) {
                  item.ocr_attempts = prevAttempts + 1;
                  item.last_error = `Waiting for stronger signal to scan receipt (${errMsg})`;
                  item.last_attempt_at = new Date().toISOString();
                  ocrTimedOutThisPass = true;
                  deferDueToTransientOcr = true;
                } else {
                  console.warn('[Receipts] Offline queue OCR skipped; saving photo anyway:', ocrErr);
                  item.manual_entry_fields = Array.from(new Set([...(item.manual_entry_fields || []), 'ocr_failed']));
                  item.admin_review_status = itemOwnerIsAdmin ? 'approved' : 'pending';
                }
              } finally {
                if (media && media.sourceCanvas) releaseCanvas(media.sourceCanvas);
              }
              if (deferDueToTransientOcr) {
                deferredTransientItems.push(item);
                continue;
              }
            }

            if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;

            let res = null;
            let wasInsertedLocally = false;
            if (item.target_statement_id) {
              const target = state.statementLines.find(
                s => s.id === item.target_statement_id && s.is_statement_row === true && (!s.receipt_image || s.receipt_image === item.receipt_image)
              );
              if (target) {
                res = applyReceiptOntoStatementLine(target, item);
              } else {
                const legacyStandalone = state.statementLines.find(
                  s => s.id === item.target_statement_id && s.is_statement_row !== true
                );
                if (legacyStandalone) {
                  if (item.receipt_image) legacyStandalone.receipt_image = item.receipt_image;
                  refreshItemStatus(legacyStandalone, knownSet);
                  res = legacyStandalone;
                }
              }
            }
            if (!res && item.local_receipt_id) {
              const existingStandalone = state.statementLines.find(
                s => s.id === item.local_receipt_id && s.is_statement_row !== true
              );
              if (existingStandalone) {
                if (item.receipt_image) existingStandalone.receipt_image = item.receipt_image;
                refreshItemStatus(existingStandalone, knownSet);
                res = existingStandalone;
              }
            }
            if (!res) {
              const countBefore = state.statementLines.length;
              res = integrateUploadedReceipt(item);
              wasInsertedLocally = Boolean(res && state.statementLines.length > countBefore && res.is_statement_row !== true);
            }
            if (res) {
              if (!res.employee_id && (item.employee_id || item.owner_employee_id)) {
                res.employee_id = item.employee_id || item.owner_employee_id;
              }
              if (!res.uploaded_by_employee_id && (item.uploaded_by_employee_id || item.employee_id || item.owner_employee_id)) {
                res.uploaded_by_employee_id = item.uploaded_by_employee_id || item.employee_id || item.owner_employee_id;
              }
              touched.push(res);
            }
            itemResults.push({ item, targetLine: res || null, targetId: res?.id || null, wasInsertedLocally });
          }

          const syncResult = (touched.length > 0 || deleteIdsToFlush.length > 0)
            ? await persistBatchStatementLines(touched, deleteIdsToFlush, null, { skipRequeueDeletes: true })
            : { ok: true, failedIds: [], errors: {}, deleteFailed: false };
          if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;

          const failedSet = new Set(syncResult?.failedIds || []);
          const batchFailedOverall = !syncResult || (syncResult.ok === false && !syncResult.deleteFailed);
          const remaining = [...deferredTransientItems];
          if (syncResult?.deleteFailed && deleteQueueItems.length > 0) {
            deleteQueueItems.forEach(dq => {
              dq.last_error = syncResult?.firstError || 'Delete sync failed — will retry online.';
              dq.last_attempt_at = new Date().toISOString();
              remaining.push(dq);
            });
          }
          const unsyncedStandaloneIdsToRemove = new Set();

          for (const { item, targetLine, targetId, dropIfMissing, wasInsertedLocally } of itemResults) {
            if (dropIfMissing) continue;
            const itemFailed = !targetId || failedSet.has(targetId) || (batchFailedOverall && failedSet.size === 0);
            if (itemFailed) {
              const errMsg = (targetId && syncResult?.errors?.[targetId]) || syncResult?.firstError || 'Cloud sync failed — tap Retry when connected.';
              item.last_error = errMsg;
              item.last_attempt_at = new Date().toISOString();
              item.permanent_error = /permission denied|unauthorized device|invalid or expired session/i.test(errMsg);
              if (item.kind === 'coding_patch') {
                remaining.push(item);
                continue;
              }
              if (targetLine && targetLine.receipt_image && !/^data:/i.test(targetLine.receipt_image)) {
                item.receipt_image = targetLine.receipt_image;
              }
              if (targetLine && targetLine.id) {
                if (targetLine.is_statement_row === true) {
                  if (!item.target_statement_id) item.target_statement_id = targetLine.id;
                } else {
                  delete item.target_statement_id;
                  item.local_receipt_id = targetLine.id;
                  if (wasInsertedLocally) unsyncedStandaloneIdsToRemove.add(targetLine.id);
                }
              }
              remaining.push(item);
            }
          }

          if (unsyncedStandaloneIdsToRemove.size > 0) {
            state.statementLines = state.statementLines.filter(s => !unsyncedStandaloneIdsToRemove.has(s.id));
          }

          const pendingSet = new Set(pending);
          const processedIds = new Set(pending.map(p => p?.id).filter(Boolean));
          const skippedSet = new Set(skippedPermanent);
          const otherSet = new Set(otherUsersItems);
          const newlyAddedDuringSync = state.offlineQueue.filter(
            q => !pendingSet.has(q) && !skippedSet.has(q) && !otherSet.has(q) && !(q && q.id && processedIds.has(q.id))
          );
          state.offlineQueue = [...newlyAddedDuringSync, ...remaining, ...skippedPermanent, ...otherUsersItems];

          if (typeof persistStateToIndexedDb === 'function') {
            await persistStateToIndexedDb();
          } else {
            try {
              const db = await openDatabase();
              db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(state, 'main');
            } catch (e) {}
          }

          const syncedCount = pending.length - remaining.length;
          if (showToast) {
            if (remaining.length > 0) {
              const firstErr = remaining.find(r => r.last_error)?.last_error || '';
              showSimpleToast(
                `Synced ${syncedCount}; ${remaining.length} still waiting to upload${firstErr ? ` (${firstErr})` : ''}`,
                true
              );
            } else if (syncedCount > 0) {
              showSimpleToast(`Uploaded ${syncedCount} Queued Receipt / Coding Item(s)`, false);
            }
          }
        } finally {
          bulkOperationInFlight = prevBulkInFlight;
          receiptsFlushInFlight = false;
          if (typeof renderAll === 'function') renderAll();
        }
      });
    };
    window.isReceiptsOfflineFlushActive = () => Boolean(receiptsFlushInFlight);

    // =========================================================================
    // 2. BROADCAST + TAB-FOCUS SYNC, STORAGE ORPHAN CLEANUP & PARALLEL PERSIST
    // =========================================================================
    function teardownReceiptsBroadcastChannel(ch, opts = {}) {
      if (!ch) return;
      if (receiptsBroadcastChannel === ch) {
        receiptsBroadcastChannel = null;
      }
      if (ch._actCleaningUp) return;
      ch._actCleaningUp = true;
      const runRemove = () => {
        try {
          if (supabaseClient && typeof supabaseClient.removeChannel === 'function') {
            Promise.resolve(supabaseClient.removeChannel(ch)).catch(() => {});
          }
        } catch (_) {}
      };
      if (opts && opts.defer) {
        setTimeout(runRemove, 0);
      } else {
        runRemove();
      }
    }

    function initReceiptsRealtime() {
      if (!supabaseClient || !isOnline || receiptsBroadcastChannel) return;
      const activeToken = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!activeToken) return;
      try {
        const ch = supabaseClient
          .channel('act-receipts-broadcast', { config: { broadcast: { self: false } } })
          .on('broadcast', { event: 'receipts_updated' }, () => {
            scheduleReceiptsLivePull(450);
          });
        receiptsBroadcastChannel = ch;
        ch.subscribe((status) => {
          if (status === 'CLOSED') {
            // CLOSED fires synchronously inside removeChannel() -> leave(); never re-enter removeChannel()
            ch._actCleaningUp = true;
            if (receiptsBroadcastChannel === ch) {
              receiptsBroadcastChannel = null;
            }
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            teardownReceiptsBroadcastChannel(ch, { defer: true });
          }
        });
      } catch (e) {
        receiptsBroadcastChannel = null;
      }
    }

    window.addEventListener('act:logout', () => {
      try { clearTimeout(receiptsLivePullTimer); } catch (_) {}
      receiptsLivePullTimer = null;
      const ch = receiptsBroadcastChannel;
      receiptsBroadcastChannel = null;
      if (ch) teardownReceiptsBroadcastChannel(ch, { defer: false });
    });

    function broadcastReceiptsChange() {
      lastLocalReceiptWriteAt = Date.now();
      if (!receiptsBroadcastChannel || !isOnline) return;
      try {
        receiptsBroadcastChannel.send({
          type: 'broadcast',
          event: 'receipts_updated',
          payload: { ts: lastLocalReceiptWriteAt }
        });
      } catch (e) {}
    }
    window.broadcastReceiptsChange = broadcastReceiptsChange;

    window.bumpActiveReceiptWriteCount = function bumpActiveReceiptWriteCount(delta = 0) {
      activeReceiptWriteCount = Math.max(0, activeReceiptWriteCount + (Number(delta) || 0));
      lastLocalReceiptWriteAt = Date.now();
    };

    function scheduleReceiptsLivePull(delayMs = 500) {
      if (isReceiptUploadOrInspectionActive()) return;
      if (Date.now() - lastLocalReceiptWriteAt < 1400) return;
      clearTimeout(receiptsLivePullTimer);
      receiptsLivePullTimer = setTimeout(pullStatementLinesRealtime, delayMs);
    }

    async function pullStatementLinesRealtime() {
      if (!supabaseClient || !isOnline || receiptsLivePullInFlight || isReceiptUploadOrInspectionActive()) return;
      const activeToken = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!activeToken) return;
      if (typeof pendingSingleLineSaveTimer !== 'undefined' && pendingSingleLineSaveTimer) return;
      if (typeof pendingSingleLineItems !== 'undefined' && pendingSingleLineItems && pendingSingleLineItems.size > 0) return;
      if (typeof pendingSingleLineItem !== 'undefined' && pendingSingleLineItem) return;

      const reqEpoch = Number(window._actAuthEpoch) || 0;
      const pullStartedAt = Date.now();
      receiptsLivePullInFlight = true;
      try {
        const activeFilter = typeof window.buildActiveStatementLinesFilter === 'function'
          ? window.buildActiveStatementLinesFilter()
          : null;
        const { data, error } = typeof window.fetchAllSupabaseRows === 'function'
          ? await window.fetchAllSupabaseRows('statement_lines', {
              filter: activeFilter,
              orders: [{ column: 'post_date', ascending: false, nullsFirst: false }]
            })
          : await supabaseClient
              .from('statement_lines')
              .select('*')
              .order('post_date', { ascending: false });

        const liveToken = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
        if ((Number(window._actAuthEpoch) || 0) !== reqEpoch || liveToken !== activeToken) return;
        // Abort overwriting state if an upload or write started while this pull was in flight
        if (isReceiptUploadOrInspectionActive() || lastLocalReceiptWriteAt >= pullStartedAt) return;
        if (error || !Array.isArray(data)) return;

        const knownSet = getKnownCardSet(state.cards);
        const nextLines = data.map(row => hydrateLinkedStatementFields({
          ...row,
          statement_month: normalizeStatementMonth(row.statement_month),
          equipment_number: normalizeEquipmentNumber(row.equipment_number),
          amount: row.amount !== null && row.amount !== undefined ? Number(row.amount) : null,
          ocr_amount: row.ocr_amount !== null && row.ocr_amount !== undefined ? Number(row.ocr_amount) : null,
          admin_review_status: row.admin_review_status || 'none',
          manual_entry_fields: Array.isArray(row.manual_entry_fields) ? row.manual_entry_fields : [],
          ocr_raw_snapshot: (row.ocr_raw_snapshot && typeof row.ocr_raw_snapshot === 'object' && !Array.isArray(row.ocr_raw_snapshot)) ? row.ocr_raw_snapshot : null,
          rejected_receipt_history: Array.isArray(row.rejected_receipt_history) ? row.rejected_receipt_history : [],
          employee_id: row.employee_id || row.uploaded_by_employee_id || null
        }, state.cards, knownSet));

        scrubBogusStatementCardNumbers(nextLines, state.cards);
        if (Array.isArray(state.offlineQueue) && state.offlineQueue.length > 0) {
          applyQueuedCodingPatchesToLines(nextLines, state.cards, state.offlineQueue);
        }
        state.statementLines = nextLines;

        if (typeof persistStateToIndexedDb === 'function') {
          await persistStateToIndexedDb();
        } else {
          try {
            const db = await openDatabase();
            db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(state, 'main');
          } catch (e) {}
        }

        if ((Number(window._actAuthEpoch) || 0) !== reqEpoch) return;

        const activeTag = document.activeElement?.tagName;
        const isTyping = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
        const hasStaged = typeof stagedReceiptsList !== 'undefined' && stagedReceiptsList.length > 0;
        if (typeof window.renderReceiptsAdminView === 'function') {
          window.renderReceiptsAdminView();
        }
        if (!isTyping && !hasStaged && typeof renderCrewView === 'function') {
          renderCrewView();
        }
        if (!isTyping && !hasStaged && typeof window.ACTMissingReceiptAlert?.checkOnOpen === 'function') {
          window.ACTMissingReceiptAlert.checkOnOpen('live_sync');
        }
      } catch (err) {
        console.warn('[Receipts] Live pull skipped:', err?.message || err);
      } finally {
        receiptsLivePullInFlight = false;
      }
    }

    function handleAppFocusSync() {
      if (!isOnline || !supabaseClient || isReceiptUploadOrInspectionActive()) return;
      if (document.visibilityState === 'hidden') return;
      const activeToken = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!activeToken) return;
      const now = Date.now();
      if (now - lastFocusSyncAt < 8000) return;
      lastFocusSyncAt = now;
      initReceiptsRealtime();
      const hasRetryableQueued = Array.isArray(state.offlineQueue) && state.offlineQueue.some(q => q && !q.permanent_error);
      if (hasRetryableQueued && typeof window.flushOfflineReceiptsQueue === 'function') {
        window.flushOfflineReceiptsQueue(false, { includeErrored: false })
          .then(() => scheduleReceiptsLivePull(350))
          .catch(() => scheduleReceiptsLivePull(350));
      } else {
        scheduleReceiptsLivePull(250);
      }
    }

    window.addEventListener('online', () => {
      initReceiptsRealtime();
      if (Array.isArray(state.offlineQueue) && state.offlineQueue.length > 0 && typeof window.flushOfflineReceiptsQueue === 'function') {
        window.flushOfflineReceiptsQueue(true, { includeErrored: false }).then(() => scheduleReceiptsLivePull(400)).catch(() => {});
      } else {
        scheduleReceiptsLivePull(400);
      }
    });
    document.addEventListener('visibilitychange', handleAppFocusSync);
    window.addEventListener('focus', handleAppFocusSync);

    function extractReceiptStoragePath(imageUrl) {
      if (!imageUrl || typeof imageUrl !== 'string') return null;
      const m = imageUrl.match(/\/storage\/v1\/object\/(?:public|sign|authenticated)\/receipts\/(.+?)(?:\?|$)/i);
      return m ? decodeURIComponent(m[1]) : null;
    }

    // Removes an orphaned receipt file from Supabase Storage if no remaining row references it
    async function deleteReceiptStorageFile(imageUrl) {
      if (!supabaseClient || !isOnline || !imageUrl) return;
      const storagePath = extractReceiptStoragePath(imageUrl);
      if (!storagePath) return;
      const stillReferenced = (state.statementLines || []).some(s => s.receipt_image === imageUrl);
      if (stillReferenced) return;
      try {
        await supabaseClient.storage.from('receipts').remove([storagePath]);
      } catch (err) {
        console.warn('[Receipts] Storage orphan cleanup skipped:', err?.message || err);
      }
    }

    // Moves a rejected receipt image into the Admin-only rejected/<YYYY-MM>/ folder inside the receipts bucket
    // so receipts-cleanup automatically prunes it at the exact 24-month retention mark.
    async function archiveRejectedReceiptImage(imageUrl, line = null) {
      if (!imageUrl) return { ok: true, archivedPath: null };
      const storagePath = extractReceiptStoragePath(imageUrl);
      if (!storagePath) return { ok: false, archivedPath: imageUrl };
      if (storagePath.startsWith('rejected/')) return { ok: true, archivedPath: storagePath };
      if (!supabaseClient || !isOnline) return { ok: false, archivedPath: storagePath };

      const monthFolder = (
        (typeof normalizeStatementMonth === 'function' && normalizeStatementMonth(line?.statement_month)) ||
        (typeof normalizeOcrDate === 'function' && (normalizeOcrDate(line?.post_date || line?.ocr_post_date) || '').slice(0, 7)) ||
        new Date().toISOString().slice(0, 7)
      ).replace(/[^0-9-]/g, '') || 'unassigned';
      const safeLineId = String(line?.id || 'line').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'line';
      const baseName = storagePath.split('/').pop().replace(/[^a-zA-Z0-9._-]/g, '_') || 'receipt.jpg';
      const targetPath = `rejected/${monthFolder}/${safeLineId}_${Date.now()}_${baseName}`;

      try {
        const { error } = await supabaseClient.storage.from('receipts').move(storagePath, targetPath);
        if (error) {
          console.warn('[Receipts] Could not move rejected receipt to rejected/ folder:', error.message || error);
          return { ok: false, archivedPath: storagePath };
        }
        return { ok: true, archivedPath: targetPath };
      } catch (err) {
        console.warn('[Receipts] Rejected receipt archive error:', err?.message || err);
        return { ok: false, archivedPath: storagePath };
      }
    }
    window.archiveRejectedReceiptImage = archiveRejectedReceiptImage;

    async function saveAndBroadcastStatementLine(item) {
      lastLocalReceiptWriteAt = Date.now();
      await saveSingleStatementLine(item);
    }

    async function runWorkerPool(items, concurrency, workerFn) {
      const results = new Array(items.length);
      let cursor = 0;
      const workerCount = Math.min(Math.max(1, concurrency), items.length);

      async function worker() {
        while (cursor < items.length) {
          const idx = cursor++;
          results[idx] = await workerFn(items[idx], idx);
        }
      }

      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      return results;
    }

    async function persistBatchStatementLines(touchedItems = [], deletedIds = [], onStatus = null, opts = {}) {
      activeReceiptWriteCount++;
      lastLocalReceiptWriteAt = Date.now();
      const failedIds = new Set();
      const itemErrors = {};
      let firstError = '';
      let deleteFailed = false;
      const failedDeleteIds = [];
      let succeededUpserts = 0;

      const recordItemError = (id, msg) => {
        const cleanMsg = String(msg || 'Cloud sync failed').trim();
        if (id) {
          failedIds.add(id);
          if (!itemErrors[id]) itemErrors[id] = cleanMsg;
        }
        if (!firstError && cleanMsg) firstError = cleanMsg;
      };

      try {
        // Deduplicate all explicitly passed items directly (never drop them due to a concurrent pull race)
        const deletedSet = new Set((deletedIds || []).filter(Boolean));
        const uniqueMap = new Map();
        (touchedItems || []).forEach(item => {
          if (item && item.id && !deletedSet.has(item.id)) uniqueMap.set(item.id, item);
        });
        const uniqueTouched = Array.from(uniqueMap.values());
        const cleanDeleted = Array.from(deletedSet);

        // 1. Upload any new base64 receipt JPEGs to Supabase Storage (bounded concurrency, per-item fault isolation)
        if (supabaseClient && isOnline) {
          const toUpload = uniqueTouched.filter(
            item => item.receipt_image && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(item.receipt_image)
          );
          if (toUpload.length > 0) {
            let uploaded = 0;
            const uploadConcurrency = isLowMemMobileDevice() ? 2 : 4;
            if (onStatus) onStatus(`Uploading receipt photo${toUpload.length > 1 ? 's' : ''} (0/${toUpload.length})...`);
            await runWorkerPool(toUpload, uploadConcurrency, async item => {
              try {
                if (typeof window.actUploadReceiptImageDetailed === 'function') {
                  const uploadRes = await window.actUploadReceiptImageDetailed(item.id, item.receipt_image);
                  if (uploadRes && uploadRes.ok && uploadRes.url && !/^data:image\//i.test(uploadRes.url)) {
                    item.receipt_image = uploadRes.url;
                  } else {
                    recordItemError(item.id, uploadRes?.error || 'Photo upload to cloud storage failed.');
                  }
                } else {
                  const nextUrl = await ensureReceiptUploadedToStorage(item.id, item.receipt_image);
                  if (nextUrl && !/^data:image\//i.test(nextUrl)) {
                    item.receipt_image = nextUrl;
                  } else {
                    // Never allow raw base64 data URLs to be upserted into Postgres statement_lines
                    recordItemError(item.id, window._actLastReceiptUploadError || 'Photo upload to cloud storage failed.');
                  }
                }
              } catch (uploadErr) {
                recordItemError(item.id, uploadErr?.message || 'Network error uploading receipt photo.');
                console.warn('[Receipts] Storage upload failed for item:', item.id, uploadErr);
              }
              uploaded++;
              lastLocalReceiptWriteAt = Date.now();
              if (onStatus) onStatus(`Uploading receipt photos ${uploaded}/${toUpload.length}...`);
            });
          }
        }

        // 2. Write local IndexedDB snapshot once (awaited so uploaded Storage URLs survive crash/close)
        if (typeof persistStateToIndexedDb === 'function') {
          await persistStateToIndexedDb();
        } else {
          try {
            const db = await openDatabase();
            db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(state, 'main');
          } catch (e) {}
        }

        if (!supabaseClient || !isOnline) {
          uniqueTouched.forEach(item => { if (item?.id) recordItemError(item.id, 'Device is offline.'); });
          return { ok: false, failedIds: Array.from(failedIds), errors: itemErrors, firstError: firstError || 'Device is offline.', deleteFailed: cleanDeleted.length > 0 };
        }

        const sessionToken = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
        if (!sessionToken) {
          console.warn('Skipping statement_lines cloud sync: no active session token.');
          uniqueTouched.forEach(item => { if (item?.id) recordItemError(item.id, 'Session expired — please sign in again.'); });
          return { ok: false, failedIds: Array.from(failedIds), errors: itemErrors, firstError: firstError || 'Session expired — please sign in again.', deleteFailed: cleanDeleted.length > 0 };
        }

        // 3. Upsert touched statement_lines FIRST (skipping any row whose photo is still raw base64)
        const safeToUpsert = uniqueTouched.filter(item => {
          if (!item || failedIds.has(item.id)) return false;
          if (item.receipt_image && /^data:image\//i.test(item.receipt_image)) {
            recordItemError(item.id, 'Photo did not finish uploading to cloud storage.');
            return false;
          }
          return true;
        });
        if (safeToUpsert.length > 0) {
          if (onStatus) onStatus(`Confirming ${safeToUpsert.length} record(s) in cloud...`);
          const mapped = safeToUpsert.map(item => ({
            ...mapStatementLineForSupabase(item),
            statement_month: normalizeStatementMonth(item.statement_month),
            equipment_number: normalizeEquipmentNumber(item.equipment_number)
          }));
          for (let i = 0; i < mapped.length; i += 50) {
            const slice = mapped.slice(i, i + 50);
            try {
              const { data: upRes, error: upErr } = await supabaseClient.rpc('act_upsert_statement_lines', {
                p_session_token: sessionToken,
                p_rows: slice
              });
              if (upErr || !upRes || upRes.ok !== true) {
                const errMsg = upErr?.message || upRes?.error || 'Server rejected receipt save.';
                console.warn('Batch statement_lines upsert warning:', errMsg);
                try {
                  window.ACTErrorLogger?.log?.('receipts', 'batch_upsert_failed', errMsg, {
                    rowCount: slice.length,
                    sampleIds: slice.slice(0, 5).map(r => r?.id)
                  });
                } catch (_) {}
                slice.forEach(row => { if (row?.id) recordItemError(row.id, errMsg); });
              } else {
                succeededUpserts += slice.length;
              }
            } catch (err) {
              const errMsg = err?.message || 'Network error saving receipt record.';
              console.warn('Batch statement_lines upsert warning:', err);
              try {
                window.ACTErrorLogger?.log?.('receipts', 'batch_upsert_exception', errMsg, {
                  rowCount: slice.length,
                  sampleIds: slice.slice(0, 5).map(r => r?.id)
                });
              } catch (_) {}
              slice.forEach(row => { if (row?.id) recordItemError(row.id, errMsg); });
            }
          }
        }

        // 4. Delete merged/removed rows ONLY if all upserts succeeded
        if (cleanDeleted.length > 0 && failedIds.size === 0) {
          if (onStatus) onStatus(`Finalizing ${cleanDeleted.length} removed record(s)...`);
          for (let i = 0; i < cleanDeleted.length; i += 50) {
            const slice = cleanDeleted.slice(i, i + 50);
            try {
              const { data: delRes, error: delErr } = await supabaseClient.rpc('act_delete_statement_lines', {
                p_session_token: sessionToken,
                p_ids: slice
              });
              if (delErr || (delRes && delRes.ok === false)) {
                deleteFailed = true;
                failedDeleteIds.push(...slice);
                const errMsg = delErr?.message || delRes?.error || 'Delete rejected.';
                if (!firstError) firstError = errMsg;
                console.warn('Batch statement_lines delete warning:', errMsg);
              }
            } catch (e) {
              deleteFailed = true;
              failedDeleteIds.push(...slice);
              if (!firstError) firstError = e?.message || 'Delete network error.';
              console.warn('Batch statement_lines delete warning:', e);
            }
          }
          if (failedDeleteIds.length > 0 && !opts.skipRequeueDeletes && currentRole === 'admin') {
            if (!Array.isArray(state.offlineQueue)) state.offlineQueue = [];
            state.offlineQueue.push({
              id: `del_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              kind: 'delete_lines',
              delete_ids: Array.from(new Set(failedDeleteIds)),
              owner_employee_id: activeCrewEmployeeId || null,
              owner_role: currentRole,
              last_error: firstError || 'Delete sync failed — queued for retry.',
              queued_at: new Date().toISOString()
            });
            if (typeof persistStateToIndexedDb === 'function') {
              await persistStateToIndexedDb();
            }
          }
        } else if (cleanDeleted.length > 0 && failedIds.size > 0) {
          console.warn('[Receipts] Aborting delete step because upsert failed for', failedIds.size, 'row(s)');
        }

        if (succeededUpserts > 0 || (cleanDeleted.length > 0 && !deleteFailed)) {
          broadcastReceiptsChange();
        }
        return {
          ok: failedIds.size === 0 && !deleteFailed,
          failedIds: Array.from(failedIds),
          errors: itemErrors,
          firstError,
          deleteFailed
        };
      } finally {
        activeReceiptWriteCount = Math.max(0, activeReceiptWriteCount - 1);
        lastLocalReceiptWriteAt = Date.now();
      }
    }

    // =========================================================================
    // 3. IMAGE PROCESSING, LAZY-LOADED HEIC DECODER & VERTICAL PDF STITCHING
    // =========================================================================
    function scaleCanvasMax(sourceEl, maxDim) {
      let w = sourceEl.width || sourceEl.naturalWidth || 1000;
      let h = sourceEl.height || sourceEl.naturalHeight || 1000;
      if (w > maxDim || h > maxDim) {
        if (w > h) { h = Math.max(1, Math.round((h * maxDim) / w)); w = maxDim; }
        else { w = Math.max(1, Math.round((w * maxDim) / h)); h = maxDim; }
      }
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w));
      c.height = Math.max(1, Math.round(h));
      const ctx = c.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context unavailable (low device memory)');
      ctx.drawImage(sourceEl, 0, 0, c.width, c.height);
      return c;
    }

    function scaleCanvasBounds(sourceEl, maxWidth, maxHeight) {
      const sw = sourceEl.width || sourceEl.naturalWidth || 1000;
      const sh = sourceEl.height || sourceEl.naturalHeight || 1000;
      const ratio = Math.min(maxWidth / sw, maxHeight / sh, 1);
      const w = Math.max(1, Math.round(sw * ratio));
      const h = Math.max(1, Math.round(sh * ratio));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context unavailable (low device memory)');
      ctx.drawImage(sourceEl, 0, 0, w, h);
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

      const sx = Math.max(0, Math.min(sw - 1, Math.floor((xmin / 1000) * sw)));
      const sy = Math.max(0, Math.min(sh - 1, Math.floor((ymin / 1000) * sh)));
      const cw = Math.max(1, Math.min(sw - sx, Math.max(60, Math.floor(((xmax - xmin) / 1000) * sw))));
      const ch = Math.max(1, Math.min(sh - sy, Math.max(60, Math.floor(((ymax - ymin) / 1000) * sh))));

      const c = document.createElement('canvas');
      c.width = cw;
      c.height = ch;
      const ctx = c.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context unavailable (low device memory)');
      ctx.drawImage(sourceEl, sx, sy, cw, ch, 0, 0, cw, ch);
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

    function isLowMemMobileDevice() {
      try {
        const ua = navigator.userAgent || '';
        const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
        const isIPadOS = navigator.platform === 'MacIntel' && Number(navigator.maxTouchPoints || 0) > 1;
        const lowRam = typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 6;
        return isMobile || isIPadOS || lowRam;
      } catch (e) {
        return false;
      }
    }

    async function peekImagePixelDimensions(blob) {
      try {
        if (!blob || typeof blob.slice !== 'function') return null;
        const head = new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
        // PNG IHDR: bytes 16..23 hold big-endian width & height
        if (
          head.length >= 24 &&
          head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47
        ) {
          const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
          const w = dv.getUint32(16, false);
          const h = dv.getUint32(20, false);
          if (w > 0 && h > 0) return { width: w, height: h };
        }
        // JPEG SOF0..SOF15 markers (excluding DHT 0xC4, JPG 0xC8, DAC 0xCC)
        if (head.length >= 4 && head[0] === 0xFF && head[1] === 0xD8) {
          let offset = 2;
          while (offset + 9 < head.length) {
            if (head[offset] !== 0xFF) {
              offset++;
              continue;
            }
            let marker = head[offset + 1];
            while (marker === 0xFF && offset + 2 < head.length) {
              offset++;
              marker = head[offset + 1];
            }
            if (marker === 0xD9 || marker === 0xDA) break;
            if (marker === 0x00 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) {
              offset += 2;
              continue;
            }
            if (offset + 4 >= head.length) break;
            const segLen = (head[offset + 2] << 8) | head[offset + 3];
            if (segLen < 2) break;
            const isSof =
              marker >= 0xC0 &&
              marker <= 0xCF &&
              marker !== 0xC4 &&
              marker !== 0xC8 &&
              marker !== 0xCC;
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

    async function decodeBlobToCanvas(blob, maxDim = 2400) {
      if (typeof createImageBitmap === 'function') {
        const lowMem = isLowMemMobileDevice();
        const dims = await peekImagePixelDimensions(blob);
        const pixelArea = dims ? (dims.width * dims.height) : 0;
        const maxSide = dims ? Math.max(dims.width, dims.height) : 0;
        const isHighMegapixel = dims
          ? (pixelArea > (lowMem ? 3200000 : 6000000) || maxSide > maxDim)
          : false;
        const isLargePhoto =
          isHighMegapixel ||
          (blob?.size || 0) > (lowMem ? 900 * 1024 : 2 * 1024 * 1024);
        const attemptDecodeBitmap = async (opts) => {
          const bmp = opts ? await createImageBitmap(blob, opts) : await createImageBitmap(blob);
          try {
            if (!bmp || !bmp.width || !bmp.height) {
              throw new Error('Bitmap decoded with zero dimensions');
            }
            return scaleCanvasMax(bmp, maxDim);
          } finally {
            try { bmp.close(); } catch (e) {}
          }
        };

        try {
          if (isLargePhoto) {
            // Pass only resizeWidth (omit resizeHeight) so Android Chrome preserves
            // EXIF aspect ratio/orientation without stretching while slashing RAM usage.
            const targetResizeW = dims && dims.height > dims.width
              ? Math.max(1, Math.round((dims.width / dims.height) * Math.min(maxDim, lowMem ? 1600 : maxDim)))
              : Math.min(maxDim, lowMem ? 1600 : maxDim);
            return await attemptDecodeBitmap({
              resizeWidth: Math.min(maxDim, Math.max(400, targetResizeW)),
              resizeQuality: 'high'
            });
          }
          return await attemptDecodeBitmap(null);
        } catch (bmpErr) {
          if (isLargePhoto) {
            try {
              return await attemptDecodeBitmap(null);
            } catch (bmpFallbackErr) {}
          }
        }
      }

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

    window.actConvertHeicToJpegBlob = async function actConvertHeicToJpegBlob(file, quality = 0.90) {
      try {
        const nativeCanvas = await decodeBlobToCanvas(file, 2400);
        let nativeBlob = null;
        try {
          nativeBlob = await new Promise(res => nativeCanvas.toBlob(res, 'image/jpeg', quality));
        } finally {
          releaseCanvas(nativeCanvas);
        }
        if (nativeBlob && nativeBlob.size > 0) return nativeBlob;
      } catch (e) {}

      return withHeicDecodeLock(async () => {
        try {
          await ensureHeicDecoderScript('HeicTo', './vendor/heic-to.js');
        } catch (loadErr) {
          console.warn('[HEIC] Lazy-load heic-to.js skipped:', loadErr?.message || loadErr);
        }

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

        try {
          await ensureHeicDecoderScript('heic2any', './vendor/heic2any.min.js');
        } catch (loadErr) {
          console.warn('[HEIC] Lazy-load heic2any.min.js skipped:', loadErr?.message || loadErr);
        }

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
      });
    };

    async function renderPdfToStitchedMedia(file) {
      if (!window.pdfjsLib) {
        throw new Error('PDF engine (pdf.js) failed to load. Refresh the page and try again.');
      }
      if (!window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';
      }

      const rawBytes = new Uint8Array(await file.arrayBuffer());
      let pdf = null;
      const renderedPages = [];
      let stitched = null;

      try {
        try {
          pdf = await window.pdfjsLib.getDocument({ data: rawBytes.slice(), isEvalSupported: false }).promise;
        } catch (workerErr) {
          console.warn('[PDF] Worker load failed, retrying inline without worker:', workerErr);
          pdf = await window.pdfjsLib.getDocument({ data: rawBytes.slice(), disableWorker: true, isEvalSupported: false }).promise;
        }

        const lowMem = isLowMemMobileDevice();
        const totalPages = Math.max(1, pdf.numPages || 1);
        const pageNums = [];
        if (totalPages <= 6) {
          for (let p = 1; p <= totalPages; p++) pageNums.push(p);
        } else {
          pageNums.push(1, 2, 3, 4, 5, totalPages);
        }

        const targetWidth = lowMem
          ? (pageNums.length === 1 ? 1400 : (pageNums.length <= 3 ? 1150 : 950))
          : (pageNums.length === 1 ? 1800 : (pageNums.length <= 3 ? 1400 : 1150));
        const separatorH = 26;
        let maxW = 0;
        let totalH = 0;

        for (const pNum of pageNums) {
          const page = await pdf.getPage(pNum);
          try {
            const baseVp = page.getViewport({ scale: 1 });
            const scale = Math.min(2.2, Math.max(0.85, targetWidth / (baseVp.width || 612)));
            const vp = page.getViewport({ scale });
            const pc = document.createElement('canvas');
            pc.width = Math.max(1, Math.round(vp.width));
            pc.height = Math.max(1, Math.round(vp.height));
            const pCtx = pc.getContext('2d');
            if (!pCtx) {
              releaseCanvas(pc);
              throw new Error('Canvas 2D context unavailable while rendering PDF page');
            }
            pCtx.fillStyle = '#ffffff';
            pCtx.fillRect(0, 0, pc.width, pc.height);
            await page.render({ canvasContext: pCtx, viewport: vp }).promise;

            renderedPages.push({ pageNum: pNum, canvas: pc });
            if (pc.width > maxW) maxW = pc.width;
            totalH += pc.height;
          } finally {
            try { if (typeof page.cleanup === 'function') page.cleanup(); } catch (_) {}
          }
        }

        if (renderedPages.length > 1) {
          totalH += separatorH * (renderedPages.length - 1);
        }

        const safeMaxHeight = lowMem ? 4200 : 5600;
        // Enforce iOS Safari 16.7 MP hard canvas area ceiling (use 12 MP mobile / 16 MP desktop)
        const maxAreaPixels = lowMem ? 12000000 : 16000000;
        const heightScale = totalH > safeMaxHeight ? (safeMaxHeight / totalH) : 1;
        const areaScale = (maxW * totalH) > maxAreaPixels ? Math.sqrt(maxAreaPixels / (maxW * totalH)) : 1;
        const downscale = Math.min(heightScale, areaScale);
        stitched = document.createElement('canvas');
        stitched.width = Math.max(1, Math.round(maxW * downscale));
        stitched.height = Math.max(1, Math.round(totalH * downscale));

        const ctx = stitched.getContext('2d');
        if (!ctx) throw new Error('Canvas 2D context unavailable while stitching PDF');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, stitched.width, stitched.height);

        let cursorY = 0;
        renderedPages.forEach((entry, idx) => {
          if (idx > 0) {
            const sepPx = Math.round(separatorH * downscale);
            ctx.fillStyle = '#e2e8f0';
            ctx.fillRect(0, cursorY, stitched.width, sepPx);
            ctx.fillStyle = '#334155';
            ctx.font = `bold ${Math.max(11, Math.round(13 * downscale))}px sans-serif`;
            ctx.textBaseline = 'middle';
            const skippedNote = (entry.pageNum > renderedPages[idx - 1].pageNum + 1) ? ' (Final Page)' : '';
            ctx.fillText(`--- Page ${entry.pageNum} of ${totalPages}${skippedNote} ---`, 14, cursorY + sepPx / 2);
            cursorY += sepPx;
          }
          const drawW = Math.round(entry.canvas.width * downscale);
          const drawH = Math.round(entry.canvas.height * downscale);
          const offsetX = Math.floor((stitched.width - drawW) / 2);
          ctx.drawImage(entry.canvas, offsetX, cursorY, drawW, drawH);
          cursorY += drawH;
          releaseCanvas(entry.canvas);
          entry.canvas = null;
        });

        const isMulti = renderedPages.length > 1;
        const displayCanvas = scaleCanvasBounds(stitched, lowMem ? 1450 : 1800, safeMaxHeight);
        let displayDataUrl = '';
        try {
          displayDataUrl = displayCanvas.toDataURL('image/jpeg', isMulti ? 0.84 : 0.88);
        } finally {
          releaseCanvas(displayCanvas);
        }
        if (!displayDataUrl || displayDataUrl === 'data:,') {
          throw new Error('Device ran out of canvas memory encoding PDF preview.');
        }

        const ocrCanvas = scaleCanvasBounds(stitched, lowMem ? 1280 : 1450, lowMem ? 3800 : 4800);
        let ocrDataUrl = '';
        try {
          ocrDataUrl = ocrCanvas.toDataURL('image/jpeg', 0.80);
        } finally {
          releaseCanvas(ocrCanvas);
        }
        if (!ocrDataUrl || ocrDataUrl === 'data:,') {
          throw new Error('Device ran out of canvas memory encoding PDF for OCR.');
        }

        // Release full-size stitched canvas immediately (saves 48–64 MB RAM; PDFs are never cropped by receipt splitter)
        releaseCanvas(stitched);
        stitched = null;
        return {
          ok: true,
          isMultiPagePdf: isMulti,
          pageCount: totalPages,
          sourceCanvas: null,
          displayDataUrl,
          ocrBase64: ocrDataUrl.split(',')[1],
          mimeType: 'image/jpeg'
        };
      } finally {
        renderedPages.forEach(entry => {
          if (entry && entry.canvas) {
            releaseCanvas(entry.canvas);
            entry.canvas = null;
          }
        });
        if (stitched) releaseCanvas(stitched);
        if (pdf && typeof pdf.destroy === 'function') {
          try { await pdf.destroy(); } catch (_) {}
        }
      }
    }

    async function processFileToDataUrl(file) {
      const lowerName = (file.name || '').toLowerCase();
      const magic = await inspectImageMagicBytes(file);

      if (file.type === 'application/pdf' || lowerName.endsWith('.pdf') || magic === 'pdf') {
        try {
          return await renderPdfToStitchedMedia(file);
        } catch (e) {
          return { ok: false, error: `Could not render PDF "${file.name}": ${e.message || e}` };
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

      const lowMem = isLowMemMobileDevice();
      const masterMaxDim = lowMem ? 1600 : 2200;
      const displayJpegQuality = lowMem ? 0.82 : 0.86;

      let masterCanvas = null;
      try {
        masterCanvas = await decodeBlobToCanvas(workingBlob, masterMaxDim);
      } catch (firstErr) {
        if (!triedHeicConvert) {
          try {
            const converted = await window.actConvertHeicToJpegBlob(file, 0.90);
            masterCanvas = await decodeBlobToCanvas(converted, masterMaxDim);
          } catch (retryErr) {
            return { ok: false, error: `Image "${file.name}" could not be decoded as a valid photo.` };
          }
        } else {
          return { ok: false, error: `Converted HEIC "${file.name}" could not be rendered.` };
        }
      }

      const displayDataUrl = masterCanvas.toDataURL('image/jpeg', displayJpegQuality);
      if (!displayDataUrl || displayDataUrl === 'data:,') {
        releaseCanvas(masterCanvas);
        return { ok: false, error: `Could not encode "${file.name}" (low device memory).` };
      }

      let ocrBase64 = '';
      const ocrCanvas = scaleCanvasMax(masterCanvas, 1024);
      try {
        const ocrDataUrl = ocrCanvas.toDataURL('image/jpeg', 0.70);
        if (!ocrDataUrl || ocrDataUrl === 'data:,') {
          releaseCanvas(masterCanvas);
          return { ok: false, error: `Could not encode "${file.name}" for OCR (low device memory).` };
        }
        ocrBase64 = ocrDataUrl.split(',')[1];
      } finally {
        releaseCanvas(ocrCanvas);
      }

      return {
        ok: true,
        isMultiPagePdf: false,
        pageCount: 1,
        sourceCanvas: masterCanvas,
        displayDataUrl,
        ocrBase64,
        mimeType: 'image/jpeg'
      };
    }

    async function loadExistingReceiptImageToMedia(imgSrc) {
      const resolvedSrc =
        typeof window.actResolvePrivateStorageUrl === 'function'
          ? await window.actResolvePrivateStorageUrl(imgSrc)
          : imgSrc;
      try {
        return await new Promise((resolve, reject) => {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = () => {
            try {
              const isTallStitched = img.naturalHeight > img.naturalWidth * 2.1;
              const masterCanvas = isTallStitched
                ? scaleCanvasBounds(img, 1600, 5200)
                : scaleCanvasMax(img, 1800);
              const ocrCanvas = isTallStitched
                ? scaleCanvasBounds(masterCanvas, 1450, 4800)
                : scaleCanvasMax(masterCanvas, 1024);
              let ocrBase64 = '';
              try {
                const ocrDataUrl = ocrCanvas.toDataURL('image/jpeg', isTallStitched ? 0.80 : 0.70);
                if (!ocrDataUrl || ocrDataUrl === 'data:,') throw new Error('Canvas export failed');
                ocrBase64 = ocrDataUrl.split(',')[1];
              } finally {
                releaseCanvas(ocrCanvas);
              }
              resolve({
                ok: true,
                isMultiPagePdf: isTallStitched,
                sourceCanvas: masterCanvas,
                displayDataUrl: imgSrc,
                ocrBase64,
                mimeType: 'image/jpeg'
              });
            } catch (err) {
              reject(err);
            }
          };
          img.onerror = () => reject(new Error('Image failed to load natively'));
          img.src = resolvedSrc;
        });
      } catch (e) {
        try {
          const resp = typeof window.fetchWithTimeout === 'function' ? await window.fetchWithTimeout(resolvedSrc, {}, 30000) : await fetch(resolvedSrc);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const blob = await resp.blob();
          const jpegBlob = await window.actConvertHeicToJpegBlob(blob, 0.90);
          const masterCanvas = await decodeBlobToCanvas(jpegBlob, 2200);
          const ocrCanvas = scaleCanvasMax(masterCanvas, 1024);
          let ocrBase64 = '';
          try {
            ocrBase64 = ocrCanvas.toDataURL('image/jpeg', 0.70).split(',')[1];
          } finally {
            releaseCanvas(ocrCanvas);
          }
          return {
            ok: true,
            recovered: true,
            isMultiPagePdf: false,
            sourceCanvas: masterCanvas,
            displayDataUrl: masterCanvas.toDataURL('image/jpeg', 0.86),
            ocrBase64,
            mimeType: 'image/jpeg'
          };
        } catch (recErr) {
          return { ok: false, error: 'Existing image could not be decoded. Please delete and re-upload it.' };
        }
      }
    }

    // =========================================================================
    // 4. GEMINI 4 HYDROGEN OCR (RETRY BACKOFF + 4-IMAGE MULTI-BATCH + SPLITTER)
    //    Sign convention: Charge/Purchase = positive (+), Refund/Credit = negative (-)
    // =========================================================================
    function normalizeOcrAmount(raw) {
      if (raw === null || raw === undefined || raw === '') return null;
      if (typeof raw === 'number') {
        if (!Number.isFinite(raw) || raw === 0 || Math.abs(raw) > 9999999.99) return null;
        return Math.round(raw * 100) / 100;
      }
      const str = String(raw).trim();
      if (!str || str.toLowerCase() === 'null') return null;
      const isNeg = /^\(.*\)$/.test(str) || str.startsWith('-') || str.endsWith('-') || /\b(?:cr|credit|refund)\b/i.test(str);
      // Extract the first valid monetary number so multi-number OCR strings like "12.34 ($12.34)" don't mash digits
      const match = str.match(/\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?/);
      if (!match) return null;
      const val = parseFloat(match[0].replace(/,/g, ''));
      if (!Number.isFinite(val) || val === 0 || Math.abs(val) > 9999999.99) return null;
      const rounded = Math.round(Math.abs(val) * 100) / 100;
      return isNeg ? -rounded : rounded;
    }

    function applyReceiptAccountingSign(rawAmount, isRefundFlag) {
      const amt = normalizeOcrAmount(rawAmount);
      if (amt === null) return null;
      // Normal purchases/charges are positive (+); refunds/credits back to card stay negative (-)
      if (isRefundFlag === true || amt < 0) return -Math.abs(amt);
      return Math.abs(amt);
    }

    function normalizeOcrLastFour(raw) {
      if (!raw) return null;
      const str = String(raw).trim();
      if (!str || str.toLowerCase() === 'null') return null;
      const d = str.replace(/\D/g, '');
      return d.length === 4 ? d : (d.length > 4 ? d.slice(-4) : null);
    }

    async function callGeminiHydrogenWithRetry(payload, maxRetriesOrOpts = 3) {
      const opts = typeof maxRetriesOrOpts === 'object' && maxRetriesOrOpts !== null
        ? maxRetriesOrOpts
        : { maxRetries: Number.isFinite(maxRetriesOrOpts) ? maxRetriesOrOpts : 3 };
      const fg = Boolean(opts.foregroundInteractive);
      const maxRetries = Number.isFinite(opts.maxRetries)
        ? opts.maxRetries
        : (fg ? 1 : 3);
      let lastRes = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const res = await callGeminiWithFallback(payload, {
          strictHydrogen: true,
          foregroundInteractive: fg,
          timeoutMs: opts.timeoutMs
        });
        if (res.ok) return res;
        lastRes = res;
        // Never retry after a full HTTP timeout on an interactive foreground upload — hand off immediately to offline queue
        if (fg && res.timedOut) break;
        const msg = String(res.errorReason || '');
        const isTransient = /429|quota|rate|exhausted|503|502|500|overloaded|timed out|timeout|network|failed to fetch|load failed|abort/i.test(msg);
        if (!isTransient || attempt === maxRetries) break;
        const waitMs = Math.round(((fg ? 650 : 1100) * Math.pow(2, attempt)) + Math.random() * 350);
        await new Promise(r => setTimeout(r, waitMs));
      }
      return lastRes || { ok: false, timedOut: false, errorReason: 'Gemini 4 Hydrogen request failed.' };
    }

    async function extractReceiptOcrStrict(processedMedia, opts = {}) {
      const multiPageNote = processedMedia.isMultiPagePdf
        ? 'NOTE: This image is a vertically stitched multi-page PDF invoice. Read the vendor from the header on Page 1 and the final GRAND TOTAL / AMOUNT PAID / CREDIT TOTAL from the last page.'
        : '';

      const promptText = `You are a strict, high-precision blind receipt and invoice OCR engine. Read ONLY the text visibly printed on this image. Do NOT guess or fabricate any value.
${multiPageNote}
Extract these fields and return ONLY a valid JSON object:
{
  "vendor": "Merchant/Store/Supplier name printed at the top (e.g. 'MAVERIK', 'HOME DEPOT', 'ROST FORM & SUPPLY, LLC') or null",
  "amount": 0.00,
  "is_refund": false,
  "date": "YYYY-MM-DD or null",
  "last_four": "4-digit credit/debit card number or null"
}
CRITICAL RULES:
1. "vendor": Read the primary store/business name header.
2. "amount": Read the final TOTAL charged or refunded (e.g. 'TOTAL', 'INVOICE TOTAL', 'TOTAL PURCHASES', 'AMOUNT TENDERED', 'BALANCE DUE', 'REFUND TOTAL', 'CREDIT TOTAL'). Do NOT use subtotal or tax alone.
3. "is_refund" & sign:
   - For normal purchases / charges, set "is_refund": false AND return "amount" as a POSITIVE number (e.g. 45.20).
   - If this document is a REFUND, MERCHANDISE RETURN, or CREDIT MEMO (money credited back to the card), set "is_refund": true AND return "amount" as a NEGATIVE number (e.g. -45.20).
4. "date": Read the transaction/purchase date printed on the document (e.g. '07-31-2026' -> '2026-07-31').
5. "last_four": Look ONLY for a masked payment card number such as 'XXXX2862', '************2862', 'CARD # 2862', 'VISA 2862', 'MC 2862', or 'ACCT # ...2862'. NEVER use store numbers (like '#0062' or '#5087'), zip codes, invoice numbers, or auth codes.`;

      try {
        const apiResult = await callGeminiHydrogenWithRetry({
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
        }, opts);

        if (!apiResult.ok) {
          return { vendor: null, amount: null, post_date: null, last_four: null, timedOut: Boolean(apiResult.timedOut), errorReason: apiResult.errorReason };
        }

        const rawText = (apiResult.data?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought && p.text).map(p => p.text).join('\n');
        const cleaned = rawText.replace(/```json|```/gi, '').trim();
        const parsed = JSON.parse(cleaned.match(/\{[\s\S]*\}/)?.[0] || cleaned);

        const vendor = (typeof parsed.vendor === 'string' && parsed.vendor.trim() && parsed.vendor.trim().toLowerCase() !== 'null')
          ? parsed.vendor.trim().toUpperCase() : null;

        const amt = applyReceiptAccountingSign(parsed.amount, parsed.is_refund === true);

        return {
          vendor,
          amount: amt,
          post_date: normalizeOcrDate(parsed.date),
          last_four: normalizeOcrLastFour(parsed.last_four),
          errorReason: null
        };
      } catch (err) {
        return { vendor: null, amount: null, post_date: null, last_four: null, errorReason: `OCR Error: ${err.message}` };
      }
    }

    async function batchScanReceiptsMultiImage(mediaList) {
      if (!Array.isArray(mediaList) || mediaList.length === 0) return [];
      if (mediaList.length === 1) return [await splitAndScanReceipts(mediaList[0])];

      const prompt = `You are a strict blind receipt OCR engine. You are given ${mediaList.length} separate images labeled IMAGE 1 through IMAGE ${mediaList.length}.
Read ONLY text visibly printed in each image. Do NOT mix data between images and do NOT guess.
Return ONLY valid JSON with one object per image in order:
{
  "results": [
    {
      "image_index": 1,
      "has_multiple_receipts": false,
      "vendor": "Store/Merchant name or null",
      "amount": 0.00,
      "is_refund": false,
      "date": "YYYY-MM-DD or null",
      "last_four": "4-digit masked payment card number (e.g. XXXX2862) or null"
    }
  ]
}
RULES:
1. "has_multiple_receipts": Set true ONLY if that single image physically shows 2 or more separate paper receipts laid side-by-side or in a grid.
2. "amount" & "is_refund": Final TOTAL charged or refunded. For normal purchases, set "is_refund": false and return a POSITIVE number (e.g. 45.20). For a REFUND, RETURN, or CREDIT MEMO back to the card, set "is_refund": true and return a NEGATIVE number (e.g. -45.20).
3. "last_four": ONLY masked payment card digits. NEVER store numbers (like #0062), zip codes, invoice numbers, or auth codes.`;

      const parts = [{ text: prompt }];
      mediaList.forEach((m, idx) => {
        parts.push({ text: `IMAGE ${idx + 1}:` });
        parts.push({ inlineData: { mimeType: m.mimeType, data: m.ocrBase64 } });
      });

      const byIndex = new Map();
      let batchApiError = null;

      try {
        const apiRes = await callGeminiHydrogenWithRetry({
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingBudget: 0 }
          }
        });

        if (apiRes.ok) {
          const rawText = (apiRes.data?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought && p.text).map(p => p.text).join('\n');
          const cleaned = rawText.replace(/```json|```/gi, '').trim();
          const parsed = JSON.parse(cleaned.match(/\{[\s\S]*\}/)?.[0] || cleaned);
          if (Array.isArray(parsed.results)) {
            parsed.results.forEach((entry, arrPos) => {
              const idx = Number.isInteger(entry?.image_index) ? entry.image_index : (arrPos + 1);
              if (idx >= 1 && idx <= mediaList.length && !byIndex.has(idx)) {
                byIndex.set(idx, entry);
              }
            });
          }
        } else {
          batchApiError = apiRes.errorReason;
        }
      } catch (e) {
        batchApiError = e.message;
      }

      // Never fan out into 4x individual retry loops when the batch already hit quota/429/503/network/auth errors
      const shouldAbortIndividualFallback = Boolean(
        batchApiError &&
        /API Key|not available|rejected|429|quota|rate|exhausted|503|502|500|overloaded|timed out|timeout|network|failed to fetch|load failed/i.test(String(batchApiError))
      );

      const finalOutputs = new Array(mediaList.length);
      for (let i = 0; i < mediaList.length; i++) {
        const media = mediaList[i];
        const entry = byIndex.get(i + 1);

        if (!entry) {
          if (shouldAbortIndividualFallback) {
            finalOutputs[i] = [{
              index: 1,
              totalSplit: 1,
              displayDataUrl: media.displayDataUrl,
              ocr: { vendor: null, amount: null, post_date: null, last_four: null, errorReason: batchApiError }
            }];
          } else {
            const fallbackOcr = await extractReceiptOcrStrict(media);
            finalOutputs[i] = [{
              index: 1,
              totalSplit: 1,
              displayDataUrl: media.displayDataUrl,
              ocr: fallbackOcr
            }];
          }
          continue;
        }

        if (entry.has_multiple_receipts === true && !media.isMultiPagePdf && media.sourceCanvas) {
          finalOutputs[i] = await splitAndScanReceipts(media);
          continue;
        }

        const vendor = (typeof entry.vendor === 'string' && entry.vendor.trim() && entry.vendor.trim().toLowerCase() !== 'null')
          ? entry.vendor.trim().toUpperCase() : null;
        const amt = applyReceiptAccountingSign(entry.amount, entry.is_refund === true);

        finalOutputs[i] = [{
          index: 1,
          totalSplit: 1,
          displayDataUrl: media.displayDataUrl,
          ocr: {
            vendor,
            amount: amt,
            post_date: normalizeOcrDate(entry.date),
            last_four: normalizeOcrLastFour(entry.last_four),
            errorReason: null
          }
        }];
      }

      return finalOutputs;
    }

    async function detectAndScanReceiptsFast(processedMedia, opts = {}) {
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
      "is_refund": false,
      "date": "YYYY-MM-DD or null",
      "last_four": "4-digit masked payment card number (e.g. from XXXX2862) or null"
    }
  ]
}
Rules: Never use store numbers, zip codes, or invoice numbers as last_four. Read the final total for amount. For normal purchases, set is_refund: false and return amount as a POSITIVE number (e.g. 45.20). If a receipt is a REFUND, RETURN, or CREDIT MEMO back to the card, set is_refund: true and return amount as a NEGATIVE number (e.g. -45.20).`;

      try {
        const res = await callGeminiHydrogenWithRetry({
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
        }, opts);

        if (!res.ok) return { ok: false, timedOut: Boolean(res.timedOut), receipts: null, errorReason: res.errorReason };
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

    async function splitAndScanReceipts(processedMedia, opts = {}) {
      if (processedMedia.isMultiPagePdf) {
        const pdfOcr = await extractReceiptOcrStrict(processedMedia, opts);
        return [{ index: 1, totalSplit: 1, displayDataUrl: processedMedia.displayDataUrl, ocr: pdfOcr }];
      }

      const detRes = await detectAndScanReceiptsFast(processedMedia, opts);
      if (!detRes.ok) {
        return [{
          index: 1,
          totalSplit: 1,
          displayDataUrl: processedMedia.displayDataUrl,
          ocr: { vendor: null, amount: null, post_date: null, last_four: null, timedOut: Boolean(detRes.timedOut), errorReason: detRes.errorReason }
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
          const splitOutputs = new Array(validBoxes.length);
          const cropJobs = validBoxes.map((item, idx) => ({ item, idx }));
          const maxCropConcurrency = isLowMemMobileDevice() ? 1 : 2;
          await runWorkerPool(cropJobs, maxCropConcurrency, async ({ item, idx }) => {
            let cropCan = null;
            let dispCan = null;
            let ocrCan = null;
            let displayDataUrl = '';
            let ocrBase64 = '';
            try {
              cropCan = cropCanvasNormalized(processedMedia.sourceCanvas, item.box_2d);
              dispCan = scaleCanvasMax(cropCan, 1800);
              displayDataUrl = dispCan.toDataURL('image/jpeg', 0.86);
              releaseCanvas(dispCan);
              dispCan = null;

              ocrCan = scaleCanvasMax(cropCan, 1024);
              ocrBase64 = ocrCan.toDataURL('image/jpeg', 0.72).split(',')[1];
            } finally {
              if (dispCan) releaseCanvas(dispCan);
              if (ocrCan) releaseCanvas(ocrCan);
              if (cropCan) releaseCanvas(cropCan);
            }

            const initAmt = applyReceiptAccountingSign(item.amount, item.is_refund === true);

            const initialOcr = {
              vendor: (typeof item.vendor === 'string' && item.vendor.trim() && item.vendor.trim().toLowerCase() !== 'null') ? item.vendor.trim().toUpperCase() : null,
              amount: initAmt,
              post_date: normalizeOcrDate(item.date),
              last_four: normalizeOcrLastFour(item.last_four),
              errorReason: null
            };

            if (!initialOcr.vendor || initialOcr.amount === null || !initialOcr.post_date) {
              const refined = await extractReceiptOcrStrict({ displayDataUrl, ocrBase64, mimeType: 'image/jpeg' }, opts);
              splitOutputs[idx] = {
                index: idx + 1,
                totalSplit: validBoxes.length,
                displayDataUrl,
                ocr: {
                  vendor: refined.vendor || initialOcr.vendor,
                  amount: refined.amount !== null ? refined.amount : initialOcr.amount,
                  post_date: refined.post_date || initialOcr.post_date,
                  last_four: refined.last_four || initialOcr.last_four,
                  errorReason: refined.errorReason
                }
              };
              return;
            }

            splitOutputs[idx] = { index: idx + 1, totalSplit: validBoxes.length, displayDataUrl, ocr: initialOcr };
          });
          return splitOutputs.filter(Boolean);
        }
      }

      if (detected && detected.length === 1) {
        const d0 = detected[0];
        const fastAmt = applyReceiptAccountingSign(d0.amount, d0.is_refund === true);

        const fastSingle = {
          vendor: (typeof d0.vendor === 'string' && d0.vendor.trim() && d0.vendor.trim().toLowerCase() !== 'null') ? d0.vendor.trim().toUpperCase() : null,
          amount: fastAmt,
          post_date: normalizeOcrDate(d0.date),
          last_four: normalizeOcrLastFour(d0.last_four),
          errorReason: null
        };
        if (fastSingle.vendor && fastSingle.amount !== null && fastSingle.post_date) {
          return [{ index: 1, totalSplit: 1, displayDataUrl: processedMedia.displayDataUrl, ocr: fastSingle }];
        }
      }

      const singleOcr = await extractReceiptOcrStrict(processedMedia);
      return [{ index: 1, totalSplit: 1, displayDataUrl: processedMedia.displayDataUrl, ocr: singleOcr }];
    }

    // =========================================================================
    // 5. RECONCILIATION & DUPLICATE RECEIPT MATCHING ENGINE
    // =========================================================================
    const VENDOR_MATCH_STOP_WORDS = new Set([
      'THE', 'AND', 'FOR', 'INC', 'LLC', 'LTD', 'CORP', 'COMPANY', 'STORE', 'SHOP',
      'GAS', 'FUEL', 'SUPPLY', 'SUPPLIES', 'SERVICE', 'SERVICES', 'CENTER', 'MARKET',
      'MART', 'PARTS', 'AUTO', 'POS', 'DEBIT', 'CREDIT', 'CARD', 'PAYMENT', 'PURCHASE',
      'ONLINE', 'USA', 'COM', 'NET', 'ORG', 'SQ', 'TST', 'SP'
    ]);

    function vendorSimilarityScore(v1, v2) {
      if (!v1 || !v2) return 0;
      const clean = s => s
        .toUpperCase()
        .replace(/[^A-Z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 3 && !VENDOR_MATCH_STOP_WORDS.has(w));
      const words1 = clean(v1);
      const words2 = clean(v2);
      if (!words1.length || !words2.length) return 0;
      const upper1 = v1.toUpperCase();
      const upper2 = v2.toUpperCase();
      if (upper1.includes(words2[0]) || upper2.includes(words1[0])) return 25;
      for (const w1 of words1) {
        for (const w2 of words2) {
          if (w1 === w2 || w1.startsWith(w2) || w2.startsWith(w1)) return 20;
        }
      }
      return 0;
    }

    function parseUtcIsoDateMs(rawDate) {
      const norm = normalizeOcrDate(rawDate);
      if (norm) {
        const m = norm.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      }
      const fallback = Date.parse(String(rawDate || '').trim());
      return isNaN(fallback) ? NaN : fallback;
    }

    function dateProximityScore(d1, d2) {
      if (!d1 || !d2) return 0;
      const t1 = parseUtcIsoDateMs(d1);
      const t2 = parseUtcIsoDateMs(d2);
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

    function hasAllReceiptInfo(item) {
      const fields = getResolvedDisplayFields(item);
      return Boolean(
        item.receipt_image &&
        fields.vendor &&
        fields.amount !== null && fields.amount !== undefined &&
        fields.date &&
        fields.last4 &&
        item.job_id && (!window.isCustomEntryId(item.job_id) || window.getCustomEntryText(item.job_id)) &&
        item.cost_code_id && (!window.isCustomEntryId(item.cost_code_id) || window.getCustomEntryText(item.cost_code_id))
      );
    }

    function isItemFullyReconciled(item) {
      return hasAllReceiptInfo(item) && Boolean(item.reconciled_with_statement);
    }

    function getReceiptVisualStage(item, forAdmin = (currentRole === 'admin')) {
      const allInfo = hasAllReceiptInfo(item);
      if (forAdmin) {
        if (allInfo && item.reconciled_with_statement) return 'matched';
        if (allInfo && !item.reconciled_with_statement) return 'unlinked_ready';
        if (!allInfo && item.reconciled_with_statement) return 'linked_missing';
        if (item.receipt_image) return 'unmatched_image';
        return 'missing';
      }
      return allInfo ? 'matched' : 'missing';
    }

    function getReceiptBannerConfig(item) {
      const stage = getReceiptVisualStage(item, currentRole === 'admin');
      const style = RECEIPT_STAGE_STYLES[stage] || RECEIPT_STAGE_STYLES.missing;
      if (stage === 'matched') {
        return {
          bannerClass: style.banner,
          text: currentRole === 'admin'
            ? '✓ Fully Reconciled & Linked to Statement'
            : '✓ Complete — All Receipt Information Entered'
        };
      }
      if (stage === 'unlinked_ready') {
        return { bannerClass: style.banner, text: '⏳ All Info Complete — Awaiting Statement Link' };
      }
      if (stage === 'linked_missing') {
        return { bannerClass: style.banner, text: 'ℹ Linked to Statement — Missing Required Field(s)' };
      }
      if (stage === 'unmatched_image') {
        return { bannerClass: style.banner, text: '⚠ Unmatched Image — Missing Required Field(s) & Not Linked to Statement' };
      }
      if (currentRole === 'admin' && !item.receipt_image) {
        return { bannerClass: style.banner, text: '⚠ Unmatched Statement Line — Missing Receipt Photo & Coding' };
      }
      return { bannerClass: style.banner, text: '⚠ Incomplete — Requires All 4 Fields + Job Name & Cost Code' };
    }

    function refreshItemStatus(item, knownSet = null) {
      hydrateLinkedStatementFields(item, state.cards, knownSet);
      item.status = isItemFullyReconciled(item) ? 'matched' : 'missing';
    }

    function findBestStatementMatchDetailed(payload, excludeId = null) {
      if (payload.amount === null || payload.amount === undefined) return null;

      const knownCards = getKnownCardSet(state.cards);
      const hasRoster = knownCards.size > 0;
      const payloadLast4 = isStoreNumberFromVendor(payload.last_four, payload.vendor, knownCards) ? null : payload.last_four;
      const payloadCardIsKnown = Boolean(payloadLast4 && knownCards.has(payloadLast4));

      let bestScore = -999;
      let topMatches = [];

      for (const s of state.statementLines) {
        if (excludeId && s.id === excludeId) continue;
        if (s.receipt_image) continue;
        if (s.amount === null || s.amount === undefined) continue;

        // Signed comparison ensures positive charges only match debits and negative refunds only match credits
        if (Math.abs(Number(s.amount) - Number(payload.amount)) > 0.02) continue;

        const vScore = vendorSimilarityScore(payload.vendor, s.vendor);
        const dScore = dateProximityScore(payload.post_date, s.post_date);
        if (dScore < 0) continue;

        const stmtLast4 = isStoreNumberFromVendor(s.last_four, s.vendor, knownCards) ? null : s.last_four;
        const stmtCardIsKnown = Boolean(stmtLast4 && knownCards.has(stmtLast4));

        let cardExactMatch = false;
        let score = 50 + dScore + vScore;

        if (payloadLast4 && stmtLast4) {
          if (payloadLast4 === stmtLast4) {
            cardExactMatch = true;
            score += 40;
          } else if (!hasRoster || (payloadCardIsKnown && stmtCardIsKnown)) {
            continue;
          } else if (vScore < 20) {
            continue;
          }
        }

        if (score > bestScore) {
          bestScore = score;
          topMatches = [{ line: s, cardExactMatch, score, stmtLast4 }];
        } else if (score === bestScore) {
          topMatches.push({ line: s, cardExactMatch, score, stmtLast4 });
        }
      }

      // Require at least one corroborating signal (date proximity, card match, or non-stopword vendor match) beyond dollar amount alone
      if (bestScore < 60 || topMatches.length === 0) return null;

      if (topMatches.length > 1) {
        const cardMatchedTies = topMatches.filter(m => m.cardExactMatch);
        if (cardMatchedTies.length === 1) return cardMatchedTies[0];

        // Deterministically break ties ONLY when all tied lines are identical same-card, same-date, same-vendor slots
        const tiePool = cardMatchedTies.length > 1 ? cardMatchedTies : topMatches;
        const first = tiePool[0];
        const firstDate = normalizeOcrDate(first.line.post_date) || '';
        const firstVendor = normalizeStatementVendorKey(first.line.vendor);
        const firstLast4 = first.stmtLast4 || '';
        const allIdenticalSlots = Boolean(firstDate) && tiePool.every(m => {
          const mDate = normalizeOcrDate(m.line.post_date) || '';
          const mVendor = normalizeStatementVendorKey(m.line.vendor);
          const mLast4 = m.stmtLast4 || '';
          if (mDate !== firstDate || mVendor !== firstVendor || mLast4 !== firstLast4) return false;
          if (payloadLast4 && mLast4 !== payloadLast4) return false;
          return true;
        });
        if (allIdenticalSlots) {
          tiePool.sort((a, b) => String(a.line.id || '').localeCompare(String(b.line.id || '')));
          return tiePool[0];
        }
        return null;
      }

      return topMatches[0];
    }

    function findBestStatementMatch(payload, excludeId = null) {
      const res = findBestStatementMatchDetailed(payload, excludeId);
      return res ? res.line : null;
    }

    function findPotentialDuplicateReceipt(payload, excludeId = null) {
      if (payload.amount === null || payload.amount === undefined) return null;
      const pAmt = Number(payload.amount);
      const pDateMs = payload.post_date ? parseUtcIsoDateMs(payload.post_date) : NaN;
      const pCard = payload.last_four || null;

      const checkList = [
        ...state.statementLines.filter(s => Boolean(s.receipt_image)),
        ...(state.offlineQueue || []).filter(q => Boolean(q && q.receipt_image && !q.last_error))
      ];

      for (const existing of checkList) {
        if (excludeId && existing.id === excludeId) continue;
        const isLive = state.statementLines.includes(existing);
        const fields = isLive
          ? getResolvedDisplayFields(existing)
          : {
              vendor: existing.vendor,
              amount: existing.amount,
              date: normalizeOcrDate(existing.post_date),
              last4: existing.last_four
            };

        if (fields.amount === null || fields.amount === undefined) continue;
        if (Math.abs(Number(fields.amount) - pAmt) > 0.02) continue;

        const eDateMs = fields.date ? parseUtcIsoDateMs(fields.date) : NaN;
        const bothHaveDates = !isNaN(pDateMs) && !isNaN(eDateMs);
        if (bothHaveDates && Math.abs(pDateMs - eDateMs) / (1000 * 60 * 60 * 24) > 1) continue;

        const vScore = vendorSimilarityScore(payload.vendor, fields.vendor);

        if (pCard && fields.last4) {
          if (pCard !== fields.last4) continue;
          if (bothHaveDates || vScore >= 20) return { item: existing, fields };
        } else if (bothHaveDates && vScore >= 20) {
          return { item: existing, fields };
        }
      }
      return null;
    }

    function applyReceiptOntoStatementLine(targetStmt, receiptData) {
      if (!targetStmt || targetStmt.is_statement_row !== true) return null;
      const knownSet = getKnownCardSet(state.cards);
      targetStmt.receipt_image = receiptData.receipt_image;
      targetStmt.job_id = receiptData.job_id || targetStmt.job_id;
      targetStmt.cost_code_id = receiptData.cost_code_id || targetStmt.cost_code_id;
      targetStmt.equipment_number = normalizeEquipmentNumber(receiptData.equipment_number) || normalizeEquipmentNumber(targetStmt.equipment_number);

      targetStmt.vendor = targetStmt.vendor || receiptData.vendor || null;
      targetStmt.amount = (targetStmt.amount !== null && targetStmt.amount !== undefined)
        ? targetStmt.amount
        : receiptData.amount;
      targetStmt.post_date = normalizeOcrDate(targetStmt.post_date) || normalizeOcrDate(receiptData.post_date) || null;
      targetStmt.statement_month = normalizeStatementMonth(targetStmt.statement_month);

      const stmtCardKnown = isKnownRosterCard(targetStmt.last_four, knownSet);
      const rcptCardKnown = isKnownRosterCard(receiptData.last_four, knownSet);
      const stmtCardBogus = isStoreNumberFromVendor(targetStmt.last_four, targetStmt.vendor, knownSet);
      const rcptCardBogus = isStoreNumberFromVendor(receiptData.last_four, receiptData.vendor || targetStmt.vendor, knownSet);

      let resolvedLast4 = null;
      if (stmtCardKnown) resolvedLast4 = targetStmt.last_four;
      else if (rcptCardKnown) resolvedLast4 = receiptData.last_four;
      else if (!stmtCardBogus && targetStmt.last_four) resolvedLast4 = targetStmt.last_four;
      else if (!rcptCardBogus && receiptData.last_four) resolvedLast4 = receiptData.last_four;

      targetStmt.last_four = resolvedLast4;
      if (resolvedLast4) {
        const prefEmpId = receiptData.uploaded_by_employee_id || receiptData.employee_id || activeCrewEmployeeId || null;
        const matchedCard = typeof window.findPreferredCardByLast4 === 'function'
          ? window.findPreferredCardByLast4(resolvedLast4, prefEmpId)
          : state.cards.find(c => c.last_four === resolvedLast4);
        if (matchedCard) targetStmt.card_id = matchedCard.id;
      }

      // Preserve the receipt's original OCR values so unlinking never loses raw OCR evidence
      const rawOcrVendor = receiptData.ocr_vendor || receiptData.vendor || null;
      const rawOcrAmount = (receiptData.ocr_amount !== null && receiptData.ocr_amount !== undefined)
        ? receiptData.ocr_amount
        : ((receiptData.amount !== null && receiptData.amount !== undefined) ? receiptData.amount : null);
      const rawOcrDate = normalizeOcrDate(receiptData.ocr_post_date || receiptData.post_date) || null;
      const rawOcrLast4Candidate = receiptData.ocr_last_four || receiptData.last_four || null;
      const rawOcrLast4 = (!rcptCardBogus && rawOcrLast4Candidate) ? rawOcrLast4Candidate : null;

      targetStmt.ocr_vendor = rawOcrVendor || targetStmt.vendor;
      targetStmt.ocr_amount = (rawOcrAmount !== null && rawOcrAmount !== undefined) ? rawOcrAmount : targetStmt.amount;
      targetStmt.ocr_post_date = rawOcrDate || targetStmt.post_date;
      targetStmt.ocr_last_four = rawOcrLast4 || resolvedLast4;
      targetStmt.is_statement_row = true;
      targetStmt.reconciled_with_statement = true;

      // Carry forward Admin review metadata & clear any prior rejection banner now that a replacement photo is attached
      targetStmt.admin_review_status = receiptData.admin_review_status || 'none';
      targetStmt.manual_entry_fields = Array.isArray(receiptData.manual_entry_fields) ? [...receiptData.manual_entry_fields] : [];
      targetStmt.ocr_raw_snapshot = (receiptData.ocr_raw_snapshot && typeof receiptData.ocr_raw_snapshot === 'object')
        ? { ...receiptData.ocr_raw_snapshot }
        : null;
      if (receiptData.admin_reviewed_by) targetStmt.admin_reviewed_by = receiptData.admin_reviewed_by;
      if (receiptData.admin_reviewed_at) targetStmt.admin_reviewed_at = receiptData.admin_reviewed_at;
      if (receiptData.admin_review_note !== undefined) targetStmt.admin_review_note = receiptData.admin_review_note;
      if (receiptData.uploaded_by_employee_id || receiptData.employee_id) {
        targetStmt.uploaded_by_employee_id = receiptData.uploaded_by_employee_id || receiptData.employee_id;
      }
      targetStmt.rejection_reason = null;
      targetStmt.rejected_by = null;
      targetStmt.rejected_at = null;

      refreshItemStatus(targetStmt, knownSet);
      return targetStmt;
    }

    function findMatchingRejectedStandaloneReceipt(payload) {
      if (!payload || payload.amount === null || payload.amount === undefined) return null;
      const pAmt = Number(payload.amount);
      if (isNaN(pAmt)) return null;
      const uploaderId = String(payload.uploaded_by_employee_id || payload.employee_id || '').trim();
      const pCardId = String(payload.card_id || '').trim();
      const pLast4 = String(payload.last_four || '').trim();

      return (state.statementLines || []).find(s => {
        if (!s || s.is_statement_row === true || s.receipt_image) return false;
        if (s.admin_review_status !== 'rejected') return false;
        const sUploader = String(s.uploaded_by_employee_id || s.employee_id || '').trim();
        const sCardId = String(s.card_id || '').trim();
        const sLast4 = String(s.last_four || s.ocr_last_four || '').trim();
        const sameOwner = Boolean(
          (uploaderId && sUploader && uploaderId === sUploader) ||
          (pCardId && sCardId && pCardId === sCardId) ||
          (pLast4 && sLast4 && pLast4 === sLast4)
        );
        if (!sameOwner) return false;
        const sAmt = (s.amount !== null && s.amount !== undefined) ? Number(s.amount) : Number(s.ocr_amount);
        if (isNaN(sAmt) || Math.abs(sAmt - pAmt) > 0.02) return false;
        const vScore = vendorSimilarityScore(payload.vendor, s.vendor || s.ocr_vendor);
        const dScore = dateProximityScore(payload.post_date, s.post_date || s.ocr_post_date);
        return vScore >= 20 || dScore >= 10;
      }) || null;
    }

    function integrateUploadedReceipt(payload) {
      const lookupId = payload?.local_receipt_id || payload?.id;
      if (lookupId) {
        const existingById = state.statementLines.find(s => s.id === lookupId);
        if (existingById) return existingById;
      }
      const match = findBestStatementMatch(payload);
      if (match) return applyReceiptOntoStatementLine(match, payload);

      // If this photo replaces a previously rejected standalone receipt, resolve that rejected row in place
      const rejectedMatch = findMatchingRejectedStandaloneReceipt(payload);
      if (rejectedMatch) {
        rejectedMatch.post_date = normalizeOcrDate(payload.post_date) || rejectedMatch.post_date || null;
        rejectedMatch.card_id = payload.card_id || rejectedMatch.card_id || null;
        rejectedMatch.last_four = payload.last_four || rejectedMatch.last_four || null;
        rejectedMatch.vendor = payload.vendor || rejectedMatch.vendor || null;
        rejectedMatch.amount = (payload.amount !== null && payload.amount !== undefined) ? payload.amount : rejectedMatch.amount;
        rejectedMatch.ocr_vendor = payload.vendor || null;
        rejectedMatch.ocr_amount = (payload.amount !== null && payload.amount !== undefined) ? payload.amount : null;
        rejectedMatch.ocr_post_date = normalizeOcrDate(payload.post_date) || null;
        rejectedMatch.ocr_last_four = payload.last_four || null;
        rejectedMatch.job_id = payload.job_id || rejectedMatch.job_id || null;
        rejectedMatch.cost_code_id = payload.cost_code_id || rejectedMatch.cost_code_id || null;
        rejectedMatch.equipment_number = normalizeEquipmentNumber(payload.equipment_number) || normalizeEquipmentNumber(rejectedMatch.equipment_number);
        rejectedMatch.receipt_image = payload.receipt_image;
        rejectedMatch.admin_review_status = payload.admin_review_status || 'none';
        rejectedMatch.manual_entry_fields = Array.isArray(payload.manual_entry_fields) ? [...payload.manual_entry_fields] : [];
        rejectedMatch.ocr_raw_snapshot = (payload.ocr_raw_snapshot && typeof payload.ocr_raw_snapshot === 'object')
          ? { ...payload.ocr_raw_snapshot }
          : null;
        rejectedMatch.rejection_reason = null;
        rejectedMatch.rejected_by = null;
        rejectedMatch.rejected_at = null;
        refreshItemStatus(rejectedMatch);
        return rejectedMatch;
      }

      const newItem = {
        id: payload.local_receipt_id || payload.id || ('stmt-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)),
        post_date: normalizeOcrDate(payload.post_date) || null,
        statement_month: normalizeStatementMonth(payload.statement_month),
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
        equipment_number: normalizeEquipmentNumber(payload.equipment_number),
        receipt_image: payload.receipt_image,
        admin_review_status: payload.admin_review_status || 'none',
        manual_entry_fields: Array.isArray(payload.manual_entry_fields) ? [...payload.manual_entry_fields] : [],
        ocr_raw_snapshot: (payload.ocr_raw_snapshot && typeof payload.ocr_raw_snapshot === 'object')
          ? { ...payload.ocr_raw_snapshot }
          : null,
        uploaded_by_employee_id: payload.uploaded_by_employee_id || payload.employee_id || null,
        employee_id: payload.employee_id || payload.uploaded_by_employee_id || null
      };
      refreshItemStatus(newItem);
      state.statementLines.unshift(newItem);
      return newItem;
    }

    function reconcileAllExistingItems() {
      const knownSet = getKnownCardSet(state.cards);
      const standaloneReceipts = state.statementLines.filter(
        s => s.receipt_image && !s.reconciled_with_statement && !s.is_statement_row && s.admin_review_status !== 'rejected'
      );
      const removedIds = new Set();
      const matchedItems = [];

      for (const rcpt of standaloneReceipts) {
        const payload = {
          vendor: rcpt.ocr_vendor || rcpt.vendor,
          amount: (rcpt.ocr_amount !== undefined && rcpt.ocr_amount !== null) ? rcpt.ocr_amount : rcpt.amount,
          post_date: rcpt.ocr_post_date || rcpt.post_date,
          last_four: rcpt.ocr_last_four || rcpt.last_four,
          job_id: rcpt.job_id,
          cost_code_id: rcpt.cost_code_id,
          equipment_number: rcpt.equipment_number || null,
          receipt_image: rcpt.receipt_image,
          admin_review_status: rcpt.admin_review_status || 'none',
          manual_entry_fields: Array.isArray(rcpt.manual_entry_fields) ? [...rcpt.manual_entry_fields] : [],
          ocr_raw_snapshot: rcpt.ocr_raw_snapshot || null,
          admin_reviewed_by: rcpt.admin_reviewed_by || null,
          admin_reviewed_at: rcpt.admin_reviewed_at || null,
          admin_review_note: rcpt.admin_review_note || null,
          uploaded_by_employee_id: rcpt.uploaded_by_employee_id || rcpt.employee_id || null
        };
        const matchRes = findBestStatementMatchDetailed(payload, rcpt.id);
        if (matchRes && matchRes.line && matchRes.line.id !== rcpt.id) {
          const match = matchRes.line;

          const hasCompetingReceipt = !matchRes.cardExactMatch && standaloneReceipts.some(other => {
            if (other.id === rcpt.id || removedIds.has(other.id)) return false;
            const oAmt = (other.ocr_amount !== undefined && other.ocr_amount !== null) ? other.ocr_amount : other.amount;
            if (oAmt === null || oAmt === undefined || Math.abs(Number(oAmt) - Number(payload.amount)) > 0.02) return false;
            const oDate = other.ocr_post_date || other.post_date;
            if (dateProximityScore(oDate, match.post_date) < 0) return false;
            const oCard = other.ocr_last_four || other.last_four;
            return Boolean(oCard && payload.last_four && oCard !== payload.last_four && isKnownRosterCard(oCard, knownSet));
          });

          if (hasCompetingReceipt) {
            refreshItemStatus(rcpt, knownSet);
            continue;
          }

          applyReceiptOntoStatementLine(match, payload);
          matchedItems.push(match);
          removedIds.add(rcpt.id);
        } else {
          refreshItemStatus(rcpt, knownSet);
        }
      }

      if (removedIds.size > 0) {
        state.statementLines = state.statementLines.filter(s => !removedIds.has(s.id));
      }
      state.statementLines.forEach(s => refreshItemStatus(s, knownSet));
      return { matchedCount: matchedItems.length, matchedItems, removedIds: Array.from(removedIds) };
    }

    async function reconcileOpenReceiptsNow() {
      if (!isOnline || !supabaseClient) {
        showSimpleToast('Internet connection required to re-match open receipts.', true);
        return;
      }
      const btn = document.getElementById('btnRematchOpenReceipts');
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Matching...';
      }
      bulkOperationInFlight = true;

      const snapshotLines = state.statementLines.map(x => ({
        ...x,
        manual_entry_fields: Array.isArray(x.manual_entry_fields) ? [...x.manual_entry_fields] : [],
        rejected_receipt_history: Array.isArray(x.rejected_receipt_history) ? [...x.rejected_receipt_history] : []
      }));

      try {
        const scrubbed = scrubBogusStatementCardNumbers(state.statementLines, state.cards);
        const { matchedCount, matchedItems, removedIds } = reconcileAllExistingItems();

        renderAll();
        const syncRes = await persistBatchStatementLines([...scrubbed, ...matchedItems], removedIds);
        if (!syncRes || !syncRes.ok) {
          state.statementLines = snapshotLines;
          await persistStateToIndexedDb();
          renderAll();
          showSimpleToast('Cloud sync failed — Re-Match reverted safely. Try again when signal stabilizes.', true);
          return;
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
        bulkOperationInFlight = false;
        if (btn) {
          btn.disabled = false;
          btn.textContent = '⚡ Re-Match';
        }
      }
    }

    // =========================================================================
    // 6. BULK RESCAN, SINGLE RESCAN & MULTI-RECEIPT SPLIT ACTIONS
    // =========================================================================
    async function executeBulkReceiptRescan(scope = 'open') {
      const targetItems = state.statementLines.filter(s => {
        if (!s.receipt_image) return false;
        return scope === 'open' ? getReceiptVisualStage(s, true) !== 'matched' : true;
      });

      if (!targetItems.length) {
        showSimpleToast('No Photos Need Rescanning', false);
        return;
      }

      const prog = document.getElementById('reconcileRescanProgress');
      const btn = document.getElementById('btnRescanAllReceipts');
      const lowMem = isLowMemMobileDevice();
      const BATCH_SIZE = lowMem ? 2 : 4;
      const WORKER_COUNT = lowMem ? 1 : 3;
      if (prog) {
        prog.classList.remove('hidden');
        prog.textContent = `Preparing ${targetItems.length} photo(s) for ${BATCH_SIZE}× batched Gemini 4 Hydrogen scan...`;
      }
      if (btn) btn.disabled = true;
      bulkOperationInFlight = true;

      try {
        const scrubbed = scrubBogusStatementCardNumbers(state.statementLines, state.cards);
        const total = targetItems.length;

        const batches = [];
        for (let i = 0; i < targetItems.length; i += BATCH_SIZE) {
          batches.push(targetItems.slice(i, i + BATCH_SIZE).map(item => ({
            oldId: item.id,
            receipt_image: item.receipt_image,
            job_id: item.job_id,
            cost_code_id: item.cost_code_id,
            equipment_number: item.equipment_number || null,
            statement_month: item.statement_month || null,
            employee_id: item.employee_id || null
          })));
        }

        let scannedCount = 0;
        let failedCount = 0;
        const scannedRecords = [];

        await runWorkerPool(batches, WORKER_COUNT, async batch => {
          const loaded = await Promise.all(batch.map(async photo => ({
            photo,
            media: await loadExistingReceiptImageToMedia(photo.receipt_image)
          })));

          try {
            const standardGroup = [];
            const pdfGroup = [];
            for (const entry of loaded) {
              if (!entry.media || !entry.media.ok) {
                failedCount++;
                scannedCount++;
                continue;
              }
              if (entry.media.isMultiPagePdf) pdfGroup.push(entry);
              else standardGroup.push(entry);
            }

            if (standardGroup.length > 0) {
              const batchResults = await batchScanReceiptsMultiImage(standardGroup.map(g => g.media));
              standardGroup.forEach((g, idx) => {
                releaseCanvas(g.media.sourceCanvas);
                g.media.sourceCanvas = null;
                const parts = batchResults[idx] || [];
                const hasHardErr = parts.length === 1 && parts[0].ocr?.errorReason;
                if (hasHardErr) failedCount++;
                else scannedRecords.push({ photo: g.photo, splitResults: parts });
                scannedCount++;
              });
            }

            for (const g of pdfGroup) {
              const ocr = await extractReceiptOcrStrict(g.media);
              releaseCanvas(g.media.sourceCanvas);
              g.media.sourceCanvas = null;
              if (ocr.errorReason) failedCount++;
              else {
                scannedRecords.push({
                  photo: g.photo,
                  splitResults: [{ index: 1, totalSplit: 1, displayDataUrl: g.media.displayDataUrl, ocr }]
                });
              }
              scannedCount++;
            }

            if (prog) {
              prog.textContent = `Fast-scanned ${scannedCount} of ${total} photo(s) (${BATCH_SIZE}× Gemini 4 Hydrogen)...`;
            }
          } finally {
            loaded.forEach(entry => {
              if (entry?.media?.sourceCanvas) {
                releaseCanvas(entry.media.sourceCanvas);
                entry.media.sourceCanvas = null;
              }
            });
          }
        });

        const touched = [...scrubbed];
        const deletedIds = [];
        const successfulOldIds = new Set(scannedRecords.map(r => r.photo.oldId));

        state.statementLines = state.statementLines.filter(s => {
          if (!successfulOldIds.has(s.id)) return true;
          if (s.is_statement_row || s.reconciled_with_statement) {
            detachReceiptFromStatementRow(s);
            touched.push(s);
            return true;
          }
          deletedIds.push(s.id);
          return false;
        });

        scannedRecords.forEach(({ photo, splitResults }, rIdx) => {
          splitResults.forEach((part, pIdx) => {
            const card = part.ocr.last_four
              ? (typeof window.findPreferredCardByLast4 === 'function'
                  ? window.findPreferredCardByLast4(part.ocr.last_four, photo.employee_id || null)
                  : state.cards.find(c => c.last_four === part.ocr.last_four))
              : null;
            const merged = integrateUploadedReceipt({
              id: `rescan-${Date.now()}-${rIdx}-${pIdx}`,
              post_date: part.ocr.post_date,
              statement_month: photo.statement_month || null,
              card_id: card ? card.id : null,
              last_four: part.ocr.last_four,
              vendor: part.ocr.vendor,
              amount: part.ocr.amount,
              job_id: photo.job_id,
              cost_code_id: photo.cost_code_id,
              equipment_number: photo.equipment_number || null,
              receipt_image: part.displayDataUrl
            });
            if (merged) {
              if (!merged.employee_id && photo.employee_id) merged.employee_id = photo.employee_id;
              touched.push(merged);
            }
          });
        });

        const syncRes = await persistBatchStatementLines(touched, deletedIds, msg => {
          if (prog) prog.textContent = msg;
        });

        renderAll();
        const failSuffix = failedCount > 0 ? ` (${failedCount} skipped/error)` : '';
        if (syncRes && !syncRes.ok) {
          showSimpleToast(`Rescanned ${scannedRecords.length} Photo(s), but cloud sync had warnings${failSuffix}`, true);
        } else {
          showSimpleToast(`Rescanned ${scannedRecords.length} Photo(s)${failSuffix}`, failedCount > 0);
        }
      } catch (err) {
        console.warn('[Receipts] Bulk rescan error:', err);
        showSimpleToast(`Bulk rescan failed: ${err?.message || 'Unexpected error'}`, true);
      } finally {
        bulkOperationInFlight = false;
        if (prog) prog.classList.add('hidden');
        if (btn) btn.disabled = false;
      }
    }

    async function rescanSingleExistingReceipt(itemId) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item || !item.receipt_image) return;
      if (typeof window.isReceiptItemReadOnly === 'function' && window.isReceiptItemReadOnly(item)) {
        showSimpleToast('This receipt is read-only and cannot be rescanned.', true);
        return;
      }

      const savedImg = item.receipt_image;
      const savedJob = item.job_id;
      const savedCc = item.cost_code_id;
      const savedEquip = item.equipment_number || null;
      const savedStmtMonth = item.statement_month || null;
      const savedEmpId = item.employee_id || null;

      const modalBody = document.getElementById('modalBody');
      if (modalBody) {
        modalBody.innerHTML = `<div class="p-6 text-center text-indigo-300 font-bold animate-pulse">Running Gemini 4 Hydrogen Blind OCR & re-comparing against statement lines...</div>`;
      }

      const prevBulk = bulkOperationInFlight;
      bulkOperationInFlight = true;
      let media = null;
      try {
        media = await loadExistingReceiptImageToMedia(savedImg);
        if (!media || !media.ok) {
          closeModal();
          showSimpleToast(media?.error || 'Could not decode receipt image', true);
          return;
        }

        const ocr = await extractReceiptOcrStrict(media);
        if (media.sourceCanvas) {
          releaseCanvas(media.sourceCanvas);
          media.sourceCanvas = null;
        }
        if (ocr.errorReason) {
          if (typeof viewReceiptModal === 'function') viewReceiptModal(itemId);
          showSimpleToast(ocr.errorReason, true);
          return;
        }

        const touched = [];
        const deletedIds = [];
        if (item.is_statement_row || item.reconciled_with_statement) {
          detachReceiptFromStatementRow(item);
          touched.push(item);
        } else {
          state.statementLines = state.statementLines.filter(x => x.id !== itemId);
          deletedIds.push(itemId);
        }

        const knownSet = getKnownCardSet(state.cards);
        const card = ocr.last_four
          ? (typeof window.findPreferredCardByLast4 === 'function'
              ? window.findPreferredCardByLast4(ocr.last_four, savedEmpId || activeCrewEmployeeId || null)
              : state.cards.find(c => c.last_four === ocr.last_four))
          : null;
        const ocrRaw = {
          vendor: ocr.vendor || null,
          amount: (ocr.amount !== null && ocr.amount !== undefined) ? ocr.amount : null,
          post_date: ocr.post_date || null,
          last_four: ocr.last_four || null,
          cardAutoFilled: false,
          errorReason: ocr.errorReason || null
        };
        const reasons = computeReceiptReviewReasons({
          ocrRaw,
          finalFields: { vendor: ocr.vendor, amount: ocr.amount, post_date: ocr.post_date, last_four: ocr.last_four },
          manuallyEditedFields: [],
          errorReason: ocr.errorReason || null,
          cardAutoFilled: false,
          cardsList: state.cards,
          knownSet
        });
        const reviewStatus = reasons.length > 0 ? (currentRole === 'admin' ? 'approved' : 'pending') : 'none';
        const updatedItem = integrateUploadedReceipt({
          id: 'rcpt-single-' + Date.now(),
          post_date: ocr.post_date,
          statement_month: savedStmtMonth,
          card_id: card ? card.id : null,
          last_four: ocr.last_four,
          vendor: ocr.vendor,
          amount: ocr.amount,
          job_id: savedJob,
          cost_code_id: savedCc,
          equipment_number: savedEquip,
          receipt_image: media.displayDataUrl,
          ocr_raw_snapshot: ocrRaw,
          manual_entry_fields: reasons,
          admin_review_status: reviewStatus,
          uploaded_by_employee_id: savedEmpId || activeCrewEmployeeId || window.currentLoggedInEmployee?.id || null
        });
        if (updatedItem) {
          if (!updatedItem.employee_id && savedEmpId) updatedItem.employee_id = savedEmpId;
          touched.push(updatedItem);
        }

        renderAll();
        closeModal();
        const syncRes = await persistBatchStatementLines(touched, deletedIds);
        if (syncRes && syncRes.ok) {
          if (media.recovered) await deleteReceiptStorageFile(savedImg);
          showSimpleToast(media.recovered ? 'Recovered HEIC & Rescanned (4 Hydrogen)!' : 'Blind OCR Rescan Complete (4 Hydrogen)', false);
        } else {
          showSimpleToast('Rescanned locally, but cloud sync failed — photo preserved safely', true);
        }
      } catch (err) {
        console.warn('[Receipts] Single rescan error:', err);
        if (typeof viewReceiptModal === 'function') viewReceiptModal(itemId);
        showSimpleToast(`Rescan failed: ${err?.message || 'Unexpected error'}`, true);
      } finally {
        if (media && media.sourceCanvas) {
          releaseCanvas(media.sourceCanvas);
          media.sourceCanvas = null;
        }
        bulkOperationInFlight = prevBulk;
      }
    }

    async function splitExistingReceiptModal(itemId) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item || !item.receipt_image) return;
      if (typeof window.isReceiptItemReadOnly === 'function' && window.isReceiptItemReadOnly(item)) {
        showSimpleToast('This receipt is read-only and cannot be split.', true);
        return;
      }

      const originalImg = item.receipt_image;
      const savedEquip = item.equipment_number || null;
      const savedStmtMonth = item.statement_month || null;
      const savedEmpId = item.uploaded_by_employee_id || item.employee_id || null;
      const modalBody = document.getElementById('modalBody');
      if (modalBody) {
        modalBody.innerHTML = `<div class="p-6 text-center text-indigo-300 font-bold animate-pulse">Detecting multiple receipts via Gemini 4 Hydrogen, cropping, and scanning each individually...</div>`;
      }

      const prevBulk = bulkOperationInFlight;
      bulkOperationInFlight = true;
      let processed = null;
      try {
        processed = await loadExistingReceiptImageToMedia(originalImg);
        if (!processed || !processed.ok) {
          closeModal();
          showSimpleToast(processed?.error || 'Could not decode receipt image', true);
          return;
        }
        processed.isMultiPagePdf = false;

        const splitResults = await splitAndScanReceipts(processed);
        if (processed.sourceCanvas) {
          releaseCanvas(processed.sourceCanvas);
          processed.sourceCanvas = null;
        }
        if (splitResults.length === 1 && splitResults[0].ocr.errorReason) {
          if (typeof viewReceiptModal === 'function') viewReceiptModal(itemId);
          showSimpleToast(splitResults[0].ocr.errorReason, true);
          return;
        }

        const touched = [];
        const deletedIds = [];

        if (item.is_statement_row || item.reconciled_with_statement) {
          detachReceiptFromStatementRow(item);
          touched.push(item);
        } else {
          state.statementLines = state.statementLines.filter(x => x.id !== itemId);
          deletedIds.push(itemId);
        }

        const knownSet = getKnownCardSet(state.cards);
        splitResults.forEach((part, idx) => {
          const card = part.ocr.last_four
            ? (typeof window.findPreferredCardByLast4 === 'function'
                ? window.findPreferredCardByLast4(part.ocr.last_four, savedEmpId || activeCrewEmployeeId || null)
                : state.cards.find(c => c.last_four === part.ocr.last_four))
            : null;
          const ocrRaw = {
            vendor: part.ocr.vendor || null,
            amount: (part.ocr.amount !== null && part.ocr.amount !== undefined) ? part.ocr.amount : null,
            post_date: part.ocr.post_date || null,
            last_four: part.ocr.last_four || null,
            cardAutoFilled: false,
            errorReason: part.ocr.errorReason || null
          };
          const reasons = computeReceiptReviewReasons({
            ocrRaw,
            finalFields: { vendor: part.ocr.vendor, amount: part.ocr.amount, post_date: part.ocr.post_date, last_four: part.ocr.last_four },
            manuallyEditedFields: [],
            errorReason: part.ocr.errorReason || null,
            cardAutoFilled: false,
            cardsList: state.cards,
            knownSet
          });
          const reviewStatus = reasons.length > 0 ? (currentRole === 'admin' ? 'approved' : 'pending') : 'none';
          const created = integrateUploadedReceipt({
            id: `split-${Date.now()}-${idx}`,
            post_date: part.ocr.post_date,
            statement_month: savedStmtMonth,
            card_id: card ? card.id : null,
            last_four: part.ocr.last_four,
            vendor: part.ocr.vendor,
            amount: part.ocr.amount,
            job_id: item.job_id,
            cost_code_id: item.cost_code_id,
            equipment_number: savedEquip,
            receipt_image: part.displayDataUrl,
            ocr_raw_snapshot: ocrRaw,
            manual_entry_fields: reasons,
            admin_review_status: reviewStatus,
            uploaded_by_employee_id: savedEmpId || activeCrewEmployeeId || window.currentLoggedInEmployee?.id || null
          });
          if (created) {
            if (!created.employee_id && savedEmpId) created.employee_id = savedEmpId;
            touched.push(created);
          }
        });

        closeModal();
        renderAll();
        const syncRes = await persistBatchStatementLines(touched, deletedIds);
        if (syncRes && syncRes.ok) {
          if (splitResults.length > 1) await deleteReceiptStorageFile(originalImg);
          showSimpleToast(splitResults.length > 1 ? `Split into ${splitResults.length} Receipts` : 'Rescanned Receipt', false);
        } else {
          showSimpleToast('Split completed locally, but cloud sync failed — original photo preserved safely', true);
        }
      } catch (err) {
        console.warn('[Receipts] Split receipt error:', err);
        if (typeof viewReceiptModal === 'function') viewReceiptModal(itemId);
        showSimpleToast(`Split failed: ${err?.message || 'Unexpected error'}`, true);
      } finally {
        if (processed && processed.sourceCanvas) {
          releaseCanvas(processed.sourceCanvas);
          processed.sourceCanvas = null;
        }
        bulkOperationInFlight = prevBulk;
      }
    }

    // =========================================================================
    // 7. STATEMENT CSV IMPORTER
    //    - Strictly prioritizes Transaction Date over Posted Date
    //    - Debit = positive charge (+), Credit = negative refund/credit (-)
    //    - Manual statement_month tagging + duplicate protection
    // =========================================================================
    function parseStrictDateCell(str) {
      if (!str) return null;
      const s = String(str).trim();
      let yrNum = 0;
      let moNum = 0;
      let dyNum = 0;
      let m = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?:\b|$|T|\s)/);
      if (m) {
        yrNum = parseInt(m[1], 10);
        moNum = parseInt(m[2], 10);
        dyNum = parseInt(m[3], 10);
      } else {
        m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:\b|$|\s)/);
        if (!m) return null;
        const yrStr = m[3].length === 2 ? (parseInt(m[3], 10) > 50 ? '19' : '20') + m[3] : m[3];
        yrNum = parseInt(yrStr, 10);
        moNum = parseInt(m[1], 10);
        dyNum = parseInt(m[2], 10);
      }
      if (yrNum < 1990 || yrNum > 2100 || moNum < 1 || moNum > 12 || dyNum < 1 || dyNum > 31) return null;
      const dt = new Date(Date.UTC(yrNum, moNum - 1, dyNum));
      if (dt.getUTCFullYear() !== yrNum || dt.getUTCMonth() !== (moNum - 1) || dt.getUTCDate() !== dyNum) return null;
      return `${String(yrNum).padStart(4, '0')}-${String(moNum).padStart(2, '0')}-${String(dyNum).padStart(2, '0')}`;
    }

    function parseStrictCurrencyCell(str) {
      if (str === null || str === undefined) return null;
      const s = String(str).trim();
      if (!s) return null;
      if (parseStrictDateCell(s)) return null;
      let isNeg = false;
      let clean = s;
      if (/^\(.*\)$/.test(clean)) { isNeg = true; clean = clean.slice(1, -1).trim(); }
      if (/\bCR$/i.test(clean)) { isNeg = true; clean = clean.replace(/\bCR$/i, '').trim(); }
      if (/^\s*\$?\s*-/.test(clean)) {
        isNeg = true;
        clean = clean.replace(/^\s*\$?\s*-\s*/, '').trim();
      } else if (clean.endsWith('-')) {
        isNeg = true;
        clean = clean.slice(0, -1).trim();
      } else if (/^\s*\$?\s*\+/.test(clean)) {
        clean = clean.replace(/^\s*\$?\s*\+\s*/, '').trim();
      }
      clean = clean.replace(/[$,\s]/g, '');
      if (!/^\d+(\.\d{1,4})?$/.test(clean)) return null;
      const num = parseFloat(clean);
      if (isNaN(num)) return null;
      return isNeg ? -num : num;
    }
    window.parseStrictCurrencyCell = parseStrictCurrencyCell;

    function shiftIsoDateDays(isoDate, deltaDays) {
      const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!m) return null;
      const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(deltaDays || 0)));
      const y = String(dt.getUTCFullYear()).padStart(4, '0');
      const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
      const dy = String(dt.getUTCDate()).padStart(2, '0');
      return `${y}-${mo}-${dy}`;
    }

    function normalizeStatementVendorKey(vendor) {
      return String(vendor || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    }

    function isCardBillPaymentRow(vendor, category, transType) {
      const v = String(vendor || '').trim().toUpperCase();
      const cat = String(category || '').trim().toUpperCase();
      const typ = String(transType || '').trim().toUpperCase();
      if (typ === 'PAYMENT' || cat === 'PAYMENT') return true;
      return /\b(PAYMENT\s*[-–—]?\s*THANK\s*YOU|THANK\s*YOU\s*[-–—]?\s*PAYMENT|CAPITAL\s*ONE\s*(?:AUTO)?PAY|AUTOPAY\s*(?:PYMT|PMT|PAYMENT)?|AUTO[-\s]?PMT|ONLINE\s*(?:PAYMENT|PYMT|PMT)|MOBILE\s*(?:PAYMENT|PYMT|PMT)|ELECTRONIC\s*(?:PAYMENT|PYMT|PMT)|CREDIT\s*CARD\s*PAYMENT|PAYMENT\s*RECEIVED|AUTOMATIC\s*PAYMENT|ACH\s*(?:PAYMENT|PYMT|PMT)|WEB\s*(?:PAYMENT|PYMT|PMT)|CHECK\s*PAYMENT|CRCARDPMT|EPAYMENT|BILL\s*PAY(?:MENT)?)\b/i.test(v);
    }

    async function handleStatementImport(event) {
      const inputEl = event.target;
      const files = Array.from(inputEl?.files || []);
      if (!files.length) return;
      if (!isOnline || !supabaseClient) {
        try { inputEl.value = ''; } catch (e) {}
        showSimpleToast('Internet connection required to import bank statement CSVs.', true);
        return;
      }

      const assignedStatementMonth = getSelectedStatementUploadMonth();
      if (!assignedStatementMonth) {
        try { inputEl.value = ''; } catch (e) {}
        showSimpleToast('Select a Statement Month and Year before uploading a CSV', true);
        return;
      }

      const snapshotLines = state.statementLines.map(x => ({
        ...x,
        manual_entry_fields: Array.isArray(x.manual_entry_fields) ? [...x.manual_entry_fields] : [],
        rejected_receipt_history: Array.isArray(x.rejected_receipt_history) ? [...x.rejected_receipt_history] : []
      }));
      bulkOperationInFlight = true;
      let added = 0;
      let skippedDuplicates = 0;
      let skippedPayments = 0;
      let backfilledCards = 0;
      let refundCount = 0;
      const newlyAdded = [];
      const backfilledLines = [];

      try {
        const knownSet = getKnownCardSet(state.cards);

        for (const file of files) {
          const rawText = await file.text();
          const cleanText = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
          const firstLine = cleanText.split('\n').find(l => l.trim().length > 0) || '';
          if (!firstLine) continue;

          const delimiter = firstLine.includes('\t') ? '\t' : (firstLine.split(';').length > firstLine.split(',').length ? ';' : ',');
          const rows = typeof window.parseCsvRecords === 'function'
            ? window.parseCsvRecords(cleanText, delimiter)
            : cleanText.split('\n').map(l => l.trim()).filter(Boolean).map(l => splitCsvRow(l, delimiter));
          if (!rows.length) continue;

          let headerIdx = -1;
          let colMap = { transDate: -1, postDate: -1, date: -1, card: -1, vendor: -1, amount: -1, debit: -1, credit: -1, category: -1, type: -1 };

          for (let r = 0; r < Math.min(10, rows.length); r++) {
            const lowerCols = rows[r].map(c => c.toLowerCase());
            const hasDate = lowerCols.some(c => c.includes('date') || c.includes('post'));
            const hasAmt = lowerCols.some(c => c.includes('amount') || c.includes('total') || c.includes('debit') || c.includes('credit') || c.includes('charge'));
            if (hasDate || hasAmt) {
              headerIdx = r;
              lowerCols.forEach((col, idx) => {
                if (colMap.transDate === -1 && (col.includes('transaction date') || col.includes('trans date') || col.includes('trans. date') || col.includes('purchase date'))) colMap.transDate = idx;
                if (colMap.postDate === -1 && (col.includes('posted date') || col.includes('post date'))) colMap.postDate = idx;
                if (colMap.date === -1 && col === 'date') colMap.date = idx;
                if (
                  colMap.card === -1 &&
                  (col.includes('card') || col.includes('last 4') || col.includes('last four') || col.includes('account') || col.includes('acct')) &&
                  !/(member|holder|name|type|status|issuer|network)/.test(col)
                ) colMap.card = idx;
                if (colMap.vendor === -1 && (col.includes('vendor') || col.includes('merchant') || col.includes('description') || col.includes('payee') || col.includes('memo'))) colMap.vendor = idx;
                if (colMap.debit === -1 && col.includes('debit')) colMap.debit = idx;
                if (colMap.credit === -1 && col.includes('credit') && !col.includes('card')) colMap.credit = idx;
                if (colMap.amount === -1 && (col.includes('amount') || col.includes('total') || col.includes('charge')) && !col.includes('debit') && !col.includes('credit')) colMap.amount = idx;
                if (colMap.category === -1 && col.includes('category')) colMap.category = idx;
                if (colMap.type === -1 && (col === 'type' || col.includes('trans type') || col.includes('transaction type'))) colMap.type = idx;
              });
              // Fallback to generic "name" column only if no specific merchant/description header existed and it isn't cardholder/employee name
              if (colMap.vendor === -1) {
                const nameIdx = lowerCols.findIndex(col =>
                  col.includes('name') && !/(cardholder|employee|user|account|card|member)/.test(col)
                );
                if (nameIdx >= 0) colMap.vendor = nameIdx;
              }
              // Always prefer Transaction Date over Posted Date regardless of column order
              if (colMap.transDate >= 0) {
                colMap.date = colMap.transDate;
              } else if (colMap.date === -1) {
                const otherDateIdx = lowerCols.findIndex((c, idx) => c.includes('date') && idx !== colMap.postDate);
                colMap.date = otherDateIdx >= 0 ? otherDateIdx : colMap.postDate;
              }
              break;
            }
          }

          const startRow = headerIdx >= 0 ? headerIdx + 1 : 0;
          const hasSplitDebitCredit = (colMap.debit >= 0 && colMap.credit >= 0);
          const stagingRows = [];

          for (let i = startRow; i < rows.length; i++) {
            const cols = rows[i];
            if (cols.length < 2) continue;

            // Pull Transaction Date first; only fall back to Posted Date if Transaction Date cell is blank
            let txnDate = colMap.date >= 0 ? parseStrictDateCell(cols[colMap.date]) : null;
            if (!txnDate && colMap.postDate >= 0 && colMap.postDate !== colMap.date) {
              txnDate = parseStrictDateCell(cols[colMap.postDate]);
            }
            if (!txnDate) {
              for (let c = 0; c < cols.length; c++) {
                if (c === colMap.postDate) continue;
                const d = parseStrictDateCell(cols[c]);
                if (d) { txnDate = d; break; }
              }
            }

            let vendor = colMap.vendor >= 0 ? cols[colMap.vendor] : null;
            const category = colMap.category >= 0 ? cols[colMap.category] : '';
            const transType = colMap.type >= 0 ? cols[colMap.type] : '';
            let last4 = null;

            if (colMap.card >= 0 && cols[colMap.card]) {
              const rawCardCell = cols[colMap.card].trim();
              const digits = rawCardCell.replace(/\D/g, '');
              if (digits.length >= 4) last4 = digits.slice(-4);
              else if (digits.length >= 1 && digits.length <= 3 && !/[a-zA-Z]/.test(rawCardCell) && !rawCardCell.includes('.')) {
                last4 = digits.padStart(4, '0');
              }
            }

            if (!vendor) {
              for (let c = 0; c < cols.length; c++) {
                if (c === colMap.date || c === colMap.transDate || c === colMap.postDate || c === colMap.card || c === colMap.amount || c === colMap.debit || c === colMap.credit) continue;
                const cell = cols[c];
                if (!cell || parseStrictDateCell(cell) || parseStrictCurrencyCell(cell) !== null) continue;
                if (/[a-zA-Z]{2,}/.test(cell)) { vendor = cell; break; }
              }
            }

            if (isCardBillPaymentRow(vendor, category, transType)) {
              skippedPayments++;
              continue;
            }

            // Sign convention: Debit = positive charge (+), Credit = negative refund/credit (-)
            let amount = null;
            let fromSplitCols = false;

            if (hasSplitDebitCredit) {
              const dVal = parseStrictCurrencyCell(cols[colMap.debit]);
              const cVal = parseStrictCurrencyCell(cols[colMap.credit]);
              if (dVal !== null && Math.abs(dVal) > 0) { amount = Math.abs(dVal); fromSplitCols = true; }
              else if (cVal !== null && Math.abs(cVal) > 0) { amount = -Math.abs(cVal); fromSplitCols = true; }
            }

            if (amount === null && colMap.amount >= 0) {
              amount = parseStrictCurrencyCell(cols[colMap.amount]);
            } else if (amount === null && colMap.debit >= 0) {
              const dVal = parseStrictCurrencyCell(cols[colMap.debit]);
              if (dVal !== null && Math.abs(dVal) > 0) { amount = Math.abs(dVal); fromSplitCols = true; }
            } else if (amount === null && colMap.credit >= 0) {
              const cVal = parseStrictCurrencyCell(cols[colMap.credit]);
              if (cVal !== null && Math.abs(cVal) > 0) { amount = -Math.abs(cVal); fromSplitCols = true; }
            }

            if (amount === null) {
              for (let c = cols.length - 1; c >= 0; c--) {
                if (c === colMap.date || c === colMap.transDate || c === colMap.postDate || c === colMap.card || c === colMap.vendor) continue;
                const rawCell = String(cols[c] || '').trim();
                // Require explicit monetary formatting so bare MCC codes (e.g. 5812) or ref numbers are never parsed as dollar amounts
                if (!/[.$()]|\bCR\b/i.test(rawCell)) continue;
                const a = parseStrictCurrencyCell(rawCell);
                if (a !== null && Math.abs(a) > 0) { amount = a; break; }
              }
            }

            if (!last4 && colMap.card === -1) {
              for (let c = 0; c < cols.length; c++) {
                if (c === colMap.date || c === colMap.transDate || c === colMap.postDate || c === colMap.amount || c === colMap.debit || c === colMap.credit || c === colMap.vendor) continue;
                const cell = (cols[c] || '').trim();
                if (!cell || parseStrictDateCell(cell) || cell.includes('.') || cell.includes('#') || /[a-zA-Z]/.test(cell)) continue;
                const d = cell.replace(/\D/g, '');
                if (d.length === 4 || (d.length >= 12 && d.length <= 19)) { last4 = d.slice(-4); break; }
                if (d.length >= 1 && d.length <= 3) {
                  const padded = d.padStart(4, '0');
                  if (isKnownRosterCard(padded, knownSet)) { last4 = padded; break; }
                }
              }
            }

            if (last4 && isStoreNumberFromVendor(last4, vendor, knownSet)) last4 = null;
            if (amount === null && !txnDate) continue;

            stagingRows.push({ rowIndex: i, txnDate, vendor, last4, amount, fromSplitCols, transType });
          }

          // Auto-detect single-column banks that export charges as negative numbers and flip to positive
          const singleColAmts = stagingRows.filter(r => !r.fromSplitCols && r.amount !== null && r.amount !== 0);
          const isExplicitChargeType = (t) => /(sale|purchase|debit|charge)/i.test(t || '') && !/(refund|return|credit)/i.test(t || '');
          const isExplicitRefundType = (t) => /(refund|return|credit)/i.test(t || '') && !/(sale|purchase|debit|charge)/i.test(t || '');
          const explicitChargeNeg = singleColAmts.filter(r => r.amount < 0 && isExplicitChargeType(r.transType)).length;
          const explicitChargePos = singleColAmts.filter(r => r.amount > 0 && isExplicitChargeType(r.transType)).length;
          const nonRefundRows = singleColAmts.filter(r => !isExplicitRefundType(r.transType));
          const negNonRefund = nonRefundRows.filter(r => r.amount < 0).length;
          const posNonRefund = nonRefundRows.filter(r => r.amount > 0).length;
          const invertSingleColSigns =
            (explicitChargeNeg > 0 && explicitChargePos === 0) ||
            (nonRefundRows.length >= 3 && negNonRefund > posNonRefund && (negNonRefund / nonRefundRows.length) >= 0.75);

          // Build per-file existing statement slots (including unloaded archived months in Supabase) for occurrence-accurate duplicate protection
          const loadedStatementIds = new Set();
          const existingSlots = state.statementLines
            .filter(s => s.is_statement_row || s.reconciled_with_statement)
            .map(s => {
              if (s.id) loadedStatementIds.add(String(s.id));
              return {
                line: s,
                isArchivedOnly: false,
                date: normalizeOcrDate(s.post_date) || '',
                amtKey: (s.amount !== null && s.amount !== undefined) ? Number(s.amount).toFixed(2) : '',
                vendorKey: normalizeStatementVendorKey(s.vendor),
                last4: isStoreNumberFromVendor(s.last_four, s.vendor, knownSet) ? '' : (s.last_four || ''),
                claimed: false
              };
            });

          const validDates = stagingRows.map(r => r.txnDate).filter(Boolean).sort();
          if (validDates.length > 0 && supabaseClient && typeof window.fetchAllSupabaseRows === 'function') {
            const minQueryDate = shiftIsoDateDays(validDates[0], -1) || validDates[0];
            const maxQueryDate = shiftIsoDateDays(validDates[validDates.length - 1], 1) || validDates[validDates.length - 1];
            try {
              const { data: remoteRows, error: remoteErr } = await window.fetchAllSupabaseRows('statement_lines', {
                select: 'id, post_date, amount, vendor, last_four, card_id, is_statement_row, reconciled_with_statement, statement_month',
                filter: q => q.eq('is_statement_row', true).gte('post_date', minQueryDate).lte('post_date', maxQueryDate),
                orders: [{ column: 'post_date', ascending: true }]
              });
              if (!remoteErr && Array.isArray(remoteRows)) {
                for (const s of remoteRows) {
                  if (!s || !s.id || loadedStatementIds.has(String(s.id))) continue;
                  loadedStatementIds.add(String(s.id));
                  existingSlots.push({
                    line: s,
                    isArchivedOnly: true,
                    date: normalizeOcrDate(s.post_date) || '',
                    amtKey: (s.amount !== null && s.amount !== undefined) ? Number(s.amount).toFixed(2) : '',
                    vendorKey: normalizeStatementVendorKey(s.vendor),
                    last4: isStoreNumberFromVendor(s.last_four, s.vendor, knownSet) ? '' : (s.last_four || ''),
                    claimed: false
                  });
                }
              }
            } catch (archErr) {
              console.warn('[Receipts] Archived duplicate check skipped (offline/network):', archErr);
            }
          }

          for (const r of stagingRows) {
            let finalAmt = r.amount;
            if (finalAmt !== null && !r.fromSplitCols) {
              if (invertSingleColSigns) finalAmt = -finalAmt;
              if (/\b(refund|return|credit)\b/i.test(r.transType || '') && !/credit\s*card/i.test(r.transType || '')) {
                finalAmt = -Math.abs(finalAmt);
              }
            }

            const dateKey = r.txnDate || '';
            const amtKey = (finalAmt !== null && finalAmt !== undefined) ? Number(finalAmt).toFixed(2) : '';
            const vendorUpper = r.vendor ? r.vendor.toUpperCase() : null;
            const vendorKey = normalizeStatementVendorKey(vendorUpper);
            const cardKey = r.last4 || '';

            // 1-to-1 slot match: skips overlapping re-imports while preserving genuine same-day duplicate charges
            let dupSlot = existingSlots.find(slot =>
              !slot.claimed &&
              slot.date === dateKey &&
              slot.amtKey === amtKey &&
              slot.vendorKey === vendorKey &&
              slot.last4 === cardKey
            );
            if (!dupSlot && cardKey) {
              dupSlot = existingSlots.find(slot =>
                !slot.claimed &&
                slot.date === dateKey &&
                slot.amtKey === amtKey &&
                slot.vendorKey === vendorKey &&
                !slot.last4
              );
            }

            if (dupSlot) {
              dupSlot.claimed = true;
              skippedDuplicates++;
              // Backfill missing card # on loaded rows (never mutate/upsert partial archived projections)
              if (!dupSlot.isArchivedOnly && !dupSlot.line.last_four && cardKey) {
                dupSlot.line.last_four = cardKey;
                const matchedCard = typeof window.findPreferredCardByLast4 === 'function'
                  ? window.findPreferredCardByLast4(cardKey)
                  : state.cards.find(c => c.last_four === cardKey);
                if (matchedCard) dupSlot.line.card_id = matchedCard.id;
                if (dupSlot.line.reconciled_with_statement) dupSlot.line.ocr_last_four = cardKey;
                refreshItemStatus(dupSlot.line, knownSet);
                backfilledLines.push(dupSlot.line);
                backfilledCards++;
              }
              continue;
            }

            if (finalAmt !== null && finalAmt < 0) refundCount++;

            const card = r.last4
              ? (typeof window.findPreferredCardByLast4 === 'function'
                  ? window.findPreferredCardByLast4(r.last4)
                  : state.cards.find(c => c.last_four === r.last4))
              : null;
            const rowObj = {
              id: `stmt-${Date.now()}-${added}-${r.rowIndex}`,
              post_date: r.txnDate,
              statement_month: assignedStatementMonth,
              card_id: card ? card.id : null,
              last_four: r.last4,
              vendor: vendorUpper,
              amount: finalAmt,
              is_statement_row: true,
              reconciled_with_statement: false,
              status: 'missing',
              job_id: null,
              cost_code_id: null,
              equipment_number: null,
              receipt_image: null,
              created_at: new Date().toISOString()
            };
            state.statementLines.push(rowObj);
            newlyAdded.push(rowObj);
            added++;
          }
        }

        const scrubbed = scrubBogusStatementCardNumbers(state.statementLines, state.cards);
        const { matchedItems, removedIds } = reconcileAllExistingItems();
        const syncRes = await persistBatchStatementLines([...newlyAdded, ...backfilledLines, ...scrubbed, ...matchedItems], removedIds);
        if (!syncRes || !syncRes.ok) {
          state.statementLines = snapshotLines;
          await persistStateToIndexedDb();
          renderAll();
          showSimpleToast(`Cloud sync failed (${syncRes?.firstError || 'network error'}) — statement import reverted safely. Retry when online.`, true);
          return;
        }
        openAdminPage('reconcile');

        const monthLabel = formatStatementMonthLabel(assignedStatementMonth);
        const summaryParts = [`Imported ${added} New Line${added === 1 ? '' : 's'} (${monthLabel})`];
        if (refundCount > 0) summaryParts.push(`${refundCount} Refund${refundCount === 1 ? '' : 's'}`);
        if (skippedDuplicates > 0) summaryParts.push(`Skipped ${skippedDuplicates} Duplicate${skippedDuplicates === 1 ? '' : 's'}`);
        if (backfilledCards > 0) summaryParts.push(`Fixed ${backfilledCards} Card #${backfilledCards === 1 ? '' : 's'}`);
        if (skippedPayments > 0) summaryParts.push(`Skipped ${skippedPayments} Payment${skippedPayments === 1 ? '' : 's'}`);
        showSimpleToast(summaryParts.join(' • '), added === 0 && backfilledCards === 0);
      } catch (err) {
        state.statementLines = snapshotLines;
        await persistStateToIndexedDb().catch(() => {});
        console.warn('[Receipts] Statement CSV import error:', err);
        showSimpleToast(`Statement import failed: ${err?.message || 'Invalid CSV file'}`, true);
      } finally {
        bulkOperationInFlight = false;
        try { inputEl.value = ''; } catch (e) {}
      }
    }

    async function handleReceiptBatchImport(event) {
      const inputEl = event.target;
      const files = Array.from(inputEl?.files || []).filter(f =>
        f && !f.name.startsWith('.') && (/\.(jpe?g|png|webp|heic|heif|pdf)$/i.test(f.name) || f.type.startsWith('image/') || f.type === 'application/pdf')
      );
      if (!files.length) return;

      const statusEl = document.getElementById('importBatchStatus');
      const totalFiles = files.length;
      const lowMem = isLowMemMobileDevice();
      const BATCH_SIZE = lowMem ? 2 : 4;
      const WORKER_COUNT = lowMem ? 1 : 3;

      const fileBatches = [];
      for (let i = 0; i < files.length; i += BATCH_SIZE) {
        fileBatches.push(files.slice(i, i + BATCH_SIZE));
      }

      let filesDone = 0;
      let filesProcessed = 0;
      let filesFailed = 0;
      let duplicatesSkipped = 0;
      const collectedParts = [];

      bulkOperationInFlight = true;
      try {
        if (statusEl) {
          statusEl.textContent = `Converting & fast-scanning 0 of ${totalFiles} file(s) (${BATCH_SIZE}× Gemini 4 Hydrogen)...`;
        }

        await runWorkerPool(fileBatches, WORKER_COUNT, async batch => {
          const decoded = await Promise.all(batch.map(async file => ({
            file,
            media: await processFileToDataUrl(file)
          })));

          try {
            const standardGroup = [];
            const pdfGroup = [];
            for (const entry of decoded) {
              if (!entry.media || !entry.media.ok) {
                filesFailed++;
                filesDone++;
                console.warn('[Batch Import] Skipped unreadable file:', entry.file.name, entry.media?.error);
                continue;
              }
              if (entry.media.isMultiPagePdf) pdfGroup.push(entry);
              else standardGroup.push(entry);
            }

            if (standardGroup.length > 0) {
              const batchResults = await batchScanReceiptsMultiImage(standardGroup.map(g => g.media));
              standardGroup.forEach((g, idx) => {
                releaseCanvas(g.media.sourceCanvas);
                g.media.sourceCanvas = null;
                const parts = batchResults[idx] || [];
                parts.forEach(part => collectedParts.push(part));
                filesProcessed++;
                filesDone++;
              });
            }

            for (const g of pdfGroup) {
              const ocr = await extractReceiptOcrStrict(g.media);
              releaseCanvas(g.media.sourceCanvas);
              g.media.sourceCanvas = null;
              collectedParts.push({ index: 1, totalSplit: 1, displayDataUrl: g.media.displayDataUrl, ocr });
              filesProcessed++;
              filesDone++;
            }

            if (statusEl) {
              statusEl.textContent = `Fast-scanned ${filesDone} of ${totalFiles} file(s) (${collectedParts.length} receipt(s) found)...`;
            }
          } finally {
            decoded.forEach(entry => {
              if (entry?.media?.sourceCanvas) {
                releaseCanvas(entry.media.sourceCanvas);
                entry.media.sourceCanvas = null;
              }
            });
          }
        });

        const touched = [];
        const batchOriginals = new Map();
        collectedParts.forEach((item, idx) => {
          if (item.ocr.amount !== null && item.ocr.post_date && item.ocr.last_four) {
            const dup = findPotentialDuplicateReceipt(item.ocr);
            if (dup && vendorSimilarityScore(item.ocr.vendor, dup.fields.vendor) >= 20 && dup.fields.date === item.ocr.post_date) {
              duplicatesSkipped++;
              return;
            }
          }

          const card = item.ocr.last_four
            ? (typeof window.findPreferredCardByLast4 === 'function'
                ? window.findPreferredCardByLast4(item.ocr.last_four)
                : state.cards.find(c => c.last_four === item.ocr.last_four))
            : null;
          const payload = {
            id: `batch-${Date.now()}-${idx}`,
            post_date: item.ocr.post_date,
            card_id: card ? card.id : null,
            last_four: item.ocr.last_four,
            vendor: item.ocr.vendor,
            amount: item.ocr.amount,
            job_id: null,
            cost_code_id: null,
            equipment_number: null,
            receipt_image: item.displayDataUrl,
            uploaded_by_employee_id: activeCrewEmployeeId || null
          };
          const integrated = integrateUploadedReceipt(payload);
          if (integrated) {
            touched.push(integrated);
            batchOriginals.set(integrated.id, { integrated, payload, ocr: item.ocr });
          }
        });

        const syncRes = await persistBatchStatementLines(touched, [], msg => {
          if (statusEl) statusEl.textContent = msg;
        });

        const failedSet = new Set(Array.isArray(syncRes?.failedIds) ? syncRes.failedIds : []);
        let queuedForRetry = 0;
        if (failedSet.size > 0) {
          if (!Array.isArray(state.offlineQueue)) state.offlineQueue = [];
          for (const failId of failedSet) {
            const rec = batchOriginals.get(failId);
            if (!rec) continue;
            const item = rec.integrated;
            if (item && !item.is_statement_row) {
              state.statementLines = state.statementLines.filter(s => s.id !== failId);
            }
            const errMsg = syncRes?.errors?.[failId] || syncRes?.firstError || 'Queued for retry after weak signal.';
            state.offlineQueue.push({
              id: `OFF_BATCH_${Date.now()}_${queuedForRetry}_${Math.random().toString(36).slice(2, 6)}`,
              post_date: rec.payload.post_date || null,
              card_id: rec.payload.card_id || null,
              last_four: rec.payload.last_four || null,
              vendor: rec.payload.vendor || null,
              amount: rec.payload.amount ?? null,
              job_id: rec.payload.job_id || null,
              cost_code_id: rec.payload.cost_code_id || null,
              equipment_number: rec.payload.equipment_number || null,
              receipt_image: rec.payload.receipt_image,
              uploaded_by_employee_id: activeCrewEmployeeId || null,
              owner_employee_id: activeCrewEmployeeId || null,
              owner_role: currentRole || 'admin',
              ocr_done: Boolean(rec.ocr && !rec.ocr.errorReason),
              ocr_raw_snapshot: rec.ocr ? {
                vendor: rec.ocr.vendor || null,
                amount: rec.ocr.amount ?? null,
                post_date: rec.ocr.post_date || null,
                last_four: rec.ocr.last_four || null,
                cardAutoFilled: false,
                errorReason: rec.ocr.errorReason || null
              } : null,
              last_error: /timed out|timeout|network|offline|failed to fetch|load failed/i.test(errMsg) ? null : errMsg,
              queued_at: new Date().toISOString()
            });
            queuedForRetry++;
          }
          await persistStateToIndexedDb();
        }

        const totalAdded = collectedParts.length - duplicatesSkipped;
        const syncedCount = Math.max(0, totalAdded - queuedForRetry);
        const notes = [];
        if (queuedForRetry > 0) notes.push(`${queuedForRetry} queued offline for auto-retry`);
        if (duplicatesSkipped > 0) notes.push(`${duplicatesSkipped} duplicate(s) skipped`);
        if (filesFailed > 0) notes.push(`${filesFailed} unreadable skipped`);
        const suffix = notes.length > 0 ? ` (${notes.join(', ')})` : '';

        if (statusEl) {
          statusEl.textContent = `Completed: Synced ${syncedCount} of ${totalAdded} receipt(s) from ${filesProcessed} file(s).${suffix}`;
        }
        openAdminPage('reconcile');
        showSimpleToast(
          queuedForRetry > 0
            ? `Synced ${syncedCount}, Queued ${queuedForRetry} Offline${duplicatesSkipped ? ` • ${duplicatesSkipped} dup` : ''}`
            : `Scanned ${syncedCount} Receipt(s)${suffix}`,
          filesFailed > 0 || queuedForRetry > 0
        );
      } catch (err) {
        console.warn('[Receipts] Batch import error:', err);
        if (statusEl) statusEl.textContent = `Batch import failed: ${err?.message || 'Unexpected error'}`;
        showSimpleToast(`Batch import failed: ${err?.message || 'Unexpected error'}`, true);
      } finally {
        bulkOperationInFlight = false;
        try { inputEl.value = ''; } catch (e) {}
      }
    }
