// =========================================================================
// ACT MASTER - RECEIPTS UI & MODALS (receipts-ui.js)
// Crew "My Card" screen (auto-matching uploader only for non-Admins),
// active Time Clock job bridge, Duplicate Receipt warning modal, compact
// 5-bucket toggleable KPI Admin Reconciler feed with collapsible
// statement_month folders, Office/Shop GL job pickers, Common/Less-Common
// grouped cost codes, hidden-until-needed Equipment Number sub-input,
// Charge (+)/Refund (-) accounting signs, and Admin-only Statement Linking.
// Depends on globals from app-core.js and receipts-engine.js.
// =========================================================================

    let stagedReceiptsList = [];
    let lastProcessedMedia = null;
    const modalNotListedItems = new Set();

    let targetedStatementId = null;
    let crewJobUserTouched = false;
    let crewAutoSelectedJobName = '';
    let lastCrewViewEmpId = null;
    let crewSubmitInFlight = false;
    let retryQueueInFlight = false;
    let pendingDiscardQueueId = null;
    let adminSearchDebounceTimer = null;

    // Preserves expanded/collapsed state of Statement Reconciler monthly folders across re-renders
    const reconcileFolderOpenState = new Map();
    let adminSearchQuery = '';

    function sanitizeSafeReceiptImgUrl(url) {
      if (!url || typeof url !== 'string') return '';
      const trimmed = url.trim();
      if (/^(?:https?:\/\/|data:image\/(?:jpeg|jpg|png|webp|gif);base64,|blob:|\.?\/)/i.test(trimmed)) {
        const resolved = typeof window.actGetCachedPrivateStorageUrl === 'function'
          ? window.actGetCachedPrivateStorageUrl(trimmed)
          : trimmed;
        return escCoreHtml(resolved);
      }
      return '';
    }

    function buildSafeReceiptImgAttr(url) {
      if (!url || typeof url !== 'string') return '';
      const trimmed = url.trim();
      if (!/^(?:https?:\/\/|data:image\/(?:jpeg|jpg|png|webp|gif);base64,|blob:|\.?\/)/i.test(trimmed)) {
        return '';
      }
      if (typeof window.actBuildPrivateImgAttr === 'function') {
        return window.actBuildPrivateImgAttr(trimmed);
      }
      return `src="${sanitizeSafeReceiptImgUrl(trimmed)}"`;
    }

    window.onReceiptsModalClose = function onReceiptsModalClose() {
      modalNotListedItems.clear();
    };

    window.addEventListener('act:logout', () => {
      try { closeActReceiptCamera(); } catch (_) {}
      try { resetCrewFormInputs(false); } catch (_) {}
      modalNotListedItems.clear();
      reconcileFolderOpenState.clear();
      adminSearchQuery = '';
      lastCrewViewEmpId = null;
      crewJobUserTouched = false;
      crewAutoSelectedJobName = '';
      crewSubmitInFlight = false;
      retryQueueInFlight = false;
      pendingDiscardQueueId = null;
      window._actCrewSubmitInFlight = false;
      if (adminSearchDebounceTimer) {
        clearTimeout(adminSearchDebounceTimer);
        adminSearchDebounceTimer = null;
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && actReceiptCameraStream) {
        try { closeActReceiptCamera(); } catch (_) {}
      }
    });
    window.addEventListener('pagehide', () => {
      if (actReceiptCameraStream) {
        try { closeActReceiptCamera(); } catch (_) {}
      }
    });

    // =========================================================================
    // 1. FAST LOOKUP MAPS & SHARED BADGE / STYLE HELPERS
    // =========================================================================
    function formatReceiptCcLabel(cc) {
      if (!cc) return '';
      if (cc.isCustom) return cc.name || '';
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

    function buildReceiptsLookupMaps() {
      const cardByLast4 = new Map();
      (state.cards || []).forEach(c => {
        if (!c || !c.last_four) return;
        const clean4 = String(c.last_four).replace(/\D/g, '').slice(-4) || String(c.last_four).trim();
        const existing = cardByLast4.get(clean4);
        if (!existing || (!existing.assigned_employee_id && c.assigned_employee_id)) {
          cardByLast4.set(clean4, c);
        }
      });

      const empById = new Map();
      (state.employees || []).forEach(e => {
        if (e && e.id) empById.set(e.id, e);
      });

      const jobById = new Map();
      const jobPool = (Array.isArray(state.allJobs) && state.allJobs.length) ? state.allJobs : (state.jobs || []);
      jobPool.forEach(j => {
        if (j && j.id) jobById.set(j.id, j);
      });

      const ccById = new Map();
      (state.costCodes || []).forEach(c => {
        if (c && c.id) ccById.set(c.id, c);
      });

      return { cardByLast4, empById, jobById, ccById };
    }

    function resolveJobFast(jobId, jobById) {
      if (!jobId) return null;
      if (window.isCustomEntryId(jobId)) return findJobAnywhere(jobId);
      return jobById.get(jobId) || findJobAnywhere(jobId);
    }

    function resolveCostCodeFast(ccId, ccById) {
      if (!ccId) return null;
      if (window.isCustomEntryId(ccId)) return findCostCodeAnywhere(ccId);
      return ccById.get(ccId) || findCostCodeAnywhere(ccId);
    }

    function getReconcileFolderKey(line) {
      const norm = typeof normalizeStatementMonth === 'function'
        ? normalizeStatementMonth(line?.statement_month)
        : null;
      if (norm) return norm;
      if (line?.is_statement_row || line?.reconciled_with_statement) return 'UNASSIGNED';
      return 'UNLINKED_RECEIPTS';
    }

    window.toggleReconcileFolder = function toggleReconcileFolder(folderKey, event) {
      if (event) {
        event.preventDefault();
        event.stopPropagation();
      }
      const unloaded = typeof window.getUnloadedArchivedMonths === 'function'
        ? window.getUnloadedArchivedMonths()
        : [];
      if (unloaded.includes(folderKey)) {
        reconcileFolderOpenState.set(folderKey, true);
        if (typeof window.loadArchivedStatementMonth === 'function') {
          window.loadArchivedStatementMonth(folderKey);
        }
        return;
      }
      const currentlyOpen = reconcileFolderOpenState.get(folderKey) === true;
      reconcileFolderOpenState.set(folderKey, !currentlyOpen);
      window.renderReceiptsAdminView();
    };

    function redFieldBadge(label) {
      return `<span class="inline-block px-1.5 py-0.5 rounded bg-red-950/90 border border-red-500/70 text-red-200 font-bold text-[10px] leading-tight">Missing: ${label}</span>`;
    }

    function refundBadgeHtml() {
      return `<span class="inline-block px-1.5 py-0.5 rounded bg-sky-500/20 border border-sky-400/50 text-sky-200 font-bold text-[10px] leading-tight">REFUND</span>`;
    }

    function equipmentBadgeHtml(equipNum) {
      if (!equipNum) return '';
      return `<span class="inline-block px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-400/40 text-sky-200 font-mono font-bold text-[10px] leading-tight">Equip: ${escCoreHtml(equipNum)}</span>`;
    }

    function styleFieldForOcrStatus(inputEl, isExtracted, placeholder) {
      inputEl.className = isExtracted
        ? 'w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white font-semibold focus:outline-none focus:border-emerald-500'
        : 'w-full bg-red-950/90 border-2 border-red-500 rounded-lg px-2.5 py-2 text-xs text-red-100 placeholder-red-300 font-bold focus:outline-none';
      inputEl.placeholder = isExtracted ? '' : (placeholder || 'Missing');
    }

    function openReceiptZoomById(itemId) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (item && item.receipt_image) openFullscreenZoom(item.receipt_image);
    }

    // =========================================================================
    // 2. CREW RECEIPT CAPTURE, DUPLICATE CATCH & ADMIN-ONLY DIRECT LINKING
    // =========================================================================
    function focusCrewStandardUploader() {
      targetedStatementId = null;
      const grid = document.getElementById('captureButtonsGrid');
      if (grid) {
        try { grid.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
      }
      showSimpleToast('Use Take Picture or Choose Receipt below — receipts match automatically.', false);
    }

    function openMissingReceiptUploadPrompt(stmtId) {
      // Only Admins are permitted to manually assign an upload directly to a statement line
      if (currentRole !== 'admin') {
        focusCrewStandardUploader();
        return;
      }

      const stmt = state.statementLines.find(s => s.id === stmtId);
      if (!stmt) return;
      const amtStr = formatSignedCurrency(stmt.amount || 0);
      const isRef = Number(stmt.amount) < 0;
      const safeStmtIdJs = escCoreJsArg(stmt.id);

      document.getElementById('modalTitle').textContent = 'Upload Missing Receipt (Admin Direct Link)';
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
            Take a picture or choose a saved photo/PDF. It will automatically attach to this transaction and fill in any faded or missing fields from the statement.
          </p>

          <div class="grid grid-cols-2 gap-2.5">
            <button type="button" onclick="triggerTargetedReceiptCapture('${safeStmtIdJs}', 'camera')"
              class="py-3.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow transition">
              📷 Take Picture
            </button>
            <button type="button" onclick="triggerTargetedReceiptCapture('${safeStmtIdJs}', 'file')"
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
      if (currentRole !== 'admin') {
        targetedStatementId = null;
        focusCrewStandardUploader();
        return;
      }
      targetedStatementId = stmtId;
      document.getElementById('appModal')?.classList.add('hidden');
      if (source === 'camera') {
        openActReceiptCamera();
        return;
      }
      const el = document.getElementById('singleFileInput');
      if (el) el.click();
    }

    // =========================================================================
    // IN-APP LIGHTWEIGHT RECEIPT CAMERA (Prevents Android/Motorola LMK Reloads)
    // =========================================================================
    let actReceiptCameraStream = null;
    let actReceiptCameraClosing = false;

    function closeActReceiptCamera() {
      actReceiptCameraClosing = true;
      if (actReceiptCameraStream) {
        try {
          actReceiptCameraStream.getTracks().forEach((t) => {
            try { t.stop(); } catch (e) {}
          });
        } catch (e) {}
        actReceiptCameraStream = null;
      }
      const overlay = document.getElementById('actReceiptCameraModal');
      if (overlay) {
        const vid = overlay.querySelector('video');
        if (vid) {
          try { vid.pause(); } catch (e) {}
          try { vid.srcObject = null; } catch (e) {}
        }
        overlay.remove();
      }
    }

    async function openActReceiptCamera() {
      const triggerNativeCamera = () => {
        const el = document.getElementById('cameraInput');
        if (el) el.click();
      };

      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        triggerNativeCamera();
        return;
      }

      closeActReceiptCamera();
      actReceiptCameraClosing = false;

      const overlay = document.createElement('div');
      overlay.id = 'actReceiptCameraModal';
      overlay.className = 'fixed inset-0 z-[9999] bg-black flex flex-col select-none';
      overlay.style.cssText = 'height:100vh;height:100dvh;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px);';
      overlay.innerHTML = `
        <div class="flex items-center justify-between gap-2 px-4 py-3 bg-slate-950/90 border-b border-slate-800 shrink-0">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse shrink-0"></span>
            <span class="text-sm font-bold text-white truncate">Scan Receipt</span>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button type="button" id="actCamNativeFallbackBtn" class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700 transition">
              Phone Camera
            </button>
            <button type="button" id="actCamCancelBtn" class="px-3 py-1.5 rounded-lg bg-red-950/80 hover:bg-red-900 text-red-200 text-xs font-bold border border-red-500/40 transition">
              Cancel
            </button>
          </div>
        </div>

        <div class="relative flex-1 bg-black overflow-hidden flex items-center justify-center">
          <video id="actReceiptCamVideo" autoplay playsinline muted class="w-full h-full object-cover"></video>
          <div id="actReceiptCamStatus" class="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/90 text-slate-300 text-xs font-semibold gap-2 px-6 text-center">
            <div class="animate-pulse">Starting rear camera...</div>
          </div>
          <!-- Receipt Framing Guide -->
          <div class="pointer-events-none absolute inset-6 sm:inset-10 border-2 border-emerald-400/40 rounded-2xl"></div>
        </div>

        <div class="px-4 py-5 bg-slate-950/95 border-t border-slate-800 flex flex-col items-center gap-2 shrink-0">
          <button type="button" id="actCamSnapBtn" disabled
            class="w-16 h-16 rounded-full bg-white disabled:bg-slate-600 border-4 border-emerald-500 active:scale-95 transition flex items-center justify-center shadow-lg">
            <span class="w-12 h-12 rounded-full bg-emerald-500/20 border-2 border-slate-900 block"></span>
          </button>
          <div class="text-[11px] text-slate-400 font-medium">Hold steady over receipt and tap to capture</div>
        </div>
      `;
      document.body.appendChild(overlay);

      const videoEl = overlay.querySelector('#actReceiptCamVideo');
      const statusEl = overlay.querySelector('#actReceiptCamStatus');
      const snapBtn = overlay.querySelector('#actCamSnapBtn');
      const cancelBtn = overlay.querySelector('#actCamCancelBtn');
      const nativeBtn = overlay.querySelector('#actCamNativeFallbackBtn');

      cancelBtn.onclick = () => closeActReceiptCamera();
      nativeBtn.onclick = () => {
        closeActReceiptCamera();
        triggerNativeCamera();
      };

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 }
          },
          audio: false
        });

        if (actReceiptCameraClosing || !document.getElementById('actReceiptCameraModal')) {
          stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
          return;
        }

        actReceiptCameraStream = stream;
        videoEl.srcObject = stream;
        await videoEl.play();

        // Wait briefly for real video dimensions so tapping shutter never silently no-ops
        let waitMs = 0;
        while ((!videoEl.videoWidth || !videoEl.videoHeight) && waitMs < 2500) {
          if (actReceiptCameraClosing || !document.getElementById('actReceiptCameraModal')) return;
          await new Promise(r => setTimeout(r, 80));
          waitMs += 80;
        }

        if (statusEl) statusEl.classList.add('hidden');
        snapBtn.disabled = false;
      } catch (err) {
        if (actReceiptCameraClosing || !document.getElementById('actReceiptCameraModal')) return;
        // Show an explicit tap target instead of calling #cameraInput.click() asynchronously
        // after await getUserMedia() rejection, which iOS Safari / Android Chrome can silently block.
        if (statusEl) {
          statusEl.classList.remove('hidden');
          statusEl.innerHTML = `
            <div class="space-y-3 max-w-xs text-center">
              <div class="text-sm font-bold text-amber-200">In-App Camera Unavailable</div>
              <div class="text-[11px] text-slate-300 leading-relaxed">Tap below to take a picture with your phone's native camera instead.</div>
              <button type="button" id="actCamTapNativeBtn" class="w-full py-3 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs shadow-lg">
                📷 Open Phone Camera
              </button>
            </div>
          `;
          statusEl.querySelector('#actCamTapNativeBtn')?.addEventListener('click', () => {
            closeActReceiptCamera();
            triggerNativeCamera();
          });
        } else {
          closeActReceiptCamera();
          triggerNativeCamera();
        }
        return;
      }

      snapBtn.onclick = async () => {
        if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) {
          showSimpleToast('Camera still focusing — tap shutter again or use Phone Camera.', true);
          return;
        }
        snapBtn.disabled = true;

        try {
          const maxDim = 1600;
          let w = videoEl.videoWidth;
          let h = videoEl.videoHeight;
          if (w > maxDim || h > maxDim) {
            if (w >= h) { h = Math.round((h * maxDim) / w); w = maxDim; }
            else { w = Math.round((w * maxDim) / h); h = maxDim; }
          }

          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, w);
          canvas.height = Math.max(1, h);
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            releaseCanvas(canvas);
            closeActReceiptCamera();
            showSimpleToast('Low device memory — try Phone Camera instead.', true);
            return;
          }
          ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);

          // Free camera stream & GPU memory BEFORE encoding / OCR
          closeActReceiptCamera();

          const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.84));
          releaseCanvas(canvas);

          if (!blob || !blob.size) {
            showSimpleToast('Could not capture photo. Try again.', true);
            return;
          }

          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const file = new File([blob], `receipt-${stamp}.jpg`, { type: 'image/jpeg' });
          await handleCrewReceiptFile(file);
        } catch (capErr) {
          closeActReceiptCamera();
          showSimpleToast(`Camera capture error: ${capErr?.message || capErr}`, true);
        }
      };
    }

    function clearTargetedStatementLink() {
      targetedStatementId = null;
      renderCrewStagedReceiptsUI();
    }

    function scrollCrewInspectionIntoView() {
      const box = document.getElementById('crewInspectionBox');
      if (box && !box.classList.contains('hidden')) {
        try { box.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {}
      }
    }

    function showDuplicateReceiptWarningModal(duplicateMatch) {
      const { item, fields } = duplicateMatch;
      const card = fields.last4
        ? (typeof window.findPreferredCardByLast4 === 'function'
            ? window.findPreferredCardByLast4(fields.last4, activeCrewEmployeeId || null)
            : state.cards.find(c => c.last_four === fields.last4))
        : null;
      const emp = card ? state.employees.find(e => e.id === card.assigned_employee_id) : null;
      const job = findJobAnywhere(item.job_id);
      const safeImgAttr = buildSafeReceiptImgAttr(item.receipt_image);

      document.getElementById('modalTitle').textContent = 'Possible Duplicate Receipt';
      document.getElementById('modalBody').innerHTML = `
        <div class="space-y-3 text-xs">
          <div class="p-3 rounded-xl bg-amber-950/70 border border-amber-500/50 text-amber-200 font-semibold leading-relaxed">
            A receipt with the same total, date, and card is already uploaded. Review below to avoid a duplicate entry:
          </div>

          <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 flex items-center gap-3">
            ${safeImgAttr ? `<img ${safeImgAttr} loading="lazy" decoding="async" class="w-14 h-14 rounded-lg object-cover border border-slate-700 shrink-0" />` : ''}
            <div class="min-w-0 space-y-0.5">
              <div class="font-bold text-white truncate">${escCoreHtml(fields.vendor || 'Unknown Vendor')}</div>
              <div class="font-mono font-bold ${Number(fields.amount) < 0 ? 'text-sky-300' : 'text-emerald-400'}">${formatSignedCurrency(fields.amount)}</div>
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
      try {
        if (!file) return;
        await handleCrewReceiptFile(file);
      } finally {
        try { if (inputEl) inputEl.value = ''; } catch (e) {}
      }
    }

    async function handleCrewReceiptFile(file) {
      if (!file) return;

      if (currentRole !== 'admin') targetedStatementId = null;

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
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = 'Submit Receipt';
        }
        showSimpleToast(errMsg, true);
        setTimeout(scrollCrewInspectionIntoView, 60);
        return;
      }

      if (lastProcessedMedia?.processed?.sourceCanvas) {
        releaseCanvas(lastProcessedMedia.processed.sourceCanvas);
      }
      lastProcessedMedia = { file, processed };

      // Immediate durable IndexedDB draft checkpoint BEFORE network OCR begins:
      // even if a 2 GB phone kills the browser tab or the user locks their screen during a 1-bar hang,
      // the decoded receipt image is already persisted safely on disk.
      const draftOwnerId = activeCrewEmployeeId || window.currentLoggedInEmployee?.id || null;
      if (draftOwnerId && processed.displayDataUrl && window.ACTReceiptsOfflineDB?.saveDraft) {
        window.ACTReceiptsOfflineDB.saveDraft(draftOwnerId, {
          fileName: file.name || 'Receipt.jpg',
          displayDataUrl: processed.displayDataUrl,
          pageCount: processed.pageCount || 1,
          savedAt: new Date().toISOString()
        }).catch(() => {});
      }

      try {
        await runOcrAndPopulateCrewStaged(file.name, processed);
      } catch (ocrFlowErr) {
        console.warn('[Receipts] Unexpected OCR flow error:', ocrFlowErr);
        const fallbackMsg = ocrFlowErr?.message || 'OCR failed — you can enter fields manually and submit.';
        if (stagedReceiptsList.length === 0 && processed.displayDataUrl) {
          stagedReceiptsList = [{
            fileName: file.name,
            receipt_image: processed.displayDataUrl,
            vendor: null,
            amount: null,
            post_date: null,
            last_four: null,
            cardAutoFilled: false,
            cardMismatchWarning: '',
            errorReason: fallbackMsg,
            ocrRaw: {
              vendor: null,
              amount: null,
              post_date: null,
              last_four: null,
              cardAutoFilled: false,
              errorReason: fallbackMsg
            },
            manuallyEditedFields: [],
            pageCount: processed.pageCount || 1
          }];
          renderCrewStagedReceiptsUI();
        }
        if (statusBadge) {
          statusBadge.textContent = 'Manual Entry Needed';
          statusBadge.className = 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300 border border-red-500/40';
        }
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Submit Receipt';
        }
        showSimpleToast(fallbackMsg, true);
      }
    }

    let _activeOcrRunId = 0;
    let _activeOcrSkipResolver = null;

    window.skipActiveReceiptOcrNow = function skipActiveReceiptOcrNow() {
      if (typeof _activeOcrSkipResolver === 'function') {
        try { window.markActLieFiDetected?.(); } catch (_) {}
        _activeOcrSkipResolver('skipped');
      }
    };

    window.restorePendingReceiptCaptureDraftIfAny = async function restorePendingReceiptCaptureDraftIfAny() {
      if (!window.ACTReceiptsOfflineDB?.loadDraft) return false;
      if (Array.isArray(stagedReceiptsList) && stagedReceiptsList.length > 0) return false;
      const empId = activeCrewEmployeeId || window.currentLoggedInEmployee?.id || null;
      if (!empId) return false;
      try {
        const draft = await window.ACTReceiptsOfflineDB.loadDraft(empId);
        if (!draft || !draft.displayDataUrl) return false;
        const activeEmpCard = (state.cards || []).find(c => c && String(c.assigned_employee_id) === String(empId));
        const fallbackCard4 = activeEmpCard?.last_four || null;
        stagedReceiptsList = [{
          fileName: draft.fileName || 'Recovered Receipt',
          receipt_image: draft.displayDataUrl,
          vendor: null,
          amount: null,
          post_date: null,
          last_four: fallbackCard4,
          cardAutoFilled: Boolean(fallbackCard4),
          cardMismatchWarning: '',
          errorReason: !isOnline
            ? 'Internet connection unavailable — recovered unsaved receipt photo.'
            : 'Recovered unsaved receipt photo from previous session — tap Retry OCR or Submit right away.',
          ocrRaw: {
            vendor: null,
            amount: null,
            post_date: null,
            last_four: null,
            cardAutoFilled: Boolean(fallbackCard4),
            errorReason: 'Recovered draft'
          },
          manuallyEditedFields: [],
          pageCount: draft.pageCount || 1
        }];
        document.getElementById('captureButtonsGrid')?.classList.add('hidden');
        document.getElementById('crewInspectionBox')?.classList.remove('hidden');
        renderCrewStagedReceiptsUI();
        const statusBadge = document.getElementById('ocrStatusBadge');
        const submitBtn = document.getElementById('submitReceiptBtn');
        if (statusBadge) {
          statusBadge.textContent = 'Recovered Unsaved Photo';
          statusBadge.className = 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-amber-500/20 text-amber-200 border border-amber-500/40';
        }
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.className = 'w-full py-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.99] text-white font-bold text-sm shadow-lg transition cursor-pointer';
          submitBtn.textContent = isOnline ? 'Submit Recovered Receipt' : 'Save to Upload Queue (Offline)';
        }
        return true;
      } catch (_) {
        return false;
      }
    };

    async function retryCurrentReceiptOcr() {
      if (lastProcessedMedia) {
        await runOcrAndPopulateCrewStaged(lastProcessedMedia.file.name, lastProcessedMedia.processed, { forceOnlineRetry: true });
      }
    }

    async function runOcrAndPopulateCrewStaged(fileName, processed, opts = {}) {
      const statusBadge = document.getElementById('ocrStatusBadge');
      const container = document.getElementById('crewStagedReceiptsContainer');
      const submitBtn = document.getElementById('submitReceiptBtn');
      const runId = ++_activeOcrRunId;

      const pageNote = processed.isMultiPagePdf ? ` (${processed.pageCount}-page stitched PDF)` : '';
      const fastOfflineMode = !isOnline || (!opts.forceOnlineRetry && Boolean(window.isActInLieFiCooldown?.()));

      let splitItems = null;
      if (fastOfflineMode) {
        splitItems = [{
          index: 1,
          totalSplit: 1,
          displayDataUrl: processed.displayDataUrl,
          ocr: {
            vendor: null,
            amount: null,
            post_date: null,
            last_four: null,
            errorReason: !isOnline
              ? 'Internet connection unavailable — photo will auto-scan & upload when back online.'
              : 'Weak signal detected — queued for automatic AI scan & upload when signal improves.'
          }
        }];
      } else {
        if (statusBadge) {
          statusBadge.textContent = `Scanning via Gemini 4 Hydrogen${pageNote}...`;
          statusBadge.className = 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-indigo-500/20 text-indigo-300 animate-pulse';
        }
        if (container) {
          container.innerHTML = `<div id="crewOcrScanningWaitBox" class="p-6 text-center text-xs text-slate-400 space-y-3"><div>Reading printed values via Gemini 4 Hydrogen...</div></div>`;
        }

        const slowSignalTimer = setTimeout(() => {
          if (runId !== _activeOcrRunId) return;
          const waitBox = document.getElementById('crewOcrScanningWaitBox');
          if (waitBox && !document.getElementById('btnSkipSlowOcrNow')) {
            const extra = document.createElement('div');
            extra.className = 'pt-1 space-y-1.5';
            extra.innerHTML = `
              <div class="text-[11px] text-amber-300 font-semibold">Weak cellular signal? Save offline right away — ACT will auto-scan when connected.</div>
              <button id="btnSkipSlowOcrNow" type="button" onclick="skipActiveReceiptOcrNow()"
                class="px-3.5 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold text-xs shadow transition cursor-pointer">
                Save Offline Now (Skip Wait)
              </button>
            `;
            waitBox.appendChild(extra);
          }
        }, 3500);

        try {
          const skipPromise = new Promise(resolve => {
            _activeOcrSkipResolver = resolve;
          });
          const raceWinner = await Promise.race([
            splitAndScanReceipts(processed, { foregroundInteractive: true }),
            skipPromise
          ]);
          if (raceWinner === 'skipped') {
            splitItems = [{
              index: 1,
              totalSplit: 1,
              displayDataUrl: processed.displayDataUrl,
              ocr: {
                vendor: null,
                amount: null,
                post_date: null,
                last_four: null,
                errorReason: 'Internet connection weak — photo will auto-scan & upload when signal improves.'
              }
            }];
          } else {
            splitItems = raceWinner;
          }
        } finally {
          clearTimeout(slowSignalTimer);
          if (runId === _activeOcrRunId) _activeOcrSkipResolver = null;
        }
      }

      if (runId !== _activeOcrRunId) return;

      // Release high-res sourceCanvas once OCR completes for single-receipt captures
      if (splitItems.length <= 1 && processed?.sourceCanvas) {
        releaseCanvas(processed.sourceCanvas);
        processed.sourceCanvas = null;
      }

      const knownSet = getKnownCardSet(state.cards);
      const activeEmpCard = activeCrewEmployeeId
        ? state.cards.find(c => c.assigned_employee_id === activeCrewEmployeeId)
        : null;
      const targetStmt = (currentRole === 'admin' && targetedStatementId)
        ? state.statementLines.find(s => s.id === targetedStatementId && !s.receipt_image)
        : null;

      stagedReceiptsList = splitItems.map((item, i) => {
        const ocrRaw = {
          vendor: item.ocr.vendor || null,
          amount: (item.ocr.amount !== null && item.ocr.amount !== undefined) ? item.ocr.amount : null,
          post_date: item.ocr.post_date || null,
          last_four: item.ocr.last_four || null,
          cardAutoFilled: false,
          errorReason: item.ocr.errorReason || null
        };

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

        if ((!lastFour || isStoreNumberFromVendor(lastFour, vendor, knownSet)) && activeEmpCard?.last_four) {
          lastFour = activeEmpCard.last_four;
          cardAutoFilled = true;
          ocrRaw.cardAutoFilled = true;
        } else if (lastFour && activeEmpCard?.last_four && lastFour !== activeEmpCard.last_four && isKnownRosterCard(lastFour, knownSet)) {
          const otherCard = typeof window.findPreferredCardByLast4 === 'function'
            ? window.findPreferredCardByLast4(lastFour)
            : state.cards.find(c => c.last_four === lastFour);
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
          ocrRaw,
          manuallyEditedFields: [],
          pageCount: processed.pageCount || 1
        };
      });

      renderCrewStagedReceiptsUI();

      const firstErr = stagedReceiptsList.find(r => r.errorReason)?.errorReason;
      const totalCount = stagedReceiptsList.length;
      const anyMissing = stagedReceiptsList.some(r => !r.vendor || r.amount === null || !r.post_date || !r.last_four);
      const isOfflineOrLieFiCapture = !isOnline || Boolean(window.isActInLieFiCooldown?.());

      if (statusBadge) {
        if (isOfflineOrLieFiCapture) {
          statusBadge.textContent = !isOnline
            ? 'Offline — Will Auto-Scan & Upload Online'
            : 'Weak Signal — Ready to Save Offline';
          statusBadge.className = 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-amber-500/20 text-amber-200 border border-amber-500/40';
        } else if (firstErr) {
          statusBadge.textContent = 'Hydrogen OCR Error';
          statusBadge.className = 'px-2.5 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300 border border-red-500/40';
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
      }
      if (isOfflineOrLieFiCapture) {
        showSimpleToast('Select Job/Cost Code and tap Save — photo will auto-scan & upload when signal stabilizes', true);
      } else if (firstErr) {
        showSimpleToast(firstErr, true);
      }

      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.className = 'w-full py-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.99] text-white font-bold text-sm shadow-lg transition cursor-pointer';
        submitBtn.textContent = isOfflineOrLieFiCapture
          ? 'Save to Upload Queue (Auto-Sync Online)'
          : (targetStmt
              ? 'Submit & Link Directly to Statement'
              : (totalCount > 1 ? `Submit All ${totalCount} Split Receipts` : 'Submit Receipt'));
      }

      setTimeout(scrollCrewInspectionIntoView, 80);
    }

    function renderCrewStagedReceiptsUI() {
      const container = document.getElementById('crewStagedReceiptsContainer');
      if (!container) return;

      const targetStmt = (currentRole === 'admin' && targetedStatementId)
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

      const activeEmpCardForUi = activeCrewEmployeeId
        ? (state.cards || []).find(c => c && String(c.assigned_employee_id || '') === String(activeCrewEmployeeId))
        : null;

      container.innerHTML = targetBannerHtml + stagedReceiptsList.map((r, idx) => {
        const isRefund = r.amount !== null && r.amount < 0;
        const safeImgAttr = buildSafeReceiptImgAttr(r.receipt_image);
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
        const isOfflineErr = Boolean(!isOnline && r.errorReason && /internet connection/i.test(r.errorReason));

        return `
          <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2.5">
            ${stagedReceiptsList.length > 1 ? `<div class="text-xs font-bold text-emerald-400">Receipt ${idx + 1} of ${stagedReceiptsList.length}</div>` : ''}
            ${r.pageCount > 1 ? `<div class="text-[11px] font-bold text-sky-300">Stitched ${r.pageCount}-Page PDF Invoice</div>` : ''}
            ${r.errorReason ? (
              isOfflineErr
                ? `<div class="p-2 rounded-lg bg-amber-950/80 border border-amber-500/50 text-[11px] text-amber-100 font-semibold">⏳ Offline — photo will auto-scan &amp; upload when back online. You can submit right away or fill in details now.</div>`
                : `<div class="p-2 rounded-lg bg-red-950 border border-red-500/60 text-[11px] text-red-200 font-semibold">${escCoreHtml(r.errorReason)}</div>`
            ) : ''}
            ${r.cardMismatchWarning ? `
              <div class="p-2.5 rounded-lg bg-amber-950/85 border border-amber-500/60 text-[11px] text-amber-100 space-y-2">
                <div class="font-bold text-amber-200">⚠ ${escCoreHtml(r.cardMismatchWarning)}</div>
                <div class="text-[10px] text-amber-100/85 leading-snug">If OCR misread your card number, tap below to switch to your card. Submitting as-is will still upload safely and flag for Admin review.</div>
                ${activeEmpCardForUi?.last_four ? `
                  <button type="button" onclick="applyMyCardToStagedReceipt(${idx})"
                    class="px-2.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold text-[11px] shadow transition">
                    Use My Card (•••• ${escCoreHtml(activeEmpCardForUi.last_four)})
                  </button>
                ` : ''}
              </div>
            ` : ''}
            <div onclick="openFullscreenZoom(stagedReceiptsList[${idx}].receipt_image)" class="relative cursor-pointer rounded-xl overflow-auto border border-slate-800 bg-black flex items-center justify-center max-h-72">
              ${safeImgAttr ? `<img ${safeImgAttr} decoding="async" class="w-auto h-auto max-h-64 object-contain mx-auto" alt="Receipt Preview" />` : ''}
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
                  <button type="button" onclick="toggleStagedRefundSign(${idx})" class="text-[10px] font-bold px-1.5 py-0.5 rounded ${isRefund ? 'bg-sky-500/25 text-sky-300 border border-sky-400/50' : 'bg-slate-800 text-slate-400 border border-slate-700'}">
                    ${isRefund ? 'Refund (−)' : 'Charge (+)'}
                  </button>
                </div>
                <input type="number" step="0.01" max="9999999.99" min="-9999999.99" value="${r.amount !== null ? r.amount.toFixed(2) : ''}" placeholder="Missing" oninput="handleStagedFieldFix(${idx}, 'amount', this)" class="${aClass}" />
              </div>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="block text-[11px] text-slate-400 mb-0.5">Transaction Date</label>
                <input type="date" value="${escCoreHtml(r.post_date || '')}" onchange="handleStagedFieldFix(${idx}, 'post_date', this)" class="${dClass}" />
              </div>
              <div>
                <label class="block text-[11px] text-slate-400 mb-0.5">
                  Card Last 4 ${r.cardAutoFilled ? '<span class="text-emerald-400 font-semibold">(Auto)</span>' : ''}
                </label>
                <input type="text" maxlength="4" value="${escCoreHtml(r.last_four || '')}" placeholder="Missing" oninput="handleStagedFieldFix(${idx}, 'last_four', this)" class="${cClass}" />
              </div>
            </div>
          </div>
        `;
      }).join('');
    }

    function applyMyCardToStagedReceipt(idx) {
      const target = stagedReceiptsList[idx];
      if (!target) return;
      const empId = activeCrewEmployeeId || window.currentLoggedInEmployee?.id || null;
      const myCard = empId
        ? (state.cards || []).find(c => c && String(c.assigned_employee_id || '') === String(empId))
        : null;
      if (!myCard || !myCard.last_four) return;
      target.last_four = String(myCard.last_four).replace(/\D/g, '').slice(-4) || null;
      target.cardAutoFilled = false;
      target.cardMismatchWarning = '';
      if (!Array.isArray(target.manuallyEditedFields)) target.manuallyEditedFields = [];
      if (!target.manuallyEditedFields.includes('last_four')) target.manuallyEditedFields.push('last_four');
      renderCrewStagedReceiptsUI();
    }
    window.applyMyCardToStagedReceipt = applyMyCardToStagedReceipt;

    function toggleStagedRefundSign(idx) {
      const target = stagedReceiptsList[idx];
      if (!target || target.amount === null) return;
      target.amount = -target.amount;
      if (!Array.isArray(target.manuallyEditedFields)) target.manuallyEditedFields = [];
      if (!target.manuallyEditedFields.includes('amount')) target.manuallyEditedFields.push('amount');
      renderCrewStagedReceiptsUI();
    }

    function handleStagedFieldFix(idx, key, inputEl) {
      const target = stagedReceiptsList[idx];
      if (!target) return;
      if (!Array.isArray(target.manuallyEditedFields)) target.manuallyEditedFields = [];
      if (!target.manuallyEditedFields.includes(key)) target.manuallyEditedFields.push(key);
      const val = inputEl.value.trim();
      if (key === 'amount') {
        const n = parseFloat(val);
        if (!isNaN(n) && Math.abs(n) > 9999999.99) {
          target.amount = null;
          showSimpleToast('Total amount is out of range (max $9,999,999.99). Check decimal point.', true);
        } else {
          target.amount = (!isNaN(n) && n !== 0) ? Math.round(n * 100) / 100 : null;
        }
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
      if (!stagedReceiptsList.length || crewSubmitInFlight) return;
      const submitBtn = document.getElementById('submitReceiptBtn');
      const jobSelectVal = document.getElementById('crewJobSelect')?.value || '';
      let jobId = null;
      let costCodeId = null;
      let equipmentNumber = null;

      if (jobSelectVal === window.NOT_LISTED_JOB_ID) {
        const customJob = (document.getElementById('crewCustomJobInput')?.value || '').trim();
        const customCc = (document.getElementById('crewCustomCostCodeInput')?.value || '').trim();
        jobId = window.makeCustomEntryId(customJob);
        costCodeId = window.makeCustomEntryId(customCc);
      } else {
        jobId = jobSelectVal || null;
        costCodeId = document.getElementById('crewCostCodeSelect')?.value || null;
        if (costCodeId && window.costCodeRequiresSubInput?.(costCodeId)) {
          const rawEquip = (document.getElementById('crewEquipmentNumberInput')?.value || '').trim();
          equipmentNumber = rawEquip || null;
        }
      }

      // Non-Admins never directly target a statement line; receipts match automatically by OCR
      const effectiveTargetId = currentRole === 'admin' ? targetedStatementId : null;

      if (!forceOverrideDuplicate) {
        for (const r of stagedReceiptsList) {
          const dup = findPotentialDuplicateReceipt(r, effectiveTargetId);
          if (dup) {
            showDuplicateReceiptWarningModal(dup);
            return;
          }
        }
      }

      crewSubmitInFlight = true;
      window._actCrewSubmitInFlight = true;
      const setSubmitProgress = (msg) => {
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = msg;
        }
      };
      setSubmitProgress('Saving receipt locally...');

      try {
        const targetStmt = effectiveTargetId
          ? state.statementLines.find(s => s.id === effectiveTargetId && !s.receipt_image)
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

        const knownSet = getKnownCardSet(state.cards);
        const uploaderEmpId = activeCrewEmployeeId || window.currentLoggedInEmployee?.id || null;
        const createdOrUpdated = [];
        const payloadPairs = [];
        let linkedDirectly = false;
        let anyFlaggedForReview = false;
        const baseTs = Date.now();

        for (let i = 0; i < stagedReceiptsList.length; i++) {
          const r = stagedReceiptsList[i];
          const matchedCard = r.last_four
            ? (typeof window.findPreferredCardByLast4 === 'function'
                ? window.findPreferredCardByLast4(r.last_four, uploaderEmpId)
                : state.cards.find(c => c.last_four === r.last_four))
            : null;
          const isDirectTarget = Boolean(targetStmt && i === targetReceiptIdx);
          const reviewReasons = typeof window.computeReceiptReviewReasons === 'function'
            ? window.computeReceiptReviewReasons({
                ocrRaw: r.ocrRaw || null,
                finalFields: {
                  vendor: r.vendor,
                  amount: r.amount,
                  post_date: r.post_date,
                  last_four: r.last_four
                },
                manuallyEditedFields: r.manuallyEditedFields || [],
                errorReason: r.errorReason || null,
                cardAutoFilled: Boolean(r.cardAutoFilled),
                uploaderEmployeeId: currentRole === 'admin' ? null : uploaderEmpId,
                cardsList: state.cards,
                knownSet
              })
            : [];
          const hasCardMismatch = reviewReasons.includes('card_mismatch');
          // Admin-authored manual entries auto-approve; crew entries with incomplete OCR, manual edits, unassigned card, or cross-card mismatch flag for Admin review
          const reviewStatus = reviewReasons.length > 0
            ? (currentRole === 'admin' ? 'approved' : 'pending')
            : 'none';
          if (reviewStatus === 'pending') anyFlaggedForReview = true;

          // Never attach another employee's card_id on a non-admin cross-card upload
          const effectiveCardId = (currentRole !== 'admin' && hasCardMismatch)
            ? null
            : (matchedCard ? matchedCard.id : null);

          const safeAmt = (r.amount !== null && r.amount !== undefined && Math.abs(Number(r.amount)) <= 9999999.99)
            ? Math.round(Number(r.amount) * 100) / 100
            : null;

          const payload = {
            id: `rcpt-${baseTs}-${i}`,
            owner_employee_id: uploaderEmpId,
            owner_role: currentRole || 'crew',
            employee_id: uploaderEmpId,
            uploaded_by_employee_id: uploaderEmpId,
            card_id: effectiveCardId,
            last_four: r.last_four,
            post_date: r.post_date,
            vendor: r.vendor,
            amount: safeAmt,
            job_id: jobId,
            cost_code_id: costCodeId,
            equipment_number: equipmentNumber,
            receipt_image: r.receipt_image,
            cardAutoFilled: Boolean(r.cardAutoFilled),
            ocr_raw_snapshot: r.ocrRaw || null,
            manual_entry_fields: reviewReasons,
            user_edited_fields: Array.isArray(r.manuallyEditedFields) ? [...r.manuallyEditedFields] : [],
            admin_review_status: reviewStatus,
            target_statement_id: isDirectTarget ? targetStmt.id : null,
            queued_at: new Date().toISOString()
          };

          const shouldQueueDirectly = !isOnline || Boolean(window.isActInLieFiCooldown?.());

          if (shouldQueueDirectly) {
            payload.last_error = null;
            state.offlineQueue.unshift(payload);
            payloadPairs.push({ payload, targetLine: null, wasInsertedLocally: false });
          } else if (isDirectTarget) {
            const updated = applyReceiptOntoStatementLine(targetStmt, payload);
            if (updated) {
              createdOrUpdated.push(updated);
              payloadPairs.push({ payload, targetLine: updated, wasInsertedLocally: false });
            }
            linkedDirectly = true;
          } else {
            const countBefore = state.statementLines.length;
            const item = integrateUploadedReceipt(payload);
            const wasInsertedLocally = Boolean(item && state.statementLines.length > countBefore && item.is_statement_row !== true);
            if (item) {
              item.employee_id = uploaderEmpId;
              item.uploaded_by_employee_id = uploaderEmpId;
              createdOrUpdated.push(item);
              payloadPairs.push({ payload, targetLine: item, wasInsertedLocally });
            }
          }
        }

        if (!isOnline || Boolean(window.isActInLieFiCooldown?.())) {
          let savedOk = true;
          if (typeof persistStateToIndexedDb === 'function') {
            savedOk = await persistStateToIndexedDb();
          } else {
            await saveState();
          }
          if (!savedOk) {
            const queuedIds = new Set(payloadPairs.map(p => p.payload?.id).filter(Boolean));
            state.offlineQueue = (state.offlineQueue || []).filter(q => !q || !queuedIds.has(q.id));
            throw new Error('Device storage is full or busy — free space and tap Submit again so your photo is not lost.');
          }
          resetCrewFormInputs(true);
          renderAll();
          showSimpleToast(
            !isOnline
              ? 'Saved Offline — marked "Waiting to Upload" in My Uploaded Receipts'
              : 'Saved to Upload Queue — will auto-scan & upload when signal stabilizes',
            true
          );
          return;
        }

        // Durable recovery checkpoint BEFORE network upload:
        // If mobile Safari/Chrome kills the tab mid-upload (user locks phone / switches apps),
        // the receipt is already safely stored in IndexedDB offlineQueue and will auto-upload on next open.
        const checkpointIds = new Set();
        for (const pair of payloadPairs) {
          const cp = {
            ...pair.payload,
            local_receipt_id: pair.targetLine && pair.targetLine.is_statement_row !== true ? pair.targetLine.id : undefined,
            target_statement_id: pair.targetLine && pair.targetLine.is_statement_row === true ? pair.targetLine.id : pair.payload.target_statement_id
          };
          pair.checkpoint = cp;
          checkpointIds.add(cp.id);
          state.offlineQueue.unshift(cp);
        }
        if (typeof persistStateToIndexedDb === 'function') {
          await persistStateToIndexedDb();
        }

        setSubmitProgress('Uploading receipt photo to cloud...');
        const syncRes = await persistBatchStatementLines(createdOrUpdated, [], (statusMsg) => {
          setSubmitProgress(statusMsg);
        });

        // Remove temporary recovery checkpoints before committing final success/failure state
        state.offlineQueue = (state.offlineQueue || []).filter(q => !q || !checkpointIds.has(q.id));

        if (!syncRes || !syncRes.ok) {
          const failedSet = new Set(syncRes?.failedIds || []);
          const unsyncedStandaloneIds = new Set();
          let requeued = 0;
          for (const { payload, targetLine, wasInsertedLocally } of payloadPairs) {
            if (!failedSet.size || (targetLine && failedSet.has(targetLine.id))) {
              if (!payload.id) {
                payload.id = `OFF_${Date.now()}_${requeued}_${Math.random().toString(36).slice(2, 7)}`;
              }
              if (targetLine && targetLine.receipt_image && !/^data:/i.test(targetLine.receipt_image)) {
                payload.receipt_image = targetLine.receipt_image;
              }
              if (targetLine && targetLine.id) {
                if (targetLine.is_statement_row === true) {
                  if (!payload.target_statement_id) payload.target_statement_id = targetLine.id;
                } else {
                  payload.local_receipt_id = targetLine.id;
                  if (wasInsertedLocally) unsyncedStandaloneIds.add(targetLine.id);
                }
              }
              const errDetail = (targetLine && syncRes?.errors?.[targetLine.id]) || syncRes?.firstError || 'Could not reach cloud server.';
              payload.last_error = errDetail;
              payload.last_attempt_at = new Date().toISOString();
              payload.permanent_error = /permission denied|unauthorized device|invalid or expired session/i.test(errDetail);
              state.offlineQueue.unshift(payload);
              requeued++;
            }
          }
          // Keep unsynced standalone rows in Pending Sync card only (no ghost duplicates, never vanishes on sync)
          if (unsyncedStandaloneIds.size > 0) {
            state.statementLines = state.statementLines.filter(s => !unsyncedStandaloneIds.has(s.id));
          }
          let savedRetryOk = true;
          if (typeof persistStateToIndexedDb === 'function') {
            savedRetryOk = await persistStateToIndexedDb();
          } else {
            await saveState();
          }
          if (!savedRetryOk) {
            throw new Error('Cloud sync failed and local storage is full — keep this screen open until online or free device space.');
          }
          resetCrewFormInputs(true);
          renderAll();
          const errSnippet = syncRes?.firstError ? ` (${syncRes.firstError})` : '';
          showSimpleToast(
            requeued > 0
              ? `Saved to Pending Retry (${requeued})${errSnippet}`
              : `Upload could not be confirmed${errSnippet}`,
            true
          );
        } else {
          // Ensure every newly synced item is present in state.statementLines and persisted cleanly
          const presentIds = new Set(state.statementLines.map(s => s.id));
          createdOrUpdated.forEach(item => {
            if (item && item.id && !presentIds.has(item.id)) {
              state.statementLines.unshift(item);
              presentIds.add(item.id);
            }
          });
          if (typeof persistStateToIndexedDb === 'function') {
            await persistStateToIndexedDb();
          }
          resetCrewFormInputs(true);
          renderAll();
          showSimpleToast(
            linkedDirectly
              ? '✓ Receipt Linked to Statement!'
              : (anyFlaggedForReview ? '✓ Uploaded — Flagged for Admin Review' : '✓ Upload Complete'),
            false
          );
        }
      } catch (submitErr) {
        const msg = submitErr?.message || 'Unexpected error saving receipt.';
        console.warn('[Receipts] submitCrewReceipt error:', submitErr);
        try {
          window.ACTErrorLogger?.log?.('receipts', 'submit_crew_receipt_failed', msg, {
            stagedCount: stagedReceiptsList.length
          });
        } catch (_) {}
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.className = 'w-full py-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.99] text-white font-bold text-sm shadow-lg transition cursor-pointer';
          submitBtn.textContent = 'Retry Submit Receipt';
        }
        showSimpleToast(`Upload failed: ${msg}`, true);
      } finally {
        crewSubmitInFlight = false;
        window._actCrewSubmitInFlight = false;
      }
    }

    function resetCrewFormInputs(clearSavedDraft = true) {
      _activeOcrRunId++;
      _activeOcrSkipResolver = null;
      if (clearSavedDraft && window.ACTReceiptsOfflineDB?.clearDraft) {
        const empId = activeCrewEmployeeId || window.currentLoggedInEmployee?.id || null;
        if (empId) window.ACTReceiptsOfflineDB.clearDraft(empId).catch(() => {});
      }
      if (lastProcessedMedia?.processed?.sourceCanvas) {
        releaseCanvas(lastProcessedMedia.processed.sourceCanvas);
      }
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
      const equipInp = document.getElementById('crewEquipmentNumberInput');
      if (equipInp) equipInp.value = '';
      const btn = document.getElementById('submitReceiptBtn');
      if (btn) {
        btn.disabled = true;
        btn.className = 'w-full py-4 rounded-xl bg-slate-700 text-slate-400 font-bold text-sm transition cursor-not-allowed';
        btn.textContent = 'Take Picture to Submit';
      }
    }

    // =========================================================================
    // 3. BULK RESCAN PROMPT & RECEIPT INSPECTION / CODING MODAL
    // =========================================================================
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

    function buildModalStatementMonthOptions(selectedMonth) {
      const monthNames = (typeof STATEMENT_MONTH_NAMES !== 'undefined' && Array.isArray(STATEMENT_MONTH_NAMES))
        ? STATEMENT_MONTH_NAMES
        : ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
      return `<option value="">-- Unassigned --</option>` + monthNames.map((name, idx) => {
        const mm = String(idx + 1).padStart(2, '0');
        return `<option value="${mm}" ${selectedMonth === mm ? 'selected' : ''}>${name}</option>`;
      }).join('');
    }

    function buildModalStatementYearOptions(selectedYear) {
      const curYear = new Date().getFullYear();
      const yrs = new Set();
      for (let y = curYear + 1; y >= curYear - 5; y--) yrs.add(String(y));
      if (selectedYear) yrs.add(String(selectedYear));
      return Array.from(yrs)
        .sort((a, b) => b.localeCompare(a))
        .map(y => `<option value="${y}" ${selectedYear === y ? 'selected' : ''}>${y}</option>`)
        .join('');
    }

    function getEmployeeAssignedCards(empId) {
      if (!empId) return [];
      const target = String(empId);
      return (state.cards || []).filter(c => c && String(c.assigned_employee_id) === target);
    }

    function itemMatchesEmployeeCards(item, empId, empCards = null) {
      if (!item || !empId) return false;
      const cards = empCards || getEmployeeAssignedCards(empId);
      const cardIds = new Set(cards.map(c => String(c.id)));
      const cardLast4s = new Set(cards.map(c => String(c.last_four || '').trim()).filter(Boolean));
      if (item.card_id && cardIds.has(String(item.card_id))) return true;
      const l4 = String(item.last_four || '').trim();
      const ocrL4 = String(item.ocr_last_four || '').trim();
      if ((l4 && cardLast4s.has(l4)) || (ocrL4 && cardLast4s.has(ocrL4))) return true;
      if (item.employee_id && String(item.employee_id) === String(empId)) return true;
      if (item.uploaded_by_employee_id && String(item.uploaded_by_employee_id) === String(empId)) return true;
      return false;
    }

    function isReceiptItemReadOnly(item) {
      if (!item) return true;
      if (currentRole === 'admin') return false;
      const currentEmpId = activeCrewEmployeeId || window.currentLoggedInEmployee?.id || null;
      const isOwnedByCurrentUser = currentEmpId ? itemMatchesEmployeeCards(item, currentEmpId) : false;
      if (!isOwnedByCurrentUser) return true;
      if (item.reconciled_with_statement === true) return true;
      if (typeof window.isStatementLineInClosedBatch === 'function') {
        if (window.isStatementLineInClosedBatch(item)) return true;
      } else {
        const closedMonths = window._actStatementArchive?.closedMonths;
        if (Array.isArray(closedMonths) && closedMonths.length > 0) {
          const sm = typeof normalizeStatementMonth === 'function'
            ? normalizeStatementMonth(item.statement_month)
            : (item.statement_month || null);
          if (sm && closedMonths.includes(sm)) return true;
        }
      }
      return false;
    }
    window.isReceiptItemReadOnly = isReceiptItemReadOnly;

    function isReceiptCodingReadOnly(item) {
      if (!item) return true;
      if (currentRole === 'admin') return false;
      const currentEmpId = activeCrewEmployeeId || window.currentLoggedInEmployee?.id || null;
      const isOwnedByCurrentUser = currentEmpId ? itemMatchesEmployeeCards(item, currentEmpId) : false;
      if (!isOwnedByCurrentUser) return true;
      // Cardholders can always assign/edit Job Name, Cost Code & Equipment # on their own
      // statement lines (even without an image upload or after statement matching), unless
      // the line belongs to a historical closed-out batch and is already dismissed or coded.
      const inClosedBatch = typeof window.isStatementLineInClosedBatch === 'function'
        ? window.isStatementLineInClosedBatch(item)
        : false;
      if (inClosedBatch) {
        const coded = typeof window.isMissingLineCoded === 'function'
          ? window.isMissingLineCoded(item)
          : Boolean(item.job_id && item.cost_code_id);
        if (item.discrepancy_dismissed === true || coded) return true;
      }
      return false;
    }
    window.isReceiptCodingReadOnly = isReceiptCodingReadOnly;

    function buildAdminReviewPanelHtml(item, safeIdAttr, safeIdJs) {
      if (currentRole !== 'admin' || !item) return '';
      const status = String(item.admin_review_status || 'none').toLowerCase();
      const reasons = Array.isArray(item.manual_entry_fields) ? item.manual_entry_fields : [];
      const hasPhoto = Boolean(item.receipt_image);
      const snap = (item.ocr_raw_snapshot && typeof item.ocr_raw_snapshot === 'object') ? item.ocr_raw_snapshot : null;

      // Show panel if pending, approved, rejected, or any receipt with a photo (so Admin can always reject a bad photo)
      if (status === 'none' && !hasPhoto && reasons.length === 0) return '';

      const reasonBadgesHtml = reasons.length > 0
        ? `<div class="flex flex-wrap gap-1">
            ${reasons.map(code => {
              const lbl = typeof window.formatReviewReasonLabel === 'function' ? window.formatReviewReasonLabel(code) : code;
              return `<span class="px-2 py-0.5 rounded-md bg-amber-500/20 border border-amber-400/50 text-amber-200 font-bold text-[10px]">${escCoreHtml(lbl)}</span>`;
            }).join('')}
          </div>`
        : '';

      const ocrCompareHtml = snap ? `
        <div class="p-2 rounded-lg bg-slate-950/90 border border-slate-800 text-[11px] space-y-1">
          <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Original Gemini OCR Scan</div>
          <div class="grid grid-cols-2 gap-x-2 gap-y-0.5 font-mono text-[10px]">
            <div><span class="text-slate-500">Vendor:</span> <span class="${snap.vendor ? 'text-slate-200' : 'text-red-300'}">${escCoreHtml(snap.vendor || '(Not Read)')}</span></div>
            <div><span class="text-slate-500">Total:</span> <span class="${snap.amount !== null && snap.amount !== undefined ? 'text-slate-200' : 'text-red-300'}">${snap.amount !== null && snap.amount !== undefined ? escCoreHtml(formatSignedCurrency(snap.amount)) : '(Not Read)'}</span></div>
            <div><span class="text-slate-500">Date:</span> <span class="${snap.post_date ? 'text-slate-200' : 'text-red-300'}">${escCoreHtml(snap.post_date || '(Not Read)')}</span></div>
            <div><span class="text-slate-500">Card:</span> <span class="${snap.last_four ? 'text-slate-200' : 'text-slate-400'}">${snap.last_four ? '•••• ' + escCoreHtml(snap.last_four) : (snap.cardAutoFilled ? '(Auto-Filled)' : '(Not Read)')}</span></div>
          </div>
          ${snap.errorReason ? `<div class="text-[10px] text-red-300 font-semibold">OCR Error: ${escCoreHtml(snap.errorReason)}</div>` : ''}
        </div>
      ` : '';

      const presetReasons = [
        'Blurry or unreadable receipt photo',
        'Wrong receipt attached to this charge',
        'Total or date does not match receipt',
        'Missing itemized purchase details',
        'Card number does not match assigned company card'
      ];

      const rejectDrawerHtml = `
        <div id="adminRejectBox_${safeIdAttr}" class="hidden p-3 rounded-xl bg-red-950/90 border border-red-500/70 space-y-2">
          <div class="text-xs font-extrabold text-red-200">Reject Receipt &amp; Re-Prompt Cardholder</div>
          <p class="text-[11px] text-red-200/85 leading-snug">
            The current image will be archived in Supabase for 24 months (hidden from the app), unlinked from the statement line, and the cardholder will immediately receive a Missing Receipt prompt showing your reason below.
          </p>
          <div class="flex flex-wrap gap-1">
            ${presetReasons.map(pr => `
              <button type="button" onclick="setRejectReasonChip('${safeIdJs}', '${escCoreJsArg(pr)}')"
                class="px-2 py-1 rounded-md bg-slate-900/90 hover:bg-slate-800 text-red-200 border border-red-500/40 text-[10px] font-semibold transition">
                ${escCoreHtml(pr)}
              </button>
            `).join('')}
          </div>
          <textarea id="adminRejectReasonInput_${safeIdAttr}" rows="2" maxlength="500"
            placeholder="Required: Explain why this receipt image is being rejected..."
            class="w-full bg-slate-950 border border-red-500/60 rounded-lg px-2.5 py-2 text-xs text-white placeholder-slate-400 focus:outline-none focus:border-red-400"></textarea>
          <div class="flex gap-2">
            <button type="button" id="btnConfirmReject_${safeIdAttr}" onclick="rejectReceiptReview('${safeIdJs}')"
              class="flex-1 py-2.5 px-3 rounded-lg bg-red-600 hover:bg-red-500 text-white font-extrabold text-xs shadow transition">
              Confirm Reject &amp; Archive Photo
            </button>
            <button type="button" onclick="document.getElementById('adminRejectBox_${safeIdAttr}')?.classList.add('hidden')"
              class="px-3 py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-xs">
              Cancel
            </button>
          </div>
        </div>
      `;

      if (status === 'pending') {
        return `
          <div class="p-3 rounded-xl bg-amber-950/70 border-2 border-amber-500/75 space-y-2.5 text-xs">
            <div class="flex items-center justify-between gap-2">
              <div class="font-extrabold text-amber-200 flex items-center gap-1.5">
                <span>⚠</span>
                <span>Admin Review Required Before Export</span>
              </div>
              <span class="px-2 py-0.5 rounded bg-amber-500 text-slate-950 font-extrabold text-[10px] uppercase shrink-0">Pending</span>
            </div>
            <p class="text-[11px] text-amber-100/90 leading-snug">
              Verify the receipt photo against the entered values below. Batches containing this line cannot be exported until individually approved or rejected.
            </p>
            ${reasonBadgesHtml}
            ${ocrCompareHtml}
            <div class="grid grid-cols-2 gap-2 pt-0.5">
              <button type="button" id="btnApproveReview_${safeIdAttr}" onclick="approveReceiptReview('${safeIdJs}')"
                class="py-2.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs shadow transition">
                ✓ Approve Entry
              </button>
              <button type="button" onclick="openRejectReceiptBox('${safeIdJs}')"
                class="py-2.5 px-3 rounded-xl bg-red-600/90 hover:bg-red-500 text-white font-extrabold text-xs shadow transition">
                ✕ Reject Receipt
              </button>
            </div>
            ${rejectDrawerHtml}
          </div>
        `;
      }

      if (status === 'approved') {
        const revDate = item.admin_reviewed_at
          ? new Date(item.admin_reviewed_at).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
          : '';
        return `
          <div class="p-3 rounded-xl bg-emerald-950/45 border border-emerald-500/45 space-y-2 text-xs">
            <div class="flex items-center justify-between gap-2">
              <div class="font-extrabold text-emerald-300">✓ Admin Approved for Export</div>
              ${hasPhoto ? `
                <button type="button" onclick="openRejectReceiptBox('${safeIdJs}')"
                  class="px-2 py-1 rounded-lg bg-red-950/80 hover:bg-red-900 text-red-200 border border-red-500/40 font-bold text-[10px]">
                  Reject Photo
                </button>
              ` : ''}
            </div>
            <div class="text-[11px] text-emerald-100/85">
              ${item.admin_reviewed_by ? `Approved by <strong>${escCoreHtml(item.admin_reviewed_by)}</strong>` : 'Approved by Admin'}${revDate ? ` • ${escCoreHtml(revDate)}` : ''}
              ${item.admin_review_note ? ` — ${escCoreHtml(item.admin_review_note)}` : ''}
            </div>
            ${reasonBadgesHtml}
            ${ocrCompareHtml}
            ${rejectDrawerHtml}
          </div>
        `;
      }

      if (status === 'rejected') {
        return `
          <div class="p-3 rounded-xl bg-red-950/75 border border-red-500/70 space-y-1.5 text-xs">
            <div class="flex items-center justify-between gap-2">
              <div class="font-extrabold text-red-200">✕ Receipt Rejected — Awaiting Cardholder Re-Upload</div>
              <span class="px-2 py-0.5 rounded bg-red-600 text-white font-extrabold text-[10px] uppercase shrink-0">Rejected</span>
            </div>
            <div class="text-[11px] text-red-100 font-semibold">Reason: "${escCoreHtml(item.rejection_reason || item.admin_review_note || 'Rejected by Admin')}"</div>
            <div class="text-[10px] text-red-200/80">
              Previous image archived in Supabase Storage (24-month retention). Cardholder is being prompted to submit a replacement photo.
            </div>
          </div>
        `;
      }

      // Clean receipt ('none') with photo — offer a quiet Admin Reject Photo option if Admin spots a bad photo
      return `
        <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-2 text-xs">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] text-slate-400 font-semibold">OCR verified — no manual overrides flagged.</span>
            <button type="button" onclick="openRejectReceiptBox('${safeIdJs}')"
              class="px-2.5 py-1 rounded-lg bg-red-950/70 hover:bg-red-900/80 text-red-200 border border-red-500/40 font-bold text-[10px] shrink-0">
              ✕ Reject Photo
            </button>
          </div>
          ${rejectDrawerHtml}
        </div>
      `;
    }

    function openRejectReceiptBox(itemId) {
      const box = document.getElementById(`adminRejectBox_${itemId}`);
      if (!box) return;
      box.classList.remove('hidden');
      const inp = document.getElementById(`adminRejectReasonInput_${itemId}`);
      if (inp) {
        try { inp.focus(); inp.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
      }
    }
    window.openRejectReceiptBox = openRejectReceiptBox;

    function setRejectReasonChip(itemId, text) {
      const inp = document.getElementById(`adminRejectReasonInput_${itemId}`);
      if (!inp) return;
      inp.value = text;
      inp.focus();
    }
    window.setRejectReasonChip = setRejectReasonChip;

    function applyServerRowToLocalState(serverRow) {
      if (!serverRow || !serverRow.id) return null;
      const normalized = {
        ...serverRow,
        statement_month: typeof normalizeStatementMonth === 'function' ? normalizeStatementMonth(serverRow.statement_month) : (serverRow.statement_month || null),
        equipment_number: typeof normalizeEquipmentNumber === 'function' ? normalizeEquipmentNumber(serverRow.equipment_number) : (serverRow.equipment_number || null),
        amount: serverRow.amount !== null && serverRow.amount !== undefined ? Number(serverRow.amount) : null,
        ocr_amount: serverRow.ocr_amount !== null && serverRow.ocr_amount !== undefined ? Number(serverRow.ocr_amount) : null,
        admin_review_status: serverRow.admin_review_status || 'none',
        manual_entry_fields: Array.isArray(serverRow.manual_entry_fields) ? serverRow.manual_entry_fields : [],
        ocr_raw_snapshot: (serverRow.ocr_raw_snapshot && typeof serverRow.ocr_raw_snapshot === 'object' && !Array.isArray(serverRow.ocr_raw_snapshot)) ? serverRow.ocr_raw_snapshot : null,
        rejected_receipt_history: Array.isArray(serverRow.rejected_receipt_history) ? serverRow.rejected_receipt_history : [],
        employee_id: serverRow.uploaded_by_employee_id || null
      };
      const idx = state.statementLines.findIndex(x => x.id === normalized.id);
      if (idx >= 0) {
        state.statementLines[idx] = normalized;
      } else {
        state.statementLines.unshift(normalized);
      }
      refreshItemStatus(normalized);
      return normalized;
    }

    async function approveReceiptReview(itemId) {
      if (currentRole !== 'admin') {
        showSimpleToast('Administrator access required.', true);
        return;
      }
      if (!supabaseClient || !isOnline) {
        showSimpleToast('Must be online to approve entries for export.', true);
        return;
      }
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) {
        showSimpleToast('Session expired — please sign in again.', true);
        return;
      }

      const btn = document.getElementById(`btnApproveReview_${itemId}`);
      if (btn) { btn.disabled = true; btn.textContent = 'Approving...'; }

      try {
        // Flush any pending unsaved edits on this line first so DB matches what Admin sees
        const localItem = state.statementLines.find(x => x.id === itemId);
        if (localItem) {
          await saveSingleStatementLine(localItem);
        }

        const { data, error } = await supabaseClient.rpc('act_review_statement_line', {
          p_session_token: token,
          p_line_id: itemId,
          p_decision: 'approved',
          p_reason: null,
          p_archived_image_path: null
        });
        if (error || !data || data.ok !== true) {
          throw new Error(error?.message || data?.error || 'Could not approve receipt.');
        }

        if (data.row) applyServerRowToLocalState(data.row);
        if (typeof persistStateToIndexedDb === 'function') await persistStateToIndexedDb();
        if (typeof broadcastReceiptsChange === 'function') broadcastReceiptsChange();
        renderAll();
        viewReceiptModal(itemId);
        showSimpleToast('✓ Entry Approved for Export', false);
      } catch (err) {
        console.warn('[Receipts] Approve error:', err);
        showSimpleToast(`Approve failed: ${err?.message || err}`, true);
        if (btn) { btn.disabled = false; btn.textContent = '✓ Approve Entry'; }
      }
    }
    window.approveReceiptReview = approveReceiptReview;

    async function rejectReceiptReview(itemId) {
      if (currentRole !== 'admin') {
        showSimpleToast('Administrator access required.', true);
        return;
      }
      if (!supabaseClient || !isOnline) {
        showSimpleToast('Must be online to reject and archive receipts.', true);
        return;
      }
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) {
        showSimpleToast('Session expired — please sign in again.', true);
        return;
      }

      const inp = document.getElementById(`adminRejectReasonInput_${itemId}`);
      const reason = String(inp?.value || '').trim();
      if (reason.length < 2) {
        showSimpleToast('Please enter a rejection reason for the cardholder.', true);
        inp?.focus();
        return;
      }

      const btn = document.getElementById(`btnConfirmReject_${itemId}`);
      if (btn) { btn.disabled = true; btn.textContent = 'Archiving & Rejecting...'; }

      try {
        const localItem = state.statementLines.find(x => x.id === itemId);
        let archivedPath = null;
        if (localItem && localItem.receipt_image && typeof window.archiveRejectedReceiptImage === 'function') {
          const archRes = await window.archiveRejectedReceiptImage(localItem.receipt_image, localItem);
          archivedPath = archRes?.archivedPath || null;
        }

        const { data, error } = await supabaseClient.rpc('act_review_statement_line', {
          p_session_token: token,
          p_line_id: itemId,
          p_decision: 'rejected',
          p_reason: reason,
          p_archived_image_path: archivedPath
        });
        if (error || !data || data.ok !== true) {
          throw new Error(error?.message || data?.error || 'Could not reject receipt.');
        }

        if (data.row) applyServerRowToLocalState(data.row);
        if (typeof persistStateToIndexedDb === 'function') await persistStateToIndexedDb();
        if (typeof broadcastReceiptsChange === 'function') broadcastReceiptsChange();
        renderAll();
        closeModal();
        showSimpleToast('Receipt Rejected — Photo archived (24m) & cardholder re-prompted', true);
      } catch (err) {
        console.warn('[Receipts] Reject error:', err);
        showSimpleToast(`Reject failed: ${err?.message || err}`, true);
        if (btn) { btn.disabled = false; btn.textContent = 'Confirm Reject & Archive Photo'; }
      }
    }
    window.rejectReceiptReview = rejectReceiptReview;

    function viewReceiptModal(itemId) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item) return;

      const isReadOnly = isReceiptItemReadOnly(item);
      const isCodingReadOnly = isReceiptCodingReadOnly(item);
      const bankFieldsLocked = isReadOnly || (currentRole !== 'admin' && Boolean(item.is_statement_row));
      const disabledAttr = isCodingReadOnly ? 'disabled' : '';
      const bankDisabledAttr = bankFieldsLocked ? 'disabled' : '';
      const readOnlyInputCls = isCodingReadOnly ? ' opacity-75 cursor-not-allowed' : '';
      const bankReadOnlyInputCls = bankFieldsLocked ? ' opacity-75 cursor-not-allowed' : '';

      const maps = buildReceiptsLookupMaps();
      hydrateLinkedStatementFields(item);
      const resolved = getResolvedDisplayFields(item);
      const displayVendor = resolved.vendor;
      const displayAmount = resolved.amount;
      const displayDate = resolved.date;
      const displayLast4 = resolved.last4;
      const isRefund = displayAmount !== null && displayAmount !== undefined && Number(displayAmount) < 0;

      const assignedSm = typeof normalizeStatementMonth === 'function'
        ? normalizeStatementMonth(item.statement_month)
        : (item.statement_month || null);
      const [smYear, smMonth] = assignedSm ? assignedSm.split('-') : [String(new Date().getFullYear()), ''];

      const card = displayLast4 ? maps.cardByLast4.get(displayLast4) : null;
      const emp = card ? maps.empById.get(card.assigned_employee_id) : null;

      const isCustomJob = window.isCustomEntryId(item.job_id);
      const isNotListed = isCustomJob || modalNotListedItems.has(item.id);
      const customJobText = isCustomJob ? window.getCustomEntryText(item.job_id) : '';
      const customCcText = window.isCustomEntryId(item.cost_code_id) ? window.getCustomEntryText(item.cost_code_id) : '';

      const currentAssignedJob = (!isCustomJob && item.job_id) ? resolveJobFast(item.job_id, maps.jobById) : null;
      const jobOptions = typeof window.buildReceiptJobOptionsHtml === 'function'
        ? window.buildReceiptJobOptionsHtml(item.job_id || '', {
            isNotListedSelected: isNotListed,
            emptyLabel: '-- Select Job Name (Required) --',
            extraJob: currentAssignedJob
          })
        : `<option value="">-- Select Job Name (Required) --</option>`;

      const jobCostCodes = (!isNotListed && item.job_id) ? getCostCodesForJob(item.job_id) : [];
      const ccOptions = (!isNotListed && item.job_id)
        ? (typeof window.buildGroupedCostCodeOptionsHtml === 'function'
            ? window.buildGroupedCostCodeOptionsHtml(jobCostCodes, item.cost_code_id || '', {
                emptyLabel: `-- Select Cost Code (${jobCostCodes.length} available) --`,
                includeHistoricalInactive: true
              })
            : `<option value="">-- Select Cost Code --</option>`)
        : `<option value="">-- Select a Job Name First --</option>`;

      const showEquipSubInput = !isNotListed && (
        Boolean(window.costCodeRequiresSubInput?.(item.cost_code_id)) ||
        Boolean(item.equipment_number)
      );
      const equipPlaceholder = window.getCostCodeSubInputPlaceholder?.(item.cost_code_id) || 'Equipment Number';

      const openStatements = state.statementLines
        .filter(s => s.id !== item.id && !s.receipt_image && s.is_statement_row)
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
          const sCard = s.last_four ? maps.cardByLast4.get(s.last_four) : null;
          const sEmp = sCard ? maps.empById.get(sCard.assigned_employee_id) : null;
          const amtStr = s.amount !== null ? formatSignedCurrency(s.amount) : 'No Amt';
          const rawV = s.vendor || 'Unknown';
          const shortV = rawV.length > 24 ? rawV.slice(0, 24) + '…' : rawV;
          const cardLabel = s.last_four ? `•••• ${escCoreHtml(s.last_four)}${sEmp ? ' ' + escCoreHtml(sEmp.full_name) : ''}` : 'No Card #';
          const smTag = s.statement_month ? `[${escCoreHtml(s.statement_month)}] ` : '';
          return `<option value="${escCoreHtml(s.id)}">${smTag}${escCoreHtml(s.post_date || 'No Date')} • ${escCoreHtml(shortV)} • ${escCoreHtml(amtStr)} (${cardLabel})</option>`;
        }).join('');

      const bannerCfg = getReceiptBannerConfig(item);
      const safeIdAttr = escCoreHtml(item.id);
      const safeIdJs = escCoreJsArg(item.id);
      const safeItemImgAttr = buildSafeReceiptImgAttr(item.receipt_image);
      const adminReviewHtml = buildAdminReviewPanelHtml(item, safeIdAttr, safeIdJs);

      const rejectionBannerHtml = (!item.receipt_image && item.rejection_reason) ? `
        <div class="p-3 rounded-xl bg-red-950/90 border border-red-500/75 text-red-100 text-xs space-y-1">
          <div class="font-extrabold text-red-300 uppercase tracking-wider text-[10px]">
            ⚠ Previous Receipt Rejected${item.rejected_by ? ` by ${escCoreHtml(item.rejected_by)}` : ''}
          </div>
          <div class="font-semibold leading-snug">"${escCoreHtml(item.rejection_reason)}"</div>
          <div class="text-[11px] text-red-200/85">Please upload a replacement receipt photo. You can update Job Name &amp; Cost Code below.</div>
        </div>
      ` : '';

      document.getElementById('modalTitle').textContent = (isReadOnly && isCodingReadOnly)
        ? 'Receipt Details (Read-Only)'
        : (!item.receipt_image && currentRole !== 'admin'
            ? 'Code Missing Statement Charge'
            : (isReadOnly && !isCodingReadOnly
                ? 'Receipt Details & Job Coding'
                : 'Receipt, Coding & Statement Assignment'));
      document.getElementById('modalBody').innerHTML = `
        <div class="space-y-3 min-w-0 overflow-x-hidden">
          ${safeItemImgAttr
            ? `<div class="space-y-2">
                 <div onclick="openReceiptZoomById('${safeIdJs}')" class="relative cursor-pointer rounded-xl overflow-auto border border-slate-700 bg-black max-h-[42vh] flex items-center justify-center p-1">
                   <img ${safeItemImgAttr} decoding="async" class="w-auto h-auto max-h-[40vh] object-contain mx-auto rounded-lg" />
                   <div class="sticky bottom-2 right-2 bg-slate-900/90 text-emerald-300 border border-emerald-500/40 px-3 py-1.5 rounded-xl font-bold text-xs shadow-lg pointer-events-none">
                     🔍 Tap Image for Full-Screen Zoom
                   </div>
                 </div>
                 ${isReadOnly
                   ? `<button onclick="openReceiptZoomById('${safeIdJs}')" class="w-full py-2 px-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold text-[11px] border border-slate-700">
                        Full-Screen Zoom
                      </button>`
                   : `<div class="grid grid-cols-3 gap-2">
                        <button onclick="openReceiptZoomById('${safeIdJs}')" class="py-2 px-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold text-[11px] border border-slate-700">
                          Full-Screen Zoom
                        </button>
                        <button onclick="rescanSingleExistingReceipt('${safeIdJs}')" class="py-2 px-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-[11px] shadow">
                          Rescan Blind OCR
                        </button>
                        <button onclick="splitExistingReceiptModal('${safeIdJs}')" class="py-2 px-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-[11px] shadow">
                          Split Multi-Receipt
                        </button>
                      </div>`
                 }
               </div>`
            : `<div class="p-4 bg-slate-950 border border-slate-800 rounded-xl text-center text-slate-400 text-xs">No receipt image attached to this statement transaction yet.</div>`
          }

          ${rejectionBannerHtml}
          ${adminReviewHtml}

          <div id="modalReconcileBanner_${safeIdAttr}" class="${bannerCfg.bannerClass}">
            <span id="modalReconcileText_${safeIdAttr}" class="font-bold">${escCoreHtml(bannerCfg.text)}</span>
            ${currentRole === 'admin'
              ? `<span class="text-[10px] font-mono uppercase px-2 py-0.5 rounded bg-black/30 shrink-0">${item.reconciled_with_statement ? 'Linked to Statement' : 'Unlinked'}</span>`
              : (isReadOnly && isCodingReadOnly
                  ? `<span class="text-[10px] font-mono uppercase px-2 py-0.5 rounded bg-black/30 shrink-0">Read-Only</span>`
                  : (isReadOnly && !isCodingReadOnly
                      ? `<span class="text-[10px] font-mono uppercase px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-200 border border-emerald-400/40 shrink-0">Coding Editable</span>`
                      : ''))
            }
          </div>

          <div class="bg-slate-950 rounded-xl p-3 border border-slate-800 space-y-2.5 text-xs">
            <div class="grid grid-cols-2 gap-2.5">
              <div>
                <label class="text-slate-400 block mb-1">Vendor${bankFieldsLocked && !isReadOnly ? ' <span class="text-[10px] text-slate-500">(Statement)</span>' : ''}</label>
                <input type="text" ${bankDisabledAttr} value="${escCoreHtml(displayVendor || '')}" placeholder="Enter Vendor" onchange="updateItemField('${safeIdJs}', 'vendor', this.value)" class="w-full bg-slate-900 border ${displayVendor ? 'border-slate-700 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-1.5 text-xs font-bold${bankReadOnlyInputCls}" />
              </div>
              <div>
                <div class="flex items-center justify-between mb-1">
                  <label class="text-slate-400">Total ($)</label>
                  <button type="button" ${bankDisabledAttr} onclick="toggleItemRefundSign('${safeIdJs}')" class="text-[10px] font-bold px-1.5 py-0.5 rounded ${isRefund ? 'bg-sky-500/25 text-sky-300 border border-sky-400/50' : 'bg-slate-800 text-slate-400 border border-slate-700'}${bankReadOnlyInputCls}">
                    ${isRefund ? 'Refund (−)' : 'Charge (+)'}
                  </button>
                </div>
                <input type="number" step="0.01" ${bankDisabledAttr} value="${displayAmount !== null && displayAmount !== undefined ? Number(displayAmount).toFixed(2) : ''}" placeholder="0.00" onchange="updateItemField('${safeIdJs}', 'amount', this.value)" class="w-full bg-slate-900 border ${displayAmount !== null && displayAmount !== undefined ? (isRefund ? 'border-sky-500 text-sky-300' : 'border-slate-700 text-emerald-400') : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-1.5 text-xs font-mono font-bold${bankReadOnlyInputCls}" />
              </div>
              <div>
                <label class="text-slate-400 block mb-1">Transaction Date</label>
                <input type="date" ${bankDisabledAttr} value="${escCoreHtml(displayDate || '')}" onchange="updateItemField('${safeIdJs}', 'post_date', this.value)" class="w-full bg-slate-900 border ${displayDate ? 'border-slate-700 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-1.5 text-xs font-mono${bankReadOnlyInputCls}" />
              </div>
              <div>
                <label class="text-slate-400 block mb-1">Card Last 4 ${emp ? `(${escCoreHtml(emp.full_name)})` : ''}</label>
                <input type="text" maxlength="4" ${bankDisabledAttr} value="${escCoreHtml(displayLast4 || '')}" placeholder="1234" onchange="updateItemField('${safeIdJs}', 'last_four', this.value)" class="w-full bg-slate-900 border ${displayLast4 ? 'border-slate-700 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-1.5 text-xs font-mono font-bold${bankReadOnlyInputCls}" />
              </div>
            </div>

            ${currentRole === 'admin' ? `
              <div class="pt-2 border-t border-slate-800/80 space-y-1">
                <div class="flex items-center justify-between gap-2">
                  <label class="text-slate-300 font-semibold">Assigned Statement Month</label>
                  <span class="text-[10px] font-mono ${assignedSm ? 'text-emerald-400' : 'text-slate-500'}">${assignedSm ? escCoreHtml(formatStatementMonthLabel(assignedSm)) : 'Unassigned'}</span>
                </div>
                <div class="grid grid-cols-2 gap-2">
                  <select id="modalStmtMonth_${safeIdAttr}" onchange="updateItemStatementMonth('${safeIdJs}')"
                    class="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white font-semibold">
                    ${buildModalStatementMonthOptions(smMonth)}
                  </select>
                  <select id="modalStmtYear_${safeIdAttr}" onchange="updateItemStatementMonth('${safeIdJs}')"
                    class="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono font-bold">
                    ${buildModalStatementYearOptions(smYear)}
                  </select>
                </div>
              </div>
            ` : ''}

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-slate-800/80">
              <div>
                <label class="text-slate-300 font-semibold block mb-1">Job Name <span class="text-red-400">*</span></label>
                <select ${disabledAttr} onchange="updateItemCoding('${safeIdJs}', 'job_id', this.value)" class="w-full bg-slate-900 border ${item.job_id || isNotListed ? 'border-slate-700 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2 py-2 text-xs${readOnlyInputCls}">
                  ${jobOptions}
                </select>
                ${isNotListed ? `
                  <input type="text" ${disabledAttr} id="modalCustomJobInput_${safeIdAttr}" value="${escCoreHtml(customJobText)}" placeholder="Enter Job Name..."
                    oninput="updateModalCustomCoding('${safeIdJs}', 'job_id', this, false)"
                    onchange="updateModalCustomCoding('${safeIdJs}', 'job_id', this, true)"
                    class="mt-1.5 w-full bg-slate-900 border ${customJobText ? 'border-emerald-500/60 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-2 text-xs font-semibold focus:outline-none focus:border-emerald-400${readOnlyInputCls}" />
                ` : ''}
              </div>
              <div>
                <label class="text-slate-300 font-semibold block mb-1">Cost Code <span class="text-red-400">*</span></label>
                ${isNotListed ? `
                  <input type="text" ${disabledAttr} id="modalCustomCcInput_${safeIdAttr}" value="${escCoreHtml(customCcText)}" placeholder="Enter Cost Code..."
                    oninput="updateModalCustomCoding('${safeIdJs}', 'cost_code_id', this, false)"
                    onchange="updateModalCustomCoding('${safeIdJs}', 'cost_code_id', this, true)"
                    class="w-full bg-slate-900 border ${customCcText ? 'border-emerald-500/60 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-2 text-xs font-semibold focus:outline-none focus:border-emerald-400${readOnlyInputCls}" />
                ` : `
                  <select ${disabledAttr} onchange="updateItemCoding('${safeIdJs}', 'cost_code_id', this.value)" class="w-full bg-slate-900 border ${item.cost_code_id ? 'border-slate-700 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2 py-2 text-xs${readOnlyInputCls}">
                    ${ccOptions}
                  </select>
                `}
                ${showEquipSubInput ? `
                  <input type="text" ${disabledAttr} id="modalEquipNumInput_${safeIdAttr}" value="${escCoreHtml(item.equipment_number || '')}" placeholder="${escCoreHtml(equipPlaceholder)}"
                    oninput="updateItemEquipmentNumber('${safeIdJs}', this, false)"
                    onchange="updateItemEquipmentNumber('${safeIdJs}', this, true)"
                    class="mt-1.5 w-full bg-slate-900 border border-sky-500/50 rounded-lg px-2.5 py-2 text-xs text-white placeholder-slate-400 font-semibold focus:outline-none focus:border-sky-400${readOnlyInputCls}" />
                ` : ''}
              </div>
            </div>
          </div>

          ${item.receipt_image && currentRole === 'admin' ? `
            <div class="bg-slate-950 rounded-xl p-3 border border-slate-800 space-y-2.5 text-xs min-w-0 overflow-hidden">
              <div class="flex items-center justify-between gap-2">
                <label class="font-bold text-indigo-300">Statement Line Assignment</label>
                ${item.reconciled_with_statement ? `<button onclick="unlinkReceiptFromStatement('${safeIdJs}')" class="text-[11px] text-amber-400 hover:underline font-semibold shrink-0">Unlink from Statement</button>` : ''}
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
                <select id="manualStmtSelect_${safeIdAttr}" class="w-full max-w-full min-w-0 truncate bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2.5 text-xs text-white">
                  ${manualAssignOptions}
                </select>
                <button type="button" onclick="manuallyLinkReceiptToStatement('${safeIdJs}')" class="w-full py-2.5 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs shadow transition">
                  ${item.reconciled_with_statement ? 'Reassign to Selected Statement Line' : 'Link Receipt & Auto-Fill from Statement'}
                </button>
              </div>
            </div>
          ` : ''}

          ${!isReadOnly ? `
            <div class="pt-2 border-t border-slate-800 space-y-2">
              <div id="deleteConfirmBox_${safeIdAttr}" class="hidden p-3 rounded-xl bg-red-950 border border-red-500 space-y-2">
                <p id="deleteConfirmText_${safeIdAttr}" class="text-xs font-bold text-red-200">Are you sure you want to delete this item?</p>
                <div class="flex gap-2">
                  <button id="deleteConfirmYesBtn_${safeIdAttr}" class="flex-1 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-white font-bold text-xs">Yes, Confirm Delete</button>
                  <button onclick="cancelDeleteConfirmation('${safeIdJs}')" class="flex-1 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-xs">Cancel</button>
                </div>
              </div>

              <div class="flex flex-wrap gap-2">
                ${item.receipt_image ? `
                  <button onclick="promptDeleteConfirmation('${safeIdJs}', 'photo')" class="flex-1 py-2.5 px-3 rounded-xl bg-red-950/70 hover:bg-red-900/80 text-red-200 border border-red-500/40 font-bold text-xs transition">
                    Delete Receipt Photo
                  </button>
                ` : ''}
                ${currentRole === 'admin' ? `
                  <button onclick="promptDeleteConfirmation('${safeIdJs}', 'entire')" class="flex-1 py-2.5 px-3 rounded-xl bg-red-900/40 hover:bg-red-900/70 text-red-300 border border-red-500/30 font-bold text-xs transition">
                    Delete Entire Record
                  </button>
                ` : ''}
              </div>
            </div>
          ` : ''}
        </div>
      `;
      document.getElementById('appModal').classList.remove('hidden');
    }

    function updateItemStatementMonth(itemId) {
      if (currentRole !== 'admin') return;
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item) return;
      const mVal = document.getElementById(`modalStmtMonth_${itemId}`)?.value || '';
      const yVal = document.getElementById(`modalStmtYear_${itemId}`)?.value || '';
      const nextSm = (mVal && yVal) ? normalizeStatementMonth(`${yVal}-${mVal}`) : null;
      item.statement_month = nextSm;
      if (nextSm) reconcileFolderOpenState.set(nextSm, true);
      refreshItemStatus(item);
      viewReceiptModal(itemId);
      renderAll();
      saveAndBroadcastStatementLine(item);
    }

    function markItemManualOcrEdit(item, fieldKey) {
      if (!item || !item.receipt_image) return;
      if (!Array.isArray(item.manual_entry_fields)) item.manual_entry_fields = [];
      if (fieldKey && !item.manual_entry_fields.includes(fieldKey)) {
        item.manual_entry_fields.push(fieldKey);
      }
      if (currentRole === 'admin') {
        // Admin-authored manual entries auto-approve unless the item is already pending crew review
        if (item.admin_review_status !== 'pending') {
          item.admin_review_status = 'approved';
        }
      } else {
        item.admin_review_status = 'pending';
      }
    }

    function toggleItemRefundSign(itemId) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item || isReceiptItemReadOnly(item) || (currentRole !== 'admin' && item.is_statement_row)) return;
      const resolved = getResolvedDisplayFields(item);
      if (resolved.amount === null || resolved.amount === undefined) return;
      const flipped = -Number(resolved.amount);
      item.amount = flipped;
      if (item.receipt_image) item.ocr_amount = flipped;
      markItemManualOcrEdit(item, 'amount');
      refreshItemStatus(item);
      viewReceiptModal(itemId);
      renderAll();
      saveAndBroadcastStatementLine(item);
    }

    function updateItemField(itemId, fieldKey, rawValue) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item || isReceiptItemReadOnly(item) || (currentRole !== 'admin' && item.is_statement_row)) return;
      const val = String(rawValue || '').trim();

      if (fieldKey === 'amount') {
        const num = parseFloat(val);
        if (!isNaN(num) && Math.abs(num) > 9999999.99) {
          showSimpleToast('Amount exceeds maximum ($9,999,999.99) — please enter the receipt total.', true);
          viewReceiptModal(itemId);
          return;
        }
        const parsed = (!isNaN(num) && num !== 0) ? Math.round(num * 100) / 100 : null;
        item.amount = parsed;
        if (item.receipt_image) item.ocr_amount = parsed;
      } else if (fieldKey === 'last_four') {
        const d = val.replace(/\D/g, '').slice(-4);
        const clean4 = d.length === 4 ? d : null;
        item.last_four = clean4;
        if (item.receipt_image) item.ocr_last_four = clean4;
        const callerEmpId = activeCrewEmployeeId || window.currentLoggedInEmployee?.id || null;
        const card = clean4
          ? (typeof window.findPreferredCardByLast4 === 'function'
              ? window.findPreferredCardByLast4(clean4, callerEmpId)
              : state.cards.find(c => c.last_four === clean4))
          : null;
        const isOtherEmpCard = Boolean(
          currentRole !== 'admin' &&
          callerEmpId &&
          card &&
          card.assigned_employee_id &&
          String(card.assigned_employee_id) !== String(callerEmpId)
        );
        item.card_id = (card && !isOtherEmpCard) ? card.id : null;
        if (isOtherEmpCard) {
          markItemManualOcrEdit(item, 'card_mismatch');
        }
      } else if (fieldKey === 'post_date') {
        const norm = normalizeOcrDate(val) || val || null;
        item.post_date = norm;
        if (item.receipt_image) item.ocr_post_date = norm;
      } else if (fieldKey === 'vendor') {
        const v = val ? val.toUpperCase() : null;
        item.vendor = v;
        if (item.receipt_image) item.ocr_vendor = v;
      }

      markItemManualOcrEdit(item, fieldKey);
      refreshItemStatus(item);
      viewReceiptModal(itemId);
      renderAll();
      saveAndBroadcastStatementLine(item);
    }

    function updateItemCoding(itemId, key, val) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item || isReceiptCodingReadOnly(item)) return;

      if (key === 'job_id' && val === window.NOT_LISTED_JOB_ID) {
        modalNotListedItems.add(itemId);
        if (!window.isCustomEntryId(item.job_id)) {
          item.job_id = null;
          item.cost_code_id = null;
        }
        item.equipment_number = null;
        refreshItemStatus(item);
        viewReceiptModal(itemId);
        document.getElementById(`modalCustomJobInput_${itemId}`)?.focus();
        renderAll();
        saveAndBroadcastStatementLine(item);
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

      const needsSub = Boolean(window.costCodeRequiresSubInput?.(item.cost_code_id));
      if (!needsSub) {
        item.equipment_number = null;
      }

      refreshItemStatus(item);
      viewReceiptModal(itemId);
      if (key === 'cost_code_id' && needsSub) {
        document.getElementById(`modalEquipNumInput_${itemId}`)?.focus();
      }
      renderAll();
      saveAndBroadcastStatementLine(item);
    }

    function updateItemEquipmentNumber(itemId, inputEl, isCommit = true) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item || isReceiptCodingReadOnly(item)) return;
      const clean = String(inputEl?.value || '').trim();
      item.equipment_number = clean || null;

      if (isCommit) {
        renderAll();
        saveAndBroadcastStatementLine(item);
      } else {
        lastLocalReceiptWriteAt = Date.now();
        scheduleSingleLineSave(item, false);
      }
    }

    function updateModalCustomCoding(itemId, key, inputEl, isCommit = true) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item || isReceiptCodingReadOnly(item)) return;
      modalNotListedItems.add(itemId);
      const clean = String(inputEl?.value || '').trim();
      item[key] = window.makeCustomEntryId(clean);

      if (inputEl) {
        inputEl.className = `${key === 'job_id' ? 'mt-1.5 ' : ''}w-full bg-slate-900 border ${clean ? 'border-emerald-500/60 text-white' : 'border-red-500 text-red-200'} rounded-lg px-2.5 py-2 text-xs font-semibold focus:outline-none focus:border-emerald-400`;
      }

      refreshItemStatus(item);
      const bannerCfg = getReceiptBannerConfig(item);
      const banner = document.getElementById(`modalReconcileBanner_${item.id}`);
      const bannerText = document.getElementById(`modalReconcileText_${item.id}`);
      if (banner) banner.className = bannerCfg.bannerClass;
      if (bannerText) bannerText.textContent = bannerCfg.text;

      if (isCommit) {
        renderAll();
        saveAndBroadcastStatementLine(item);
      } else {
        lastLocalReceiptWriteAt = Date.now();
        scheduleSingleLineSave(item, false);
      }
    }

    async function manuallyLinkReceiptToStatement(sourceId) {
      if (currentRole !== 'admin') {
        showSimpleToast('Only Administrators can manually assign statement lines.', true);
        return;
      }
      if (!isOnline || !supabaseClient) {
        showSimpleToast('Internet connection required to manually link receipts to statement lines.', true);
        return;
      }

      const sourceItem = state.statementLines.find(x => x.id === sourceId);
      const selectEl = document.getElementById(`manualStmtSelect_${sourceId}`);
      if (!sourceItem || !selectEl || !selectEl.value) {
        showSimpleToast('Select a Statement Line First', true);
        return;
      }
      const targetStmtId = selectEl.value;
      const targetStmt = state.statementLines.find(x => x.id === targetStmtId);
      if (!targetStmt) return;

      const snapshotLines = state.statementLines.map(x => ({
        ...x,
        manual_entry_fields: Array.isArray(x.manual_entry_fields) ? [...x.manual_entry_fields] : [],
        rejected_receipt_history: Array.isArray(x.rejected_receipt_history) ? [...x.rejected_receipt_history] : []
      }));
      const wasStatementLine = Boolean(sourceItem.is_statement_row || sourceItem.reconciled_with_statement);

      applyReceiptOntoStatementLine(targetStmt, {
        receipt_image: sourceItem.receipt_image,
        vendor: sourceItem.ocr_vendor || sourceItem.vendor,
        amount: (sourceItem.ocr_amount !== null && sourceItem.ocr_amount !== undefined) ? sourceItem.ocr_amount : sourceItem.amount,
        post_date: sourceItem.ocr_post_date || sourceItem.post_date,
        last_four: sourceItem.ocr_last_four || sourceItem.last_four,
        job_id: sourceItem.job_id,
        cost_code_id: sourceItem.cost_code_id,
        equipment_number: sourceItem.equipment_number || null,
        admin_review_status: sourceItem.admin_review_status || 'none',
        manual_entry_fields: Array.isArray(sourceItem.manual_entry_fields) ? [...sourceItem.manual_entry_fields] : [],
        ocr_raw_snapshot: sourceItem.ocr_raw_snapshot || null,
        admin_reviewed_by: sourceItem.admin_reviewed_by || null,
        admin_reviewed_at: sourceItem.admin_reviewed_at || null,
        admin_review_note: sourceItem.admin_review_note || null,
        uploaded_by_employee_id: sourceItem.uploaded_by_employee_id || sourceItem.employee_id || null
      });

      const touched = [targetStmt];
      const deletedIds = [];

      if (wasStatementLine) {
        detachReceiptFromStatementRow(sourceItem);
        touched.push(sourceItem);
      } else {
        state.statementLines = state.statementLines.filter(x => x.id !== sourceId);
        deletedIds.push(sourceId);
      }

      renderAll();
      viewReceiptModal(targetStmt.id);
      const syncRes = await persistBatchStatementLines(touched, deletedIds);
      if (syncRes && syncRes.ok) {
        showSimpleToast('Receipt Linked & Auto-Filled from Statement', false);
      } else {
        state.statementLines = snapshotLines;
        await persistStateToIndexedDb();
        renderAll();
        viewReceiptModal(sourceId);
        showSimpleToast('Cloud sync failed — link reverted safely. Retry when signal stabilizes.', true);
      }
    }

    async function unlinkReceiptFromStatement(itemId) {
      if (currentRole !== 'admin') {
        showSimpleToast('Only Administrators can unlink statement lines.', true);
        return;
      }
      if (!isOnline || !supabaseClient) {
        showSimpleToast('Internet connection required to unlink receipts from statement lines.', true);
        return;
      }

      const item = state.statementLines.find(x => x.id === itemId);
      if (!item || !item.receipt_image) return;

      const snapshotLines = state.statementLines.map(x => ({
        ...x,
        manual_entry_fields: Array.isArray(x.manual_entry_fields) ? [...x.manual_entry_fields] : [],
        rejected_receipt_history: Array.isArray(x.rejected_receipt_history) ? [...x.rejected_receipt_history] : []
      }));

      const detachedId = 'rcpt-unlinked-' + Date.now();
      const detachedReceipt = {
        id: detachedId,
        post_date: item.ocr_post_date || item.post_date,
        statement_month: null,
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
        equipment_number: item.equipment_number || null,
        receipt_image: item.receipt_image,
        admin_review_status: item.admin_review_status || 'none',
        manual_entry_fields: Array.isArray(item.manual_entry_fields) ? [...item.manual_entry_fields] : [],
        ocr_raw_snapshot: item.ocr_raw_snapshot || null,
        admin_reviewed_by: item.admin_reviewed_by || null,
        admin_reviewed_at: item.admin_reviewed_at || null,
        admin_review_note: item.admin_review_note || null,
        uploaded_by_employee_id: item.uploaded_by_employee_id || item.employee_id || null,
        employee_id: item.uploaded_by_employee_id || item.employee_id || null
      };
      refreshItemStatus(detachedReceipt);
      detachReceiptFromStatementRow(item);

      state.statementLines.unshift(detachedReceipt);
      renderAll();
      viewReceiptModal(detachedId);
      const syncRes = await persistBatchStatementLines([item, detachedReceipt], []);
      if (syncRes && syncRes.ok) {
        showSimpleToast('Receipt Unlinked from Statement', true);
      } else {
        state.statementLines = snapshotLines;
        await persistStateToIndexedDb();
        renderAll();
        viewReceiptModal(itemId);
        showSimpleToast('Cloud sync failed — unlink reverted safely. Retry when signal stabilizes.', true);
      }
    }

    function promptDeleteConfirmation(itemId, mode) {
      const item = state.statementLines.find(x => x.id === itemId);
      if (!item || isReceiptItemReadOnly(item)) {
        showSimpleToast('This receipt is read-only and cannot be deleted.', true);
        return;
      }
      if (mode === 'entire' && currentRole !== 'admin') {
        showSimpleToast('Only Administrators can delete entire records.', true);
        return;
      }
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
      if (isReceiptItemReadOnly(item) || (mode === 'entire' && currentRole !== 'admin')) {
        showSimpleToast('This receipt is read-only and cannot be deleted.', true);
        return;
      }
      if (!isOnline || !supabaseClient) {
        showSimpleToast('Internet connection required to delete receipt records or photos.', true);
        return;
      }

      const snapshotLines = state.statementLines.map(x => ({
        ...x,
        manual_entry_fields: Array.isArray(x.manual_entry_fields) ? [...x.manual_entry_fields] : [],
        rejected_receipt_history: Array.isArray(x.rejected_receipt_history) ? [...x.rejected_receipt_history] : []
      }));
      const oldImgUrl = item.receipt_image;
      const touched = [];
      const deletedIds = [];

      if (mode === 'photo' && (item.is_statement_row || item.reconciled_with_statement)) {
        detachReceiptFromStatementRow(item);
        touched.push(item);
      } else {
        state.statementLines = state.statementLines.filter(x => x.id !== itemId);
        deletedIds.push(itemId);
      }

      closeModal();
      renderAll();
      const syncRes = await persistBatchStatementLines(touched, deletedIds);
      if (syncRes && syncRes.ok) {
        if (oldImgUrl) await deleteReceiptStorageFile(oldImgUrl);
        showSimpleToast(mode === 'photo' ? 'Receipt Photo Deleted' : 'Record Deleted', true);
      } else {
        state.statementLines = snapshotLines;
        await persistStateToIndexedDb();
        renderAll();
        showSimpleToast('Cloud delete failed — record & photo restored safely. Retry when signal stabilizes.', true);
      }
    }

    // =========================================================================
    // 4. CREW "MY CARD" & COMPACT 5-BUCKET ADMIN RECONCILER RENDERERS
    // =========================================================================
    const ADMIN_KPI_CARD_STYLES = {
      matched: {
        label: 'Matched / Complete',
        idle: 'act-kpi-matched text-left bg-slate-800 hover:bg-slate-700/80 border border-emerald-500/40 rounded-xl px-3 py-2.5 min-w-0 overflow-hidden transition',
        active: 'act-kpi-matched text-left bg-slate-700/80 border-2 border-emerald-500 rounded-xl px-3 py-2.5 min-w-0 overflow-hidden shadow-lg transition'
      },
      unlinked_ready: {
        label: 'Filled / Unlinked',
        idle: 'text-left bg-slate-800 hover:bg-slate-700/80 border border-amber-500/50 rounded-xl px-3 py-2.5 min-w-0 overflow-hidden flex flex-col justify-between gap-1.5 transition',
        active: 'text-left bg-slate-700/80 border-2 border-amber-500 rounded-xl px-3 py-2.5 min-w-0 overflow-hidden flex flex-col justify-between gap-1.5 shadow-lg transition'
      },
      linked_missing: {
        label: 'Linked / Missing Info',
        idle: 'text-left bg-slate-800 hover:bg-slate-700/80 border border-sky-500/40 rounded-xl px-3 py-2.5 min-w-0 overflow-hidden flex flex-col justify-between gap-1.5 transition',
        active: 'text-left bg-slate-700/80 border-2 border-sky-500 rounded-xl px-3 py-2.5 min-w-0 overflow-hidden flex flex-col justify-between gap-1.5 shadow-lg transition'
      },
      missing: {
        label: 'Unmatched Statements',
        idle: 'text-left bg-slate-800 hover:bg-slate-700/80 border border-red-500/40 rounded-xl px-3 py-2.5 min-w-0 overflow-hidden flex flex-col justify-between gap-1.5 transition',
        active: 'text-left bg-slate-700/80 border-2 border-red-500 rounded-xl px-3 py-2.5 min-w-0 overflow-hidden flex flex-col justify-between gap-1.5 shadow-lg transition'
      },
      unmatched_image: {
        label: 'Unmatched Images',
        idle: 'text-left bg-slate-800 hover:bg-slate-700/80 border border-indigo-500/40 rounded-xl px-3 py-2.5 min-w-0 overflow-hidden flex flex-col justify-between gap-1.5 transition',
        active: 'text-left bg-slate-700/80 border-2 border-indigo-500 rounded-xl px-3 py-2.5 min-w-0 overflow-hidden flex flex-col justify-between gap-1.5 shadow-lg transition'
      },
      needs_review: {
        label: 'Needs Admin Review',
        idle: '',
        active: ''
      }
    };

    window.jumpToReceiptsNeedsReview = function jumpToReceiptsNeedsReview(monthKey = null) {
      if (typeof openAdminPage === 'function') openAdminPage('reconcile');
      if (monthKey) reconcileFolderOpenState.set(monthKey, true);
      adminFilter = 'needs_review';
      updateAdminKpiFilterUi();
      renderAdminView();
    };

    function updateAdminKpiFilterUi() {
      Object.entries(ADMIN_KPI_CARD_STYLES).forEach(([key, cfg]) => {
        const card = document.getElementById(`kpiCard_${key}`);
        if (!card) return;
        const isActive = adminFilter === key;
        card.className = isActive ? cfg.active : cfg.idle;
        card.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      });

      const revBanner = document.getElementById('btnAdminNeedsReviewFilter');
      if (revBanner) {
        const isRevActive = adminFilter === 'needs_review';
        revBanner.setAttribute('aria-pressed', isRevActive ? 'true' : 'false');
        revBanner.classList.toggle('ring-2', isRevActive);
        revBanner.classList.toggle('ring-amber-300', isRevActive);
      }

      const chip = document.getElementById('adminActiveFilterChip');
      const activeCatLabel = (adminFilter !== 'all' && ADMIN_KPI_CARD_STYLES[adminFilter])
        ? ADMIN_KPI_CARD_STYLES[adminFilter].label
        : 'All Items';
      if (chip) {
        if (adminFilter === 'all' || !ADMIN_KPI_CARD_STYLES[adminFilter]) {
          chip.classList.add('hidden');
        } else {
          chip.textContent = `${activeCatLabel}  •  ✕ Show All`;
          chip.classList.remove('hidden');
        }
      }

      const searchInput = document.getElementById('reconcileSearchInput');
      if (searchInput) {
        searchInput.placeholder = `Search within ${activeCatLabel} (vendor, amount, date, card, job, OCR)...`;
        if (document.activeElement !== searchInput && searchInput.value !== adminSearchQuery) {
          searchInput.value = adminSearchQuery;
        }
      }
      const clearBtn = document.getElementById('reconcileSearchClearBtn');
      if (clearBtn) {
        clearBtn.classList.toggle('hidden', !adminSearchQuery.trim());
      }
    }

    function buildReconcileSearchHaystack(line, maps) {
      const fields = getResolvedDisplayFields(line);
      const card = fields.last4 ? maps.cardByLast4.get(fields.last4) : null;
      const emp = card ? maps.empById.get(card.assigned_employee_id) : null;
      const job = resolveJobFast(line.job_id, maps.jobById);
      const cc = resolveCostCodeFast(line.cost_code_id, maps.ccById);

      const parts = [];
      const add = (v) => {
        if (v !== null && v !== undefined && v !== '') parts.push(String(v));
      };

      // Vendors, descriptions, memos (statement + OCR)
      add(fields.vendor);
      add(line.vendor);
      add(line.ocr_vendor);
      add(line.statement_vendor);
      add(line.merchant);
      add(line.description);
      add(line.memo);

      // Amounts in raw, fixed-decimal, absolute, and currency formats
      const amtCandidates = [fields.amount, line.amount, line.ocr_amount, line.statement_amount];
      amtCandidates.forEach((a) => {
        if (a !== null && a !== undefined && a !== '' && Number.isFinite(Number(a))) {
          const n = Number(a);
          const absFixed = Math.abs(n).toFixed(2);
          add(n);
          add(n.toFixed(2));
          add(absFixed);
          add(`$${absFixed}`);
          if (n < 0) {
            add(`-$${absFixed}`);
            add('refund credit');
          }
        }
      });

      // Dates in ISO and US MM/DD/YYYY + M/D/YYYY + month name formats
      const dateCandidates = [fields.date, line.post_date, line.ocr_post_date, line.date, line.ocr_date, line.statement_date, line.statement_month];
      const monthNames = ['january','february','march','april','may','june','july','august','september','october','november','december'];
      dateCandidates.forEach((d) => {
        if (!d) return;
        const s = String(d).trim();
        add(s);
        const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (m) {
          const yr = m[1], mo = m[2], dy = m[3];
          const moNum = parseInt(mo, 10);
          const dyNum = parseInt(dy, 10);
          add(`${mo}/${dy}/${yr}`);
          add(`${moNum}/${dyNum}/${yr}`);
          add(`${mo}/${dy}`);
          add(`${moNum}/${dyNum}`);
          if (moNum >= 1 && moNum <= 12) {
            add(monthNames[moNum - 1]);
            add(monthNames[moNum - 1].slice(0, 3));
          }
        }
      });

      // Card, cardholder, employee
      add(fields.last4);
      add(line.last_four);
      add(line.ocr_last_four);
      add(line.card_last4);
      add(line.ocr_card_last4);
      add(line.cardholder_name);
      add(card?.label);
      add(card?.last_four);
      add(card?.cardholder_name);
      add(emp?.full_name);

      // Job, cost code, equipment
      add(job?.name);
      add(job?.sage_job_number);
      add(job?.code);
      add(line.job_id);
      add(line.custom_job_name);
      add(cc?.sage_cost_code);
      add(cc?.code);
      add(cc?.name);
      add(line.cost_code_id);
      add(line.equipment_number);

      // Notes, category, OCR raw text, filename, status & Admin review metadata
      add(line.notes);
      add(line.crew_notes);
      add(line.admin_notes);
      add(line.category);
      add(line.status);
      add(line.ocr_raw_text);
      add(line.raw_text);
      add(line.ocr_text);
      add(line.receipt_filename);
      add(line.admin_review_status);
      add(line.rejection_reason);
      add(line.admin_review_note);
      if (line.admin_review_status === 'pending') {
        add('needs review');
        add('manual');
      }
      if (Array.isArray(line.manual_entry_fields)) {
        line.manual_entry_fields.forEach(code => {
          add(code);
          if (typeof window.formatReviewReasonLabel === 'function') {
            add(window.formatReviewReasonLabel(code));
          }
        });
      }

      return parts.join(' ').toLowerCase();
    }

    function matchesReconcileSearch(line, maps, tokens) {
      if (!tokens.length) return true;
      const haystack = buildReconcileSearchHaystack(line, maps);
      return tokens.every((tok) => haystack.includes(tok));
    }

    window.setAdminReconcileSearch = function setAdminReconcileSearch(val) {
      adminSearchQuery = String(val || '');
      const clearBtn = document.getElementById('reconcileSearchClearBtn');
      if (clearBtn) clearBtn.classList.toggle('hidden', !adminSearchQuery.trim());
      if (adminSearchDebounceTimer) clearTimeout(adminSearchDebounceTimer);
      adminSearchDebounceTimer = setTimeout(() => {
        adminSearchDebounceTimer = null;
        if (typeof window.renderReceiptsAdminView === 'function') {
          window.renderReceiptsAdminView();
        }
      }, 180);
    };

    window.clearAdminReconcileSearch = function clearAdminReconcileSearch() {
      adminSearchQuery = '';
      if (adminSearchDebounceTimer) {
        clearTimeout(adminSearchDebounceTimer);
        adminSearchDebounceTimer = null;
      }
      const input = document.getElementById('reconcileSearchInput');
      if (input) {
        input.value = '';
        input.focus();
      }
      const clearBtn = document.getElementById('reconcileSearchClearBtn');
      if (clearBtn) clearBtn.classList.add('hidden');
      if (typeof window.renderReceiptsAdminView === 'function') {
        window.renderReceiptsAdminView();
      }
    };

    function setAdminFilter(f) {
      adminFilter = (f !== 'all' && adminFilter === f) ? 'all' : (f || 'all');
      updateAdminKpiFilterUi();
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

      if (crewCcEl && !document.getElementById('crewEquipmentNumberWrap')) {
        const anchor = document.getElementById('crewCustomCcWrap') || crewCcEl;
        const equipWrap = document.createElement('div');
        equipWrap.id = 'crewEquipmentNumberWrap';
        equipWrap.className = 'hidden mt-2';
        equipWrap.innerHTML = `
          <input type="text" id="crewEquipmentNumberInput" placeholder="Equipment Number"
            class="w-full bg-slate-950 border border-sky-500/50 rounded-xl px-3 py-2.5 text-xs text-white placeholder-slate-400 font-semibold focus:outline-none focus:border-sky-400" />
        `;
        anchor.insertAdjacentElement('afterend', equipWrap);
      }
    }

    function updateCrewEquipmentNumberField(shouldFocus = false) {
      ensureCrewCustomJobInputs();
      const crewJobEl = document.getElementById('crewJobSelect');
      const crewCcEl = document.getElementById('crewCostCodeSelect');
      const equipWrap = document.getElementById('crewEquipmentNumberWrap');
      const equipInp = document.getElementById('crewEquipmentNumberInput');
      if (!equipWrap || !equipInp) return;

      const selectedJobId = crewJobEl ? crewJobEl.value : '';
      const selectedCcId = crewCcEl ? crewCcEl.value : '';
      const isNotListed = selectedJobId === window.NOT_LISTED_JOB_ID;
      const showSub = !isNotListed && Boolean(window.costCodeRequiresSubInput?.(selectedCcId));

      equipWrap.classList.toggle('hidden', !showSub);
      if (showSub) {
        equipInp.placeholder = window.getCostCodeSubInputPlaceholder?.(selectedCcId) || 'Equipment Number';
        if (shouldFocus) equipInp.focus();
      } else {
        equipInp.value = '';
      }
    }

    function getActiveClockedInCoding(empId) {
      if (!empId) return null;
      const ac = window.ACTTimeEngine?.state?.activeClocks?.[empId];
      if (!ac || !ac.jobId) return null;
      return { jobId: ac.jobId, costCodeId: ac.costCodeId || '' };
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

      if (isNotListed) {
        updateCrewEquipmentNumberField(false);
        return;
      }

      const prevCcId = preferredCcId || crewCcEl.value;
      if (!selectedJobId) {
        crewCcEl.innerHTML = `<option value="">-- Select a Job Name First --</option>`;
        updateCrewEquipmentNumberField(false);
        return;
      }

      const jobCodes = getCostCodesForJob(selectedJobId);
      const keepPrev = jobCodes.some(c => String(c.id) === String(prevCcId)) ? prevCcId : '';
      crewCcEl.innerHTML = jobCodes.length
        ? (typeof window.buildGroupedCostCodeOptionsHtml === 'function'
            ? window.buildGroupedCostCodeOptionsHtml(jobCodes, keepPrev, {
                emptyLabel: `-- Select Cost Code (${jobCodes.length} available) --`,
                includeHistoricalInactive: false
              })
            : `<option value="">-- Select Cost Code --</option>`)
        : `<option value="">-- No Cost Codes Available --</option>`;

      updateCrewEquipmentNumberField(false);
    }

    function renderCrewView() {
      const maps = buildReceiptsLookupMaps();
      const emp = activeCrewEmployeeId ? (maps.empById.get(activeCrewEmployeeId) || null) : null;
      const empCards = emp ? getEmployeeAssignedCards(emp.id) : [];
      const empCardIds = new Set(empCards.map(c => String(c.id)));
      const empCardLast4s = new Set(empCards.map(c => String(c.last_four || '').trim()).filter(Boolean));
      const hasAssignedCards = empCards.length > 0;

      if (emp?.id !== lastCrewViewEmpId) {
        lastCrewViewEmpId = emp?.id || null;
        crewJobUserTouched = false;
        crewAutoSelectedJobName = '';
        targetedStatementId = null;
        if (emp?.id && typeof window.restorePendingReceiptCaptureDraftIfAny === 'function') {
          window.restorePendingReceiptCaptureDraftIfAny().catch(() => {});
        }
      }

      const nameEl = document.getElementById('crewHeaderName');
      const cardEl = document.getElementById('crewHeaderCard');
      if (nameEl) nameEl.textContent = emp ? emp.full_name : 'No Employee Selected';
      if (cardEl) {
        cardEl.textContent = hasAssignedCards
          ? empCards.map(c => `•••• ${c.last_four}`).join(' • ')
          : 'No Card';
      }

      const myMissing = [];
      const myUploaded = [];
      for (const s of state.statementLines) {
        const sLast4 = String(s.last_four || '').trim();
        const sOcrLast4 = String(s.ocr_last_four || '').trim();
        const matchesAnyCard = Boolean(
          hasAssignedCards && (
            (s.card_id && empCardIds.has(String(s.card_id))) ||
            (sLast4 && empCardLast4s.has(sLast4)) ||
            (sOcrLast4 && empCardLast4s.has(sOcrLast4))
          )
        );
        const matchesUploader = Boolean(
          emp && (
            (s.uploaded_by_employee_id && String(s.uploaded_by_employee_id) === String(emp.id)) ||
            (s.employee_id && String(s.employee_id) === String(emp.id))
          )
        );
        if (!s.receipt_image) {
          if (
            matchesAnyCard &&
            s.is_statement_row &&
            s.reconciled_with_statement !== true &&
            s.discrepancy_dismissed !== true
          ) {
            myMissing.push(s);
          } else if (
            !s.is_statement_row &&
            s.admin_review_status === 'rejected' &&
            (matchesAnyCard || matchesUploader)
          ) {
            myMissing.push(s);
          }
        } else if (hasAssignedCards) {
          if (matchesAnyCard || matchesUploader) myUploaded.push(s);
        } else if (matchesUploader) {
          myUploaded.push(s);
        }
      }

      myMissing.sort((a, b) => {
        const aRej = Boolean(a.rejection_reason || a.admin_review_status === 'rejected') ? 1 : 0;
        const bRej = Boolean(b.rejection_reason || b.admin_review_status === 'rejected') ? 1 : 0;
        if (aRej !== bRej) return bRej - aRej;
        return String(b.post_date || '').localeCompare(String(a.post_date || ''));
      });

      const isAdminView = currentRole === 'admin';
      const alertEl = document.getElementById('crewMissingAlert');
      const textEl = document.getElementById('crewMissingText');
      if (alertEl) alertEl.classList.toggle('hidden', myMissing.length === 0);
      if (textEl) {
        textEl.className = 'text-xs text-red-100 space-y-2 max-h-72 overflow-y-auto custom-scroll pr-1';
        const hintHtml = !isAdminView && myMissing.length > 0
          ? `<p class="text-[11px] text-red-200/90 leading-snug">Tap <strong>Code Job</strong> to assign a Job &amp; Cost Code right away, or use <strong>Take Picture</strong> / <strong>Choose Receipt</strong> below — photos match automatically.</p>`
          : '';
        textEl.innerHTML = hintHtml + myMissing.map(m => {
          const mJob = resolveJobFast(m.job_id, maps.jobById);
          const mCc = resolveCostCodeFast(m.cost_code_id, maps.ccById);
          const isCoded = Boolean(mJob && mCc);
          const isRej = Boolean(m.rejection_reason || m.admin_review_status === 'rejected');
          const safeIdJs = escCoreJsArg(m.id);
          return `
            <div class="px-2.5 py-2 rounded-xl bg-black/20 border ${isRej ? 'border-red-400/80' : 'border-red-500/40'} space-y-1.5">
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0 flex-1">
                  <div class="font-bold truncate text-white">${escCoreHtml(m.vendor || m.ocr_vendor || 'Unknown')}</div>
                  <div class="text-[11px] opacity-90 font-mono">
                    <strong>${formatSignedCurrency(m.amount ?? m.ocr_amount ?? 0)}</strong>${Number(m.amount ?? m.ocr_amount ?? 0) < 0 ? ' (Refund)' : ''} • ${escCoreHtml(m.post_date || m.ocr_post_date || 'No Date')}
                  </div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" onclick="viewReceiptModal('${safeIdJs}')"
                    class="px-2 py-1 rounded-lg ${isCoded ? 'bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-emerald-500/40' : 'bg-amber-500 hover:bg-amber-400 text-slate-950'} font-bold text-[10px] shadow-sm transition">
                    ${isCoded ? '✓ Edit Job' : '✎ Code Job'}
                  </button>
                  <button type="button" onclick="${isAdminView && m.is_statement_row ? `openMissingReceiptUploadPrompt('${safeIdJs}')` : 'focusCrewStandardUploader()'}"
                    class="px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-[10px] shadow-sm transition">
                    📷 Upload
                  </button>
                </div>
              </div>
              ${isRej ? `
                <div class="px-2 py-1.5 rounded-lg bg-red-950/90 border border-red-500/60 text-[10px] text-red-100 leading-snug">
                  <strong class="text-red-300">Rejected${m.rejected_by ? ` by ${escCoreHtml(m.rejected_by)}` : ''}:</strong> "${escCoreHtml(m.rejection_reason || 'Please submit a clearer receipt photo.')}"
                </div>
              ` : ''}
              ${isCoded ? `
                <div class="text-[10px] text-emerald-300/95 font-semibold truncate">
                  ✓ ${escCoreHtml(mJob.name)} • <span class="text-indigo-200">${escCoreHtml(formatReceiptCcLabel(mCc))}</span>${m.equipment_number ? ` • Equip: ${escCoreHtml(m.equipment_number)}` : ''}
                </div>
              ` : `
                <div class="text-[10px] text-amber-200 font-semibold">⚠ Job Name &amp; Cost Code not yet entered</div>
              `}
            </div>
          `;
        }).join('');
      }

      const crewJobEl = document.getElementById('crewJobSelect');
      const receiptJobsPool = typeof window.getReceiptJobs === 'function' ? window.getReceiptJobs() : (state.jobs || []);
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
          } else if (receiptJobsPool.some(j => j.id === activeClock.jobId)) {
            desiredJobId = activeClock.jobId;
            desiredCcId = activeClock.costCodeId || '';
            const jObj = resolveJobFast(activeClock.jobId, maps.jobById);
            crewAutoSelectedJobName = jObj ? jObj.name : '';
          }
        }
      }

      if (crewJobEl) {
        crewJobEl.innerHTML = typeof window.buildReceiptJobOptionsHtml === 'function'
          ? window.buildReceiptJobOptionsHtml(desiredJobId, {
              isNotListedSelected: desiredJobId === window.NOT_LISTED_JOB_ID,
              emptyLabel: '-- Select Job Name --'
            })
          : `<option value="">-- Select Job Name --</option>`;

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
        crewCcEl.onchange = () => {
          crewJobUserTouched = true;
          updateCrewEquipmentNumberField(true);
        };
      }

      const queuedInfo = getCrewVisibleOfflineQueue(emp, empCardIds, empCardLast4s);
      const isFlushingNow = Boolean(
        retryQueueInFlight ||
        crewSubmitInFlight ||
        (typeof window.isReceiptsOfflineFlushActive === 'function' && window.isReceiptsOfflineFlushActive())
      );
      renderCrewPendingSyncBox(queuedInfo, isFlushingNow);

      const histEl = document.getElementById('crewHistoryList');
      if (!histEl) return;

      const queuedHtml = queuedInfo.photos
        .map(q => renderCrewQueuedReceiptCardHtml(q, maps, isFlushingNow))
        .join('');

      const uploadedHtml = myUploaded.map(s => {
        const fields = getResolvedDisplayFields(s);
        const isRefund = fields.amount !== null && fields.amount !== undefined && Number(fields.amount) < 0;
        const job = resolveJobFast(s.job_id, maps.jobById);
        const cc = resolveCostCodeFast(s.cost_code_id, maps.ccById);
        const stage = getReceiptVisualStage(s, isAdminView);
        const styles = RECEIPT_STAGE_STYLES[stage] || RECEIPT_STAGE_STYLES.missing;
        const amtStyle = isRefund ? 'text-sky-300' : styles.amount;
        const safeImgAttr = buildSafeReceiptImgAttr(s.receipt_image);

        return `
          <div onclick="viewReceiptModal('${escCoreJsArg(s.id)}')" class="cursor-pointer p-2.5 rounded-xl border ${styles.crewCard} flex items-center gap-2.5 text-xs transition active:scale-[0.99]">
            ${safeImgAttr
              ? `<img ${safeImgAttr} loading="lazy" decoding="async" class="w-11 h-11 rounded-lg object-cover border border-slate-700 shrink-0 bg-black" />`
              : `<div class="w-11 h-11 rounded-lg bg-slate-900 border border-slate-700 shrink-0"></div>`
            }
            <div class="flex-1 min-w-0 space-y-1">
              <div class="flex items-baseline justify-between gap-2">
                <div class="min-w-0 truncate">
                  ${fields.vendor ? `<span class="font-bold text-white">${escCoreHtml(fields.vendor)}</span>` : redFieldBadge('Vendor')}
                </div>
                <div class="shrink-0">
                  ${fields.amount !== null && fields.amount !== undefined
                    ? `<span class="font-mono font-extrabold ${amtStyle}">${formatSignedCurrency(fields.amount)}</span>`
                    : redFieldBadge('Total $')
                  }
                </div>
              </div>
              <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                ${fields.date ? `<span class="font-mono text-slate-300">${escCoreHtml(fields.date)}</span>` : redFieldBadge('Date')}
                ${fields.last4 ? `<span>• •••• ${escCoreHtml(fields.last4)}</span>` : redFieldBadge('Card #')}
                ${isRefund ? refundBadgeHtml() : ''}
                ${s.equipment_number ? equipmentBadgeHtml(s.equipment_number) : ''}
                ${stage === 'unlinked_ready' ? `<span class="inline-block px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/50 text-amber-200 font-bold text-[10px]">Awaiting Stmt</span>` : ''}
                ${stage === 'linked_missing' ? `<span class="inline-block px-1.5 py-0.5 rounded bg-sky-500/20 border border-sky-400/50 text-sky-200 font-bold text-[10px]">Linked</span>` : ''}
                ${stage === 'unmatched_image' ? `<span class="inline-block px-1.5 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/40 text-indigo-200 font-bold text-[10px]">Unmatched</span>` : ''}
              </div>
              ${(!job || !cc) ? `
                <div class="flex flex-wrap items-center gap-1">
                  ${!job ? redFieldBadge('Job') : ''}
                  ${!cc ? redFieldBadge('Cost Code') : ''}
                </div>
              ` : `
                <div class="text-[11px] text-emerald-300/90 font-medium truncate">
                  ${escCoreHtml(job.name)} <span class="text-slate-500">•</span> <span class="text-indigo-300">${escCoreHtml(formatReceiptCcLabel(cc))}</span>
                </div>
              `}
            </div>
          </div>
        `;
      }).join('');

      histEl.innerHTML = (queuedHtml + uploadedHtml) || `<p class="text-xs text-slate-500 py-2">${hasAssignedCards ? 'No receipts uploaded yet.' : 'No company card assigned to this profile.'}</p>`;
    }

    function getCrewVisibleOfflineQueue(emp, empCardIds, empCardLast4s) {
      const queue = Array.isArray(state.offlineQueue) ? state.offlineQueue : [];
      const photos = [];
      let codingPatches = 0;
      for (let i = 0; i < queue.length; i++) {
        const q = queue[i];
        if (!q || typeof q !== 'object') continue;
        if (!q.id) q.id = `OFF_LEGACY_${i}_${Date.now()}`;
        if (q.kind === 'delete_lines') continue;

        const qEmpId = String(q.owner_employee_id || q.uploaded_by_employee_id || q.employee_id || '').trim();
        if (q.kind === 'coding_patch') {
          if (!qEmpId || (emp && qEmpId === String(emp.id)) || currentRole === 'admin') {
            codingPatches++;
          }
          continue;
        }
        if (!q.receipt_image) continue;

        if (!emp) {
          if (currentRole === 'admin') photos.push(q);
          continue;
        }

        const qCardId = String(q.card_id || '').trim();
        const qLast4 = String(q.last_four || '').trim();
        const belongsToEmp = Boolean(
          (qEmpId && qEmpId === String(emp.id)) ||
          (!qEmpId && qCardId && empCardIds.has(qCardId)) ||
          (!qEmpId && qLast4 && empCardLast4s.has(qLast4))
        );
        if (belongsToEmp || currentRole === 'admin') {
          photos.push(q);
        }
      }
      return { photos, codingPatches };
    }

    function renderCrewQueuedReceiptCardHtml(q, maps, busy) {
      const qId = String(q.id || '');
      const safeIdJs = escCoreJsArg(qId);
      const isFailed = Boolean(q.last_error);
      const isConfirmingDiscard = pendingDiscardQueueId === qId;
      const safeImgAttr = buildSafeReceiptImgAttr(q.receipt_image);
      const job = resolveJobFast(q.job_id, maps.jobById);
      const cc = resolveCostCodeFast(q.cost_code_id, maps.ccById);
      const hasAmt = q.amount !== null && q.amount !== undefined && q.amount !== '' && Number.isFinite(Number(q.amount));
      const isRefund = hasAmt && Number(q.amount) < 0;

      let statusPillHtml = '';
      if (busy && !isFailed) {
        statusPillHtml = `<span class="inline-block px-1.5 py-0.5 rounded bg-sky-500/25 border border-sky-400/60 text-sky-200 font-bold text-[10px] animate-pulse">⬆ Uploading...</span>`;
      } else if (isFailed) {
        statusPillHtml = `<span class="inline-block px-1.5 py-0.5 rounded bg-red-600 text-white font-bold text-[10px]">⚠ Upload Failed</span>`;
      } else {
        statusPillHtml = `<span class="inline-block px-1.5 py-0.5 rounded bg-amber-500/25 border border-amber-400/60 text-amber-200 font-bold text-[10px]">⏳ Waiting to Upload</span>`;
      }

      const cardTone = isFailed
        ? 'border-red-500/70 bg-red-950/35'
        : 'border-amber-500/60 bg-amber-950/25';

      return `
        <div class="p-2.5 rounded-xl border ${cardTone} space-y-2 text-xs">
          <div class="flex items-start gap-2.5">
            ${safeImgAttr
              ? `<img ${safeImgAttr} loading="lazy" decoding="async" class="w-11 h-11 rounded-lg object-cover border border-amber-500/40 shrink-0 bg-black" />`
              : `<div class="w-11 h-11 rounded-lg bg-slate-900 border border-amber-500/40 shrink-0"></div>`
            }
            <div class="flex-1 min-w-0 space-y-1">
              <div class="flex items-baseline justify-between gap-2">
                <div class="font-bold text-white truncate">${escCoreHtml(q.vendor || 'Receipt Photo (Queued Offline)')}</div>
                ${hasAmt ? `<div class="font-mono font-extrabold ${isRefund ? 'text-sky-300' : 'text-amber-300'} shrink-0">${formatSignedCurrency(q.amount)}</div>` : ''}
              </div>
              <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-300">
                ${statusPillHtml}
                ${q.post_date ? `<span class="font-mono text-slate-300">${escCoreHtml(q.post_date)}</span>` : `<span class="text-slate-400">OCR on upload</span>`}
                ${q.last_four ? `<span class="text-slate-400">• •••• ${escCoreHtml(q.last_four)}</span>` : ''}
                ${q.equipment_number ? equipmentBadgeHtml(q.equipment_number) : ''}
              </div>
              ${(job || cc) ? `
                <div class="text-[11px] text-emerald-300/90 font-medium truncate">
                  ${job ? escCoreHtml(job.name) : ''}${job && cc ? ' <span class="text-slate-500">•</span> ' : ''}${cc ? `<span class="text-indigo-300">${escCoreHtml(formatReceiptCcLabel(cc))}</span>` : ''}
                </div>
              ` : ''}
            </div>
          </div>
          ${isFailed ? `
            <div class="px-2 py-1.5 rounded-lg bg-red-950/90 border border-red-500/50 text-[11px] text-red-100 leading-snug break-words">
              <strong class="text-red-300">Upload error:</strong> ${escCoreHtml(q.last_error)}
            </div>
          ` : ''}
          <div class="flex items-center justify-end gap-1.5">
            ${isConfirmingDiscard ? `
              <button type="button" onclick="discardOfflineReceiptItem('${safeIdJs}', true)"
                class="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-500 text-white font-bold text-[10px] transition">
                Confirm Discard
              </button>
              <button type="button" onclick="cancelDiscardOfflineReceiptItem()"
                class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-[10px] transition">
                Cancel
              </button>
            ` : `
              ${isFailed ? `
                <button type="button" onclick="retryOfflineReceiptQueueNow(this)" ${busy ? 'disabled' : ''}
                  class="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold text-[10px] transition">
                  ${busy ? 'Retrying...' : '↻ Retry Upload'}
                </button>
              ` : ''}
              <button type="button" onclick="discardOfflineReceiptItem('${safeIdJs}', false)" ${busy ? 'disabled' : ''}
                class="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-red-900/70 text-slate-300 hover:text-red-200 border border-slate-700 font-bold text-[10px] transition">
                ✕ Discard
              </button>
            `}
          </div>
        </div>
      `;
    }

    function renderCrewPendingSyncBox(queuedInfo, busy) {
      const box = document.getElementById('crewPendingSyncBox');
      if (!box) return;
      const photos = queuedInfo?.photos || [];
      const codingPatches = queuedInfo?.codingPatches || 0;
      if (photos.length === 0 && codingPatches === 0) {
        box.classList.add('hidden');
        box.innerHTML = '';
        return;
      }

      const failedCount = photos.filter(q => Boolean(q.last_error)).length;
      const waitingCount = photos.length - failedCount;
      const headerTone = failedCount > 0 ? 'text-red-200' : 'text-amber-200';
      box.className = failedCount > 0
        ? 'p-2.5 rounded-xl bg-red-950/60 border border-red-500/60 flex items-center justify-between gap-2'
        : 'p-2.5 rounded-xl bg-amber-950/45 border border-amber-500/50 flex items-center justify-between gap-2';

      const parts = [];
      if (waitingCount > 0) parts.push(`${waitingCount} waiting to upload`);
      if (failedCount > 0) parts.push(`${failedCount} failed`);
      if (codingPatches > 0) parts.push(`${codingPatches} job code update${codingPatches === 1 ? '' : 's'}`);

      box.innerHTML = `
        <div class="min-w-0">
          <div class="text-[11px] font-extrabold uppercase tracking-wide ${headerTone}">
            ${busy ? '⬆ Uploading Queued Receipts...' : (failedCount > 0 ? '⚠ Upload Needs Retry' : '⏳ Waiting to Upload')}
          </div>
          <div class="text-[11px] text-slate-300 leading-snug">
            ${escCoreHtml(parts.join(' • '))} — saved safely on this device until uploaded.
          </div>
        </div>
        <button type="button" onclick="retryOfflineReceiptQueueNow(this)" ${busy ? 'disabled' : ''}
          class="shrink-0 px-2.5 py-1.5 rounded-lg ${busy ? 'bg-slate-700 text-slate-400 cursor-wait' : 'bg-amber-500 hover:bg-amber-400 text-slate-950'} font-extrabold text-[11px] shadow transition">
          ${busy ? 'Uploading...' : '↻ Upload Now'}
        </button>
      `;
    }

    async function retryOfflineReceiptQueueNow(btnEl = null) {
      if (retryQueueInFlight || crewSubmitInFlight) return;
      if (!isOnline) {
        showSimpleToast('Still offline — connect to cellular or Wi-Fi and tap Retry again.', true);
        return;
      }
      retryQueueInFlight = true;
      pendingDiscardQueueId = null;
      if (btnEl) {
        btnEl.disabled = true;
        btnEl.textContent = 'Retrying...';
      }
      renderAll();
      try {
        if (typeof window.flushOfflineReceiptsQueue === 'function') {
          await window.flushOfflineReceiptsQueue(true, { includeErrored: true });
        }
      } catch (err) {
        showSimpleToast(`Retry failed: ${err?.message || 'Unexpected error'}`, true);
      } finally {
        retryQueueInFlight = false;
        renderAll();
      }
    }
    window.retryOfflineReceiptQueueNow = retryOfflineReceiptQueueNow;

    function cancelDiscardOfflineReceiptItem() {
      pendingDiscardQueueId = null;
      renderAll();
    }
    window.cancelDiscardOfflineReceiptItem = cancelDiscardOfflineReceiptItem;

    async function discardOfflineReceiptItem(queueId, confirmed = false) {
      if (!queueId) return;
      if (!confirmed) {
        pendingDiscardQueueId = queueId;
        renderAll();
        return;
      }
      pendingDiscardQueueId = null;
      const list = Array.isArray(state.offlineQueue) ? state.offlineQueue : [];
      const target = list.find(q => q && String(q.id) === String(queueId));
      state.offlineQueue = list.filter(q => !q || String(q.id) !== String(queueId));
      if (target && target.receipt_image && !/^data:/i.test(target.receipt_image) && typeof deleteReceiptStorageFile === 'function') {
        try {
          await deleteReceiptStorageFile(target.receipt_image);
        } catch (_) {}
      }
      if (typeof persistStateToIndexedDb === 'function') {
        await persistStateToIndexedDb();
      } else {
        saveState();
      }
      renderAll();
      showSimpleToast('Removed from Pending Sync', false);
    }
    window.discardOfflineReceiptItem = discardOfflineReceiptItem;

    function renderAdminReconcileRowHtml(line, stage, maps) {
      const fields = getResolvedDisplayFields(line);
      const isRefund = fields.amount !== null && fields.amount !== undefined && Number(fields.amount) < 0;
      const card = fields.last4 ? maps.cardByLast4.get(fields.last4) : null;
      const emp = card ? maps.empById.get(card.assigned_employee_id) : null;
      const job = resolveJobFast(line.job_id, maps.jobById);
      const cc = resolveCostCodeFast(line.cost_code_id, maps.ccById);
      const styles = RECEIPT_STAGE_STYLES[stage] || RECEIPT_STAGE_STYLES.missing;
      const amtStyle = isRefund ? 'text-sky-300' : styles.amount;
      const safeImgAttr = buildSafeReceiptImgAttr(line.receipt_image);
      const revStatus = String(line.admin_review_status || 'none').toLowerCase();
      const revReasons = Array.isArray(line.manual_entry_fields) ? line.manual_entry_fields : [];

      let stagePillHtml = '';
      if (stage === 'unlinked_ready') {
        stagePillHtml = `<span class="inline-block px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/50 text-amber-200 font-bold text-[10px] leading-tight">Awaiting Stmt</span>`;
      } else if (stage === 'linked_missing') {
        stagePillHtml = `<span class="inline-block px-1.5 py-0.5 rounded bg-sky-500/20 border border-sky-400/50 text-sky-200 font-bold text-[10px] leading-tight">Linked</span>`;
      } else if (stage === 'unmatched_image') {
        stagePillHtml = `<span class="inline-block px-1.5 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/40 text-indigo-200 font-bold text-[10px] leading-tight">Unmatched Img</span>`;
      } else if (stage === 'missing' && line.discrepancy_dismissed === true) {
        stagePillHtml = `<span class="inline-block px-1.5 py-0.5 rounded bg-slate-800 border border-slate-600 text-slate-300 font-bold text-[10px] leading-tight">Alerts Cleared</span>`;
      } else if (stage === 'missing' && !line.receipt_image && job && cc) {
        stagePillHtml = `<span class="inline-block px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-bold text-[10px] leading-tight">Coded (No Photo)</span>`;
      }

      let reviewPillHtml = '';
      if (revStatus === 'pending') {
        const shortReasons = revReasons.slice(0, 2).map(code =>
          typeof window.formatReviewReasonLabel === 'function' ? window.formatReviewReasonLabel(code) : code
        ).join(' • ');
        const suffix = revReasons.length > 2 ? ` +${revReasons.length - 2}` : '';
        reviewPillHtml = `<span class="inline-block px-1.5 py-0.5 rounded bg-amber-500 text-slate-950 font-extrabold text-[10px] leading-tight">⚠ Needs Review${shortReasons ? `: ${escCoreHtml(shortReasons)}${suffix}` : ''}</span>`;
      } else if (revStatus === 'rejected') {
        reviewPillHtml = `<span class="inline-block px-1.5 py-0.5 rounded bg-red-600 text-white font-extrabold text-[10px] leading-tight">✕ Rejected (Awaiting Re-Upload)</span>`;
      } else if (revStatus === 'approved') {
        reviewPillHtml = `<span class="inline-block px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/50 text-emerald-200 font-bold text-[10px] leading-tight">✓ Reviewed</span>`;
      } else if (!line.receipt_image && line.rejection_reason) {
        reviewPillHtml = `<span class="inline-block px-1.5 py-0.5 rounded bg-red-950 border border-red-500/60 text-red-200 font-bold text-[10px] leading-tight">✕ Prev Photo Rejected</span>`;
      }

      const rowHighlightCls = revStatus === 'pending'
        ? ' ring-1 ring-amber-400/70'
        : (revStatus === 'rejected' ? ' ring-1 ring-red-500/70' : '');

      return `
        <div onclick="viewReceiptModal('${escCoreJsArg(line.id)}')" class="cursor-pointer p-2.5 sm:p-3 rounded-xl ${styles.adminRow}${rowHighlightCls} flex items-center gap-3 text-xs transition active:scale-[0.99]">
          ${safeImgAttr
            ? `<img ${safeImgAttr} loading="lazy" decoding="async" class="w-12 h-12 rounded-lg object-cover border border-slate-700 shrink-0 bg-black" />`
            : `<div class="w-12 h-12 rounded-lg bg-slate-900 border border-red-500/40 flex items-center justify-center text-[10px] font-extrabold text-red-400 shrink-0">NONE</div>`
          }
          <div class="flex-1 min-w-0 space-y-1">
            <div class="flex items-baseline justify-between gap-2">
              <div class="min-w-0 truncate">
                ${fields.vendor ? `<span class="font-bold text-white text-xs sm:text-sm">${escCoreHtml(fields.vendor)}</span>` : redFieldBadge('Vendor')}
              </div>
              <div class="shrink-0">
                ${fields.amount !== null && fields.amount !== undefined
                  ? `<span class="font-mono font-extrabold text-sm ${amtStyle}">${formatSignedCurrency(fields.amount)}</span>`
                  : redFieldBadge('Total $')
                }
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-400">
              ${fields.date ? `<span class="font-mono text-slate-300">${escCoreHtml(fields.date)}</span>` : redFieldBadge('Date')}
              ${fields.last4
                ? `<span class="truncate">• •••• ${escCoreHtml(fields.last4)}${emp ? ' — ' + escCoreHtml(emp.full_name) : ''}</span>`
                : redFieldBadge('Card #')
              }
              ${isRefund ? refundBadgeHtml() : ''}
              ${line.equipment_number ? equipmentBadgeHtml(line.equipment_number) : ''}
              ${stagePillHtml}
              ${reviewPillHtml}
            </div>

            <div class="flex flex-wrap items-center gap-1.5 text-[11px]">
              ${job
                ? `<span class="text-emerald-300 font-semibold truncate">${escCoreHtml(job.name)}${job.isCustom ? ' (Manual)' : ''}</span>`
                : redFieldBadge('Job')
              }
              ${job && cc ? `<span class="text-slate-500">•</span>` : ''}
              ${cc
                ? `<span class="text-indigo-300 font-semibold truncate">${escCoreHtml(formatReceiptCcLabel(cc))}</span>`
                : redFieldBadge('Cost Code')
              }
            </div>
          </div>
          <svg class="w-4 h-4 text-slate-500 shrink-0 hidden sm:block" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"/>
          </svg>
        </div>
      `;
    }

    window.renderReceiptsAdminView = function renderReceiptsAdminView() {
      const knownSet = getKnownCardSet(state.cards);
      const maps = buildReceiptsLookupMaps();

      const counts = { matched: 0, unlinked_ready: 0, linked_missing: 0, missing: 0, unmatched_image: 0 };
      const dollars = { matched: 0, unlinked_ready: 0, linked_missing: 0, missing: 0, unmatched_image: 0 };
      let needsReviewCount = 0;
      const visibleEntries = [];

      for (const line of state.statementLines) {
        refreshItemStatus(line, knownSet);
        const stage = getReceiptVisualStage(line, true);
        counts[stage] = (counts[stage] || 0) + 1;
        dollars[stage] = (dollars[stage] || 0) + getDisplayAmountNum(line);
        const needsRev = typeof window.itemNeedsAdminReview === 'function'
          ? window.itemNeedsAdminReview(line)
          : (line.admin_review_status === 'pending' || line.admin_review_status === 'rejected');
        if (needsRev) needsReviewCount++;

        if (adminFilter === 'all' || adminFilter === stage || (adminFilter === 'needs_review' && needsRev)) {
          visibleEntries.push({ line, stage });
        }
      }

      const setTxt = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
      };

      setTxt('kpiMatchedCount', counts.matched);
      setTxt('kpiMatchedDollars', formatCurrencyKpi(dollars.matched));
      setTxt('kpiUnlinkedReadyCount', counts.unlinked_ready);
      setTxt('kpiUnlinkedReadyDollars', formatCurrencyKpi(dollars.unlinked_ready));
      setTxt('kpiLinkedMissingCount', counts.linked_missing);
      setTxt('kpiLinkedMissingDollars', formatCurrencyKpi(dollars.linked_missing));
      setTxt('kpiMissingCount', counts.missing);
      setTxt('kpiMissingDollars', formatCurrencyKpi(dollars.missing));
      setTxt('kpiUnmatchedImgCount', counts.unmatched_image);
      setTxt('kpiUnmatchedImgDollars', formatCurrencyKpi(dollars.unmatched_image));
      setTxt('exportRecordCount', state.statementLines.length);

      const revBanner = document.getElementById('btnAdminNeedsReviewFilter');
      if (revBanner) {
        revBanner.classList.toggle('hidden', needsReviewCount === 0 && adminFilter !== 'needs_review');
        setTxt('adminNeedsReviewCountBadge', needsReviewCount);
        setTxt(
          'adminNeedsReviewTitle',
          needsReviewCount === 1
            ? '1 Entry Needs Admin Review Before Export'
            : `${needsReviewCount} Entries Need Admin Review Before Export`
        );
      }

      updateAdminKpiFilterUi();

      if (typeof window.renderReceiptsExportControls === 'function') {
        window.renderReceiptsExportControls();
      }

      const feedEl = document.getElementById('reconcileFeedContainer');
      if (!feedEl) return;

      const trimmedSearch = adminSearchQuery.trim();
      const searchTokens = trimmedSearch ? trimmedSearch.toLowerCase().split(/\s+/).filter(Boolean) : [];
      const activeCatLabel = (adminFilter !== 'all' && ADMIN_KPI_CARD_STYLES[adminFilter])
        ? ADMIN_KPI_CARD_STYLES[adminFilter].label
        : 'All Items';
      const categoryTotalCount = visibleEntries.length;
      const filteredEntries = searchTokens.length
        ? visibleEntries.filter(({ line }) => matchesReconcileSearch(line, maps, searchTokens))
        : visibleEntries;

      const countBadge = document.getElementById('reconcileSearchCountBadge');
      if (countBadge) {
        if (searchTokens.length) {
          countBadge.textContent = `Showing ${filteredEntries.length} of ${categoryTotalCount} in ${activeCatLabel}`;
          countBadge.classList.remove('hidden');
        } else {
          countBadge.classList.add('hidden');
        }
      }

      if (!filteredEntries.length) {
        if (searchTokens.length) {
          feedEl.innerHTML = `
            <div class="bg-slate-800 border border-slate-700 rounded-xl p-6 text-center space-y-2">
              <div class="text-xs text-slate-300">No matches for <span class="font-mono font-bold text-amber-300">"${escCoreHtml(trimmedSearch)}"</span> in <strong>${escCoreHtml(activeCatLabel)}</strong>.</div>
              <button type="button" onclick="window.clearAdminReconcileSearch()"
                class="px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-xs font-bold text-white transition">
                Clear Search
              </button>
            </div>`;
        } else {
          feedEl.innerHTML = `<div class="bg-slate-800 border border-slate-700 rounded-xl p-6 text-center text-xs text-slate-400">No items match this view.</div>`;
        }
        return;
      }

      const groupMap = new Map();
      for (const entry of filteredEntries) {
        const key = getReconcileFolderKey(entry.line);
        if (!groupMap.has(key)) {
          groupMap.set(key, { key, entries: [], totalCents: 0, totalDollars: 0, matchedCount: 0 });
        }
        const grp = groupMap.get(key);
        grp.entries.push(entry);
        grp.totalCents += Math.round((Number(getDisplayAmountNum(entry.line)) || 0) * 100);
        grp.totalDollars = grp.totalCents / 100;
        if (entry.stage === 'matched') grp.matchedCount++;
      }

      const assignedMonthKeys = Array.from(groupMap.keys())
        .filter(k => k !== 'UNLINKED_RECEIPTS' && k !== 'UNASSIGNED')
        .sort((a, b) => b.localeCompare(a));

      const orderedKeys = [];
      if (groupMap.has('UNLINKED_RECEIPTS')) orderedKeys.push('UNLINKED_RECEIPTS');
      orderedKeys.push(...assignedMonthKeys);
      if (groupMap.has('UNASSIGNED')) orderedKeys.push('UNASSIGNED');

      const newestAssignedKey = assignedMonthKeys[0] || null;
      const isFiltered = adminFilter !== 'all' || searchTokens.length > 0;

      feedEl.innerHTML = orderedKeys.map(key => {
        const grp = groupMap.get(key);

        if (!reconcileFolderOpenState.has(key)) {
          const defaultOpen = key === 'UNLINKED_RECEIPTS' || key === newestAssignedKey || (!newestAssignedKey && key === 'UNASSIGNED');
          reconcileFolderOpenState.set(key, defaultOpen);
        }
        const isOpen = isFiltered ? true : (reconcileFolderOpenState.get(key) === true);

        const isAssignedMonth = key !== 'UNLINKED_RECEIPTS' && key !== 'UNASSIGNED';
        const folderTitle = typeof formatStatementMonthLabel === 'function'
          ? formatStatementMonthLabel(key)
          : key;
        const openCount = grp.entries.length - grp.matchedCount;

        const sortedEntries = [...grp.entries].sort((a, b) => {
          const da = getResolvedDisplayFields(a.line).date || '';
          const db = getResolvedDisplayFields(b.line).date || '';
          if (da !== db) return db.localeCompare(da);
          return String(getResolvedDisplayFields(a.line).vendor || '').localeCompare(String(getResolvedDisplayFields(b.line).vendor || ''));
        });

        let statusBadgeHtml = '';
        if (key === 'UNLINKED_RECEIPTS') {
          statusBadgeHtml = `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 shrink-0">Awaiting Statement</span>`;
        } else if (openCount === 0) {
          statusBadgeHtml = `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 shrink-0">✓ Complete</span>`;
        } else {
          statusBadgeHtml = `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 shrink-0">${openCount} Open</span>`;
        }

        return `
          <div class="bg-slate-900/70 border border-slate-800 rounded-2xl overflow-hidden">
            <button type="button" onclick="window.toggleReconcileFolder('${escCoreJsArg(key)}', event)" aria-expanded="${isOpen ? 'true' : 'false'}"
              class="w-full px-3.5 py-3 flex items-center justify-between gap-2 bg-slate-800/80 hover:bg-slate-800 text-left transition">
              <div class="flex items-center gap-2.5 min-w-0">
                <svg class="w-4 h-4 text-slate-400 shrink-0 transition-transform duration-150 ${isOpen ? 'rotate-90' : ''}" fill="none" stroke="currentColor" stroke-width="2.4" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"/>
                </svg>
                <div class="min-w-0">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="text-xs sm:text-sm font-extrabold text-white truncate">${escCoreHtml(folderTitle)}</span>
                    ${isAssignedMonth ? `<span class="text-[10px] font-mono text-slate-400">${escCoreHtml(key)}</span>` : ''}
                    ${statusBadgeHtml}
                  </div>
                  <div class="text-[11px] text-slate-400">
                    ${grp.entries.length} item${grp.entries.length === 1 ? '' : 's'}
                    ${isAssignedMonth ? ` • ${grp.matchedCount}/${grp.entries.length} complete` : ''}
                  </div>
                </div>
              </div>
              <div class="text-right shrink-0">
                <div class="text-xs sm:text-sm font-mono font-extrabold text-emerald-400">${formatCurrencyKpi(grp.totalDollars)}</div>
              </div>
            </button>
            ${isOpen ? `
              <div class="p-2 sm:p-2.5 space-y-2 border-t border-slate-800">
                ${sortedEntries.map(({ line, stage }) => renderAdminReconcileRowHtml(line, stage, maps)).join('')}
              </div>
            ` : ''}
          </div>
        `;
      }).join('');

      const unloadedArchive = typeof window.getUnloadedArchivedMonths === 'function'
        ? window.getUnloadedArchivedMonths().filter(m => !groupMap.has(m))
        : [];
      if (unloadedArchive.length > 0) {
        const loadingSet = window._actStatementArchive?.loadingMonths || new Set();
        feedEl.innerHTML += unloadedArchive.map(mKey => {
          const isLoading = loadingSet.has(mKey);
          const mTitle = typeof formatStatementMonthLabel === 'function'
            ? formatStatementMonthLabel(mKey)
            : mKey;
          return `
            <div class="bg-slate-900/50 border border-slate-800/90 rounded-2xl overflow-hidden">
              <button type="button" onclick="window.toggleReconcileFolder('${escCoreJsArg(mKey)}', event)" ${isLoading ? 'disabled' : ''}
                class="w-full px-3.5 py-3 flex items-center justify-between gap-2 bg-slate-900/70 hover:bg-slate-800/80 text-left transition">
                <div class="flex items-center gap-2.5 min-w-0">
                  <svg class="w-4 h-4 text-slate-500 shrink-0" fill="none" stroke="currentColor" stroke-width="2.4" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"/>
                  </svg>
                  <div class="min-w-0">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="text-xs sm:text-sm font-bold text-slate-200 truncate">${escCoreHtml(mTitle)}</span>
                      <span class="text-[10px] font-mono text-slate-500">${escCoreHtml(mKey)}</span>
                      <span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-800 text-slate-300 border border-slate-700 shrink-0">
                        ${isLoading ? 'Loading...' : 'Archived • Tap to Load'}
                      </span>
                    </div>
                    <div class="text-[11px] text-slate-500">Closed month — lazy-loaded on demand for fast startup</div>
                  </div>
                </div>
              </button>
            </div>
          `;
        }).join('');
      }
    };

    // =========================================================================
    // 5. BOOTSTRAP: BROADCAST SYNC & TIMEKEEPING ACTIVE-JOB BRIDGE
    // =========================================================================
    function hookTimekeepingActiveJobBridge() {
      if (window.ACTTimeEngine && typeof window.ACTTimeEngine.subscribe === 'function') {
        window.ACTTimeEngine.subscribe(() => {
          if (!crewJobUserTouched && stagedReceiptsList.length === 0) {
            const crewJobEl = document.getElementById('crewJobSelect');
            if (crewJobEl && !crewJobEl.value) renderCrewView();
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

    window.openActReceiptCamera = openActReceiptCamera;
    window.closeActReceiptCamera = closeActReceiptCamera;
