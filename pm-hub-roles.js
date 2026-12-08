// =========================================================================
// 4-TIER USER HIERARCHY (ADMIN / PM / SUPERVISOR / CREW) & PM PROJECT HUB
// - Safe explicit `employees` columns (Phase 3 RLS/column-grant compatible)
// - Paginated Supabase pulls via `fetchAllSupabaseRows`
// - Role & Job PM updates routed through `actUpdateEmployee` / `actUpdateJob`
// - Reads canonical `pm_name` with fallback to Sage `project_manager`
// =========================================================================
    let jobTimeEntries = [];
    let activePmPortalTab = 'docs';
    let adminViewingPersonalCard = false;
    let lastLoggedInUserSessionKey = null;
    let rolesModalStatusFilter = 'active';
    let rolesModalSearchQuery = '';

    // Reference-safe cache for applyStoredRolesSync() to avoid repeated JSON.parse in render loops
    let _rolesCacheRaw = null;
    let _rolesCacheMeta = null;
    let _rolesCacheEmpsRef = null;
    let _rolesCacheJobsRef = null;
    let _rolesCacheEmpsLen = -1;
    let _rolesCacheJobsLen = -1;

    const USER_ROLE_LABELS = {
      admin:      { label: 'Administrator',   short: 'Admin',      badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40', textClass: 'text-emerald-400' },
      pm:         { label: 'Project Manager', short: 'PM',         badgeClass: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',   textClass: 'text-indigo-400' },
      supervisor: { label: 'Supervisor',      short: 'Supervisor', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/40',     textClass: 'text-amber-400' },
      crew:       { label: 'Crew Member',     short: 'Crew',       badgeClass: 'bg-slate-700/60 text-slate-300 border-slate-600',        textClass: 'text-slate-400' }
    };

    const APPOINTED_ROLE_DEFAULTS = {
      'jake textor':   { role: 'admin',      email: 'jake@advconcrete.com' },
      'eddie varner':  { role: 'pm',         email: '' },
      'gary salyers':  { role: 'supervisor', email: '' },
      'grant gilbert': { role: 'supervisor', email: '' }
    };

    function escPmHtml(str) {
      if (typeof escCoreHtml === 'function') return escCoreHtml(str);
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function getJobPmName(job) {
      if (!job) return '';
      return String(job.pm_name || job.project_manager || '').trim();
    }

    function jobMatchesEmployeePm(job, emp) {
      if (!job || !emp) return false;
      if (job.pm_employee_id && String(job.pm_employee_id) === String(emp.id)) return true;
      const jobPm = getJobPmName(job).toLowerCase();
      if (!jobPm) return false;
      const fullLower = String(emp.full_name || '').trim().toLowerCase();
      const sageLower = String(emp.sage_name || '').trim().toLowerCase();
      return (fullLower && jobPm === fullLower) || (sageLower && jobPm === sageLower);
    }

    function invalidateRolesSyncCache() {
      _rolesCacheRaw = null;
      _rolesCacheMeta = null;
      _rolesCacheEmpsRef = null;
      _rolesCacheJobsRef = null;
      _rolesCacheEmpsLen = -1;
      _rolesCacheJobsLen = -1;
    }

    function applyStoredRolesSync(force = false) {
      try {
        const raw = localStorage.getItem('fieldops_roles_pm_meta') || '';
        const empsRef = Array.isArray(state?.employees) ? state.employees : null;
        const jobsRef = Array.isArray(state?.jobs) ? state.jobs : null;
        const empsLen = empsRef ? empsRef.length : 0;
        const jobsLen = jobsRef ? jobsRef.length : 0;

        if (
          !force &&
          raw === _rolesCacheRaw &&
          empsRef === _rolesCacheEmpsRef &&
          jobsRef === _rolesCacheJobsRef &&
          empsLen === _rolesCacheEmpsLen &&
          jobsLen === _rolesCacheJobsLen
        ) {
          return;
        }

        let meta;
        if (raw === _rolesCacheRaw && _rolesCacheMeta) {
          meta = _rolesCacheMeta;
        } else {
          meta = raw ? JSON.parse(raw) : { empRoles: {}, jobPms: {} };
          _rolesCacheRaw = raw;
          _rolesCacheMeta = meta;
        }

        if (!meta.v3_fixed) {
          meta.empRoles = meta.empRoles || {};
          Object.entries(APPOINTED_ROLE_DEFAULTS).forEach(([lowerName, cfg]) => {
            (empsRef || []).forEach(e => {
              if ((e.full_name || '').trim().toLowerCase() === lowerName) {
                meta.empRoles[e.id] = { role: cfg.role, email: e.email || cfg.email || '', explicitly_saved: true };
                meta.empRoles[e.full_name] = { role: cfg.role, email: e.email || cfg.email || '', explicitly_saved: true };
                e.role = cfg.role;
                if (cfg.email && !e.email) e.email = cfg.email;
              }
            });
          });
          meta.v3_fixed = true;
          try {
            const serialized = JSON.stringify(meta);
            localStorage.setItem('fieldops_roles_pm_meta', serialized);
            _rolesCacheRaw = serialized;
            _rolesCacheMeta = meta;
          } catch (e) {}
        }

        if (meta.empRoles && empsRef) {
          empsRef.forEach(e => {
            const lowerName = (e.full_name || '').trim().toLowerCase();
            const dbRole = (e.role || '').toLowerCase().trim();
            const saved = meta.empRoles[e.id] || meta.empRoles[e.full_name];
            if (dbRole === 'admin' || dbRole === 'pm' || dbRole === 'supervisor') {
              if (saved?.email && !e.email) e.email = saved.email;
            } else if (saved && saved.role && (saved.role !== 'crew' || saved.explicitly_saved)) {
              e.role = saved.role;
              if (saved.email && !e.email) e.email = saved.email;
            } else if (APPOINTED_ROLE_DEFAULTS[lowerName]) {
              e.role = APPOINTED_ROLE_DEFAULTS[lowerName].role;
              if (APPOINTED_ROLE_DEFAULTS[lowerName].email && !e.email) {
                e.email = APPOINTED_ROLE_DEFAULTS[lowerName].email;
              }
            }
          });
        }

        if (meta.jobPms && jobsRef) {
          jobsRef.forEach(j => {
            const saved = meta.jobPms[j.id] || meta.jobPms[j.name];
            if (saved) {
              if (!j.pm_name && !j.project_manager && saved.pm_name) {
                j.pm_name = saved.pm_name;
              }
              if (!j.pm_email && saved.pm_email) j.pm_email = saved.pm_email;
              if (!j.pm_employee_id && saved.pm_employee_id) j.pm_employee_id = saved.pm_employee_id;
            }
          });
        }

        _rolesCacheEmpsRef = empsRef;
        _rolesCacheJobsRef = jobsRef;
        _rolesCacheEmpsLen = empsLen;
        _rolesCacheJobsLen = jobsLen;
      } catch (e) {}
    }

    function getEmployeeRole(emp) {
      applyStoredRolesSync();
      if (!emp) return 'crew';
      const lowerName = (emp.full_name || '').trim().toLowerCase();
      const r = (emp.role || '').toLowerCase().trim();
      if (r === 'admin' || r === 'pm' || r === 'supervisor') return r;
      if (APPOINTED_ROLE_DEFAULTS[lowerName]) return APPOINTED_ROLE_DEFAULTS[lowerName].role;
      return 'crew';
    }

    function getActiveUserEffectiveRole() {
      applyStoredRolesSync();
      if (typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId) {
        const emp = (state.employees || []).find(e => e.id === activeCrewEmployeeId);
        if (emp) return getEmployeeRole(emp);
      }
      if (typeof currentRole !== 'undefined' && (currentRole === 'admin' || currentRole === 'pm' || currentRole === 'supervisor')) {
        return currentRole;
      }
      return 'crew';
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
                  class="hidden absolute right-0 mt-1.5 w-52 rounded-xl bg-slate-900 border border-slate-700 shadow-2xl p-1.5 space-y-1 z-40">
                  <button type="button" onclick="closePmManageMenu(); openAssignPmToExistingJobsModal();"
                    class="w-full px-2.5 py-2 rounded-lg hover:bg-slate-800 text-left text-xs font-semibold text-slate-200 flex items-center gap-2">
                    <span>✎</span><span>Edit Job PMs / Emails</span>
                  </button>
                  <button type="button" onclick="closePmManageMenu(); openUserRolesManagerModal();"
                    class="w-full px-2.5 py-2 rounded-lg hover:bg-slate-800 text-left text-xs font-semibold text-slate-200 flex items-center gap-2">
                    <span>👥</span><span>User Levels &amp; Roles</span>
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

    async function loadPmPortalData() {
      applyStoredRolesSync();
      try {
        const cached = localStorage.getItem('fieldops_job_time_entries');
        if (cached) jobTimeEntries = JSON.parse(cached);
      } catch (e) {}

      if (supabaseClient && isOnline) {
        try {
          const safeCols = window.SAFE_EMPLOYEE_COLUMNS || 'id, sage_emp_id, full_name, sage_name, username, role, active, email, can_self_clock, default_work_class_id, hire_date, pto_bal, pto_override, last_anniversary_grant_year';
          const fetchRows = typeof window.fetchAllSupabaseRows === 'function' ? window.fetchAllSupabaseRows : null;

          const [jobsRes, empRes, timeRes, metaRes] = await Promise.all([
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
                  orders: [{ column: 'work_date', ascending: false, nullsFirst: false }]
                })
              : supabaseClient.from('job_time_entries').select('*').order('work_date', { ascending: false }),
            supabaseClient.from('app_settings').select('ocr_api_key').eq('id', 'roles_pm_meta').maybeSingle()
          ]);

          if (!metaRes.error && metaRes.data?.ocr_api_key) {
            try {
              localStorage.setItem('fieldops_roles_pm_meta', metaRes.data.ocr_api_key);
              invalidateRolesSyncCache();
            } catch (e) {}
          }
          if (!jobsRes.error && Array.isArray(jobsRes.data)) {
            state.jobs = jobsRes.data;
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
            try { localStorage.setItem('fieldops_job_time_entries', JSON.stringify(jobTimeEntries)); } catch (e) {}
          }
        } catch (e) {}
      }

      applyStoredRolesSync(true);
      refreshRoleUiVisibility();
    }

    async function persistRolesAndPmMeta() {
      const empRoles = {};
      (state.employees || []).forEach(e => {
        const r = (e.role || '').toLowerCase().trim() || getEmployeeRole(e);
        empRoles[e.id] = { role: r, email: e.email || '', explicitly_saved: true };
        empRoles[e.full_name] = { role: r, email: e.email || '', explicitly_saved: true };
      });
      const jobPms = {};
      (state.jobs || []).forEach(j => {
        const pmName = getJobPmName(j);
        if (pmName || j.pm_email) {
          jobPms[j.id] = { pm_name: pmName, pm_email: j.pm_email || '', pm_employee_id: j.pm_employee_id || '' };
          jobPms[j.name] = { pm_name: pmName, pm_email: j.pm_email || '', pm_employee_id: j.pm_employee_id || '' };
        }
      });

      const payloadObj = { v3_fixed: true, empRoles, jobPms };
      try {
        localStorage.setItem('fieldops_roles_pm_meta', JSON.stringify(payloadObj));
        invalidateRolesSyncCache();
      } catch (e) {}

      if (supabaseClient && isOnline) {
        try {
          await supabaseClient.from('app_settings').upsert({
            id: 'roles_pm_meta',
            ocr_api_key: JSON.stringify(payloadObj),
            updated_at: new Date().toISOString()
          });
        } catch (e) {}
      }
    }

    // 2. Ensure Side Menu & Top Quick-Switch Bar Work for Admin, PM, Supervisor & Crew
    function ensureMenuButtonsExist() {
      const receiptsBtn = document.getElementById('menuFeatReceipts');
      if (!receiptsBtn || !receiptsBtn.parentNode) return;
      const mainFeaturesContainer = receiptsBtn.parentNode;

      ['menuFeatForms', 'menuFeatTimecards'].forEach(id => {
        const btn = document.getElementById(id);
        if (btn && btn.parentNode !== mainFeaturesContainer) {
          mainFeaturesContainer.appendChild(btn);
        }
      });

      stripPayrollUiFromPmHub();

      if (!document.getElementById('menuFeatMyPersonalCard')) {
        const myCardBtn = document.createElement('button');
        myCardBtn.id = 'menuFeatMyPersonalCard';
        myCardBtn.setAttribute('onclick', 'openMyPersonalCardView()');
        myCardBtn.className = 'hidden w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-xs font-semibold text-slate-300 hover:bg-slate-800 hover:text-white transition';
        myCardBtn.innerHTML = `
          <span class="flex items-center gap-2.5">
            <svg class="w-4 h-4 text-emerald-400" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z"/></svg>
            <span id="menuMyCardLabel">My Personal Card</span>
          </span>
          <span class="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[10px] font-mono">Card</span>
        `;
        mainFeaturesContainer.insertBefore(myCardBtn, receiptsBtn.nextSibling);
      }

      let pmBtn = document.getElementById('menuFeatPmPortal');
      if (!pmBtn) {
        pmBtn = document.createElement('button');
        pmBtn.id = 'menuFeatPmPortal';
        pmBtn.setAttribute('onclick', "selectMenuFeature('pm_portal')");
        pmBtn.className = 'w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-xs font-semibold text-slate-300 hover:bg-slate-800 hover:text-white transition';
        pmBtn.innerHTML = `
          <span class="flex items-center gap-2.5">
            <svg class="w-4 h-4 text-indigo-400" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"/></svg>
            PM Project Hub
          </span>
          <span id="pmMenuBadge" class="px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 text-[10px] font-mono">PM</span>
        `;
      }
      if (pmBtn.parentNode !== mainFeaturesContainer) {
        mainFeaturesContainer.appendChild(pmBtn);
      }

      let roleBtn = document.getElementById('menuFeatUserRoles');
      if (!roleBtn) {
        roleBtn = document.createElement('button');
        roleBtn.id = 'menuFeatUserRoles';
        roleBtn.setAttribute('onclick', 'closeSideMenu(); openUserRolesManagerModal();');
        roleBtn.className = 'w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-xs font-semibold text-slate-300 hover:bg-slate-800 hover:text-white transition';
        roleBtn.innerHTML = `
          <span class="flex items-center gap-2.5">
            <svg class="w-4 h-4 text-amber-400" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z"/></svg>
            User Levels &amp; Roles
          </span>
          <span class="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 text-[10px] font-mono">Admin</span>
        `;
      }
      if (roleBtn.parentNode !== mainFeaturesContainer) {
        mainFeaturesContainer.appendChild(roleBtn);
      }

      const mainEl = document.querySelector('main');
      if (mainEl && !document.getElementById('roleWorkspaceQuickBar')) {
        const bar = document.createElement('div');
        bar.id = 'roleWorkspaceQuickBar';
        bar.className = 'hidden mb-3 bg-slate-900 border border-slate-800 rounded-xl p-2.5 flex flex-wrap items-center justify-between gap-2';
        mainEl.insertBefore(bar, mainEl.firstChild);
      }
    }

    window.openMyPersonalCardView = function() {
      adminViewingPersonalCard = true;
      document.getElementById('viewPmPortal')?.classList.add('hidden');
      document.getElementById('viewOtherModule')?.classList.add('hidden');
      document.getElementById('viewAdmin')?.classList.add('hidden');
      document.getElementById('viewCrew')?.classList.remove('hidden');
      const emp = (state.employees || []).find(e => e.id === activeCrewEmployeeId);
      document.getElementById('topBarPageTitle').textContent = emp ? `My Card` : 'My Card & Receipts';
      closeSideMenu();
      if (typeof renderCrewView === 'function') renderCrewView();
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
      const isAssignedPmOnAnyJob = emp && (state.jobs || []).some(j => jobMatchesEmployeePm(j, emp));
      const isPmOrSupv = (effRole === 'pm' || effRole === 'supervisor' || isAssignedPmOnAnyJob);

      if (isAdmin && typeof currentRole !== 'undefined' && currentRole === 'crew') {
        currentRole = 'admin';
      }

      syncPmHubAdminControls();

      const drawer = document.getElementById('sideMenuDrawer');
      if (drawer) {
        Array.from(drawer.children).forEach(child => child.classList.remove('hidden'));
        const receiptsBtn = document.getElementById('menuFeatReceipts');
        if (receiptsBtn && receiptsBtn.parentElement) {
          receiptsBtn.parentElement.classList.remove('hidden');
          if (receiptsBtn.parentElement.parentElement) {
            receiptsBtn.parentElement.parentElement.classList.remove('hidden');
          }
        }

        drawer.querySelectorAll('p, div, span').forEach(el => {
          const txt = (el.textContent || '').trim();
          if (
            el.dataset.roleSubtitle === '1' ||
            txt === 'Crew Member' ||
            txt === 'Admin Portal' ||
            txt === 'Administrator' ||
            txt === 'Project Manager' ||
            txt === 'Supervisor'
          ) {
            if (el.children.length === 0) {
              el.dataset.roleSubtitle = '1';
              el.textContent = emp ? roleInfo.label : (isAdmin ? 'Admin Portal' : roleInfo.label);
              el.className = `text-[11px] font-semibold ${roleInfo.textClass}`;
            }
          }
        });

        const drawerTitleEl = document.getElementById('drawerUserName') || document.getElementById('sideMenuUserName');
        if (drawerTitleEl && emp) {
          drawerTitleEl.textContent = emp.full_name;
        }
      }

      const topUserBadge = document.getElementById('topBarUserName') || document.getElementById('activeUserBadgeText') || document.getElementById('topBarUserLabel');
      if (topUserBadge && emp) {
        topUserBadge.textContent = effRole === 'crew' ? emp.full_name : `${roleInfo.short}: ${emp.full_name}`;
      }

      ['drawerAdminSection', 'drawerOptionsSection', 'drawerResetDataBtn', 'drawerAdminPages', 'drawerAdminTools', 'btnDrawerResetData'].forEach(id => {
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
        pmBtn.classList.toggle('hidden', !(isAdmin || isPmOrSupv));
        const badge = document.getElementById('pmMenuBadge');
        if (badge) badge.textContent = effRole === 'supervisor' ? 'Supv' : 'PM';
      }

      const futureWrap = document.getElementById('drawerAdminFutureFeatures');
      if (futureWrap) futureWrap.classList.toggle('hidden', !(isAdmin || isPmOrSupv));

      const tcBtn = document.getElementById('menuFeatTimecards');
      if (tcBtn) tcBtn.classList.remove('hidden');

      const roleMenuBtn = document.getElementById('menuFeatUserRoles');
      if (roleMenuBtn) roleMenuBtn.classList.toggle('hidden', !isAdmin);

      const allowCrewForms = localStorage.getItem('fieldops_allow_crew_forms') === 'true';
      const formsBtn = document.getElementById('menuFeatForms');
      if (formsBtn) {
        formsBtn.classList.toggle('hidden', !(isAdmin || isPmOrSupv || allowCrewForms));
      }

      // Compact Quick-Switch Bar for PMs & Supervisors
      const quickBar = document.getElementById('roleWorkspaceQuickBar');
      const loginView = document.getElementById('loginScreen') || document.getElementById('viewLogin');
      const isLoggedOut = loginView && !loginView.classList.contains('hidden');

      if (quickBar) {
        if (!isLoggedOut && !isAdmin && isPmOrSupv && emp) {
          const empCards = (state.cards || []).filter(c => (c.assigned_employee_id || c.employee_id) === emp.id);
          const cNum = empCards.length ? String(empCards[0].last_four || empCards[0].last4 || '').trim() : '';
          quickBar.classList.remove('hidden');
          quickBar.innerHTML = `
            <div class="flex items-center gap-2 min-w-0">
              <span class="px-2 py-0.5 rounded border text-[10px] font-extrabold shrink-0 ${roleInfo.badgeClass}">${roleInfo.short}</span>
              <span class="text-xs font-bold text-white truncate">${escPmHtml(emp.full_name)}</span>
            </div>
            <div class="flex items-center gap-1.5">
              <button type="button" onclick="selectMenuFeature('pm_portal')" class="h-8 px-2.5 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 font-extrabold text-xs">
                PM Hub
              </button>
              ${cNum ? `
                <button type="button" onclick="openMyPersonalCardView()" class="h-8 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 font-bold text-xs">
                  My Card •••• ${escPmHtml(cNum)}
                </button>
              ` : ''}
              <button type="button" onclick="selectMenuFeature('forms')" class="h-8 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-bold text-xs">
                Forms
              </button>
            </div>
          `;
        } else {
          quickBar.classList.add('hidden');
        }
      }

      // Auto-route Project Managers to their PM Project Hub when they first log in
      const sessionKey = isLoggedOut ? null : `${effRole}_${activeCrewEmployeeId || 'root'}`;
      if (sessionKey && sessionKey !== lastLoggedInUserSessionKey) {
        lastLoggedInUserSessionKey = sessionKey;
        if (!isAdmin && (effRole === 'pm' || isAssignedPmOnAnyJob)) {
          setTimeout(() => selectMenuFeature('pm_portal'), 50);
        }
      } else if (!sessionKey) {
        lastLoggedInUserSessionKey = null;
      }
    }

    const _baseLoadStateFromDB = window.loadStateFromDB;
    if (typeof _baseLoadStateFromDB === 'function') {
      window.loadStateFromDB = async function() {
        const loaded = await _baseLoadStateFromDB.apply(this, arguments);
        setTimeout(() => {
          applyStoredRolesSync(true);
          refreshRoleUiVisibility();
        }, 30);
        return loaded;
      };
    }

    const _baseOpenSideMenu = window.openSideMenu;
    window.openSideMenu = function() {
      refreshRoleUiVisibility();
      if (_baseOpenSideMenu) _baseOpenSideMenu();
      refreshRoleUiVisibility();
    };

    const _baseRenderAll = window.renderAll;
    window.renderAll = function() {
      refreshRoleUiVisibility();
      if (_baseRenderAll) _baseRenderAll();
      refreshRoleUiVisibility();
      if (adminViewingPersonalCard && getActiveUserEffectiveRole() === 'admin' && activeCrewEmployeeId) {
        document.getElementById('viewAdmin')?.classList.add('hidden');
        document.getElementById('viewCrew')?.classList.remove('hidden');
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
      const isAssignedPm = emp && (state.jobs || []).some(j => jobMatchesEmployeePm(j, emp));

      if (featureKey === 'pm_portal' || featureKey === 'timecards') {
        if (effRole !== 'admin' && effRole !== 'pm' && effRole !== 'supervisor' && !isAssignedPm) {
          closeSideMenu();
          return showSimpleToast('PM Project Hub requires PM, Supervisor, or Admin level', true);
        }
        ensureCleanPmPortalLayout();
        const hubLabel = effRole === 'supervisor' ? 'Supervisor Job Hub' : 'PM Project Hub';
        const viewMeta = {
          pm_portal: { top: hubLabel,     eye: 'Project Workspace', h1: hubLabel,     tab: 'docs' },
          timecards: { top: 'Time Cards', eye: 'Crew Timekeeping',  h1: 'Time Cards', tab: 'hours' }
        };
        const cfg = viewMeta[featureKey] || viewMeta.pm_portal;
        activePmPortalTab = cfg.tab;

        document.getElementById('topBarPageTitle').textContent = cfg.top;
        const eyeEl = document.getElementById('pmHubEyebrow');
        const h1El = document.getElementById('pmHubMainHeading');
        if (eyeEl) eyeEl.textContent = cfg.eye;
        if (h1El) h1El.textContent = cfg.h1;

        document.getElementById('viewCrew')?.classList.add('hidden');
        document.getElementById('viewAdmin')?.classList.add('hidden');
        document.getElementById('viewOtherModule')?.classList.add('hidden');
        if (pmSection) pmSection.classList.remove('hidden');
        closeSideMenu();
        switchPmPortalTab(cfg.tab);
        initPmPortalView();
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
        return;
      }

      if (_baseSelectMenuFeature) _baseSelectMenuFeature(featureKey);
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
      applyStoredRolesSync();
      ensureMenuButtonsExist();
      ensureCleanPmPortalLayout();
      stripPayrollUiFromPmHub();
      refreshRoleUiVisibility();
      setTimeout(async () => {
        await loadPmPortalData();
        ensureCleanPmPortalLayout();
        stripPayrollUiFromPmHub();
        refreshRoleUiVisibility();
      }, 300);
    })();

    // =========================================================================
    // 4. ADMIN USER LEVELS & ROLES MODAL (ACTIVE/INACTIVE PILLS + RPC-BACKED)
    // =========================================================================
    function applyUserRolesModalFilters() {
      const q = String(rolesModalSearchQuery || '').trim().toLowerCase();
      const rows = document.querySelectorAll('#rolesModalListContainer [data-role-row]');
      let visibleCount = 0;
      rows.forEach(row => {
        const isActive = row.getAttribute('data-emp-active') === '1';
        const statusOk =
          rolesModalStatusFilter === 'all' ||
          (rolesModalStatusFilter === 'active' && isActive) ||
          (rolesModalStatusFilter === 'inactive' && !isActive);
        const hay = row.getAttribute('data-search-text') || '';
        const match = statusOk && (!q || hay.includes(q));
        row.classList.toggle('hidden', !match);
        if (match) visibleCount += 1;
      });
      const emptyEl = document.getElementById('rolesModalEmptySearch');
      if (emptyEl) emptyEl.classList.toggle('hidden', visibleCount > 0);

      const pillsEl = document.getElementById('rolesModalStatusPills');
      if (pillsEl) {
        const allEmps = state.employees || [];
        const activeCount = allEmps.filter(e => e.active !== false).length;
        const inactiveCount = allEmps.length - activeCount;
        const pillClass = (key, activeColor) =>
          rolesModalStatusFilter === key
            ? `px-2.5 py-1 rounded-lg text-[11px] font-bold ${activeColor} shadow`
            : 'px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-900 text-slate-400 hover:text-white border border-slate-700';

        pillsEl.innerHTML = `
          <button type="button" onclick="setUserRolesModalStatusFilter('active')" class="${pillClass('active', 'bg-emerald-600 text-white')}">
            Active (${activeCount})
          </button>
          <button type="button" onclick="setUserRolesModalStatusFilter('inactive')" class="${pillClass('inactive', 'bg-amber-600 text-slate-950')}">
            Inactive (${inactiveCount})
          </button>
          <button type="button" onclick="setUserRolesModalStatusFilter('all')" class="${pillClass('all', 'bg-indigo-600 text-white')}">
            All (${allEmps.length})
          </button>
        `;
      }
    }

    window.setUserRolesModalStatusFilter = function(filterKey) {
      rolesModalStatusFilter = filterKey;
      applyUserRolesModalFilters();
    };

    window.filterUserRolesModalList = function(query) {
      rolesModalSearchQuery = String(query || '');
      applyUserRolesModalFilters();
    };

    window.onRoleSelectChange = function(empId, newRole) {
      const emailRow = document.getElementById(`roleEmailWrap_${empId}`);
      const emailInp = document.getElementById(`roleEmail_${empId}`);
      if (!emailRow) return;
      const shouldShow = newRole === 'pm' || newRole === 'admin' || Boolean(emailInp?.value?.trim());
      emailRow.classList.toggle('hidden', !shouldShow);
    };

    window.openUserRolesManagerModal = function openUserRolesManagerModal() {
      if (typeof closeSideMenu === 'function') closeSideMenu();
      if (getActiveUserEffectiveRole() !== 'admin') {
        return showSimpleToast('Only Administrators can change user levels', true);
      }
      rolesModalStatusFilter = 'active';
      rolesModalSearchQuery = '';
      const emps = [...(state.employees || [])].sort((a, b) => (a.full_name || '').localeCompare(b.full_name || ''));

      document.getElementById('modalTitle').textContent = 'User Levels & Roles';
      document.getElementById('modalBody').innerHTML = `
        <div class="flex flex-col max-h-[72dvh] text-xs">
          <!-- Fixed Filter Pills + Search Bar -->
          <div class="shrink-0 pb-2.5 space-y-2 border-b border-slate-800">
            <div id="rolesModalStatusPills" class="flex flex-wrap items-center gap-1.5"></div>
            <input type="search" id="rolesModalSearchInput" oninput="filterUserRolesModalList(this.value)"
              placeholder="Search employees by name, username, or role..."
              class="w-full h-9 px-3 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-500" />
            <div class="text-[11px] text-slate-400">
              Email routing fields appear automatically for <strong>PM</strong> and <strong>Admin</strong> roles.
            </div>
          </div>

          <!-- Scrollable Compact Employee Rows -->
          <div id="rolesModalListContainer" class="flex-1 min-h-0 overflow-y-auto custom-scroll py-2 space-y-1.5 pr-0.5">
            ${emps.map(e => {
              const role = getEmployeeRole(e);
              const isAct = e.active !== false;
              const showEmail = role === 'pm' || role === 'admin' || Boolean((e.email || '').trim());
              const searchKey = `${(e.full_name || '').toLowerCase()} ${(e.sage_name || '').toLowerCase()} ${(e.username || '').toLowerCase()} ${role}`;
              return `
                <div data-role-row="1" data-emp-active="${isAct ? '1' : '0'}" data-search-text="${escPmHtml(searchKey)}"
                  class="p-2 rounded-lg bg-slate-950 border border-slate-800 space-y-1.5 ${isAct ? '' : 'opacity-65'}">
                  <div class="flex items-center justify-between gap-2">
                    <div class="font-bold text-white truncate min-w-0 flex-1">
                      ${escPmHtml(e.full_name)}
                      ${!isAct ? `<span class="text-[10px] text-amber-400 ml-1">(Inactive)</span>` : ''}
                    </div>
                    <select id="roleSelect_${e.id}" onchange="onRoleSelectChange('${e.id}', this.value)"
                      class="w-36 shrink-0 h-8 bg-slate-900 border border-slate-700 rounded-md px-2 text-xs text-white font-semibold focus:outline-none focus:border-sky-500">
                      <option value="crew" ${role === 'crew' ? 'selected' : ''}>Crew</option>
                      <option value="supervisor" ${role === 'supervisor' ? 'selected' : ''}>Supervisor</option>
                      <option value="pm" ${role === 'pm' ? 'selected' : ''}>Project Manager</option>
                      <option value="admin" ${role === 'admin' ? 'selected' : ''}>Admin</option>
                    </select>
                  </div>
                  <div id="roleEmailWrap_${e.id}" class="${showEmail ? '' : 'hidden'}">
                    <input type="email" id="roleEmail_${e.id}" value="${escPmHtml(e.email || '')}"
                      placeholder="Email for PDF / PM routing"
                      class="w-full h-8 bg-slate-900 border border-slate-700 rounded-md px-2.5 text-white font-mono text-[11px] focus:outline-none focus:border-sky-500" />
                  </div>
                </div>
              `;
            }).join('')}
            <div id="rolesModalEmptySearch" class="hidden py-6 text-center text-slate-500 text-xs">
              No matching employees found.
            </div>
          </div>

          <!-- Pinned Footer (Never Clips) -->
          <div class="shrink-0 flex gap-2 pt-2.5 border-t border-slate-800">
            <button id="btnSaveAllUserRoles" onclick="saveAllUserRoles()" class="flex-1 h-10 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold shadow">
              Save All Levels
            </button>
            <button onclick="closeModal()" class="px-4 h-10 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold border border-slate-700">
              Cancel
            </button>
          </div>
        </div>
      `;
      document.getElementById('appModal').classList.remove('hidden');
      applyUserRolesModalFilters();
    };

    window.saveAllUserRoles = async function() {
      if (getActiveUserEffectiveRole() !== 'admin') {
        return showSimpleToast('Only Administrators can change user levels', true);
      }
      const saveBtn = document.getElementById('btnSaveAllUserRoles');
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';
      }

      const changedEmps = [];
      const changedJobEmails = [];

      (state.employees || []).forEach(e => {
        const rSel = document.getElementById(`roleSelect_${e.id}`);
        const emInp = document.getElementById(`roleEmail_${e.id}`);
        const prevRole = getEmployeeRole(e);
        const prevEmail = (e.email || '').trim();
        const nextRole = rSel ? rSel.value : prevRole;
        const nextEmail = emInp ? emInp.value.trim() : prevEmail;

        if (nextRole !== prevRole || nextEmail !== prevEmail) {
          e.role = nextRole;
          e.email = nextEmail || null;
          changedEmps.push({ id: e.id, patch: { role: nextRole, email: nextEmail || null } });
        }

        if (e.email) {
          (state.jobs || []).forEach(j => {
            if (jobMatchesEmployeePm(j, e) && !j.pm_email) {
              j.pm_email = e.email;
              changedJobEmails.push({ id: j.id, patch: { pm_email: e.email } });
            }
          });
        }
      });

      let rpcErrors = 0;
      if (typeof window.actUpdateEmployee === 'function' && changedEmps.length > 0) {
        for (let i = 0; i < changedEmps.length; i += 4) {
          const slice = changedEmps.slice(i, i + 4);
          const results = await Promise.all(slice.map(c => window.actUpdateEmployee(c.id, c.patch)));
          results.forEach(res => { if (!res?.ok) rpcErrors += 1; });
        }
      }

      if (typeof window.actUpdateJob === 'function' && changedJobEmails.length > 0) {
        for (let i = 0; i < changedJobEmails.length; i += 4) {
          const slice = changedJobEmails.slice(i, i + 4);
          await Promise.all(slice.map(c => window.actUpdateJob(c.id, c.patch)));
        }
      }

      await persistRolesAndPmMeta();
      await saveState();
      refreshRoleUiVisibility();
      closeModal();
      if (!document.getElementById('viewPmPortal')?.classList.contains('hidden')) {
        initPmPortalView();
      }
      showSimpleToast(
        rpcErrors > 0 ? `Saved with ${rpcErrors} server sync warning(s)` : 'User Levels & Roles Updated!',
        rpcErrors > 0
      );
    };

    // =========================================================================
    // 5. JOB PM ASSIGNMENT (RPC-BACKED, SEARCHABLE, STRICTLY ADMINS ONLY)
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
                    <input type="text" list="pmRosterList" id="editJobPmName_${j.id}" value="${escPmHtml(pmDisplay)}" placeholder="PM Full Name" class="h-8 bg-slate-900 border border-slate-700 rounded-md px-2.5 text-white font-semibold" />
                    <input type="email" id="editJobPmEmail_${j.id}" value="${escPmHtml(j.pm_email || '')}" placeholder="PM Email Address" class="h-8 bg-slate-900 border border-slate-700 rounded-md px-2.5 text-white font-mono text-[11px]" />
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
        const nextEmpId = matchedEmp ? matchedEmp.id : (pmName ? (j.pm_employee_id || null) : null);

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

        if (matchedEmp) {
          const empPatch = {};
          if (pmEmail && !matchedEmp.email) {
            matchedEmp.email = pmEmail;
            empPatch.email = pmEmail;
          }
          if (getEmployeeRole(matchedEmp) === 'crew') {
            matchedEmp.role = 'pm';
            empPatch.role = 'pm';
          }
          if (Object.keys(empPatch).length > 0) {
            changedEmpsMap.set(matchedEmp.id, { ...(changedEmpsMap.get(matchedEmp.id) || {}), ...empPatch });
          }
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
          await Promise.all(slice.map(([id, patch]) => window.actUpdateEmployee(id, patch)));
        }
      }

      await persistRolesAndPmMeta();
      await saveState();
      closeModal();
      if (!document.getElementById('viewPmPortal')?.classList.contains('hidden')) {
        initPmPortalView();
      }
      showSimpleToast(
        rpcErrors > 0 ? `Saved with ${rpcErrors} server sync warning(s)` : 'Project Manager Assignments Saved!',
        rpcErrors > 0
      );
    };

    // =========================================================================
    // 6. AUTO-FILL PM EMAIL WHEN JOB IS SELECTED ON ANY PDF FORM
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
          if (f.type === 'text' && /\b(job\s*name|project\s*name|job\s*#?)\b/i.test(f.label || '')) {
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
    // 7. PROJECT MANAGER PORTAL: DOCS, RECEIPTS/INVOICES & HOURS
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
      const pmMap = new Map(); // lower -> canonical display name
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

    function handlePmPortalFilterChange() {
      const selectedPm = document.getElementById('pmPortalSelectedPm')?.value || 'ALL';
      const jobSelect = document.getElementById('pmPortalSelectedJob');
      if (!jobSelect) return;

      const prevJob = jobSelect.value || jobSelect.dataset.prevVal || 'ALL';
      const matchingJobs = (state.jobs || []).filter(j => {
        if (selectedPm === 'ALL') return true;
        return getJobPmName(j).toLowerCase() === selectedPm.trim().toLowerCase();
      });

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
      const selectedPm = document.getElementById('pmPortalSelectedPm')?.value || 'ALL';
      const selectedJob = document.getElementById('pmPortalSelectedJob')?.value || 'ALL';

      const pmJobs = (state.jobs || []).filter(j => {
        const nameMatch = selectedJob === 'ALL' || (j.name || '').trim().toLowerCase() === selectedJob.trim().toLowerCase();
        const pmMatch = selectedPm === 'ALL' || getJobPmName(j).toLowerCase() === selectedPm.trim().toLowerCase();
        return nameMatch && pmMatch;
      });

      const allowedJobNames = new Set(pmJobs.map(j => (j.name || '').trim().toLowerCase()).filter(Boolean));
      const allowedJobIds   = new Set(pmJobs.map(j => String(j.id || '').trim().toLowerCase()).filter(Boolean));

      if (selectedJob !== 'ALL') {
        allowedJobNames.add(selectedJob.trim().toLowerCase());
      }

      const recordBelongsToFilter = rec => {
        const info = resolveRecordJobInfo(rec);
        const rName = (info.jobName || '').trim().toLowerCase();
        const rId   = (info.jobId || '').trim().toLowerCase();

        if (selectedPm === 'ALL' && selectedJob === 'ALL') {
          return Boolean(rName || rId || (state.jobs || []).length > 0);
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
        return sum + (isNaN(val) ? 0 : val);
      }, 0);
      const totalHours = hoursList.reduce((sum, t) => sum + (Number(t.hours) || 0), 0);

      const docsEl = document.getElementById('pmKpiDocs');
      const receiptsEl = document.getElementById('pmKpiReceipts');
      const hoursEl = document.getElementById('pmKpiHours');
      if (docsEl) docsEl.textContent = docs.length;
      if (receiptsEl) receiptsEl.textContent = `$${totalReceiptSpend.toFixed(2)}`;
      if (hoursEl) hoursEl.textContent = `${totalHours.toFixed(1)} hrs`;

      const body = document.getElementById('pmPortalTabBody');
      if (!body) return;

      if (activePmPortalTab === 'docs') {
        body.innerHTML = `
          <div class="space-y-2.5">
            <div class="flex items-center justify-between gap-2 pb-2 border-b border-slate-800">
              <h2 class="text-xs font-bold uppercase tracking-wider text-slate-300">Project PDFs (${docs.length})</h2>
              <button onclick="selectMenuFeature('forms')" class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs">+ New Form</button>
            </div>
            <div class="divide-y divide-slate-800">
              ${docs.map(d => {
                const jInfo = resolveRecordJobInfo(d);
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
                    ${d.filled_pdf_url ? `<a href="${escPmHtml(d.filled_pdf_url)}" target="_blank" rel="noopener" class="h-8 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-sky-300 font-bold text-xs inline-flex items-center shrink-0">View PDF</a>` : ''}
                  </div>
                `;
              }).join('') || `<p class="text-xs text-slate-500 py-6 text-center">No completed PDF documents for this filter.</p>`}
            </div>
          </div>
        `;
        return;
      }

      if (activePmPortalTab === 'receipts') {
        body.innerHTML = `
          <div class="space-y-2.5">
            <div class="flex items-center justify-between gap-2 pb-2 border-b border-slate-800">
              <h2 class="text-xs font-bold uppercase tracking-wider text-slate-300">Receipts &amp; Charges (${receipts.length})</h2>
              <span class="text-xs font-mono font-bold text-emerald-400">$${totalReceiptSpend.toFixed(2)}</span>
            </div>
            <div class="divide-y divide-slate-800">
              ${receipts.map(r => {
                const amt = r.amount !== null && r.amount !== undefined && r.amount !== '' ? Number(r.amount) : Number(r.ocr_amount || 0);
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
                        <span class="text-emerald-400 font-mono font-bold shrink-0">$${(isNaN(amt) ? 0 : amt).toFixed(2)}</span>
                      </div>
                      <div class="text-[11px] text-slate-400 truncate mt-0.5">
                        <span class="text-sky-300 font-semibold">${escPmHtml(jInfo.jobName || '--')}</span> •
                        <span class="font-mono">${escPmHtml(ccLabel)}</span> • •••• ${escPmHtml(card4)}${dateLabel ? ` • ${escPmHtml(dateLabel)}` : ''}
                      </div>
                    </div>
                    ${r.receipt_image ? `<button onclick="viewReceiptModal('${r.id}')" class="h-8 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 font-bold text-xs shrink-0">View</button>` : `<span class="text-[10px] text-slate-500 shrink-0">No img</span>`}
                  </div>
                `;
              }).join('') || `<p class="text-xs text-slate-500 py-6 text-center">No receipts linked to this filter yet.</p>`}
            </div>
          </div>
        `;
        return;
      }

      if (activePmPortalTab === 'hours') {
        body.innerHTML = `
          <div class="space-y-2.5">
            <div class="flex items-center justify-between gap-2 pb-2 border-b border-slate-800">
              <h2 class="text-xs font-bold uppercase tracking-wider text-slate-300">Crew Hours (${hoursList.length})</h2>
              <span class="text-xs font-mono font-bold text-sky-400">${totalHours.toFixed(1)} hrs</span>
            </div>
            <div class="divide-y divide-slate-800">
              ${hoursList.map(t => `
                <div class="py-2.5 flex items-center justify-between gap-2 text-xs">
                  <div class="min-w-0 flex-1">
                    <div class="font-bold text-white truncate">
                      ${escPmHtml(t.employee_name)} <span class="text-sky-400 font-mono ml-1">${Number(t.hours).toFixed(2)} hrs</span>
                    </div>
                    <div class="text-[11px] text-slate-400 truncate mt-0.5">
                      <span class="text-emerald-300 font-semibold">${escPmHtml(t.job_name)}</span> •
                      <span class="font-mono">${escPmHtml(t.cost_code || 'General')}</span> •
                      ${escPmHtml(t.work_date || '')}${t.notes ? ` • "${escPmHtml(t.notes)}"` : ''}
                    </div>
                  </div>
                  <div class="flex items-center gap-1.5 shrink-0">
                    <button onclick="toggleApproveTimeEntry('${t.id}')" class="h-8 px-2.5 rounded-lg font-bold text-[11px] border ${t.approved_by_pm ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' : 'bg-slate-800 text-slate-300 border-slate-700'}">
                      ${t.approved_by_pm ? '✓ Approved' : 'Approve'}
                    </button>
                    <button onclick="deleteTimeEntry('${t.id}')" title="Delete entry" class="w-8 h-8 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 font-bold text-xs flex items-center justify-center">✕</button>
                  </div>
                </div>
              `).join('') || `<p class="text-xs text-slate-500 py-6 text-center">No hours logged for this filter yet.</p>`}
            </div>
          </div>
        `;
      }
    }

    async function toggleApproveTimeEntry(id) {
      const item = jobTimeEntries.find(t => t.id === id);
      if (!item) return;
      item.approved_by_pm = !item.approved_by_pm;
      try { localStorage.setItem('fieldops_job_time_entries', JSON.stringify(jobTimeEntries)); } catch (e) {}
      if (supabaseClient && isOnline) {
        try { await supabaseClient.from('job_time_entries').update({ approved_by_pm: item.approved_by_pm }).eq('id', id); } catch (e) {}
      }
      renderPmPortalContent();
    }

    async function deleteTimeEntry(id) {
      const target = jobTimeEntries.find(t => t.id === id);
      if (!target) return;
      const label = `${target.employee_name || 'Crew'} (${Number(target.hours || 0).toFixed(2)} hrs — ${target.job_name || 'Job'})`;
      if (!confirm(`Delete time entry for ${label}? This cannot be undone.`)) return;

      jobTimeEntries = jobTimeEntries.filter(t => t.id !== id);
      try { localStorage.setItem('fieldops_job_time_entries', JSON.stringify(jobTimeEntries)); } catch (e) {}
      if (supabaseClient && isOnline) {
        try { await supabaseClient.from('job_time_entries').delete().eq('id', id); } catch (e) {}
      }
      renderPmPortalContent();
      showSimpleToast('Time Entry Removed', true);
    }
