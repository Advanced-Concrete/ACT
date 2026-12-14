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
  let needsOnlineRevalidation = false;
  let restoreFallbackTimer = null;
  let liveVerifyRunning = false;
  let lastLiveCheckMs = 0;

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
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(SESSION_IDB_NAME, 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(SESSION_IDB_STORE)) {
          db.createObjectStore(SESSION_IDB_STORE);
        }
      };
      req.onsuccess = (e) => resolve(e.target.result);
      req.onerror = (e) => reject(e.target.error);
    });
  }

  async function idbReadSession() {
    try {
      const db = await openSessionIdb();
      return await new Promise((resolve) => {
        const tx = db.transaction(SESSION_IDB_STORE, 'readonly');
        const req = tx.objectStore(SESSION_IDB_STORE).get(SESSION_IDB_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  async function idbWriteSession(record) {
    try {
      const db = await openSessionIdb();
      await new Promise((resolve) => {
        const tx = db.transaction(SESSION_IDB_STORE, 'readwrite');
        tx.objectStore(SESSION_IDB_STORE).put(record, SESSION_IDB_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {}
  }

  async function idbDeleteSession() {
    try {
      const db = await openSessionIdb();
      await new Promise((resolve) => {
        const tx = db.transaction(SESSION_IDB_STORE, 'readwrite');
        tx.objectStore(SESSION_IDB_STORE).delete(SESSION_IDB_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {}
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

  async function saveSession(sessionToken, employee) {
    const cleanEmp = sanitizeCachedEmployee(employee);
    if (!sessionToken || !cleanEmp) return;
    try {
      requestPersistentStorage();
      const record = {
        sessionToken: String(sessionToken),
        employee: cleanEmp,
        expiresAt: Date.now() + SESSION_TTL_MS,
        savedAt: new Date().toISOString()
      };
      try {
        window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(record));
      } catch {}
      await idbWriteSession(record);
    } catch {}
  }

  function clearSavedSession() {
    needsOnlineRevalidation = false;
    try {
      window.localStorage.removeItem(SESSION_STORAGE_KEY);
      window.localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {}
    idbDeleteSession().catch(() => {});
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

  async function validateTokenWithServer(sessionToken) {
    const sb = typeof supabaseClient !== 'undefined' ? supabaseClient : null;
    if (!sb || navigator.onLine === false) {
      return { status: 'offline' };
    }
    try {
      const { data, error } = await sb.rpc('act_validate_session', {
        p_session_token: sessionToken
      });
      if (error) {
        return { status: 'network_error', error };
      }
      if (data && data.ok === true && data.employee && data.employee.id && data.employee.active !== false) {
        return { status: 'valid', employee: sanitizeCachedEmployee(data.employee) };
      }
      return { status: 'invalid' };
    } catch (err) {
      return { status: 'network_error', error: err };
    }
  }

  async function tryAutoRestore() {
    if (autoRestoreCompleted || autoRestoreRunning || loggedOutManually) return;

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

      // Run initial app data boot and server session check concurrently for fast startup
      const [validation] = await Promise.all([
        validateTokenWithServer(saved.sessionToken),
        waitWithTimeout(window._actBootReadyPromise, 6000)
      ]);

      if (loggedOutManually) {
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
      if (loggedOutManually) return;

      if (validation.status === 'valid') {
        needsOnlineRevalidation = false;
        // Refresh cached profile only if persistent session is active
        if (readSavedSessionSync()) {
          saveSession(token, validation.employee).catch(() => {});
        }
      } else if (validation.status === 'invalid') {
        needsOnlineRevalidation = false;
        clearSavedSession();
        if (typeof window.logoutUser === 'function') {
          window.logoutUser();
        }
        if (typeof showSimpleToast === 'function') {
          showSimpleToast('Account deactivated or session expired. Please sign in again.', true);
        }
      }
    } finally {
      liveVerifyRunning = false;
    }
  }

  window.ACTSession = {
    save: saveSession,
    clear: clearSavedSession,
    readSync: readSavedSessionSync,
    readAsync: readSavedSessionAsync,
    tryAutoRestore,
    verifyLiveSession,
    markManualLogout: () => {
      loggedOutManually = true;
      autoRestoreCompleted = true;
      clearTimeout(restoreFallbackTimer);
      clearSavedSession();
      setRestoringUi(false);
    },
    markManualLogin: () => {
      loggedOutManually = false;
      autoRestoreCompleted = true;
      needsOnlineRevalidation = false;
      lastLiveCheckMs = Date.now();
    }
  };

  requestPersistentStorage();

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
    if (e.key !== SESSION_STORAGE_KEY) return;
    if (!e.newValue && !loggedOutManually) {
      loggedOutManually = true;
      if (typeof window.logoutUser === 'function') {
        window.logoutUser();
      }
      if (typeof showSimpleToast === 'function') {
        showSimpleToast('Signed out in another tab.', false);
      }
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => tryAutoRestore());
  } else {
    tryAutoRestore();
  }
})();
