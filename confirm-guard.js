// =========================================================================
// ACT MASTER - DOUBLE CONFIRMATION GUARD (confirm-guard.js)
// Zero-conflict drop-in 2-step confirmation for Jobs & Cost Codes
// - Requires 2 explicit steps before making a Job or Cost Code inactive
//   or deleting it (with a 350ms anti-accidental-double-tap guard on Step 2)
// - Ignores filter tabs (Active / Inactive / All), CSV buttons, + Add, and Reactivate
// - Works in Dark Mode & Outdoor Light Mode and closes cleanly via native Back
// =========================================================================
(function initACTDoubleConfirm() {
  'use strict';

  const guardState = {
    bypassTarget: null,
    activeResolve: null,
    step: 1,
    step2Timer: null,
    currentConfig: null
  };

  // =========================================================================
  // 1. SAFE HELPERS & TARGET CLASSIFICATION
  // =========================================================================
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function isOnJobsAndCostCodesScreen(el) {
    const adminView = document.getElementById('viewAdmin');
    if (!adminView || adminView.classList.contains('hidden')) return false;
    if (!adminView.contains(el)) return false;

    const pageTitle = (document.getElementById('topBarPageTitle')?.textContent || '').toLowerCase();
    if (pageTitle.includes('job') || pageTitle.includes('cost code')) return true;

    // Fallback check in case title was customized
    const headings = Array.from(adminView.querySelectorAll('h1, h2, h3')).map((h) =>
      (h.textContent || '').toLowerCase()
    );
    return headings.some((t) => t.includes('jobs & cost codes') || t.includes('job names'));
  }

  function inferEntityType(el, onclickRaw) {
    const oc = onclickRaw.toLowerCase();
    if (oc.includes('costcode') || oc.includes('cost_code') || /deletecc|removecc|togglecc/.test(oc)) {
      return 'Cost Code';
    }
    if (oc.includes('job')) {
      return 'Job';
    }

    // Walk up to inspect nearest section heading (JOB NAMES vs COST CODES)
    let cur = el.parentElement;
    while (cur && cur.id !== 'viewAdmin') {
      const idCls = `${cur.id || ''} ${cur.className || ''}`.toLowerCase();
      if (idCls.includes('costcode') || idCls.includes('cost-code')) return 'Cost Code';
      if (idCls.includes('joblist') || idCls.includes('job-list') || idCls.includes('jobslist')) return 'Job';

      const prevHeading = cur.previousElementSibling;
      if (prevHeading) {
        const txt = (prevHeading.textContent || '').toLowerCase();
        if (txt.includes('cost code')) return 'Cost Code';
        if (txt.includes('job name')) return 'Job';
      }
      cur = cur.parentElement;
    }

    // Position fallback relative to the "COST CODES" label inside #viewAdmin
    const adminView = document.getElementById('viewAdmin');
    if (adminView) {
      const ccLabel = Array.from(adminView.querySelectorAll('div, h2, h3, h4, label, p')).find(
        (node) => node.children.length === 0 && (node.textContent || '').trim().toUpperCase() === 'COST CODES'
      );
      if (ccLabel) {
        const pos = ccLabel.compareDocumentPosition(el);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return 'Cost Code';
      }
    }

    return 'Job';
  }

  function extractItemName(btn) {
    const adminView = document.getElementById('viewAdmin');
    let row = btn.parentElement;

    // Walk up 1-4 levels to find the individual list item card/row
    for (let depth = 0; depth < 4 && row && row !== adminView; depth++) {
      const siblingButtons = row.querySelectorAll('button').length;
      const textLen = (row.textContent || '').trim().length;
      if (textLen > 0 && textLen < 260 && siblingButtons <= 6) {
        const clone = row.cloneNode(true);
        clone.querySelectorAll('button, select, input, svg').forEach((n) => n.remove());
        const lines = (clone.textContent || '')
          .split(/\n+/)
          .map((s) => s.replace(/\s+/g, ' ').trim())
          .filter(Boolean);
        if (lines.length > 0) {
          return lines[0].slice(0, 80);
        }
      }
      row = row.parentElement;
    }

    return '';
  }

  function classifyAction(btn) {
    if (!btn || btn.disabled) return null;
    if (btn.closest('#actDoubleConfirmModal') || btn.closest('#appModal')) return null;

    const onclickRaw = btn.getAttribute('onclick') || '';
    const oc = onclickRaw.toLowerCase();
    const id = (btn.id || '').toLowerCase();
    const text = (btn.textContent || '').replace(/\s+/g, ' ').trim();
    const lowerText = text.toLowerCase();
    const hint = `${text} ${btn.getAttribute('title') || ''} ${btn.getAttribute('aria-label') || ''}`
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();

    // 1. Explicitly skip filter tabs ("Active (0)", "Inactive (0)", "All (0)"), add, CSV, setup, and modal close buttons
    if (/^(active|inactive|all)\s*\(\d+\)$/i.test(text)) return null;
    if (/\b(filter|search|csv|import|export|setup|cloud|add|new|close|cancel)\b/.test(id)) return null;
    if (/\b(filter|setjobfilter|search|csv|import|export|setup|addjob|createjob|addcostcode)\b/.test(oc)) return null;
    if (/^\+?\s*(add|sage|cost codes csv|employees csv|cloud)/i.test(lowerText)) return null;

    // 2. Skip reactivation / restore actions (only double-confirm making inactive or deleting)
    if (/\b(re-?activate|make active|set active|restore|enable)\b/.test(hint) && !hint.includes('inactive')) {
      return null;
    }
    if (/set(job|costcode|cc)active\([^)]*,\s*true\s*\)/.test(oc)) {
      return null;
    }

    // Must either be on the Jobs & Cost Codes screen OR explicitly call a Job/CostCode destructive handler
    const explicitJobOrCcHandler =
      /(delete|remove|deactivate|archive|inactive|toggle|set).*(job|costcode|cost_code)/.test(oc) ||
      /(job|costcode|cost_code).*(delete|remove|deactivate|archive|inactive)/.test(oc);

    if (!explicitJobOrCcHandler && !isOnJobsAndCostCodesScreen(btn)) {
      return null;
    }

    const entityType = inferEntityType(btn, onclickRaw);

    // 3. Match DELETE actions
    const isDeleteByHandler = /(delete|remove)(job|costcode|cost_code|cc)\b/.test(oc);
    const isDeleteByLabel =
      /^(delete|remove|del|✕|×|✖|🗑|🗑️)$/i.test(text) ||
      /\b(delete|remove)\b/.test(hint);

    if (isDeleteByHandler || isDeleteByLabel) {
      return {
        action: 'delete',
        entityType,
        itemName: extractItemName(btn)
      };
    }

    // 4. Match MAKE INACTIVE / DEACTIVATE / ARCHIVE actions
    const isDeactivateByHandler =
      /(deactivate|archive|makeinactive|setinactive)(job|costcode|cost_code|cc)\b/.test(oc) ||
      /set(job|costcode|cc)active\([^)]*,\s*false\s*\)/.test(oc) ||
      /toggle(job|costcode|cc)(active|status)\b/.test(oc);

    const isDeactivateByLabel =
      /\b(make inactive|set inactive|mark inactive|deactivate|archive|disable)\b/.test(hint) ||
      lowerText === 'inactive';

    if (isDeactivateByHandler || isDeactivateByLabel) {
      return {
        action: 'inactive',
        entityType,
        itemName: extractItemName(btn)
      };
    }

    return null;
  }

  // =========================================================================
  // 2. TWO-STEP CONFIRMATION MODAL UI
  // =========================================================================
  function ensureModal() {
    let modal = document.getElementById('actDoubleConfirmModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'actDoubleConfirmModal';
    modal.className =
      'hidden fixed inset-0 z-[96] bg-slate-950/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4';
    modal.innerHTML = `
      <div id="actDoubleConfirmCard"
        class="w-full max-w-sm rounded-t-2xl sm:rounded-xl bg-slate-900 border border-slate-700 shadow-2xl overflow-hidden text-slate-100">
        <div id="actDoubleConfirmHeader" class="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span id="actDoubleConfirmStepBadge"
              class="px-2 py-0.5 rounded border text-[10px] font-extrabold uppercase tracking-wider shrink-0"></span>
            <h3 id="actDoubleConfirmTitle" class="text-sm font-extrabold text-white truncate"></h3>
          </div>
          <button id="actDoubleConfirmCancelX" type="button" aria-label="Cancel"
            class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-lg leading-none text-slate-300 shrink-0">&times;</button>
        </div>

        <div class="p-4 space-y-3.5 text-xs">
          <div id="actDoubleConfirmItemBox"
            class="rounded-lg bg-slate-950 border border-slate-800 px-3 py-2.5">
            <div id="actDoubleConfirmEntityLabel" class="text-[10px] font-bold uppercase tracking-wider text-slate-400"></div>
            <div id="actDoubleConfirmItemName" class="text-sm font-extrabold text-white mt-0.5 break-words"></div>
          </div>

          <p id="actDoubleConfirmMsg" class="text-slate-300 leading-relaxed"></p>

          <div class="flex gap-2 pt-1">
            <button id="actDoubleConfirmCancelBtn" type="button"
              class="px-4 h-10 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-200">
              Cancel
            </button>
            <button id="actDoubleConfirmNextBtn" type="button"
              class="flex-1 h-10 rounded-lg text-xs font-extrabold transition disabled:opacity-50"></button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    modal.addEventListener('click', (e) => {
      if (e.target === modal) finishModal(false);
    });
    document.getElementById('actDoubleConfirmCancelX').onclick = () => finishModal(false);
    document.getElementById('actDoubleConfirmCancelBtn').onclick = () => finishModal(false);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
        finishModal(false);
      }
    });

    return modal;
  }

  function finishModal(confirmed) {
    if (guardState.step2Timer) {
      clearTimeout(guardState.step2Timer);
      guardState.step2Timer = null;
    }
    const modal = document.getElementById('actDoubleConfirmModal');
    if (modal) modal.classList.add('hidden');

    const resolve = guardState.activeResolve;
    guardState.activeResolve = null;
    guardState.currentConfig = null;
    if (resolve) resolve(Boolean(confirmed));
  }

  function renderModalStep() {
    const cfg = guardState.currentConfig;
    if (!cfg) return;

    const isDelete = cfg.action === 'delete';
    const isStep2 = guardState.step === 2;
    const itemLabel = cfg.itemName || `this ${cfg.entityType.toLowerCase()}`;

    const card = document.getElementById('actDoubleConfirmCard');
    const badge = document.getElementById('actDoubleConfirmStepBadge');
    const title = document.getElementById('actDoubleConfirmTitle');
    const entityLbl = document.getElementById('actDoubleConfirmEntityLabel');
    const nameEl = document.getElementById('actDoubleConfirmItemName');
    const msgEl = document.getElementById('actDoubleConfirmMsg');
    const nextBtn = document.getElementById('actDoubleConfirmNextBtn');

    entityLbl.textContent = cfg.entityType;
    nameEl.textContent = itemLabel;

    if (!isStep2) {
      card.className =
        'w-full max-w-sm rounded-t-2xl sm:rounded-xl bg-slate-900 border border-slate-700 shadow-2xl overflow-hidden text-slate-100';
      badge.className = isDelete
        ? 'px-2 py-0.5 rounded border text-[10px] font-extrabold uppercase tracking-wider shrink-0 bg-rose-500/20 text-rose-300 border-rose-500/40'
        : 'px-2 py-0.5 rounded border text-[10px] font-extrabold uppercase tracking-wider shrink-0 bg-amber-500/20 text-amber-300 border-amber-500/40';
      badge.textContent = 'Step 1 of 2';
      title.textContent = isDelete ? `Delete ${cfg.entityType}?` : `Make ${cfg.entityType} Inactive?`;

      msgEl.innerHTML = isDelete
        ? `You are about to <strong>permanently delete</strong> this ${esc(cfg.entityType.toLowerCase())}. Existing receipts or forms referencing it could lose their link.`
        : `Making this ${esc(cfg.entityType.toLowerCase())} <strong>inactive</strong> hides it from crew dropdowns for new receipts and forms.`;

      nextBtn.disabled = false;
      nextBtn.className = isDelete
        ? 'flex-1 h-10 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/50 text-rose-200 text-xs font-extrabold transition'
        : 'flex-1 h-10 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/50 text-amber-200 text-xs font-extrabold transition';
      nextBtn.textContent = 'Continue →';
      nextBtn.onclick = () => {
        guardState.step = 2;
        renderModalStep();
      };
    } else {
      card.className = isDelete
        ? 'w-full max-w-sm rounded-t-2xl sm:rounded-xl bg-slate-900 border-2 border-rose-500 shadow-2xl overflow-hidden text-slate-100'
        : 'w-full max-w-sm rounded-t-2xl sm:rounded-xl bg-slate-900 border-2 border-amber-500 shadow-2xl overflow-hidden text-slate-100';
      badge.className = isDelete
        ? 'px-2 py-0.5 rounded border text-[10px] font-extrabold uppercase tracking-wider shrink-0 bg-rose-600 text-white border-rose-400'
        : 'px-2 py-0.5 rounded border text-[10px] font-extrabold uppercase tracking-wider shrink-0 bg-amber-500 text-slate-950 border-amber-400';
      badge.textContent = 'Step 2 of 2';
      title.textContent = 'Final Confirmation';

      msgEl.innerHTML = isDelete
        ? `<strong>Confirm permanent deletion:</strong> Are you sure you want to delete <strong>${esc(itemLabel)}</strong>? This cannot be undone.`
        : `<strong>Confirm status change:</strong> Are you sure you want to mark <strong>${esc(itemLabel)}</strong> as inactive?`;

      nextBtn.className = isDelete
        ? 'flex-1 h-10 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-extrabold transition disabled:opacity-50'
        : 'flex-1 h-10 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-extrabold transition disabled:opacity-50';
      nextBtn.textContent = isDelete ? 'Yes, Delete Permanently' : 'Yes, Make Inactive';

      // Brief 350ms guard prevents a fast double-tap from accidentally confirming Step 2
      nextBtn.disabled = true;
      guardState.step2Timer = setTimeout(() => {
        guardState.step2Timer = null;
        if (guardState.step === 2) nextBtn.disabled = false;
      }, 350);

      nextBtn.onclick = () => finishModal(true);
    }
  }

  function promptDoubleConfirm(config) {
    ensureModal();
    if (guardState.activeResolve) finishModal(false);

    guardState.currentConfig = config;
    guardState.step = 1;
    renderModalStep();
    document.getElementById('actDoubleConfirmModal').classList.remove('hidden');

    return new Promise((resolve) => {
      guardState.activeResolve = resolve;
    });
  }

  // =========================================================================
  // 3. CAPTURE-PHASE CLICK INTERCEPTOR & CLEAN RE-DISPATCH
  // =========================================================================
  function dispatchApprovedClick(btn) {
    const origConfirm = window.confirm;
    guardState.bypassTarget = btn;
    // Prevent a redundant 3rd native browser confirm() right after passing both steps
    window.confirm = () => true;
    try {
      btn.click();
    } finally {
      window.confirm = origConfirm;
      guardState.bypassTarget = null;
    }
  }

  document.addEventListener(
    'click',
    (e) => {
      const btn = e.target?.closest?.('button, [role="button"]');
      if (!btn) return;

      // Allow our approved re-dispatch through untouched
      if (guardState.bypassTarget === btn) return;

      const info = classifyAction(btn);
      if (!info) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      promptDoubleConfirm(info).then((confirmed) => {
        if (confirmed && btn.isConnected) {
          dispatchApprovedClick(btn);
        }
      });
    },
    true
  );

  window.ACTDoubleConfirm = {
    prompt: promptDoubleConfirm
  };
})();
