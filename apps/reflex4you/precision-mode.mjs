// Precision mode: double-float ("df") arithmetic for the GPU.
//
// WebGL2 shaders only have 32-bit floats (about 7 significant digits). A
// formula whose header contains `#precision-mode` is compiled so that every
// real number is carried as an unevaluated sum of two floats, hi + lo, which
// gives about 14 significant digits. This is enough to zoom roughly a million
// times deeper than the default mode.
//
//   real    df: vec2(hi, lo)                      value = hi + lo, |lo| <= ulp(hi)/2
//   complex dc: vec4(re.hi, re.lo, im.hi, im.lo)
//
// The arithmetic follows the QD and DSFUN libraries, built on two error-free
// transformations: twoSum (a + b = s + e exactly) and twoProd (a * b = p + e
// exactly). The classic float-only versions (Knuth, Dekker) only work if the
// shader compiler evaluates float operations exactly as written, and real
// compilers do not: they reassociate, fuse multiply-adds and simplify error
// terms to 0.0 depending on the surrounding code, so no source-level guard is
// reliable. Here the error term is computed with integer arithmetic on the
// float bit patterns instead (see df_twoSum / df_twoProd), which compilers
// cannot change. The uniform `u_one` (always 1.0) is still used to keep loop
// bounds opaque so compilers do not unroll the series loops.
//
// gamma() and fact() are not implemented in double-float: in precision mode
// they are evaluated in single precision and widened.

export const PRECISION_MODE_DIRECTIVE = 'precision-mode';

const DIRECTIVE_LINE = /^#\s*precision-mode\s*$/i;

// True when the formula header (the comment lines before any formula text)
// contains the `#precision-mode` directive. Other comment lines may appear
// before or after it.
export function detectPrecisionMode(source) {
  const lines = String(source ?? '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    if (!line.startsWith('#')) {
      return false;
    }
    if (DIRECTIVE_LINE.test(line)) {
      return true;
    }
  }
  return false;
}

// Finger values in precision mode keep this many significant digits (instead
// of FINGER_DECIMAL_PLACES decimals), so deep zooms survive URLs and reloads.
export const PRECISION_FINGER_SIGNIFICANT_DIGITS = 15;

export function roundToSignificantDigits(value, digits = PRECISION_FINGER_SIGNIFICANT_DIGITS) {
  if (!Number.isFinite(value)) {
    return NaN;
  }
  if (value === 0) {
    return 0;
  }
  const rounded = Number(value.toPrecision(digits));
  return Object.is(rounded, -0) ? 0 : rounded;
}

// Plain decimal notation (no exponent) with at most `digits` significant
// digits and no trailing zeros, e.g. 1.5e-7 -> "0.00000015".
export function formatSignificantDecimal(value, digits = PRECISION_FINGER_SIGNIFICANT_DIGITS) {
  const rounded = roundToSignificantDigits(value, digits);
  if (!Number.isFinite(rounded)) {
    return '?';
  }
  if (rounded === 0) {
    return '0';
  }
  const abs = Math.abs(rounded);
  if (abs >= 1e21) {
    return String(rounded);
  }
  const exponent = Math.floor(Math.log10(abs));
  const decimals = Math.max(0, Math.min(100, digits - 1 - exponent));
  let text = rounded.toFixed(decimals);
  if (text.includes('.')) {
    text = text.replace(/0+$/, '').replace(/\.$/, '');
  }
  return text === '-0' ? '0' : text;
}

// Split a JS double into two float32 values whose sum approximates it to
// about 48 bits.
export function splitDouble(value) {
  const v = Number(value);
  if (!Number.isFinite(v)) {
    return [Number.isNaN(v) ? NaN : v, 0];
  }
  const hi = Math.fround(v);
  const lo = Math.fround(v - hi);
  return [hi, lo];
}

function glslFloat(value) {
  if (!Number.isFinite(value)) {
    return '0.0';
  }
  const normalized = Object.is(value, -0) ? 0 : value;
  const text = String(normalized);
  return text.includes('.') || text.includes('e') || text.includes('E') ? text : `${text}.0`;
}

// Third float word of a constant, for Cody-Waite argument reduction:
// value ~= hi + lo + tail. (Computed in double, so it is good to about 1e-17.)
function tailWord(value) {
  const [hi, lo] = splitDouble(value);
  return Math.fround(value - hi - lo);
}

