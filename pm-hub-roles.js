// =========================================================================
// 4-TIER USER HIERARCHY (ADMIN / PM / SUPERVISOR / CREW) & PM PROJECT HUB
// - Single source of truth: public.employees & public.jobs (zero local role hacks)
// - Safe explicit `employees` columns (Phase 3 RLS/column-grant compatible)
// - Paginated Supabase pulls via `fetchAllSupabaseRows`
// - Job PM updates routed through `actUpdateJob` & `actUpdateEmployee` RPCs
// - Reads canonical `pm_name` with fallback to Sage `project_manager`
// - Respects per-device custom landing page (ACTNavPrefs)
// =========================================================================
    const PM_JOB_TIME_WINDOW_DAYS = 365;
    const PM_JOB_TIME_LS_CAP = 500;
    let jobTimeEntries = [];
    let pmLoadedAllJobTimeHistory = false;
    let pmLoadingAllJobTimeHistory = false;
    let activePmPortalTab = 'docs';
    let adminViewingPersonalCard = false;
    let lastLoggedInUserSessionKey = null;
    // Flip to false when Time Cards is ready to roll out to non-admin users
    window.ACT_TIME_CARDS_ADMIN_ONLY = true;

    function persistJobTimeEntriesCache() {
      try {
        const snapshot = Array.isArray(jobTimeEntries) ? jobTimeEntries.slice(0, PM_JOB_TIME_LS_CAP) : [];
        localStorage.setItem('fieldops_job_time_entries', JSON.stringify(snapshot));
      } catch (e) {}
    }

    function getPmJobTimeCutoffYmd() {
      const d = new Date();
      d.setDate(d.getDate() - PM_JOB_TIME_WINDOW_DAYS);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    const USER_ROLE_LABELS = {
      admin:      { label: 'Administrator',   short: 'Admin',      badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40', textClass: 'text-emerald-400' },
      pm:         { label: 'Project Manager', short: 'PM',         badgeClass: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',   textClass: 'text-indigo-400' },
      supervisor: { label: 'Supervisor',      short: 'Supervisor', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/40',     textClass: 'text-amber-400' },
      crew:       { label: 'Crew Member',     short: 'Crew',       badgeClass: 'bg-slate-700/60 text-slate-300 border-slate-600',        textClass: 'text-slate-400' }
    };

    function escPmHtml(str) {
      if (typeof escCoreHtml === 'function') return escCoreHtml(str);
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function escPmJsArg(str) {
      if (typeof escCoreJsArg === 'function') return escCoreJsArg(str);
      return String(str ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/&/g, '\\x26')
        .replace(/'/g, '\\x27')
        .replace(/"/g, '\\x22')
        .replace(/</g, '\\x3c')
        .replace(/>/g, '\\x3e')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
    }

    function getJobPmName(job) {
      if (typeof window.getJobPmName === 'function' && window.getJobPmName !== getJobPmName) {
        return window.getJobPmName(job);
      }
      if (!job) return '';
      return String(job.pm_name || job.project_manager || '').trim();
    }

    function jobMatchesEmployeePm(job, emp) {
      if (typeof window.jobMatchesEmployeePm === 'function' && window.jobMatchesEmployeePm !== jobMatchesEmployeePm) {
        return window.jobMatchesEmployeePm(job, emp);
      }
      if (!job || !emp) return false;
      if (job.pm_employee_id && String(job.pm_employee_id) === String(emp.id)) return true;
      const jobPm = getJobPmName(job).toLowerCase();
      if (!jobPm) return false;
      const fullLower = String(emp.full_name || '').trim().toLowerCase();
      const sageLower = String(emp.sage_name || '').trim().toLowerCase();
      return (fullLower && jobPm === fullLower) || (sageLower && jobPm === sageLower);
    }

    function getEmployeeRole(emp) {
      if (!emp) return 'crew';
      const r = (emp.role || '').toLowerCase().trim();
      if (r === 'admin' || r === 'pm' || r === 'supervisor') return r;
      return 'crew';
    }

    function getActiveUserEffectiveRole() {
      if (typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId) {
        const emp = (state.employees || []).find(e => e.id === activeCrewEmployeeId);
        if (emp) return getEmployeeRole(emp);
      }
      if (typeof currentRole !== 'undefined' && (currentRole === 'admin' || currentRole === 'pm' || currentRole === 'supervisor')) {
        return currentRole;
      }
      return 'crew';
    }

    function hasAssignedCompanyCard(emp) {
      const empId = emp?.id || (typeof activeCrewEmployeeId !== 'undefined' ? activeCrewEmployeeId : null);
      if (!empId) return false;
      if (typeof employeeHasAssignedCard === 'function') {
        return Boolean(employeeHasAssignedCard(empId));
      }
      return (state.cards || []).some(
        c => (c.assigned_employee_id || c.employee_id) === empId && c.active !== false
      );
    }

    function resolveRecordJobInfo(rec) {
      if (!rec) return { jobId: '', jobName: '' };
      const rawCandidates = [
        rec.job_name,
        rec.job,
        rec.jobName,
        rec.assigned_job,
        rec.ocr_job,
        rec.job_id,
        rec.jobId,
        rec.project_name
      ].filter(v => v !== undefined && v !== null && String(v).trim() !== '').map(v => String(v).trim());

      const jobs = (Array.isArray(state.allJobs) && state.allJobs.length) ? state.allJobs : (state.jobs || []);
      for (const candidate of rawCandidates) {
        if (typeof window.isCustomEntryId === 'function' && window.isCustomEntryId(candidate)) {
          return { jobId: candidate, jobName: window.getCustomEntryText(candidate) };
        }
        const lower = candidate.toLowerCase();
        const byId = jobs.find(j => String(j.id || '').toLowerCase() === lower);
        if (byId) return { jobId: byId.id, jobName: (byId.name || '').trim() };

        const byName = jobs.find(j => String(j.name || '').trim().toLowerCase() === lower);
        if (byName) return { jobId: byName.id, jobName: (byName.name || '').trim() };

        const bySageNum = jobs.find(j => j.sage_job_number && String(j.sage_job_number).trim().toLowerCase() === lower);
        if (bySageNum) return { jobId: bySageNum.id, jobName: (bySageNum.name || '').trim() };
      }

      return {
        jobId: String(rec.job_id || rec.jobId || '').trim(),
        jobName: rawCandidates[0] || ''
      };
    }

    function stripPayrollUiFromPmHub() {
      const prMenuBtn = document.getElementById('menuFeatPayroll');
      if (prMenuBtn) {
        prMenuBtn.classList.add('hidden');
        prMenuBtn.style.display = 'none';
      }
    }

    function ensureCleanPmPortalLayout() {
      const pmSection = document.getElementById('viewPmPortal');
      if (!pmSection || pmSection.dataset.actCompactLayout === '1') return;

      const prevPm = document.getElementById('pmPortalSelectedPm')?.value || 'ALL';
      const prevJob = document.getElementById('pmPortalSelectedJob')?.value || 'ALL';
      const prevEye = document.getElementById('pmHubEyebrow')?.textContent?.trim() || 'Project Workspace';
      const prevHeading = document.getElementById('pmHubMainHeading')?.textContent?.trim() || 'PM Project Hub';

      pmSection.dataset.actCompactLayout = '1';
      pmSection.innerHTML = `
        <div class="max-w-4xl mx-auto space-y-3">
          <!-- Compact Header + Admin Manage Popover -->
          <div class="bg-slate-900 border border-slate-800 rounded-xl p-3 space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <div class="min-w-0">
                <div id="pmHubEyebrow" class="text-[10px] font-bold uppercase tracking-wider text-sky-400 truncate">${escPmHtml(prevEye)}</div>
                <h1 id="pmHubMainHeading" class="text-base font-extrabold text-white truncate leading-tight">${escPmHtml(prevHeading)}</h1>
              </div>

              <div id="pmAdminManageWrap" class="relative shrink-0 hidden">
                <button id="pmAdminManageBtn" type="button" onclick="togglePmManageMenu(event)"
                  class="h-8 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-100 flex items-center gap-1.5 transition">
                  <span>⚙</span><span>Manage</span><span class="text-[9px] opacity-70">▾</span>
                </button>
                <div id="pmAdminManageMenu"
                  class="hidden absolute right-0 mt-1.5 w-56 rounded-xl bg-slate-900 border border-slate-700 shadow-2xl p-1.5 space-y-1 z-40">
                  <button type="button" onclick="closePmManageMenu(); openAssignPmToExistingJobsModal();"
                    class="w-full px-2.5 py-2 rounded-lg hover:bg-slate-800 text-left text-xs font-semibold text-slate-200 flex items-center gap-2">
                    <span>✎</span><span>Edit Job PMs / Emails</span>
                  </button>
                  <button type="button" onclick="closePmManageMenu(); openAdminPage('employees');"
                    class="w-full px-2.5 py-2 rounded-lg hover:bg-slate-800 text-left text-xs font-semibold text-slate-200 flex items-center gap-2">
                    <span>👥</span><span>Employees, Levels &amp; Cards</span>
                  </button>
                </div>
              </div>
            </div>

            <!-- Side-by-Side Filters -->
            <div class="grid grid-cols-2 gap-2">
              <div class="min-w-0">
                <label class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Project Manager</label>
                <select id="pmPortalSelectedPm" onchange="handlePmPortalFilterChange()"
                  class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-xs font-semibold text-white focus:outline-none focus:border-sky-500 truncate"></select>
              </div>
              <div class="min-w-0">
                <label class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Job</label>
                <select id="pmPortalSelectedJob" onchange="renderPmPortalContent()"
                  class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-xs font-semibold text-white focus:outline-none focus:border-sky-500 truncate"></select>
              </div>
            </div>

            <!-- Single-Row 3-Column KPI Strip -->
            <div class="grid grid-cols-3 gap-2">
              <button type="button" onclick="switchPmPortalTab('docs')"
                class="rounded-lg bg-slate-950 border border-slate-800 hover:border-slate-700 px-2.5 py-2 text-left transition">
                <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Docs</div>
                <div id="pmKpiDocs" class="text-base sm:text-lg font-extrabold text-white leading-tight mt-0.5">0</div>
              </button>
              <button type="button" onclick="switchPmPortalTab('receipts')"
                class="rounded-lg bg-slate-950 border border-slate-800 hover:border-slate-700 px-2.5 py-2 text-left transition">
                <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Spend</div>
                <div id="pmKpiReceipts" class="text-base sm:text-lg font-extrabold text-emerald-400 leading-tight mt-0.5 truncate">$0.00</div>
              </button>
              <button type="button" onclick="switchPmPortalTab('hours')"
                class="rounded-lg bg-slate-950 border border-slate-800 hover:border-slate-700 px-2.5 py-2 text-left transition">
                <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Hours</div>
                <div id="pmKpiHours" class="text-base sm:text-lg font-extrabold text-sky-400 leading-tight mt-0.5 truncate">0.0 hrs</div>
              </button>
            </div>

            <!-- Non-Wrapping 3-Column Segmented Tab Bar -->
            <div class="grid grid-cols-3 gap-1 p-1 rounded-lg bg-slate-950 border border-slate-800">
              <button id="pmTabBtn_docs" type="button" onclick="switchPmPortalTab('docs')"
                class="h-8 rounded-md text-xs font-bold transition">Docs</button>
              <button id="pmTabBtn_receipts" type="button" onclick="switchPmPortalTab('receipts')"
                class="h-8 rounded-md text-xs font-bold transition">Receipts</button>
              <button id="pmTabBtn_hours" type="button" onclick="switchPmPortalTab('hours')"
                class="h-8 rounded-md text-xs font-bold transition">Hours</button>
            </div>
          </div>

          <!-- Active Tab Content -->
          <div id="pmPortalTabBody" class="bg-slate-900 border border-slate-800 rounded-xl p-3"></div>
        </div>
      `;

      const pmSel = document.getElementById('pmPortalSelectedPm');
      const jobSel = document.getElementById('pmPortalSelectedJob');
      if (pmSel) pmSel.dataset.prevVal = prevPm;
      if (jobSel) jobSel.dataset.prevVal = prevJob;

      if (!window._pmManageOutsideBound) {
        window._pmManageOutsideBound = true;
        document.addEventListener('click', (e) => {
          const wrap = document.getElementById('pmAdminManageWrap');
          const menu = document.getElementById('pmAdminManageMenu');
          if (!menu || menu.classList.contains('hidden')) return;
          if (wrap && wrap.contains(e.target)) return;
          menu.classList.add('hidden');
        });
      }
    }

    window.togglePmManageMenu = function(e) {
      if (e) e.stopPropagation();
      const menu = document.getElementById('pmAdminManageMenu');
      if (menu) menu.classList.toggle('hidden');
    };

    window.closePmManageMenu = function() {
      document.getElementById('pmAdminManageMenu')?.classList.add('hidden');
    };

    let _pmPortalLoadPromise = null;
    let _pmLoadSeq = 0;

    async function loadPmPortalData(opts = {}) {
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) return;
      const effRole = getActiveUserEffectiveRole();
      if (effRole !== 'admin' && effRole !== 'pm') return;

      const wantAllHistory = Boolean(opts.loadAllHistory || pmLoadedAllJobTimeHistory);
      if (_pmPortalLoadPromise && !opts.loadAllHistory) return _pmPortalLoadPromise;

      const reqSeq = ++_pmLoadSeq;
      const reqEpoch = Number(window._actAuthEpoch) || 0;
      const isStaleLoad = () => {
        const liveToken = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
        return reqSeq !== _pmLoadSeq || (Number(window._actAuthEpoch) || 0) !== reqEpoch || liveToken !== token;
      };

      const runPromise = (async () => {
        try {
          const cached = localStorage.getItem('fieldops_job_time_entries');
          if (cached && (!Array.isArray(jobTimeEntries) || jobTimeEntries.length === 0)) {
            jobTimeEntries = JSON.parse(cached);
          }
        } catch (e) {}

        if (supabaseClient && isOnline) {
          try {
            const safeCols = window.SAFE_EMPLOYEE_COLUMNS || 'id, sage_emp_id, full_name, sage_name, username, role, active, app_status_override, email, can_self_clock, default_work_class_id, hire_date, pto_bal, pto_override, last_anniversary_grant_year';
            const fetchRows = typeof window.fetchAllSupabaseRows === 'function' ? window.fetchAllSupabaseRows : null;
            const cutoffYmd = getPmJobTimeCutoffYmd();

            const [jobsRes, empRes, timeRes] = await Promise.all([
              fetchRows
                ? fetchRows('jobs', {
                    filter: q => q.eq('active', true),
                    orders: [{ column: 'name', ascending: true }]
                  })
                : supabaseClient.from('jobs').select('*').eq('active', true).order('name'),
              fetchRows
                ? fetchRows('employees', {
                    select: safeCols,
                    orders: [{ column: 'full_name', ascending: true }]
                  })
                : supabaseClient.from('employees').select(safeCols).order('full_name'),
              fetchRows
                ? fetchRows('job_time_entries', {
                    filter: wantAllHistory ? null : (q => q.gte('work_date', cutoffYmd)),
                    orders: [{ column: 'work_date', ascending: false, nullsFirst: false }]
                  })
                : (wantAllHistory
                    ? supabaseClient.from('job_time_entries').select('*').order('work_date', { ascending: false })
                    : supabaseClient.from('job_time_entries').select('*').gte('work_date', cutoffYmd).order('work_date', { ascending: false }))
            ]);

            if (isStaleLoad()) return;

            if (!jobsRes.error && Array.isArray(jobsRes.data)) {
              state.jobs = jobsRes.data.filter(j => !j.receipts_only);
              if (!Array.isArray(state.allJobs) || state.allJobs.length === 0) {
                state.allJobs = jobsRes.data.map(j => ({ ...j, active: j.active !== false }));
              } else {
                const activeMap = new Map(jobsRes.data.map(j => [j.id, { ...j, active: true }]));
                state.allJobs = state.allJobs.map(j => activeMap.get(j.id) || j);
                jobsRes.data.forEach(j => {
                  if (!state.allJobs.some(aj => aj.id === j.id)) {
                    state.allJobs.push({ ...j, active: true });
                  }
                });
              }
            }
            if (!empRes.error && Array.isArray(empRes.data)) {
              state.employees = empRes.data;
            }
            if (!timeRes.error && Array.isArray(timeRes.data)) {
              jobTimeEntries = timeRes.data;
              if (wantAllHistory) pmLoadedAllJobTimeHistory = true;
              persistJobTimeEntriesCache();
            }
          } catch (e) {}
        }

        if (isStaleLoad()) return;
        refreshRoleUiVisibility();
      })().finally(() => {
        if (_pmPortalLoadPromise === runPromise) {
          _pmPortalLoadPromise = null;
        }
      });
      _pmPortalLoadPromise = runPromise;
      return runPromise;
    }

    window.loadAllPmJobTimeHistory = async function loadAllPmJobTimeHistory() {
      if (pmLoadedAllJobTimeHistory || pmLoadingAllJobTimeHistory) return;
      if (!supabaseClient || !isOnline) {
        if (typeof showSimpleToast === 'function') showSimpleToast('Connect to the internet to load full hours archive.', true);
        return;
      }
      pmLoadingAllJobTimeHistory = true;
      renderPmPortalContent();
      try {
        await loadPmPortalData({ loadAllHistory: true });
      } finally {
        pmLoadingAllJobTimeHistory = false;
        renderPmPortalContent();
      }
    };

    // Legacy safety redirect (User Levels are edited directly inside Employees & Cards)
    window.openUserRolesManagerModal = function openUserRolesManagerModal() {
      if (typeof closeSideMenu === 'function') closeSideMenu();
      if (getActiveUserEffectiveRole() !== 'admin') {
        return showSimpleToast('Only Administrators can change user levels', true);
      }
      if (typeof openAdminPage === 'function') openAdminPage('employees');
    };

    // 2. Remove legacy Quick-Switch Bar & sync drawer labels/highlights
    function ensureMenuButtonsExist() {
      stripPayrollUiFromPmHub();
      document.getElementById('roleWorkspaceQuickBar')?.remove();
    }

    function updateReceiptsMenuButtonLabel(isAdmin) {
      const btn = document.getElementById('menuFeatReceipts');
      if (!btn) return;
      const targetLabel = isAdmin ? 'Receipts & Reconciler' : 'My Receipts';

      const leafSpan = Array.from(btn.querySelectorAll('span')).find(
        (s) =>
          !s.querySelector('svg') &&
          !s.closest('.act-feat-edit-controls') &&
          /receipts/i.test(s.textContent || '')
      );
      if (leafSpan) {
        leafSpan.textContent = targetLabel;
        return;
      }

      const container = btn.querySelector(':scope > span') || btn;
      for (const node of Array.from(container.childNodes)) {
        if (node.nodeType === Node.TEXT_NODE && /receipts/i.test(node.textContent || '')) {
          node.textContent = ` ${targetLabel}`;
          return;
        }
      }
    }

    function syncActiveDrawerFeatureHighlight() {
      const isVisibleEl = (id) => {
        const el = document.getElementById(id);
        return Boolean(el && !el.classList.contains('hidden'));
      };

      const isAdmin = getActiveUserEffectiveRole() === 'admin';
      const title = (document.getElementById('topBarPageTitle')?.textContent || '').trim();
      const isCalcOpen =
        isVisibleEl('viewConstructionCalc') ||
        isVisibleEl('viewConcreteCalc') ||
        isVisibleEl('actCalcView') ||
        isVisibleEl('viewCalc') ||
        isVisibleEl('actConcreteCalc') ||
        (/^(Construction|Concrete)\s*Calc/i.test(title) &&
          !isVisibleEl('viewCrew') &&
          !isVisibleEl('viewAdmin') &&
          !isVisibleEl('viewPmPortal'));

      let activeBtnId = '';

      if (isVisibleEl('viewBlueprints')) activeBtnId = 'menuFeatBlueprints';
      else if (isVisibleEl('viewCompanyCalendar')) activeBtnId = 'menuFeatCalendar';
      else if (isVisibleEl('viewCompanyDocuments')) activeBtnId = 'menuFeatDocuments';
      else if (isVisibleEl('viewTimekeeping')) activeBtnId = 'menuFeatTimecards';
      else if (isCalcOpen) activeBtnId = 'menuFeatCalc';
      else if (isVisibleEl('viewOtherModule') && isVisibleEl('fieldFormsWorkspace')) activeBtnId = 'menuFeatForms';
      else if (isVisibleEl('viewPmPortal')) {
        activeBtnId = title === 'Time Cards' ? 'menuFeatTimecards' : 'menuFeatPmPortal';
      } else if (isVisibleEl('viewCrew')) {
        activeBtnId = (isAdmin && adminViewingPersonalCard) ? 'menuFeatMyPersonalCard' : 'menuFeatReceipts';
      }

      const activeClasses = ['bg-emerald-500/15', 'text-emerald-300', 'border-emerald-500/40', 'font-bold'];
      const clearClasses = [
        'bg-emerald-500/10', 'bg-emerald-500/15', 'bg-emerald-500/20',
        'bg-indigo-500/15', 'bg-indigo-500/20', 'bg-sky-500/15',
        'bg-slate-800', 'bg-slate-800/50', 'bg-slate-800/60', 'bg-slate-800/70', 'bg-slate-800/80',
        'border-emerald-500/30', 'border-emerald-500/40', 'border-emerald-500/50',
        'border-indigo-500/30', 'border-sky-500/30', 'border-slate-700', 'border-slate-700/60', 'border-slate-800',
        'text-emerald-300', 'text-emerald-400', 'text-indigo-300', 'text-sky-300', 'text-white',
        'font-bold'
      ];

      document.querySelectorAll('button[id^="menuFeat"]').forEach((btn) => {
        if (btn.id === 'menuFeatPayroll') return;
        btn.classList.remove(...clearClasses);
        btn.classList.add('border');
        if (activeBtnId && btn.id === activeBtnId) {
          btn.classList.remove('border-transparent', 'text-slate-300', 'font-semibold');
          btn.classList.add(...activeClasses);
        } else {
          btn.classList.add('border-transparent', 'text-slate-300', 'font-semibold');
        }
      });
    }

    window.openMyPersonalCardView = function() {
      adminViewingPersonalCard = true;
      window.ACTBlueprints?.close?.();
      window.ACTCalendar?.close?.();
      window.ACTDocuments?.close?.();
      document.getElementById('viewPmPortal')?.classList.add('hidden');
      document.getElementById('viewOtherModule')?.classList.add('hidden');
      document.getElementById('viewAdmin')?.classList.add('hidden');
      document.getElementById('viewCrew')?.classList.remove('hidden');
      const emp = (state.employees || []).find(e => e.id === activeCrewEmployeeId);
      document.getElementById('topBarPageTitle').textContent = emp ? 'My Card' : 'My Card & Receipts';
      closeSideMenu();
      if (typeof renderCrewView === 'function') renderCrewView();
      syncActiveDrawerFeatureHighlight();
    };

    function syncPmHubAdminControls() {
      const isAdmin = getActiveUserEffectiveRole() === 'admin';
      const manageWrap = document.getElementById('pmAdminManageWrap');
      if (manageWrap) {
        manageWrap.classList.toggle('hidden', !isAdmin);
      }
      if (!isAdmin) closePmManageMenu();
    }

    function refreshRoleUiVisibility() {
      ensureMenuButtonsExist();
      ensureCleanPmPortalLayout();
      stripPayrollUiFromPmHub();
      const effRole = getActiveUserEffectiveRole();
      const emp = (state.employees || []).find(e => e.id === activeCrewEmployeeId);
      const roleInfo = USER_ROLE_LABELS[effRole] || USER_ROLE_LABELS.crew;
      const isAdmin = (effRole === 'admin');
      const isPm = (effRole === 'pm');
      const isSupervisor = (effRole === 'supervisor');
      const canAccessPmHub = isAdmin || isPm;
      const canAccessTimecards = isAdmin || !window.ACT_TIME_CARDS_ADMIN_ONLY;
      const hasCard = hasAssignedCompanyCard(emp);
      const canAccessReceipts = isAdmin || hasCard;
      // Admins use Admin Pages -> Credit Card Receipts -> Statement Reconciler + My Personal Card
      const showReceiptsFeatureBtn = !isAdmin && hasCard;

      if (typeof currentRole !== 'undefined' && currentRole !== effRole) {
        currentRole = effRole;
      }

      syncPmHubAdminControls();
      updateReceiptsMenuButtonLabel(isAdmin);

      const receiptsBtn = document.getElementById('menuFeatReceipts');
      if (receiptsBtn) {
        receiptsBtn.classList.toggle('hidden', !showReceiptsFeatureBtn);
      }
      if (!canAccessReceipts) {
        document.getElementById('viewCrew')?.classList.add('hidden');
      }

      const drawerRoleEl = document.getElementById('drawerUserRole');
      if (drawerRoleEl) {
        drawerRoleEl.textContent = emp ? roleInfo.label : (isAdmin ? 'Admin Portal' : roleInfo.label);
        drawerRoleEl.className = `text-[11px] font-semibold ${roleInfo.textClass}`;
      }

      const drawerTitleEl = document.getElementById('drawerUserName');
      if (drawerTitleEl && emp) {
        drawerTitleEl.textContent = emp.full_name;
      }

      const topUserBadge = document.getElementById('topBarUserName');
      if (topUserBadge && emp) {
        topUserBadge.textContent = effRole === 'crew' ? emp.full_name : `${roleInfo.short}: ${emp.full_name}`;
      }

      ['drawerAdminSection', 'drawerOptionsSection'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('hidden', !isAdmin);
      });

      const myCardBtn = document.getElementById('menuFeatMyPersonalCard');
      if (myCardBtn) {
        const empCards = emp ? (state.cards || []).filter(c => (c.assigned_employee_id || c.employee_id) === emp.id) : [];
        const cNum = empCards.length ? String(empCards[0].last_four || empCards[0].last4 || '').trim() : '';
        if (isAdmin && emp && cNum) {
          const lbl = document.getElementById('menuMyCardLabel');
          if (lbl) lbl.textContent = `My Personal Card (•••• ${cNum})`;
          myCardBtn.classList.remove('hidden');
        } else {
          myCardBtn.classList.add('hidden');
        }
      }

      const pmBtn = document.getElementById('menuFeatPmPortal');
      if (pmBtn) {
        pmBtn.classList.toggle('hidden', !canAccessPmHub);
      }
      if (!canAccessPmHub) {
        document.getElementById('viewPmPortal')?.classList.add('hidden');
      }

      const tcBtn = document.getElementById('menuFeatTimecards');
      if (tcBtn) {
        tcBtn.classList.toggle('hidden', !canAccessTimecards);
      }
      if (!canAccessTimecards) {
        document.getElementById('viewTimekeeping')?.classList.add('hidden');
      }

      let allowCrewForms = false;
      try { allowCrewForms = localStorage.getItem('fieldops_allow_crew_forms') === 'true'; } catch (_) {}
      const formsBtn = document.getElementById('menuFeatForms');
      if (formsBtn) {
        formsBtn.classList.toggle('hidden', !(isAdmin || isPm || isSupervisor || allowCrewForms));
      }

      const loginView = document.getElementById('loginScreen');
      const isLoggedOut = loginView && !loginView.classList.contains('hidden');

      // Auto-route Project Managers to their PM Project Hub when they first log in (unless custom landing saved)
      const sessionKey = isLoggedOut ? null : `${effRole}_${activeCrewEmployeeId || 'root'}`;
      if (sessionKey && sessionKey !== lastLoggedInUserSessionKey) {
        lastLoggedInUserSessionKey = sessionKey;
        const hasCustomLanding = Boolean(window.ACTNavPrefs?.hasCustomLanding?.());
        if (!hasCustomLanding && !isAdmin && isPm) {
          setTimeout(() => selectMenuFeature('pm_portal'), 50);
        }
      } else if (!sessionKey) {
        lastLoggedInUserSessionKey = null;
      }

      syncActiveDrawerFeatureHighlight();
    }

    const _baseLoadStateFromDB = window.loadStateFromDB;
    if (typeof _baseLoadStateFromDB === 'function') {
      window.loadStateFromDB = async function() {
        const loaded = await _baseLoadStateFromDB.apply(this, arguments);
        setTimeout(() => refreshRoleUiVisibility(), 30);
        return loaded;
      };
    }

    const _baseOpenSideMenu = window.openSideMenu;
    window.openSideMenu = function() {
      if (_baseOpenSideMenu) _baseOpenSideMenu();
      refreshRoleUiVisibility();
    };

    const _baseRenderAll = window.renderAll;
    window.renderAll = function() {
      if (_baseRenderAll) _baseRenderAll();
      refreshRoleUiVisibility();
      if (adminViewingPersonalCard && getActiveUserEffectiveRole() === 'admin' && activeCrewEmployeeId) {
        document.getElementById('viewAdmin')?.classList.add('hidden');
        document.getElementById('viewCrew')?.classList.remove('hidden');
        syncActiveDrawerFeatureHighlight();
      }
    };

    // 3. Extend selectMenuFeature for PM Hub, Time Cards, and Field Forms
    const _baseSelectMenuFeature = window.selectMenuFeature;
    window.selectMenuFeature = function(featureKey) {
      adminViewingPersonalCard = false;
      refreshRoleUiVisibility();
      const pmSection = document.getElementById('viewPmPortal');
      if (pmSection) pmSection.classList.add('hidden');

      const effRole = getActiveUserEffectiveRole();
      const emp = (state.employees || []).find(e => e.id === activeCrewEmployeeId);
      const canAccessReceipts = effRole === 'admin' || hasAssignedCompanyCard(emp);

      if (featureKey === 'pm_portal') {
        if (effRole !== 'admin' && effRole !== 'pm') {
          closeSideMenu();
          return showSimpleToast('PM Project Hub is only available to Project Managers and Admins', true);
        }
        ensureCleanPmPortalLayout();
        activePmPortalTab = 'docs';

        document.getElementById('topBarPageTitle').textContent = 'PM Project Hub';
        const eyeEl = document.getElementById('pmHubEyebrow');
        const h1El = document.getElementById('pmHubMainHeading');
        if (eyeEl) eyeEl.textContent = 'Project Workspace';
        if (h1El) h1El.textContent = 'PM Project Hub';

        document.getElementById('viewCrew')?.classList.add('hidden');
        document.getElementById('viewAdmin')?.classList.add('hidden');
        document.getElementById('viewOtherModule')?.classList.add('hidden');
        if (pmSection) pmSection.classList.remove('hidden');
        closeSideMenu();
        switchPmPortalTab('docs');
        initPmPortalView();
        syncActiveDrawerFeatureHighlight();
        return;
      }

      if (featureKey === 'timecards') {
        if (window.ACT_TIME_CARDS_ADMIN_ONLY && effRole !== 'admin') {
          closeSideMenu();
          return showSimpleToast('Time Cards is currently limited to Administrators', true);
        }
        ensureCleanPmPortalLayout();
        activePmPortalTab = 'hours';

        document.getElementById('topBarPageTitle').textContent = 'Time Cards';
        const eyeEl = document.getElementById('pmHubEyebrow');
        const h1El = document.getElementById('pmHubMainHeading');
        if (eyeEl) eyeEl.textContent = 'Crew Timekeeping';
        if (h1El) h1El.textContent = 'Time Cards';

        document.getElementById('viewCrew')?.classList.add('hidden');
        document.getElementById('viewAdmin')?.classList.add('hidden');
        document.getElementById('viewOtherModule')?.classList.add('hidden');
        if (pmSection) pmSection.classList.remove('hidden');
        closeSideMenu();
        switchPmPortalTab('hours');
        initPmPortalView();
        syncActiveDrawerFeatureHighlight();
        return;
      }

      if (featureKey === 'forms') {
        document.getElementById('topBarPageTitle').textContent = 'Field Forms';
        document.getElementById('viewCrew')?.classList.add('hidden');
        document.getElementById('viewAdmin')?.classList.add('hidden');
        document.getElementById('viewOtherModule')?.classList.remove('hidden');
        document.getElementById('otherModulePlaceholderCard')?.classList.add('hidden');
        document.getElementById('fieldFormsWorkspace')?.classList.remove('hidden');
        const adminTabBtn = document.getElementById('btnFormsAdminTab');
        if (adminTabBtn) adminTabBtn.classList.toggle('hidden', effRole !== 'admin');
        showFormsSubView('list');
        loadFormTemplatesFromSupabase();
        closeSideMenu();
        syncActiveDrawerFeatureHighlight();
        return;
      }

      if (featureKey === 'receipts' && !canAccessReceipts) {
        return window.selectMenuFeature(effRole === 'pm' ? 'pm_portal' : 'blueprints');
      }

      if (_baseSelectMenuFeature) _baseSelectMenuFeature(featureKey);

      if (featureKey === 'receipts') {
        const titleEl = document.getElementById('topBarPageTitle');
        if (titleEl) {
          if (effRole !== 'admin') {
            titleEl.textContent = 'My Receipts';
          } else if (
            /^(Calendar|Blueprints|Company Docs|Construction Calc|Time Cards|PM Project Hub|Field Forms)$/i.test(
              (titleEl.textContent || '').trim()
            )
          ) {
            titleEl.textContent = 'Receipts & Reconciler';
          }
        }
      }

      refreshRoleUiVisibility();
    };

    const _baseOpenAdminPage = window.openAdminPage;
    window.openAdminPage = function(pageKey) {
      adminViewingPersonalCard = false;
      if (getActiveUserEffectiveRole() === 'admin') {
        currentRole = 'admin';
      }
      document.getElementById('viewPmPortal')?.classList.add('hidden');
      if (_baseOpenAdminPage) _baseOpenAdminPage(pageKey);
      refreshRoleUiVisibility();
    };

    (function initRolesAndPmModuleImmediately() {
      ensureMenuButtonsExist();
      ensureCleanPmPortalLayout();
      stripPayrollUiFromPmHub();
      refreshRoleUiVisibility();
    })();

    // =========================================================================
    // 4. JOB PM ASSIGNMENT (RPC-BACKED, SEARCHABLE, STRICTLY ADMINS ONLY)
    // =========================================================================
    function getAppointedPmList() {
      const allEmps = (state.employees || []).filter(e => e.active !== false);
      const pmsAndAdmins = allEmps.filter(e => {
        const r = getEmployeeRole(e);
        return r === 'pm' || r === 'admin';
      });
      return pmsAndAdmins.length ? pmsAndAdmins : allEmps;
    }

    window.filterJobPmModalList = function(query) {
      const q = String(query || '').trim().toLowerCase();
      const rows = document.querySelectorAll('#jobPmModalListContainer [data-job-pm-row]');
      let visibleCount = 0;
      rows.forEach(row => {
        const hay = row.getAttribute('data-search-text') || '';
        const match = !q || hay.includes(q);
        row.classList.toggle('hidden', !match);
        if (match) visibleCount += 1;
      });
      const emptyEl = document.getElementById('jobPmModalEmptySearch');
      if (emptyEl) emptyEl.classList.toggle('hidden', visibleCount > 0);
    };

    window.openAssignPmToExistingJobsModal = function openAssignPmToExistingJobsModal() {
      if (getActiveUserEffectiveRole() !== 'admin') {
        return showSimpleToast('Only Administrators can edit job PMs.', true);
      }
      const jobs = [...(state.jobs || [])]
        .filter(j => j.active !== false)
        .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
      const pmCandidates = getAppointedPmList();
      const empDatalist = `<datalist id="pmRosterList">${pmCandidates.map(e => `<option value="${escPmHtml(e.full_name)}">`).join('')}</datalist>`;

      document.getElementById('modalTitle').textContent = 'Edit Job PMs & Emails';
      document.getElementById('modalBody').innerHTML = `
        <div class="flex flex-col max-h-[72dvh] text-xs">
          ${empDatalist}
          <div class="shrink-0 pb-2.5 space-y-2 border-b border-slate-800">
            <input type="search" id="jobPmModalSearchInput" oninput="filterJobPmModalList(this.value)"
              placeholder="Search ${jobs.length} active jobs..."
              class="w-full h-9 px-3 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-500" />
            <p class="text-[11px] text-slate-400">Assign a Project Manager and Email to each job for automatic PDF routing and spend tracking.</p>
          </div>

          <div id="jobPmModalListContainer" class="flex-1 min-h-0 overflow-y-auto custom-scroll py-2 space-y-2 pr-0.5">
            ${jobs.map(j => {
              const pmDisplay = getJobPmName(j);
              const searchKey = `${(j.name || '').toLowerCase()} ${pmDisplay.toLowerCase()}`;
              return `
                <div data-job-pm-row="1" data-search-text="${escPmHtml(searchKey)}"
                  class="p-2.5 rounded-lg bg-slate-950 border ${(!pmDisplay || !j.pm_email) ? 'border-amber-500/60' : 'border-slate-800'} space-y-2">
                  <div class="font-bold text-white flex items-center justify-between gap-2">
                    <span class="truncate">${escPmHtml(j.name)}</span>
                    ${(!pmDisplay || !j.pm_email) ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 shrink-0">Needs PM/Email</span>` : `<span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 shrink-0">✓ Assigned</span>`}
                  </div>
                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    <input type="text" list="pmRosterList" id="editJobPmName_${escPmHtml(j.id)}" value="${escPmHtml(pmDisplay)}" placeholder="PM Full Name" class="h-8 bg-slate-900 border border-slate-700 rounded-md px-2.5 text-white font-semibold" />
                    <input type="text" inputmode="email" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" id="editJobPmEmail_${escPmHtml(j.id)}" value="${escPmHtml(j.pm_email || '')}" placeholder="PM Email Address" class="h-8 bg-slate-900 border border-slate-700 rounded-md px-2.5 text-white font-mono text-[11px]" />
                  </div>
                </div>
              `;
            }).join('')}
            <div id="jobPmModalEmptySearch" class="hidden py-6 text-center text-slate-500 text-xs">
              No matching active jobs found.
            </div>
          </div>

          <div class="shrink-0 flex gap-2 pt-2.5 border-t border-slate-800">
            <button id="btnSaveAllJobPms" onclick="saveAllJobPmAssignments()" class="flex-1 h-10 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold shadow">
              Save Assignments
            </button>
            <button onclick="closeModal()" class="px-4 h-10 rounded-lg bg-slate-800 text-slate-300 font-bold border border-slate-700">
              Close
            </button>
          </div>
        </div>
      `;
      document.getElementById('appModal').classList.remove('hidden');
    };

    window.saveAllJobPmAssignments = async function saveAllJobPmAssignments() {
      if (getActiveUserEffectiveRole() !== 'admin') {
        return showSimpleToast('Only Administrators can edit job PMs.', true);
      }
      const saveBtn = document.getElementById('btnSaveAllJobPms');
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';
      }

      const changedJobs = [];
      const changedEmpsMap = new Map();

      (state.jobs || []).forEach(j => {
        const nameEl = document.getElementById(`editJobPmName_${j.id}`);
        const emailEl = document.getElementById(`editJobPmEmail_${j.id}`);
        if (!nameEl || !emailEl) return;

        const pmName = nameEl.value.trim();
        const pmEmail = emailEl.value.trim();
        const prevName = getJobPmName(j);
        const prevEmail = (j.pm_email || '').trim();

        const matchedEmp = pmName
          ? (state.employees || []).find(e =>
              (e.full_name || '').trim().toLowerCase() === pmName.toLowerCase() ||
              (e.sage_name || '').trim().toLowerCase() === pmName.toLowerCase()
            )
          : null;
        const nextEmpId = matchedEmp ? matchedEmp.id : (pmName && pmName === prevName ? (j.pm_employee_id || null) : null);

        if (pmName !== prevName || pmEmail !== prevEmail || nextEmpId !== (j.pm_employee_id || null)) {
          j.pm_name = pmName || null;
          j.project_manager = pmName || null;
          j.pm_email = pmEmail || null;
          j.pm_employee_id = nextEmpId;

          const allMatch = Array.isArray(state.allJobs) ? state.allJobs.find(aj => aj.id === j.id) : null;
          if (allMatch) {
            allMatch.pm_name = j.pm_name;
            allMatch.project_manager = j.project_manager;
            allMatch.pm_email = j.pm_email;
            allMatch.pm_employee_id = j.pm_employee_id;
          }
          changedJobs.push({
            id: j.id,
            patch: {
              pm_name: j.pm_name,
              project_manager: j.project_manager,
              pm_email: j.pm_email,
              pm_employee_id: j.pm_employee_id
            }
          });
        }

        if (matchedEmp && pmEmail && !matchedEmp.email) {
          matchedEmp.email = pmEmail;
          changedEmpsMap.set(matchedEmp.id, { ...(changedEmpsMap.get(matchedEmp.id) || {}), email: pmEmail });
        }
      });

      let rpcErrors = 0;
      if (typeof window.actUpdateJob === 'function' && changedJobs.length > 0) {
        for (let i = 0; i < changedJobs.length; i += 4) {
          const slice = changedJobs.slice(i, i + 4);
          const results = await Promise.all(slice.map(c => window.actUpdateJob(c.id, c.patch)));
          results.forEach(res => { if (!res?.ok) rpcErrors += 1; });
        }
      }

      if (typeof window.actUpdateEmployee === 'function' && changedEmpsMap.size > 0) {
        const empEntries = Array.from(changedEmpsMap.entries());
        for (let i = 0; i < empEntries.length; i += 4) {
          const slice = empEntries.slice(i, i + 4);
          const empResults = await Promise.all(slice.map(([id, patch]) => window.actUpdateEmployee(id, patch)));
          empResults.forEach(res => { if (!res?.ok) rpcErrors += 1; });
        }
      }

      await saveState();
      if (rpcErrors === 0) closeModal();
      if (!document.getElementById('viewPmPortal')?.classList.contains('hidden')) {
        initPmPortalView();
      }
      showSimpleToast(
        rpcErrors > 0 ? `Saved with ${rpcErrors} server sync error(s) — verify connection and retry` : 'Project Manager Assignments Saved!',
        rpcErrors > 0
      );
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save All PM Assignments';
      }
    };

    // =========================================================================
    // 5. AUTO-FILL PM EMAIL WHEN JOB IS SELECTED ON ANY PDF FORM
    // =========================================================================
    window.handleFillerJobSelect = function(selectedJobName) {
      const emailInp = document.getElementById('fillerRecipientEmail');
      let badgeEl = document.getElementById('fillerPmAutoRouteBadge');
      if (!badgeEl && emailInp) {
        badgeEl = document.createElement('div');
        badgeEl.id = 'fillerPmAutoRouteBadge';
        badgeEl.className = 'text-[11px] font-semibold mt-1';
        emailInp.parentNode.appendChild(badgeEl);
      }

      // Respect templates explicitly configured for a fixed recipient email
      if (typeof activeFillerTemplate !== 'undefined' && activeFillerTemplate && typeof parseTemplateEmailRouting === 'function') {
        const routing = parseTemplateEmailRouting(activeFillerTemplate.default_email);
        if (routing && routing.mode === 'fixed' && routing.email) {
          if (badgeEl) badgeEl.textContent = '';
          return;
        }
      }

      const matchedJob = (state.jobs || []).find(
        j => (j.name || '').trim().toLowerCase() === (selectedJobName || '').trim().toLowerCase()
      );
      const matchedPmName = getJobPmName(matchedJob);

      if (matchedJob && matchedJob.pm_email) {
        if (emailInp) emailInp.value = matchedJob.pm_email;
        if (badgeEl) {
          badgeEl.className = 'text-[11px] font-semibold text-emerald-400 mt-1';
          badgeEl.textContent = `✓ Auto-routed to Project Manager: ${matchedPmName || 'PM'} (${matchedJob.pm_email})`;
        }
        showSimpleToast(`Email set to PM: ${matchedPmName || 'PM'}`, false);
      } else if (matchedJob && !matchedJob.pm_email) {
        if (badgeEl) {
          badgeEl.className = 'text-[11px] font-semibold text-amber-400 mt-1';
          const assignBtn = getActiveUserEffectiveRole() === 'admin'
            ? ` <button type="button" onclick="openAssignPmToExistingJobsModal()" class="underline ml-1">Assign PM</button>`
            : '';
          badgeEl.innerHTML = `⚠ No PM email assigned to "${escPmHtml(matchedJob.name)}" yet.${assignBtn}`;
        }
      } else if (badgeEl) {
        badgeEl.textContent = '';
      }
    };

    const _baseOpenFormFiller = window.openFormFiller;
    window.openFormFiller = function(templateId) {
      const tpl = formTemplates.find(t => t.id === templateId);
      if (tpl && Array.isArray(tpl.fields)) {
        tpl.fields.forEach(f => {
          if (f.type === 'text' && /(\b(?:job\s*name|project\s*name|job\s*number)\b|\bjob\s*#)/i.test(f.label || '')) {
            f.type = 'job';
          }
        });
      }

      if (_baseOpenFormFiller) _baseOpenFormFiller(templateId);

      if (tpl && Array.isArray(tpl.fields)) {
        tpl.fields.filter(f => f.type === 'job').forEach(f => {
          const sel = document.getElementById(`fill_${f.id}`);
          if (sel) {
            sel.addEventListener('change', e => handleFillerJobSelect(e.target.value));
          }
        });
      }
    };

    // =========================================================================
    // 6. PROJECT MANAGER PORTAL: DOCS, RECEIPTS/INVOICES & HOURS
    // =========================================================================
    window.initPmPortalView = async function initPmPortalView() {
      ensureCleanPmPortalLayout();
      stripPayrollUiFromPmHub();
      await loadPmPortalData();
      if (typeof loadFormTemplatesFromSupabase === 'function') {
        await loadFormTemplatesFromSupabase();
      }

      const pmSelect = document.getElementById('pmPortalSelectedPm');
      if (!pmSelect) return;

      const effRole = getActiveUserEffectiveRole();
      const loggedInEmp = (state.employees || []).find(e => e.id === activeCrewEmployeeId);

      syncPmHubAdminControls();

      // Collect canonical PM names from active jobs (and active employees marked role='pm')
      const pmMap = new Map();
      (state.jobs || []).forEach(j => {
        const name = getJobPmName(j);
        if (name && !pmMap.has(name.toLowerCase())) {
          pmMap.set(name.toLowerCase(), name);
        }
      });
      (state.employees || []).forEach(e => {
        if (e.active === false) return;
        if (getEmployeeRole(e) === 'pm' && e.full_name) {
          const matchedJob = (state.jobs || []).find(j => jobMatchesEmployeePm(j, e));
          const canonical = matchedJob ? getJobPmName(matchedJob) : e.full_name.trim();
          if (canonical && !pmMap.has(canonical.toLowerCase())) {
            pmMap.set(canonical.toLowerCase(), canonical);
          }
        }
      });
      const pmNames = Array.from(pmMap.values()).sort((a, b) => a.localeCompare(b));

      if (effRole === 'pm' && loggedInEmp) {
        const myAssignedJob = (state.jobs || []).find(j => jobMatchesEmployeePm(j, loggedInEmp));
        const myName = (myAssignedJob ? getJobPmName(myAssignedJob) : loggedInEmp.full_name).trim();
        pmSelect.innerHTML = `<option value="${escPmHtml(myName)}">${escPmHtml(myName)}</option>`;
        pmSelect.value = myName;
        pmSelect.disabled = true;
      } else {
        pmSelect.disabled = false;
        const previousVal = pmSelect.value || pmSelect.dataset.prevVal || 'ALL';
        pmSelect.innerHTML =
          `<option value="ALL">All PMs (${pmNames.length})</option>` +
          pmNames.map(name => `<option value="${escPmHtml(name)}">${escPmHtml(name)}</option>`).join('');
        if (previousVal && (previousVal === 'ALL' || pmNames.includes(previousVal))) {
          pmSelect.value = previousVal;
        } else {
          pmSelect.value = 'ALL';
        }
      }

      handlePmPortalFilterChange();
    };

    const PM_PORTAL_PAGE_SIZE = 50;
    const pmTabVisibleLimits = { docs: PM_PORTAL_PAGE_SIZE, receipts: PM_PORTAL_PAGE_SIZE, hours: PM_PORTAL_PAGE_SIZE };

    function formatPmCurrency(val) {
      const n = Number(val);
      const safe = Number.isFinite(n) ? n : 0;
      return `${safe < 0 ? '-' : ''}$${Math.abs(safe).toFixed(2)}`;
    }

    function formatPmHours(val, decimals = 2) {
      const n = Number(val);
      const safe = Number.isFinite(n) ? n : 0;
      return `${safe.toFixed(decimals)} hrs`;
    }

    function resolvePmEmployeeForName(selectedPmName) {
      const target = String(selectedPmName || '').trim().toLowerCase();
      if (!target || target === 'all') return null;
      return (state.employees || []).find(e =>
        String(e.full_name || '').trim().toLowerCase() === target ||
        String(e.sage_name || '').trim().toLowerCase() === target
      ) || null;
    }

    function jobMatchesSelectedPm(job, selectedPm, selectedPmEmp) {
      if (selectedPm === 'ALL') return true;
      if (selectedPmEmp && jobMatchesEmployeePm(job, selectedPmEmp)) return true;
      return getJobPmName(job).toLowerCase() === String(selectedPm || '').trim().toLowerCase();
    }

    window.showMorePmPortalRows = function showMorePmPortalRows(tabKey) {
      if (!pmTabVisibleLimits[tabKey]) pmTabVisibleLimits[tabKey] = PM_PORTAL_PAGE_SIZE;
      pmTabVisibleLimits[tabKey] += PM_PORTAL_PAGE_SIZE;
      renderPmPortalContent();
    };

    function handlePmPortalFilterChange() {
      const selectedPm = document.getElementById('pmPortalSelectedPm')?.value || 'ALL';
      const jobSelect = document.getElementById('pmPortalSelectedJob');
      if (!jobSelect) return;

      pmTabVisibleLimits.docs = PM_PORTAL_PAGE_SIZE;
      pmTabVisibleLimits.receipts = PM_PORTAL_PAGE_SIZE;
      pmTabVisibleLimits.hours = PM_PORTAL_PAGE_SIZE;

      const selectedPmEmp = resolvePmEmployeeForName(selectedPm);
      const prevJob = jobSelect.value || jobSelect.dataset.prevVal || 'ALL';
      const matchingJobs = (state.jobs || []).filter(j => jobMatchesSelectedPm(j, selectedPm, selectedPmEmp));

      jobSelect.innerHTML =
        `<option value="ALL">All Jobs (${matchingJobs.length})</option>` +
        matchingJobs.map(j => `<option value="${escPmHtml(j.name)}">${escPmHtml(j.name)}</option>`).join('');

      if (prevJob && (prevJob === 'ALL' || matchingJobs.some(j => j.name === prevJob))) {
        jobSelect.value = prevJob;
      } else {
        jobSelect.value = 'ALL';
      }

      switchPmPortalTab(activePmPortalTab || 'docs');
    }

    window.switchPmPortalTab = function switchPmPortalTab(tabKey) {
      const validTab = ['docs', 'receipts', 'hours'].includes(tabKey) ? tabKey : 'docs';
      activePmPortalTab = validTab;
      pmTabVisibleLimits[validTab] = PM_PORTAL_PAGE_SIZE;
      ['docs', 'receipts', 'hours'].forEach(k => {
        const btn = document.getElementById(`pmTabBtn_${k}`);
        if (btn) {
          btn.className = k === validTab
            ? 'h-8 rounded-md text-xs font-extrabold bg-sky-500 text-slate-950 shadow-sm transition'
            : 'h-8 rounded-md text-xs font-bold text-slate-300 hover:text-white transition';
        }
      });
      renderPmPortalContent();
    };

    function renderPmPortalContent() {
      ensureCleanPmPortalLayout();
      stripPayrollUiFromPmHub();
      const effRole = getActiveUserEffectiveRole();
      const loggedInEmp = (state.employees || []).find(e => e.id === activeCrewEmployeeId);
      let selectedPm = document.getElementById('pmPortalSelectedPm')?.value || 'ALL';
      let selectedPmEmp = null;
      if (effRole === 'pm') {
        if (loggedInEmp) {
          selectedPmEmp = loggedInEmp;
          const myAssignedJob = (state.jobs || []).find(j => jobMatchesEmployeePm(j, loggedInEmp));
          selectedPm = (myAssignedJob ? getJobPmName(myAssignedJob) : (loggedInEmp.full_name || '')).trim() || '__NONE__';
        } else {
          // Fail closed for PM role if employee record is not yet resolved
          selectedPm = '__NONE__';
        }
      } else if (selectedPm !== 'ALL') {
        selectedPmEmp = resolvePmEmployeeForName(selectedPm);
      }
      const selectedJob = document.getElementById('pmPortalSelectedJob')?.value || 'ALL';

      const jobPool = Array.isArray(state.allJobs) && state.allJobs.length ? state.allJobs : (state.jobs || []);
      const pmJobs = jobPool.filter(j => {
        const nameMatch = selectedJob === 'ALL' || (j.name || '').trim().toLowerCase() === selectedJob.trim().toLowerCase();
        const pmMatch = jobMatchesSelectedPm(j, selectedPm, selectedPmEmp);
        return nameMatch && pmMatch;
      });

      const allowedJobNames = new Set(pmJobs.map(j => (j.name || '').trim().toLowerCase()).filter(Boolean));
      const allowedJobIds   = new Set(pmJobs.map(j => String(j.id || '').trim().toLowerCase()).filter(Boolean));

      // Only allow custom/orphan job filter names when viewing All PMs (never let a PM bypass job ownership via selectedJob)
      if (selectedJob !== 'ALL' && selectedPm === 'ALL') {
        allowedJobNames.add(selectedJob.trim().toLowerCase());
      }

      const recordBelongsToFilter = rec => {
        const info = resolveRecordJobInfo(rec);
        const rName = (info.jobName || '').trim().toLowerCase();
        const rId   = (info.jobId || '').trim().toLowerCase();

        if (selectedPm === 'ALL' && selectedJob === 'ALL') {
          return Boolean(rName || rId);
        }
        if (rId && allowedJobIds.has(rId)) return true;
        if (rName && allowedJobNames.has(rName)) return true;
        return false;
      };

      const docs = (typeof formSubmissions !== 'undefined' && Array.isArray(formSubmissions) ? formSubmissions : []).filter(s => {
        if (recordBelongsToFilter(s)) return true;
        if (s.answers && typeof s.answers === 'object') {
          return Object.values(s.answers).some(
            v => typeof v === 'string' && allowedJobNames.has(v.trim().toLowerCase())
          );
        }
        return false;
      });

      const receipts = (state.statementLines || []).filter(r => recordBelongsToFilter(r));
      const hoursList = (jobTimeEntries || []).filter(t => recordBelongsToFilter(t));

      const totalReceiptSpend = receipts.reduce((sum, r) => {
        const val = r.amount !== null && r.amount !== undefined && r.amount !== '' ? Number(r.amount) : Number(r.ocr_amount || 0);
        return sum + (Number.isFinite(val) ? val : 0);
      }, 0);
      const totalHours = hoursList.reduce((sum, t) => {
        const h = Number(t.hours);
        return sum + (Number.isFinite(h) ? h : 0);
      }, 0);

      const docsEl = document.getElementById('pmKpiDocs');
      const receiptsEl = document.getElementById('pmKpiReceipts');
      const hoursEl = document.getElementById('pmKpiHours');
      if (docsEl) docsEl.textContent = docs.length;
      if (receiptsEl) receiptsEl.textContent = formatPmCurrency(totalReceiptSpend);
      if (hoursEl) hoursEl.textContent = formatPmHours(totalHours, 1);

      const body = document.getElementById('pmPortalTabBody');
      if (!body) return;

      if (activePmPortalTab === 'docs') {
        const limit = pmTabVisibleLimits.docs || PM_PORTAL_PAGE_SIZE;
        const visibleDocs = docs.slice(0, limit);
        const remainingDocs = Math.max(0, docs.length - visibleDocs.length);
        const hasMoreRemoteDocs = typeof formSubmissionsHasMore !== 'undefined' && Boolean(formSubmissionsHasMore);
        const loadingMoreRemoteDocs = typeof formSubmissionsLoadingMore !== 'undefined' && Boolean(formSubmissionsLoadingMore);
        body.innerHTML = `
          <div class="space-y-2.5">
            <div class="flex items-center justify-between gap-2 pb-2 border-b border-slate-800">
              <h2 class="text-xs font-bold uppercase tracking-wider text-slate-300">Project PDFs (${docs.length}${hasMoreRemoteDocs ? '+' : ''})</h2>
              <button onclick="selectMenuFeature('forms')" class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs">+ New Form</button>
            </div>
            <div class="divide-y divide-slate-800">
              ${visibleDocs.map(d => {
                const jInfo = resolveRecordJobInfo(d);
                const hasSafeUrl = Boolean(d.filled_pdf_url && /^https?:\/\//i.test(String(d.filled_pdf_url).trim()));
                const canViewPdf = hasSafeUrl || Boolean(d._queuedOffline || d.id);
                return `
                  <div class="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div class="min-w-0 flex-1">
                      <div class="font-bold text-white truncate">${escPmHtml(d.template_title || 'Completed PDF')}</div>
                      <div class="text-[11px] text-slate-400">
                        <span class="text-emerald-300 font-semibold">${escPmHtml(jInfo.jobName || d.job_name || 'Assigned')}</span> •
                        ${escPmHtml(d.submitted_by || 'Crew')} •
                        ${d.created_at ? new Date(d.created_at).toLocaleDateString() : ''}
                        ${d.recipient_email ? ` • ${escPmHtml(d.recipient_email)}` : ''}
                      </div>
                    </div>
                    ${canViewPdf ? `<button type="button" onclick="openPrivateFormPdf(event, '${escPmJsArg(d.filled_pdf_url || '')}', { submissionId: '${escPmJsArg(d.id || '')}', title: '${escPmJsArg(d.template_title || 'Completed PDF')}' })" class="h-8 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-sky-300 font-bold text-xs inline-flex items-center shrink-0">View PDF</button>` : ''}
                  </div>
                `;
              }).join('') || `<p class="text-xs text-slate-500 py-6 text-center">No completed PDF documents for this filter.</p>`}
            </div>
            ${remainingDocs > 0 ? `
              <button type="button" onclick="window.showMorePmPortalRows('docs')"
                class="w-full py-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-slate-300 font-bold text-xs transition">
                Show More (${remainingDocs} remaining)
              </button>
            ` : ''}
            ${hasMoreRemoteDocs ? `
              <button type="button" onclick="window.loadMoreFormSubmissions && window.loadMoreFormSubmissions()" ${loadingMoreRemoteDocs ? 'disabled' : ''}
                class="w-full py-2 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-60 border border-slate-700 text-sky-300 font-bold text-xs transition">
                ${loadingMoreRemoteDocs ? 'Loading Older Cloud Forms...' : 'Load Older Cloud Forms'}
              </button>
            ` : ''}
          </div>
        `;
        return;
      }

      if (activePmPortalTab === 'receipts') {
        const limit = pmTabVisibleLimits.receipts || PM_PORTAL_PAGE_SIZE;
        const visibleReceipts = receipts.slice(0, limit);
        const remainingReceipts = Math.max(0, receipts.length - visibleReceipts.length);
        body.innerHTML = `
          <div class="space-y-2.5">
            <div class="flex items-center justify-between gap-2 pb-2 border-b border-slate-800">
              <h2 class="text-xs font-bold uppercase tracking-wider text-slate-300">Receipts &amp; Charges (${receipts.length})</h2>
              <span class="text-xs font-mono font-bold text-emerald-400">${formatPmCurrency(totalReceiptSpend)}</span>
            </div>
            <div class="divide-y divide-slate-800">
              ${visibleReceipts.map(r => {
                const rawAmt = r.amount !== null && r.amount !== undefined && r.amount !== '' ? Number(r.amount) : Number(r.ocr_amount || 0);
                const amt = Number.isFinite(rawAmt) ? rawAmt : 0;
                const jInfo = resolveRecordJobInfo(r);
                const ccObj = typeof window.findCostCodeAnywhere === 'function'
                  ? window.findCostCodeAnywhere(r.cost_code_id)
                  : (state.costCodes || []).find(c => String(c.id) === String(r.cost_code_id));
                const formattedCc = ccObj
                  ? (typeof window.formatCostCodeLabel === 'function' ? window.formatCostCodeLabel(ccObj) : ccObj.name)
                  : '';
                const ccLabel = formattedCc || r.cost_code || r.costCode || r.assigned_cost_code || 'Unassigned';
                const vendorLabel = r.ocr_vendor || r.vendor || r.merchant || r.ocr_merchant || 'Vendor Receipt';
                const card4 = r.ocr_last_four || r.last_four || r.card_last4 || '----';
                const dateLabel = r.ocr_post_date || r.post_date || r.ocr_date || '';
                return `
                  <div class="py-2.5 flex items-center justify-between gap-2 text-xs">
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center justify-between gap-2">
                        <span class="font-bold text-white truncate">${escPmHtml(vendorLabel)}</span>
                        <span class="${amt < 0 ? 'text-sky-300' : 'text-emerald-400'} font-mono font-bold shrink-0">${formatPmCurrency(amt)}</span>
                      </div>
                      <div class="text-[11px] text-slate-400 truncate mt-0.5">
                        <span class="text-sky-300 font-semibold">${escPmHtml(jInfo.jobName || '--')}</span> •
                        <span class="font-mono">${escPmHtml(ccLabel)}</span> • •••• ${escPmHtml(card4)}${dateLabel ? ` • ${escPmHtml(dateLabel)}` : ''}
                      </div>
                    </div>
                    ${r.receipt_image ? `<button onclick="viewReceiptModal('${escPmJsArg(r.id)}')" class="h-8 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 font-bold text-xs shrink-0">View</button>` : `<span class="text-[10px] text-slate-500 shrink-0">No img</span>`}
                  </div>
                `;
              }).join('') || `<p class="text-xs text-slate-500 py-6 text-center">No receipts linked to this filter yet.</p>`}
            </div>
            ${remainingReceipts > 0 ? `
              <button type="button" onclick="window.showMorePmPortalRows('receipts')"
                class="w-full py-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-slate-300 font-bold text-xs transition">
                Show More (${remainingReceipts} remaining)
              </button>
            ` : ''}
          </div>
        `;
        return;
      }

      if (activePmPortalTab === 'hours') {
        const limit = pmTabVisibleLimits.hours || PM_PORTAL_PAGE_SIZE;
        const visibleHours = hoursList.slice(0, limit);
        const remainingHours = Math.max(0, hoursList.length - visibleHours.length);
        const windowBtnHtml = !pmLoadedAllJobTimeHistory
          ? `<button type="button" onclick="window.loadAllPmJobTimeHistory && window.loadAllPmJobTimeHistory()" ${pmLoadingAllJobTimeHistory ? 'disabled' : ''} class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] font-bold text-slate-300 transition">${pmLoadingAllJobTimeHistory ? 'Loading...' : 'Last 12 mo • Load All'}</button>`
          : `<span class="text-[10px] font-mono text-slate-500 uppercase">All History</span>`;
        body.innerHTML = `
          <div class="space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
              <div class="flex items-center gap-2">
                <h2 class="text-xs font-bold uppercase tracking-wider text-slate-300">Crew Hours (${hoursList.length})</h2>
                ${windowBtnHtml}
              </div>
              <span class="text-xs font-mono font-bold text-sky-400">${formatPmHours(totalHours, 1)}</span>
            </div>
            <div class="divide-y divide-slate-800">
              ${visibleHours.map(t => `
                <div class="py-2.5 flex items-center justify-between gap-2 text-xs">
                  <div class="min-w-0 flex-1">
                    <div class="font-bold text-white truncate">
                      ${escPmHtml(t.employee_name)} <span class="text-sky-400 font-mono ml-1">${formatPmHours(t.hours, 2)}</span>
                    </div>
                    <div class="text-[11px] text-slate-400 truncate mt-0.5">
                      <span class="text-emerald-300 font-semibold">${escPmHtml(t.job_name)}</span> •
                      <span class="font-mono">${escPmHtml(t.cost_code || 'General')}</span> •
                      ${escPmHtml(t.work_date || '')}${t.notes ? ` • "${escPmHtml(t.notes)}"` : ''}
                    </div>
                  </div>
                  <div class="flex items-center gap-1.5 shrink-0">
                    <button onclick="toggleApproveTimeEntry('${escPmJsArg(t.id)}')" class="h-8 px-2.5 rounded-lg font-bold text-[11px] border ${t.approved_by_pm ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' : 'bg-slate-800 text-slate-300 border-slate-700'}">
                      ${t.approved_by_pm ? '✓ Approved' : 'Approve'}
                    </button>
                    <button onclick="deleteTimeEntry('${escPmJsArg(t.id)}')" title="Delete entry" class="w-8 h-8 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 font-bold text-xs flex items-center justify-center">✕</button>
                  </div>
                </div>
              `).join('') || `<p class="text-xs text-slate-500 py-6 text-center">No hours logged for this filter yet.</p>`}
            </div>
            ${remainingHours > 0 ? `
              <button type="button" onclick="window.showMorePmPortalRows('hours')"
                class="w-full py-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-slate-300 font-bold text-xs transition">
                Show More (${remainingHours} remaining)
              </button>
            ` : ''}
          </div>
        `;
      }
    }

    const _pmTimeEntryInFlight = new Set();

    async function toggleApproveTimeEntry(id) {
      if (_pmTimeEntryInFlight.has(id)) return;
      const item = jobTimeEntries.find(t => t.id === id);
      if (!item) return;
      if (!supabaseClient || !isOnline) {
        if (typeof showSimpleToast === 'function') showSimpleToast('Internet connection required to approve time entries.', true);
        return;
      }
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) {
        if (typeof showSimpleToast === 'function') showSimpleToast('Session expired. Please sign in again.', true);
        return;
      }

      const prevApproved = Boolean(item.approved_by_pm);
      const nextApproved = !prevApproved;
      _pmTimeEntryInFlight.add(id);
      item.approved_by_pm = nextApproved;
      persistJobTimeEntriesCache();
      renderPmPortalContent();

      try {
        const { data, error } = await supabaseClient.rpc('act_update_job_time_entry', {
          p_session_token: token,
          p_id: id,
          p_patch: { approved_by_pm: nextApproved }
        });
        if (error || !data || data.ok === false) {
          item.approved_by_pm = prevApproved;
          persistJobTimeEntriesCache();
          renderPmPortalContent();
          const msg = error?.message || data?.error || 'Could not update approval status.';
          if (typeof showSimpleToast === 'function') showSimpleToast(msg, true);
        }
      } catch (e) {
        item.approved_by_pm = prevApproved;
        persistJobTimeEntriesCache();
        renderPmPortalContent();
        if (typeof showSimpleToast === 'function') {
          showSimpleToast(e?.message || 'Network error updating approval status.', true);
        }
      } finally {
        _pmTimeEntryInFlight.delete(id);
      }
    }

    async function deleteTimeEntry(id) {
      if (_pmTimeEntryInFlight.has(id)) return;
      const targetIdx = jobTimeEntries.findIndex(t => t.id === id);
      if (targetIdx === -1) return;
      const target = jobTimeEntries[targetIdx];
      if (!supabaseClient || !isOnline) {
        if (typeof showSimpleToast === 'function') showSimpleToast('Internet connection required to delete time entries.', true);
        return;
      }
      const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (!token) {
        if (typeof showSimpleToast === 'function') showSimpleToast('Session expired. Please sign in again.', true);
        return;
      }

      const label = `${target.employee_name || 'Crew'} (${Number(target.hours || 0).toFixed(2)} hrs — ${target.job_name || 'Job'})`;
      if (!confirm(`Delete time entry for ${label}? This cannot be undone.`)) return;

      _pmTimeEntryInFlight.add(id);
      jobTimeEntries = jobTimeEntries.filter(t => t.id !== id);
      persistJobTimeEntriesCache();
      renderPmPortalContent();

      try {
        const { data, error } = await supabaseClient.rpc('act_delete_job_time_entry', { p_session_token: token, p_id: id });
        if (error || !data || data.ok === false) {
          if (!jobTimeEntries.some(t => t.id === target.id)) {
            jobTimeEntries.splice(Math.min(targetIdx, jobTimeEntries.length), 0, target);
          }
          persistJobTimeEntriesCache();
          renderPmPortalContent();
          const msg = error?.message || data?.error || 'Could not delete time entry.';
          if (typeof showSimpleToast === 'function') showSimpleToast(msg, true);
          return;
        }
        if (typeof showSimpleToast === 'function') showSimpleToast('Time Entry Removed', false);
      } catch (e) {
        if (!jobTimeEntries.some(t => t.id === target.id)) {
          jobTimeEntries.splice(Math.min(targetIdx, jobTimeEntries.length), 0, target);
        }
        persistJobTimeEntriesCache();
        renderPmPortalContent();
        if (typeof showSimpleToast === 'function') {
          showSimpleToast(e?.message || 'Network error deleting time entry.', true);
        }
      } finally {
        _pmTimeEntryInFlight.delete(id);
      }
    }

window.addEventListener('act:logout', () => {
  _pmLoadSeq += 1;
  _pmPortalLoadPromise = null;
  _pmTimeEntryInFlight.clear();
  jobTimeEntries = [];
  pmLoadedAllJobTimeHistory = false;
  pmLoadingAllJobTimeHistory = false;
  try { localStorage.removeItem('fieldops_job_time_entries'); } catch (_) {}
});
