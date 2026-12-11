// Test-only JavaScript twin of the GLSL double-float library in
// precision-mode.mjs. Every operation rounds to float32 (Math.fround), exactly
// like a GPU that honours the shader as written, so the algorithms can be
// checked against JS doubles in Node. Each float operation is counted, which
// is how the cost of precision mode is measured (see precision-mode.test.mjs).
//
// Keep this file in step with buildDoubleFloatGlslLibrary(). It is not loaded
// by the app (and not precached by the service worker).

import { splitDouble } from './precision-mode.mjs';

const fr = Math.fround;

export const opCounter = { add: 0, mul: 0, div: 0, fn: 0, int: 0 };

export function resetOpCounter() {
  opCounter.add = 0;
  opCounter.mul = 0;
  opCounter.div = 0;
  opCounter.fn = 0;
  opCounter.int = 0;
}

export function totalOps() {
  return opCounter.add + opCounter.mul + opCounter.div + opCounter.fn + opCounter.int;
}

// Relative error injected into the float built-ins (log, atan, inversesqrt...)
// to mimic less accurate GPU implementations. The double-float results must
// not depend on it.
let builtinError = 0;
export function setBuiltinError(relative) {
  builtinError = Number(relative) || 0;
}

const A = (a, b) => { opCounter.add += 1; return fr(a + b); };
const S = (a, b) => { opCounter.add += 1; return fr(a - b); };
const M = (a, b) => { opCounter.mul += 1; return fr(a * b); };
const D = (a, b) => { opCounter.div += 1; return fr(a / b); };
const B = (value) => { opCounter.fn += 1; return fr(value * (1 + builtinError)); }; // inexact built-in
const X = (value) => { opCounter.fn += 1; return fr(value); }; // exact built-in (floor, mod, ldexp)
const ONE = 1; // u_one

const df = (value) => splitDouble(value);
const DF_PI = df(Math.PI);
const DF_TAU = df(2 * Math.PI);
const DF_PI_2 = df(Math.PI / 2);
const DF_LN2 = df(Math.LN2);
const tail = (v) => { const [h, l] = df(v); return fr(v - h - l); };
const DF_PI_2_TAIL = tail(Math.PI / 2);
const DF_LN2_TAIL = tail(Math.LN2);
const DF_INV_FACT = (() => {
  const out = [];
  let fact = 1;
  for (let n = 0; n < 20; n += 1) {
    if (n > 0) fact *= n;
    out.push(df(1 / fact));
  }
  return out;
})();
const DF_HUGE = 3.0e38;

export const toNumber = (a) => a[0] + a[1];

// --- error-free transformations ---
// Integer arithmetic on float bit patterns, as in the GLSL library. Each
// integer operation is counted in opCounter.int. `eftHooks.sum` / `.prod` let
// tests replace the float main result (to mimic a compiler that rounds or
// fuses it differently); the error term must stay exact anyway.
const f32buf = new Float32Array(1);
const u32buf = new Uint32Array(f32buf.buffer);
const bitsOf = (x) => { f32buf[0] = x; return u32buf[0]; };
const fromBits = (u) => { u32buf[0] = u >>> 0; return f32buf[0]; };
const I = (n = 1) => { opCounter.int += n; };

export const eftHooks = { sum: null, prod: null };

function pow2i(n) {
  I(8);
  const h = Math.trunc(n / 2);
  const k = n - h;
  const fh = h < -126 ? 0 : 2 ** Math.min(h, 127);
  const fk = k < -126 ? 0 : 2 ** Math.min(k, 127);
  return M(fh, fk);
}

function mant(bits) {
  I(3);
  const m = (bits & 0x7fffff) | 0x800000;
  return bits >>> 31 ? -m : m;
}

const shl = (m, n) => (n >= 32 ? 0 : m << n);

