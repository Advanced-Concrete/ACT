'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err && err.stack ? err.stack : err}`);
  }
}

function readRoot(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// Extracts a top-level or indented function declaration by matching its closing brace at the same indentation.
function extractFunctionSource(src, fnName) {
  const lines = src.split(/\r?\n/);
  const startRe = new RegExp(`^([ \\t]*)(?:async\\s+)?function\\s+${fnName}\\s*\\(`);
  const startIdx = lines.findIndex((line) => startRe.test(line));
  if (startIdx === -1) {
    throw new Error(`Could not locate function ${fnName}`);
  }
  const indent = lines[startIdx].match(startRe)[1];
  const endRe = new RegExp(`^${indent}\\}\\s*$`);
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (endRe.test(lines[i])) {
      return lines.slice(startIdx, i + 1).join('\n');
    }
  }
  throw new Error(`Could not locate closing brace for function ${fnName}`);
}

function loadFunctions(relFile, fnNames, extraContext = {}) {
  const src = readRoot(relFile);
  const code = fnNames.map((n) => extractFunctionSource(src, n)).join('\n\n');
  const ctx = Object.assign({ console }, extraContext);
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: relFile });
  return ctx;
}

console.log('Running ACT reliability & regression test suite...\n');

// ---------------------------------------------------------------------------
// 1. JS Syntax, Manifest, Service Worker & Asset Integrity
// ---------------------------------------------------------------------------
test('All root JavaScript files pass node --check syntax validation', () => {
  const jsFiles = fs.readdirSync(ROOT).filter((f) => f.endsWith('.js'));
  assert(jsFiles.length >= 19, `Expected >= 19 root JS files, found ${jsFiles.length}`);
  for (const file of jsFiles) {
    execFileSync(process.execPath, ['--check', path.join(ROOT, file)], { stdio: 'pipe' });
  }
});

test('manifest.json is valid JSON with stable PWA id and intact icon declarations', () => {
  const raw = readRoot('manifest.json');
  assert(!raw.includes('\r\n'), 'manifest.json should use LF line endings');
  const m = JSON.parse(raw);
  assert.strictEqual(m.id, './', 'manifest.json must pin stable id "./"');
  assert(m.start_url && m.scope, 'manifest.json must declare start_url and scope');
  assert(Array.isArray(m.icons) && m.icons.length >= 2, 'manifest.json must declare app icons');
  for (const icon of m.icons) {
    assert.strictEqual(icon.type, 'image/png', `Icon ${icon.src} must have clean type "image/png"`);
    assert(fs.existsSync(path.join(ROOT, icon.src)), `Icon file missing on disk: ${icon.src}`);
  }
});

test('sw.js APP_VERSION matches all index.html ?v= cache-busting tags and precache assets exist', () => {
  const sw = readRoot('sw.js');
  const html = readRoot('index.html');
  const verMatch = sw.match(/const\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/);
  assert(verMatch, 'APP_VERSION not found in sw.js');
  const appVer = verMatch[1];

  const vTags = [...html.matchAll(/\?v=([0-9A-Za-z._-]+)/g)].map((m) => m[1]);
  assert(vTags.length >= 19, `Expected >= 19 ?v= tags in index.html, found ${vTags.length}`);
  for (const tag of vTags) {
    assert.strictEqual(tag, appVer, `index.html has mismatched ?v=${tag} (expected ${appVer})`);
  }

  for (const arrName of ['VENDOR_FILES', 'STATIC_SHELL_FILES', 'VERSIONED_APP_FILES']) {
    const m = sw.match(new RegExp(`const\\s+${arrName}\\s*=\\s*\\[([\\s\\S]*?)\\]`));
    assert(m, `Missing ${arrName} in sw.js`);
    const items = [...m[1].matchAll(/['"]([^'"]*)['"]/g)].map((x) => x[1]).filter(Boolean);
    for (const rel of items) {
      if (rel === 'tailwind.min.css') continue; // Compiled in CI before staging _site/
      assert(fs.existsSync(path.join(ROOT, rel)), `SW precache entry missing on disk: ${rel}`);
    }
    if (arrName === 'VERSIONED_APP_FILES') {
      assert.strictEqual(items.length, 19, 'Step 1 bridge must preserve all 19 versioned app shell filenames');
      for (const rel of items) {
        assert(html.includes(`${rel}?v=${appVer}`), `index.html missing reference to ${rel}?v=${appVer}`);
      }
    }
  }
});

test('sw.js includes strict vendor precaching, notificationclick routing, and pushsubscriptionchange recovery', () => {
  const sw = readRoot('sw.js');
  assert(sw.includes('precacheMissingVendorFiles'), 'sw.js must use strict vendor precaching');
  assert(sw.includes('ACT_NOTIFICATION_CLICK'), 'sw.js must forward notification clicks via postMessage');
  assert(sw.includes('pushsubscriptionchange'), 'sw.js must handle pushsubscriptionchange');
});

// ---------------------------------------------------------------------------
// 2. Security, Cost-Leak & Compatibility Static Invariants
// ---------------------------------------------------------------------------
test('Every pdfjsLib.getDocument call sets isEvalSupported: false (CVE-2024-4367)', () => {
  const jsFiles = fs.readdirSync(ROOT).filter((f) => f.endsWith('.js'));
  let totalCalls = 0;
  for (const file of jsFiles) {
    const src = readRoot(file);
    const re = /pdfjsLib\.getDocument\(/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      totalCalls += 1;
      const snippet = src.slice(m.index, m.index + 240);
      assert(
        /isEvalSupported\s*:\s*false/.test(snippet),
        `${file} calls pdfjsLib.getDocument without isEvalSupported: false -> ${snippet.split('\n')[0]}`
      );
    }
  }
  assert(totalCalls >= 7, `Expected >= 7 pdfjsLib.getDocument sites, verified ${totalCalls}`);
});