export function formatDfLiteral(value) {
  const [hi, lo] = splitDouble(value);
  return `vec2(${glslFloat(hi)}, ${glslFloat(lo)})`;
}

export function formatDcLiteral(re, im) {
  const [rh, rl] = splitDouble(re);
  const [ih, il] = splitDouble(im);
  return `vec4(${glslFloat(rh)}, ${glslFloat(rl)}, ${glslFloat(ih)}, ${glslFloat(il)})`;
}

// Number of Taylor coefficients 1/n! needed by the library (n = 0..19).
const INV_FACT_COUNT = 20;

function inverseFactorials() {
  const out = [];
  let fact = 1;
  for (let n = 0; n < INV_FACT_COUNT; n += 1) {
    if (n > 0) fact *= n;
    out.push(1 / fact);
  }
  return out;
}

// --- error-free transformations: two interchangeable implementations ---
//
// FLOAT_EFT_GLSL: the classic float-only algorithms (Knuth twoSum, Dekker
// twoProd). Fast to compile and run, but only correct if the shader compiler
// evaluates the float operations exactly as written; `u_one` (always 1.0)
// hides values to discourage simplification. Correct on many GPUs, but not
// e.g. on ARM Mali, where the error terms come out wrong.
//
// INTEGER_EFT_GLSL: the error term is computed with integer arithmetic on the
// float bit patterns, which compilers cannot change. Correct everywhere, but
// larger: Direct3D (Windows) takes minutes to compile big formulas with it.
//
// The library is emitted with the float version between the DF_EFT markers;
// ReflexCore swaps in the integer version (applyEftMode) when a one-time GPU
// self-test (precision-eft-select.mjs) finds the float version inexact.
export const FLOAT_EFT_GLSL = `vec2 df_quickTwoSum(float a, float b) {
  // Requires |a| >= |b|.
  float s = (a + b) * u_one;
  float e = b - (s - a) * u_one;
  return vec2(s, e);
}

vec2 df_twoSum(float a, float b) {
  // Hiding the inputs too is required by ANGLE/Direct3D 11 (measured on Intel
  // UHD): when b is a literal such as 1.0 the compiler otherwise rewrites the
  // chain and the low word is lost.
  a *= u_one;
  b *= u_one;
  float s = (a + b) * u_one;
  float v = (s - a) * u_one;
  float e = (a - (s - v) * u_one) + (b - v);
  return vec2(s, e);
}

vec2 df_split(float a) {
  // Veltkamp split into two 12-bit halves (4097 = 2^12 + 1).
  float t = (a * 4097.0) * u_one;
  float hi = t - (t - a) * u_one;
  return vec2(hi, a - hi);
}

vec2 df_twoProd(float a, float b) {
  float p = (a * b) * u_one;
  vec2 sa = df_split(a);
  vec2 sb = df_split(b);
  float err = ((sa.x * sb.x - p) + sa.x * sb.y + sa.y * sb.x) + sa.y * sb.y;
  return vec2(p, err);
}

// df_twoProdSafe is used where a compiler may simplify the product, e.g.
// b * (a / b) -> a in df_div, or k * (pi/2) in argument reduction. Here it is
// the same as df_twoProd; HYBRID_EFT_GLSL makes it the integer version.
vec2 df_twoProdSafe(float a, float b) {
  return df_twoProd(a, b);
}
`;

