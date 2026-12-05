// =========================================================================
// ACT MASTER - RECEIPTS & STATEMENT RECONCILIATION (receipts.js)
// Multi-tier iPhone HEIC decoding, vertical multi-page PDF invoice stitching,
// fast 4-image batched Gemini 4 Hydrogen OCR w/ rolling worker pool & 429
// backoff, Tap-to-Upload missing charges, Auto-default Card & active Time
// Clock job, Duplicate Receipt catch, Supabase Realtime sync, card payment
// filtering, negative refund/credit tracking, roster-aware matching & CSV.
// Depends on globals from app-core.js.
// =========================================================================

    let stagedReceiptsList = [];
    let lastProcessedMedia = null;
    const modalNotListedItems = new Set();

    // Group 2 automation state
    let targetedStatementId = null;
    let crewJobUserTouched = false;
    let crewAutoSelectedJobName = '';
    let lastCrewViewEmpId = null;
    let bulkOperationInFlight = false;
    let receiptsRealtimeChannel = null;
    let receiptsRealtimePullTimer = null;
    let receiptsRealtimePullInFlight = false;
    let lastLocalReceiptWriteAt = 0;

    // Serialize WASM HEIC decoding so concurrent bulk workers never OOM mobile browsers
    let heicDecodeTail = Promise.resolve();
    function withHeicDecodeLock(fn) {
      const next = heicDecodeTail.then(fn, fn);
      heicDecodeTail = next.catch(() => {});
      return next;
    }

    // =========================================================================
    // 1. CURRENCY, REFUND, JOB/CODE SORTING & ROSTER CARD HELPERS
    // =========================================================================
    function sortJobsAlphabetically(jobsList) {
      return [...(jobsList || [])].sort((a, b) =>
        String(a?.name || '').trim().localeCompare(
          String(b?.name || '').trim(),
          undefined,
          { numeric: true, sensitivity: 'base' }
        )
      );
    }

    function sortCostCodesNumerically(codesList) {
      return [...(codesList || [])].sort((a, b) => {
        const aKey = String(a?.sage_cost_code || a?.name || '').trim();
        const bKey = String(b?.sage_cost_code || b?.name || '').trim();
        const aNum = aKey.match(/^(\d+(?:\.\d+)?)/);
        const bNum = bKey.match(/^(\d+(?:\.\d+)?)/);
        if (aNum && bNum) {
          const diff = parseFloat(aNum[1]) - parseFloat(bNum[1]);
          if (diff !== 0) return diff;
        } else if (aNum && !bNum) {
          return -1;
        } else if (!aNum && bNum) {
          return 1;
        }
        const cmp = aKey.localeCompare(bKey, undefined, { numeric: true, sensitivity: 'base' });
        if (cmp !== 0) return cmp;
        return String(a?.name || '').trim().localeCompare(
          String(b?.name || '').trim(),
          undefined,
          { numeric: true, sensitivity: 'base' }
        );
      });
    }

    function formatSignedCurrency(val) {
      if (val === null || val === undefined || isNaN(Number(val))) return '';
      const num = Number(val);
      return `${num < 0 ? '-' : ''}$${Math.abs(num).toFixed(2)}`;
    }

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
        if (changed) touched.push(s);
      }
      return touched;
    }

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

    // Hooks invoked by app-core.js
    window.postLoadReceiptsCleanup = function postLoadReceiptsCleanup(loadedState) {
      if (!loadedState || !Array.isArray(loadedState.statementLines)) return;
      loadedState.statementLines.forEach(row => hydrateLinkedStatementFields(row, loadedState.cards));
      scrubBogusStatementCardNumbers(loadedState.statementLines, loadedState.cards);
      initReceiptsRealtime();
    };

    window.flushOfflineReceiptsQueue = async function flushOfflineReceiptsQueue(showToast = false) {
      if (!isOnline || !Array.isArray(state.offlineQueue) || state.offlineQueue.length === 0) return;
      const queued = state.offlineQueue.splice(0, state.offlineQueue.length);
      const touched = [];
      queued.forEach(item => {
        let res = null;
        if (item.target_statement_id) {
          const target = state.statementLines.find(s => s.id === item.target_statement_id && !s.receipt_image);
          if (target) res = applyReceiptOntoStatementLine(target, item);
        }
        if (!res) res = integrateUploadedReceipt(item);
        if (res) touched.push(res);
      });
      await persistBatchStatementLines(touched, []);
      if (showToast) showSimpleToast(`Synced ${queued.length} Offline Receipt(s)`, false);
    };

    window.onReceiptsModalClose = function onReceiptsModalClose() {
      modalNotListedItems.clear();
    };

    // =========================================================================
    // 2. SUPABASE REALTIME SYNC + PARALLEL STORAGE UPLOADS & TARGETED SYNC
    // =========================================================================
    function initReceiptsRealtime() {
      if (!supabaseClient || !isOnline || receiptsRealtimeChannel) return;
      try {
        receiptsRealtimeChannel = supabaseClient
          .channel('act-receipts-live')
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'statement_lines' },
            () => {
              if (bulkOperationInFlight) return;
              if (Date.now() - lastLocalReceiptWriteAt < 1400) return;
              clearTimeout(receiptsRealtimePullTimer);
              receiptsRealtimePullTimer = setTimeout(pullStatementLinesRealtime, 750);
            }
          )
          .subscribe();
      } catch (e) {
        receiptsRealtimeChannel = null;
      }
    }

    async function pullStatementLinesRealtime() {
      if (!supabaseClient || !isOnline || receiptsRealtimePullInFlight || bulkOperationInFlight) return;
      if (typeof pendingSingleLineSaveTimer !== 'undefined' && pendingSingleLineSaveTimer) return;
      if (typeof pendingSingleLineItem !== 'undefined' && pendingSingleLineItem) return;

      receiptsRealtimePullInFlight = true;
      try {
        const { data, error } = await supabaseClient
          .from('statement_lines')
          .select('*')
          .order('post_date', { ascending: false });

        if (error || !Array.isArray(data)) return;

        const nextLines = data.map(row => hydrateLinkedStatementFields({
          ...row,
          amount: row.amount !== null && row.amount !== undefined ? Number(row.amount) : null,
          ocr_amount: row.ocr_amount !== null && row.ocr_amount !== undefined ? Number(row.ocr_amount) : null
        }, state.cards));

        scrubBogusStatementCardNumbers(nextLines, state.cards);
        state.statementLines = nextLines;

        try {
          const db = await openDatabase();
          db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(state, 'main');
        } catch (e) {}

        const activeTag = document.activeElement?.tagName;
        const isTyping = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
        if (typeof window.renderReceiptsAdminView === 'function') {
          window.renderReceiptsAdminView();
        }
        if (!isTyping && stagedReceiptsList.length === 0 && typeof renderCrewView === 'function') {
          renderCrewView();
        }
      } catch (err) {
        console.warn('[Receipts] Realtime pull skipped:', err?.message || err);
      } finally {
        receiptsRealtimePullInFlight = false;
      }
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

    async function persistBatchStatementLines(touchedItems = [], deletedIds = [], onStatus = null) {
      lastLocalReceiptWriteAt = Date.now();
      const liveIds = new Set(state.statementLines.map(s => s.id));
      const uniqueMap = new Map();
      (touchedItems || []).forEach(item => {
        if (item && liveIds.has(item.id)) uniqueMap.set(item.id, item);
      });
      const uniqueTouched = Array.from(uniqueMap.values());
      const cleanDeleted = [...new Set((deletedIds || []).filter(Boolean))];

      // 1. Upload any new base64 receipt JPEGs to Supabase Storage 6 in parallel
      if (supabaseClient && isOnline) {
        const toUpload = uniqueTouched.filter(
          item => item.receipt_image && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(item.receipt_image)
        );
        if (toUpload.length > 0) {
          let uploaded = 0;
          await runWorkerPool(toUpload, 6, async item => {
            item.receipt_image = await ensureReceiptUploadedToStorage(item.id, item.receipt_image);
            uploaded++;
            if (onStatus) onStatus(`Uploading receipt photos ${uploaded}/${toUpload.length}...`);
          });
        }
      }

      // 2. Write local IndexedDB snapshot once
      try {
        const db = await openDatabase();
        db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(state, 'main');
      } catch (e) {}

      if (!supabaseClient || !isOnline) return;

      // 3. Delete merged/removed rows in chunks of 50
      if (cleanDeleted.length > 0) {
        if (onStatus) onStatus(`Syncing ${uniqueTouched.length} record(s) to cloud...`);
        for (let i = 0; i < cleanDeleted.length; i += 50) {
          const slice = cleanDeleted.slice(i, i + 50);
          try {
            await supabaseClient.from('statement_lines').delete().in('id', slice);
          } catch (e) {}
        }
      }

      // 4. Upsert ONLY touched statement_lines in chunks of 50
      if (uniqueTouched.length > 0) {
        if (onStatus) onStatus(`Saving ${uniqueTouched.length} record(s) to Supabase...`);
        const mapped = uniqueTouched.map(mapStatementLineForSupabase);
        for (let i = 0; i < mapped.length; i += 50) {
          const slice = mapped.slice(i, i + 50);
          try {
            await supabaseClient.from('statement_lines').upsert(slice);
          } catch (err) {
            console.warn('Batch statement_lines upsert warning:', err);
          }
        }
      }
      lastLocalReceiptWriteAt = Date.now();
    }

    // =========================================================================
    // 3. IMAGE PROCESSING, MULTI-TIER HEIC DECODER & VERTICAL PDF STITCHING
    // =========================================================================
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

    function scaleCanvasBounds(sourceEl, maxWidth, maxHeight) {
      const sw = sourceEl.width || sourceEl.naturalWidth || 1000;
      const sh = sourceEl.height || sourceEl.naturalHeight || 1000;
      const ratio = Math.min(maxWidth / sw, maxHeight / sh, 1);
      const w = Math.max(1, Math.round(sw * ratio));
      const h = Math.max(1, Math.round(sh * ratio));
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

    window.actConvertHeicToJpegBlob = async function actConvertHeicToJpegBlob(file, quality = 0.90) {
      try {
        const nativeCanvas = await decodeBlobToCanvas(file, 2400);
        const nativeBlob = await new Promise(res => nativeCanvas.toBlob(res, 'image/jpeg', quality));
        if (nativeBlob && nativeBlob.size > 0) return nativeBlob;
      } catch (e) {}

      return withHeicDecodeLock(async () => {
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
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
      }

      const rawBytes = new Uint8Array(await file.arrayBuffer());
      let pdf;
      try {
        pdf = await window.pdfjsLib.getDocument({ data: rawBytes.slice() }).promise;
      } catch (workerErr) {
        console.warn('[PDF] Worker load failed, retrying inline without worker:', workerErr);
        pdf = await window.pdfjsLib.getDocument({ data: rawBytes.slice(), disableWorker: true }).promise;
      }

      const totalPages = Math.max(1, pdf.numPages || 1);

      const pageNums = [];
      if (totalPages <= 6) {
        for (let p = 1; p <= totalPages; p++) pageNums.push(p);
      } else {
        pageNums.push(1, 2, 3, 4, 5, totalPages);
      }

      const targetWidth = pageNums.length === 1 ? 1800 : (pageNums.length <= 3 ? 1400 : 1150);
      const separatorH = 26;
      const renderedPages = [];
      let maxW = 0;
      let totalH = 0;

      for (const pNum of pageNums) {
        const page = await pdf.getPage(pNum);
        const baseVp = page.getViewport({ scale: 1 });
        const scale = Math.min(2.2, Math.max(0.85, targetWidth / (baseVp.width || 612)));
        const vp = page.getViewport({ scale });
        const pc = document.createElement('canvas');
        pc.width = Math.round(vp.width);
        pc.height = Math.round(vp.height);
        const pCtx = pc.getContext('2d');
        pCtx.fillStyle = '#ffffff';
        pCtx.fillRect(0, 0, pc.width, pc.height);
        await page.render({ canvasContext: pCtx, viewport: vp }).promise;

        renderedPages.push({ pageNum: pNum, canvas: pc });
        if (pc.width > maxW) maxW = pc.width;
        totalH += pc.height;
      }

      if (renderedPages.length > 1) {
        totalH += separatorH * (renderedPages.length - 1);
      }

      const safeMaxHeight = 5600;
      const downscale = totalH > safeMaxHeight ? (safeMaxHeight / totalH) : 1;
      const stitched = document.createElement('canvas');
      stitched.width = Math.max(1, Math.round(maxW * downscale));
      stitched.height = Math.max(1, Math.round(totalH * downscale));

      const ctx = stitched.getContext('2d');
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
      });

      const isMulti = renderedPages.length > 1;
      const displayCanvas = scaleCanvasBounds(stitched, 1800, 5600);
      const ocrCanvas = scaleCanvasBounds(stitched, 1450, 4800);

      return {
        ok: true,
        isMultiPagePdf: isMulti,
        pageCount: totalPages,
        sourceCanvas: stitched,
        displayDataUrl: displayCanvas.toDataURL('image/jpeg', isMulti ? 0.84 : 0.88),
        ocrBase64: ocrCanvas.toDataURL('image/jpeg', 0.80).split(',')[1],
        mimeType: 'image/jpeg'
      };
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

      let masterCanvas = null;
      try {
        masterCanvas = await decodeBlobToCanvas(workingBlob, 2200);
      } catch (firstErr) {
        if (!triedHeicConvert) {
          try {
            const converted = await window.actConvertHeicToJpegBlob(file, 0.90);
            masterCanvas = await decodeBlobToCanvas(converted, 2200);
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

      const displayDataUrl = masterCanvas.toDataURL('image/jpeg', 0.86);
      const ocrBase64 = scaleCanvasMax(masterCanvas, 1024).toDataURL('image/jpeg', 0.70).split(',')[1];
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

    // =========================================================================
    // 4. GEMINI 4 HYDROGEN OCR (RETRY BACKOFF + 4-IMAGE MULTI-BATCH + SPLITTER)
    // =========================================================================
    function normalizeOcrAmount(raw) {
      if (raw === null || raw === undefined || raw === '') return null;
      const str = String(raw).trim();
      if (!str || str.toLowerCase() === 'null') return null;
      const isNeg = /^\(.*\)$/.test(str) || str.startsWith('-') || str.endsWith('-') || /\b(?:cr|credit|refund)\b/i.test(str);
      const cleaned = str.replace(/[^0-9.]/g, '');
      if (!cleaned) return null;
      const val = parseFloat(cleaned);
      if (isNaN(val) || val === 0) return null;
      return isNeg ? -Math.abs(val) : Math.abs(val);
    }

    function normalizeOcrLastFour(raw) {
      if (!raw) return null;
      const str = String(raw).trim();
      if (!str || str.toLowerCase() === 'null') return null;
      const d = str.replace(/\D/g, '');
      return d.length === 4 ? d : (d.length > 4 ? d.slice(-4) : null);
    }

    async function callGeminiHydrogenWithRetry(payload, maxRetries = 3) {
      let lastRes = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const res = await callGeminiWithFallback(payload, { strictHydrogen: true });
        if (res.ok) return res;
        lastRes = res;
        const msg = String(res.errorReason || '');
        const isTransient = /429|quota|rate|exhausted|503|502|500|overloaded|timed out|network/i.test(msg);
        if (!isTransient || attempt === maxRetries) break;
        const waitMs = Math.round((1100 * Math.pow(2, attempt)) + Math.random() * 450);
        await new Promise(r => setTimeout(r, waitMs));
      }
      return lastRes || { ok: false, errorReason: 'Gemini 4 Hydrogen request failed.' };
    }

    async function extractReceiptOcrStrict(processedMedia) {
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
3. "is_refund" & sign: If this document is a REFUND, MERCHANDISE RETURN, or CREDIT MEMO (money credited back to the card), set "is_refund": true AND return "amount" as a NEGATIVE number (e.g. -45.20). For normal purchases, set "is_refund": false and return a positive number.
4. "date": Read the transaction/invoice date printed on the document (e.g. '07-31-2026' -> '2026-07-31').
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
        });

        if (!apiResult.ok) {
          return { vendor: null, amount: null, post_date: null, last_four: null, errorReason: apiResult.errorReason };
        }

        const rawText = (apiResult.data?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought && p.text).map(p => p.text).join('\n');
        const cleaned = rawText.replace(/```json|```/gi, '').trim();
        const parsed = JSON.parse(cleaned.match(/\{[\s\S]*\}/)?.[0] || cleaned);

        const vendor = (typeof parsed.vendor === 'string' && parsed.vendor.trim() && parsed.vendor.trim().toLowerCase() !== 'null')
          ? parsed.vendor.trim().toUpperCase() : null;

        let amt = normalizeOcrAmount(parsed.amount);
        if (amt !== null && parsed.is_refund === true) {
          amt = -Math.abs(amt);
        }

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
      if (mediaList.length === 1) {
        const single = await splitAndScanReceipts(mediaList[0]);
        return [single];
      }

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
2. "amount": Final TOTAL charged or refunded. If it is a REFUND, RETURN, or CREDIT MEMO, set "is_refund": true and return a NEGATIVE number (e.g. -45.20).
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

      const finalOutputs = new Array(mediaList.length);
      for (let i = 0; i < mediaList.length; i++) {
        const media = mediaList[i];
        const entry = byIndex.get(i + 1);

        if (!entry) {
          if (batchApiError && /API Key|not available|rejected/i.test(batchApiError)) {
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
        let amt = normalizeOcrAmount(entry.amount);
        if (amt !== null && entry.is_refund === true) amt = -Math.abs(amt);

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
      "is_refund": false,
      "date": "YYYY-MM-DD or null",
      "last_four": "4-digit masked payment card number (e.g. from XXXX2862) or null"
    }
  ]
}
Rules: Never use store numbers, zip codes, or invoice numbers as last_four. Read the final total for amount. If a receipt is a REFUND, RETURN, or CREDIT MEMO, set is_refund: true and return amount as a negative number (e.g. -45.20).`;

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
        });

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
      if (processedMedia.isMultiPagePdf) {
        const pdfOcr = await extractReceiptOcrStrict(processedMedia);
        return [{
          index: 1,
          totalSplit: 1,
          displayDataUrl: processedMedia.displayDataUrl,
          ocr: pdfOcr
        }];
      }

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
              displayDataUrl: scaleCanvasMax(cropCan, 1800).toDataURL('image/jpeg', 0.86),
              ocrBase64: scaleCanvasMax(cropCan, 1024).toDataURL('image/jpeg', 0.72).split(',')[1],
              mimeType: 'image/jpeg'
            };

            let initAmt = normalizeOcrAmount(item.amount);
            if (initAmt !== null && item.is_refund === true) initAmt = -Math.abs(initAmt);

            const initialOcr = {
              vendor: (typeof item.vendor === 'string' && item.vendor.trim() && item.vendor.trim().toLowerCase() !== 'null') ? item.vendor.trim().toUpperCase() : null,
              amount: initAmt,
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
        let fastAmt = normalizeOcrAmount(d0.amount);
        if (fastAmt !== null && d0.is_refund === true) fastAmt = -Math.abs(fastAmt);

        const fastSingle = {
          vendor: (typeof d0.vendor === 'string' && d0.vendor.trim() && d0.vendor.trim().toLowerCase() !== 'null') ? d0.vendor.trim().toUpperCase() : null,
          amount: fastAmt,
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

    // =========================================================================
    // 5. TAP-TO-UPLOAD MISSING CHARGES, DUPLICATE CATCH & CREW CAPTURE WORKFLOW
    // =========================================================================
    function openMissingReceiptUploadPrompt(stmtId) {
      const stmt = state.statementLines.find(s => s.id === stmtId);
      if (!stmt) return;
      const amtStr = formatSignedCurrency(stmt.amount || 0);
      const isRef = Number(stmt.amount) < 0;

      document.getElementById('modalTitle').textContent = 'Upload Missing Receipt';
      document.getElementById('modalBody').innerHTML = `
        <div class="space-y-3.5 text-xs">
          <div class="p-3 rounded-xl bg-slate-950 border border-emerald-500/40 space-y-1">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[10px] font-bold uppercase tracking-wider text-emerald-400">Linking Directly To Statement Line</span>
              <span class="font-mono font-extrabold ${isRef ? 'text-sky-300' : 'text-emerald-400'} text-sm">${escCoreHtml(amtStr)}</span>
            </div>
            <div class="text-sm font-bold text-white break-words">${escCoreHtml(stmt.vendor || 'Unknown Vendor')}</div>
            <div class="text-[11px] text-slate-400 font-mono">
              ${escCoreHtml(stmt.post_date || 'No Date')}${stmt.last_four ? ` • •••• ${escCoreHtml(stmt.last_four)}` : ''}
            </div>
          </div>

          <p class="text-[11px] text-slate-300 leading-relaxed">
            Take a picture or choose a saved photo/PDF. It will automatically attach to this charge and fill in any faded or missing fields from the statement.
          </p>

          <div class="grid grid-cols-2 gap-2.5">
            <button type="button" onclick="triggerTargetedReceiptCapture('${stmt.id}', 'camera')"
              class="py-3.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow transition">
              📷 Take Picture
            </button>
            <button type="button" onclick="triggerTargetedReceiptCapture('${stmt.id}', 'file')"
              class="py-3.5 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-white border border-slate-600 font-bold text-xs transition">
              📎 Choose Photo / PDF
            </button>
          </div>

          <button type="button" onclick="closeModal()"
            class="w-full py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-slate-400 font-bold text-xs transition">
            Cancel
          </button>
        </div>
      `;
      document.getElementById('appModal').classList.remove('hidden');
    }

    function triggerTargetedReceiptCapture(stmtId, source) {
      targetedStatementId = stmtId;
      document.getElementById('appModal')?.classList.add('hidden');
      const inputId = source === 'camera' ? 'cameraInput' : 'singleFileInput';
      const el = document.getElementById(inputId);
      if (el) el.click();
    }

    function clearTargetedStatementLink() {
      targetedStatementId = null;
      renderCrewStagedReceiptsUI();
    }

    function scrollCrewInspectionIntoView() {
      const box = document.getElementById('crewInspectionBox');
      if (box && !box.classList.contains('hidden')) {
        try {
          box.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch (e) {}
      }
    }

    function findPotentialDuplicateReceipt(payload, excludeId = null) {
      if (payload.amount === null || payload.amount === undefined) return null;
      const pAmt = Number(payload.amount);
      const pDateMs = payload.post_date ? Date.parse(payload.post_date) : NaN;
      const pCard = payload.last_four || null;

      const checkList = [
        ...state.statementLines.filter(s => Boolean(s.receipt_image)),
        ...(state.offlineQueue || []).filter(q => Boolean(q.receipt_image))
      ];

      for (const existing of checkList) {
        if (excludeId && existing.id === excludeId) continue;
        const fields = existing.id && state.statementLines.includes(existing)
          ? getResolvedDisplayFields(existing)
          : {
              vendor: existing.vendor,
              amount: existing.amount,
              date: normalizeOcrDate(existing.post_date),
              last4: existing.last_four
            };

        if (fields.amount === null || fields.amount === undefined) continue;
        if (Math.abs(Number(fields.amount) - pAmt) > 0.02) continue;

        const eDateMs = fields.date ? Date.parse(fields.date) : NaN;
        const bothHaveDates = !isNaN(pDateMs) && !isNaN(eDateMs);
        if (bothHaveDates) {
          const diffDays = Math.abs(pDateMs - eDateMs) / (1000 * 60 * 60 * 24);
          if (diffDays > 1) continue;
        }

        const vScore = vendorSimilarityScore(payload.vendor, fields.vendor);

        if (pCard && fields.last4) {
          if (pCard !== fields.last4) continue;
          if (bothHaveDates || vScore >= 20) return { item: existing, fields };
        } else {
          if (bothHaveDates && vScore >= 20) return { item: existing, fields };
        }
      }

      return null;
    }

    function showDuplicateReceiptWarningModal(duplicateMatch) {
      const { item, fields } = duplicateMatch;
      const card = fields.last4 ? state.cards.find(c => c.last_four === fields.last4) : null;
      const emp = card ? state.employees.find(e => e.id === card.assigned_employee_id) : null;
      const job = findJobAnywhere(item.job_id);

      document.getElementById('modalTitle').textContent = 'Possible Duplicate Receipt';
      document.getElementById('modalBody').innerHTML = `
        <div class="space-y-3 text-xs">
          <div class="p-3 rounded-xl bg-amber-950/70 border border-amber-500/50 text-amber-200 font-semibold leading-relaxed">
            A receipt with the same total, date, and card is already uploaded. Review below to avoid a duplicate entry:
          </div>

          <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 flex items-center gap-3">
            ${item.receipt_image ? `<img src="${item.receipt_image}" class="w-14 h-14 rounded-lg object-cover border border-slate-700 shrink-0" />` : ''}
            <div class="min-w-0 space-y-0.5">
              <div class="font-bold text-white truncate">${escCoreHtml(fields.vendor || 'Unknown Vendor')}</div>
              <div class="font-mono font-bold text-emerald-400">${formatSignedCurrency(fields.amount)}</div>
              <div class="text-[11px] text-slate-400">
                ${escCoreHtml(fields.date || 'No Date')}${fields.last4 ? ` • •••• ${escCoreHtml(fields.last4)}${emp ? ' (' + escCoreHtml(emp.full_name) + ')' : ''}` : ''}
              </div>
              ${job ? `<div class="text-[11px] text-emerald-300 font-semibold truncate">Job: ${escCoreHtml(job.name)}</div>` : ''}
            </div>
          </div>

          <div class="grid grid-cols-2 gap-2 pt-1">
            <button type="button" onclick="closeModal()"
              class="py-3 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-white border border-slate-600 font-bold text-xs transition">
              Cancel Upload
            </button>
            <button type="button" onclick="closeModal(); submitCrewReceipt(true);"
              class="py-3 px-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold text-xs shadow transition">
              Submit Anyway
            </button>
          </div>
        </div>
      `;
      document.getElementById('appModal').classList.remove('hidden');
    }

    async function handleCrewSingleFile(event) {
      const inputEl = event.target;
      const file = inputEl?.files?.[0];
      if (!file) return;

      document.getElementById('captureButtonsGrid')?.classList.add('hidden');
      document.getElementById('crewInspectionBox')?.classList.remove('hidden');

      const statusBadge = document.getElementById('ocrStatusBadge');
      const container = document.getElementById('crewStagedReceiptsContainer');
      const submitBtn = document.getElementById('submitReceiptBtn');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Converting & Scanning Receipt(s)...';
      }
      if (statusBadge) {
        statusBadge.textContent = 'Preparing Photo / PDF...';
        statusBadge.className = 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-indigo-500/20 text-indigo-300 animate-pulse';
      }
      if (container) {
        container.innerHTML = `<div class="p-6 text-center text-xs text-slate-300 font-semibold">Preparing "${escCoreHtml(file.name)}" (converting HEIC or stitching PDF pages)...</div>`;
      }

      showSimpleToast(`Processing ${file.name}...`, false);
      setTimeout(scrollCrewInspectionIntoView, 60);

      let processed = null;
      try {
        processed = await processFileToDataUrl(file);
      } catch (err) {
        processed = { ok: false, error: err?.message || 'Unexpected error reading file.' };
      } finally {
        try { inputEl.value = ''; } catch (e) {}
      }

      if (!processed || !processed.ok) {
        const errMsg = processed?.error || 'Could not process receipt file.';
        if (statusBadge) {
          statusBadge.textContent = 'File Load Error';
          statusBadge.className = 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300 border border-red-500/40';
        }
        if (container) {
          container.innerHTML = `
            <div class="p-4 rounded-xl bg-red-950/90 border border-red-500 text-red-100 text-xs space-y-2.5">
              <div class="font-bold">Could not open "${escCoreHtml(file.name)}"</div>
              <div class="text-[11px] opacity-90">${escCoreHtml(errMsg)}</div>
              <button type="button" onclick="resetCrewFormInputs()" class="w-full py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs border border-slate-700">
                Try Another File
              </button>
            </div>
          `;
        }
        showSimpleToast(errMsg, true);
        setTimeout(scrollCrewInspectionIntoView, 60);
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

      const pageNote = processed.isMultiPagePdf ? ` (${processed.pageCount}-page stitched PDF)` : '';
      statusBadge.textContent = `Scanning via Gemini 4 Hydrogen${pageNote}...`;
      statusBadge.className = 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-indigo-500/20 text-indigo-300 animate-pulse';
      container.innerHTML = `<div class="p-6 text-center text-xs text-slate-400">Reading printed values via Gemini 4 Hydrogen...</div>`;

      const splitItems = await splitAndScanReceipts(processed);

      const activeEmpCard = activeCrewEmployeeId
        ? state.cards.find(c => c.assigned_employee_id === activeCrewEmployeeId)
        : null;
      const targetStmt = targetedStatementId
        ? state.statementLines.find(s => s.id === targetedStatementId && !s.receipt_image)
        : null;

      stagedReceiptsList = splitItems.map((item, i) => {
        let vendor = item.ocr.vendor;
        let amount = item.ocr.amount;
        let postDate = item.ocr.post_date;
        let lastFour = item.ocr.last_four;
        let cardAutoFilled = false;
        let cardMismatchWarning = '';

        if (targetStmt && splitItems.length === 1) {
          vendor = vendor || targetStmt.vendor || null;
          if (amount === null && targetStmt.amount !== null && targetStmt.amount !== undefined) amount = targetStmt.amount;
          postDate = postDate || normalizeOcrDate(targetStmt.post_date) || null;
          if (!lastFour && targetStmt.last_four) lastFour = targetStmt.last_four;
        }

        if ((!lastFour || isStoreNumberFromVendor(lastFour, vendor)) && activeEmpCard?.last_four) {
          lastFour = activeEmpCard.last_four;
          cardAutoFilled = true;
        } else if (lastFour && activeEmpCard?.last_four && lastFour !== activeEmpCard.last_four && isKnownRosterCard(lastFour)) {
          const otherCard = state.cards.find(c => c.last_four === lastFour);
          const otherEmp = otherCard ? state.employees.find(e => e.id === otherCard.assigned_employee_id) : null;
          if (otherEmp) {
            cardMismatchWarning = `Scanned card •••• ${lastFour} belongs to ${otherEmp.full_name}`;
          }
        }

        return {
          fileName: splitItems.length > 1 ? `${fileName} (Receipt ${i + 1} of ${splitItems.length})` : fileName,
          receipt_image: item.displayDataUrl,
          vendor,
          amount,
          post_date: postDate,
          last_four: lastFour,
          cardAutoFilled,
          cardMismatchWarning,
          errorReason: item.ocr.errorReason,
          pageCount: processed.pageCount || 1
        };
      });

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
        statusBadge.textContent = anyMissing ? 'OCR Incomplete' : `OCR Complete (4 Hydrogen${pageNote})`;
        statusBadge.className = anyMissing
          ? 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300 border border-red-500/40'
          : 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-emerald-500/20 text-emerald-300';
      }

      submitBtn.disabled = false;
      submitBtn.className = 'w-full py-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.99] text-white font-bold text-sm shadow-lg transition cursor-pointer';
      submitBtn.textContent = targetStmt
        ? 'Submit & Link Directly to Statement'
        : (totalCount > 1 ? `Submit All ${totalCount} Split Receipts` : 'Submit Receipt');

      setTimeout(scrollCrewInspectionIntoView, 80);
    }

    function renderCrewStagedReceiptsUI() {
      const container = document.getElementById('crewStagedReceiptsContainer');
      if (!container) return;

      const targetStmt = targetedStatementId
        ? state.statementLines.find(s => s.id === targetedStatementId && !s.receipt_image)
        : null;

      const targetBannerHtml = targetStmt ? `
        <div class="p-2.5 rounded-xl bg-emerald-950/60 border border-emerald-500/50 flex items-center justify-between gap-2 text-[11px]">
          <div class="min-w-0">
            <div class="font-extrabold text-emerald-300 uppercase tracking-wider text-[10px]">Direct Link Target</div>
            <div class="font-bold text-white truncate">${escCoreHtml(targetStmt.vendor || 'Unknown')} • ${formatSignedCurrency(targetStmt.amount || 0)} (${escCoreHtml(targetStmt.post_date || 'No Date')})</div>
          </div>
          <button type="button" onclick="clearTargetedStatementLink()" class="px-2 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 font-bold text-[10px] shrink-0">
            Clear
          </button>
        </div>
      ` : '';

      container.innerHTML = targetBannerHtml + stagedReceiptsList.map((r, idx) => {
        const isRefund = r.amount !== null && r.amount < 0;
        const vClass = r.vendor !== null
          ? 'w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white font-semibold'
          : 'w-full bg-red-950/90 border-2 border-red-500 rounded-lg px-2.5 py-2 text-xs text-red-100 placeholder-red-300 font-bold';
        const aClass = r.amount !== null
          ? `w-full bg-slate-950 border ${isRefund ? 'border-sky-500 text-sky-300' : 'border-slate-700 text-white'} rounded-lg px-2.5 py-2 text-xs font-mono font-bold`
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
            ${r.pageCount > 1 ? `<div class="text-[11px] font-bold text-sky-300">Stitched ${r.pageCount}-Page PDF Invoice</div>` : ''}
            ${r.errorReason ? `<div class="p-2 rounded-lg bg-red-950 border border-red-500/60 text-[11px] text-red-200 font-semibold">${escCoreHtml(r.errorReason)}</div>` : ''}
            ${r.cardMismatchWarning ? `<div class="p-2 rounded-lg bg-amber-950/80 border border-amber-500/50 text-[11px] text-amber-200 font-semibold">⚠ ${escCoreHtml(r.cardMismatchWarning)}</div>` : ''}
            <div onclick="openFullscreenZoom(stagedReceiptsList[${idx}].receipt_image)" class="relative cursor-pointer rounded-xl overflow-auto border border-slate-800 bg-black flex items-center justify-center max-h-72">
              <img src="${r.receipt_image}" class="w-auto h-auto max-h-64 object-contain mx-auto" alt="Receipt Preview" />
              <div class="sticky bottom-2 right-2 bg-black/80 text-white text-[11px] font-semibold px-2.5 py-1 rounded-lg pointer-events-none border border-slate-700">Tap to Full-Screen Zoom</div>
            </div>
            <div class="grid grid-cols-3 gap-2 pt-1">
              <div class="col-span-2">
                <label class="block text-[11px] text-slate-400 mb-0.5">Vendor (Scanned)</label>
                <input type="text" value="${escCoreHtml(r.vendor || '')}" placeholder="Missing: Vendor" oninput="handleStagedFieldFix(${idx}, 'vendor', this)" class="${vClass}" />
              </div>
              <div>
                <div class="flex items-center justify-between mb-0.5">
                  <label class="text-[11px] text-slate-400">Total ($)</label>
                  <button type="button" onclick="toggleStagedRefundSign(${idx})" class="text-[10px] font-bold px-1.5 py-0.2 rounded ${isRefund ? 'bg-sky-500/25 text-sky-300 border border-sky-400/50' : 'bg-slate-800 text-slate-400 border border-slate-700'}">
                    ${isRefund ? 'Refund (−)' : 'Charge (+)'}
                  </button>
                </div>
                <input type="number" step="0.01" value="${r.amount !== null ? r.amount.toFixed(2) : ''}" placeholder="Missing" oninput="handleStagedFieldFix(${idx}, 'amount', this)" class="${aClass}" />
              </div>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="block text-[11px] text-slate-400 mb-0.5">Receipt Date</label>
                <input type="date" value="${r.post_date || ''}" onchange="handleStagedFieldFix(${idx}, 'post_date', this)" class="${dClass}" />
              </div>
              <div>
                <label class="block text-[11px] text-slate-400 mb-0.5">
                  Card Last 4 ${r.cardAutoFilled ? '<span class="text-emerald-400 font-semibold">(Auto)</span>' : ''}
                </label>
                <input type="text" maxlength="4" value="${r.last_four || ''}" placeholder="Missing" oninput="handleStagedFieldFix(${idx}, 'last_four', this)" class="${cClass}" />
              </div>
            </div>
          </div>
        `;
      }).join('');
    }

    function toggleStagedRefundSign(idx) {
      const target = stagedReceiptsList[idx];
      if (!target || target.amount === null) return;
      target.amount = -target.amount;
      renderCrewStagedReceiptsUI();
    }

    function handleStagedFieldFix(idx, key, inputEl) {
      const target = stagedReceiptsList[idx];
      if (!target) return;
      const val = inputEl.value.trim();
      if (key === 'amount') {
        const n = parseFloat(val);
        target.amount = (!isNaN(n) && n !== 0) ? n : null;
        styleFieldForOcrStatus(inputEl, target.amount !== null, 'Missing');
      } else if (key === 'last_four') {
        const d = val.replace(/\D/g, '').slice(0, 4);
        inputEl.value = d;
        target.last_four = d.length === 4 ? d : null;
        target.cardAutoFilled = false;
        target.cardMismatchWarning = '';
        styleFieldForOcrStatus(inputEl, target.last_four !== null, 'Missing');
      } else {
        target[key] = val ? val.toUpperCase() : null;
        styleFieldForOcrStatus(inputEl, target[key] !== null, 'Missing');
      }
    }

    async function submitCrewReceipt(forceOverrideDuplicate = false) {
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

      if (!forceOverrideDuplicate) {
        for (const r of stagedReceiptsList) {
          const dup = findPotentialDuplicateReceipt(r, targetedStatementId);
          if (dup) {
            showDuplicateReceiptWarningModal(dup);
            return;
          }
        }
      }

      const targetStmt = targetedStatementId
        ? state.statementLines.find(s => s.id === targetedStatementId && !s.receipt_image)
        : null;

      let targetReceiptIdx = -1;
      if (targetStmt) {
        if (stagedReceiptsList.length === 1) {
          targetReceiptIdx = 0;
        } else {
          let bestDiff = Infinity;
          stagedReceiptsList.forEach((r, idx) => {
            if (r.amount !== null && targetStmt.amount !== null) {
              const diff = Math.abs(Number(r.amount) - Number(targetStmt.amount));
              if (diff < bestDiff) { bestDiff = diff; targetReceiptIdx = idx; }
            }
          });
          if (targetReceiptIdx === -1) targetReceiptIdx = 0;
        }
      }

      const createdOrUpdated = [];
      let linkedDirectly = false;

      for (let i = 0; i < stagedReceiptsList.length; i++) {
        const r = stagedReceiptsList[i];
        const matchedCard = r.last_four ? state.cards.find(c => c.last_four === r.last_four) : null;
        const isDirectTarget = Boolean(targetStmt && i === targetReceiptIdx);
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
          receipt_image: r.receipt_image,
          target_statement_id: isDirectTarget ? targetStmt.id : null
        };

        if (!isOnline) {
          state.offlineQueue.unshift(payload);
        } else if (isDirectTarget) {
          const updated = applyReceiptOntoStatementLine(targetStmt, payload);
          if (updated) createdOrUpdated.push(updated);
          linkedDirectly = true;
        } else {
          const item = integrateUploadedReceipt(payload);
          if (item) createdOrUpdated.push(item);
        }
      }

      resetCrewFormInputs();
      renderAll();
      showSimpleToast(
        !isOnline
          ? 'Upload Queued Offline'
          : (linkedDirectly ? 'Receipt Linked to Statement!' : 'Upload Complete'),
        !isOnline
      );

      if (!isOnline) {
        saveState();
      } else {
        await persistBatchStatementLines(createdOrUpdated, []);
      }
    }

    function resetCrewFormInputs() {
      stagedReceiptsList = [];
      lastProcessedMedia = null;
      targetedStatementId = null;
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

    // =========================================================================
    // 6. RECONCILIATION ENGINE (SIGNED AMOUNTS, ROSTER CARDS & COLLISION GUARD)
    // =========================================================================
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

    function isItemFullyReconciled(item) {
      return hasAllReceiptInfo(item) && Boolean(item.reconciled_with_statement);
    }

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
        if (s.receipt_image) continue;
        if (s.amount === null || s.amount === undefined) continue;

        const amtDiff = Math.abs(Number(s.amount) - Number(payload.amount));
        if (amtDiff > 0.02) continue;

        const vScore = vendorSimilarityScore(payload.vendor, s.vendor);
        const dScore = dateProximityScore(payload.post_date, s.post_date);
        if (dScore < 0) continue;

        const stmtLast4 = isStoreNumberFromVendor(s.last_four, s.vendor) ? null : s.last_four;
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
          topMatches = [{ line: s, cardExactMatch, score }];
        } else if (score === bestScore) {
          topMatches.push({ line: s, cardExactMatch, score });
        }
      }

      if (bestScore < 50 || topMatches.length === 0) return null;

      if (topMatches.length > 1) {
        const cardMatchedTies = topMatches.filter(m => m.cardExactMatch);
        if (cardMatchedTies.length === 1) return cardMatchedTies[0];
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
        } else {
          refreshItemStatus(rcpt);
        }
      }

      if (removedIds.size > 0) {
        state.statementLines = state.statementLines.filter(s => !removedIds.has(s.id));
      }
      state.statementLines.forEach(s => refreshItemStatus(s));
      return { matchedCount: matchedItems.length, matchedItems, removedIds: Array.from(removedIds) };
    }

    async function reconcileOpenReceiptsNow() {
      const btn = document.getElementById('btnRematchOpenReceipts');
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Matching...';
      }
      bulkOperationInFlight = true;

      try {
        const scrubbed = scrubBogusStatementCardNumbers(state.statementLines, state.cards);
        const { matchedCount, matchedItems, removedIds } = reconcileAllExistingItems();

        renderAll();
        await persistBatchStatementLines([...scrubbed, ...matchedItems], removedIds);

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
          btn.textContent = '⚡ Re-Match Open';
        }
      }
    }

    // =========================================================================
    // 7. FAST BULK RESCANNING & SPLITTING (ROLLING 4-WORKER POOL, 4 IMGS/CALL)
    // =========================================================================
    async function loadExistingReceiptImageToMedia(imgSrc) {
      try {
        const media = await new Promise((resolve, reject) => {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = () => {
            const isTallStitched = img.naturalHeight > img.naturalWidth * 2.1;
            const masterCanvas = isTallStitched
              ? scaleCanvasBounds(img, 1600, 5200)
              : scaleCanvasMax(img, 1800);
            const ocrCanvas = isTallStitched
              ? scaleCanvasBounds(masterCanvas, 1450, 4800)
              : scaleCanvasMax(masterCanvas, 1024);
            resolve({
              ok: true,
              isMultiPagePdf: isTallStitched,
              sourceCanvas: masterCanvas,
              displayDataUrl: imgSrc,
              ocrBase64: ocrCanvas.toDataURL('image/jpeg', isTallStitched ? 0.80 : 0.70).split(',')[1],
              mimeType: 'image/jpeg'
            });
          };
          img.onerror = () => reject(new Error('Image failed to load natively'));
          img.src = imgSrc;
        });
        return media;
      } catch (e) {
        try {
          const resp = await fetch(imgSrc);
          const blob = await resp.blob();
          const jpegBlob = await window.actConvertHeicToJpegBlob(blob, 0.90);
          const masterCanvas = await decodeBlobToCanvas(jpegBlob, 2200);
          return {
            ok: true,
            recovered: true,
            isMultiPagePdf: false,
            sourceCanvas: masterCanvas,
            displayDataUrl: masterCanvas.toDataURL('image/jpeg', 0.86),
            ocrBase64: scaleCanvasMax(masterCanvas, 1024).toDataURL('image/jpeg', 0.70).split(',')[1],
            mimeType: 'image/jpeg'
          };
        } catch (recErr) {
          return { ok: false, error: 'Existing image could not be decoded. Please delete and re-upload it.' };
        }
      }
    }

    function rescanAndReconcileAllReceipts() {
      const allWithPhotos = state.statementLines.filter(s => Boolean(s.receipt_image));
      if (!allWithPhotos.length) {
        showSimpleToast('No Uploaded Receipt Photos to Rescan', true);
        return;
      }

      const openWithPhotos = allWithPhotos.filter(s => getReceiptVisualStage(s, true) !== 'matched');

      if (openWithPhotos.length === allWithPhotos.length) {
        executeBulkReceiptRescan('open');
        return;
      }

      document.getElementById('modalTitle').textContent = 'Rescan & Re-Reconcile Photos';
      document.getElementById('modalBody').innerHTML = `
        <div class="space-y-3 text-xs">
          <p class="text-slate-300 leading-relaxed">
            You have <strong class="text-white">${allWithPhotos.length}</strong> total receipt photo(s):
            <strong class="text-emerald-400">${allWithPhotos.length - openWithPhotos.length}</strong> already matched &amp; complete, and
            <strong class="text-amber-300">${openWithPhotos.length}</strong> unlinked or missing info.
          </p>
          <p class="text-[11px] text-slate-400">
            Bulk scan sends 4 photos per Gemini 4 Hydrogen call across 4 rolling workers for maximum speed.
          </p>
          <div class="space-y-2 pt-1">
            ${openWithPhotos.length > 0 ? `
              <button type="button" onclick="closeModal(); executeBulkReceiptRescan('open');"
                class="w-full py-3 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow transition">
                Rescan Open / Incomplete Only (${openWithPhotos.length} photo${openWithPhotos.length === 1 ? '' : 's'})
              </button>
            ` : ''}
            <button type="button" onclick="closeModal(); executeBulkReceiptRescan('all');"
              class="w-full py-3 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 font-bold text-xs transition">
              Force Rescan All Photos (${allWithPhotos.length})
            </button>
            <button type="button" onclick="closeModal();"
              class="w-full py-2.5 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-slate-400 font-bold text-xs transition">
              Cancel
            </button>
          </div>
        </div>
      `;
      document.getElementById('appModal').classList.remove('hidden');
    }

    async function executeBulkReceiptRescan(scope = 'open') {
      const targetItems = state.statementLines.filter(s => {
        if (!s.receipt_image) return false;
        if (scope === 'open') return getReceiptVisualStage(s, true) !== 'matched';
        return true;
      });

      if (!targetItems.length) {
        showSimpleToast('No Photos Need Rescanning', false);
        return;
      }

      const prog = document.getElementById('reconcileRescanProgress');
      const btn = document.getElementById('btnRescanAllReceipts');
      if (prog) {
        prog.classList.remove('hidden');
        prog.textContent = `Preparing ${targetItems.length} photo(s) for 4× batched Gemini 4 Hydrogen scan...`;
      }
      if (btn) btn.disabled = true;
      bulkOperationInFlight = true;

      try {
        const scrubbed = scrubBogusStatementCardNumbers(state.statementLines, state.cards);
        const total = targetItems.length;
        const BATCH_SIZE = 4;
        const WORKER_COUNT = 4;

        const batches = [];
        for (let i = 0; i < targetItems.length; i += BATCH_SIZE) {
          batches.push(targetItems.slice(i, i + BATCH_SIZE).map(item => ({
            oldId: item.id,
            isStmt: Boolean(item.is_statement_row || item.reconciled_with_statement),
            receipt_image: item.receipt_image,
            job_id: item.job_id,
            cost_code_id: item.cost_code_id
          })));
        }

        let scannedCount = 0;
        let failedCount = 0;
        const scannedRecords = [];

        await runWorkerPool(batches, WORKER_COUNT, async batch => {
          const loaded = await Promise.all(batch.map(async photo => {
            const media = await loadExistingReceiptImageToMedia(photo.receipt_image);
            return { photo, media };
          }));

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
            g.media.sourceCanvas = null;
            if (ocr.errorReason) {
              failedCount++;
            } else {
              scannedRecords.push({
                photo: g.photo,
                splitResults: [{ index: 1, totalSplit: 1, displayDataUrl: g.media.displayDataUrl, ocr }]
              });
            }
            scannedCount++;
          }

          if (prog) {
            prog.textContent = `Fast-scanned ${scannedCount} of ${total} photo(s) (4× Gemini 4 Hydrogen)...`;
          }
        });

        const touched = [...scrubbed];
        const deletedIds = [];
        const successfulOldIds = new Set(scannedRecords.map(r => r.photo.oldId));

        state.statementLines = state.statementLines.filter(s => {
          if (!successfulOldIds.has(s.id)) return true;
          if (s.is_statement_row || s.reconciled_with_statement) {
            s.receipt_image = null;
            s.ocr_vendor = null;
            s.ocr_amount = null;
            s.ocr_post_date = null;
            s.ocr_last_four = null;
            s.reconciled_with_statement = false;
            s.status = 'missing';
            touched.push(s);
            return true;
          }
          deletedIds.push(s.id);
          return false;
        });

        scannedRecords.forEach(({ photo, splitResults }, rIdx) => {
          splitResults.forEach((part, pIdx) => {
            const card = part.ocr.last_four ? state.cards.find(c => c.last_four === part.ocr.last_four) : null;
            const merged = integrateUploadedReceipt({
              id: `rescan-${Date.now()}-${rIdx}-${pIdx}`,
              post_date: part.ocr.post_date,
              card_id: card ? card.id : null,
              last_four: part.ocr.last_four,
              vendor: part.ocr.vendor,
              amount: part.ocr.amount,
              job_id: photo.job_id,
              cost_code_id: photo.cost_code_id,
              receipt_image: part.displayDataUrl
            });
            if (merged) touched.push(merged);
          });
        });

        await persistBatchStatementLines(touched, deletedIds, msg => {
          if (prog) prog.textContent = msg;
        });

        renderAll();
        const failSuffix = failedCount > 0 ? ` (${failedCount} skipped/error)` : '';
        showSimpleToast(`Rescanned ${scannedRecords.length} Photo(s)${failSuffix}`, failedCount > 0);
      } finally {
        bulkOperationInFlight = false;
        if (prog) prog.classList.add('hidden');
        if (btn) btn.disabled = false;
      }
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

      lastLocalReceiptWriteAt = Date.now();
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
      processed.isMultiPagePdf = false;

      const splitResults = await splitAndScanReceipts(processed);
      if (splitResults.length === 1 && splitResults[0].ocr.errorReason) {
        viewReceiptModal(itemId);
        showSimpleToast(splitResults[0].ocr.errorReason, true);
        return;
      }

      const touched = [];
      const deletedIds = [];

      if (item.is_statement_row || item.reconciled_with_statement) {
        item.receipt_image = null;
        item.ocr_vendor = null;
        item.ocr_amount = null;
        item.ocr_post_date = null;
        item.ocr_last_four = null;
        item.reconciled_with_statement = false;
        item.status = 'missing';
        touched.push(item);
      } else {
        state.statementLines = state.statementLines.filter(x => x.id !== itemId);
        deletedIds.push(itemId);
      }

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
      persistBatchStatementLines(touched, deletedIds);
    }

    // =========================================================================
    // 8. RECEIPT INSPECTION, CODING & MANUAL STATEMENT ASSIGNMENT MODAL
    // =========================================================================
    function redFieldBadge(label) {
      return `<span class="inline-block px-2 py-0.5 rounded bg-red-950 border border-red-500 text-red-200 font-bold text-[10px]">Missing: ${label}</span>`;
    }

    function refundBadgeHtml() {
      return `<span class="inline-block px-2 py-0.5 rounded bg-sky-500/20 border border-sky-400/50 text-sky-200 font-bold text-[10px]">REFUND / CREDIT</span>`;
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
      const isRefund = displayAmount !== null && displayAmount !== undefined && Number(displayAmount) < 0;

      const card = displayLast4 ? state.cards.find(c => c.last_four === displayLast4) : null;
      const emp = card ? state.employees.find(e => e.id === card.assigned_employee_id) : null;

      const isCustomJob = window.isCustomEntryId(item.job_id);
      const isNotListed = isCustomJob || modalNotListedItems.has(item.id);
      const customJobText = isCustomJob ? window.getCustomEntryText(item.job_id) : '';
      const customCcText = window.isCustomEntryId(item.cost_code_id) ? window.getCustomEntryText(item.cost_code_id) : '';

      const currentAssignedJob = (!isCustomJob && item.job_id) ? findJobAnywhere(item.job_id) : null;
      const modalJobsPool = [...state.jobs];
      if (currentAssignedJob && !modalJobsPool.some(j => j.id === currentAssignedJob.id)) {
        modalJobsPool.push(currentAssignedJob);
      }
      const sortedModalJobs = sortJobsAlphabetically(modalJobsPool);
      const jobOptions = `<option value="">-- Select Job Name (Required) --</option>` +
        sortedModalJobs.map(j => `<option value="${j.id}" ${!isNotListed && item.job_id === j.id ? 'selected' : ''}>${escCoreHtml(j.name)}${j.active === false ? ' (Inactive)' : ''}</option>`).join('') +
        `<option value="${window.NOT_LISTED_JOB_ID}" ${isNotListed ? 'selected' : ''}>Not Listed</option>`;

      const jobCostCodes = (!isNotListed && item.job_id) ? sortCostCodesNumerically(getCostCodesForJob(item.job_id)) : [];
      const ccOptions = (!isNotListed && item.job_id)
        ? (`<option value="">-- Select Cost Code (${jobCostCodes.length} for this Job) --</option>` +
           jobCostCodes.map(c => `<option value="${c.id}" ${item.cost_code_id === c.id ? 'selected' : ''}>${escCoreHtml(c.name)}</option>`).join(''))
        : `<option value="">-- Select a Job Name First --</option>`;

      const openStatements = state.statementLines
        .filter(s => s.id !== item.id && !s.receipt_image)
        .sort((a, b) => {
          const scoreLine = (s) => {
            let sc = 0;
            if (displayAmount !== null && displayAmount !== undefined && s.amount !== null && s.amount !== undefined) {
              const signedDiff = Math.abs(Number(s.amount) - Number(displayAmount));
              const absDiff = Math.abs(Math.abs(Number(s.amount)) - Math.abs(Number(displayAmount)));
              if (signedDiff <= 0.02) sc += 120;
              else if (absDiff <= 0.02) sc += 75;
              else if (absDiff <= 5) sc += 25;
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
      const linkedStmtAmtStr = (displayAmount !== null && displayAmount !== undefined) ? formatSignedCurrency(displayAmount) : 'No Amt';
      const linkedStmtLast4 = displayLast4 || '----';
      const shortLinkedVendor = linkedStmtVendor.length > 22 ? linkedStmtVendor.slice(0, 22) + '…' : linkedStmtVendor;

      const defaultOptionLabel = item.reconciled_with_statement
        ? `Linked: ${linkedStmtDate} • ${shortLinkedVendor} • ${linkedStmtAmtStr} (•••• ${linkedStmtLast4})`
        : `-- Select Open Statement Line (${openStatements.length} open) --`;

      const manualAssignOptions = `<option value="">${escCoreHtml(defaultOptionLabel)}</option>` +
        openStatements.map(s => {
          const sCard = s.last_four ? state.cards.find(c => c.last_four === s.last_four) : null;
          const sEmp = sCard ? state.employees.find(e => e.id === sCard.assigned_employee_id) : null;
          const amtStr = s.amount !== null ? formatSignedCurrency(s.amount) : 'No Amt';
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
                <div class="flex items-center justify-between mb-1">
                  <label class="text-slate-400">Total ($)</label>
                  <button type="button" onclick="toggleItemRefundSign('${item.id}')" class="text-[10px] font-bold px-1.5 py-0.2 rounded ${isRefund ? 'bg-sky-500/25 text-sky-300 border border-sky-400/50' : 'bg-slate-800 text-slate-400 border border-slate-700'}">
                    ${isRefund ? 'Refund (−)' : 'Charge (+)'}
                  </button>
                </div>
                <input type="number" step="0.01" value="${displayAmount !== null && displayAmount !== undefined ? Number(displayAmount).toFixed(2) : ''}" placeholder="0.00" onchange="updateItemField('${item.id}', 'amount', this.value)" class="w-full bg-slate-900 border ${displayAmount !== null && displayAmount !== undefined ? (isRefund ? 'border-sky-500 text-sky-300' : 'border-slate-700 text-emerald-400') : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-1.5 text-xs font-mono font-bold" />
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
                    <span class="font-mono font-bold ${isRefund ? 'text-sky-300' : 'text-emerald-400'} text-xs shrink-0">${escCoreHtml(linkedStmtAmtStr)}</span>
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

    function toggleItemRefundSign(itemId) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item) return;
      const resolved = getResolvedDisplayFields(item);
      if (resolved.amount === null || resolved.amount === undefined) return;
      const flipped = -Number(resolved.amount);
      item.amount = flipped;
      if (item.receipt_image) item.ocr_amount = flipped;
      lastLocalReceiptWriteAt = Date.now();
      refreshItemStatus(item);
      viewReceiptModal(itemId);
      renderAll();
      scheduleSingleLineSave(item, true);
    }

    function updateItemField(itemId, fieldKey, rawValue) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item) return;
      const val = String(rawValue || '').trim();

      if (fieldKey === 'amount') {
        const num = parseFloat(val);
        const parsed = (!isNaN(num) && num !== 0) ? num : null;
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

      lastLocalReceiptWriteAt = Date.now();
      refreshItemStatus(item);
      viewReceiptModal(itemId);
      renderAll();
      scheduleSingleLineSave(item, true);
    }

    function updateItemCoding(itemId, key, val) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item) return;

      lastLocalReceiptWriteAt = Date.now();
      if (key === 'job_id' && val === window.NOT_LISTED_JOB_ID) {
        modalNotListedItems.add(itemId);
        if (!window.isCustomEntryId(item.job_id)) {
          item.job_id = null;
          item.cost_code_id = null;
        }
        refreshItemStatus(item);
        viewReceiptModal(itemId);
        document.getElementById(`modalCustomJobInput_${itemId}`)?.focus();
        renderAll();
        scheduleSingleLineSave(item, true);
        return;
      }

      if (key === 'job_id') modalNotListedItems.delete(itemId);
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

      lastLocalReceiptWriteAt = Date.now();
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

      lastLocalReceiptWriteAt = Date.now();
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

      lastLocalReceiptWriteAt = Date.now();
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

      lastLocalReceiptWriteAt = Date.now();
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

    // =========================================================================
    // 9. STATEMENT CSV IMPORTER & FAST 4× BATCH RECEIPT IMPORTER
    // =========================================================================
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
      if (/^\(.*\)$/.test(clean)) { isNeg = true; clean = clean.slice(1, -1).trim(); }
      if (/\bCR$/i.test(clean)) { isNeg = true; clean = clean.replace(/\bCR$/i, '').trim(); }
      if (clean.startsWith('-')) { isNeg = true; clean = clean.slice(1).trim(); }
      else if (clean.endsWith('-')) { isNeg = true; clean = clean.slice(0, -1).trim(); }
      clean = clean.replace(/[$,\s]/g, '');
      if (!/^\d+(\.\d{1,4})?$/.test(clean)) return null;
      const num = parseFloat(clean);
      if (isNaN(num)) return null;
      return isNeg ? -num : num;
    }

    function isCardBillPaymentRow(vendor, category, transType) {
      const v = String(vendor || '').trim().toUpperCase();
      const cat = String(category || '').trim().toUpperCase();
      const typ = String(transType || '').trim().toUpperCase();

      if (typ === 'PAYMENT' || cat === 'PAYMENT') return true;
      if (
        /\b(PAYMENT\s*[-–—]?\s*THANK\s*YOU|THANK\s*YOU\s*[-–—]?\s*PAYMENT|CAPITAL\s*ONE\s*(?:AUTO)?PAY|AUTOPAY\s*(?:PYMT|PMT|PAYMENT)?|AUTO[-\s]?PMT|ONLINE\s*(?:PAYMENT|PYMT|PMT)|MOBILE\s*(?:PAYMENT|PYMT|PMT)|ELECTRONIC\s*(?:PAYMENT|PYMT|PMT)|CREDIT\s*CARD\s*PAYMENT|PAYMENT\s*RECEIVED|AUTOMATIC\s*PAYMENT|ACH\s*(?:PAYMENT|PYMT|PMT)|WEB\s*(?:PAYMENT|PYMT|PMT)|CHECK\s*PAYMENT|CRCARDPMT|EPAYMENT|BILL\s*PAY(?:MENT)?)\b/i.test(v)
      ) {
        return true;
      }
      return false;
    }

    async function handleStatementImport(event) {
      const files = Array.from(event.target.files || []);
      event.target.value = '';
      if (!files.length) return;

      bulkOperationInFlight = true;
      let added = 0;
      let skippedPayments = 0;
      let refundCount = 0;
      const newlyAdded = [];

      try {
        for (const file of files) {
          const rawText = await file.text();
          const cleanText = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
          const lines = cleanText.split('\n').map(l => l.trim()).filter(Boolean);
          if (!lines.length) continue;

          const firstLine = lines[0];
          const delimiter = firstLine.includes('\t') ? '\t' : (firstLine.split(';').length > firstLine.split(',').length ? ';' : ',');
          const rows = lines.map(l => splitCsvRow(l, delimiter));

          let headerIdx = -1;
          let colMap = { date: -1, card: -1, vendor: -1, amount: -1, debit: -1, credit: -1, category: -1, type: -1 };

          for (let r = 0; r < Math.min(10, rows.length); r++) {
            const lowerCols = rows[r].map(c => c.toLowerCase());
            const hasDate = lowerCols.some(c => c.includes('date') || c.includes('post'));
            const hasAmt = lowerCols.some(c => c.includes('amount') || c.includes('total') || c.includes('debit') || c.includes('credit') || c.includes('charge'));
            if (hasDate || hasAmt) {
              headerIdx = r;
              lowerCols.forEach((col, idx) => {
                if (colMap.date === -1 && (col.includes('post date') || col.includes('trans date') || col.includes('transaction date') || col === 'date' || col.includes('date'))) colMap.date = idx;
                if (colMap.card === -1 && (col.includes('card') || col.includes('last 4') || col.includes('last four') || col.includes('account') || col.includes('acct'))) colMap.card = idx;
                if (colMap.vendor === -1 && (col.includes('vendor') || col.includes('merchant') || col.includes('description') || col.includes('payee') || col.includes('name') || col.includes('memo'))) colMap.vendor = idx;
                if (colMap.debit === -1 && col.includes('debit')) colMap.debit = idx;
                if (colMap.credit === -1 && col.includes('credit') && !col.includes('card')) colMap.credit = idx;
                if (colMap.amount === -1 && (col.includes('amount') || col.includes('total') || col.includes('charge')) && !col.includes('debit') && !col.includes('credit')) colMap.amount = idx;
                if (colMap.category === -1 && col.includes('category')) colMap.category = idx;
                if (colMap.type === -1 && (col === 'type' || col.includes('trans type') || col.includes('transaction type'))) colMap.type = idx;
              });
              break;
            }
          }

          const startRow = headerIdx >= 0 ? headerIdx + 1 : 0;
          const hasSplitDebitCredit = (colMap.debit >= 0 && colMap.credit >= 0);
          const stagingRows = [];

          for (let i = startRow; i < rows.length; i++) {
            const cols = rows[i];
            if (cols.length < 2) continue;

            let postDate = colMap.date >= 0 ? parseStrictDateCell(cols[colMap.date]) : null;
            let vendor = colMap.vendor >= 0 ? cols[colMap.vendor] : null;
            const category = colMap.category >= 0 ? cols[colMap.category] : '';
            const transType = colMap.type >= 0 ? cols[colMap.type] : '';
            let last4 = null;

            if (colMap.card >= 0 && cols[colMap.card]) {
              const rawCardCell = cols[colMap.card].trim();
              const digits = rawCardCell.replace(/\D/g, '');
              if (digits.length >= 4) {
                last4 = digits.slice(-4);
              } else if (digits.length >= 1 && digits.length <= 3 && !/[a-zA-Z]/.test(rawCardCell) && !rawCardCell.includes('.')) {
                last4 = digits.padStart(4, '0');
              }
            }

            if (!postDate) {
              for (let c = 0; c < cols.length; c++) {
                const d = parseStrictDateCell(cols[c]);
                if (d) { postDate = d; break; }
              }
            }

            if (!vendor) {
              for (let c = 0; c < cols.length; c++) {
                if (c === colMap.date || c === colMap.card || c === colMap.amount || c === colMap.debit || c === colMap.credit) continue;
                const cell = cols[c];
                if (!cell || parseStrictDateCell(cell) || parseStrictCurrencyCell(cell) !== null) continue;
                if (/[a-zA-Z]{2,}/.test(cell)) { vendor = cell; break; }
              }
            }

            if (isCardBillPaymentRow(vendor, category, transType)) {
              skippedPayments++;
              continue;
            }

            let amount = null;
            let fromSplitCols = false;

            if (hasSplitDebitCredit) {
              const dVal = parseStrictCurrencyCell(cols[colMap.debit]);
              const cVal = parseStrictCurrencyCell(cols[colMap.credit]);
              if (dVal !== null && Math.abs(dVal) > 0) {
                amount = Math.abs(dVal);
                fromSplitCols = true;
              } else if (cVal !== null && Math.abs(cVal) > 0) {
                amount = -Math.abs(cVal);
                fromSplitCols = true;
              }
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
                if (c === colMap.date || c === colMap.card || c === colMap.vendor) continue;
                const a = parseStrictCurrencyCell(cols[c]);
                if (a !== null && Math.abs(a) > 0) { amount = a; break; }
              }
            }

            if (!last4 && colMap.card === -1) {
              for (let c = 0; c < cols.length; c++) {
                if (c === colMap.date || c === colMap.amount || c === colMap.debit || c === colMap.credit || c === colMap.vendor) continue;
                const cell = (cols[c] || '').trim();
                if (!cell || parseStrictDateCell(cell) || cell.includes('.') || cell.includes('#') || /[a-zA-Z]/.test(cell)) continue;
                const d = cell.replace(/\D/g, '');
                if (d.length === 4 || (d.length >= 12 && d.length <= 19)) {
                  last4 = d.slice(-4);
                  break;
                }
                if (d.length >= 1 && d.length <= 3) {
                  const padded = d.padStart(4, '0');
                  if (isKnownRosterCard(padded)) { last4 = padded; break; }
                }
              }
            }

            if (last4 && isStoreNumberFromVendor(last4, vendor)) last4 = null;
            if (amount === null && !postDate) continue;

            stagingRows.push({ rowIndex: i, postDate, vendor, last4, amount, fromSplitCols, transType });
          }

          const singleColAmts = stagingRows.filter(r => !r.fromSplitCols && r.amount !== null && r.amount !== 0);
          const negCount = singleColAmts.filter(r => r.amount < 0).length;
          const posCount = singleColAmts.filter(r => r.amount > 0).length;
          const invertSingleColSigns = singleColAmts.length >= 2 && negCount > posCount && (negCount / singleColAmts.length) >= 0.6;

          for (const r of stagingRows) {
            let finalAmt = r.amount;
            if (finalAmt !== null && !r.fromSplitCols) {
              if (invertSingleColSigns) finalAmt = -finalAmt;
              if (/\b(refund|return|credit)\b/i.test(r.transType || '') && !/credit\s*card/i.test(r.transType || '')) {
                finalAmt = -Math.abs(finalAmt);
              }
            }
            if (finalAmt !== null && finalAmt < 0) refundCount++;

            const card = r.last4 ? state.cards.find(c => c.last_four === r.last4) : null;
            const rowObj = {
              id: `stmt-${Date.now()}-${added}-${r.rowIndex}`,
              post_date: r.postDate,
              card_id: card ? card.id : null,
              last_four: r.last4,
              vendor: r.vendor ? r.vendor.toUpperCase() : null,
              amount: finalAmt,
              is_statement_row: true,
              reconciled_with_statement: false,
              status: 'missing',
              job_id: null,
              cost_code_id: null,
              receipt_image: null
            };
            state.statementLines.push(rowObj);
            newlyAdded.push(rowObj);
            added++;
          }
        }

        const scrubbed = scrubBogusStatementCardNumbers(state.statementLines, state.cards);
        const { matchedItems, removedIds } = reconcileAllExistingItems();
        await persistBatchStatementLines([...newlyAdded, ...scrubbed, ...matchedItems], removedIds);
        openAdminPage('reconcile');

        const summaryParts = [`Imported ${added} Statement Line${added === 1 ? '' : 's'}`];
        if (refundCount > 0) summaryParts.push(`${refundCount} Refund${refundCount === 1 ? '' : 's'}`);
        if (skippedPayments > 0) summaryParts.push(`Skipped ${skippedPayments} Payment${skippedPayments === 1 ? '' : 's'}`);
        showSimpleToast(summaryParts.join(' • '), added === 0);
      } finally {
        bulkOperationInFlight = false;
      }
    }

    async function handleReceiptBatchImport(event) {
      const files = Array.from(event.target.files || []).filter(f =>
        f && !f.name.startsWith('.') && (/\.(jpe?g|png|webp|heic|heif|pdf)$/i.test(f.name) || f.type.startsWith('image/') || f.type === 'application/pdf')
      );
      event.target.value = '';
      if (!files.length) return;

      const statusEl = document.getElementById('importBatchStatus');
      const totalFiles = files.length;
      const BATCH_SIZE = 4;
      const WORKER_COUNT = 4;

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
          statusEl.textContent = `Converting & fast-scanning 0 of ${totalFiles} file(s) (4× Gemini 4 Hydrogen)...`;
        }

        await runWorkerPool(fileBatches, WORKER_COUNT, async batch => {
          const decoded = await Promise.all(batch.map(async file => {
            const media = await processFileToDataUrl(file);
            return { file, media };
          }));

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
              g.media.sourceCanvas = null;
              const parts = batchResults[idx] || [];
              parts.forEach(part => collectedParts.push(part));
              filesProcessed++;
              filesDone++;
            });
          }

          for (const g of pdfGroup) {
            const ocr = await extractReceiptOcrStrict(g.media);
            g.media.sourceCanvas = null;
            collectedParts.push({ index: 1, totalSplit: 1, displayDataUrl: g.media.displayDataUrl, ocr });
            filesProcessed++;
            filesDone++;
          }

          if (statusEl) {
            statusEl.textContent = `Fast-scanned ${filesDone} of ${totalFiles} file(s) (${collectedParts.length} receipt(s) found)...`;
          }
        });

        const touched = [];
        collectedParts.forEach((item, idx) => {
          if (item.ocr.amount !== null && item.ocr.post_date && item.ocr.last_four) {
            const dup = findPotentialDuplicateReceipt(item.ocr);
            if (dup && vendorSimilarityScore(item.ocr.vendor, dup.fields.vendor) >= 20 && dup.fields.date === item.ocr.post_date) {
              duplicatesSkipped++;
              return;
            }
          }

          const card = item.ocr.last_four ? state.cards.find(c => c.last_four === item.ocr.last_four) : null;
          const integrated = integrateUploadedReceipt({
            id: `batch-${Date.now()}-${idx}`,
            post_date: item.ocr.post_date,
            card_id: card ? card.id : null,
            last_four: item.ocr.last_four,
            vendor: item.ocr.vendor,
            amount: item.ocr.amount,
            job_id: null,
            cost_code_id: null,
            receipt_image: item.displayDataUrl
          });
          if (integrated) touched.push(integrated);
        });

        await persistBatchStatementLines(touched, [], msg => {
          if (statusEl) statusEl.textContent = msg;
        });

        const addedCount = collectedParts.length - duplicatesSkipped;
        const notes = [];
        if (duplicatesSkipped > 0) notes.push(`${duplicatesSkipped} duplicate(s) skipped`);
        if (filesFailed > 0) notes.push(`${filesFailed} unreadable skipped`);
        const suffix = notes.length > 0 ? ` (${notes.join(', ')})` : '';

        if (statusEl) {
          statusEl.textContent = `Completed: Scanned ${filesProcessed} file(s) into ${addedCount} receipt(s).${suffix}`;
        }
        openAdminPage('reconcile');
        showSimpleToast(`Scanned ${addedCount} Receipt(s)${suffix}`, filesFailed > 0);
      } finally {
        bulkOperationInFlight = false;
      }
    }

    // =========================================================================
    // 10. CREW & ADMIN RECONCILER VIEW RENDERERS + SAGE CSV EXPORT
    // =========================================================================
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

    function getActiveClockedInCoding(empId) {
      if (!empId) return null;
      const ac = window.ACTTimeEngine?.state?.activeClocks?.[empId];
      if (!ac || !ac.jobId) return null;
      return {
        jobId: ac.jobId,
        costCodeId: ac.costCodeId || ''
      };
    }

    function updateCrewCostCodeDropdown(preferredCcId = '') {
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

      const prevCcId = preferredCcId || crewCcEl.value;
      if (!selectedJobId) {
        crewCcEl.innerHTML = `<option value="">-- Select a Job Name First --</option>`;
        return;
      }

      const jobCodes = sortCostCodesNumerically(getCostCodesForJob(selectedJobId));
      crewCcEl.innerHTML = jobCodes.length
        ? `<option value="">-- Select Cost Code (${jobCodes.length} available) --</option>` +
          jobCodes.map(c => `<option value="${c.id}" ${c.id === prevCcId ? 'selected' : ''}>${escCoreHtml(c.name)}</option>`).join('')
        : `<option value="">-- No Cost Codes Found for This Job --</option>`;
    }

    function renderCrewView() {
      const emp = state.employees.find(e => e.id === activeCrewEmployeeId) || state.employees.find(e => e.active !== false) || state.employees[0];
      const card = emp ? state.cards.find(c => c.assigned_employee_id === emp.id) : null;

      if (emp?.id !== lastCrewViewEmpId) {
        lastCrewViewEmpId = emp?.id || null;
        crewJobUserTouched = false;
        crewAutoSelectedJobName = '';
        targetedStatementId = null;
      }

      const nameEl = document.getElementById('crewHeaderName');
      const cardEl = document.getElementById('crewHeaderCard');
      if (nameEl) nameEl.textContent = emp ? emp.full_name : 'No Employee Selected';
      if (cardEl) cardEl.textContent = card ? `•••• ${card.last_four}` : '•••• ----';

      const myMissing = card ? state.statementLines.filter(s => !s.receipt_image && s.last_four === card.last_four) : [];
      const alertEl = document.getElementById('crewMissingAlert');
      const textEl = document.getElementById('crewMissingText');
      if (alertEl) alertEl.classList.toggle('hidden', myMissing.length === 0);
      if (textEl) {
        textEl.className = 'text-xs text-red-100 space-y-2 max-h-60 overflow-y-auto custom-scroll pr-1';
        textEl.innerHTML = myMissing.map(m => `
          <button type="button" onclick="openMissingReceiptUploadPrompt('${m.id}')"
            class="w-full text-left flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl bg-black/15 hover:bg-black/25 border border-red-500/40 transition">
            <div class="min-w-0">
              <div class="font-bold truncate">${escCoreHtml(m.vendor || 'Unknown')}</div>
              <div class="text-[11px] opacity-90 font-mono">
                <strong>${formatSignedCurrency(m.amount || 0)}</strong>${Number(m.amount) < 0 ? ' (Refund)' : ''} • ${escCoreHtml(m.post_date || 'No Date')}
              </div>
            </div>
            <span class="px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-bold text-[11px] shrink-0 shadow-xs">
              📷 Upload
            </span>
          </button>
        `).join('');
      }

      const crewJobEl = document.getElementById('crewJobSelect');
      let desiredJobId = crewJobEl ? crewJobEl.value : '';
      let desiredCcId = '';

      if (!crewJobUserTouched && !desiredJobId && emp) {
        const activeClock = getActiveClockedInCoding(emp.id);
        if (activeClock && activeClock.jobId) {
          if (window.isCustomEntryId(activeClock.jobId)) {
            desiredJobId = window.NOT_LISTED_JOB_ID;
            crewAutoSelectedJobName = window.getCustomEntryText(activeClock.jobId);
            ensureCrewCustomJobInputs();
            const cjInp = document.getElementById('crewCustomJobInput');
            const ccInp = document.getElementById('crewCustomCostCodeInput');
            if (cjInp && !cjInp.value) cjInp.value = window.getCustomEntryText(activeClock.jobId);
            if (ccInp && !ccInp.value && window.isCustomEntryId(activeClock.costCodeId)) {
              ccInp.value = window.getCustomEntryText(activeClock.costCodeId);
            }
          } else if (state.jobs.some(j => j.id === activeClock.jobId)) {
            desiredJobId = activeClock.jobId;
            desiredCcId = activeClock.costCodeId || '';
            const jObj = findJobAnywhere(activeClock.jobId);
            crewAutoSelectedJobName = jObj ? jObj.name : '';
          }
        }
      }

      if (crewJobEl) {
        const sortedCrewJobs = sortJobsAlphabetically(state.jobs);
        const jobOpts = sortedCrewJobs.map(j => `<option value="${j.id}" ${j.id === desiredJobId ? 'selected' : ''}>${escCoreHtml(j.name)}</option>`).join('');
        crewJobEl.innerHTML =
          `<option value="">-- Select Job Name --</option>` +
          jobOpts +
          `<option value="${window.NOT_LISTED_JOB_ID}" ${desiredJobId === window.NOT_LISTED_JOB_ID ? 'selected' : ''}>Not Listed</option>`;
        crewJobEl.onchange = () => {
          crewJobUserTouched = true;
          crewAutoSelectedJobName = '';
          updateCrewAutoJobHint();
          updateCrewCostCodeDropdown();
          if (crewJobEl.value === window.NOT_LISTED_JOB_ID) {
            document.getElementById('crewCustomJobInput')?.focus();
          }
        };
      }
      updateCrewAutoJobHint();
      updateCrewCostCodeDropdown(desiredCcId);

      const crewCcEl = document.getElementById('crewCostCodeSelect');
      if (crewCcEl) {
        crewCcEl.onchange = () => { crewJobUserTouched = true; };
      }

      const histEl = document.getElementById('crewHistoryList');
      if (!histEl) return;

      const myUploaded = state.statementLines.filter(s => s.receipt_image && (!card || !s.last_four || s.last_four === card.last_four));
      histEl.innerHTML = myUploaded.map(s => {
        const fields = getResolvedDisplayFields(s);
        const v = fields.vendor;
        const a = fields.amount;
        const d = fields.date;
        const c4 = fields.last4;
        const isRefund = a !== null && a !== undefined && Number(a) < 0;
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
        const amtStyle = isRefund
          ? 'text-sky-300'
          : stage === 'matched'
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
                  ${isRefund ? refundBadgeHtml() : ''}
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
              ${a !== null && a !== undefined ? `<span class="font-mono font-bold ${amtStyle}">${formatSignedCurrency(a)}</span>` : redFieldBadge('Total $')}
              <span class="px-2 py-1 rounded bg-slate-800 text-slate-300 text-[11px] font-semibold">Inspect</span>
            </div>
          </div>
        `;
      }).join('') || `<p class="text-xs text-slate-500 py-2">No receipts uploaded yet.</p>`;
    }

    function updateCrewAutoJobHint() {
      const crewJobEl = document.getElementById('crewJobSelect');
      if (!crewJobEl || !crewJobEl.parentNode) return;
      let hintEl = document.getElementById('crewAutoClockJobHint');
      if (!crewAutoSelectedJobName) {
        if (hintEl) hintEl.remove();
        return;
      }
      if (!hintEl) {
        hintEl = document.createElement('div');
        hintEl.id = 'crewAutoClockJobHint';
        hintEl.className = 'text-[10px] font-semibold text-sky-400 mt-1';
        crewJobEl.parentNode.appendChild(hintEl);
      }
      hintEl.textContent = '⏱ Auto-selected from your active Time Clock';
    }

    window.renderReceiptsAdminView = function renderReceiptsAdminView() {
      state.statementLines.forEach(s => refreshItemStatus(s));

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

      const feedEl = document.getElementById('reconcileFeedContainer');
      if (!feedEl) return;

      const filtered = state.statementLines.filter(s => {
        if (adminFilter === 'all') return true;
        return getReceiptVisualStage(s, true) === adminFilter;
      });

      feedEl.innerHTML = filtered.map(line => {
        const fields = getResolvedDisplayFields(line);
        const displayVendor = fields.vendor;
        const displayAmount = fields.amount;
        const displayDate = fields.date;
        const displayLast4 = fields.last4;
        const isRefund = displayAmount !== null && displayAmount !== undefined && Number(displayAmount) < 0;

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
        const amtStyle = isRefund
          ? 'text-sky-300'
          : stage === 'matched'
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
                  ${isRefund ? refundBadgeHtml() : ''}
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
                ? `<span class="font-mono font-bold text-sm ${amtStyle}">${formatSignedCurrency(displayAmount)}</span>`
                : redFieldBadge('Total $')
              }
              <button onclick="event.stopPropagation(); viewReceiptModal('${line.id}')" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs border border-slate-700">
                ${line.receipt_image ? 'Inspect / Assign' : 'Edit / Code'}
              </button>
            </div>
          </div>
        `;
      }).join('') || `<div class="bg-slate-800 border border-slate-700 rounded-2xl p-6 text-center text-xs text-slate-400">No items match this view.</div>`;
    };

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

    // =========================================================================
    // 11. BOOTSTRAP: REALTIME LISTENER & TIMEKEEPING ACTIVE-JOB BRIDGE
    // =========================================================================
    window.addEventListener('online', () => {
      initReceiptsRealtime();
    });

    function hookTimekeepingActiveJobBridge() {
      if (window.ACTTimeEngine && typeof window.ACTTimeEngine.subscribe === 'function') {
        window.ACTTimeEngine.subscribe(() => {
          if (!crewJobUserTouched && stagedReceiptsList.length === 0) {
            const crewJobEl = document.getElementById('crewJobSelect');
            if (crewJobEl && !crewJobEl.value) {
              renderCrewView();
            }
          }
        });
      }
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        initReceiptsRealtime();
        setTimeout(hookTimekeepingActiveJobBridge, 400);
      });
    } else {
      initReceiptsRealtime();
      setTimeout(hookTimekeepingActiveJobBridge, 400);
    }

    if (typeof state !== 'undefined' && Array.isArray(state.statementLines) && state.statementLines.length > 0) {
      window.postLoadReceiptsCleanup(state);
      if (typeof renderAll === 'function') renderAll();
    }