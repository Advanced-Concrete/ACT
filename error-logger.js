// =========================================================================
// ACT MASTER - CLIENT ERROR LOGGER (error-logger.js)
// Zero-conflict drop-in crash & failure logger for field devices
// - Captures unhandled JS errors & unhandled Promise rejections automatically
// - Exposes window.logAppError(module, action, err, extraContext) for manual hooks
// - Attaches active employee, role, current screen, viewport, and online state
// - Queues offline/early-boot errors in localStorage and flushes safely when online
// =========================================================================
(function initACTErrorLogger() {
  'use strict';

  const TABLE_NAME = 'app_error_logs';
  const QUEUE_KEY = 'act_pending_error_logs_v1';
  const MAX_QUEUE = 30;
  const DEDUPE_MS = 5000;
  const MAX_LOGS_PER_MIN = 20;

  const recentSigs = new Map();
  let minuteWindowStart = 0;
  let minuteWindowCount = 0;
  let isFlushing = false;
  let bootPollCount = 0;

  // =========================================================================
  // 1. SAFE ACT CONTEXT HELPERS
  // =========================================================================
  function getSupabase() {
    try {
      return typeof supabaseClient !== 'undefined' && supabaseClient ? supabaseClient : null;
    } catch {
      return null;
    }
  }

  function isAppOnline() {
    try {
      const actOnline = typeof isOnline !== 'undefined' ? Boolean(isOnline) : true;
      return actOnline && navigator.onLine;
    } catch {
      return navigator.onLine;
    }
  }

  function getActiveUserContext() {
    let employeeId = null;
    let userName = null;
    let userRole = 'crew';

    try {
      if (typeof getActiveUserEffectiveRole === 'function') {
        userRole = String(getActiveUserEffectiveRole() || 'crew').toLowerCase();
      } else if (typeof currentRole !== 'undefined' && currentRole) {
        userRole = String(currentRole).toLowerCase();
      }
    } catch {}

    try {
      if (typeof activeCrewEmployeeId !== 'undefined' && activeCrewEmployeeId) {
        employeeId = String(activeCrewEmployeeId);
        if (typeof state !== 'undefined' && Array.isArray(state.employees)) {
          const emp = state.employees.find((e) => String(e.id) === employeeId);
          if (emp?.full_name) userName = String(emp.full_name).trim();
        }
      } else if (userRole === 'admin') {
        employeeId = 'ADMIN';
        userName = 'Administrator';
      }
    } catch {}

    return { employeeId, userName, userRole };
  }

  function extractErrorDetails(err) {
    if (err instanceof Error) {
      return {
        message: err.message || err.name || 'Error',
        stack: (err.stack || '').slice(0, 2000) || null
      };
    }

    if (err && typeof err === 'object') {
      const parts = [
        err.message || err.error_description || err.error || err.statusText,
        err.code ? `[${err.code}]` : '',
        err.details || err.hint || ''
      ].filter(Boolean);

      let msg = parts.join(' — ');
      if (!msg) {
        try {
          msg = JSON.stringify(err);
        } catch {
          msg = 'Unknown object error';
        }
      }
      return {
        message: msg,
        stack: typeof err.stack === 'string' ? err.stack.slice(0, 2000) : null
      };
    }

    return {
      message: String(err || 'Unknown error'),
      stack: null
    };
  }

  function detectRunningAppVersion() {
    try {
      if (typeof window !== 'undefined' && window.ACT_APP_VERSION) {
        return String(window.ACT_APP_VERSION);
      }
      if (typeof document !== 'undefined') {
        const curSrc = document.currentScript?.getAttribute?.('src') || '';
        const scripts = [curSrc];
        if (!curSrc) {
          const el = document.querySelector('script[src*="error-logger.js?v="], script[src*="app-core.js?v="]');
          if (el) scripts.push(el.getAttribute('src') || '');
        }
        for (const s of scripts) {
          const m = String(s || '').match(/[?&]v=([0-9A-Za-z._-]+)/);
          if (m && m[1]) return m[1];
        }
      }
    } catch {}
    return 'unknown';
  }

  const RUNNING_APP_VERSION = detectRunningAppVersion();
  if (typeof window !== 'undefined' && RUNNING_APP_VERSION !== 'unknown') {
    window.ACT_APP_VERSION = RUNNING_APP_VERSION;
  }

  function safeContext(extraContext) {
    const out = {
      appVersion: RUNNING_APP_VERSION,
      screen: document.getElementById('topBarPageTitle')?.textContent?.trim() || '',
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      dpr: window.devicePixelRatio || 1,
      path: window.location.pathname
    };

    if (extraContext && typeof extraContext === 'object') {
      try {
        const serialized = JSON.stringify(extraContext);
        if (serialized && serialized.length <= 4096) {
          Object.assign(out, JSON.parse(serialized));
          out.appVersion = RUNNING_APP_VERSION;
        } else if (serialized) {
          out.truncatedContext = serialized.slice(0, 3600) + '…';
        }
      } catch {
        out.extra = String(extraContext).slice(0, 300);
      }
    }
    return out;
  }

  // =========================================================================
  // 2. OFFLINE QUEUE (RACE-SAFE BY ITEM ID)
  // =========================================================================
  function readQueue() {
    try {
      const raw = window.localStorage.getItem(QUEUE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function writeQueue(items) {
    try {
      if (!items.length) {
        window.localStorage.removeItem(QUEUE_KEY);
      } else {
        window.localStorage.setItem(QUEUE_KEY, JSON.stringify(items.slice(-MAX_QUEUE)));
      }
    } catch {}
  }

  function enqueueOffline(payload) {
    const queue = readQueue();
    queue.push({
      _qid: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      payload
    });
    writeQueue(queue);
  }

  const MAX_ERROR_RETRIES = 5;
  let _rpcVerifiedAvailable = false;

  function getSessionToken() {
    try {
      return typeof window.getActSessionToken === 'function'
        ? (window.getActSessionToken() || null)
        : null;
    } catch {
      return null;
    }
  }

  function isMissingRpcError(err) {
    if (!err) return false;
    const code = String(err.code || '');
    const status = Number(err.status || err.statusCode || 0);
    const msg = String(err.message || '').toLowerCase();
    return (
      code === 'PGRST202' ||
      status === 404 ||
      msg.includes('could not find the function') ||
      (msg.includes('act_log_client_error') && msg.includes('schema cache'))
    );
  }

  function isPermanentErrorFailure(err) {
    if (!err) return false;
    const code = String(err.code || '');
    const status = Number(err.status || err.statusCode || 0);
    if (code.startsWith('22') || code.startsWith('23') || code.startsWith('42') || code === 'PGRST204') return true;
    if (status === 400 || status === 413 || status === 422) return true;
    return false;
  }

  function isTransientOutageError(err) {
    if (!err) return false;
    const code = String(err.code || '');
    const status = Number(err.status || err.statusCode || 0);
    const msg = String(err.message || '').toLowerCase();
    if (status >= 500 || status === 401 || status === 403 || status === 429) return true;
    if (!code && (!status || msg.includes('fetch') || msg.includes('network') || msg.includes('timeout'))) return true;
    return false;
  }

  async function sendErrorEntries(sb, rows) {
    const token = getSessionToken();
    if (!token) {
      return { ok: false, noSession: true, error: { status: 401, message: 'Active session required' } };
    }

    const rpcRes = await sb.rpc('act_log_client_error', {
      p_session_token: token,
      p_entries: rows
    });

    if (!rpcRes.error) {
      if (rpcRes.data && rpcRes.data.ok === true) {
        _rpcVerifiedAvailable = true;
        return { ok: true };
      }
      if (rpcRes.data && rpcRes.data.rate_limited === true) {
        _rpcVerifiedAvailable = true;
        return { ok: false, error: { status: 429, message: rpcRes.data.error || 'Error log rate limited' } };
      }
      const errMsg = String(rpcRes.data?.error || 'Client error log rejected');
      const isAuthErr = /session|unauthoriz|expired|auth|shop code|forbidden/i.test(errMsg);
      return {
        ok: false,
        noSession: isAuthErr,
        error: { status: isAuthErr ? 401 : 400, message: errMsg }
      };
    }

    // Zero-downtime fallback ONLY if act_log_client_error has not been created in Supabase yet
    if (!_rpcVerifiedAvailable && isMissingRpcError(rpcRes.error)) {
      const legacyPayload = rows.length === 1 ? rows[0] : rows;
      const legacyRes = await sb.from(TABLE_NAME).insert(legacyPayload);
      return legacyRes.error ? { ok: false, error: legacyRes.error } : { ok: true };
    }

    return { ok: false, error: rpcRes.error };
  }

  async function flushErrorQueue() {
    if (isFlushing) return;
    const sb = getSupabase();
    if (!sb || !isAppOnline() || !getSessionToken()) return;

    if (!readQueue().length) return;

    isFlushing = true;
    try {
      const MAX_BATCHES_PER_FLUSH = 5;
      for (let batchNum = 0; batchNum < MAX_BATCHES_PER_FLUSH; batchNum += 1) {
        if (!isAppOnline() || !getSessionToken()) break;
        const fullQueue = readQueue();
        if (!fullQueue.length) break;
        // Server RPC accepts up to 20 entries per batch
        const snapshot = fullQueue.slice(0, 20);
        const userCtx = getActiveUserContext();
        const rows = snapshot.map((entry) => {
          const p = entry.payload || entry;
          return {
            occurred_at: p.occurred_at || new Date().toISOString(),
            employee_id: p.employee_id || userCtx.employeeId,
            user_name: p.user_name || userCtx.userName,
            user_role: p.user_role || userCtx.userRole,
            module: p.module || 'global',
            action: p.action || 'queued',
            message: String(p.message || 'Unknown error').slice(0, 500),
            stack: p.stack || null,
            context: p.context || {},
            user_agent: String(p.user_agent || navigator.userAgent || '').slice(0, 300),
            online: typeof p.online === 'boolean' ? p.online : false
          };
        });

        const batchRes = await sendErrorEntries(sb, rows);
        if (batchRes.ok) {
          const sentIds = new Set(snapshot.map((entry) => entry._qid).filter(Boolean));
          const remaining = readQueue().filter((entry) => entry._qid && !sentIds.has(entry._qid));
          writeQueue(remaining);
          if (!remaining.length) break;
          continue;
        }
        if (batchRes.noSession) break;

        const error = batchRes.error;
        const dropIds = new Set();
        const bumpedIds = new Set();

        if (rows.length === 1) {
          const qid = snapshot[0]._qid;
          if (isPermanentErrorFailure(error) || (Number(snapshot[0].attempts) || 0) + 1 >= MAX_ERROR_RETRIES) {
            if (qid) dropIds.add(qid);
          } else if (qid) {
            bumpedIds.add(qid);
          }
        } else if (isTransientOutageError(error)) {
          // Outage/auth/rate-limit failure: do not hammer 20 sequential failing HTTP requests
          snapshot.forEach((entry) => {
            if (!entry._qid) return;
            if ((Number(entry.attempts) || 0) + 1 >= MAX_ERROR_RETRIES) dropIds.add(entry._qid);
            else bumpedIds.add(entry._qid);
          });
        } else {
          // Isolate malformed row(s) while stopping immediately on any network/server outage
          for (let i = 0; i < rows.length; i++) {
            const entry = snapshot[i];
            const qid = entry._qid;
            const singleRes = await sendErrorEntries(sb, [rows[i]]);
            if (singleRes.noSession) break;
            if (singleRes.ok || isPermanentErrorFailure(singleRes.error)) {
              if (qid) dropIds.add(qid);
              continue;
            }
            if (qid) {
              if ((Number(entry.attempts) || 0) + 1 >= MAX_ERROR_RETRIES) dropIds.add(qid);
              else bumpedIds.add(qid);
            }
            if (isTransientOutageError(singleRes.error)) break;
          }
        }

        if (dropIds.size > 0 || bumpedIds.size > 0) {
          const updated = [];
          for (const entry of readQueue()) {
            if (!entry._qid || dropIds.has(entry._qid)) continue;
            if (bumpedIds.has(entry._qid)) {
              const nextAttempts = (Number(entry.attempts) || 0) + 1;
              if (nextAttempts >= MAX_ERROR_RETRIES) continue;
              updated.push({ ...entry, attempts: nextAttempts });
            } else {
              updated.push(entry);
            }
          }
          writeQueue(updated);
        }
        break;
      }
    } catch {
      // Retry on next online event or app boot
    } finally {
      isFlushing = false;
    }
  }

  // =========================================================================
  // 3. MAIN LOGGING ENTRYPOINT
  // =========================================================================
  async function logAppError(module, action, err, extraContext = {}) {
    try {
      const mod = String(module || 'global').slice(0, 80);
      const act = String(action || 'error').slice(0, 120);
      const { message, stack } = extractErrorDetails(err);
      const cleanMessage = String(message || 'Unknown error').slice(0, 500);

      // Dedupe tight error loops (including alternating A/B loops) + per-minute ceiling
      const sig = `${mod}|${act}|${cleanMessage}`;
      const now = Date.now();
      const prevAt = recentSigs.get(sig) || 0;
      if (now - prevAt < DEDUPE_MS) return;
      if (now - minuteWindowStart > 60000) {
        minuteWindowStart = now;
        minuteWindowCount = 0;
      }
      if (minuteWindowCount >= MAX_LOGS_PER_MIN) return;
      minuteWindowCount += 1;
      recentSigs.set(sig, now);
      if (recentSigs.size > 25) {
        for (const [k, ts] of recentSigs) {
          if (now - ts >= DEDUPE_MS) recentSigs.delete(k);
        }
      }

      const userCtx = getActiveUserContext();
      const payload = {
        occurred_at: new Date(now).toISOString(),
        employee_id: userCtx.employeeId,
        user_name: userCtx.userName,
        user_role: userCtx.userRole,
        module: mod,
        action: act,
        message: cleanMessage,
        stack,
        context: safeContext(extraContext),
        user_agent: String(navigator.userAgent || '').slice(0, 300),
        online: isAppOnline()
      };

      const sb = getSupabase();
      if (!sb || !isAppOnline() || !getSessionToken()) {
        enqueueOffline(payload);
        return;
      }

      const res = await sendErrorEntries(sb, [payload]);
      if (!res.ok) {
        enqueueOffline(payload);
      }
    } catch {
      // Never allow the logger itself to crash the app
    }
  }

  // =========================================================================
  // 4. GLOBAL LISTENERS & BOOT FLUSH
  // =========================================================================
  window.addEventListener('error', (event) => {
    const rawMsg = String(event?.message || event?.error?.message || '').trim();
    const file = String(event?.filename || '').trim();
    const line = Number(event?.lineno) || 0;
    const stack = String(event?.error?.stack || '').trim();
    // Ignore opaque cross-origin browser extension "Script error." noise (all ACT scripts are same-origin)
    if (/^script error\.?$/i.test(rawMsg) && !file && line === 0 && !stack) {
      return;
    }
    logAppError('global', 'window.error', event.error || event.message, {
      file,
      line,
      col: event.colno || 0
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    logAppError('global', 'unhandledrejection', event.reason);
  });

  window.addEventListener('online', () => {
    flushErrorQueue();
  });

  window.addEventListener('act:login', () => {
    flushErrorQueue();
  });

  window.addEventListener('act:logout', () => {
    recentSigs.clear();
  });

  function waitForSupabaseAndFlush() {
    if (getSupabase() && getSessionToken()) {
      flushErrorQueue();
      return;
    }
    if (bootPollCount < 20) {
      bootPollCount += 1;
      setTimeout(waitForSupabaseAndFlush, 500);
    }
  }

  window.logAppError = logAppError;
  window.ACTErrorLogger = {
    log: logAppError,
    flush: flushErrorQueue,
    getQueue: readQueue,
    clearQueue: () => writeQueue([])
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', waitForSupabaseAndFlush);
  } else {
    waitForSupabaseAndFlush();
  }
})();