export const INTEGER_EFT_GLSL = `// The rounding error of one float addition or multiplication is computed with
// integer arithmetic on the bit patterns. Only the main result (a + b or a * b)
// is a float operation. GPU compilers reorder, fuse and "simplify" float
// expressions in ways that change their value, depending on the surrounding
// code (measured on Intel/Direct3D and ARM Mali); they cannot do that to
// integer arithmetic, which is exact. Even if the main result comes out
// slightly different (for example fused into a multiply-add), the error term is
// measured against the value actually obtained, so hi + lo stays exact.
// Denormals count as zero (most GPUs flush them).

// 2^n for any n: two factors so that n down to -252 and up to 254 work.
float df_pow2i(int n) {
  int h = n / 2;
  int k = n - h;
  float fh = h < -126 ? 0.0 : intBitsToFloat((min(h, 127) + 127) << 23);
  float fk = k < -126 ? 0.0 : intBitsToFloat((min(k, 127) + 127) << 23);
  return fh * fk;
}

// Signed 24-bit mantissa (implicit bit included) of a normal float.
int df_mant(uint bits) {
  int m = int((bits & 0x7FFFFFu) | 0x800000u);
  return (bits >> 31) != 0u ? -m : m;
}

// m * 2^n modulo 2^32 (0 when n >= 32, where GLSL shifts are undefined).
uint df_shl(int m, int n) {
  return n >= 32 ? 0u : uint(m) << uint(min(n, 31));
}

// Both functions below are branch-free (selects only): Direct3D compiles
// early returns in inlined code much more slowly.
vec2 df_twoSum(float a, float b) {
  float s = a + b;
  uint ua = floatBitsToUint(a);
  uint ub = floatBitsToUint(b);
  uint us = floatBitsToUint(s);
  bool swap = (ua & 0x7FFFFFFFu) < (ub & 0x7FFFFFFFu);
  uint ux = swap ? ub : ua; // |x| >= |y|
  uint uy = swap ? ua : ub;
  int ex = int((ux >> 23) & 0xFFu);
  int ey = int((uy >> 23) & 0xFFu);
  int es = int((us >> 23) & 0xFFu);
  int mx = df_mant(ux);
  int ms = es == 0 ? 0 : df_mant(us);
  float y = uintBitsToFloat(uy);
  // Usual case: x + y - s in units of 2^(base - 150). Intermediate terms may
  // wrap, but the true value is small (s is within an ulp or so of x + y,
  // even if the compiler fused or reordered the addition), so wrapping 32-bit
  // arithmetic gives it exactly. Cancellation is handled the same way.
  // Tiny y (more than 25 binades below x): s should be x, and the error is
  // (x - s) + y with x - s computed exactly (0 when s == x).
  bool tiny = ex - ey > 25;
  int base = tiny ? (es == 0 ? ex : min(ex, es)) : (es == 0 ? ey : min(ey, es));
  uint d = df_shl(mx, ex - base) - df_shl(ms, es - base);
  d += tiny ? 0u : df_shl(df_mant(uy), ey - base);
  float e = float(int(d)) * df_pow2i(base - 150) + (tiny ? y : 0.0);
  bool special = ey == 0 || ex == 255 || es == 255;
  return vec2(s, special ? 0.0 : e);
}

vec2 df_quickTwoSum(float a, float b) {
  return df_twoSum(a, b);
}

vec2 df_twoProd(float a, float b) {
  float p = a * b;
  uint ua = floatBitsToUint(a);
  uint ub = floatBitsToUint(b);
  uint up = floatBitsToUint(p);
  int ea = int((ua >> 23) & 0xFFu);
  int eb = int((ub >> 23) & 0xFFu);
  int ep = int((up >> 23) & 0xFFu);
  int k = ep + 150 - ea - eb;
  // |a*b| - |p| in units of 2^(ea + eb - 300), exact modulo 2^32 and small.
  uint ma = (ua & 0x7FFFFFu) | 0x800000u;
  uint mb = (ub & 0x7FFFFFu) | 0x800000u;
  uint mp = (up & 0x7FFFFFu) | 0x800000u;
  uint d = ma * mb - (mp << uint(clamp(k, 0, 31)));
  float e = float(int(d)) * df_pow2i(ea + eb - 300);
  e = ((ua ^ ub) >> 31) != 0u ? -e : e;
  bool special = ea == 0 || eb == 0 || ep == 0 || ep == 255 || k < 0 || k > 31;
  return vec2(p, special ? 0.0 : e);
}

// df_twoProdSafe is used where a compiler may simplify the product, e.g.
// b * (a / b) -> a in df_div, or k * (pi/2) in argument reduction. Here it is
// the same as df_twoProd; HYBRID_EFT_GLSL makes it the integer version.
vec2 df_twoProdSafe(float a, float b) {
  return df_twoProd(a, b);
}
`;

// Text of one GLSL function `vec2 name(...) { ... }` (top-level braces only).
function glslFunction(source, name) {
  const start = source.indexOf(`vec2 ${name}(`);
  const end = source.indexOf('\n}\n', start);
  if (start < 0 || end < 0) {
    throw new Error(`GLSL function ${name} not found`);
  }
  return source.slice(start, end + 3);
}