export function twoSum(a, b) {
  // Same formulas as the branch-free GLSL df_twoSum.
  const s = eftHooks.sum ? eftHooks.sum(a, b) : A(a, b);
  const ua = bitsOf(a);
  const ub = bitsOf(b);
  const us = bitsOf(s);
  const swap = (ua & 0x7fffffff) >>> 0 < (ub & 0x7fffffff) >>> 0;
  const ux = swap ? ub : ua;
  const uy = swap ? ua : ub;
  const ex = (ux >>> 23) & 0xff;
  const ey = (uy >>> 23) & 0xff;
  const es = (us >>> 23) & 0xff;
  const mx = mant(ux);
  const ms = es === 0 ? 0 : mant(us);
  const y = fromBits(uy);
  const tiny = ex - ey > 25;
  const base = tiny ? (es === 0 ? ex : Math.min(ex, es)) : es === 0 ? ey : Math.min(ey, es);
  let d = shl(mx, ex - base) - shl(ms, es - base);
  if (!tiny) d += shl(mant(uy), ey - base);
  d |= 0;
  I(34);
  opCounter.fn += 1; // int -> float
  const e = A(M(fr(d), pow2i(base - 150)), tiny ? y : 0);
  const special = ey === 0 || ex === 255 || es === 255;
  return [s, special ? 0 : e];
}

const quickTwoSum = twoSum;

export function twoProd(a, b) {
  const p = eftHooks.prod ? eftHooks.prod(a, b) : M(a, b);
  const ua = bitsOf(a);
  const ub = bitsOf(b);
  const up = bitsOf(p);
  I(10);
  const ea = (ua >>> 23) & 0xff;
  const eb = (ub >>> 23) & 0xff;
  const ep = (up >>> 23) & 0xff;
  const k = ep + 150 - ea - eb;
  I(6);
  if (ea === 0 || eb === 0 || ep === 0 || ep === 255 || k < 0 || k > 31) return [p, 0];
  I(9);
  const ma = (ua & 0x7fffff) | 0x800000;
  const mb = (ub & 0x7fffff) | 0x800000;
  const mp = (up & 0x7fffff) | 0x800000;
  const d = (Math.imul(ma, mb) - (mp << k)) | 0;
  opCounter.fn += 1; // int -> float
  const e = M(fr(d), pow2i(ea + eb - 300));
  I(3);
  return [p, (ua ^ ub) >>> 31 ? -e : e];
}

const neg = (a) => [-a[0], -a[1]];
const scale = (a, k) => [M(a[0], k), M(a[1], k)];

// --- arithmetic ---
export function dfAdd(a, b) {
  let s = twoSum(a[0], b[0]);
  const t = twoSum(a[1], b[1]);
  s = quickTwoSum(s[0], A(s[1], t[0]));
  return quickTwoSum(s[0], A(s[1], t[1]));
}

export function dfSub(a, b) {
  return dfAdd(a, neg(b));
}

export function dfMul(a, b) {
  const p = twoProd(a[0], b[0]);
  return quickTwoSum(p[0], A(p[1], A(M(a[0], b[1]), M(a[1], b[0]))));
}

export function dfMulF(a, b) {
  const p = twoProd(a[0], b);
  return quickTwoSum(p[0], A(p[1], M(a[1], b)));
}

export function dfDiv(a, b) {
  const q1 = D(a[0], b[0]);
  let r = dfSub(a, dfMulF(b, q1));
  const q2 = D(r[0], b[0]);
  r = dfSub(r, dfMulF(b, q2));
  const q3 = D(r[0], b[0]);
  return dfAdd(quickTwoSum(q1, q2), [q3, 0]);
}

export function dfSqrt(a) {
  if (a[0] <= 0) return [0, 0];
  const x = B(1 / Math.sqrt(a[0]));
  const ax = M(a[0], x);
  const r = dfSub(a, twoProd(ax, ax));
  const s = twoSum(ax, M(r[0], M(x, 0.5)));
  const r2 = dfSub(a, dfMul(s, s));
  return dfAdd(s, [M(r2[0], D(0.5, s[0])), 0]);
}

export function dfFloor(a) {
  const f = X(Math.floor(a[0]));
  if (f !== a[0]) return [f, 0];
  return quickTwoSum(f, X(Math.floor(a[1])));
}

