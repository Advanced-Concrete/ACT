#!/usr/bin/env node
'use strict';

/**
 * ACT Master — Zero-Dependency Headless Chrome Browser Smoke Test
 *
 * Serves the staged PWA (_site/ in CI, or repo root locally) over local HTTP,
 * launches headless Chrome via Chrome DevTools Protocol (native Node WebSocket),
 * and verifies desktop (1280x800) + mobile (375x667) cold boot:
 *   - 0 uncaught JS exceptions
 *   - 0 Content-Security-Policy violations
 *   - 0 third-party CDN runtime requests
 *   - 0 HTTP 4xx/5xx responses on local PWA assets
 *   - Core modules, vendored PDF.js v3.11.174, APP_VERSION, SW registration,
 *     login screen defaults, and 375px mobile no-overflow layout all verified.
 *
 * Usage:
 *   node tests/smoke-browser.mjs [dir]
 *   CHROME_PATH=/usr/bin/google-chrome node tests/smoke-browser.mjs _site
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVE_DIR = path.resolve(REPO_ROOT, process.argv[2] || '.');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm'
};

const FORBIDDEN_CDN_HOSTS = [
  'cdn.jsdelivr.net',
  'unpkg.com',
  'cdnjs.cloudflare.com',
  'cdn.tailwindcss.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'esm.sh',
  'skypack.dev'
];

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error(`No Chrome/Chromium binary found (checked: ${candidates.join(', ')}). Set CHROME_PATH.`);
}

function readExpectedAppVersion(dir) {
  const swPath = path.join(dir, 'sw.js');
  const sw = fs.readFileSync(swPath, 'utf8');
  const m = sw.match(/const\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/);
  if (!m) throw new Error(`Could not find APP_VERSION in ${swPath}`);
  return m[1];
}

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        let relPath = decodeURIComponent(parsed.pathname);
        if (relPath === '/' || relPath === '') relPath = '/index.html';
        const fullPath = path.resolve(rootDir, '.' + relPath);
        if (!fullPath.startsWith(rootDir)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
          // Allow missing tailwind.min.css only when running directly against unbuilt repo root
          if (relPath === '/tailwind.min.css' && rootDir === REPO_ROOT) {
            res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
            res.end('/* local dev fallback */');
            return;
          }
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const ext = path.extname(fullPath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'no-store'
        });
        fs.createReadStream(fullPath).pipe(res);
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function launchChrome(chromeBin, userDataDir) {
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-sync',
    '--metrics-recording-only',
    '--no-first-run',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank'
  ];
  const proc = spawn(chromeBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools URL. stderr:\n${stderrBuf}`));
    }, 15000);

    const onData = (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    proc.stderr.on('data', onData);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely (code=${code}). stderr:\n${stderrBuf}`));
    });
  });

  const baseHttp = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
  return { proc, baseHttp };
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of set) fn(msg.params);
        }
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP WebSocket open timeout')), 10000);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', (err) => { clearTimeout(t); reject(err); }, { once: true });
    });
    return new CdpClient(ws);
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout calling ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      const txt = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed';
      throw new Error(`Browser eval exception: ${txt}`);
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

