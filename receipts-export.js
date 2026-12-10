// =========================================================================
// ACT MASTER - RECEIPTS EXPORT & AUDIT BINDER (receipts-export.js)
// Sage 300 CRE CSV export, Searchable Adobe Reader Side-by-Side Audit PDF
// (receipt image left + searchable reconciliation metadata right), and
// One-Click Monthly Audit ZIP Binder (CSV + Tie-Out Summary + PDF + JPEGs).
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

      const periods = Array.from(counts.entries())
        .sort((a, b) => b[0].localeCompare(a[0]))
        .map(([ym, count]) => ({
          value: ym,
          label: `${formatExportPeriodDisplay(ym)} — ${count} record${count === 1 ? '' : 's'}`,
          count
        }));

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

        // Deterministic, clean Windows/Dropbox-safe archive filename for ZIP + PDF cross-reference
        const dateSlug = fields.date || 'NO-DATE';
        const vendSlug = sanitizeFileSlug(fields.vendor || 'UNKNOWN', 24);
        const amtSlug = amtNum !== null ? (amtNum < 0 ? `NEG${Math.abs(amtNum).toFixed(2)}` : amtNum.toFixed(2)) : 'NOAMT';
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
          archiveFileName
        });
      }

      // Sort chronologically (oldest -> newest) so the Audit PDF reads like a bank statement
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
      let grossCharges = 0;
      let totalRefunds = 0;
      let netTotal = 0;
      let withPhotos = 0;
      const stageCounts = { matched: 0, unlinked_ready: 0, linked_missing: 0, missing: 0, unmatched_image: 0 };
      const byEmployee = new Map();
      const byJob = new Map();

      for (const e of entries) {
        const amt = e.amtNum || 0;
        if (amt >= 0) grossCharges += amt;
        else totalRefunds += amt;
        netTotal += amt;
        if (e.line.receipt_image) withPhotos++;
        stageCounts[e.adminStage] = (stageCounts[e.adminStage] || 0) + 1;

        const empKey = e.emp
          ? `${e.emp.full_name} (.... ${e.fields.last4 || '----'})`
          : (e.fields.last4 ? `Unassigned Card (.... ${e.fields.last4})` : 'No Card Assigned');
        const empStat = byEmployee.get(empKey) || { count: 0, total: 0 };
        empStat.count++;
        empStat.total += amt;
        byEmployee.set(empKey, empStat);

        const jobKey = e.job ? e.job.name : 'Unassigned Job';
        const jobStat = byJob.get(jobKey) || { count: 0, total: 0 };
        jobStat.count++;
        jobStat.total += amt;
        byJob.set(jobKey, jobStat);
      }

      return { grossCharges, totalRefunds, netTotal, withPhotos, stageCounts, byEmployee, byJob };
    }

    function getPeriodFileTag(period = selectedExportPeriod, scope = selectedExportScope) {
      const pTag = period === 'ALL' ? `All_${new Date().toISOString().slice(0, 10)}` : period;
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
      setTimeout(() => URL.revokeObjectURL(url), 15000);
    }

    // =========================================================================
    // 2. SAGE 300 CRE CSV & MONTHLY TIE-OUT SUMMARY BUILDERS
    // =========================================================================
    function buildSageCsvText(entries) {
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
        'Receipt_Image_URL',
        'Statement_Month'
      ];

      const rows = entries.map(e => {
        const imgUrl = (e.line.receipt_image && e.line.receipt_image.startsWith('http'))
          ? e.line.receipt_image
          : (e.line.receipt_image ? 'LOCAL_BASE64_IMAGE' : '');

        return [
          e.fields.date || 'MISSING',
          e.fields.last4 || 'MISSING',
          `"${e.emp && e.emp.sage_emp_id ? String(e.emp.sage_emp_id).replace(/"/g, '""') : ''}"`,
          `"${e.emp ? e.emp.full_name.replace(/"/g, '""') : ''}"`,
          `"${(e.fields.vendor || 'MISSING').replace(/"/g, '""')}"`,
          e.amtNum !== null ? e.amtNum.toFixed(2) : 'MISSING',
          e.exportStatus,
          `"${String(e.sageJobNum || '').replace(/"/g, '""')}"`,
          `"${e.job ? e.job.name.replace(/"/g, '""') : 'MISSING'}"`,
          `"${String(e.sageCcNum || '').replace(/"/g, '""')}"`,
          `"${e.cc ? e.cc.name.replace(/"/g, '""') : 'MISSING'}"`,
          `"${imgUrl.replace(/"/g, '""')}"`,
          e.statementMonth || ''
        ].join(',');
      });

      return [headers.join(','), ...rows].join('\n');
    }

    function buildAuditSummaryText(entries, totals, periodLabel) {
      const lines = [
        '========================================================================',
        'ADVANCED CONCRETE TECHNOLOGY, INC. — CREDIT CARD RECONCILIATION SUMMARY',
        '========================================================================',
        `Statement Month: ${periodLabel}`,
        `Scope:           ${selectedExportScope === 'complete' ? 'Complete / Reconciled Only' : 'All Transactions in Statement Month'}`,
        `Generated:       ${new Date().toLocaleString()}`,
        `Total Records:   ${entries.length} (${totals.withPhotos} with receipt images)`,
        '',
        'FINANCIAL TIE-OUT',
        '------------------------------------------------------------------------',
        `Gross Charges:   ${formatCurrencyKpi(totals.grossCharges)}`,
        `Refunds/Credits: ${formatCurrencyKpi(totals.totalRefunds)}`,
        `Net Total:       ${formatCurrencyKpi(totals.netTotal)}`,
        '',
        'RECONCILIATION STATUS BREAKDOWN',
        '------------------------------------------------------------------------',
        `Complete & Linked:         ${totals.stageCounts.matched}`,
        `Linked / Missing Info:     ${totals.stageCounts.linked_missing}`,
        `Filled / Awaiting Stmt:    ${totals.stageCounts.unlinked_ready}`,
        `Unmatched Statement Lines: ${totals.stageCounts.missing}`,
        `Unmatched Images:          ${totals.stageCounts.unmatched_image}`,
        '',
        'BY CARDHOLDER / EMPLOYEE',
        '------------------------------------------------------------------------'
      ];

      Array.from(totals.byEmployee.entries())
        .sort((a, b) => b[1].total - a[1].total)
        .forEach(([label, stat]) => {
          lines.push(`${label.padEnd(40)} ${String(stat.count).padStart(4)} txns   ${formatCurrencyKpi(stat.total).padStart(12)}`);
        });

      lines.push('', 'BY JOB', '------------------------------------------------------------------------');
      Array.from(totals.byJob.entries())
        .sort((a, b) => b[1].total - a[1].total)
        .forEach(([label, stat]) => {
          lines.push(`${label.slice(0, 40).padEnd(40)} ${String(stat.count).padStart(4)} txns   ${formatCurrencyKpi(stat.total).padStart(12)}`);
        });

      lines.push('', 'TRANSACTION INDEX (MATCHES AUDIT PDF PAGE ORDER)', '------------------------------------------------------------------------');
      entries.forEach((e, idx) => {
        const pg = idx + 2; // Page 1 is cover sheet
        const amt = e.amtNum !== null ? formatSignedCurrency(e.amtNum) : 'MISSING';
        const jobTxt = e.job ? e.job.name : 'NO JOB';
        const ccTxt = e.cc ? e.cc.name : 'NO CODE';
        const empTxt = e.emp ? e.emp.full_name : (e.fields.last4 ? `Card ${e.fields.last4}` : 'NO CARD');
        lines.push(`Page ${String(pg).padStart(3)} | ${e.fields.date || 'NO-DATE   '} | ${amt.padStart(10)} | ${(e.fields.vendor || 'UNKNOWN').slice(0, 26).padEnd(26)} | ${empTxt} | ${jobTxt} / ${ccTxt} | ${e.exportStatus}${e.archiveFileName ? ' | ' + e.archiveFileName : ''}`);
      });

      return lines.join('\n');
    }

    function exportReconciledCsv() {
      const entries = getFilteredExportEntries(selectedExportPeriod, selectedExportScope);
      if (!entries.length) {
        showSimpleToast('No Records Match Selected Statement Month', true);
        return;
      }
      const csvText = buildSageCsvText(entries);
      const tag = getPeriodFileTag(selectedExportPeriod, selectedExportScope);
      triggerBlobDownload(new Blob([csvText], { type: 'text/csv;charset=utf-8;' }), `FieldOps_Sage_Reconciled_${tag}.csv`);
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
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          try {
            const isTall = img.naturalHeight > img.naturalWidth * 2.1;
            const c = isTall ? scaleCanvasBounds(img, 1400, 4200) : scaleCanvasMax(img, 1600);
            c.toBlob(async blob => {
              safeReleaseExportCanvas(c);
              if (!blob) return reject(new Error('Canvas JPEG encode returned empty blob'));
              const buf = await blob.arrayBuffer();
              resolve({ bytes: new Uint8Array(buf), format: 'jpg' });
            }, 'image/jpeg', 0.84);
          } catch (err) {
            reject(err);
          }
        };
        img.onerror = () => reject(new Error('Image element could not load URL'));
        img.src = imgSrc;
      });
    }

    async function fetchReceiptBytesForExport(imgSrc) {
      if (!imgSrc) return null;
      try {
        const resp = await fetch(imgSrc);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const fmt = detectImageBytesFormat(bytes);
        if (fmt === 'jpg' || fmt === 'png') {
          return { bytes, format: fmt };
        }
        return await rasterizeImageUrlToJpegBytes(imgSrc);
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

      // -----------------------------------------------------------------------
      // PAGE 1: COVER SHEET & FINANCIAL TIE-OUT SUMMARY
      // -----------------------------------------------------------------------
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
          cover.drawText(sanitizePdfText(formatCurrencyKpi(stat.total)), { x: startX + colW - 65, y, size: 8.5, font: fontBold, color: cDark });
          y -= 16;
        });
        if (rows.length > maxRows) {
          cover.drawText(`+ ${rows.length - maxRows} more (see full CSV / Summary TXT)`, { x: startX + 4, y: y - 2, size: 8, font: fontReg, color: cSlate });
        }
      };

      drawSummaryColumn('SPEND BY CARDHOLDER / EMPLOYEE', totals.byEmployee, MARGIN);
      drawSummaryColumn('SPEND BY JOB', totals.byJob, MARGIN + colW + 16);

      cover.drawText(
        'Tip: Press Ctrl+F in Adobe Reader to search any Vendor, Job Name, Cost Code, Employee, Card Last 4, Date, or Dollar Amount.',
        { x: MARGIN, y: 18, size: 8, font: fontReg, color: cSlate }
      );

      // -----------------------------------------------------------------------
      // RECEIPT PAGES (1 TRANSACTION PER PAGE — IMAGE LEFT, METADATA RIGHT)
      // -----------------------------------------------------------------------
      const LEFT_X = MARGIN;
      const LEFT_W = 410;
      const BOX_Y = 38;
      const BOX_H = PAGE_H - 96; // 516 pt tall

      const RIGHT_X = LEFT_X + LEFT_W + 18;
      const RIGHT_W = PAGE_W - RIGHT_X - MARGIN; // ~308 pt wide

      for (let i = 0; i < entries.length; i++) {
        if (onStatus && (i === 0 || (i + 1) % 5 === 0 || i === entries.length - 1)) {
          onStatus(`Building searchable Audit PDF page ${i + 1} of ${entries.length}...`);
          await new Promise(r => setTimeout(r, 0));
        }

        const e = entries[i];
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
          color: (e.amtNum !== null && e.amtNum < 0) ? rgb(0.49, 0.83, 0.99) : rgb(0.43, 0.91, 0.72)
        });

        // LEFT PANEL: Receipt Image Container
        page.drawRectangle({
          x: LEFT_X, y: BOX_Y, width: LEFT_W, height: BOX_H,
          color: rgb(0.98, 0.98, 0.99), borderColor: cBorder, borderWidth: 1
        });

        const imgData = e.line.receipt_image ? imageCacheMap.get(e.line.receipt_image) : null;
        let embeddedImg = null;
        if (imgData && imgData.bytes) {
          try {
            embeddedImg = imgData.format === 'png'
              ? await pdfDoc.embedPng(imgData.bytes)
              : await pdfDoc.embedJpg(imgData.bytes);
          } catch (embedErr) {
            console.warn('[PDF] Image embed failed for record:', e.line.id, embedErr?.message || embedErr);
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
            ? 'RECEIPT IMAGE COULD NOT BE EMBEDDED (SEE CSV URL)'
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

        // RIGHT PANEL: Searchable Reconciliation Metadata Card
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

        const empLabel = e.emp
          ? `${e.emp.full_name}${e.emp.sage_emp_id ? ' (Sage Emp #' + e.emp.sage_emp_id + ')' : ''}`
          : 'Unassigned Employee';
        const jobLabel = e.job
          ? `${e.job.name}${e.sageJobNum ? ' [Sage #' + e.sageJobNum + ']' : ''}${e.job.isCustom ? ' (Manual)' : ''}`
          : 'MISSING';
        const ccLabel = e.cc
          ? `${e.cc.name}${e.sageCcNum && !e.cc.name.startsWith(e.sageCcNum) ? ' [Code ' + e.sageCcNum + ']' : ''}`
          : 'MISSING';
        const txnTypeLabel = (e.amtNum !== null && e.amtNum < 0) ? 'REFUND / CREDIT' : 'CARD CHARGE';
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
          { label: 'AMOUNT & TYPE', value: `${headerAmt}   (${txnTypeLabel})`, bold: true, size: 10, color: (e.amtNum !== null && e.amtNum < 0) ? cBlue : cDark },
          { label: 'EMPLOYEE / CARDHOLDER', value: empLabel, bold: true, size: 9 },
          { label: 'CARD LAST 4', value: e.fields.last4 ? `XXXX-${e.fields.last4}` : 'MISSING', mono: true, size: 9 },
          { label: 'JOB NAME', value: jobLabel, bold: true, size: 9, color: e.job ? cDark : cRed },
          { label: 'COST CODE', value: ccLabel, bold: true, size: 9, color: e.cc ? cDark : cRed },
          { label: 'STATEMENT RECONCILIATION', value: stmtLinkLabel, size: 8.5 },
          { label: 'EXPORT STATUS', value: e.exportStatus, mono: true, size: 8 },
          { label: 'RECORD ID', value: e.line.id || '', mono: true, size: 7.5 }
        ];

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

      return pdfDoc.save();
    }

    // =========================================================================
    // 5. PUBLIC EXPORT ACTIONS (SEARCHABLE PDF & FULL MONTHLY AUDIT ZIP)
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
      await runWorkerPool(uniqueUrls, 6, async url => {
        const data = await fetchReceiptBytesForExport(url);
        if (data) imageCacheMap.set(url, data);
        done++;
        if (onStatus) onStatus(`Fetching receipt images ${done} of ${uniqueUrls.length}...`);
      });

      return imageCacheMap;
    }

    async function exportSearchableAuditPdf() {
      if (exportJobInFlight) return;
      const entries = getFilteredExportEntries(selectedExportPeriod, selectedExportScope);
      if (!entries.length) {
        showSimpleToast('No Records Match Selected Statement Month', true);
        return;
      }

      exportJobInFlight = true;
      setExportProgressUi('Loading PDF engine...', true);
      try {
        await ensurePdfLibLoaded();
        const totals = computeAuditTotals(entries);
        const periodLabel = formatExportPeriodDisplay(selectedExportPeriod);
        const imageCache = await preloadExportImages(entries, msg => setExportProgressUi(msg, true));
        const pdfBytes = await buildSearchableAuditPdfBytes(entries, totals, imageCache, periodLabel, msg => setExportProgressUi(msg, true));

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

    async function exportMonthlyAuditZip() {
      if (exportJobInFlight) return;
      const entries = getFilteredExportEntries(selectedExportPeriod, selectedExportScope);
      if (!entries.length) {
        showSimpleToast('No Records Match Selected Statement Month', true);
        return;
      }

      exportJobInFlight = true;
      setExportProgressUi('Loading PDF & ZIP engines...', true);
      try {
        const [JSZipLib] = await Promise.all([ensureJsZipLoaded(), ensurePdfLibLoaded()]);
        const totals = computeAuditTotals(entries);
        const periodLabel = formatExportPeriodDisplay(selectedExportPeriod);
        const tag = getPeriodFileTag(selectedExportPeriod, selectedExportScope);

        const imageCache = await preloadExportImages(entries, msg => setExportProgressUi(msg, true));
        const pdfBytes = await buildSearchableAuditPdfBytes(entries, totals, imageCache, periodLabel, msg => setExportProgressUi(msg, true));

        setExportProgressUi('Packing Audit ZIP binder (CSV + Summary + Searchable PDF + JPEGs)...', true);
        const zip = new JSZipLib();
        zip.file(`01_Sage_Reconciled_${tag}.csv`, buildSageCsvText(entries));
        zip.file(`02_Audit_Summary_${tag}.txt`, buildAuditSummaryText(entries, totals, periodLabel));
        zip.file(`03_Searchable_Receipt_Binder_${tag}.pdf`, pdfBytes);

        const imgFolder = zip.folder('receipts');
        let packedImgs = 0;
        for (const e of entries) {
          if (!e.line.receipt_image || !e.archiveFileName) continue;
          const imgData = imageCache.get(e.line.receipt_image);
          if (!imgData || !imgData.bytes) continue;
          const fileName = imgData.format === 'png'
            ? e.archiveFileName.replace(/\.jpg$/i, '.png')
            : e.archiveFileName;
          imgFolder.file(fileName, imgData.bytes);
          packedImgs++;
        }

        const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 5 } });
        triggerBlobDownload(zipBlob, `ACT_Audit_Binder_${tag}.zip`);
        showSimpleToast(`Audit ZIP Ready (${entries.length} txns • ${packedImgs} photos + PDF)`, false);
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
      window.renderReceiptsExportControls();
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
        panel.className = 'bg-slate-800 border border-slate-700 rounded-2xl p-4 sm:p-5 space-y-4 mt-4';
        exportPage.appendChild(panel);
      }

      const periods = getAvailableExportPeriods();
      const validValues = new Set(['ALL', ...periods.map(p => p.value)]);
      if (!validValues.has(selectedExportPeriod)) selectedExportPeriod = 'ALL';

      const entries = getFilteredExportEntries(selectedExportPeriod, selectedExportScope);
      const totals = computeAuditTotals(entries);

      const topCountEl = document.getElementById('exportRecordCount');
      if (topCountEl) topCountEl.textContent = entries.length;

      const periodOpts = `<option value="ALL" ${selectedExportPeriod === 'ALL' ? 'selected' : ''}>All Statement Months (${(state.statementLines || []).length} total)</option>` +
        periods.map(p => `<option value="${p.value}" ${selectedExportPeriod === p.value ? 'selected' : ''}>${escCoreHtml(p.label)}</option>`).join('');

      panel.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 class="text-sm font-extrabold text-white">Monthly Audit Binder &amp; Searchable PDF</h3>
            <p class="text-[11px] text-slate-400">Pulls strictly by manually assigned Statement Month (ignoring transaction/post dates).</p>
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

    if (typeof state !== 'undefined' && Array.isArray(state.statementLines)) {
      window.renderReceiptsExportControls();
    }
