import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectPrecisionMode,
  formatSignificantDecimal,
  roundToSignificantDigits,
  splitDouble,
} from './precision-mode.mjs';
import * as R from './precision-mode-reference.mjs';
import { parseFormulaInput } from './arithmetic-parser.mjs';
import { compileFormulaForGpu } from './core-engine.mjs';

// ---------- header directive ----------

test('detectPrecisionMode finds #precision-mode in the header comments only', () => {
  assert.equal(detectPrecisionMode('#precision-mode\nz'), true);
  assert.equal(detectPrecisionMode('  # precision-mode  \n\nsin(z)'), true);
  assert.equal(detectPrecisionMode('# my demo\n#precision-mode\nz'), true);
  assert.equal(detectPrecisionMode('\r\n#PRECISION-MODE\r\nz'), true);
  assert.equal(detectPrecisionMode('z\n#precision-mode'), false);
  assert.equal(detectPrecisionMode('z # precision-mode'), false);
  assert.equal(detectPrecisionMode('#precision-modes\nz'), false);
  assert.equal(detectPrecisionMode('sin(z)'), false);
});

test('parser records precision mode on the AST root and still parses the formula', () => {
  const on = parseFormulaInput('#precision-mode\nsin(z) $ z - D1');
  assert.equal(on.ok, true);
  assert.equal(on.value.precisionMode, true);
  const off = parseFormulaInput('sin(z) $ z - D1');
  assert.equal(off.ok, true);
  assert.notEqual(off.value.precisionMode, true);
});

// ---------- shader generation ----------

const SAMPLE =
  'set c = (z - W0)/(W1 - W0) in\n' +
  'let f(set w) = if abs(w) < 2 && w.x > -1 then conj(w)^2 + exp(w) / ln(w) else floor(w) in\n' +
  'f(c) + atan(c) + sqrt(c) + arg(c) + abs2(c) + isnan(c) + tan(c) + D1 + RA';