// HYBRID_EFT_GLSL: integer twoSum and integer twoProdSafe; float quickTwoSum
// and float twoProd (used by df_mul, the most frequent product). On ARM Mali
// the float twoSum and the products in df_div / argument reduction come out
// wrong, and the all-integer library makes big formulas too large for its
// compiler ("Fragment shader is not compiled" with no log). The self-test
// checks this mix before using it.
export const HYBRID_EFT_GLSL = (() => {
  let text = INTEGER_EFT_GLSL;
  text = text.replace(glslFunction(text, 'df_quickTwoSum'), '');
  text = text.replace(glslFunction(text, 'df_twoProdSafe'), '');
  text = text.replace('vec2 df_twoProd(float a, float b) {', 'vec2 df_twoProdSafe(float a, float b) {');
  return [
    text.trimEnd(),
    '',
    '// Float-only quickTwoSum, split and twoProd (as in FLOAT_EFT_GLSL).',
    glslFunction(FLOAT_EFT_GLSL, 'df_quickTwoSum'),
    glslFunction(FLOAT_EFT_GLSL, 'df_split'),
    glslFunction(FLOAT_EFT_GLSL, 'df_twoProd'),
  ].join('\n');
})();

// ORDERED_EFT_GLSL: like HYBRID_EFT_GLSL but twoSum puts the larger operand
// first and uses the float quickTwoSum (Dekker's Fast2Sum, exact when
// |a| >= |b|). Much smaller than the integer twoSum, which every df_add
// inlines twice; on ARM Mali the hybrid library is still too large for big
// formulas while the float quickTwoSum is exact there.
// (df_twoSum goes last because it calls df_quickTwoSum.)
export const ORDERED_EFT_GLSL = `${HYBRID_EFT_GLSL.replace(glslFunction(HYBRID_EFT_GLSL, 'df_twoSum'), '').trimEnd()}
vec2 df_twoSum(float a, float b) {
  bool swap = abs(a) < abs(b);
  return df_quickTwoSum(swap ? b : a, swap ? a : b);
}
`;

// BARRIER_EFT_GLSL: float EFTs whose intermediate results pass through
// df_bar, an XOR of their bits with a zero the compiler cannot predict
// (derived from the uniform u_one). The compiler then cannot rewrite
// (a + b) - a into b, which is what ARM Mali does inside large shaders (the
// u_one multiplications alone are not enough there). One integer op per
// barrier instead of ~40 for the integer twoSum. twoProdSafe stays integer.
export const BARRIER_EFT_GLSL = (() => {
  let text = HYBRID_EFT_GLSL;
  for (const name of ['df_twoSum', 'df_quickTwoSum', 'df_split', 'df_twoProd']) {
    text = text.replace(glslFunction(text, name), '');
  }
  return `${text.trimEnd()}

float df_bar(float x) {
  return uintBitsToFloat(floatBitsToUint(x) ^ (floatBitsToUint(u_one) ^ 0x3F800000u));
}

vec2 df_quickTwoSum(float a, float b) {
  // Requires |a| >= |b| (Fast2Sum).
  float s = df_bar(a + b);
  float e = b - df_bar(s - a);
  return vec2(s, e);
}

vec2 df_twoSum(float a, float b) {
  bool swap = abs(a) < abs(b);
  return df_quickTwoSum(swap ? b : a, swap ? a : b);
}

vec2 df_split(float a) {
  float t = df_bar(a * 4097.0);
  float hi = t - df_bar(t - a);
  return vec2(hi, a - hi);
}

vec2 df_twoProd(float a, float b) {
  float p = df_bar(a * b);
  vec2 sa = df_split(a);
  vec2 sb = df_split(b);
  float err = ((sa.x * sb.x - p) + sa.x * sb.y + sa.y * sb.x) + sa.y * sb.y;
  return vec2(p, err);
}
`;
})();

// 'compact': the integer EFTs with the "sloppy" double-float addition (one
// twoSum instead of two, absolute error ~2^-48 of the operands instead of
// relative to the result). Halves the integer code inlined per addition, so
// big formulas still compile on ARM Mali, where the float EFTs (also in
// 'ordered' / 'hybrid') lose precision inside large shaders.
const SLOPPY_DF_ADD = `vec2 df_add(vec2 a, vec2 b) {
  vec2 s = df_twoSum(a.x, b.x);
  s.y += a.y + b.y;
  return df_quickTwoSum(s.x, s.y);
}
`;

export const EFT_MODES = ['float', 'compact', 'barrier', 'ordered', 'hybrid', 'integer'];

const EFT_LIBRARIES = {
  compact: () => INTEGER_EFT_GLSL,
  barrier: () => BARRIER_EFT_GLSL,
  ordered: () => ORDERED_EFT_GLSL,
  hybrid: () => HYBRID_EFT_GLSL,
  integer: () => INTEGER_EFT_GLSL,
};

