// =========================================================================
// ACT MASTER - UNIFIED UI SHELL (ui-shell.js)
// Consolidates:
//   1. Theme Toggle (Dark / Outdoor Light Mode)             [window.ACTTheme]
//   2. Compact Top Bar, Account Popover & iPadOS Safe-Area  [window.ACTTopBar]
//   3. 2-Step Confirmation Guard (Jobs & Cost Codes)        [window.ACTDoubleConfirm]
//   4. Native Back Button & History Controller              [window.ACTBackNav]
//   5. Global Non-Login Autofill Blocker                    [window.ACTNoAutofill]
//   6. Per-User Menu Order & Startup Page                   [window.ACTNavPrefs]
//   7. Persistent Missing Receipts & 24h Post-Export Alerts [window.ACTMissingReceiptAlert]
//   8. Unified Wireframe Drawer Icons
// =========================================================================
(function initACTUiShell() {
  'use strict';

  // =========================================================================
  // 0. SHARED SHELL HELPERS & STANDALONE iOS/iPadOS DETECTION
  // =========================================================================
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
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

  function getSafeAdminPageKey() {
    return typeof currentAdminPage !== 'undefined' && currentAdminPage ? currentAdminPage : 'reconcile';
  }

  function getActiveEmployeeId() {
    return typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId
      ? String(activeCrewEmployeeId)
      : '';
  }

  function getActiveUserKey() {
    const role = getEffectiveRole();
    const empId = getActiveEmployeeId();
    return `${role}::${empId}`;
  }

  function isUserSignedIn() {
    const loginView = document.getElementById('loginScreen') || document.getElementById('viewLogin');
    const loginVisible = Boolean(loginView && !loginView.classList.contains('hidden'));
    return !loginVisible && Boolean(getActiveEmployeeId());
  }

  function formatMonthLabelSafe(ym) {
    if (typeof formatStatementMonthLabel === 'function') {
      return formatStatementMonthLabel(ym);
    }
    const clean = String(ym || '').trim();
    const m = clean.match(/^(\d{4})-(0[1-9]|1[0-2])$/);
    if (!m) return clean || 'Prior Month';
    const names = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];
    return `${names[parseInt(m[2], 10) - 1] || m[2]} ${m[1]}`;
  }

  function applyStandalonePlatformClasses() {
    const isStandalone = Boolean(
      window.navigator.standalone === true ||
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
    );
    const ua = navigator.userAgent || '';
    const isIpad = /iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isIphone = /iPhone|iPod/i.test(ua);
    const isAppleStandalone = isStandalone && (isIpad || isIphone);

    document.documentElement.classList.toggle('act-ios-standalone', isAppleStandalone);
    document.documentElement.classList.toggle('act-ipad-standalone', isStandalone && isIpad);
  }

  function guardBlueprintFullscreenExitButtons() {
    if (!document.documentElement.classList.contains('act-ios-standalone')) return;
    if (!document.body || !document.body.classList.contains('bp-focus-fullscreen')) return;

    const safeMinTop = document.documentElement.classList.contains('act-ipad-standalone') ? 44 : 36;
    const candidates = document.querySelectorAll(
      'body > button, #viewBlueprints button, #bpCanvasViewport button'
    );
    candidates.forEach((btn) => {
      const style = window.getComputedStyle(btn);
      if (style.position !== 'fixed' || style.display === 'none' || style.visibility === 'hidden') return;
      const rect = btn.getBoundingClientRect();
      if (rect.height > 0 && rect.top < safeMinTop) {
        btn.style.setProperty('top', 'calc(var(--act-safe-top) + 10px)', 'important');
      }
    });
  }

  let bodyFullscreenObserver = null;
  function installFullscreenSafeAreaObserver() {
    if (bodyFullscreenObserver || !document.body) return;
    let wasFullscreen = document.body.classList.contains('bp-focus-fullscreen');

    bodyFullscreenObserver = new MutationObserver(() => {
      const isNowFullscreen = document.body.classList.contains('bp-focus-fullscreen');
      if (isNowFullscreen === wasFullscreen) return;
      wasFullscreen = isNowFullscreen;

      if (isNowFullscreen) {
        requestAnimationFrame(() => {
          guardBlueprintFullscreenExitButtons();
          setTimeout(guardBlueprintFullscreenExitButtons, 120);
        });
      } else {
        setTimeout(() => window.dispatchEvent(new Event('resize')), 40);
      }
    });

    bodyFullscreenObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['class']
    });
  }

  // Apply standalone platform classes immediately before first paint
  applyStandalonePlatformClasses();

  // =========================================================================
  // 1. THEME TOGGLE (DARK / OUTDOOR LIGHT MODE) & WIREFRAME DRAWER ICONS
  // =========================================================================
  const THEME_KEY = 'act_theme_mode';

  const DRAWER_WIREFRAME_ICONS = {
    menuFeatCalendar: `<svg class="w-4 h-4 text-cyan-400 shrink-0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg>`,
    menuFeatCalc: `<svg class="w-4 h-4 text-amber-400 shrink-0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><rect x="5" y="3" width="14" height="18" rx="2" stroke-linecap="round" stroke-linejoin="round"/><path stroke-linecap="round" stroke-linejoin="round" d="M9 7h6M9 11h.01M12 11h.01M15 11h.01M9 14h.01M12 14h.01M15 14v3M9 17h.01M12 17h.01"/></svg>`,
    menuFeatDocuments: `<svg class="w-4 h-4 text-violet-400 shrink-0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 7v8a2 2 0 002 2h6M8 7V5a2 2 0 012-2h4.586a1 1 0 01.707.293l4.414 4.414a1 1 0 01.293.707V15a2 2 0 01-2 2h-2M8 7H6a2 2 0 00-2 2v10a2 2 0 002 2h8a2 2 0 002-2v-2"/></svg>`
  };

  function upgradeDrawerIcons() {
    Object.entries(DRAWER_WIREFRAME_ICONS).forEach(([btnId, svgHtml]) => {
      const btn = document.getElementById(btnId);
      if (!btn || btn.dataset.actIconUpgraded === '1') return;

      const leftWrap = btn.querySelector('span') || btn;
      const tpl = document.createElement('template');
      tpl.innerHTML = svgHtml.trim();
      const svgEl = tpl.content.firstElementChild;
      if (!svgEl) return;

      const existingSvg = leftWrap.querySelector('svg');
      if (existingSvg) {
        existingSvg.replaceWith(svgEl);
      } else {
        const firstChild = leftWrap.firstElementChild;
        if (firstChild && !/[a-z0-9]/i.test((firstChild.textContent || '').trim())) {
          firstChild.replaceWith(svgEl);
        } else {
          for (const node of Array.from(leftWrap.childNodes)) {
            if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
              node.textContent = node.textContent.replace(/^[^\w]+/, '').trimStart();
              break;
            }
          }
          leftWrap.insertBefore(svgEl, leftWrap.firstChild);
        }
      }

      btn.dataset.actIconUpgraded = '1';
    });
  }

  function getSavedTheme() {
    try {
      return window.localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  }

  function updateMetaThemeColor(mode) {
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta.setAttribute('content', mode === 'light' ? '#ffffff' : '#0f172a');
  }

  function syncThemeToggleButtons(mode) {
    const darkBtn = document.getElementById('actThemeBtnDark');
    const lightBtn = document.getElementById('actThemeBtnLight');
    if (!darkBtn || !lightBtn) return;

    const isLight = mode === 'light';

    darkBtn.className = !isLight
      ? 'flex-1 h-9 rounded-lg text-xs font-extrabold flex items-center justify-center gap-1.5 bg-sky-500 text-slate-950 shadow-sm transition'
      : 'flex-1 h-9 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 text-slate-400 hover:text-white transition';

    lightBtn.className = isLight
      ? 'flex-1 h-9 rounded-lg text-xs font-extrabold flex items-center justify-center gap-1.5 bg-sky-600 text-white shadow-sm transition'
      : 'flex-1 h-9 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 text-slate-400 hover:text-white transition';
  }

  function applyTheme(mode, persist = true) {
    const clean = mode === 'light' ? 'light' : 'dark';
    document.documentElement.classList.toggle('act-light', clean === 'light');
    updateMetaThemeColor(clean);

    if (persist) {
      try {
        window.localStorage.setItem(THEME_KEY, clean);
      } catch {}
    }

    syncThemeToggleButtons(clean);
  }

  function ensureSidebarThemeToggle() {
    if (document.getElementById('actThemeToggleRow')) {
      syncThemeToggleButtons(getSavedTheme());
      return;
    }

    const anchorBtn =
      document.getElementById('menuFeatBlueprints') ||
      document.getElementById('menuFeatCalendar') ||
      document.getElementById('menuFeatDocuments') ||
      document.getElementById('menuFeatReceipts');

    const navContainer = anchorBtn?.parentElement;
    if (!navContainer) return;

    const wrap = document.createElement('div');
    wrap.id = 'actThemeToggleRow';
    wrap.className = 'pb-2.5 mb-2 border-b border-slate-800';
    wrap.innerHTML = `
      <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400 px-3 mb-1.5">
        Display Mode
      </div>
      <div class="grid grid-cols-2 gap-1 p-1 rounded-xl bg-slate-950 border border-slate-800">
        <button id="actThemeBtnDark" type="button">
          <svg class="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"/></svg>
          <span>Dark</span>
        </button>
        <button id="actThemeBtnLight" type="button">
          <svg class="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"/></svg>
          <span>Light</span>
        </button>
      </div>
    `;

    navContainer.insertBefore(wrap, navContainer.firstChild);

    document.getElementById('actThemeBtnDark').addEventListener('click', () => applyTheme('dark', true));
    document.getElementById('actThemeBtnLight').addEventListener('click', () => applyTheme('light', true));

    syncThemeToggleButtons(getSavedTheme());
  }

  // Apply saved theme immediately to prevent dark/light flash on initial load
  applyTheme(getSavedTheme(), false);

  // =========================================================================
  // 2. COMPACT TOP BAR & ACCOUNT POPOVER
  // =========================================================================
  const ROLE_META = {
    admin:      { label: 'Administrator',   short: 'Admin',      dot: 'bg-emerald-400', badge: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' },
    pm:         { label: 'Project Manager', short: 'PM',         dot: 'bg-indigo-400',  badge: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40' },
    supervisor: { label: 'Supervisor',      short: 'Supervisor', dot: 'bg-amber-400',   badge: 'bg-amber-500/20 text-amber-300 border-amber-500/40' },
    crew:       { label: 'Crew Member',     short: 'Crew',       dot: 'bg-slate-400',   badge: 'bg-slate-700/60 text-slate-300 border-slate-600' }
  };

  const tb = {
    header: null,
    menuBtn: null,
    titleEl: null,
    userTextEl: null,
    userPillEl: null,
    switchBtn: null,
    popoverOpen: false,
    mounted: false,
    observer: null
  };

  function getInitials(name) {
    const clean = String(name || '')
      .replace(/^(Admin|PM|Supervisor|Crew)\s*:\s*/i, '')
      .trim();
    if (!clean) return 'AC';
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function getActiveUserInfo() {
    const role = getEffectiveRole();
    const meta = ROLE_META[role] || ROLE_META.crew;

    let emp = null;
    try {
      const empId = getActiveEmployeeId();
      if (empId && typeof state !== 'undefined' && Array.isArray(state.employees)) {
        emp = state.employees.find((e) => e.id === empId) || null;
      }
    } catch {}

    const rawHeaderText = (tb.userTextEl?.textContent || '').trim();
    const displayName = emp?.full_name
      ? String(emp.full_name).trim()
      : rawHeaderText.replace(/^(Admin|PM|Supervisor|Crew)\s*:\s*/i, '').trim() ||
        (role === 'admin' ? 'Administrator' : 'User');

    let cardLast4 = '';
    try {
      if (emp && typeof state !== 'undefined' && Array.isArray(state.cards)) {
        const card = state.cards.find((c) => (c.assigned_employee_id || c.employee_id) === emp.id);
        if (card) cardLast4 = String(card.last_four || card.last4 || '').trim();
      }
    } catch {}

    const desktopLabel = role === 'crew' ? displayName : `${meta.short}: ${displayName}`;
    return {
      role,
      meta,
      displayName,
      desktopLabel,
      initials: getInitials(displayName),
      cardLast4
    };
  }

  function injectTopBarStyles() {
    if (document.getElementById('actTopBarStyles')) return;
    const style = document.createElement('style');
    style.id = 'actTopBarStyles';
    style.textContent = `
      :root {
        --act-safe-top: env(safe-area-inset-top, 0px);
        --act-safe-right: env(safe-area-inset-right, 0px);
        --act-safe-bottom: env(safe-area-inset-bottom, 0px);
        --act-safe-left: env(safe-area-inset-left, 0px);
      }

      html {
        background-color: #0f172a;
      }
      html.act-light {
        background-color: #ffffff;
      }

      /* iPadOS standalone PWA: guarantee clearance below Liquid Glass & window controls */
      html.act-ipad-standalone {
        --act-safe-top: max(env(safe-area-inset-top, 0px), 38px);
      }

      .act-masked-input {
        -webkit-text-security: disc !important;
        text-security: disc !important;
      }

      body > header.act-tb-enhanced {
        min-height: calc(52px + var(--act-safe-top)) !important;
        padding-top: calc(var(--act-safe-top) + 6px) !important;
        padding-bottom: 6px !important;
        padding-left: calc(var(--act-safe-left) + 10px) !important;
        padding-right: calc(var(--act-safe-right) + 10px) !important;
      }

      /* Standalone iOS/iPadOS clearance for drawers, zoom bars, modals & Blueprints fullscreen */
      html.act-ios-standalone #sideMenuDrawer {
        padding-top: var(--act-safe-top) !important;
      }

      html.act-ios-standalone #fullscreenZoomModal > div:first-child {
        padding-top: calc(var(--act-safe-top) + 10px) !important;
      }

      html.act-ios-standalone #appModal,
      html.act-ios-standalone #bpDropboxModal,
      html.act-ios-standalone #bpCalloutModal,
      html.act-ios-standalone #actMissingReceiptModal,
      html.act-ios-standalone #actCloseoutEmployeeAlertModal,
      html.act-ios-standalone #actCloseoutAdminAlertModal,
      html.act-ios-standalone #actDocsViewerModal,
      html.act-ios-standalone #actPushAdminModal,
      html.act-ios-standalone #actCalSettingsModal,
      html.act-ios-standalone #actCalEventModal,
      html.act-ios-standalone #actCalDayModal {
        padding-top: calc(var(--act-safe-top) + 10px) !important;
      }

      html.act-ios-standalone body.bp-focus-fullscreen {
        background-color: #0f172a !important;
      }

      html.act-ios-standalone body.bp-focus-fullscreen #viewBlueprints {
        top: var(--act-safe-top) !important;
        height: calc(100vh - var(--act-safe-top)) !important;
        height: calc(100dvh - var(--act-safe-top)) !important;
        max-height: calc(100vh - var(--act-safe-top)) !important;
        max-height: calc(100dvh - var(--act-safe-top)) !important;
      }

      .act-tb-legacy-hidden {
        display: none !important;
      }

      .act-tb-left-group {
        flex: 1 1 0% !important;
        min-width: 0 !important;
        display: flex !important;
        align-items: center !important;
        gap: 10px !important;
      }

      .act-tb-right-group {
        flex: 0 0 auto !important;
        display: flex !important;
        align-items: center !important;
        gap: 8px !important;
        margin-left: 8px !important;
      }

      .act-tb-menu-btn {
        width: 36px !important;
        height: 36px !important;
        min-width: 36px !important;
        padding: 0 !important;
        border-radius: 8px !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        flex-shrink: 0 !important;
      }
      .act-tb-menu-btn .act-tb-menu-label {
        display: none !important;
      }

      #topBarPageTitle.act-tb-title {
        flex: 1 1 auto !important;
        min-width: 0 !important;
        max-width: none !important;
        font-size: 15px !important;
        font-weight: 800 !important;
        line-height: 1.2 !important;
        letter-spacing: -0.01em !important;
        white-space: nowrap !important;
        overflow: hidden !important;
        text-overflow: ellipsis !important;
      }

      #actTbUserBtn {
        height: 36px;
        padding: 0 10px;
        border-radius: 8px;
        background-color: rgba(30, 41, 59, 0.9);
        border: 1px solid rgba(71, 85, 105, 0.75);
        color: #f1f5f9;
        display: inline-flex;
        align-items: center;
        gap: 7px;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        flex-shrink: 0;
        transition: background-color 120ms ease, border-color 120ms ease;
      }
      #actTbUserBtn:hover {
        background-color: #334155;
        border-color: #64748b;
      }
      #actTbUserBtn[aria-expanded="true"] {
        border-color: #38bdf8;
      }

      #actTbUserPopover {
        position: fixed;
        right: 10px;
        width: 248px;
        max-width: calc(100vw - 20px);
        z-index: 88;
        border-radius: 10px;
        background-color: #0f172a;
        border: 1px solid #334155;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.6);
        color: #f1f5f9;
        overflow: hidden;
      }

      html.act-light #actTbUserBtn {
        background-color: #f1f5f9 !important;
        border-color: #94a3b8 !important;
        color: #020617 !important;
      }
      html.act-light #actTbUserBtn:hover {
        background-color: #e2e8f0 !important;
      }
      html.act-light #actTbUserPopover {
        background-color: #ffffff !important;
        border-color: #94a3b8 !important;
        color: #020617 !important;
        box-shadow: 0 12px 30px rgba(15, 23, 42, 0.18) !important;
      }

      /* Features Reorder Edit Mode */
      .act-feat-editing button[id^="menuFeat"] {
        touch-action: none !important;
        user-select: none !important;
        -webkit-user-select: none !important;
        cursor: grab !important;
        border: 1px dashed rgba(100, 116, 139, 0.6) !important;
      }
      .act-feat-editing button[id^="menuFeat"].act-feat-dragging {
        cursor: grabbing !important;
        background-color: rgba(14, 165, 233, 0.2) !important;
        border: 1.5px solid #38bdf8 !important;
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45) !important;
        transform: scale(1.02);
        position: relative;
        z-index: 10;
      }
      html.act-light .act-feat-editing button[id^="menuFeat"].act-feat-dragging {
        background-color: #e0f2fe !important;
        border-color: #0284c7 !important;
      }
      .act-feat-edit-controls {
        display: none;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
        pointer-events: none;
      }
      .act-feat-editing .act-feat-edit-controls {
        display: inline-flex !important;
      }
      .act-feat-landing-pill {
        font-size: 9px;
        font-weight: 800;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        padding: 2px 6px;
        border-radius: 4px;
        background-color: rgba(16, 185, 129, 0.2);
        color: #34d399;
        border: 1px solid rgba(16, 185, 129, 0.45);
      }
      html.act-light .act-feat-landing-pill {
        background-color: #d1fae5 !important;
        color: #047857 !important;
        border-color: #10b981 !important;
      }
      .act-feat-grip {
        color: #94a3b8;
        font-size: 14px;
        line-height: 1;
        letter-spacing: -1px;
        padding-left: 2px;
      }

      @media (orientation: landscape) and (max-height: 540px) {
        body > header.act-tb-enhanced {
          min-height: calc(44px + var(--act-safe-top)) !important;
          padding-top: calc(var(--act-safe-top) + 4px) !important;
          padding-bottom: 4px !important;
        }
        .act-tb-menu-btn,
        #actTbUserBtn {
          height: 32px !important;
        }
        .act-tb-menu-btn {
          width: 32px !important;
          min-width: 32px !important;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function discoverHeaderElements() {
    const header = document.querySelector('body > header');
    if (!header) return false;

    const titleEl = document.getElementById('topBarPageTitle');
    const buttons = Array.from(header.querySelectorAll('button'));

    const menuBtn =
      header.querySelector('button[onclick*="openSideMenu"]') ||
      buttons.find((b) => /\bmenu\b/i.test(b.textContent || '')) ||
      buttons[0] ||
      null;

    const switchBtn =
      buttons.find(
        (b) =>
          b !== menuBtn &&
          b.id !== 'actTbUserBtn' &&
          (/switch\s*user|log\s*out/i.test(b.textContent || '') ||
            /logout|switchuser/i.test(b.getAttribute('onclick') || ''))
      ) || null;

    let userTextEl =
      document.getElementById('topBarUserName') ||
      document.getElementById('activeUserBadgeText') ||
      document.getElementById('topBarUserLabel') ||
      null;

    if (!userTextEl) {
      userTextEl =
        Array.from(header.querySelectorAll('span, div')).find((el) => {
          if (el.children.length > 0) return false;
          if (el === titleEl || menuBtn?.contains(el) || switchBtn?.contains(el)) return false;
          const txt = (el.textContent || '').trim();
          return /^(Admin|PM|Supervisor)\s*:/i.test(txt);
        }) || null;
    }

    let userPillEl = null;
    if (userTextEl) {
      let cur = userTextEl;
      while (cur.parentElement && cur.parentElement !== header) {
        const parent = cur.parentElement;
        if (
          (switchBtn && parent.contains(switchBtn)) ||
          (menuBtn && parent.contains(menuBtn)) ||
          (titleEl && parent.contains(titleEl))
        ) {
          break;
        }
        cur = parent;
      }
      userPillEl = cur;
    }

    tb.header = header;
    tb.titleEl = titleEl;
    tb.menuBtn = menuBtn;
    tb.switchBtn = switchBtn;
    tb.userTextEl = userTextEl;
    tb.userPillEl = userPillEl;
    return true;
  }

  function stripMenuButtonText(menuBtn) {
    if (!menuBtn || menuBtn.dataset.actTbCleaned === '1') return;
    menuBtn.dataset.actTbCleaned = '1';
    menuBtn.classList.add('act-tb-menu-btn');
    menuBtn.setAttribute('aria-label', 'Open Menu');
    menuBtn.setAttribute('title', 'Menu');

    Array.from(menuBtn.childNodes).forEach((node) => {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
        const span = document.createElement('span');
        span.className = 'act-tb-menu-label';
        span.textContent = node.textContent;
        node.replaceWith(span);
      } else if (node.nodeType === Node.ELEMENT_NODE && node.tagName.toLowerCase() !== 'svg') {
        if (/\bmenu\b/i.test(node.textContent || '') && !node.querySelector('svg')) {
          node.classList.add('act-tb-menu-label');
        }
      }
    });
  }

  function ensureTopBarPopover() {
    let pop = document.getElementById('actTbUserPopover');
    if (pop) return pop;

    pop = document.createElement('div');
    pop.id = 'actTbUserPopover';
    pop.className = 'hidden';
    document.body.appendChild(pop);
    return pop;
  }

  function renderTopBarPopoverContent() {
    const pop = ensureTopBarPopover();
    const info = getActiveUserInfo();
    const online = isAppOnline();

    pop.innerHTML = `
      <div class="p-3 border-b border-slate-800 space-y-1.5">
        <div class="flex items-center justify-between gap-2">
          <span class="flex items-center gap-2 min-w-0">
            <span class="w-2 h-2 rounded-full ${online ? 'bg-emerald-400' : 'bg-amber-400'} shrink-0"></span>
            <span class="text-sm font-extrabold text-white truncate">${esc(info.displayName)}</span>
          </span>
          <span class="px-1.5 py-0.5 rounded border text-[10px] font-bold shrink-0 ${info.meta.badge}">
            ${esc(info.meta.short)}
          </span>
        </div>
        ${
          info.cardLast4
            ? `<div class="flex items-center justify-end text-[11px]">
                <span class="font-mono text-emerald-400 font-bold">•••• ${esc(info.cardLast4)}</span>
              </div>`
            : ''
        }
      </div>

      <div class="p-2 space-y-1">
        ${
          tb.switchBtn
            ? `<button id="actTbPopoverSwitchBtn" type="button"
                class="w-full h-9 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-100 flex items-center justify-between transition">
                <span>Switch User</span>
                <span class="text-slate-400">⇄</span>
              </button>`
            : ''
        }
      </div>
    `;

    const swBtn = document.getElementById('actTbPopoverSwitchBtn');
    if (swBtn && tb.switchBtn) {
      swBtn.onclick = () => {
        closeTopBarPopover();
        tb.switchBtn.click();
      };
    }
  }

  function positionTopBarPopover() {
    const pop = document.getElementById('actTbUserPopover');
    const btn = document.getElementById('actTbUserBtn');
    if (!pop) return;

    const topPx = tb.header ? Math.round(tb.header.getBoundingClientRect().bottom + 6) : 58;
    pop.style.top = `${topPx}px`;

    const btnRect = btn ? btn.getBoundingClientRect() : null;
    if (btnRect && btnRect.width > 0) {
      const rightFromEdge = Math.max(10, Math.round(window.innerWidth - btnRect.right));
      const popWidth = Math.min(248, window.innerWidth - 20);
      const maxRight = Math.max(10, window.innerWidth - popWidth - 10);
      pop.style.right = `${Math.min(rightFromEdge, maxRight)}px`;
    } else {
      pop.style.right = '10px';
    }
  }

  function openTopBarPopover() {
    const pop = ensureTopBarPopover();
    renderTopBarPopoverContent();
    positionTopBarPopover();
    pop.classList.remove('hidden');
    tb.popoverOpen = true;
    document.getElementById('actTbUserBtn')?.setAttribute('aria-expanded', 'true');
  }

  function closeTopBarPopover() {
    const pop = document.getElementById('actTbUserPopover');
    if (pop) pop.classList.add('hidden');
    tb.popoverOpen = false;
    document.getElementById('actTbUserBtn')?.setAttribute('aria-expanded', 'false');
  }

  function renderTopBarUserChip() {
    const btn = document.getElementById('actTbUserBtn');
    if (!btn) return;

    const switchHiddenByApp = Boolean(tb.switchBtn && tb.switchBtn.classList.contains('hidden'));
    const pillHiddenByApp = Boolean(tb.userPillEl && tb.userPillEl.classList.contains('hidden'));
    const loginView = document.getElementById('loginScreen') || document.getElementById('viewLogin');
    const isLoggedOut = Boolean(loginView && !loginView.classList.contains('hidden'));

    if (isLoggedOut || (switchHiddenByApp && pillHiddenByApp)) {
      btn.classList.add('hidden');
      closeTopBarPopover();
      return;
    }

    btn.classList.remove('hidden');
    const info = getActiveUserInfo();
    btn.title = `${info.displayName} (${info.meta.label})`;
    btn.innerHTML = `
      <span class="w-2 h-2 rounded-full ${info.meta.dot} shrink-0"></span>
      <span class="sm:hidden font-extrabold tracking-wide">${esc(info.initials)}</span>
      <span class="hidden sm:inline max-w-[170px] truncate">${esc(info.desktopLabel)}</span>
      <span class="text-[9px] opacity-65">▾</span>
    `;

    if (tb.popoverOpen) {
      renderTopBarPopoverContent();
    }
  }

  function applyTopBarUpgrade() {
    if (!discoverHeaderElements()) return;
    applyStandalonePlatformClasses();
    injectTopBarStyles();

    tb.header.classList.add('act-tb-enhanced');

    if (tb.menuBtn) {
      stripMenuButtonText(tb.menuBtn);
    }

    if (tb.titleEl) {
      tb.titleEl.classList.add('act-tb-title');
      if (
        tb.titleEl.parentElement &&
        tb.titleEl.parentElement !== tb.header &&
        (!tb.switchBtn || !tb.titleEl.parentElement.contains(tb.switchBtn))
      ) {
        tb.titleEl.parentElement.classList.add('act-tb-left-group');
      }
    }

    const rightAnchor = tb.switchBtn || tb.userPillEl;
    if (rightAnchor) {
      const rightParent = rightAnchor.parentElement;
      if (
        rightParent &&
        rightParent !== tb.header &&
        (!tb.menuBtn || !rightParent.contains(tb.menuBtn))
      ) {
        rightParent.classList.add('act-tb-right-group');
      }

      if (tb.userPillEl) tb.userPillEl.classList.add('act-tb-legacy-hidden');
      if (tb.switchBtn) tb.switchBtn.classList.add('act-tb-legacy-hidden');

      if (!document.getElementById('actTbUserBtn')) {
        const chip = document.createElement('button');
        chip.id = 'actTbUserBtn';
        chip.type = 'button';
        chip.setAttribute('aria-haspopup', 'true');
        chip.setAttribute('aria-expanded', 'false');
        chip.addEventListener('click', (e) => {
          e.stopPropagation();
          if (tb.popoverOpen) closeTopBarPopover();
          else openTopBarPopover();
        });
        rightParent.insertBefore(chip, rightAnchor);
      }
    }

    renderTopBarUserChip();

    if (!tb.mounted) {
      tb.mounted = true;

      document.addEventListener('click', (e) => {
        if (!tb.popoverOpen) return;
        const pop = document.getElementById('actTbUserPopover');
        const btn = document.getElementById('actTbUserBtn');
        if (pop?.contains(e.target) || btn?.contains(e.target)) return;
        closeTopBarPopover();
      });

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && tb.popoverOpen) closeTopBarPopover();
      });

      window.addEventListener('online', renderTopBarUserChip);
      window.addEventListener('offline', renderTopBarUserChip);
      window.addEventListener('resize', () => {
        if (tb.popoverOpen) positionTopBarPopover();
      });

      if (tb.userTextEl) {
        tb.observer = new MutationObserver(() => renderTopBarUserChip());
        tb.observer.observe(tb.userTextEl, { childList: true, characterData: true, subtree: true });
      }

      setTimeout(() => window.dispatchEvent(new Event('resize')), 40);
    }
  }

  // =========================================================================
  // 3. DOUBLE CONFIRMATION GUARD (JOBS & COST CODES)
  // =========================================================================
  const guardState = {
    bypassTarget: null,
    activeResolve: null,
    step: 1,
    step2Timer: null,
    currentConfig: null
  };

  function isOnJobsAndCostCodesScreen(el) {
    const adminView = document.getElementById('viewAdmin');
    if (!adminView || adminView.classList.contains('hidden')) return false;
    const jobsPage = document.getElementById('adminPage_jobs');
    return Boolean(jobsPage && !jobsPage.classList.contains('hidden') && jobsPage.contains(el));
  }

  function inferEntityType(el, onclickRaw) {
    const oc = onclickRaw.toLowerCase();
    if (oc.includes('costcode') || oc.includes('cost_code') || /deletecc|removecc|togglecc/.test(oc)) {
      return 'Cost Code';
    }
    if (oc.includes('job')) {
      return 'Job';
    }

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
    if (
      btn.hasAttribute('data-no-delete-guard') ||
      btn.closest('#reconcileSearchBar') ||
      btn.closest('#adminPage_reconcile') ||
      btn.closest('#actDoubleConfirmModal') ||
      btn.closest('#appModal') ||
      btn.closest('#actMissingReceiptModal') ||
      btn.closest('#actCloseoutEmployeeAlertModal') ||
      btn.closest('#actCloseoutAdminAlertModal')
    ) {
      return null;
    }

    const onclickRaw = btn.getAttribute('onclick') || '';
    const oc = onclickRaw.toLowerCase();
    const id = (btn.id || '').toLowerCase();
    const text = (btn.textContent || '').replace(/\s+/g, ' ').trim();
    const lowerText = text.toLowerCase();
    const hint = `${text} ${btn.getAttribute('title') || ''} ${btn.getAttribute('aria-label') || ''}`
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();

    if (/^(active|inactive|all|project|office \/ shop)\s*\(\d+\)$/i.test(text)) return null;
    if (/\b(filter|search|csv|import|export|setup|cloud|add|new|close|cancel)\b/.test(id)) return null;
    if (/\b(filter|setjobfilter|search|csv|import|export|setup|addjob|createjob|addcostcode|openjobeditor|opencostcodeeditor|common)\b/.test(oc)) return null;
    if (/^\+?\s*(add|new|sage|cost codes csv|employees csv|cloud)/i.test(lowerText)) return null;

    if (/\b(re-?activate|make active|set active|restore|enable)\b/.test(hint) && !hint.includes('inactive')) {
      return null;
    }
    if (lowerText === 'active') return null;
    if (/set(job|costcode|cc)active\([^)]*,\s*true\s*\)/.test(oc)) {
      return null;
    }

    const explicitJobOrCcHandler =
      /(delete|remove|deactivate|archive|inactive|toggle|set).*(job|costcode|cost_code)/.test(oc) ||
      /(job|costcode|cost_code).*(delete|remove|deactivate|archive|inactive)/.test(oc);

    if (!explicitJobOrCcHandler && !isOnJobsAndCostCodesScreen(btn)) {
      return null;
    }

    const entityType = inferEntityType(btn, onclickRaw);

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

    const isDeactivateByHandler =
      /(deactivate|archive|makeinactive|setinactive)(job|costcode|cost_code|cc)\b/.test(oc) ||
      /set(job|costcode|cc)active\([^)]*,\s*false\s*\)/.test(oc) ||
      /toggle(admin)?(job|costcode|cc)(active|status)\b/.test(oc);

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

  function ensureDoubleConfirmModal() {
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
      if (e.target === modal) finishDoubleConfirmModal(false);
    });
    document.getElementById('actDoubleConfirmCancelX').onclick = () => finishDoubleConfirmModal(false);
    document.getElementById('actDoubleConfirmCancelBtn').onclick = () => finishDoubleConfirmModal(false);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
        finishDoubleConfirmModal(false);
      }
    });

    return modal;
  }

  function finishDoubleConfirmModal(confirmed) {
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

  function renderDoubleConfirmStep() {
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
        renderDoubleConfirmStep();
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

      nextBtn.disabled = true;
      guardState.step2Timer = setTimeout(() => {
        guardState.step2Timer = null;
        if (guardState.step === 2) nextBtn.disabled = false;
      }, 350);

      nextBtn.onclick = () => finishDoubleConfirmModal(true);
    }
  }

  function promptDoubleConfirm(config) {
    ensureDoubleConfirmModal();
    if (guardState.activeResolve) finishDoubleConfirmModal(false);

    guardState.currentConfig = config;
    guardState.step = 1;
    renderDoubleConfirmStep();
    document.getElementById('actDoubleConfirmModal').classList.remove('hidden');

    return new Promise((resolve) => {
      guardState.activeResolve = resolve;
    });
  }

  function dispatchApprovedClick(btn) {
    const origConfirm = window.confirm;
    guardState.bypassTarget = btn;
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

  // =========================================================================
  // 4. NATIVE BACK BUTTON & HISTORY CONTROLLER
  // =========================================================================
  const KNOWN_MODALS = [
    'actDocsViewerModal',
    'actDoubleConfirmModal',
    'actCalcSettingsModal',
    'fullscreenZoomModal',
    'bpCalLengthModal',
    'bpScaleModal',
    'bpCalloutModal',
    'bpDropboxModal',
    'actPushAdminModal',
    'actDocsUploadModal',
    'actCalManageModal',
    'actCalEventModal',
    'appModal'
  ];

  const PRIMARY_VIEW_IDS = [
    'viewBlueprints',
    'viewCompanyCalendar',
    'viewCompanyDocuments',
    'viewConstructionCalc',
    'viewTimekeeping',
    'viewAdmin',
    'viewOtherModule',
    'viewPmPortal',
    'viewCrew'
  ];

  const MANDATORY_ALERT_IDS = new Set([
    'actMissingReceiptModal',
    'actCloseoutEmployeeAlertModal',
    'actCloseoutAdminAlertModal'
  ]);

  const nav = {
    depth: 0,
    isHandlingPop: false,
    suppressNextPop: false,
    lastUserGestureAt: 0,
    activeUserKey: '',
    viewStack: [],
    homeSnapshot: null,
    lastSignature: '',
    observerTimer: null
  };

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.classList.contains('hidden')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findSideMenuElement() {
    const anchor =
      document.getElementById('menuFeatBlueprints') ||
      document.getElementById('menuFeatCalendar') ||
      document.getElementById('menuFeatDocuments');
    if (!anchor) return null;
    return anchor.closest('aside, [id*="Menu"], [id*="Drawer"], [id*="Sidebar"], .fixed') || anchor.parentElement;
  }

  function isSideMenuOpen() {
    const el = findSideMenuElement();
    if (!el || el.classList.contains('hidden')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 40 && rect.right > 20 && rect.left < window.innerWidth - 20;
  }

  function findTopOpenModal() {
    for (const id of KNOWN_MODALS) {
      const el = document.getElementById(id);
      if (isVisible(el)) return el;
    }

    const sideMenuEl = findSideMenuElement();
    const candidates = Array.from(document.querySelectorAll('body > div, body > section')).filter((el) => {
      if (PRIMARY_VIEW_IDS.includes(el.id)) return false;
      if (el.id === 'actTbUserPopover' || MANDATORY_ALERT_IDS.has(el.id)) return false;
      if (el === sideMenuEl || (sideMenuEl && el.contains(sideMenuEl))) return false;
      if (/toast|snackbar|backdrop|overlay/i.test(el.id) && !/modal/i.test(el.id)) return false;
      if (!isVisible(el)) return false;

      const style = window.getComputedStyle(el);
      if (style.position !== 'fixed') return false;
      const z = parseInt(style.zIndex, 10) || 0;
      const rect = el.getBoundingClientRect();
      const coversViewport = rect.width >= window.innerWidth * 0.85 && rect.height >= window.innerHeight * 0.7;
      return coversViewport && z >= 40;
    });

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => (parseInt(getComputedStyle(b).zIndex, 10) || 0) - (parseInt(getComputedStyle(a).zIndex, 10) || 0));
    return candidates[0];
  }

  function closeModalElement(modalEl) {
    if (!modalEl) return false;
    if (modalEl.id === 'actDoubleConfirmModal') {
      finishDoubleConfirmModal(false);
      return true;
    }
    if (modalEl.id === 'fullscreenZoomModal' && typeof window.closeFullscreenZoom === 'function') {
      window.closeFullscreenZoom();
      return true;
    }
    if (modalEl.id === 'appModal' && typeof window.closeModal === 'function') {
      window.closeModal();
      return true;
    }
    if (modalEl.id === 'actDocsViewerModal') {
      document.getElementById('actDocsViewerCloseBtn')?.click();
      return true;
    }
    const closeBtn = modalEl.querySelector(
      'button[id*="Close"], button[id*="Cancel"], button[aria-label*="Close"], button[title*="Close"]'
    );
    if (closeBtn) {
      closeBtn.click();
      return true;
    }
    modalEl.classList.add('hidden');
    return true;
  }

  function isBlueprintFullscreen() {
    return document.body.classList.contains('bp-focus-fullscreen');
  }

  function isBlueprintMeasureOpen() {
    const view = document.getElementById('viewBlueprints');
    return Boolean(view && isVisible(view) && view.classList.contains('bp-measure-active'));
  }

  function isMeasureTotalsDropdownOpen() {
    return Boolean(document.querySelector('#bpMeasureTotalsWrap .bp-totals-scroll'));
  }

  function isCalendarDayViewOpen() {
    const view = document.getElementById('viewCompanyCalendar');
    if (!view || !isVisible(view)) return false;
    const dayBtn = document.getElementById('actCalModeDayBtn');
    return Boolean(dayBtn && dayBtn.classList.contains('bg-sky-500'));
  }

  function getActiveTopModule() {
    const homeTarget = resolveConfiguredLandingTarget();
    const isHomeFeature = (btnId) => homeTarget && homeTarget.type === 'feature' && homeTarget.buttonId === btnId;

    if (isVisible(document.getElementById('viewBlueprints'))) {
      return isHomeFeature('menuFeatBlueprints') ? 'home' : 'blueprints';
    }
    if (isVisible(document.getElementById('viewCompanyCalendar'))) {
      return isHomeFeature('menuFeatCalendar') ? 'home' : 'calendar';
    }
    if (isVisible(document.getElementById('viewCompanyDocuments'))) {
      return isHomeFeature('menuFeatDocuments') ? 'home' : 'documents';
    }
    if (isVisible(document.getElementById('viewConstructionCalc'))) {
      return isHomeFeature('menuFeatCalc') ? 'home' : 'calc';
    }
    if (isVisible(document.getElementById('viewTimekeeping'))) {
      return isHomeFeature('menuFeatTimecards') ? 'home' : 'timekeeping';
    }
    if (isVisible(document.getElementById('viewOtherModule'))) {
      return isHomeFeature('menuFeatForms') ? 'home' : 'other';
    }

    const role = getEffectiveRole();
    if (isVisible(document.getElementById('viewAdmin'))) {
      if (homeTarget && homeTarget.type === 'admin') return 'home';
      if (homeTarget && homeTarget.type === 'feature') return 'admin';
      return role === 'admin' ? 'home' : 'admin';
    }
    if (isVisible(document.getElementById('viewPmPortal'))) {
      if (isHomeFeature('menuFeatPmPortal')) return 'home';
      return role === 'pm' ? 'home' : 'pm_portal';
    }
    return 'home';
  }

  function captureHomeSnapshotIfAtBase() {
    const activeMod = getActiveTopModule();
    if (activeMod === 'blueprints' || activeMod === 'calendar' || activeMod === 'documents' || activeMod === 'timekeeping') return;

    const role = getEffectiveRole();
    const baseIds = ['viewAdmin', 'viewPmPortal', 'viewOtherModule', 'roleWorkspaceQuickBar'];
    if (role !== 'admin') {
      baseIds.push('viewCrew');
    }

    const visibleIds = baseIds.filter((id) => {
      const el = document.getElementById(id);
      return el && !el.classList.contains('hidden');
    });

    if (visibleIds.length > 0) {
      nav.homeSnapshot = {
        userKey: getActiveUserKey(),
        visibleIds,
        title: document.getElementById('topBarPageTitle')?.textContent || ''
      };
    }
  }

  function restoreHomeView() {
    closeTopBarPopover();

    if (openConfiguredLandingPage({ isRestoreHome: true })) {
      return;
    }

    window.ACTBlueprints?.close?.();
    window.ACTCalendar?.close?.();
    window.ACTDocuments?.close?.();
    window.ACTCalc?.close?.();
    window.ACTTimekeeping?.close?.();

    const baseIds = ['viewCrew', 'viewAdmin', 'viewOtherModule', 'viewPmPortal', 'roleWorkspaceQuickBar'];
    baseIds.forEach((id) => document.getElementById(id)?.classList.add('hidden'));

    const role = getEffectiveRole();
    const curUserKey = getActiveUserKey();
    const validSnapshot =
      nav.homeSnapshot &&
      nav.homeSnapshot.userKey === curUserKey &&
      nav.homeSnapshot.visibleIds.length > 0
        ? nav.homeSnapshot
        : null;

    nav.isHandlingPop = true;
    try {
      if (role === 'admin') {
        if (typeof window.openAdminPage === 'function') {
          window.openAdminPage(getSafeAdminPageKey());
        } else {
          document.getElementById('viewAdmin')?.classList.remove('hidden');
          document.getElementById('roleWorkspaceQuickBar')?.classList.remove('hidden');
        }
      } else if (validSnapshot && validSnapshot.visibleIds.includes('viewPmPortal')) {
        validSnapshot.visibleIds.forEach((id) => document.getElementById(id)?.classList.remove('hidden'));
        const titleEl = document.getElementById('topBarPageTitle');
        if (titleEl && validSnapshot.title) titleEl.textContent = validSnapshot.title;
      } else if (typeof window.openMyPersonalCardView === 'function') {
        window.openMyPersonalCardView();
      } else if (validSnapshot) {
        validSnapshot.visibleIds.forEach((id) => document.getElementById(id)?.classList.remove('hidden'));
        const titleEl = document.getElementById('topBarPageTitle');
        if (titleEl && validSnapshot.title) titleEl.textContent = validSnapshot.title;
      } else {
        document.getElementById('viewCrew')?.classList.remove('hidden');
        document.getElementById('roleWorkspaceQuickBar')?.classList.remove('hidden');
      }
    } finally {
      nav.isHandlingPop = false;
    }

    if (typeof window.refreshRoleUiVisibility === 'function') {
      try { window.refreshRoleUiVisibility(); } catch {}
    }
  }

  function initRootHistoryState() {
    try {
      const existing = window.history.state;
      if (!existing || !existing.actBackNav) {
        window.history.replaceState({ actBackNav: true, actDepth: 0, actLayer: 'root' }, '');
        nav.depth = 0;
      } else {
        nav.depth = Number(existing.actDepth) || 0;
      }
    } catch {}
  }

  function pushLayer(layerName, replaceIfMenu = false) {
    if (nav.isHandlingPop) return;
    try {
      const curState = window.history.state;
      if (replaceIfMenu && curState?.actBackNav && curState.actLayer === 'menu' && curState.actDepth > 0) {
        window.history.replaceState({ actBackNav: true, actDepth: curState.actDepth, actLayer: layerName }, '');
        nav.depth = curState.actDepth;
        return;
      }
      const nextDepth = (Number(curState?.actDepth) || nav.depth || 0) + 1;
      window.history.pushState({ actBackNav: true, actDepth: nextDepth, actLayer: layerName }, '');
      nav.depth = nextDepth;
    } catch {}
  }

  function isCompletelyAtHome() {
    if (isAnyMandatoryReceiptAlertOpen()) return false;
    if (findTopOpenModal()) return false;
    if (tb.popoverOpen) return false;
    if (isSideMenuOpen()) return false;
    if (isBlueprintFullscreen()) return false;
    if (isBlueprintMeasureOpen()) return false;
    if (nav.viewStack.length > 0) return false;
    return getActiveTopModule() === 'home';
  }

  function rewindStaleHistoryIfAtHome() {
    const curDepth = Number(window.history.state?.actDepth) || 0;
    if (curDepth > 0 && isCompletelyAtHome()) {
      nav.suppressNextPop = true;
      nav.depth = 0;
      try {
        window.history.go(-curDepth);
      } catch {
        nav.suppressNextPop = false;
      }
    }
  }

  function handleNativeBack(event) {
    if (nav.suppressNextPop) {
      nav.suppressNextPop = false;
      nav.depth = Number(event.state?.actDepth) || 0;
      return;
    }

    // If user opened their Credit Card Policy PDF from a mandatory alert, Back closes the PDF viewer first
    const docsViewerEl = document.getElementById('actDocsViewerModal');
    if (isVisible(docsViewerEl)) {
      nav.depth = Number(event.state?.actDepth) || 0;
      nav.isHandlingPop = true;
      try {
        closeModalElement(docsViewerEl);
      } finally {
        nav.isHandlingPop = false;
        nav.lastSignature = computeLayerSignature();
      }
      return;
    }

    // Persistent Missing Receipts & 24h Post-Export popups cannot be bypassed with Back button
    if (isAnyMandatoryReceiptAlertOpen()) {
      pushLayer('missing_receipts_lock', false);
      return;
    }

    nav.depth = Number(event.state?.actDepth) || 0;
    nav.isHandlingPop = true;

    try {
      const openModal = findTopOpenModal();
      if (openModal) {
        closeModalElement(openModal);
        return;
      }

      if (tb.popoverOpen) {
        closeTopBarPopover();
        return;
      }

      if (isSideMenuOpen()) {
        if (typeof window.closeSideMenu === 'function') {
          window.closeSideMenu();
        } else {
          findSideMenuElement()?.classList.add('hidden');
        }
        return;
      }

      if (isBlueprintFullscreen()) {
        window.ACTBlueprintMeasure?.setFullscreen?.(false);
        return;
      }

      if (isBlueprintMeasureOpen()) {
        if (isMeasureTotalsDropdownOpen()) {
          document.getElementById('bpTotalsToggleBtn')?.click();
          return;
        }
        window.ACTBlueprintMeasure?.setActive?.(false);
        return;
      }

      if (isCalendarDayViewOpen()) {
        document.getElementById('actCalModeMonthBtn')?.click();
        return;
      }

      if (nav.viewStack.length > 0) {
        nav.viewStack.pop();
        const prev = nav.viewStack[nav.viewStack.length - 1];
        if (!prev) {
          restoreHomeView();
        } else if (prev.kind === 'feature' && typeof window.selectMenuFeature === 'function') {
          window.selectMenuFeature(prev.key);
        } else if (prev.kind === 'admin' && typeof window.openAdminPage === 'function') {
          window.openAdminPage(getSafeAdminPageKey());
        } else {
          restoreHomeView();
        }
        return;
      }

      const activeMod = getActiveTopModule();
      if (activeMod !== 'home') {
        restoreHomeView();
        return;
      }
    } finally {
      nav.isHandlingPop = false;
      nav.lastSignature = computeLayerSignature();
      setTimeout(rewindStaleHistoryIfAtHome, 0);
    }
  }

  function computeLayerSignature() {
    const modal = findTopOpenModal();
    return [
      modal ? `M:${modal.id || modal.className.slice(0, 24)}` : '',
      tb.popoverOpen ? 'USERPOP' : '',
      isSideMenuOpen() ? 'MENU' : '',
      isBlueprintFullscreen() ? 'BPFS' : '',
      isBlueprintMeasureOpen() ? 'BPMEAS' : '',
      isCalendarDayViewOpen() ? 'CALDAY' : ''
    ].join('|');
  }

  function onDomLayerMutation() {
    if (nav.isHandlingPop) return;
    const nextSig = computeLayerSignature();
    if (nextSig === nav.lastSignature) return;

    const prevParts = new Set(nav.lastSignature.split('|').filter(Boolean));
    const nextParts = nextSig.split('|').filter(Boolean);
    const added = nextParts.filter((p) => !prevParts.has(p));
    nav.lastSignature = nextSig;

    const recentGesture = Date.now() - nav.lastUserGestureAt < 2000;
    if (added.length > 0 && recentGesture) {
      const topAdded = added[added.length - 1];
      const layerTag = topAdded === 'MENU' ? 'menu' : topAdded.toLowerCase();
      pushLayer(layerTag, false);
    }
  }

  function syncNavUserChange() {
    const nextKey = getActiveUserKey();
    if (nextKey !== nav.activeUserKey) {
      nav.activeUserKey = nextKey;
      nav.viewStack = [];
      nav.homeSnapshot = null;
      applySavedFeatureOrder();
    }
  }

  function installBackNavObservers() {
    const markGesture = () => {
      nav.lastUserGestureAt = Date.now();
    };
    window.addEventListener('pointerdown', markGesture, { capture: true, passive: true });
    window.addEventListener('keydown', markGesture, { capture: true, passive: true });

    const observer = new MutationObserver((mutations) => {
      if (nav.observerTimer) return;
      const stageEl = document.getElementById('bpDrawingStage');
      const hasRelevant = mutations.some((m) => {
        const t = m.target;
        if (!t) return false;
        if (m.type === 'attributes' && m.attributeName === 'style') {
          if (stageEl && (t === stageEl || stageEl.contains(t))) return false;
          if (t.id === 'fullscreenZoomImg') return false;
        }
        // Ignore rapid inner edits inside active content views unless a modal/overlay node itself changed
        if (t !== document.body && t.closest && !t.closest('#sideMenuDrawer, [role="dialog"], [id$="Modal"], #bpFullscreenWrap, #actCalDayView')) {
          if (t.closest('#viewCalc, #viewTimekeeping, #viewCrew, #viewAdmin, #viewCalendar, #viewDocuments')) {
            return false;
          }
        }
        return true;
      });
      if (!hasRelevant) return;

      nav.observerTimer = setTimeout(() => {
        nav.observerTimer = null;
        requestAnimationFrame(() => onDomLayerMutation());
      }, 90);
    });

    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['class', 'style'],
      childList: true,
      subtree: true
    });
  }

  // =========================================================================
  // 5. GLOBAL NON-LOGIN AUTOFILL BLOCKER (ONLY #loginScreen MAY AUTOFILL)
  // =========================================================================
  const TEXT_ENTRY_INPUT_TYPES = new Set([
    '',
    'text',
    'search',
    'email',
    'tel',
    'url',
    'number',
    'password'
  ]);

  const supportsCssTextSecurity = Boolean(
    typeof window.CSS !== 'undefined' &&
      typeof window.CSS.supports === 'function' &&
      (window.CSS.supports('-webkit-text-security', 'disc') ||
        window.CSS.supports('text-security', 'disc'))
  );

  let noAutofillInitialized = false;
  let loginPwdDisarmTimer = null;

  function isInsideMainLogin(el) {
    return Boolean(el && el.closest && el.closest('#loginScreen'));
  }

  function syncLoginScreenInputsEnabled() {
    const loginScreen = document.getElementById('loginScreen');
    if (!loginScreen) return;
    const isHidden = loginScreen.classList.contains('hidden');
    const userInp = document.getElementById('loginUsernameInput');
    const pwdInp = document.getElementById('loginPasswordInput');

    if (userInp && userInp.disabled !== isHidden) {
      userInp.disabled = isHidden;
    }

    if (!pwdInp) return;
    if (!isHidden) {
      if (loginPwdDisarmTimer) {
        clearTimeout(loginPwdDisarmTimer);
        loginPwdDisarmTimer = null;
      }
      if (pwdInp.disabled) pwdInp.disabled = false;
      if (pwdInp.getAttribute('type') !== 'password') {
        try { pwdInp.type = 'password'; } catch (_) {}
      }
      return;
    }

    if (!pwdInp.disabled) pwdInp.disabled = true;
    // Allow ~2.5s after login submit for browser Password Manager to offer Save Password on the real login screen,
    // then clear & disarm #loginPasswordInput while hidden so browsers NEVER pair it with in-app inputs (e.g. PDF form emails).
    if (!loginPwdDisarmTimer && (pwdInp.getAttribute('type') === 'password' || pwdInp.value)) {
      loginPwdDisarmTimer = setTimeout(() => {
        loginPwdDisarmTimer = null;
        const ls = document.getElementById('loginScreen');
        const p = document.getElementById('loginPasswordInput');
        if (!ls || !p || !ls.classList.contains('hidden')) return;
        p.value = '';
        p.disabled = true;
        if (p.getAttribute('type') === 'password') {
          try { p.type = 'text'; } catch (_) {}
        }
      }, 2500);
    }
  }

  function hardenManualInput(el) {
    if (!el || el.nodeType !== 1 || isInsideMainLogin(el)) return;

    const tag = el.tagName;
    if (tag === 'FORM') {
      el.setAttribute('autocomplete', 'off');
      return;
    }

    if (tag !== 'INPUT' && tag !== 'TEXTAREA') return;

    if (tag === 'INPUT') {
      const rawType = (el.getAttribute('type') || 'text').toLowerCase().trim();
      if (!TEXT_ENTRY_INPUT_TYPES.has(rawType)) return;

      if (rawType === 'password') {
        // Never leave autocomplete="new-password" or type="password" on non-login inputs when CSS masking is available;
        // browsers treat unowned password fields as credential-change forms when any email/text input is edited.
        if (supportsCssTextSecurity) {
          try { el.type = 'text'; } catch (_) {}
          el.classList.add('act-masked-secret');
        }
        el.setAttribute('autocapitalize', 'none');
        el.setAttribute('autocorrect', 'off');
        el.setAttribute('spellcheck', 'false');
      } else if (rawType === 'email') {
        if (!el.getAttribute('inputmode')) el.setAttribute('inputmode', 'email');
        try { el.type = 'text'; } catch (_) {}
        el.setAttribute('autocapitalize', 'none');
        el.setAttribute('autocorrect', 'off');
        el.setAttribute('spellcheck', 'false');
      }
    }

    el.setAttribute('autocomplete', 'off');
    el.setAttribute('aria-autocomplete', 'none');
    el.setAttribute('data-lpignore', 'true');
    el.setAttribute('data-1p-ignore', 'true');
    el.setAttribute('data-bwignore', 'true');
    el.setAttribute('data-form-type', 'other');
  }

  function hardenManualInputsInTree(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.id === 'loginScreen' || isInsideMainLogin(root)) return;

    hardenManualInput(root);
    root.querySelectorAll('form, input, textarea').forEach(hardenManualInput);
  }

  function installNoAutofillGuard() {
    if (noAutofillInitialized) {
      syncLoginScreenInputsEnabled();
      hardenManualInputsInTree(document.body);
      return;
    }
    noAutofillInitialized = true;

    injectTopBarStyles();
    syncLoginScreenInputsEnabled();
    hardenManualInputsInTree(document.body);

    let pendingInputNodes = new Set();
    let inputObserverRaf = null;
    const inputObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'childList' && m.addedNodes.length > 0) {
          for (const node of m.addedNodes) {
            if (node.nodeType === 1) pendingInputNodes.add(node);
          }
        }
      }
      if (pendingInputNodes.size === 0 || inputObserverRaf) return;
      inputObserverRaf = requestAnimationFrame(() => {
        inputObserverRaf = null;
        const nodes = pendingInputNodes;
        pendingInputNodes = new Set();
        nodes.forEach((node) => {
          if (node.isConnected) hardenManualInputsInTree(node);
        });
      });
    });
    inputObserver.observe(document.body, { childList: true, subtree: true });

    const loginScreen = document.getElementById('loginScreen');
    if (loginScreen) {
      const loginClassObserver = new MutationObserver(() => syncLoginScreenInputsEnabled());
      loginClassObserver.observe(loginScreen, { attributes: true, attributeFilter: ['class'] });
    }
  }

  // =========================================================================
  // 6. PER-USER FEATURES MENU ORDER & STARTUP PAGE (localStorage)
  // =========================================================================
  const NAV_PREFS_KEY = 'act_device_nav_prefs_v1';

  const ADMIN_LANDING_PAGES = [
    { key: 'reconcile',      label: 'Statement Reconciler' },
    { key: 'batch_receipts', label: 'Batch Upload Receipts' },
    { key: 'statement_csv',  label: 'Upload Statement CSV' },
    { key: 'export_csv',     label: 'Export Sage / CSV' },
    { key: 'employees',      label: 'Employees & Cards' },
    { key: 'jobs',           label: 'Jobs & Cost Codes' },
    { key: 'supabase_sage',  label: 'Supabase & Sage Sync' },
    { key: 'dropbox_setup',  label: 'Dropbox Blueprints Setup' },
    { key: 'ocr_key',        label: 'OCR Proxy Status' }
  ];

  const navPrefsState = {
    editMode: false,
    applyingOrder: false,
    draggingBtn: null,
    draggingPointerId: null,
    containerObserver: null,
    suppressClicksBound: false,
    defaultOrderIds: null
  };

  function readAllNavPrefs() {
    try {
      const raw = window.localStorage.getItem(NAV_PREFS_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeAllNavPrefs(map) {
    try {
      window.localStorage.setItem(NAV_PREFS_KEY, JSON.stringify(map || {}));
    } catch {}
  }

  function getUserNavPrefs(empId = getActiveEmployeeId()) {
    if (!empId) return null;
    const all = readAllNavPrefs();
    const entry = all[empId];
    return entry && typeof entry === 'object' ? entry : null;
  }

  function saveUserNavPrefs(patch, empId = getActiveEmployeeId()) {
    if (!empId) return;
    const all = readAllNavPrefs();
    const cur = all[empId] && typeof all[empId] === 'object' ? all[empId] : {};
    all[empId] = { ...cur, ...patch, updatedAt: Date.now() };
    writeAllNavPrefs(all);
  }

  function clearUserNavPrefs(empId = getActiveEmployeeId()) {
    if (!empId) return;
    const all = readAllNavPrefs();
    delete all[empId];
    writeAllNavPrefs(all);
  }

  function getFeaturesContainer() {
    const anchor =
      document.getElementById('menuFeatReceipts') ||
      document.getElementById('menuFeatBlueprints') ||
      document.getElementById('menuFeatCalendar');
    return anchor ? anchor.parentElement : null;
  }

  function getFeatureButtons(onlyVisible = false) {
    const container = getFeaturesContainer();
    if (!container) return [];
    const btns = Array.from(container.children).filter(
      (el) => el.tagName === 'BUTTON' && el.id && el.id.startsWith('menuFeat') && el.id !== 'menuFeatPayroll'
    );
    if (!onlyVisible) return btns;
    return btns.filter((btn) => !btn.classList.contains('hidden') && btn.style.display !== 'none');
  }

  function getFeatureButtonLabel(btn) {
    if (!btn) return '';
    const firstSpan = btn.querySelector(':scope > span');
    if (firstSpan) {
      return (firstSpan.textContent || '').replace(/\s+/g, ' ').trim();
    }
    return (btn.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function ensureFeatureEditDecorations() {
    const btns = getFeatureButtons(false);
    btns.forEach((btn) => {
      if (!btn.querySelector(':scope > .act-feat-edit-controls')) {
        const ctrl = document.createElement('div');
        ctrl.className = 'act-feat-edit-controls';
        ctrl.innerHTML = `<small class="act-feat-landing-pill hidden">Landing</small><span class="act-feat-grip" aria-hidden="true">⋮⋮</span>`;
        btn.appendChild(ctrl);
      }

      if (btn.dataset.actDragBound !== '1') {
        btn.dataset.actDragBound = '1';
        btn.addEventListener('pointerdown', handleFeaturePointerDown);
      }
    });
  }

  function updateFeatureLandingBadges() {
    const visibleBtns = getFeatureButtons(true);
    const isAdmin = getEffectiveRole() === 'admin';
    const prefs = getUserNavPrefs();
    const adminChoice = prefs?.adminLanding || 'admin:reconcile';

    let highlightedBtnId = '';
    if (!isAdmin) {
      if (visibleBtns.length > 0) highlightedBtnId = visibleBtns[0].id;
    } else if (adminChoice === 'top_feature') {
      if (visibleBtns.length > 0) highlightedBtnId = visibleBtns[0].id;
    } else if (adminChoice.startsWith('feature:')) {
      highlightedBtnId = adminChoice.slice(8);
    }

    getFeatureButtons(false).forEach((btn) => {
      const pill = btn.querySelector(':scope > .act-feat-edit-controls > .act-feat-landing-pill');
      if (pill) {
        pill.classList.toggle('hidden', btn.id !== highlightedBtnId);
      }
    });
  }

  function captureCurrentFeatureOrder() {
    const prefs = getUserNavPrefs();
    const domIds = getFeatureButtons(false).map((b) => b.id);
    const prevSaved = Array.isArray(prefs?.featureOrder) ? prefs.featureOrder : [];
    const seen = new Set(domIds);
    const merged = [...domIds];
    prevSaved.forEach((id) => {
      if (!seen.has(id)) merged.push(id);
    });
    return merged;
  }

  function applySavedFeatureOrder() {
    if (navPrefsState.applyingOrder) return;
    const container = getFeaturesContainer();
    if (!container) return;

    const allBtns = getFeatureButtons(false);
    if (!navPrefsState.defaultOrderIds && allBtns.length > 0) {
      navPrefsState.defaultOrderIds = allBtns.map((b) => b.id);
    }

    ensureFeatureEditDecorations();

    const prefs = getUserNavPrefs();
    const savedOrder = Array.isArray(prefs?.featureOrder) ? prefs.featureOrder : null;
    if (savedOrder && savedOrder.length > 0) {
      const btnMap = new Map(allBtns.map((b) => [b.id, b]));
      const ordered = [];
      savedOrder.forEach((id) => {
        const b = btnMap.get(id);
        if (b) {
          ordered.push(b);
          btnMap.delete(id);
        }
      });
      btnMap.forEach((b) => ordered.push(b));

      const needsReorder =
        ordered.length !== allBtns.length ||
        ordered.some((btn, idx) => allBtns[idx] !== btn);

      if (needsReorder) {
        navPrefsState.applyingOrder = true;
        try {
          ordered.forEach((btn) => container.appendChild(btn));
          if (navPrefsState.containerObserver) {
            navPrefsState.containerObserver.takeRecords();
          }
        } finally {
          navPrefsState.applyingOrder = false;
        }
      }
    }

    updateFeatureLandingBadges();
  }

  function populateAdminLandingSelect() {
    const sel = document.getElementById('actAdminLandingSelect');
    if (!sel) return;

    const prefs = getUserNavPrefs();
    const currentVal = prefs?.adminLanding || 'admin:reconcile';
    const visibleFeats = getFeatureButtons(true);

    const featOptions = visibleFeats
      .map((btn) => `<option value="feature:${esc(btn.id)}">${esc(getFeatureButtonLabel(btn))}</option>`)
      .join('');

    const adminOptions = ADMIN_LANDING_PAGES
      .map((p) => `<option value="admin:${esc(p.key)}">${esc(p.label)}</option>`)
      .join('');

    sel.innerHTML = `
      <option value="top_feature">Top Feature in Menu</option>
      <optgroup label="Admin Pages">${adminOptions}</optgroup>
      ${featOptions ? `<optgroup label="Features">${featOptions}</optgroup>` : ''}
    `;

    const hasVal = Array.from(sel.options).some((opt) => opt.value === currentVal);
    sel.value = hasVal ? currentVal : 'admin:reconcile';
  }

  function setMenuEditMode(enabled, opts = {}) {
    const container = getFeaturesContainer();
    if (!container) return;

    const wasEditing = navPrefsState.editMode;
    navPrefsState.editMode = Boolean(enabled);
    container.classList.toggle('act-feat-editing', navPrefsState.editMode);

    const editBtn = document.getElementById('actFeatEditToggleBtn');
    const resetBtn = document.getElementById('actFeatResetBtn');
    const panel = document.getElementById('actFeatEditPanel');
    const adminWrap = document.getElementById('actAdminLandingWrap');
    const hintEl = document.getElementById('actFeatEditHint');

    if (editBtn) {
      editBtn.textContent = navPrefsState.editMode ? 'Done' : 'Edit';
      editBtn.className = navPrefsState.editMode
        ? 'px-2 py-0.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-[10px] font-extrabold transition'
        : 'px-2 py-0.5 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-[10px] font-bold transition';
    }
    if (resetBtn) {
      resetBtn.classList.toggle('hidden', !navPrefsState.editMode);
    }
    if (panel) {
      panel.classList.toggle('hidden', !navPrefsState.editMode);
    }

    const isAdmin = getEffectiveRole() === 'admin';
    if (adminWrap) {
      adminWrap.classList.toggle('hidden', !isAdmin);
    }
    if (hintEl) {
      hintEl.textContent = isAdmin
        ? 'Drag features to reorder, or pick your startup page below.'
        : 'Drag to reorder. The top feature opens first on this device.';
    }

    if (navPrefsState.editMode) {
      ensureFeatureEditDecorations();
      if (isAdmin) populateAdminLandingSelect();
      updateFeatureLandingBadges();
    } else if (wasEditing && !opts.skipSave && getActiveEmployeeId()) {
      saveUserNavPrefs({ featureOrder: captureCurrentFeatureOrder() });
      updateFeatureLandingBadges();
    }
  }

  function handleFeaturePointerDown(e) {
    if (!navPrefsState.editMode) return;
    const btn = e.currentTarget;
    const container = getFeaturesContainer();
    if (!btn || !container) return;

    e.preventDefault();
    navPrefsState.draggingBtn = btn;
    navPrefsState.draggingPointerId = e.pointerId;
    btn.classList.add('act-feat-dragging');

    try {
      btn.setPointerCapture(e.pointerId);
    } catch {}

    const onMove = (moveEvt) => {
      if (navPrefsState.draggingBtn !== btn) return;
      moveEvt.preventDefault();

      const y = moveEvt.clientY;
      const siblings = getFeatureButtons(true).filter((b) => b !== btn);
      if (siblings.length === 0) return;

      let insertBeforeNode = null;
      for (const sib of siblings) {
        const rect = sib.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        if (y < midY) {
          insertBeforeNode = sib;
          break;
        }
      }

      if (insertBeforeNode) {
        if (btn.nextElementSibling !== insertBeforeNode) {
          container.insertBefore(btn, insertBeforeNode);
          updateFeatureLandingBadges();
        }
      } else {
        const lastSib = siblings[siblings.length - 1];
        if (lastSib && lastSib.nextElementSibling !== btn) {
          container.insertBefore(btn, lastSib.nextElementSibling);
          updateFeatureLandingBadges();
        }
      }
    };

    const onUp = () => {
      if (navPrefsState.draggingBtn !== btn) return;
      btn.classList.remove('act-feat-dragging');
      try {
        btn.releasePointerCapture(navPrefsState.draggingPointerId);
      } catch {}

      navPrefsState.draggingBtn = null;
      navPrefsState.draggingPointerId = null;

      window.removeEventListener('pointermove', onMove, { passive: false });
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);

      saveUserNavPrefs({ featureOrder: captureCurrentFeatureOrder() });
      if (getEffectiveRole() === 'admin') populateAdminLandingSelect();
      updateFeatureLandingBadges();
    };

    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function ensureFeaturesEditControls() {
    const container = getFeaturesContainer();
    if (!container) return;

    if (!navPrefsState.suppressClicksBound) {
      navPrefsState.suppressClicksBound = true;
      container.addEventListener(
        'click',
        (e) => {
          if (!navPrefsState.editMode) return;
          const featBtn = e.target?.closest?.('button[id^="menuFeat"]');
          if (featBtn) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
          }
        },
        true
      );
    }

    if (!navPrefsState.containerObserver) {
      navPrefsState.containerObserver = new MutationObserver((mutations) => {
        if (navPrefsState.draggingBtn || navPrefsState.applyingOrder) return;
        const addedBtn = mutations.some((m) =>
          Array.from(m.addedNodes || []).some(
            (n) => n.nodeType === 1 && n.tagName === 'BUTTON' && n.id && n.id.startsWith('menuFeat')
          )
        );
        if (addedBtn) {
          applySavedFeatureOrder();
        }
      });
      navPrefsState.containerObserver.observe(container, { childList: true });
    }

    if (document.getElementById('actFeatHeaderRow')) return;

    const headerP = Array.from(container.children).find(
      (el) => el.tagName === 'P' && /\bfeatures\b/i.test(el.textContent || '')
    );
    if (!headerP) return;

    const row = document.createElement('div');
    row.id = 'actFeatHeaderRow';
    row.className = 'flex items-center justify-between px-3 mb-1.5';
    row.innerHTML = `
      <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Features</span>
      <div class="flex items-center gap-1.5">
        <button id="actFeatResetBtn" type="button" class="hidden px-2 py-0.5 rounded-md bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 text-[10px] font-bold transition">Reset</button>
        <button id="actFeatEditToggleBtn" type="button" class="px-2 py-0.5 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-[10px] font-bold transition">Edit</button>
      </div>
    `;

    const panel = document.createElement('div');
    panel.id = 'actFeatEditPanel';
    panel.className = 'hidden mx-1 mb-2 p-2.5 rounded-xl bg-slate-950 border border-slate-800 space-y-2';
    panel.innerHTML = `
      <p id="actFeatEditHint" class="text-[11px] text-slate-300 leading-snug"></p>
      <div id="actAdminLandingWrap" class="hidden space-y-1">
        <label for="actAdminLandingSelect" class="block text-[10px] font-bold uppercase tracking-wider text-sky-400">
          Admin Startup Page (This Device)
        </label>
        <select id="actAdminLandingSelect"
          class="w-full h-8 px-2 rounded-lg bg-slate-900 border border-slate-700 text-xs font-semibold text-white focus:outline-none focus:border-sky-500"></select>
      </div>
    `;

    headerP.replaceWith(row);
    row.insertAdjacentElement('afterend', panel);

    document.getElementById('actFeatEditToggleBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      setMenuEditMode(!navPrefsState.editMode);
    });

    document.getElementById('actFeatResetBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      clearUserNavPrefs();
      if (Array.isArray(navPrefsState.defaultOrderIds) && navPrefsState.defaultOrderIds.length > 0) {
        navPrefsState.applyingOrder = true;
        try {
          const btnMap = new Map(getFeatureButtons(false).map((b) => [b.id, b]));
          navPrefsState.defaultOrderIds.forEach((id) => {
            const b = btnMap.get(id);
            if (b) container.appendChild(b);
          });
          if (navPrefsState.containerObserver) {
            navPrefsState.containerObserver.takeRecords();
          }
        } finally {
          navPrefsState.applyingOrder = false;
        }
      }
      if (getEffectiveRole() === 'admin') populateAdminLandingSelect();
      updateFeatureLandingBadges();
      setMenuEditMode(false, { skipSave: true });
      if (typeof showSimpleToast === 'function') showSimpleToast('Menu order reset to default', false);
    });

    document.getElementById('actAdminLandingSelect').addEventListener('change', (e) => {
      saveUserNavPrefs({ adminLanding: e.target.value || 'admin:reconcile' });
      updateFeatureLandingBadges();
      if (typeof showSimpleToast === 'function') showSimpleToast('Startup page saved for this device', false);
    });
  }

  function resolveConfiguredLandingTarget() {
    const empId = getActiveEmployeeId();
    if (!empId) return null;

    const prefs = getUserNavPrefs(empId);
    const isAdmin = getEffectiveRole() === 'admin';
    const visibleFeats = getFeatureButtons(true);

    if (isAdmin) {
      if (!prefs || !prefs.adminLanding) return null;
      const choice = String(prefs.adminLanding);
      if (choice === 'top_feature') {
        return visibleFeats.length > 0 ? { type: 'feature', buttonId: visibleFeats[0].id } : null;
      }
      if (choice.startsWith('admin:')) {
        return { type: 'admin', pageKey: choice.slice(6) || 'reconcile' };
      }
      if (choice.startsWith('feature:')) {
        const targetId = choice.slice(8);
        const match = visibleFeats.find((b) => b.id === targetId);
        if (match) return { type: 'feature', buttonId: match.id };
        return visibleFeats.length > 0 ? { type: 'feature', buttonId: visibleFeats[0].id } : null;
      }
      return null;
    }

    if (prefs && Array.isArray(prefs.featureOrder) && prefs.featureOrder.length > 0) {
      if (visibleFeats.length > 0) {
        return { type: 'feature', buttonId: visibleFeats[0].id };
      }
    }
    return null;
  }

  function activateFeatureButtonById(buttonId) {
    const btn = document.getElementById(buttonId);
    if (!btn || btn.classList.contains('hidden') || btn.style.display === 'none') return false;

    const wasEdit = navPrefsState.editMode;
    if (wasEdit) navPrefsState.editMode = false;

    const prevHandling = nav.isHandlingPop;
    nav.isHandlingPop = true;
    try {
      if (buttonId !== 'menuFeatBlueprints') window.ACTBlueprints?.close?.();
      if (buttonId !== 'menuFeatCalendar') window.ACTCalendar?.close?.();
      if (buttonId !== 'menuFeatDocuments') window.ACTDocuments?.close?.();
      if (buttonId !== 'menuFeatCalc') window.ACTCalc?.close?.();
      if (buttonId !== 'menuFeatTimecards') window.ACTTimekeeping?.close?.();
      btn.click();
    } finally {
      nav.isHandlingPop = prevHandling;
    }

    if (typeof window.closeSideMenu === 'function') window.closeSideMenu();
    return true;
  }

  function openConfiguredLandingPage(options = {}) {
    applySavedFeatureOrder();
    const target = resolveConfiguredLandingTarget();
    if (!target) return false;

    if (target.type === 'admin' && getEffectiveRole() === 'admin') {
      const prevHandling = nav.isHandlingPop;
      nav.isHandlingPop = true;
      try {
        window.ACTBlueprints?.close?.();
        window.ACTCalendar?.close?.();
        window.ACTDocuments?.close?.();
        window.ACTCalc?.close?.();
        window.ACTTimekeeping?.close?.();
        if (typeof window.openAdminPage === 'function') {
          window.openAdminPage(target.pageKey || 'reconcile');
          return true;
        }
      } finally {
        nav.isHandlingPop = prevHandling;
      }
      return false;
    }

    if (target.type === 'feature') {
      const ok = activateFeatureButtonById(target.buttonId);
      if (!ok && !options.isRetry) {
        setTimeout(() => {
          applySavedFeatureOrder();
          activateFeatureButtonById(target.buttonId);
        }, 160);
      }
      return ok;
    }

    return false;
  }

  // =========================================================================
  // 7. PERSISTENT MISSING RECEIPTS & 24-HOUR POST-EXPORT CLOSEOUT ALERTS
  // =========================================================================
  const missingAlertState = {
    lastHiddenAt: 0,
    lastFilePickerAt: 0,
    lastRemoteRefreshAt: 0,
    checkInFlight: false,
    queue: [],
    sessionAckKeys: new Set()
  };

  function isMissingReceiptModalOpen() {
    const el = document.getElementById('actMissingReceiptModal');
    return Boolean(el && !el.classList.contains('hidden'));
  }

  function isAnyMandatoryReceiptAlertOpen() {
    return (
      isMissingReceiptModalOpen() ||
      Boolean(document.getElementById('actCloseoutEmployeeAlertModal') && !document.getElementById('actCloseoutEmployeeAlertModal').classList.contains('hidden')) ||
      Boolean(document.getElementById('actCloseoutAdminAlertModal') && !document.getElementById('actCloseoutAdminAlertModal').classList.contains('hidden'))
    );
  }

  function hideAllMandatoryReceiptAlerts() {
    document.getElementById('actMissingReceiptModal')?.classList.add('hidden');
    document.getElementById('actCloseoutEmployeeAlertModal')?.classList.add('hidden');
    document.getElementById('actCloseoutAdminAlertModal')?.classList.add('hidden');
    missingAlertState.queue = [];
  }

  function getMissingReceiptsForCurrentUser() {
    const empId = getActiveEmployeeId();
    if (!empId || typeof state === 'undefined') return [];

    const cards = Array.isArray(state.cards) ? state.cards : [];
    const lines = Array.isArray(state.statementLines) ? state.statementLines : [];

    const myCards = cards.filter(
      (c) => c && String(c.assigned_employee_id || c.employee_id || '') === empId
    );
    const myCardIds = new Set(myCards.map((c) => String(c.id || '')).filter(Boolean));
    const myLast4s = new Set(
      myCards.map((c) => String(c.last_four || c.last4 || '').trim()).filter(Boolean)
    );

    const closedMonthsSet = new Set(
      (window._actStatementArchive?.closedMonths || []).map((m) => String(m || '').trim()).filter(Boolean)
    );

    // Includes open unlinked bank statement charges AND rejected standalone receipts needing re-upload
    const missing = lines.filter((l) => {
      if (!l) return false;
      const hasImg = Boolean(l.receipt_image && String(l.receipt_image).trim().length > 0);
      if (hasImg) return false;

      const stmtMonth = String(l.statement_month || '').trim();
      const isClosedBatchLine = typeof window.isStatementLineInClosedBatch === 'function'
        ? window.isStatementLineInClosedBatch(l)
        : Boolean(stmtMonth && closedMonthsSet.has(stmtMonth));

      const lineCardId = String(l.card_id || '');
      const lineLast4 = String(l.last_four || l.ocr_last_four || '').trim();
      const matchesCard = Boolean(
        (lineCardId && myCardIds.has(lineCardId)) || (lineLast4 && myLast4s.has(lineLast4))
      );
      const matchesUploader = Boolean(
        String(l.uploaded_by_employee_id || l.employee_id || '') === empId
      );

      if (l.is_statement_row) {
        if (isClosedBatchLine) return false;
        if (l.reconciled_with_statement === true) return false;
        if (l.discrepancy_dismissed === true) return false;
        return matchesCard;
      }

      // Standalone receipt rejected by Admin
      if (l.admin_review_status === 'rejected') {
        return matchesCard || matchesUploader;
      }
      return false;
    });

    missing.sort((a, b) => {
      const aRej = Boolean(a.rejection_reason || a.admin_review_status === 'rejected') ? 1 : 0;
      const bRej = Boolean(b.rejection_reason || b.admin_review_status === 'rejected') ? 1 : 0;
      if (aRej !== bRej) return bRej - aRej;
      if (aRej && bRej) {
        const ra = String(a.rejected_at || '');
        const rb = String(b.rejected_at || '');
        if (ra !== rb) return rb.localeCompare(ra);
      }
      const aCoded = typeof window.isMissingLineCoded === 'function' ? (window.isMissingLineCoded(a) ? 1 : 0) : 0;
      const bCoded = typeof window.isMissingLineCoded === 'function' ? (window.isMissingLineCoded(b) ? 1 : 0) : 0;
      if (aCoded !== bCoded) return aCoded - bCoded;
      const da = String(a.post_date || a.ocr_post_date || '');
      const db = String(b.post_date || b.ocr_post_date || '');
      return db.localeCompare(da);
    });

    return missing;
  }

  function formatMissingAmt(val) {
    const num = Number(val);
    if (isNaN(num)) return '$0.00';
    const sign = num < 0 ? '-' : '';
    return `${sign}$${Math.abs(num).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  async function acknowledgeCloseoutAlertRemote(statementMonth, scope) {
    const sb = typeof supabaseClient !== 'undefined' ? supabaseClient : null;
    const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
    if (!sb || !token || !isAppOnline()) return { ok: false };
    try {
      const { data, error } = await sb.rpc('act_acknowledge_closeout_alert', {
        p_session_token: token,
        p_statement_month: statementMonth,
        p_scope: scope
      });
      if (error) return { ok: false, error: error.message };
      return data || { ok: false };
    } catch (err) {
      return { ok: false, error: err?.message || 'Network error' };
    }
  }

  async function fetchPendingCloseoutAlertsForUser() {
    const sb = typeof supabaseClient !== 'undefined' ? supabaseClient : null;
    const empId = getActiveEmployeeId();
    if (!sb || !empId || !isAppOnline()) return [];

    const nowIso = new Date().toISOString();
    const alerts = [];

    // 1. Employee 24-hour post-export alert (2 missing = diligent reminder; 3+ = consistent submission required)
    try {
      const empQueryRes = typeof window.fetchAllSupabaseRows === 'function'
        ? await window.fetchAllSupabaseRows('employee_monthly_missing_receipts', {
            select: '*',
            tieBreakerColumn: null,
            filter: (q) =>
              q
                .eq('employee_id', empId)
                .eq('month_closed', true)
                .gte('missing_count', 2)
                .lte('notify_after', nowIso)
                .is('employee_notified_at', null),
            orders: [{ column: 'statement_month', ascending: false }]
          })
        : await sb
            .from('employee_monthly_missing_receipts')
            .select('*')
            .eq('employee_id', empId)
            .eq('month_closed', true)
            .gte('missing_count', 2)
            .lte('notify_after', nowIso)
            .is('employee_notified_at', null)
            .order('statement_month', { ascending: false });

      if (!empQueryRes.error && Array.isArray(empQueryRes.data)) {
        empQueryRes.data.forEach((row) => {
          const ackKey = `emp::${empId}::${row.statement_month}`;
          if (!missingAlertState.sessionAckKeys.has(ackKey)) {
            alerts.push({ kind: 'closeout_employee', row, ackKey });
          }
        });
      }
    } catch (e) {}

    // 2. Admin 24-hour post-export alert for any individuals missing 3+ receipts in a closed month
    if (getEffectiveRole() === 'admin') {
      try {
        const closeoutRes = typeof window.fetchAllSupabaseRows === 'function'
          ? await window.fetchAllSupabaseRows('receipt_month_closeouts', {
              select: '*',
              tieBreakerColumn: 'statement_month',
              filter: (q) => q.lte('notify_after', nowIso),
              orders: [{ column: 'statement_month', ascending: false }]
            })
          : await sb
              .from('receipt_month_closeouts')
              .select('*')
              .lte('notify_after', nowIso)
              .order('statement_month', { ascending: false });

        if (!closeoutRes.error && Array.isArray(closeoutRes.data)) {
          const unackedMonths = closeoutRes.data.filter((c) => {
            const acked = Array.isArray(c.admin_acknowledged_ids)
              ? c.admin_acknowledged_ids.map(String)
              : [];
            const ackKey = `admin::${empId}::${c.statement_month}`;
            return !acked.includes(empId) && !missingAlertState.sessionAckKeys.has(ackKey);
          });

          if (unackedMonths.length > 0) {
            const monthList = unackedMonths.map((c) => c.statement_month);
            const MAX_OFFENDER_ROWS = 50000;
            const offendersRes = typeof window.fetchAllSupabaseRows === 'function'
              ? await window.fetchAllSupabaseRows('employee_monthly_missing_receipts', {
                  select: '*',
                  tieBreakerColumn: null,
                  maxRows: MAX_OFFENDER_ROWS,
                  filter: (q) => q.in('statement_month', monthList).gte('missing_count', 3),
                  orders: [
                    { column: 'statement_month', ascending: false },
                    { column: 'missing_count', ascending: false },
                    { column: 'employee_name', ascending: true },
                    { column: 'employee_id', ascending: true }
                  ]
                })
              : await sb
                  .from('employee_monthly_missing_receipts')
                  .select('*')
                  .in('statement_month', monthList)
                  .gte('missing_count', 3)
                  .order('missing_count', { ascending: false })
                  .order('employee_name', { ascending: true });

            if (!offendersRes.error && Array.isArray(offendersRes.data)) {
              const possiblyTruncated =
                typeof window.fetchAllSupabaseRows !== 'function'
                  ? offendersRes.data.length >= 1000
                  : offendersRes.data.length >= MAX_OFFENDER_ROWS;

              const byMonth = new Map();
              offendersRes.data.forEach((r) => {
                const arr = byMonth.get(r.statement_month) || [];
                arr.push(r);
                byMonth.set(r.statement_month, arr);
              });

              for (const closeout of unackedMonths) {
                const list = byMonth.get(closeout.statement_month) || [];
                const ackKey = `admin::${empId}::${closeout.statement_month}`;
                if (list.length > 0) {
                  alerts.push({
                    kind: 'closeout_admin',
                    closeout,
                    employees: list,
                    ackKey
                  });
                } else if (!possiblyTruncated) {
                  // Nobody had 3+ missing receipts in this closed month (verified non-truncated); mark acknowledged
                  missingAlertState.sessionAckKeys.add(ackKey);
                  acknowledgeCloseoutAlertRemote(closeout.statement_month, 'admin').catch(() => {});
                }
              }
            }
          }
        }
      } catch (e) {}
    }

    return alerts;
  }

  function showNextQueuedAlert() {
    if (!isUserSignedIn() || isAnyMandatoryReceiptAlertOpen()) return;
    const next = missingAlertState.queue.shift();
    if (!next) return;

    if (next.kind === 'open_missing') {
      showMissingReceiptModal(next.items);
    } else if (next.kind === 'closeout_employee') {
      showCloseoutEmployeeAlertModal(next.row, next.ackKey);
    } else if (next.kind === 'closeout_admin') {
      showCloseoutAdminAlertModal(next.closeout, next.employees, next.ackKey);
    }
  }

  const missingModalState = {
    items: [],
    drafts: new Map(),
    saving: false
  };

  function buildMissingDraftFromItem(item) {
    const isCustomJob = typeof window.isCustomEntryId === 'function' && window.isCustomEntryId(item.job_id);
    const customJobText = isCustomJob && typeof window.getCustomEntryText === 'function'
      ? window.getCustomEntryText(item.job_id)
      : '';
    const customCcText = typeof window.isCustomEntryId === 'function' && window.isCustomEntryId(item.cost_code_id)
      ? (typeof window.getCustomEntryText === 'function' ? window.getCustomEntryText(item.cost_code_id) : '')
      : '';
    const coded = isMissingDraftCoded({
      job_id: item.job_id || null,
      cost_code_id: item.cost_code_id || null,
      isNotListed: isCustomJob,
      customJobText,
      customCcText
    });
    return {
      id: item.id,
      job_id: item.job_id || null,
      cost_code_id: item.cost_code_id || null,
      equipment_number: item.equipment_number ? String(item.equipment_number).trim() : null,
      isNotListed: isCustomJob,
      customJobText,
      customCcText,
      expanded: !coded,
      dirty: false
    };
  }

  function isMissingDraftCoded(draft) {
    if (!draft) return false;
    if (draft.isNotListed) {
      return Boolean(String(draft.customJobText || '').trim() && String(draft.customCcText || '').trim());
    }
    return Boolean(draft.job_id && draft.cost_code_id);
  }

  function getMissingModalCodingStats() {
    const total = missingModalState.items.length;
    let coded = 0;
    let dirty = 0;
    missingModalState.items.forEach((item) => {
      const d = missingModalState.drafts.get(item.id);
      if (isMissingDraftCoded(d)) coded++;
      if (d && d.dirty) dirty++;
    });
    return { total, coded, uncoded: Math.max(0, total - coded), dirty };
  }

  function updateMissingModalFooterButtons() {
    const stats = getMissingModalCodingStats();
    const allCoded = stats.total > 0 && stats.uncoded === 0;
    const ackBtn = document.getElementById('actMissingReceiptAckBtn');
    const saveBtn = document.getElementById('actMissingReceiptSaveBtn');
    const progressEl = document.getElementById('actMissingReceiptProgress');
    const hintEl = document.getElementById('actMissingReceiptDismissHint');

    if (progressEl) {
      if (allCoded) {
        progressEl.className = 'px-3 py-2 rounded-xl bg-emerald-950/60 border border-emerald-500/45 text-emerald-200 text-[11px] font-bold flex items-center justify-between gap-2';
        progressEl.innerHTML = `<span>✓ All ${stats.total} charge${stats.total === 1 ? '' : 's'} coded with Job &amp; Cost Code</span><span class="font-mono">${stats.coded}/${stats.total}</span>`;
      } else {
        progressEl.className = 'px-3 py-2 rounded-xl bg-amber-950/55 border border-amber-500/45 text-amber-200 text-[11px] font-bold flex items-center justify-between gap-2';
        progressEl.innerHTML = `<span>Enter Job Name &amp; Cost Code for ${stats.uncoded} remaining charge${stats.uncoded === 1 ? '' : 's'}</span><span class="font-mono">${stats.coded}/${stats.total}</span>`;
      }
    }

    if (saveBtn) {
      const showSave = stats.dirty > 0 && !allCoded;
      saveBtn.classList.toggle('hidden', !showSave);
      saveBtn.disabled = missingModalState.saving;
      saveBtn.textContent = missingModalState.saving
        ? 'Saving Progress...'
        : `Save Coded Progress (${stats.dirty} updated)`;
    }

    if (ackBtn) {
      ackBtn.disabled = !allCoded || missingModalState.saving;
      if (missingModalState.saving) {
        ackBtn.textContent = 'Saving Job & Cost Codes...';
      } else if (stats.dirty > 0 && allCoded) {
        ackBtn.textContent = 'Save Job & Cost Codes & Dismiss';
      } else {
        ackBtn.textContent = 'Acknowledge & Dismiss';
      }
      ackBtn.className = allCoded && !missingModalState.saving
        ? 'w-full py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-white border border-emerald-500/60 font-bold text-xs transition cursor-pointer'
        : 'w-full py-2.5 px-4 rounded-xl bg-slate-900/80 text-slate-500 border border-slate-800 font-bold text-xs opacity-60 cursor-not-allowed';
    }

    if (hintEl) {
      hintEl.classList.toggle('hidden', allCoded);
      if (!allCoded) {
        hintEl.textContent = `Acknowledge & Dismiss unlocks once Job Name & Cost Code are entered for all ${stats.uncoded} remaining charge${stats.uncoded === 1 ? '' : 's'}.`;
      }
    }
  }

  async function saveMissingModalDraftsToState(showToastOnSave = false) {
    if (missingModalState.saving) return { ok: false, savedCount: 0 };
    const touched = [];

    missingModalState.items.forEach((item) => {
      const d = missingModalState.drafts.get(item.id);
      if (!d || !d.dirty) return;
      const liveItem = (typeof state !== 'undefined' && Array.isArray(state.statementLines))
        ? state.statementLines.find((s) => s && s.id === item.id)
        : item;
      if (!liveItem) return;

      if (d.isNotListed) {
        const cleanJob = String(d.customJobText || '').trim();
        const cleanCc = String(d.customCcText || '').trim();
        liveItem.job_id = typeof window.makeCustomEntryId === 'function' ? window.makeCustomEntryId(cleanJob) : (cleanJob || null);
        liveItem.cost_code_id = typeof window.makeCustomEntryId === 'function' ? window.makeCustomEntryId(cleanCc) : (cleanCc || null);
        liveItem.equipment_number = null;
      } else {
        liveItem.job_id = d.job_id || null;
        liveItem.cost_code_id = d.cost_code_id || null;
        const needsSub = Boolean(window.costCodeRequiresSubInput?.(liveItem.cost_code_id));
        liveItem.equipment_number = needsSub ? (String(d.equipment_number || '').trim() || null) : null;
      }

      if (typeof refreshItemStatus === 'function') refreshItemStatus(liveItem);
      touched.push(liveItem);
      d.dirty = false;
    });

    if (touched.length === 0) return { ok: true, savedCount: 0 };

    missingModalState.saving = true;
    updateMissingModalFooterButtons();
    try {
      const onlineNow = isAppOnline();
      if (!onlineNow || typeof persistBatchStatementLines !== 'function') {
        touched.forEach((line) => {
          if (typeof window.queueOfflineStatementCoding === 'function') {
            window.queueOfflineStatementCoding(line);
          }
        });
        if (typeof persistStateToIndexedDb === 'function') {
          await persistStateToIndexedDb();
        } else if (typeof saveState === 'function') {
          saveState();
        }
        if (typeof renderAll === 'function') renderAll();
        if (showToastOnSave && typeof showSimpleToast === 'function') {
          showSimpleToast(`Saved coding for ${touched.length} charge${touched.length === 1 ? '' : 's'} offline — will sync automatically`, false);
        }
        return { ok: true, offline: true, savedCount: touched.length };
      }

      const syncRes = await persistBatchStatementLines(touched, []);
      if (!syncRes || !syncRes.ok) {
        const failedSet = new Set(syncRes?.failedIds || []);
        touched.forEach((line) => {
          if (!failedSet.size || failedSet.has(line.id)) {
            if (typeof window.queueOfflineStatementCoding === 'function') {
              window.queueOfflineStatementCoding(line);
            }
          }
        });
        if (typeof persistStateToIndexedDb === 'function') {
          await persistStateToIndexedDb();
        }
        if (typeof renderAll === 'function') renderAll();
        if (showToastOnSave && typeof showSimpleToast === 'function') {
          showSimpleToast(`Saved coding locally (${touched.length} charge${touched.length === 1 ? '' : 's'}) — queued to retry cloud sync`, false);
        }
        return { ok: true, offline: true, savedCount: touched.length };
      }

      if (typeof renderAll === 'function') renderAll();
      if (showToastOnSave && typeof showSimpleToast === 'function') {
        showSimpleToast(`Saved Job & Cost Code for ${touched.length} charge${touched.length === 1 ? '' : 's'}`, false);
      }
      return { ok: true, offline: false, savedCount: touched.length };
    } finally {
      missingModalState.saving = false;
      updateMissingModalFooterButtons();
    }
  }

  function renderMissingReceiptModalList() {
    const listEl = document.getElementById('actMissingReceiptList');
    if (!listEl) return;

    const getJobLabel = (jobId) => {
      if (!jobId) return '';
      const j = typeof findJobAnywhere === 'function' ? findJobAnywhere(jobId) : null;
      return j ? j.name : String(jobId);
    };
    const getCcLabel = (ccId) => {
      if (!ccId) return '';
      const c = typeof findCostCodeAnywhere === 'function' ? findCostCodeAnywhere(ccId) : null;
      if (!c) return String(ccId);
      if (c.isCustom) return c.name || '';
      if (typeof window.formatCostCodeLabel === 'function') return window.formatCostCodeLabel(c);
      return c.sage_cost_code ? `${c.sage_cost_code} — ${c.name || ''}` : (c.name || '');
    };

    listEl.innerHTML = missingModalState.items
      .map((item) => {
        const draft = missingModalState.drafts.get(item.id) || buildMissingDraftFromItem(item);
        const vendor = item.vendor || item.ocr_vendor || 'Unknown Vendor';
        const date = item.post_date || item.ocr_post_date || 'No Date';
        const last4 = item.last_four || item.ocr_last_four || '----';
        const amtNum = Number(item.amount ?? item.ocr_amount ?? 0);
        const amt = formatMissingAmt(amtNum);
        const isRefund = !isNaN(amtNum) && amtNum < 0;
        const isRejected = Boolean(item.rejection_reason || item.admin_review_status === 'rejected');
        const coded = isMissingDraftCoded(draft);
        const safeId = esc(item.id);

        const jobOptions = typeof window.buildReceiptJobOptionsHtml === 'function'
          ? window.buildReceiptJobOptionsHtml(draft.isNotListed ? '' : (draft.job_id || ''), {
              isNotListedSelected: draft.isNotListed,
              emptyLabel: '-- Select Job Name (Required) --',
              extraJob: (!draft.isNotListed && draft.job_id && typeof findJobAnywhere === 'function')
                ? findJobAnywhere(draft.job_id)
                : null
            })
          : `<option value="">-- Select Job Name (Required) --</option>`;

        const jobCodes = (!draft.isNotListed && draft.job_id && typeof getCostCodesForJob === 'function')
          ? getCostCodesForJob(draft.job_id)
          : [];
        const ccOptions = (!draft.isNotListed && draft.job_id)
          ? (typeof window.buildGroupedCostCodeOptionsHtml === 'function'
              ? window.buildGroupedCostCodeOptionsHtml(jobCodes, draft.cost_code_id || '', {
                  emptyLabel: `-- Select Cost Code (${jobCodes.length} available) --`,
                  includeHistoricalInactive: false
                })
              : `<option value="">-- Select Cost Code --</option>`)
          : `<option value="">-- Select a Job Name First --</option>`;

        const showEquipSubInput = !draft.isNotListed && (
          Boolean(window.costCodeRequiresSubInput?.(draft.cost_code_id)) ||
          Boolean(draft.equipment_number)
        );
        const equipPlaceholder = window.getCostCodeSubInputPlaceholder?.(draft.cost_code_id) || 'Equipment Number';

        const summaryJob = draft.isNotListed ? draft.customJobText : getJobLabel(draft.job_id);
        const summaryCc = draft.isNotListed ? draft.customCcText : getCcLabel(draft.cost_code_id);

        const borderClass = isRejected
          ? 'border-red-500/75 bg-red-950/25'
          : (coded ? 'border-emerald-500/45 bg-slate-950' : 'border-red-500/40 bg-slate-950');

        return `
          <div class="p-3 rounded-xl border ${borderClass} space-y-2.5" data-missing-item-id="${safeId}">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0 flex-1">
                <div class="font-bold text-white truncate">${esc(vendor)}</div>
                <div class="text-[11px] text-slate-400 font-mono mt-0.5">${esc(date)} • Card •••• ${esc(last4)}${isRefund ? ' • Refund' : ''}</div>
              </div>
              <div class="text-right shrink-0">
                <div class="font-mono font-extrabold ${isRefund ? 'text-sky-300' : 'text-red-300'} text-xs">${esc(amt)}</div>
                <span class="inline-block mt-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold ${coded ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40' : 'bg-amber-500/20 text-amber-200 border border-amber-500/40'}">
                  ${coded ? '✓ Coded' : 'Job & Code Needed'}
                </span>
              </div>
            </div>

            ${isRejected ? `
              <div class="p-2.5 rounded-lg bg-red-950/90 border border-red-500/70 text-red-100 text-[11px] space-y-0.5">
                <div class="font-extrabold text-red-300 uppercase tracking-wider text-[10px]">
                  ⚠ Previous Receipt Rejected${item.rejected_by ? ` by ${esc(item.rejected_by)}` : ''}
                </div>
                <div class="font-semibold leading-snug">"${esc(item.rejection_reason || 'Please submit a clearer photo of the receipt.')}"</div>
                <div class="text-[10px] text-red-200/80">Please upload a replacement photo showing the full receipt.</div>
              </div>
            ` : ''}

            ${coded && !draft.expanded ? `
              <div class="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-emerald-950/40 border border-emerald-500/35 text-[11px]">
                <div class="min-w-0 truncate text-emerald-200 font-semibold">
                  ${esc(summaryJob)} <span class="text-slate-500">•</span> <span class="text-indigo-200">${esc(summaryCc)}</span>${draft.equipment_number ? ` <span class="text-sky-300 font-mono">• Equip: ${esc(draft.equipment_number)}</span>` : ''}
                </div>
                <button type="button" data-missing-action="toggle-edit" data-item-id="${safeId}"
                  class="px-2 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-[10px] shrink-0">
                  Edit
                </button>
              </div>
            ` : `
              <div class="space-y-2 pt-1 border-t border-slate-800/80">
                <div>
                  <label class="block text-[11px] font-bold text-slate-300 mb-1">Job Name <span class="text-red-400">*</span></label>
                  <select data-missing-field="job" data-item-id="${safeId}"
                    class="w-full bg-slate-900 border ${draft.job_id || draft.isNotListed ? 'border-slate-700 text-white' : 'border-amber-500/70 text-amber-100'} rounded-lg px-2.5 py-2 text-xs font-semibold">
                    ${jobOptions}
                  </select>
                  ${draft.isNotListed ? `
                    <input type="text" data-missing-field="custom_job" data-item-id="${safeId}" value="${esc(draft.customJobText)}" placeholder="Enter Job Name..."
                      class="mt-1.5 w-full bg-slate-900 border ${String(draft.customJobText || '').trim() ? 'border-emerald-500/60 text-white' : 'border-amber-500/70 text-amber-100'} rounded-lg px-2.5 py-2 text-xs font-semibold focus:outline-none focus:border-emerald-400" />
                  ` : ''}
                </div>

                <div>
                  <label class="block text-[11px] font-bold text-slate-300 mb-1">Cost Code <span class="text-red-400">*</span></label>
                  ${draft.isNotListed ? `
                    <input type="text" data-missing-field="custom_cc" data-item-id="${safeId}" value="${esc(draft.customCcText)}" placeholder="Enter Cost Code..."
                      class="w-full bg-slate-900 border ${String(draft.customCcText || '').trim() ? 'border-emerald-500/60 text-white' : 'border-amber-500/70 text-amber-100'} rounded-lg px-2.5 py-2 text-xs font-semibold focus:outline-none focus:border-emerald-400" />
                  ` : `
                    <select data-missing-field="cost_code" data-item-id="${safeId}"
                      class="w-full bg-slate-900 border ${draft.cost_code_id ? 'border-slate-700 text-white' : 'border-amber-500/70 text-amber-100'} rounded-lg px-2.5 py-2 text-xs font-semibold">
                      ${ccOptions}
                    </select>
                  `}
                  ${showEquipSubInput ? `
                    <input type="text" data-missing-field="equipment" data-item-id="${safeId}" value="${esc(draft.equipment_number || '')}" placeholder="${esc(equipPlaceholder)}"
                      class="mt-1.5 w-full bg-slate-900 border border-sky-500/50 rounded-lg px-2.5 py-2 text-xs text-white placeholder-slate-400 font-semibold focus:outline-none focus:border-sky-400" />
                  ` : ''}
                </div>
              </div>
            `}
          </div>
        `;
      })
      .join('');

    updateMissingModalFooterButtons();
  }

  function ensureMissingReceiptModal() {
    let modal = document.getElementById('actMissingReceiptModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'actMissingReceiptModal';
    modal.setAttribute('role', 'alertdialog');
    modal.setAttribute('aria-modal', 'true');
    modal.className =
      'hidden fixed inset-0 z-[98] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3';

    modal.innerHTML = `
      <div class="w-full max-w-lg rounded-2xl bg-slate-900 border-2 border-red-500/80 shadow-2xl overflow-hidden text-slate-100 flex flex-col max-h-[90vh] max-h-[90dvh]">
        <div class="px-4 py-3.5 bg-red-950/85 border-b border-red-500/40 flex items-center justify-between gap-2 shrink-0">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="w-2.5 h-2.5 rounded-full bg-red-400 shrink-0"></span>
            <h3 class="text-sm font-extrabold text-red-100 truncate">Missing Receipts &amp; Job Coding</h3>
          </div>
          <span id="actMissingReceiptCountBadge"
            class="px-2 py-0.5 rounded-md bg-red-600 text-white text-[11px] font-extrabold font-mono shrink-0">0</span>
        </div>

        <div class="p-4 space-y-3 overflow-y-auto custom-scroll min-h-0 flex-1 text-xs">
          <p id="actMissingReceiptLead" class="text-slate-200 leading-relaxed font-medium"></p>
          <div id="actMissingReceiptProgress"></div>
          <div id="actMissingReceiptList" class="space-y-2.5"></div>
        </div>

        <div class="p-3.5 bg-slate-950/85 border-t border-slate-800 space-y-2 shrink-0">
          <button id="actMissingReceiptGoBtn" type="button"
            class="w-full py-3 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.99] text-white font-extrabold text-xs shadow transition">
            📷 Upload Missing Receipts Now
          </button>
          <button id="actMissingReceiptSaveBtn" type="button"
            class="hidden w-full py-2.5 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-extrabold text-xs shadow transition">
            Save Coded Progress
          </button>
          <button id="actMissingReceiptAckBtn" type="button" disabled
            class="w-full py-2.5 px-4 rounded-xl bg-slate-900/80 text-slate-500 border border-slate-800 font-bold text-xs opacity-60 cursor-not-allowed">
            Acknowledge &amp; Dismiss
          </button>
          <p id="actMissingReceiptDismissHint" class="text-[10px] text-amber-300/90 text-center leading-snug"></p>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    const listEl = document.getElementById('actMissingReceiptList');
    if (listEl) {
      listEl.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('[data-missing-action="toggle-edit"]');
        if (!btn) return;
        const itemId = btn.getAttribute('data-item-id');
        const draft = missingModalState.drafts.get(itemId);
        if (!draft) return;
        draft.expanded = true;
        renderMissingReceiptModalList();
      });

      listEl.addEventListener('change', (e) => {
        const el = e.target;
        const field = el?.getAttribute?.('data-missing-field');
        const itemId = el?.getAttribute?.('data-item-id');
        if (!field || !itemId) return;
        const draft = missingModalState.drafts.get(itemId);
        if (!draft) return;

        if (field === 'job') {
          const val = el.value || '';
          if (val === window.NOT_LISTED_JOB_ID) {
            draft.isNotListed = true;
            draft.job_id = null;
            draft.cost_code_id = null;
            draft.equipment_number = null;
          } else {
            draft.isNotListed = false;
            draft.customJobText = '';
            draft.customCcText = '';
            draft.job_id = val || null;
            const validCodes = (draft.job_id && typeof getCostCodesForJob === 'function')
              ? getCostCodesForJob(draft.job_id)
              : [];
            if (draft.cost_code_id && !validCodes.some((c) => c.id === draft.cost_code_id)) {
              draft.cost_code_id = null;
              draft.equipment_number = null;
            }
          }
          draft.dirty = true;
          renderMissingReceiptModalList();
        } else if (field === 'cost_code') {
          draft.cost_code_id = el.value || null;
          if (!window.costCodeRequiresSubInput?.(draft.cost_code_id)) {
            draft.equipment_number = null;
          }
          draft.dirty = true;
          renderMissingReceiptModalList();
        }
      });

      listEl.addEventListener('input', (e) => {
        const el = e.target;
        const field = el?.getAttribute?.('data-missing-field');
        const itemId = el?.getAttribute?.('data-item-id');
        if (!field || !itemId) return;
        const draft = missingModalState.drafts.get(itemId);
        if (!draft) return;

        if (field === 'custom_job') {
          draft.customJobText = el.value || '';
          draft.dirty = true;
          el.className = `mt-1.5 w-full bg-slate-900 border ${draft.customJobText.trim() ? 'border-emerald-500/60 text-white' : 'border-amber-500/70 text-amber-100'} rounded-lg px-2.5 py-2 text-xs font-semibold focus:outline-none focus:border-emerald-400`;
          updateMissingModalFooterButtons();
        } else if (field === 'custom_cc') {
          draft.customCcText = el.value || '';
          draft.dirty = true;
          el.className = `w-full bg-slate-900 border ${draft.customCcText.trim() ? 'border-emerald-500/60 text-white' : 'border-amber-500/70 text-amber-100'} rounded-lg px-2.5 py-2 text-xs font-semibold focus:outline-none focus:border-emerald-400`;
          updateMissingModalFooterButtons();
        } else if (field === 'equipment') {
          draft.equipment_number = el.value || '';
          draft.dirty = true;
          updateMissingModalFooterButtons();
        }
      });
    }

    document.getElementById('actMissingReceiptSaveBtn').addEventListener('click', async () => {
      await saveMissingModalDraftsToState(true);
      renderMissingReceiptModalList();
    });

    document.getElementById('actMissingReceiptAckBtn').addEventListener('click', async () => {
      const stats = getMissingModalCodingStats();
      if (stats.uncoded > 0 || missingModalState.saving) return;
      if (stats.dirty > 0) {
        await saveMissingModalDraftsToState(true);
      }
      markMissingReceiptShownForCurrentHalfDay();
      modal.classList.add('hidden');
      setTimeout(showNextQueuedAlert, 120);
    });

    document.getElementById('actMissingReceiptGoBtn').addEventListener('click', async () => {
      const stats = getMissingModalCodingStats();
      if (stats.dirty > 0 && !missingModalState.saving) {
        await saveMissingModalDraftsToState(false);
      }
      markMissingReceiptShownForCurrentHalfDay();
      modal.classList.add('hidden');
      missingAlertState.queue = [];
      window.ACTBlueprints?.close?.();
      window.ACTCalendar?.close?.();
      window.ACTDocuments?.close?.();
      window.ACTCalc?.close?.();
      window.ACTTimekeeping?.close?.();

      if (getEffectiveRole() === 'admin' && typeof window.openMyPersonalCardView === 'function') {
        window.openMyPersonalCardView();
      } else if (typeof window.selectMenuFeature === 'function') {
        window.selectMenuFeature('receipts');
      }
    });

    return modal;
  }

  const MISSING_RECEIPT_WINDOW_KEY = 'act_missing_receipt_halfday_v1';
  const MISSING_RECEIPT_LAST_SHOWN_AT_PREFIX = 'act_missing_receipt_shown_at_v1::';

  function getMissingReceiptHalfDaySlotKey() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    const half = now.getHours() < 12 ? 'am' : 'pm';
    const empId = String(getActiveEmployeeId() || getEffectiveRole() || 'user');
    return `${empId}::${y}-${m}-${d}::${half}`;
  }

  function getMissingReceiptLastShownAtMs() {
    const empId = String(getActiveEmployeeId() || getEffectiveRole() || 'user');
    try {
      const raw = localStorage.getItem(MISSING_RECEIPT_LAST_SHOWN_AT_PREFIX + empId);
      const parsed = raw ? Number(raw) : 0;
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } catch (_) {}
    return Number(missingAlertState.lastShownAtMs || 0);
  }

  function hasNewerRejectionThanLastShown(missingItems) {
    if (!Array.isArray(missingItems) || missingItems.length === 0) return false;
    const lastShownAt = getMissingReceiptLastShownAtMs();
    return missingItems.some((item) => {
      if (!item || !item.rejected_at) return false;
      const rejMs = Date.parse(item.rejected_at);
      return Number.isFinite(rejMs) && rejMs > lastShownAt;
    });
  }

  function shouldShowMissingReceiptForCurrentHalfDay(missingItems = []) {
    if (hasNewerRejectionThanLastShown(missingItems)) return true;
    const slotKey = getMissingReceiptHalfDaySlotKey();
    try {
      const lastSlot = localStorage.getItem(MISSING_RECEIPT_WINDOW_KEY);
      return lastSlot !== slotKey;
    } catch (_) {
      return missingAlertState.lastHalfDaySlot !== slotKey;
    }
  }

  function markMissingReceiptShownForCurrentHalfDay() {
    const slotKey = getMissingReceiptHalfDaySlotKey();
    const nowMs = Date.now();
    const empId = String(getActiveEmployeeId() || getEffectiveRole() || 'user');
    missingAlertState.lastHalfDaySlot = slotKey;
    missingAlertState.lastShownAtMs = nowMs;
    try {
      localStorage.setItem(MISSING_RECEIPT_WINDOW_KEY, slotKey);
      localStorage.setItem(MISSING_RECEIPT_LAST_SHOWN_AT_PREFIX + empId, String(nowMs));
    } catch (_) {}
  }

  function showMissingReceiptModal(missingItems) {
    if (!Array.isArray(missingItems) || missingItems.length === 0) return false;
    if (!isUserSignedIn()) return false;
    markMissingReceiptShownForCurrentHalfDay();

    const modal = ensureMissingReceiptModal();
    missingModalState.items = missingItems.slice();
    missingModalState.drafts = new Map();
    missingItems.forEach((item) => {
      missingModalState.drafts.set(item.id, buildMissingDraftFromItem(item));
    });

    const count = missingItems.length;
    const rejectedCount = missingItems.filter((i) => Boolean(i.rejection_reason || i.admin_review_status === 'rejected')).length;
    const totalAmt = missingItems.reduce((sum, item) => {
      const n = Number(item.amount ?? item.ocr_amount ?? 0);
      return sum + (isNaN(n) ? 0 : n);
    }, 0);

    const badge = document.getElementById('actMissingReceiptCountBadge');
    const lead = document.getElementById('actMissingReceiptLead');

    if (badge) {
      badge.textContent = rejectedCount > 0 ? `${count} Needed • ${rejectedCount} Rejected` : `${count} Missing`;
    }
    if (lead) {
      const rejNote = rejectedCount > 0
        ? ` <strong class="text-red-300">(${rejectedCount} previously rejected by Admin — see reason below)</strong>.`
        : '';
      lead.innerHTML = `You have <strong class="text-red-300">${count} credit card charge${count === 1 ? '' : 's'}</strong> (${esc(formatMissingAmt(totalAmt))}) missing a receipt photo${rejNote} Please enter the <strong>Job Name</strong> and <strong>Cost Code</strong> for each purchase below to keep job records accurate — even if you upload the photo later.`;
    }

    renderMissingReceiptModalList();
    modal.classList.remove('hidden');
    return true;
  }

  function ensureCloseoutEmployeeAlertModal() {
    let modal = document.getElementById('actCloseoutEmployeeAlertModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'actCloseoutEmployeeAlertModal';
    modal.setAttribute('role', 'alertdialog');
    modal.setAttribute('aria-modal', 'true');
    modal.className =
      'hidden fixed inset-0 z-[98] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3';

    modal.innerHTML = `
      <div id="actCloseoutEmpCard" class="w-full max-w-md rounded-2xl bg-slate-900 border-2 border-amber-500/80 shadow-2xl overflow-hidden text-slate-100 flex flex-col max-h-[88dvh]">
        <div id="actCloseoutEmpHeader" class="px-4 py-3.5 bg-amber-950/85 border-b border-amber-500/40 flex items-center justify-between gap-2 shrink-0">
          <div class="flex items-center gap-2.5 min-w-0">
            <span id="actCloseoutEmpDot" class="w-2.5 h-2.5 rounded-full bg-amber-400 shrink-0"></span>
            <h3 id="actCloseoutEmpTitle" class="text-sm font-extrabold text-amber-100 truncate">Monthly Statement Receipt Summary</h3>
          </div>
          <span id="actCloseoutEmpBadge" class="px-2 py-0.5 rounded-md bg-amber-500 text-slate-950 text-[11px] font-extrabold font-mono shrink-0">0 Missing</span>
        </div>

        <div class="p-4 space-y-3 overflow-y-auto custom-scroll min-h-0 flex-1 text-xs">
          <p id="actCloseoutEmpMessage" class="text-slate-200 leading-relaxed font-medium"></p>
          <div id="actCloseoutEmpItems" class="space-y-1.5"></div>
        </div>

        <div class="p-3.5 bg-slate-950/80 border-t border-slate-800 space-y-2 shrink-0">
          <button id="actCloseoutEmpPolicyBtn" type="button"
            class="w-full py-3 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-white font-extrabold text-xs shadow transition">
            📄 View My Signed Credit Card Policy
          </button>
          <button id="actCloseoutEmpAckBtn" type="button"
            class="w-full py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold text-xs transition">
            Acknowledge &amp; Dismiss
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    return modal;
  }

  function showCloseoutEmployeeAlertModal(row, ackKey) {
    if (!row || !isUserSignedIn()) return;
    const modal = ensureCloseoutEmployeeAlertModal();

    const count = Number(row.missing_count) || 0;
    const isThreePlus = count >= 3;
    const monthLabel = formatMonthLabelSafe(row.statement_month);
    const totalAmt = formatMissingAmt(row.missing_total || 0);
    const items = Array.isArray(row.missing_items) ? row.missing_items : [];

    const card = document.getElementById('actCloseoutEmpCard');
    const header = document.getElementById('actCloseoutEmpHeader');
    const dot = document.getElementById('actCloseoutEmpDot');
    const title = document.getElementById('actCloseoutEmpTitle');
    const badge = document.getElementById('actCloseoutEmpBadge');
    const msgEl = document.getElementById('actCloseoutEmpMessage');
    const listEl = document.getElementById('actCloseoutEmpItems');
    const policyBtn = document.getElementById('actCloseoutEmpPolicyBtn');
    const ackBtn = document.getElementById('actCloseoutEmpAckBtn');

    if (isThreePlus) {
      card.className = 'w-full max-w-md rounded-2xl bg-slate-900 border-2 border-red-500/85 shadow-2xl overflow-hidden text-slate-100 flex flex-col max-h-[88dvh]';
      header.className = 'px-4 py-3.5 bg-red-950/90 border-b border-red-500/45 flex items-center justify-between gap-2 shrink-0';
      dot.className = 'w-2.5 h-2.5 rounded-full bg-red-400 shrink-0';
      title.className = 'text-sm font-extrabold text-red-100 truncate';
      title.textContent = `${monthLabel} — Receipt Compliance Notice`;
      badge.className = 'px-2 py-0.5 rounded-md bg-red-600 text-white text-[11px] font-extrabold font-mono shrink-0';
      badge.textContent = `${count} Missing`;
      msgEl.innerHTML = `
        You were missing <strong class="text-red-300">${count} receipts</strong> (${esc(totalAmt)}) on the closed <strong>${esc(monthLabel)}</strong> credit card statement.
        <br /><br />
        <strong class="text-red-200">Receipts must be turned in consistently.</strong> Please review your signed Credit Card Policy below for company requirements.
      `;
    } else {
      card.className = 'w-full max-w-md rounded-2xl bg-slate-900 border-2 border-amber-500/80 shadow-2xl overflow-hidden text-slate-100 flex flex-col max-h-[88dvh]';
      header.className = 'px-4 py-3.5 bg-amber-950/85 border-b border-amber-500/40 flex items-center justify-between gap-2 shrink-0';
      dot.className = 'w-2.5 h-2.5 rounded-full bg-amber-400 shrink-0';
      title.className = 'text-sm font-extrabold text-amber-100 truncate';
      title.textContent = `${monthLabel} — Missing Receipts Summary`;
      badge.className = 'px-2 py-0.5 rounded-md bg-amber-500 text-slate-950 text-[11px] font-extrabold font-mono shrink-0';
      badge.textContent = `${count} Missing`;
      msgEl.innerHTML = `
        You were missing <strong class="text-amber-300">${count} receipts</strong> (${esc(totalAmt)}) on the closed <strong>${esc(monthLabel)}</strong> credit card statement.
        <br /><br />
        Please be diligent in your receipt submission going forward. You can review your personal signed Credit Card Policy below.
      `;
    }

    listEl.innerHTML = items
      .map((it) => `
        <div class="p-2 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="font-bold text-white truncate">${esc(it.vendor || 'Unknown Vendor')}</div>
            <div class="text-[11px] text-slate-400 font-mono">${esc(it.date || 'No Date')}</div>
          </div>
          <div class="font-mono font-bold ${isThreePlus ? 'text-red-300' : 'text-amber-300'} text-xs shrink-0">${esc(formatMissingAmt(it.amount || 0))}</div>
        </div>
      `)
      .join('');

    policyBtn.onclick = async () => {
      policyBtn.disabled = true;
      const origTxt = policyBtn.textContent;
      policyBtn.textContent = 'Opening Credit Card Policy...';
      try {
        if (window.ACTDocuments && typeof window.ACTDocuments.openEmployeeCreditCardPolicy === 'function') {
          await window.ACTDocuments.openEmployeeCreditCardPolicy(getActiveEmployeeId());
        } else if (typeof showSimpleToast === 'function') {
          showSimpleToast('Open Company Docs from the menu to view your Credit Card Policy.', true);
        }
      } finally {
        policyBtn.disabled = false;
        policyBtn.textContent = origTxt;
      }
    };

    ackBtn.disabled = false;
    ackBtn.textContent = 'Acknowledge & Dismiss';
    ackBtn.onclick = async () => {
      ackBtn.disabled = true;
      ackBtn.textContent = 'Saving...';
      missingAlertState.sessionAckKeys.add(ackKey);
      await acknowledgeCloseoutAlertRemote(row.statement_month, 'employee');
      modal.classList.add('hidden');
      setTimeout(showNextQueuedAlert, 120);
    };

    modal.classList.remove('hidden');
  }

  function ensureCloseoutAdminAlertModal() {
    let modal = document.getElementById('actCloseoutAdminAlertModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'actCloseoutAdminAlertModal';
    modal.setAttribute('role', 'alertdialog');
    modal.setAttribute('aria-modal', 'true');
    modal.className =
      'hidden fixed inset-0 z-[98] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3';

    modal.innerHTML = `
      <div class="w-full max-w-md rounded-2xl bg-slate-900 border-2 border-rose-500/85 shadow-2xl overflow-hidden text-slate-100 flex flex-col max-h-[88dvh]">
        <div class="px-4 py-3.5 bg-rose-950/90 border-b border-rose-500/45 flex items-center justify-between gap-2 shrink-0">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="w-2.5 h-2.5 rounded-full bg-rose-400 shrink-0"></span>
            <h3 id="actCloseoutAdminTitle" class="text-sm font-extrabold text-rose-100 truncate">Admin Alert — 3+ Missing Receipts</h3>
          </div>
          <span id="actCloseoutAdminBadge" class="px-2 py-0.5 rounded-md bg-rose-600 text-white text-[11px] font-extrabold font-mono shrink-0">0</span>
        </div>

        <div class="p-4 space-y-3 overflow-y-auto custom-scroll min-h-0 flex-1 text-xs">
          <p id="actCloseoutAdminLead" class="text-slate-200 leading-relaxed font-medium"></p>
          <div id="actCloseoutAdminList" class="space-y-2"></div>
        </div>

        <div class="p-3.5 bg-slate-950/80 border-t border-slate-800 space-y-2 shrink-0">
          <button id="actCloseoutAdminAckBtn" type="button"
            class="w-full py-3 px-4 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-extrabold text-xs shadow transition">
            Acknowledge Admin Notice
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    return modal;
  }

  function showCloseoutAdminAlertModal(closeout, employees, ackKey) {
    if (!closeout || !Array.isArray(employees) || employees.length === 0 || !isUserSignedIn()) return;
    const modal = ensureCloseoutAdminAlertModal();

    const monthLabel = formatMonthLabelSafe(closeout.statement_month);
    const title = document.getElementById('actCloseoutAdminTitle');
    const badge = document.getElementById('actCloseoutAdminBadge');
    const lead = document.getElementById('actCloseoutAdminLead');
    const listEl = document.getElementById('actCloseoutAdminList');
    const ackBtn = document.getElementById('actCloseoutAdminAckBtn');

    if (title) title.textContent = `Admin Alert — ${monthLabel}`;
    if (badge) badge.textContent = `${employees.length} Cardholder${employees.length === 1 ? '' : 's'}`;
    if (lead) {
      lead.innerHTML = `The following cardholder${employees.length === 1 ? '' : 's'} had <strong class="text-rose-300">3 or more missing receipts</strong> in the closed <strong>${esc(monthLabel)}</strong> monthly export:`;
    }

    if (listEl) {
      listEl.innerHTML = employees
        .map((e) => `
          <div class="p-3 rounded-xl bg-slate-950 border border-rose-500/40 flex items-center justify-between gap-2">
            <div class="min-w-0 flex-1">
              <div class="font-bold text-white truncate">${esc(e.employee_name || e.employee_id)}</div>
              <div class="text-[11px] text-slate-400 font-mono mt-0.5">
                ${e.card_last_four ? `Card •••• ${esc(e.card_last_four)} • ` : ''}${Number(e.total_charges_count || 0)} total charges • ${esc(formatMissingAmt(e.missing_total || 0))} missing
              </div>
            </div>
            <span class="px-2 py-1 rounded-lg bg-rose-600/25 border border-rose-500/50 text-rose-200 font-mono font-extrabold text-xs shrink-0">
              ${Number(e.missing_count || 0)} Missing
            </span>
          </div>
        `)
        .join('');
    }

    ackBtn.disabled = false;
    ackBtn.textContent = 'Acknowledge Admin Notice';
    ackBtn.onclick = async () => {
      ackBtn.disabled = true;
      ackBtn.textContent = 'Saving...';
      missingAlertState.sessionAckKeys.add(ackKey);
      await acknowledgeCloseoutAlertRemote(closeout.statement_month, 'admin');
      modal.classList.add('hidden');
      setTimeout(showNextQueuedAlert, 120);
    };

    modal.classList.remove('hidden');
  }

  async function checkMissingReceiptsOnOpen(reason = 'open') {
    if (missingAlertState.checkInFlight) return;
    if (!isUserSignedIn() || isAnyMandatoryReceiptAlertOpen()) return;

    // Never interrupt an active receipt upload or camera return
    if (reason === 'resume' || reason === 'live_sync') {
      const inspectionOpen = !document.getElementById('crewInspectionBox')?.classList.contains('hidden');
      const recentCameraReturn = Date.now() - missingAlertState.lastFilePickerAt < 120000;
      if (inspectionOpen || recentCameraReturn) return;
    }

    missingAlertState.checkInFlight = true;
    try {
      if (window._actBootReadyPromise && typeof window._actBootReadyPromise.then === 'function') {
        await window._actBootReadyPromise.catch(() => {});
      }

      const activeEmpId = getActiveEmployeeId();
      const needsReceiptsResumeSync =
        getEffectiveRole() === 'admin' ||
        (typeof state !== 'undefined' &&
          Array.isArray(state?.cards) &&
          state.cards.some((c) => c && String(c.assigned_employee_id || c.employee_id || '') === activeEmpId));

      const raceAlertNet = (promise, ms = 3500, fallback = null) => {
        let t = null;
        return Promise.race([
          promise,
          new Promise((resolve) => { t = setTimeout(() => resolve(fallback), ms); })
        ]).finally(() => { if (t) clearTimeout(t); });
      };

      if (
        reason === 'resume' &&
        needsReceiptsResumeSync &&
        isAppOnline() &&
        typeof window.pullFromSupabase === 'function' &&
        Date.now() - missingAlertState.lastRemoteRefreshAt > 120000
      ) {
        missingAlertState.lastRemoteRefreshAt = Date.now();
        await raceAlertNet(window.pullFromSupabase(false).catch(() => {}), 3500, null);
      }

      if (!isUserSignedIn() || isAnyMandatoryReceiptAlertOpen()) return;

      const queue = [];

      const openMissing = getMissingReceiptsForCurrentUser();
      const shouldPromptMissing = reason === 'live_sync'
        ? hasNewerRejectionThanLastShown(openMissing)
        : shouldShowMissingReceiptForCurrentHalfDay(openMissing);
      if (openMissing.length > 0 && shouldPromptMissing) {
        queue.push({ kind: 'open_missing', items: openMissing });
      }

      if (reason !== 'live_sync') {
        const closeoutAlerts = await raceAlertNet(
          fetchPendingCloseoutAlertsForUser().catch(() => []),
          3500,
          []
        );
        if (Array.isArray(closeoutAlerts) && closeoutAlerts.length > 0) {
          queue.push(...closeoutAlerts);
        }
      }

      if (queue.length > 0) {
        missingAlertState.queue = queue;
        showNextQueuedAlert();
      }
    } finally {
      missingAlertState.checkInFlight = false;
    }
  }

  function installMissingReceiptTriggers() {
    document.addEventListener(
      'click',
      (e) => {
        const inp = e.target?.closest?.('#cameraInput, #singleFileInput, #captureButtonsGrid button');
        if (inp) missingAlertState.lastFilePickerAt = Date.now();
      },
      true
    );

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        missingAlertState.lastHiddenAt = Date.now();
        return;
      }
      if (document.visibilityState === 'visible') {
        if (!isUserSignedIn() || isAnyMandatoryReceiptAlertOpen()) return;
        const hiddenForMs = missingAlertState.lastHiddenAt ? Date.now() - missingAlertState.lastHiddenAt : 0;
        if (hiddenForMs >= 1500) {
          checkMissingReceiptsOnOpen('resume');
        }
      }
    });
  }

  // =========================================================================
  // 8. UNIFIED SHELL HOOKS, EXPORTS & BOOT
  // =========================================================================
  function syncShellUi() {
    applyStandalonePlatformClasses();
    ensureSidebarThemeToggle();
    ensureFeaturesEditControls();
    upgradeDrawerIcons();
    applySavedFeatureOrder();
    syncLoginScreenInputsEnabled();
    if (!tb.mounted) applyTopBarUpgrade();
    else renderTopBarUserChip();
    syncNavUserChange();
  }

  function installShellHooks() {
    const prevRefreshRole = window.refreshRoleUiVisibility;
    if (typeof prevRefreshRole === 'function') {
      window.refreshRoleUiVisibility = function () {
        const res = prevRefreshRole.apply(this, arguments);
        syncShellUi();
        return res;
      };
    }

    const prevUpdateTopBar = window.updateTopBarIndicators;
    if (typeof prevUpdateTopBar === 'function') {
      window.updateTopBarIndicators = function () {
        const res = prevUpdateTopBar.apply(this, arguments);
        syncShellUi();
        return res;
      };
    }

    const prevRenderAll = window.renderAll;
    if (typeof prevRenderAll === 'function') {
      window.renderAll = function () {
        const res = prevRenderAll.apply(this, arguments);
        if (!tb.mounted) applyTopBarUpgrade();
        else renderTopBarUserChip();
        applySavedFeatureOrder();
        return res;
      };
    }

    const prevOpenMenu = window.openSideMenu;
    if (typeof prevOpenMenu === 'function') {
      window.openSideMenu = function () {
        closeTopBarPopover();
        ensureFeaturesEditControls();
        upgradeDrawerIcons();
        applySavedFeatureOrder();
        return prevOpenMenu.apply(this, arguments);
      };
    }

    const prevCloseMenu = window.closeSideMenu;
    if (typeof prevCloseMenu === 'function') {
      window.closeSideMenu = function () {
        if (navPrefsState.editMode) setMenuEditMode(false);
        return prevCloseMenu.apply(this, arguments);
      };
    }

    const prevSelectMenu = window.selectMenuFeature;
    if (typeof prevSelectMenu === 'function') {
      window.selectMenuFeature = function (featureKey) {
        closeTopBarPopover();
        if (!nav.isHandlingPop) {
          syncNavUserChange();
          if (nav.viewStack.length === 0) captureHomeSnapshotIfAtBase();

          const homeKey = nav.homeSnapshot?.featureKey || '';
          const isSubModule =
            featureKey === 'blueprints' ||
            featureKey === 'calendar' ||
            featureKey === 'documents' ||
            featureKey === 'calc' ||
            (featureKey === 'timecards' && homeKey && homeKey !== 'timecards');

          if (isSubModule) {
            const top = nav.viewStack[nav.viewStack.length - 1];
            if (!top || top.kind !== 'feature' || top.key !== featureKey) {
              nav.viewStack.push({ kind: 'feature', key: featureKey });
              pushLayer(`view:${featureKey}`, true);
            }
          } else {
            nav.viewStack = [];
          }
        }
        return prevSelectMenu.apply(this, arguments);
      };
    }

    const prevOpenAdmin = window.openAdminPage;
    if (typeof prevOpenAdmin === 'function') {
      window.openAdminPage = function () {
        closeTopBarPopover();
        if (!nav.isHandlingPop) {
          syncNavUserChange();
          const homeTarget = resolveConfiguredLandingTarget();
          const isAdminHome = !homeTarget || homeTarget.type === 'admin';

          if (getEffectiveRole() === 'admin' && isAdminHome) {
            nav.viewStack = [];
            nav.homeSnapshot = null;
          } else {
            if (nav.viewStack.length === 0) captureHomeSnapshotIfAtBase();
            const top = nav.viewStack[nav.viewStack.length - 1];
            if (!top || top.kind !== 'admin') {
              nav.viewStack.push({ kind: 'admin' });
              pushLayer('view:admin', true);
            }
          }
        }
        return prevOpenAdmin.apply(this, arguments);
      };
    }

    const prevPersonalCard = window.openMyPersonalCardView;
    if (typeof prevPersonalCard === 'function') {
      window.openMyPersonalCardView = function () {
        closeTopBarPopover();
        if (!nav.isHandlingPop) {
          syncNavUserChange();
          nav.viewStack = [];
        }
        return prevPersonalCard.apply(this, arguments);
      };
    }

    const prevLogout = window.logoutUser;
    if (typeof prevLogout === 'function') {
      window.logoutUser = function () {
        closeTopBarPopover();
        const res = prevLogout.apply(this, arguments);
        const stillSignedIn = Boolean(
          typeof window.getActSessionToken === 'function' && window.getActSessionToken()
        );
        if (!stillSignedIn) {
          if (navPrefsState.editMode) setMenuEditMode(false, { skipSave: true });
          finishDoubleConfirmModal(false);
          hideAllMandatoryReceiptAlerts();
          missingAlertState.sessionAckKeys.clear();
          nav.activeUserKey = '';
          nav.viewStack = [];
          nav.homeSnapshot = null;
          syncLoginScreenInputsEnabled();
          setTimeout(renderTopBarUserChip, 50);
        }
        return res;
      };
    }
  }

  window.ACTTheme = {
    get: getSavedTheme,
    set: (mode) => applyTheme(mode, true),
    toggle: () => applyTheme(getSavedTheme() === 'light' ? 'dark' : 'light', true)
  };

  window.ACTTopBar = {
    refresh: () => {
      applyTopBarUpgrade();
      renderTopBarUserChip();
    },
    closePopover: closeTopBarPopover
  };

  window.ACTDoubleConfirm = {
    prompt: promptDoubleConfirm
  };

  window.ACTBackNav = {
    getStack: () => [...nav.viewStack],
    resetToHome: () => {
      nav.viewStack = [];
      restoreHomeView();
      rewindStaleHistoryIfAtHome();
    }
  };

  window.ACTNoAutofill = {
    scan: (root = document.body) => hardenManualInputsInTree(root),
    syncLoginState: syncLoginScreenInputsEnabled
  };

  window.ACTNavPrefs = {
    getPrefs: getUserNavPrefs,
    hasCustomLanding: () => Boolean(resolveConfiguredLandingTarget()),
    applyOrder: applySavedFeatureOrder,
    openLandingPage: openConfiguredLandingPage,
    setEditMode: setMenuEditMode,
    reset: () => {
      clearUserNavPrefs();
      applySavedFeatureOrder();
    }
  };

  window.ACTMissingReceiptAlert = {
    checkOnOpen: checkMissingReceiptsOnOpen,
    getMissing: getMissingReceiptsForCurrentUser
  };

  function bootShell() {
    applyStandalonePlatformClasses();
    applyTheme(getSavedTheme(), false);
    ensureSidebarThemeToggle();
    ensureFeaturesEditControls();
    upgradeDrawerIcons();
    applySavedFeatureOrder();
    applyTopBarUpgrade();
    installFullscreenSafeAreaObserver();
    installNoAutofillGuard();
    installMissingReceiptTriggers();
    initRootHistoryState();
    nav.activeUserKey = getActiveUserKey();
    installShellHooks();
    installBackNavObservers();
    nav.lastSignature = computeLayerSignature();
    window.addEventListener('popstate', handleNativeBack);
    setTimeout(() => {
      applyStandalonePlatformClasses();
      ensureFeaturesEditControls();
      applyTopBarUpgrade();
      upgradeDrawerIcons();
      applySavedFeatureOrder();
      syncLoginScreenInputsEnabled();
      hardenManualInputsInTree(document.body);
      window.dispatchEvent(new Event('resize'));
    }, 350);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootShell);
  } else {
    bootShell();
  }
})();