// --- elementary functions ---
export function dfExp(a) {
  if (a[0] > 88) return [DF_HUGE, 0];
  if (a[0] < -87) return [0, 0];
  const k = X(Math.floor(A(D(a[0], DF_LN2[0]), 0.5)));
  let r = dfSub(a, twoProd(k, DF_LN2[0]));
  r = dfSub(r, twoProd(k, DF_LN2[1]));
  r = dfSub(r, twoProd(k, DF_LN2_TAIL));
  let p = DF_INV_FACT[15];
  for (let i = 14; i >= 0; i -= 1) {
    p = dfAdd(dfMul(p, r), DF_INV_FACT[i]);
  }
  return scale(p, X(2 ** k));
}

export function dfLn(a) {
  if (a[0] <= 0) return [-1.0e10, 0];
  let x = [B(Math.log(a[0])), 0];
  x = dfSub(dfAdd(x, dfMul(a, dfExp(neg(x)))), [1, 0]);
  x = dfSub(dfAdd(x, dfMul(a, dfExp(neg(x)))), [1, 0]);
  return x;
}

export function dfSinCos(a) {
  const k = X(Math.floor(A(D(a[0], DF_PI_2[0]), 0.5)));
  let r = dfSub(a, twoProd(k, DF_PI_2[0]));
  r = dfSub(r, twoProd(k, DF_PI_2[1]));
  r = dfSub(r, twoProd(k, DF_PI_2_TAIL));
  const r2 = dfMul(r, r);
  let ps = DF_INV_FACT[17];
  let pc = neg(DF_INV_FACT[18]);
  for (let i = 7; i >= 0; i -= 1) {
    const c = DF_INV_FACT[2 * i + 1];
    ps = dfAdd(dfMul(ps, r2), i % 2 === 0 ? c : neg(c));
  }
  for (let i = 8; i >= 0; i -= 1) {
    const c = DF_INV_FACT[2 * i];
    pc = dfAdd(dfMul(pc, r2), i % 2 === 0 ? c : neg(c));
  }
  const sr = dfMul(ps, r);
  const cr = pc;
  const q = X(((k % 4) + 4) % 4);
  if (q < 0.5) return { s: sr, c: cr };
  if (q < 1.5) return { s: cr, c: neg(sr) };
  if (q < 2.5) return { s: neg(sr), c: neg(cr) };
  return { s: neg(cr), c: sr };
}

export function dfSinhCosh(a) {
  if (Math.abs(a[0]) < 0.5) {
    const a2 = dfMul(a, a);
    let ps = DF_INV_FACT[17];
    let pc = DF_INV_FACT[18];
    for (let i = 7; i >= 0; i -= 1) ps = dfAdd(dfMul(ps, a2), DF_INV_FACT[2 * i + 1]);
    for (let i = 8; i >= 0; i -= 1) pc = dfAdd(dfMul(pc, a2), DF_INV_FACT[2 * i]);
    return { sh: dfMul(ps, a), ch: pc };
  }
  if (a[0] > 87) return { sh: [DF_HUGE, 0], ch: [DF_HUGE, 0] };
  if (a[0] < -87) return { sh: [-DF_HUGE, 0], ch: [DF_HUGE, 0] };
  const e = dfExp(a);
  const ei = dfDiv([1, 0], e);
  return { sh: scale(dfSub(e, ei), 0.5), ch: scale(dfAdd(e, ei), 0.5) };
}

export function dfAtan2(y, x) {
  if (x[0] === 0 && y[0] === 0) return [0, 0];
  const t0 = B(Math.atan2(y[0], x[0]));
  const { s, c } = dfSinCos([t0, 0]);
  const num = dfSub(dfMul(y, c), dfMul(x, s));
  const den = dfAdd(dfMul(x, c), dfMul(y, s));
  return dfAdd([t0, 0], dfDiv(num, den));
}

