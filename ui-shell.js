// =========================================================================
// ACT MASTER - UNIFIED UI SHELL (ui-shell.js)
// Consolidates:
//   1. Theme Toggle (Dark / Outdoor Light Mode)             [window.ACTTheme]
//   2. Compact Top Bar & Account Popover                    [window.ACTTopBar]
//   3. 2-Step Confirmation Guard (Jobs & Cost Codes)        [window.ACTDoubleConfirm]
//   4. Native Back Button & History Controller              [window.ACTBackNav]
//   5. Global Non-Login Autofill Blocker                    [window.ACTNoAutofill]
//   6. Unified Wireframe Drawer Icons
// =========================================================================
(function initACTUiShell() {
  'use strict';

  // =========================================================================
  // 0. SHARED SHELL HELPERS
  // =========================================================================
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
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

  function getActiveUserKey() {
    const role = getEffectiveRole();
    const empId =
      typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId
        ? String(activeCrewEmployeeId)
        : '';
    return `${role}::${empId}`;
  }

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
      if (
        typeof activeCrewEmployeeId !== 'undefined' &&
        activeCrewEmployeeId &&
        typeof state !== 'undefined' &&
        Array.isArray(state.employees)
      ) {
        emp = state.employees.find((e) => e.id === activeCrewEmployeeId) || null;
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
      .act-masked-input {
        -webkit-text-security: disc !important;
        text-security: disc !important;
      }

      body > header.act-tb-enhanced {
        min-height: 52px !important;
        padding-top: 6px !important;
        padding-bottom: 6px !important;
        padding-left: 10px !important;
        padding-right: 10px !important;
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

      @media (orientation: landscape) and (max-height: 540px) {
        body > header.act-tb-enhanced {
          min-height: 44px !important;
          padding-top: 4px !important;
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

  function openTopBarPopover() {
    const pop = ensureTopBarPopover();
    renderTopBarPopoverContent();
    const topPx = tb.header ? Math.round(tb.header.getBoundingClientRect().bottom + 6) : 58;
    pop.style.top = `${topPx}px`;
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
    if (!adminView.contains(el)) return false;

    const pageTitle = (document.getElementById('topBarPageTitle')?.textContent || '').toLowerCase();
    if (pageTitle.includes('job') || pageTitle.includes('cost code')) return true;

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

    if (/^(active|inactive|all)\s*\(\d+\)$/i.test(text)) return null;
    if (/\b(filter|search|csv|import|export|setup|cloud|add|new|close|cancel)\b/.test(id)) return null;
    if (/\b(filter|setjobfilter|search|csv|import|export|setup|addjob|createjob|addcostcode)\b/.test(oc)) return null;
    if (/^\+?\s*(add|sage|cost codes csv|employees csv|cloud)/i.test(lowerText)) return null;

    if (/\b(re-?activate|make active|set active|restore|enable)\b/.test(hint) && !hint.includes('inactive')) {
      return null;
    }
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
    'actDoubleConfirmModal',
    'actCalcSettingsModal',
    'fullscreenZoomModal',
    'bpCalLengthModal',
    'bpScaleModal',
    'bpCalloutModal',
    'bpDropboxModal',
    'actPushAdminModal',
    'actDocsUploadModal',
    'actDocsViewerModal',
    'actCalManageModal',
    'actCalEventModal',
    'appModal'
  ];

  const PRIMARY_VIEW_IDS = [
    'viewBlueprints',
    'viewCompanyCalendar',
    'viewCompanyDocuments',
    'viewAdmin',
    'viewOtherModule',
    'viewPmPortal',
    'viewCrew'
  ];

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
      if (el.id === 'actTbUserPopover') return false;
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
    if (isVisible(document.getElementById('viewBlueprints'))) return 'blueprints';
    if (isVisible(document.getElementById('viewCompanyCalendar'))) return 'calendar';
    if (isVisible(document.getElementById('viewCompanyDocuments'))) return 'documents';
    if (isVisible(document.getElementById('viewOtherModule'))) return 'other';

    const role = getEffectiveRole();
    if (isVisible(document.getElementById('viewAdmin'))) {
      return role === 'admin' ? 'home' : 'admin';
    }
    if (isVisible(document.getElementById('viewPmPortal'))) {
      return role === 'pm' ? 'home' : 'pm_portal';
    }
    return 'home';
  }

  function captureHomeSnapshotIfAtBase() {
    const activeMod = getActiveTopModule();
    if (activeMod === 'blueprints' || activeMod === 'calendar' || activeMod === 'documents') return;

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
    window.ACTBlueprints?.close?.();
    window.ACTCalendar?.close?.();
    window.ACTDocuments?.close?.();
    window.ACTCalc?.close?.();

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
        if (m.type === 'attributes' && m.attributeName === 'style') {
          if (stageEl && (m.target === stageEl || stageEl.contains(m.target))) return false;
          if (m.target.id === 'fullscreenZoomImg') return false;
        }
        return true;
      });
      if (!hasRelevant) return;

      nav.observerTimer = requestAnimationFrame(() => {
        nav.observerTimer = null;
        onDomLayerMutation();
      });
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

  function isInsideMainLogin(el) {
    return Boolean(el && el.closest && el.closest('#loginScreen'));
  }

  function syncLoginScreenInputsEnabled() {
    const loginScreen = document.getElementById('loginScreen');
    if (!loginScreen) return;
    const isHidden = loginScreen.classList.contains('hidden');
    ['loginUsernameInput', 'loginPasswordInput'].forEach((id) => {
      const inp = document.getElementById(id);
      if (inp && inp.disabled !== isHidden) {
        inp.disabled = isHidden;
      }
    });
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

      // Convert non-login password inputs to CSS-masked text so password managers
      // never detect a password form or autofill adjacent search/name/email boxes.
      if (rawType === 'password') {
        if (supportsCssTextSecurity) {
          el.setAttribute('type', 'text');
          el.classList.add('act-masked-input');
          el.dataset.actMaskedPwd = '1';
          el.setAttribute('autocapitalize', 'none');
          el.setAttribute('autocorrect', 'off');
          el.setAttribute('spellcheck', 'false');
        } else {
          el.setAttribute('autocomplete', 'new-password');
        }
      } else if (rawType === 'email') {
        // Keep the '@' mobile keyboard without triggering browser email/login autofill
        el.setAttribute('type', 'text');
        if (!el.getAttribute('inputmode')) el.setAttribute('inputmode', 'email');
        el.setAttribute('autocapitalize', 'none');
        el.setAttribute('autocorrect', 'off');
        el.setAttribute('spellcheck', 'false');
      }
    }

    // Non-standard token suppresses Chrome/Android autofill without triggering Strong Password prompts
    if (el.getAttribute('autocomplete') !== 'new-password') {
      el.setAttribute('autocomplete', 'act-no-autofill');
    }
    el.setAttribute('aria-autocomplete', 'none');
    el.setAttribute('data-lpignore', 'true');
    el.setAttribute('data-1p-ignore', 'true');
    el.setAttribute('data-bwignore', 'true');
    el.setAttribute('data-form-type', 'other');

    // Lock writable fields as readonly until real user tap/focus to stop silent autofill on load/modal open
    if (
      el.dataset.actNofillRo !== '1' &&
      !el.disabled &&
      !el.readOnly &&
      !el.hasAttribute('readonly') &&
      document.activeElement !== el
    ) {
      el.dataset.actNofillRo = '1';
      el.readOnly = true;
    }
  }

  function hardenManualInputsInTree(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.id === 'loginScreen' || isInsideMainLogin(root)) return;

    hardenManualInput(root);
    root.querySelectorAll('form, input, textarea').forEach(hardenManualInput);
  }

  function unlockManagedInput(el) {
    if (el && el.dataset && el.dataset.actNofillRo === '1' && el.readOnly) {
      el.readOnly = false;
    }
  }

  function unlockManagedFormForSubmit(triggerEl) {
    const form = triggerEl?.closest?.('form');
    if (!form || isInsideMainLogin(form)) return;
    form.querySelectorAll('[data-act-nofill-ro="1"]').forEach((inp) => {
      inp.readOnly = false;
    });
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

    // Keep Admin Supabase Key Show/Hide toggle working with CSS-masked input
    if (typeof window.toggleSbKeyVisibility === 'function' && !window.toggleSbKeyVisibility._actMaskWrapped) {
      const origToggleSb = window.toggleSbKeyVisibility;
      const wrappedToggleSb = function () {
        const inputEl = document.getElementById('sbKeyInput');
        const btnEl = document.getElementById('btnToggleSbKeyVis');
        if (inputEl && btnEl && inputEl.dataset.actMaskedPwd === '1') {
          const isNowMasked = inputEl.classList.toggle('act-masked-input');
          btnEl.textContent = isNowMasked ? 'Show' : 'Hide';
          return;
        }
        return origToggleSb.apply(this, arguments);
      };
      wrappedToggleSb._actMaskWrapped = true;
      window.toggleSbKeyVisibility = wrappedToggleSb;
    }

    // Unlock before focus on touch/pointer tap so iOS & Android keyboards open on first tap
    const handlePreFocusInteraction = (e) => {
      const target = e.target;
      if (!target || target.nodeType !== 1) return;
      unlockManagedInput(target);

      const submitTrigger = target.closest?.('button[type="submit"], input[type="submit"]');
      if (submitTrigger) unlockManagedFormForSubmit(submitTrigger);
    };

    document.addEventListener('pointerdown', handlePreFocusInteraction, true);
    document.addEventListener('touchstart', handlePreFocusInteraction, { capture: true, passive: true });
    document.addEventListener('mousedown', handlePreFocusInteraction, true);

    document.addEventListener(
      'focusin',
      (e) => {
        unlockManagedInput(e.target);
      },
      true
    );

    document.addEventListener(
      'focusout',
      (e) => {
        const el = e.target;
        if (el && el.dataset && el.dataset.actNofillRo === '1') {
          el.readOnly = true;
        }
      },
      true
    );

    // Guard dynamically injected modals & forms across all modules before paint
    const inputObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'childList' && m.addedNodes.length > 0) {
          for (const node of m.addedNodes) {
            if (node.nodeType === 1) hardenManualInputsInTree(node);
          }
        }
      }
    });
    inputObserver.observe(document.body, { childList: true, subtree: true });

    // Disable #loginScreen inputs whenever the login screen is hidden
    const loginScreen = document.getElementById('loginScreen');
    if (loginScreen) {
      const loginClassObserver = new MutationObserver(() => syncLoginScreenInputsEnabled());
      loginClassObserver.observe(loginScreen, { attributes: true, attributeFilter: ['class'] });
    }
  }

  // =========================================================================
  // 6. UNIFIED SHELL HOOKS, EXPORTS & BOOT
  // =========================================================================
  function syncShellUi() {
    ensureSidebarThemeToggle();
    upgradeDrawerIcons();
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
        return res;
      };
    }

    const prevOpenMenu = window.openSideMenu;
    if (typeof prevOpenMenu === 'function') {
      window.openSideMenu = function () {
        closeTopBarPopover();
        upgradeDrawerIcons();
        return prevOpenMenu.apply(this, arguments);
      };
    }

    const prevSelectMenu = window.selectMenuFeature;
    if (typeof prevSelectMenu === 'function') {
      window.selectMenuFeature = function (featureKey) {
        closeTopBarPopover();
        if (!nav.isHandlingPop) {
          syncNavUserChange();
          if (nav.viewStack.length === 0) captureHomeSnapshotIfAtBase();

          const isSubModule =
            featureKey === 'blueprints' ||
            featureKey === 'calendar' ||
            featureKey === 'documents' ||
            featureKey === 'calc';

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
          if (getEffectiveRole() === 'admin') {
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
        nav.activeUserKey = '';
        nav.viewStack = [];
        nav.homeSnapshot = null;
        const res = prevLogout.apply(this, arguments);
        syncLoginScreenInputsEnabled();
        setTimeout(renderTopBarUserChip, 50);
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

  function bootShell() {
    applyTheme(getSavedTheme(), false);
    ensureSidebarThemeToggle();
    upgradeDrawerIcons();
    applyTopBarUpgrade();
    installNoAutofillGuard();
    initRootHistoryState();
    nav.activeUserKey = getActiveUserKey();
    installShellHooks();
    installBackNavObservers();
    nav.lastSignature = computeLayerSignature();
    window.addEventListener('popstate', handleNativeBack);
    setTimeout(() => {
      applyTopBarUpgrade();
      upgradeDrawerIcons();
      syncLoginScreenInputsEnabled();
      hardenManualInputsInTree(document.body);
    }, 350);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootShell);
  } else {
    bootShell();
  }
})();