test('precision mode compiles every value as a complex double-float vec4', () => {
  const ast = parseFormulaInput(`#precision-mode\n${SAMPLE}`).value;
  const compiled = compileFormulaForGpu(ast);
  assert.equal(compiled.precisionMode, true);
  const src = compiled.fragmentSource;
  assert.match(src, /uniform float u_one;/);
  assert.match(src, /uniform vec4 u_wOffsets\[2\];/);
  assert.match(src, /uniform vec4 u_dynamicOffsets\[/);
  assert.match(src, /vec4 f\(vec4 z\) \{/);
  for (const fn of ['dc_add', 'dc_sub', 'dc_mul', 'dc_div', 'dc_exp', 'dc_ln', 'dc_atan', 'dc_sqrt', 'dc_tan', 'dc_floor', 'dc_pow_int', 'dc_abs', 'df_lt', 'df_gt', 'dc_is_error']) {
    assert.ok(src.includes(`${fn}(`), `expected ${fn} in the precision shader`);
  }
  const formulaPart = src.slice(src.indexOf('// ===== end of double-float library ====='));
  assert.doesNotMatch(formulaPart.split('vec3 reflexColor')[0], /\bvec2 _/, 'no single-precision temporaries');
  assert.doesNotMatch(formulaPart, /\bc_mul\(|\bc_div\(|\bc_exp\(/);
});

test('default mode output is unchanged by the precision-mode code path', () => {
  const ast = parseFormulaInput(SAMPLE).value;
  const compiled = compileFormulaForGpu(ast);
  assert.equal(compiled.precisionMode, false);
  assert.doesNotMatch(compiled.fragmentSource, /u_one|df_add|dc_/);
  assert.match(compiled.fragmentSource, /vec2 f\(vec2 z\) \{/);
});

test('compileFormulaForGpu options override the AST flag', () => {
  const ast = parseFormulaInput('sin(z)').value;
  assert.equal(compileFormulaForGpu(ast, { precisionMode: true }).precisionMode, true);
});

test('constants are split into hi/lo words in precision mode', () => {
  const ast = parseFormulaInput('#precision-mode\nz * 3.14159265358979').value;
  const src = compileFormulaForGpu(ast).fragmentSource;
  const [hi, lo] = splitDouble(3.14159265358979);
  assert.ok(lo !== 0);
  assert.ok(src.includes(`vec4(${hi}, ${lo}, 0.0, 0.0)`));
});

// ---------- number formatting for fingers / URLs ----------

test('significant-digit rounding and plain decimal formatting', () => {
  assert.equal(roundToSignificantDigits(111.5198606412345678), 111.519860641235);
  assert.equal(formatSignificantDecimal(1.5e-7), '0.00000015');
  assert.equal(formatSignificantDecimal(-2.5778), '-2.5778');
  assert.equal(formatSignificantDecimal(0), '0');
  assert.equal(formatSignificantDecimal(-4.9e9), '-4900000000');
  assert.equal(formatSignificantDecimal(111.51986064123456), '111.519860641235');
  const v = 0.123456789012345;
  assert.equal(Number(formatSignificantDecimal(v)), roundToSignificantDigits(v));
});

// ---------- double-float algorithms (float32 twin of the GLSL) ----------

function lcg(seed) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

function worstError(samples, gen, fn, ref, { relative = true } = {}) {
  let worst = 0;
  for (let i = 0; i < samples; i += 1) {
    const args = gen().map((a) => splitDouble(a));
    const exact = ref(...args.map(R.toNumber));
    const got = R.toNumber(fn(...args));
    const err = Math.abs(got - exact) / (relative ? Math.max(Math.abs(exact), 1e-300) : 1);
    if (err > worst) worst = err;
  }
  return worst;
}

for (const builtinError of [0, 3e-7]) {
  test(`double-float routines reach ~1e-14 (GPU built-in error ${builtinError})`, () => {
    R.setBuiltinError(builtinError);
    try {
      const rnd = lcg(12345);
      const pair = (lo, hi) => () => [lo + (hi - lo) * rnd(), lo + (hi - lo) * rnd()];
      const one = (lo, hi) => () => [lo + (hi - lo) * rnd()];
      const n = 3000;
      assert.ok(worstError(n, pair(-1e3, 1e3), R.dfAdd, (a, b) => a + b, { relative: false }) < 1e-11);
      assert.ok(worstError(n, pair(-1e3, 1e3), R.dfMul, (a, b) => a * b) < 5e-14);
      assert.ok(worstError(n, pair(-1e3, 1e3), R.dfDiv, (a, b) => a / b) < 5e-14);
      assert.ok(worstError(n, one(1e-6, 1e4), R.dfSqrt, Math.sqrt) < 5e-14);
      assert.ok(worstError(n, one(-60, 60), R.dfExp, Math.exp) < 5e-14);
      assert.ok(worstError(n, () => [Math.exp(-60 + 120 * rnd())], R.dfLn, Math.log, { relative: false }) < 5e-13);
      assert.ok(worstError(n, one(-400, 400), (a) => R.dfSinCos(a).s, Math.sin, { relative: false }) < 5e-14);
      assert.ok(worstError(n, one(-400, 400), (a) => R.dfSinCos(a).c, Math.cos, { relative: false }) < 5e-14);
      assert.ok(worstError(n, one(-40, 40), (a) => R.dfSinhCosh(a).sh, Math.sinh) < 5e-13);
      assert.ok(worstError(n, one(-40, 40), (a) => R.dfSinhCosh(a).ch, Math.cosh) < 5e-13);
      assert.ok(worstError(n, pair(-10, 10), R.dfAtan2, Math.atan2, { relative: false }) < 5e-14);
    } finally {
      R.setBuiltinError(0);
    }
  });
}

test('double-float resolves differences that float32 cannot (Viktor Kuncak\'s Collatz zoom)', () => {
  // Two points 1e-10 apart near 111.52 + 1.87i: identical in float32,
  // distinct in double-float, and G evaluated on both matches doubles.
  const a = 111.51986064;
  const b = a + 1e-10;
  assert.equal(Math.fround(a), Math.fround(b));
  const da = splitDouble(a);
  const db = splitDouble(b);
  const diff = R.toNumber(R.dfSub(db, da));
  assert.ok(Math.abs(diff - 1e-10) < 1e-12, `diff=${diff}`);
});

// ---------- cost of precision mode for the Collatz explorer ----------

// One loop iteration of the Collatz formula used in the shared links:
//   H(w) = w + 1/4 - (w/2 + 1/4) cos(pi w) + t (1/2 - cos(pi w)) sin(pi w) / pi
// plus the escape tests and classification, for an orbit that is still running
// (the most common and most expensive case). `ops` is either the float32 or the
// double-float implementation, both counting every float operation.
function collatzIteration(ops, k) {
  const { c, add, sub, mul, div, cos, sin, exp, abs, floor, re, im } = ops;
  const w = c(111.51986064, 1.86845747);
  const p = c(Math.PI);
  const t = c(1);
  // fw: esc(w), then H(w)
  const esc = (v) => {
    abs(v);
    abs(im(v));
  };
  esc(w);
  const cw = cos(mul(p, w));
  const left = sub(add(w, c(0.25)), mul(add(div(w, c(2)), c(0.25)), cw));
  const right = div(mul(mul(t, sub(c(0.5), cw)), sin(mul(p, w))), p);
  add(left, right);
  // fcol: esc(w), then classify(k, w) falling through to band(k)
  esc(w);
  abs(w);
  abs(sub(w, c(1)));
  abs(sub(w, c(2)));
  abs(sub(w, c(1.1925319)));
  abs(sub(w, c(2.1386563)));
  abs(im(w));
  abs(sub(re(w), floor(add(re(w), c(0.5)))));
  const kk = c(k);
  const u = sub(mul(c(0.09), kk), floor(mul(c(0.09), kk)));
  const amp = add(c(0.3), mul(c(0.12), cos(mul(c(1.8), kk))));
  mul(amp, exp(mul(c(0, 1), sub(c(0.6), mul(c(2.8), u)))));
}

const floatOps = {
  c: R.cf,
  add: R.cAdd,
  sub: R.cSub,
  mul: R.cMul,
  div: R.cDiv,
  cos: R.cCos,
  sin: R.cSin,
  exp: R.cExp,
  abs: (v) => R.cf(R.cAbs(v)),
  floor: (v) => ({ re: R.cFloorScalar(v.re), im: R.cFloorScalar(v.im) }),
  re: (v) => ({ re: v.re, im: 0 }),
  im: (v) => ({ re: v.im, im: 0 }),
};

const dfOps = {
  c: R.dc,
  add: R.dcAdd,
  sub: R.dcSub,
  mul: R.dcMul,
  div: R.dcDiv,
  cos: R.dcCos,
  sin: R.dcSin,
  exp: R.dcExp,
  abs: (v) => ({ re: R.dcAbs(v), im: [0, 0] }),
  floor: (v) => ({ re: R.dfFloor(v.re), im: R.dfFloor(v.im) }),
  re: (v) => ({ re: v.re, im: [0, 0] }),
  im: (v) => ({ re: v.im, im: [0, 0] }),
};

export function measureCollatzCost() {
  R.resetOpCounter();
  collatzIteration(floatOps, 10);
  const single = { ...R.opCounter, total: R.totalOps() };
  R.resetOpCounter();
  collatzIteration(dfOps, 10);
  const precise = { ...R.opCounter, total: R.totalOps() };
  return { single, precise, ratio: precise.total / single.total };
}

test('precision mode costs a bounded multiple of float operations for the Collatz step', (t) => {
  const { single, precise, ratio } = measureCollatzCost();
  t.diagnostic(`float32 iteration: ${JSON.stringify(single)}`);
  t.diagnostic(`double-float iteration: ${JSON.stringify(precise)}`);
  t.diagnostic(`ratio: ${ratio.toFixed(1)}x`);
  assert.ok(ratio > 5 && ratio < 600, `unexpected ratio ${ratio}`);
});

// ---------- integer error-free transformations ----------

// Exact value of a float as BigInt numerator over 2^200.
function exactScaled(x) {
  if (x === 0) return 0n;
  const buf = new Float32Array([x]);
  const bits = new Uint32Array(buf.buffer)[0];
  const e = (bits >>> 23) & 0xff;
  if (e === 0) return 0n;
  const m = BigInt((bits & 0x7fffff) | 0x800000);
  const value = m << BigInt(e - 150 + 200);
  return bits >>> 31 ? -value : value;
}

function randomFloat(random, lo, hi) {
  const mag = Math.exp(Math.log(lo) + random() * (Math.log(hi) - Math.log(lo)));
  return Math.fround((random() < 0.5 ? -1 : 1) * mag);
}

function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function eftInputs(count) {
  const random = seeded(7);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const a = randomFloat(random, 1e-20, 1e20);
    const kind = i % 5;
    let b;
    if (kind === 0) b = randomFloat(random, 1e-20, 1e20);
    else if (kind === 1) b = Math.fround(a * randomFloat(random, 1e-12, 1e-6)); // much smaller
    else if (kind === 2) b = Math.fround(-a * (1 + randomFloat(random, 1e-7, 1e-3))); // cancellation
    else if (kind === 3) b = Math.fround(a * randomFloat(random, 0.5, 2)); // similar size
    else b = Math.fround(2 ** Math.round(Math.log2(Math.abs(a))) * (random() < 0.5 ? -1 : 1)); // powers of two
    out.push([a, b]);
  }
  return out;
}

test('integer twoSum is exact: a + b = s + e', () => {
  for (const [a, b] of eftInputs(20000)) {
    const [s, e] = R.twoSum(a, b);
    assert.equal(s, Math.fround(a + b));
    assert.equal(exactScaled(s) + exactScaled(e), exactScaled(a) + exactScaled(b), `twoSum(${a}, ${b})`);
  }
});

test('integer twoProd is exact: a * b = p + e', () => {
  for (const [a, b0] of eftInputs(20000)) {
    const b = Math.abs(b0) > 1e15 || Math.abs(b0) < 1e-15 ? Math.fround(b0 / 1e10 || 1.5) : b0;
    if (Math.abs(a * b) < 1e-30 || Math.abs(a * b) > 1e30) continue; // keep e normal
    const [p, e] = R.twoProd(a, b);
    assert.equal(p + e, a * b, `twoProd(${a}, ${b})`); // a*b is exact in a double
  }
});

test('error terms stay exact when the compiler rounds the main result differently', () => {
  // Mimic a compiler that fuses or reorders: the float result is off by one ulp.
  const nudge = (x, dir) => {
    const buf = new Float32Array([x]);
    const u = new Uint32Array(buf.buffer);
    u[0] += dir;
    return buf[0];
  };
  let i = 0;
  R.eftHooks.sum = (a, b) => nudge(Math.fround(a + b), (i++ % 3) - 1);
  R.eftHooks.prod = (a, b) => nudge(Math.fround(a * b), (i++ % 3) - 1);
  try {
    for (const [a, b] of eftInputs(5000)) {
      const [s, e] = R.twoSum(a, b);
      const want = a + b;
      assert.ok(Math.abs(s + e - want) <= Math.abs(want) * 2 ** -46, `twoSum(${a}, ${b})`);
      if (Math.abs(a * b) < 1e-30 || Math.abs(a * b) > 1e30) continue;
      const [p, f] = R.twoProd(a, b);
      assert.ok(Math.abs(p + f - a * b) <= Math.abs(a * b) * 2 ** -46, `twoProd(${a}, ${b})`);
    }
  } finally {
    R.eftHooks.sum = null;
    R.eftHooks.prod = null;
  }
});
