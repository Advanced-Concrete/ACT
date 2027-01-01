// =========================================================================
// ACT MASTER - OFFLINE CONSTRUCTION CALCULATOR (calc.js)
// Dimensional Field Calculator + Commercial Concrete Pour & Rebar Tools
// - 100% offline (localStorage persistence for tape, memory, settings & pour tally)
// - Dimensional Feet-Inch-Fraction, Decimal Feet, Area & Volume (CU YD) engine
// - Right-triangle / Square-Up / Grade Slope (Pitch, Rise, Run, Diag)
// - Circle / Pier (Circ), Commercial Stairs (Stair), O.C. Spacing, +5% / +10%
// - Paired ft / in inputs on Concrete tab (10-key friendly, zero decimal conversion)
// - Responsive split-screen landscape keypad + configurable material weight (3,200 lb/CY Base Rock default)
// =========================================================================
(function initACTCalc() {
  'use strict';

  const STORAGE_KEY = 'act_calc_state_v1';
  const MAX_TAPE = 50;
  const DEFAULT_WEIGHT_LBS_PER_CY = 3200;
  const IN_PER_FT = 12;
  const IN_PER_YD = 36;
  const IN_PER_M = 39.37007874015748;
  const SQIN_PER_SQFT = 144;
  const SQIN_PER_SQYD = 1296;
  const SQIN_PER_SQM = IN_PER_M * IN_PER_M;
  const CUIN_PER_CUFT = 1728;
  const CUIN_PER_CUYD = 46656;
  const CUIN_PER_CUM = IN_PER_M * IN_PER_M * IN_PER_M;

  const WEIGHT_PRESETS = [
    { label: 'Base Rock', lbs: 3200 },
    { label: 'Concrete', lbs: 4300 },
    { label: 'Asphalt', lbs: 3900 },
    { label: 'Gravel / Rock', lbs: 2800 },
    { label: 'Sand', lbs: 2700 },
    { label: 'Dirt / Fill', lbs: 2200 }
  ];

  const REBAR_LB_PER_FT = {
    '#3': 0.376,
    '#4': 0.668,
    '#5': 1.043,
    '#6': 1.502,
    '#7': 2.044,
    '#8': 2.670
  };

  function getWeightMaterialLabel(lbs = cState.weightLbsPerCy) {
    const match = WEIGHT_PRESETS.find((p) => p.lbs === Number(lbs));
    return match ? match.label : 'Custom';
  }

  function loadSaved() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  const MAX_POUR_TALLY = 100;

  function persistState() {
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          tape: cState.tape.slice(0, MAX_TAPE),
          pourTally: cState.pourTally.slice(0, MAX_POUR_TALLY),
          memory: cState.memory,
          fracDenom: cState.fracDenom,
          ocInches: cState.ocInches,
          weightLbsPerCy: cState.weightLbsPerCy,
          weightMigratedToBaseRock: true,
          concreteSub: cState.concreteSub,
          slabForm: cState.slabForm,
          pierForm: cState.pierForm,
          stairForm: cState.stairForm,
          rebarForm: cState.rebarForm,
          hiltiForm: cState.hiltiForm
        })
      );
    } catch {}
  }

  let _persistDebounceTimer = null;
  function schedulePersistState() {
    clearTimeout(_persistDebounceTimer);
    _persistDebounceTimer = setTimeout(() => {
      _persistDebounceTimer = null;
      persistState();
    }, 250);
  }

  const saved = loadSaved();
  const initialWeightLbs =
    !saved.weightMigratedToBaseRock && (!saved.weightLbsPerCy || Number(saved.weightLbsPerCy) === 4300)
      ? DEFAULT_WEIGHT_LBS_PER_CY
      : Number(saved.weightLbsPerCy) > 0
      ? Number(saved.weightLbsPerCy)
      : DEFAULT_WEIGHT_LBS_PER_CY;

  function blankEntry() {
    return {
      active: false,
      negative: false,
      buf: '',
      hasFeet: false,
      feetVal: 0,
      hasInch: false,
      inchVal: 0,
      hasYds: false,
      ydsVal: 0,
      hasFrac: false,
      fracNum: 0,
      fracDen: 0,
      dim: 0,
      lastUnitKey: null
    };
  }

  const DEFAULT_SLAB_FORM = { label: '', lenFt: '', lenIn: '', widFt: '', widIn: '', thick: '', qty: '1' };
  const DEFAULT_PIER_FORM = { label: '', diam: '', depthFt: '', depthIn: '', qty: '4' };
  const DEFAULT_STAIR_FORM = { mode: 'sloped', label: '', steps: '', widFt: '', widIn: '', riser: '', tread: '', throat: '8', landFt: '', landIn: '' };
  const DEFAULT_REBAR_FORM = { lenFt: '', lenIn: '', widFt: '', widIn: '', oc: '16', bar: '#4', mats: '1', lap: '24', thick: '' };
  const DEFAULT_HILTI_FORM = {
    dispenser: 'hde-a22', // 'hde-a22' | 'hde-22' | 'hdm-500'
    anchorType: 'rebar',  // 'rebar' | 'rod' | 'custom'
    sizeKey: '#4',
    barDia: '0.500',
    holeDia: '0.625',
    embedIn: '',
    holes: '',
    overfillPct: 20
  };

  const cState = {
    isOpen: false,
    activeTab: 'keypad', // 'keypad' | 'concrete' | 'tape'
    convMode: false,
    fracDenom: [8, 16, 32, 64].includes(saved.fracDenom) ? saved.fracDenom : 16,
    ocInches: Number(saved.ocInches) > 0 ? Number(saved.ocInches) : 16,
    weightLbsPerCy: initialWeightLbs,

    // Current display value: { value (canonical in / in² / in³ / scalar), dim (0..3), unitHint }
    current: { value: 0, dim: 0, unitHint: 'scalar' },
    entry: blankEntry(),
    isNewEntry: false,

    // Binary operation state
    pendingOp: null, // '+' | '-' | '*' | '/'
    accumulator: null,
    lastOp: null,
    lastOperand: null,
    exprLine: '',
    errorMsg: '',

    // Construction registers
    reg: {
      rise: null,     // inches
      run: null,      // inches
      diag: null,     // inches
      pitch: null,    // rise per 12 in run (slope * 12)
      pitchCycle: 0,
      circDiam: null, // inches
      circCycle: 0,
      stairCycle: 0,
      ocLen: null,    // inches
      ocCycle: 0
    },

    memory: saved.memory && typeof saved.memory.value === 'number' && Number.isFinite(saved.memory.value) ? saved.memory : null,
    tape: Array.isArray(saved.tape) ? saved.tape.slice(0, MAX_TAPE) : [],
    pourTally: Array.isArray(saved.pourTally) ? saved.pourTally.slice(0, MAX_POUR_TALLY) : [],

    // Concrete tab form state (paired ft / in inputs for fast 10-key mobile entry; restored across reloads)
    concreteSub: ['slab', 'pier', 'stairs', 'rebar'].includes(saved.concreteSub) ? saved.concreteSub : 'slab',
    slabForm: { ...DEFAULT_SLAB_FORM, ...(saved.slabForm && typeof saved.slabForm === 'object' ? saved.slabForm : {}) },
    pierForm: { ...DEFAULT_PIER_FORM, ...(saved.pierForm && typeof saved.pierForm === 'object' ? saved.pierForm : {}) },
    stairForm: { ...DEFAULT_STAIR_FORM, ...(saved.stairForm && typeof saved.stairForm === 'object' ? saved.stairForm : {}) },
    rebarForm: { ...DEFAULT_REBAR_FORM, ...(saved.rebarForm && typeof saved.rebarForm === 'object' ? saved.rebarForm : {}) },
    hiltiForm: { ...DEFAULT_HILTI_FORM, ...(saved.hiltiForm && typeof saved.hiltiForm === 'object' ? saved.hiltiForm : {}) },

    otherObserver: null
  };

  if (!saved.weightMigratedToBaseRock) {
    persistState();
  }

  // =========================================================================
  // 1. HELPERS & FORMATTING
  // =========================================================================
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
      console.log(`[Calc] ${msg}`);
    }
  }

  function gcd(a, b) {
    let x = Math.abs(a);
    let y = Math.abs(b);
    while (y) {
      const t = y;
      y = x % y;
      x = t;
    }
    return x || 1;
  }

  function fmtNum(n, maxDec = 2) {
    if (!isFinite(n)) return '0';
    const clean = Math.abs(n) < 1e-9 ? 0 : n;
    return clean.toLocaleString('en-US', {
      minimumFractionDigits: 0,
      maximumFractionDigits: maxDec
    });
  }

  function fmtFixed(n, dec = 2) {
    if (!isFinite(n)) return '0.00';
    const clean = Math.abs(n) < 1e-9 ? 0 : n;
    return clean.toLocaleString('en-US', {
      minimumFractionDigits: dec,
      maximumFractionDigits: dec
    });
  }

  function formatInchesToFtIn(totalInches, denom = cState.fracDenom) {
    if (!isFinite(totalInches)) return `0'-0"`;
    const neg = totalInches < -1e-9;
    const absIn = Math.abs(totalInches);
    const totalSteps = Math.round(absIn * denom);
    const wholeIn = Math.floor(totalSteps / denom);
    const remSteps = totalSteps % denom;
    const feet = Math.floor(wholeIn / 12);
    const inches = wholeIn % 12;

    let fracStr = '';
    if (remSteps > 0) {
      const g = gcd(remSteps, denom);
      fracStr = ` ${remSteps / g}/${denom / g}`;
    }
    return `${neg ? '-' : ''}${feet}'-${inches}${fracStr}"`;
  }

  function formatInchesOnly(totalInches, denom = cState.fracDenom) {
    if (!isFinite(totalInches)) return `0"`;
    const neg = totalInches < -1e-9;
    const absIn = Math.abs(totalInches);
    const totalSteps = Math.round(absIn * denom);
    const wholeIn = Math.floor(totalSteps / denom);
    const remSteps = totalSteps % denom;

    let fracStr = '';
    if (remSteps > 0) {
      const g = gcd(remSteps, denom);
      fracStr = wholeIn > 0 ? ` ${remSteps / g}/${denom / g}` : `${remSteps / g}/${denom / g}`;
    }
    if (wholeIn === 0 && fracStr) return `${neg ? '-' : ''}${fracStr}"`;
    return `${neg ? '-' : ''}${wholeIn.toLocaleString('en-US')}${fracStr}"`;
  }

  function formatQuantity(q) {
    if (!q || !isFinite(q.value)) return '0';
    const v = q.value;
    const h = q.unitHint || 'scalar';

    if (q.dim === 0) {
      if (h === 'deg') return `${fmtFixed(v, 2)}°`;
      if (h === 'pct') return `${fmtFixed(v, 2)}%`;
      if (h === 'pitch') return `${fmtFixed(v, 2)}"/ft`;
      if (h === 'tons') return `${fmtFixed(v, 2)} TONS`;
      return fmtNum(v, 4);
    }

    if (q.dim === 1) {
      if (h === 'dec-ft') return `${fmtNum(v / IN_PER_FT, 3)} FT`;
      if (h === 'in') return formatInchesOnly(v);
      if (h === 'yd') return `${fmtNum(v / IN_PER_YD, 3)} YD`;
      if (h === 'm') return `${fmtNum(v / IN_PER_M, 3)} m`;
      if (h === 'mm') return `${fmtNum((v / IN_PER_M) * 1000, 1)} mm`;
      return formatInchesToFtIn(v);
    }

    if (q.dim === 2) {
      if (h === 'sqyd') return `${fmtFixed(v / SQIN_PER_SQYD, 2)} SQ YD`;
      if (h === 'sqin') return `${fmtNum(v, 1)} SQ IN`;
      if (h === 'sqm') return `${fmtFixed(v / SQIN_PER_SQM, 2)} SQ M`;
      return `${fmtFixed(v / SQIN_PER_SQFT, 2)} SQ FT`;
    }

    if (q.dim === 3) {
      if (h === 'cuft') return `${fmtFixed(v / CUIN_PER_CUFT, 2)} CU FT`;
      if (h === 'cuin') return `${fmtNum(v, 0)} CU IN`;
      if (h === 'cum') return `${fmtFixed(v / CUIN_PER_CUM, 2)} CU M`;
      return `${fmtFixed(v / CUIN_PER_CUYD, 2)} CU YD`;
    }

    return fmtNum(v, 3);
  }

  function formatEntryLive(en) {
    if (!en.active) return formatQuantity(cState.current);
    const sign = en.negative ? '-' : '';

    if (en.dim === 2) {
      if (en.hasFeet) return `${sign}${fmtNum(en.feetVal, 3)} SQ FT`;
      if (en.hasYds) return `${sign}${fmtNum(en.ydsVal, 3)} SQ YD`;
      if (en.hasInch) return `${sign}${fmtNum(en.inchVal, 3)} SQ IN`;
    }
    if (en.dim === 3) {
      if (en.hasFeet) return `${sign}${fmtNum(en.feetVal, 3)} CU FT`;
      if (en.hasYds) return `${sign}${fmtNum(en.ydsVal, 3)} CU YD`;
      if (en.hasInch) return `${sign}${fmtNum(en.inchVal, 3)} CU IN`;
    }

    if (en.hasYds && !en.hasFeet && !en.hasInch && !en.hasFrac) {
      return `${sign}${fmtNum(en.ydsVal, 3)} YD${en.buf ? ' ' + en.buf : ''}`;
    }

    if (en.hasFeet || en.hasInch || en.hasFrac) {
      const parts = [];
      if (en.hasYds) parts.push(`${fmtNum(en.ydsVal, 3)} yd`);
      if (en.hasFeet) parts.push(`${fmtNum(en.feetVal, 3)}'`);
      if (en.hasInch) parts.push(`${fmtNum(en.inchVal, 3)}${en.hasFrac ? '' : '"'}`);
      if (en.hasFrac) {
        const den = en.buf || (en.fracDen ? String(en.fracDen) : '_');
        parts.push(`${en.fracNum}/${den}"`);
      } else if (en.buf) {
        if (en.hasInch) {
          parts.push(`(${en.buf}/_)`);
        } else {
          parts.push(en.hasFeet ? `${en.buf}"` : en.buf);
        }
      }
      if (en.hasFeet && !en.hasYds) {
        const head = parts[0];
        const rest = parts.slice(1).join(' ');
        return sign + (rest ? `${head}-${rest}` : head);
      }
      return sign + parts.join(' ');
    }

    return `${sign}${en.buf || '0'}`;
  }

  function parseEntryToQuantity(en) {
    if (!en.active) return { ...cState.current };
    const sign = en.negative ? -1 : 1;

    if (en.dim === 2) {
      if (en.hasFeet) return { value: sign * en.feetVal * SQIN_PER_SQFT, dim: 2, unitHint: 'sqft' };
      if (en.hasYds) return { value: sign * en.ydsVal * SQIN_PER_SQYD, dim: 2, unitHint: 'sqyd' };
      if (en.hasInch) return { value: sign * en.inchVal, dim: 2, unitHint: 'sqin' };
    }
    if (en.dim === 3) {
      if (en.hasFeet) return { value: sign * en.feetVal * CUIN_PER_CUFT, dim: 3, unitHint: 'cuft' };
      if (en.hasYds) return { value: sign * en.ydsVal * CUIN_PER_CUYD, dim: 3, unitHint: 'cuyd' };
      if (en.hasInch) return { value: sign * en.inchVal, dim: 3, unitHint: 'cuin' };
    }

    if (en.hasYds || en.hasFeet || en.hasInch || en.hasFrac) {
      let totalIn = 0;
      if (en.hasYds) totalIn += en.ydsVal * IN_PER_YD;
      if (en.hasFeet) totalIn += en.feetVal * IN_PER_FT;
      if (en.hasInch) totalIn += en.inchVal;

      if (en.hasFrac) {
        const den = en.buf ? parseFloat(en.buf) : en.fracDen;
        if (den && isFinite(den) && den > 0) {
          totalIn += en.fracNum / den;
        }
      } else if (en.buf && en.hasFeet && !en.hasInch) {
        const trailingIn = parseFloat(en.buf);
        if (isFinite(trailingIn)) totalIn += trailingIn;
      }

      const hint =
        en.hasYds && !en.hasFeet && !en.hasInch && !en.hasFrac
          ? 'yd'
          : !en.hasFeet && !en.hasYds && (en.hasInch || en.hasFrac)
          ? 'in'
          : 'ft-in';
      return { value: sign * totalIn, dim: 1, unitHint: hint };
    }

    const num = parseFloat(en.buf || '0');
    return { value: sign * (isFinite(num) ? num : 0), dim: 0, unitHint: 'scalar' };
  }

  function commitEntryToCurrent() {
    if (cState.entry.active) {
      cState.current = parseEntryToQuantity(cState.entry);
      cState.entry = blankEntry();
    }
    return cState.current;
  }

  function pushTape(expr, q) {
    if (!q || !isFinite(q.value)) return;
    cState.tape.unshift({
      id: `t_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      expr: String(expr || '').trim(),
      display: formatQuantity(q),
      q: { value: q.value, dim: q.dim, unitHint: q.unitHint },
      at: new Date().toISOString()
    });
    if (cState.tape.length > MAX_TAPE) cState.tape.length = MAX_TAPE;
    persistState();
  }

  function parseNumericValue(raw) {
    const clean = String(raw ?? '').replace(/,/g, '').replace(/["']/g, '').trim();
    if (!clean) return 0;
    // Mixed fraction: e.g. "5 1/2" or "1-1/8"
    const mixed = clean.match(/^(\d+(?:\.\d+)?)\s*[\s-]\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
    if (mixed) {
      const whole = Number(mixed[1]);
      const num = Number(mixed[2]);
      const den = Number(mixed[3]);
      if (isFinite(whole) && isFinite(num) && isFinite(den) && den > 0) {
        const val = whole + num / den;
        return isFinite(val) && val > 0 ? val : 0;
      }
      return 0;
    }
    // Simple fraction: e.g. "3/4" or "1/2"
    const frac = clean.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
    if (frac) {
      const num = Number(frac[1]);
      const den = Number(frac[2]);
      if (isFinite(num) && isFinite(den) && den > 0) {
        const val = num / den;
        return isFinite(val) && val > 0 ? val : 0;
      }
      return 0;
    }
    const n = Number(clean);
    if (isFinite(n) && n > 0) return n;
    const pf = parseFloat(clean);
    return isFinite(pf) && pf > 0 ? pf : 0;
  }

  function parseQuantityValue(raw, defaultVal = 1) {
    const clean = String(raw ?? '').replace(/,/g, '').trim();
    if (!clean) return defaultVal;
    const n = Number(clean);
    if (isFinite(n) && n >= 0) return n;
    return parseNumericValue(clean);
  }

  function combineFtInToFeet(ftRaw, inRaw) {
    return parseNumericValue(ftRaw) + parseNumericValue(inRaw) / 12;
  }

  function formatDimPairLabel(ftRaw, inRaw) {
    const ft = parseNumericValue(ftRaw);
    const inc = parseNumericValue(inRaw);
    if (ft > 0 && inc > 0) return `${fmtNum(ft, 2)}'${fmtNum(inc, 2)}"`;
    if (ft > 0) return `${fmtNum(ft, 2)}'`;
    if (inc > 0) return `${fmtNum(inc, 2)}"`;
    return `0'`;
  }

  // =========================================================================
  // 2. DIMENSIONAL ARITHMETIC ENGINE
  // =========================================================================
  function computeBinary(a, op, b) {
    if (op === '+' || op === '-') {
      if (a.dim !== b.dim) {
        return { error: 'Units must match for + / −' };
      }
      const val = op === '+' ? a.value + b.value : a.value - b.value;
      if (!isFinite(val)) return { error: 'Result overflow' };
      return { q: { value: val, dim: a.dim, unitHint: a.unitHint } };
    }

    if (op === '*') {
      const newDim = a.dim + b.dim;
      if (newDim > 3) {
        return { error: 'Result exceeds 3D volume (CU YD max)' };
      }
      const val = a.value * b.value;
      if (!isFinite(val)) return { error: 'Result overflow' };
      let hint = 'scalar';
      if (newDim === 1) {
        hint = a.dim === 1 ? a.unitHint : b.unitHint;
      } else if (newDim === 2) {
        hint = a.unitHint === 'yd' || b.unitHint === 'yd' ? 'sqyd' : a.unitHint === 'm' || b.unitHint === 'm' ? 'sqm' : 'sqft';
      } else if (newDim === 3) {
        hint = a.unitHint === 'm' || b.unitHint === 'm' || a.unitHint === 'sqm' || b.unitHint === 'sqm' ? 'cum' : 'cuyd';
      }
      return { q: { value: val, dim: newDim, unitHint: hint } };
    }

    if (op === '/') {
      if (Math.abs(b.value) < 1e-12) {
        return { error: 'Cannot divide by zero' };
      }
      const newDim = a.dim - b.dim;
      if (newDim < 0) {
        return { error: 'Cannot divide by a larger dimension' };
      }
      const val = a.value / b.value;
      if (!isFinite(val)) return { error: 'Result overflow' };
      let hint = 'scalar';
      if (newDim === 1) hint = a.dim === 1 ? a.unitHint : 'ft-in';
      else if (newDim === 2) hint = 'sqft';
      else if (newDim === 3) hint = 'cuyd';
      return { q: { value: val, dim: newDim, unitHint: hint } };
    }

    return { error: 'Unknown operation' };
  }

  function opSymbol(op) {
    return op === '*' ? '×' : op === '/' ? '÷' : op === '-' ? '−' : '+';
  }

  // =========================================================================
  // 3. KEYPAD ACTIONS (DIMENSIONAL WORKFLOW)
  // =========================================================================
  function clearTransientMessages() {
    cState.errorMsg = '';
  }

  function pressDigit(ch) {
    clearTransientMessages();
    if (cState.convMode) {
      handleConvShortcut(ch);
      return;
    }

    if (!cState.entry.active) {
      cState.entry = blankEntry();
      cState.entry.active = true;
    }
    cState.entry.lastUnitKey = null;

    if (ch === '.') {
      if (cState.entry.hasFrac) return;
      if (!cState.entry.buf.includes('.')) {
        cState.entry.buf = cState.entry.buf ? `${cState.entry.buf}.` : '0.';
      }
    } else {
      if (cState.entry.buf === '0' && !cState.entry.hasFrac) {
        cState.entry.buf = ch;
      } else if (cState.entry.buf.length < 14) {
        cState.entry.buf += ch;
      }
    }

    cState.isNewEntry = true;
    renderCalcBody();
  }

  function pressUnit(unitKey) {
    clearTransientMessages();

    if (cState.convMode) {
      cState.convMode = false;
      convertDisplayUnit(unitKey);
      return;
    }

    if (!cState.entry.active) {
      if (cState.current.dim === 0 && cState.current.value !== 0) {
        cState.entry = blankEntry();
        cState.entry.active = true;
        cState.entry.negative = cState.current.value < 0;
        cState.entry.buf = String(Math.abs(cState.current.value));
      } else if (cState.current.dim > 0) {
        convertDisplayUnit(unitKey);
        return;
      } else {
        cState.entry = blankEntry();
        cState.entry.active = true;
        cState.entry.buf = '0';
      }
    }

    const en = cState.entry;

    if (en.buf === '' && en.lastUnitKey === unitKey && !en.hasFrac) {
      if (
        (unitKey === 'ft' && en.hasFeet && !en.hasInch && !en.hasYds) ||
        (unitKey === 'yd' && en.hasYds && !en.hasFeet && !en.hasInch) ||
        (unitKey === 'in' && en.hasInch && !en.hasFeet && !en.hasYds)
      ) {
        en.dim = en.dim === 1 ? 2 : en.dim === 2 ? 3 : 1;
        cState.isNewEntry = true;
        renderCalcBody();
        return;
      }
    }

    const num = en.buf !== '' ? parseFloat(en.buf) : null;

    if (unitKey === 'ft') {
      if (num !== null && isFinite(num)) {
        en.feetVal = num;
        en.hasFeet = true;
        en.dim = 1;
        en.buf = '';
        en.lastUnitKey = 'ft';
      }
    } else if (unitKey === 'yd') {
      if (num !== null && isFinite(num)) {
        en.ydsVal = num;
        en.hasYds = true;
        en.dim = 1;
        en.buf = '';
        en.lastUnitKey = 'yd';
      }
    } else if (unitKey === 'in') {
      if (en.hasFrac) {
        if (num !== null && isFinite(num) && num > 0) {
          en.fracDen = num;
          en.buf = '';
        }
        en.dim = 1;
        en.lastUnitKey = null;
      } else if (num !== null && isFinite(num)) {
        en.inchVal = num;
        en.hasInch = true;
        en.dim = 1;
        en.buf = '';
        en.lastUnitKey = 'in';
      }
    }

    cState.isNewEntry = true;
    renderCalcBody();
  }

  function pressFractionSlash() {
    clearTransientMessages();
    if (cState.convMode) {
      cState.convMode = false;
      const steps = [8, 16, 32, 64];
      const nextIdx = (steps.indexOf(cState.fracDenom) + 1) % steps.length;
      cState.fracDenom = steps[nextIdx];
      persistState();
      cState.exprLine = `PRECISION: 1/${cState.fracDenom}"`;
      renderCalcBody();
      return;
    }

    if (!cState.entry.active || !cState.entry.buf || cState.entry.hasFrac) return;
    const num = parseFloat(cState.entry.buf);
    if (!isFinite(num)) return;

    cState.entry.hasFrac = true;
    cState.entry.fracNum = num;
    cState.entry.fracDen = 0;
    cState.entry.buf = '';
    cState.entry.dim = 1;
    cState.entry.lastUnitKey = null;
    cState.isNewEntry = true;
    renderCalcBody();
  }

  function pressOperator(op) {
    clearTransientMessages();
    cState.convMode = false;

    const val = commitEntryToCurrent();

    if (cState.pendingOp && cState.accumulator && cState.isNewEntry) {
      const res = computeBinary(cState.accumulator, cState.pendingOp, val);
      if (res.error) {
        cState.errorMsg = res.error;
        renderCalcBody();
        return;
      }
      cState.accumulator = { ...res.q };
      cState.current = { ...res.q };
    } else {
      cState.accumulator = { ...val };
    }

    cState.pendingOp = op;
    cState.exprLine = `${formatQuantity(cState.accumulator)} ${opSymbol(op)}`;
    cState.isNewEntry = false;
    renderCalcBody();
  }

  function pressEquals() {
    clearTransientMessages();
    cState.convMode = false;

    let a, op, b;
    if (cState.pendingOp && cState.accumulator) {
      b = commitEntryToCurrent();
      a = cState.accumulator;
      op = cState.pendingOp;
      cState.lastOp = op;
      cState.lastOperand = { ...b };
      cState.pendingOp = null;
      cState.accumulator = null;
    } else if (cState.lastOp && cState.lastOperand && !cState.entry.active) {
      a = cState.current;
      op = cState.lastOp;
      b = cState.lastOperand;
    } else {
      commitEntryToCurrent();
      cState.isNewEntry = false;
      renderCalcBody();
      return;
    }

    const expr = `${formatQuantity(a)} ${opSymbol(op)} ${formatQuantity(b)}`;
    const res = computeBinary(a, op, b);
    if (res.error) {
      cState.errorMsg = res.error;
      renderCalcBody();
      return;
    }

    cState.current = { ...res.q };
    cState.exprLine = `${expr} =`;
    cState.isNewEntry = true;
    pushTape(expr, res.q);
    renderCalcBody();
  }

  function pressPercent() {
    clearTransientMessages();
    cState.convMode = false;

    const b = commitEntryToCurrent();
    if (b.dim !== 0 || !Number.isFinite(b.value)) {
      cState.errorMsg = 'Enter a percentage number first';
      renderCalcBody();
      return;
    }

    const pct = b.value / 100;
    if (cState.pendingOp && cState.accumulator) {
      const a = cState.accumulator;
      let resQ;
      let expr;
      if (cState.pendingOp === '+' || cState.pendingOp === '-') {
        const delta = a.value * pct;
        const val = cState.pendingOp === '+' ? a.value + delta : a.value - delta;
        resQ = { value: val, dim: a.dim, unitHint: a.unitHint };
        expr = `${formatQuantity(a)} ${opSymbol(cState.pendingOp)} ${fmtNum(b.value, 2)}%`;
      } else if (cState.pendingOp === '*') {
        resQ = { value: a.value * pct, dim: a.dim, unitHint: a.unitHint };
        expr = `${formatQuantity(a)} × ${fmtNum(b.value, 2)}%`;
      } else {
        if (pct === 0) {
          cState.errorMsg = 'Cannot divide by 0%';
          renderCalcBody();
          return;
        }
        resQ = { value: a.value / pct, dim: a.dim, unitHint: a.unitHint };
        expr = `${formatQuantity(a)} ÷ ${fmtNum(b.value, 2)}%`;
      }
      if (!Number.isFinite(resQ.value)) {
        cState.errorMsg = 'Result overflow';
        renderCalcBody();
        return;
      }
      cState.current = resQ;
      cState.accumulator = null;
      cState.pendingOp = null;
      cState.exprLine = `${expr} =`;
      cState.isNewEntry = true;
      pushTape(expr, resQ);
    } else {
      if (!Number.isFinite(pct)) {
        cState.errorMsg = 'Result overflow';
        renderCalcBody();
        return;
      }
      cState.current = { value: pct, dim: 0, unitHint: 'scalar' };
      cState.isNewEntry = true;
    }
    renderCalcBody();
  }

  function pressSignToggle() {
    clearTransientMessages();
    cState.convMode = false;
    if (cState.entry.active) {
      cState.entry.negative = !cState.entry.negative;
    } else {
      cState.current = { ...cState.current, value: -cState.current.value };
    }
    renderCalcBody();
  }

  function pressBackspace() {
    clearTransientMessages();
    cState.convMode = false;
    if (!cState.entry.active) {
      cState.current = { value: 0, dim: 0, unitHint: 'scalar' };
      cState.exprLine = '';
      renderCalcBody();
      return;
    }

    const en = cState.entry;
    if (en.buf.length > 0) {
      en.buf = en.buf.slice(0, -1);
    } else if (en.hasFrac) {
      if (en.fracDen > 0) {
        en.buf = String(en.fracDen).slice(0, -1);
        en.fracDen = 0;
      } else {
        en.hasFrac = false;
        en.buf = String(en.fracNum);
        en.fracNum = 0;
        en.fracDen = 0;
        if (!en.hasFeet && !en.hasInch && !en.hasYds) en.dim = 0;
      }
    } else if (en.hasInch) {
      en.hasInch = false;
      en.buf = String(en.inchVal);
      en.inchVal = 0;
      if (!en.hasFeet && !en.hasYds && !en.hasFrac) en.dim = 0;
    } else if (en.hasFeet) {
      en.hasFeet = false;
      en.buf = String(en.feetVal);
      en.feetVal = 0;
      if (!en.hasInch && !en.hasYds && !en.hasFrac) en.dim = 0;
    } else if (en.hasYds) {
      en.hasYds = false;
      en.buf = String(en.ydsVal);
      en.ydsVal = 0;
      if (!en.hasFeet && !en.hasInch && !en.hasFrac) en.dim = 0;
    } else {
      cState.entry = blankEntry();
    }
    renderCalcBody();
  }

  function pressAllClear() {
    clearTransientMessages();
    const clearAllRegs = cState.convMode;
    cState.convMode = false;

    if (cState.entry.active) {
      cState.entry = blankEntry();
      cState.isNewEntry = false;
      renderCalcBody();
      return;
    }

    cState.current = { value: 0, dim: 0, unitHint: 'scalar' };
    cState.accumulator = null;
    cState.pendingOp = null;
    cState.lastOp = null;
    cState.lastOperand = null;
    cState.exprLine = '';
    cState.isNewEntry = false;

    if (clearAllRegs) {
      cState.reg = {
        rise: null,
        run: null,
        diag: null,
        pitch: null,
        pitchCycle: 0,
        circDiam: null,
        circCycle: 0,
        stairCycle: 0,
        ocLen: null,
        ocCycle: 0
      };
      cState.exprLine = 'ALL REGISTERS CLEARED';
    }
    renderCalcBody();
  }

  // =========================================================================
  // 4. UNIT CONVERSIONS & CONV SHORTCUTS
  // =========================================================================
  function convertDisplayUnit(targetKey) {
    const q = commitEntryToCurrent();
    cState.isNewEntry = false;

    if (q.dim === 1) {
      if (targetKey === 'ft') {
        q.unitHint = q.unitHint === 'ft-in' ? 'dec-ft' : 'ft-in';
      } else if (targetKey === 'dec-ft') {
        q.unitHint = 'dec-ft';
      } else if (targetKey === 'ft-in') {
        q.unitHint = 'ft-in';
      } else if (targetKey === 'in') {
        q.unitHint = 'in';
      } else if (targetKey === 'yd') {
        q.unitHint = 'yd';
      } else if (targetKey === 'm') {
        q.unitHint = 'm';
      } else if (targetKey === 'mm') {
        q.unitHint = 'mm';
      }
    } else if (q.dim === 2) {
      if (targetKey === 'ft' || targetKey === 'sqft') q.unitHint = 'sqft';
      else if (targetKey === 'yd' || targetKey === 'sqyd') q.unitHint = 'sqyd';
      else if (targetKey === 'in' || targetKey === 'sqin') q.unitHint = 'sqin';
      else if (targetKey === 'm' || targetKey === 'sqm') q.unitHint = 'sqm';
    } else if (q.dim === 3) {
      if (targetKey === 'yd' || targetKey === 'cuyd') q.unitHint = 'cuyd';
      else if (targetKey === 'ft' || targetKey === 'cuft') q.unitHint = 'cuft';
      else if (targetKey === 'in' || targetKey === 'cuin') q.unitHint = 'cuin';
      else if (targetKey === 'm' || targetKey === 'cum') q.unitHint = 'cum';
    }

    renderCalcBody();
  }

  function handleConvShortcut(ch) {
    cState.convMode = false;
    const q = commitEntryToCurrent();
    if (!q || !Number.isFinite(q.value)) {
      cState.errorMsg = 'Invalid numeric value';
      renderCalcBody();
      return;
    }

    if (ch === '7') {
      convertDisplayUnit('m');
      return;
    }
    if (ch === '8') {
      if (q.dim === 1) convertDisplayUnit('mm');
      renderCalcBody();
      return;
    }
    if (ch === '9') {
      if (q.value < 0) {
        cState.errorMsg = 'Cannot take √ of negative number';
      } else if (q.dim === 2) {
        const root = Math.sqrt(q.value);
        if (!Number.isFinite(root)) {
          cState.errorMsg = 'Result overflow';
        } else {
          cState.current = { value: root, dim: 1, unitHint: 'ft-in' };
          cState.exprLine = `√(${formatQuantity(q)}) =`;
          pushTape(`√(${formatQuantity(q)})`, cState.current);
        }
      } else if (q.dim === 0) {
        const root = Math.sqrt(q.value);
        if (!Number.isFinite(root)) {
          cState.errorMsg = 'Result overflow';
        } else {
          cState.current = { value: root, dim: 0, unitHint: 'scalar' };
          cState.exprLine = `√(${formatQuantity(q)}) =`;
          pushTape(`√(${formatQuantity(q)})`, cState.current);
        }
      } else {
        cState.errorMsg = '√ works on numbers or SQ FT areas';
      }
      cState.isNewEntry = true;
      renderCalcBody();
      return;
    }
    if (ch === '4') {
      if (q.dim !== 3) {
        cState.errorMsg = 'Compute volume (CU YD) first for weight';
      } else {
        const cy = q.value / CUIN_PER_CUYD;
        const lbsPerCy = cState.weightLbsPerCy;
        const matLabel = getWeightMaterialLabel(lbsPerCy);
        const tons = (cy * lbsPerCy) / 2000;
        if (!Number.isFinite(tons)) {
          cState.errorMsg = 'Result overflow';
        } else {
          cState.exprLine = `${fmtFixed(cy, 2)} CY • ${matLabel} (${fmtNum(lbsPerCy, 0)} lb/CY) =`;
          cState.current = { value: tons, dim: 0, unitHint: 'tons' };
          pushTape(`${matLabel}: ${fmtFixed(cy, 2)} CY (${fmtNum(lbsPerCy, 0)} lb/CY)`, cState.current);
        }
      }
      cState.isNewEntry = false;
      renderCalcBody();
      return;
    }
    if (ch === '5' || ch === '6') {
      const pct = ch === '5' ? 5 : 10;
      const mult = 1 + pct / 100;
      const expr = `${formatQuantity(q)} + ${pct}%`;
      cState.current = { value: q.value * mult, dim: q.dim, unitHint: q.unitHint };
      cState.exprLine = `${expr} =`;
      pushTape(expr, cState.current);
      cState.isNewEntry = true;
      renderCalcBody();
      return;
    }
    if (ch === '0') {
      if (q.dim === 3 && q.value > 0) {
        const cy = q.value / CUIN_PER_CUYD;
        addPourItemToTally(`Keypad Calc (${cState.exprLine.replace(/=$/, '').trim() || 'Volume'})`, cy);
        toast(`Added ${fmtFixed(cy, 2)} CY to Pour Tally`, false);
      } else {
        cState.errorMsg = 'Compute a CU YD volume first';
      }
      renderCalcBody();
      return;
    }

    renderCalcBody();
  }

  // =========================================================================
  // 5. CONSTRUCTION SPECIALTY KEYS: RIGHT TRIANGLE, CIRCLE, STAIRS, O.C.
  // =========================================================================
  function toInchesAssumingFeetIfBare(q) {
    if (q.dim === 1) return q.value;
    if (q.dim === 0) return q.value * IN_PER_FT;
    return null;
  }

  function pressTriangleKey(key) {
    clearTransientMessages();
    const isConv = cState.convMode;
    cState.convMode = false;

    const q = commitEntryToCurrent();
    const r = cState.reg;

    if (isConv && key === 'pitch') {
      if (cState.isNewEntry || q.value !== 0) {
        r.pitch = (q.value / 100) * 12;
        r.pitchCycle = 2;
        r.diag = null;
        if (r.rise !== null && r.run !== null) r.rise = null;
        cState.current = { value: q.value, dim: 0, unitHint: 'pct' };
        cState.exprLine = `PITCH = ${fmtFixed(q.value, 2)}% (${fmtFixed(r.pitch, 2)}"/ft)`;
        cState.isNewEntry = false;
        renderCalcBody();
        return;
      }
    }
    if (isConv && key === 'diag') {
      if (cState.isNewEntry || q.value !== 0) {
        if (!isFinite(q.value) || q.value <= 0 || q.value >= 90) {
          cState.errorMsg = 'Angle must be between 0° and 90°';
          renderCalcBody();
          return;
        }
        const rad = (q.value * Math.PI) / 180;
        if (!isFinite(rad) || Math.abs(Math.cos(rad)) < 1e-6) {
          cState.errorMsg = 'Angle must be between 0° and 90°';
          renderCalcBody();
          return;
        }
        r.pitch = Math.tan(rad) * 12;
        r.pitchCycle = 1;
        r.diag = null;
        if (r.rise !== null && r.run !== null) r.rise = null;
        cState.current = { value: q.value, dim: 0, unitHint: 'deg' };
        cState.exprLine = `ANGLE = ${fmtFixed(q.value, 2)}° (${fmtFixed(r.pitch, 2)}"/ft)`;
        cState.isNewEntry = false;
        renderCalcBody();
        return;
      }
    }

    if (cState.isNewEntry) {
      if (key === 'pitch') {
        const pitchVal = q.value;
        r.pitch = pitchVal;
        r.pitchCycle = 0;
        r.diag = null;
        if (r.rise !== null && r.run !== null) r.rise = null;
        cState.current = { value: pitchVal, dim: 0, unitHint: 'pitch' };
        cState.exprLine = `PITCH = ${fmtFixed(pitchVal, 2)}"/ft`;
        cState.isNewEntry = false;
        renderCalcBody();
        return;
      }

      const inches = toInchesAssumingFeetIfBare(q);
      if (inches === null || inches <= 0) {
        cState.errorMsg = `Enter a positive length for ${key.toUpperCase()}`;
        renderCalcBody();
        return;
      }

      r[key] = inches;
      if (key === 'rise') {
        r.diag = null;
        if (r.run !== null && r.pitch !== null) r.pitch = null;
      } else if (key === 'run') {
        r.diag = null;
        if (r.rise !== null && r.pitch !== null) r.pitch = null;
      } else if (key === 'diag') {
        r.pitch = null;
        if (r.rise !== null && r.run !== null) r.rise = null;
      }

      cState.current = { value: inches, dim: 1, unitHint: q.dim === 1 ? q.unitHint : 'ft-in' };
      cState.exprLine = `${key.toUpperCase()} = ${formatInchesToFtIn(inches)}`;
      cState.isNewEntry = false;
      renderCalcBody();
      return;
    }

    let solved = null;
    if (key === 'diag') {
      if (r.rise !== null && r.run !== null) {
        solved = Math.hypot(r.rise, r.run);
      } else if (r.run !== null && r.pitch !== null) {
        const rise = r.run * (r.pitch / 12);
        r.rise = rise;
        solved = Math.hypot(rise, r.run);
      } else if (r.rise !== null && r.pitch !== null && Math.abs(r.pitch) > 1e-9) {
        const run = r.rise / (r.pitch / 12);
        r.run = run;
        solved = Math.hypot(r.rise, run);
      }
      if (solved !== null) {
        r.diag = solved;
        cState.current = { value: solved, dim: 1, unitHint: 'ft-in' };
        cState.exprLine = `DIAG (Square-Up)`;
        pushTape(`Diag (R:${formatInchesToFtIn(r.rise)} × Run:${formatInchesToFtIn(r.run)})`, cState.current);
      } else {
        cState.errorMsg = 'Enter any 2: Rise, Run, or Pitch first';
      }
    } else if (key === 'rise') {
      if (r.run !== null && r.pitch !== null) {
        solved = r.run * (r.pitch / 12);
      } else if (r.diag !== null && r.run !== null) {
        if (r.diag <= r.run) {
          cState.errorMsg = 'Diag must be longer than Run';
          renderCalcBody();
          return;
        }
        solved = Math.sqrt(r.diag * r.diag - r.run * r.run);
      } else if (r.diag !== null && r.pitch !== null) {
        const slope = r.pitch / 12;
        solved = r.diag * (slope / Math.hypot(1, slope));
      }
      if (solved !== null) {
        r.rise = solved;
        cState.current = { value: solved, dim: 1, unitHint: 'ft-in' };
        cState.exprLine = `RISE / DROP`;
        pushTape(`Rise / Drop`, cState.current);
      } else {
        cState.errorMsg = 'Enter Run + Pitch, or Diag + Run first';
      }
    } else if (key === 'run') {
      if (r.rise !== null && r.pitch !== null && Math.abs(r.pitch) > 1e-9) {
        solved = r.rise / (r.pitch / 12);
      } else if (r.diag !== null && r.rise !== null) {
        if (Math.abs(r.diag) <= Math.abs(r.rise)) {
          cState.errorMsg = 'Diag must be longer than Rise';
          renderCalcBody();
          return;
        }
        solved = Math.sqrt(r.diag * r.diag - r.rise * r.rise);
      } else if (r.diag !== null && r.pitch !== null) {
        const slope = r.pitch / 12;
        solved = r.diag / Math.hypot(1, slope);
      }
      if (solved !== null) {
        r.run = solved;
        cState.current = { value: solved, dim: 1, unitHint: 'ft-in' };
        cState.exprLine = `RUN`;
        pushTape(`Run`, cState.current);
      } else {
        cState.errorMsg = 'Enter Rise + Pitch, or Diag + Rise first';
      }
    } else if (key === 'pitch') {
      let pitchInPerFt = r.pitch;
      if (r.rise !== null && r.run !== null && Math.abs(r.run) > 1e-9) {
        pitchInPerFt = (r.rise / r.run) * 12;
        r.pitch = pitchInPerFt;
      } else if (r.diag !== null && r.rise !== null && Math.abs(r.diag) > Math.abs(r.rise)) {
        r.run = Math.sqrt(r.diag * r.diag - r.rise * r.rise);
        pitchInPerFt = (r.rise / r.run) * 12;
        r.pitch = pitchInPerFt;
      } else if (r.diag !== null && r.run !== null && Math.abs(r.diag) > Math.abs(r.run) && Math.abs(r.run) > 1e-9) {
        r.rise = Math.sqrt(r.diag * r.diag - r.run * r.run);
        pitchInPerFt = (r.rise / r.run) * 12;
        r.pitch = pitchInPerFt;
      }
      if (pitchInPerFt !== null) {
        const deg = (Math.atan(pitchInPerFt / 12) * 180) / Math.PI;
        const pct = (pitchInPerFt / 12) * 100;
        const mode = r.pitchCycle % 3;
        r.pitchCycle += 1;
        if (mode === 0) {
          cState.current = { value: pitchInPerFt, dim: 0, unitHint: 'pitch' };
          cState.exprLine = `PITCH (${fmtFixed(pct, 2)}% • ${fmtFixed(deg, 1)}°)`;
        } else if (mode === 1) {
          cState.current = { value: pct, dim: 0, unitHint: 'pct' };
          cState.exprLine = `GRADE % (${fmtFixed(pitchInPerFt, 2)}"/ft • ${fmtFixed(deg, 1)}°)`;
        } else {
          cState.current = { value: deg, dim: 0, unitHint: 'deg' };
          cState.exprLine = `SLOPE ANGLE (${fmtFixed(pct, 2)}% • ${fmtFixed(pitchInPerFt, 2)}"/ft)`;
        }
      } else {
        cState.errorMsg = 'Enter Rise + Run first';
      }
    }

    renderCalcBody();
  }

  function pressCircleKey() {
    clearTransientMessages();
    cState.convMode = false;
    const q = commitEntryToCurrent();
    const r = cState.reg;

   if (cState.isNewEntry && q.value > 0) {
      if (q.dim > 1) {
        cState.errorMsg = 'Enter a linear diameter (in or ft)';
        renderCalcBody();
        return;
      }
      r.circDiam = q.value;
      r.circCycle = 0;
      cState.isNewEntry = false;
    }

    if (!r.circDiam || r.circDiam <= 0) {
      cState.errorMsg = 'Enter diameter first (e.g. 24 then Circ)';
      renderCalcBody();
      return;
    }

    const d = r.circDiam;
    const rad = d / 2;
    const areaSqIn = Math.PI * rad * rad;
    const circIn = Math.PI * d;
    const step = r.circCycle % 4;
    r.circCycle += 1;

    if (step === 0) {
      cState.current = { value: areaSqIn, dim: 2, unitHint: 'sqft' };
      cState.exprLine = `CIRCLE AREA (Ø ${formatInchesOnly(d)})`;
      pushTape(`Circle Area Ø${formatInchesOnly(d)}`, cState.current);
    } else if (step === 1) {
      cState.current = { value: circIn, dim: 1, unitHint: 'ft-in' };
      cState.exprLine = `CIRCUMFERENCE (Ø ${formatInchesOnly(d)})`;
    } else if (step === 2) {
      cState.current = { value: rad, dim: 1, unitHint: 'ft-in' };
      cState.exprLine = `RADIUS (Ø ${formatInchesOnly(d)})`;
    } else {
      cState.current = { value: d, dim: 1, unitHint: 'ft-in' };
      cState.exprLine = `DIAMETER`;
    }

    renderCalcBody();
  }

  function pressStairKey() {
    clearTransientMessages();
    cState.convMode = false;
    const q = commitEntryToCurrent();
    const r = cState.reg;

    if (cState.isNewEntry && q.value > 0) {
      const inches = toInchesAssumingFeetIfBare(q);
      if (inches > 0) {
        r.rise = inches;
        r.stairCycle = 0;
        cState.isNewEntry = false;
      }
    }

    if (!r.rise || r.rise <= 0) {
      cState.errorMsg = 'Enter total Rise first, then tap Stair';
      renderCalcBody();
      return;
    }

    const targetRiser = 7.0;
    const risers = Math.max(1, Math.ceil(r.rise / targetRiser));
    const riserHt = r.rise / risers;
    const treads = Math.max(1, risers - 1);
    const treadDepth = r.run && r.run > 0 ? r.run / treads : 11.0;
    const totalRun = treads * treadDepth;
    const stringer = Math.hypot(r.rise, totalRun);
    const angle = (Math.atan2(r.rise, totalRun) * 180) / Math.PI;

    const step = r.stairCycle % 7;
    r.stairCycle += 1;

    const steps = [
      { expr: `STAIRS: # OF RISERS (Total ${formatInchesToFtIn(r.rise)})`, q: { value: risers, dim: 0, unitHint: 'scalar' } },
      { expr: `STAIRS: RISER HEIGHT (${risers} risers)`, q: { value: riserHt, dim: 1, unitHint: 'in' } },
      { expr: `STAIRS: # OF TREADS`, q: { value: treads, dim: 0, unitHint: 'scalar' } },
      { expr: `STAIRS: TREAD DEPTH`, q: { value: treadDepth, dim: 1, unitHint: 'in' } },
      { expr: `STAIRS: TOTAL RUN`, q: { value: totalRun, dim: 1, unitHint: 'ft-in' } },
      { expr: `STAIRS: STRINGER LENGTH`, q: { value: stringer, dim: 1, unitHint: 'ft-in' } },
      { expr: `STAIRS: INCLINE ANGLE`, q: { value: angle, dim: 0, unitHint: 'deg' } }
    ];

    const item = steps[step];
    cState.current = item.q;
    cState.exprLine = item.expr;
    renderCalcBody();
  }

  function pressOCSpacingKey() {
    clearTransientMessages();
    const isConv = cState.convMode;
    cState.convMode = false;
    const q = commitEntryToCurrent();
    const r = cState.reg;

    if (isConv) {
      if (cState.isNewEntry && q.value > 0) {
        cState.ocInches = q.value;
        persistState();
        cState.exprLine = `O.C. SPACING = ${formatInchesOnly(cState.ocInches)}`;
        cState.isNewEntry = false;
      } else {
        const presets = [12, 16, 18, 24];
        const idx = presets.indexOf(cState.ocInches);
        cState.ocInches = presets[(idx + 1) % presets.length];
        persistState();
        cState.exprLine = `O.C. SPACING = ${cState.ocInches}"`;
      }
      renderCalcBody();
      return;
    }

    if (cState.isNewEntry && q.value > 0) {
      const inches = toInchesAssumingFeetIfBare(q);
      if (inches > 0) {
        r.ocLen = inches;
        r.ocCycle = 0;
        cState.isNewEntry = false;
      }
    }

    if (!r.ocLen || r.ocLen <= 0) {
      cState.errorMsg = 'Enter a length first (e.g. 40 Ft then O.C.)';
      renderCalcBody();
      return;
    }

    const len = r.ocLen;
    const oc = cState.ocInches;
    const spaces = Math.max(1, Math.ceil(len / oc));
    const pieces = spaces + 1;
    const evenSpacing = len / spaces;
    const fullSpaces = Math.floor(len / oc);
    const rem = len - fullSpaces * oc;

    const step = r.ocCycle % 3;
    r.ocCycle += 1;

    if (step === 0) {
      cState.current = { value: pieces, dim: 0, unitHint: 'scalar' };
      cState.exprLine = `PIECES @ ${formatInchesOnly(oc)} O.C. (${formatInchesToFtIn(len)})`;
      pushTape(`Pieces in ${formatInchesToFtIn(len)} @ ${formatInchesOnly(oc)} O.C.`, cState.current);
    } else if (step === 1) {
      cState.current = { value: evenSpacing, dim: 1, unitHint: 'in' };
      cState.exprLine = `EVEN SPACING (${spaces} equal bays)`;
    } else {
      cState.current = { value: rem, dim: 1, unitHint: 'in' };
      cState.exprLine = `REMAINDER (${fullSpaces} full @ ${formatInchesOnly(oc)})`;
    }
    renderCalcBody();
  }

  function pressMemAdd() {
    clearTransientMessages();
    const isSub = cState.convMode;
    cState.convMode = false;
    const q = commitEntryToCurrent();
    if (!q || !Number.isFinite(q.value)) {
      cState.errorMsg = 'Invalid numeric value';
      renderCalcBody();
      return;
    }

    const delta = isSub ? -q.value : q.value;
    if (!cState.memory) {
      cState.memory = { value: delta, dim: q.dim, unitHint: q.unitHint };
    } else if (cState.memory.dim === q.dim) {
      const nextVal = cState.memory.value + delta;
      if (!Number.isFinite(nextVal)) {
        cState.errorMsg = 'Memory overflow';
        renderCalcBody();
        return;
      }
      cState.memory = { ...cState.memory, value: nextVal };
    } else {
      cState.memory = { value: delta, dim: q.dim, unitHint: q.unitHint };
    }

    cState.exprLine = `${isSub ? 'M−' : 'M+'}: ${formatQuantity(cState.memory)}`;
    cState.isNewEntry = false;
    persistState();
    renderCalcBody();
  }

  function pressMemRecall() {
    clearTransientMessages();
    if (cState.convMode) {
      cState.convMode = false;
      cState.memory = null;
      cState.exprLine = 'MEMORY CLEARED';
      persistState();
      renderCalcBody();
      return;
    }

    if (!cState.memory) {
      cState.exprLine = 'MEMORY EMPTY';
      renderCalcBody();
      return;
    }

    cState.entry = blankEntry();
    cState.current = { ...cState.memory };
    cState.isNewEntry = true;
    cState.exprLine = 'RECALLED MEMORY';
    renderCalcBody();
  }

  // =========================================================================
  // 6. COMMERCIAL CONCRETE POUR TALLY
  // =========================================================================
  function addPourItemToTally(label, cy) {
    if (!isFinite(cy) || cy <= 0) return;
    cState.pourTally.unshift({
      id: `pour_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      label: label || 'Concrete Pour',
      netCy: cy,
      orderCy: cy
    });
    if (cState.pourTally.length > MAX_POUR_TALLY) {
      cState.pourTally.length = MAX_POUR_TALLY;
    }
    persistState();
  }

  function copyPourTallySummary() {
    if (!cState.pourTally.length) return;
    const totalCy = cState.pourTally.reduce((s, x) => s + (x.netCy ?? x.orderCy ?? 0), 0);
    const lines = [
      'ACT Concrete Pour Takeoff:',
      ...cState.pourTally.map((p) => `- ${p.label}: ${(p.netCy ?? p.orderCy ?? 0).toFixed(2)} CY`),
      `Total: ${totalCy.toFixed(2)} CY`
    ];
    const text = lines.join('\n');

    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(
        () => toast('Pour summary copied to clipboard!', false),
        () => fallbackCopy(text)
      );
    } else {
      fallbackCopy(text);
    }
  }

  function fallbackCopy(text) {
    let ta = null;
    try {
      ta = document.createElement('textarea');
      ta.value = text;
      ta.readOnly = true;
      ta.setAttribute('aria-hidden', 'true');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '-9999px';
      ta.style.fontSize = '16px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      ta.remove();
      toast(ok ? 'Pour summary copied!' : 'Could not copy automatically.', !ok);
    } catch {
      if (ta) try { ta.remove(); } catch {}
      toast('Could not copy automatically.', true);
    }
  }

  // =========================================================================
  // 7. CALCULATOR SETTINGS MODAL (MATERIAL WEIGHT, PRECISION, DEFAULT O.C.)
  // =========================================================================
  function ensureSettingsModal() {
    let modal = document.getElementById('actCalcSettingsModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'actCalcSettingsModal';
    modal.className =
      'hidden fixed inset-0 z-[90] bg-slate-950/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4';
    modal.innerHTML = `
      <div class="w-full max-w-sm rounded-t-3xl sm:rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl overflow-hidden text-slate-100">
        <div class="flex items-center justify-between px-4 py-3 border-b border-slate-800">
          <div>
            <h3 class="text-sm font-extrabold text-white">Calculator Settings</h3>
            <p class="text-[11px] text-slate-400">Saved offline on this device</p>
          </div>
          <button id="actCalcSettingsCloseBtn" type="button"
            class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-lg leading-none text-slate-300">&times;</button>
        </div>
        <div id="actCalcSettingsBody" class="p-4 space-y-4 text-xs max-h-[82dvh] overflow-y-auto custom-scroll"></div>
      </div>
    `;
    document.body.appendChild(modal);

    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.add('hidden');
    });
    document.getElementById('actCalcSettingsCloseBtn').onclick = () => modal.classList.add('hidden');
    return modal;
  }

  function openSettingsModal() {
    const modal = ensureSettingsModal();
    renderSettingsModalBody();
    modal.classList.remove('hidden');
  }

  function renderSettingsModalBody() {
    const body = document.getElementById('actCalcSettingsBody');
    if (!body) return;

    const curWt = cState.weightLbsPerCy;
    const curFrac = cState.fracDenom;
    const curOc = cState.ocInches;

    body.innerHTML = `
      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <label for="actCalcSetWeight" class="font-bold text-slate-200">Material Weight (lbs / CY)</label>
          <span class="text-[10px] font-mono text-emerald-400">Default: 3,200 (Base Rock)</span>
        </div>
        <input id="actCalcSetWeight" type="text" inputmode="decimal" value="${esc(curWt)}"
          class="w-full h-10 px-3 rounded-lg bg-slate-950 border border-slate-700 text-sm font-mono font-extrabold text-white focus:outline-none focus:border-sky-500" />
        <div class="grid grid-cols-2 gap-1.5 pt-0.5">
          ${WEIGHT_PRESETS.map(
            (p) => `
              <button type="button" data-wt-preset="${p.lbs}"
                class="h-8 px-2 rounded-lg border text-[11px] font-bold flex items-center justify-between gap-1 transition ${
                  Number(curWt) === p.lbs
                    ? 'bg-sky-500/20 text-sky-300 border-sky-400/60'
                    : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-600'
                }">
                <span class="truncate">${esc(p.label)}</span>
                <span class="font-mono shrink-0">${p.lbs.toLocaleString()}</span>
              </button>`
          ).join('')}
        </div>
      </div>

      <div class="space-y-2 pt-3 border-t border-slate-800">
        <label class="block font-bold text-slate-200">Fraction Precision</label>
        <div class="grid grid-cols-4 gap-1.5">
          ${[8, 16, 32, 64]
            .map(
              (d) => `
                <button type="button" data-frac-opt="${d}"
                  class="h-8 rounded-lg border font-mono text-xs font-bold transition ${
                    curFrac === d
                      ? 'bg-sky-500 text-slate-950 border-sky-400'
                      : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-600'
                  }">
                  1/${d}"
                </button>`
            )
            .join('')}
        </div>
      </div>

      <div class="space-y-2 pt-3 border-t border-slate-800">
        <label for="actCalcSetOc" class="block font-bold text-slate-200">Default O.C. Spacing (inches)</label>
        <div class="flex items-center gap-1.5">
          <input id="actCalcSetOc" type="text" inputmode="decimal" value="${esc(curOc)}"
            class="w-20 h-8 px-2 rounded-lg bg-slate-950 border border-slate-700 text-xs font-mono font-bold text-white text-center" />
          <div class="flex-1 grid grid-cols-4 gap-1">
            ${[12, 16, 18, 24]
              .map(
                (v) => `
                  <button type="button" data-oc-opt="${v}"
                    class="h-8 rounded-lg border font-mono text-xs font-bold transition ${
                      Number(curOc) === v
                        ? 'bg-sky-500 text-slate-950 border-sky-400'
                        : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-600'
                    }">
                    ${v}"
                  </button>`
              )
              .join('')}
          </div>
        </div>
      </div>

      <div class="flex items-center gap-2 pt-3 border-t border-slate-800">
        <button id="actCalcSetResetBtn" type="button"
          class="px-3 h-10 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-300">
          Reset
        </button>
        <button id="actCalcSetSaveBtn" type="button"
          class="flex-1 h-10 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold">
          Save Settings
        </button>
      </div>
    `;

    body.querySelectorAll('[data-wt-preset]').forEach((btn) => {
      btn.onclick = () => {
        const val = btn.getAttribute('data-wt-preset');
        const inp = document.getElementById('actCalcSetWeight');
        if (inp) inp.value = val;
        cState.weightLbsPerCy = Number(val);
        renderSettingsModalBody();
      };
    });

    body.querySelectorAll('[data-frac-opt]').forEach((btn) => {
      btn.onclick = () => {
        cState.fracDenom = Number(btn.getAttribute('data-frac-opt'));
        renderSettingsModalBody();
      };
    });

    body.querySelectorAll('[data-oc-opt]').forEach((btn) => {
      btn.onclick = () => {
        const val = Number(btn.getAttribute('data-oc-opt'));
        cState.ocInches = val;
        const inp = document.getElementById('actCalcSetOc');
        if (inp) inp.value = String(val);
        renderSettingsModalBody();
      };
    });

    document.getElementById('actCalcSetResetBtn').onclick = () => {
      cState.weightLbsPerCy = DEFAULT_WEIGHT_LBS_PER_CY;
      cState.fracDenom = 16;
      cState.ocInches = 16;
      persistState();
      renderSettingsModalBody();
      renderCalcBody();
      toast('Calculator defaults restored (Base Rock — 3,200 lb/CY)', false);
    };

    document.getElementById('actCalcSetSaveBtn').onclick = () => {
      const wtRaw = parseFloat(String(document.getElementById('actCalcSetWeight')?.value || '').replace(/,/g, ''));
      const ocRaw = parseFloat(String(document.getElementById('actCalcSetOc')?.value || '').replace(/,/g, ''));

      if (!isFinite(wtRaw) || wtRaw <= 0) {
        toast('Enter a valid material weight (lbs / CY)', true);
        return;
      }
      cState.weightLbsPerCy = Math.round(wtRaw);
      if (isFinite(ocRaw) && ocRaw > 0) {
        cState.ocInches = ocRaw;
      }
      persistState();
      document.getElementById('actCalcSettingsModal')?.classList.add('hidden');
      renderCalcBody();
      const matLabel = getWeightMaterialLabel(cState.weightLbsPerCy);
      toast(`Material weight: ${matLabel} (${fmtNum(cState.weightLbsPerCy, 0)} lb/CY)`, false);
    };
  }

  // =========================================================================
  // 8. RESPONSIVE STYLES & DOM INJECTION (SIDE MENU + VIEW)
  // =========================================================================
  function injectCalcStyles() {
    if (document.getElementById('actCalcStyles')) return;
    const style = document.createElement('style');
    style.id = 'actCalcStyles';
    style.textContent = `
      .act-calc-shell {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 8px;
        flex: 1 1 0%;
        min-height: 0;
        width: 100%;
        max-width: 28rem;
        margin: 0 auto;
      }
      .act-calc-lcd {
        flex: 0 0 auto;
      }
      .act-calc-fn-grid {
        flex: 3 1 0%;
        min-height: 0;
        display: grid;
        grid-template-columns: repeat(5, minmax(0, 1fr));
        grid-template-rows: repeat(3, minmax(0, 1fr));
        gap: 6px;
      }
      .act-calc-num-grid {
        flex: 4 1 0%;
        min-height: 0;
        display: grid;
        grid-template-columns: repeat(5, minmax(0, 1fr));
        grid-template-rows: repeat(4, minmax(0, 1fr));
        gap: 6px;
      }

      /* Clean 2-Column Split-Screen Layout on Phone Landscape */
      @media (orientation: landscape) and (max-height: 540px) and (min-width: 568px) {
        #actCalcTabsBar {
          padding-top: 4px !important;
          padding-bottom: 4px !important;
        }
        #actCalcTabsBar .act-calc-tabs-row {
          max-width: 100% !important;
        }
        #actCalcTabsBar button {
          height: 28px !important;
        }
        .act-calc-shell {
          display: grid !important;
          grid-template-columns: 1.05fr 1fr;
          grid-template-rows: auto 1fr;
          gap: 6px 8px;
          padding: 6px 8px;
          max-width: 100% !important;
        }
        .act-calc-lcd {
          grid-column: 1;
          grid-row: 1;
          padding: 6px 10px !important;
        }
        .act-calc-lcd-val {
          font-size: 1.6rem !important;
          line-height: 1.15 !important;
          padding-top: 0 !important;
          padding-bottom: 0 !important;
        }
        .act-calc-fn-grid {
          grid-column: 1;
          grid-row: 2;
          gap: 4px;
        }
        .act-calc-num-grid {
          grid-column: 2;
          grid-row: 1 / -1;
          gap: 4px;
        }
        .act-calc-shell [data-k] .act-calc-k-sub {
          font-size: 8.5px !important;
          margin-bottom: 1px !important;
        }
        .act-calc-shell [data-k] .act-calc-k-main {
          font-size: 13px !important;
        }
        .act-calc-scroll-inner {
          max-width: 42rem !important;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function ensureMenuButton() {
    let btn = document.getElementById('menuFeatCalc');
    if (btn) return btn;

    const anchor =
      document.getElementById('menuFeatCalendar') ||
      document.getElementById('menuFeatBlueprints') ||
      document.getElementById('menuFeatReceipts');
    if (!anchor || !anchor.parentNode) return null;

    btn = document.createElement('button');
    btn.id = 'menuFeatCalc';
    btn.type = 'button';
    btn.className =
      'w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-xs font-semibold text-slate-300 hover:bg-slate-800 hover:text-white transition';
    btn.innerHTML = `
      <span class="flex items-center gap-2.5 min-w-0">
        <span class="text-base leading-none">🧮</span>
        <span class="truncate">Construction Calc</span>
      </span>
      <span class="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 text-[10px] font-mono">Offline</span>
    `;
    btn.addEventListener('click', () => {
      if (typeof window.selectMenuFeature === 'function') {
        window.selectMenuFeature('calc');
      } else {
        openCalcView();
      }
    });

    anchor.parentNode.insertBefore(btn, anchor.nextSibling);
    return btn;
  }

  function positionCalcSection() {
    const view = document.getElementById('viewConstructionCalc');
    const header = document.querySelector('body > header');
    if (!view) return;
    const topPx = header ? Math.round(header.getBoundingClientRect().height) : 52;
    view.style.top = `${topPx}px`;
  }

  function ensureCalcView() {
    injectCalcStyles();
    let view = document.getElementById('viewConstructionCalc');
    if (view) return view;

    const host = document.getElementById('viewOtherModule') || document.body;
    view = document.createElement('div');
    view.id = 'viewConstructionCalc';
    view.className =
      'hidden fixed inset-x-0 bottom-0 z-30 bg-slate-950 text-slate-100 flex flex-col overflow-hidden';
    view.style.paddingBottom = 'env(safe-area-inset-bottom, 0px)';
    view.innerHTML = `
      <div id="actCalcTabsBar" class="shrink-0 bg-slate-900 border-b border-slate-800 px-2.5 py-1.5"></div>
      <div id="actCalcContent" class="flex-1 min-h-0 flex flex-col overflow-hidden"></div>
    `;
    host.appendChild(view);

    window.addEventListener('resize', () => {
      if (cState.isOpen) positionCalcSection();
    });

    if (host.id === 'viewOtherModule' && !cState.otherObserver) {
      cState.otherObserver = new MutationObserver(() => {
        if (host.classList.contains('hidden') && cState.isOpen) {
          closeCalcView();
        }
      });
      cState.otherObserver.observe(host, { attributes: true, attributeFilter: ['class'] });
    }

    return view;
  }

  // =========================================================================
  // 9. RENDERING: TABS, DIMENSIONAL KEYPAD, CONCRETE TOOLS & TAPE
  // =========================================================================
  function renderTabsBar() {
    const bar = document.getElementById('actCalcTabsBar');
    if (!bar) return;

    const pourCount = cState.pourTally.length;
    const tapeCount = cState.tape.length;
    const matLabel = getWeightMaterialLabel(cState.weightLbsPerCy);

    const tabBtn = (key, label) => {
      const on = cState.activeTab === key;
      return `
        <button type="button" data-calc-tab="${key}"
          class="flex-1 h-8 rounded-lg text-xs font-extrabold transition ${
            on ? 'bg-sky-500 text-slate-950 shadow-sm' : 'text-slate-300 hover:text-white'
          }">
          ${label}
        </button>
      `;
    };

    bar.innerHTML = `
      <div class="act-calc-tabs-row max-w-md mx-auto flex items-center gap-1.5">
        <div class="flex-1 grid grid-cols-4 gap-1 p-0.5 rounded-lg bg-slate-950 border border-slate-800">
          ${tabBtn('keypad', 'Calc')}
          ${tabBtn('concrete', `Concrete${pourCount ? ` (${pourCount})` : ''}`)}
          ${tabBtn('hilti', 'Hilti')}
          ${tabBtn('tape', `Tape${tapeCount ? ` (${tapeCount})` : ''}`)}
        </div>
        <button id="actCalcSettingsBtn" type="button" title="Calculator Settings (${esc(matLabel)} — ${fmtNum(cState.weightLbsPerCy, 0)} lb/CY)"
          class="w-9 h-9 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-sm font-bold flex items-center justify-center shrink-0 transition">
          ⚙
        </button>
      </div>
    `;

    bar.querySelectorAll('[data-calc-tab]').forEach((btn) => {
      btn.onclick = () => {
        cState.activeTab = btn.getAttribute('data-calc-tab');
        cState.convMode = false;
        renderCalcBody();
      };
    });

    const setBtn = document.getElementById('actCalcSettingsBtn');
    if (setBtn) setBtn.onclick = openSettingsModal;
  }

  function renderCalcBody() {
    renderTabsBar();
    const wrap = document.getElementById('actCalcContent');
    if (!wrap) return;

    if (cState.activeTab === 'keypad') {
      renderKeypadTab(wrap);
    } else if (cState.activeTab === 'concrete') {
      renderConcreteTab(wrap);
    } else if (cState.activeTab === 'hilti') {
      renderHiltiTab(wrap);
    } else {
      renderTapeTab(wrap);
    }
  }

  function renderKeypadTab(wrap) {
    const displayText = formatEntryLive(cState.entry);
    const convActive = cState.convMode;

    const keyBtn = (
      action,
      main,
      sub = '',
      cls = 'bg-slate-800 hover:bg-slate-700 text-white border-slate-700',
      span2 = false,
      inheritSubColor = false
    ) => {
      const subCls = inheritSubColor
        ? 'opacity-85 font-bold'
        : convActive && sub
        ? 'text-amber-300 font-extrabold'
        : 'text-slate-400 font-semibold';
      return `
        <button type="button" data-k="${action}" style="touch-action:manipulation;"
          class="${span2 ? 'col-span-2 ' : ''}relative rounded-lg border flex flex-col items-center justify-center leading-none select-none active:scale-[0.97] transition ${cls}">
          ${sub ? `<span class="act-calc-k-sub text-[9px] leading-none mb-0.5 ${subCls}">${sub}</span>` : ''}
          <span class="act-calc-k-main text-sm sm:text-base font-extrabold leading-tight">${main}</span>
        </button>
      `;
    };

    wrap.innerHTML = `
      <div class="act-calc-shell">
        <!-- Clean LCD Readout Panel -->
        <div class="act-calc-lcd rounded-xl bg-slate-900 border border-slate-700 px-3 py-2.5 flex flex-col justify-between gap-1">
          <div class="flex items-center justify-between gap-2 min-h-[16px]">
            <span class="text-[11px] font-mono text-slate-400 truncate">${esc(cState.exprLine || ' ')}</span>
            ${
              cState.errorMsg
                ? `<span class="text-[10px] font-bold text-rose-400 shrink-0">${esc(cState.errorMsg)}</span>`
                : ''
            }
          </div>

          <div class="act-calc-lcd-val text-right font-mono text-3xl sm:text-4xl font-extrabold text-white tracking-tight truncate py-0.5">
            ${esc(displayText)}
          </div>
        </div>

        <!-- Specialty, Memory & Dimensional Unit Keys (5x3) -->
        <div class="act-calc-fn-grid">
          ${keyBtn('conv', 'Conv', '', convActive ? 'bg-amber-500 text-slate-950 border-amber-400' : 'bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border-amber-500/40')}
          ${keyBtn('pitch', 'Pitch', '% Grade', 'bg-slate-900 hover:bg-slate-800 text-indigo-300 border-slate-700')}
          ${keyBtn('rise', 'Rise', 'Drop', 'bg-slate-900 hover:bg-slate-800 text-indigo-300 border-slate-700')}
          ${keyBtn('run', 'Run', 'Len', 'bg-slate-900 hover:bg-slate-800 text-indigo-300 border-slate-700')}
          ${keyBtn('diag', 'Diag', 'Angle°', 'bg-slate-900 hover:bg-slate-800 text-indigo-300 border-slate-700')}

          ${keyBtn('circ', 'Circ', 'Pier', 'bg-slate-900 hover:bg-slate-800 text-sky-300 border-slate-700')}
          ${keyBtn('stair', 'Stair', '7"/11"', 'bg-slate-900 hover:bg-slate-800 text-sky-300 border-slate-700')}
          ${keyBtn('oc', 'O.C.', 'Set O.C.', 'bg-slate-900 hover:bg-slate-800 text-sky-300 border-slate-700')}
          ${keyBtn('mplus', 'M+', 'M−', 'bg-slate-900 hover:bg-slate-800 text-slate-200 border-slate-700')}
          ${keyBtn('rcl', 'Rcl', 'MC', 'bg-slate-900 hover:bg-slate-800 text-slate-200 border-slate-700')}

          ${keyBtn('yd', 'Yds', 'CU YD', 'bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border-emerald-500/40')}
          ${keyBtn('ft', 'Feet', 'Dec Ft', 'bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border-emerald-500/40')}
          ${keyBtn('in', 'Inch', 'In Only', 'bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border-emerald-500/40')}
          ${keyBtn('frac', '/', '1/' + cState.fracDenom, 'bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border-emerald-500/40')}
          ${keyBtn('ac', cState.entry.active ? 'CE' : 'AC', 'Clr All', 'bg-rose-600 hover:bg-rose-500 text-white border-rose-500', false, true)}
        </div>

        <!-- Number Pad & Operators (5x4) -->
        <div class="act-calc-num-grid">
          ${keyBtn('d:7', '7', 'm', 'bg-slate-800 hover:bg-slate-700 text-white border-slate-700')}
          ${keyBtn('d:8', '8', 'mm', 'bg-slate-800 hover:bg-slate-700 text-white border-slate-700')}
          ${keyBtn('d:9', '9', '√x', 'bg-slate-800 hover:bg-slate-700 text-white border-slate-700')}
          ${keyBtn('op:/', '÷', '', 'bg-sky-600/25 hover:bg-sky-600/40 text-sky-200 border-sky-500/40')}
          ${keyBtn('bs', '⌫', '', 'bg-slate-900 hover:bg-slate-800 text-slate-200 border-slate-700')}

          ${keyBtn('d:4', '4', 'Tons', 'bg-slate-800 hover:bg-slate-700 text-white border-slate-700')}
          ${keyBtn('d:5', '5', '+5%', 'bg-slate-800 hover:bg-slate-700 text-white border-slate-700')}
          ${keyBtn('d:6', '6', '+10%', 'bg-slate-800 hover:bg-slate-700 text-white border-slate-700')}
          ${keyBtn('op:*', '×', '', 'bg-sky-600/25 hover:bg-sky-600/40 text-sky-200 border-sky-500/40')}
          ${keyBtn('pct', '%', '', 'bg-slate-900 hover:bg-slate-800 text-slate-200 border-slate-700')}

          ${keyBtn('d:1', '1', '', 'bg-slate-800 hover:bg-slate-700 text-white border-slate-700')}
          ${keyBtn('d:2', '2', '', 'bg-slate-800 hover:bg-slate-700 text-white border-slate-700')}
          ${keyBtn('d:3', '3', '', 'bg-slate-800 hover:bg-slate-700 text-white border-slate-700')}
          ${keyBtn('op:-', '−', '', 'bg-sky-600/25 hover:bg-sky-600/40 text-sky-200 border-sky-500/40')}
          ${keyBtn('sign', '±', '', 'bg-slate-900 hover:bg-slate-800 text-slate-200 border-slate-700')}

          ${keyBtn('d:0', '0', '+Pour', 'bg-slate-800 hover:bg-slate-700 text-white border-slate-700', true)}
          ${keyBtn('d:.', '.', '', 'bg-slate-800 hover:bg-slate-700 text-white border-slate-700')}
          ${keyBtn('op:+', '+', '', 'bg-sky-600/25 hover:bg-sky-600/40 text-sky-200 border-sky-500/40')}
          ${keyBtn('eq', '=', '', 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-500')}
        </div>
      </div>
    `;

    wrap.querySelectorAll('[data-k]').forEach((btn) => {
      btn.onclick = () => {
        const k = btn.getAttribute('data-k');
        if (k.startsWith('d:')) pressDigit(k.slice(2));
        else if (k.startsWith('op:')) pressOperator(k.slice(3));
        else if (k === 'conv') {
          cState.convMode = !cState.convMode;
          renderCalcBody();
        } else if (k === 'ft' || k === 'in' || k === 'yd') pressUnit(k);
        else if (k === 'frac') pressFractionSlash();
        else if (k === 'eq') pressEquals();
        else if (k === 'pct') pressPercent();
        else if (k === 'sign') pressSignToggle();
        else if (k === 'bs') pressBackspace();
        else if (k === 'ac') pressAllClear();
        else if (k === 'pitch' || k === 'rise' || k === 'run' || k === 'diag') pressTriangleKey(k);
        else if (k === 'circ') pressCircleKey();
        else if (k === 'stair') pressStairKey();
        else if (k === 'oc') pressOCSpacingKey();
        else if (k === 'mplus') pressMemAdd();
        else if (k === 'rcl') pressMemRecall();
      };
    });
  }

  // Paired ft + in input helper (keeps big 10-key pad on mobile, zero decimal conversion)
  function renderFtInField(label, ftId, ftVal, inId, inVal) {
    return `
      <div>
        <label class="block text-[11px] font-bold text-slate-400 mb-1">${label}</label>
        <div class="grid grid-cols-2 gap-1.5">
          <div class="relative">
            <input id="${ftId}" type="text" inputmode="decimal" value="${esc(ftVal)}"
              class="w-full h-9 pl-2.5 pr-7 rounded-lg bg-slate-950 border border-slate-700 text-sm font-bold text-white" />
            <span class="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-slate-400">ft</span>
          </div>
          <div class="relative">
            <input id="${inId}" type="text" inputmode="decimal" value="${esc(inVal)}"
              class="w-full h-9 pl-2.5 pr-7 rounded-lg bg-slate-950 border border-slate-700 text-sm font-bold text-white" />
            <span class="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-slate-400">in</span>
          </div>
        </div>
      </div>
    `;
  }

  // Live in-place result updaters (never rebuild inputs while typing)
  function updateSlabResults() {
    const sf = cState.slabForm;
    const L = combineFtInToFeet(sf.lenFt, sf.lenIn);
    const W = combineFtInToFeet(sf.widFt, sf.widIn);
    const Tft = parseNumericValue(sf.thick) / 12;
    const qty = parseQuantityValue(sf.qty, 1);
    const areaSqFt = L * W * qty;
    const netCy = (areaSqFt * Tft) / 27;
    const tons = (netCy * cState.weightLbsPerCy) / 2000;
    const matLabel = getWeightMaterialLabel(cState.weightLbsPerCy);

    const out = document.getElementById('ccSlabResults');
    if (out) {
      out.innerHTML = `
        <div>
          <div class="text-[10px] font-bold uppercase text-emerald-400">Volume</div>
          <div class="text-2xl font-extrabold text-white font-mono">${fmtFixed(netCy, 2)} <span class="text-sm text-emerald-400">CY</span></div>
        </div>
        <div class="flex items-center justify-between text-[11px] text-slate-400 pt-1.5 border-t border-slate-800">
          <span>Area: <strong class="text-slate-200">${fmtNum(areaSqFt, 1)} SF</strong></span>
          <span>${esc(matLabel)} (${fmtNum(cState.weightLbsPerCy, 0)}): <strong class="text-slate-200">${fmtFixed(tons, 1)} T</strong></span>
        </div>
      `;
    }

    document.querySelectorAll('[data-quick-thick]').forEach((b) => {
      const on = b.getAttribute('data-quick-thick') === String(sf.thick).trim();
      b.className = `px-1.5 py-0.5 rounded text-[10px] font-bold border ${
        on ? 'bg-sky-500 text-slate-950 border-sky-400' : 'bg-slate-800 text-slate-300 border-slate-700'
      }`;
    });
  }

  function updatePierResults() {
    const pf = cState.pierForm;
    const diamIn = parseNumericValue(pf.diam);
    const radFt = diamIn / 24;
    const depthFt = combineFtInToFeet(pf.depthFt, pf.depthIn);
    const qty = parseQuantityValue(pf.qty, 1);
    const perPierCy = (Math.PI * radFt * radFt * depthFt) / 27;
    const netCy = perPierCy * qty;
    const tons = (netCy * cState.weightLbsPerCy) / 2000;
    const matLabel = getWeightMaterialLabel(cState.weightLbsPerCy);

    const out = document.getElementById('ccPierResults');
    if (out) {
      out.innerHTML = `
        <div>
          <div class="text-[10px] font-bold uppercase text-emerald-400">Volume</div>
          <div class="text-2xl font-extrabold text-white font-mono">${fmtFixed(netCy, 2)} <span class="text-sm text-emerald-400">CY</span></div>
        </div>
        <div class="flex items-center justify-between text-[11px] text-slate-400 pt-1.5 border-t border-slate-800">
          <span>Each Pier: <strong class="text-slate-200">${fmtFixed(perPierCy, 3)} CY</strong></span>
          <span>${esc(matLabel)} (${fmtNum(cState.weightLbsPerCy, 0)}): <strong class="text-slate-200">${fmtFixed(tons, 1)} T</strong></span>
        </div>
      `;
    }

    document.querySelectorAll('[data-quick-diam]').forEach((b) => {
      const on = b.getAttribute('data-quick-diam') === String(pf.diam).trim();
      b.className = `px-1.5 py-0.5 rounded text-[10px] font-bold border ${
        on ? 'bg-sky-500 text-slate-950 border-sky-400' : 'bg-slate-800 text-slate-300 border-slate-700'
      }`;
    });
  }


  function computeStairVolume(st) {
    const N = parseNumericValue(st.steps);
    const W = combineFtInToFeet(st.widFt, st.widIn);
    const R = parseNumericValue(st.riser) / 12;
    const T = parseNumericValue(st.tread) / 12;
    const t = parseNumericValue(st.throat) / 12;
    const L = combineFtInToFeet(st.landFt, st.landIn);

    if (N <= 0 || W <= 0 || R <= 0 || T <= 0) {
      return { netCy: 0, netCf: 0, valid: false };
    }

    const vSteps = W * N * ((R * T) / 2);
    let vBase = 0;
    let vLand = 0;

    if (st.mode === 'solid') {
      vBase = W * ((N * R) * (N * T) / 2);
      vLand = L > 0 ? W * L * (N * R) : 0;
    } else {
      const slopeLen = N * Math.hypot(R, T);
      vBase = W * slopeLen * Math.max(0, t);
      vLand = L > 0 ? W * L * Math.max(0, t) : 0;
    }

    const netCf = vSteps + vBase + vLand;
    const netCy = netCf / 27;
    return { netCy, netCf, valid: netCy > 0 };
  }

  function renderStairDiagramSvg(mode) {
    const isSolid = mode === 'solid';
    // 3D isometric stair diagram (3 steps + top landing) with clear measurement callouts
    // Isometric projection helper: right-up = (+dx, -dy) for run, back-left = (-wx, -wy) for width
    // Pre-computed clean coordinates on viewBox 0 0 380 225
    const soffitSide = isSolid
      ? `<polygon points="88,162 238,162 238,72 204,72 204,96 168,96 168,120 132,120 132,144 88,144"
           fill="#1e293b" stroke="#38bdf8" stroke-width="1.5" stroke-linejoin="round"/>
         <polygon points="238,72 308,72 308,162 238,162"
           fill="#172033" stroke="#38bdf8" stroke-width="1.5" stroke-linejoin="round"/>`
      : `<polygon points="88,162 114,162 238,94 238,72 204,72 204,96 168,96 168,120 132,120 132,144 88,144"
           fill="#1e293b" stroke="#38bdf8" stroke-width="1.5" stroke-linejoin="round"/>
         <polygon points="238,72 308,72 308,94 238,94"
           fill="#172033" stroke="#38bdf8" stroke-width="1.5" stroke-linejoin="round"/>`;

    const throatCallout = isSolid
      ? `<text x="198" y="148" fill="#94a3b8" font-size="10" font-weight="700" text-anchor="middle">SOLID TO GRADE</text>`
      : `<line x1="168" y1="120" x2="180" y2="136" stroke="#fbbf24" stroke-width="1.8" marker-start="url(#stArrY)" marker-end="url(#stArrY)"/>
         <line x1="184" y1="138" x2="216" y2="152" stroke="#fbbf24" stroke-width="1" stroke-dasharray="2 2"/>
         <text x="220" y="156" fill="#fbbf24" font-size="10.5" font-weight="800">Throat Depth (in)</text>`;

    return `
      <svg viewBox="0 0 380 218" class="w-full h-auto block" role="img" aria-label="3D concrete stair measurement guide">
        <defs>
          <marker id="stArr" viewBox="0 0 8 8" refX="4" refY="4" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
            <path d="M 1 1 L 7 4 L 1 7 z" fill="#34d399"/>
          </marker>
          <marker id="stArrB" viewBox="0 0 8 8" refX="4" refY="4" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
            <path d="M 1 1 L 7 4 L 1 7 z" fill="#38bdf8"/>
          </marker>
          <marker id="stArrY" viewBox="0 0 8 8" refX="4" refY="4" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
            <path d="M 1 1 L 7 4 L 1 7 z" fill="#fbbf24"/>
          </marker>
        </defs>

        <!-- 3D Top Treads & Landing (shifted back-left by dx=-56, dy=-30) -->
        <!-- Top Landing -->
        <polygon points="238,72 308,72 252,42 182,42" fill="#334155" stroke="#64748b" stroke-width="1.2" stroke-linejoin="round"/>
        <!-- Step 3 Riser & Tread -->
        <polygon points="204,96 204,72 148,42 148,66" fill="#263449" stroke="#64748b" stroke-width="1.1" stroke-linejoin="round"/>
        <polygon points="204,72 238,72 182,42 148,42" fill="#3b4d66" stroke="#64748b" stroke-width="1.2" stroke-linejoin="round"/>
        <!-- Step 2 Riser & Tread -->
        <polygon points="168,120 168,96 112,66 112,90" fill="#263449" stroke="#64748b" stroke-width="1.1" stroke-linejoin="round"/>
        <polygon points="168,96 204,96 148,66 112,66" fill="#3b4d66" stroke="#64748b" stroke-width="1.2" stroke-linejoin="round"/>
        <!-- Step 1 Riser & Tread -->
        <polygon points="132,144 132,120 76,90 76,114" fill="#263449" stroke="#64748b" stroke-width="1.1" stroke-linejoin="round"/>
        <polygon points="132,120 168,120 112,90 76,90" fill="#3b4d66" stroke="#64748b" stroke-width="1.2" stroke-linejoin="round"/>
        <!-- Bottom Step Front Riser & Tread -->
        <polygon points="88,162 88,144 32,114 32,132" fill="#263449" stroke="#38bdf8" stroke-width="1.3" stroke-linejoin="round"/>
        <polygon points="88,144 132,144 76,114 32,114" fill="#3b4d66" stroke="#64748b" stroke-width="1.2" stroke-linejoin="round"/>

        <!-- Front Cutaway Side Profile -->
        ${soffitSide}

        <!-- Dimension 1: Stair Width (front bottom edge) -->
        <line x1="28" y1="142" x2="84" y2="172" stroke="#34d399" stroke-width="1.6" marker-start="url(#stArr)" marker-end="url(#stArr)"/>
        <text x="48" y="176" fill="#34d399" font-size="10.5" font-weight="800" text-anchor="middle">Width</text>

        <!-- Dimension 2: Riser Height (vertical face of bottom step) -->
        <line x1="22" y1="115" x2="22" y2="132" stroke="#38bdf8" stroke-width="1.6" marker-start="url(#stArrB)" marker-end="url(#stArrB)"/>
        <text x="18" y="126" fill="#38bdf8" font-size="10" font-weight="800" text-anchor="end">Riser</text>
        <text x="18" y="137" fill="#94a3b8" font-size="9" font-weight="700" text-anchor="end">(in)</text>

        <!-- Dimension 3: Tread Depth (horizontal top of step 2) -->
        <line x1="78" y1="84" x2="114" y2="84" stroke="#38bdf8" stroke-width="1.6" marker-start="url(#stArrB)" marker-end="url(#stArrB)"/>
        <text x="95" y="77" fill="#38bdf8" font-size="10" font-weight="800" text-anchor="middle">Tread (in)</text>

        <!-- Dimension 4: Number of Steps (count along flight) -->
        <line x1="76" y1="62" x2="152" y2="24" stroke="#cbd5e1" stroke-width="1.2" stroke-dasharray="3 3"/>
        <text x="108" y="34" fill="#e2e8f0" font-size="10" font-weight="800" text-anchor="middle">Steps (N)</text>

        <!-- Dimension 5: Landing Length (top platform depth) -->
        <line x1="184" y1="34" x2="254" y2="34" stroke="#34d399" stroke-width="1.6" marker-start="url(#stArr)" marker-end="url(#stArr)"/>
        <text x="220" y="25" fill="#34d399" font-size="10.5" font-weight="800" text-anchor="middle">Landing Length</text>

        <!-- Dimension 6: Throat Depth (sloped soffit) or Solid Fill label -->
        ${throatCallout}

        <!-- Footer hint -->
        <text x="190" y="206" fill="#94a3b8" font-size="9.5" font-weight="600" text-anchor="middle">
          ${isSolid ? 'Solid Fill: poured full depth down to grade' : 'Sloped Soffit: steps + sloped throat slab (8" standard)'}
        </text>
      </svg>
    `;
  }

  function updateStairResults() {
    const st = cState.stairForm;
    const { netCy, netCf } = computeStairVolume(st);

    const out = document.getElementById('ccStairResults');
    if (out) {
      out.innerHTML = `
        <div class="flex items-end justify-between gap-2">
          <div>
            <div class="text-[10px] font-bold uppercase text-emerald-400">Volume</div>
            <div class="text-2xl font-extrabold text-white font-mono">${fmtFixed(netCy, 2)} <span class="text-sm text-emerald-400">CY</span></div>
          </div>
          <div class="text-right text-[11px] text-slate-400 font-mono">
            ${fmtNum(netCf, 1)} CF
          </div>
        </div>
      `;
    }

    const diag = document.getElementById('ccStairDiagram');
    if (diag) {
      diag.innerHTML = renderStairDiagramSvg(st.mode);
    }
  }

  function computeRebarEstimate(rf) {
    const L = combineFtInToFeet(rf.lenFt, rf.lenIn);
    const W = combineFtInToFeet(rf.widFt, rf.widIn);
    const ocFt = Math.max(0.25, (parseNumericValue(rf.oc) || 16) / 12);
    const mats = Math.max(1, Math.floor(parseNumericValue(rf.mats) || 1));
    const lapFt = parseNumericValue(rf.lap) / 12;
    const effStick = Math.max(5, 20 - lapFt);

    // Pack multiple short bars or splice remainder cuts out of standard 20' stock sticks
    const sticksForDirection = (runFt, barCount) => {
      if (runFt <= 0 || barCount <= 0) return 0;
      if (runFt <= 20 + 1e-9) {
        const cutsPerStick = Math.max(1, Math.floor((20 + 1e-9) / runFt));
        return Math.ceil(barCount / cutsPerStick);
      }
      const splices = Math.ceil((runFt - 20 - 1e-9) / effStick);
      const remPiece = Math.max(0, runFt - splices * effStick);
      let remSticks = 0;
      if (remPiece > 1e-6) {
        const cutsPerStick = Math.max(1, Math.floor((20 + 1e-9) / remPiece));
        remSticks = Math.ceil(barCount / cutsPerStick);
      }
      return barCount * splices + remSticks;
    };

    // Math.ceil ensures actual bar spacing never exceeds the specified max O.C. spacing
    const barsAlongL = L > 0 && W > 0 ? Math.ceil(W / ocFt - 1e-9) + 1 : 0;
    const barsAlongW = L > 0 && W > 0 ? Math.ceil(L / ocFt - 1e-9) + 1 : 0;
    const sticksL = sticksForDirection(L, barsAlongL * mats);
    const sticksW = sticksForDirection(W, barsAlongW * mats);
    const totalSticks = sticksL + sticksW;
    const totalLinFt = (barsAlongL * L + barsAlongW * W) * mats;
    const lbPerFt = REBAR_LB_PER_FT[rf.bar] || 0.668;
    const totalLbs = totalSticks * 20 * lbPerFt;
    return { L, W, barsAlongL, barsAlongW, sticksL, sticksW, totalSticks, totalLinFt, totalLbs };
  }

  function updateRebarResults() {
    const rf = cState.rebarForm;
    const { L, W, totalSticks, totalLinFt, totalLbs } = computeRebarEstimate(rf);

    const rebarOut = document.getElementById('ccRebarResults');
    if (rebarOut) {
      rebarOut.innerHTML = `
        <div>
          <div class="text-[10px] font-bold uppercase text-slate-400">20' Sticks</div>
          <div class="text-lg font-extrabold text-white font-mono">${totalSticks}</div>
        </div>
        <div>
          <div class="text-[10px] font-bold uppercase text-slate-400">Net LF</div>
          <div class="text-lg font-extrabold text-sky-400 font-mono">${fmtNum(totalLinFt, 0)}'</div>
        </div>
        <div>
          <div class="text-[10px] font-bold uppercase text-slate-400">Est. Weight</div>
          <div class="text-lg font-extrabold text-emerald-400 font-mono">${fmtNum(totalLbs, 0)} lb</div>
        </div>
      `;
    }

    const thickIn = parseNumericValue(rf.thick);
    const jointMinFt = (thickIn * 24) / 12;
    const jointMaxFt = (thickIn * 30) / 12;
    const targetJoint = jointMaxFt > 0 ? Math.min(15, jointMaxFt) : 0;
    const baysL = L > 0 && targetJoint > 0 ? Math.ceil(L / targetJoint) : 0;
    const baysW = W > 0 && targetJoint > 0 ? Math.ceil(W / targetJoint) : 0;

    const jointOut = document.getElementById('ccJointResults');
    if (jointOut) {
      jointOut.innerHTML = `
        <div class="flex justify-between">
          <span class="text-slate-400">Recommended Max Spacing (24–30×t):</span>
          <strong class="text-amber-300 font-mono">${thickIn > 0 ? `${fmtNum(jointMinFt, 1)}' – ${fmtNum(jointMaxFt, 1)}'` : '--'}</strong>
        </div>
        ${
          baysL > 0 && baysW > 0
            ? `<div class="flex justify-between">
                <span class="text-slate-400">Suggested Panel Grid (${baysL} × ${baysW}):</span>
                <strong class="text-white font-mono">${formatInchesToFtIn((L / baysL) * 12)} × ${formatInchesToFtIn((W / baysW) * 12)}</strong>
              </div>`
            : ''
        }
      `;
    }
  }

  function renderConcreteTab(wrap) {
    const sf = cState.slabForm;
    const pf = cState.pierForm;
    const st = cState.stairForm;
    const rf = cState.rebarForm;

    const totalTallyCy = cState.pourTally.reduce((s, p) => s + (p.netCy ?? p.orderCy ?? 0), 0);

    const subPill = (key, label) => `
      <button type="button" data-conc-sub="${key}"
        class="flex-1 h-8 rounded-lg text-xs font-bold border transition ${
          cState.concreteSub === key
            ? 'bg-emerald-600 text-white border-emerald-500'
            : 'bg-slate-900 text-slate-300 border-slate-700 hover:text-white'
        }">
        ${label}
      </button>
    `;

    let bodyHtml = '';

    if (cState.concreteSub === 'slab') {
      bodyHtml = `
        <div class="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
          ${renderFtInField('Length', 'ccSlabLenFt', sf.lenFt, 'ccSlabLenIn', sf.lenIn)}
          ${renderFtInField('Width / Height', 'ccSlabWidFt', sf.widFt, 'ccSlabWidIn', sf.widIn)}

          <div>
            <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 mb-1">
              <label class="text-[11px] font-bold text-slate-400">Thickness / Depth (inches)</label>
              <div class="flex items-center gap-1">
                ${['4', '5', '6', '8', '12', '18', '24']
                  .map(
                    (t) => `<button type="button" data-quick-thick="${t}" class="px-1.5 py-0.5 rounded text-[10px] font-bold border">${t}"</button>`
                  )
                  .join('')}
              </div>
            </div>
            <div class="relative">
              <input id="ccSlabThick" type="text" inputmode="decimal" value="${esc(sf.thick)}"
                class="w-full h-9 pl-2.5 pr-7 rounded-lg bg-slate-950 border border-slate-700 text-sm font-bold text-white" />
              <span class="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-slate-400">in</span>
            </div>
          </div>

          <div>
            <label class="block text-[11px] font-bold text-slate-400 mb-1">Qty</label>
            <input id="ccSlabQty" type="text" inputmode="numeric" value="${esc(sf.qty)}"
              class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-sm font-bold text-white" />
          </div>

          <div id="ccSlabResults" class="rounded-xl bg-slate-950 border border-emerald-500/40 p-3 space-y-2"></div>

          <div class="flex gap-2">
            <input id="ccSlabLabel" type="text" placeholder="Label (e.g. Main Slab, North Footing)" value="${esc(sf.label)}"
              class="flex-1 h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white" />
            <button id="ccAddSlabPourBtn" type="button"
              class="h-9 px-3.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold shrink-0">
              + Pour Tally
            </button>
          </div>
        </div>
      `;
    } else if (cState.concreteSub === 'pier') {
      bodyHtml = `
        <div class="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
          <div>
            <div class="flex flex-wrap items-center justify-between gap-1.5 mb-1">
              <label class="text-[11px] font-bold text-slate-400">Pier / Sonotube Diameter (inches)</label>
              <div class="flex flex-wrap items-center gap-1">
                ${['12', '18', '24', '30', '36', '48']
                  .map(
                    (d) => `<button type="button" data-quick-diam="${d}" class="px-2 py-1 rounded text-[11px] font-bold border">${d}"</button>`
                  )
                  .join('')}
              </div>
            </div>
            <div class="relative">
              <input id="ccPierDiam" type="text" inputmode="decimal" value="${esc(pf.diam)}"
                class="w-full h-9 pl-2.5 pr-7 rounded-lg bg-slate-950 border border-slate-700 text-sm font-bold text-white" />
              <span class="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-slate-400">in</span>
            </div>
          </div>

          ${renderFtInField('Depth / Height', 'ccPierDepthFt', pf.depthFt, 'ccPierDepthIn', pf.depthIn)}

          <div>
            <label class="block text-[11px] font-bold text-slate-400 mb-1"># of Piers</label>
            <input id="ccPierQty" type="text" inputmode="numeric" value="${esc(pf.qty)}"
              class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-sm font-bold text-white" />
          </div>

          <div id="ccPierResults" class="rounded-xl bg-slate-950 border border-emerald-500/40 p-3 space-y-2"></div>

          <div class="flex gap-2">
            <input id="ccPierLabel" type="text" placeholder="Label (e.g. Grid A Piers)" value="${esc(pf.label)}"
              class="flex-1 h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white" />
            <button id="ccAddPierPourBtn" type="button"
              class="h-9 px-3.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold shrink-0">
              + Pour Tally
            </button>
          </div>
        </div>
      `;
    } else if (cState.concreteSub === 'stairs') {
      const isSolid = st.mode === 'solid';
      bodyHtml = `
        <div class="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
          <div class="grid grid-cols-2 gap-1.5 p-1 rounded-lg bg-slate-950 border border-slate-800">
            <button type="button" data-stair-mode="sloped"
              class="h-8 rounded-md text-xs font-extrabold transition ${
                !isSolid ? 'bg-sky-500 text-slate-950 shadow-sm' : 'text-slate-300 hover:text-white'
              }">
              Sloped Soffit
            </button>
            <button type="button" data-stair-mode="solid"
              class="h-8 rounded-md text-xs font-extrabold transition ${
                isSolid ? 'bg-sky-500 text-slate-950 shadow-sm' : 'text-slate-300 hover:text-white'
              }">
              Solid Fill
            </button>
          </div>

          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="block text-[11px] font-bold text-slate-400 mb-1">Number of Steps</label>
              <input id="ccStairSteps" type="text" inputmode="numeric" placeholder="e.g. 10" value="${esc(st.steps)}"
                class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-sm font-bold text-white" />
            </div>
            <div>
              <label class="block text-[11px] font-bold text-slate-400 mb-1">Riser Height (in)</label>
              <div class="relative">
                <input id="ccStairRiser" type="text" inputmode="decimal" placeholder="e.g. 7" value="${esc(st.riser)}"
                  class="w-full h-9 pl-2.5 pr-7 rounded-lg bg-slate-950 border border-slate-700 text-sm font-bold text-white" />
                <span class="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-slate-400">in</span>
              </div>
            </div>
          </div>

          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="block text-[11px] font-bold text-slate-400 mb-1">Tread Depth (in)</label>
              <div class="relative">
                <input id="ccStairTread" type="text" inputmode="decimal" placeholder="e.g. 11" value="${esc(st.tread)}"
                  class="w-full h-9 pl-2.5 pr-7 rounded-lg bg-slate-950 border border-slate-700 text-sm font-bold text-white" />
                <span class="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-slate-400">in</span>
              </div>
            </div>
            <div class="${isSolid ? 'opacity-45' : ''}">
              <label class="block text-[11px] font-bold text-slate-400 mb-1">Throat Depth (in)</label>
              <div class="relative">
                <input id="ccStairThroat" type="text" inputmode="decimal" value="${esc(st.throat)}" ${isSolid ? 'disabled' : ''}
                  class="w-full h-9 pl-2.5 pr-7 rounded-lg bg-slate-950 border border-slate-700 text-sm font-bold text-white disabled:cursor-not-allowed" />
                <span class="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-slate-400">in</span>
              </div>
            </div>
          </div>

          ${renderFtInField('Stair Width', 'ccStairWidFt', st.widFt, 'ccStairWidIn', st.widIn)}
          ${renderFtInField('Landing Length (optional)', 'ccStairLandFt', st.landFt, 'ccStairLandIn', st.landIn)}

          <div id="ccStairResults" class="rounded-xl bg-slate-950 border border-emerald-500/40 p-3"></div>

          <div class="flex gap-2">
            <input id="ccStairLabel" type="text" placeholder="Label (e.g. Front Entry Stairs)" value="${esc(st.label)}"
              class="flex-1 h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white" />
            <button id="ccAddStairPourBtn" type="button"
              class="h-9 px-3.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold shrink-0">
              + Pour Tally
            </button>
          </div>

          <div class="rounded-xl bg-slate-950 border border-slate-800 p-2.5">
            <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Measurement Reference</div>
            <div id="ccStairDiagram"></div>
          </div>
        </div>
      `;
    } else {
      bodyHtml = `
        <div class="rounded-xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
          <div class="text-[11px] font-bold uppercase tracking-wider text-sky-400">Rebar Mat Grid Estimator (20' Sticks)</div>
          ${renderFtInField('Slab Length', 'ccRbLenFt', rf.lenFt, 'ccRbLenIn', rf.lenIn)}
          ${renderFtInField('Slab Width', 'ccRbWidFt', rf.widFt, 'ccRbWidIn', rf.widIn)}

          <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div>
              <label class="block text-[10px] font-bold text-slate-400 mb-1">Bar Size</label>
              <select id="ccRbBar" class="w-full h-9 px-2 rounded-lg bg-slate-950 border border-slate-700 text-xs font-bold text-white">
                ${Object.keys(REBAR_LB_PER_FT).map((b) => `<option value="${b}" ${rf.bar === b ? 'selected' : ''}>${b}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="block text-[10px] font-bold text-slate-400 mb-1">O.C. (in)</label>
              <input id="ccRbOc" type="text" inputmode="decimal" value="${esc(rf.oc)}"
                class="w-full h-9 px-2 rounded-lg bg-slate-950 border border-slate-700 text-xs font-bold text-white" />
            </div>
            <div>
              <label class="block text-[10px] font-bold text-slate-400 mb-1">Mats</label>
              <select id="ccRbMats" class="w-full h-9 px-2 rounded-lg bg-slate-950 border border-slate-700 text-xs font-bold text-white">
                <option value="1" ${rf.mats === '1' ? 'selected' : ''}>Single</option>
                <option value="2" ${rf.mats === '2' ? 'selected' : ''}>Double</option>
              </select>
            </div>
            <div>
              <label class="block text-[10px] font-bold text-slate-400 mb-1">Lap (in)</label>
              <input id="ccRbLap" type="text" inputmode="decimal" value="${esc(rf.lap)}"
                class="w-full h-9 px-2 rounded-lg bg-slate-950 border border-slate-700 text-xs font-bold text-white" />
            </div>
          </div>

          <div id="ccRebarResults" class="rounded-xl bg-slate-950 border border-sky-500/40 p-3 grid grid-cols-3 gap-2 text-center"></div>

          <div class="pt-2 border-t border-slate-800 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-bold uppercase tracking-wider text-amber-400">ACI Saw-Cut Joint Spacing</span>
              <div class="flex items-center gap-1.5">
                <span class="text-[10px] text-slate-400">Slab Depth:</span>
                <input id="ccRbThick" type="text" inputmode="decimal" value="${esc(rf.thick)}"
                  class="w-16 h-7 px-2 rounded bg-slate-950 border border-slate-700 text-xs font-bold text-white text-center" />
                <span class="text-[10px] text-slate-400">in</span>
              </div>
            </div>
            <div id="ccJointResults" class="rounded-xl bg-slate-950 border border-slate-800 p-2.5 text-xs space-y-1"></div>
          </div>
        </div>
      `;
    }

    const tallyHtml = cState.pourTally.length
      ? `
        <div class="rounded-xl bg-slate-900 border border-emerald-500/40 p-3 space-y-2">
          <div class="flex items-center justify-between gap-2">
            <div>
              <div class="text-[10px] font-bold uppercase tracking-wider text-emerald-400">Running Pour Tally (${cState.pourTally.length})</div>
              <div class="text-lg font-extrabold text-white font-mono">
                ${fmtFixed(totalTallyCy, 2)} CY
                <span class="text-xs font-semibold text-sky-400 ml-1">(~${Math.ceil(totalTallyCy / 10)} truck${Math.ceil(totalTallyCy / 10) === 1 ? '' : 's'})</span>
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button id="ccCopyTallyBtn" type="button" class="h-8 px-2.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold">Copy</button>
              <button id="ccClearTallyBtn" type="button" class="h-8 px-2.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 text-xs font-bold">Clear</button>
            </div>
          </div>
          <div class="divide-y divide-slate-800 max-h-40 overflow-y-auto custom-scroll">
            ${cState.pourTally
              .map(
                (p) => `
                  <div class="py-1.5 flex items-center justify-between gap-2 text-xs">
                    <div class="font-bold text-slate-200 truncate min-w-0">${esc(p.label)}</div>
                    <div class="flex items-center gap-2 shrink-0">
                      <span class="font-mono font-extrabold text-emerald-400">${fmtFixed(p.netCy ?? p.orderCy ?? 0, 2)} CY</span>
                      <button type="button" data-del-pour="${esc(p.id)}" class="w-6 h-6 rounded bg-slate-800 hover:bg-rose-500/25 text-slate-400 hover:text-rose-300 text-xs font-bold">✕</button>
                    </div>
                  </div>`
              )
              .join('')}
          </div>
        </div>
      `
      : '';

    wrap.innerHTML = `
      <div class="flex-1 min-h-0 overflow-y-auto custom-scroll p-2.5">
        <div class="act-calc-scroll-inner max-w-md mx-auto space-y-3 pb-4">
          ${tallyHtml}
          <div class="grid grid-cols-4 gap-1">
            ${subPill('slab', 'Slab / Ftg')}
            ${subPill('pier', 'Piers')}
            ${subPill('stairs', 'Stairs')}
            ${subPill('rebar', 'Rebar')}
          </div>
          ${bodyHtml}
        </div>
      </div>
    `;

    wrap.querySelectorAll('[data-conc-sub]').forEach((btn) => {
      btn.onclick = () => {
        cState.concreteSub = btn.getAttribute('data-conc-sub');
        schedulePersistState();
        renderConcreteTab(wrap);
      };
    });

    const bindLive = (id, obj, key, onUpdate) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.oninput = (e) => {
        obj[key] = e.target.value;
        schedulePersistState();
        if (onUpdate) onUpdate();
      };
    };

    if (cState.concreteSub === 'slab') {
      updateSlabResults();
      bindLive('ccSlabLenFt', cState.slabForm, 'lenFt', updateSlabResults);
      bindLive('ccSlabLenIn', cState.slabForm, 'lenIn', updateSlabResults);
      bindLive('ccSlabWidFt', cState.slabForm, 'widFt', updateSlabResults);
      bindLive('ccSlabWidIn', cState.slabForm, 'widIn', updateSlabResults);
      bindLive('ccSlabThick', cState.slabForm, 'thick', updateSlabResults);
      bindLive('ccSlabQty', cState.slabForm, 'qty', updateSlabResults);
      bindLive('ccSlabLabel', cState.slabForm, 'label', null);

      wrap.querySelectorAll('[data-quick-thick]').forEach((b) => {
        b.onclick = () => {
          const val = b.getAttribute('data-quick-thick');
          cState.slabForm.thick = val;
          const inp = document.getElementById('ccSlabThick');
          if (inp) inp.value = val;
          schedulePersistState();
          updateSlabResults();
        };
      });
      document.getElementById('ccAddSlabPourBtn').onclick = () => {
        const L = combineFtInToFeet(sf.lenFt, sf.lenIn);
        const W = combineFtInToFeet(sf.widFt, sf.widIn);
        const Tft = parseNumericValue(sf.thick) / 12;
        const qty = parseQuantityValue(sf.qty, 1);
        const netCy = (L * W * Tft * qty) / 27;
        if (netCy <= 0) return toast('Enter valid dimensions first', true);
        const autoLbl = `${formatDimPairLabel(sf.lenFt, sf.lenIn)}×${formatDimPairLabel(sf.widFt, sf.widIn)}×${sf.thick || '0'}"${qty > 1 ? ` (×${qty})` : ''}`;
        const lbl = sf.label.trim() || autoLbl;
        cState.slabForm.label = '';
        addPourItemToTally(lbl, netCy);
        toast('Added to Pour Tally', false);
        renderCalcBody();
      };
    } else if (cState.concreteSub === 'pier') {
      updatePierResults();
      bindLive('ccPierDiam', cState.pierForm, 'diam', updatePierResults);
      bindLive('ccPierDepthFt', cState.pierForm, 'depthFt', updatePierResults);
      bindLive('ccPierDepthIn', cState.pierForm, 'depthIn', updatePierResults);
      bindLive('ccPierQty', cState.pierForm, 'qty', updatePierResults);
      bindLive('ccPierLabel', cState.pierForm, 'label', null);

      wrap.querySelectorAll('[data-quick-diam]').forEach((b) => {
        b.onclick = () => {
          const val = b.getAttribute('data-quick-diam');
          cState.pierForm.diam = val;
          const inp = document.getElementById('ccPierDiam');
          if (inp) inp.value = val;
          schedulePersistState();
          updatePierResults();
        };
      });
      document.getElementById('ccAddPierPourBtn').onclick = () => {
        const diamIn = parseNumericValue(pf.diam);
        const radFt = diamIn / 24;
        const depthFt = combineFtInToFeet(pf.depthFt, pf.depthIn);
        const qty = parseQuantityValue(pf.qty, 1);
        const netCy = (Math.PI * radFt * radFt * depthFt * qty) / 27;
        if (netCy <= 0) return toast('Enter valid pier dimensions first', true);
        const lbl = pf.label.trim() || `${qty}× Ø${pf.diam || '0'}" × ${formatDimPairLabel(pf.depthFt, pf.depthIn)} Piers`;
        cState.pierForm.label = '';
        addPourItemToTally(lbl, netCy);
        toast('Added piers to Pour Tally', false);
        renderCalcBody();
      };
    } else if (cState.concreteSub === 'stairs') {
      updateStairResults();
      bindLive('ccStairSteps', cState.stairForm, 'steps', updateStairResults);
      bindLive('ccStairRiser', cState.stairForm, 'riser', updateStairResults);
      bindLive('ccStairTread', cState.stairForm, 'tread', updateStairResults);
      bindLive('ccStairThroat', cState.stairForm, 'throat', updateStairResults);
      bindLive('ccStairWidFt', cState.stairForm, 'widFt', updateStairResults);
      bindLive('ccStairWidIn', cState.stairForm, 'widIn', updateStairResults);
      bindLive('ccStairLandFt', cState.stairForm, 'landFt', updateStairResults);
      bindLive('ccStairLandIn', cState.stairForm, 'landIn', updateStairResults);
      bindLive('ccStairLabel', cState.stairForm, 'label', null);

      wrap.querySelectorAll('[data-stair-mode]').forEach((b) => {
        b.onclick = () => {
          const nextMode = b.getAttribute('data-stair-mode');
          if (nextMode !== 'sloped' && nextMode !== 'solid') return;
          cState.stairForm.mode = nextMode;
          schedulePersistState();
          renderConcreteTab(wrap);
        };
      });

      document.getElementById('ccAddStairPourBtn').onclick = () => {
        const { netCy, valid } = computeStairVolume(st);
        if (!valid) return toast('Enter valid stair dimensions first', true);
        const modeTag = st.mode === 'solid' ? 'Solid' : 'Sloped';
        const widLbl = formatDimPairLabel(st.widFt, st.widIn);
        const landFt = combineFtInToFeet(st.landFt, st.landIn);
        const landTag = landFt > 0 ? ` + ${formatDimPairLabel(st.landFt, st.landIn)} Ldg` : '';
        const autoLbl = `${st.steps}-Step Stairs (${widLbl} W, ${modeTag}${landTag})`;
        const lbl = st.label.trim() || autoLbl;
        cState.stairForm.label = '';
        addPourItemToTally(lbl, netCy);
        toast('Added stairs to Pour Tally', false);
        renderCalcBody();
      };
    } else {
      updateRebarResults();
      bindLive('ccRbLenFt', cState.rebarForm, 'lenFt', updateRebarResults);
      bindLive('ccRbLenIn', cState.rebarForm, 'lenIn', updateRebarResults);
      bindLive('ccRbWidFt', cState.rebarForm, 'widFt', updateRebarResults);
      bindLive('ccRbWidIn', cState.rebarForm, 'widIn', updateRebarResults);
      bindLive('ccRbOc', cState.rebarForm, 'oc', updateRebarResults);
      bindLive('ccRbLap', cState.rebarForm, 'lap', updateRebarResults);
      bindLive('ccRbThick', cState.rebarForm, 'thick', updateRebarResults);

      const barSel = document.getElementById('ccRbBar');
      if (barSel) barSel.onchange = (e) => { cState.rebarForm.bar = e.target.value; schedulePersistState(); updateRebarResults(); };
      const matSel = document.getElementById('ccRbMats');
      if (matSel) matSel.onchange = (e) => { cState.rebarForm.mats = e.target.value; schedulePersistState(); updateRebarResults(); };
    }

    const copyBtn = document.getElementById('ccCopyTallyBtn');
    if (copyBtn) copyBtn.onclick = copyPourTallySummary;
    const clearTallyBtn = document.getElementById('ccClearTallyBtn');
    if (clearTallyBtn) {
      clearTallyBtn.onclick = () => {
        if (!confirm('Clear all items in your Running Pour Tally?')) return;
        cState.pourTally = [];
        persistState();
        renderCalcBody();
      };
    }
    wrap.querySelectorAll('[data-del-pour]').forEach((b) => {
      b.onclick = () => {
        const id = b.getAttribute('data-del-pour');
        cState.pourTally = cState.pourTally.filter((p) => p.id !== id);
        persistState();
        renderCalcBody();
      };
    });
  }

  // =========================================================================
  // HILTI EPOXY VOLUME & DISPENSER DIAL CALCULATOR
  // =========================================================================
  const HILTI_DISPENSERS = [
    {
      id: 'hde-a22',
      name: 'HDE 500-A22',
      sub: '22V • Dial 1–14',
      img: 'assets/hilti-hde-500-a22.jpg'
    },
    {
      id: 'hde-22',
      name: 'HDE 500-22',
      sub: 'Nuron • 5–70 mL',
      img: 'assets/hilti-hde-500-22.jpg'
    },
    {
      id: 'hdm-500',
      name: 'HDM 500',
      sub: 'Manual Gun',
      img: 'assets/hilti-hdm-500.jpg'
    }
  ];

  const HILTI_REBAR_PRESETS = [
    { key: '#3',  label: '#3 (3/8")',   bar: 0.375, hole: 0.500, holeFrac: '1/2"' },
    { key: '#4',  label: '#4 (1/2")',   bar: 0.500, hole: 0.625, holeFrac: '5/8"' },
    { key: '#5',  label: '#5 (5/8")',   bar: 0.625, hole: 0.750, holeFrac: '3/4"' },
    { key: '#6',  label: '#6 (3/4")',   bar: 0.750, hole: 0.875, holeFrac: '7/8"' },
    { key: '#7',  label: '#7 (7/8")',   bar: 0.875, hole: 1.000, holeFrac: '1"' },
    { key: '#8',  label: '#8 (1")',     bar: 1.000, hole: 1.125, holeFrac: '1-1/8"' },
    { key: '#9',  label: '#9 (1-1/8")', bar: 1.128, hole: 1.375, holeFrac: '1-3/8"' },
    { key: '#10', label: '#10 (1-1/4")',bar: 1.270, hole: 1.500, holeFrac: '1-1/2"' },
    { key: '#11', label: '#11 (1-3/8")',bar: 1.410, hole: 1.750, holeFrac: '1-3/4"' }
  ];

  const HILTI_ROD_PRESETS = [
    { key: '3/8"',   label: '3/8" Rod',   bar: 0.375, hole: 0.4375, holeFrac: '7/16"' },
    { key: '1/2"',   label: '1/2" Rod',   bar: 0.500, hole: 0.5625, holeFrac: '9/16"' },
    { key: '5/8"',   label: '5/8" Rod',   bar: 0.625, hole: 0.750,  holeFrac: '3/4"' },
    { key: '3/4"',   label: '3/4" Rod',   bar: 0.750, hole: 0.875,  holeFrac: '7/8"' },
    { key: '7/8"',   label: '7/8" Rod',   bar: 0.875, hole: 1.000,  holeFrac: '1"' },
    { key: '1"',     label: '1" Rod',     bar: 1.000, hole: 1.125,  holeFrac: '1-1/8"' },
    { key: '1-1/4"', label: '1-1/4" Rod', bar: 1.250, hole: 1.375,  holeFrac: '1-3/8"' }
  ];

  function computeHiltiEpoxy(f) {
    const d0 = parseNumericValue(f.holeDia);
    const db = parseNumericValue(f.barDia);
    const hef = parseNumericValue(f.embedIn);
    const rawQty = parseQuantityValue(f.holes, 0);
    const qty = isFinite(rawQty) ? Math.floor(rawQty) : 0;
    const rawOverfill = parseQuantityValue(f.overfillPct, 0);
    const overfill = isFinite(rawOverfill) ? Math.max(0, Math.min(500, rawOverfill)) : 0;

    if (!isFinite(d0) || !isFinite(db) || !isFinite(hef) || d0 <= db || hef <= 0 || db <= 0) {
      return { valid: false, holeError: d0 > 0 && db > 0 && d0 <= db };
    }

    const netIn3 = (Math.PI / 4) * (d0 * d0 - db * db) * hef;
    const holeIn3 = netIn3 * (1 + overfill / 100);
    const holeOz = holeIn3 / 1.8046875;
    const holeMl = holeIn3 * 16.387064;
    if (!isFinite(holeMl) || !isFinite(holeOz) || holeMl <= 0) {
      return { valid: false, holeError: false };
    }

    // Cap extreme hole counts so total volume/cartridges can never overflow into Infinity
    const MAX_HILTI_HOLES = 1000000;
    const validQty = isFinite(qty) && qty > 0 ? Math.min(qty, MAX_HILTI_HOLES) : 0;
    const totalOz = validQty > 0 ? holeOz * validQty : 0;
    const totalMl = validQty > 0 ? holeMl * validQty : 0;
    if (!isFinite(totalOz) || !isFinite(totalMl)) {
      return { valid: false, holeError: false };
    }

    // Usable fl oz per foil pack after Hilti initial nozzle purge (2-4 strokes)
    const usable11Oz = 10.0;
    const usable16Oz = 15.4;

    const holesPer11 = holeOz > 0 ? Math.floor(usable11Oz / holeOz) : 0;
    const holesPer16 = holeOz > 0 ? Math.floor(usable16Oz / holeOz) : 0;
    const packs11 = totalOz > 0 ? Math.ceil(totalOz / usable11Oz) : 0;
    const packs16 = totalOz > 0 ? Math.ceil(totalOz / usable16Oz) : 0;
    if (!isFinite(packs11) || !isFinite(packs16)) {
      return { valid: false, holeError: false };
    }

    // HDE 500 cordless dial math (5 mL per whole step, 2.5 mL per small click, max 70 mL/pull)
    // Round UP to the next 2.5 mL click so structural anchor holes are never under-filled.
    const pulls = Math.max(1, Math.ceil(holeMl / 70));
    const mlPerPull = holeMl / pulls;
    let halfSteps = Math.max(2, Math.min(28, Math.ceil(mlPerPull / 2.5)));
    const wholeNum = Math.floor(halfSteps / 2); // 1..14
    const smallClicks = halfSteps % 2;          // 0 or 1
    const nuronMlBase = wholeNum * 5;           // 5..70 mL
    const manualStrokes = Math.max(1, Math.ceil((holeMl / 13) * 2) / 2);
    const fillDepthIn = hef * (2 / 3);

    return {
      valid: true,
      d0,
      db,
      hef,
      qty: validQty,
      holeIn3,
      holeOz,
      holeMl,
      totalOz,
      totalMl,
      holesPer11,
      holesPer16,
      packs11,
      packs16,
      pulls,
      mlPerPull,
      wholeNum,
      smallClicks,
      nuronMlBase,
      manualStrokes,
      fillDepthIn
    };
  }

  function buildHiltiDialSvg(dispenserId, res) {
    if (dispenserId === 'hdm-500') {
      const fillLabel = res.valid ? `${fmtNum(res.fillDepthIn, 1)}"` : '2/3 Depth';
      const depthLabel = res.valid ? `${fmtNum(res.hef, 1)}"` : 'Embed';
      const strokesLabel = res.valid ? `~${fmtNum(res.manualStrokes, 1)} strokes / hole` : 'Fill bottom 2/3 of hole';
      return `
        <svg viewBox="0 0 260 150" class="w-full max-w-[260px] mx-auto block" role="img" aria-label="Manual HDM 500 Hole Fill Guide">
          <rect x="20" y="20" width="220" height="110" rx="10" fill="#1e293b" stroke="#334155" stroke-width="1.5"/>
          <rect x="95" y="20" width="70" height="92" fill="#0f172a" stroke="#475569" stroke-width="1.5"/>
          <rect x="97" y="52" width="66" height="58" fill="#dc2626" fill-opacity="0.72"/>
          <line x1="88" y1="52" x2="172" y2="52" stroke="#fbbf24" stroke-width="2" stroke-dasharray="4 3"/>
          <text x="178" y="56" fill="#fbbf24" font-size="10" font-weight="800" font-family="ui-monospace,monospace">2/3 Fill (${esc(fillLabel)})</text>
          <line x1="78" y1="20" x2="78" y2="112" stroke="#38bdf8" stroke-width="1.5"/>
          <line x1="73" y1="20" x2="83" y2="20" stroke="#38bdf8" stroke-width="1.5"/>
          <line x1="73" y1="112" x2="83" y2="112" stroke="#38bdf8" stroke-width="1.5"/>
          <text x="70" y="70" text-anchor="end" fill="#38bdf8" font-size="10" font-weight="800" font-family="ui-monospace,monospace">${esc(depthLabel)}</text>
          <text x="130" y="139" text-anchor="middle" fill="#e2e8f0" font-size="10" font-weight="700" font-family="system-ui,sans-serif">${esc(strokesLabel)}</text>
        </svg>
      `;
    }

    const isNuron = dispenserId === 'hde-22';
    // 14 major positions from -50 deg (setting 1) to +210 deg (setting 14), 20 deg apart
    // OFF sits at -90 deg (top center)
    const cx = 110, cy = 110, rOuter = 98, rLabel = 80, rKnob = 62;
    const activeSetting = res.valid ? (res.wholeNum + res.smallClicks * 0.5) : 1;
    const pointerAngleDeg = res.valid ? (-50 + (activeSetting - 1) * 20) : -90;

    let ticksSvg = '';
    for (let s = 1; s <= 14; s++) {
      const deg = -50 + (s - 1) * 20;
      const rad = (deg * Math.PI) / 180;
      const lx = cx + rLabel * Math.cos(rad);
      const ly = cy + rLabel * Math.sin(rad);
      if (s % 2 === 1) {
        const lbl = isNuron ? String(s * 5) : String(s);
        ticksSvg += `<text x="${lx.toFixed(1)}" y="${(ly + 4).toFixed(1)}" text-anchor="middle" fill="#0f172a" font-size="${isNuron ? '11' : '12.5'}" font-weight="900" font-family="system-ui,sans-serif">${lbl}</text>`;
      } else {
        ticksSvg += `<circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="4.2" fill="#0f172a"/>`;
      }
      // Small half-click indicator dot between settings
      if (s < 14) {
        const hDeg = deg + 10;
        const hRad = (hDeg * Math.PI) / 180;
        const hx = cx + (rLabel + 2) * Math.cos(hRad);
        const hy = cy + (rLabel + 2) * Math.sin(hRad);
        ticksSvg += `<circle cx="${hx.toFixed(1)}" cy="${hy.toFixed(1)}" r="1.6" fill="#450a0a" opacity="0.65"/>`;
      }
    }

    return `
      <svg viewBox="0 0 220 220" class="w-44 h-44 mx-auto block select-none" role="img" aria-label="Hilti HDE Dosage Dial Indicator">
        <circle cx="${cx}" cy="${cy}" r="${rOuter}" fill="#dc2626" stroke="#0f172a" stroke-width="4.5"/>
        <text x="${cx}" y="31" text-anchor="middle" fill="#0f172a" font-size="11" font-weight="900" font-family="system-ui,sans-serif">OFF</text>
        <text x="136" y="34" text-anchor="middle" fill="#0f172a" font-size="11" font-weight="900">↦</text>
        <text x="64" y="54" text-anchor="middle" fill="#0f172a" font-size="11" font-weight="900">»</text>
        ${ticksSvg}
        <circle cx="${cx}" cy="${cy}" r="${rKnob}" fill="#1e293b" stroke="#020617" stroke-width="3.5"/>
        <circle cx="${cx}" cy="${cy}" r="${rKnob - 9}" fill="#0f172a"/>
        <g transform="rotate(${pointerAngleDeg.toFixed(1)} ${cx} ${cy})">
          <path d="M ${cx - 52} ${cy - 13} L ${cx + 34} ${cy - 13} L ${cx + 56} ${cy} L ${cx + 34} ${cy + 13} L ${cx - 52} ${cy + 13} Z"
            fill="#334155" stroke="#020617" stroke-width="3" stroke-linejoin="round"/>
          <circle cx="${cx + 42}" cy="${cy}" r="3.5" fill="#fbbf24"/>
        </g>
      </svg>
    `;
  }

  function formatHiltiDialText(dispenser, res) {
    let headline = 'Enter embedment depth to calculate dial setting';
    let sub = '';
    if (res && res.valid) {
      if (dispenser === 'hdm-500') {
        headline = `Fill to ${fmtNum(res.fillDepthIn, 1)}" depth (2/3 of hole)`;
        sub = `Approx. ${fmtNum(res.manualStrokes, 1)} full manual trigger strokes per hole`;
      } else if (dispenser === 'hde-22') {
        const clickTxt = res.smallClicks ? ' + 1 small click' : ' + 0 small clicks';
        const pullPrefix = res.pulls > 1 ? `${res.pulls} pulls at ` : 'Set dial to ';
        const dispensedMl = res.wholeNum * 5 + res.smallClicks * 2.5;
        headline = `${pullPrefix}${res.nuronMlBase} mL${clickTxt}`;
        sub = `${fmtNum(dispensedMl, 1)} mL (${fmtNum(dispensedMl / 29.5735, 2)} fl oz) dispensed/pull · req ${fmtNum(res.mlPerPull, 1)} mL`;
      } else {
        const clickTxt = res.smallClicks ? ' + 1 small click' : ' + 0 small clicks';
        const pullPrefix = res.pulls > 1 ? `${res.pulls} pulls at ` : 'Turn dial to ';
        const dispensedMl = res.wholeNum * 5 + res.smallClicks * 2.5;
        headline = `${pullPrefix}${res.wholeNum}${clickTxt}`;
        sub = `Setting ${res.wholeNum}${res.smallClicks ? '.5' : ''} (${fmtNum(dispensedMl, 1)} mL / ${fmtNum(dispensedMl / 29.5735, 2)} fl oz dispensed · req ${fmtNum(res.mlPerPull, 1)} mL)`;
      }
    } else if (res && res.holeError) {
      headline = 'Hole diameter must be larger than bar/rod diameter';
    }
    return { headline, sub };
  }

  function renderHiltiTab(wrap) {
    const f = cState.hiltiForm;
    const res = computeHiltiEpoxy(f);
    if (f.anchorType !== 'rod') f.anchorType = 'rebar';
    const presets = f.anchorType === 'rod' ? HILTI_ROD_PRESETS : HILTI_REBAR_PRESETS;
    const activeDispenser = HILTI_DISPENSERS.find((d) => d.id === f.dispenser) || HILTI_DISPENSERS[0];
    const { headline: dialHeadline, sub: dialSub } = formatHiltiDialText(f.dispenser, res);

    wrap.innerHTML = `
      <div class="flex-1 min-h-0 overflow-y-auto custom-scroll p-2.5">
        <div class="act-calc-scroll-inner max-w-md mx-auto space-y-2.5 pb-6">
          <!-- Dispenser / Gun Selector with Tool Images -->
        <div class="rounded-xl bg-slate-900 border border-slate-800 p-2.5 space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-[11px] font-extrabold uppercase tracking-wider text-slate-300">Select Hilti Dispenser</span>
            <span class="text-[10px] font-mono font-bold text-red-400">${esc(activeDispenser.name)}</span>
          </div>
          <div class="grid grid-cols-3 gap-1.5">
            ${HILTI_DISPENSERS.map((d) => {
              const on = f.dispenser === d.id;
              return `
                <button type="button" data-hilti-gun="${d.id}"
                  class="rounded-xl p-1.5 text-center border transition flex flex-col items-center gap-1 ${
                    on
                      ? 'bg-red-950/50 border-red-500 ring-2 ring-red-500/40 shadow-md'
                      : 'bg-slate-950/80 border-slate-800 hover:border-slate-600'
                  }">
                  <div class="w-full aspect-[4/3] rounded-lg bg-white overflow-hidden flex items-center justify-center p-1">
                    <img src="${d.img}" alt="${esc(d.name)}" class="w-full h-full object-contain" loading="eager" />
                  </div>
                  <div class="text-[11px] font-extrabold leading-tight ${on ? 'text-white' : 'text-slate-200'}">${esc(d.name)}</div>
                  <div class="text-[9px] font-mono leading-tight ${on ? 'text-red-300' : 'text-slate-400'}">${esc(d.sub)}</div>
                </button>
              `;
            }).join('')}
          </div>
        </div>

        <!-- Anchor & Hole Inputs -->
        <div class="rounded-xl bg-slate-900 border border-slate-800 p-3 space-y-2.5">
          <div class="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-slate-950 border border-slate-800">
            ${[
              ['rebar', 'Rebar'],
              ['rod', 'Threaded Rod']
            ].map(([k, lbl]) => `
              <button type="button" data-hilti-type="${k}"
                class="h-7 rounded-md text-[11px] font-extrabold transition ${
                  f.anchorType === k ? 'bg-red-600 text-white shadow-sm' : 'text-slate-300 hover:text-white'
                }">${lbl}</button>
            `).join('')}
          </div>

          <div>
            <label class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">
              ${f.anchorType === 'rebar' ? 'Rebar Size' : 'Threaded Rod Size'}
            </label>
            <select id="hiltiSizeSelect"
              class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-xs font-bold text-white focus:outline-none focus:border-red-500">
              ${presets.map((p) => `
                <option value="${esc(p.key)}" ${f.sizeKey === p.key ? 'selected' : ''}>
                  ${esc(p.label)} — Std Bit ${esc(p.holeFrac)}
                </option>
              `).join('')}
            </select>
          </div>

          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">
                Embedment Depth (in)
              </label>
              <input id="hiltiEmbedInput" type="text" inputmode="decimal" autocomplete="off"
                value="${esc(f.embedIn)}" placeholder="e.g. 6 or 6-1/2"
                class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-sm font-mono font-bold text-white focus:outline-none focus:border-red-500" />
            </div>
            <div>
              <label class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">
                Number of Holes
              </label>
              <input id="hiltiHolesInput" type="text" inputmode="numeric" autocomplete="off"
                value="${esc(f.holes)}" placeholder="e.g. 50"
                class="w-full h-9 px-2.5 rounded-lg bg-slate-950 border border-slate-700 text-sm font-mono font-bold text-white focus:outline-none focus:border-red-500" />
            </div>
          </div>

          <div class="flex items-center justify-between gap-2 pt-0.5">
            <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Overfill Margin</span>
            <div class="flex items-center gap-1">
              ${[0, 20, 30].map((pct) => `
                <button type="button" data-hilti-overfill="${pct}"
                  class="px-2 py-1 rounded-md text-[10px] font-extrabold border transition ${
                    Number(f.overfillPct) === pct
                      ? 'bg-red-600 border-red-500 text-white'
                      : 'bg-slate-950 border-slate-700 text-slate-300 hover:text-white'
                  }">${pct === 0 ? '0% Net' : pct === 20 ? '20% Std' : '30% Rough'}</button>
              `).join('')}
            </div>
          </div>
        </div>

        <!-- Live Results: Foil Pack Counts & Per-Hole Volume -->
        <div id="hiltiResultsPanel" class="space-y-2.5">
          <div class="rounded-xl bg-slate-900 border border-slate-800 p-3 space-y-2.5">
            <div class="grid grid-cols-2 gap-2">
              <div class="rounded-xl bg-slate-950 border border-slate-800 p-2.5 text-center">
                <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">11.1 oz Packs</div>
                <div id="hiltiPacks11Val" class="text-2xl font-mono font-black text-amber-300 leading-tight mt-0.5">
                  ${res.valid && res.qty > 0 ? res.packs11 : '—'}
                </div>
                <div id="hiltiHolesPer11Val" class="text-[10px] font-mono text-slate-400 mt-0.5">
                  ${res.valid ? `~${res.holesPer11} holes / pack` : '10.0 oz usable'}
                </div>
              </div>
              <div class="rounded-xl bg-slate-950 border border-emerald-500/40 p-2.5 text-center">
                <div class="text-[10px] font-bold uppercase tracking-wider text-emerald-300">16.9 oz Packs</div>
                <div id="hiltiPacks16Val" class="text-2xl font-mono font-black text-emerald-400 leading-tight mt-0.5">
                  ${res.valid && res.qty > 0 ? res.packs16 : '—'}
                </div>
                <div id="hiltiHolesPer16Val" class="text-[10px] font-mono text-slate-400 mt-0.5">
                  ${res.valid ? `~${res.holesPer16} holes / pack` : '15.4 oz usable'}
                </div>
              </div>
            </div>

            <div class="grid grid-cols-2 gap-2 text-center pt-1 border-t border-slate-800/80">
              <div>
                <div class="text-[10px] font-bold uppercase text-slate-400">Per Hole</div>
                <div id="hiltiPerHoleVal" class="text-xs font-mono font-extrabold text-white">
                  ${res.valid ? `${fmtNum(res.holeOz, 2)} fl oz (${fmtNum(res.holeMl, 1)} mL)` : '—'}
                </div>
              </div>
              <div>
                <div class="text-[10px] font-bold uppercase text-slate-400">Total Epoxy</div>
                <div id="hiltiTotalVolVal" class="text-xs font-mono font-extrabold text-sky-300">
                  ${res.valid && res.qty > 0 ? `${fmtNum(res.totalOz, 1)} fl oz (${fmtNum(res.totalMl, 0)} mL)` : '—'}
                </div>
              </div>
            </div>
          </div>

          <!-- Dispenser Dial / Fill Indicator Graphic -->
          <div class="rounded-xl bg-slate-900 border border-slate-800 p-3 text-center space-y-2">
            <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
              ${esc(activeDispenser.name)} Dosage Setting
            </div>
            <div id="hiltiDialSvgWrap">
              ${buildHiltiDialSvg(f.dispenser, res)}
            </div>
            <div id="hiltiDialHeadline" class="text-sm font-extrabold ${res.valid ? 'text-white' : 'text-slate-400'}">
              ${esc(dialHeadline)}
            </div>
            <div id="hiltiDialSub" class="text-[11px] font-mono text-slate-400">
              ${esc(dialSub)}
            </div>
          </div>
        </div>
      </div>
      </div>
    `;

    const refreshHiltiOutputs = () => {
      const r = computeHiltiEpoxy(f);
      const p11 = document.getElementById('hiltiPacks11Val');
      const hp11 = document.getElementById('hiltiHolesPer11Val');
      const p16 = document.getElementById('hiltiPacks16Val');
      const hp16 = document.getElementById('hiltiHolesPer16Val');
      const perHole = document.getElementById('hiltiPerHoleVal');
      const totVol = document.getElementById('hiltiTotalVolVal');
      const svgWrap = document.getElementById('hiltiDialSvgWrap');
      const headEl = document.getElementById('hiltiDialHeadline');
      const subEl = document.getElementById('hiltiDialSub');

      if (p11) p11.textContent = r.valid && r.qty > 0 ? String(r.packs11) : '—';
      if (hp11) hp11.textContent = r.valid ? `~${r.holesPer11} holes / pack` : '10.0 oz usable';
      if (p16) p16.textContent = r.valid && r.qty > 0 ? String(r.packs16) : '—';
      if (hp16) hp16.textContent = r.valid ? `~${r.holesPer16} holes / pack` : '15.4 oz usable';
      if (perHole) perHole.textContent = r.valid ? `${fmtNum(r.holeOz, 2)} fl oz (${fmtNum(r.holeMl, 1)} mL)` : '—';
      if (totVol) totVol.textContent = r.valid && r.qty > 0 ? `${fmtNum(r.totalOz, 1)} fl oz (${fmtNum(r.totalMl, 0)} mL)` : '—';
      if (svgWrap) svgWrap.innerHTML = buildHiltiDialSvg(f.dispenser, r);

      const { headline: hTxt, sub: sTxt } = formatHiltiDialText(f.dispenser, r);
      if (headEl) {
        headEl.textContent = hTxt;
        headEl.className = `text-sm font-extrabold ${r.valid ? 'text-white' : 'text-slate-400'}`;
      }
      if (subEl) subEl.textContent = sTxt;
    };

    wrap.querySelectorAll('[data-hilti-gun]').forEach((btn) => {
      btn.onclick = () => {
        f.dispenser = btn.getAttribute('data-hilti-gun');
        schedulePersistState();
        renderHiltiTab(wrap);
      };
    });

    wrap.querySelectorAll('[data-hilti-type]').forEach((btn) => {
      btn.onclick = () => {
        const nextType = btn.getAttribute('data-hilti-type');
        f.anchorType = nextType;
        if (nextType === 'rebar') {
          const p = HILTI_REBAR_PRESETS[1]; // #4
          f.sizeKey = p.key;
          f.barDia = String(p.bar);
          f.holeDia = String(p.hole);
        } else if (nextType === 'rod') {
          const p = HILTI_ROD_PRESETS[1]; // 1/2"
          f.sizeKey = p.key;
          f.barDia = String(p.bar);
          f.holeDia = String(p.hole);
        }
        schedulePersistState();
        renderHiltiTab(wrap);
      };
    });

    wrap.querySelectorAll('[data-hilti-overfill]').forEach((btn) => {
      btn.onclick = () => {
        f.overfillPct = Number(btn.getAttribute('data-hilti-overfill')) || 0;
        schedulePersistState();
        renderHiltiTab(wrap);
      };
    });

    const sizeSel = document.getElementById('hiltiSizeSelect');
    if (sizeSel) {
      sizeSel.onchange = () => {
        const list = f.anchorType === 'rod' ? HILTI_ROD_PRESETS : HILTI_REBAR_PRESETS;
        const found = list.find((p) => p.key === sizeSel.value);
        if (found) {
          f.sizeKey = found.key;
          f.barDia = String(found.bar);
          f.holeDia = String(found.hole);
          schedulePersistState();
          refreshHiltiOutputs();
        }
      };
    }

    const bindNum = (id, key) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.oninput = () => {
        f[key] = el.value;
        schedulePersistState();
        refreshHiltiOutputs();
      };
    };
    bindNum('hiltiEmbedInput', 'embedIn');
    bindNum('hiltiHolesInput', 'holes');
  }

  function renderTapeTab(wrap) {
    const rows = cState.tape.length
      ? cState.tape
          .map(
            (t) => `
              <button type="button" data-load-tape="${esc(t.id)}"
                class="w-full text-left px-3 py-2.5 flex items-center justify-between gap-2 hover:bg-slate-800/70 transition">
                <div class="min-w-0">
                  <div class="text-[11px] font-mono text-slate-400 truncate">${esc(t.expr)}</div>
                  <div class="text-sm font-extrabold font-mono text-white">${esc(t.display)}</div>
                </div>
                <span class="px-2 py-1 rounded bg-slate-800 border border-slate-700 text-[10px] font-bold text-sky-300 shrink-0">Use ↗</span>
              </button>`
          )
          .join('')
      : `<div class="py-12 text-center text-xs text-slate-500">No calculations yet. Completed math appears here and saves offline.</div>`;

    wrap.innerHTML = `
      <div class="flex-1 min-h-0 overflow-y-auto custom-scroll p-2.5">
        <div class="act-calc-scroll-inner max-w-md mx-auto space-y-2.5 pb-4">
          <div class="flex items-center justify-between px-1">
            <span class="text-xs font-bold text-slate-300">Tap any result to load into keypad</span>
            ${
              cState.tape.length
                ? `<button id="actCalcClearTapeBtn" type="button" class="px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 text-xs font-bold">Clear Tape</button>`
                : ''
            }
          </div>
          <div class="rounded-xl bg-slate-900 border border-slate-800 divide-y divide-slate-800 overflow-hidden">
            ${rows}
          </div>
        </div>
      </div>
    `;

    const clrBtn = document.getElementById('actCalcClearTapeBtn');
    if (clrBtn) {
      clrBtn.onclick = () => {
        cState.tape = [];
        persistState();
        renderCalcBody();
      };
    }

    wrap.querySelectorAll('[data-load-tape]').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.getAttribute('data-load-tape');
        const hit = cState.tape.find((x) => x.id === id);
        if (!hit || !hit.q) return;
        cState.entry = blankEntry();
        cState.current = { ...hit.q };
        cState.isNewEntry = true;
        cState.exprLine = hit.expr || '';
        cState.activeTab = 'keypad';
        renderCalcBody();
      };
    });
  }

  // =========================================================================
  // 10. DESKTOP KEYBOARD SUPPORT & ACT NAVIGATION HOOKS
  // =========================================================================
  document.addEventListener('keydown', (e) => {
    if (!cState.isOpen || cState.activeTab !== 'keypad') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const settingsModal = document.getElementById('actCalcSettingsModal');
    if (settingsModal && !settingsModal.classList.contains('hidden')) {
      if (e.key === 'Escape') settingsModal.classList.add('hidden');
      return;
    }
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;

    if (e.key >= '0' && e.key <= '9') { e.preventDefault(); pressDigit(e.key); }
    else if (e.key === '.') { e.preventDefault(); pressDigit('.'); }
    else if (e.key === '+') { e.preventDefault(); pressOperator('+'); }
    else if (e.key === '-') { e.preventDefault(); pressOperator('-'); }
    else if (e.key === '*') { e.preventDefault(); pressOperator('*'); }
    else if (e.key === '/') { e.preventDefault(); pressOperator('/'); }
    else if (e.key === '\\') { e.preventDefault(); pressFractionSlash(); }
    else if (e.key === 'Enter' || e.key === '=') { e.preventDefault(); pressEquals(); }
    else if (e.key === 'Backspace') { e.preventDefault(); pressBackspace(); }
    else if (e.key === 'Escape') { e.preventDefault(); pressAllClear(); }
    else if (e.key === 'f' || e.key === 'F' || e.key === "'") { e.preventDefault(); pressUnit('ft'); }
    else if (e.key === 'i' || e.key === 'I' || e.key === '"') { e.preventDefault(); pressUnit('in'); }
    else if (e.key === 'y' || e.key === 'Y') { e.preventDefault(); pressUnit('yd'); }
    else if (e.key === '%') { e.preventDefault(); pressPercent(); }
  });

  function openCalcView() {
    window.ACTBlueprints?.close?.();
    window.ACTCalendar?.close?.();
    window.ACTDocuments?.close?.();
    window.ACTTimekeeping?.close?.();

    [
      'viewCrew',
      'viewAdmin',
      'viewPmPortal',
      'roleWorkspaceQuickBar',
      'fieldFormsWorkspace',
      'otherModulePlaceholderCard'
    ].forEach((id) => document.getElementById(id)?.classList.add('hidden'));

    const otherView = document.getElementById('viewOtherModule');
    if (otherView) otherView.classList.remove('hidden');

    const view = ensureCalcView();
    positionCalcSection();
    view.classList.remove('hidden');
    cState.isOpen = true;

    const titleEl = document.getElementById('topBarPageTitle');
    if (titleEl) titleEl.textContent = 'Construction Calc';

    if (typeof closeSideMenu === 'function') closeSideMenu();
    renderCalcBody();
  }

  function closeCalcView() {
    cState.isOpen = false;
    cState.convMode = false;
    document.getElementById('viewConstructionCalc')?.classList.add('hidden');
    document.getElementById('actCalcSettingsModal')?.classList.add('hidden');
  }

  function installNavigationHooks() {
    const prevSelectMenu = window.selectMenuFeature;
    window.selectMenuFeature = function (featureKey) {
      if (featureKey === 'calc') {
        openCalcView();
        return;
      }
      closeCalcView();
      if (typeof prevSelectMenu === 'function') {
        return prevSelectMenu.apply(this, arguments);
      }
    };

    const prevOpenAdmin = window.openAdminPage;
    if (typeof prevOpenAdmin === 'function') {
      window.openAdminPage = function () {
        closeCalcView();
        return prevOpenAdmin.apply(this, arguments);
      };
    }

    const prevPersonalCard = window.openMyPersonalCardView;
    if (typeof prevPersonalCard === 'function') {
      window.openMyPersonalCardView = function () {
        closeCalcView();
        return prevPersonalCard.apply(this, arguments);
      };
    }

    const prevLogout = window.logoutUser;
    if (typeof prevLogout === 'function') {
      window.logoutUser = function () {
        closeCalcView();
        return prevLogout.apply(this, arguments);
      };
    }

    const prevRefreshRole = window.refreshRoleUiVisibility;
    if (typeof prevRefreshRole === 'function') {
      window.refreshRoleUiVisibility = function () {
        const res = prevRefreshRole.apply(this, arguments);
        ensureMenuButton();
        return res;
      };
    }

    const prevUpdateTopBar = window.updateTopBarIndicators;
    if (typeof prevUpdateTopBar === 'function') {
      window.updateTopBarIndicators = function () {
        const res = prevUpdateTopBar.apply(this, arguments);
        ensureMenuButton();
        return res;
      };
    }
  }

  window.ACTCalc = {
    open: openCalcView,
    close: closeCalcView,
    parseNumericValue,
    parseQuantityValue,
    computeRebarEstimate,
    computeHiltiEpoxy,
    HILTI_REBAR_PRESETS
  };

  function boot() {
    installNavigationHooks();
    ensureMenuButton();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
