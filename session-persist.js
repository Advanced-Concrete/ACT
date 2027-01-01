// =========================================================================
// ACT MASTER - PERSISTENT SESSION MODULE (session-persist.js)
// Keeps users signed in across closed tabs, Home Screen PWA launches, and
// device restarts using server-issued opaque session tokens (30-day TTL).
// - Dual-layer storage: localStorage + IndexedDB backup + Storage Persistence API
// - Never stores passwords, PINs, or password hashes in browser storage
// - Validates token server-side via `act_validate_session` when online
// - Supports seamless offline jobsite boot + background revalidation when online
// - Immediately signs out deactivated/revoked accounts on foreground, reconnect,
//   or active 60s heartbeat without logging out offline users
// - Revokes token server-side via `act_logout` on manual Sign Out
// =========================================================================
(function () {
  'use strict';

  const LEGACY_STORAGE_KEY = 'fieldops_saved_session';
  const SESSION_STORAGE_KEY = 'fieldops_saved_session_v2';
  const SESSION_IDB_NAME = 'ACT_PersistentSession_v2';
  const SESSION_IDB_STORE = 'session';
  const SESSION_IDB_KEY = 'active';
  const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30-day window (matches server app_sessions)

  let autoRestoreCompleted = false;
  let autoRestoreRunning = false;
  let loggedOutManually = false;
  let manualLoginStarted = false;
  let needsOnlineRevalidation = false;
  let restoreFallbackTimer = null;
  let liveVerifyRunning = false;
  let lastLiveCheckMs = 0;
  let _sessionDb = null;
  let _sessionDbOpening = null;

  // Remove legacy v1 PIN-hash session key if present
  try {
    window.localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {}

  function requestPersistentStorage() {
    try {
      if (navigator.storage && typeof navigator.storage.persist === 'function') {
        navigator.storage.persist().catch(() => {});
      }
    } catch {}
  }

  function openSessionIdb() {
    if (_sessionDb) return Promise.resolve(_sessionDb);
    if (_sessionDbOpening) return _sessionDbOpening;
    _sessionDbOpening = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        _sessionDbOpening = null;
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      let settled = false;
      let openTimer = null;
      const finishResolve = (db) => {
        if (settled) return;
        settled = true;
        if (openTimer) { clearTimeout(openTimer); openTimer = null; }
        _sessionDbOpening = null;
        resolve(db);
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        if (openTimer) { clearTimeout(openTimer); openTimer = null; }
        _sessionDbOpening = null;
        reject(err);
      };
      openTimer = setTimeout(() => {
        finishReject(new Error('Session IndexedDB open timed out after 6000ms'));
      }, 6000);
      const req = indexedDB.open(SESSION_IDB_NAME, 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(SESSION_IDB_STORE)) {
          db.createObjectStore(SESSION_IDB_STORE);
        }
      };
      req.onblocked = () => {
        finishReject(new Error('Session IndexedDB blocked'));
      };
      req.onsuccess = (e) => {
        const db = e.target.result;
        if (settled) {
          try { db.close(); } catch {}
          return;
        }
        _sessionDb = db;
        db.onversionchange = () => {
          try { db.close(); } catch {}
          if (_sessionDb === db) _sessionDb = null;
        };
        db.onclose = () => {
          if (_sessionDb === db) _sessionDb = null;
        };
        finishResolve(db);
      };
      req.onerror = (e) => {
        finishReject(e.target.error || new Error('Session IndexedDB open error'));
      };
    });
    return _sessionDbOpening;
  }

  const SESSION_IDB_TX_TIMEOUT_MS = 5000;

  async function idbReadSession() {
    try {
      const db = await openSessionIdb();
      return await new Promise((resolve) => {
        let settled = false;
        const done = (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(val);
        };
        const timer = setTimeout(() => {
          _sessionDb = null;
          try { tx.abort(); } catch {}
          done(null);
        }, SESSION_IDB_TX_TIMEOUT_MS);
        const tx = db.transaction(SESSION_IDB_STORE, 'readonly');
        const req = tx.objectStore(SESSION_IDB_STORE).get(SESSION_IDB_KEY);
        req.onsuccess = () => done(req.result || null);
        req.onerror = () => done(null);
        tx.onabort = () => done(null);
      });
    } catch {
      _sessionDb = null;
      return null;
    }
  }

  async function idbWriteSession(record) {
    try {
      const db = await openSessionIdb();
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          _sessionDb = null;
          try { tx.abort(); } catch {}
          done();
        }, SESSION_IDB_TX_TIMEOUT_MS);
        const tx = db.transaction(SESSION_IDB_STORE, 'readwrite');
        tx.objectStore(SESSION_IDB_STORE).put(record, SESSION_IDB_KEY);
        tx.oncomplete = () => done();
        tx.onerror = () => done();
        tx.onabort = () => done();
      });
    } catch {
      _sessionDb = null;
    }
  }

  async function idbDeleteSession() {
    try {
      const db = await openSessionIdb();
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          _sessionDb = null;
          try { tx.abort(); } catch {}
          done();
        }, SESSION_IDB_TX_TIMEOUT_MS);
        const tx = db.transaction(SESSION_IDB_STORE, 'readwrite');
        tx.objectStore(SESSION_IDB_STORE).delete(SESSION_IDB_KEY);
        tx.oncomplete = () => done();
        tx.onerror = () => done();
        tx.onabort = () => done();
      });
    } catch {
      _sessionDb = null;
    }
  }

  function sanitizeCachedEmployee(emp) {
    if (!emp || typeof emp !== 'object' || !emp.id) return null;
    const clean = { ...emp };
    delete clean.pin;
    delete clean.pin_hash;
    delete clean.password_hash;
    delete clean.ssn_last4;
    return clean;
  }

  function validateRecordShape(parsed) {
    if (!parsed || typeof parsed.sessionToken !== 'string' || !parsed.sessionToken.trim()) {
      return null;
    }
    if (!parsed.employee || !parsed.employee.id) {
      return null;
    }
    if (parsed.expiresAt && Date.now() > Number(parsed.expiresAt)) {
      clearSavedSession();
      return null;
    }
    return parsed;
  }

  function readSavedSessionSync() {
    try {
      const raw = window.localStorage.getItem(SESSION_STORAGE_KEY);
      if (!raw) return null;
      return validateRecordShape(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async function readSavedSessionAsync() {
    const fromLs = readSavedSessionSync();
    if (fromLs) return fromLs;

    const fromIdb = validateRecordShape(await idbReadSession());
    if (fromIdb) {
      try {
        window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(fromIdb));
      } catch {}
      return fromIdb;
    }
    return null;
  }

  let sessionWriteSeq = 0;
  let sessionIdbChain = Promise.resolve();

  async function saveSession(sessionToken, employee) {
    const cleanEmp = sanitizeCachedEmployee(employee);
    if (!sessionToken || !cleanEmp) return;
    const mySeq = ++sessionWriteSeq;
    const myEpoch = Number(window._actAuthEpoch) || 0;
    try {
      requestPersistentStorage();
      const record = {
        sessionToken: String(sessionToken),
        employee: cleanEmp,
        expiresAt: Date.now() + SESSION_TTL_MS,
        savedAt: new Date().toISOString()
      };
      if (mySeq !== sessionWriteSeq || (Number(window._actAuthEpoch) || 0) !== myEpoch) return;
      try {
        window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(record));
      } catch {}
      sessionIdbChain = sessionIdbChain.then(
        () => {
          if (mySeq !== sessionWriteSeq || (Number(window._actAuthEpoch) || 0) !== myEpoch) return;
          return idbWriteSession(record);
        },
        () => {
          if (mySeq !== sessionWriteSeq || (Number(window._actAuthEpoch) || 0) !== myEpoch) return;
          return idbWriteSession(record);
        }
      );
      await sessionIdbChain;
    } catch {}
  }

  function clearSavedSession() {
    const mySeq = ++sessionWriteSeq;
    needsOnlineRevalidation = false;
    try {
      window.localStorage.removeItem(SESSION_STORAGE_KEY);
      window.localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {}
    sessionIdbChain = sessionIdbChain.then(
      () => (mySeq === sessionWriteSeq ? idbDeleteSession().catch(() => {}) : undefined),
      () => (mySeq === sessionWriteSeq ? idbDeleteSession().catch(() => {}) : undefined)
    );
  }

  function setRestoringUi(showSpinner) {
    const loginScreen = document.getElementById('loginScreen');
    if (!loginScreen) return;
    const formEl = loginScreen.querySelector('form');
    const restoringEl = document.getElementById('loginRestoringMsg');
    if (formEl) formEl.classList.toggle('hidden', showSpinner);
    if (restoringEl) restoringEl.classList.toggle('hidden', !showSpinner);
  }

  function waitWithTimeout(promise, ms) {
    if (!promise || typeof promise.then !== 'function') return Promise.resolve();
    return Promise.race([
      promise.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, ms))
    ]);
  }

  async function validateTokenWithServer(sessionToken, timeoutMs = 8000) {
    const sb = typeof supabaseClient !== 'undefined' ? supabaseClient : null;
    if (!sb || navigator.onLine === false) {
      return { status: 'offline' };
    }
    try {
      const rpcPromise = sb.rpc('act_validate_session', {
        p_session_token: sessionToken
      });
      const timeoutPromise = new Promise((resolve) =>
        setTimeout(() => resolve({ __timedOut: true }), timeoutMs)
      );
      const res = await Promise.race([rpcPromise, timeoutPromise]);
      if (res && res.__timedOut) {
        return { status: 'network_error', error: new Error('Session validation timed out') };
      }
      const { data, error } = res || {};
      if (error) {
        return { status: 'network_error', error };
      }
      if (!data || typeof data !== 'object' || typeof data.ok !== 'boolean') {
        // Malformed gateway/proxy response: treat as transient network glitch rather than wiping session
        return { status: 'network_error', error: new Error('Malformed validation response') };
      }
      if (data.ok === true && data.employee && data.employee.id && data.employee.active !== false) {
        return { status: 'valid', employee: sanitizeCachedEmployee(data.employee) };
      }
      return { status: 'invalid' };
    } catch (err) {
      return { status: 'network_error', error: err };
    }
  }

  async function tryAutoRestore() {
    if (autoRestoreCompleted || autoRestoreRunning || loggedOutManually || manualLoginStarted) return;

    const loginScreen = document.getElementById('loginScreen');
    if (!loginScreen) return;
    if (loginScreen.classList.contains('hidden')) {
      autoRestoreCompleted = true;
      return;
    }

    autoRestoreRunning = true;

    try {
      const saved = await readSavedSessionAsync();
      if (!saved) {
        autoRestoreCompleted = true;
        setRestoringUi(false);
        return;
      }

      setRestoringUi(true);

      // Run initial app data boot and bounded 6.5s server session check concurrently for fast startup
      const [validation] = await Promise.all([
        validateTokenWithServer(saved.sessionToken, 6500),
        waitWithTimeout(window._actBootReadyPromise, 6000)
      ]);

      if (loggedOutManually || manualLoginStarted || loginScreen.classList.contains('hidden')) {
        autoRestoreCompleted = true;
        setRestoringUi(false);
        return;
      }

      if (validation.status === 'invalid') {
        autoRestoreCompleted = true;
        clearSavedSession();
        setRestoringUi(false);
        return;
      }

      let activeEmployee = null;
      let offlineFallback = false;

      if (validation.status === 'valid') {
        activeEmployee = validation.employee;
        needsOnlineRevalidation = false;
        lastLiveCheckMs = Date.now();
      } else {
        // Offline or transient network hiccup — allow cached active user to open jobsite tools
        if (saved.employee.active === false) {
          autoRestoreCompleted = true;
          clearSavedSession();
          setRestoringUi(false);
          return;
        }
        activeEmployee = saved.employee;
        offlineFallback = true;
        needsOnlineRevalidation = true;
      }

      clearTimeout(restoreFallbackTimer);
      if (typeof window.completeAuthenticatedLogin === 'function') {
        await window.completeAuthenticatedLogin(activeEmployee, saved.sessionToken, {
          shouldKeep: true,
          isRestore: true,
          offlineFallback
        });
        autoRestoreCompleted = true;
        if (!offlineFallback) {
          saveSession(saved.sessionToken, activeEmployee).catch(() => {});
        }
      } else {
        setRestoringUi(false);
      }
    } catch (err) {
      console.warn('ACT session restore skipped:', err);
      setRestoringUi(false);
    } finally {
      autoRestoreRunning = false;
      clearTimeout(restoreFallbackTimer);
      setRestoringUi(false);
    }
  }

  async function verifyLiveSession(force = false) {
    if (liveVerifyRunning || loggedOutManually || navigator.onLine === false) return;
    const loginScreen = document.getElementById('loginScreen');
    if (loginScreen && !loginScreen.classList.contains('hidden')) return;

    const now = Date.now();
    if (!force && !needsOnlineRevalidation && now - lastLiveCheckMs < 15000) return;

    const token = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
    if (!token) return;

    liveVerifyRunning = true;
    lastLiveCheckMs = now;

    try {
      const validation = await validateTokenWithServer(token);
      const currentToken = typeof window.getActSessionToken === 'function' ? window.getActSessionToken() : null;
      if (loggedOutManually || currentToken !== token) return;

      if (validation.status === 'valid') {
        needsOnlineRevalidation = false;
        if (validation.employee && typeof window.actApplyLiveSessionEmployee === 'function') {
          try { window.actApplyLiveSessionEmployee(validation.employee); } catch (_) {}
        }
        // Refresh cached profile only if persistent session is active
        if (readSavedSessionSync()) {
          saveSession(token, validation.employee).catch(() => {});
        }
      } else if (validation.status === 'invalid') {
        needsOnlineRevalidation = false;
        clearSavedSession();
        if (typeof window.logoutUser === 'function') {
          window.logoutUser({ reason: 'expired' });
        }
        if (typeof showSimpleToast === 'function') {
          showSimpleToast('Account deactivated or session expired. Any unsynced offline work is preserved on this device — sign back in to sync.', true);
        }
      }
    } finally {
      liveVerifyRunning = false;
    }
  }

  const KEEP_PREF_KEY = 'act_keep_signed_in_pref';
  const LOGOUT_SIGNAL_KEY = 'act_logout_signal_v1';
  const AUTH_TAB_ID = `tab_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let authBroadcastChannel = null;
  try {
    if (typeof BroadcastChannel === 'function') {
      authBroadcastChannel = new BroadcastChannel('act_auth_sync');
      authBroadcastChannel.onmessage = (ev) => {
        const msg = ev && ev.data;
        if (!msg || msg.sender === AUTH_TAB_ID) return;
        if (msg.type === 'logout' && !loggedOutManually) {
          loggedOutManually = true;
          if (typeof window.logoutUser === 'function') {
            window.logoutUser({ fromOtherTab: true });
          }
          if (typeof showSimpleToast === 'function') {
            showSimpleToast('Signed out in another tab.', false);
          }
        }
      };
    }
  } catch (_) {
    authBroadcastChannel = null;
  }

  function applyKeepSignedInCheckboxPreference() {
    try {
      const keepBox = document.getElementById('loginKeepSignedIn');
      if (!keepBox) return;
      const savedPref = localStorage.getItem(KEEP_PREF_KEY);
      keepBox.checked = savedPref === null ? true : savedPref !== 'false';
      if (!keepBox.dataset.actPrefBound) {
        keepBox.dataset.actPrefBound = '1';
        keepBox.addEventListener('change', () => {
          try { localStorage.setItem(KEEP_PREF_KEY, keepBox.checked ? 'true' : 'false'); } catch (_) {}
        });
      }
    } catch (_) {}
  }

  window.ACTSession = {
    save: saveSession,
    clear: clearSavedSession,
    readSync: readSavedSessionSync,
    readAsync: readSavedSessionAsync,
    tryAutoRestore,
    verifyLiveSession,
    markManualLogout: (opts = {}) => {
      loggedOutManually = true;
      autoRestoreCompleted = true;
      clearTimeout(restoreFallbackTimer);
      clearSavedSession();
      setRestoringUi(false);
      if (!opts || !opts.fromOtherTab) {
        try {
          if (authBroadcastChannel) {
            authBroadcastChannel.postMessage({ type: 'logout', sender: AUTH_TAB_ID, ts: Date.now() });
          }
        } catch (_) {}
        try {
          localStorage.setItem(LOGOUT_SIGNAL_KEY, `${AUTH_TAB_ID}:${Date.now()}`);
        } catch (_) {}
      }
    },
    markManualLogin: () => {
      loggedOutManually = false;
      manualLoginStarted = true;
      autoRestoreCompleted = true;
      needsOnlineRevalidation = false;
      lastLiveCheckMs = Date.now();
      try {
        const keepBox = document.getElementById('loginKeepSignedIn');
        if (keepBox) localStorage.setItem(KEEP_PREF_KEY, keepBox.checked ? 'true' : 'false');
      } catch (_) {}
    }
  };

  requestPersistentStorage();

  document.addEventListener('input', (e) => {
    if (e.target && (e.target.id === 'loginUsernameInput' || e.target.id === 'loginPasswordInput')) {
      manualLoginStarted = true;
    }
  }, true);

  if (readSavedSessionSync()) {
    setRestoringUi(true);
    restoreFallbackTimer = setTimeout(() => {
      setRestoringUi(false);
    }, 7000);
  }

  window.addEventListener('online', () => {
    verifyLiveSession(true).catch(() => {});
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      verifyLiveSession(true).catch(() => {});
    }
  });

  window.addEventListener('focus', () => {
    verifyLiveSession(false).catch(() => {});
  });

  setInterval(() => {
    if (document.visibilityState === 'visible') {
      verifyLiveSession(false).catch(() => {});
    }
  }, 60000);

  // Multi-tab desktop sync: if another tab signs out, immediately sign out this tab too
  window.addEventListener('storage', (e) => {
    if (e.key === LOGOUT_SIGNAL_KEY && e.newValue && !String(e.newValue).startsWith(`${AUTH_TAB_ID}:`) && !loggedOutManually) {
      loggedOutManually = true;
      if (typeof window.logoutUser === 'function') {
        window.logoutUser({ fromOtherTab: true });
      }
      if (typeof showSimpleToast === 'function') {
        showSimpleToast('Signed out in another tab.', false);
      }
      return;
    }
    if (e.key !== SESSION_STORAGE_KEY) return;
    if (!e.newValue && !loggedOutManually) {
      loggedOutManually = true;
      if (typeof window.logoutUser === 'function') {
        window.logoutUser({ fromOtherTab: true });
      }
      if (typeof showSimpleToast === 'function') {
        showSimpleToast('Signed out in another tab.', false);
      }
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      applyKeepSignedInCheckboxPreference();
      tryAutoRestore();
    });
  } else {
    applyKeepSignedInCheckboxPreference();
    tryAutoRestore();
  }
})();
