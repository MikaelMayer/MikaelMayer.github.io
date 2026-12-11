// JavaScript (double precision) port of the GLSL complex library and colour
// mapping of the fragment template in core-engine.mjs. Used by the CPU
// renderer (cpu-formula.mjs, cpu-render-worker.mjs): formula functions
// translated from the generated GLSL call these with the same names.
//
// A complex value is a two-element array [re, im] (GLSL vec2). Keep the
// behaviour identical to the GLSL versions, including their sentinels
// (1e10 for overflow / division by ~0), so CPU and GPU images agree.

const SQ3 = 1.7320508075688772;
const COLOR_MIN_MAG = 1.0e-6;
const COLOR_MIN_DEN = 1.0e-12;
const PI = Math.PI;
const TAU = 2 * Math.PI;

export function V(x, y) {
  return [x, y];
}

export function c_length(z) {
  return Math.sqrt(z[0] * z[0] + z[1] * z[1]);
}

export function c_dot(a, b) {
  return a[0] * b[0] + a[1] * b[1];
}

export function c_floor(z) {
  return [Math.floor(z[0]), Math.floor(z[1])];
}

export function c_mul(a, b) {
  return [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
}

export function c_inv(z) {
  const denom = z[0] * z[0] + z[1] * z[1];
  if (denom < 1e-12) {
    return [1e10, 1e10];
  }
  return [z[0] / denom, -z[1] / denom];
}

export function c_div(a, b) {
  const denom = b[0] * b[0] + b[1] * b[1];
  if (denom < 1e-12) {
    return [1e10, 1e10];
  }
  return [(a[0] * b[0] + a[1] * b[1]) / denom, (a[1] * b[0] - a[0] * b[1]) / denom];
}

export function c_exp(z) {
  const expReal = Math.exp(z[0]);
  return [expReal * Math.cos(z[1]), expReal * Math.sin(z[1])];
}

export function c_sin(z) {
  const expY = Math.exp(z[1]);
  const expNegY = Math.exp(-z[1]);
  const sinhY = 0.5 * (expY - expNegY);
  const coshY = 0.5 * (expY + expNegY);
  return [Math.sin(z[0]) * coshY, Math.cos(z[0]) * sinhY];
}

export function c_cos(z) {
  const expY = Math.exp(z[1]);
  const expNegY = Math.exp(-z[1]);
  const sinhY = 0.5 * (expY - expNegY);
  const coshY = 0.5 * (expY + expNegY);
  return [Math.cos(z[0]) * coshY, -Math.sin(z[0]) * sinhY];
}

export function c_tan(z) {
  return c_div(c_sin(z), c_cos(z));
}

export function c_sqrt(z) {
  const magnitude = Math.sqrt(z[0] * z[0] + z[1] * z[1]);
  if (magnitude === 0) {
    return [0, 0];
  }
  const realPart = Math.sqrt(0.5 * (magnitude + z[0]));
  let imagPart = Math.sqrt(Math.max(0, 0.5 * (magnitude - z[0])));
  if (z[1] < 0) {
    imagPart = -imagPart;
  }
  return [realPart, imagPart];
}

function wrapAngleToRange(angle, center) {
  const shifted = angle - center;
  const normalized = shifted - TAU * Math.floor((shifted + PI) / TAU);
  return normalized + center;
}

export function c_ln_branch(z, center) {
  const magnitude = Math.sqrt(z[0] * z[0] + z[1] * z[1]);
  if (magnitude < 1e-12) {
    return [-1e10, 0];
  }
  return [Math.log(magnitude), wrapAngleToRange(Math.atan2(z[1], z[0]), center)];
}

export function c_ln(z) {
  return c_ln_branch(z, 0);
}

export function c_asin(z) {
  const iz = [-z[1], z[0]];
  const zSquared = c_mul(z, z);
  const sqrtTerm = c_sqrt([1 - zSquared[0], -zSquared[1]]);
  const lnInside = c_ln([iz[0] + sqrtTerm[0], iz[1] + sqrtTerm[1]]);
  return [lnInside[1], -lnInside[0]];
}

export function c_acos(z) {
  const asinValue = c_asin(z);
  return [0.5 * PI - asinValue[0], -asinValue[1]];
}

export function c_atan(z) {
  const term1 = c_ln([1 + z[1], -z[0]]); // 1 - iz
  const term2 = c_ln([1 - z[1], z[0]]); // 1 + iz
  return c_mul([0, 0.5], [term1[0] - term2[0], term1[1] - term2[1]]);
}

export function c_is_error(z) {
  const m = Math.sqrt(z[0] * z[0] + z[1] * z[1]);
  return m > 1.0e10 || !(m <= 1.0e10) ? 1 : 0;
}

function c_pow_pos_int(base, exp) {
  if (exp < 0 || exp > 10) {
    return [1e10, 1e10];
  }
  let result = [1, 0];
  for (let i = 0; i < exp; i += 1) {
    result = c_mul(result, base);
  }
  return result;
}

export function c_pow_int(base, exp) {
  if (exp < 0) {
    return c_inv(c_pow_pos_int(base, -exp));
  }
  return c_pow_pos_int(base, exp);
}

export function c_pow(a, b) {
  return c_exp(c_mul(b, c_ln(a)));
}

const LANCZOS = [
  0.9999999999998099, 676.5203681218851, -1259.1392167224028, 771.3234287776531, -176.6150291621406,
  12.507343278686905, -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7,
];

function c_gamma_lanczos(z) {
  const g = 7;
  const SQRT_2PI = 2.5066282746310007;
  const z1 = [z[0] - 1, z[1]];
  let x = [LANCZOS[0], 0];
  for (let k = 1; k <= 8; k += 1) {
    const q = c_div([LANCZOS[k], 0], [z1[0] + k, z1[1]]);
    x = [x[0] + q[0], x[1] + q[1]];
  }
  const t = [z1[0] + g + 0.5, z1[1]];
  const term = c_pow(t, [z1[0] + 0.5, z1[1]]);
  const eTerm = c_exp([-t[0], -t[1]]);
  const y = c_mul([SQRT_2PI, 0], c_mul(term, c_mul(eTerm, x)));
  if (c_is_error(y) > 0.5) {
    return [1e10, 1e10];
  }
  return y;
}

export function c_gamma(z) {
  if (z[0] < 0.5) {
    const sinPiZ = c_sin(c_mul([PI, 0], z));
    const denom = c_mul(sinPiZ, c_gamma_lanczos([1 - z[0], -z[1]]));
    return c_div([PI, 0], denom);
  }
  return c_gamma_lanczos(z);
}

export function c_fact(z) {
  return c_gamma([z[0] + 1, z[1]]);
}

// reflexColor of the fragment template: returns 8-bit [r, g, b].
export function reflexColor(w, out, offset) {
  const re = w[0];
  const im = w[1];
  const m = Math.sqrt(re * re + im * im);
  if (m <= COLOR_MIN_MAG) {
    out[offset] = 0;
    out[offset + 1] = 0;
    out[offset + 2] = 0;
    return;
  }
  if (m > 1.0e10 || Number.isNaN(m)) {
    out[offset] = 255;
    out[offset + 1] = 255;
    out[offset + 2] = 255;
    return;
  }
  const rpm = re + m;
  const i2 = im * im;
  const denRaw = rpm * rpm + i2;
  let r;
  let g;
  let b;
  if (re < 0 && denRaw <= COLOR_MIN_DEN) {
    r = 0;
    g = 190;
    b = 190;
  } else {
    const den = Math.max(denRaw, COLOR_MIN_DEN);
    r = 255 * (1 - i2 / den);
    g = 255 * (0.25 + (0.5 * im * (SQ3 * rpm + im)) / den);
    b = 255 * (0.25 - (0.5 * im * (SQ3 * rpm - im)) / den);
  }
  const luminosite = Math.min(240, Math.max(0, (240 * m) / (m + 1)));
  if (luminosite <= 120) {
    const scale = luminosite / 120;
    r *= scale;
    g *= scale;
    b *= scale;
  } else {
    const k1 = 2 - luminosite / 120;
    const k2 = luminosite / 120 - 1;
    r = r * k1 + 255 * k2;
    g = g * k1 + 255 * k2;
    b = b * k1 + 255 * k2;
  }
  // GPU output: clamp to [0, 1], then round to 8 bits.
  out[offset] = Math.round(Math.min(255, Math.max(0, r)));
  out[offset + 1] = Math.round(Math.min(255, Math.max(0, g)));
  out[offset + 2] = Math.round(Math.min(255, Math.max(0, b)));
}

// Scalar calling convention used by translated formulas (cpu-formula.mjs):
// each complex argument is passed as two numbers (re, im) and a complex
// result is written to T[0], T[1] (no allocation in the hot loop). The caller
// reads T right after the call.
export const T = new Float64Array(2);

function setT(z) {
  T[0] = z[0];
  T[1] = z[1];
}

export function s_mul(ar, ai, br, bi) {
  const r = ar * br - ai * bi;
  T[1] = ar * bi + ai * br;
  T[0] = r;
}

export function s_div(ar, ai, br, bi) {
  const d = br * br + bi * bi;
  if (d < 1e-12) {
    T[0] = 1e10;
    T[1] = 1e10;
    return;
  }
  const r = (ar * br + ai * bi) / d;
  T[1] = (ai * br - ar * bi) / d;
  T[0] = r;
}

export function s_inv(ar, ai) {
  s_div(1, 0, ar, ai);
}

export function s_exp(ar, ai) {
  const e = Math.exp(ar);
  T[0] = e * Math.cos(ai);
  T[1] = e * Math.sin(ai);
}

export function s_sin(ar, ai) {
  const ey = Math.exp(ai);
  const eny = Math.exp(-ai);
  T[0] = Math.sin(ar) * 0.5 * (ey + eny);
  T[1] = Math.cos(ar) * 0.5 * (ey - eny);
}

export function s_cos(ar, ai) {
  const ey = Math.exp(ai);
  const eny = Math.exp(-ai);
  T[0] = Math.cos(ar) * 0.5 * (ey + eny);
  T[1] = -Math.sin(ar) * 0.5 * (ey - eny);
}

export function s_ln_branch(ar, ai, center) {
  const magnitude = Math.sqrt(ar * ar + ai * ai);
  if (magnitude < 1e-12) {
    T[0] = -1e10;
    T[1] = 0;
    return;
  }
  T[0] = Math.log(magnitude);
  T[1] = wrapAngleToRange(Math.atan2(ai, ar), center);
}

export function s_ln(ar, ai) {
  s_ln_branch(ar, ai, 0);
}

export function s_sqrt(ar, ai) {
  setT(c_sqrt([ar, ai]));
}

export function s_pow_int(ar, ai, n) {
  setT(c_pow_int([ar, ai], n));
}

export function s_tan(ar, ai) {
  setT(c_tan([ar, ai]));
}

export function s_asin(ar, ai) {
  setT(c_asin([ar, ai]));
}

export function s_acos(ar, ai) {
  setT(c_acos([ar, ai]));
}

export function s_atan(ar, ai) {
  setT(c_atan([ar, ai]));
}

export function s_pow(ar, ai, br, bi) {
  setT(c_pow([ar, ai], [br, bi]));
}

export function s_gamma(ar, ai) {
  setT(c_gamma([ar, ai]));
}

export function s_fact(ar, ai) {
  setT(c_fact([ar, ai]));
}

export function s_is_error(ar, ai) {
  const m = Math.sqrt(ar * ar + ai * ai);
  return m > 1.0e10 || !(m <= 1.0e10) ? 1 : 0;
}

export const CPU_SCALAR_LIBRARY = {
  T,
  s_mul,
  s_div,
  s_inv,
  s_exp,
  s_sin,
  s_cos,
  s_tan,
  s_sqrt,
  s_ln_branch,
  s_ln,
  s_asin,
  s_acos,
  s_atan,
  s_is_error,
  s_pow_int,
  s_pow,
  s_gamma,
  s_fact,
};

export const CPU_LIBRARY = {
  V,
  c_length,
  c_dot,
  c_floor,
  c_mul,
  c_inv,
  c_div,
  c_exp,
  c_sin,
  c_cos,
  c_tan,
  c_sqrt,
  c_ln_branch,
  c_ln,
  c_asin,
  c_acos,
  c_atan,
  c_is_error,
  c_pow_int,
  c_pow,
  c_gamma,
  c_fact,
  ...CPU_SCALAR_LIBRARY,
};

// Renders rows [rowStart, rowEnd) of a width x height image (row 0 at the
// top) into RGBA bytes. `f` is the formula's entry point; `view` is
// { xMin, xMax, yMin, yMax } (the GPU's u_min / u_max). Pixel centres match
// gl_FragCoord (y grows upwards on the GPU).
export function renderRows(f, view, width, height, rowStart, rowEnd, shouldStop = null) {
  const out = new Uint8ClampedArray(width * (rowEnd - rowStart) * 4);
  const xSpan = view.xMax - view.xMin;
  const ySpan = view.yMax - view.yMin;
  for (let py = rowStart; py < rowEnd; py += 1) {
    if (shouldStop && shouldStop()) {
      return null;
    }
    const v = (height - py - 0.5) / height;
    const y = view.yMin + v * ySpan;
    let o = (py - rowStart) * width * 4;
    for (let px = 0; px < width; px += 1) {
      const u = (px + 0.5) / width;
      reflexColor(f([view.xMin + u * xSpan, y]), out, o);
      out[o + 3] = 255;
      o += 4;
    }
  }
  return out;
}