async function runViewportSmoke(baseHttp, appUrl, expectedVersion, profile) {
  // Open fresh tab target for each viewport profile
  const targetRes = await fetch(`${baseHttp}/json/new?about:blank`, { method: 'PUT' });
  const target = await targetRes.json();
  const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);

  const exceptions = [];
  const localHttpErrors = [];
  const forbiddenCdnHits = [];
  const consoleErrors = [];

  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: profile.width,
      height: profile.height,
      deviceScaleFactor: profile.dpr,
      mobile: profile.mobile
    });

    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        window.__smokeCspViolations = [];
        window.addEventListener('securitypolicyviolation', (ev) => {
          window.__smokeCspViolations.push({
            directive: ev.violatedDirective,
            blockedURI: ev.blockedURI,
            sourceFile: ev.sourceFile
          });
        });
      `
    });

    cdp.on('Runtime.exceptionThrown', (params) => {
      const d = params.exceptionDetails || {};
      exceptions.push(d.exception?.description || d.text || 'Unknown exception');
    });

    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        // Ignore expected network errors to live Supabase in offline/sandboxed CI environments
        if (/supabase\.co|Failed to load resource|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED/i.test(text)) {
          return;
        }
        consoleErrors.push(text);
      }
    });

    cdp.on('Network.requestWillBeSent', (params) => {
      const reqUrl = params.request?.url || '';
      try {
        const u = new URL(reqUrl);
        if (FORBIDDEN_CDN_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) {
          forbiddenCdnHits.push(reqUrl);
        }
      } catch {}
    });

    cdp.on('Network.responseReceived', (params) => {
      const respUrl = params.response?.url || '';
      const status = params.response?.status || 0;
      if (respUrl.startsWith(appUrl) && status >= 400) {
        localHttpErrors.push(`${status} ${respUrl}`);
      }
    });

    const loadDone = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${profile.name}: Page load timed out`)), 15000);
      cdp.on('Page.loadEventFired', () => { clearTimeout(t); resolve(); });
    });

    await cdp.send('Page.navigate', { url: `${appUrl}/` });
    await loadDone;
    // Allow boot hooks, DOMContentLoaded microtasks, and SW registration to settle
    await new Promise((r) => setTimeout(r, 900));

    const snap = await cdp.evalJson(`(async () => {
      const swRegs = ('serviceWorker' in navigator)
        ? await navigator.serviceWorker.getRegistrations().catch(() => [])
        : [];
      const loginEl = document.getElementById('loginScreen');
      const keepEl = document.getElementById('loginKeepSignedIn');
      const submitBtn = document.getElementById('loginSubmitBtn');
      const modelSel = document.getElementById('bpAdminGeminiModelSelect');
      const modelOpts = modelSel ? Array.from(modelSel.options).map((o) => o.value) : [];
      const submitRect = submitBtn ? submitBtn.getBoundingClientRect() : { width: 0, height: 0 };
      const errCtx = (window.ACTErrorLogger && typeof window.ACTErrorLogger.getVersion === 'function')
        ? window.ACTErrorLogger.getVersion()
        : (window.ACT_APP_VERSION || '');
      return {
        title: document.title,
        appVersion: window.ACT_APP_VERSION || '',
        errCtx,
        pdfjsVersion: window.pdfjsLib ? window.pdfjsLib.version : null,
        hasSupabaseLib: Boolean(window.supabase),
        hasPdfLib: Boolean(window.PDFLib),
        hasErrorLogger: Boolean(window.ACTErrorLogger),
        hasPrivateImgHelper: typeof window.actBuildPrivateImgAttr === 'function',
        hasTimeEngine: Boolean(window.ACTTimeEngine),
        hasTimekeeping: Boolean(window.ACTTimekeeping),
        hasCalc: Boolean(window.ACTCalc),
        hasCalendar: Boolean(window.ACTCalendar),
        hasDocuments: Boolean(window.ACTDocuments),
        hasBlueprints: Boolean(window.ACTBlueprints),
        hasBlueprintMeasure: Boolean(window.ACTBlueprintMeasure),
        loginVisible: Boolean(loginEl && !loginEl.classList.contains('hidden')),
        keepSignedInChecked: keepEl ? keepEl.checked : null,
        submitBtnHeight: Math.round(submitRect.height),
        modelOpts,
        swCount: swRegs.length,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        cspViolations: window.__smokeCspViolations || []
      };
    })()`);

    assert.strictEqual(exceptions.length, 0, `${profile.name}: Uncaught JS exceptions -> ${exceptions.join(' | ')}`);
    assert.strictEqual(consoleErrors.length, 0, `${profile.name}: Console errors -> ${consoleErrors.join(' | ')}`);
    assert.strictEqual(localHttpErrors.length, 0, `${profile.name}: Local asset HTTP errors -> ${localHttpErrors.join(', ')}`);
    assert.strictEqual(forbiddenCdnHits.length, 0, `${profile.name}: Forbidden runtime CDN request(s) -> ${forbiddenCdnHits.join(', ')}`);
    assert.strictEqual(snap.cspViolations.length, 0, `${profile.name}: CSP violations -> ${JSON.stringify(snap.cspViolations)}`);

    assert.strictEqual(snap.appVersion, expectedVersion, `${profile.name}: window.ACT_APP_VERSION mismatch (got ${snap.appVersion}, expected ${expectedVersion})`);
    assert.strictEqual(snap.pdfjsVersion, '3.11.174', `${profile.name}: Expected vendored pdf.js 3.11.174, got ${snap.pdfjsVersion}`);
    assert.strictEqual(snap.hasSupabaseLib, true, `${profile.name}: vendor/supabase.js failed to load`);
    assert.strictEqual(snap.hasPdfLib, true, `${profile.name}: vendor/pdf-lib.min.js failed to load`);
    assert.strictEqual(snap.hasErrorLogger, true, `${profile.name}: error-logger.js failed to mount ACTErrorLogger`);
    assert.strictEqual(snap.hasPrivateImgHelper, true, `${profile.name}: app-core.js failed to mount actBuildPrivateImgAttr`);
    assert.strictEqual(snap.hasTimeEngine, true, `${profile.name}: timekeeping-engine.js failed to mount ACTTimeEngine`);
    assert.strictEqual(snap.hasTimekeeping, true, `${profile.name}: timekeeping-ui.js failed to mount ACTTimekeeping`);
    assert.strictEqual(snap.hasCalc, true, `${profile.name}: calc.js failed to mount ACTCalc`);
    assert.strictEqual(snap.hasCalendar, true, `${profile.name}: calendar.js failed to mount ACTCalendar`);
    assert.strictEqual(snap.hasDocuments, true, `${profile.name}: documents.js failed to mount ACTDocuments`);
    assert.strictEqual(snap.hasBlueprints, true, `${profile.name}: blueprints.js failed to mount ACTBlueprints`);
    assert.strictEqual(snap.hasBlueprintMeasure, true, `${profile.name}: blueprint-measure.js failed to mount ACTBlueprintMeasure`);

    assert.strictEqual(snap.loginVisible, true, `${profile.name}: Login screen should be visible on unauthenticated cold boot`);
    assert.strictEqual(snap.keepSignedInChecked, true, `${profile.name}: #loginKeepSignedIn must default checked for offline cold-boot recovery`);
    assert.deepStrictEqual(snap.modelOpts, ['auto', 'fast', 'accurate'], `${profile.name}: Blueprint Gemini selector must expose tier aliases`);
    assert(snap.swCount >= 1, `${profile.name}: Service Worker failed to register on http://127.0.0.1`);

    if (profile.mobile) {
      assert(
        snap.scrollWidth <= profile.width + 1,
        `${profile.name}: Horizontal overflow detected (scrollWidth=${snap.scrollWidth} > ${profile.width})`
      );
      // Only assert styled button height when real compiled tailwind.min.css exists
      if (fs.existsSync(path.join(SERVE_DIR, 'tailwind.min.css'))) {
        assert(
          snap.submitBtnHeight >= 40,
          `${profile.name}: Login button height too small (${snap.submitBtnHeight}px)`
        );
      }
    }

    console.log(
      `  PASS  [${profile.name}] ${profile.width}x${profile.height} — v${snap.appVersion}, pdf.js ${snap.pdfjsVersion}, SW=${snap.swCount}, scrollW=${snap.scrollWidth}, 0 errors, 0 CSP violations`
    );

    if (profile.verifyOfflineReload) {
      // Wait for SW activation so Cache Storage has the full shell, then reload completely offline
      const swReady = await cdp.evalJson(`(async () => {
        if (!('serviceWorker' in navigator)) return false;
        const reg = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((r) => setTimeout(() => r(null), 8000))
        ]);
        return Boolean(reg && reg.active);
      })()`);
      assert.strictEqual(swReady, true, `${profile.name}: Service Worker did not reach active state before offline reload`);

      // Navigate once more while online so the activated SW claims & controls the page, then go offline
      const claimLoad = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`${profile.name}: SW claim reload timed out`)), 15000);
        cdp.on('Page.loadEventFired', () => { clearTimeout(t); resolve(); });
      });
      await cdp.send('Page.reload', { ignoreCache: false });
      await claimLoad;
      await new Promise((r) => setTimeout(r, 400));

      // Emulate full offline mode (0 bars / airplane mode) and reload from SW Cache Storage
      await cdp.send('Network.emulateNetworkConditions', {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0
      });

      const offlineLoad = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`${profile.name}: Offline SW reload timed out`)), 15000);
        cdp.on('Page.loadEventFired', () => { clearTimeout(t); resolve(); });
      });
      await cdp.send('Page.reload', { ignoreCache: false });
      await offlineLoad;
      await new Promise((r) => setTimeout(r, 700));

      const offSnap = await cdp.evalJson(`(() => ({
        online: navigator.onLine,
        appVersion: window.ACT_APP_VERSION || '',
        hasController: Boolean(navigator.serviceWorker && navigator.serviceWorker.controller),
        hasTimeEngine: Boolean(window.ACTTimeEngine),
        hasCalc: Boolean(window.ACTCalc),
        hasDocuments: Boolean(window.ACTDocuments),
        loginVisible: Boolean(document.getElementById('loginScreen') && !document.getElementById('loginScreen').classList.contains('hidden'))
      }))()`);

      assert.strictEqual(exceptions.length, 0, `${profile.name} (Offline): Uncaught JS exceptions -> ${exceptions.join(' | ')}`);
      assert.strictEqual(offSnap.appVersion, expectedVersion, `${profile.name} (Offline): Offline shell APP_VERSION mismatch`);
      assert.strictEqual(offSnap.hasController, true, `${profile.name} (Offline): Expected active SW controller during offline reload`);
      assert.strictEqual(offSnap.hasTimeEngine, true, `${profile.name} (Offline): ACTTimeEngine missing after offline reload`);
      assert.strictEqual(offSnap.hasCalc, true, `${profile.name} (Offline): ACTCalc missing after offline reload`);
      assert.strictEqual(offSnap.hasDocuments, true, `${profile.name} (Offline): ACTDocuments missing after offline reload`);
      assert.strictEqual(offSnap.loginVisible, true, `${profile.name} (Offline): Login screen failed to render offline`);
      console.log(`  PASS  [${profile.name} Offline-SW] Zero-signal reload verified cleanly from SW Cache Storage (v${offSnap.appVersion})`);
    }
  } finally {
    cdp.close();
    try { await fetch(`${baseHttp}/json/close/${target.id}`); } catch {}
  }
}

async function main() {
  console.log(`Running ACT headless Chrome browser smoke tests against ${SERVE_DIR}...\n`);
  const chromeBin = findChromeBinary();
  const expectedVersion = readExpectedAppVersion(SERVE_DIR);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'act-smoke-chrome-'));
  const { server, url: appUrl } = await startStaticServer(SERVE_DIR);
  let chrome = null;

  try {
    chrome = await launchChrome(chromeBin, userDataDir);
    await runViewportSmoke(chrome.baseHttp, appUrl, expectedVersion, {
      name: 'Desktop',
      width: 1280,
      height: 800,
      dpr: 1,
      mobile: false,
      verifyOfflineReload: false
    });
    await runViewportSmoke(chrome.baseHttp, appUrl, expectedVersion, {
      name: 'Mobile-375',
      width: 375,
      height: 667,
      dpr: 2,
      mobile: true,
      verifyOfflineReload: true
    });
    console.log('\nBrowser smoke tests PASSED (2/2 viewports + Offline SW reload).');
  } finally {
    if (chrome && chrome.proc) {
      try { chrome.proc.kill('SIGKILL'); } catch {}
    }
    await new Promise((r) => server.close(r));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('\nBrowser smoke test FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