// When the precise shader of a formula fails to compile in one mode (too
// large for the driver), the next mode to try: smaller, but possibly less
// exact on some GPUs.
export const EFT_COMPILE_FALLBACK = { integer: 'compact', hybrid: 'compact', compact: 'barrier', barrier: 'ordered' };

const EFT_REGION = /\/\*DF_EFT_BEGIN\*\/[\s\S]*?\/\*DF_EFT_END\*\//;

// True if the fragment source contains the swappable EFT region.
export function hasEftRegion(source) {
  return EFT_REGION.test(String(source ?? ''));
}

// Returns the fragment source using the given EFT implementation
// ('float' keeps it unchanged; 'ordered', 'hybrid', 'integer' swap in the
// corresponding library).
export function applyEftMode(source, mode) {
  const library = Object.hasOwn(EFT_LIBRARIES, mode) ? EFT_LIBRARIES[mode]() : null;
  if (!library || !hasEftRegion(source)) {
    return source;
  }
  let out = source.replace(EFT_REGION, () => `/*DF_EFT_BEGIN*/\n${library}/*DF_EFT_END*/`);
  if (mode === 'compact') {
    out = out.replace(glslFunction(out, 'df_add'), SLOPPY_DF_ADD);
  }
  return out;
}

export function buildDoubleFloatGlslLibrary() {
  const invFact = inverseFactorials().map((v) => formatDfLiteral(v)).join(',\n  ');
  return `
// ===== Precision mode: double-float library (see precision-mode.mjs) =====
uniform float u_one; // always 1.0; blocks compiler simplification (see header comment)

const vec2 DF_PI = ${formatDfLiteral(Math.PI)};
const vec2 DF_TAU = ${formatDfLiteral(2 * Math.PI)};
const vec2 DF_PI_2 = ${formatDfLiteral(Math.PI / 2)};
const float DF_PI_2_TAIL = ${glslFloat(tailWord(Math.PI / 2))};
const vec2 DF_LN2 = ${formatDfLiteral(Math.LN2)};
const float DF_LN2_TAIL = ${glslFloat(tailWord(Math.LN2))};
const vec2 DF_INV_FACT[${INV_FACT_COUNT}] = vec2[${INV_FACT_COUNT}](
  ${invFact}
);
const float DF_HUGE = 3.0e38;
const vec4 DC_ERROR = vec4(1.0e10, 0.0, 1.0e10, 0.0);

// --- error-free transformations ---
// Loop bounds go through u_one so the shader compiler cannot unroll the series
// loops. Direct3D (ANGLE on Windows) inlines every call and unrolls constant
// loops; with unrolled series a formula with a few sin/exp calls inside a
// repeat grows so large that compiling it takes minutes.
int df_n(int n) {
  return int(float(n) * u_one + 0.5);
}

/*DF_EFT_BEGIN*/
${FLOAT_EFT_GLSL}/*DF_EFT_END*/

// --- arithmetic ---
vec2 df_add(vec2 a, vec2 b) {
  vec2 s = df_twoSum(a.x, b.x);
  vec2 t = df_twoSum(a.y, b.y);
  s.y += t.x;
  s = df_quickTwoSum(s.x, s.y);
  s.y += t.y;
  return df_quickTwoSum(s.x, s.y);
}

vec2 df_sub(vec2 a, vec2 b) {
  return df_add(a, -b);
}

vec2 df_mul(vec2 a, vec2 b) {
  vec2 p = df_twoProd(a.x, b.x);
  p.y += a.x * b.y + a.y * b.x;
  return df_quickTwoSum(p.x, p.y);
}

vec2 df_mul_f(vec2 a, float b) {
  vec2 p = df_twoProdSafe(a.x, b);
  p.y += a.y * b;
  return df_quickTwoSum(p.x, p.y);
}

vec2 df_div(vec2 a, vec2 b) {
  float q1 = a.x / b.x;
  vec2 r = df_sub(a, df_mul_f(b, q1));
  float q2 = r.x / b.x;
  r = df_sub(r, df_mul_f(b, q2));
  float q3 = r.x / b.x;
  vec2 q = df_quickTwoSum(q1, q2);
  return df_add(q, vec2(q3, 0.0));
}

vec2 df_sqrt(vec2 a) {
  if (a.x <= 0.0) {
    return vec2(0.0);
  }
  float x = inversesqrt(a.x);
  float ax = a.x * x;
  vec2 r = df_sub(a, df_twoProdSafe(ax, ax));
  vec2 s = df_twoSum(ax, r.x * (x * 0.5));
  vec2 r2 = df_sub(a, df_mul(s, s));
  return df_add(s, vec2(r2.x * (0.5 / s.x), 0.0));
}

vec2 df_floor(vec2 a) {
  float f = floor(a.x);
  if (f != a.x) {
    return vec2(f, 0.0);
  }
  return df_quickTwoSum(f, floor(a.y));
}

bool df_lt(vec2 a, vec2 b) { return a.x < b.x || (a.x == b.x && a.y < b.y); }
bool df_gt(vec2 a, vec2 b) { return a.x > b.x || (a.x == b.x && a.y > b.y); }
bool df_le(vec2 a, vec2 b) { return !df_gt(a, b); }
bool df_ge(vec2 a, vec2 b) { return !df_lt(a, b); }
bool df_eq(vec2 a, vec2 b) { return a.x == b.x && a.y == b.y; }

// --- elementary functions ---
float df_pow2(float k) {
  // Exact 2^k for integer k in [-126, 127].
  return intBitsToFloat((int(k) + 127) << 23);
}

vec2 df_exp(vec2 a) {
  if (a.x > 88.0) {
    return vec2(DF_HUGE, 0.0);
  }
  if (a.x < -87.0) {
    return vec2(0.0);
  }
  float k = floor(a.x / DF_LN2.x + 0.5);
  // Cody-Waite: each k * word is exact (twoProd), so no rounding at the scale of a.
  vec2 r = df_sub(a, df_twoProdSafe(k, DF_LN2.x));
  r = df_sub(r, df_twoProdSafe(k, DF_LN2.y));
  r = df_sub(r, df_twoProdSafe(k, DF_LN2_TAIL));
  // e^a = 2^k * e^r with |r| <= ln(2)/2; Taylor through r^15 (no squaring,
  // which would amplify the relative error).
  vec2 p = DF_INV_FACT[15];
  for (int i = df_n(14); i >= 0; i--) {
    p = df_add(df_mul(p, r), DF_INV_FACT[i]);
  }
  return p * df_pow2(k);
}

vec2 df_ln(vec2 a) {
  if (a.x <= 0.0) {
    return vec2(-1.0e10, 0.0);
  }
  // Newton on exp(x) = a, starting from the float logarithm (two steps).
  vec2 x = vec2(log(a.x), 0.0);
  x = df_sub(df_add(x, df_mul(a, df_exp(-x))), vec2(1.0, 0.0));
  x = df_sub(df_add(x, df_mul(a, df_exp(-x))), vec2(1.0, 0.0));
  return x;
}

// sin and cos of a df angle: reduce by multiples of pi/2, then Taylor series
// in r^2 on |r| <= pi/4 (through r^17 for sin, r^18 for cos).
void df_sincos(vec2 a, out vec2 s, out vec2 c) {
  float k = floor(a.x / DF_PI_2.x + 0.5);
  // Cody-Waite: each k * word is exact (twoProd), so no rounding at the scale of a.
  vec2 r = df_sub(a, df_twoProdSafe(k, DF_PI_2.x));
  r = df_sub(r, df_twoProdSafe(k, DF_PI_2.y));
  r = df_sub(r, df_twoProdSafe(k, DF_PI_2_TAIL));
  vec2 r2 = df_mul(r, r);
  vec2 ps = DF_INV_FACT[17];
  vec2 pc = -DF_INV_FACT[18];
  for (int i = df_n(7); i >= 0; i--) {
    float sgn = (i % 2 == 0) ? 1.0 : -1.0;
    ps = df_add(df_mul(ps, r2), sgn * DF_INV_FACT[2 * i + 1]);
  }
  for (int i = df_n(8); i >= 0; i--) {
    float sgn = (i % 2 == 0) ? 1.0 : -1.0;
    pc = df_add(df_mul(pc, r2), sgn * DF_INV_FACT[2 * i]);
  }
  vec2 sr = df_mul(ps, r);
  vec2 cr = pc;
  float q = mod(k, 4.0);
  if (q < 0.5) {
    s = sr; c = cr;
  } else if (q < 1.5) {
    s = cr; c = -sr;
  } else if (q < 2.5) {
    s = -sr; c = -cr;
  } else {
    s = -cr; c = sr;
  }
}

void df_sinhcosh(vec2 a, out vec2 sh, out vec2 ch) {
  if (abs(a.x) < 0.5) {
    // Taylor keeps sinh accurate relative to a for small a.
    vec2 a2 = df_mul(a, a);
    vec2 ps = DF_INV_FACT[17];
    vec2 pc = DF_INV_FACT[18];
    for (int i = df_n(7); i >= 0; i--) {
      ps = df_add(df_mul(ps, a2), DF_INV_FACT[2 * i + 1]);
    }
    for (int i = df_n(8); i >= 0; i--) {
      pc = df_add(df_mul(pc, a2), DF_INV_FACT[2 * i]);
    }
    sh = df_mul(ps, a);
    ch = pc;
    return;
  }
  if (a.x > 87.0) {
    sh = vec2(DF_HUGE, 0.0);
    ch = vec2(DF_HUGE, 0.0);
    return;
  }
  if (a.x < -87.0) {
    sh = vec2(-DF_HUGE, 0.0);
    ch = vec2(DF_HUGE, 0.0);
    return;
  }
  vec2 e = df_exp(a);
  vec2 ei = df_div(vec2(1.0, 0.0), e);
  sh = df_sub(e, ei) * 0.5;
  ch = df_add(e, ei) * 0.5;
}

vec2 df_atan2(vec2 y, vec2 x) {
  if (x.x == 0.0 && y.x == 0.0) {
    return vec2(0.0);
  }
  // One Newton step on y*cos(t) - x*sin(t) = 0 from the float angle
  // (the error goes from e to about e^3/3).
  float t0 = atan(y.x, x.x);
  vec2 s;
  vec2 c;
  df_sincos(vec2(t0, 0.0), s, c);
  vec2 num = df_sub(df_mul(y, c), df_mul(x, s));
  vec2 den = df_add(df_mul(x, c), df_mul(y, s));
  return df_add(vec2(t0, 0.0), df_div(num, den));
}

// --- complex double-float ---
vec4 dc_add(vec4 a, vec4 b) { return vec4(df_add(a.xy, b.xy), df_add(a.zw, b.zw)); }
vec4 dc_sub(vec4 a, vec4 b) { return vec4(df_sub(a.xy, b.xy), df_sub(a.zw, b.zw)); }

vec4 dc_mul(vec4 a, vec4 b) {
  return vec4(
    df_sub(df_mul(a.xy, b.xy), df_mul(a.zw, b.zw)),
    df_add(df_mul(a.xy, b.zw), df_mul(a.zw, b.xy))
  );
}

vec2 dc_abs2(vec4 a) { return df_add(df_mul(a.xy, a.xy), df_mul(a.zw, a.zw)); }
vec2 dc_abs(vec4 a) { return df_sqrt(dc_abs2(a)); }

vec4 dc_div(vec4 a, vec4 b) {
  vec2 d = dc_abs2(b);
  if (d.x < 1.0e-30) {
    return DC_ERROR;
  }
  vec2 re = df_add(df_mul(a.xy, b.xy), df_mul(a.zw, b.zw));
  vec2 im = df_sub(df_mul(a.zw, b.xy), df_mul(a.xy, b.zw));
  return vec4(df_div(re, d), df_div(im, d));
}

vec4 dc_inv(vec4 b) { return dc_div(vec4(1.0, 0.0, 0.0, 0.0), b); }

vec4 dc_exp(vec4 z) {
  vec2 e = df_exp(z.xy);
  vec2 s;
  vec2 c;
  df_sincos(z.zw, s, c);
  return vec4(df_mul(e, c), df_mul(e, s));
}

vec4 dc_sin(vec4 z) {
  vec2 sx; vec2 cx; vec2 sh; vec2 ch;
  df_sincos(z.xy, sx, cx);
  df_sinhcosh(z.zw, sh, ch);
  return vec4(df_mul(sx, ch), df_mul(cx, sh));
}

vec4 dc_cos(vec4 z) {
  vec2 sx; vec2 cx; vec2 sh; vec2 ch;
  df_sincos(z.xy, sx, cx);
  df_sinhcosh(z.zw, sh, ch);
  return vec4(df_mul(cx, ch), -df_mul(sx, sh));
}

vec4 dc_tan(vec4 z) { return dc_div(dc_sin(z), dc_cos(z)); }

vec4 dc_sqrt(vec4 z) {
  vec2 m = dc_abs(z);
  if (m.x == 0.0) {
    return vec4(0.0);
  }
  if (z.x >= 0.0) {
    vec2 r = df_sqrt(df_add(m, z.xy) * 0.5);
    return vec4(r, df_div(z.zw, r * 2.0));
  }
  vec2 i = df_sqrt(df_sub(m, z.xy) * 0.5);
  if (z.z < 0.0) {
    i = -i;
  }
  return vec4(df_div(z.zw, i * 2.0), i);
}

vec4 dc_ln_branch(vec4 z, vec2 center) {
  vec2 m2 = dc_abs2(z);
  if (m2.x < 1.0e-30) {
    return vec4(-1.0e10, 0.0, 0.0, 0.0);
  }
  vec2 lnm = df_ln(m2) * 0.5;
  vec2 ang = df_atan2(z.zw, z.xy);
  vec2 shifted = df_add(df_sub(ang, center), DF_PI);
  vec2 n = df_floor(df_div(shifted, DF_TAU));
  return vec4(lnm, df_sub(ang, df_mul(DF_TAU, n)));
}

vec4 dc_ln(vec4 z) { return dc_ln_branch(z, vec2(0.0)); }

vec4 dc_asin(vec4 z) {
  vec4 iz = vec4(-z.zw, z.xy);
  vec4 under = dc_sub(vec4(1.0, 0.0, 0.0, 0.0), dc_mul(z, z));
  vec4 l = dc_ln(dc_add(iz, dc_sqrt(under)));
  return vec4(l.zw, -l.xy);
}

vec4 dc_acos(vec4 z) {
  vec4 a = dc_asin(z);
  return vec4(df_sub(DF_PI_2, a.xy), -a.zw);
}

vec4 dc_atan(vec4 z) {
  vec4 iz = vec4(-z.zw, z.xy);
  vec4 one = vec4(1.0, 0.0, 0.0, 0.0);
  vec4 d = dc_sub(dc_ln(dc_sub(one, iz)), dc_ln(dc_add(one, iz)));
  return vec4(-d.zw * 0.5, d.xy * 0.5); // (i/2) * d
}

float dc_is_error(vec4 z) { return c_is_error(vec2(z.x, z.z)); }

vec4 dc_pow_pos_int(vec4 base, int e) {
  switch (e) {
    case 0: return vec4(1.0, 0.0, 0.0, 0.0);
    case 1: return base;
    case 2: return dc_mul(base, base);
    case 3: return dc_mul(dc_mul(base, base), base);
    case 4: { vec4 b2 = dc_mul(base, base); return dc_mul(b2, b2); }
    case 5: { vec4 b2 = dc_mul(base, base); vec4 b4 = dc_mul(b2, b2); return dc_mul(b4, base); }
    case 6: { vec4 b2 = dc_mul(base, base); vec4 b4 = dc_mul(b2, b2); return dc_mul(b4, b2); }
    case 7: { vec4 b2 = dc_mul(base, base); vec4 b4 = dc_mul(b2, b2); vec4 b6 = dc_mul(b4, b2); return dc_mul(b6, base); }
    case 8: { vec4 b2 = dc_mul(base, base); vec4 b4 = dc_mul(b2, b2); return dc_mul(b4, b4); }
    case 9: { vec4 b2 = dc_mul(base, base); vec4 b4 = dc_mul(b2, b2); vec4 b8 = dc_mul(b4, b4); return dc_mul(b8, base); }
    case 10: { vec4 b2 = dc_mul(base, base); vec4 b4 = dc_mul(b2, b2); vec4 b8 = dc_mul(b4, b4); return dc_mul(b8, b2); }
    default: return DC_ERROR;
  }
}

vec4 dc_pow_int(vec4 base, int e) {
  if (e < 0) {
    return dc_inv(dc_pow_pos_int(base, -e));
  }
  return dc_pow_pos_int(base, e);
}

vec4 dc_floor(vec4 z) { return vec4(df_floor(z.xy), df_floor(z.zw)); }

// Single-precision fallbacks (no double-float implementation yet).
vec4 dc_gamma(vec4 z) { vec2 g = c_gamma(vec2(z.x, z.z)); return vec4(g.x, 0.0, g.y, 0.0); }
vec4 dc_fact(vec4 z) { vec2 g = c_fact(vec2(z.x, z.z)); return vec4(g.x, 0.0, g.y, 0.0); }
// ===== end of double-float library =====
`;
}
