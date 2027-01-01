// =========================================================================
// ACT MASTER - RECEIPTS EXPORT & AUDIT BINDER (receipts-export.js)
// Sage 300 CRE CSV export (clean columns + optional Equipment_Number,
// no Sage_Emp_ID or image URL), Searchable Adobe Reader Side-by-Side
// Audit PDF, and One-Click Monthly Audit ZIP Binder (CSV + PDF + JPEGs)
// with Admin Closeout Confirmation, Monthly Missing-Receipt Snapshot,
// Ongoing Reminder Clearing, and 24-Hour Post-Export Alert Scheduling.
// Sign convention: Charges/Debits (+), Refunds/Credits (-).
// Filters strictly by manually assigned `statement_month` (YYYY-MM).
// Uses local vendored PDF-Lib & JSZip (`./vendor/`).
// Depends on globals from app-core.js, receipts-engine.js & receipts-ui.js.
// =========================================================================

    let selectedExportPeriod = 'ALL';
    let selectedExportScope = 'all'; // 'all' | 'complete'
    let exportJobInFlight = false;

    const externalScriptPromises = {};

    function ensureExternalScript(globalName, url) {
      if (window[globalName]) return Promise.resolve(window[globalName]);
      if (externalScriptPromises[globalName]) return externalScriptPromises[globalName];

      externalScriptPromises[globalName] = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = url;
        s.async = true;
        s.onload = () => {
          if (window[globalName]) {
            resolve(window[globalName]);
          } else {
            delete externalScriptPromises[globalName];
            s.remove();
            reject(new Error(`${globalName} loaded from ${url} but was not initialized.`));
          }
        };
        s.onerror = () => {
          delete externalScriptPromises[globalName];
          s.remove();
          reject(new Error(`Could not load local library ${globalName} (${url}). Refresh the app and try again.`));
        };
        document.head.appendChild(s);
      });

      return externalScriptPromises[globalName];
    }

    function ensurePdfLibLoaded() {
      return ensureExternalScript('PDFLib', './vendor/pdf-lib.min.js');
    }

    function ensureJsZipLoaded() {
      return ensureExternalScript('JSZip', './vendor/jszip.min.js');
    }

    function isSpecificStatementMonth(period) {
      return typeof period === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(period.trim());
    }

    // =========================================================================
    // 1. STATEMENT-MONTH FILTERING, METADATA RESOLUTION & FILENAME HELPERS
    // =========================================================================
    function getExportStatementMonthBucket(line) {
      const norm = typeof normalizeStatementMonth === 'function'
        ? normalizeStatementMonth(line?.statement_month)
        : (line?.statement_month && /^\d{4}-(0[1-9]|1[0-2])$/.test(String(line.statement_month).trim())
            ? String(line.statement_month).trim()
            : null);
      if (norm) return norm;
      if (line?.is_statement_row || line?.reconciled_with_statement) return 'UNASSIGNED';
      return 'UNLINKED_RECEIPTS';
    }

    function formatExportPeriodDisplay(period) {
      if (!period || period === 'ALL') return 'All Statement Months';
      if (period === 'UNASSIGNED') return 'Unassigned Statement Month';
      if (period === 'UNLINKED_RECEIPTS') return 'Unlinked Receipt Uploads';
      const nice = typeof formatStatementMonthLabel === 'function'
        ? formatStatementMonthLabel(period)
        : period;
      return `${nice} (${period})`;
    }

    function getAvailableExportPeriods() {
      const counts = new Map();
      let unassignedCount = 0;
      let unlinkedCount = 0;

      for (const l of (state.statementLines || [])) {
        const bucket = getExportStatementMonthBucket(l);
        if (bucket === 'UNASSIGNED') {
          unassignedCount++;
        } else if (bucket === 'UNLINKED_RECEIPTS') {
          unlinkedCount++;
        } else {
          counts.set(bucket, (counts.get(bucket) || 0) + 1);
        }
      }

      const unloadedArchive = typeof window.getUnloadedArchivedMonths === 'function'
        ? window.getUnloadedArchivedMonths()
        : [];
      const allMonthKeys = Array.from(new Set([...counts.keys(), ...unloadedArchive]))
        .sort((a, b) => b.localeCompare(a));

      const periods = allMonthKeys.map((ym) => {
        if (counts.has(ym)) {
          const count = counts.get(ym);
          return {
            value: ym,
            label: `${formatExportPeriodDisplay(ym)} — ${count} record${count === 1 ? '' : 's'}`,
            count
          };
        }
        return {
          value: ym,
          label: `${formatExportPeriodDisplay(ym)} — Archived (Loads on Select)`,
          count: 0,
          archived: true
        };
      });

      if (unlinkedCount > 0) {
        periods.push({
          value: 'UNLINKED_RECEIPTS',
          label: `Unlinked Receipt Uploads (${unlinkedCount})`,
          count: unlinkedCount
        });
      }
      if (unassignedCount > 0) {
        periods.push({
          value: 'UNASSIGNED',
          label: `Unassigned Statement Month (${unassignedCount})`,
          count: unassignedCount
        });
      }
      return periods;
    }

    function sanitizeFileSlug(str, maxLen = 28) {
      const clean = String(str || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
      return (clean || 'UNKNOWN').slice(0, maxLen);
    }

    function sanitizePdfText(str) {
      return String(str ?? '')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/[\u2013\u2014]/g, '-')
        .replace(/\u2022/g, '-')
        .replace(/\u2026/g, '...')
        .replace(/[^\x20-\x7E]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }

    function getFilteredExportEntries(period = selectedExportPeriod, scope = selectedExportScope) {
      const maps = buildReceiptsLookupMaps();
      const usedFilenames = new Map();
      const entries = [];

      for (const l of (state.statementLines || [])) {
        const statementMonthBucket = getExportStatementMonthBucket(l);
        if (period && period !== 'ALL' && statementMonthBucket !== period) continue;

        const adminStage = getReceiptVisualStage(l, true);
        if (scope === 'complete' && adminStage !== 'matched') continue;

        const fields = getResolvedDisplayFields(l);
        const card = fields.last4 ? maps.cardByLast4.get(fields.last4) : null;
        const emp = card ? maps.empById.get(card.assigned_employee_id) : null;
        const job = resolveJobFast(l.job_id, maps.jobById);
        const cc = resolveCostCodeFast(l.cost_code_id, maps.ccById);

        const sageJobNum = job ? (job.sage_job_number || (job.name.match(/^([0-9]{2,4}[\-][0-9A-Za-z]+)/)?.[1] || '')) : '';
        const sageCcNum = cc ? (cc.sage_cost_code || (cc.name.match(/^([0-9A-Za-z.\-]+)/)?.[1] || '')) : '';
        const equipmentNumber = l.equipment_number ? String(l.equipment_number).trim() : '';

        const exportStatus = adminStage === 'matched'
          ? 'COMPLETE'
          : adminStage === 'unlinked_ready'
            ? 'AWAITING_STATEMENT'
            : adminStage === 'linked_missing'
              ? 'LINKED_MISSING_INFO'
              : adminStage === 'unmatched_image'
                ? 'UNMATCHED_IMAGE'
                : 'UNMATCHED_STATEMENT';

        const amtNum = (fields.amount !== null && fields.amount !== undefined && !isNaN(Number(fields.amount)))
          ? Number(fields.amount)
          : null;

        const assignedMonth = (statementMonthBucket !== 'UNASSIGNED' && statementMonthBucket !== 'UNLINKED_RECEIPTS')
          ? statementMonthBucket
          : '';

        const dateSlug = fields.date || 'NO-DATE';
        const vendSlug = sanitizeFileSlug(fields.vendor || 'UNKNOWN', 24);
        const amtSlug = amtNum !== null
          ? (amtNum < 0 ? `NEG${Math.abs(amtNum).toFixed(2)}` : amtNum.toFixed(2))
          : 'NOAMT';
        const cardSlug = fields.last4 || 'NOCARD';
        const jobSlug = sanitizeFileSlug(job ? job.name : 'NOJOB', 22);
        const baseName = `${dateSlug}_${vendSlug}_${amtSlug}_${cardSlug}_${jobSlug}`;
        const seenCount = (usedFilenames.get(baseName) || 0) + 1;
        usedFilenames.set(baseName, seenCount);
        const archiveFileName = l.receipt_image
          ? `${baseName}${seenCount > 1 ? '_' + seenCount : ''}.jpg`
          : '';

        entries.push({
          line: l,
          fields,
          amtNum,
          statementMonth: assignedMonth,
          statementMonthBucket,
          adminStage,
          exportStatus,
          card,
          emp,
          job,
          cc,
          sageJobNum,
          sageCcNum,
          equipmentNumber,
          archiveFileName
        });
      }

      entries.sort((a, b) => {
        const da = a.fields.date || '9999-99-99';
        const db = b.fields.date || '9999-99-99';
        if (da !== db) return da.localeCompare(db);
        const va = String(a.fields.vendor || '');
        const vb = String(b.fields.vendor || '');
        if (va !== vb) return va.localeCompare(vb);
        return (a.amtNum || 0) - (b.amtNum || 0);
      });

      return entries;
    }

    function computeAuditTotals(entries) {
      let grossCharges = 0; // Positive sum of debits/charges
      let totalRefunds = 0; // Negative sum of refunds/credits
      let netTotal = 0;
      let grossCents = 0;
      let refundCents = 0;
      let netCents = 0;
      let withPhotos = 0;
      const stageCounts = { matched: 0, unlinked_ready: 0, linked_missing: 0, missing: 0, unmatched_image: 0 };
      const byEmployee = new Map();
      const byJob = new Map();

      for (const e of entries) {
        const amt = e.amtNum || 0;
        const cents = Math.round(amt * 100);
        if (cents >= 0) grossCents += cents;
        else refundCents += cents;
        netCents += cents;
        if (e.line.receipt_image) withPhotos++;
        stageCounts[e.adminStage] = (stageCounts[e.adminStage] || 0) + 1;

        const empKey = e.emp
          ? `${e.emp.full_name} (.... ${e.fields.last4 || '----'})`
          : (e.fields.last4 ? `Unassigned Card (.... ${e.fields.last4})` : 'No Card Assigned');
        const empStat = byEmployee.get(empKey) || { count: 0, totalCents: 0, total: 0 };
        empStat.count++;
        empStat.totalCents += cents;
        empStat.total = empStat.totalCents / 100;
        byEmployee.set(empKey, empStat);

        const jobKey = e.job ? e.job.name : 'Unassigned Job';
        const jobStat = byJob.get(jobKey) || { count: 0, totalCents: 0, total: 0 };
        jobStat.count++;
        jobStat.totalCents += cents;
        jobStat.total = jobStat.totalCents / 100;
        byJob.set(jobKey, jobStat);
      }

      return {
        grossCharges: grossCents / 100,
        totalRefunds: refundCents / 100,
        netTotal: netCents / 100,
        withPhotos,
        stageCounts,
        byEmployee,
        byJob
      };
    }

    function computeMonthMissingPreview(statementMonth) {
      const maps = buildReceiptsLookupMaps();
      const cardById = new Map();
      (state.cards || []).forEach(c => {
        if (c && c.id) cardById.set(String(c.id), c);
      });

      const byEmp = new Map();
      let totalMissingLines = 0;

      for (const l of (state.statementLines || [])) {
        if (!l || getExportStatementMonthBucket(l) !== statementMonth) continue;
        if (!l.is_statement_row) continue;
        if (l.receipt_image && String(l.receipt_image).trim().length > 0) continue;
        if (l.reconciled_with_statement === true) continue;
        if (l.discrepancy_dismissed === true) continue;

        totalMissingLines++;

        const card = (l.card_id && cardById.get(String(l.card_id))) ||
          (l.last_four ? maps.cardByLast4.get(String(l.last_four)) : null);
        const empId = card?.assigned_employee_id ? String(card.assigned_employee_id) : null;
        if (!empId) continue;

        const emp = maps.empById.get(empId);
        const stat = byEmp.get(empId) || {
          employeeId: empId,
          name: emp ? emp.full_name : empId,
          count: 0,
          totalCents: 0,
          total: 0
        };
        stat.count++;
        stat.totalCents += Math.round(Number(l.amount || 0) * 100);
        stat.total = stat.totalCents / 100;
        byEmp.set(empId, stat);
      }

      const list = Array.from(byEmp.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
      return {
        totalMissingLines,
        employeesWith2: list.filter(x => x.count === 2),
        employeesWith3Plus: list.filter(x => x.count >= 3),
        allMissingEmployees: list
      };
    }

    function getPeriodFileTag(period = selectedExportPeriod, scope = selectedExportScope) {
      const localToday = typeof window.getLocalIsoDate === 'function' ? window.getLocalIsoDate() : new Date().toLocaleDateString('en-CA');
      const pTag = period === 'ALL' ? `All_${localToday}` : period;
      return scope === 'complete' ? `${pTag}_CompleteOnly` : pTag;
    }

    function triggerBlobDownload(blob, fileName) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 15000);
    }

    // =========================================================================
    // 2. SAGE 300 CRE CSV BUILDER (CLEAN COLUMNS + FORMULA INJECTION PROTECTION)
    // =========================================================================
    function buildSageCsvText(entries) {
      const headers = [
        'Date',
        'Card_Last_4',
        'Employee',
        'Vendor',
        'Amount',
        'Status',
        'Sage_Job_Number',
        'Job_Name',
        'Sage_Cost_Code',
        'Cost_Code',
        'Equipment_Number',
        'Statement_Month'
      ];

      const csvText = (val) => {
        let s = String(val ?? '').replace(/[\r\n]+/g, ' ').trim();
        // Neutralize Excel / spreadsheet formula injection (=, +, -, @, tab) on text cells
        if (/^[=+\-@\t]/.test(s)) s = `'${s}`;
        return `"${s.replace(/"/g, '""')}"`;
      };

      const rows = entries.map(e => [
        csvText(e.fields.date || 'MISSING'),
        csvText(e.fields.last4 || 'MISSING'),
        csvText(e.emp ? e.emp.full_name : ''),
        csvText(e.fields.vendor || 'MISSING'),
        e.amtNum !== null ? e.amtNum.toFixed(2) : 'MISSING',
        csvText(e.exportStatus || ''),
        csvText(e.sageJobNum || ''),
        csvText(e.job ? e.job.name : 'MISSING'),
        csvText(e.sageCcNum || ''),
        csvText(e.cc ? e.cc.name : 'MISSING'),
        csvText(e.equipmentNumber || ''),
        csvText(e.statementMonth || '')
      ].join(','));

      return '\uFEFF' + [headers.join(','), ...rows].join('\r\n');
    }

    function getUnreviewedExportEntries(entries) {
      if (!Array.isArray(entries) || entries.length === 0) return [];
      return entries.filter(e => {
        const line = e?.line || e;
        if (!line) return false;
        if (typeof window.itemNeedsAdminReview === 'function') {
          return window.itemNeedsAdminReview(line);
        }
        const st = String(line.admin_review_status || 'none').toLowerCase();
        return st === 'pending' || st === 'rejected';
      });
    }
    window.getUnreviewedExportEntries = getUnreviewedExportEntries;

    function showExportBlockedByReviewModal(blockedEntries, exportLabel, periodKey = null) {
      const count = blockedEntries.length;
      const modal = document.getElementById('appModal');
      const titleEl = document.getElementById('modalTitle');
      const bodyEl = document.getElementById('modalBody');
      if (!modal || !titleEl || !bodyEl) {
        showSimpleToast(
          `${exportLabel} blocked: ${count} line${count === 1 ? '' : 's'} in this batch require Admin review/approval first.`,
          true
        );
        return;
      }

      const listHtml = blockedEntries.slice(0, 25).map(e => {
        const line = e.line || e;
        const fields = e.fields || (typeof getResolvedDisplayFields === 'function' ? getResolvedDisplayFields(line) : {
          vendor: line.vendor || line.ocr_vendor,
          amount: line.amount ?? line.ocr_amount,
          date: line.post_date || line.ocr_post_date,
          last4: line.last_four || line.ocr_last_four
        });
        const reasons = Array.isArray(line.manual_entry_fields) ? line.manual_entry_fields : [];
        const reasonStr = reasons.length > 0
          ? reasons.map(r => (typeof window.formatReviewReasonLabel === 'function' ? window.formatReviewReasonLabel(r) : r)).join(' • ')
          : (line.admin_review_status === 'rejected' ? 'Rejected — Awaiting Re-Upload' : 'Manual / Incomplete OCR');
        const amtStr = (fields.amount !== null && fields.amount !== undefined && typeof formatSignedCurrency === 'function')
          ? formatSignedCurrency(fields.amount)
          : '$0.00';
        const safeIdJs = escCoreJsArg(line.id);
        return `
          <button type="button" onclick="closeModal(); viewReceiptModal('${safeIdJs}');"
            class="w-full text-left p-2.5 rounded-xl bg-slate-950 hover:bg-slate-900 border border-amber-500/45 flex items-center justify-between gap-2 transition">
            <div class="min-w-0 flex-1">
              <div class="font-bold text-white truncate">${escCoreHtml(fields.vendor || 'Unknown Vendor')}</div>
              <div class="text-[10px] text-slate-400 font-mono">
                ${escCoreHtml(fields.date || 'No Date')}${fields.last4 ? ` • •••• ${escCoreHtml(fields.last4)}` : ''}${e.emp ? ` — ${escCoreHtml(e.emp.full_name)}` : ''}
              </div>
              <div class="text-[10px] text-amber-300 font-bold truncate mt-0.5">${escCoreHtml(reasonStr)}</div>
            </div>
            <div class="text-right shrink-0">
              <div class="font-mono font-extrabold text-amber-300 text-xs">${escCoreHtml(amtStr)}</div>
              <span class="text-[10px] text-sky-300 font-bold">Inspect →</span>
            </div>
          </button>
        `;
      }).join('');

      const overflowHtml = count > 25
        ? `<div class="text-[11px] text-slate-400 text-center">…and ${count - 25} more flagged line${count - 25 === 1 ? '' : 's'}.</div>`
        : '';
      const safePeriodJs = periodKey && periodKey !== 'ALL' ? `'${escCoreJsArg(periodKey)}'` : 'null';

      titleEl.textContent = `Export Blocked — Admin Review Required`;
      bodyEl.innerHTML = `
        <div class="space-y-3 text-xs">
          <div class="p-3 rounded-xl bg-amber-950/75 border border-amber-500/60 text-amber-100 leading-relaxed">
            <strong>${escCoreHtml(exportLabel)}</strong> cannot proceed because
            <strong class="text-amber-300">${count} statement line${count === 1 ? '' : 's'}</strong> in this selected batch still require individual Admin approval or rejection.
            <div class="text-[11px] text-amber-200/85 mt-1">Tap any line below to inspect and Approve or Reject it, or jump to the full Needs Review queue.</div>
          </div>

          <div class="space-y-1.5 max-h-64 overflow-y-auto custom-scroll pr-1">
            ${listHtml}
            ${overflowHtml}
          </div>

          <div class="flex gap-2 pt-1">
            <button type="button" onclick="closeModal()"
              class="flex-1 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold text-xs">
              Close
            </button>
            <button type="button" onclick="closeModal(); window.jumpToReceiptsNeedsReview && window.jumpToReceiptsNeedsReview(${safePeriodJs});"
              class="flex-1 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold text-xs shadow">
              Review Flagged (${count})
            </button>
          </div>
        </div>
      `;
      modal.classList.remove('hidden');
    }

    async function ensureArchivedMonthsLoadedForPeriod(period) {
      if (!isOnline || typeof supabaseClient === 'undefined' || !supabaseClient) return;
      const unloaded = typeof window.getUnloadedArchivedMonths === 'function'
        ? window.getUnloadedArchivedMonths()
        : [];
      if (!Array.isArray(unloaded) || unloaded.length === 0) return;

      if (!period || period === 'ALL') {
        if (typeof window.loadAllArchivedStatementMonths === 'function') {
          setExportProgressUi(`Loading ${unloaded.length} archived statement month(s)...`, true);
          try {
            await window.loadAllArchivedStatementMonths();
          } finally {
            setExportProgressUi('', false);
          }
        }
      } else if (unloaded.includes(period) && typeof window.loadArchivedStatementMonth === 'function') {
        setExportProgressUi(`Loading archived month ${period}...`, true);
        try {
          await window.loadArchivedStatementMonth(period);
        } finally {
          setExportProgressUi('', false);
        }
      }
    }

    async function exportReconciledCsv() {
      if (exportJobInFlight) return;
      await ensureArchivedMonthsLoadedForPeriod(selectedExportPeriod);
      const entries = getFilteredExportEntries(selectedExportPeriod, selectedExportScope);
      if (!entries.length) {
        showSimpleToast('No Records Match Selected Statement Month', true);
        return;
      }
      const blocked = getUnreviewedExportEntries(entries);
      if (blocked.length > 0) {
        showExportBlockedByReviewModal(blocked, 'Sage CSV Export', selectedExportPeriod);
        return;
      }
      const csvText = buildSageCsvText(entries);
      const tag = getPeriodFileTag(selectedExportPeriod, selectedExportScope);
      triggerBlobDownload(new Blob([csvText], { type: 'text/csv;charset=utf-8;' }), `ACT_Sage_Reconciled_${tag}.csv`);
      showSimpleToast(`Exported ${entries.length} Row(s) to CSV`, false);
    }

    // =========================================================================
    // 3. IMAGE BYTE FETCHER (FAST JPEG/PNG PASSTHROUGH + CANVAS FALLBACK)
    // =========================================================================
    function detectImageBytesFormat(u8) {
      if (!u8 || u8.length < 4) return 'unknown';
      if (u8[0] === 0xFF && u8[1] === 0xD8 && u8[2] === 0xFF) return 'jpg';
      if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4E && u8[3] === 0x47) return 'png';
      return 'other';
    }

    function safeReleaseExportCanvas(canvas) {
      if (typeof releaseCanvas === 'function') {
        releaseCanvas(canvas);
        return;
      }
      if (!canvas) return;
      try {
        canvas.width = 0;
        canvas.height = 0;
      } catch (e) {}
    }

    async function rasterizeImageUrlToJpegBytes(imgSrc) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const done = (fn, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn(val);
        };
        const img = new Image();
        const timer = setTimeout(() => {
          img.onload = null;
          img.onerror = null;
          done(reject, new Error('Image load timed out'));
        }, 25000);
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          try {
            const isTall = img.naturalHeight > img.naturalWidth * 2.1;
            const c = isTall ? scaleCanvasBounds(img, 1400, 4200) : scaleCanvasMax(img, 1600);
            c.toBlob(async blob => {
              safeReleaseExportCanvas(c);
              if (!blob) return done(reject, new Error('Canvas JPEG encode returned empty blob'));
              try {
                const buf = await blob.arrayBuffer();
                done(resolve, { bytes: new Uint8Array(buf), format: 'jpg' });
              } catch (blobErr) {
                done(reject, blobErr);
              }
            }, 'image/jpeg', 0.84);
          } catch (err) {
            done(reject, err);
          }
        };
        img.onerror = () => done(reject, new Error('Image element could not load URL'));
        img.src = imgSrc;
      });
    }

    async function fetchReceiptBytesForExport(imgSrc) {
      if (!imgSrc) return null;
      try {
        const resolvedUrl = typeof window.actResolvePrivateStorageUrl === 'function'
          ? await window.actResolvePrivateStorageUrl(imgSrc)
          : imgSrc;
        const resp = typeof window.fetchWithTimeout === 'function' ? await window.fetchWithTimeout(resolvedUrl, {}, 30000) : await fetch(resolvedUrl);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const fmt = detectImageBytesFormat(bytes);
        if (fmt === 'jpg' || (fmt === 'png' && bytes.byteLength <= 350 * 1024)) {
          return { bytes, format: fmt };
        }
        return await rasterizeImageUrlToJpegBytes(resolvedUrl);
      } catch (e) {
        try {
          return await rasterizeImageUrlToJpegBytes(imgSrc);
        } catch (fallbackErr) {
          console.warn('[Export] Could not fetch receipt image:', fallbackErr?.message || fallbackErr);
          return null;
        }
      }
    }

    // =========================================================================
    // 4. SEARCHABLE ADOBE READER AUDIT PDF BUILDER (SIDE-BY-SIDE LAYOUT)
    // =========================================================================
    function wrapPdfText(text, font, fontSize, maxWidth) {
      const clean = sanitizePdfText(text);
      if (!clean) return [''];
      const words = clean.split(' ');
      const lines = [];
      let current = '';

      for (const word of words) {
        const candidate = current ? `${current} ${word}` : word;
        if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
          current = candidate;
        } else {
          if (current) lines.push(current);
          if (font.widthOfTextAtSize(word, fontSize) > maxWidth) {
            let chunk = '';
            for (const ch of word) {
              if (font.widthOfTextAtSize(chunk + ch, fontSize) <= maxWidth) chunk += ch;
              else {
                if (chunk) lines.push(chunk);
                chunk = ch;
              }
            }
            current = chunk;
          } else {
            current = word;
          }
        }
      }
      if (current) lines.push(current);
      return lines.length ? lines : [''];
    }

    async function buildSearchableAuditPdfBytes(entries, totals, imageCacheMap, periodLabel, onStatus = null) {
      const { PDFDocument, StandardFonts, rgb } = await ensurePdfLibLoaded();
      const pdfDoc = await PDFDocument.create();
      pdfDoc.setTitle(`ACT Credit Card Audit Binder - ${periodLabel}`);
      pdfDoc.setAuthor('Advanced Concrete Technology, Inc.');
      pdfDoc.setSubject('Credit Card Receipt Reconciliation & Audit Binder');
      pdfDoc.setCreator('ACT Master PWA');

      const fontReg = await pdfDoc.embedFont(StandardFonts.Helvetica);
      const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
      const fontMono = await pdfDoc.embedFont(StandardFonts.Courier);

      const PAGE_W = 792; // Landscape Letter (11" x 8.5")
      const PAGE_H = 612;
      const MARGIN = 28;

      const cDark = rgb(0.08, 0.11, 0.17);
      const cSlate = rgb(0.32, 0.37, 0.45);
      const cLightBg = rgb(0.96, 0.97, 0.98);
      const cBorder = rgb(0.82, 0.85, 0.89);
      const cGreen = rgb(0.05, 0.52, 0.34);
      const cGreenBg = rgb(0.91, 0.98, 0.94);
      const cBlue = rgb(0.04, 0.41, 0.65);
      const cBlueBg = rgb(0.91, 0.96, 0.99);
      const cAmber = rgb(0.70, 0.42, 0.02);
      const cAmberBg = rgb(0.99, 0.96, 0.88);
      const cIndigo = rgb(0.26, 0.22, 0.72);
      const cIndigoBg = rgb(0.93, 0.94, 0.99);
      const cRed = rgb(0.72, 0.14, 0.14);
      const cRedBg = rgb(0.99, 0.92, 0.92);

      // PAGE 1: COVER SHEET & FINANCIAL TIE-OUT SUMMARY
      const cover = pdfDoc.addPage([PAGE_W, PAGE_H]);

      cover.drawRectangle({ x: 0, y: PAGE_H - 78, width: PAGE_W, height: 78, color: cDark });
      cover.drawText('ADVANCED CONCRETE TECHNOLOGY, INC.', {
        x: MARGIN, y: PAGE_H - 32, size: 15, font: fontBold, color: rgb(1, 1, 1)
      });
      cover.drawText(sanitizePdfText(`Credit Card Receipt Reconciliation & Searchable Audit Binder  |  Statement Month: ${periodLabel}`), {
        x: MARGIN, y: PAGE_H - 54, size: 10, font: fontReg, color: rgb(0.76, 0.84, 0.92)
      });
      cover.drawText(sanitizePdfText(`Generated: ${new Date().toLocaleString()}`), {
        x: PAGE_W - MARGIN - 185, y: PAGE_H - 54, size: 9, font: fontReg, color: rgb(0.68, 0.75, 0.84)
      });

      const kpiW = (PAGE_W - MARGIN * 2 - 30) / 4;
      const kpiY = PAGE_H - 160;
      const kpiCards = [
        { label: 'TOTAL TRANSACTIONS', val: `${entries.length}`, sub: `${totals.withPhotos} receipt images attached`, color: cDark },
        { label: 'GROSS CHARGES', val: formatCurrencyKpi(totals.grossCharges), sub: 'Positive card charges', color: cDark },
        { label: 'REFUNDS / CREDITS', val: formatCurrencyKpi(totals.totalRefunds), sub: 'Returns & vendor credits', color: cBlue },
        { label: 'NET STATEMENT TOTAL', val: formatCurrencyKpi(totals.netTotal), sub: 'Charges less refunds', color: cGreen }
      ];

      kpiCards.forEach((k, idx) => {
        const kx = MARGIN + idx * (kpiW + 10);
        cover.drawRectangle({ x: kx, y: kpiY, width: kpiW, height: 66, color: cLightBg, borderColor: cBorder, borderWidth: 1 });
        cover.drawText(k.label, { x: kx + 10, y: kpiY + 48, size: 7.5, font: fontBold, color: cSlate });
        cover.drawText(sanitizePdfText(k.val), { x: kx + 10, y: kpiY + 24, size: 15, font: fontBold, color: k.color });
        cover.drawText(k.sub, { x: kx + 10, y: kpiY + 9, size: 7.5, font: fontReg, color: cSlate });
      });

      const statusY = kpiY - 40;
      cover.drawRectangle({ x: MARGIN, y: statusY, width: PAGE_W - MARGIN * 2, height: 28, color: cLightBg, borderColor: cBorder, borderWidth: 0.75 });
      cover.drawText(
        sanitizePdfText(
          `Complete: ${totals.stageCounts.matched}  |  Linked/Missing: ${totals.stageCounts.linked_missing}  |  Filled/Unlinked: ${totals.stageCounts.unlinked_ready}  |  Unmatched Stmt: ${totals.stageCounts.missing}  |  Unmatched Img: ${totals.stageCounts.unmatched_image}`
        ),
        { x: MARGIN + 10, y: statusY + 10, size: 8, font: fontBold, color: cDark }
      );

      const colW = (PAGE_W - MARGIN * 2 - 16) / 2;
      const tableTopY = statusY - 22;

      const drawSummaryColumn = (title, mapData, startX) => {
        cover.drawText(title, { x: startX, y: tableTopY, size: 10, font: fontBold, color: cDark });
        cover.drawLine({ start: { x: startX, y: tableTopY - 6 }, end: { x: startX + colW, y: tableTopY - 6 }, thickness: 1, color: cDark });

        const rows = Array.from(mapData.entries()).sort((a, b) => b[1].total - a[1].total);
        let y = tableTopY - 22;
        const maxRows = 18;
        rows.slice(0, maxRows).forEach(([name, stat], rIdx) => {
          if (rIdx % 2 === 1) {
            cover.drawRectangle({ x: startX, y: y - 4, width: colW, height: 15, color: cLightBg });
          }
          const shortName = sanitizePdfText(name).slice(0, 36);
          cover.drawText(shortName, { x: startX + 4, y, size: 8.5, font: fontReg, color: cDark });
          cover.drawText(`${stat.count} txns`, { x: startX + colW - 115, y, size: 8, font: fontReg, color: cSlate });
          cover.drawText(sanitizePdfText(formatCurrencyKpi(stat.total)), { x: startX + colW - 68, y, size: 8.5, font: fontBold, color: stat.total < 0 ? cBlue : cDark });
          y -= 16;
        });
        if (rows.length > maxRows) {
          cover.drawText(`+ ${rows.length - maxRows} more (see full CSV)`, { x: startX + 4, y: y - 2, size: 8, font: fontReg, color: cSlate });
        }
      };

      drawSummaryColumn('SPEND BY CARDHOLDER / EMPLOYEE', totals.byEmployee, MARGIN);
      drawSummaryColumn('SPEND BY JOB', totals.byJob, MARGIN + colW + 16);

      cover.drawText(
        'Tip: Press Ctrl+F in Adobe Reader to search any Vendor, Job Name, Cost Code, Equipment Number, Employee, Card Last 4, Date, or Dollar Amount.',
        { x: MARGIN, y: 18, size: 8, font: fontReg, color: cSlate }
      );

      // RECEIPT PAGES (1 TRANSACTION PER PAGE — IMAGE LEFT, METADATA RIGHT)
      const LEFT_X = MARGIN;
      const LEFT_W = 410;
      const BOX_Y = 38;
      const BOX_H = PAGE_H - 96;

      const RIGHT_X = LEFT_X + LEFT_W + 18;
      const RIGHT_W = PAGE_W - RIGHT_X - MARGIN;

      const embedCacheByUrl = new Map();
      const canReleaseFromCache = !(imageCacheMap && imageCacheMap._keepBytes);
      const onImageBytesReady = typeof imageCacheMap?.onImageBytes === 'function' ? imageCacheMap.onImageBytes : null;
      const streamingMode = Boolean(imageCacheMap && imageCacheMap._streamFetch);

      for (let i = 0; i < entries.length; i++) {
        if (onStatus && (i === 0 || (i + 1) % 3 === 0 || i === entries.length - 1)) {
          onStatus(`Building searchable Audit PDF page ${i + 1} of ${entries.length}...`);
          await new Promise(r => setTimeout(r, 0));
        }

        const e = entries[i];
        const isRefund = e.amtNum !== null && e.amtNum < 0;
        const page = pdfDoc.addPage([PAGE_W, PAGE_H]);

        const headerVendor = sanitizePdfText(e.fields.vendor || 'UNKNOWN VENDOR');
        const headerAmt = e.amtNum !== null ? formatSignedCurrency(e.amtNum) : 'MISSING AMOUNT';
        const headerDate = e.fields.date || 'NO DATE';

        page.drawRectangle({ x: 0, y: PAGE_H - 42, width: PAGE_W, height: 42, color: cDark });
        page.drawText(
          sanitizePdfText(`#${i + 1} of ${entries.length}   |   ${headerDate}   |   ${headerVendor}`).slice(0, 82),
          { x: MARGIN, y: PAGE_H - 26, size: 11, font: fontBold, color: rgb(1, 1, 1) }
        );
        const amtWidth = fontBold.widthOfTextAtSize(headerAmt, 13);
        page.drawText(headerAmt, {
          x: PAGE_W - MARGIN - amtWidth,
          y: PAGE_H - 27,
          size: 13,
          font: fontBold,
          color: isRefund ? rgb(0.49, 0.83, 0.99) : rgb(0.43, 0.91, 0.72)
        });

        page.drawRectangle({
          x: LEFT_X, y: BOX_Y, width: LEFT_W, height: BOX_H,
          color: rgb(0.98, 0.98, 0.99), borderColor: cBorder, borderWidth: 1
        });

        const imgUrl = e.line.receipt_image || null;
        let embeddedImg = imgUrl ? (embedCacheByUrl.get(imgUrl) || null) : null;
        if (imgUrl && !embeddedImg) {
          let imgData = null;
          if (streamingMode) {
            imgData = await fetchReceiptBytesForExport(imgUrl);
          } else if (imageCacheMap instanceof Map) {
            imgData = imageCacheMap.get(imgUrl) || null;
          }
          if (imgData && imgData.bytes) {
            if (onImageBytesReady) {
              try { onImageBytesReady(e, imgData); } catch {}
            }
            try {
              embeddedImg = imgData.format === 'png'
                ? await pdfDoc.embedPng(imgData.bytes)
                : await pdfDoc.embedJpg(imgData.bytes);
              if (embeddedImg) embedCacheByUrl.set(imgUrl, embeddedImg);
            } catch (embedErr) {
              console.warn('[PDF] Image embed failed for record:', e.line.id, embedErr?.message || embedErr);
            } finally {
              // Release raw Uint8Array reference immediately after embedding (and ZIP packing) to cap mobile RAM
              if (streamingMode || canReleaseFromCache) {
                imgData.bytes = null;
                if (imageCacheMap instanceof Map) imageCacheMap.delete(imgUrl);
              }
            }
          }
        } else if (imgUrl && embeddedImg && onImageBytesReady && streamingMode && e.archiveFileName) {
          // Shared image URL already embedded for an earlier page; fetch only if ZIP also needs a second filename
          const dupData = await fetchReceiptBytesForExport(imgUrl);
          if (dupData && dupData.bytes) {
            try { onImageBytesReady(e, dupData); } catch {}
            dupData.bytes = null;
          }
        }

        if (embeddedImg) {
          const pad = 8;
          const availW = LEFT_W - pad * 2;
          const availH = BOX_H - pad * 2;
          const scale = Math.min(availW / embeddedImg.width, availH / embeddedImg.height, 1);
          const drawW = embeddedImg.width * scale;
          const drawH = embeddedImg.height * scale;
          const drawX = LEFT_X + (LEFT_W - drawW) / 2;
          const drawY = BOX_Y + (BOX_H - drawH) / 2;
          page.drawImage(embeddedImg, { x: drawX, y: drawY, width: drawW, height: drawH });
        } else {
          const msg = e.line.receipt_image
            ? 'RECEIPT IMAGE COULD NOT BE EMBEDDED'
            : 'NO RECEIPT IMAGE ATTACHED';
          const tw = fontBold.widthOfTextAtSize(msg, 10);
          page.drawText(msg, {
            x: LEFT_X + Math.max(10, (LEFT_W - tw) / 2),
            y: BOX_Y + BOX_H / 2,
            size: 10,
            font: fontBold,
            color: cRed
          });
        }

        page.drawRectangle({
          x: RIGHT_X, y: BOX_Y, width: RIGHT_W, height: BOX_H,
          color: rgb(1, 1, 1), borderColor: cBorder, borderWidth: 1
        });

        let badgeBg = cRedBg;
        let badgeFg = cRed;
        let badgeText = 'UNMATCHED STATEMENT LINE';
        if (e.adminStage === 'matched') {
          badgeBg = cGreenBg; badgeFg = cGreen; badgeText = 'FULLY RECONCILED & LINKED';
        } else if (e.adminStage === 'linked_missing') {
          badgeBg = cBlueBg; badgeFg = cBlue; badgeText = 'LINKED TO STATEMENT - MISSING INFO';
        } else if (e.adminStage === 'unlinked_ready') {
          badgeBg = cAmberBg; badgeFg = cAmber; badgeText = 'CODED - AWAITING STATEMENT LINK';
        } else if (e.adminStage === 'unmatched_image') {
          badgeBg = cIndigoBg; badgeFg = cIndigo; badgeText = 'UNMATCHED IMAGE - MISSING INFO';
        }

        const statusBoxY = BOX_Y + BOX_H - 36;
        page.drawRectangle({ x: RIGHT_X + 12, y: statusBoxY, width: RIGHT_W - 24, height: 24, color: badgeBg, borderColor: badgeFg, borderWidth: 0.75 });
        page.drawText(badgeText, { x: RIGHT_X + 20, y: statusBoxY + 8, size: 8.5, font: fontBold, color: badgeFg });

        const empLabel = e.emp ? e.emp.full_name : 'Unassigned Employee';
        const jobLabel = e.job
          ? `${e.job.name}${e.sageJobNum ? ' [Sage #' + e.sageJobNum + ']' : ''}${e.job.isCustom ? ' (Manual)' : ''}`
          : 'MISSING';
        const ccLabel = e.cc
          ? `${e.cc.name}${e.sageCcNum && !e.cc.name.startsWith(e.sageCcNum) ? ' [Code ' + e.sageCcNum + ']' : ''}`
          : 'MISSING';
        const txnTypeLabel = isRefund ? 'REFUND / CREDIT' : 'CARD CHARGE';
        const stmtMonthLabel = e.statementMonth
          ? formatExportPeriodDisplay(e.statementMonth)
          : 'UNASSIGNED';
        const stmtLinkLabel = e.line.reconciled_with_statement
          ? 'Linked to Bank Statement Line'
          : (e.line.is_statement_row ? 'Open Statement Line (No Receipt)' : 'Unlinked Receipt Upload');

        const metaRows = [
          { label: 'VENDOR / MERCHANT', value: e.fields.vendor || 'MISSING', bold: true, size: 10 },
          { label: 'ASSIGNED STATEMENT MONTH', value: stmtMonthLabel, bold: true, size: 9.5 },
          { label: 'TRANSACTION DATE', value: e.fields.date || 'MISSING', bold: true, size: 9.5 },
          { label: 'AMOUNT & TYPE', value: `${headerAmt}   (${txnTypeLabel})`, bold: true, size: 10, color: isRefund ? cBlue : cDark },
          { label: 'EMPLOYEE / CARDHOLDER', value: empLabel, bold: true, size: 9 },
          { label: 'CARD LAST 4', value: e.fields.last4 ? `XXXX-${e.fields.last4}` : 'MISSING', mono: true, size: 9 },
          { label: 'JOB NAME', value: jobLabel, bold: true, size: 9, color: e.job ? cDark : cRed },
          { label: 'COST CODE', value: ccLabel, bold: true, size: 9, color: e.cc ? cDark : cRed }
        ];

        if (e.equipmentNumber) {
          metaRows.push({ label: 'EQUIPMENT NUMBER', value: e.equipmentNumber, bold: true, size: 9.5, color: cBlue });
        }

        metaRows.push(
          { label: 'STATEMENT RECONCILIATION', value: stmtLinkLabel, size: 8.5 },
          { label: 'EXPORT STATUS', value: e.exportStatus, mono: true, size: 8 },
          { label: 'RECORD ID', value: e.line.id || '', mono: true, size: 7.5 }
        );

        if (e.archiveFileName) {
          metaRows.push({ label: 'ARCHIVE IMAGE FILE', value: e.archiveFileName, mono: true, size: 7.5 });
        }

        let cursorY = statusBoxY - 16;
        const innerX = RIGHT_X + 14;
        const innerW = RIGHT_W - 28;

        for (const row of metaRows) {
          if (cursorY < BOX_Y + 20) break;
          page.drawText(row.label, { x: innerX, y: cursorY, size: 6.8, font: fontBold, color: cSlate });
          cursorY -= 11;

          const valFont = row.mono ? fontMono : (row.bold ? fontBold : fontReg);
          const valSize = row.size || 9;
          const valColor = row.color || (row.value === 'MISSING' ? cRed : cDark);
          const wrapped = wrapPdfText(row.value, valFont, valSize, innerW);

          wrapped.slice(0, 3).forEach(lineStr => {
            if (cursorY >= BOX_Y + 12) {
              page.drawText(lineStr, { x: innerX, y: cursorY, size: valSize, font: valFont, color: valColor });
              cursorY -= (valSize + 2.5);
            }
          });

          page.drawLine({
            start: { x: innerX, y: cursorY + 3.5 },
            end: { x: innerX + innerW, y: cursorY + 3.5 },
            thickness: 0.4,
            color: rgb(0.90, 0.92, 0.94)
          });
          cursorY -= 7;
        }

        page.drawText(
          sanitizePdfText(`ACT Master Audit Record  |  Statement Month: ${periodLabel}  |  Page ${i + 2} of ${entries.length + 1}`),
          { x: MARGIN, y: 16, size: 8, font: fontReg, color: cSlate }
        );
      }

      embedCacheByUrl.clear();
      return pdfDoc.save();
    }

    // =========================================================================
    // 5. PUBLIC EXPORT ACTIONS, CLOSEOUT CONFIRMATION & MONTH CLOSEOUT RPC
    // =========================================================================
    function setExportProgressUi(msg, isBusy = true) {
      const el = document.getElementById('receiptsAuditExportProgress');
      if (el) {
        el.textContent = msg || '';
        el.classList.toggle('hidden', !msg);
      }
      ['btnExportAuditPdf', 'btnExportAuditZip', 'btnExportPeriodCsv'].forEach(id => {
        const b = document.getElementById(id);
        if (b) b.disabled = isBusy;
      });
    }

    async function preloadExportImages(entries, onStatus) {
      const uniqueUrls = [...new Set(entries.map(e => e.line.receipt_image).filter(Boolean))];
      const imageCacheMap = new Map();
      if (!uniqueUrls.length) return imageCacheMap;

      let done = 0;
      const concurrency = (typeof isLowMemMobileDevice === 'function' && isLowMemMobileDevice()) ? 2 : 4;
      await runWorkerPool(uniqueUrls, concurrency, async url => {
        const data = await fetchReceiptBytesForExport(url);
        if (data) imageCacheMap.set(url, data);
        done++;
        if (onStatus) onStatus(`Fetching receipt images ${done} of ${uniqueUrls.length}...`);
      });

      return imageCacheMap;
    }

    async function exportSearchableAuditPdf() {
      if (exportJobInFlight) return;
      await ensureArchivedMonthsLoadedForPeriod(selectedExportPeriod);
      const entries = getFilteredExportEntries(selectedExportPeriod, selectedExportScope);
      if (!entries.length) {
        showSimpleToast('No Records Match Selected Statement Month', true);
        return;
      }
      const blocked = getUnreviewedExportEntries(entries);
      if (blocked.length > 0) {
        showExportBlockedByReviewModal(blocked, 'Searchable Audit PDF', selectedExportPeriod);
        return;
      }

      const isLowRamMobile =
        (typeof navigator !== 'undefined' && Number(navigator.deviceMemory) > 0 && Number(navigator.deviceMemory) <= 3) ||
        (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
      if (isLowRamMobile && entries.length > 100) {
        const proceed = window.confirm(
          `This export builds a ${entries.length}-page Searchable Audit PDF with embedded photos, which may use significant memory on a phone/tablet. Continue? (Tip: export by individual statement month or on desktop for best stability.)`
        );
        if (!proceed) return;
      }

      exportJobInFlight = true;
      setExportProgressUi('Loading PDF engine...', true);
      try {
        await ensurePdfLibLoaded();
        const totals = computeAuditTotals(entries);
        const periodLabel = formatExportPeriodDisplay(selectedExportPeriod);
        // Stream-fetch and release each photo per page so mobile devices never hold all raw JPEGs in RAM at once
        const pdfBytes = await buildSearchableAuditPdfBytes(
          entries,
          totals,
          { _streamFetch: true },
          periodLabel,
          msg => setExportProgressUi(msg, true)
        );

        const tag = getPeriodFileTag(selectedExportPeriod, selectedExportScope);
        triggerBlobDownload(new Blob([pdfBytes], { type: 'application/pdf' }), `ACT_Searchable_Receipts_${tag}.pdf`);
        showSimpleToast(`Downloaded Audit PDF (${entries.length} receipt${entries.length === 1 ? '' : 's'})`, false);
      } catch (err) {
        console.error('[Export PDF Error]', err);
        showSimpleToast(`Audit PDF Error: ${err.message || err}`, true);
      } finally {
        exportJobInFlight = false;
        setExportProgressUi('', false);
      }
    }

    async function fetchExistingCloseoutRecord(statementMonth) {
      if (!supabaseClient || !isOnline || !isSpecificStatementMonth(statementMonth)) return null;
      try {
        const { data, error } = await supabaseClient
          .from('receipt_month_closeouts')
          .select('statement_month, exported_at, exported_by, total_missing_receipts')
          .eq('statement_month', statementMonth)
          .maybeSingle();
        if (error) return null;
        return data || null;
      } catch {
        return null;
      }
    }

    async function finalizeMonthCloseoutInSupabase(statementMonth) {
      if (!supabaseClient || !isOnline) {
        return { ok: false, error: 'Offline — ZIP downloaded, but Supabase closeout could not run.' };
      }
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) {
        return { ok: false, error: 'Session expired — sign in again to close out the month.' };
      }

      try {
        const { data, error } = await supabaseClient.rpc('act_closeout_statement_month', {
          p_session_token: token,
          p_statement_month: statementMonth
        });
        if (error) return { ok: false, error: error.message || 'Closeout RPC failed.' };
        if (!data || data.ok !== true) return { ok: false, error: data?.error || 'Closeout denied.' };

        // Mirror closed month into local archive metadata immediately so missing-receipt prompts clear right away
        const nowIso = new Date().toISOString();
        if (window._actStatementArchive) {
          const prevClosed = Array.isArray(window._actStatementArchive.closedMonths)
            ? window._actStatementArchive.closedMonths
            : [];
          if (!prevClosed.includes(statementMonth)) {
            window._actStatementArchive.closedMonths = [...prevClosed, statementMonth].sort((a, b) => b.localeCompare(a));
          }
          if (!window._actStatementArchive.closedMonthExportedAt || typeof window._actStatementArchive.closedMonthExportedAt !== 'object') {
            window._actStatementArchive.closedMonthExportedAt = {};
          }
          window._actStatementArchive.closedMonthExportedAt[statementMonth] = nowIso;
        }

        // Mirror cleared state onto local statementLines immediately so UI & crew alerts clear right away
        (state.statementLines || []).forEach(l => {
          if (
            getExportStatementMonthBucket(l) === statementMonth &&
            l.is_statement_row &&
            (!l.receipt_image || !String(l.receipt_image).trim()) &&
            !l.reconciled_with_statement &&
            !l.discrepancy_dismissed
          ) {
            l.discrepancy_dismissed = true;
            l.discrepancy_dismissed_at = nowIso;
            l.discrepancy_dismiss_note = `Cleared by Monthly ZIP Export (${statementMonth})`;
          }
        });

        if (typeof persistStateToIndexedDb === 'function') await persistStateToIndexedDb();
        if (typeof broadcastReceiptsChange === 'function') broadcastReceiptsChange();
        if (typeof renderAll === 'function') renderAll();
        if (typeof window.loadMonthlyMissingReceiptHistory === 'function') {
          window.loadMonthlyMissingReceiptHistory(true).catch(() => {});
        }

        return { ok: true, result: data };
      } catch (err) {
        return { ok: false, error: err?.message || 'Network error during month closeout.' };
      }
    }

    async function exportMonthlyAuditZip() {
      if (exportJobInFlight) return;
      const period = selectedExportPeriod;
      const scope = selectedExportScope;
      await ensureArchivedMonthsLoadedForPeriod(period);
      const entries = getFilteredExportEntries(period, scope);
      if (!entries.length) {
        showSimpleToast('No Records Match Selected Statement Month', true);
        return;
      }
      const blocked = getUnreviewedExportEntries(entries);
      if (blocked.length > 0) {
        showExportBlockedByReviewModal(blocked, 'Monthly Audit ZIP Binder', period);
        return;
      }

      const isMonth = isSpecificStatementMonth(period);
      const periodLabel = formatExportPeriodDisplay(period);
      const existingCloseout = isMonth ? await fetchExistingCloseoutRecord(period) : null;
      const preview = isMonth ? computeMonthMissingPreview(period) : null;

      const modal = document.getElementById('appModal');
      const titleEl = document.getElementById('modalTitle');
      const bodyEl = document.getElementById('modalBody');

      if (!modal || !titleEl || !bodyEl) {
        await runMonthlyAuditZipExport(period, scope, isMonth && scope === 'all' && !existingCloseout);
        return;
      }

      let bodyHtml = '';
      if (!isMonth) {
        titleEl.textContent = 'Confirm Audit ZIP Export';
        bodyHtml = `
          <div class="space-y-3 text-xs">
            <div class="p-3 rounded-xl bg-amber-950/70 border border-amber-500/50 text-amber-200 leading-relaxed">
              <strong>Note:</strong> You currently have <strong>${escCoreHtml(periodLabel)}</strong> selected.
              Exporting here will download the ZIP archive only — it will <strong>not</strong> close out a billing month or clear employee missing-receipt alerts.
              Select a specific Statement Month (e.g. November 2026) to run monthly closeout.
            </div>
            <div class="flex gap-2 pt-1">
              <button type="button" id="btnCancelZipConfirm"
                class="flex-1 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold text-xs">
                Cancel
              </button>
              <button type="button" id="btnProceedZipConfirm"
                class="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs shadow">
                Export ZIP Anyway
              </button>
            </div>
          </div>
        `;
      } else if (existingCloseout) {
        const exportedDateStr = existingCloseout.exported_at
          ? new Date(existingCloseout.exported_at).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
          : 'previously';
        titleEl.textContent = `Re-Export ${periodLabel} ZIP`;
        bodyHtml = `
          <div class="space-y-3 text-xs">
            <div class="p-3 rounded-xl bg-sky-950/70 border border-sky-500/45 text-sky-200 leading-relaxed">
              <strong>${escCoreHtml(periodLabel)}</strong> was already closed out on <strong>${escCoreHtml(exportedDateStr)}</strong>
              ${existingCloseout.exported_by ? ` by ${escCoreHtml(existingCloseout.exported_by)}` : ''}.
              Re-exporting will download a fresh Audit ZIP while preserving the recorded monthly missing-receipt counts and 24-hour alerts.
            </div>
            <div class="flex gap-2 pt-1">
              <button type="button" id="btnCancelZipConfirm"
                class="flex-1 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold text-xs">
                Cancel
              </button>
              <button type="button" id="btnProceedZipConfirm"
                class="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs shadow">
                Download Fresh ZIP
              </button>
            </div>
          </div>
        `;
      } else if (scope !== 'all') {
        titleEl.textContent = `Confirm Partial ${periodLabel} ZIP Export`;
        bodyHtml = `
          <div class="space-y-3 text-xs">
            <div class="p-3 rounded-xl bg-amber-950/70 border border-amber-500/50 text-amber-200 leading-relaxed">
              <strong>Partial Export (No Month Closeout):</strong> You currently have a filtered subset selected (<strong>${entries.length}</strong> txns) instead of <strong>All Transactions</strong>.
              Exporting here will download this filtered Audit ZIP only — it will <strong>not</strong> close out <strong>${escCoreHtml(periodLabel)}</strong> or clear employee missing-receipt alerts.
              Switch scope to <strong>All Transactions</strong> to run official monthly closeout.
            </div>
            <div class="flex gap-2 pt-1">
              <button type="button" id="btnCancelZipConfirm"
                class="flex-1 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold text-xs">
                Cancel
              </button>
              <button type="button" id="btnProceedZipConfirm"
                class="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs shadow">
                Download Partial ZIP
              </button>
            </div>
          </div>
        `;
      } else {
        const cnt2 = preview.employeesWith2.length;
        const cnt3 = preview.employeesWith3Plus.length;
        const list3Html = cnt3 > 0
          ? `<div class="mt-1.5 text-[11px] text-rose-200">
               <strong>3+ Missing (Admin Alert):</strong> ${preview.employeesWith3Plus.map(e => `${escCoreHtml(e.name)} (${e.count})`).join(', ')}
             </div>`
          : '';
        const list2Html = cnt2 > 0
          ? `<div class="mt-1 text-[11px] text-amber-200">
               <strong>2 Missing (Policy Reminder):</strong> ${preview.employeesWith2.map(e => `${escCoreHtml(e.name)} (${e.count})`).join(', ')}
             </div>`
          : '';

        titleEl.textContent = `Confirm Monthly ZIP Export & Closeout`;
        bodyHtml = `
          <div class="space-y-3 text-xs">
            <div class="p-3 rounded-xl bg-amber-950/75 border border-amber-500/60 text-amber-100 space-y-1.5">
              <div class="font-extrabold text-amber-300 text-xs uppercase tracking-wider">Exporting ${escCoreHtml(periodLabel)} Will:</div>
              <ul class="list-disc pl-4 space-y-1 text-[11px] leading-relaxed">
                <li>Download the Audit ZIP Binder (<strong>${entries.length}</strong> txns: Sage CSV + Searchable Audit PDF + JPEGs).</li>
                <li>Record each cardholder's final missing receipt count for <strong>${escCoreHtml(period)}</strong> in Supabase.</li>
                <li><strong>Clear all ongoing missing-receipt popups</strong> and remove the <strong>Missing Receipt Needed</strong> alert box on crew screens for this month.</li>
                <li>Schedule <strong>24-hour follow-up alerts</strong> for anyone missing <strong>2+ receipts</strong> (with their Credit Card Policy link) and alert <strong>Admins</strong> for anyone missing <strong>3+ receipts</strong>.</li>
              </ul>
            </div>

            <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1">
              <div class="flex items-center justify-between">
                <span class="text-slate-400 font-semibold">Open Missing Receipts in ${escCoreHtml(period)}:</span>
                <span class="font-mono font-extrabold ${preview.totalMissingLines > 0 ? 'text-amber-300' : 'text-emerald-400'}">${preview.totalMissingLines}</span>
              </div>
              ${list3Html}
              ${list2Html}
              ${cnt2 === 0 && cnt3 === 0 ? `<div class="text-[11px] text-emerald-300 font-semibold">No cardholders have 2+ missing receipts for this month.</div>` : ''}
            </div>

            <div class="flex gap-2 pt-1">
              <button type="button" id="btnCancelZipConfirm"
                class="flex-1 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold text-xs">
                Cancel
              </button>
              <button type="button" id="btnProceedZipConfirm"
                class="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs shadow">
                Confirm Export &amp; Close Month
              </button>
            </div>
          </div>
        `;
      }

      bodyEl.innerHTML = bodyHtml;
      modal.classList.remove('hidden');

      document.getElementById('btnCancelZipConfirm').onclick = () => {
        if (typeof closeModal === 'function') closeModal();
        else modal.classList.add('hidden');
      };

      document.getElementById('btnProceedZipConfirm').onclick = async () => {
        if (typeof closeModal === 'function') closeModal();
        else modal.classList.add('hidden');
        await runMonthlyAuditZipExport(period, scope, isMonth && scope === 'all' && !existingCloseout);
      };
    }

    async function runMonthlyAuditZipExport(period, scope, shouldCloseoutMonth) {
      if (exportJobInFlight) return;
      await ensureArchivedMonthsLoadedForPeriod(period);
      const entries = getFilteredExportEntries(period, scope);
      if (!entries.length) {
        showSimpleToast('No Records Match Selected Statement Month', true);
        return;
      }
      const blocked = getUnreviewedExportEntries(entries);
      if (blocked.length > 0) {
        showExportBlockedByReviewModal(blocked, 'Monthly Audit ZIP Binder', period);
        return;
      }

      const isLowRamMobile =
        (typeof navigator !== 'undefined' && Number(navigator.deviceMemory) > 0 && Number(navigator.deviceMemory) <= 3) ||
        (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
      if (isLowRamMobile && entries.length > 100) {
        const proceed = window.confirm(
          `This export packs ${entries.length} transactions and photos into a single Audit ZIP, which may use significant memory on a phone/tablet. Continue? (Tip: use a desktop or export by individual statement month for best stability.)`
        );
        if (!proceed) return;
      }

      exportJobInFlight = true;
      setExportProgressUi('Loading PDF & ZIP engines...', true);
      try {
        const [JSZipLib] = await Promise.all([ensureJsZipLoaded(), ensurePdfLibLoaded()]);
        const totals = computeAuditTotals(entries);
        const periodLabel = formatExportPeriodDisplay(period);
        const tag = getPeriodFileTag(period, scope);

        const zip = new JSZipLib();
        zip.file(`01_Sage_Reconciled_${tag}.csv`, buildSageCsvText(entries), { compression: 'DEFLATE' });
        const imgFolder = zip.folder('receipts');
        let packedImgs = 0;

        // Stream each photo once into both the Audit PDF and ZIP folder using Blob objects
        // (avoids keeping raw Uint8Array copies in JS heap on 2 GB RAM devices)
        let pdfBytes = await buildSearchableAuditPdfBytes(
          entries,
          totals,
          {
            _streamFetch: true,
            onImageBytes: (entry, imgData) => {
              if (!entry?.archiveFileName || !imgData?.bytes) return;
              const isPng = imgData.format === 'png';
              const fileName = isPng
                ? entry.archiveFileName.replace(/\.jpg$/i, '.png')
                : entry.archiveFileName;
              const imgBlob = new Blob([imgData.bytes], { type: isPng ? 'image/png' : 'image/jpeg' });
              imgFolder.file(fileName, imgBlob, { compression: 'STORE' });
              packedImgs++;
            }
          },
          periodLabel,
          msg => setExportProgressUi(msg, true)
        );

        setExportProgressUi('Packing Audit ZIP binder (CSV + Searchable PDF + JPEGs)...', true);
        const pdfBlob = new Blob([pdfBytes], { type: 'application/pdf' });
        pdfBytes = null;
        zip.file(`02_Searchable_Receipt_Binder_${tag}.pdf`, pdfBlob, { compression: 'STORE' });

        const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'STORE', streamFiles: true });
        triggerBlobDownload(zipBlob, `ACT_Audit_Binder_${tag}.zip`);

        if (shouldCloseoutMonth) {
          setExportProgressUi('Recording monthly closeout & clearing active missing-receipt reminders...', true);
          const closeRes = await finalizeMonthCloseoutInSupabase(period);
          if (!closeRes.ok) {
            showSimpleToast(`ZIP Downloaded — Closeout Warning: ${closeRes.error}`, true);
          } else {
            showSimpleToast(`ZIP Ready & ${period} Closed Out (${packedImgs} photos + reminders cleared)`, false);
          }
        } else {
          showSimpleToast(`Audit ZIP Ready (${entries.length} txns • ${packedImgs} photos + PDF)`, false);
        }
      } catch (err) {
        console.error('[Export ZIP Error]', err);
        showSimpleToast(`Audit ZIP Error: ${err.message || err}`, true);
      } finally {
        exportJobInFlight = false;
        setExportProgressUi('', false);
      }
    }

    // =========================================================================
    // 6. EXPORT PAGE UI INJECTION (HOOKED BY receipts-ui.js)
    // =========================================================================
    window.handleExportPeriodChange = function handleExportPeriodChange(val) {
      selectedExportPeriod = val || 'ALL';
      const unloaded = typeof window.getUnloadedArchivedMonths === 'function'
        ? window.getUnloadedArchivedMonths()
        : [];
      window.renderReceiptsExportControls();
      if (unloaded.includes(selectedExportPeriod) && typeof window.loadArchivedStatementMonth === 'function') {
        setExportProgressUi(`Loading archived ${formatExportPeriodDisplay(selectedExportPeriod)} records...`, true);
        window.loadArchivedStatementMonth(selectedExportPeriod).finally(() => {
          setExportProgressUi('', false);
          window.renderReceiptsExportControls();
        });
      }
    };

    window.handleExportScopeChange = function handleExportScopeChange(val) {
      selectedExportScope = val === 'complete' ? 'complete' : 'all';
      window.renderReceiptsExportControls();
    };

    window.renderReceiptsExportControls = function renderReceiptsExportControls() {
      const exportPage = document.getElementById('adminPage_export_csv');
      if (!exportPage) return;

      let panel = document.getElementById('receiptsAuditExportPanel');
      if (!panel) {
        panel = document.createElement('div');
        panel.id = 'receiptsAuditExportPanel';
        panel.className = 'bg-slate-800 border border-slate-700 rounded-2xl p-4 sm:p-5 space-y-4';
        exportPage.appendChild(panel);
      }

      const periods = getAvailableExportPeriods();
      const validValues = new Set(['ALL', ...periods.map(p => p.value)]);
      if (!validValues.has(selectedExportPeriod)) selectedExportPeriod = 'ALL';

      const entries = getFilteredExportEntries(selectedExportPeriod, selectedExportScope);
      const totals = computeAuditTotals(entries);
      const blockedEntries = getUnreviewedExportEntries(entries);
      const safePeriodJs = selectedExportPeriod && selectedExportPeriod !== 'ALL'
        ? `'${escCoreJsArg(selectedExportPeriod)}'`
        : 'null';

      const topCountEl = document.getElementById('exportRecordCount');
      if (topCountEl) topCountEl.textContent = entries.length;

      const periodOpts = `<option value="ALL" ${selectedExportPeriod === 'ALL' ? 'selected' : ''}>All Statement Months (${(state.statementLines || []).length} total)</option>` +
        periods.map(p => `<option value="${escCoreHtml(p.value)}" ${selectedExportPeriod === p.value ? 'selected' : ''}>${escCoreHtml(p.label)}</option>`).join('');

      panel.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 class="text-sm font-extrabold text-white">Monthly Audit Binder &amp; Searchable PDF</h3>
            <p class="text-[11px] text-slate-400">Pulls strictly by manually assigned Statement Month. Exporting a month's ZIP closes out reminders &amp; schedules 24h follow-ups.</p>
          </div>
          <span class="text-[11px] font-mono px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-emerald-400 font-bold">
            ${entries.length} txn${entries.length === 1 ? '' : 's'} • ${totals.withPhotos} photo${totals.withPhotos === 1 ? '' : 's'}
          </span>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Assigned Statement Month</label>
            <select onchange="handleExportPeriodChange(this.value)" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white font-semibold">
              ${periodOpts}
            </select>
          </div>
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Include Records</label>
            <select onchange="handleExportScopeChange(this.value)" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white font-semibold">
              <option value="all" ${selectedExportScope === 'all' ? 'selected' : ''}>All Transactions in Month</option>
              <option value="complete" ${selectedExportScope === 'complete' ? 'selected' : ''}>Complete &amp; Linked Only</option>
            </select>
          </div>
        </div>

        <div class="grid grid-cols-3 gap-2 text-center bg-slate-950/70 border border-slate-800 rounded-xl p-2.5">
          <div>
            <div class="text-[10px] font-bold uppercase text-slate-400">Charges</div>
            <div class="text-xs sm:text-sm font-mono font-bold text-white">${formatCurrencyKpi(totals.grossCharges)}</div>
          </div>
          <div>
            <div class="text-[10px] font-bold uppercase text-slate-400">Refunds</div>
            <div class="text-xs sm:text-sm font-mono font-bold text-sky-300">${formatCurrencyKpi(totals.totalRefunds)}</div>
          </div>
          <div>
            <div class="text-[10px] font-bold uppercase text-slate-400">Net Total</div>
            <div class="text-xs sm:text-sm font-mono font-bold text-emerald-400">${formatCurrencyKpi(totals.netTotal)}</div>
          </div>
        </div>

        ${blockedEntries.length > 0 ? `
          <div class="p-3 rounded-xl bg-amber-950/75 border border-amber-500/70 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div class="min-w-0 flex-1 text-amber-100 leading-snug">
              <strong class="text-amber-300">⚠ Export Blocked for This Batch:</strong>
              ${blockedEntries.length} line${blockedEntries.length === 1 ? '' : 's'} require Admin review/approval before exporting.
            </div>
            <button type="button" onclick="window.jumpToReceiptsNeedsReview && window.jumpToReceiptsNeedsReview(${safePeriodJs})"
              class="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold text-[11px] shrink-0 shadow transition">
              Review Now (${blockedEntries.length})
            </button>
          </div>
        ` : ''}

        <div id="receiptsAuditExportProgress" class="hidden p-2.5 rounded-xl bg-indigo-950/70 border border-indigo-500/40 text-indigo-200 text-xs font-semibold text-center animate-pulse"></div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <button id="btnExportAuditZip" type="button" onclick="exportMonthlyAuditZip()"
            class="py-3 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow transition">
            📦 Full Audit ZIP Binder
          </button>
          <button id="btnExportAuditPdf" type="button" onclick="exportSearchableAuditPdf()"
            class="py-3 px-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs shadow transition">
            📄 Searchable Audit PDF
          </button>
          <button id="btnExportPeriodCsv" type="button" onclick="exportReconciledCsv()"
            class="py-3 px-3 rounded-xl bg-slate-700 hover:bg-slate-600 text-white font-bold text-xs border border-slate-600 transition">
            📊 Month Sage CSV
          </button>
        </div>
      `;
    };

    // =========================================================================
    // ADMIN MONTHLY MISSING-RECEIPT HISTORY VIEW (employee_monthly_missing_receipts)
    // =========================================================================
    let missingHistoryRows = [];
    let missingHistoryLoaded = false;
    let missingHistoryLoading = false;
    let missingHistoryError = '';
    let missingHistoryMonthFilter = 'ALL';
    let missingHistoryMinMissing = 1;

    window.handleMissingHistoryMonthChange = function handleMissingHistoryMonthChange(val) {
      missingHistoryMonthFilter = val || 'ALL';
      window.renderMonthlyMissingReceiptHistory();
    };

    window.handleMissingHistoryThresholdChange = function handleMissingHistoryThresholdChange(val) {
      missingHistoryMinMissing = Math.max(0, parseInt(val, 10) || 0);
      window.renderMonthlyMissingReceiptHistory();
    };

    window.loadMonthlyMissingReceiptHistory = async function loadMonthlyMissingReceiptHistory(force = false) {
      if (missingHistoryLoading) return;
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      const isAdmin = typeof currentRole !== 'undefined' && currentRole === 'admin';
      if (!token || !isAdmin) return;
      if (missingHistoryLoaded && !force) {
        window.renderMonthlyMissingReceiptHistory();
        return;
      }

      if (typeof supabaseClient === 'undefined' || !supabaseClient || !isOnline) {
        missingHistoryError = 'Offline — connect to load closed-month missing receipt history.';
        window.renderMonthlyMissingReceiptHistory();
        return;
      }

      const reqEpoch = Number(window._actAuthEpoch) || 0;
      missingHistoryLoading = true;
      missingHistoryError = '';
      window.renderMonthlyMissingReceiptHistory();

      try {
        const { data, error } = typeof window.fetchAllSupabaseRows === 'function'
          ? await window.fetchAllSupabaseRows('employee_monthly_missing_receipts', {
              select: 'statement_month, employee_id, employee_name, card_last_four, total_charges_count, missing_count, missing_total, month_closed, notify_after, employee_notified_at',
              tieBreakerColumn: null,
              orders: [
                { column: 'statement_month', ascending: false },
                { column: 'missing_count', ascending: false },
                { column: 'employee_name', ascending: true },
                { column: 'employee_id', ascending: true }
              ]
            })
          : await supabaseClient
              .from('employee_monthly_missing_receipts')
              .select('statement_month, employee_id, employee_name, card_last_four, total_charges_count, missing_count, missing_total, month_closed, notify_after, employee_notified_at')
              .order('statement_month', { ascending: false })
              .order('missing_count', { ascending: false })
              .order('employee_name', { ascending: true });

        const liveToken = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
        if ((Number(window._actAuthEpoch) || 0) !== reqEpoch || liveToken !== token) return;

        if (error) {
          missingHistoryError = error.message || 'Unable to load missing-receipt history.';
        } else {
          missingHistoryRows = Array.isArray(data) ? data : [];
          missingHistoryLoaded = true;
        }
      } catch (err) {
        if ((Number(window._actAuthEpoch) || 0) !== reqEpoch) return;
        missingHistoryError = err?.message || 'Network error loading missing-receipt history.';
      } finally {
        missingHistoryLoading = false;
        if ((Number(window._actAuthEpoch) || 0) === reqEpoch) {
          window.renderMonthlyMissingReceiptHistory();
        }
      }
    };

    window.renderMonthlyMissingReceiptHistory = function renderMonthlyMissingReceiptHistory() {
      const exportPage = document.getElementById('adminPage_export_csv');
      if (!exportPage) return;

      let histPanel = document.getElementById('receiptsMissingHistoryPanel');
      if (!histPanel) {
        histPanel = document.createElement('div');
        histPanel.id = 'receiptsMissingHistoryPanel';
        histPanel.className = 'bg-slate-800 border border-slate-700 rounded-2xl p-4 sm:p-5 space-y-4 mt-4';
        exportPage.appendChild(histPanel);
      }

      const allMonths = Array.from(
        new Set(missingHistoryRows.map(r => String(r.statement_month || '').trim()).filter(Boolean))
      ).sort((a, b) => b.localeCompare(a));

      if (missingHistoryMonthFilter !== 'ALL' && !allMonths.includes(missingHistoryMonthFilter)) {
        missingHistoryMonthFilter = 'ALL';
      }

      const filtered = missingHistoryRows.filter(r => {
        if (missingHistoryMonthFilter !== 'ALL' && String(r.statement_month || '') !== missingHistoryMonthFilter) {
          return false;
        }
        return Number(r.missing_count || 0) >= missingHistoryMinMissing;
      });

      const totalMissingCount = filtered.reduce((acc, r) => acc + Number(r.missing_count || 0), 0);
      const totalMissingDollars = filtered.reduce((acc, r) => acc + Math.round((Number(r.missing_total) || 0) * 100), 0) / 100;
      const alertTierCount = filtered.filter(r => Number(r.missing_count || 0) >= 3).length;

      const monthOpts = `<option value="ALL" ${missingHistoryMonthFilter === 'ALL' ? 'selected' : ''}>All Closed Months (${allMonths.length})</option>` +
        allMonths.map(m => `<option value="${escCoreHtml(m)}" ${missingHistoryMonthFilter === m ? 'selected' : ''}>${escCoreHtml(formatExportPeriodDisplay(m))}</option>`).join('');

      let bodyHtml = '';
      if (missingHistoryLoading && !missingHistoryLoaded) {
        bodyHtml = `<div class="p-4 rounded-xl bg-slate-950/70 border border-slate-800 text-center text-xs text-slate-400">Loading monthly missing-receipt history...</div>`;
      } else if (missingHistoryError) {
        bodyHtml = `<div class="p-3.5 rounded-xl bg-amber-950/40 border border-amber-500/40 text-xs text-amber-200">${escCoreHtml(missingHistoryError)}</div>`;
      } else if (missingHistoryRows.length === 0) {
        bodyHtml = `<div class="p-4 rounded-xl bg-slate-950/70 border border-slate-800 text-center text-xs text-slate-400">No closed statement months recorded yet. Export a specific month's Audit ZIP above to snapshot missing-receipt history.</div>`;
      } else if (filtered.length === 0) {
        bodyHtml = `<div class="p-4 rounded-xl bg-slate-950/70 border border-slate-800 text-center text-xs text-slate-400">No cardholders match the selected month and threshold filter.</div>`;
      } else {
        const grouped = new Map();
        filtered.forEach(r => {
          const key = String(r.statement_month || 'UNASSIGNED');
          if (!grouped.has(key)) grouped.set(key, []);
          grouped.get(key).push(r);
        });

        bodyHtml = Array.from(grouped.entries()).map(([monthKey, rows]) => {
          const mCount = rows.reduce((s, r) => s + Number(r.missing_count || 0), 0);
          const mDollars = rows.reduce((s, r) => s + Math.round((Number(r.missing_total) || 0) * 100), 0) / 100;
          const mAlerts = rows.filter(r => Number(r.missing_count || 0) >= 3).length;

          const rowsHtml = rows.map(r => {
            const cnt = Number(r.missing_count || 0);
            const totalCharges = Number(r.total_charges_count || 0);
            const amt = Number(r.missing_total || 0);
            const badgeCls = cnt >= 3
              ? 'bg-rose-600/25 border-rose-500/50 text-rose-200'
              : cnt === 2
                ? 'bg-amber-600/25 border-amber-500/50 text-amber-200'
                : cnt === 1
                  ? 'bg-slate-800 border-slate-600 text-slate-200'
                  : 'bg-emerald-600/20 border-emerald-500/40 text-emerald-300';
            const notifiedBadge = r.employee_notified_at
              ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">Notified</span>`
              : (cnt >= 2
                  ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">Pending</span>`
                  : '');

            return `
              <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800 flex items-center justify-between gap-2">
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <span class="text-xs font-bold text-white truncate">${escCoreHtml(r.employee_name || r.employee_id || 'Unknown')}</span>
                    ${r.card_last_four ? `<span class="text-[10px] font-mono text-slate-400">•••• ${escCoreHtml(r.card_last_four)}</span>` : ''}
                    ${notifiedBadge}
                  </div>
                  <div class="text-[11px] font-mono text-slate-400 mt-0.5">
                    ${cnt} of ${totalCharges} charge${totalCharges === 1 ? '' : 's'} missing • ${formatCurrencyKpi(amt)}
                  </div>
                </div>
                <span class="px-2 py-1 rounded-lg border font-mono font-extrabold text-[11px] shrink-0 ${badgeCls}">
                  ${cnt} Missing
                </span>
              </div>
            `;
          }).join('');

          return `
            <div class="rounded-xl bg-slate-900/80 border border-slate-700/80 p-3 space-y-2">
              <div class="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-slate-800">
                <div class="flex items-center gap-2">
                  <span class="text-xs font-extrabold text-white">${escCoreHtml(formatExportPeriodDisplay(monthKey))}</span>
                  ${mAlerts > 0 ? `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/40">${mAlerts} Alert${mAlerts === 1 ? '' : 's'} (3+)</span>` : ''}
                </div>
                <span class="text-[11px] font-mono font-bold text-amber-300">
                  ${mCount} missing • ${formatCurrencyKpi(mDollars)}
                </span>
              </div>
              <div class="space-y-1.5">${rowsHtml}</div>
            </div>
          `;
        }).join('');
      }

      histPanel.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 class="text-sm font-extrabold text-white">Monthly Missing-Receipt History</h3>
            <p class="text-[11px] text-slate-400">Closed-month snapshots per cardholder from <code class="text-slate-300">employee_monthly_missing_receipts</code>.</p>
          </div>
          <button type="button" onclick="loadMonthlyMissingReceiptHistory(true)" ${missingHistoryLoading ? 'disabled' : ''}
            class="px-3 py-1.5 rounded-xl bg-slate-700 hover:bg-slate-600 text-white font-bold text-[11px] border border-slate-600 transition shrink-0">
            ${missingHistoryLoading ? 'Refreshing...' : '↻ Refresh'}
          </button>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Closed Statement Month</label>
            <select onchange="handleMissingHistoryMonthChange(this.value)" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white font-semibold">
              ${monthOpts}
            </select>
          </div>
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Cardholder Filter</label>
            <select onchange="handleMissingHistoryThresholdChange(this.value)" class="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white font-semibold">
              <option value="0" ${missingHistoryMinMissing === 0 ? 'selected' : ''}>All Cardholders (0+ Missing)</option>
              <option value="1" ${missingHistoryMinMissing === 1 ? 'selected' : ''}>1+ Missing Receipts</option>
              <option value="2" ${missingHistoryMinMissing === 2 ? 'selected' : ''}>2+ Reminder Tier</option>
              <option value="3" ${missingHistoryMinMissing === 3 ? 'selected' : ''}>3+ Admin Alert Tier</option>
            </select>
          </div>
        </div>

        <div class="grid grid-cols-3 gap-2 text-center bg-slate-950/70 border border-slate-800 rounded-xl p-2.5">
          <div>
            <div class="text-[10px] font-bold uppercase text-slate-400">Missing Txns</div>
            <div class="text-xs sm:text-sm font-mono font-bold text-amber-300">${totalMissingCount}</div>
          </div>
          <div>
            <div class="text-[10px] font-bold uppercase text-slate-400">Missing Total</div>
            <div class="text-xs sm:text-sm font-mono font-bold text-white">${formatCurrencyKpi(totalMissingDollars)}</div>
          </div>
          <div>
            <div class="text-[10px] font-bold uppercase text-slate-400">3+ Alerts</div>
            <div class="text-xs sm:text-sm font-mono font-bold text-rose-300">${alertTierCount}</div>
          </div>
        </div>

        <div class="space-y-3">${bodyHtml}</div>
      `;
    };

    // Hook renderReceiptsExportControls so the history panel mounts & lazy-loads automatically
    const _origRenderReceiptsExportControls = window.renderReceiptsExportControls;
    window.renderReceiptsExportControls = function renderReceiptsExportControlsWithHistory() {
      _origRenderReceiptsExportControls();
      window.renderMonthlyMissingReceiptHistory();
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      const isAdmin = typeof currentRole !== 'undefined' && currentRole === 'admin';
      if (isAdmin && token && !missingHistoryLoaded && !missingHistoryLoading && typeof supabaseClient !== 'undefined' && supabaseClient && isOnline) {
        window.loadMonthlyMissingReceiptHistory(false).catch(() => {});
      }
    };

    if (typeof state !== 'undefined' && Array.isArray(state.statementLines)) {
      window.renderReceiptsExportControls();
    }

window.addEventListener('act:logout', () => { missingHistoryRows = []; missingHistoryLoaded = false; missingHistoryError = ''; });