test('Zero broken setExportProgress() typos remain across codebase', () => {
  const jsFiles = fs.readdirSync(ROOT).filter((f) => f.endsWith('.js'));
  for (const file of jsFiles) {
    const src = readRoot(file);
    assert(!/\bsetExportProgress\s*\(/.test(src), `Broken setExportProgress( call found in ${file}`);
  }
});

test('Cost & battery leak guards stay removed (no 5s push poll, no boot-time PM egress scan)', () => {
  const pushSrc = readRoot('push-notify.js');
  assert(!/setInterval\s*\(/.test(pushSrc), 'push-notify.js must not run a background setInterval loop');
  const pmSrc = readRoot('pm-hub-roles.js');
  assert(!/setTimeout\s*\(\s*loadPmPortalData/.test(pmSrc), 'pm-hub-roles.js must not eager-scan job_time_entries on boot');
});

test('styles.css pairs every dvh declaration with a vh fallback for older iOS/Android', () => {
  const css = readRoot('styles.css');
  const lines = css.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const dvhMatch = lines[i].match(/:[^;{}]*\d+dvh\b/);
    if (dvhMatch) {
      const prev = lines[i - 1] || '';
      const beforeOnSameLine = lines[i].slice(0, dvhMatch.index);
      const hasVhFallback = /\d+vh\b/.test(prev) || /\d+vh\b/.test(beforeOnSameLine);
      assert(hasVhFallback, `styles.css line ${i + 1} uses dvh without preceding vh fallback: ${lines[i].trim()}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 3. Behavioral Unit Tests on Production Functions
// ---------------------------------------------------------------------------
test('app-core.js normalizeOcrDate rejects invalid calendar dates like Feb 31 and non-leap Feb 29', () => {
  const { normalizeOcrDate } = loadFunctions('app-core.js', ['isValidCalendarYmd', 'normalizeOcrDate']);
  assert.strictEqual(normalizeOcrDate('2026-02-28'), '2026-02-28');
  assert.strictEqual(normalizeOcrDate('2024-02-29'), '2024-02-29');
  assert.strictEqual(normalizeOcrDate('02/15/2026'), '2026-02-15');
  assert.strictEqual(normalizeOcrDate('2026-02-31'), null);
  assert.strictEqual(normalizeOcrDate('2026-02-29'), null);
  assert.strictEqual(normalizeOcrDate('2026-04-31'), null);
  assert.strictEqual(normalizeOcrDate('13/45/2026'), null);
});

test('receipts-export.js buildSageCsvText neutralizes spreadsheet formula injection and adds UTF-8 BOM + CRLF', () => {
  const { buildSageCsvText } = loadFunctions('receipts-export.js', ['buildSageCsvText']);
  const csv = buildSageCsvText([
    {
      fields: { date: '2026-12-27', last4: '1234', vendor: '=CMD|"/C calc"!A0' },
      emp: { full_name: '+Admin' },
      amtNum: 42.5,
      exportStatus: 'MATCHED',
      sageJobNum: '-100',
      job: { name: '@HYPERLINK("http://evil")' },
      sageCcNum: '03-300',
      cc: { name: 'Concrete' },
      equipmentNumber: '',
      statementMonth: '2026-12'
    }
  ]);
  assert(csv.startsWith('\uFEFF'), 'CSV should include UTF-8 BOM for Excel');
  assert(csv.includes('\r\n'), 'CSV should use CRLF line endings');
  assert(csv.includes('"\'=CMD|""/C calc""!A0"'), 'Leading = must be neutralized with leading single quote');
  assert(csv.includes('"\'+Admin"'), 'Leading + must be neutralized');
  assert(csv.includes('"\'-100"'), 'Leading - must be neutralized');
  assert(csv.includes('"\'@HYPERLINK(""http://evil"")"'), 'Leading @ must be neutralized');
  assert(csv.includes('"Concrete"'), 'Normal text must not gain a stray quote prefix');
});

test('timekeeping-engine.js calcEntryHours uses exact UTC ISO delta (DST & >24h) and hoursToPtoWindow avoids 24:00', () => {
  const { calcEntryHours, hoursToPtoWindow, escSafeCsvCell } = loadFunctions('timekeeping-engine.js', [
    'pad2',
    'parseTimeToMinutes',
    'isPtoPayId',
    'calcEntryHours',
    'hoursToPtoWindow',
    'escSafeCsvCell'
  ]);
  // Fall-back DST: wall clock 01:30 -> 01:30 can be 1.00 hour in UTC (or 2.00 hours across 01:00->02:00)
  const dstShift = calcEntryHours({
    payId: 'REG',
    startTime: '01:30',
    endTime: '01:30',
    clockInIso: '2026-11-01T05:30:00.000Z',
    clockOutIso: '2026-11-01T06:30:00.000Z',
    unpaidBreakMin: 0
  });
  assert.strictEqual(dstShift, 1);

  // >24h continuous shift
  const longShift = calcEntryHours({
    payId: 'REG',
    startTime: '07:00',
    endTime: '08:00',
    clockInIso: '2026-12-26T12:00:00.000Z',
    clockOutIso: '2026-12-27T13:00:00.000Z',
    unpaidBreakMin: 30
  });
  assert.strictEqual(longShift, 24.5);

  // Manual entry without ISO timestamps falls back to startTime/endTime
  const manualShift = calcEntryHours({ payId: 'REG', startTime: '07:00', endTime: '15:30', unpaidBreakMin: 30 });
  assert.strictEqual(manualShift, 8);

  // 16h PTO window must never produce invalid "24:00"
  const pto16 = hoursToPtoWindow(16);
  assert.notStrictEqual(pto16.endTime, '24:00', 'hoursToPtoWindow(16) must not emit invalid 24:00');
  assert.strictEqual(calcEntryHours({ payId: 'PTO', startTime: pto16.startTime, endTime: pto16.endTime }), 16);

  // Payroll CSV neutralization
  assert.strictEqual(escSafeCsvCell('=1+1'), '"\'=1+1"');
  assert.strictEqual(escSafeCsvCell('Regular'), '"Regular"');
});

test('pdf-forms.js sanitizeForPdfWinAnsi normalizes NFC and replaces fractions/primes cleanly', () => {
  const { sanitizeForPdfWinAnsi } = loadFunctions('pdf-forms.js', ['sanitizeForPdfWinAnsi']);
  const out = sanitizeForPdfWinAnsi('3½" × 4¼" — slab’s edge');
  assert(out.includes('31/2') || out.includes('3 1/2') || out.includes('1/2'), `Expected fraction replacement, got: ${out}`);
  assert(out.includes('1/4'), `Expected 1/4 replacement, got: ${out}`);
  assert(!/[\u00bd\u00bc\u2014\u2019]/.test(out), `Unsafe characters remained: ${out}`);
});

test('pm-hub-roles.js job auto-fill regex targets Job Name/Number/# without overwriting Job Description/Notes', () => {
  const pmSrc = readRoot('pm-hub-roles.js');
  const m = pmSrc.match(/f\.type\s*===\s*'text'\s*&&\s*(\/[^/]+\/[a-z]*)\.test/);
  assert(m, 'Could not locate job-field regex in pm-hub-roles.js');
  const re = vm.runInNewContext(m[1]);
  assert(re.test('Job Name'), 'Should match Job Name');
  assert(re.test('Project Name'), 'Should match Project Name');
  assert(re.test('Job Number'), 'Should match Job Number');
  assert(re.test('Job #'), 'Should match Job #');
  assert(!re.test('Job Description'), 'Must NOT match Job Description');
  assert(!re.test('Job Notes'), 'Must NOT match Job Notes');
  assert(!re.test('Job Location'), 'Must NOT match Job Location');
});

test('calc.js parseNumericValue handles US thousands commas and computeHiltiEpoxy never under-fills', () => {
  const { parseNumericValue, computeHiltiEpoxy } = loadFunctions('calc.js', [
    'parseNumericValue',
    'parseQuantityValue',
    'computeHiltiEpoxy'
  ]);
  assert.strictEqual(parseNumericValue('1,200'), 1200);
  assert.strictEqual(parseNumericValue('1,250.75'), 1250.75);
  assert.strictEqual(parseNumericValue(''), 0);
  assert.strictEqual(parseNumericValue('-4'), 0);

  // Structural safety: dial setting * 2.5 mL must be >= mlPerPull (never rounded down!)
  const ep = computeHiltiEpoxy({
    holeDia: '0.625',
    barDia: '0.500',
    embedIn: '5',
    holes: '1,000',
    overfillPct: 10
  });
  assert.strictEqual(ep.valid, true);
  assert.strictEqual(ep.qty, 1000);
  const dispensedPerPull = ep.wholeNum * 5 + ep.smallClicks * 2.5;
  assert(
    dispensedPerPull >= ep.mlPerPull - 1e-9,
    `Dispensed ${dispensedPerPull} mL/pull is less than required ${ep.mlPerPull.toFixed(2)} mL/pull`
  );

  // Overflow & invalid diameter guards
  assert.strictEqual(
    computeHiltiEpoxy({ holeDia: '1', barDia: '0.5', embedIn: '1e308', holes: '1', overfillPct: 10 }).valid,
    false
  );
  const badHole = computeHiltiEpoxy({ holeDia: '0.5', barDia: '0.625', embedIn: '5', holes: '1', overfillPct: 10 });
  assert.strictEqual(badHole.valid, false);
  assert.strictEqual(badHole.holeError, true);
});

test('calendar.js extractAllDayYmdBounds preserves UTC-midnight all-day bounds without local timezone shift', () => {
  const { extractAllDayYmdBounds } = loadFunctions('calendar.js', [
    'pad2',
    'toYmd',
    'parseYmdLocal',
    'shiftDaysYmd',
    'extractAllDayYmdBounds'
  ]);
  const single = extractAllDayYmdBounds({
    allDay: true,
    startIso: '2026-07-04T00:00:00.000Z',
    endIso: '2026-07-05T00:00:00.000Z'
  });
  assert.deepStrictEqual({ ...single }, {
    startYmd: '2026-07-04',
    endExclYmd: '2026-07-05',
    endInclYmd: '2026-07-04'
  });

  const multi = extractAllDayYmdBounds({
    allDay: true,
    startDate: '2026-07-04',
    endDateExclusive: '2026-07-07'
  });
  assert.deepStrictEqual({ ...multi }, {
    startYmd: '2026-07-04',
    endExclYmd: '2026-07-07',
    endInclYmd: '2026-07-06'
  });
});

test('timekeeping-engine.js toDbTimeEntry and fromDbTimeEntry round-trip exact UTC clock_in_iso/clock_out_iso', () => {
  const { toDbTimeEntry, fromDbTimeEntry } = loadFunctions(
    'timekeeping-engine.js',
    ['stripPhotoLocalMeta', 'toDbTimeEntry', 'fromDbTimeEntry'],
    {
      normalizePunchPhotos: (v) => (Array.isArray(v) ? v : []),
      getDeviceId: () => 'dev_test',
      computeClockDriftFlag: () => ''
    }
  );
  const dbRow = toDbTimeEntry({
    id: 'te_dst_1',
    employeeId: 'emp_1',
    date: '2026-11-01',
    startTime: '01:30',
    endTime: '01:30',
    clockInIso: '2026-11-01T05:30:00.000Z',
    clockOutIso: '2026-11-01T06:30:00.000Z',
    jobId: 'job_1'
  });
  assert.strictEqual(dbRow.clock_in_iso, '2026-11-01T05:30:00.000Z');
  assert.strictEqual(dbRow.clock_out_iso, '2026-11-01T06:30:00.000Z');

  const hydrated = fromDbTimeEntry(dbRow);
  assert.strictEqual(hydrated.clockInIso, '2026-11-01T05:30:00.000Z');
  assert.strictEqual(hydrated.clockOutIso, '2026-11-01T06:30:00.000Z');

  // Manual entry without ISO timestamps serializes cleanly to null -> ''
  const manualDb = toDbTimeEntry({ id: 'te_man_1', employeeId: 'emp_1', date: '2026-12-28', startTime: '07:00', endTime: '15:30', jobId: 'job_1' });
  assert.strictEqual(manualDb.clock_in_iso, null);
  assert.strictEqual(manualDb.clock_out_iso, null);
  assert.strictEqual(fromDbTimeEntry(manualDb).clockInIso, '');
});

test('All Edge Function client callers forward ACT session headers and gate pre-login status calls', () => {
  for (const file of ['app-core.js', 'blueprints.js', 'calendar.js', 'push-notify.js', 'pdf-forms.js']) {
    const src = readRoot(file);
    assert(src.includes('x-act-session-token'), `${file} must send x-act-session-token header`);
    assert(src.includes('x-act-session'), `${file} must send x-act-session header`);
  }
  const appCore = readRoot('app-core.js');
  assert(appCore.includes("new CustomEvent('act:login'"), 'app-core.js must dispatch act:login on sign-in');
  const bpSrc = readRoot('blueprints.js');
  assert(bpSrc.includes("addEventListener('act:login'"), 'blueprints.js must refresh Dropbox status on act:login');
  assert(bpSrc.includes('getDropboxSessionHeaders()'), 'blueprints.js must gate Dropbox calls on active session');
});

test('10-year scaling guards: PM Hub 365d window, Form pagination, and batch signed-URL caching', () => {
  const pmSrc = readRoot('pm-hub-roles.js');
  assert(pmSrc.includes('PM_JOB_TIME_WINDOW_DAYS = 365'), 'pm-hub-roles.js must window job_time_entries by default');
  assert(pmSrc.includes('window.loadAllPmJobTimeHistory'), 'pm-hub-roles.js must provide on-demand full history loader');
  assert(pmSrc.includes('persistJobTimeEntriesCache'), 'pm-hub-roles.js must cap localStorage snapshot size');

  const formsSrc = readRoot('pdf-forms.js');
  assert(formsSrc.includes('window.loadMoreFormSubmissions'), 'pdf-forms.js must paginate older form_submissions');

  const coreSrc = readRoot('app-core.js');
  assert(coreSrc.includes('window.actPreSignPrivateStorageUrls'), 'app-core.js must provide batch signed URL pre-signing');
  assert(coreSrc.includes('window.actGetCachedPrivateStorageUrl'), 'app-core.js must provide synchronous cached signed URL lookup');
  assert(coreSrc.includes("cacheControl: '31536000'"), 'app-core.js must set 1-year cacheControl on receipt uploads');
});

// ---------------------------------------------------------------------------
// 4. Step 3A P0 Hotfix Regression Suite (XSS, SW, Auth, Blueprints, TK, Cal, Push, PM, Receipts)
// ---------------------------------------------------------------------------
test('escCoreJsArg and escPmJsArg defeat HTML-entity XSS breakouts and round-trip exact strings', () => {
  const { escCoreJsArg } = loadFunctions('app-core.js', ['escCoreJsArg']);
  const { escPmJsArg } = loadFunctions('pm-hub-roles.js', ['escPmJsArg']);
  const payloads = [
    "id&#39;);alert(1);//",
    "foo&apos;bar\"baz<script>x</script>",
    "line1\r\nline2\u2028line3\u2029\\end"
  ];
  for (const fn of [escCoreJsArg, escPmJsArg]) {
    for (const raw of payloads) {
      const escaped = fn(raw);
      assert(!/[&'"<>]/.test(escaped), `Escaped output must not contain raw HTML/quote chars: ${escaped}`);
      const evaluated = vm.runInNewContext(`'${escaped}'`);
      assert.strictEqual(evaluated, raw, `Evaluated JS literal must round-trip original string`);
    }
  }
});

test('sw.js validates HTML version tag before precache, safely wraps Cache Storage, and rolls back failed installs', () => {
  const swSrc = readRoot('sw.js');
  const verMatch = swSrc.match(/const\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/);
  assert(verMatch, 'APP_VERSION missing in sw.js');
  const appVer = verMatch[1];
  const { htmlMatchesAppVersion } = loadFunctions('sw.js', ['htmlMatchesAppVersion'], {
    APP_VERSION: appVer
  });
  assert.strictEqual(htmlMatchesAppVersion(`<script src="app-core.js?v=${appVer}"></script>`), true);
  assert.strictEqual(htmlMatchesAppVersion('<script src="app-core.js?v=2020.01.01-1"></script>'), false);
  assert.strictEqual(htmlMatchesAppVersion('<html>no scripts</html>'), false);
  assert(swSrc.includes('safeOpenCache'), 'sw.js must guard Cache Storage opens with safeOpenCache');
  assert(swSrc.includes('caches.delete(cacheName)'), 'sw.js must delete incomplete caches on install failure');

  const html = readRoot('index.html');
  assert(html.includes('userRequestedUpdate || isColdBoot'), 'index.html controllerchange must not auto-reload mid-form');
  assert(!html.includes('bg-slate-900/92'), 'index.html must not contain invalid Tailwind v3 opacity bg-slate-900/92');
});

test('Core Auth, Session Persist, CSS Measure Dock & UI Shell P0 guards stay intact', () => {
  const { parsePrivateStorageTarget } = loadFunctions('app-core.js', ['parsePrivateStorageTarget'], {
    PRIVATE_STORAGE_BUCKETS: new Set(['receipts', 'forms', 'daily-log-photos', 'time-punch-photos', 'company-documents'])
  });
  assert.strictEqual(parsePrivateStorageTarget('https://x.supabase.co/storage/v1/object/public/receipts/%E0%A4%A.jpg'), null);
  const parsed = parsePrivateStorageTarget('https://x.supabase.co/storage/v1/object/public/receipts/2026%2Ftest.jpg');
  assert.strictEqual(parsed.bucket, 'receipts');
  assert.strictEqual(parsed.path, '2026/test.jpg');

  const coreSrc = readRoot('app-core.js');
  assert(coreSrc.includes('window.bumpActAuthEpoch'), 'app-core.js must maintain monotonic _actAuthEpoch');
  assert(coreSrc.includes("openEditEmployeeModal('${escCoreJsArg(e.id)}')"), 'app-core.js must escape employee id in roster onclick');
  assert(!coreSrc.includes("const effRole = (currentRole === 'admin') ? 'admin'"), 'app-core.js must not pin admin role after demotion');

  const spSrc = readRoot('session-persist.js');
  assert(spSrc.includes('currentToken !== token'), 'session-persist.js must abort stale verifyLiveSession if token changed');

  const css = readRoot('styles.css');
  assert(css.includes('#bpMeasureDock:not(.is-collapsed):not(.hidden)'), 'styles.css must guard #bpMeasureDock visibility with :not(.hidden)');
  assert(!/#bpMeasureDock:not\(\.is-collapsed\)\s*\{/.test(css), 'styles.css must not have an unguarded #bpMeasureDock:not(.is-collapsed) block');

  const shellSrc = readRoot('ui-shell.js');
  assert(shellSrc.includes('setMenuEditMode(false, { skipSave: true })'), 'ui-shell.js reset must skip re-saving menu prefs');
  assert(shellSrc.includes('finishDoubleConfirmModal(false)'), 'ui-shell.js must close double-confirm modal on logout');
});

test('Blueprints reopen canvas recovery, active-sheet overlay scoping & mobile touch vertex drag', () => {
  const bpSrc = readRoot('blueprints.js');
  const openFn = extractFunctionSource(bpSrc, 'openBlueprintsView');
  const closeFn = extractFunctionSource(bpSrc, 'closeBlueprintsView');
  assert(!openFn.includes('fetchAllLinks'), 'openBlueprintsView must not globally fetch all callout links');
  assert(openFn.includes('renderActivePageBase(true)'), 'openBlueprintsView must re-render released blank canvas');
  assert(!closeFn.includes('bpState.isDragging ='), 'closeBlueprintsView must not reference nonexistent isDragging');
  assert(!closeFn.includes('bpState.isDrawingLink ='), 'closeBlueprintsView must not reference nonexistent isDrawingLink');
  assert(closeFn.includes('bpState.isDraggingPan = false'), 'closeBlueprintsView must reset bpState.isDraggingPan');
  assert(closeFn.includes('bpState.isDrawingCallout = false'), 'closeBlueprintsView must reset bpState.isDrawingCallout');

  const bmSrc = readRoot('blueprint-measure.js');
  assert(bmSrc.includes('setPointerCapture'), 'blueprint-measure.js must capture drag pointer on persistent viewport');
  assert(bmSrc.includes('dragPreserveHandles'), 'blueprint-measure.js must preserve handle DOM nodes during active touch drag');
});

test('Timekeeping outbox preserves oldest expectedVersion on coalesce and enforces per-entity FIFO keys', () => {
  const tkSrc = readRoot('timekeeping-engine.js');
  const tkState = { outbox: [] };
  let idSeq = 0;
  const ctx = loadFunctions('timekeeping-engine.js', ['replaceQueuedTimeEntryOp', 'getOutboxEntityKeys'], {
    tkState,
    getCurrentOutboxOwnerId: () => 'emp_1',
    makeId: (p) => `${p}_${++idSeq}`,
    normalizePunchPhotos: (v) => (Array.isArray(v) ? v : []),
    queueOutboxOp: (op) => tkState.outbox.push({ opId: 'OP_' + tkState.outbox.length, ...op })
  });

  // First offline edit against server v3 -> local v4
  ctx.replaceQueuedTimeEntryOp({ id: 'te_1', version: 4, notes: 'edit 1', punchPhotos: [] }, 3);
  // Queue a subsequent photo upload for the same shift
  tkState.outbox.push({ opId: 'OP_PHOTO', type: 'UPLOAD_PUNCH_PHOTOS', entryId: 'te_1', employeeId: 'emp_1' });
  // Second offline edit while still offline -> local v5; MUST stay in-place BEFORE OP_PHOTO and keep expectedVersion === 3!
  ctx.replaceQueuedTimeEntryOp({ id: 'te_1', version: 5, notes: 'edit 2', punchPhotos: [] }, 4);
  assert.strictEqual(tkState.outbox.length, 2);
  assert.strictEqual(tkState.outbox[0].type, 'UPSERT_TIME_ENTRY', 'Coalesced edit must splice in-place before later ops');
  assert.strictEqual(tkState.outbox[0].expectedVersion, 3, 'Coalesced offline edit must retain oldest expectedVersion');
  assert.strictEqual(tkState.outbox[0].entry.notes, 'edit 2');
  assert.strictEqual(tkState.outbox[1].opId, 'OP_PHOTO');

  // Offline-created entry (expectedVersion: null) edited again offline -> MUST keep null
  tkState.outbox.push({ opId: 'OP_NEW', type: 'UPSERT_TIME_ENTRY', entry: { id: 'te_new', version: 1 }, expectedVersion: null });
  ctx.replaceQueuedTimeEntryOp({ id: 'te_new', version: 2, notes: 'fixed offline', punchPhotos: [] }, 1);
  const newOp = tkState.outbox.find((o) => o.entry?.id === 'te_new');
  assert.strictEqual(newOp.expectedVersion, null, 'Coalesced offline-created entry must keep null expectedVersion');

  // Clock-out UPSERT_TIME_ENTRY and DELETE_ACTIVE_CLOCK share the same FIFO entity key
  const upsertKeys = ctx.getOutboxEntityKeys({ type: 'UPSERT_TIME_ENTRY', entry: { id: 'shift_9', employeeId: 'emp_1' } });
  const delClockKeys = ctx.getOutboxEntityKeys({ type: 'DELETE_ACTIVE_CLOCK', entryId: 'shift_9', employeeId: 'emp_1' });
  assert(upsertKeys.includes('punch:shift_9') && delClockKeys.includes('punch:shift_9'), 'Shift ops must share punch:<id> FIFO key');

  assert(tkSrc.includes("addEventListener('act:login'"), 'timekeeping-engine.js must initialize remote sync on act:login');
  assert(tkSrc.includes('earlier.clockOutIso = later.clockInIso'), 'resolveOverlapAutoTrim must sync/clear ISO timestamps');
  assert(tkSrc.includes('blockedEntities'), 'flushOutbox must enforce per-entity FIFO ordering');

  const tkUiSrc = readRoot('timekeeping-ui.js');
  assert(tkUiSrc.includes('Unlock Kiosk Mode to inspect or modify the sync queue'), 'timekeeping-ui.js must block sync queue modal during Kiosk lock');
});

test('Calendar, Push, PDF Forms, PM Hub & Receipts P0 regression guards', () => {
  const calSrc = readRoot('calendar.js');
  assert(calSrc.includes('force_refresh: Boolean(force)'), 'calendar.js must forward force_refresh to calendar-proxy');
  assert(calSrc.includes('CLIENT_CACHE_TTL_MS'), 'calendar.js must enforce client cache TTL');
  assert(calSrc.includes("addEventListener('act:login'"), 'calendar.js must retry crew access on act:login');

  const pushSrc = readRoot('push-notify.js');
  assert(!pushSrc.includes('statement_month_closeouts'), 'push-notify.js must not query nonexistent statement_month_closeouts');
  assert(pushSrc.includes("'receipt_month_closeouts'"), 'push-notify.js must query receipt_month_closeouts');
  assert(pushSrc.includes('cachedSubEndpoint'), 'push-notify.js must cache subscription endpoint for pre-logout delete');

  const formsSrc = readRoot('pdf-forms.js');
  assert(
    formsSrc.includes("const urlJs = safeJsArg(s.filled_pdf_url || '');") &&
      formsSrc.includes("openPrivateFormPdf(event, '${urlJs}'"),
    'pdf-forms.js must JS-escape filled_pdf_url'
  );
  assert(!formsSrc.includes("(f.label || '').replace(/\"/g"), 'pdf-forms.js must use escapeFormHtml for field labels');

  const pmSrc = readRoot('pm-hub-roles.js');
  assert(pmSrc.includes('_pmLoadSeq'), 'pm-hub-roles.js must sequence loadPmPortalData calls');
  assert(pmSrc.includes('_pmTimeEntryInFlight'), 'pm-hub-roles.js must lock and roll back PM approve/delete RPCs');

  const recUiSrc = readRoot('receipts-ui.js');
  assert(!recUiSrc.includes('|| state.employees[0]'), 'receipts-ui.js must never fall back to state.employees[0]');

  const recExpSrc = readRoot('receipts-export.js');
  assert(recExpSrc.includes('Partial Export (No Month Closeout)'), 'receipts-export.js must clearly label partial-scope Audit ZIP exports');
});

// ---------------------------------------------------------------------------
// 5. Step 3B Deep Reliability, Offline, OOM, Math & Feature Regression Suite
// ---------------------------------------------------------------------------
test('Blueprints always-on arrow-key navigation, center zoom, path clamping & OOM caps', () => {
  const bpSrc = readRoot('blueprints.js');
  assert(bpSrc.includes('function panViewportBy('), 'blueprints.js must define panViewportBy for arrow-key panning');
  assert(bpSrc.includes('function zoomViewportAroundCenter('), 'blueprints.js must define zoomViewportAroundCenter');
  assert(bpSrc.includes('function stopKeyboardPan('), 'blueprints.js must define stopKeyboardPan');
  assert(bpSrc.includes("'ArrowUp'") && bpSrc.includes("'ArrowDown'") && bpSrc.includes("'ArrowLeft'") && bpSrc.includes("'ArrowRight'"), 'blueprints.js must handle all 4 arrow keys');
  assert(bpSrc.includes('MAX_LOCALSTORAGE_CALLOUT_LINKS = 250'), 'blueprints.js must cap localStorage callout links');
  assert(bpSrc.includes('canvasMaxAreaInBytes'), 'blueprints.js must set pdf.js canvasMaxAreaInBytes cap');
  assert(/candidatePage\??\.cleanup\?\.\(\)/.test(bpSrc), 'blueprints.js must release non-matching search pages');
  assert(bpSrc.includes('fatalAuthOrQuota'), 'blueprints.js must abort Vision tile loops on auth/quota error');

  const { clampPath } = loadFunctions('blueprints.js', ['clampPath'], {
    LOCKED_ROOT: '/Current Jobs',
    getLockedRoot: () => '/Current Jobs'
  });
  assert.strictEqual(clampPath('/Current Jobs/Plans/A1.pdf'), '/Current Jobs/Plans/A1.pdf');
  assert.strictEqual(clampPath('/Current Jobs/../Secret/X.pdf'), '/Current Jobs');
  assert.strictEqual(clampPath('/Current Jobs\\Secret'), '/Current Jobs');
  assert.strictEqual(clampPath('/Current Jobs/\0evil'), '/Current Jobs');
  assert.strictEqual(clampPath('/Current Jobs Archive/X.pdf'), '/Current Jobs');
});

test('Blueprint Measure bowtie self-intersection detection, scale cache cap & queue retry guards', () => {
  const { segmentsStrictlyIntersect, hasSelfIntersectingEdges } = loadFunctions('blueprint-measure.js', [
    'segmentsStrictlyIntersect',
    'hasSelfIntersectingEdges'
  ]);
  const square = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 }
  ];
  assert.strictEqual(hasSelfIntersectingEdges(square), false, 'Convex square must not flag self-intersection');

  const bowtie = [
    { x: 0, y: 0 },
    { x: 1, y: 1 },
    { x: 1, y: 0 },
    { x: 0, y: 1 }
  ];
  assert.strictEqual(hasSelfIntersectingEdges(bowtie), true, 'Bowtie polygon must flag self-intersection');
  assert.strictEqual(segmentsStrictlyIntersect({ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }, { x: 1, y: 0 }), true);

  const bmSrc = readRoot('blueprint-measure.js');
  assert(bmSrc.includes('MAX_LOCAL_SCALE_CACHE_KEYS = 150'), 'blueprint-measure.js must cap localStorage scale cache');
  assert(bmSrc.includes('saveScaleCacheCapped'), 'blueprint-measure.js must persist scales via saveScaleCacheCapped');
  assert(bmSrc.includes("addEventListener('act:login'"), 'blueprint-measure.js must flush queued measurements on act:login');
  assert(bmSrc.includes('Crossed edges'), 'blueprint-measure.js must warn on crossed polygon edges');
});

test('Documents bounded PDF render queue & PDF Forms rotated/CropBox stamping + offline template cache', () => {
  const docsSrc = readRoot('documents.js');
  assert(docsSrc.includes('MAX_CONCURRENT_RENDERS'), 'documents.js must bound concurrent PDF page renders');
  assert(docsSrc.includes('intersectingPages'), 'documents.js must protect visible pages from canvas eviction');
  assert(docsSrc.includes('activePdfRenderTasks'), 'documents.js must track and cancel active PDF render tasks');
  assert(docsSrc.includes('canvasMaxAreaInBytes'), 'documents.js must set pdf.js canvasMaxAreaInBytes cap');
  assert(docsSrc.includes("endsWith('.pdf') ? 'application/pdf'"), 'documents.js must infer application/pdf for blank-MIME PDF uploads');

  const formsSrc = readRoot('pdf-forms.js');
  assert(formsSrc.includes('DRAFTS_IDB_VERSION = 2'), 'pdf-forms.js must upgrade drafts IDB to v2 for template_pdfs');
  assert(formsSrc.includes('template_pdfs'), 'pdf-forms.js must store cached PDF templates in IDB for offline use');
  assert(formsSrc.includes('fetchAndCacheTemplatePdfBytes'), 'pdf-forms.js must cache template PDFs offline');
  assert(formsSrc.includes('manualRetry'), 'pdf-forms.js must reset retry attempts on manual retry');

  const { mapVisualPointToPdf } = loadFunctions('pdf-forms.js', ['mapVisualPointToPdf']);
  const makeMockPage = (bx, by, bw, bh, rot) => ({
    getCropBox: () => ({ x: bx, y: by, width: bw, height: bh }),
    getSize: () => ({ width: bw, height: bh }),
    getRotation: () => ({ angle: rot })
  });

  // 0° with CropBox offset (10, 20), size 100x200: visual top-left (0, 0) -> PDF (10, 220)
  const p0 = mapVisualPointToPdf(makeMockPage(10, 20, 100, 200, 0), 0.25, 0.5, 0, 0);
  assert.strictEqual(p0.x, 35);
  assert.strictEqual(p0.y, 120);
  assert.strictEqual(p0.rot, 0);

  // 90° CW: visual W=200, H=100; visual (0,0) top-left -> PDF (bx, by) = (10, 20); (1, 0) -> (10, 220)
  const p90 = mapVisualPointToPdf(makeMockPage(10, 20, 100, 200, 90), 1, 0, 0, 0);
  assert.strictEqual(p90.x, 10);
  assert.strictEqual(p90.y, 220);
  assert.strictEqual(p90.rot, 90);

  // 180°: visual (0,0) -> PDF (bx+bw, by) = (110, 20)
  const p180 = mapVisualPointToPdf(makeMockPage(10, 20, 100, 200, 180), 0, 0, 0, 0);
  assert.strictEqual(p180.x, 110);
  assert.strictEqual(p180.y, 20);
  assert.strictEqual(p180.rot, 180);

  // 270°: visual (0,0) -> PDF (bx+bw, by+bh) = (110, 220)
  const p270 = mapVisualPointToPdf(makeMockPage(10, 20, 100, 200, 270), 0, 0, 0, 0);
  assert.strictEqual(p270.x, 110);
  assert.strictEqual(p270.y, 220);
  assert.strictEqual(p270.rot, 270);
});

test('Receipts RFC-4180 CSV parser, currency formats, UTC date proximity, refund sign & read-only/RAM guards', () => {
  const { parseCsvRecords } = loadFunctions('app-core.js', ['parseCsvRecords']);
  const parsedCsv = parseCsvRecords('Date,Description,Amount\n"2026-12-01","HOME DEPOT\nSTORE #1234","$-45.20"\n"2026-12-02","ACME ""PRO"" SUPPLY","+$120.50"', ',');
  assert.strictEqual(parsedCsv.length, 3);
  assert.strictEqual(parsedCsv[1][1], 'HOME DEPOT STORE #1234');
  assert.strictEqual(parsedCsv[2][1], 'ACME "PRO" SUPPLY');

  const { normalizeOcrDate } = loadFunctions('app-core.js', ['isValidCalendarYmd', 'normalizeOcrDate']);
  const {
    parseStrictDateCell,
    parseStrictCurrencyCell,
    parseUtcIsoDateMs,
    dateProximityScore,
    applyReceiptAccountingSign
  } = loadFunctions(
    'receipts-engine.js',
    ['normalizeOcrAmount', 'parseStrictDateCell', 'parseStrictCurrencyCell', 'parseUtcIsoDateMs', 'dateProximityScore', 'applyReceiptAccountingSign'],
    { normalizeOcrDate }
  );

  assert.strictEqual(parseStrictCurrencyCell('$-45.20'), -45.2);
  assert.strictEqual(parseStrictCurrencyCell('-$45.20'), -45.2);
  assert.strictEqual(parseStrictCurrencyCell('+$45.20'), 45.2);
  assert.strictEqual(parseStrictCurrencyCell('$+45.20'), 45.2);
  assert.strictEqual(parseStrictCurrencyCell('($45.20)'), -45.2);
  assert.strictEqual(parseStrictCurrencyCell('45.20 CR'), -45.2);
  assert.strictEqual(parseStrictCurrencyCell('45.20-'), -45.2);
  assert.strictEqual(parseStrictCurrencyCell('12/28/2026'), null);

  assert.strictEqual(dateProximityScore('2026-12-28', '12/28/2026'), 30);
  assert.strictEqual(dateProximityScore('2026-12-28', '2026-12-30'), 20);
  assert.strictEqual(dateProximityScore('2026-12-01', '2026-12-20'), -40);
  assert.strictEqual(applyReceiptAccountingSign(-45.2, false), -45.2, 'Negative OCR refund must stay negative even when is_refund is false');
  assert.strictEqual(applyReceiptAccountingSign(45.2, true), -45.2);

  const recEng = readRoot('receipts-engine.js');
  assert(recEng.includes('!/(member|holder|name|type|status|issuer|network)/.test(col)'), 'CSV importer must reject Card Member/Name headers as card number');
  assert(recEng.includes('isArchivedOnly'), 'CSV importer must check unloaded archived statement lines in Supabase');
  assert(recEng.includes('if (item.receipt_image && /^data:image\\//i.test(item.receipt_image))'), 'receipts-engine.js must exclude raw base64 rows from Postgres upserts');

  const coreSrc = readRoot('app-core.js');
  assert(coreSrc.includes('if (!uploadedUrl || /^data:image\\//i.test(uploadedUrl))'), 'app-core.js must refuse upserting raw base64 to Postgres');

  const recUi = readRoot('receipts-ui.js');
  assert(recUi.includes('function isReceiptItemReadOnly('), 'receipts-ui.js must enforce read-only modal scope for non-admins');
  assert(recUi.includes('function getEmployeeAssignedCards('), 'receipts-ui.js must support multi-card employees');

  const recExp = readRoot('receipts-export.js');
  assert(recExp.includes('onImageBytes'), 'receipts-export.js must stream receipt images directly into ZIP/PDF to avoid OOM');

  const pmSrc = readRoot('pm-hub-roles.js');
  assert(pmSrc.includes('PM_PORTAL_PAGE_SIZE = 50'), 'pm-hub-roles.js must paginate PM Hub tables');
  const { formatPmCurrency, formatPmHours } = loadFunctions('pm-hub-roles.js', ['formatPmCurrency', 'formatPmHours']);
  assert.strictEqual(formatPmCurrency(-45.2), '-$45.20');
  assert.strictEqual(formatPmCurrency(45.2), '$45.20');
  assert.strictEqual(formatPmHours(NaN), '0.00 hrs');
});

test('Timekeeping geofence accuracyM, PTO jobId, Realtime reconnect & UI guards', () => {
  const { computeSoftGeofenceFlag } = loadFunctions('timekeeping-engine.js', [
    'haversineMeters',
    'computeSoftGeofenceFlag'
  ]);
  // Job at (40.0, -90.0), radius 500m. ~0.00585 deg lat is ~650m north.
  const job = { lat: 40.0, lng: -90.0, geofence_radius_m: 500 };
  const coarseOnSite = computeSoftGeofenceFlag(job, { lat: 40.00585, lng: -90.0, accuracyM: 200 }, null);
  assert.strictEqual(coarseOnSite, '', 'Coarse cell-tower fix whose accuracy circle overlaps geofence must not false-alarm');

  const accurateOffSite = computeSoftGeofenceFlag(job, { lat: 40.0085, lng: -90.0, accuracyM: 30 }, null);
  assert(accurateOffSite.includes('Clock-in') && accurateOffSite.includes('off-site'), `Expected off-site flag, got: ${accurateOffSite}`);

  const tkSrc = readRoot('timekeeping-engine.js');
  assert(tkSrc.includes('ensureRealtimeConnected'), 'timekeeping-engine.js must reconnect Realtime on resume');
  assert(tkSrc.includes('_pendingFollowupSync'), 'timekeeping-engine.js must upgrade coalesced syncs when broader scope is requested');
  assert(tkSrc.includes("if (!token || getEffectiveRole() !== 'admin') return 0"), 'applyAnniversaryPtoGrants must be Admin-only');
  assert(!extractFunctionSource(tkSrc, 'saveEmployeePto').includes('applyAnniversaryPtoGrants'), 'saveEmployeePto must not trigger company-wide anniversary grants');
  assert(extractFunctionSource(tkSrc, 'addManualEntry').includes("jobId = 'PTO';"), 'addManualEntry must force jobId="PTO" for PTO');

  const tkUiSrc = readRoot('timekeeping-ui.js');
  assert(tkUiSrc.includes('te.injuryNotes'), 'timekeeping-ui.js must render injuryNotes in expanded Timecards');
  assert(tkUiSrc.includes("'tkLogSearch'"), 'timekeeping-ui.js must preserve #tkLogSearch focus across Realtime syncs');
  assert(tkUiSrc.includes('ui.crewExecuting'), 'timekeeping-ui.js must lock batch crew-execute against double-runs');
  assert(tkUiSrc.includes('captureGpsNonBlocking'), 'timekeeping-ui.js must fetch GPS once per crew batch');
});

test('Calc fraction parser, Qty=0, Rebar Math.ceil & 20ft stick packing, Hilti #8=1-1/8" & overflow guards', () => {
  const calcCtx = loadFunctions(
    'calc.js',
    ['parseNumericValue', 'parseQuantityValue', 'combineFtInToFeet', 'computeRebarEstimate', 'computeHiltiEpoxy'],
    { REBAR_LB_PER_FT: { '#4': 0.668 } }
  );
  assert.strictEqual(calcCtx.parseNumericValue('3/4'), 0.75);
  assert.strictEqual(calcCtx.parseNumericValue('1/2'), 0.5);
  assert.strictEqual(calcCtx.parseNumericValue('5 1/2'), 5.5);
  assert.strictEqual(calcCtx.parseNumericValue('1-1/8"'), 1.125);
  assert.strictEqual(calcCtx.parseNumericValue('1e3'), 1000);
  assert.strictEqual(calcCtx.parseQuantityValue('0', 1), 0);
  assert.strictEqual(calcCtx.parseQuantityValue('', 1), 1);

  // Rebar 10' x 10' at 16" O.C.: 10 / (16/12) = 7.5 -> Math.ceil(7.5)+1 = 9 bars each way (not 8)
  // Each 10' bar fits 2 per 20' stick -> Math.ceil(9 / 2) = 5 sticks each way -> 10 total sticks (not 18!)
  const rb10 = calcCtx.computeRebarEstimate({ lenFt: '10', lenIn: '', widFt: '10', widIn: '', oc: '16', mats: '1', lap: '24', bar: '#4' });
  assert.strictEqual(rb10.barsAlongL, 9);
  assert.strictEqual(rb10.barsAlongW, 9);
  assert.strictEqual(rb10.sticksL, 5);
  assert.strictEqual(rb10.sticksW, 5);
  assert.strictEqual(rb10.totalSticks, 10);

  // Rebar 4' wide x 20' long at 12" O.C.: 21 cross-bars of 4' pack 5 per 20' stick -> 5 sticks (not 21!)
  const rbWalk = calcCtx.computeRebarEstimate({ lenFt: '20', lenIn: '', widFt: '4', widIn: '', oc: '12', mats: '1', lap: '24', bar: '#4' });
  assert.strictEqual(rbWalk.barsAlongW, 21);
  assert.strictEqual(rbWalk.sticksW, 5);

  // Hilti scientific notation holes & huge hole count overflow protection
  const hSci = calcCtx.computeHiltiEpoxy({ holeDia: '1-1/8"', barDia: '1', embedIn: '6', holes: '1e3', overfillPct: '10' });
  assert.strictEqual(hSci.valid, true);
  assert.strictEqual(hSci.qty, 1000);
  const hHuge = calcCtx.computeHiltiEpoxy({ holeDia: '1.125', barDia: '1', embedIn: '6', holes: '1e308', overfillPct: '10' });
  assert(hHuge.valid === false || Number.isFinite(hHuge.packs16), 'Hilti Epoxy must never produce Infinity packs');

  // Policy invariant: Keep #8 rebar drill bit at 1-1/8" (1.125") per user's explicit instruction
  const calcSrc = readRoot('calc.js');
  assert(
    /key:\s*'#8'[\s\S]{0,80}hole:\s*1\.125[\s\S]{0,40}holeFrac:\s*'1-1\/8"'/.test(calcSrc),
    'calc.js must keep Hilti #8 rebar preset at 1-1/8" (1.125")'
  );
  assert(calcSrc.includes('if (e.ctrlKey || e.metaKey || e.altKey) return;'), 'calc.js keydown must ignore Ctrl/Cmd/Alt shortcuts');
});

test('Core IDB 6000ms timeouts, error-logger retry cap, rAF inputObserver & CSS safe-area/hidden fixes', () => {
  for (const file of ['app-core.js', 'session-persist.js', 'timekeeping-engine.js', 'pdf-forms.js']) {
    const src = readRoot(file);
    assert(src.includes('6000'), `${file} must guard IndexedDB open with a 6000ms timeout`);
  }
  const errSrc = readRoot('error-logger.js');
  assert(errSrc.includes('MAX_ERROR_RETRIES'), 'error-logger.js must cap offline retry attempts');
  assert(errSrc.includes('isTransientOutageError'), 'error-logger.js must stop batch probes on transient outage');

  const shellSrc = readRoot('ui-shell.js');
  assert(shellSrc.includes('inputObserverRaf = requestAnimationFrame'), 'ui-shell.js must throttle inputObserver via rAF');

  const css = readRoot('styles.css');
  assert(css.includes('padding-bottom: env(safe-area-inset-bottom, 0px);'), 'styles.css must respect iOS standalone safe-area-inset-bottom in Blueprints fullscreen');
  assert(css.includes('input[type="date"]:not(.hidden)'), 'styles.css must not override Tailwind .hidden on date inputs');
});

// ---------------------------------------------------------------------------
// 6. Step 4 Backend & 10-Year Architectural Hardening Regression Suite
// ---------------------------------------------------------------------------
test('Timekeeping server PTO ledger blending, per-entry tier cutoff & logout scrub', () => {
  const tkSrc = readRoot('timekeeping-engine.js');
  assert(tkSrc.includes("sb.rpc('act_get_pto_ledger'"), 'timekeeping-engine.js must fetch act_get_pto_ledger RPC');
  assert(tkSrc.includes('ptoLedgerByEmp: {}'), 'timekeeping-engine.js must initialize and scrub ptoLedgerByEmp');
  assert(tkSrc.includes('tkState.ptoLedgerByEmp = {};'), 'timekeeping-engine.js must wipe ptoLedgerByEmp on act:logout');

  const pad2 = (n) => String(n).padStart(2, '0');
  const formatIsoDateLocal = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const DEFAULT_RULES = { ptoPolicy: { annualGrantHours: 40, tier1Rate: 0.02, tier1MaxYears: 5, tier2Rate: 0.04 } };
  const tkState = {
    rules: DEFAULT_RULES,
    ptoLedgerByEmp: {},
    timeEntries: [],
    activeClocks: {},
    outbox: []
  };

  const emp = { id: 'EMP-1', hire_date: '2020-01-01', pto_bal: 40, pto_override: null };
  const ptoCtx = loadFunctions(
    'timekeeping-engine.js',
    ['getCoreState', 'parseTimeToMinutes', 'isPtoPayId', 'calcEntryHours', 'getEmployeePtoPolicy', 'getYearsOfService', 'getNextAnniversary', 'getEmployeeTier2StartIso', 'applyPtoLedgerRows', 'calcEmployeePtoStatus'],
    { DEFAULT_RULES, tkState, state: { employees: [emp] }, formatIsoDateLocal, getActiveClockHours: () => 0 }
  );
  // Fallback mode: Year-5 tier bump must NOT retroactively double pre-2025 hours
  tkState.timeEntries = [
    { id: 'TE-OLD', employeeId: 'EMP-1', date: '2024-06-01', startTime: '07:00', endTime: '17:00', unpaidBreakMin: 0, payId: 'REG' }, // 10h @ 0.02 = 0.20
    { id: 'TE-NEW', employeeId: 'EMP-1', date: '2026-06-01', startTime: '07:00', endTime: '17:00', unpaidBreakMin: 0, payId: 'REG' }, // 10h @ 0.04 = 0.40
    { id: 'TE-CONF', employeeId: 'EMP-1', date: '2026-06-02', startTime: '07:00', endTime: '17:00', unpaidBreakMin: 0, payId: 'REG', conflictOfId: 'TE-NEW' } // skipped
  ];
  const fallbackRes = ptoCtx.calcEmployeePtoStatus(emp);
  assert.strictEqual(fallbackRes.ledgerSource, 'window');
  assert.strictEqual(fallbackRes.workedHours, 20);
  assert.strictEqual(fallbackRes.accruedHours, 0.6, 'Pre-year-5 hours must accrue at tier1Rate and post-year-5 at tier2Rate');

  // Server ledger mode: uses all-time server totals + blends brand-new offline outbox entry only
  ptoCtx.applyPtoLedgerRows([{
    employee_id: 'EMP-1',
    worked_hours: 2000,
    tier1_worked_hours: 1500,
    tier2_worked_hours: 500,
    accrued_hours: 50,
    used_hours: 16,
    entry_count: 250
  }], '2026-12-29T00:00:00Z');
  tkState.outbox = [
    // New offline shift (expectedVersion: null) -> blended (+10h @ 0.04 = +0.40 accrued)
    { type: 'UPSERT_TIME_ENTRY', expectedVersion: null, entry: { id: 'TE-OFFLINE', employeeId: 'EMP-1', date: '2026-12-29', startTime: '07:00', endTime: '17:00', unpaidBreakMin: 0, payId: 'REG' } },
    // Offline edit of existing synced entry (expectedVersion: 1) -> not double-counted
    { type: 'UPSERT_TIME_ENTRY', expectedVersion: 1, entry: { id: 'TE-EXISTING', employeeId: 'EMP-1', date: '2026-12-28', startTime: '07:00', endTime: '15:00', unpaidBreakMin: 0, payId: 'REG' } }
  ];
  const serverRes = ptoCtx.calcEmployeePtoStatus(emp);
  assert.strictEqual(serverRes.ledgerSource, 'server');
  assert.strictEqual(serverRes.workedHours, 2010);
  assert.strictEqual(serverRes.accruedHours, 50.4);
  assert.strictEqual(serverRes.usedHours, 16);
  assert.strictEqual(serverRes.availableHours, 74.4);
});

test('Error logger uses authenticated act_log_client_error RPC, session gating & act:login flush', () => {
  const errSrc = readRoot('error-logger.js');
  assert(errSrc.includes("sb.rpc('act_log_client_error'"), 'error-logger.js must log via act_log_client_error RPC');
  assert(errSrc.includes('!getSessionToken()'), 'error-logger.js must gate remote writes on an active session token');
  assert(errSrc.includes("addEventListener('act:login'"), 'error-logger.js must flush queued errors after act:login');
  assert(errSrc.includes('isMissingRpcError'), 'error-logger.js must limit legacy table fallback strictly to missing RPC (PGRST202)');
});

test('Non-SSN 4-6 digit Kiosk PIN verification, Admin PIN tools & Admin-only Kiosk Lock', () => {
  const coreSrc = readRoot('app-core.js');
  assert(coreSrc.includes("rpc('act_verify_kiosk_pin_v2'"), 'app-core.js must call act_verify_kiosk_pin_v2 first');
  assert(coreSrc.includes("rpc('act_admin_set_kiosk_pin'"), 'app-core.js must expose actAdminSetKioskPin');
  assert(coreSrc.includes("rpc('act_admin_unlock_kiosk_pin'"), 'app-core.js must expose actAdminUnlockKioskPin');
  assert(coreSrc.includes('Kiosk PIN Security (Admin Tool)'), 'Edit Employee modal must include Admin Kiosk PIN tools');
  assert(!coreSrc.includes('>SSN 4<'), 'Admin roster table must not hardcode SSN 4 label');
  assert(!coreSrc.includes('last 4 of SSN'), 'app-core.js must not prompt users for last 4 of SSN');

  const tkUiSrc = readRoot('timekeeping-ui.js');
  assert(tkUiSrc.includes("if (act === 'lock-kiosk' && r.isAdmin)"), 'Only Admins may lock Kiosk Mode');
  assert(!tkUiSrc.includes("if (act === 'lock-kiosk' && r.isLead)"), 'Supervisors/PMs must not be able to lock Kiosk Mode');
  assert(tkUiSrc.includes('/^\\d{4,6}$/'), 'Kiosk Admin exit modal must accept 4-6 digit PINs');
  assert(tkUiSrc.includes('ui.kioskPin.length < 6'), 'Kiosk keypad must allow up to 6-digit PINs');
  assert(!tkUiSrc.includes('last 4 of SSN'), 'timekeeping-ui.js must not reference last 4 of SSN in user prompts');
});

test('CI supply chain SHA pins, least-privilege Pages permissions, explicit _site allowlist & tailwind exclusion', () => {
  const yml = readRoot('.github/workflows/deploy.yml');
  const usesLines = [...yml.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
  assert(usesLines.length >= 5, `Expected at least 5 GitHub Actions uses lines, found ${usesLines.length}`);
  for (const ref of usesLines) {
    assert(/@[0-9a-f]{40}$/.test(ref), `GitHub Action must be pinned to a full 40-char commit SHA: ${ref}`);
  }
  assert(!yml.includes('cp *.js _site/'), 'deploy.yml must use an explicit file allowlist instead of cp *.js');
  assert(yml.includes('icon-192-maskable.png') && yml.includes('icon-512-maskable.png'), 'deploy.yml must copy maskable icons to _site/');
  const topPermsMatch = yml.match(/^permissions:\n([\s\S]*?)\nconcurrency:/m);
  assert(topPermsMatch, 'deploy.yml must define top-level permissions');
  assert(!topPermsMatch[1].includes('pages: write') && !topPermsMatch[1].includes('id-token: write'), 'Top-level workflow permissions must remain read-only (scope pages/id-token write to deploy job only)');

  const twCfg = readRoot('tailwind.config.js');
  assert(twCfg.includes("'!./_site/**'"), 'tailwind.config.js must exclude !./_site/**');
});

test('Tightened CSP, clickjacking guard, email-proxy enforcement, maskable icons & runbook alignment', () => {
  const html = readRoot('index.html');
  assert(html.includes('actFrameBustGuard'), 'index.html must include early clickjacking frame-busting guard');
  const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
  assert(cspMatch, 'index.html must define Content-Security-Policy meta tag');
  const csp = cspMatch[1];
  assert(!csp.includes('dropboxapi.com'), 'CSP connect-src must not allow browser calls to dropboxapi.com');
  assert(!csp.includes('script.google.com') && !csp.includes('script.googleusercontent.com'), 'CSP connect-src must not allow browser calls to Google Apps Script');
  assert(csp.includes('https://*.dropboxusercontent.com'), 'CSP connect-src must keep dropboxusercontent.com for temporary blueprint downloads');
  assert(html.includes('auto-pruned weekly after 90 days'), 'index.html System Health copy must match weekly 90-day pruning');

  const formsSrc = readRoot('pdf-forms.js');
  assert(!formsSrc.includes("localStorage.setItem('fieldops_email_webhook_url'"), 'pdf-forms.js must never cache email webhook URL in localStorage');
  assert(!formsSrc.includes('fetchMail(actEmailWebhookUrl'), 'pdf-forms.js must route all emails strictly through email-proxy');

  const manifest = JSON.parse(readRoot('manifest.json'));
  const maskableSizes = new Set(
    (manifest.icons || [])
      .filter((ic) => String(ic.purpose || '').includes('maskable'))
      .map((ic) => ic.sizes)
  );
  assert(maskableSizes.has('192x192') && maskableSizes.has('512x512'), 'manifest.json must declare 192x192 and 512x512 maskable icons');
  for (const ic of manifest.icons || []) {
    assert(fs.existsSync(path.join(ROOT, ic.src)), `Manifest icon missing on disk: ${ic.src}`);
  }

  const maint = readRoot('maintenance.md');
  assert(!maint.includes('[FILL IN'), 'maintenance.md must have no unfilled [FILL IN ...] placeholders');
  for (const fn of ['gemini-proxy', 'dropbox-proxy', 'calendar-proxy', 'email-proxy', 'send-receipt-alerts', 'receipts-cleanup']) {
    assert(maint.includes(fn), `maintenance.md must document Edge Function ${fn}`);
  }
});

// ---------------------------------------------------------------------------
// 4. Phase B P0 Hotfix Regression Suite (v2026.12.29-1)
// ---------------------------------------------------------------------------
test('P0-1: Realtime teardown guards prevent synchronous removeChannel -> CLOSED recursion in receipts and timekeeping', () => {
  const recSrc = readRoot('receipts-engine.js');
  const tkSrc = readRoot('timekeeping-engine.js');
  assert(recSrc.includes('function teardownReceiptsBroadcastChannel'), 'receipts-engine.js must define teardownReceiptsBroadcastChannel');
  assert(recSrc.includes("if (status === 'CLOSED')"), 'receipts-engine.js must isolate CLOSED status without calling removeChannel');
  assert(tkSrc.includes('function teardownRealtimeChannel'), 'timekeeping-engine.js must define teardownRealtimeChannel');
  assert(tkSrc.includes("if (status === 'CLOSED')"), 'timekeeping-engine.js must isolate CLOSED status without calling removeChannel');

  // Behavioral test: simulate Supabase removeChannel() synchronously firing CLOSED callback
  let recRemoveCount = 0;
  let recChannelRef = { name: 'act-receipts-broadcast' };
  const recCtx = loadFunctions('receipts-engine.js', ['teardownReceiptsBroadcastChannel'], {
    receiptsBroadcastChannel: recChannelRef,
    supabaseClient: {
      removeChannel(ch) {
        recRemoveCount += 1;
        assert.strictEqual(recCtx.receiptsBroadcastChannel, null, 'receiptsBroadcastChannel must be cleared before removeChannel');
        // Simulate re-entrant teardown attempt while CLOSED fires synchronously
        recCtx.teardownReceiptsBroadcastChannel(ch, { defer: false });
        return Promise.resolve('ok');
      }
    },
    setTimeout
  });
  recCtx.teardownReceiptsBroadcastChannel(recChannelRef, { defer: false });
  recCtx.teardownReceiptsBroadcastChannel(recChannelRef, { defer: false });
  assert.strictEqual(recRemoveCount, 1, 'teardownReceiptsBroadcastChannel must invoke removeChannel exactly once');

  let tkRemoveCount = 0;
  let tkChannelRef = { name: 'act-timekeeping-live' };
  const tkCtx = loadFunctions('timekeeping-engine.js', ['teardownRealtimeChannel'], {
    realtimeChannel: tkChannelRef,
    setTimeout
  });
  const fakeSb = {
    removeChannel(ch) {
      tkRemoveCount += 1;
      assert.strictEqual(tkCtx.realtimeChannel, null, 'realtimeChannel must be cleared before removeChannel');
      tkCtx.teardownRealtimeChannel(fakeSb, ch, { defer: false });
      return Promise.resolve('ok');
    }
  };
  tkCtx.teardownRealtimeChannel(fakeSb, tkChannelRef, { defer: false });
  tkCtx.teardownRealtimeChannel(fakeSb, tkChannelRef, { defer: false });
  assert.strictEqual(tkRemoveCount, 1, 'teardownRealtimeChannel must invoke removeChannel exactly once');
});

test('P0-7: Standalone offline receipts are never misclassified as statement rows on retry', () => {
  const recSrc = readRoot('receipts-engine.js');
  const uiSrc = readRoot('receipts-ui.js');
  assert(uiSrc.includes('payload.local_receipt_id = targetLine.id'), 'receipts-ui.js must tag standalone offline retries with local_receipt_id');
  assert(recSrc.includes('item.local_receipt_id = targetLine.id'), 'receipts-engine.js must tag failed standalone retries with local_receipt_id');
  assert(recSrc.includes('if (!res && item.local_receipt_id)'), 'flushOfflineReceiptsQueue must reconcile local_receipt_id standalone receipts');

  const ctx = loadFunctions('receipts-engine.js', ['applyReceiptOntoStatementLine'], {
    state: { cards: [] },
    getKnownCardSet: () => new Set(),
    normalizeEquipmentNumber: (v) => String(v || '').trim(),
    normalizeOcrDate: (v) => v || null,
    normalizeStatementMonth: (v) => v || null,
    isKnownRosterCard: () => false,
    isStoreNumberFromVendor: () => false,
    refreshItemStatus: () => {}
  });
  const standalone = { id: 'REC-1', is_statement_row: false, reconciled_with_statement: false };
  const resStandalone = ctx.applyReceiptOntoStatementLine(standalone, { receipt_image: 'receipts/x.jpg' });
  assert.strictEqual(resStandalone, null, 'applyReceiptOntoStatementLine must reject non-statement rows');
  assert.strictEqual(standalone.reconciled_with_statement, false, 'Standalone row must not be flipped to reconciled');

  const stmtRow = { id: 'STMT-1', is_statement_row: true, reconciled_with_statement: false };
  const resStmt = ctx.applyReceiptOntoStatementLine(stmtRow, { receipt_image: 'receipts/x.jpg', job_id: 'JOB-1' });
  assert.strictEqual(resStmt, stmtRow, 'applyReceiptOntoStatementLine must accept real bank statement rows');
  assert.strictEqual(stmtRow.reconciled_with_statement, true);
});

test('P0-8: Offline Field Forms queue is owner-tagged, epoch-guarded, and preserved on logout via IDB count()', () => {
  const formsSrc = readRoot('pdf-forms.js');
  assert(formsSrc.includes('ownerEmployeeId: job.ownerEmployeeId || ownerEmpId'), 'enqueueOfflineFormJob must stamp ownerEmployeeId');
  assert(formsSrc.includes('String(j.ownerEmployeeId) === curEmpId'), 'pdf-forms.js must scope queued forms to active ownerEmployeeId');
  assert(formsSrc.includes('tx.objectStore(FORM_QUEUE_STORE).count()') || formsSrc.includes('countTx.objectStore(FORM_QUEUE_STORE).count()'), 'pdf-forms.js act:logout must inspect IDB count() before clearing');
  assert(formsSrc.includes('if ((Number(window._actAuthEpoch) || 0) !== flushEpoch) return;'), 'flushOfflineFormQueue must abort on auth epoch change');
});

test('P0-9: Timekeeping punch & daily-log photo sync uses dedicated photo_blobs store, merges by id, and attaches via version-safe RPC', () => {
  const tkSrc = readRoot('timekeeping-engine.js');
  assert(tkSrc.includes("const PHOTO_BLOB_STORE = 'photo_blobs'"), 'timekeeping-engine.js must isolate inline photo blobs in photo_blobs IDB store');
  assert(tkSrc.includes("sb.rpc('act_attach_time_entry_photos'"), 'UPLOAD_PUNCH_PHOTOS must attach photos via version-safe act_attach_time_entry_photos RPC');
  assert(tkSrc.includes('mergePunchPhotosById'), 'UPLOAD_PUNCH_PHOTOS must merge uploaded photos with existing photos by id');
  assert(tkSrc.includes('loadedFromLsFallback'), 'LocalStore.save must guard against overwriting IDB outbox when booted from LS fallback');
});

test('P0-10: Shared-device logout/login race, session-persist ordering, and pre-logout push cleanup are serialized', () => {
  const coreSrc = readRoot('app-core.js');
  assert(coreSrc.includes('window._actLogoutCleanupPromise = clearPromise'), 'clearLocalUserDataOnLogout must expose _actLogoutCleanupPromise');
  assert(coreSrc.includes('await window._actLogoutCleanupPromise'), 'loadStateFromDB and completeAuthenticatedLogin must await _actLogoutCleanupPromise');
  assert(coreSrc.includes('window.sessionStorage.clear()'), 'clearLocalUserDataOnLogout must scrub sessionStorage');
  assert(!coreSrc.includes("'act_pending_error_logs_v1'"), 'clearLocalUserDataOnLogout must not preserve pending error logs across shared-device users');
  assert(coreSrc.includes('const pullEpoch = Number(window._actAuthEpoch) || 0;'), 'pullFromSupabase must guard state replacement with auth epoch');
  assert(coreSrc.includes('const preLogoutPush = window._actPreLogoutPushPromise;'), 'logoutUser must await pre-logout push unsubscribe before act_logout');

  const pushSrc = readRoot('push-notify.js');
  assert(pushSrc.includes('window._actPreLogoutPushPromise = Promise.all(pushDeleteTasks)'), 'push-notify.js must expose _actPreLogoutPushPromise before origLogout');

  const sessSrc = readRoot('session-persist.js');
  assert(sessSrc.includes('let sessionWriteSeq = 0;') && sessSrc.includes('let sessionIdbChain = Promise.resolve();'), 'session-persist.js must serialize IDB writes/deletes with sequence guard');

  const tkSrc = readRoot('timekeeping-engine.js');
  assert(tkSrc.includes('clearForLogout(clearBlobs = true)'), 'timekeeping-engine.js LocalStore must expose serialized clearForLogout(clearBlobs)');
  assert(tkSrc.includes('try { await this._saveChain; } catch {}'), 'timekeeping-engine.js LocalStore.load() must await _saveChain');
  assert(tkSrc.includes('LocalStore.clearForLogout(true).catch(() => {});'), 'timekeeping-engine.js act:logout must use LocalStore.clearForLogout(true)');
});

test('P0-11: Anniversary PTO grant preserves 40h base balance for null pto_bal, respects explicit 0, and parses ISO hire_date timestamps', () => {
  const pad2 = (n) => String(n).padStart(2, '0');
  const formatIsoDateLocal = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const DEFAULT_RULES = { ptoPolicy: { annualGrantHours: 40, tier1Rate: 0.02, tier1MaxYears: 5, tier2Rate: 0.04 } };
  const queued = [];
  const employees = [
    { id: 'EMP-NULL', hire_date: '2025-01-15T00:00:00Z', pto_bal: null, last_anniversary_grant_year: null },
    { id: 'EMP-ZERO', hire_date: '2025-01-15', pto_bal: 0, last_anniversary_grant_year: null },
    { id: 'EMP-EXISTING', hire_date: '2024-01-15T08:00:00.000Z', pto_bal: 65, last_anniversary_grant_year: 2025 }
  ];
  const ctx = loadFunctions(
    'timekeeping-engine.js',
    ['getYearsOfService', 'getNextAnniversary', 'getEmployeePtoPolicy', 'applyAnniversaryPtoGrants'],
    {
      DEFAULT_RULES,
      tkState: { rules: DEFAULT_RULES },
      formatIsoDateLocal,
      window: { getActSessionToken: () => 'tok-admin' },
      getEffectiveRole: () => 'admin',
      getEmployees: () => employees,
      queueOutboxOp: (op) => queued.push(op),
      persistLocal: () => Promise.resolve(),
      flushOutbox: () => {}
    }
  );

  // ISO timestamp hire_date parsing
  assert(ctx.getYearsOfService('2020-06-15T00:00:00Z', new Date(2026, 6, 1)) >= 6, 'getYearsOfService must parse ISO timestamps');
  assert.strictEqual(ctx.getNextAnniversary('2020-06-15T00:00:00Z', new Date(2026, 5, 1)), '2026-06-15', 'getNextAnniversary must parse ISO timestamps');

  // Synchronous body runs up to first await (persistLocal), updating employee balances & queueing ops
  ctx.applyAnniversaryPtoGrants(new Date(2026, 2, 1));
  assert.strictEqual(employees[0].pto_bal, 80, 'Employee with null pto_bal must retain 40h default base + 40h anniversary grant = 80h');
  assert.strictEqual(employees[0].last_anniversary_grant_year, 2026);
  assert.strictEqual(employees[1].pto_bal, 40, 'Employee with explicit 0 pto_bal must receive 0 + 40h = 40h');
  assert.strictEqual(employees[2].pto_bal, 105, 'Employee with existing 65h pto_bal must receive 65 + 40h = 105h');
  assert.strictEqual(queued.length, 3, 'All 3 eligible employees should queue UPDATE_EMPLOYEE ops');
});

// ---------------------------------------------------------------------------
// 5. Phase C Hardening, Longevity & Mobile Resilience Suite (v2026.12.30-1)
// ---------------------------------------------------------------------------
test('Phase C-1: SW timeouts, maskable caching, push rotation DB, error-logger & IDB tx timeouts', () => {
  const swSrc = readRoot('sw.js');
  assert(swSrc.includes('function fetchWithTimeout('), 'sw.js must guard network fetches with fetchWithTimeout');
  assert(swSrc.includes("const VENDOR_CACHE = 'act-vendor-v2'"), 'sw.js must use bumped act-vendor-v2 for legacy pdf.js');
  assert(swSrc.includes('ACT_PushRotate_DB'), 'sw.js must persist rotated push subscriptions to ACT_PushRotate_DB');
  assert(swSrc.includes('icon-192-maskable.png') && swSrc.includes('icon-512-maskable.png'), 'sw.js must treat maskable icons as static assets');

  const pushSrc = readRoot('push-notify.js');
  assert(pushSrc.includes("updateViaCache: 'none'"), 'push-notify.js must register SW with updateViaCache: none');
  assert(pushSrc.includes('readPendingPushRotation') && pushSrc.includes('clearPendingPushRotation'), 'push-notify.js must read and clear rotated push endpoints only after RPC success');
  assert(!pushSrc.includes("count: 'exact'"), 'push-notify.js must avoid expensive count: exact scans');

  const errSrc = readRoot('error-logger.js');
  assert(errSrc.includes('4096'), 'error-logger.js must cap safeContext payload size');
  assert(errSrc.includes('noSession: true'), 'error-logger.js must map auth/session RPC errors as transient 401');
  assert(errSrc.includes('recentSigs.clear()'), 'error-logger.js must clear dedup signatures on act:logout');

  const spSrc = readRoot('session-persist.js');
  assert(spSrc.includes('SESSION_IDB_TX_TIMEOUT_MS'), 'session-persist.js must guard IDB transactions with a timeout');

  const coreSrc = readRoot('app-core.js');
  assert(coreSrc.includes('CORE_IDB_TX_TIMEOUT_MS'), 'app-core.js must guard IDB transactions with a timeout');
  assert(!coreSrc.includes("count: 'exact'"), 'app-core.js must avoid redundant count: exact queries');
});

test('Phase C-2: Vendored legacy PDF.js (v3.11.174) boots cleanly in ES2020/iOS 14.8 VM without .at() or structuredClone', () => {
  const makeLegacyVmCtx = () => {
    const ctx = vm.createContext({
      console,
      setTimeout,
      clearTimeout,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      Int8Array,
      Uint16Array,
      Int16Array,
      Uint32Array,
      Int32Array,
      Float32Array,
      Float64Array,
      ArrayBuffer,
      DataView,
      Map,
      Set,
      WeakMap,
      WeakSet,
      Promise,
      Symbol,
      navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_8 like Mac OS X)' },
      document: { createElement: () => ({ getContext: () => null }), currentScript: null },
      location: { href: 'https://advanced-concrete.github.io/ACT/' },
      DOMException: global.DOMException || Error,
      AbortController: global.AbortController,
      ReadableStream: global.ReadableStream,
      TransformStream: global.TransformStream,
      WritableStream: global.WritableStream
    });
    ctx.self = ctx;
    ctx.window = ctx;
    ctx.globalThis = ctx;
    // Delete ES2022 globals inside the isolated VM to simulate iOS 14.8 / Android Chrome <92
    vm.runInContext(`
      delete Array.prototype.at;
      delete String.prototype.at;
      delete Uint8Array.prototype.at;
      delete globalThis.structuredClone;
    `, ctx);
    return ctx;
  };

  const mainCtx = makeLegacyVmCtx();
  vm.runInContext(readRoot('vendor/pdf.min.js'), mainCtx, { filename: 'vendor/pdf.min.js' });
  assert(mainCtx.pdfjsLib && mainCtx.pdfjsLib.version === '3.11.174', 'Legacy vendor/pdf.min.js must expose pdfjsLib v3.11.174');
  assert.strictEqual(vm.runInContext('typeof Array.prototype.at', mainCtx), 'function', 'ES2022 shim must polyfill Array.prototype.at');
  assert.strictEqual(vm.runInContext('typeof structuredClone', mainCtx), 'function', 'ES2022 shim must polyfill structuredClone');
  assert.strictEqual(vm.runInContext('[10, 20, 30].at(-1)', mainCtx), 30, 'Polyfilled .at(-1) must work properly');
  assert.strictEqual(vm.runInContext('structuredClone({ a: [1, 2] }).a[1]', mainCtx), 2, 'Polyfilled structuredClone must clone nested objects');

  const workerCtx = makeLegacyVmCtx();
  workerCtx.postMessage = () => {};
  workerCtx.onmessage = null;
  vm.runInContext(readRoot('vendor/pdf.worker.min.js'), workerCtx, { filename: 'vendor/pdf.worker.min.js' });
  assert(workerCtx.pdfjsWorker, 'Legacy vendor/pdf.worker.min.js must initialize cleanly in iOS 14.8 VM');
});

test('Phase C-3: Private storage pre-signing, offline docs cache, closeout pagination & OOM guards', () => {
  const coreSrc = readRoot('app-core.js');
  assert(coreSrc.includes('window.actBuildPrivateImgAttr'), 'app-core.js must provide actBuildPrivateImgAttr to avoid /object/public/ 400 storms');
  assert(coreSrc.includes('window.actHydratePrivateImages'), 'app-core.js must hydrate data-act-private-src images after batch signing');

  const recUiSrc = readRoot('receipts-ui.js');
  assert(recUiSrc.includes('buildSafeReceiptImgAttr'), 'receipts-ui.js must render private receipt images via buildSafeReceiptImgAttr');
  assert(recUiSrc.includes('ocr_post_date') && recUiSrc.includes('sage_cost_code'), 'receipts-ui.js search haystack must include real DB field names');

  const docsSrc = readRoot('documents.js');
  assert(!docsSrc.includes("window.open('about:blank'"), 'documents.js must not open blank about:blank tabs for downloads');
  assert(docsSrc.includes('docState.docs.length === 0'), 'documents.js must hydrate offline cache when docs list is empty');

  const shellSrc = readRoot('ui-shell.js');
  assert(shellSrc.includes('closedMonths'), 'ui-shell.js missing-receipt filter must exclude closed months');
  assert(shellSrc.includes('tieBreakerColumn: null'), 'ui-shell.js must paginate employee_monthly_missing_receipts without an id tiebreaker');

  const bpSrc = readRoot('blueprints.js');
  assert(bpSrc.includes('MAX_CACHE_BYTES'), 'blueprints.js must cap ProDrawOfflineDB LRU cache size');
  assert(bpSrc.includes('bpState.initialized = false;'), 'blueprints.js must reset bpState.initialized on logout');
  assert(bpSrc.includes('bpState.pinchLastMidX'), 'blueprints.js must track 2-finger pinch midpoint pan');

  const css = readRoot('styles.css');
  assert(css.includes('touch-action: manipulation'), 'styles.css must disable double-tap zoom delay');
});

test('Phase C-4: Receipts stop-word matcher, CSV sign heuristic & ACT_Sage_Reconciled_ filename', () => {
  const recSrc = readRoot('receipts-engine.js');
  const stopWordsMatch = recSrc.match(/const\s+VENDOR_MATCH_STOP_WORDS\s*=\s*new\s+Set\(\[[\s\S]*?\]\);/);
  assert(stopWordsMatch, 'receipts-engine.js must define VENDOR_MATCH_STOP_WORDS');
  const stopWordsCtx = vm.createContext({});
  vm.runInContext(`${stopWordsMatch[0]}\nthis.VENDOR_MATCH_STOP_WORDS = VENDOR_MATCH_STOP_WORDS;`, stopWordsCtx);
  const { vendorSimilarityScore } = loadFunctions('receipts-engine.js', ['vendorSimilarityScore'], {
    VENDOR_MATCH_STOP_WORDS: stopWordsCtx.VENDOR_MATCH_STOP_WORDS
  });
  const falseScore = vendorSimilarityScore('THE STORE INC LLC', 'THE HOME DEPOT LLC');
  assert.strictEqual(falseScore, 0, `Generic stop words must score 0 (got ${falseScore})`);
  const trueScore = vendorSimilarityScore('HOME DEPOT #1234', 'THE HOME DEPOT 1234');
  assert.strictEqual(trueScore, 25, `Real Home Depot vendor match should score 25 (got ${trueScore})`);

  assert(recSrc.includes('bestScore < 60'), 'receipts-engine.js must enforce >= 60 auto-match score floor');

  const expSrc = readRoot('receipts-export.js');
  assert(expSrc.includes('ACT_Sage_Reconciled_'), 'receipts-export.js must export ACT_Sage_Reconciled_*.csv filename');
  assert(!expSrc.includes('FieldOps_Sage_Reconciled_'), 'receipts-export.js must not use legacy FieldOps_Sage_Reconciled_ filename');
  assert(expSrc.includes('streamFiles: true'), 'receipts-export.js Audit ZIP must stream files to avoid low-RAM OOM');
});

test('Phase C-5: Cross-midnight epoch overlap detection, Locked override guard, Kiosk & Sage export checks', () => {
  const pad2 = (n) => String(n).padStart(2, '0');
  const formatIsoDateLocal = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const tkState = {
    timeEntries: [
      { id: 'TE-NIGHT', employeeId: 'EMP-1', date: '2026-12-28', startTime: '22:00', endTime: '06:00', payId: 'REG', status: 'Signed' },
      { id: 'TE-MORN', employeeId: 'EMP-1', date: '2026-12-29', startTime: '05:00', endTime: '13:00', payId: 'REG', status: 'Signed' }
    ],
    activeClocksByEntry: {}
  };
  const ctx = loadFunctions(
    'timekeeping-engine.js',
    ['parseTimeToMinutes', 'getEntryEpochRange', 'shiftIsoDateDays', 'detectTimeConflictsAndOverlaps'],
    {
      tkState,
      formatIsoDateLocal,
      getEntriesForWeek: () => tkState.timeEntries,
      getWeekBounds: () => ({ startDate: '2026-12-28', endDate: '2027-01-03' }),
      isLongOrForgottenClock: () => false
    }
  );
  const diag = ctx.detectTimeConflictsAndOverlaps(null);
  assert.strictEqual(diag.overlappingPairs.length, 1, 'Overnight 22:00-06:00 shift overlapping next-day 05:00-13:00 shift must be detected');
  assert.strictEqual(diag.overlappingPairs[0].overlapMin, 60);
  assert(diag.overlappingPairs[0].entryAStartMs < diag.overlappingPairs[0].entryBStartMs, 'Epoch bounds must order overnight shift A before morning shift B');
  assert(diag.overlappingPairs[0].entryAEndMs > diag.overlappingPairs[0].entryBStartMs, 'Epoch bounds must confirm shift A extends past shift B start');

  const tkSrc = readRoot('timekeeping-engine.js');
  assert(tkSrc.includes('Cannot override an overlap involving a locked entry.'), 'resolveOverlapOverride must block non-admins on Locked entries');
  assert(tkSrc.includes('Sage 300 CRE Export Warning'), 'exportSageTimeTxt must warn before exporting Draft or missing Sage ID entries');

  const tkUiSrc = readRoot('timekeeping-ui.js');
  assert(tkUiSrc.includes('Kiosk Mode requires a Supervisor, PM, or Admin login.'), 'Kiosk actions must never allow Crew-level logins');
  assert(tkUiSrc.includes('res.retry_after_sec'), 'Kiosk lockout toast must display retry_after_sec countdown');
  assert(tkUiSrc.includes('ui.resumePunchCameraFn'), 'Punch camera must cleanly resume after backgrounding');
});

test('Phase C-6: Calc division-by-zero & triangle pitch, L-shape polygon centroid, PM scoping, Forms, Calendar & Gemini tiers', () => {
  const { parseNumericValue } = loadFunctions('calc.js', ['parseNumericValue']);
  assert.strictEqual(parseNumericValue('1/0'), 0, 'parseNumericValue("1/0") must return 0, not Infinity/NaN');
  assert.strictEqual(parseNumericValue('3 1/0'), 0, 'Malformed zero-denominator mixed fraction must safely return 0, not Infinity/NaN');

  // L-shaped concave slab: (0,0)-(1,0)-(1,0.3)-(0.3,0.3)-(0.3,1)-(0,1)
  // Area = 0.3*1 + 0.7*0.3 = 0.51 -> on a 10x10 ft sheet = 51 sq ft.
  // Empty cutout is (0.3..1.0, 0.3..1.0); centroid MUST lie inside the L-shape (x <= 0.3 or y <= 0.3)!
  const bmCtx = loadFunctions('blueprint-measure.js', ['distFeet', 'segmentsStrictlyIntersect', 'hasSelfIntersectingEdges', 'computeAreaMetrics']);
  const lPoly = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 0.3 },
    { x: 0.3, y: 0.3 },
    { x: 0.3, y: 1 },
    { x: 0, y: 1 }
  ];
  const lMetrics = bmCtx.computeAreaMetrics(lPoly, { width_ft: 10, height_ft: 10 });
  assert(Math.abs(lMetrics.areaSqFt - 51) < 1e-6, `Expected 51 sq ft L-slab area, got ${lMetrics.areaSqFt}`);
  assert(lMetrics.centroid && (lMetrics.centroid.x < 0.3 || lMetrics.centroid.y < 0.3), `L-shape centroid must lie inside slab, got (${lMetrics.centroid?.x}, ${lMetrics.centroid?.y})`);

  // Gemini model tier normalization
  let storedPref = 'gemini-4-neon';
  const bpPrefCtx = loadFunctions('blueprints.js', ['getBlueprintModelPreference'], {
    SafeStorage: { get: () => storedPref }
  });
  assert.strictEqual(bpPrefCtx.getBlueprintModelPreference(), 'accurate');
  storedPref = 'gemini-4-hydrogen';
  assert.strictEqual(bpPrefCtx.getBlueprintModelPreference(), 'fast');
  storedPref = 'auto';
  assert.strictEqual(bpPrefCtx.getBlueprintModelPreference(), 'auto');

  const pmSrc = readRoot('pm-hub-roles.js');
  assert(pmSrc.includes("selectedPm = '__NONE__'"), 'pm-hub-roles.js must fail closed if PM employee record is unresolved');
  assert(pmSrc.includes("if (selectedJob !== 'ALL' && selectedPm === 'ALL')"), 'pm-hub-roles.js must prevent PMs from bypassing job ownership via selectedJob');
  assert(pmSrc.includes('Load Older Cloud Forms'), 'pm-hub-roles.js Docs tab must allow loading older cloud form submissions');

  const formsSrc = readRoot('pdf-forms.js');
  assert(formsSrc.includes('pendingDataUrl'), 'pdf-forms.js signature pad must preserve restoring dataUrl until img.onload finishes');
  assert(!formsSrc.includes("window.open('about:blank'"), 'pdf-forms.js openPrivateFormPdf must not open empty about:blank tabs');

  const calSrc = readRoot('calendar.js');
  assert(calSrc.includes('loadedRangeStartMs') && calSrc.includes('loadedRangeEndMs'), 'calendar.js must cache full 3-month fetched window');
  assert(calSrc.includes('orientationchange'), 'calendar.js must re-render on orientationchange');

  const html = readRoot('index.html');
  assert(html.includes('id="loginKeepSignedIn" checked'), 'index.html must check Keep me signed in by default so field phones survive offline cold-boots (P1-3)');
  assert(html.includes('<option value="fast">') && html.includes('<option value="accurate">'), 'index.html Blueprint Gemini model dropdown must use durable tier aliases');
});

test('Tier 1 Hardening: error-logger appVersion tagging, System Health pill, browser smoke CI & Storage backup CLI', () => {
  const errSrc = readRoot('error-logger.js');
  assert(errSrc.includes('detectRunningAppVersion'), 'error-logger.js must detect running ?v= appVersion');
  assert(errSrc.includes('window.ACT_APP_VERSION = RUNNING_APP_VERSION'), 'error-logger.js must expose window.ACT_APP_VERSION');
  assert(errSrc.includes('appVersion: RUNNING_APP_VERSION'), 'error-logger.js safeContext must stamp appVersion');

  const coreSrc = readRoot('app-core.js');
  assert(coreSrc.includes('l.context.appVersion'), 'app-core.js System Health panel must display appVersion badge');

  assert(fs.existsSync(path.join(ROOT, 'tests/smoke-browser.mjs')), 'tests/smoke-browser.mjs must exist');
  assert(fs.existsSync(path.join(ROOT, 'scripts/backup-storage.mjs')), 'scripts/backup-storage.mjs must exist');
  execFileSync(process.execPath, ['--check', path.join(ROOT, 'tests/smoke-browser.mjs')], { stdio: 'pipe' });
  execFileSync(process.execPath, ['--check', path.join(ROOT, 'scripts/backup-storage.mjs')], { stdio: 'pipe' });

  const yml = readRoot('.github/workflows/deploy.yml');
  assert(yml.includes('node tests/smoke-browser.mjs _site'), 'deploy.yml must run headless browser smoke tests against staged _site');
  assert(!yml.includes('cp -r scripts _site'), 'deploy.yml must never copy scripts/ into public _site/');

  const maint = readRoot('maintenance.md');
  assert(maint.includes('act_sage_sync_health_hourly'), 'maintenance.md must document hourly Sage sync outage alert cron');
  assert(maint.includes('scripts/backup-storage.mjs'), 'maintenance.md must document off-Supabase Storage backup script');
});

test('Receipts Admin Review Triggers: cardAutoFilled allowed, unassigned card & manual/incomplete OCR flagged', () => {
  const { normalizeOcrDate } = loadFunctions('app-core.js', ['isValidCalendarYmd', 'normalizeOcrDate']);
  const cardsList = [
    { id: 'CARD-1', last_four: '1234', assigned_employee_id: 'EMP-1' },
    { id: 'CARD-UNASSIGNED', last_four: '8888', assigned_employee_id: null }
  ];
  const ctx = loadFunctions(
    'receipts-engine.js',
    ['getKnownCardSet', 'isKnownRosterCard', 'isStoreNumberFromVendor', 'isCardAssignedToAnyEmployee', 'computeReceiptReviewReasons'],
    { normalizeOcrDate, state: { cards: cardsList }, window: {} }
  );

  // 1. Clean OCR with cardAutoFilled=true (no card on receipt, auto-filled with employee card) -> NO review needed
  const cleanAutoCard = ctx.computeReceiptReviewReasons({
    ocrRaw: { vendor: 'HOME DEPOT', amount: 42.5, post_date: '2026-12-20', last_four: null, cardAutoFilled: true, errorReason: null },
    finalFields: { vendor: 'HOME DEPOT', amount: 42.5, post_date: '2026-12-20', last_four: '1234' },
    manuallyEditedFields: [],
    errorReason: null,
    cardAutoFilled: true,
    cardsList
  });
  assert.strictEqual(cleanAutoCard.length, 0, `cardAutoFilled must not trigger review, got: ${JSON.stringify(cleanAutoCard)}`);

  // 2. OCR pulls a 4-digit card number NOT assigned to any employee -> MUST trigger review
  const unassignedCard = ctx.computeReceiptReviewReasons({
    ocrRaw: { vendor: 'LOWES', amount: 18.0, post_date: '2026-12-20', last_four: '9999', cardAutoFilled: false, errorReason: null },
    finalFields: { vendor: 'LOWES', amount: 18.0, post_date: '2026-12-20', last_four: '9999' },
    manuallyEditedFields: [],
    errorReason: null,
    cardAutoFilled: false,
    cardsList
  });
  assert(unassignedCard.includes('unassigned_card'), `Unassigned OCR card must trigger review, got: ${JSON.stringify(unassignedCard)}`);

  // 3. Card exists in cards table with assigned_employee_id = null -> still unassigned -> MUST trigger review
  const unassignedRosterCard = ctx.computeReceiptReviewReasons({
    ocrRaw: { vendor: 'LOWES', amount: 18.0, post_date: '2026-12-20', last_four: '8888', cardAutoFilled: false, errorReason: null },
    finalFields: { vendor: 'LOWES', amount: 18.0, post_date: '2026-12-20', last_four: '8888' },
    manuallyEditedFields: [],
    errorReason: null,
    cardAutoFilled: false,
    cardsList
  });
  assert(unassignedRosterCard.includes('unassigned_card'), `Card with null assigned_employee_id must trigger review`);

  // 4. Store number (#4421) from vendor name auto-filled with employee card -> NOT unassigned card
  const storeNumAuto = ctx.computeReceiptReviewReasons({
    ocrRaw: { vendor: 'HOME DEPOT #4421', amount: 25.0, post_date: '2026-12-20', last_four: '4421', cardAutoFilled: true, errorReason: null },
    finalFields: { vendor: 'HOME DEPOT #4421', amount: 25.0, post_date: '2026-12-20', last_four: '1234' },
    manuallyEditedFields: [],
    errorReason: null,
    cardAutoFilled: true,
    cardsList
  });
  assert.strictEqual(storeNumAuto.length, 0, `Vendor store # auto-filled to employee card must not trigger review, got: ${JSON.stringify(storeNumAuto)}`);

  // 5. Incomplete OCR + manual amount edit -> triggers both missing OCR and edited field
  const manualEdit = ctx.computeReceiptReviewReasons({
    ocrRaw: { vendor: null, amount: 10.0, post_date: '2026-12-20', last_four: '1234', cardAutoFilled: false, errorReason: null },
    finalFields: { vendor: 'MENARDS', amount: 12.5, post_date: '2026-12-20', last_four: '1234' },
    manuallyEditedFields: ['vendor', 'amount'],
    errorReason: null,
    cardAutoFilled: false,
    cardsList
  });
  assert(manualEdit.includes('ocr_missing_vendor') && manualEdit.includes('vendor') && manualEdit.includes('amount'),
    `Incomplete OCR + manual edit must record exact triggers, got: ${JSON.stringify(manualEdit)}`);
});

test('Receipts Missing-Line Coding, Offline Patch Dedupe, Review Carry-Forward & Rejected Auto-Rematch Exclusion', () => {
  const { normalizeOcrDate } = loadFunctions('app-core.js', ['isValidCalendarYmd', 'normalizeOcrDate']);
  const mockState = {
    cards: [{ id: 'CARD-1', last_four: '1234', assigned_employee_id: 'EMP-1' }],
    statementLines: [
      {
        id: 'STMT-1',
        is_statement_row: true,
        reconciled_with_statement: false,
        receipt_image: null,
        vendor: 'HOME DEPOT',
        amount: 55.25,
        post_date: '2026-12-20',
        last_four: '1234',
        card_id: 'CARD-1',
        job_id: 'JOB-100',
        cost_code_id: 'CC-200',
        equipment_number: 'EQ-7',
        rejection_reason: 'Blurry photo',
        rejected_by: 'Admin',
        rejected_at: '2026-12-21T12:00:00Z',
        admin_review_status: 'none'
      },
      {
        id: 'RCPT-REJ-1',
        is_statement_row: false,
        reconciled_with_statement: false,
        receipt_image: 'https://example.supabase.co/storage/v1/object/public/receipts/old.jpg',
        vendor: 'HOME DEPOT',
        amount: 55.25,
        post_date: '2026-12-20',
        last_four: '1234',
        admin_review_status: 'rejected'
      }
    ],
    offlineQueue: []
  };

  const ctx = loadFunctions(
    'receipts-engine.js',
    [
      'normalizeStatementMonth', 'normalizeEquipmentNumber',
      'getKnownCardSet', 'isKnownRosterCard', 'isStoreNumberFromVendor',
      'hydrateLinkedStatementFields', 'getResolvedDisplayFields', 'hasAllReceiptInfo',
      'isItemFullyReconciled', 'refreshItemStatus', 'queueOfflineStatementCoding',
      'vendorSimilarityScore', 'parseUtcIsoDateMs', 'dateProximityScore',
      'normalizeStatementVendorKey', 'findBestStatementMatchDetailed',
      'applyReceiptOntoStatementLine', 'reconcileAllExistingItems'
    ],
    {
      normalizeOcrDate,
      state: mockState,
      VENDOR_MATCH_STOP_WORDS: new Set(['THE', 'AND', 'INC', 'LLC']),
      window: {
        isCustomEntryId: () => false,
        getCustomEntryText: () => ''
      }
    }
  );

  // Offline coding patch deduplicates by target_statement_id
  ctx.queueOfflineStatementCoding({ id: 'STMT-1', job_id: 'JOB-100', cost_code_id: 'CC-200', equipment_number: 'EQ-7' });
  ctx.queueOfflineStatementCoding({ id: 'STMT-1', job_id: 'JOB-101', cost_code_id: 'CC-201', equipment_number: null });
  assert.strictEqual(mockState.offlineQueue.length, 1, 'queueOfflineStatementCoding must deduplicate patches per statement line');
  assert.strictEqual(mockState.offlineQueue[0].kind, 'coding_patch');
  assert.strictEqual(mockState.offlineQueue[0].job_id, 'JOB-101');

  // Rejected standalone receipt must NEVER auto-match onto open statement line
  const reconRes = ctx.reconcileAllExistingItems();
  assert.strictEqual(reconRes.matchedCount, 0, 'reconcileAllExistingItems must skip rejected standalone receipts');
  assert.strictEqual(mockState.statementLines[0].receipt_image, null);

  // Matching a new flagged receipt preserves pre-coded Job/Cost Code/Equip, carries review status, and clears old rejection banner
  const matched = ctx.applyReceiptOntoStatementLine(mockState.statementLines[0], {
    receipt_image: 'https://example.supabase.co/storage/v1/object/public/receipts/new.jpg',
    vendor: 'HOME DEPOT',
    amount: 55.25,
    post_date: '2026-12-20',
    last_four: '1234',
    job_id: null,
    cost_code_id: null,
    equipment_number: null,
    admin_review_status: 'pending',
    manual_entry_fields: ['amount'],
    ocr_raw_snapshot: { vendor: 'HOME DEPOT', amount: null, post_date: '2026-12-20', last_four: '1234' },
    uploaded_by_employee_id: 'EMP-1'
  });
  assert.strictEqual(matched.job_id, 'JOB-100', 'Pre-coded job_id on missing statement line must be preserved when photo attaches');
  assert.strictEqual(matched.cost_code_id, 'CC-200', 'Pre-coded cost_code_id must be preserved when photo attaches');
  assert.strictEqual(matched.equipment_number, 'EQ-7', 'Pre-coded equipment_number must be preserved');
  assert.strictEqual(matched.admin_review_status, 'pending', 'Pending review flag must carry forward onto matched statement row');
  assert.strictEqual(matched.rejection_reason, null, 'Prior rejection_reason must clear once replacement receipt attaches');
});

test('Receipts Scoped Export Blocking, Mandatory Coding Dismiss Lock, 24m Rejection Archival & Admin Review UI', () => {
  const expCtx = loadFunctions('receipts-export.js', ['getUnreviewedExportEntries'], { window: {} });
  const batchClean = [
    { line: { id: 'L1', admin_review_status: 'none' } },
    { line: { id: 'L2', admin_review_status: 'approved' } }
  ];
  const batchFlagged = [
    { line: { id: 'L3', admin_review_status: 'none' } },
    { line: { id: 'L4', admin_review_status: 'pending' } },
    { line: { id: 'L5', admin_review_status: 'rejected' } }
  ];
  assert.strictEqual(expCtx.getUnreviewedExportEntries(batchClean).length, 0, 'Clean/approved export batch must not be blocked');
  assert.strictEqual(expCtx.getUnreviewedExportEntries(batchFlagged).length, 2, 'Batch containing pending/rejected lines must return exact offending lines');

  const expSrc = readRoot('receipts-export.js');
  assert(extractFunctionSource(expSrc, 'exportReconciledCsv').includes('getUnreviewedExportEntries'), 'exportReconciledCsv must enforce batch review gate');
  assert(extractFunctionSource(expSrc, 'exportSearchableAuditPdf').includes('getUnreviewedExportEntries'), 'exportSearchableAuditPdf must enforce batch review gate');
  assert(extractFunctionSource(expSrc, 'exportMonthlyAuditZip').includes('getUnreviewedExportEntries'), 'exportMonthlyAuditZip must enforce batch review gate');
  assert(extractFunctionSource(expSrc, 'runMonthlyAuditZipExport').includes('getUnreviewedExportEntries'), 'runMonthlyAuditZipExport must enforce batch review gate');

  const shellSrc = readRoot('ui-shell.js');
  assert(shellSrc.includes('ackBtn.disabled = !allCoded'), 'Missing Receipts modal Acknowledge & Dismiss button must stay disabled until all listed charges are coded');
  assert(shellSrc.includes('hasNewerRejectionThanLastShown'), 'Missing Receipts modal must re-open immediately when a newer Admin rejection arrives');
  assert(shellSrc.includes('queueOfflineStatementCoding'), 'Missing Receipts modal must save coding offline when disconnected');

  const engSrc = readRoot('receipts-engine.js');
  assert(engSrc.includes('rejected/${monthFolder}/'), 'archiveRejectedReceiptImage must move rejected images into receipts/rejected/<YYYY-MM>/ for 24m TTL cleanup');

  const uiSrc = readRoot('receipts-ui.js');
  assert(uiSrc.includes("rpc('act_review_statement_line'"), 'receipts-ui.js must invoke act_review_statement_line RPC for Admin Approve/Reject');
  assert(uiSrc.includes("const bankFieldsLocked = isReadOnly || (currentRole !== 'admin' && Boolean(item.is_statement_row))"), 'Non-admins coding missing statement rows must have bank fields locked read-only');
  assert(uiSrc.includes('btnAdminNeedsReviewFilter'), 'Admin Reconciler must wire the Needs Review alert banner');

  const html = readRoot('index.html');
  assert(html.includes('id="btnAdminNeedsReviewFilter"'), 'index.html Admin Reconciler must define #btnAdminNeedsReviewFilter');
});

test('Browser Password Manager isolation: only #loginScreen uses type="password" or credential autocomplete tokens', () => {
  const html = readRoot('index.html');
  // Exactly 1 type="password" in index.html, and it must live inside #loginScreen (#loginPasswordInput)
  const htmlPwdMatches = [...html.matchAll(/type=["']password["']/gi)];
  assert.strictEqual(htmlPwdMatches.length, 1, `index.html must contain exactly 1 type="password" (only #loginPasswordInput), found ${htmlPwdMatches.length}`);
  assert(!html.includes('type="email"'), 'index.html must use type="text" inputmode="email" instead of type="email" to prevent Save Password prompts on PDF forms');
  assert(html.includes('id="sbKeyInput"') && !/id="sbKeyInput"[^>]*type="password"|type="password"[^>]*id="sbKeyInput"/.test(html), 'sbKeyInput must not use type="password"');
  assert(html.includes('id="loginUsernameInput"') && html.includes('autocomplete="username"'), '#loginScreen must keep username autocomplete');
  assert(html.includes('id="loginPasswordInput"') && html.includes('autocomplete="current-password"'), '#loginScreen must keep current-password autocomplete');

  for (const file of ['app-core.js', 'pm-hub-roles.js', 'timekeeping-ui.js', 'pdf-forms.js', 'receipts-ui.js']) {
    const src = readRoot(file);
    assert(!/type=["']password["']/i.test(src), `${file} must not emit type="password" inputs outside #loginScreen`);
    assert(!/type=["']email["']/i.test(src), `${file} must not emit type="email" inputs outside #loginScreen`);
    assert(!/autocomplete=["'](?:new-password|current-password|username)["']/i.test(src), `${file} must not emit credential autocomplete tokens`);
  }

  const shellSrc = readRoot('ui-shell.js');
  assert(!shellSrc.includes("'autocomplete', 'new-password'"), 'ui-shell.js hardenManualInput must never stamp autocomplete="new-password" on non-login inputs');
  assert(shellSrc.includes('loginPwdDisarmTimer'), 'ui-shell.js must disarm hidden #loginPasswordInput after real login save window');

  const css = readRoot('styles.css');
  assert(css.includes('.act-masked-secret') && css.includes('-webkit-text-security: disc'), 'styles.css must define .act-masked-secret visual bullet masking');
});

test('Cardholder Job & Cost Code access: non-admins can code own statement lines with or without photo, even on re-imported closed months', () => {
  const coreSrc = readRoot('app-core.js');
  const uiSrc = readRoot('receipts-ui.js');
  const shellSrc = readRoot('ui-shell.js');
  const engSrc = readRoot('receipts-engine.js');

  assert(coreSrc.includes('closedMonthExportedAt'), 'app-core.js must track receipt_month_closeouts exported_at timestamps');
  assert(coreSrc.includes('window.isStatementLineInClosedBatch'), 'app-core.js must expose isStatementLineInClosedBatch');
  assert(coreSrc.includes('window.findPreferredCardByLast4'), 'app-core.js must expose findPreferredCardByLast4');
  assert(shellSrc.includes('isStatementLineInClosedBatch'), 'ui-shell.js missing-receipt popup must use isStatementLineInClosedBatch');
  assert(uiSrc.includes('function isReceiptCodingReadOnly('), 'receipts-ui.js must separate isReceiptCodingReadOnly from isReceiptItemReadOnly');
  assert(extractFunctionSource(uiSrc, 'updateItemCoding').includes('isReceiptCodingReadOnly(item)'), 'updateItemCoding must check isReceiptCodingReadOnly');
  assert(extractFunctionSource(uiSrc, 'updateItemEquipmentNumber').includes('isReceiptCodingReadOnly(item)'), 'updateItemEquipmentNumber must check isReceiptCodingReadOnly');
  assert(extractFunctionSource(uiSrc, 'updateModalCustomCoding').includes('isReceiptCodingReadOnly(item)'), 'updateModalCustomCoding must check isReceiptCodingReadOnly');
  assert(extractFunctionSource(uiSrc, 'viewReceiptModal').includes('const disabledAttr = isCodingReadOnly ? \'disabled\' : \'\';'), 'viewReceiptModal must gate Job/Cost Code inputs on isCodingReadOnly');
  assert(engSrc.includes('created_at: new Date().toISOString()'), 'CSV statement import must stamp created_at on new statement lines');

  // Execute live behavior checks in an isolated sandbox
  const sandbox = {
    window: {
      _actStatementArchive: {
        closedMonths: ['2026-11'],
        closedMonthExportedAt: { '2026-11': '2026-12-17T18:41:52.451Z' }
      },
      isMissingLineCoded: (item) => Boolean(item && item.job_id && item.cost_code_id)
    },
    state: {
      cards: [
        { id: 'card-preset-4', last_four: '1527', assigned_employee_id: null },
        { id: 'card-1796840662307', last_four: '1527', assigned_employee_id: 'emp_phillip' },
        { id: 'card-preset-16', last_four: '8602', assigned_employee_id: null },
        { id: 'card-mp', last_four: '8602', assigned_employee_id: 'emp_michael' },
        { id: 'card-gg', last_four: '8602', assigned_employee_id: 'emp_grant' },
        { id: 'card-preset-1', last_four: '8255', assigned_employee_id: 'emp_jake' }
      ]
    },
    currentRole: 'supervisor',
    activeCrewEmployeeId: 'emp_phillip',
    normalizeStatementMonth: (s) => (s ? String(s).trim().slice(0, 7) : null)
  };
  vm.createContext(sandbox);

  const isClosedSrc = extractFunctionSource(coreSrc, 'isStatementLineInClosedBatch');
  const prefCardSrc = extractFunctionSource(coreSrc, 'findPreferredCardByLast4');
  const getCardsSrc = extractFunctionSource(uiSrc, 'getEmployeeAssignedCards');
  const matchesCardsSrc = extractFunctionSource(uiSrc, 'itemMatchesEmployeeCards');
  const roSrc = extractFunctionSource(uiSrc, 'isReceiptItemReadOnly');
  const codingRoSrc = extractFunctionSource(uiSrc, 'isReceiptCodingReadOnly');

  vm.runInContext(`
    ${isClosedSrc}
    window.isStatementLineInClosedBatch = isStatementLineInClosedBatch;
    ${prefCardSrc}
    window.findPreferredCardByLast4 = findPreferredCardByLast4;
    ${getCardsSrc}
    ${matchesCardsSrc}
    ${roSrc}
    ${codingRoSrc}
  `, sandbox);

  // 1. Assigned card wins over unassigned card-preset-* duplicate, and shared card picks caller's row
  assert.strictEqual(sandbox.window.findPreferredCardByLast4('1527').id, 'card-1796840662307');
  assert.strictEqual(sandbox.window.findPreferredCardByLast4('8602', 'emp_grant').id, 'card-gg');

  // 2. Re-imported 2026-11 missing statement line (no image) is OPEN and codeable by Phillip (supervisor)
  const reimportedMissing = {
    id: 'stmt-1',
    last_four: '1527',
    card_id: 'card-1796840662307',
    statement_month: '2026-11',
    is_statement_row: true,
    reconciled_with_statement: false,
    discrepancy_dismissed: false,
    receipt_image: null,
    job_id: null,
    cost_code_id: null,
    created_at: '2026-12-31T18:47:52.000Z'
  };
  assert.strictEqual(sandbox.window.isStatementLineInClosedBatch(reimportedMissing), false, 'Re-imported line after closeout export must not be treated as closed batch');
  assert.strictEqual(sandbox.isReceiptCodingReadOnly(reimportedMissing), false, 'Non-admin cardholder must be able to code own missing statement line without photo');
  assert.strictEqual(sandbox.isReceiptItemReadOnly(reimportedMissing), false, 'Re-imported open missing statement line must not be marked fully read-only');

  // 3. Reconciled statement line (with photo) remains coding-editable for cardholder while locking OCR/delete actions
  const reconciledOwned = {
    ...reimportedMissing,
    id: 'stmt-2',
    reconciled_with_statement: true,
    receipt_image: 'receipts/stmt-2.jpg'
  };
  assert.strictEqual(sandbox.isReceiptCodingReadOnly(reconciledOwned), false, 'Cardholder must still be able to assign/edit Job & Cost Code on own reconciled statement line');
  assert.strictEqual(sandbox.isReceiptItemReadOnly(reconciledOwned), true, 'Reconciled receipt photo/OCR/delete must remain locked for non-admins');

  // 4. Historical closed & dismissed 2026-11 line stays locked for non-admins
  const historicalClosed = {
    ...reimportedMissing,
    id: 'stmt-old',
    discrepancy_dismissed: true,
    created_at: '2026-12-01T10:00:00.000Z'
  };
  assert.strictEqual(sandbox.window.isStatementLineInClosedBatch(historicalClosed), true, 'Historical pre-closeout line must remain closed');
  assert.strictEqual(sandbox.isReceiptCodingReadOnly(historicalClosed), true, 'Historical closed & dismissed line must stay read-only for non-admins');

  // 5. Another employee's card line stays strictly read-only for non-admins
  const jakesLine = {
    ...reimportedMissing,
    id: 'stmt-jake',
    last_four: '8255',
    card_id: 'card-preset-1'
  };
  assert.strictEqual(sandbox.isReceiptCodingReadOnly(jakesLine), true, 'Non-admin must never edit another employee card line');
  assert.strictEqual(sandbox.isReceiptItemReadOnly(jakesLine), true, 'Non-admin must never edit another employee card line');
});

test('Receipt Upload Reliability (v2026.12.31-3): numeric overflow guard, cross-card review, durable checkpointing & visible Pending Sync retry', () => {
  const coreSrc = readRoot('app-core.js');
  const engSrc = readRoot('receipts-engine.js');
  const uiSrc = readRoot('receipts-ui.js');
  const html = readRoot('index.html');

  // 1. Structural guarantees across app-core, receipts-engine, receipts-ui, and index.html
  assert(coreSrc.includes('function dataUrlToImageBlob('), 'app-core.js must convert base64 data URLs via direct atob Blob conversion');
  assert(coreSrc.includes('window.actUploadReceiptImageDetailed ='), 'app-core.js must expose actUploadReceiptImageDetailed with structured retries & error details');
  assert(coreSrc.includes('isReceiptUploadOrInspectionActive'), 'app-core.js silent background pull must defer while receipt upload or inspection is active');

  assert(engSrc.includes('activeReceiptWriteCount'), 'receipts-engine.js must track activeReceiptWriteCount to guard concurrent pulls');
  assert(engSrc.includes('window.isReceiptUploadOrInspectionActive ='), 'receipts-engine.js must expose isReceiptUploadOrInspectionActive');
  assert(engSrc.includes('includeErrored'), 'flushOfflineReceiptsQueue must support explicit includeErrored manual retry');
  assert(engSrc.includes("'card_mismatch'"), 'receipts-engine.js must support card_mismatch review reason');
  assert(!extractFunctionSource(engSrc, 'persistBatchStatementLines').includes('const liveIds = new Set'), 'persistBatchStatementLines must never silently drop touched items via liveIds filter');

  assert(uiSrc.includes('const checkpointIds = new Set()'), 'submitCrewReceipt must write a durable IndexedDB checkpoint before network upload');
  assert(uiSrc.includes('window._actCrewSubmitInFlight = true'), 'submitCrewReceipt must hold _actCrewSubmitInFlight across async upload');
  assert(uiSrc.includes('window.applyMyCardToStagedReceipt ='), 'receipts-ui.js must offer 1-tap Use My Card fix on card-mismatch warnings');
  assert(uiSrc.includes('window.retryOfflineReceiptQueueNow ='), 'receipts-ui.js must expose manual Retry Now action for Pending Sync queue');
  assert(uiSrc.includes('window.discardOfflineReceiptItem ='), 'receipts-ui.js must expose 2-tap Discard action for Pending Sync queue');
  assert(html.includes('id="crewPendingSyncBox"'), 'index.html must include #crewPendingSyncBox container above My Uploaded Receipts');

  // 2. Live behavioral test: normalizeOcrAmount caps at +/- 9,999,999.99 (prevents NUMERIC(12,2) HTTP 400 crash)
  const { normalizeOcrAmount } = loadFunctions('receipts-engine.js', ['normalizeOcrAmount']);
  assert.strictEqual(normalizeOcrAmount('123456789012'), null, '12-digit barcode/invoice number must return null instead of overflowing NUMERIC(12,2)');
  assert.strictEqual(normalizeOcrAmount(10000000), null, 'Numeric values above 9,999,999.99 must return null');
  assert.strictEqual(normalizeOcrAmount('$9,999,999.99'), 9999999.99, 'Max valid currency amount must be preserved');
  assert.strictEqual(normalizeOcrAmount('($45.20)'), -45.2, 'Parenthesized refunds must stay negative');
  assert.strictEqual(normalizeOcrAmount('128.45'), 128.45, 'Normal positive receipt total must parse accurately');

  // 3. Live behavioral test: computeReceiptReviewReasons flags cross-card upload for non-admin, allows own/shared card
  const cardsList = [
    { id: 'c-jake', last_four: '8255', assigned_employee_id: 'emp_jake' },
    { id: 'c-shared-1', last_four: '8602', assigned_employee_id: 'emp_michael' },
    { id: 'c-shared-2', last_four: '8602', assigned_employee_id: 'emp_grant' },
    { id: 'c-unassigned', last_four: '2027', assigned_employee_id: null }
  ];
  const revCtx = loadFunctions(
    'receipts-engine.js',
    ['normalizeOcrAmount', 'getKnownCardSet', 'isKnownRosterCard', 'isStoreNumberFromVendor', 'isCardAssignedToAnyEmployee', 'computeReceiptReviewReasons'],
    {
      window: {},
      state: { cards: cardsList },
      normalizeOcrDate: (d) => (d ? String(d).trim() : null),
      normalizeOcrLast4: (v) => {
        const d = String(v || '').replace(/\D/g, '').slice(-4);
        return d.length === 4 ? d : null;
      }
    }
  );
  const crossCardReasons = revCtx.computeReceiptReviewReasons({
    ocrRaw: { vendor: 'LOWES', amount: 42.10, post_date: '2026-12-31', last_four: '8255' },
    finalFields: { vendor: 'LOWES', amount: 42.10, post_date: '2026-12-31', last_four: '8255' },
    manuallyEditedFields: [],
    uploaderEmployeeId: 'emp_grant',
    cardsList
  });
  assert(crossCardReasons.includes('card_mismatch'), 'Non-admin uploading another employee card must flag card_mismatch for Admin review');

  const sharedOwnReasons = revCtx.computeReceiptReviewReasons({
    ocrRaw: { vendor: 'LOWES', amount: 42.10, post_date: '2026-12-31', last_four: '8602' },
    finalFields: { vendor: 'LOWES', amount: 42.10, post_date: '2026-12-31', last_four: '8602' },
    manuallyEditedFields: [],
    uploaderEmployeeId: 'emp_grant',
    cardsList
  });
  assert(!sharedOwnReasons.includes('card_mismatch'), 'Shared card co-owned by uploader must NOT flag card_mismatch');

  // 4. Live behavioral test: findPotentialDuplicateReceipt ignores failed offlineQueue entries (last_error set)
  const dupState = {
    statementLines: [],
    offlineQueue: [
      { id: 'OFF_FAILED', vendor: 'LOWES', amount: 55.25, post_date: '2026-12-31', last_four: '8255', receipt_image: 'data:image/jpeg;base64,abc', last_error: 'Network timeout' }
    ]
  };
  const dupCtx = loadFunctions(
    'receipts-engine.js',
    ['parseUtcIsoDateMs', 'vendorSimilarityScore', 'findPotentialDuplicateReceipt'],
    {
      state: dupState,
      VENDOR_MATCH_STOP_WORDS: new Set(['THE', 'INC', 'LLC', 'CO', 'CORP', 'STORE']),
      normalizeOcrDate: (d) => (d ? String(d).trim() : null),
      getResolvedDisplayFields: (x) => ({ vendor: x.vendor, amount: x.amount, date: x.post_date, last4: x.last_four })
    }
  );
  assert.strictEqual(
    dupCtx.findPotentialDuplicateReceipt({ vendor: 'LOWES', amount: 55.25, post_date: '2026-12-31', last_four: '8255' }),
    null,
    'Failed offlineQueue item with last_error must not trigger false duplicate modal on retry'
  );
  dupState.offlineQueue.push({
    id: 'OFF_HEALTHY',
    vendor: 'LOWES',
    amount: 55.25,
    post_date: '2026-12-31',
    last_four: '8255',
    receipt_image: 'data:image/jpeg;base64,def',
    last_error: null
  });
  assert.strictEqual(
    dupCtx.findPotentialDuplicateReceipt({ vendor: 'LOWES', amount: 55.25, post_date: '2026-12-31', last_four: '8255' })?.item?.id,
    'OFF_HEALTHY',
    'Healthy pending offlineQueue item must still be detected as a duplicate'
  );

  // 5. Live behavioral test: integrateUploadedReceipt reuses local_receipt_id for idempotent retries
  const intState = { statementLines: [], cards: [] };
  const intCtx = loadFunctions('receipts-engine.js', ['integrateUploadedReceipt'], {
    state: intState,
    findBestStatementMatch: () => null,
    findMatchingRejectedStandaloneReceipt: () => null,
    normalizeOcrDate: (d) => d || null,
    normalizeStatementMonth: (m) => m || null,
    normalizeEquipmentNumber: (e) => e || null,
    refreshItemStatus: () => {}
  });
  const createdStandalone = intCtx.integrateUploadedReceipt({
    id: 'OFF_123',
    local_receipt_id: 'rcpt-1798744799730-0',
    vendor: 'HOME DEPOT',
    amount: 71.50,
    post_date: '2026-12-31',
    last_four: '8255',
    receipt_image: 'https://example.supabase.co/storage/v1/object/authenticated/receipts/receipt_1.jpg'
  });
  assert.strictEqual(createdStandalone.id, 'rcpt-1798744799730-0', 'Standalone retry must reuse local_receipt_id for idempotent DB upsert');

  // 6. Live behavioral test: getCrewVisibleOfflineQueue + renderCrewQueuedReceiptCardHtml render Waiting to Upload inline in My Uploaded Receipts
  const visCtx = loadFunctions('receipts-ui.js', ['getCrewVisibleOfflineQueue', 'renderCrewQueuedReceiptCardHtml'], {
    currentRole: 'crew',
    pendingDiscardQueueId: null,
    escCoreHtml: (v) => String(v ?? ''),
    escCoreJsArg: (v) => String(v ?? ''),
    buildSafeReceiptImgAttr: (u) => (u ? `src="${u}"` : ''),
    resolveJobFast: (id, map) => map.get(id) || null,
    resolveCostCodeFast: (id, map) => map.get(id) || null,
    formatSignedCurrency: (n) => `$${Number(n).toFixed(2)}`,
    formatReceiptCcLabel: (cc) => cc.name,
    equipmentBadgeHtml: () => '',
    state: {
      offlineQueue: [
        { id: 'q1', uploaded_by_employee_id: 'emp_a', vendor: 'LOWES', amount: 42.5, receipt_image: 'data:image/jpeg;base64,a', last_error: null },
        { id: 'q2', uploaded_by_employee_id: 'emp_b', receipt_image: 'data:image/jpeg;base64,b', last_error: 'Timeout' },
        { id: 'q3', kind: 'coding_patch', statement_line_id: 'stmt-1' }
      ]
    }
  });
  const visible = visCtx.getCrewVisibleOfflineQueue({ id: 'emp_a' }, new Set(), new Set());
  assert.strictEqual(visible.photos.length, 1, 'Crew user must see only their own queued receipt photos');
  assert.strictEqual(visible.photos[0].id, 'q1');
  assert.strictEqual(visible.codingPatches, 1, 'Queued coding patches must be counted');

  const emptyMaps = { jobById: new Map(), ccById: new Map() };
  const waitingHtml = visCtx.renderCrewQueuedReceiptCardHtml(visible.photos[0], emptyMaps, false);
  assert(waitingHtml.includes('Waiting to Upload'), 'Offline queued receipt card in My Uploaded Receipts must show "Waiting to Upload" marker');
  const uploadingHtml = visCtx.renderCrewQueuedReceiptCardHtml(visible.photos[0], emptyMaps, true);
  assert(uploadingHtml.includes('Uploading...'), 'Actively flushing receipt card must switch to "Uploading..." marker');
  const failedHtml = visCtx.renderCrewQueuedReceiptCardHtml({ ...visible.photos[0], last_error: 'Network timeout' }, emptyMaps, false);
  assert(failedHtml.includes('Upload Failed') && failedHtml.includes('Network timeout'), 'Failed upload card must display "Upload Failed" marker and exact reason');

  // Ensure #crewPendingSyncBox sits inside the My Uploaded Receipts card above #crewHistoryList, and queuedHtml prepends into #crewHistoryList
  const uploadsCardIdx = html.indexOf('My Uploaded Receipts');
  const pendingBoxIdx = html.indexOf('id="crewPendingSyncBox"');
  const historyListIdx = html.indexOf('id="crewHistoryList"');
  assert(uploadsCardIdx > 0 && pendingBoxIdx > uploadsCardIdx && historyListIdx > pendingBoxIdx, '#crewPendingSyncBox must be inside the My Uploaded Receipts card right above #crewHistoryList');
  assert(extractFunctionSource(uiSrc, 'renderCrewView').includes('histEl.innerHTML = (queuedHtml + uploadedHtml)'), 'renderCrewView must render queued receipts directly at the top of #crewHistoryList');
  assert(uiSrc.includes('user_edited_fields:'), 'submitCrewReceipt must store user_edited_fields separately from offline OCR failure tags');
  assert(engSrc.includes('item.user_edited_fields') && engSrc.includes("window.isReceiptsOfflineFlushActive ="), 'flushOfflineReceiptsQueue must use user_edited_fields on online OCR and expose isReceiptsOfflineFlushActive');
});

test('Completed Field Form PDFs open inside in-app PDF.js viewer (zero window.open popups or duplicate tab triggers)', () => {
  const formsSrc = readRoot('pdf-forms.js');
  const docsSrc = readRoot('documents.js');

  assert(!formsSrc.includes('window.open('), 'pdf-forms.js must never call window.open(...) for completed PDFs (noopener returns null and triggers duplicate popups)');
  assert(formsSrc.includes('ACTDocuments.openExternalPdf'), 'openPrivateFormPdf must render completed PDFs inside the in-app ACTDocuments viewer');
  assert(formsSrc.includes("supabaseClient.storage.from('forms').download(storagePath)"), 'openPrivateFormPdf should download private completed PDFs directly from forms storage bucket');
  assert(docsSrc.includes('async function openExternalPdf('), 'documents.js must implement openExternalPdf for in-app viewing');
  assert(docsSrc.includes('openExternalPdf,') || docsSrc.includes('openExternalPdf\n'), 'window.ACTDocuments must export openExternalPdf');
  assert(docsSrc.includes('closeViewerModal()'), 'documents.js must close the in-app viewer cleanly on logout and Escape');
  assert(docsSrc.includes('actDocsViewerZoomBar') && docsSrc.includes('actDocsZoomInBtn') && docsSrc.includes('actDocsZoomOutBtn') && docsSrc.includes('actDocsZoomFitBtn'), 'documents.js must render in-app PDF zoom toolbar controls');
  assert(docsSrc.includes('onViewerTouchMove') && docsSrc.includes('applyZoomFactor'), 'documents.js must re-render crisp vector PDF pages on zoom and 2-finger pinch');

  // Behavioral check: computeCrispPdfRenderScale renders sharp small print on mobile & desktop while respecting OOM caps
  const { computeCrispPdfRenderScale } = loadFunctions('documents.js', ['computeCrispPdfRenderScale']);
  const mobileFit = computeCrispPdfRenderScale({
    unscaledW: 612,
    unscaledH: 792,
    availCssWidth: 351,
    zoomFactor: 1,
    devicePixelRatio: 3,
    isSmallMobile: true
  });
  assert(mobileFit.renderW >= 1200, `Mobile Fit-Width must oversample >= 1200px wide for legible small print, got ${mobileFit.renderW}`);
  assert(mobileFit.renderW * mobileFit.renderH <= 6500000, 'Mobile Fit canvas must stay within 6.5 MP OOM cap');

  const mobileZoom2x = computeCrispPdfRenderScale({
    unscaledW: 612,
    unscaledH: 792,
    availCssWidth: 351,
    zoomFactor: 2.0,
    devicePixelRatio: 3,
    isSmallMobile: true
  });
  assert(mobileZoom2x.renderW > mobileFit.renderW * 1.6, `Mobile 200% zoom must significantly increase backing resolution (${mobileZoom2x.renderW} vs ${mobileFit.renderW})`);
  assert(mobileZoom2x.renderW * mobileZoom2x.renderH <= 6500000, 'Mobile 200% zoom canvas must stay within 6.5 MP OOM cap');
  assert(Math.max(mobileZoom2x.renderW, mobileZoom2x.renderH) <= 3072, 'Mobile 200% zoom canvas dimension must not exceed 3072px');

  const mobileZoom3x = computeCrispPdfRenderScale({
    unscaledW: 612,
    unscaledH: 792,
    availCssWidth: 351,
    zoomFactor: 3.0,
    devicePixelRatio: 3,
    isSmallMobile: true
  });
  assert(mobileZoom3x.renderW * mobileZoom3x.renderH <= 6500000, 'Mobile 300% zoom canvas must remain clamped <= 6.5 MP (safe under iOS 16.7 MP limit)');

  const desktopFit = computeCrispPdfRenderScale({
    unscaledW: 612,
    unscaledH: 792,
    availCssWidth: 920,
    zoomFactor: 1,
    devicePixelRatio: 1,
    isSmallMobile: false
  });
  assert(desktopFit.renderW >= 1600, `Desktop 1x monitor Fit-Width must oversample >= 1600px wide for sharp small print, got ${desktopFit.renderW}`);
});

// ---------------------------------------------------------------------------
// 6. Google-Grade Full-Stack Reliability & Redundancy Suite (v2027.01.01-1)
// ---------------------------------------------------------------------------
test('v2027.01.01-1 Auth, Lie-Fi Receipts, Owner-Scoped Outbox & Low-RAM Export Hardening', () => {
  const coreSrc = readRoot('app-core.js');
  const recEng = readRoot('receipts-engine.js');
  const recUi = readRoot('receipts-ui.js');
  const recExp = readRoot('receipts-export.js');
  const sessSrc = readRoot('session-persist.js');

  // Shared-device offline receipt queue preservation & owner scoping
  assert(recEng.includes('owner_employee_id'), 'receipts-engine.js must tag offline queue items with owner_employee_id');
  assert(coreSrc.includes('preservedOfflineQueue') || coreSrc.includes('offlineQueue'), 'app-core.js must preserve unsynced offline receipts across logout/expiry');
  assert(recEng.includes('itemOwnerIsAdmin'), 'flushOfflineReceiptsQueue must evaluate review rules against item owner role, not currently logged-in Admin');

  // Lie-Fi single-attempt cap, offline bypass & OCR timeout protection
  assert(coreSrc.includes('15000') || recEng.includes('15000'), 'OCR/upload path must cap single-attempt foreground Lie-Fi waits');
  assert(recUi.includes('Save Offline') || recUi.includes('saveOffline'), 'receipts-ui.js must offer immediate offline save on weak signal');
  assert(recUi.includes("if (currentRole === 'admin')") || recUi.includes("currentRole !== 'admin'"), 'receipts-ui.js must skip heavy Admin DOM rendering on Crew devices');

  // Low-RAM export (Blob-backed ZIP / bounded decode) & session recovery
  assert(recExp.includes('new Blob('), 'receipts-export.js must stream Blob-backed receipt images to avoid 2 GB RAM OOM');
  assert(sessSrc.includes('visibilitychange') || sessSrc.includes('verifyLiveSession'), 'session-persist.js must guard session validation across offline/resume');
});

test('v2027.01.01-1 Timekeeping Blob Store, Kiosk Hardening, Incremental Archives & Conflict Pruning', () => {
  const tkEng = readRoot('timekeeping-engine.js');
  const tkUi = readRoot('timekeeping-ui.js');

  assert(tkEng.includes("const PHOTO_BLOB_STORE = 'photo_blobs'"), 'timekeeping-engine.js must isolate photo blobs in IDB v2 store');
  assert(tkEng.includes('entriesArchiveStartDate') && tkEng.includes('logsArchiveStartDate'), 'timekeeping-engine.js must support incremental 180-day archive stepping');
  assert(tkEng.includes('commitBatchMutations') && tkEng.includes('fetchAuditLogsForEntity'), 'timekeeping-engine.js must export batch commit and on-demand audit fetchers');
  assert(tkEng.includes('applyPendingEntityPatchesToCoreState'), 'timekeeping-engine.js must re-apply pending outbox patches on boot');
  assert(!/\bwindow\.state\b/.test(tkEng), 'timekeeping-engine.js must use getCoreState(), never undefined window.state (let state is lexical global)');
  assert(tkEng.includes('(o.entryId === dropId || o.targetId === dropId)'), 'resolveOverlapKeepEntry must prune queued UPLOAD_PUNCH_PHOTOS by entryId');
  assert(tkEng.includes('(o.entryId === dropEntryId || o.targetId === dropEntryId)'), 'resolveDuplicateActiveClock must prune queued UPLOAD_PUNCH_PHOTOS by entryId');

  assert(tkUi.includes('act-login-visible'), 'timekeeping-ui.js must drop Kiosk overlay below #loginScreen when login screen appears');
  assert(tkUi.includes('openClockOutModal') && tkUi.includes('isKiosk: true'), 'Kiosk clock-out must invoke full injury sign-off modal with auto-close');
  assert(tkUi.includes('act_kiosk_offline_unlock_v1'), 'Kiosk mode must support salted offline PIN unlock fallback');
  assert(tkUi.includes('Sign In to Unlock Kiosk'), 'Kiosk mode must provide explicit sign-in escape when session expires');
  assert(tkUi.includes('_tkModalEpoch'), 'timekeeping-ui.js must guard async camera stream start against stale modal close');
});

test('v2027.01.01-1 Field Forms, Offline Company Docs, Blueprints Budget & Measure Scoping', () => {
  const formsSrc = readRoot('pdf-forms.js');
  const docsSrc = readRoot('documents.js');
  const bpSrc = readRoot('blueprints.js');
  const bmSrc = readRoot('blueprint-measure.js');

  const { makeUniqueFormId } = loadFunctions('pdf-forms.js', ['makeUniqueFormId']);
  const idA = makeUniqueFormId('sub');
  const idB = makeUniqueFormId('sub');
  assert(idA.startsWith('sub_') && idB.startsWith('sub_') && idA !== idB, 'makeUniqueFormId must produce collision-free prefixed IDs');

  assert(formsSrc.includes('let uploadedToCloud = false;'), 'pdf-forms.js must gate initial DB insert on confirmed Storage upload');
  assert(formsSrc.includes('recent_pdfs'), 'pdf-forms.js must cache recent completed PDFs in IDB for offline viewing');
  assert(formsSrc.includes('storagePath') && formsSrc.includes('submissionId'), 'pdf-forms.js must send submissionId and storagePath to email-proxy');
  assert(formsSrc.includes('_actCanceledFormQueueIds'), 'pdf-forms.js must tombstone canceled offline queue deletions');

  assert(docsSrc.includes("const DOCS_CACHE_DB = 'ACT_CompanyDocsCache_v1'"), 'documents.js must maintain bounded offline Company Docs IDB cache');
  assert(bpSrc.includes("protectedDocIds") && bpSrc.includes('skipIfOverBudget'), 'blueprints.js ProDrawOfflineDB must protect active folder downloads from self-eviction');
  assert(bpSrc.includes("bp_callout_queue_v1"), 'blueprints.js CalloutRepo must queue offline callout mutations for reconnect flush');
  assert(bmSrc.includes('LOCAL_MEASURES_CACHE_KEY') && bmSrc.includes('fetchAllSupabaseRows'), 'blueprint-measure.js must bound local cache and paginate measurement fetches');
});

test('v2027.01.01-1 Calendar DST/Offline Window, Calc Hilti/Fraction/Persistence, Error Logger, SW & CSS', () => {
  const calSrc = readRoot('calendar.js');
  const { shiftDaysYmd } = loadFunctions('calendar.js', ['pad2', 'toYmd', 'parseYmdLocal', 'shiftDaysYmd']);
  // Verify DST spring-forward and fall-back transitions never skip or repeat a day
  assert.strictEqual(shiftDaysYmd('2026-03-08', 1), '2026-03-09', 'Spring-forward DST +1 day must be exact');
  assert.strictEqual(shiftDaysYmd('2026-11-01', 1), '2026-11-02', 'Fall-back DST +1 day must be exact');
  assert.strictEqual(shiftDaysYmd('2026-11-02', -1), '2026-11-01', 'Fall-back DST -1 day must be exact');
  assert(calSrc.includes('client_timezone') && calSrc.includes('Outside offline cached date range'), 'calendar.js must forward client_timezone and warn outside cached offline window');

  const calcSrc = readRoot('calc.js');
  const { formatHiltiDialText } = loadFunctions('calc.js', ['fmtNum', 'formatHiltiDialText']);
  const hdeText = formatHiltiDialText('hde-a22', { valid: true, pulls: 1, wholeNum: 4, smallClicks: 1, mlPerPull: 21.4, nuronMlBase: 20 });
  assert.strictEqual(hdeText.headline, 'Turn dial to 4 + 1 small click');
  assert(hdeText.sub.includes('22.5 mL') && hdeText.sub.includes('req 21.4 mL'), `Unexpected Hilti dial subtext: ${hdeText.sub}`);
  const nuronText = formatHiltiDialText('hde-22', { valid: true, pulls: 2, wholeNum: 10, smallClicks: 0, mlPerPull: 48.2, nuronMlBase: 50 });
  assert.strictEqual(nuronText.headline, '2 pulls at 50 mL + 0 small clicks');
  assert(nuronText.sub.includes('50 mL') && nuronText.sub.includes('req 48.2 mL'), `Unexpected Nuron dial subtext: ${nuronText.sub}`);
  assert(calcSrc.includes('const MAX_POUR_TALLY = 100;') && calcSrc.includes('schedulePersistState()'), 'calc.js must cap pourTally and persist form state');
  assert(calcSrc.includes('and (min-width: 568px)'), 'calc.js landscape split media query must require min-width: 568px');
  assert(calcSrc.includes('id="hiltiEmbedInput" type="text" inputmode="decimal"'), 'calc.js Hilti embedment input must allow mobile decimal/fraction input cleanly');

  const errSrc = readRoot('error-logger.js');
  assert(errSrc.includes('Script error.'), 'error-logger.js must filter opaque cross-origin extension Script error noise');

  const swSrc = readRoot('sw.js');
  assert(swSrc.includes('warmOptionalHeicDecoderInBackground'), 'sw.js must lazily warm heic2any only in background on Wi-Fi/4G');

  const uiShellSrc = readRoot('ui-shell.js');
  assert(uiShellSrc.includes('Promise.race'), 'ui-shell.js checkMissingReceiptsOnOpen must bound Lie-Fi pre-checks with Promise.race');

  const css = readRoot('styles.css');
  assert(css.includes('env(safe-area-inset-top') && css.includes('#pdfOverlayPinsContainer > *') && css.includes('@media print'), 'styles.css must include safe-area-inset-top, pin touch-action: none, and @media print rules');
  assert(css.includes(':not(.bp-m-color-btn)'), 'styles.css landscape button compaction must exclude Measure color swatches');
});

test('v2027.01.01-2 Blueprints 1:1 Retina viewport rendering, density trigger, 32x zoom & low-RAM safety', () => {
  const bpSrc = readRoot('blueprints.js');
  const html = readRoot('index.html');
  const css = readRoot('styles.css');

  const {
    computeBlueprintRenderProfile,
    shouldUseCrispViewportOverlay,
    computeBlueprintViewportTilePlan
  } = loadFunctions('blueprints.js', [
    'computeBlueprintRenderProfile',
    'shouldUseCrispViewportOverlay',
    'computeBlueprintViewportTilePlan'
  ]);

  // 1. Adaptive RAM/DPR profiles protect 2 GB Android & iOS 16.7 MP ceiling while unlocking native Retina crispness
  const lowRam = computeBlueprintRenderProfile({ mobile: true, iosPhone: false, rawDpr: 2, deviceMemoryGb: 2 });
  assert.strictEqual(lowRam.lowRam, true);
  assert.strictEqual(lowRam.canvasMaxAreaInBytes, 16 * 1024 * 1024);
  assert(lowRam.detailMaxPixels <= 4200000, '2 GB Android detail tile must stay <= 4.2 MP');

  const iosFlagship = computeBlueprintRenderProfile({ mobile: true, iosPhone: true, rawDpr: 3, deviceMemoryGb: 0 });
  assert.strictEqual(iosFlagship.lowRam, false);
  assert(iosFlagship.detailPixelRatio >= 2.5, `iPhone 3x DPR must target >= 2.5x native clarity, got ${iosFlagship.detailPixelRatio}`);
  assert(iosFlagship.detailMaxPixels <= 6500000, 'iPhone detail tile must stay safely under iOS 16.7 MP hard limit');

  const desktop = computeBlueprintRenderProfile({ mobile: false, iosPhone: false, rawDpr: 2, deviceMemoryGb: 8 });
  assert(desktop.canvasMaxAreaInBytes >= 96 * 1024 * 1024, 'Desktop should allow high-DPI embedded scans (96 MB)');
  assert(desktop.detailMaxPixels <= 14000000 && desktop.detailMaxSide <= 4096, 'Desktop/iPad detail tile must stay <= 4096px / <= 14 MP');

  // 2. Density-based trigger fires on Arch E1 (3024pt) sheets at medium phone zoom (zoom=0.35 < 1.05!) without wasting work at Fit Page
  const baseScaleArchE = 2200 / 3024; // ~0.727
  assert.strictEqual(
    shouldUseCrispViewportOverlay({ zoom: 0.12, baseRenderScale: baseScaleArchE, targetPixelRatio: iosFlagship.detailPixelRatio }),
    false,
    'Fit-Page view already oversampled by baseCanvas must not trigger redundant detail render'
  );
  assert.strictEqual(
    shouldUseCrispViewportOverlay({ zoom: 0.35, baseRenderScale: baseScaleArchE, targetPixelRatio: iosFlagship.detailPixelRatio }),
    true,
    'Medium zoom (0.35x on 3024pt Arch E1 sheet) must trigger 1:1 Retina detail overlay even when zoom < 1.05'
  );

  // 3. Exact 0.000px coordinate identity at 25x (2500%) zoom on 390x700 iPhone + bounded RAM (< 3.5 MP)
  const panX = -20000;
  const panY = -12000;
  const zoom = 25.0;
  const plan = computeBlueprintViewportTilePlan({
    panX,
    panY,
    zoom,
    stageW: 2592,
    stageH: 1728,
    vw: 390,
    vh: 700,
    profile: iosFlagship
  });
  assert(plan && plan.outW > 1000 && plan.outH > 1800, '25x Retina viewport tile should render full native phone width/height');
  assert(plan.outW * plan.outH <= iosFlagship.detailMaxPixels, '25x tile must respect iPhone pixel budget');

  // Check exact screen coordinate alignment of PDF point (805, 490) between #bpDrawingStage and 1:1 #bpPdfDetailCanvas
  const sx = 805.0;
  const sy = 490.0;
  const stageScreenX = panX + sx * zoom;
  const stageScreenY = panY + sy * zoom;
  const canvasScreenX = plan.rectLeft + ((sx - plan.stageLeft) * plan.effScale) / plan.pixelRatio;
  const canvasScreenY = plan.rectTop + ((sy - plan.stageTop) * plan.effScale) / plan.pixelRatio;
  assert(Math.abs(stageScreenX - canvasScreenX) < 1e-6, `X alignment drift: ${stageScreenX} vs ${canvasScreenX}`);
  assert(Math.abs(stageScreenY - canvasScreenY) < 1e-6, `Y alignment drift: ${stageScreenY} vs ${canvasScreenY}`);

  // 4. DOM/CSS/JS invariants: viewport-space canvas behind #bpDrawingStage overlays, 32x zoom ceiling, atomic swap
  const detailIdx = html.indexOf('id="bpPdfDetailCanvas"');
  const stageIdx = html.indexOf('id="bpDrawingStage"');
  assert(detailIdx > 0 && stageIdx > detailIdx, '#bpPdfDetailCanvas must precede #bpDrawingStage so callouts & Measure overlays always stay on top');
  assert(css.includes('#bpDrawingStage.bp-crisp-active'), 'styles.css must define .bp-crisp-active transparency rule');
  assert(bpSrc.includes('maxZoom: 32.0'), 'blueprints.js must support up to 32x deep zoom');
  assert(bpSrc.includes('currentLiveCanvas.replaceWith(offscreen)'), 'blueprints.js must use zero-copy atomic DOM canvas swap');
  assert(bpSrc.includes('syncViewportDetailTransform()'), 'applyStageTransform must lockstep-track crisp viewport canvas');
});

console.log(`\nResults: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