// --- complex double-float: { re: df, im: df } ---
export const dc = (re, im = 0) => ({ re: df(re), im: df(im) });
export const dcAdd = (a, b) => ({ re: dfAdd(a.re, b.re), im: dfAdd(a.im, b.im) });
export const dcSub = (a, b) => ({ re: dfSub(a.re, b.re), im: dfSub(a.im, b.im) });
export const dcMul = (a, b) => ({
  re: dfSub(dfMul(a.re, b.re), dfMul(a.im, b.im)),
  im: dfAdd(dfMul(a.re, b.im), dfMul(a.im, b.re)),
});
export const dcAbs2 = (a) => dfAdd(dfMul(a.re, a.re), dfMul(a.im, a.im));
export const dcAbs = (a) => dfSqrt(dcAbs2(a));

export function dcDiv(a, b) {
  const d = dcAbs2(b);
  if (d[0] < 1.0e-30) return { re: [1e10, 0], im: [1e10, 0] };
  const re = dfAdd(dfMul(a.re, b.re), dfMul(a.im, b.im));
  const im = dfSub(dfMul(a.im, b.re), dfMul(a.re, b.im));
  return { re: dfDiv(re, d), im: dfDiv(im, d) };
}

export function dcExp(z) {
  const e = dfExp(z.re);
  const { s, c } = dfSinCos(z.im);
  return { re: dfMul(e, c), im: dfMul(e, s) };
}

export function dcSin(z) {
  const { s, c } = dfSinCos(z.re);
  const { sh, ch } = dfSinhCosh(z.im);
  return { re: dfMul(s, ch), im: dfMul(c, sh) };
}

export function dcCos(z) {
  const { s, c } = dfSinCos(z.re);
  const { sh, ch } = dfSinhCosh(z.im);
  return { re: dfMul(c, ch), im: neg(dfMul(s, sh)) };
}

export function dcLn(z) {
  const m2 = dcAbs2(z);
  if (m2[0] < 1.0e-30) return { re: [-1e10, 0], im: [0, 0] };
  const lnm = scale(dfLn(m2), 0.5);
  const ang = dfAtan2(z.im, z.re);
  const shifted = dfAdd(ang, DF_PI); // center = 0
  const n = dfFloor(dfDiv(shifted, DF_TAU));
  return { re: lnm, im: dfSub(ang, dfMul(DF_TAU, n)) };
}

export const dcToComplex = (z) => ({ re: toNumber(z.re), im: toNumber(z.im) });

// --- single-precision complex twin of the default (float) shader functions ---
export const cf = (re, im = 0) => ({ re: fr(re), im: fr(im) });
export const cAdd = (a, b) => ({ re: A(a.re, b.re), im: A(a.im, b.im) });
export const cSub = (a, b) => ({ re: S(a.re, b.re), im: S(a.im, b.im) });
export const cMul = (a, b) => ({ re: S(M(a.re, b.re), M(a.im, b.im)), im: A(M(a.re, b.im), M(a.im, b.re)) });
export function cDiv(a, b) {
  const denom = A(M(b.re, b.re), M(b.im, b.im));
  if (denom < 1e-12) return { re: 1e10, im: 1e10 };
  return {
    re: D(A(M(a.re, b.re), M(a.im, b.im)), denom),
    im: D(S(M(a.im, b.re), M(a.re, b.im)), denom),
  };
}
function cSinhCoshParts(z) {
  const sinX = B(Math.sin(z.re));
  const cosX = B(Math.cos(z.re));
  const expY = B(Math.exp(z.im));
  const expNegY = B(Math.exp(-z.im));
  return {
    sinX,
    cosX,
    sinhY: M(0.5, S(expY, expNegY)),
    coshY: M(0.5, A(expY, expNegY)),
  };
}
export function cSin(z) {
  const p = cSinhCoshParts(z);
  return { re: M(p.sinX, p.coshY), im: M(p.cosX, p.sinhY) };
}
export function cCos(z) {
  const p = cSinhCoshParts(z);
  return { re: M(p.cosX, p.coshY), im: -M(p.sinX, p.sinhY) };
}
export function cExp(z) {
  const e = B(Math.exp(z.re));
  return { re: M(e, B(Math.cos(z.im))), im: M(e, B(Math.sin(z.im))) };
}
export function cAbs(z) {
  return B(Math.sqrt(A(M(z.re, z.re), M(z.im, z.im))));
}
export const cFloorScalar = (v) => X(Math.floor(v));
