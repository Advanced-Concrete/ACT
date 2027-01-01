// =========================================================================
// ACT MASTER - TIMEKEEPING UI (timekeeping-ui.js)
// Role-scoped Time Clock (live-only + required verification photos on Clock In
// & End Break for self-clock Crew + Request PTO), Supervisor Crew (live +
// backdated "Clock In At", "Clock Out At", "Switch At", "Start Break At",
// "End Break At") + 80+ Roster Drawer, Kiosk Mode (server-verified SSN-last-4
// PINs via act_verify_kiosk_pin), Weekly Timecards (w/ Admin Verification
// Photo review + Pending PTO Request approvals + Multi-Day PTO 8h/day /
// 40h/wk cap planner), Combined PTO Roster, Daily Field Log (Camera/Gallery
// Photos + Edit/Delete w/ 2-step Double Confirmation), hardwired "Not Listed"
// manual Job & Cost Code inputs, 39 shared Sage standard cost codes, & Setup.
// - Hours-only (zero payroll, zero OT, zero wage rates / dollar amounts)
// - Dark-first ACT styling (Outdoor Light Mode works automatically)
// - Inline wireframe SVGs (100% offline, zero external icon/chart CDNs)
// =========================================================================
(function initACTTimekeepingUI() {
  'use strict';

  // Personal Time Clock: strictly LIVE actions only (no backdating for self-clock crew)
  const SELF_ACTIONS = [
    { id: 'clock_in', label: 'Clock In' },
    { id: 'clock_out', label: 'Clock Out' },
    { id: 'switch', label: 'Switch Job / Code' },
    { id: 'start_break', label: 'Start Break' },
    { id: 'end_break', label: 'End Break' }
  ];

  // Supervisor / PM / Admin Crew Actions: live + after-the-fact ("At...") punches
  const CREW_ACTIONS = [
    { id: 'clock_in', label: 'Clock In' },
    { id: 'clock_in_at', label: 'Clock In At...', isAt: true },
    { id: 'clock_out', label: 'Clock Out' },
    { id: 'clock_out_at', label: 'Clock Out At...', isAt: true },
    { id: 'switch', label: 'Switch Job / Code' },
    { id: 'switch_at', label: 'Switch Job / Code At...', isAt: true },
    { id: 'start_break', label: 'Start Break' },
    { id: 'start_break_at', label: 'Start Break At...', isAt: true },
    { id: 'end_break', label: 'End Break' },
    { id: 'end_break_at', label: 'End Break At...', isAt: true }
  ];

  const ui = {
    isOpen: false,
    activeTab: 'clock', // 'clock' | 'crew' | 'timecards' | 'pto' | 'fieldlog' | 'kiosk' | 'setup'
    weekOffset: 0,

    // Clock & Crew
    clockMenuOpen: false,
    clockFormOpen: false,
    crewMenuOpen: false,
    crewMode: null,
    crewSelected: [],
    crewAtDate: '',
    crewAtTime: '',
    crewDraftHier: null,

    // Roster drawer
    rosterOpen: false,
    rosterSearch: '',
    rosterFilter: 'all',
    rosterDraft: [],

    // Timecards
    tcFilterEmp: 'ALL',
    tcFilterJob: 'ALL',
    tcFilterStatus: 'ALL',
    tcExceptionsOnly: false,
    expandedTcId: null,

    // PTO, Field Log, Kiosk & Setup
    ptoSearch: '',
    logJobFilter: 'ALL',
    logSearch: '',
    logPeriodFilter: 'ALL',
    expandedLogTrailId: null,
    kioskPendingEmpId: '',
    kioskPin: '',
    kioskVerifying: false,
    kioskEmpId: null,
    setupJobSearch: '',
    setupEmpSearch: '',
    wcScopeJobId: 'STANDARD',

    otherObserver: null,
    timerHandle: null,
    doubleConfirmTimer: null,
    punchCameraStream: null
  };

  function E() {
    return window.ACTTimeEngine;
  }

  function notListedId() {
    return E()?.NOT_LISTED_JOB_ID || window.NOT_LISTED_JOB_ID || '__NOT_LISTED__';
  }

  function isCustomId(val) {
    if (E()?.isCustomEntryId) return E().isCustomEntryId(val);
    return typeof val === 'string' && val.startsWith('CUSTOM::');
  }

  function customText(val) {
    if (E()?.getCustomEntryText) return E().getCustomEntryText(val);
    return isCustomId(val) ? val.slice(8).trim() : '';
  }

  function makeCustomId(text) {
    if (E()?.makeCustomEntryId) return E().makeCustomEntryId(text);
    const clean = String(text || '').trim();
    return clean ? `CUSTOM::${clean}` : '';
  }

  function formatCcLabel(cc) {
    if (!cc) return '';
    if (E()?.formatCostCodeLabel) return E().formatCostCodeLabel(cc);
    if (typeof window.formatCostCodeLabel === 'function') return window.formatCostCodeLabel(cc);
    return cc.name || '';
  }

  function sortByName(list) {
    return [...(list || [])].sort((a, b) =>
      String(a?.full_name || '').trim().localeCompare(
        String(b?.full_name || '').trim(),
        undefined,
        { sensitivity: 'base' }
      )
    );
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toast(msg, isWarn = false) {
    if (typeof showSimpleToast === 'function') {
      showSimpleToast(msg, isWarn);
    } else {
      console.log(`[Timekeeping] ${msg}`);
    }
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function getLocalDateStr(d = new Date()) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function getLocalTimeStr(d = new Date()) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatWeekdayShort(isoDateStr) {
    const parts = String(isoDateStr || '').split('-').map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return '';
    const d = new Date(parts[0], parts[1] - 1, parts[2]);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString('en-US', { weekday: 'short' });
  }

  function formatDisplay12h(hhmm) {
    if (!hhmm || !String(hhmm).includes(':')) return hhmm || '';
    const [hRaw, mRaw] = String(hhmm).split(':').map(Number);
    if (!Number.isFinite(hRaw) || !Number.isFinite(mRaw)) return hhmm;
    const ampm = hRaw >= 12 ? 'PM' : 'AM';
    const h12 = hRaw % 12 || 12;
    return `${h12}:${pad2(mRaw)} ${ampm}`;
  }

  function fmtDur(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
  }

  function openPhotoFullScreen(url) {
    if (!url) return;
    if (typeof window.openFullscreenZoom === 'function') {
      window.openFullscreenZoom(url);
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  function stopPunchCameraStream() {
    if (ui.punchCameraStream) {
      try {
        ui.punchCameraStream.getTracks().forEach((t) => t.stop());
      } catch {}
      ui.punchCameraStream = null;
    }
  }

  function roleInfo() {
    const role = E()?.getEffectiveRole?.() || 'crew';
    const isAdmin = role === 'admin';
    const isPm = role === 'pm';
    const isSup = role === 'supervisor';
    const isLead = isAdmin || isPm || isSup;
    const isCrew = !isLead;
    return { role, isAdmin, isPm, isSup, isLead, isCrew };
  }

  function allowedTabs() {
    const r = roleInfo();
    if (E()?.state?.kioskLocked) return ['kiosk'];
    if (r.isAdmin) return ['clock', 'crew', 'timecards', 'pto', 'fieldlog', 'kiosk', 'setup'];
    if (r.isLead) return ['clock', 'crew', 'timecards', 'fieldlog', 'kiosk'];
    return ['clock', 'timecards'];
  }

  function isAtMode(mode) {
    return (
      mode === 'clock_in_at' ||
      mode === 'clock_out_at' ||
      mode === 'switch_at' ||
      mode === 'start_break_at' ||
      mode === 'end_break_at'
    );
  }

  function isEmpEligible(empId, mode) {
    if (!mode) return false;
    const ac = E().state.activeClocks[empId];
    if (mode === 'clock_in' || mode === 'clock_in_at') return !ac;
    if (mode === 'clock_out' || mode === 'clock_out_at') return Boolean(ac);
    if (mode === 'switch' || mode === 'switch_at') return Boolean(ac && !ac.onBreak);
    if (mode === 'start_break' || mode === 'start_break_at') return Boolean(ac && !ac.onBreak);
    if (mode === 'end_break' || mode === 'end_break_at') return Boolean(ac && ac.onBreak);
    return false;
  }

  function statusBadgeCls(status) {
    if (status === 'Locked') return 'bg-slate-700 text-slate-200 border-slate-600';
    if (status === 'Approved') return 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40';
    if (status === 'Signed') return 'bg-sky-500/20 text-sky-300 border-sky-500/40';
    if (status === 'Requested') return 'bg-violet-500/20 text-violet-300 border-violet-500/40';
    if (status === 'Needs Review') return 'bg-rose-500/20 text-rose-300 border-rose-500/50';
    return 'bg-amber-500/20 text-amber-300 border-amber-500/40';
  }

  // =========================================================================
  // 1. STYLES & DOM SHELL INJECTION
  // =========================================================================
  function injectStyles() {
    if (document.getElementById('actTkStyles')) return;
    const st = document.createElement('style');
    st.id = 'actTkStyles';
    st.textContent = `
      .tk-mono { font-variant-numeric: tabular-nums; }
      canvas.tk-sig-pad { touch-action: none; cursor: crosshair; }
      body.act-kiosk-locked > header { display: none !important; }
      body.act-kiosk-locked #viewTimekeeping { top: 0 !important; z-index: 60 !important; }
      body.act-kiosk-locked.act-login-visible #viewTimekeeping { z-index: 20 !important; }
    `;
    document.head.appendChild(st);
  }

  function syncLoginOverlayFlag() {
    const loginEl = document.getElementById('loginScreen');
    const loginVisible = Boolean(loginEl && !loginEl.classList.contains('hidden'));
    document.body.classList.toggle('act-login-visible', loginVisible);
  }

  function positionView() {
    const view = document.getElementById('viewTimekeeping');
    if (!view) return;
    if (E()?.state?.kioskLocked) {
      view.style.top = '0px';
      return;
    }
    const header = document.querySelector('body > header');
    const topPx = header ? Math.round(header.getBoundingClientRect().height) : 52;
    view.style.top = `${topPx}px`;
  }

  function ensureShellDom() {
    injectStyles();
    syncLoginOverlayFlag();

    const loginEl = document.getElementById('loginScreen');
    if (loginEl && !ui.loginObserver) {
      ui.loginObserver = new MutationObserver(syncLoginOverlayFlag);
      ui.loginObserver.observe(loginEl, { attributes: true, attributeFilter: ['class'] });
    }

    let view = document.getElementById('viewTimekeeping');
    if (!view) {
      const host = document.getElementById('viewOtherModule') || document.body;
      view = document.createElement('div');
      view.id = 'viewTimekeeping';
      view.className = 'hidden fixed inset-x-0 bottom-0 z-30 bg-slate-950 text-slate-100 flex flex-col overflow-hidden';
      view.style.paddingBottom = 'env(safe-area-inset-bottom, 0px)';
      view.innerHTML = `
        <div id="tkTabsBar" class="shrink-0 bg-slate-900 border-b border-slate-800 px-2.5 py-1.5"></div>
        <div id="tkBody" class="flex-1 min-h-0 overflow-y-auto custom-scroll p-3 pb-8"></div>
      `;
      host.appendChild(view);

      view.addEventListener('click', handleViewClick);
      view.addEventListener('change', handleViewChange);
      view.addEventListener('input', handleViewInput);

      window.addEventListener('resize', () => {
        if (ui.isOpen) positionView();
      });

      if (host.id === 'viewOtherModule' && !ui.otherObserver) {
        ui.otherObserver = new MutationObserver(() => {
          if (host.classList.contains('hidden') && ui.isOpen && !E()?.state?.kioskLocked) {
            closeTimekeepingView();
          }
        });
        ui.otherObserver.observe(host, { attributes: true, attributeFilter: ['class'] });
      }
    }

    if (!document.getElementById('tkModalBackdrop')) {
      const modal = document.createElement('div');
      modal.id = 'tkModalBackdrop';
      modal.className = 'hidden fixed inset-0 z-[85] bg-slate-950/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4';
      modal.innerHTML = `
        <div id="tkModalCard" class="w-full max-w-lg rounded-t-3xl sm:rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl overflow-hidden text-slate-100 max-h-[90dvh] flex flex-col">
          <div class="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-2 shrink-0">
            <h3 id="tkModalTitle" class="text-sm font-extrabold text-white truncate">Modal</h3>
            <button id="tkModalCloseBtn" type="button" aria-label="Close"
              class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-lg leading-none text-slate-300 shrink-0">&times;</button>
          </div>
          <div id="tkModalBody" class="p-4 overflow-y-auto custom-scroll space-y-3.5 text-xs"></div>
          <div id="tkModalFooter" class="px-4 py-3 border-t border-slate-800 bg-slate-950/60 flex items-center justify-end gap-2 shrink-0"></div>
        </div>
      `;
      document.body.appendChild(modal);
      modal.addEventListener('click', (e) => {
        if (e.target === modal) closeModal();
      });
      document.getElementById('tkModalCloseBtn').onclick = closeModal;
      modal.addEventListener('change', handleHierarchyChange);
    }

    if (!document.getElementById('tkRosterDrawer')) {
      const bd = document.createElement('div');
      bd.id = 'tkRosterBackdrop';
      bd.className = 'hidden fixed inset-0 z-[82] bg-slate-950/75 backdrop-blur-sm';
      bd.onclick = closeRosterDrawer;
      document.body.appendChild(bd);

      const dr = document.createElement('aside');
      dr.id = 'tkRosterDrawer';
      dr.className = 'hidden fixed top-0 right-0 bottom-0 z-[83] w-full max-w-md bg-slate-900 border-l border-slate-700 shadow-2xl flex flex-col text-slate-100';
      dr.innerHTML = `
        <div class="px-4 py-3.5 border-b border-slate-800 flex items-center justify-between shrink-0">
          <div>
            <h3 class="text-sm font-extrabold text-white">Company Roster</h3>
            <p id="tkRosterSub" class="text-[11px] text-slate-400">Pick employees for your Supervisor Crew view</p>
          </div>
          <button id="tkRosterCloseBtn" type="button" aria-label="Close"
            class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-lg leading-none text-slate-300">&times;</button>
        </div>
        <div class="p-3 border-b border-slate-800 bg-slate-950/60 space-y-2 shrink-0">
          <input id="tkRosterSearch" type="search" placeholder="Search employee by name or Sage ID..."
            class="w-full h-9 px-3 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white focus:outline-none focus:border-sky-500" />
          <div class="flex items-center justify-between text-[11px]">
            <div class="flex items-center gap-1.5">
              <button type="button" data-tk-rfilter="all" class="tk-rf-btn px-2.5 py-1 rounded-lg font-bold">All</button>
              <button type="button" data-tk-rfilter="selected" class="tk-rf-btn px-2.5 py-1 rounded-lg font-bold">Selected</button>
              <button type="button" data-tk-rfilter="active" class="tk-rf-btn px-2.5 py-1 rounded-lg font-bold">On Clock</button>
            </div>
            <button id="tkRosterClearBtn" type="button" class="font-bold text-rose-400 hover:text-rose-300">Clear All</button>
          </div>
        </div>
        <div id="tkRosterList" class="flex-1 overflow-y-auto custom-scroll divide-y divide-slate-800 px-2.5 py-1.5"></div>
        <div class="px-4 py-3 border-t border-slate-800 bg-slate-950/80 flex items-center justify-between gap-2 shrink-0">
          <span id="tkRosterSummary" class="text-xs font-bold text-slate-300">0 selected</span>
          <div class="flex items-center gap-2">
            <button id="tkRosterCancelBtn" type="button" class="h-9 px-3.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-300">Cancel</button>
            <button id="tkRosterSaveBtn" type="button" class="h-9 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-xs font-extrabold text-white">Save Crew</button>
          </div>
        </div>
      `;
      document.body.appendChild(dr);

      document.getElementById('tkRosterCloseBtn').onclick = closeRosterDrawer;
      document.getElementById('tkRosterCancelBtn').onclick = closeRosterDrawer;
      document.getElementById('tkRosterClearBtn').onclick = () => {
        ui.rosterDraft = [];
        renderRosterList();
      };
      document.getElementById('tkRosterSearch').oninput = (e) => {
        ui.rosterSearch = e.target.value;
        renderRosterList();
      };
      dr.querySelectorAll('[data-tk-rfilter]').forEach((b) => {
        b.onclick = () => {
          ui.rosterFilter = b.getAttribute('data-tk-rfilter');
          renderRosterList();
        };
      });
      document.getElementById('tkRosterList').addEventListener('click', (e) => {
        const row = e.target.closest('[data-tk-remp]');
        if (!row) return;
        const id = row.getAttribute('data-tk-remp');
        const idx = ui.rosterDraft.indexOf(id);
        if (idx === -1) ui.rosterDraft.push(id);
        else ui.rosterDraft.splice(idx, 1);
        renderRosterList();
      });
      document.getElementById('tkRosterSaveBtn').onclick = async () => {
        const supId = E().getActiveEmployee()?.id;
        if (!supId) return;
        await E().saveSupervisorCrew(supId, ui.rosterDraft);
        ui.crewSelected = [];
        closeRosterDrawer();
        toast(`Saved crew roster (${ui.rosterDraft.length} employees)`, false);
        renderBody();
      };
    }

    return view;
  }

  // =========================================================================
  // 2. MODAL, DOUBLE CONFIRMATION, LIVE PUNCH CAMERA & PHOTO PICKER HELPERS
  // =========================================================================
  let _tkModalEpoch = 0;
  let _tkKioskSignOffTimer = null;

  function openModal({ title, bodyHtml, footerHtml = '', borderCls = 'border border-slate-700' }) {
    ensureShellDom();
    _tkModalEpoch += 1;
    ui.resumePunchCameraFn = null;
    if (_tkKioskSignOffTimer) {
      clearTimeout(_tkKioskSignOffTimer);
      _tkKioskSignOffTimer = null;
    }
    stopPunchCameraStream();
    const card = document.getElementById('tkModalCard');
    if (card) {
      card.className = `w-full max-w-lg rounded-t-3xl sm:rounded-2xl bg-slate-900 ${borderCls} shadow-2xl overflow-hidden text-slate-100 max-h-[90dvh] flex flex-col`;
    }
    document.getElementById('tkModalTitle').textContent = title;
    document.getElementById('tkModalBody').innerHTML = bodyHtml;
    document.getElementById('tkModalFooter').innerHTML = footerHtml;
    document.getElementById('tkModalBackdrop').classList.remove('hidden');
  }

  function closeModal() {
    _tkModalEpoch += 1;
    ui.resumePunchCameraFn = null;
    if (_tkKioskSignOffTimer) {
      clearTimeout(_tkKioskSignOffTimer);
      _tkKioskSignOffTimer = null;
    }
    stopPunchCameraStream();
    if (ui.doubleConfirmTimer) {
      clearTimeout(ui.doubleConfirmTimer);
      ui.doubleConfirmTimer = null;
    }
    document.getElementById('tkModalBackdrop')?.classList.add('hidden');
  }

  function confirmModal({ title, message, confirmLabel = 'Confirm', danger = false, onConfirm }) {
    openModal({
      title,
      bodyHtml: `<p class="text-xs text-slate-300 leading-relaxed">${esc(message)}</p>`,
      footerHtml: `
        <button id="tkConfCancel" type="button" class="h-9 px-3.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-300">Cancel</button>
        <button id="tkConfOk" type="button" class="h-9 px-4 rounded-xl text-xs font-extrabold ${
          danger ? 'bg-rose-600 hover:bg-rose-500 text-white' : 'bg-sky-600 hover:bg-sky-500 text-white'
        }">${esc(confirmLabel)}</button>
      `
    });
    let confirmed = false;
    document.getElementById('tkConfCancel').onclick = closeModal;
    document.getElementById('tkConfOk').onclick = async (ev) => {
      if (confirmed) return;
      confirmed = true;
      const okBtn = ev?.currentTarget || document.getElementById('tkConfOk');
      if (okBtn) okBtn.disabled = true;
      closeModal();
      await onConfirm();
    };
  }

  // Dedicated 2-Step Double Confirmation (Step 1 of 2 -> Step 2 of 2 w/ 350ms tap guard)
  function doubleConfirmModal({
    step1Title,
    step2Title = 'Final Confirmation',
    entityLabel = 'Daily Field Log',
    itemSummary = '',
    itemDetail = '',
    step1Message,
    step2Message,
    finalLabel = 'Confirm',
    danger = false,
    onConfirm
  }) {
    const renderStep = (step) => {
      if (ui.doubleConfirmTimer) {
        clearTimeout(ui.doubleConfirmTimer);
        ui.doubleConfirmTimer = null;
      }
      const isStep2 = step === 2;
      const badgeCls = danger
        ? (isStep2 ? 'bg-rose-600 text-white border-rose-400' : 'bg-rose-500/20 text-rose-300 border-rose-500/40')
        : (isStep2 ? 'bg-amber-500 text-slate-950 border-amber-400' : 'bg-amber-500/20 text-amber-300 border-amber-500/40');
      const borderCls = isStep2
        ? (danger ? 'border-2 border-rose-500' : 'border-2 border-amber-500')
        : 'border border-slate-700';

      openModal({
        title: isStep2 ? step2Title : step1Title,
        borderCls,
        bodyHtml: `
          <div class="flex items-center gap-2">
            <span class="px-2 py-0.5 rounded border text-[10px] font-extrabold uppercase tracking-wider ${badgeCls}">
              Step ${step} of 2
            </span>
          </div>
          ${itemSummary ? `
            <div class="rounded-xl bg-slate-950 border border-slate-800 px-3 py-2.5 space-y-0.5">
              <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">${esc(entityLabel)}</div>
              <div class="text-xs font-extrabold text-white break-words">${esc(itemSummary)}</div>
              ${itemDetail ? `<div class="text-[11px] text-slate-400 break-words pt-0.5">${esc(itemDetail)}</div>` : ''}
            </div>
          ` : ''}
          <p class="text-xs text-slate-300 leading-relaxed">${isStep2 ? step2Message : step1Message}</p>
        `,
        footerHtml: `
          <button id="tkDcCancel" type="button" class="h-10 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-200">
            Cancel
          </button>
          <button id="tkDcNext" type="button" ${isStep2 ? 'disabled' : ''}
            class="h-10 px-4 rounded-xl text-xs font-extrabold transition disabled:opacity-50 ${
              isStep2
                ? (danger ? 'bg-rose-600 hover:bg-rose-500 text-white' : 'bg-amber-500 hover:bg-amber-400 text-slate-950')
                : (danger ? 'bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/50 text-rose-200' : 'bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/50 text-amber-200')
            }">
            ${isStep2 ? esc(finalLabel) : 'Continue →'}
          </button>
        `
      });

      document.getElementById('tkDcCancel').onclick = closeModal;
      const nextBtn = document.getElementById('tkDcNext');
      if (!isStep2) {
        nextBtn.onclick = () => renderStep(2);
      } else {
        ui.doubleConfirmTimer = setTimeout(() => {
          ui.doubleConfirmTimer = null;
          if (nextBtn) nextBtn.disabled = false;
        }, 350);
        nextBtn.onclick = async () => {
          closeModal();
          await onConfirm();
        };
      }
    };

    renderStep(1);
  }

  // Live Front-Camera Punch Verification Modal (Self-Clock Crew & Kiosk)
  function openPunchPhotoModal({
    title = 'Photo Verification Required',
    subtitle = 'Take a live photo to complete your punch.',
    confirmLabel = 'Confirm Punch',
    kind = 'clock_in',
    onCaptured
  }) {
    let capturedPhoto = null;
    let usingLiveStream = false;
    let modalClosed = false;

    openModal({
      title,
      bodyHtml: `
        <p class="text-xs text-slate-300">${esc(subtitle)}</p>

        <div class="relative w-full aspect-[4/3] rounded-2xl overflow-hidden bg-black border border-slate-700 flex items-center justify-center">
          <video id="tkPunchVideo" autoplay playsinline muted class="w-full h-full object-cover scale-x-[-1] hidden"></video>
          <img id="tkPunchImg" alt="Verification preview" class="w-full h-full object-cover hidden" />
          <div id="tkPunchCamStatus" class="p-4 text-center space-y-2.5">
            <div class="text-xs font-bold text-slate-300">Starting camera...</div>
          </div>
        </div>

        <input id="tkPunchNativeInput" type="file" accept="image/*" capture="user" class="hidden" />
        <div id="tkPunchFallbackBar" class="text-center">
          <button id="tkPunchNativeBtn" type="button"
            class="h-10 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold inline-flex items-center gap-2">
            <svg class="w-4 h-4 shrink-0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"/>
              <path stroke-linecap="round" stroke-linejoin="round" d="M15 13a3 3 0 11-6 0 3 3 0 016 0z"/>
            </svg>
            <span>Use Device Camera</span>
          </button>
        </div>
      `,
      footerHtml: `
        <button id="tkPunchCancel" type="button" class="h-10 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-300">Cancel</button>
        <button id="tkPunchRetake" type="button" class="hidden h-10 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600 text-xs font-bold text-white">Retake</button>
        <button id="tkPunchSnap" type="button" disabled class="h-10 px-5 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-45 text-white text-xs font-extrabold">Take Photo</button>
        <button id="tkPunchSubmit" type="button" class="hidden h-10 px-5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold">${esc(confirmLabel)}</button>
      `
    });

    const myModalEpoch = _tkModalEpoch;

    const videoEl = document.getElementById('tkPunchVideo');
    const imgEl = document.getElementById('tkPunchImg');
    const statusEl = document.getElementById('tkPunchCamStatus');
    const fallbackBar = document.getElementById('tkPunchFallbackBar');
    const nativeInput = document.getElementById('tkPunchNativeInput');
    const nativeBtn = document.getElementById('tkPunchNativeBtn');
    const cancelBtn = document.getElementById('tkPunchCancel');
    const retakeBtn = document.getElementById('tkPunchRetake');
    const snapBtn = document.getElementById('tkPunchSnap');
    const submitBtn = document.getElementById('tkPunchSubmit');

    const releaseVideo = () => {
      stopPunchCameraStream();
      try {
        if (videoEl) {
          videoEl.pause();
          videoEl.srcObject = null;
        }
      } catch {}
    };

    const showCapturedState = (photoObj) => {
      capturedPhoto = photoObj;
      releaseVideo();
      videoEl.classList.add('hidden');
      statusEl.classList.add('hidden');
      fallbackBar.classList.add('hidden');
      imgEl.src = photoObj.url;
      imgEl.classList.remove('hidden');
      snapBtn.classList.add('hidden');
      retakeBtn.classList.remove('hidden');
      submitBtn.classList.remove('hidden');
      submitBtn.disabled = false;
    };

    const showFallbackState = (reasonText) => {
      usingLiveStream = false;
      releaseVideo();
      videoEl.classList.add('hidden');
      imgEl.classList.add('hidden');
      statusEl.innerHTML = `<div class="text-xs font-semibold text-slate-300">${esc(reasonText)}</div>`;
      statusEl.classList.remove('hidden');
      fallbackBar.classList.remove('hidden');
      snapBtn.classList.add('hidden');
      retakeBtn.classList.add('hidden');
      submitBtn.classList.add('hidden');
    };

    const waitForVideoReady = (timeoutMs = 5000) => new Promise((resolve, reject) => {
      if (videoEl.readyState >= 2 && videoEl.videoWidth > 0) return resolve();
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        videoEl.removeEventListener('loadeddata', onReady);
        videoEl.removeEventListener('canplay', onReady);
        if (err) reject(err);
        else resolve();
      };
      const onReady = () => {
        if (videoEl.readyState >= 2 && videoEl.videoWidth > 0) done(null);
      };
      const t = setTimeout(() => {
        if (videoEl.videoWidth > 0) done(null);
        else done(new Error('Camera video stream timed out'));
      }, timeoutMs);
      videoEl.addEventListener('loadeddata', onReady);
      videoEl.addEventListener('canplay', onReady);
    });

    const startLiveCamera = async () => {
      const mySerial = (startLiveCamera._serial = (startLiveCamera._serial || 0) + 1);
      releaseVideo();
      capturedPhoto = null;
      imgEl.classList.add('hidden');
      fallbackBar.classList.remove('hidden');
      retakeBtn.classList.add('hidden');
      submitBtn.classList.add('hidden');
      snapBtn.classList.remove('hidden');
      snapBtn.disabled = true;
      statusEl.innerHTML = `<div class="text-xs font-bold text-slate-300 animate-pulse">Starting front camera...</div>`;
      statusEl.classList.remove('hidden');

      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        showFallbackState('Tap below to take your verification photo using the device camera.');
        return;
      }

      const isAborted = () => (
        modalClosed ||
        myModalEpoch !== _tkModalEpoch ||
        mySerial !== startLiveCamera._serial ||
        document.getElementById('tkModalBackdrop')?.classList.contains('hidden')
      );

      let timeoutId = null;
      let timedOut = false;
      // Attach track cleanup directly to getUserMedia so slow OS permission grants after timeout/close never leak camera hardware
      const mediaPromise = navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 960 }, height: { ideal: 720 } },
        audio: false
      }).then((stream) => {
        if (timedOut || isAborted()) {
          try { stream.getTracks().forEach((t) => t.stop()); } catch {}
          return null;
        }
        return stream;
      });
      mediaPromise.catch(() => {});

      try {
        const stream = await Promise.race([
          mediaPromise,
          new Promise((_, reject) => {
            timeoutId = setTimeout(() => {
              timedOut = true;
              reject(new Error('Camera start timed out'));
            }, 8000);
          })
        ]);
        clearTimeout(timeoutId);
        if (!stream || isAborted()) {
          if (stream) { try { stream.getTracks().forEach((t) => t.stop()); } catch {} }
          return;
        }
        ui.punchCameraStream = stream;
        try {
          stream.getVideoTracks().forEach((trk) => {
            trk.onended = () => {
              if (!isAborted() && ui.punchCameraStream === stream && usingLiveStream && !capturedPhoto) {
                showFallbackState('Camera stream interrupted. Tap below to take a live photo.');
              }
            };
          });
        } catch {}
        usingLiveStream = true;
        videoEl.srcObject = stream;
        await videoEl.play();
        await waitForVideoReady(5000);
        if (isAborted()) {
          releaseVideo();
          return;
        }
        statusEl.classList.add('hidden');
        videoEl.classList.remove('hidden');
        snapBtn.disabled = false;
      } catch {
        clearTimeout(timeoutId);
        if (!isAborted()) {
          showFallbackState('Camera preview unavailable. Tap below to take a live photo.');
        }
      }
    };

    cancelBtn.onclick = () => {
      modalClosed = true;
      ui.resumePunchCameraFn = null;
      releaseVideo();
      closeModal();
    };

    snapBtn.onclick = async () => {
      if (!usingLiveStream || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
        return toast('Camera is still focusing — please wait a moment or use Device Camera.', true);
      }
      snapBtn.disabled = true;
      const canvas = document.createElement('canvas');
      try {
        const maxDim = 960;
        let w = videoEl.videoWidth;
        let h = videoEl.videoHeight;
        if (w > maxDim || h > maxDim) {
          if (w >= h) { h = Math.max(1, Math.round((h * maxDim) / w)); w = maxDim; }
          else { w = Math.max(1, Math.round((w * maxDim) / h)); h = maxDim; }
        }
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          toast('Camera capture failed on this device. Please tap Use Device Camera.', true);
          return;
        }
        ctx.drawImage(videoEl, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
        if (!dataUrl || dataUrl === 'data:,') {
          toast('Captured photo was blank. Please try again or use Device Camera.', true);
          return;
        }
        const photoObj = await E().compressPunchPhoto(dataUrl, kind);
        if (photoObj) showCapturedState(photoObj);
      } catch (err) {
        toast(`Could not capture photo: ${err?.message || 'Unknown error'}`, true);
      } finally {
        canvas.width = 0;
        canvas.height = 0;
        if (!capturedPhoto) snapBtn.disabled = false;
      }
    };

    if (nativeBtn && nativeInput) {
      nativeBtn.onclick = () => nativeInput.click();
      nativeInput.onchange = async (e) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        try {
          const photoObj = await E().compressPunchPhoto(file, kind);
          if (photoObj) showCapturedState(photoObj);
        } catch (err) {
          toast(`Could not read photo: ${err.message}`, true);
        }
      };
    }

    retakeBtn.onclick = () => {
      if (usingLiveStream) startLiveCamera();
      else nativeInput?.click();
    };

    submitBtn.onclick = async () => {
      if (submitBtn.disabled) return;
      if (!capturedPhoto) return toast('Take a verification photo first.', true);
      const chosen = { ...capturedPhoto };
      submitBtn.disabled = true;
      modalClosed = true;
      ui.resumePunchCameraFn = null;
      releaseVideo();
      closeModal();
      await onCaptured(chosen);
    };

    ui.resumePunchCameraFn = () => {
      if (modalClosed || myModalEpoch !== _tkModalEpoch || capturedPhoto || !usingLiveStream) {
        if (myModalEpoch !== _tkModalEpoch) ui.resumePunchCameraFn = null;
        return;
      }
      if (document.getElementById('tkModalBackdrop')?.classList.contains('hidden')) {
        ui.resumePunchCameraFn = null;
        return;
      }
      if (!ui.punchCameraStream) {
        startLiveCamera();
      }
    };

    startLiveCamera();
  }

  // Reusable Daily Log Photo Picker (Native Camera + Device Gallery)
  function buildDailyLogPhotoSectionHtml(prefix) {
    return `
      <div class="rounded-xl bg-slate-950/80 border border-slate-800 p-3 space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <span class="text-[11px] font-bold text-slate-300">Jobsite Photos <span class="text-slate-500 font-normal">(Optional)</span></span>
          <span id="${prefix}PhotoCount" class="text-[10px] font-mono text-slate-400">0 attached</span>
        </div>

        <input id="${prefix}CamInput" type="file" accept="image/*" capture="environment" class="hidden" />
        <input id="${prefix}GalInput" type="file" accept="image/*,.heic,.heif" multiple class="hidden" />

        <div class="grid grid-cols-2 gap-2">
          <button id="${prefix}CamBtn" type="button"
            class="h-9 px-3 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-300 text-xs font-bold flex items-center justify-center gap-1.5 transition">
            <svg class="w-4 h-4 shrink-0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"/>
              <path stroke-linecap="round" stroke-linejoin="round" d="M15 13a3 3 0 11-6 0 3 3 0 016 0z"/>
            </svg>
            <span>Take Photo</span>
          </button>
          <button id="${prefix}GalBtn" type="button"
            class="h-9 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-bold flex items-center justify-center gap-1.5 transition">
            <svg class="w-4 h-4 shrink-0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"/>
            </svg>
            <span>Upload Photos</span>
          </button>
        </div>

        <div id="${prefix}PhotoBusy" class="hidden text-[11px] font-semibold text-sky-300 animate-pulse">
          Optimizing photo(s) for upload...
        </div>
        <div id="${prefix}PhotoGrid" class="hidden grid grid-cols-3 sm:grid-cols-4 gap-2 pt-1"></div>
      </div>
    `;
  }

  function wireDailyLogPhotoPicker(prefix, initialPhotos = []) {
    const photos = E().normalizeDailyLogPhotos ? E().normalizeDailyLogPhotos(initialPhotos) : [];
    let busyCount = 0;

    const camInput = document.getElementById(`${prefix}CamInput`);
    const galInput = document.getElementById(`${prefix}GalInput`);
    const camBtn = document.getElementById(`${prefix}CamBtn`);
    const galBtn = document.getElementById(`${prefix}GalBtn`);
    const busyEl = document.getElementById(`${prefix}PhotoBusy`);
    const gridEl = document.getElementById(`${prefix}PhotoGrid`);
    const countEl = document.getElementById(`${prefix}PhotoCount`);

    const renderGrid = () => {
      if (countEl) {
        countEl.textContent = `${photos.length} attached`;
      }
      if (!gridEl) return;
      if (photos.length === 0) {
        gridEl.classList.add('hidden');
        gridEl.innerHTML = '';
        return;
      }
      gridEl.classList.remove('hidden');
      gridEl.innerHTML = photos.map((ph, idx) => {
        const imgAttr = typeof window.actBuildPrivateImgAttr === 'function'
          ? window.actBuildPrivateImgAttr(ph.url)
          : `src="${esc(ph.url)}"`;
        return `
        <div class="relative group aspect-square rounded-xl overflow-hidden bg-slate-900 border border-slate-700">
          <img ${imgAttr} alt="Jobsite photo ${idx + 1}" data-tk-preview-idx="${idx}"
            class="w-full h-full object-cover cursor-pointer" />
          ${ph.url.startsWith('data:') ? `<span class="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-sky-600/90 text-[9px] font-bold text-white pointer-events-none">New</span>` : ''}
          <button type="button" data-tk-rm-photo="${esc(ph.id)}" aria-label="Remove photo"
            class="absolute top-1 right-1 w-6 h-6 rounded-full bg-slate-950/85 hover:bg-rose-600 text-white border border-slate-600 text-xs font-extrabold flex items-center justify-center shadow">
            &times;
          </button>
        </div>
      `;
      }).join('');
    };

    const handleFiles = async (fileList) => {
      const files = Array.from(fileList || []).filter((f) =>
        f && (f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name || ''))
      );
      if (files.length === 0) return;

      busyCount += 1;
      busyEl?.classList.remove('hidden');
      try {
        for (const file of files) {
          const compressed = await E().compressPhotoFile(file);
          if (compressed) photos.push(compressed);
        }
      } catch (err) {
        toast(`Could not process photo: ${err.message}`, true);
      } finally {
        busyCount = Math.max(0, busyCount - 1);
        if (busyCount === 0) busyEl?.classList.add('hidden');
        renderGrid();
      }
    };

    if (camBtn && camInput) {
      camBtn.onclick = () => camInput.click();
      camInput.onchange = async (e) => {
        const picked = e.target.files;
        await handleFiles(picked);
        e.target.value = '';
      };
    }

    if (galBtn && galInput) {
      galBtn.onclick = () => galInput.click();
      galInput.onchange = async (e) => {
        const picked = e.target.files;
        await handleFiles(picked);
        e.target.value = '';
      };
    }

    if (gridEl) {
      gridEl.onclick = (e) => {
        const rmBtn = e.target.closest('[data-tk-rm-photo]');
        if (rmBtn) {
          const phId = rmBtn.getAttribute('data-tk-rm-photo');
          const idx = photos.findIndex((p) => p.id === phId);
          if (idx >= 0) {
            photos.splice(idx, 1);
            renderGrid();
          }
          return;
        }
        const img = e.target.closest('[data-tk-preview-idx]');
        if (img) {
          const idx = parseInt(img.getAttribute('data-tk-preview-idx'), 10);
          if (photos[idx]?.url) openPhotoFullScreen(photos[idx].url);
        }
      };
    }

    renderGrid();
    return {
      getPhotos: () => photos.map((p) => ({ ...p })),
      isBusy: () => busyCount > 0
    };
  }

  // Reusable Multi-Day / Single-Day PTO Preview Card (8h/day default net of Reg, 40h/wk cap)
  function renderPtoPlanSummaryHtml(plan) {
    if (!plan || !plan.ok) {
      return `<div class="p-3 rounded-xl bg-rose-500/15 border border-rose-500/40 text-xs font-semibold text-rose-200">${esc(plan?.error || 'Select valid PTO dates.')}</div>`;
    }

    const rowsHtml = plan.days.map((d) => {
      const wd = formatWeekdayShort(d.date);
      let detail = d.existingDayTotal > 0 ? `Already logged: ${d.existingDayTotal.toFixed(2)}h` : 'No hours logged';
      if (d.cappedByWeek) {
        detail += ` • Capped at 40h/wk`;
      } else if (d.plannedHours <= 0 && d.existingDayTotal >= 8) {
        detail += ` • 8h daily max met`;
      }

      const hrsCls = d.plannedHours > 0
        ? (d.cappedByWeek ? 'text-amber-300' : 'text-emerald-400')
        : 'text-slate-500';

      return `
        <div class="px-3 py-2 flex items-center justify-between gap-2 text-[11px]">
          <div class="min-w-0">
            <span class="font-bold text-white">${esc(wd ? `${wd} ${d.date}` : d.date)}</span>
            <span class="block text-[10px] ${d.cappedByWeek ? 'text-amber-300 font-semibold' : 'text-slate-400'}">${esc(detail)}</span>
          </div>
          <div class="text-right shrink-0">
            <div class="font-mono font-extrabold ${hrsCls}">+${d.plannedHours.toFixed(2)}h PTO</div>
            <div class="text-[9px] font-mono text-slate-500">Wk ${d.weekCombinedAfter.toFixed(2)}/40h</div>
          </div>
        </div>
      `;
    }).join('');

    return `
      <div class="rounded-xl bg-slate-950 border border-slate-800 overflow-hidden">
        <div class="px-3 py-2 bg-slate-900/90 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span class="font-extrabold text-white">
            Total PTO: <span class="font-mono text-emerald-400">${plan.totalPlannedHours.toFixed(2)}h</span>
            <span class="text-slate-400 font-normal">(${plan.billableDayCount} day${plan.billableDayCount === 1 ? '' : 's'})</span>
          </span>
          <span class="font-mono text-[10px] ${plan.exceedsBalance ? 'text-amber-300 font-bold' : 'text-slate-400'}">
            Avail: ${plan.availablePto.toFixed(2)}h
          </span>
        </div>
        <div class="divide-y divide-slate-800/80 max-h-44 overflow-y-auto custom-scroll">
          ${rowsHtml}
        </div>
        ${plan.anyCappedByWeek ? `
          <div class="px-3 py-2 bg-amber-500/15 border-t border-amber-500/30 text-[10px] font-semibold text-amber-200">
            Trimmed ${plan.totalTrimmedByCap.toFixed(2)}h to stay within the 40.00h combined weekly limit (Regular + PTO).
          </div>
        ` : ''}
        ${plan.exceedsBalance ? `
          <div class="px-3 py-2 bg-rose-500/15 border-t border-rose-500/30 text-[10px] font-semibold text-rose-200">
            Note: Planned PTO (${plan.totalPlannedHours.toFixed(2)}h) exceeds current available balance (${plan.availablePto.toFixed(2)}h).
          </div>
        ` : ''}
      </div>
    `;
  }

  function openRosterDrawer() {
    ensureShellDom();
    ui.rosterOpen = true;
    ui.rosterSearch = '';
    ui.rosterFilter = 'all';
    ui.rosterDraft = E().getSupervisorCrewIds().slice();
    const inp = document.getElementById('tkRosterSearch');
    if (inp) inp.value = '';
    document.getElementById('tkRosterBackdrop').classList.remove('hidden');
    document.getElementById('tkRosterDrawer').classList.remove('hidden');
    renderRosterList();
  }

  function closeRosterDrawer() {
    ui.rosterOpen = false;
    document.getElementById('tkRosterBackdrop')?.classList.add('hidden');
    document.getElementById('tkRosterDrawer')?.classList.add('hidden');
  }

  function renderRosterList() {
    const listEl = document.getElementById('tkRosterList');
    if (!listEl) return;
    const allActive = sortByName(E().getEmployees(true));
    const q = (ui.rosterSearch || '').trim().toLowerCase();

    document.querySelectorAll('.tk-rf-btn').forEach((b) => {
      const on = b.getAttribute('data-tk-rfilter') === ui.rosterFilter;
      b.className = on
        ? 'tk-rf-btn px-2.5 py-1 rounded-lg font-bold bg-sky-500 text-slate-950'
        : 'tk-rf-btn px-2.5 py-1 rounded-lg font-bold bg-slate-800 text-slate-300 border border-slate-700';
    });

    const filtered = allActive.filter((emp) => {
      if (q && !`${emp.full_name} ${emp.sage_emp_id || ''}`.toLowerCase().includes(q)) return false;
      if (ui.rosterFilter === 'selected' && !ui.rosterDraft.includes(emp.id)) return false;
      if (ui.rosterFilter === 'active' && !E().state.activeClocks[emp.id]) return false;
      return true;
    });

    const sub = document.getElementById('tkRosterSub');
    if (sub) sub.textContent = `${allActive.length} active employees in roster`;
    const sum = document.getElementById('tkRosterSummary');
    if (sum) sum.textContent = `${ui.rosterDraft.length} selected`;

    listEl.innerHTML = filtered.length === 0
      ? `<div class="py-8 text-center text-xs text-slate-500">No employees match your filter.</div>`
      : filtered.map((emp) => {
          const checked = ui.rosterDraft.includes(emp.id);
          const onClock = Boolean(E().state.activeClocks[emp.id]);
          return `
            <div data-tk-remp="${esc(emp.id)}"
              class="flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl cursor-pointer transition ${
                checked ? 'bg-sky-500/15' : 'hover:bg-slate-800/70'
              }">
              <div class="flex items-center gap-2.5 min-w-0">
                <span class="w-2 h-2 rounded-full shrink-0 ${onClock ? 'bg-emerald-400' : 'bg-slate-600'}"></span>
                <div class="min-w-0">
                  <div class="text-xs font-bold text-white truncate">${esc(emp.full_name)}</div>
                  <div class="text-[10px] text-slate-400">${esc(emp.sage_emp_id ? `#${emp.sage_emp_id} • ` : '')}${esc(E().getEmployeeRole(emp))}</div>
                </div>
              </div>
              <input type="checkbox" ${checked ? 'checked' : ''} class="w-4 h-4 accent-sky-500 pointer-events-none shrink-0" />
            </div>
          `;
        }).join('');
  }

  // =========================================================================
  // 3. SHARED HIERARCHY PICKER: JOB (W/ "NOT LISTED") -> PW CLASS -> COST CODE
  // =========================================================================
  function renderHierarchyFields(prefix, selectedJobId = '', selectedWcId = '', selectedCcId = '') {
    const nlId = notListedId();
    const activeJobs = E().getJobs(false);
    const jobs = [...activeJobs];
    const isNotListed = selectedJobId === nlId || isCustomId(selectedJobId) || (!selectedJobId && jobs.length === 0);
    if (!isNotListed && selectedJobId && !jobs.some((j) => j.id === selectedJobId)) {
      const inactiveJob = E().findJob(selectedJobId);
      if (inactiveJob) {
        jobs.unshift({ ...inactiveJob, _isInactiveSelection: true });
      }
    }
    const customJobVal = isCustomId(selectedJobId) ? customText(selectedJobId) : '';
    const customCcVal = isCustomId(selectedCcId) ? customText(selectedCcId) : '';

    const activeJobId = isNotListed
      ? nlId
      : (selectedJobId && jobs.some((j) => j.id === selectedJobId) ? selectedJobId : (jobs[0]?.id || nlId));
    const job = isNotListed ? null : E().findJob(activeJobId);
    const isPW = Boolean(job && job.is_prevailing_wage);
    const wcList = isPW ? E().getWorkClassificationsForJob(activeJobId) : [];
    const costCodes = isNotListed ? [] : E().getCostCodesForJob(activeJobId);
    const activeCcId = (!isNotListed && selectedCcId) ? selectedCcId : '';
    const defaultWc = selectedWcId || E().getActiveEmployee()?.default_work_class_id || '';

    return `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3" data-tk-hier="${prefix}">
        <div class="sm:col-span-2">
          <div class="flex items-center justify-between mb-1">
            <label for="${prefix}Job" class="text-[11px] font-bold text-slate-300">1. Job Name <span class="text-rose-400">*</span></label>
            ${isNotListed
              ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">Manual Entry</span>`
              : isPW
                ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-500/20 text-amber-300 border border-amber-500/40">PREVAILING WAGE — Work Class Required</span>`
                : `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-800 text-slate-400">Standard Job</span>`}
          </div>
          <select id="${prefix}Job" data-tk-hier-job="${prefix}"
            class="w-full h-10 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white focus:outline-none focus:border-sky-500">
            ${jobs.map((j) => `<option value="${esc(j.id)}" ${!isNotListed && j.id === activeJobId ? 'selected' : ''}>${esc(j.name)}${j.is_prevailing_wage ? ' [PW]' : ''}${j._isInactiveSelection || j.active === false ? ' (Inactive)' : ''}</option>`).join('')}
            <option value="${esc(nlId)}" ${isNotListed ? 'selected' : ''}>Not Listed</option>
          </select>
          ${isNotListed ? `
            <input id="${prefix}CustomJob" type="text" value="${esc(customJobVal)}" placeholder="Enter Job Name..."
              class="mt-2 w-full h-10 px-3 rounded-xl bg-slate-950 border border-emerald-500/60 text-xs font-bold text-white focus:outline-none focus:border-emerald-400" />
          ` : ''}
        </div>

        <div class="${isPW ? '' : 'opacity-45'}">
          <label for="${prefix}WorkClass" class="block text-[11px] font-bold text-slate-300 mb-1">
            2. Work Classification ${isPW ? '<span class="text-rose-400">*</span>' : '<span class="text-slate-500">(N/A)</span>'}
          </label>
          <select id="${prefix}WorkClass" ${isPW ? '' : 'disabled'}
            class="w-full h-10 px-3 rounded-xl border text-xs font-bold focus:outline-none ${
              isPW
                ? 'bg-slate-950 border-amber-500/70 text-amber-200 focus:border-amber-400'
                : 'bg-slate-900 border-slate-800 text-slate-500'
            }">
            ${isPW
              ? `<option value="">— Select Classification —</option>` + wcList.map((w) => `<option value="${esc(w.id)}" ${w.id === defaultWc ? 'selected' : ''}>${esc(w.code)} — ${esc(w.name)}</option>`).join('')
              : `<option value="">Not Required</option>`}
          </select>
        </div>

        <div>
          <label for="${isNotListed ? `${prefix}CustomCostCode` : `${prefix}CostCode`}" class="block text-[11px] font-bold text-slate-300 mb-1">
            3. Cost Code ${(isNotListed || costCodes.length) ? '<span class="text-rose-400">*</span>' : ''}
          </label>
          ${isNotListed ? `
            <input id="${prefix}CustomCostCode" type="text" value="${esc(customCcVal)}" placeholder="Enter Cost Code..."
              class="w-full h-10 px-3 rounded-xl bg-slate-950 border border-emerald-500/60 text-xs font-bold text-white focus:outline-none focus:border-emerald-400" />
          ` : `
            <select id="${prefix}CostCode"
              class="w-full h-10 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white focus:outline-none focus:border-sky-500">
              ${costCodes.length
                ? (typeof window.buildGroupedCostCodeOptionsHtml === 'function'
                    ? window.buildGroupedCostCodeOptionsHtml(costCodes, activeCcId, {
                        emptyLabel: `-- Select Cost Code (${costCodes.length} available) --`
                      })
                    : `<option value="">-- Select Cost Code (${costCodes.length} available) --</option>` +
                      costCodes.map((c) => `<option value="${esc(c.id)}" ${c.id === activeCcId ? 'selected' : ''}>${esc(formatCcLabel(c))}</option>`).join(''))
                : `<option value="">No cost codes synced yet</option>`}
            </select>
          `}
        </div>
      </div>
    `;
  }

  function readHierarchy(prefix) {
    const nlId = notListedId();
    const rawJobVal = document.getElementById(`${prefix}Job`)?.value || '';

    if (rawJobVal === nlId) {
      const jobTxt = (document.getElementById(`${prefix}CustomJob`)?.value || '').trim();
      const ccTxt = (document.getElementById(`${prefix}CustomCostCode`)?.value || '').trim();
      return {
        jobId: jobTxt ? makeCustomId(jobTxt) : nlId,
        workClassId: '',
        costCodeId: ccTxt ? makeCustomId(ccTxt) : ''
      };
    }

    const wcEl = document.getElementById(`${prefix}WorkClass`);
    const ccEl = document.getElementById(`${prefix}CostCode`);
    const job = E().findJob(rawJobVal);
    return {
      jobId: rawJobVal,
      workClassId: (job && job.is_prevailing_wage && wcEl) ? wcEl.value : '',
      costCodeId: ccEl ? ccEl.value : ''
    };
  }

  function captureCrewFormDrafts() {
    if (document.getElementById('tkCrewJob')) {
      ui.crewDraftHier = readHierarchy('tkCrew');
    }
    const dEl = document.getElementById('tkCrewAtDate');
    const tEl = document.getElementById('tkCrewAtTime');
    if (dEl && dEl.value) ui.crewAtDate = dEl.value;
    if (tEl && tEl.value) ui.crewAtTime = tEl.value;
  }

  function handleHierarchyChange(e) {
    const sel = e.target;
    const prefix = sel?.getAttribute?.('data-tk-hier-job');
    if (!prefix) return;
    const group = sel.closest(`[data-tk-hier="${prefix}"]`);
    if (!group || !group.parentNode) return;
    const nextVal = sel.value;
    const tmp = document.createElement('div');
    tmp.innerHTML = renderHierarchyFields(prefix, nextVal).trim();
    group.replaceWith(tmp.firstElementChild);
    if (prefix === 'tkCrew') {
      ui.crewDraftHier = readHierarchy('tkCrew');
    }
    if (nextVal === notListedId()) {
      document.getElementById(`${prefix}CustomJob`)?.focus();
    }
  }

  // =========================================================================
  // 4. TOP TABS BAR & VIEW RENDERERS
  // =========================================================================
  function renderTabsBar() {
    const bar = document.getElementById('tkTabsBar');
    if (!bar) return;

    const locked = Boolean(E()?.state?.kioskLocked);
    if (locked) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');

    const tabs = allowedTabs();
    if (!tabs.includes(ui.activeTab)) ui.activeTab = tabs[0];
    const r = roleInfo();
    const pending = E().state.outbox.length;
    const pendingReqs = r.isLead && E().getPendingPtoRequests ? E().getPendingPtoRequests().length : 0;
    const exCount = r.isLead && E().getWeekExceptionsSummary ? E().getWeekExceptionsSummary(ui.weekOffset).totalExceptions : 0;
    const tcBadge = pendingReqs + exCount;

    const labels = {
      clock: r.isCrew ? 'My Hours' : 'Clock',
      crew: 'Crew',
      timecards: r.isCrew ? 'My Cards' : `Timecards${tcBadge ? ` (${tcBadge})` : ''}`,
      pto: 'PTO',
      fieldlog: 'Field Log',
      kiosk: 'Kiosk',
      setup: 'Setup'
    };

    bar.innerHTML = `
      <div class="max-w-5xl mx-auto flex items-center justify-between gap-2">
        <div class="flex items-center gap-1 overflow-x-auto act-cal-no-scrollbar flex-1 p-0.5 rounded-xl bg-slate-950 border border-slate-800">
          ${tabs.map((k) => `
            <button type="button" data-tk-tab="${k}"
              class="px-3 h-8 rounded-lg text-xs font-extrabold whitespace-nowrap transition flex-1 ${
                ui.activeTab === k ? 'bg-sky-500 text-slate-950 shadow-sm' : 'text-slate-300 hover:text-white'
              }">
              ${labels[k]}
            </button>
          `).join('')}
        </div>
        ${pending > 0 ? `
          <button type="button" data-tk-act="sync-now" title="Queued offline updates"
            class="px-2.5 h-8 rounded-lg bg-amber-500/20 text-amber-300 border border-amber-500/40 text-[11px] font-mono font-bold shrink-0">
            ${pending} queued
          </button>
        ` : ''}
      </div>
    `;
  }

  function renderWeekBar(extraRightHtml = '') {
    const bounds = E().getWeekBounds(ui.weekOffset);
    return `
      <div class="rounded-2xl bg-slate-900 border border-slate-800 px-3 py-2 flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-1.5">
          <button type="button" data-tk-week="prev" class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-white">◀</button>
          <span class="px-2 text-xs font-extrabold text-white tk-mono">${esc(bounds.label)}</span>
          <button type="button" data-tk-week="next" class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-white">▶</button>
          ${!bounds.isCurrentWeek
            ? `<button type="button" data-tk-week="current" class="px-2.5 h-8 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/40 text-[11px] font-bold">This Week</button>`
            : `<span class="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[10px] font-bold">Current Week</span>`}
        </div>
        ${extraRightHtml}
      </div>
    `;
  }

  function renderBody() {
    if (!ui.isOpen) return;
    renderTabsBar();
    const wrap = document.getElementById('tkBody');
    if (!wrap) return;

    const tab = ui.activeTab;
    let html = '';
    if (tab === 'clock') html = viewClock();
    else if (tab === 'crew') html = viewCrew();
    else if (tab === 'timecards') html = viewTimecards();
    else if (tab === 'pto') html = viewPto();
    else if (tab === 'fieldlog') html = viewFieldLog();
    else if (tab === 'kiosk') html = viewKiosk();
    else if (tab === 'setup') html = viewSetup();

    const outboxSum = E()?.getOutboxSummary ? E().getOutboxSummary() : { total: (E()?.state?.outbox || []).length, punches: (E()?.state?.outbox || []).length, dailyLogs: 0, photos: 0, other: 0, failedCount: 0 };
    const pendingCount = outboxSum.total;
    const onlineNow = Boolean(E()?.isOnline?.());
    const queueParts = [];
    if (outboxSum.punches > 0) queueParts.push(`${outboxSum.punches} punch${outboxSum.punches === 1 ? '' : 'es'}`);
    if (outboxSum.dailyLogs > 0) queueParts.push(`${outboxSum.dailyLogs} daily log${outboxSum.dailyLogs === 1 ? '' : 's'}`);
    if (outboxSum.photos > 0) queueParts.push(`${outboxSum.photos} photo batch${outboxSum.photos === 1 ? '' : 'es'}`);
    if (outboxSum.other > 0) queueParts.push(`${outboxSum.other} update${outboxSum.other === 1 ? '' : 's'}`);
    const queueSummaryText = queueParts.length ? queueParts.join(' • ') : `${pendingCount} update${pendingCount === 1 ? '' : 's'}`;
    const hasFailedOps = outboxSum.failedCount > 0;
    const kioskLocked = Boolean(E()?.state?.kioskLocked);
    const unsyncedBannerHtml = pendingCount > 0 ? `
      <div class="rounded-2xl ${hasFailedOps ? 'bg-rose-500/15 border border-rose-500/50' : 'bg-amber-500/15 border border-amber-500/50'} px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div class="min-w-0">
          <div class="font-extrabold ${hasFailedOps ? 'text-rose-200' : 'text-amber-200'}">
            ${hasFailedOps ? '⚠️' : (onlineNow ? '☁️' : '📴')} ${pendingCount} Queued Offline (${esc(queueSummaryText)})
          </div>
          <div class="text-[11px] ${hasFailedOps ? 'text-rose-200/85' : 'text-amber-200/80'}">
            ${hasFailedOps
              ? (kioskLocked
                  ? `${outboxSum.failedCount} item${outboxSum.failedCount === 1 ? '' : 's'} retrying — a Supervisor can unlock Kiosk to inspect.`
                  : `${outboxSum.failedCount} item${outboxSum.failedCount === 1 ? '' : 's'} retrying after an error — tap Queue Details to inspect or retry.`)
              : (onlineNow ? 'Connection detected — tap Sync Now to upload immediately.' : 'Stored safely in device storage. Auto-syncs when Wi-Fi or hotspot reconnects.')}
          </div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          ${kioskLocked ? '' : `
          <button type="button" data-tk-act="open-sync-queue"
            class="h-8 px-3 rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-slate-600 text-slate-100 font-bold text-[11px] transition">
            Queue Details
          </button>`}
          <button type="button" data-tk-act="sync-now"
            class="h-8 px-3.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold text-[11px] transition">
            Sync Now
          </button>
        </div>
      </div>
    ` : '';

    wrap.innerHTML = `<div class="max-w-5xl mx-auto space-y-4">${unsyncedBannerHtml}${html}</div>`;

    if (tab === 'pto') renderPtoListOnly();
    if (tab === 'setup') {
      renderSetupJobsListOnly();
      renderSetupEmpsListOnly();
    }
  }

  /* ---------- TAB 1: CLOCK / MY HOURS & PTO (LIVE-ONLY FOR SELF-CLOCK) ---------- */
  function viewClock() {
    const user = E().getActiveEmployee();
    const r = roleInfo();
    const canSelf = E().canSelfClock(user);
    const needsPhoto = Boolean(E().requiresSelfClockPhoto?.());
    const ac = user ? E().state.activeClocks[user.id] : null;
    const weekEntries = E().getEntriesForWeek(0).filter((te) => te.employeeId === user?.id && te.status !== 'Requested');
    const weekHrs = weekEntries.reduce((s, t) => s + E().calcEntryHours(t), 0) + (ac ? E().getActiveClockHours(ac) : 0);
    const pto = E().calcEmployeePtoStatus(user);

    const actionsHtml = canSelf ? `
      <div class="relative inline-block">
        <button type="button" data-tk-act="toggle-clock-menu"
          class="h-10 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold flex items-center gap-2 shadow-sm transition">
          <span>Time Actions</span>
          <span class="text-[10px] opacity-80">▾</span>
        </button>
        ${ui.clockMenuOpen ? `
          <div class="absolute left-0 mt-1.5 w-52 rounded-xl bg-slate-900 border border-slate-700 shadow-2xl py-1.5 z-30">
            ${SELF_ACTIONS.map((a) => {
              const ok = isEmpEligible(user.id, a.id);
              return `
                <button type="button" data-tk-act="self-action" data-mode="${a.id}" ${ok ? '' : 'disabled'}
                  class="w-full px-3.5 py-2.5 text-left text-xs font-bold transition ${
                    ok ? 'text-white hover:bg-slate-800' : 'text-slate-600 cursor-not-allowed'
                  }">
                  ${a.label}
                </button>`;
            }).join('')}
          </div>
        ` : ''}
      </div>
    ` : '';

    let activeCard = '';
    if (ac) {
      const job = E().findJob(ac.jobId);
      const wc = E().findWorkClass(ac.jobId, ac.workClassId);
      const cc = E().findCostCode(ac.costCodeId);
      const elapsedMs = Date.now() - new Date(ac.clockInIso).getTime();

      activeCard = `
        <div class="rounded-2xl bg-slate-900 border ${ac.onBreak ? 'border-amber-500/60' : 'border-emerald-500/60'} p-4 space-y-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="w-2.5 h-2.5 rounded-full animate-pulse ${ac.onBreak ? 'bg-amber-400' : 'bg-emerald-400'}"></span>
              <span class="text-xs font-extrabold uppercase tracking-wider ${ac.onBreak ? 'text-amber-300' : 'text-emerald-300'}">
                ${ac.onBreak ? (ac.currentBreakPaid ? 'On Paid Break' : 'On Unpaid Break') : 'Clocked In'}
              </span>
            </div>
            <span class="text-xs font-bold text-slate-200">${esc(job ? job.name : ac.jobId)}${job?.isCustom ? ' <span class="text-emerald-400 text-[10px]">(Manual)</span>' : ''}</span>
          </div>
          <div class="flex flex-wrap items-end justify-between gap-2">
            <div id="tkLiveTimer" data-start-iso="${esc(ac.clockInIso)}" class="text-4xl font-extrabold tk-mono text-white">
              ${fmtDur(elapsedMs)}
            </div>
            ${!r.isCrew ? `
              <div class="text-xs text-slate-300">
                ${wc ? `<span class="text-amber-300 font-bold">${esc(wc.code)}</span> • ` : ''}
                <span class="text-sky-300 font-semibold">${esc(cc ? formatCcLabel(cc) : '')}</span>
              </div>
            ` : ''}
          </div>
        </div>
      `;
    } else if (canSelf && ui.clockFormOpen) {
      activeCard = `
        <div class="rounded-2xl bg-slate-900 border-2 border-emerald-500/50 p-4 space-y-3.5">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-extrabold text-white">Clock In — ${esc(user?.full_name)}</h3>
            <button type="button" data-tk-act="cancel-clock-form" class="text-xs font-bold text-slate-400 hover:text-white">Cancel</button>
          </div>
          ${renderHierarchyFields('tkClock')}
          <div class="flex items-center justify-between gap-2">
            ${needsPhoto ? `<span class="text-[11px] font-semibold text-sky-300">Live photo required on clock-in</span>` : `<span></span>`}
            <button type="button" data-tk-act="confirm-clock-in"
              class="h-10 px-5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold shadow">
              ${needsPhoto ? 'Take Photo & Clock In' : 'Confirm Clock In'}
            </button>
          </div>
        </div>
      `;
    }

    const recent = E().state.timeEntries.filter((te) => te.employeeId === user?.id).slice(0, 8);

    return `
      ${canSelf ? `<div class="flex items-center justify-between gap-2">${actionsHtml}</div>` : ''}
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div class="lg:col-span-2 space-y-4">
          ${activeCard}
          <div class="rounded-2xl bg-slate-900 border border-slate-800 overflow-hidden">
            <div class="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
              <h4 class="text-xs font-extrabold uppercase tracking-wider text-slate-400">Your Recent Entries</h4>
              ${r.isLead ? `<button type="button" data-tk-act="open-manual-entry" class="text-xs font-bold text-sky-400 hover:text-sky-300">+ Manual / PTO</button>` : ''}
            </div>
            <div class="divide-y divide-slate-800">
              ${recent.length === 0
                ? `<div class="p-4 text-xs text-slate-500">No time entries recorded yet.</div>`
                : recent.map((te) => {
                    const job = E().findJob(te.jobId);
                    const hrs = E().calcEntryHours(te);
                    return `
                      <div class="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
                        <div class="min-w-0">
                          <span class="font-bold text-white">${esc(te.date)}</span>
                          <span class="text-slate-600 mx-1.5">•</span>
                          <span class="text-slate-300">${esc(te.payId === 'PTO' ? 'PTO' : (job ? job.name : te.jobId))}</span>
                        </div>
                        <div class="flex items-center gap-2 shrink-0">
                          <span class="font-mono font-extrabold text-white">${hrs.toFixed(2)}h</span>
                          <span class="px-2 py-0.5 rounded-full text-[10px] font-bold border ${statusBadgeCls(te.status)}">${esc(te.status)}</span>
                        </div>
                      </div>`;
                  }).join('')}
            </div>
          </div>
        </div>

        <div class="rounded-2xl bg-slate-900 border border-slate-800 p-4 space-y-3 h-fit">
          <h4 class="text-xs font-extrabold uppercase tracking-wider text-slate-400">This Week &amp; PTO</h4>
          <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 flex items-baseline justify-between">
            <span class="text-xs text-slate-400">Logged This Week</span>
            <span class="text-xl font-extrabold font-mono text-white">${weekHrs.toFixed(2)}h</span>
          </div>
          <div class="pt-2 border-t border-slate-800 space-y-2 text-xs">
            <div class="flex justify-between">
              <span class="text-slate-400">Available PTO (Sick &amp; Vac)</span>
              <span class="font-mono font-extrabold text-emerald-400">${pto.availableHours.toFixed(2)}h</span>
            </div>
            <div class="flex justify-between text-[11px]">
              <span class="text-slate-500">Accrual Rate</span>
              <span class="text-slate-300 font-semibold">${pto.activeRate} hr / hr worked</span>
            </div>
            ${pto.nextAnniversary ? `
              <div class="flex justify-between text-[11px]">
                <span class="text-slate-500">Next +${pto.policy.annualGrantHours}h Grant</span>
                <span class="text-slate-300 font-semibold">${esc(pto.nextAnniversary)}</span>
              </div>
            ` : ''}
          </div>
          <div class="pt-2 border-t border-slate-800">
            <button type="button" data-tk-act="open-pto-request"
              class="w-full h-10 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-300 text-xs font-extrabold transition">
              + Request PTO
            </button>
          </div>
        </div>
      </div>
    `;
  }

  /* ---------- TAB 2: SUPERVISOR CREW (LIVE + BACKDATED "AT..." ACTIONS) ---------- */
  function viewCrew() {
    const allActive = sortByName(E().getEmployees(true));
    const myCrewIds = E().getSupervisorCrewIds();
    const crewEmps = allActive.filter((emp) => myCrewIds.includes(emp.id));
    const mode = ui.crewMode;
    const actionObj = CREW_ACTIONS.find((a) => a.id === mode);
    const eligibleIds = mode ? crewEmps.filter((emp) => isEmpEligible(emp.id, mode)).map((emp) => emp.id) : [];
    ui.crewSelected = ui.crewSelected.filter((id) => eligibleIds.includes(id));
    const needsHier = mode === 'clock_in' || mode === 'clock_in_at' || mode === 'switch' || mode === 'switch_at';
    const needsAtTime = isAtMode(mode);
    const todayIso = getLocalDateStr();
    const atDate = ui.crewAtDate || todayIso;
    const atTime = ui.crewAtTime || getLocalTimeStr();
    const dh = ui.crewDraftHier || {};

    const atHeadingMap = {
      clock_in_at: 'Backdated Clock-In Time',
      clock_out_at: 'Backdated Clock-Out Time',
      switch_at: 'Backdated Job / Cost Code Switch Time',
      start_break_at: 'Backdated Break Start Time',
      end_break_at: 'Backdated Break End Time'
    };

    return `
      <div class="rounded-2xl bg-slate-900 border border-slate-800 p-3 flex flex-wrap items-center justify-between gap-2.5">
        <div class="flex flex-wrap items-center gap-2">
          <div class="relative inline-block">
            <button type="button" data-tk-act="toggle-crew-menu"
              class="h-10 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold flex items-center gap-2 shadow-sm">
              <span>${actionObj ? `Action: ${actionObj.label}` : 'Crew Actions'}</span>
              <span class="text-[10px] opacity-80">▾</span>
            </button>
            ${ui.crewMenuOpen ? `
              <div class="absolute left-0 mt-1.5 w-60 max-h-[65dvh] overflow-y-auto custom-scroll rounded-xl bg-slate-900 border border-slate-700 shadow-2xl py-1.5 z-30">
                ${CREW_ACTIONS.map((a) => {
                  const cnt = crewEmps.filter((emp) => isEmpEligible(emp.id, a.id)).length;
                  return `
                    <button type="button" data-tk-act="crew-pick-mode" data-mode="${a.id}" ${cnt === 0 ? 'disabled' : ''}
                      class="w-full px-3.5 py-2.5 text-left text-xs font-bold flex items-center justify-between ${
                        cnt > 0
                          ? (a.isAt ? 'text-amber-300 hover:bg-slate-800' : 'text-white hover:bg-slate-800')
                          : 'text-slate-600 cursor-not-allowed'
                      }">
                      <span>${a.label}</span>
                      <span class="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-slate-300">${cnt}</span>
                    </button>`;
                }).join('')}
              </div>
            ` : ''}
          </div>

          <button type="button" data-tk-act="open-roster"
            class="h-10 px-3.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-200">
            Select Crew (${crewEmps.length}/${allActive.length})
          </button>

          ${mode ? `<span class="text-xs text-slate-400">${eligibleIds.length} eligible • <strong class="text-white">${ui.crewSelected.length} selected</strong></span>` : ''}
        </div>

        ${mode ? `
          <div class="flex flex-wrap items-center gap-1.5">
            <button type="button" data-tk-act="crew-select-eligible" class="h-8 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-200">Select Eligible</button>
            <button type="button" data-tk-act="crew-cancel-mode" class="h-8 px-2.5 rounded-lg text-xs font-bold text-slate-400 hover:text-white">Cancel</button>
            <button type="button" data-tk-act="crew-execute" ${ui.crewSelected.length === 0 ? 'disabled' : ''}
              class="h-9 px-4 rounded-xl text-xs font-extrabold transition ${
                ui.crewSelected.length === 0
                  ? 'bg-slate-800 text-slate-500 cursor-not-allowed'
                  : (needsAtTime ? 'bg-amber-500 hover:bg-amber-400 text-slate-950' : 'bg-emerald-600 hover:bg-emerald-500 text-white')
              }">
              Confirm ${actionObj.label.replace(/\.\.\.$/, '')} (${ui.crewSelected.length})
            </button>
          </div>
        ` : ''}
      </div>

      ${needsAtTime ? `
        <div class="rounded-2xl bg-slate-900 border border-amber-500/50 p-3.5 space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-extrabold text-amber-300">
              ${esc(atHeadingMap[mode] || 'Backdated Punch Time')}
            </span>
            <span class="text-[10px] font-semibold text-slate-400">Supervisor Override</span>
          </div>
          <div class="grid grid-cols-2 gap-2.5">
            <div>
              <label for="tkCrewAtDate" class="block text-[11px] font-bold text-slate-300 mb-1">Date</label>
              <input id="tkCrewAtDate" type="date" max="${esc(todayIso)}" value="${esc(atDate)}"
                class="w-full h-10 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white focus:outline-none focus:border-amber-400" />
            </div>
            <div>
              <label for="tkCrewAtTime" class="block text-[11px] font-bold text-slate-300 mb-1">Exact Time</label>
              <input id="tkCrewAtTime" type="time" value="${esc(atTime)}"
                class="w-full h-10 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white focus:outline-none focus:border-amber-400" />
            </div>
          </div>
        </div>
      ` : ''}

      ${needsHier ? `<div class="rounded-2xl bg-slate-900 border border-slate-800 p-4">${renderHierarchyFields('tkCrew', dh.jobId || '', dh.workClassId || '', dh.costCodeId || '')}</div>` : ''}

      ${crewEmps.length === 0 ? `
        <div class="rounded-2xl bg-slate-900 border border-dashed border-slate-700 p-6 text-center space-y-2.5">
          <p class="text-xs text-slate-400">No employees selected for your crew yet.</p>
          <button type="button" data-tk-act="open-roster" class="h-9 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold">
            Open Company Roster
          </button>
        </div>
      ` : `
        <div class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2.5">
          ${crewEmps.map((emp) => {
            const ac = E().state.activeClocks[emp.id];
            const eligible = isEmpEligible(emp.id, mode);
            const selected = eligible && ui.crewSelected.includes(emp.id);
            const dotCls = !ac ? 'bg-slate-600' : ac.onBreak ? 'bg-amber-400' : 'bg-emerald-400';
            const inLabel = ac?.clockInIso ? formatDisplay12h(getLocalTimeStr(new Date(ac.clockInIso))) : '';
            const brkLabel = (ac?.onBreak && ac?.currentBreakStart)
              ? formatDisplay12h(getLocalTimeStr(new Date(ac.currentBreakStart)))
              : '';
            return `
              <div ${eligible ? `data-tk-act="crew-toggle-emp" data-emp-id="${esc(emp.id)}"` : ''}
                class="flex items-center justify-between gap-2.5 px-3.5 py-3 rounded-xl border select-none transition ${
                  !mode
                    ? 'bg-slate-900 border-slate-800'
                    : !eligible
                      ? 'bg-slate-900/50 border-slate-800 opacity-35 cursor-not-allowed'
                      : selected
                        ? 'bg-sky-500/20 border-sky-400 cursor-pointer'
                        : 'bg-slate-900 border-slate-700 hover:border-slate-500 cursor-pointer'
                }">
                <div class="flex items-center gap-2 min-w-0">
                  <span class="w-2 h-2 rounded-full shrink-0 ${dotCls}"></span>
                  <div class="min-w-0">
                    <div class="text-xs font-bold text-white truncate">${esc(emp.full_name)}</div>
                    ${inLabel ? `<div class="text-[10px] font-mono text-slate-400 truncate">In ${esc(inLabel)}${ac.onBreak ? ` • <span class="text-amber-300">Brk ${esc(brkLabel || 'On')}</span>` : ''}</div>` : ''}
                  </div>
                </div>
                <input type="checkbox" ${selected ? 'checked' : ''} ${eligible ? '' : 'disabled'}
                  class="w-4 h-4 accent-sky-500 pointer-events-none shrink-0" />
              </div>
            `;
          }).join('')}
        </div>
      `}
    `;
  }

  /* ---------- TAB 3: WEEKLY TIMECARDS (PENDING PTO REQUESTS + ADMIN PHOTO REVIEW) ---------- */
  function viewTimecards() {
    const r = roleInfo();
    const user = E().getActiveEmployee();
    const weekEntries = E().getEntriesForWeek(ui.weekOffset);
    const customJobs = E().getCustomJobsFromHistory ? E().getCustomJobsFromHistory() : [];
    const filterJobs = [...E().getJobs(true), ...customJobs];
    const pendingRequests = r.isLead && E().getPendingPtoRequests ? E().getPendingPtoRequests() : [];
    const exSummary = E().getWeekExceptionsSummary ? E().getWeekExceptionsSummary(ui.weekOffset) : null;
    const overlapMap = exSummary ? exSummary.entryOverlapMap : new Map();

    const filtered = weekEntries.filter((te) => {
      if (r.isCrew) return te.employeeId === user?.id;
      if (ui.tcFilterEmp !== 'ALL' && te.employeeId !== ui.tcFilterEmp) return false;
      if (ui.tcFilterJob !== 'ALL' && te.jobId !== ui.tcFilterJob) return false;
      if (ui.tcFilterStatus !== 'ALL' && te.status !== ui.tcFilterStatus) return false;
      if (ui.tcExceptionsOnly && exSummary && !exSummary.flaggedEntryIds.has(te.id)) return false;
      return true;
    });

    let workedSum = 0;
    let ptoSum = 0;
    let pwSum = 0;
    filtered.forEach((te) => {
      if (te.status === 'Requested') return;
      const h = E().calcEntryHours(te);
      if (te.payId === 'PTO') {
        ptoSum += h;
      } else {
        workedSum += h;
        if (E().findJob(te.jobId)?.is_prevailing_wage) pwSum += h;
      }
    });
    const totalHrs = workedSum + ptoSum;

    const weekBarRight = r.isAdmin
      ? `
        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" data-tk-act="export-sage-txt" class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-extrabold">Sage .TXT</button>
          <button type="button" data-tk-act="export-hours-csv" class="h-8 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] font-bold">Hours .CSV</button>
          <button type="button" data-tk-act="export-pw-csv" class="h-8 px-3 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 text-[11px] font-bold">PW .CSV</button>
        </div>
      `
      : r.isCrew
        ? `<button type="button" data-tk-act="open-pto-request" class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-extrabold">+ Request PTO</button>`
        : '';

    const pendingReqCard = pendingRequests.length > 0 ? `
      <div class="rounded-2xl bg-slate-900 border border-violet-500/50 overflow-hidden">
        <div class="px-4 py-2.5 bg-violet-500/15 border-b border-violet-500/30 flex items-center justify-between gap-2">
          <span class="text-xs font-extrabold text-violet-200">Pending PTO Requests (${pendingRequests.length})</span>
          <span class="text-[10px] font-semibold text-slate-400">40h/wk combined cap enforced</span>
        </div>
        <div class="divide-y divide-slate-800">
          ${pendingRequests.map((req) => {
            const emp = E().findEmployee(req.employeeId);
            const hrs = E().calcEntryHours(req);
            const wk = E().getEmployeeWeekHours(req.employeeId, req.date, req.id);
            const projectedWk = +(wk.combinedHours + hrs).toFixed(2);
            const overCap = projectedWk > 40.001;
            const wd = formatWeekdayShort(req.date);
            return `
              <div class="px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div class="min-w-0">
                  <div class="font-bold text-white flex flex-wrap items-center gap-1.5">
                    <span>${esc(emp ? emp.full_name : req.employeeId)}</span>
                    <span class="text-slate-500">•</span>
                    <span class="font-mono text-violet-300">${esc(wd ? `${wd} ${req.date}` : req.date)}</span>
                    <span class="font-mono font-extrabold text-emerald-400">${hrs.toFixed(2)}h</span>
                  </div>
                  <div class="text-[11px] ${overCap ? 'text-rose-300 font-semibold' : 'text-slate-400'} mt-0.5">
                    Week Total w/ Request: ${projectedWk.toFixed(2)}/40h${req.notes ? ` • ${esc(req.notes)}` : ''}
                  </div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" data-tk-act="approve-pto" data-id="${esc(req.id)}"
                    class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-extrabold">
                    Approve
                  </button>
                  <button type="button" data-tk-act="edit-tc" data-id="${esc(req.id)}"
                    class="h-8 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-200 text-[11px] font-bold">
                    Edit
                  </button>
                  <button type="button" data-tk-act="decline-pto" data-id="${esc(req.id)}"
                    class="h-8 px-2.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 text-rose-300 text-[11px] font-bold">
                    Decline
                  </button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    ` : '';

    const exceptionsAlertCard = (r.isLead && exSummary && (
      exSummary.duplicateActiveClocks.length > 0 ||
      exSummary.overlappingPairs.length > 0 ||
      exSummary.conflictCopies.length > 0 ||
      exSummary.lateQuarantines.length > 0 ||
      exSummary.forgottenClocks.length > 0
    )) ? `
      <div class="rounded-2xl bg-slate-900 border border-rose-500/60 overflow-hidden">
        <div class="px-4 py-2.5 bg-rose-500/15 border-b border-rose-500/30 flex flex-wrap items-center justify-between gap-2">
          <span class="text-xs font-extrabold text-rose-200">
            ⚠ Timecard Exceptions &amp; Overlaps (${exSummary.blockingCount} Blocking Payroll · ${exSummary.forgottenClocks.length} Long/Forgotten Clock${exSummary.forgottenClocks.length === 1 ? '' : 's'})
          </span>
          <span class="text-[10px] font-semibold text-rose-200/80">Resolve overlaps &amp; conflicts before approving or exporting</span>
        </div>
        <div class="divide-y divide-slate-800 text-xs">
          ${exSummary.duplicateActiveClocks.map((dup) => {
            const emp = E().findEmployee(dup.employeeId);
            return `
              <div class="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 bg-rose-950/20">
                <div>
                  <span class="px-1.5 py-0.5 rounded bg-rose-500/25 text-rose-200 text-[10px] font-extrabold mr-1.5">2+ ACTIVE CLOCKS</span>
                  <strong class="text-white">${esc(emp ? emp.full_name : dup.employeeId)}</strong>
                  <span class="text-slate-300">is clocked in on ${dup.clocks.length} devices simultaneously.</span>
                </div>
                <button type="button" data-tk-act="open-dup-clock-modal" data-emp-id="${esc(dup.employeeId)}"
                  class="h-8 px-3 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-extrabold shrink-0">
                  Resolve Clocks
                </button>
              </div>
            `;
          }).join('')}
          ${exSummary.overlappingPairs.map((pair) => {
            const emp = E().findEmployee(pair.employeeId);
            const jobA = E().findJob(pair.entryA.jobId);
            const jobB = E().findJob(pair.entryB.jobId);
            return `
              <div class="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
                <div class="min-w-0">
                  <span class="px-1.5 py-0.5 rounded bg-rose-500/25 text-rose-200 text-[10px] font-extrabold mr-1.5">OVERLAP (${pair.overlapMin}m)</span>
                  <strong class="text-white">${esc(emp ? emp.full_name : pair.employeeId)}</strong>
                  <span class="text-slate-400">on ${esc(pair.date)}:</span>
                  <span class="font-mono text-sky-300">${esc(pair.entryA.startTime)}–${esc(pair.entryA.endTime)}</span>
                  <span class="text-slate-400">(${esc(jobA ? jobA.name : pair.entryA.jobId)})</span>
                  <span class="text-rose-300 font-bold">vs</span>
                  <span class="font-mono text-sky-300">${esc(pair.entryB.startTime)}–${esc(pair.entryB.endTime)}</span>
                  <span class="text-slate-400">(${esc(jobB ? jobB.name : pair.entryB.jobId)})</span>
                </div>
                <button type="button" data-tk-act="open-overlap-modal" data-pair-id="${esc(pair.id)}"
                  class="h-8 px-3 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-extrabold shrink-0">
                  Resolve Overlap
                </button>
              </div>
            `;
          }).join('')}
          ${[...exSummary.conflictCopies, ...exSummary.lateQuarantines].filter((v, i, a) => a.findIndex(x => x.id === v.id) === i).map((te) => {
            const emp = E().findEmployee(te.employeeId);
            const label = te.lateSubmissionFlag ? 'LATE LOCKED-PERIOD' : 'OFFLINE CONFLICT COPY';
            return `
              <div class="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
                <div class="min-w-0">
                  <span class="px-1.5 py-0.5 rounded bg-amber-500/25 text-amber-200 text-[10px] font-extrabold mr-1.5">${label}</span>
                  <strong class="text-white">${esc(emp ? emp.full_name : te.employeeId)}</strong>
                  <span class="text-slate-400">${esc(te.date)} · ${esc(te.startTime)}–${esc(te.endTime)}</span>
                  ${te.conflictReason ? `<span class="text-amber-300 text-[11px] block mt-0.5">${esc(te.conflictReason)}</span>` : ''}
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" data-tk-act="resolve-conflict" data-id="${esc(te.id)}" data-mode="approve_copy"
                    class="h-8 px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold">
                    Keep &amp; Clear Flag
                  </button>
                  <button type="button" data-tk-act="resolve-conflict" data-id="${esc(te.id)}" data-mode="dismiss"
                    class="h-8 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-rose-300 text-[11px] font-bold">
                    Dismiss Copy
                  </button>
                </div>
              </div>
            `;
          }).join('')}
          ${exSummary.forgottenClocks.map((ac) => {
            const emp = E().findEmployee(ac.employeeId);
            const job = E().findJob(ac.jobId);
            const hrs = E().getActiveClockHours(ac);
            return `
              <div class="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 bg-amber-950/20">
                <div class="min-w-0">
                  <span class="px-1.5 py-0.5 rounded bg-amber-500/25 text-amber-200 text-[10px] font-extrabold mr-1.5">OPEN &gt;12H / OVERNIGHT</span>
                  <strong class="text-white">${esc(emp ? emp.full_name : ac.employeeId)}</strong>
                  <span class="text-slate-300">still clocked in on ${esc(job ? job.name : ac.jobId)} (${hrs.toFixed(1)}h elapsed).</span>
                </div>
                <button type="button" data-tk-tab="crew"
                  class="h-8 px-3 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 text-[11px] font-bold shrink-0">
                  Go to Crew Tab
                </button>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    ` : '';

    return `
      ${renderWeekBar(weekBarRight)}

      ${exceptionsAlertCard}

      ${pendingReqCard}

      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div class="rounded-2xl bg-slate-900 border border-slate-800 p-3">
          <div class="text-[10px] font-bold uppercase text-slate-400">Total Hours</div>
          <div class="text-xl font-extrabold font-mono text-white mt-0.5">${totalHrs.toFixed(2)}h</div>
        </div>
        <div class="rounded-2xl bg-slate-900 border border-slate-800 p-3">
          <div class="text-[10px] font-bold uppercase text-slate-400">Worked Hours</div>
          <div class="text-xl font-extrabold font-mono text-sky-400 mt-0.5">${workedSum.toFixed(2)}h</div>
        </div>
        <div class="rounded-2xl bg-slate-900 border border-slate-800 p-3">
          <div class="text-[10px] font-bold uppercase text-slate-400">PTO Hours</div>
          <div class="text-xl font-extrabold font-mono text-emerald-400 mt-0.5">${ptoSum.toFixed(2)}h</div>
        </div>
        <div class="rounded-2xl bg-slate-900 border border-slate-800 p-3">
          <div class="text-[10px] font-bold uppercase text-slate-400">Prevailing Wage</div>
          <div class="text-xl font-extrabold font-mono text-amber-400 mt-0.5">${pwSum.toFixed(2)}h</div>
        </div>
      </div>

      ${!r.isCrew ? `
        <div class="rounded-2xl bg-slate-900 border border-slate-800 p-3 flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <select id="tkTcEmp" class="h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white">
              <option value="ALL">All Employees</option>
              ${sortByName(E().getEmployees(false)).map((emp) => `<option value="${esc(emp.id)}" ${ui.tcFilterEmp === emp.id ? 'selected' : ''}>${esc(emp.full_name)}</option>`).join('')}
            </select>
            <select id="tkTcJob" class="h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white max-w-[210px]">
              <option value="ALL">All Jobs</option>
              ${filterJobs.map((j) => `<option value="${esc(j.id)}" ${ui.tcFilterJob === j.id ? 'selected' : ''}>${esc(j.name)}${j.isCustom ? ' (Manual)' : ''}</option>`).join('')}
            </select>
            <select id="tkTcStatus" class="h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white">
              <option value="ALL">All Statuses</option>
              ${['Needs Review', 'Requested', 'Draft', 'Signed', 'Approved', 'Locked'].map((st) => `<option value="${st}" ${ui.tcFilterStatus === st ? 'selected' : ''}>${st}</option>`).join('')}
            </select>
            <button type="button" data-tk-act="toggle-exceptions-only"
              class="h-9 px-3 rounded-xl text-xs font-extrabold border transition ${
                ui.tcExceptionsOnly
                  ? 'bg-rose-600 text-white border-rose-400'
                  : (exSummary && exSummary.flaggedEntryIds.size > 0
                    ? 'bg-rose-500/15 text-rose-200 border-rose-500/40 hover:bg-rose-500/25'
                    : 'bg-slate-950 text-slate-300 border-slate-700 hover:bg-slate-800')
              }">
              ⚠ Exceptions Only (${exSummary ? exSummary.flaggedEntryIds.size : 0})
            </button>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <button type="button" data-tk-act="open-manual-entry" class="h-9 px-3 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold">+ Add Time / PTO</button>
            ${r.isAdmin ? `<button type="button" data-tk-act="bulk-approve" class="h-9 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold">Approve Signed</button>` : ''}
            ${r.isAdmin ? `<button type="button" data-tk-act="bulk-lock" class="h-9 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600 text-white text-xs font-bold">Lock Week</button>` : ''}
          </div>
        </div>
      ` : ''}

      <div class="rounded-2xl bg-slate-900 border border-slate-800 overflow-hidden">
        <div class="grid grid-cols-12 px-4 py-2.5 bg-slate-950/70 border-b border-slate-800 text-[10px] font-bold uppercase tracking-wider text-slate-400">
          <div class="col-span-4">Employee</div>
          <div class="col-span-5">Job / Type</div>
          <div class="col-span-3 text-right">Hours</div>
        </div>
        <div class="divide-y divide-slate-800">
          ${filtered.length === 0
            ? `<div class="p-6 text-center text-xs text-slate-500">No timecards in this week matching your filters.</div>`
            : filtered.map((te) => {
                const emp = E().findEmployee(te.employeeId);
                const job = E().findJob(te.jobId);
                const wc = E().findWorkClass(te.jobId, te.workClassId);
                const cc = E().findCostCode(te.costCodeId);
                const hrs = E().calcEntryHours(te);
                const open = ui.expandedTcId === te.id;
                const punchPhotos = E().normalizePunchPhotos ? E().normalizePunchPhotos(te.punchPhotos) : [];
                const exBadges = E().getEntryExceptionBadges ? E().getEntryExceptionBadges(te, overlapMap) : [];
                const exBadgeHtml = exBadges.length > 0
                  ? `<div class="flex flex-wrap gap-1 mt-0.5">${exBadges.map((b) => `<span class="px-1.5 py-0.5 rounded text-[9px] font-extrabold ${b.severity === 'danger' ? 'bg-rose-500/25 text-rose-200 border border-rose-500/40' : 'bg-amber-500/20 text-amber-200 border border-amber-500/40'}">${esc(b.label)}</span>`).join('')}</div>`
                  : '';

                return `
                  <div class="${open ? 'bg-slate-800/35' : ''}">
                    <button type="button" data-tk-act="toggle-tc-row" data-id="${esc(te.id)}"
                      class="w-full grid grid-cols-12 items-center px-4 py-3 text-left text-xs hover:bg-slate-800/50 transition">
                      <div class="col-span-4 font-bold text-white truncate pr-2">
                        <div class="truncate">${esc(emp ? emp.full_name : te.employeeId)}</div>
                        ${exBadgeHtml}
                      </div>
                      <div class="col-span-5 text-slate-300 truncate pr-2">
                        ${te.payId === 'PTO'
                          ? `<span class="text-emerald-400 font-bold">PTO</span>${te.status === 'Requested' ? ' <span class="text-violet-300 text-[10px] font-bold">(Requested)</span>' : ''}`
                          : `${esc(job ? job.name : te.jobId)}${job?.isCustom ? ' <span class="text-emerald-400 text-[10px] font-bold">(Manual)</span>' : ''}${job?.is_prevailing_wage ? ' <span class="text-amber-400 font-bold">[PW]</span>' : ''}`}
                      </div>
                      <div class="col-span-3 flex items-center justify-end gap-1.5 font-mono font-extrabold text-white">
                        ${r.isAdmin && punchPhotos.length > 0 ? `<span title="${punchPhotos.length} verification photo(s)" class="w-2 h-2 rounded-full bg-sky-400 shrink-0"></span>` : ''}
                        <span>${hrs.toFixed(2)}h</span>
                        <span class="text-slate-500 text-[10px]">${open ? '▲' : '▼'}</span>
                      </div>
                    </button>
                    ${open ? `
                      <div class="px-4 pb-3.5 pt-2 border-t border-slate-800 space-y-2.5 text-xs">
                        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                          <div><span class="text-slate-500 block">Date</span><strong class="text-slate-200">${esc(te.date)}</strong></div>
                          <div><span class="text-slate-500 block">${te.payId === 'PTO' ? 'PTO Hours' : 'Shift'}</span><strong class="text-slate-200 font-mono">${te.payId === 'PTO' ? `${hrs.toFixed(2)}h` : `${esc(te.startTime)}–${esc(te.endTime)} (${te.unpaidBreakMin || 0}m brk)`}</strong></div>
                          <div><span class="text-slate-500 block">Type</span><strong class="text-slate-200">${esc(te.payId)}</strong></div>
                          <div><span class="text-slate-500 block">Status</span><span class="inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border ${statusBadgeCls(te.status)}">${esc(te.status)}</span></div>
                          ${te.payId !== 'PTO' ? `
                            <div class="col-span-2 sm:col-span-4">
                              <span class="text-slate-500 block">Job / Work Class / Cost Code</span>
                              <span class="text-slate-200 font-semibold">${esc(job ? job.name : te.jobId)}${job?.isCustom ? ' (Manual)' : ''}${wc ? ` → <span class="text-amber-300">${esc(wc.code)}</span>` : ''}${cc ? ` → <span class="text-sky-300">${esc(formatCcLabel(cc))}</span>` : ''}</span>
                            </div>
                          ` : ''}
                          ${(te.injuryReported || te.injuryNotes) ? `
                            <div class="col-span-2 sm:col-span-4 rounded-xl bg-rose-500/15 border border-rose-500/40 px-3 py-2 text-[11px] text-rose-200">
                              <span class="font-extrabold uppercase tracking-wider text-rose-300 block">⚠ Injury Reported</span>
                              <span class="text-rose-100">${esc(te.injuryNotes || 'Injury flagged at clock-out (no details entered).')}</span>
                            </div>
                          ` : ''}
                          ${te.notes ? `<div class="col-span-2 sm:col-span-4"><span class="text-slate-500 block">Notes</span><span class="text-slate-300">${esc(te.notes)}</span></div>` : ''}
                          ${(te.gpsIn || te.gpsOut || te.deviceId || te.geofenceFlag || te.clockDriftFlag || te.overlapOverrideNote) ? `
                            <div class="col-span-2 sm:col-span-4 flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-slate-400 pt-0.5">
                              ${te.gpsIn ? `<span>GPS In: <strong class="font-mono text-slate-300">${esc(te.gpsIn.lat)}, ${esc(te.gpsIn.lng)}</strong></span>` : ''}
                              ${te.gpsOut ? `<span>GPS Out: <strong class="font-mono text-slate-300">${esc(te.gpsOut.lat)}, ${esc(te.gpsOut.lng)}</strong></span>` : ''}
                              ${te.deviceId ? `<span>Device: <strong class="font-mono text-slate-300">${esc(te.deviceId)}</strong></span>` : ''}
                              ${te.geofenceFlag ? `<span class="text-amber-300 font-bold">⚠ ${esc(te.geofenceFlag)}</span>` : ''}
                              ${te.clockDriftFlag ? `<span class="text-amber-300 font-bold">⏱ ${esc(te.clockDriftFlag)}</span>` : ''}
                              ${te.overlapOverrideNote ? `<span class="text-sky-300">Override: ${esc(te.overlapOverrideNote)}</span>` : ''}
                            </div>
                          ` : ''}
                          ${r.isAdmin && punchPhotos.length > 0 ? `
                            <div class="col-span-2 sm:col-span-4 space-y-1.5 pt-1">
                              <span class="text-slate-500 block">Verification Photos (${punchPhotos.length})</span>
                              <div class="flex items-center gap-2 overflow-x-auto pb-1">
                                ${punchPhotos.map((ph, idx) => {
                                  const kindLabel = ph.kind === 'end_break' ? 'End Break' : 'Clock In';
                                  const stampStr = ph.takenAt ? formatDisplay12h(getLocalTimeStr(new Date(ph.takenAt))) : '';
                                  return `
                                    <button type="button" data-tk-act="view-tc-photo" data-tc-id="${esc(te.id)}" data-photo-idx="${idx}"
                                      class="relative w-24 rounded-xl overflow-hidden bg-slate-950 border border-slate-700 hover:border-sky-400 shrink-0 text-left transition">
                                      <img ${typeof window.actBuildPrivateImgAttr === 'function' ? window.actBuildPrivateImgAttr(ph.url) : `src="${esc(ph.url)}"`} alt="${esc(kindLabel)} photo" loading="lazy" decoding="async" class="w-full h-20 object-cover" />
                                      <div class="px-1.5 py-1 bg-slate-900 border-t border-slate-800">
                                        <div class="text-[10px] font-bold text-white leading-tight">${esc(kindLabel)}</div>
                                        ${stampStr ? `<div class="text-[9px] font-mono text-slate-400 leading-tight">${esc(stampStr)}</div>` : ''}
                                      </div>
                                      ${ph.url.startsWith('data:') ? `<span class="absolute top-1 left-1 px-1 py-0.5 rounded bg-amber-500/90 text-[8px] font-extrabold text-slate-950">Queued</span>` : ''}
                                    </button>`;
                                }).join('')}
                              </div>
                            </div>
                          ` : ''}
                        </div>
                        <div class="flex flex-wrap items-center gap-1.5 pt-1">
                          ${r.isLead && te.status === 'Requested' ? `
                            <button type="button" data-tk-act="approve-pto" data-id="${esc(te.id)}" class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold">Approve PTO</button>
                            <button type="button" data-tk-act="decline-pto" data-id="${esc(te.id)}" class="h-8 px-3 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 text-rose-300 font-bold">Decline</button>
                          ` : ''}
                          ${r.isLead && te.status !== 'Locked' ? `<button type="button" data-tk-act="edit-tc" data-id="${esc(te.id)}" class="h-8 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-white font-bold">Edit</button>` : ''}
                          ${te.status === 'Draft' ? `<button type="button" data-tk-act="advance-tc" data-id="${esc(te.id)}" data-next="Signed" class="h-8 px-3 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/40 text-sky-300 font-bold">Sign</button>` : ''}
                          ${r.isLead && te.status === 'Signed' ? `<button type="button" data-tk-act="advance-tc" data-id="${esc(te.id)}" data-next="Approved" class="h-8 px-3 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 font-bold">Approve</button>` : ''}
                          ${r.isAdmin && te.status === 'Approved' ? `<button type="button" data-tk-act="advance-tc" data-id="${esc(te.id)}" data-next="Locked" class="h-8 px-3 rounded-lg bg-slate-700 hover:bg-slate-600 text-white font-bold">Lock</button>` : ''}
                          ${r.isAdmin && te.status !== 'Locked' && te.status !== 'Requested' ? `<button type="button" data-tk-act="delete-tc" data-id="${esc(te.id)}" class="h-8 px-3 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 text-rose-300 font-bold ml-auto">Delete</button>` : ''}
                        </div>
                      </div>
                    ` : ''}
                  </div>
                `;
              }).join('')}
        </div>
        <div class="grid grid-cols-12 px-4 py-2.5 bg-slate-950/70 border-t border-slate-800 text-xs font-extrabold text-white">
          <div class="col-span-9 text-right pr-2 text-slate-400">Week Total (${filtered.filter((t) => t.status !== 'Requested').length} confirmed)</div>
          <div class="col-span-3 text-right font-mono">${totalHrs.toFixed(2)}h</div>
        </div>
        <div class="px-4 py-2 bg-slate-950/40 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
          <span>${E().state.entriesArchiveStartDate
            ? `Loaded timecards back to <strong class="text-slate-200">${esc(E().state.entriesArchiveStartDate)}</strong> (plus all open clocks &amp; unresolved conflicts).`
            : 'Showing last 180 days (plus all open clocks &amp; unresolved conflicts).'}</span>
          <button type="button" data-tk-act="load-older-entries"
            class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold">
            ${E().state.entriesArchiveStartDate ? 'Load 6 More Months' : 'Load Older Archive'}
          </button>
        </div>
      </div>
    `;
  }

  /* ---------- TAB 4: EMPLOYEE PTO ROSTER (ADMIN ONLY) ---------- */
  function viewPto() {
    const pol = E().state.rules.ptoPolicy;
    return `
      <div class="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 flex flex-wrap items-center justify-between gap-2.5">
        <div class="text-xs text-slate-300">
          Standard: <strong class="text-white">${pol.annualGrantHours}h</strong> hire/anniversary •
          <strong class="text-white">${pol.tier1Rate}/hr</strong> (&lt;${pol.tier1MaxYears} yrs) →
          <strong class="text-white">${pol.tier2Rate}/hr</strong> (${pol.tier1MaxYears}+ yrs) •
          <strong class="text-emerald-400">8h/day default, 40h/wk cap</strong>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" data-tk-act="open-add-pto"
            class="h-9 px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold">
            + Add PTO
          </button>
          <button type="button" data-tk-act="open-pto-policy"
            class="h-9 px-3.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold">
            Standard PTO Formula
          </button>
        </div>
      </div>

      <div class="rounded-2xl bg-slate-900 border border-slate-800 p-3">
        <input id="tkPtoSearch" type="search" value="${esc(ui.ptoSearch)}" placeholder="Search employee roster by name or Sage ID..."
          class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white focus:outline-none focus:border-sky-500" />
      </div>

      <div id="tkPtoList" class="rounded-2xl bg-slate-900 border border-slate-800 overflow-hidden divide-y divide-slate-800"></div>
    `;
  }

  function renderPtoListOnly() {
    const el = document.getElementById('tkPtoList');
    if (!el) return;
    const q = (ui.ptoSearch || '').trim().toLowerCase();
    const list = sortByName(E().getEmployees(true)).filter((emp) =>
      !q || `${emp.full_name} ${emp.sage_emp_id || ''}`.toLowerCase().includes(q)
    );

    el.innerHTML = list.length === 0
      ? `<div class="p-6 text-center text-xs text-slate-500">No employees match your search.</div>`
      : list.map((emp) => {
          const info = E().calcEmployeePtoStatus(emp);
          return `
            <div class="px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div class="min-w-0">
                <div class="font-bold text-white flex items-center gap-2">
                  <span>${esc(emp.full_name)}</span>
                  ${emp.sage_emp_id ? `<span class="text-[10px] font-mono text-slate-400">#${esc(emp.sage_emp_id)}</span>` : ''}
                  ${info.isCustom ? `<span class="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 text-[10px] font-bold">Custom</span>` : ''}
                </div>
                <div class="text-[11px] text-slate-400 mt-0.5">
                  Hire: ${esc(emp.hire_date || 'Synced from Sage')} (${info.yearsOfService} yrs) • Rate: ${info.activeRate}/hr • Next +${info.policy.annualGrantHours}h: ${esc(info.nextAnniversary || '—')}
                </div>
              </div>
              <div class="flex items-center gap-3 shrink-0">
                <div class="text-right">
                  <div class="text-sm font-extrabold font-mono text-emerald-400">${info.availableHours.toFixed(2)}h</div>
                  <div class="text-[10px] text-slate-500">Base ${info.baseBalance}h${info.accruedHours ? ` + ${info.accruedHours}h` : ''}</div>
                </div>
                <button type="button" data-tk-act="open-emp-pto" data-id="${esc(emp.id)}"
                  class="h-8 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-xs font-bold text-white">
                  Edit PTO
                </button>
              </div>
            </div>
          `;
        }).join('');
  }

  /* ---------- TAB 5: DAILY FIELD LOG (SEARCH, PERIOD FILTER, AUDIT TRAIL & CSV EXPORT) ---------- */
  function getFilteredDailyLogs() {
    const q = String(ui.logSearch || '').trim().toLowerCase();
    const todayStr = getLocalDateStr(new Date());
    const now = new Date();
    const d7 = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
    const d30 = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
    const d7Str = getLocalDateStr(d7);
    const d30Str = getLocalDateStr(d30);
    const monthPrefix = todayStr.slice(0, 7);

    return (E().state.dailyLogs || []).filter((dl) => {
      if (ui.logJobFilter !== 'ALL' && dl.jobId !== ui.logJobFilter) return false;
      const d = String(dl.date || '');
      if (ui.logPeriodFilter === 'TODAY' && d !== todayStr) return false;
      if (ui.logPeriodFilter === '7D' && d < d7Str) return false;
      if (ui.logPeriodFilter === '30D' && d < d30Str) return false;
      if (ui.logPeriodFilter === 'MONTH' && !d.startsWith(monthPrefix)) return false;
      if (q) {
        const jobName = E().findJob(dl.jobId)?.name || dl.jobId || '';
        const hay = `${jobName} ${dl.author || ''} ${dl.weather || ''} ${dl.notes || ''} ${d}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function buildFieldLogCardsHtml(logs) {
    const outboxSum = E().getOutboxSummary ? E().getOutboxSummary() : { pendingLogIds: new Set(), pendingPhotoLogIds: new Set() };
    const totalCy = logs.reduce((s, dl) => s + (Number(dl.concreteYards) || 0), 0);
    const totalPhotos = logs.reduce((s, dl) => s + (E().normalizeDailyLogPhotos ? E().normalizeDailyLogPhotos(dl.photos).length : 0), 0);
    const queuedCount = logs.filter((dl) => outboxSum.pendingLogIds.has(dl.id) || outboxSum.pendingPhotoLogIds.has(dl.id)).length;

    const summaryStrip = `
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <div class="rounded-xl bg-slate-900 border border-slate-800 px-3 py-2">
          <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Matching Logs</div>
          <div class="text-base font-mono font-black text-white">${logs.length}</div>
        </div>
        <div class="rounded-xl bg-slate-900 border border-slate-800 px-3 py-2">
          <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Total Concrete</div>
          <div class="text-base font-mono font-black text-emerald-300">${totalCy.toFixed(1)} CY</div>
        </div>
        <div class="rounded-xl bg-slate-900 border border-slate-800 px-3 py-2">
          <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Field Photos</div>
          <div class="text-base font-mono font-black text-sky-300">${totalPhotos}</div>
        </div>
        <div class="rounded-xl bg-slate-900 border border-slate-800 px-3 py-2">
          <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Sync Status</div>
          <div class="text-sm font-extrabold ${queuedCount > 0 ? 'text-amber-300' : 'text-emerald-400'}">${queuedCount > 0 ? `${queuedCount} Queued` : 'All Synced'}</div>
        </div>
      </div>
    `;

    const listHtml = `
      <div class="rounded-2xl bg-slate-900 border border-slate-800 divide-y divide-slate-800 overflow-hidden">
        ${logs.length === 0
          ? `<div class="p-6 text-center text-xs text-slate-500">No daily field logs match your current filters.</div>`
          : logs.map((dl) => {
              const job = E().findJob(dl.jobId);
              const canEdit = E().canEditDailyLog?.(dl) ?? roleInfo().isLead;
              const canDel = E().canDeleteDailyLog?.(dl) ?? roleInfo().isLead;
              const photos = E().normalizeDailyLogPhotos ? E().normalizeDailyLogPhotos(dl.photos) : [];
              const isQueuedLog = outboxSum.pendingLogIds.has(dl.id);
              const isQueuedPhotos = !isQueuedLog && outboxSum.pendingPhotoLogIds.has(dl.id);
              const trail = E().getDailyLogAuditTrail ? E().getDailyLogAuditTrail(dl.id) : [];
              const trailOpen = ui.expandedLogTrailId === dl.id;

              return `
                <div class="p-4 space-y-2.5 text-xs">
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="font-extrabold text-white truncate">${esc(job ? job.name : dl.jobId)}${job?.isCustom ? ' <span class="text-emerald-400 text-[10px]">(Manual)</span>' : ''}</span>
                        ${isQueuedLog ? `<span class="px-2 py-0.5 rounded-full bg-amber-500/20 border border-amber-500/50 text-amber-300 text-[10px] font-extrabold">Queued Offline</span>` : ''}
                        ${isQueuedPhotos ? `<span class="px-2 py-0.5 rounded-full bg-sky-500/20 border border-sky-500/50 text-sky-300 text-[10px] font-extrabold">Photos Queued</span>` : ''}
                      </div>
                      <div class="flex flex-wrap items-center gap-2 text-[11px] text-sky-300 font-semibold mt-0.5">
                        <span class="font-mono text-slate-400">${esc(dl.date)}</span>
                        <span>• ${esc(dl.author)}</span>
                        ${dl.weather ? `<span>• ${esc(dl.weather)}</span>` : ''}
                        <span>• Crew: ${dl.crewCount}</span>
                        <span class="px-2 py-0.5 rounded-full bg-slate-800 text-emerald-300 font-mono font-bold">Concrete: ${(Number(dl.concreteYards) || 0).toFixed(1)} CY</span>
                        ${photos.length > 0 ? `<span class="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/30 font-mono font-bold">${photos.length} Photo${photos.length === 1 ? '' : 's'}</span>` : ''}
                      </div>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                      ${trail.length > 0 ? `
                        <button type="button" data-tk-act="toggle-log-trail" data-id="${esc(dl.id)}"
                          class="h-7 px-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-[10px] font-bold text-slate-300 transition">
                          Trail (${trail.length})
                        </button>
                      ` : ''}
                      ${canEdit ? `
                        <button type="button" data-tk-act="edit-log" data-id="${esc(dl.id)}"
                          class="h-7 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-[11px] font-bold text-slate-200 transition">
                          Edit
                        </button>
                      ` : ''}
                      ${canDel ? `
                        <button type="button" data-tk-act="delete-log" data-id="${esc(dl.id)}"
                          class="h-7 px-2.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 text-[11px] font-bold text-rose-300 transition">
                          Delete
                        </button>
                      ` : ''}
                    </div>
                  </div>
                  ${dl.notes ? `<p class="text-slate-300 leading-relaxed whitespace-pre-line">${esc(dl.notes)}</p>` : ''}
                  ${photos.length > 0 ? `
                    <div class="flex items-center gap-2 overflow-x-auto pb-1">
                      ${photos.map((ph, idx) => `
                        <button type="button" data-tk-act="view-log-photo" data-log-id="${esc(dl.id)}" data-photo-idx="${idx}"
                          class="relative w-20 h-20 rounded-xl overflow-hidden bg-slate-950 border border-slate-700 hover:border-sky-400 shrink-0 transition">
                          <img ${typeof window.actBuildPrivateImgAttr === 'function' ? window.actBuildPrivateImgAttr(ph.url) : `src="${esc(ph.url)}"`} alt="Daily log photo ${idx + 1}" loading="lazy" decoding="async" class="w-full h-full object-cover" />
                          ${ph.url.startsWith('data:') ? `<span class="absolute bottom-1 left-1 px-1 py-0.5 rounded bg-amber-500/90 text-[8px] font-extrabold text-slate-950">Queued</span>` : ''}
                        </button>
                      `).join('')}
                    </div>
                  ` : ''}
                  ${trailOpen && trail.length > 0 ? `
                    <div class="rounded-xl bg-slate-950 border border-slate-800 p-2.5 space-y-1">
                      <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Daily Log Audit Trail</div>
                      ${trail.map((a) => `
                        <div class="text-[11px] text-slate-300 flex flex-wrap items-baseline justify-between gap-1">
                          <span><strong class="text-white">${esc(a.actor || 'System')}</strong> — ${esc(a.summary || a.action)}</span>
                          <span class="font-mono text-[10px] text-slate-500">${esc(a.ts ? new Date(a.ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '')}</span>
                        </div>
                      `).join('')}
                    </div>
                  ` : ''}
                </div>`;
            }).join('')}
      </div>
      <div class="text-center pt-1 flex flex-wrap items-center justify-center gap-2">
        ${E().state.logsArchiveStartDate
          ? `<span class="text-[11px] text-slate-400">Loaded back to <strong class="text-slate-200">${esc(E().state.logsArchiveStartDate)}</strong></span>`
          : ''}
        <button type="button" data-tk-act="load-older-logs"
          class="h-8 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 text-[11px] font-bold transition">
          ${E().state.logsArchiveStartDate ? 'Load 6 More Months of Logs' : 'Load Logs Older Than 180 Days'}
        </button>
      </div>
    `;

    return summaryStrip + listHtml;
  }

  function renderFieldLogListOnly() {
    const box = document.getElementById('tkFieldLogListBox');
    if (!box) return;
    box.innerHTML = buildFieldLogCardsHtml(getFilteredDailyLogs());
  }

  function viewFieldLog() {
    const customJobs = E().getCustomJobsFromHistory ? E().getCustomJobsFromHistory() : [];
    const filterJobs = [...E().getJobs(true), ...customJobs];
    const logs = getFilteredDailyLogs();

    return `
      <div class="rounded-2xl bg-slate-900 border border-slate-800 p-3 space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 flex-1 min-w-[220px]">
            <input id="tkLogSearch" type="search" value="${esc(ui.logSearch)}" placeholder="Search job, author, weather, notes..."
              class="h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white flex-1 min-w-[180px]" />
            <select id="tkLogJobFilter" class="h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white max-w-[220px]">
              <option value="ALL">All Jobs (${E().state.dailyLogs.length} logs)</option>
              ${filterJobs.map((j) => `<option value="${esc(j.id)}" ${ui.logJobFilter === j.id ? 'selected' : ''}>${esc(j.name)}${j.isCustom ? ' (Manual)' : ''}</option>`).join('')}
            </select>
            <select id="tkLogPeriodFilter" class="h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white">
              <option value="ALL" ${ui.logPeriodFilter === 'ALL' ? 'selected' : ''}>All Loaded</option>
              <option value="TODAY" ${ui.logPeriodFilter === 'TODAY' ? 'selected' : ''}>Today</option>
              <option value="7D" ${ui.logPeriodFilter === '7D' ? 'selected' : ''}>Last 7 Days</option>
              <option value="30D" ${ui.logPeriodFilter === '30D' ? 'selected' : ''}>Last 30 Days</option>
              <option value="MONTH" ${ui.logPeriodFilter === 'MONTH' ? 'selected' : ''}>This Month</option>
            </select>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button type="button" data-tk-act="export-daily-logs"
              class="h-9 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-bold">
              ⬇ Export CSV
            </button>
            <button type="button" data-tk-act="open-add-log"
              class="h-9 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold">
              + New Daily Log
            </button>
          </div>
        </div>
      </div>

      <div id="tkFieldLogListBox" class="space-y-3">
        ${buildFieldLogCardsHtml(logs)}
      </div>
    `;
  }

  function openSyncQueueModal() {
    if (E()?.state?.kioskLocked) {
      toast('Unlock Kiosk Mode to inspect or modify the sync queue.', true);
      return;
    }
    const outbox = Array.isArray(E()?.state?.outbox) ? E().state.outbox : [];
    const r = roleInfo();
    const bodyHtml = outbox.length === 0
      ? `<div class="py-6 text-center text-xs text-emerald-300 font-bold">All timekeeping updates are synced to the cloud.</div>`
      : `
        <p class="text-xs text-slate-300">
          Items below are safely saved in this device's persistent IndexedDB storage and auto-sync when online.
        </p>
        <div class="space-y-2 max-h-[52vh] overflow-y-auto custom-scroll pr-1">
          ${outbox.map((op) => {
            const attempts = Number(op.attempts) || 0;
            const labelMap = {
              UPSERT_ACTIVE_CLOCK: 'Active Clock Punch',
              DELETE_ACTIVE_CLOCK: 'Clock-Out Clear',
              UPSERT_TIME_ENTRY: 'Timecard Entry',
              DELETE_TIME_ENTRY: 'Delete Timecard Entry',
              UPLOAD_PUNCH_PHOTOS: 'Punch Verification Photo(s)',
              UPSERT_DAILY_LOG: 'Daily Field Log',
              UPLOAD_DAILY_LOG_PHOTOS: 'Daily Log Photo(s)',
              DELETE_DAILY_LOG: 'Delete Daily Log',
              UPSERT_AUDIT: 'Audit Trail Entry'
            };
            const niceLabel = labelMap[op.type] || op.type;
            return `
              <div class="rounded-xl bg-slate-950 border ${attempts >= 2 ? 'border-rose-500/50' : 'border-slate-800'} p-3 space-y-1 text-xs">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-extrabold text-white">${esc(niceLabel)}</span>
                  <span class="font-mono text-[10px] text-slate-400">${esc(op.createdAt ? new Date(op.createdAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '')}</span>
                </div>
                ${attempts > 0 ? `<div class="text-[11px] text-rose-300 font-semibold">Retry #${attempts}${op.lastError ? ` — ${esc(op.lastError)}` : ''}</div>` : `<div class="text-[11px] text-amber-300">Waiting for sync...</div>`}
                ${(r.isAdmin || r.isLead) && attempts >= 2 ? `
                  <div class="pt-1 flex justify-end">
                    <button type="button" data-tk-queue-dismiss="${esc(op.opId)}"
                      class="h-7 px-2.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 text-[10px] font-bold">
                      Remove Stuck Item
                    </button>
                  </div>
                ` : ''}
              </div>
            `;
          }).join('')}
        </div>
      `;
    openModal({
      title: `Offline Sync Queue (${outbox.length})`,
      bodyHtml,
      footerHtml: `
        <button type="button" id="tkQueueCloseBtn" class="h-9 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold">Close</button>
        ${outbox.length > 0 ? `<button type="button" id="tkQueueRetryAllBtn" class="h-9 px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-extrabold">Retry All Now</button>` : ''}
      `
    });
    const closeBtn = document.getElementById('tkQueueCloseBtn');
    if (closeBtn) closeBtn.onclick = closeModal;
    const retryBtn = document.getElementById('tkQueueRetryAllBtn');
    if (retryBtn) {
      retryBtn.onclick = async () => {
        retryBtn.disabled = true;
        retryBtn.textContent = 'Syncing...';
        await E().flushOutbox({ silent: false, force: true });
        await E().syncFromSupabase({ includeAll: false, includeDailyLogs: true });
        closeModal();
        renderBody();
      };
    }
    document.querySelectorAll('[data-tk-queue-dismiss]').forEach((b) => {
      b.onclick = async () => {
        if (E()?.state?.kioskLocked) {
          toast('Unlock Kiosk Mode to remove queued items.', true);
          closeModal();
          return;
        }
        const opId = b.getAttribute('data-tk-queue-dismiss');
        if (!confirm('Remove this stuck queued item from this device? Only remove if it is permanently failing and no longer needed.')) return;
        await E().dismissOutboxOp(opId);
        openSyncQueueModal();
        renderBody();
      };
    });
  }

  /* ---------- TAB 6: KIOSK MODE (SERVER-VERIFIED 4-6 DIGIT KIOSK PIN) ---------- */
  function viewKiosk() {
    const locked = Boolean(E().state.kioskLocked);
    const photoReq = Boolean(E().state.rules.kioskRequirePhoto);
    const r = roleInfo();
    const emp = ui.kioskEmpId ? E().findEmployee(ui.kioskEmpId) : null;
    const activeEmps = sortByName(E().getEmployees(true));

    if (ui.kioskPendingEmpId && !activeEmps.some((e) => e.id === ui.kioskPendingEmpId)) {
      ui.kioskPendingEmpId = '';
    }

    const topBar = locked ? `
      <div class="max-w-md mx-auto rounded-2xl bg-slate-900 border border-sky-500/50 px-4 py-3 flex items-center justify-between">
        <span class="text-xs font-extrabold text-sky-300">Kiosk Mode Locked</span>
        <button type="button" data-tk-act="open-kiosk-exit"
          class="h-8 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-xs font-bold text-amber-300">
          Admin Exit
        </button>
      </div>
    ` : (r.isAdmin ? `
      <div class="max-w-md mx-auto rounded-2xl bg-slate-900 border border-slate-800 p-3 flex flex-wrap items-center justify-between gap-2">
        <button type="button" data-tk-act="toggle-kiosk-photo"
          class="h-9 px-3 rounded-xl text-xs font-bold border ${
            photoReq ? 'bg-sky-500/20 text-sky-300 border-sky-500/40' : 'bg-slate-800 text-slate-400 border-slate-700'
          }">
          Photo Check: ${photoReq ? 'ON' : 'OFF'}
        </button>
        <button type="button" data-tk-act="lock-kiosk"
          class="h-9 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold">
          Lock Into Kiosk Mode
        </button>
      </div>
    ` : '');

    if (!emp) {
      return `
        ${topBar}
        <div class="max-w-sm mx-auto rounded-3xl bg-slate-900 border border-slate-800 p-5 space-y-4">
          <div class="text-center">
            <h3 class="text-base font-extrabold text-white">Kiosk Sign-In</h3>
            <p class="text-[11px] text-slate-400 mt-0.5">Select your name and enter your 4–6 digit Kiosk PIN</p>
          </div>

          <div>
            <label for="tkKioskEmpSelect" class="block text-[11px] font-bold text-slate-300 mb-1">Employee Name</label>
            <select id="tkKioskEmpSelect" ${ui.kioskVerifying ? 'disabled' : ''}
              class="w-full h-11 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white focus:outline-none focus:border-sky-500">
              <option value="">— Select Your Name —</option>
              ${activeEmps.map((e) => `<option value="${esc(e.id)}" ${ui.kioskPendingEmpId === e.id ? 'selected' : ''}>${esc(e.full_name)}</option>`).join('')}
            </select>
          </div>

          <div class="space-y-1.5">
            <div class="flex justify-center gap-1.5 sm:gap-2">
              ${[0, 1, 2, 3, 4, 5].map((i) => `
                <div class="w-8 sm:w-9 h-11 rounded-xl border-2 flex items-center justify-center text-lg font-extrabold ${
                  ui.kioskPin.length > i
                    ? 'border-sky-400 bg-sky-500/20 text-white'
                    : i >= 4
                      ? 'border-slate-800 border-dashed bg-slate-950/60 text-slate-700'
                      : 'border-slate-700 bg-slate-950 text-slate-600'
                }">
                  ${ui.kioskPin.length > i ? '•' : ''}
                </div>
              `).join('')}
            </div>
            <div class="text-center text-[10px] text-slate-500">Enter 4–6 digits, then tap <strong class="text-emerald-400">Go</strong></div>
          </div>

          ${ui.kioskVerifying ? `
            <div class="text-center text-xs font-bold text-sky-300 animate-pulse">Verifying PIN...</div>
          ` : ''}

          <div class="grid grid-cols-3 gap-2">
            ${['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Clear', '0', 'Go'].map((k) => `
              <button type="button" data-tk-act="kiosk-key" data-key="${k}" ${ui.kioskVerifying ? 'disabled' : ''}
                class="h-12 rounded-xl font-extrabold transition disabled:opacity-50 ${
                  k === 'Go'
                    ? 'bg-emerald-600 hover:bg-emerald-500 text-white text-sm'
                    : k === 'Clear'
                      ? 'bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs'
                      : 'bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white text-lg'
                }">
                ${k}
              </button>
            `).join('')}
          </div>
        </div>
      `;
    }

    const ac = E().state.activeClocks[emp.id];
    const activeJob = ac ? E().findJob(ac.jobId) : null;
    return `
      ${topBar}
      <div class="max-w-md mx-auto rounded-3xl bg-slate-900 border border-slate-800 p-5 space-y-4">
        <div class="flex items-center justify-between border-b border-slate-800 pb-3">
          <h3 class="text-base font-extrabold text-white">${esc(emp.full_name)}</h3>
          <button type="button" data-tk-act="kiosk-logout"
            class="h-8 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-300">
            Switch User
          </button>
        </div>
        ${photoReq ? `
          <div class="p-2.5 rounded-xl bg-sky-500/15 border border-sky-500/30 text-[11px] font-semibold text-sky-200">
            Live photo verification enabled for kiosk clock-ins.
          </div>
        ` : ''}
        ${ac ? `
          <div class="p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/40 space-y-3">
            <div class="text-xs font-bold text-emerald-300">Currently Clocked In — ${esc(activeJob ? activeJob.name : ac.jobId)}</div>
            <button type="button" data-tk-act="kiosk-clock-out"
              class="w-full h-11 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-sm font-extrabold">
              Clock Out Now
            </button>
          </div>
        ` : `
          ${renderHierarchyFields('tkKiosk', '', emp.default_work_class_id || '')}
          <button type="button" data-tk-act="kiosk-clock-in"
            class="w-full h-11 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-extrabold">
            ${photoReq ? 'Take Photo & Clock In' : 'Confirm Kiosk Clock In'}
          </button>
        `}
      </div>
    `;
  }

  /* ---------- TAB 7: ADMIN SETUP (PW FLAGS, WORK CLASSES, SELF-CLOCK, EXPORTS) ---------- */
  function viewSetup() {
    const rules = E().state.rules;
    const pwJobs = E().getJobs(false).filter((j) => j.is_prevailing_wage);
    let wcScope = ui.wcScopeJobId || 'STANDARD';
    if (wcScope !== 'STANDARD' && !pwJobs.some((j) => j.id === wcScope)) wcScope = 'STANDARD';
    const scopeJob = wcScope === 'STANDARD' ? null : pwJobs.find((j) => j.id === wcScope);
    const hasCustomWc = Boolean(scopeJob && Array.isArray(scopeJob.work_class_overrides));
    const wcList = scopeJob ? E().getWorkClassificationsForJob(scopeJob.id) : E().state.workClassifications;
    const pending = E().state.outbox.length;

    return `
      ${renderWeekBar(`
        <button type="button" data-tk-act="sync-now" class="h-8 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] font-bold text-sky-300">
          ↻ Sync Cloud${pending ? ` (${pending})` : ''}
        </button>
      `)}

      <div class="rounded-2xl bg-slate-900 border border-slate-800 p-4 space-y-3">
        <div>
          <h3 class="text-sm font-extrabold text-white">Sage 300 CRE Hours Exports</h3>
          <p class="text-[11px] text-slate-400">Exports raw minute-accurate hours (REG &amp; PTO) for the week selected above. Zero dollar rates or OT tiers.</p>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <button type="button" data-tk-act="export-sage-txt" class="h-10 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold">Sage 300 Import (.TXT)</button>
          <button type="button" data-tk-act="export-hours-csv" class="h-10 px-3 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold">Weekly Hours (.CSV)</button>
          <button type="button" data-tk-act="export-pw-csv" class="h-10 px-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-extrabold">Prevailing Wage (.CSV)</button>
        </div>
      </div>

      <div class="rounded-2xl bg-slate-900 border border-slate-800 p-4 space-y-2.5">
        <h3 class="text-sm font-extrabold text-white">Clock-Out &amp; Kiosk Controls</h3>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
          <button type="button" data-tk-act="toggle-rule-injury"
            class="p-3 rounded-xl border text-left flex items-center justify-between gap-2 ${
              rules.requireInjurySignOff ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200' : 'bg-slate-950 border-slate-800 text-slate-400'
            }">
            <span class="font-bold">Daily No-Injury Sign-Off on Clock Out</span>
            <span class="font-mono font-extrabold">${rules.requireInjurySignOff ? 'ON' : 'OFF'}</span>
          </button>
          <button type="button" data-tk-act="toggle-rule-kiosk-photo"
            class="p-3 rounded-xl border text-left flex items-center justify-between gap-2 ${
              rules.kioskRequirePhoto ? 'bg-sky-500/15 border-sky-500/40 text-sky-200' : 'bg-slate-950 border-slate-800 text-slate-400'
            }">
            <span class="font-bold">Require Photo Check in Kiosk Mode</span>
            <span class="font-mono font-extrabold">${rules.kioskRequirePhoto ? 'ON' : 'OFF'}</span>
          </button>
        </div>
      </div>

      <div class="rounded-2xl bg-slate-900 border border-slate-800 p-4 space-y-3">
        <div>
          <h3 class="text-sm font-extrabold text-white">Jobs — Prevailing Wage Classification Requirement</h3>
          <p class="text-[11px] text-slate-400">Turn ON for any job that requires a Work Classification in addition to the Cost Code.</p>
        </div>
        <input id="tkSetupJobSearch" type="search" value="${esc(ui.setupJobSearch)}" placeholder="Search active jobs..."
          class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white focus:outline-none focus:border-sky-500" />
        <div id="tkSetupJobsList" class="divide-y divide-slate-800 max-h-72 overflow-y-auto custom-scroll"></div>
      </div>

      <div class="rounded-2xl bg-slate-900 border border-slate-800 p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-sm font-extrabold text-white">Prevailing Wage Work Classifications</h3>
          <div class="flex items-center gap-2">
            ${scopeJob && !hasCustomWc
              ? `<button type="button" data-tk-act="customize-job-wc" data-id="${esc(scopeJob.id)}" class="h-8 px-3 rounded-lg bg-amber-500/20 text-amber-300 border border-amber-500/40 text-xs font-bold">Customize for Job</button>`
              : `<button type="button" data-tk-act="open-add-wc" class="h-8 px-3 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold">+ Add Class</button>`}
            ${scopeJob && hasCustomWc
              ? `<button type="button" data-tk-act="reset-job-wc" data-id="${esc(scopeJob.id)}" class="h-8 px-3 rounded-lg bg-rose-500/15 text-rose-300 border border-rose-500/40 text-xs font-bold">Reset</button>`
              : ''}
          </div>
        </div>
        <select id="tkWcScope" class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white">
          <option value="STANDARD" ${wcScope === 'STANDARD' ? 'selected' : ''}>Company Standard Classifications</option>
          ${pwJobs.map((j) => `<option value="${esc(j.id)}" ${wcScope === j.id ? 'selected' : ''}>${esc(j.name)}${Array.isArray(j.work_class_overrides) ? ' [Custom]' : ' (Standard)'}</option>`).join('')}
        </select>
        <div class="divide-y divide-slate-800 text-xs">
          ${wcList.map((w) => `
            <div class="py-2.5 flex items-center justify-between gap-2">
              <div class="min-w-0">
                <span class="font-mono font-bold text-amber-300">${esc(w.code)}</span>
                <span class="text-slate-300 ml-1.5">${esc(w.name)}</span>
              </div>
              ${(!scopeJob || hasCustomWc) ? `
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" data-tk-act="edit-wc" data-id="${esc(w.id)}" class="h-7 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-[11px]">Edit</button>
                  <button type="button" data-tk-act="delete-wc" data-id="${esc(w.id)}" class="h-7 px-2.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 font-bold text-[11px]">Remove</button>
                </div>
              ` : `<span class="text-[10px] text-slate-500">Standard</span>`}
            </div>
          `).join('')}
        </div>
      </div>

      <div class="rounded-2xl bg-slate-900 border border-slate-800 p-4 space-y-3">
        <div>
          <h3 class="text-sm font-extrabold text-white">Crew Self-Clock Privileges</h3>
          <p class="text-[11px] text-slate-400">Admins, PMs, and Supervisors can always self-clock. Enable below for specific crew members (live punches with required Clock-In &amp; End-Break verification photos; no backdating or edits).</p>
        </div>
        <input id="tkSetupEmpSearch" type="search" value="${esc(ui.setupEmpSearch)}" placeholder="Search crew members..."
          class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white focus:outline-none focus:border-sky-500" />
        <div id="tkSetupEmpsList" class="divide-y divide-slate-800 max-h-72 overflow-y-auto custom-scroll"></div>
      </div>
    `;
  }

  function renderSetupJobsListOnly() {
    const el = document.getElementById('tkSetupJobsList');
    if (!el) return;
    const q = (ui.setupJobSearch || '').trim().toLowerCase();
    const jobs = E().getJobs(false).filter((j) =>
      !q || `${j.name} ${j.sage_job_number || ''}`.toLowerCase().includes(q)
    );
    el.innerHTML = jobs.length === 0
      ? `<div class="py-4 text-center text-xs text-slate-500">No active jobs match.</div>`
      : jobs.map((j) => `
          <div class="py-2.5 flex items-center justify-between gap-2 text-xs">
            <div class="min-w-0">
              <span class="font-bold text-white truncate block">${esc(j.name)}</span>
            </div>
            <button type="button" data-tk-act="toggle-job-pw" data-id="${esc(j.id)}"
              class="h-8 px-3 rounded-lg text-[11px] font-extrabold border shrink-0 transition ${
                j.is_prevailing_wage
                  ? 'bg-amber-500/20 text-amber-300 border-amber-500/50'
                  : 'bg-slate-800 text-slate-400 border-slate-700 hover:text-white'
              }">
              ${j.is_prevailing_wage ? 'PW: ON' : 'PW: OFF'}
            </button>
          </div>
        `).join('');
  }

  function renderSetupEmpsListOnly() {
    const el = document.getElementById('tkSetupEmpsList');
    if (!el) return;
    const q = (ui.setupEmpSearch || '').trim().toLowerCase();
    const crewOnly = sortByName(E().getEmployees(true)).filter((emp) => {
      if (E().getEmployeeRole(emp) !== 'crew') return false;
      if (q && !`${emp.full_name} ${emp.sage_emp_id || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });

    el.innerHTML = crewOnly.length === 0
      ? `<div class="py-4 text-center text-xs text-slate-500">No crew members match.</div>`
      : crewOnly.map((emp) => `
          <div class="py-2.5 flex items-center justify-between gap-2 text-xs">
            <span class="font-bold text-white truncate">${esc(emp.full_name)}</span>
            <button type="button" data-tk-act="toggle-self-clock" data-id="${esc(emp.id)}"
              class="h-8 px-3 rounded-lg text-[11px] font-extrabold border shrink-0 transition ${
                emp.can_self_clock
                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                  : 'bg-slate-800 text-slate-400 border-slate-700 hover:text-white'
              }">
              ${emp.can_self_clock ? 'Self-Clock: ON' : 'Supervisor Only'}
            </button>
          </div>
        `).join('');
  }

  // =========================================================================
  // 5. FEATURE MODALS (CLOCK-OUT, DAILY LOG, PTO REQUEST, MANUAL/EDIT, PTO)
  // =========================================================================
  function openClockOutModal(empId, opts = {}) {
    const isKiosk = Boolean(opts && opts.isKiosk);
    const onComplete = typeof opts?.onComplete === 'function' ? opts.onComplete : null;
    const kioskAutoCloseMs = Math.max(0, Number(opts?.kioskAutoCloseMs) || 0);
    const emp = E().findEmployee(empId);
    const isSup = !isKiosk && E().getEmployeeRole(emp) === 'supervisor';
    const requireSign = Boolean(E().state.rules.requireInjurySignOff);
    const ac = E().state.activeClocks[empId];
    const activeJobId = ac?.jobId || E().getJobs(false)[0]?.id || '';

    openModal({
      title: isKiosk
        ? `${emp?.full_name || 'Employee'} — Safety Sign-Off`
        : (isSup ? 'Supervisor Clock Out & Daily Log' : 'Clock Out & Safety Sign-Off'),
      bodyHtml: `
        <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-2">
          <div class="font-bold text-white">Daily Attestation</div>
          <p class="text-slate-400">I certify my hours are accurate, I took required breaks, and I sustained <strong class="text-white">no unreported injuries</strong> today.</p>
          <div class="flex gap-4 pt-1">
            <label class="flex items-center gap-1.5 font-bold text-emerald-400 cursor-pointer"><input type="radio" name="tkInj" value="no" checked /> No Injuries</label>
            <label class="flex items-center gap-1.5 font-bold text-rose-400 cursor-pointer"><input type="radio" name="tkInj" value="yes" /> Report Injury</label>
          </div>
        </div>
        <div id="tkInjWrap" class="hidden">
          <label class="block font-bold text-rose-300 mb-1">Incident Details</label>
          <textarea id="tkInjNotes" rows="2" class="w-full rounded-xl bg-slate-950 border border-rose-500/60 p-2.5 text-white"></textarea>
        </div>
        ${isSup ? `
          <div class="p-3 rounded-xl bg-sky-500/10 border border-sky-500/30 space-y-2.5">
            <div class="font-bold text-sky-300">Supervisor Daily Field Log</div>
            <div class="grid grid-cols-3 gap-2">
              <div>
                <label class="block text-[11px] font-bold text-slate-300 mb-1">Concrete (CY)</label>
                <input id="tkCoYards" type="text" inputmode="decimal" value="0" class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-white font-bold" />
              </div>
              <div>
                <label class="block text-[11px] font-bold text-slate-300 mb-1">Crew Count</label>
                <input id="tkCoCrew" type="text" inputmode="numeric" value="${Math.max(1, E().getSupervisorCrewIds(empId).length)}" class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-white font-bold" />
              </div>
              <div>
                <label class="block text-[11px] font-bold text-slate-300 mb-1">Weather</label>
                <input id="tkCoWeather" type="text" value="Clear" class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-white" />
              </div>
            </div>
            <div>
              <label class="block text-[11px] font-bold text-slate-300 mb-1">Daily Field Notes <span class="text-rose-400">*</span></label>
              <textarea id="tkCoDlNotes" rows="2" placeholder="Pour progress, prep, inspections, delays..." class="w-full rounded-xl bg-slate-950 border border-slate-700 p-2.5 text-white"></textarea>
            </div>
            ${buildDailyLogPhotoSectionHtml('tkCo')}
          </div>
        ` : `
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Shift Notes (Optional)</label>
            <input id="tkCoNotes" type="text" class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-white" />
          </div>
        `}
        ${requireSign ? `
          <div>
            <div class="flex items-center justify-between mb-1">
              <label class="text-[11px] font-bold text-slate-300">Signature</label>
              <button id="tkSigClear" type="button" class="text-[11px] font-bold text-sky-400">Clear</button>
            </div>
            <canvas id="tkSigCanvas" width="440" height="100" class="tk-sig-pad w-full h-24 rounded-xl bg-slate-950 border border-slate-700"></canvas>
          </div>
        ` : ''}
      `,
      footerHtml: `
        <button id="tkCoCancel" type="button" class="h-9 px-3.5 rounded-xl bg-slate-800 text-xs font-bold text-slate-300">Cancel</button>
        <button id="tkCoSubmit" type="button" class="h-9 px-4 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-extrabold">
          ${isSup ? 'Save Log & Clock Out' : 'Complete Clock Out'}
        </button>
      `
    });

    if (kioskAutoCloseMs > 0) {
      const signOffEpoch = _tkModalEpoch;
      _tkKioskSignOffTimer = setTimeout(() => {
        _tkKioskSignOffTimer = null;
        if (_tkModalEpoch === signOffEpoch) closeModal();
      }, kioskAutoCloseMs);
    }

    const coPhotoPicker = isSup ? wireDailyLogPhotoPicker('tkCo', []) : null;

    document.getElementById('tkCoCancel').onclick = closeModal;
    document.querySelectorAll('input[name="tkInj"]').forEach((rad) => {
      rad.onchange = () => document.getElementById('tkInjWrap').classList.toggle('hidden', rad.value !== 'yes');
    });

    const canvas = document.getElementById('tkSigCanvas');
    if (canvas) {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2.5;
        ctx.lineCap = 'round';
        let drawing = false;
        const pt = (ev) => {
          const rect = canvas.getBoundingClientRect();
          const rw = rect.width || canvas.width || 1;
          const rh = rect.height || canvas.height || 1;
          return { x: (ev.clientX - rect.left) * (canvas.width / rw), y: (ev.clientY - rect.top) * (canvas.height / rh) };
        };
        canvas.addEventListener('pointerdown', (ev) => {
          try { canvas.setPointerCapture(ev.pointerId); } catch {}
          drawing = true;
          const p = pt(ev);
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
        });
        canvas.addEventListener('pointermove', (ev) => {
          if (!drawing) return;
          const p = pt(ev);
          ctx.lineTo(p.x, p.y);
          ctx.stroke();
        });
        const stopDrawing = () => { drawing = false; };
        canvas.addEventListener('pointerup', stopDrawing);
        canvas.addEventListener('pointercancel', stopDrawing);
        canvas.addEventListener('lostpointercapture', stopDrawing);
        document.getElementById('tkSigClear').onclick = () => ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    }

    const coSubmitBtn = document.getElementById('tkCoSubmit');
    coSubmitBtn.onclick = async () => {
      if (coSubmitBtn.disabled) return;
      const inj = document.querySelector('input[name="tkInj"]:checked')?.value === 'yes';
      const injNotes = document.getElementById('tkInjNotes')?.value.trim() || '';
      let notes = document.getElementById('tkCoNotes')?.value.trim() || '';
      if (isSup) {
        if (coPhotoPicker?.isBusy()) {
          return toast('Wait for photos to finish processing...', true);
        }
        const dlNotes = document.getElementById('tkCoDlNotes')?.value.trim() || '';
        const dlPhotos = coPhotoPicker ? coPhotoPicker.getPhotos() : [];
        if (!dlNotes && dlPhotos.length === 0) {
          return toast('Enter your Daily Field Log notes or attach a photo before clocking out.', true);
        }
      }
      coSubmitBtn.disabled = true;
      try {
        if (onComplete) {
          closeModal();
          await onComplete({
            signed: true,
            injuryReported: inj,
            injuryNotes: injNotes,
            notes: notes ? `Kiosk clock-out: ${notes}` : 'Kiosk clock-out'
          });
          return;
        }
        if (isSup) {
          const dlNotes = document.getElementById('tkCoDlNotes')?.value.trim() || '';
          const dlPhotos = coPhotoPicker ? coPhotoPicker.getPhotos() : [];
          const cy = Math.max(0, parseFloat(document.getElementById('tkCoYards')?.value) || 0);
          await E().addDailyLog({
            jobId: activeJobId,
            authorId: emp.id,
            author: emp.full_name,
            weather: document.getElementById('tkCoWeather')?.value.trim() || '',
            crewCount: parseInt(document.getElementById('tkCoCrew')?.value, 10) || 1,
            concreteYards: cy,
            notes: dlNotes,
            photos: dlPhotos
          });
          notes = `Daily Log (${cy} CY${dlPhotos.length ? `, ${dlPhotos.length} photo${dlPhotos.length === 1 ? '' : 's'}` : ''})${dlNotes ? `: ${dlNotes}` : ''}`;
        }
        await E().clockOut(empId, {
          injuryReported: inj,
          injuryNotes: injNotes,
          notes,
          signed: true
        });
        closeModal();
        toast(inj ? 'Clocked out & injury noted.' : 'Clocked out.', inj);
        renderBody();
      } catch (err) {
        toast(`Clock out failed: ${err?.message || 'Unknown error'}`, true);
      } finally {
        coSubmitBtn.disabled = false;
      }
    };
  }

  function openDailyLogModal({ defaultJobId = '', authorObj = null, title = '', existingLog = null } = {}) {
    const nlId = notListedId();
    const isEdit = Boolean(existingLog);
    const activeJobs = E().getJobs(false);
    const jobPool = [...activeJobs];
    const initialRawJob = isEdit ? existingLog.jobId : (defaultJobId || jobPool[0]?.id || nlId);
    const isInitialCustom = initialRawJob === nlId || isCustomId(initialRawJob);
    const initialCustomJobName = isCustomId(initialRawJob) ? customText(initialRawJob) : '';

    if (isEdit && !isInitialCustom && existingLog.jobId && !jobPool.some((j) => j.id === existingLog.jobId)) {
      const existingJob = E().findJob(existingLog.jobId);
      jobPool.unshift(existingJob || { id: existingLog.jobId, name: existingLog.jobId });
    }

    const author = authorObj || E().getActiveEmployee();
    const today = getLocalDateStr();
    const defaultCrew = isEdit ? (existingLog.crewCount || 1) : Math.max(1, E().getSupervisorCrewIds(author?.id).length);

    openModal({
      title: title || (isEdit ? 'Edit Daily Field Report' : 'New Daily Field Report'),
      bodyHtml: `
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <div class="sm:col-span-2">
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Job</label>
            <select id="tkDlJob" class="w-full h-10 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white">
              ${jobPool.map((j) => `<option value="${esc(j.id)}" ${!isInitialCustom && j.id === initialRawJob ? 'selected' : ''}>${esc(j.name)}${j.active === false ? ' (Inactive)' : ''}</option>`).join('')}
              <option value="${esc(nlId)}" ${isInitialCustom ? 'selected' : ''}>Not Listed</option>
            </select>
          </div>
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Date</label>
            <input id="tkDlDate" type="date" value="${esc(isEdit ? existingLog.date : today)}"
              class="w-full h-10 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white" />
          </div>
        </div>

        <div id="tkDlCustomWrap" class="${isInitialCustom ? '' : 'hidden'} grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div>
            <label class="block text-[11px] font-bold text-emerald-300 mb-1">Job Name <span class="text-rose-400">*</span></label>
            <input id="tkDlCustomJob" type="text" value="${esc(initialCustomJobName)}" placeholder="Enter Job Name..."
              class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-emerald-500/60 text-xs font-bold text-white focus:outline-none focus:border-emerald-400" />
          </div>
          <div>
            <label class="block text-[11px] font-bold text-emerald-300 mb-1">Cost Code (Optional)</label>
            <input id="tkDlCustomCc" type="text" value="" placeholder="Enter Cost Code..."
              class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-emerald-500/60 text-xs font-bold text-white focus:outline-none focus:border-emerald-400" />
          </div>
        </div>

        <div class="grid grid-cols-3 gap-2">
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Concrete (CY)</label>
            <input id="tkDlYards" type="text" inputmode="decimal" value="${esc(isEdit ? (existingLog.concreteYards ?? 0) : 0)}"
              class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-white font-bold" />
          </div>
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Crew Count</label>
            <input id="tkDlCrew" type="text" inputmode="numeric" value="${esc(defaultCrew)}"
              class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-white font-bold" />
          </div>
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Weather</label>
            <input id="tkDlWeather" type="text" value="${esc(isEdit ? (existingLog.weather || '') : 'Clear')}"
              class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-white" />
          </div>
        </div>

        <div>
          <label class="block text-[11px] font-bold text-slate-300 mb-1">Field Notes</label>
          <textarea id="tkDlNotes" rows="3" placeholder="Pour progress, finish quality, inspections, delays..."
            class="w-full rounded-xl bg-slate-950 border border-slate-700 p-2.5 text-white">${esc(isEdit ? (existingLog.notes || '') : '')}</textarea>
        </div>

        ${buildDailyLogPhotoSectionHtml('tkDl')}

        ${isEdit ? `
          <div>
            <label class="block text-[11px] font-bold text-amber-300 mb-1">Reason for Edit (Optional)</label>
            <input id="tkDlReason" type="text" placeholder="e.g., Added pre-pour photos / corrected yardage"
              class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-amber-500/50 text-xs text-white" />
          </div>
        ` : ''}
      `,
      footerHtml: `
        <button id="tkDlCancel" type="button" class="h-9 px-3.5 rounded-xl bg-slate-800 text-xs font-bold text-slate-300">Cancel</button>
        <button id="tkDlSave" type="button" class="h-9 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold">
          ${isEdit ? 'Review & Save Changes' : 'Save Daily Log'}
        </button>
      `
    });

    const dlPhotoPicker = wireDailyLogPhotoPicker('tkDl', isEdit ? (existingLog.photos || []) : []);

    const dlJobSel = document.getElementById('tkDlJob');
    dlJobSel.onchange = () => {
      const showCustom = dlJobSel.value === nlId;
      document.getElementById('tkDlCustomWrap')?.classList.toggle('hidden', !showCustom);
      if (showCustom) document.getElementById('tkDlCustomJob')?.focus();
    };

    document.getElementById('tkDlCancel').onclick = closeModal;
    const dlSaveBtn = document.getElementById('tkDlSave');
    dlSaveBtn.onclick = async () => {
      if (dlSaveBtn.disabled) return;
      if (dlPhotoPicker.isBusy()) {
        return toast('Wait for photos to finish processing...', true);
      }
      const nextPhotos = dlPhotoPicker.getPhotos();
      let notes = document.getElementById('tkDlNotes').value.trim();
      if (!notes && nextPhotos.length === 0) {
        return toast('Enter field notes or attach at least one photo.', true);
      }

      let nextJobId = dlJobSel.value;
      if (nextJobId === nlId) {
        const customJob = (document.getElementById('tkDlCustomJob')?.value || '').trim();
        const customCc = (document.getElementById('tkDlCustomCc')?.value || '').trim();
        if (!customJob) return toast('Enter a Job Name for "Not Listed".', true);
        nextJobId = makeCustomId(customJob);
        if (customCc && !notes.toLowerCase().includes(customCc.toLowerCase())) {
          notes = `[Cost Code: ${customCc}] ${notes}`.trim();
        }
      }

      const nextDate = document.getElementById('tkDlDate').value || today;
      const cy = Math.max(0, parseFloat(document.getElementById('tkDlYards').value) || 0);
      const crewCount = Math.max(1, parseInt(document.getElementById('tkDlCrew').value, 10) || 1);
      const weather = document.getElementById('tkDlWeather').value.trim();

      if (isEdit) {
        const reason = document.getElementById('tkDlReason')?.value.trim() || '';
        const jobObj = E().findJob(nextJobId);
        const photoSummary = `${nextPhotos.length} photo${nextPhotos.length === 1 ? '' : 's'}`;
        doubleConfirmModal({
          step1Title: 'Edit Daily Field Log?',
          step2Title: 'Confirm Daily Log Changes',
          entityLabel: 'Daily Field Log',
          itemSummary: `${jobObj ? jobObj.name : nextJobId} — ${nextDate}`,
          itemDetail: `Crew: ${crewCount} • Concrete: ${cy.toFixed(1)} CY • ${photoSummary}${weather ? ` • ${weather}` : ''}`,
          step1Message: `You are about to update this daily field report originally logged by <strong>${esc(existingLog.author || 'Supervisor')}</strong>.`,
          step2Message: `<strong>Final confirmation:</strong> Overwrite the existing daily field log and sync these edits across all devices?`,
          finalLabel: 'Yes, Save Changes',
          danger: false,
          onConfirm: async () => {
            const res = await E().updateDailyLog(
              existingLog.id,
              { date: nextDate, jobId: nextJobId, weather, crewCount, concreteYards: cy, notes, photos: nextPhotos },
              reason
            );
            if (!res?.ok) return toast(res?.error || 'Could not update daily log.', true);
            toast('Daily log updated.', false);
            renderBody();
          }
        });
        return;
      }

      dlSaveBtn.disabled = true;
      try {
        await E().addDailyLog({
          date: nextDate,
          jobId: nextJobId,
          authorId: author?.id || '',
          author: author?.full_name || 'Supervisor',
          weather,
          crewCount,
          concreteYards: cy,
          notes,
          photos: nextPhotos
        });
        closeModal();
        const phSuffix = nextPhotos.length > 0 ? `, ${nextPhotos.length} photo${nextPhotos.length === 1 ? '' : 's'}` : '';
        toast(`Daily log saved (${cy} CY${phSuffix}).`, false);
        renderBody();
      } catch (err) {
        toast(`Failed to save daily log: ${err?.message || 'Unknown error'}`, true);
      } finally {
        dlSaveBtn.disabled = false;
      }
    };
  }

  function promptDeleteDailyLog(logId) {
    const log = E().state.dailyLogs.find((dl) => dl.id === logId);
    if (!log) return;
    if (!E().canDeleteDailyLog(log)) {
      toast('You do not have permission to delete this daily log.', true);
      return;
    }
    const job = E().findJob(log.jobId);
    const jobName = job ? job.name : log.jobId;
    const photoCount = (E().normalizeDailyLogPhotos ? E().normalizeDailyLogPhotos(log.photos) : []).length;
    const previewNotes = (log.notes || '').length > 90 ? `${log.notes.slice(0, 90)}…` : (log.notes || '');
    const detailParts = [];
    if (photoCount > 0) detailParts.push(`${photoCount} attached photo${photoCount === 1 ? '' : 's'} will also be removed`);
    if (previewNotes) detailParts.push(previewNotes);

    doubleConfirmModal({
      step1Title: 'Delete Daily Field Log?',
      step2Title: 'Final Confirmation',
      entityLabel: 'Daily Field Log',
      itemSummary: `${jobName} — ${log.date} (${log.author || 'Supervisor'})`,
      itemDetail: detailParts.join(' • '),
      step1Message: 'You are about to <strong>permanently delete</strong> this daily field report and any attached photos from cloud storage.',
      step2Message: `<strong>Confirm permanent deletion:</strong> Delete this daily log for <strong>${esc(jobName)}</strong> on <strong>${esc(log.date)}</strong>? This cannot be undone.`,
      finalLabel: 'Yes, Delete Permanently',
      danger: true,
      onConfirm: async () => {
        const res = await E().deleteDailyLog(log.id, 'Deleted via Field Log');
        if (!res?.ok) return toast(res?.error || 'Could not delete daily log.', true);
        toast('Daily log permanently deleted.', true);
        renderBody();
      }
    });
  }

  // Employee PTO Request Modal (available to all roles — single or multi-day, 8h/day default, 40h/wk cap)
  function openPtoRequestModal() {
    const emp = E().getActiveEmployee();
    if (!emp) return;
    const today = getLocalDateStr();
    let multiDay = false;
    let singleHoursTouched = false;

    openModal({
      title: `Request PTO — ${emp.full_name}`,
      bodyHtml: `
        <div class="space-y-1.5">
          <label class="block text-[11px] font-bold text-slate-300">Is this a multiple-day PTO request?</label>
          <div class="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-950 border border-slate-800">
            <button id="tkPrSingleBtn" type="button" class="h-9 rounded-lg text-xs font-extrabold bg-emerald-600 text-white">Single Day</button>
            <button id="tkPrMultiBtn" type="button" class="h-9 rounded-lg text-xs font-bold text-slate-300 hover:text-white">Multiple Days</button>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2.5">
          <div>
            <label id="tkPrStartLbl" for="tkPrStart" class="block text-[11px] font-bold text-slate-300 mb-1">Date</label>
            <input id="tkPrStart" type="date" value="${esc(today)}" class="w-full h-10 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white" />
          </div>
          <div id="tkPrSingleHrsWrap">
            <label for="tkPrHrs" class="block text-[11px] font-bold text-slate-300 mb-1">PTO Hours (8h/day default)</label>
            <input id="tkPrHrs" type="text" inputmode="decimal" value="8" class="w-full h-10 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs font-mono font-bold text-white" />
          </div>
          <div id="tkPrEndWrap" class="hidden">
            <label for="tkPrEnd" class="block text-[11px] font-bold text-slate-300 mb-1">End Date</label>
            <input id="tkPrEnd" type="date" value="${esc(today)}" class="w-full h-10 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white" />
          </div>
        </div>

        <label id="tkPrSkipWkndWrap" class="hidden flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
          <input id="tkPrSkipWknd" type="checkbox" checked class="w-4 h-4 accent-emerald-500" />
          <span>Skip Saturday &amp; Sunday</span>
        </label>

        <div id="tkPrPreview"></div>

        <div>
          <label for="tkPrNotes" class="block text-[11px] font-bold text-slate-300 mb-1">Notes (Optional)</label>
          <input id="tkPrNotes" type="text" placeholder="e.g., Family trip, doctor appointment..." class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white" />
        </div>
      `,
      footerHtml: `
        <button id="tkPrCancel" type="button" class="h-9 px-3.5 rounded-xl bg-slate-800 text-xs font-bold text-slate-300">Cancel</button>
        <button id="tkPrSave" type="button" class="h-9 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold">Submit PTO Request</button>
      `
    });

    const singleBtn = document.getElementById('tkPrSingleBtn');
    const multiBtn = document.getElementById('tkPrMultiBtn');
    const startLbl = document.getElementById('tkPrStartLbl');
    const startEl = document.getElementById('tkPrStart');
    const endEl = document.getElementById('tkPrEnd');
    const endWrap = document.getElementById('tkPrEndWrap');
    const singleHrsWrap = document.getElementById('tkPrSingleHrsWrap');
    const hrsEl = document.getElementById('tkPrHrs');
    const skipWrap = document.getElementById('tkPrSkipWkndWrap');
    const skipEl = document.getElementById('tkPrSkipWknd');
    const previewEl = document.getElementById('tkPrPreview');

    const refreshPreview = (resetDefaultHours = false) => {
      if (resetDefaultHours) singleHoursTouched = false;
      const startDate = startEl.value || today;
      const endDate = multiDay ? (endEl.value || startDate) : startDate;

      if (!multiDay && !singleHoursTouched) {
        const basePlan = E().planPtoEntries({
          employeeId: emp.id,
          startDate,
          multiDay: false
        });
        if (basePlan.ok && basePlan.days[0]) {
          hrsEl.value = String(basePlan.days[0].plannedHours);
        }
      }

      const customSingle = (!multiDay && singleHoursTouched) ? parseFloat(hrsEl.value) : null;
      const plan = E().planPtoEntries({
        employeeId: emp.id,
        startDate,
        endDate,
        multiDay,
        skipWeekends: Boolean(skipEl.checked),
        customSingleDayHours: Number.isFinite(customSingle) ? customSingle : null
      });
      previewEl.innerHTML = renderPtoPlanSummaryHtml(plan);
    };

    const setMode = (isMulti) => {
      multiDay = isMulti;
      singleBtn.className = !isMulti
        ? 'h-9 rounded-lg text-xs font-extrabold bg-emerald-600 text-white'
        : 'h-9 rounded-lg text-xs font-bold text-slate-300 hover:text-white';
      multiBtn.className = isMulti
        ? 'h-9 rounded-lg text-xs font-extrabold bg-emerald-600 text-white'
        : 'h-9 rounded-lg text-xs font-bold text-slate-300 hover:text-white';
      startLbl.textContent = isMulti ? 'Start Date' : 'Date';
      singleHrsWrap.classList.toggle('hidden', isMulti);
      endWrap.classList.toggle('hidden', !isMulti);
      skipWrap.classList.toggle('hidden', !isMulti);
      if (isMulti && (!endEl.value || endEl.value < startEl.value)) {
        endEl.value = startEl.value;
      }
      refreshPreview(true);
    };

    singleBtn.onclick = () => setMode(false);
    multiBtn.onclick = () => setMode(true);
    startEl.onchange = () => {
      if (multiDay && endEl.value < startEl.value) endEl.value = startEl.value;
      refreshPreview(true);
    };
    endEl.onchange = () => refreshPreview(false);
    skipEl.onchange = () => refreshPreview(false);
    hrsEl.oninput = () => {
      singleHoursTouched = true;
      refreshPreview(false);
    };

    document.getElementById('tkPrCancel').onclick = closeModal;
    const prSaveBtn = document.getElementById('tkPrSave');
    prSaveBtn.onclick = async () => {
      if (prSaveBtn.disabled) return;
      const customSingle = (!multiDay && singleHoursTouched) ? parseFloat(hrsEl.value) : null;
      prSaveBtn.disabled = true;
      try {
        const res = await E().submitPtoBatch({
          employeeId: emp.id,
          startDate: startEl.value || today,
          endDate: multiDay ? (endEl.value || startEl.value || today) : (startEl.value || today),
          multiDay,
          skipWeekends: Boolean(skipEl.checked),
          customSingleDayHours: Number.isFinite(customSingle) ? customSingle : null,
          notes: document.getElementById('tkPrNotes').value.trim(),
          isRequest: true
        });
        if (!res.ok) return toast(res.error, true);
        closeModal();
        toast(
          `Submitted PTO request (${res.totalHours.toFixed(2)}h across ${res.entries.length} day${res.entries.length === 1 ? '' : 's'}).`,
          false
        );
        renderBody();
      } catch (err) {
        toast(`Failed to submit PTO request: ${err?.message || 'Unknown error'}`, true);
      } finally {
        prSaveBtn.disabled = false;
      }
    };

    refreshPreview(true);
  }

  function openManualOrEditModal(existing = null, defaultPayId = 'REG') {
    if (!roleInfo().isLead) return;
    const isEdit = Boolean(existing);
    const emps = sortByName(E().getEmployees(true));
    const empId = isEdit ? existing.employeeId : (E().getActiveEmployee()?.id || emps[0]?.id || '');
    if (isEdit && empId && !emps.some((e) => e.id === empId)) {
      const inactiveEmp = E().findEmployee(empId);
      emps.unshift(inactiveEmp
        ? { ...inactiveEmp, _isInactiveSelection: true }
        : { id: empId, full_name: `${empId} (Inactive)`, _isInactiveSelection: true });
    }
    const today = getLocalDateStr();
    const curPay = isEdit ? (existing.payId === 'PTO' ? 'PTO' : 'REG') : (defaultPayId === 'PTO' ? 'PTO' : 'REG');
    const existingPtoHrs = isEdit && curPay === 'PTO' ? E().calcEntryHours(existing) : 8;

    let ptoMultiDay = false;
    let ptoSingleTouched = isEdit && curPay === 'PTO';

    openModal({
      title: isEdit ? `Edit Timecard (${existing.date})` : 'Add Manual Time / PTO',
      bodyHtml: `
        <div class="grid grid-cols-2 gap-2.5">
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Employee</label>
            <select id="tkMeEmp" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white">
              ${emps.map((e) => `<option value="${esc(e.id)}" ${e.id === empId ? 'selected' : ''}>${esc(e.full_name)}${e._isInactiveSelection && !String(e.full_name || '').includes('(Inactive)') ? ' (Inactive)' : ''}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Entry Type</label>
            <select id="tkMePay" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white">
              <option value="REG" ${curPay === 'REG' ? 'selected' : ''}>REG — Hours Worked</option>
              <option value="PTO" ${curPay === 'PTO' ? 'selected' : ''}>PTO — Sick / Vacation</option>
            </select>
          </div>
        </div>

        <!-- REGULAR WORKED HOURS FIELDS -->
        <div id="tkMeRegSection" class="${curPay === 'PTO' ? 'hidden' : ''} space-y-3">
          <div class="grid grid-cols-2 gap-2.5">
            <div>
              <label class="block text-[11px] font-bold text-slate-300 mb-1">Date</label>
              <input id="tkMeDate" type="date" value="${esc(isEdit ? existing.date : today)}" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white" />
            </div>
            <div>
              <label class="block text-[11px] font-bold text-slate-300 mb-1">Unpaid Break (min)</label>
              <input id="tkMeBreak" type="text" inputmode="numeric" value="${esc(isEdit ? (existing.unpaidBreakMin || 0) : 30)}" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white" />
            </div>
            <div>
              <label class="block text-[11px] font-bold text-slate-300 mb-1">Start Time</label>
              <input id="tkMeStart" type="time" value="${esc(isEdit ? existing.startTime : '07:00')}" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white" />
            </div>
            <div>
              <label class="block text-[11px] font-bold text-slate-300 mb-1">End Time</label>
              <input id="tkMeEnd" type="time" value="${esc(isEdit ? existing.endTime : '15:30')}" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white" />
            </div>
          </div>
          <div>
            ${renderHierarchyFields('tkMe', isEdit ? existing.jobId : '', isEdit ? existing.workClassId : '', isEdit ? existing.costCodeId : '')}
          </div>
        </div>

        <!-- PTO PLANNER FIELDS (SINGLE / MULTI-DAY + 8h/DAY DEFAULT + 40h/WK CAP) -->
        <div id="tkMePtoSection" class="${curPay === 'PTO' ? '' : 'hidden'} space-y-3">
          ${!isEdit ? `
            <div class="space-y-1.5">
              <label class="block text-[11px] font-bold text-slate-300">Is this a multiple-day PTO entry?</label>
              <div class="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-950 border border-slate-800">
                <button id="tkMePtoSingleBtn" type="button" class="h-8 rounded-lg text-xs font-extrabold bg-emerald-600 text-white">Single Day</button>
                <button id="tkMePtoMultiBtn" type="button" class="h-8 rounded-lg text-xs font-bold text-slate-300 hover:text-white">Multiple Days</button>
              </div>
            </div>
          ` : ''}

          <div class="grid grid-cols-2 gap-2.5">
            <div>
              <label id="tkMePtoStartLbl" class="block text-[11px] font-bold text-slate-300 mb-1">Date</label>
              <input id="tkMePtoStart" type="date" value="${esc(isEdit ? existing.date : today)}" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white" />
            </div>
            <div id="tkMePtoHrsWrap">
              <label class="block text-[11px] font-bold text-slate-300 mb-1">PTO Hours (8h/day default)</label>
              <input id="tkMePtoHrs" type="text" inputmode="decimal" value="${esc(existingPtoHrs)}" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs font-mono font-bold text-white" />
            </div>
            ${!isEdit ? `
              <div id="tkMePtoEndWrap" class="hidden">
                <label class="block text-[11px] font-bold text-slate-300 mb-1">End Date</label>
                <input id="tkMePtoEnd" type="date" value="${esc(today)}" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white" />
              </div>
            ` : ''}
          </div>

          ${!isEdit ? `
            <label id="tkMePtoSkipWrap" class="hidden flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input id="tkMePtoSkipWknd" type="checkbox" checked class="w-4 h-4 accent-emerald-500" />
              <span>Skip Saturday &amp; Sunday</span>
            </label>
          ` : ''}

          <div id="tkMePtoPreview"></div>
        </div>

        <div>
          <label class="block text-[11px] font-bold text-slate-300 mb-1">Notes</label>
          <input id="tkMeNotes" type="text" value="${esc(isEdit ? existing.notes : '')}" class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white" />
        </div>

        ${isEdit ? `
          <div>
            <label class="block text-[11px] font-bold text-amber-300 mb-1">Reason for Edit <span class="text-rose-400">*</span></label>
            <input id="tkMeReason" type="text" placeholder="e.g., Adjusted hours" class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-amber-500/60 text-xs text-white" />
          </div>
        ` : ''}
      `,
      footerHtml: `
        <button id="tkMeCancel" type="button" class="h-9 px-3.5 rounded-xl bg-slate-800 text-xs font-bold text-slate-300">Cancel</button>
        <button id="tkMeSave" type="button" class="h-9 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold">${isEdit ? 'Save Changes' : 'Save Entry'}</button>
      `
    });

    const empEl = document.getElementById('tkMeEmp');
    const payEl = document.getElementById('tkMePay');
    const regSec = document.getElementById('tkMeRegSection');
    const ptoSec = document.getElementById('tkMePtoSection');
    const ptoSingleBtn = document.getElementById('tkMePtoSingleBtn');
    const ptoMultiBtn = document.getElementById('tkMePtoMultiBtn');
    const ptoStartLbl = document.getElementById('tkMePtoStartLbl');
    const ptoStartEl = document.getElementById('tkMePtoStart');
    const ptoEndEl = document.getElementById('tkMePtoEnd');
    const ptoEndWrap = document.getElementById('tkMePtoEndWrap');
    const ptoHrsWrap = document.getElementById('tkMePtoHrsWrap');
    const ptoHrsEl = document.getElementById('tkMePtoHrs');
    const ptoSkipWrap = document.getElementById('tkMePtoSkipWrap');
    const ptoSkipEl = document.getElementById('tkMePtoSkipWknd');
    const ptoPreviewEl = document.getElementById('tkMePtoPreview');

    const refreshPtoPreview = (resetDefaultHours = false) => {
      if (payEl.value !== 'PTO') return;
      if (resetDefaultHours) ptoSingleTouched = false;
      const targetEmp = empEl.value;
      const startDate = ptoStartEl.value || today;
      const endDate = (!isEdit && ptoMultiDay && ptoEndEl) ? (ptoEndEl.value || startDate) : startDate;

      if (!ptoMultiDay && !ptoSingleTouched) {
        const basePlan = E().planPtoEntries({
          employeeId: targetEmp,
          startDate,
          multiDay: false,
          excludeEntryId: isEdit ? existing.id : null
        });
        if (basePlan.ok && basePlan.days[0]) {
          ptoHrsEl.value = String(basePlan.days[0].plannedHours);
        }
      }

      const customSingle = (!ptoMultiDay && ptoSingleTouched) ? parseFloat(ptoHrsEl.value) : null;
      const plan = E().planPtoEntries({
        employeeId: targetEmp,
        startDate,
        endDate,
        multiDay: !isEdit && ptoMultiDay,
        skipWeekends: ptoSkipEl ? Boolean(ptoSkipEl.checked) : true,
        customSingleDayHours: Number.isFinite(customSingle) ? customSingle : null,
        excludeEntryId: isEdit ? existing.id : null
      });
      ptoPreviewEl.innerHTML = renderPtoPlanSummaryHtml(plan);
    };

    const setPtoMulti = (isMulti) => {
      if (isEdit) return;
      ptoMultiDay = isMulti;
      if (ptoSingleBtn) {
        ptoSingleBtn.className = !isMulti
          ? 'h-8 rounded-lg text-xs font-extrabold bg-emerald-600 text-white'
          : 'h-8 rounded-lg text-xs font-bold text-slate-300 hover:text-white';
      }
      if (ptoMultiBtn) {
        ptoMultiBtn.className = isMulti
          ? 'h-8 rounded-lg text-xs font-extrabold bg-emerald-600 text-white'
          : 'h-8 rounded-lg text-xs font-bold text-slate-300 hover:text-white';
      }
      if (ptoStartLbl) ptoStartLbl.textContent = isMulti ? 'Start Date' : 'Date';
      ptoHrsWrap?.classList.toggle('hidden', isMulti);
      ptoEndWrap?.classList.toggle('hidden', !isMulti);
      ptoSkipWrap?.classList.toggle('hidden', !isMulti);
      if (isMulti && ptoEndEl && (!ptoEndEl.value || ptoEndEl.value < ptoStartEl.value)) {
        ptoEndEl.value = ptoStartEl.value;
      }
      refreshPtoPreview(true);
    };

    if (ptoSingleBtn) ptoSingleBtn.onclick = () => setPtoMulti(false);
    if (ptoMultiBtn) ptoMultiBtn.onclick = () => setPtoMulti(true);

    empEl.onchange = () => refreshPtoPreview(true);
    payEl.onchange = () => {
      const isPto = payEl.value === 'PTO';
      regSec.classList.toggle('hidden', isPto);
      ptoSec.classList.toggle('hidden', !isPto);
      if (isPto) {
        if (!ptoStartEl.value) ptoStartEl.value = document.getElementById('tkMeDate')?.value || today;
        refreshPtoPreview(!isEdit || existing.payId !== 'PTO');
      }
    };
    ptoStartEl.onchange = () => {
      if (ptoMultiDay && ptoEndEl && ptoEndEl.value < ptoStartEl.value) {
        ptoEndEl.value = ptoStartEl.value;
      }
      refreshPtoPreview(true);
    };
    if (ptoEndEl) ptoEndEl.onchange = () => refreshPtoPreview(false);
    if (ptoSkipEl) ptoSkipEl.onchange = () => refreshPtoPreview(false);
    ptoHrsEl.oninput = () => {
      ptoSingleTouched = true;
      refreshPtoPreview(false);
    };

    document.getElementById('tkMeCancel').onclick = closeModal;

    const meSaveBtn = document.getElementById('tkMeSave');
    meSaveBtn.onclick = async () => {
      if (meSaveBtn.disabled) return;
      const payId = payEl.value;
      const notes = document.getElementById('tkMeNotes').value.trim();

      if (isEdit) {
        const reason = document.getElementById('tkMeReason').value.trim();
        if (!reason) return toast('Enter an edit reason for the audit trail.', true);

        if (payId === 'PTO') {
          const hrsNum = parseFloat(ptoHrsEl.value);
          if (!Number.isFinite(hrsNum) || hrsNum <= 0) {
            return toast('Enter valid PTO hours greater than 0.', true);
          }
          meSaveBtn.disabled = true;
          try {
            const res = await E().updateTimeEntry(
              existing.id,
              {
                employeeId: empEl.value,
                payId: 'PTO',
                date: ptoStartEl.value || existing.date,
                ptoHours: hrsNum,
                notes
              },
              reason
            );
            if (!res.ok) return toast(res.error, true);
            closeModal();
            toast('PTO entry updated.', false);
            renderBody();
          } finally {
            meSaveBtn.disabled = false;
          }
          return;
        }

        const hier = readHierarchy('tkMe');
        meSaveBtn.disabled = true;
        try {
          const res = await E().updateTimeEntry(
            existing.id,
            {
              employeeId: empEl.value,
              payId: 'REG',
              date: document.getElementById('tkMeDate').value,
              startTime: document.getElementById('tkMeStart').value,
              endTime: document.getElementById('tkMeEnd').value,
              unpaidBreakMin: parseInt(document.getElementById('tkMeBreak').value, 10) || 0,
              jobId: hier.jobId,
              workClassId: hier.workClassId,
              costCodeId: hier.costCodeId,
              notes
            },
            reason
          );
          if (!res.ok) return toast(res.error, true);
          closeModal();
          toast('Timecard updated.', false);
          renderBody();
        } finally {
          meSaveBtn.disabled = false;
        }
        return;
      }

      // Creating a new entry
      if (payId === 'PTO') {
        const customSingle = (!ptoMultiDay && ptoSingleTouched) ? parseFloat(ptoHrsEl.value) : null;
        meSaveBtn.disabled = true;
        try {
          const res = await E().submitPtoBatch({
            employeeId: empEl.value,
            startDate: ptoStartEl.value || today,
            endDate: ptoMultiDay && ptoEndEl ? (ptoEndEl.value || ptoStartEl.value || today) : (ptoStartEl.value || today),
            multiDay: ptoMultiDay,
            skipWeekends: ptoSkipEl ? Boolean(ptoSkipEl.checked) : true,
            customSingleDayHours: Number.isFinite(customSingle) ? customSingle : null,
            notes,
            isRequest: false
          });
          if (!res.ok) return toast(res.error, true);
          closeModal();
          toast(
            `Saved ${res.totalHours.toFixed(2)}h PTO (${res.entries.length} day${res.entries.length === 1 ? '' : 's'})${res.cappedByWeek ? ' — capped at 40h/wk' : ''}.`,
            false
          );
          renderBody();
        } finally {
          meSaveBtn.disabled = false;
        }
        return;
      }

      const hier = readHierarchy('tkMe');
      meSaveBtn.disabled = true;
      try {
        const res = await E().addManualEntry({
          employeeId: empEl.value,
          payId: 'REG',
          date: document.getElementById('tkMeDate').value,
          startTime: document.getElementById('tkMeStart').value,
          endTime: document.getElementById('tkMeEnd').value,
          unpaidBreakMin: parseInt(document.getElementById('tkMeBreak').value, 10) || 0,
          jobId: hier.jobId,
          workClassId: hier.workClassId,
          costCodeId: hier.costCodeId,
          notes
        });
        if (!res.ok) return toast(res.error, true);
        closeModal();
        toast('Time entry saved.', false);
        renderBody();
      } finally {
        meSaveBtn.disabled = false;
      }
    };

    if (curPay === 'PTO') {
      refreshPtoPreview(!isEdit);
    }
  }

  function openPtoPolicyModal() {
    const pol = E().state.rules.ptoPolicy;
    openModal({
      title: 'Company Standard PTO Formula',
      bodyHtml: `
        <p class="text-slate-400">Combined Sick &amp; Vacation PTO balance credited on hire date and annually on hire-date anniversary, plus ongoing accrual per worked hour.</p>
        <div class="grid grid-cols-2 gap-2.5">
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Annual Grant (hrs)</label>
            <input id="tkPpGrant" type="text" inputmode="decimal" value="${esc(pol.annualGrantHours)}" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white font-bold" />
          </div>
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Tier 1 Max Years</label>
            <input id="tkPpYears" type="text" inputmode="numeric" value="${esc(pol.tier1MaxYears)}" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white font-bold" />
          </div>
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Tier 1 Rate (/hr worked)</label>
            <input id="tkPpR1" type="text" inputmode="decimal" value="${esc(pol.tier1Rate)}" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white font-bold" />
          </div>
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Tier 2 Rate (/hr worked)</label>
            <input id="tkPpR2" type="text" inputmode="decimal" value="${esc(pol.tier2Rate)}" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white font-bold" />
          </div>
        </div>
      `,
      footerHtml: `
        <button id="tkPpCancel" type="button" class="h-9 px-3.5 rounded-xl bg-slate-800 text-xs font-bold text-slate-300">Cancel</button>
        <button id="tkPpSave" type="button" class="h-9 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold">Save Formula</button>
      `
    });
    document.getElementById('tkPpCancel').onclick = closeModal;
    document.getElementById('tkPpSave').onclick = async () => {
      await E().saveTimeRules({
        ptoPolicy: {
          annualGrantHours: Math.max(0, parseFloat(document.getElementById('tkPpGrant').value) || 0),
          tier1MaxYears: Math.max(1, parseInt(document.getElementById('tkPpYears').value, 10) || 5),
          tier1Rate: Math.max(0, parseFloat(document.getElementById('tkPpR1').value) || 0),
          tier2Rate: Math.max(0, parseFloat(document.getElementById('tkPpR2').value) || 0)
        }
      });
      closeModal();
      toast('Standard PTO formula updated.', false);
      renderBody();
    };
  }

  function openEmployeePtoModal(empId) {
    const emp = E().findEmployee(empId);
    if (!emp) return;
    const info = E().calcEmployeePtoStatus(emp);
    const pol = info.policy;

    openModal({
      title: `PTO Settings — ${emp.full_name}`,
      bodyHtml: `
        <div class="grid grid-cols-3 gap-2 p-3 rounded-xl bg-slate-950 border border-slate-800 text-center">
          <div><div class="text-[10px] text-slate-500">Tenure</div><div class="font-bold text-white">${esc(info.yearsOfService)} yrs</div></div>
          <div><div class="text-[10px] text-slate-500">Rate</div><div class="font-bold text-sky-400">${esc(info.activeRate)}/hr</div></div>
          <div><div class="text-[10px] text-slate-500">Available</div><div class="font-bold text-emerald-400">${esc(info.availableHours.toFixed(2))}h</div></div>
        </div>
        <div class="grid grid-cols-2 gap-2.5">
          <div>
            <label class="block text-[11px] font-bold text-slate-300 mb-1">Base PTO Balance (hrs)</label>
            <input id="tkEpBal" type="text" inputmode="decimal" value="${esc(info.baseBalance)}" class="w-full h-9 px-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white font-bold" />
          </div>
          <div>
            <label class="block text-[11px] font-bold text-slate-400 mb-1">Hire Date (Synced from Sage)</label>
            <div class="h-9 px-2.5 rounded-xl bg-slate-950/60 border border-slate-800 text-slate-300 font-mono flex items-center">
              ${esc(emp.hire_date || 'Not synced yet')}
            </div>
          </div>
        </div>
        <label class="flex items-center gap-2 p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 cursor-pointer">
          <input id="tkEpCustom" type="checkbox" ${info.isCustom ? 'checked' : ''} class="w-4 h-4 accent-amber-500" />
          <span class="font-bold text-amber-200">Custom PTO Formula for ${esc(emp.full_name)}</span>
        </label>
        <div id="tkEpCustomBox" class="${info.isCustom ? '' : 'hidden'} grid grid-cols-2 gap-2.5 p-3 rounded-xl bg-slate-950 border border-slate-800">
          <div><label class="block text-[10px] text-slate-400 mb-1">Annual Grant (hrs)</label><input id="tkEpGrant" type="text" inputmode="decimal" value="${esc(pol.annualGrantHours)}" class="w-full h-8 px-2 rounded-lg bg-slate-900 border border-slate-700 text-white" /></div>
          <div><label class="block text-[10px] text-slate-400 mb-1">Tier 1 Years</label><input id="tkEpYears" type="text" inputmode="numeric" value="${esc(pol.tier1MaxYears)}" class="w-full h-8 px-2 rounded-lg bg-slate-900 border border-slate-700 text-white" /></div>
          <div><label class="block text-[10px] text-slate-400 mb-1">Tier 1 Rate</label><input id="tkEpR1" type="text" inputmode="decimal" value="${esc(pol.tier1Rate)}" class="w-full h-8 px-2 rounded-lg bg-slate-900 border border-slate-700 text-white" /></div>
          <div><label class="block text-[10px] text-slate-400 mb-1">Tier 2 Rate</label><input id="tkEpR2" type="text" inputmode="decimal" value="${esc(pol.tier2Rate)}" class="w-full h-8 px-2 rounded-lg bg-slate-900 border border-slate-700 text-white" /></div>
        </div>
      `,
      footerHtml: `
        <button id="tkEpCancel" type="button" class="h-9 px-3.5 rounded-xl bg-slate-800 text-xs font-bold text-slate-300">Cancel</button>
        <button id="tkEpSave" type="button" class="h-9 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold">Save PTO</button>
      `
    });
    document.getElementById('tkEpCancel').onclick = closeModal;
    document.getElementById('tkEpCustom').onchange = (e) => {
      document.getElementById('tkEpCustomBox').classList.toggle('hidden', !e.target.checked);
    };
    document.getElementById('tkEpSave').onclick = async () => {
      const isCust = document.getElementById('tkEpCustom').checked;
      await E().saveEmployeePto(emp.id, {
        ptoBal: parseFloat(document.getElementById('tkEpBal').value) || 0,
        ptoOverride: isCust ? {
          annualGrantHours: Math.max(0, parseFloat(document.getElementById('tkEpGrant').value) || 0),
          tier1MaxYears: Math.max(1, parseInt(document.getElementById('tkEpYears').value, 10) || 5),
          tier1Rate: Math.max(0, parseFloat(document.getElementById('tkEpR1').value) || 0),
          tier2Rate: Math.max(0, parseFloat(document.getElementById('tkEpR2').value) || 0)
        } : null
      });
      closeModal();
      toast(`Updated PTO for ${emp.full_name}.`, false);
      renderBody();
    };
  }


  function openOverlapResolutionModal(pairId) {
    const diag = E().detectTimeConflictsAndOverlaps(ui.weekOffset);
    const pair = diag.overlappingPairs.find((p) => p.id === pairId);
    if (!pair) return toast('Overlap already resolved.', false);
    const emp = E().findEmployee(pair.employeeId);
    const jobA = E().findJob(pair.entryA.jobId);
    const jobB = E().findJob(pair.entryB.jobId);
    const hrsA = E().calcEntryHours(pair.entryA).toFixed(2);
    const hrsB = E().calcEntryHours(pair.entryB).toFixed(2);
    const hasEpochBounds = Number.isFinite(pair.entryAStartMs) && Number.isFinite(pair.entryAEndMs) && Number.isFinite(pair.entryBStartMs);
    const canTrim = hasEpochBounds
      ? (pair.entryAStartMs < pair.entryBStartMs && pair.entryAEndMs > pair.entryBStartMs)
      : (pair.entryA.startTime < pair.entryB.startTime && pair.entryA.endTime > pair.entryB.startTime);

    openModal({
      title: `Resolve Overlap — ${emp ? emp.full_name : pair.employeeId} (${pair.date})`,
      borderCls: 'border border-rose-500/60',
      bodyHtml: `
        <div class="space-y-3 text-xs">
          <p class="text-slate-300">These two submitted timecards overlap by <strong class="text-rose-300">${pair.overlapMin} minutes</strong>. Choose how to resolve before approving payroll:</p>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div class="p-3 rounded-xl bg-slate-950 border border-sky-500/40 space-y-1">
              <div class="text-[10px] font-extrabold uppercase text-sky-400">Shift A</div>
              <div class="font-bold text-white">${esc(jobA ? jobA.name : pair.entryA.jobId)}</div>
              <div class="font-mono text-sky-300">${esc(pair.entryA.startTime)}–${esc(pair.entryA.endTime)} (${hrsA}h)</div>
              <div class="text-[10px] text-slate-400">Status: ${esc(pair.entryA.status)}${pair.entryA.deviceId ? ` · ${esc(pair.entryA.deviceId)}` : ''}</div>
              ${pair.entryA.notes ? `<div class="text-[11px] text-slate-300">${esc(pair.entryA.notes)}</div>` : ''}
            </div>
            <div class="p-3 rounded-xl bg-slate-950 border border-amber-500/40 space-y-1">
              <div class="text-[10px] font-extrabold uppercase text-amber-400">Shift B</div>
              <div class="font-bold text-white">${esc(jobB ? jobB.name : pair.entryB.jobId)}</div>
              <div class="font-mono text-amber-300">${esc(pair.entryB.startTime)}–${esc(pair.entryB.endTime)} (${hrsB}h)</div>
              <div class="text-[10px] text-slate-400">Status: ${esc(pair.entryB.status)}${pair.entryB.deviceId ? ` · ${esc(pair.entryB.deviceId)}` : ''}</div>
              ${pair.entryB.notes ? `<div class="text-[11px] text-slate-300">${esc(pair.entryB.notes)}</div>` : ''}
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
            <button id="tkOvKeepA" type="button" class="h-9 px-3 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-extrabold">Keep Shift A (Drop B)</button>
            <button id="tkOvKeepB" type="button" class="h-9 px-3 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-extrabold">Keep Shift B (Drop A)</button>
            <button id="tkOvTrim" type="button" ${canTrim ? '' : 'disabled'} class="h-9 px-3 rounded-xl ${canTrim ? 'bg-emerald-600 hover:bg-emerald-500 text-white' : 'bg-slate-800 text-slate-500 cursor-not-allowed'} font-extrabold">Auto-Trim A → ${esc(pair.entryB.startTime)}</button>
          </div>
          <div class="border-t border-slate-800 pt-3 space-y-2">
            <label class="block text-[11px] font-bold text-slate-300">Or Allow Both (Supervisor Override — Audit Logged)</label>
            <div class="flex gap-2">
              <input id="tkOvNote" type="text" placeholder="Required reason (e.g., dual-equipment credit)..." class="flex-1 h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white" />
              <button id="tkOvAllowBoth" type="button" class="h-9 px-3.5 rounded-xl bg-slate-700 hover:bg-slate-600 text-white font-bold shrink-0">Override</button>
            </div>
          </div>
        </div>
      `,
      footerHtml: `<button id="tkOvClose" type="button" class="h-9 px-4 rounded-xl bg-slate-800 text-xs font-bold text-slate-300">Cancel</button>`
    });

    document.getElementById('tkOvClose').onclick = closeModal;
    document.getElementById('tkOvKeepA').onclick = async () => {
      const res = await E().resolveOverlapKeepEntry(pair.entryA.id, pair.entryB.id, 'Kept Shift A');
      if (!res.ok) return toast(res.error, true);
      closeModal(); toast('Overlap resolved — kept Shift A.', false);
    };
    document.getElementById('tkOvKeepB').onclick = async () => {
      const res = await E().resolveOverlapKeepEntry(pair.entryB.id, pair.entryA.id, 'Kept Shift B');
      if (!res.ok) return toast(res.error, true);
      closeModal(); toast('Overlap resolved — kept Shift B.', false);
    };
    const trimBtn = document.getElementById('tkOvTrim');
    if (trimBtn && canTrim) {
      trimBtn.onclick = async () => {
        const res = await E().resolveOverlapAutoTrim(pair.entryA.id, pair.entryB.id, 'Auto-trimmed Shift A to Shift B start');
        if (!res.ok) return toast(res.error, true);
        closeModal(); toast('Overlap resolved — trimmed Shift A.', false);
      };
    }
    document.getElementById('tkOvAllowBoth').onclick = async () => {
      const note = document.getElementById('tkOvNote')?.value?.trim() || '';
      if (!note) return toast('Enter a reason before overriding an overlap.', true);
      const res = await E().resolveOverlapOverride(pair.entryA.id, pair.entryB.id, note);
      if (!res.ok) return toast(res.error, true);
      closeModal(); toast('Overlap override logged.', false);
    };
  }

  function openDupClockResolutionModal(empId) {
    const clocks = E().getActiveClocksForEmployee ? E().getActiveClocksForEmployee(empId) : [];
    if (clocks.length < 2) return toast('Duplicate active clock already resolved.', false);
    const emp = E().findEmployee(empId);
    openModal({
      title: `Resolve Simultaneous Clocks — ${emp ? emp.full_name : empId}`,
      borderCls: 'border border-rose-500/60',
      bodyHtml: `
        <div class="space-y-3 text-xs">
          <p class="text-slate-300">This employee was clocked in on <strong>${clocks.length} devices</strong> while offline. Pick the valid active clock to keep (others will be dropped and logged):</p>
          <div class="space-y-2">
            ${clocks.map((c, idx) => {
              const job = E().findJob(c.jobId);
              const started = c.clockInIso ? new Date(c.clockInIso).toLocaleString() : '';
              return `
                <div class="p-3 rounded-xl bg-slate-950 border border-slate-700 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div class="font-bold text-white">Clock #${idx + 1}: ${esc(job ? job.name : c.jobId)}</div>
                    <div class="text-[11px] text-sky-300 font-mono">Started ${esc(started)}</div>
                    <div class="text-[10px] text-slate-400">Device: ${esc(c.deviceId || 'Unknown')} · Entry ID: ${esc(c.entryId)}</div>
                  </div>
                  <button type="button" data-keep-clock-id="${esc(c.entryId)}" class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold">
                    Keep This Clock
                  </button>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `,
      footerHtml: `<button id="tkDupClose" type="button" class="h-9 px-4 rounded-xl bg-slate-800 text-xs font-bold text-slate-300">Cancel</button>`
    });
    document.getElementById('tkDupClose').onclick = closeModal;
    document.querySelectorAll('[data-keep-clock-id]').forEach((b) => {
      b.onclick = async () => {
        const keepId = b.getAttribute('data-keep-clock-id');
        for (const c of clocks) {
          if (c.entryId !== keepId) {
            await E().resolveDuplicateActiveClock(keepId, c.entryId, 'Kept valid simultaneous clock');
          }
        }
        closeModal();
        toast('Duplicate active clock resolved.', false);
      };
    });
  }

  function openWorkClassModal(existing = null) {
    const scope = ui.wcScopeJobId || 'STANDARD';
    const isEdit = Boolean(existing);
    openModal({
      title: isEdit ? 'Edit Work Classification' : 'Add Work Classification',
      bodyHtml: `
        <div>
          <label class="block text-[11px] font-bold text-slate-300 mb-1">Code</label>
          <input id="tkWcCode" type="text" value="${esc(isEdit ? existing.code : '')}" placeholder="e.g., CONC-FIN" class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-white font-mono font-bold" />
        </div>
        <div>
          <label class="block text-[11px] font-bold text-slate-300 mb-1">Description</label>
          <input id="tkWcName" type="text" value="${esc(isEdit ? existing.name : '')}" placeholder="e.g., Concrete Finisher" class="w-full h-9 px-3 rounded-xl bg-slate-950 border border-slate-700 text-white" />
        </div>
      `,
      footerHtml: `
        <button id="tkWcCancel" type="button" class="h-9 px-3.5 rounded-xl bg-slate-800 text-xs font-bold text-slate-300">Cancel</button>
        <button id="tkWcSave" type="button" class="h-9 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold">${isEdit ? 'Save' : 'Add'}</button>
      `
    });
    document.getElementById('tkWcCancel').onclick = closeModal;
    document.getElementById('tkWcSave').onclick = async () => {
      const code = document.getElementById('tkWcCode').value.trim();
      const name = document.getElementById('tkWcName').value.trim();
      if (!code || !name) return toast('Enter both Code and Description.', true);
      await E().upsertWorkClassification({ id: existing?.id, code, name }, scope);
      closeModal();
      toast(`Saved classification ${code}.`, false);
      renderBody();
    };
  }

  // =========================================================================
  // 6. SCOPED EVENT HANDLERS (STRICTLY INSIDE #viewTimekeeping)
  // =========================================================================
  let _tkSearchDebounce = null;
  let _kioskIdleTimer = null;

  function clearKioskIdleTimer() {
    if (_kioskIdleTimer) {
      clearTimeout(_kioskIdleTimer);
      _kioskIdleTimer = null;
    }
  }

  function resetKioskIdleTimer() {
    clearKioskIdleTimer();
    if (ui.activeTab === 'kiosk' && ui.kioskEmpId) {
      _kioskIdleTimer = setTimeout(() => {
        _kioskIdleTimer = null;
        if (ui.kioskEmpId) {
          closeModal();
          if (ui.rosterOpen) closeRosterDrawer();
          ui.kioskEmpId = null;
          ui.kioskPendingEmpId = '';
          ui.kioskPin = '';
          toast('Kiosk signed out due to inactivity.', false);
          renderBody();
        }
      }, 60000);
    }
  }

  function handleViewInput(e) {
    if (ui.activeTab === 'kiosk' && ui.kioskEmpId) resetKioskIdleTimer();
    const id = e.target?.id;
    if (id === 'tkPtoSearch') {
      ui.ptoSearch = e.target.value;
      clearTimeout(_tkSearchDebounce);
      _tkSearchDebounce = setTimeout(renderPtoListOnly, 200);
    } else if (id === 'tkSetupJobSearch') {
      ui.setupJobSearch = e.target.value;
      clearTimeout(_tkSearchDebounce);
      _tkSearchDebounce = setTimeout(renderSetupJobsListOnly, 200);
    } else if (id === 'tkSetupEmpSearch') {
      ui.setupEmpSearch = e.target.value;
      clearTimeout(_tkSearchDebounce);
      _tkSearchDebounce = setTimeout(renderSetupEmpsListOnly, 200);
    } else if (id === 'tkCrewAtDate') {
      ui.crewAtDate = e.target.value;
    } else if (id === 'tkCrewAtTime') {
      ui.crewAtTime = e.target.value;
    } else if (id === 'tkLogSearch') {
      ui.logSearch = e.target.value;
      clearTimeout(_tkSearchDebounce);
      _tkSearchDebounce = setTimeout(renderFieldLogListOnly, 200);
    } else if (id === 'tkCrewCustomJob' || id === 'tkCrewCustomCostCode') {
      captureCrewFormDrafts();
    }
  }

  function handleViewChange(e) {
    if (ui.activeTab === 'kiosk' && ui.kioskEmpId) resetKioskIdleTimer();
    if (e.target?.getAttribute?.('data-tk-hier-job')) {
      handleHierarchyChange(e);
      return;
    }
    const id = e.target?.id;
    if (id === 'tkTcEmp') { ui.tcFilterEmp = e.target.value; renderBody(); }
    else if (id === 'tkTcJob') { ui.tcFilterJob = e.target.value; renderBody(); }
    else if (id === 'tkTcStatus') { ui.tcFilterStatus = e.target.value; renderBody(); }
    else if (id === 'tkLogJobFilter') { ui.logJobFilter = e.target.value; renderBody(); }
    else if (id === 'tkLogPeriodFilter') { ui.logPeriodFilter = e.target.value; renderBody(); }
    else if (id === 'tkWcScope') { ui.wcScopeJobId = e.target.value; renderBody(); }
    else if (id === 'tkKioskEmpSelect') { ui.kioskPendingEmpId = e.target.value; ui.kioskPin = ''; renderBody(); }
    else if (id === 'tkCrewAtDate') { ui.crewAtDate = e.target.value; }
    else if (id === 'tkCrewAtTime') { ui.crewAtTime = e.target.value; }
    else if (id === 'tkCrewWorkClass' || id === 'tkCrewCostCode') { captureCrewFormDrafts(); }
  }

  async function handleViewClick(e) {
    if (ui.activeTab === 'kiosk' && ui.kioskEmpId) resetKioskIdleTimer();
    const tabBtn = e.target.closest('[data-tk-tab]');
    if (tabBtn) {
      ui.activeTab = tabBtn.getAttribute('data-tk-tab');
      ui.clockMenuOpen = false;
      ui.crewMenuOpen = false;
      if (ui.activeTab !== 'kiosk') clearKioskIdleTimer();
      renderBody();
      return;
    }

    const weekBtn = e.target.closest('[data-tk-week]');
    if (weekBtn) {
      const dir = weekBtn.getAttribute('data-tk-week');
      if (dir === 'prev') ui.weekOffset -= 1;
      else if (dir === 'next') ui.weekOffset += 1;
      else ui.weekOffset = 0;
      renderBody();
      return;
    }

    const btn = e.target.closest('[data-tk-act]');
    if (!btn) {
      if (ui.clockMenuOpen || ui.crewMenuOpen) {
        if (ui.activeTab === 'crew') captureCrewFormDrafts();
        ui.clockMenuOpen = false;
        ui.crewMenuOpen = false;
        renderBody();
      }
      return;
    }

    const act = btn.getAttribute('data-tk-act');
    const r = roleInfo();
    const user = E().getActiveEmployee();

    // PTO Request (open to all roles)
    if (act === 'open-pto-request') {
      openPtoRequestModal();
      return;
    }

    // Clock actions (Live-only + required live verification photos for self-clock Crew)
    if (act === 'toggle-clock-menu') { ui.clockMenuOpen = !ui.clockMenuOpen; renderBody(); return; }
    if (act === 'cancel-clock-form') { ui.clockFormOpen = false; renderBody(); return; }
    if (act === 'self-action') {
      if (!user) return toast('Please sign in first.', true);
      const mode = btn.getAttribute('data-mode');
      ui.clockMenuOpen = false;
      if (mode === 'clock_in') { ui.clockFormOpen = true; renderBody(); return; }
      if (mode === 'clock_out') { renderBody(); openClockOutModal(user.id); return; }
      if (mode === 'switch') {
        renderBody();
        const needsPhoto = Boolean(E().requiresSelfClockPhoto?.());
        openModal({
          title: 'Switch Job / Cost Code',
          bodyHtml: renderHierarchyFields('tkSw'),
          footerHtml: `
            <button id="tkSwCancel" type="button" class="h-9 px-3.5 rounded-xl bg-slate-800 text-xs font-bold text-slate-300">Cancel</button>
            <button id="tkSwOk" type="button" class="h-9 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold">${needsPhoto ? 'Take Photo & Switch' : 'Switch Now'}</button>
          `
        });
        document.getElementById('tkSwCancel').onclick = closeModal;
        const swOkBtn = document.getElementById('tkSwOk');
        swOkBtn.onclick = async () => {
          if (swOkBtn.disabled) return;
          const payload = readHierarchy('tkSw');
          const chk = E().validateHierarchy(payload);
          if (!chk.ok) return toast(chk.errors[0], true);

          if (needsPhoto) {
            openPunchPhotoModal({
              title: 'Job Switch — Photo Verification',
              subtitle: 'Take a live photo to clock into the new job.',
              confirmLabel: 'Confirm Switch',
              kind: 'clock_in',
              onCaptured: async (punchPhoto) => {
                const res = await E().switchJobCode(user.id, { ...payload, punchPhoto });
                if (!res.ok) return toast(res.error, true);
                toast('Switched job / cost code.', false);
                renderBody();
              }
            });
            return;
          }

          swOkBtn.disabled = true;
          try {
            const res = await E().switchJobCode(user.id, payload);
            if (!res.ok) return toast(res.error, true);
            closeModal();
            toast('Switched job / cost code.', false);
            renderBody();
          } finally {
            swOkBtn.disabled = false;
          }
        };
        return;
      }
      if (mode === 'start_break') {
        renderBody();
        openModal({
          title: 'Start Break',
          bodyHtml: `<p class="text-xs text-slate-300">Select unpaid meal break or paid rest break.</p>`,
          footerHtml: `
            <button id="tkBrkUnpaid" type="button" class="h-9 px-4 rounded-xl bg-amber-500 text-slate-950 text-xs font-extrabold">Unpaid Lunch</button>
            <button id="tkBrkPaid" type="button" class="h-9 px-4 rounded-xl bg-sky-600 text-white text-xs font-extrabold">Paid Break</button>
          `
        });
        document.getElementById('tkBrkUnpaid').onclick = async () => { await E().startBreak(user.id, false); closeModal(); toast('Unpaid lunch started.', false); renderBody(); };
        document.getElementById('tkBrkPaid').onclick = async () => { await E().startBreak(user.id, true); closeModal(); toast('Paid break started.', false); renderBody(); };
        return;
      }
      if (mode === 'end_break') {
        renderBody();
        if (E().requiresSelfClockPhoto?.()) {
          openPunchPhotoModal({
            title: 'End Break — Photo Verification',
            subtitle: 'Take a live photo to verify returning from your break.',
            confirmLabel: 'Confirm End Break',
            kind: 'end_break',
            onCaptured: async (punchPhoto) => {
              const mins = await E().endBreak(user.id, { punchPhoto });
              if (mins === null || mins === false) return;
              toast(`Break ended (${mins}m logged).`, false);
              renderBody();
            }
          });
          return;
        }
        const mins = await E().endBreak(user.id);
        if (mins === null || mins === false) return;
        toast(`Break ended (${mins}m logged).`, false);
        renderBody();
        return;
      }
    }
    if (act === 'confirm-clock-in') {
      if (!user) return toast('Please sign in first.', true);
      if (btn.disabled) return;
      const payload = readHierarchy('tkClock');
      const chk = E().validateHierarchy(payload);
      if (!chk.ok) return toast(chk.errors[0], true);

      if (E().requiresSelfClockPhoto?.()) {
        openPunchPhotoModal({
          title: 'Clock In — Photo Verification',
          subtitle: 'Take a live photo to complete your clock-in.',
          confirmLabel: 'Confirm Clock In',
          kind: 'clock_in',
          onCaptured: async (punchPhoto) => {
            const res = await E().clockIn(user.id, { ...payload, punchPhoto });
            if (!res.ok) return toast(res.error, true);
            ui.clockFormOpen = false;
            toast('Clocked in.', false);
            renderBody();
          }
        });
        return;
      }

      btn.disabled = true;
      try {
        const res = await E().clockIn(user.id, payload);
        if (!res.ok) return toast(res.error, true);
        ui.clockFormOpen = false;
        toast('Clocked in.', false);
        renderBody();
      } finally {
        btn.disabled = false;
      }
      return;
    }

    // Supervisor Crew actions (strictly restricted to Supervisors/PM/Admin)
    if (act === 'toggle-crew-menu' && r.isLead) {
      captureCrewFormDrafts();
      ui.crewMenuOpen = !ui.crewMenuOpen;
      renderBody();
      return;
    }
    if (act === 'crew-pick-mode' && r.isLead) {
      const nextMode = btn.getAttribute('data-mode');
      ui.crewMode = nextMode;
      ui.crewMenuOpen = false;
      ui.crewSelected = [];
      ui.crewDraftHier = null;
      if (isAtMode(nextMode)) {
        const now = new Date();
        ui.crewAtDate = getLocalDateStr(now);
        ui.crewAtTime = getLocalTimeStr(now);
      }
      renderBody();
      return;
    }
    if (act === 'crew-cancel-mode' && r.isLead) {
      ui.crewMode = null;
      ui.crewSelected = [];
      ui.crewDraftHier = null;
      renderBody();
      return;
    }
    if (act === 'open-roster' && r.isLead) { openRosterDrawer(); return; }
    if (act === 'crew-select-eligible' && r.isLead) {
      captureCrewFormDrafts();
      const myIds = E().getSupervisorCrewIds();
      ui.crewSelected = E().getEmployees(true)
        .filter((emp) => myIds.includes(emp.id) && isEmpEligible(emp.id, ui.crewMode))
        .map((emp) => emp.id);
      renderBody();
      return;
    }
    if (act === 'crew-toggle-emp' && r.isLead) {
      captureCrewFormDrafts();
      const id = btn.getAttribute('data-emp-id');
      if (!isEmpEligible(id, ui.crewMode)) return;
      const idx = ui.crewSelected.indexOf(id);
      if (idx === -1) ui.crewSelected.push(id);
      else ui.crewSelected.splice(idx, 1);
      renderBody();
      return;
    }
    if (act === 'crew-execute' && r.isLead) {
      if (ui.crewExecuting) return;
      captureCrewFormDrafts();
      const mode = ui.crewMode;
      const ids = ui.crewSelected.slice();
      if (!mode || ids.length === 0) return;

      const isAt = isAtMode(mode);
      let atIso = null;
      let atDisplay = '';
      if (isAt) {
        if (!ui.crewAtDate || !ui.crewAtTime) {
          return toast('Select both a Date and Time first.', true);
        }
        const parsedAt = new Date(`${ui.crewAtDate}T${ui.crewAtTime}:00`);
        if (Number.isNaN(parsedAt.getTime())) {
          return toast('Enter a valid Date and Time.', true);
        }
        atIso = parsedAt.toISOString();
        const tsCheck = E().validateCrewActionTimestamp(ids, mode, atIso);
        if (!tsCheck.ok) return toast(tsCheck.error, true);
        atDisplay = `${ui.crewAtDate} at ${formatDisplay12h(ui.crewAtTime)}`;
      }

      const needsHier = mode === 'clock_in' || mode === 'clock_in_at' || mode === 'switch' || mode === 'switch_at';
      let payload = null;
      if (needsHier) {
        payload = readHierarchy('tkCrew');
        const chk = E().validateHierarchy(payload);
        if (!chk.ok) return toast(chk.errors[0], true);
      }

      const names = ids.map((id) => E().findEmployee(id)?.full_name || id).join(', ');
      const baseLabel = (CREW_ACTIONS.find((a) => a.id === mode)?.label || mode).replace(/\.\.\.$/, '');
      const stampClause = isAt ? ` (${atDisplay})` : '';

      confirmModal({
        title: `Confirm ${baseLabel}`,
        message: `Apply "${baseLabel}"${stampClause} to ${ids.length} crew member(s): ${names}?`,
        confirmLabel: `Confirm ${baseLabel}`,
        danger: mode === 'clock_out' || mode === 'clock_out_at',
        onConfirm: async () => {
          if (ui.crewExecuting) return;
          ui.crewExecuting = true;
          const execBtn = document.querySelector('#viewTimekeeping [data-tk-act="crew-execute"]');
          if (execBtn) execBtn.disabled = true;
          let mutatedCount = 0;
          try {
            const needsGps = !isAt && (
              mode === 'clock_in' || mode === 'switch' || mode === 'clock_out'
            );
            const batchGps = needsGps && typeof E().captureGpsNonBlocking === 'function'
              ? await E().captureGpsNonBlocking()
              : undefined;

            if (mode === 'clock_in' || mode === 'clock_in_at' || mode === 'switch' || mode === 'switch_at') {
              const isSwitch = mode === 'switch' || mode === 'switch_at';
              for (const eid of ids) {
                if (isSwitch) {
                  const res = await E().switchJobCode(
                    eid,
                    { ...payload, atIso, gps: batchGps, deferPersist: true },
                    isAt ? `Supervisor crew switch (${atDisplay})` : 'Supervisor crew switch'
                  );
                  if (!res?.ok) { toast(res?.error || 'Switch failed.', true); return; }
                  mutatedCount += 1;
                } else {
                  const res = await E().clockIn(eid, { ...payload, atIso, gps: batchGps, deferPersist: true });
                  if (!res?.ok) { toast(res?.error || 'Clock in failed.', true); return; }
                  mutatedCount += 1;
                }
              }
              await E().commitBatchMutations?.();
              mutatedCount = 0;
              toast(`${baseLabel}${stampClause} applied to ${ids.length} crew member(s).`, false);
            } else if (mode === 'clock_out' || mode === 'clock_out_at') {
              const supJobId = (r.isSup && E().state.activeClocks[user.id]) ? E().state.activeClocks[user.id].jobId : '';
              const supIncluded = r.isSup && ids.includes(user.id);
              for (const eid of ids) {
                await E().clockOut(eid, {
                  notes: isAt ? `Supervisor crew clock-out (${atDisplay})` : 'Supervisor crew clock-out',
                  signed: false,
                  atIso,
                  gps: batchGps,
                  deferPersist: true
                });
                mutatedCount += 1;
              }
              await E().commitBatchMutations?.();
              mutatedCount = 0;
              toast(`Clocked out ${ids.length} crew member(s)${stampClause}.`, false);
              ui.crewMode = null;
              ui.crewSelected = [];
              ui.crewDraftHier = null;
              renderBody();
              if (supIncluded) {
                openDailyLogModal({ defaultJobId: supJobId, authorObj: user, title: 'Supervisor Clock-Out Daily Log' });
              }
              return;
            } else if (mode === 'start_break' || mode === 'start_break_at') {
              for (const eid of ids) {
                const ok = await E().startBreak(eid, false, { atIso, deferPersist: true });
                if (!ok) return;
                mutatedCount += 1;
              }
              await E().commitBatchMutations?.();
              mutatedCount = 0;
              toast(`Started break for ${ids.length} crew member(s)${stampClause}.`, false);
            } else if (mode === 'end_break' || mode === 'end_break_at') {
              for (const eid of ids) {
                const mins = await E().endBreak(eid, { atIso, deferPersist: true });
                if (mins === null || mins === false) return;
                mutatedCount += 1;
              }
              await E().commitBatchMutations?.();
              mutatedCount = 0;
              toast(`Ended break for ${ids.length} crew member(s)${stampClause}.`, false);
            }
            ui.crewMode = null;
            ui.crewSelected = [];
            ui.crewDraftHier = null;
            renderBody();
          } finally {
            if (mutatedCount > 0) {
              try { await E().commitBatchMutations?.(); } catch {}
            }
            ui.crewExecuting = false;
            const b = document.querySelector('#viewTimekeeping [data-tk-act="crew-execute"]');
            if (b) b.disabled = ui.crewSelected.length === 0;
          }
        }
      });
      return;
    }

    // Timecards & PTO Request approval actions
    if (act === 'open-manual-entry' && r.isLead) { openManualOrEditModal(null, 'REG'); return; }
    if (act === 'open-add-pto' && r.isLead) { openManualOrEditModal(null, 'PTO'); return; }
    if (act === 'approve-pto' && r.isLead) {
      const res = await E().approvePtoRequest(btn.getAttribute('data-id'));
      if (!res?.ok) return toast(res?.error || 'Could not approve PTO request.', true);
      toast('PTO request approved.', false);
      renderBody();
      return;
    }
    if (act === 'decline-pto' && r.isLead) {
      const id = btn.getAttribute('data-id');
      confirmModal({
        title: 'Decline PTO Request',
        message: 'Decline and remove this pending PTO request?',
        confirmLabel: 'Decline Request',
        danger: true,
        onConfirm: async () => {
          const res = await E().declinePtoRequest(id, 'Declined by supervisor');
          if (!res?.ok) return toast(res?.error || 'Could not decline PTO request.', true);
          toast('PTO request declined.', true);
          renderBody();
        }
      });
      return;
    }
    if (act === 'toggle-tc-row') {
      const id = btn.getAttribute('data-id');
      ui.expandedTcId = ui.expandedTcId === id ? null : id;
      renderBody();
      return;
    }
    if (act === 'view-tc-photo' && r.isAdmin) {
      const tcId = btn.getAttribute('data-tc-id');
      const idx = parseInt(btn.getAttribute('data-photo-idx'), 10);
      const te = E().state.timeEntries.find((t) => t.id === tcId);
      const photos = te && E().normalizePunchPhotos ? E().normalizePunchPhotos(te.punchPhotos) : [];
      if (photos[idx]?.url) openPhotoFullScreen(photos[idx].url);
      return;
    }
    if (act === 'edit-tc' && r.isLead) {
      const te = E().state.timeEntries.find((t) => t.id === btn.getAttribute('data-id'));
      if (te) openManualOrEditModal(te);
      return;
    }
    if (act === 'advance-tc') {
      const id = btn.getAttribute('data-id');
      const next = btn.getAttribute('data-next');
      if (next === 'Signed' || (next === 'Approved' && r.isLead) || (next === 'Locked' && r.isAdmin)) {
        const ok = await E().setEntryStatus(id, next);
        if (ok) toast(`Timecard marked ${next}.`, false);
        renderBody();
      }
      return;
    }
    if (act === 'delete-tc' && r.isAdmin) {
      const id = btn.getAttribute('data-id');
      confirmModal({
        title: 'Delete Timecard',
        message: 'Permanently delete this time entry and any attached verification photos?',
        confirmLabel: 'Delete',
        danger: true,
        onConfirm: async () => {
          await E().deleteTimeEntry(id, 'Deleted by Admin');
          toast('Time entry deleted.', true);
          renderBody();
        }
      });
      return;
    }
    if (act === 'bulk-approve' && r.isAdmin) {
      const n = await E().bulkAdvanceStatus(ui.weekOffset, 'Signed', 'Approved');
      toast(n ? `Approved ${n} signed timecard(s).` : 'No signed timecards waiting this week.', !n);
      renderBody();
      return;
    }
    if (act === 'bulk-lock' && r.isAdmin) {
      confirmModal({
        title: 'Lock Week',
        message: 'Lock all Approved timecards in this week? Locked entries cannot be edited.',
        confirmLabel: 'Lock Week',
        danger: true,
        onConfirm: async () => {
          const n = await E().bulkAdvanceStatus(ui.weekOffset, 'Approved', 'Locked');
          toast(n ? `Locked ${n} timecard(s).` : 'No approved timecards waiting this week.', !n);
          renderBody();
        }
      });
      return;
    }

    // PTO & Field Log actions (Photos, Edit & Double-Confirmed Delete)
    if (act === 'open-pto-policy' && r.isAdmin) { openPtoPolicyModal(); return; }
    if (act === 'open-emp-pto' && r.isAdmin) { openEmployeePtoModal(btn.getAttribute('data-id')); return; }
    if (act === 'open-add-log' && r.isLead) { openDailyLogModal(); return; }
    if (act === 'view-log-photo') {
      const logId = btn.getAttribute('data-log-id');
      const idx = parseInt(btn.getAttribute('data-photo-idx'), 10);
      const log = E().state.dailyLogs.find((dl) => dl.id === logId);
      const photos = log && E().normalizeDailyLogPhotos ? E().normalizeDailyLogPhotos(log.photos) : [];
      if (photos[idx]?.url) openPhotoFullScreen(photos[idx].url);
      return;
    }
    if (act === 'edit-log') {
      const log = E().state.dailyLogs.find((dl) => dl.id === btn.getAttribute('data-id'));
      if (!log) return;
      if (!E().canEditDailyLog(log)) {
        toast('You do not have permission to edit this daily log.', true);
        return;
      }
      openDailyLogModal({ existingLog: log });
      return;
    }
    if (act === 'delete-log') {
      promptDeleteDailyLog(btn.getAttribute('data-id'));
      return;
    }

    // Kiosk actions (Server-Verified 4-6 Digit Kiosk PINs with Lockout)
    if (act === 'toggle-kiosk-photo' && r.isAdmin) {
      await E().saveTimeRules({ kioskRequirePhoto: !E().state.rules.kioskRequirePhoto });
      renderBody();
      return;
    }
    if (act === 'lock-kiosk' && r.isAdmin) {
      const KIOSK_OFFLINE_KEY = 'act_kiosk_offline_unlock_v1';
      openModal({
        title: 'Lock Into Kiosk Mode',
        bodyHtml: `
          <p class="text-xs text-slate-300 leading-relaxed">Hides app navigation and locks this screen to Kiosk Mode until an Admin enters their 4–6 digit Kiosk PIN.</p>
          <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1.5">
            <label for="tkLockAdminPin" class="block text-[11px] font-bold text-slate-300">Confirm Your Admin Kiosk PIN <span class="text-slate-500 font-normal">(Optional — enables 0-bar offline unlock)</span></label>
            <input id="tkLockAdminPin" type="text" inputmode="numeric" maxlength="6" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="4–6 digits"
              class="act-masked-secret w-full h-10 rounded-xl bg-slate-900 border border-slate-700 text-center text-base font-mono font-extrabold tracking-[0.35em] text-amber-300" />
            <p class="text-[10px] text-slate-400">Stored only as a one-way salted SHA-256 hash in this tab's session until unlocked.</p>
          </div>
        `,
        footerHtml: `
          <button id="tkLockCancel" type="button" class="h-9 px-3.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-300">Cancel</button>
          <button id="tkLockOk" type="button" class="h-9 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold">Lock Kiosk</button>
        `
      });
      document.getElementById('tkLockCancel').onclick = closeModal;
      const lockOkBtn = document.getElementById('tkLockOk');
      lockOkBtn.onclick = async () => {
        if (lockOkBtn.disabled) return;
        const pin = (document.getElementById('tkLockAdminPin')?.value || '').trim();
        if (pin && !/^\d{4,6}$/.test(pin)) {
          return toast('Admin Kiosk PIN must be 4 to 6 digits (or leave blank).', true);
        }
        lockOkBtn.disabled = true;
        try {
          if (pin && user?.id && E().isOnline() && typeof window.actVerifyKioskPin === 'function') {
            lockOkBtn.textContent = 'Verifying PIN...';
            const vRes = await window.actVerifyKioskPin(user.id, pin);
            if (!vRes?.ok) {
              toast(vRes?.error || 'Invalid Admin Kiosk PIN.', true);
              return;
            }
            const saltBytes = new Uint8Array(12);
            if (window.crypto?.getRandomValues) window.crypto.getRandomValues(saltBytes);
            else saltBytes.forEach((_, idx) => { saltBytes[idx] = Math.floor(Math.random() * 256); });
            const salt = Array.from(saltBytes).map((b) => b.toString(16).padStart(2, '0')).join('');
            const raw = `act_kiosk_v1|${String(user.id)}|${salt}|${pin}`;
            let hash = '';
            if (window.crypto?.subtle && typeof TextEncoder !== 'undefined') {
              const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
              hash = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
            } else {
              let h1 = 0x811c9dc5;
              let h2 = 0x9e3779b1;
              for (let i = 0; i < raw.length; i++) {
                h1 = Math.imul(h1 ^ raw.charCodeAt(i), 0x01000193) >>> 0;
                h2 = Math.imul(h2 ^ raw.charCodeAt(i), 0x85ebca6b) >>> 0;
              }
              hash = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
            }
            try {
              sessionStorage.setItem(KIOSK_OFFLINE_KEY, JSON.stringify({ adminId: String(user.id), salt, hash, createdAt: Date.now() }));
            } catch {}
          }
          clearKioskIdleTimer();
          ui.kioskEmpId = null;
          ui.kioskPendingEmpId = '';
          ui.kioskPin = '';
          await E().setKioskLocked(true);
          try { window.history.pushState({ actKioskLock: true }, ''); } catch {}
          positionView();
          closeModal();
          toast(pin ? 'Kiosk Mode locked (offline unlock armed).' : 'Kiosk Mode locked.', false);
          renderBody();
        } finally {
          lockOkBtn.disabled = false;
          lockOkBtn.textContent = 'Lock Kiosk';
        }
      };
      return;
    }
    if (act === 'open-kiosk-exit') {
      const KIOSK_OFFLINE_KEY = 'act_kiosk_offline_unlock_v1';
      const hasSession = Boolean(typeof window.getActSessionToken === 'function' && window.getActSessionToken());
      const admins = sortByName(E().getEmployees(true).filter((emp) => E().getEmployeeRole(emp) === 'admin'));
      if (admins.length === 0 && hasSession) {
        toast('No active Administrator profile found.', true);
        return;
      }
      openModal({
        title: 'Admin Kiosk PIN Required',
        bodyHtml: `
          ${!hasSession ? `
            <div class="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-200 space-y-2">
              <p class="text-xs font-bold">This device's session expired while Kiosk Mode was locked.</p>
              <p class="text-[11px] text-amber-100/90">Sign in again with an Admin account to unlock Kiosk Mode, or use the offline Admin PIN if armed when locking.</p>
              <button id="tkExitRelogin" type="button" class="w-full h-9 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-extrabold">
                Sign In to Unlock Kiosk
              </button>
            </div>
          ` : ''}
          ${admins.length > 0 ? `
            <p class="text-xs text-slate-400">Select an Administrator and enter their 4–6 digit Kiosk PIN to unlock Kiosk Mode.</p>
            ${admins.length > 1 ? `
              <div>
                <label for="tkExitAdmin" class="block text-[11px] font-bold text-slate-300 mb-1">Administrator</label>
                <select id="tkExitAdmin" class="w-full h-10 px-3 rounded-xl bg-slate-950 border border-slate-700 text-xs font-bold text-white">
                  ${admins.map((a) => `<option value="${esc(a.id)}">${esc(a.full_name)}</option>`).join('')}
                </select>
              </div>
            ` : `
              <input id="tkExitAdmin" type="hidden" value="${esc(admins[0].id)}" />
              <div class="text-xs font-bold text-white">Admin: ${esc(admins[0].full_name)}</div>
            `}
            <input id="tkExitPin" type="text" inputmode="numeric" maxlength="6" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="••••••"
              class="act-masked-secret w-full h-11 rounded-xl bg-slate-950 border border-slate-700 text-center text-lg font-mono font-extrabold tracking-[0.4em] text-amber-300" />
          ` : ''}
        `,
        footerHtml: `
          <button id="tkExitCancel" type="button" class="h-9 px-3.5 rounded-xl bg-slate-800 text-xs font-bold text-slate-300">Cancel</button>
          ${admins.length > 0 ? `<button id="tkExitOk" type="button" class="h-9 px-4 rounded-xl bg-sky-600 text-white text-xs font-extrabold">Unlock</button>` : ''}
        `
      });
      document.getElementById('tkExitCancel').onclick = closeModal;
      const reloginBtn = document.getElementById('tkExitRelogin');
      if (reloginBtn) {
        reloginBtn.onclick = () => {
          closeModal();
          document.body.classList.add('act-login-visible');
          document.getElementById('loginScreen')?.classList.remove('hidden');
        };
      }
      const unlockBtn = document.getElementById('tkExitOk');
      if (unlockBtn) {
        unlockBtn.onclick = async () => {
          if (unlockBtn.disabled) return;
          const adminId = document.getElementById('tkExitAdmin')?.value || admins[0].id;
          const pin = (document.getElementById('tkExitPin')?.value || '').trim();
          if (!/^\d{4,6}$/.test(pin)) return toast('Enter a 4 to 6 digit Admin Kiosk PIN.', true);

          const verifyOfflineAdminPin = async () => {
            if (ui._kioskOfflineLockUntil && Date.now() < ui._kioskOfflineLockUntil) {
              const remSec = Math.ceil((ui._kioskOfflineLockUntil - Date.now()) / 1000);
              return { ok: false, error: `Offline unlock temporarily locked (${remSec}s).` };
            }
            let saved = null;
            try { saved = JSON.parse(sessionStorage.getItem(KIOSK_OFFLINE_KEY) || 'null'); } catch {}
            if (!saved || !saved.salt || !saved.hash || String(saved.adminId) !== String(adminId)) {
              return { ok: false, error: 'Offline unlock PIN not armed for this Admin. Connect to signal to verify PIN.' };
            }
            const raw = `act_kiosk_v1|${String(adminId)}|${saved.salt}|${pin}`;
            let candidate = '';
            if (window.crypto?.subtle && typeof TextEncoder !== 'undefined') {
              const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
              candidate = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
            } else {
              let h1 = 0x811c9dc5;
              let h2 = 0x9e3779b1;
              for (let i = 0; i < raw.length; i++) {
                h1 = Math.imul(h1 ^ raw.charCodeAt(i), 0x01000193) >>> 0;
                h2 = Math.imul(h2 ^ raw.charCodeAt(i), 0x85ebca6b) >>> 0;
              }
              candidate = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
            }
            if (candidate === saved.hash) {
              ui._kioskOfflineFails = 0;
              return { ok: true, offlineVerified: true };
            }
            ui._kioskOfflineFails = (ui._kioskOfflineFails || 0) + 1;
            if (ui._kioskOfflineFails >= 5) {
              ui._kioskOfflineLockUntil = Date.now() + 5 * 60 * 1000;
              ui._kioskOfflineFails = 0;
              return { ok: false, error: 'Too many invalid offline PIN attempts — locked for 5 minutes.' };
            }
            return { ok: false, error: 'Invalid Admin Kiosk PIN (offline verification).' };
          };

          unlockBtn.disabled = true;
          unlockBtn.textContent = 'Checking...';
          let res = { ok: false, error: 'PIN verification failed.' };
          try {
            if (!E().isOnline() || !hasSession || typeof window.actVerifyKioskPin !== 'function') {
              res = await verifyOfflineAdminPin();
            } else {
              res = await window.actVerifyKioskPin(adminId, pin);
              const isNetErr = !res.ok && !res.locked && /network|offline|timeout|abort|failed to fetch|unavailable/i.test(String(res.error || ''));
              if (isNetErr) {
                const offRes = await verifyOfflineAdminPin();
                if (offRes.ok) res = offRes;
              }
            }
          } catch (err) {
            const offRes = await verifyOfflineAdminPin();
            res = offRes.ok ? offRes : { ok: false, error: err?.message || offRes.error || 'Network error verifying PIN.' };
          } finally {
            unlockBtn.disabled = false;
            unlockBtn.textContent = 'Unlock';
          }

          if (!res.ok) return toast(res.error || 'Invalid Admin Kiosk PIN.', true);
          try { sessionStorage.removeItem(KIOSK_OFFLINE_KEY); } catch {}
          clearKioskIdleTimer();
          await E().setKioskLocked(false);
          ui.kioskEmpId = null;
          ui.kioskPendingEmpId = '';
          ui.kioskPin = '';
          positionView();
          closeModal();
          toast(res.offlineVerified ? 'Kiosk Mode unlocked (offline Admin PIN verified).' : 'Kiosk Mode unlocked.', false);
          renderBody();
        };
      }
      return;
    }
    if (act === 'kiosk-key') {
      if (!r.isLead) return toast('Kiosk Mode requires a Supervisor, PM, or Admin login.', true);
      if (ui.kioskVerifying) return;
      const k = btn.getAttribute('data-key');
      if (k === 'Clear') {
        ui.kioskPin = '';
        renderBody();
        return;
      }
      if (k === 'Go') {
        if (!ui.kioskPendingEmpId) {
          toast('Select your name first.', true);
          return;
        }
        if (ui.kioskPin.length < 4 || ui.kioskPin.length > 6) {
          toast('Enter your 4 to 6 digit Kiosk PIN.', true);
          return;
        }
        if (typeof window.actVerifyKioskPin !== 'function') {
          toast('Kiosk PIN service unavailable.', true);
          return;
        }
        ui.kioskVerifying = true;
        renderBody();
        let res = { ok: false, error: 'PIN verification failed.' };
        try {
          res = await window.actVerifyKioskPin(ui.kioskPendingEmpId, ui.kioskPin);
        } catch (err) {
          res = { ok: false, error: err?.message || 'Network error verifying PIN.' };
        } finally {
          ui.kioskVerifying = false;
        }
        if (!res.ok) {
          let errText = res.error || 'Invalid Kiosk PIN.';
          if (res.locked && Number(res.retry_after_sec) > 0) {
            const secs = Math.ceil(Number(res.retry_after_sec));
            const mins = Math.floor(secs / 60);
            const rem = secs % 60;
            errText = `PIN temporarily locked — try again in ${mins > 0 ? `${mins}m ${rem}s` : `${rem}s`}.`;
          }
          toast(errText, true);
          ui.kioskPin = '';
        } else {
          ui.kioskEmpId = ui.kioskPendingEmpId;
          ui.kioskPin = '';
          resetKioskIdleTimer();
        }
        renderBody();
        return;
      }
      if (ui.kioskPin.length < 6) {
        ui.kioskPin += k;
        renderBody();
      }
      return;
    }
    if (act === 'kiosk-logout') {
      clearKioskIdleTimer();
      ui.kioskEmpId = null;
      ui.kioskPendingEmpId = '';
      ui.kioskPin = '';
      renderBody();
      return;
    }
    if (act === 'kiosk-clock-in') {
      if (!r.isLead) return toast('Kiosk Mode requires a Supervisor, PM, or Admin login.', true);
      if (btn.disabled) return;
      const kioskEmpId = ui.kioskEmpId;
      if (!kioskEmpId) return;
      const payload = readHierarchy('tkKiosk');
      const chk = E().validateHierarchy(payload);
      if (!chk.ok) return toast(chk.errors[0], true);

      if (E().state.rules.kioskRequirePhoto) {
        openPunchPhotoModal({
          title: 'Kiosk Clock-In Photo',
          subtitle: 'Look at the camera and take a photo to clock in.',
          confirmLabel: 'Confirm Clock In',
          kind: 'clock_in',
          onCaptured: async (punchPhoto) => {
            const res = await E().clockIn(kioskEmpId, { ...payload, punchPhoto });
            if (!res.ok) return toast(res.error, true);
            clearKioskIdleTimer();
            toast('Kiosk clock-in recorded.', false);
            ui.kioskEmpId = null;
            ui.kioskPendingEmpId = '';
            ui.kioskPin = '';
            renderBody();
          }
        });
        return;
      }

      btn.disabled = true;
      try {
        const res = await E().clockIn(kioskEmpId, payload);
        if (!res.ok) return toast(res.error, true);
        clearKioskIdleTimer();
        toast('Kiosk clock-in recorded.', false);
        ui.kioskEmpId = null;
        ui.kioskPendingEmpId = '';
        ui.kioskPin = '';
        renderBody();
      } finally {
        btn.disabled = false;
      }
      return;
    }
    if (act === 'kiosk-clock-out') {
      if (!r.isLead) return toast('Kiosk Mode requires a Supervisor, PM, or Admin login.', true);
      if (btn.disabled) return;
      const kioskEmpId = ui.kioskEmpId;
      if (!kioskEmpId) return;
      const kEmp = E().findEmployee(kioskEmpId);
      const kJobId = E().state.activeClocks[kioskEmpId]?.jobId || '';

      const finishKioskClockOut = async (clockOutOpts = {}) => {
        await E().clockOut(kioskEmpId, {
          notes: clockOutOpts.notes || 'Kiosk clock-out',
          signed: Boolean(clockOutOpts.signed),
          injuryReported: Boolean(clockOutOpts.injuryReported),
          injuryNotes: clockOutOpts.injuryNotes || ''
        });
        clearKioskIdleTimer();
        toast(clockOutOpts.injuryReported ? 'Kiosk clock-out saved & injury noted.' : 'Kiosk clock-out saved.', Boolean(clockOutOpts.injuryReported));
        ui.kioskEmpId = null;
        ui.kioskPendingEmpId = '';
        ui.kioskPin = '';
        renderBody();
        if (kEmp && E().getEmployeeRole(kEmp) === 'supervisor') {
          openDailyLogModal({ defaultJobId: kJobId, authorObj: kEmp, title: `${kEmp.full_name} — Daily Field Log` });
          // Auto-close exposed Kiosk modal after 90s of inactivity on shared devices
          clearKioskIdleTimer();
          _kioskIdleTimer = setTimeout(() => {
            _kioskIdleTimer = null;
            if (E()?.state?.kioskLocked) closeModal();
          }, 90000);
        }
      };

      if (E().state.rules.requireInjurySignOff) {
        openClockOutModal(kioskEmpId, {
          isKiosk: true,
          kioskAutoCloseMs: 90000,
          onComplete: finishKioskClockOut
        });
        return;
      }

      btn.disabled = true;
      try {
        await finishKioskClockOut({ signed: false });
      } finally {
        btn.disabled = false;
      }
      return;
    }

    // Admin Setup & Exports
    if (act === 'toggle-rule-injury' && r.isAdmin) {
      await E().saveTimeRules({ requireInjurySignOff: !E().state.rules.requireInjurySignOff });
      renderBody();
      return;
    }
    if (act === 'toggle-rule-kiosk-photo' && r.isAdmin) {
      await E().saveTimeRules({ kioskRequirePhoto: !E().state.rules.kioskRequirePhoto });
      renderBody();
      return;
    }
    if (act === 'toggle-job-pw' && r.isAdmin) {
      const on = await E().toggleJobPrevailingWage(btn.getAttribute('data-id'));
      toast(`Prevailing Wage ${on ? 'ON (Work Class required)' : 'OFF'}`, false);
      renderBody();
      return;
    }
    if (act === 'toggle-self-clock' && r.isAdmin) {
      const on = await E().toggleEmployeeSelfClock(btn.getAttribute('data-id'));
      toast(`Self-Clock ${on ? 'ENABLED' : 'DISABLED'}`, false);
      renderSetupEmpsListOnly();
      return;
    }
    if (act === 'customize-job-wc' && r.isAdmin) {
      const jobId = btn.getAttribute('data-id');
      await E().saveJobWorkClassOverrides(jobId, E().state.workClassifications.map((w) => ({ ...w })));
      toast('Job-specific classifications created.', false);
      renderBody();
      return;
    }
    if (act === 'reset-job-wc' && r.isAdmin) {
      await E().saveJobWorkClassOverrides(btn.getAttribute('data-id'), null);
      toast('Reverted to Company Standard classifications.', false);
      renderBody();
      return;
    }
    if (act === 'open-add-wc' && r.isAdmin) { openWorkClassModal(null); return; }
    if (act === 'edit-wc' && r.isAdmin) {
      const scope = ui.wcScopeJobId || 'STANDARD';
      const list = scope === 'STANDARD' ? E().state.workClassifications : E().getWorkClassificationsForJob(scope);
      const hit = list.find((w) => w.id === btn.getAttribute('data-id'));
      if (hit) openWorkClassModal(hit);
      return;
    }
    if (act === 'delete-wc' && r.isAdmin) {
      await E().deleteWorkClassification(btn.getAttribute('data-id'), ui.wcScopeJobId || 'STANDARD');
      toast('Classification removed.', false);
      renderBody();
      return;
    }
    if (act === 'export-sage-txt' && r.isAdmin) {
      const n = E().exportSageTimeTxt(ui.weekOffset);
      if (n > 0) toast(`Exported ${n} line(s) to Sage 300 .TXT`, false);
      return;
    }
    if (act === 'export-hours-csv' && r.isAdmin) {
      const n = E().exportWeeklyHoursCsv(ui.weekOffset);
      if (n > 0) toast(`Exported ${n} employee row(s) to .CSV`, false);
      return;
    }
    if (act === 'export-pw-csv' && r.isAdmin) {
      const n = E().exportCertifiedPwCsv(ui.weekOffset);
      if (n > 0) toast(`Exported ${n} prevailing wage line(s) to .CSV`, false);
      return;
    }
    if (act === 'toggle-exceptions-only') {
      ui.tcExceptionsOnly = !ui.tcExceptionsOnly;
      renderBody();
      return;
    }

    if (act === 'open-overlap-modal' && r.isLead) {
      openOverlapResolutionModal(btn.getAttribute('data-pair-id'));
      return;
    }

    if (act === 'open-dup-clock-modal' && r.isLead) {
      openDupClockResolutionModal(btn.getAttribute('data-emp-id'));
      return;
    }

    if (act === 'resolve-conflict' && r.isLead) {
      const id = btn.getAttribute('data-id');
      const mode = btn.getAttribute('data-mode') || 'approve_copy';
      const res = await E().resolveConflictEntry(id, mode, `Supervisor action: ${mode}`);
      if (!res.ok) toast(res.error, true);
      else toast(mode === 'dismiss' ? 'Conflict copy dismissed.' : 'Conflict flag cleared.', false);
      return;
    }

    if (act === 'load-older-entries') {
      btn.disabled = true;
      btn.textContent = 'Loading...';
      await E().loadOlderTimeEntries();
      renderBody();
      return;
    }

    if (act === 'open-sync-queue') {
      if (E()?.state?.kioskLocked) {
        toast('Unlock Kiosk Mode to inspect or modify the sync queue.', true);
        return;
      }
      openSyncQueueModal();
      return;
    }

    if (act === 'toggle-log-trail') {
      const id = btn.getAttribute('data-id');
      ui.expandedLogTrailId = ui.expandedLogTrailId === id ? null : id;
      renderFieldLogListOnly();
      if (ui.expandedLogTrailId === id && typeof E().fetchAuditLogsForEntity === 'function') {
        E().fetchAuditLogsForEntity(id).then(() => {
          if (ui.expandedLogTrailId === id) renderFieldLogListOnly();
        }).catch(() => {});
      }
      return;
    }

    if (act === 'export-daily-logs') {
      const filtered = getFilteredDailyLogs();
      if (!filtered.length) {
        toast('No daily logs match the current filter.', true);
        return;
      }
      E().exportDailyLogsCsv(filtered);
      toast(`Exported ${filtered.length} daily field log(s) to CSV.`, false);
      return;
    }

    if (act === 'load-older-logs') {
      btn.disabled = true;
      btn.textContent = 'Loading...';
      await E().loadOlderDailyLogs();
      renderBody();
      return;
    }

    if (act === 'sync-now') {
      btn.disabled = true;
      const res = await E().flushOutbox({ silent: false, force: true });
      if (res?.busy) {
        toast('Sync already in progress...', false);
      } else {
        await E().syncFromSupabase({ includeAll: true });
        if (E().state.outbox.length === 0) {
          toast('Timekeeping synced.', false);
        } else {
          toast(`${E().state.outbox.length} item(s) still queued — tap Queue Details to inspect.`, true);
        }
      }
      btn.disabled = false;
      renderBody();
    }
  }

 // =========================================================================
  // 7. ACT NAVIGATION, ROLE MENU VISIBILITY & KIOSK BACK GUARD
  // =========================================================================
  function canAccessTimecards() {
    if (E()?.state?.kioskLocked) return true;
    if (window.ACT_TIME_CARDS_ADMIN_ONLY === false) return true;
    return roleInfo().isAdmin;
  }

  function syncTimecardsMenuVisibility() {
    const allowed = canAccessTimecards();
    const tcBtn = document.getElementById('menuFeatTimecards');
    if (tcBtn) tcBtn.classList.toggle('hidden', !allowed);
    if (!allowed && ui.isOpen) {
      closeTimekeepingView();
    }
  }

  function openTimekeepingView(targetTab) {
    if (!canAccessTimecards()) {
      if (typeof closeSideMenu === 'function') closeSideMenu();
      toast('Time Cards is currently limited to Administrators.', true);
      return;
    }

    window.ACTBlueprints?.close?.();
    window.ACTCalendar?.close?.();
    window.ACTDocuments?.close?.();
    window.ACTCalc?.close?.();

    if (targetTab && !E()?.state?.kioskLocked) {
      const tabs = allowedTabs();
      if (tabs.includes(targetTab)) ui.activeTab = targetTab;
    }

    [
      'viewCrew',
      'viewAdmin',
      'viewPmPortal',
      'viewBlueprints',
      'roleWorkspaceQuickBar',
      'fieldFormsWorkspace',
      'otherModulePlaceholderCard'
    ].forEach((id) => document.getElementById(id)?.classList.add('hidden'));

    const otherView = document.getElementById('viewOtherModule');
    if (otherView) otherView.classList.remove('hidden');

    const view = ensureShellDom();
    positionView();
    view.classList.remove('hidden');
    ui.isOpen = true;

    const titleEl = document.getElementById('topBarPageTitle');
    if (titleEl) titleEl.textContent = 'Time Cards';

    if (typeof closeSideMenu === 'function') closeSideMenu();

    E()?.init?.().then(() => {
      if (E().state.kioskLocked) ui.activeTab = 'kiosk';
      renderBody();
    });
    renderBody();
  }

  function closeTimekeepingView() {
    if (E()?.state?.kioskLocked) return;
    ui.isOpen = false;
    ui.clockMenuOpen = false;
    ui.crewMenuOpen = false;
    closeModal();
    closeRosterDrawer();
    document.getElementById('viewTimekeeping')?.classList.add('hidden');
  }

  function startLiveTimer() {
    if (ui.timerHandle) return;
    ui.timerHandle = setInterval(() => {
      if (!ui.isOpen) return;
      const el = document.getElementById('tkLiveTimer');
      if (el && el.dataset.startIso) {
        el.textContent = fmtDur(Date.now() - new Date(el.dataset.startIso).getTime());
      }
    }, 1000);
  }

  function installHooks() {
    const prevSelect = window.selectMenuFeature;
    window.selectMenuFeature = function (featureKey, targetTab) {
      if (E()?.state?.kioskLocked && featureKey !== 'timecards') {
        openTimekeepingView();
        return;
      }
      if (featureKey === 'timecards') {
        openTimekeepingView(targetTab);
        return;
      }
      closeTimekeepingView();
      if (typeof prevSelect === 'function') return prevSelect.apply(this, arguments);
    };

    const prevAdmin = window.openAdminPage;
    if (typeof prevAdmin === 'function') {
      window.openAdminPage = function () {
        if (E()?.state?.kioskLocked) { openTimekeepingView(); return; }
        closeTimekeepingView();
        return prevAdmin.apply(this, arguments);
      };
    }

    const prevCard = window.openMyPersonalCardView;
    if (typeof prevCard === 'function') {
      window.openMyPersonalCardView = function () {
        if (E()?.state?.kioskLocked) { openTimekeepingView(); return; }
        closeTimekeepingView();
        return prevCard.apply(this, arguments);
      };
    }

    const prevLogout = window.logoutUser;
    if (typeof prevLogout === 'function') {
      window.logoutUser = function (opts) {
        const isForcedExpiry = Boolean(
          (opts && (opts.reason === 'session_expired' || opts.force === true)) ||
          (typeof window.getActSessionToken === 'function' && !window.getActSessionToken())
        );
        if (E()?.state?.kioskLocked && !isForcedExpiry) {
          toast('Unlock Kiosk Mode with an Admin PIN first.', true);
          return;
        }
        try { sessionStorage.removeItem('act_kiosk_offline_unlock_v1'); } catch {}
        clearKioskIdleTimer();
        ui.activeTab = 'clock';
        ui.kioskEmpId = null;
        ui.kioskPendingEmpId = '';
        ui.kioskPin = '';
        closeTimekeepingView();
        return prevLogout.apply(this, arguments);
      };
    }

    const prevRefreshRole = window.refreshRoleUiVisibility;
    if (typeof prevRefreshRole === 'function') {
      window.refreshRoleUiVisibility = function () {
        const res = prevRefreshRole.apply(this, arguments);
        syncTimecardsMenuVisibility();
        return res;
      };
    }

    const prevTopBar = window.updateTopBarIndicators;
    if (typeof prevTopBar === 'function') {
      window.updateTopBarIndicators = function () {
        const res = prevTopBar.apply(this, arguments);
        syncTimecardsMenuVisibility();
        return res;
      };
    }

    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        if (!document.getElementById('tkModalBackdrop')?.classList.contains('hidden')) {
          closeModal();
        } else if (ui.rosterOpen) {
          closeRosterDrawer();
        }
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        stopPunchCameraStream();
      } else if (document.visibilityState === 'visible' && typeof ui.resumePunchCameraFn === 'function') {
        try { ui.resumePunchCameraFn(); } catch {}
      }
    });

    // Prevent Android Back from escaping locked Kiosk Mode
    window.addEventListener('popstate', (ev) => {
      if (E()?.state?.kioskLocked) {
        ev.stopImmediatePropagation();
        try { window.history.pushState({ actKioskLock: true }, ''); } catch {}
        openTimekeepingView();
      }
    }, true);
  }

  window.ACTTimekeeping = {
    open: openTimekeepingView,
    close: closeTimekeepingView,
    refresh: renderBody
  };

  function boot() {
    installHooks();
    syncTimecardsMenuVisibility();
    startLiveTimer();
    if (E()) {
      E().subscribe(() => {
        if (E().state.kioskLocked && !ui.isOpen) {
          ui.activeTab = 'kiosk';
          openTimekeepingView('kiosk');
          return;
        }
        if (ui.isOpen) {
          const activeId = document.activeElement?.id || '';
          const typingInInput = [
            'tkPtoSearch',
            'tkLogSearch',
            'tkSetupJobSearch',
            'tkSetupEmpSearch',
            'tkRosterSearch',
            'tkCrewAtDate',
            'tkCrewAtTime',
            'tkClockCustomJob',
            'tkClockCustomCostCode',
            'tkCrewCustomJob',
            'tkCrewCustomCostCode',
            'tkKioskCustomJob',
            'tkKioskCustomCostCode',
            'tkKioskEmpSelect',
            'tkClockJob',
            'tkClockWorkClass',
            'tkClockCostCode',
            'tkCrewJob',
            'tkCrewWorkClass',
            'tkCrewCostCode',
            'tkKioskJob',
            'tkKioskWorkClass',
            'tkKioskCostCode'
          ].includes(activeId);
          const busyOnKiosk = ui.activeTab === 'kiosk' && (ui.kioskPin.length > 0 || ui.kioskVerifying || Boolean(ui.kioskEmpId));
          const busyOnActiveForm = (ui.activeTab === 'clock' && ui.clockFormOpen) || (ui.activeTab === 'crew' && Boolean(ui.crewMode));
          if (activeId === 'tkLogSearch') {
            renderFieldLogListOnly();
          } else if (!typingInInput && !busyOnKiosk && !busyOnActiveForm) {
            renderBody();
          }
        }
      });
      // Re-enter locked kiosk mode immediately after reload if persisted
      E().init?.().then(() => {
        if (E().state.kioskLocked && !ui.isOpen) {
          ui.activeTab = 'kiosk';
          openTimekeepingView('kiosk');
        }
      }).catch(() => {});
    }
    if (window._actPendingTimecardsTab) {
      const pendingTab = window._actPendingTimecardsTab;
      window._actPendingTimecardsTab = null;
      if (canAccessTimecards()) {
        openTimekeepingView(pendingTab);
      }
    }
  }

  boot();
})();
