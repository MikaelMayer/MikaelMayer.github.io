// Precision-mode GPU check, shown by precision-check.html.
//
// Runs the double-float building blocks of precision mode (precision-mode.mjs)
// and a few whole formulas on this device's GPU, reads the raw float bits back
// and compares them with JavaScript doubles. A shader compiler that fuses
// multiply-adds or "simplifies" the error terms shows up here as a failing row.
//
// Results are read through an RGBA32UI render target (floatBitsToUint), which
// every WebGL2 implementation supports; EXT_color_buffer_float is not needed.

import { parseFormulaInput } from './arithmetic-parser.mjs';
import { compileFormulaForGpu } from './core-engine.mjs';
import { splitDouble } from './precision-mode.mjs';
import { PRECISION_GPU_CASES } from './tests/precision-gpu-check.mjs';

// Bump with every change; shown in the report so stale caches are obvious.
export const CHECK_VERSION = 5;

const f32 = Math.fround;
const df = (v) => splitDouble(v);
const dfValue = (pair) => pair[0] + pair[1];

const VERTEX = `#version 300 es
precision highp float;
const vec2 P[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
void main() { gl_Position = vec4(P[gl_VertexID], 0.0, 1.0); }`;

// --- building blocks -------------------------------------------------------

// Each case: GLSL computing `r` (vec4) from uniforms u_a, u_b (vec4), inputs,
// and a check(r) returning { error, note } where error is relative.
const A1 = f32(1.2345678);
const B1 = f32(3.0517578e-8 * 1.37);
const PA = f32(1.1234567);
const PB = f32(0.98765432);
const SPLIT_IN = f32(Math.PI);

function relError(got, want, scale = Math.max(Math.abs(want), 1e-300)) {
  return Math.abs(got - want) / scale;
}

const PRIMITIVE_CASES = [
  {
    // Harness sanity check: if this fails, no other row means anything.
    name: 'readback (pass-through of 4 floats)',
    glsl: 'r = u_a;',
    exact: true,
    a: [A1, B1, PA, -PB],
    b: [0, 0, 0, 0],
    check: (r) => ({
      error: [A1, B1, PA, -PB].every((v, i) => r[i] === v) ? 0 : 1,
      note: `read ${r.map((v) => v.toPrecision(6)).join(', ')}`,
    }),
  },
  {
    name: 'FMA contraction probe: a*b - p',
    info: true,
    glsl: 'float p = u_a.x * u_b.x; r.x = u_a.x * u_b.x - p;',
    a: [PA, 0, 0, 0],
    b: [PB, 0, 0, 0],
    check: (r) => ({
      error: 0,
      note:
        r[0] === 0
          ? 'no fusion (a*b - p = 0)'
          : `compiler fuses multiply-add (a*b - p = ${r[0].toExponential(3)})`,
    }),
  },
  {
    name: 'unguarded twoSum (no u_one)',
    info: true,
    glsl: 'float a = u_a.x, b = u_b.x; float s = a + b; float v = s - a; r.x = s; r.y = (a - (s - v)) + (b - v);',
    a: [A1, 0, 0, 0],
    b: [B1, 0, 0, 0],
    check: (r) => {
      const err = relError(r[0] + r[1], A1 + B1, A1);
      return { error: 0, note: err === 0 ? 'exact (compiler keeps error term)' : `error term lost (${err.toExponential(2)})` };
    },
  },
  {
    name: 'twoSum internals (s, v, a-(s-v), b-v)',
    info: true,
    glsl: 'float a = u_a.x * u_one, b = u_b.x * u_one; float s = (a + b) * u_one; float v = (s - a) * u_one; r = vec4(s, v, a - (s - v) * u_one, b - v);',
    a: [A1, 0, 0, 0],
    b: [B1, 0, 0, 0],
    check: (r) => ({
      error: 0,
      note: `got ${r.map((v) => v.toPrecision(6)).join(', ')}; want ${[f32(A1 + B1), f32(f32(A1 + B1) - A1), 0, B1].map((v) => v.toPrecision(6)).join(', ')}`,
    }),
  },
  {
    name: 'df_twoSum',
    exact: true,
    glsl: 'r.xy = df_twoSum(u_a.x, u_b.x);',
    a: [A1, 0, 0, 0],
    b: [B1, 0, 0, 0],
    check: (r) => ({ error: relError(r[0] + r[1], A1 + B1, A1) }),
  },
  {
    name: 'df_split',
    exact: true,
    glsl: 'r.xy = df_split(u_a.x);',
    a: [SPLIT_IN, 0, 0, 0],
    b: [0, 0, 0, 0],
    check: (r) => {
      const err = relError(r[0] + r[1], SPLIT_IN, SPLIT_IN);
      const hiBits = new Uint32Array(new Float32Array([r[0]]).buffer)[0] & 0xfff;
      return { error: err + (hiBits ? 1 : 0), note: hiBits ? 'hi word has more than 12 bits' : '' };
    },
  },
  {
    name: 'df_twoProd',
    exact: true,
    glsl: 'r.xy = df_twoProd(u_a.x, u_b.x);',
    a: [PA, 0, 0, 0],
    b: [PB, 0, 0, 0],
    check: (r) => ({ error: relError(r[0] + r[1], PA * PB) }),
  },
  ...[
    ['df_add', 'r.xy = df_add(u_a.xy, u_b.xy);', 111.51986064123456, -111.51986, (a, b) => a + b, 1e-14],
    ['df_mul', 'r.xy = df_mul(u_a.xy, u_b.xy);', Math.PI, Math.E, (a, b) => a * b, 1e-14],
    ['df_div', 'r.xy = df_div(u_a.xy, u_b.xy);', 1, 3, (a, b) => a / b, 1e-14],
    ['df_sqrt', 'r.xy = df_sqrt(u_a.xy);', 2, 0, (a) => Math.sqrt(a), 1e-14],
    ['df_exp', 'r.xy = df_exp(u_a.xy);', 1.234567890123, 0, (a) => Math.exp(a), 1e-14],
    ['df_ln', 'r.xy = df_ln(u_a.xy);', 111.519860641, 0, (a) => Math.log(a), 1e-14],
    ['cos(350.3456789) via dc_cos', 'r = dc_cos(vec4(u_a.xy, 0.0, 0.0));', 350.3456789, 0, (a) => Math.cos(a), 1e-12],
    ['sin(350.3456789) via dc_sin', 'r = dc_sin(vec4(u_a.xy, 0.0, 0.0));', 350.3456789, 0, (a) => Math.sin(a), 1e-12],
  ].map(([name, glsl, x, y, fn, tol]) => {
    const a = df(x);
    const b = df(y);
    return {
      name,
      tol,
      glsl,
      a: [a[0], a[1], 0, 0],
      b: [b[0], b[1], 0, 0],
      check: (r) => {
        const want = fn(dfValue(a), dfValue(b));
        const scale = Math.max(Math.abs(dfValue(a)), Math.abs(dfValue(b)), Math.abs(want), 1e-300);
        // dc_* results are vec4(re.hi, re.lo, im.hi, im.lo); df_* use r.xy.
        return { error: relError(r[0] + r[1], want, glsl.includes('dc_') ? Math.max(Math.abs(want), 1) : scale) };
      },
    };
  }),
];

// --- whole formulas --------------------------------------------------------

const W0 = { re: -4964298389.78382, im: -83174246.7796233 };
const W1 = { re: -4919783463.37256, im: -83174246.7796233 };
const lit = (w) => `(${w.re} + ${w.im}*i)`;
const FORMULA_CASES = [
  ...PRECISION_GPU_CASES,
  {
    name: 'Collatz view map (z - W0)/(W1 - W0)',
    formula: `(z - ${lit(W0)}) / (${lit(W1)} - ${lit(W0)})`,
    ref: (z) => {
      const nr = z.re - W0.re;
      const ni = z.im - W0.im;
      const dr = W1.re - W0.re;
      const di = W1.im - W0.im;
      const d = dr * dr + di * di;
      return { re: (nr * dr + ni * di) / d, im: (ni * dr - nr * di) / d };
    },
  },
];
// Same map with W0/W1 as finger uniforms, uploaded the way the app does
// (core-engine.mjs parseFingerLabel: W1 uses u_wOffsets[0], W0 u_wOffsets[1]).
FORMULA_CASES.push({
  name: 'Collatz view map with W0, W1 fingers',
  formula: '(z - W0) / (W1 - W0)',
  fingers: [[1, W0], [0, W1]],
  ref: FORMULA_CASES[FORMULA_CASES.length - 1].ref,
});

// --- GPU plumbing ----------------------------------------------------------

function compileProgram(gl, fragment) {
  const make = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(shader) || 'shader compile failed');
    }
    return shader;
  };
  const program = gl.createProgram();
  gl.attachShader(program, make(gl.VERTEX_SHADER, VERTEX));
  gl.attachShader(program, make(gl.FRAGMENT_SHADER, fragment));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) || 'link failed');
  }
  return program;
}

// Alternative ways to stop the compiler from simplifying the error-free
// additions. 'current' is what the app ships; the others replace df_twoSum
// and df_quickTwoSum, wrapping every intermediate in df_hide().
export const EFT_VARIANTS = [
  { key: 'current' },
  { key: 'bits', decl: 'uniform highp uint u_zeroBits;', hide: 'uintBitsToFloat(floatBitsToUint(x) ^ u_zeroBits)' },
  { key: 'add0', decl: 'uniform float u_zero;', hide: 'x + u_zero' },
  { key: 'mulAll', decl: '', hide: 'x * u_one' },
];

function eftSource(variant) {
  return `${variant.decl}
float df_hide(float x) { return ${variant.hide}; }
vec2 df_quickTwoSum(float a, float b) {
  float s = df_hide(a + b);
  float e = df_hide(b - df_hide(s - a));
  return vec2(s, e);
}
vec2 df_twoSum(float a, float b) {
  a = df_hide(a);
  b = df_hide(b);
  float s = df_hide(a + b);
  float v = df_hide(s - a);
  float e = df_hide(df_hide(a - df_hide(s - v)) + df_hide(b - v));
  return vec2(s, e);
}

`;
}

// The app's fragment shader for `formula`, without its main() and with a
// uint output instead of the colour output.
function shaderPrelude(formula, precision, variant = EFT_VARIANTS[0]) {
  const parsed = parseFormulaInput(precision ? `#precision-mode\n${formula}` : formula);
  if (!parsed.ok) {
    throw new Error(`parse failed: ${parsed.message}`);
  }
  let src = compileFormulaForGpu(parsed.value).fragmentSource;
  src = src.slice(0, src.indexOf('void main() {'));
  if (precision && variant.hide) {
    const from = src.indexOf('vec2 df_quickTwoSum(float a, float b) {');
    const to = src.indexOf('vec2 df_split(float a) {');
    if (from < 0 || to < from) throw new Error('cannot find df_twoSum to replace');
    src = src.slice(0, from) + eftSource(variant) + src.slice(to);
  }
  if (!src.includes('out vec4 outColor;')) {
    throw new Error('unexpected shader layout (no outColor)');
  }
  // Ints default to mediump in fragment shaders; on Mali that is 16 bits,
  // which would truncate the float bits. Declare the output highp, but do not
  // change the default int precision: the library must work as the app ships it.
  return src.replace('out vec4 outColor;', 'out highp uvec4 outBits;');
}

function setOne(gl, program) {
  for (const name of ['u_one', 'u_loopOne']) {
    const loc = gl.getUniformLocation(program, name);
    if (loc) gl.uniform1f(loc, 1.0);
  }
  const zero = gl.getUniformLocation(program, 'u_zero');
  if (zero) gl.uniform1f(zero, 0.0);
  const zeroBits = gl.getUniformLocation(program, 'u_zeroBits');
  if (zeroBits) gl.uniform1ui(zeroBits, 0);
}

function readBits(gl) {
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const out = new Uint32Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, out);
  return Array.from(new Float32Array(out.buffer));
}

let singlePixelFramebuffer = null;

// --- random-input sweep ----------------------------------------------------
// Each building block on SWEEP_N inputs (one per pixel of an N x 1 target),
// log-uniform magnitudes, random signs. Reports the worst relative error and
// the input that produced it.
const SWEEP_N = 64;

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SWEEP_CASES = [
  // [name, glsl computing r.xy from vec2 a, b, input generator, reference, tolerance]
  ['twoSum (b much smaller)', 'r.xy = df_twoSum(a.x, b.x);', 'tiny', (a, b) => a[0] + b[0], 1e-15],
  ['quickTwoSum (b much smaller)', 'r.xy = df_quickTwoSum(a.x, b.x);', 'tiny', (a, b) => a[0] + b[0], 1e-15],
  ['twoSum (similar sizes)', 'r.xy = df_twoSum(a.x, b.x);', 'any', (a, b) => a[0] + b[0], 0],
  ['twoProd', 'r.xy = df_twoProd(a.x, b.x);', 'any', (a, b) => a[0] * b[0], 0],
  ['df_add', 'r.xy = df_add(a, b);', 'any', (a, b) => dfValue(a) + dfValue(b), 1e-14],
  ['df_add (b much smaller)', 'r.xy = df_add(a, b);', 'tiny', (a, b) => dfValue(a) + dfValue(b), 1e-14],
  ['df_mul', 'r.xy = df_mul(a, b);', 'any', (a, b) => dfValue(a) * dfValue(b), 1e-14],
  ['df_mul_f', 'r.xy = df_mul_f(a, b.x);', 'any', (a, b) => dfValue(a) * b[0], 1e-14],
  ['float divide a.x / b.x', 'r.x = a.x / b.x;', 'any', (a, b) => a[0] / b[0], 2.4e-7],
  ['df_div', 'r.xy = df_div(a, b);', 'any', (a, b) => dfValue(a) / dfValue(b), 1e-14],
  ['df_sqrt', 'r.xy = df_sqrt(a);', 'pos', (a) => Math.sqrt(dfValue(a)), 1e-14],
  ['df_exp', 'r.xy = df_exp(a);', 'small', (a) => Math.exp(dfValue(a)), 1e-14],
  ['df_ln', 'r.xy = df_ln(a);', 'pos', (a) => Math.log(dfValue(a)), 1e-14],
  ['float log', 'r.x = log(a.x);', 'pos', (a) => Math.log(a[0]), 1e-6],
];

function sweepInputs(kind, random) {
  const mag = (lo, hi) => Math.exp(Math.log(lo) + random() * (Math.log(hi) - Math.log(lo)));
  const sign = () => (random() < 0.5 ? -1 : 1);
  const as = [];
  const bs = [];
  for (let i = 0; i < SWEEP_N; i += 1) {
    let a;
    let b;
    if (kind === 'tiny') {
      a = sign() * mag(1e-3, 1e3);
      b = a * sign() * mag(1e-12, 1e-7);
    } else if (kind === 'pos') {
      a = mag(1e-3, 1e4);
      b = 1;
    } else if (kind === 'small') {
      a = sign() * mag(1e-3, 40);
      b = 1;
    } else {
      a = sign() * mag(1e-3, 1e3);
      b = sign() * mag(1e-3, 1e3);
    }
    as.push(df(a));
    bs.push(df(b));
  }
  return { as, bs };
}

async function runSweep(gl, emit) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, SWEEP_N, 1, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, null);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.viewport(0, 0, SWEEP_N, 1);
  const branches = SWEEP_CASES.map(([, glsl], i) => `  ${i ? 'else ' : ''}if (u_case == ${i}) { ${glsl} }`).join('\n');
  const main = `uniform int u_case;
uniform vec2 u_as[${SWEEP_N}];
uniform vec2 u_bs[${SWEEP_N}];
void main() {
  int idx = int(gl_FragCoord.x);
  vec2 a = u_as[idx];
  vec2 b = u_bs[idx];
  vec4 r = vec4(0.0);
${branches}
  outBits = floatBitsToUint(r);
}
`;
  const program = compileProgram(gl, shaderPrelude('z', true) + main);
  gl.useProgram(program);
  setOne(gl, program);
  const caseLoc = gl.getUniformLocation(program, 'u_case');
  const asLoc = gl.getUniformLocation(program, 'u_as');
  const bsLoc = gl.getUniformLocation(program, 'u_bs');
  const random = seededRandom(12345);
  for (const [i, [name, , kind, ref, tol]] of SWEEP_CASES.entries()) {
    const { as, bs } = sweepInputs(kind, random);
    gl.uniform1i(caseLoc, i);
    gl.uniform2fv(asLoc, new Float32Array(as.flat()));
    gl.uniform2fv(bsLoc, new Float32Array(bs.flat()));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const out = new Uint32Array(SWEEP_N * 4);
    gl.readPixels(0, 0, SWEEP_N, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, out);
    const f = new Float32Array(out.buffer);
    let worst = { error: -1 };
    let fails = 0;
    for (let k = 0; k < SWEEP_N; k += 1) {
      const want = ref(as[k], bs[k]);
      const got = f[k * 4] + f[k * 4 + 1];
      const error = Math.abs(got - want) / Math.max(Math.abs(want), name === 'float log' ? 1 : 1e-300);
      if (!(error <= tol)) fails += 1;
      if (!(error <= worst.error)) worst = { error, k, got, want, hi: f[k * 4], lo: f[k * 4 + 1] };
    }
    const a = as[worst.k];
    const b = bs[worst.k];
    await emit({
      group: 'sweep',
      name,
      status: fails ? 'fail' : 'pass',
      error: worst.error,
      tol,
      note: fails
        ? `${fails}/${SWEEP_N} bad; worst a=(${a[0]}, ${a[1]}) b=(${b[0]}, ${b[1]}) got (${worst.hi}, ${worst.lo})`
        : '',
    });
  }
  gl.deleteProgram(program);
  gl.deleteFramebuffer(fb);
  gl.deleteTexture(tex);
}

function setupContext() {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const gl = canvas.getContext('webgl2');
  if (!gl) {
    return { error: 'WebGL2 is not available in this browser.' };
  }
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, 1, 1, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, null);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  singlePixelFramebuffer = fb;
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    return { error: 'RGBA32UI render target is not supported.' };
  }
  gl.viewport(0, 0, 1, 1);
  gl.bindVertexArray(gl.createVertexArray());
  return { gl };
}

export function describeDevice(gl) {
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const hp = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
  return {
    renderer: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    vendor: info ? gl.getParameter(info.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
    version: gl.getParameter(gl.VERSION),
    highp: hp ? `precision ${hp.precision} bits, range 2^${hp.rangeMin}..2^${hp.rangeMax}` : 'unknown',
    parallelCompile: Boolean(gl.getExtension('KHR_parallel_shader_compile')),
    userAgent: navigator.userAgent,
  };
}

// Runs every case, calling onRow(row) as each finishes (yielding between
// cases so the page can repaint). Returns { device, rows } or { error }.
export async function runPrecisionCheck({ onRow = () => {}, z = { re: 0.37, im: 0.21 } } = {}) {
  const { gl, error } = setupContext();
  if (error) {
    return { error };
  }
  const device = describeDevice(gl);
  const rows = [];
  const emit = async (row) => {
    rows.push(row);
    onRow(row);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  try {
    await runSweep(gl, (row) => emit({ ...row, variant: 'current' }));
  } catch (e) {
    await emit({ group: 'sweep', variant: 'current', name: 'sweep', status: 'fail', note: String(e.message || e) });
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, singlePixelFramebuffer);
  gl.viewport(0, 0, 1, 1);
  for (const variant of EFT_VARIANTS) {
    await runSuite(gl, variant, z, async (row) => emit({ ...row, variant: variant.key }));
  }
  return { device, rows };
}

async function runSuite(gl, variant, z, emit) {
  const primary = variant === EFT_VARIANTS[0];
  // Building blocks, all in one program (branch on u_case).
  let prelude;
  try {
    prelude = shaderPrelude('z', true, variant);
  } catch (e) {
    await emit({ group: 'blocks', name: 'build precision library', status: 'fail', note: String(e.message || e) });
    return;
  }
  const branches = PRIMITIVE_CASES.map((c, i) => `  ${i ? 'else ' : ''}if (u_case == ${i}) { ${c.glsl} }`).join('\n');
  const testMain = `uniform int u_case;\nuniform vec4 u_a;\nuniform vec4 u_b;\nvoid main() {\n  vec4 r = vec4(0.0);\n${branches}\n  outBits = floatBitsToUint(r);\n}\n`;
  let program = null;
  try {
    program = compileProgram(gl, prelude + testMain);
  } catch (e) {
    await emit({ group: 'blocks', name: 'compile building blocks', status: 'fail', note: String(e.message || e) });
  }
  if (program) {
    gl.useProgram(program);
    setOne(gl, program);
    const caseLoc = gl.getUniformLocation(program, 'u_case');
    const aLoc = gl.getUniformLocation(program, 'u_a');
    const bLoc = gl.getUniformLocation(program, 'u_b');
    for (const [i, c] of PRIMITIVE_CASES.entries()) {
      gl.uniform1i(caseLoc, i);
      gl.uniform4f(aLoc, ...c.a);
      gl.uniform4f(bLoc, ...c.b);
      const r = readBits(gl);
      const { error: err, note = '' } = c.check(r);
      const tol = c.exact ? 0 : c.tol;
      const status = c.info ? 'info' : err <= tol ? 'pass' : 'fail';
      await emit({ group: 'blocks', name: c.name, status, error: c.info ? null : err, tol, note });
    }
    gl.deleteProgram(program);
  }

  // Whole formulas, float vs precision.
  const [zrh, zrl] = splitDouble(z.re);
  const [zih, zil] = splitDouble(z.im);
  for (const c of FORMULA_CASES) {
    const want = c.ref(z);
    const scale = Math.max(Math.hypot(want.re, want.im), 1);
    const errorOf = (got) => Math.hypot(got.re - want.re, got.im - want.im) / scale;
    try {
      const run = (precision) => {
        const main = precision
          ? 'uniform vec4 u_testZ;\nvoid main() { outBits = floatBitsToUint(f(u_testZ)); }\n'
          : 'uniform vec2 u_testZ;\nvoid main() { outBits = floatBitsToUint(vec4(f(u_testZ), 0.0, 0.0)); }\n';
        const p = compileProgram(gl, shaderPrelude(c.formula, precision, variant) + main);
        gl.useProgram(p);
        setOne(gl, p);
        const loc = gl.getUniformLocation(p, 'u_testZ');
        if (precision) gl.uniform4f(loc, zrh, zrl, zih, zil);
        else gl.uniform2f(loc, z.re, z.im);
        for (const [index, value] of c.fingers || []) {
          const slot = gl.getUniformLocation(p, `u_wOffsets[${index}]`);
          if (!slot) throw new Error(`u_wOffsets[${index}] missing`);
          if (precision) gl.uniform4f(slot, ...splitDouble(value.re), ...splitDouble(value.im));
          else gl.uniform2f(slot, value.re, value.im);
        }
        const r = readBits(gl);
        gl.deleteProgram(p);
        return precision ? { re: r[0] + r[1], im: r[2] + r[3] } : { re: r[0], im: r[1] };
      };
      const singleError = primary ? errorOf(run(false)) : null;
      const preciseError = errorOf(run(true));
      const tol = c.name.startsWith('cancellation') ? 1e-5 : c.name.startsWith('(G(') ? 1e-4 : c.name.startsWith('Collatz G') ? 1e-10 : c.name.startsWith('Collatz view') ? 1e-12 : /sin|cos/.test(c.name) ? 1e-12 : 1e-13;
      await emit({
        group: 'formulas',
        name: c.name,
        status: preciseError <= tol ? 'pass' : 'fail',
        error: preciseError,
        singleError,
        tol,
      });
    } catch (e) {
      await emit({ group: 'formulas', name: c.name, status: 'fail', note: String(e.message || e) });
    }
  }
}

// Per variant: number of passing rows and the failing ones.
export function summarizeVariants(rows) {
  return EFT_VARIANTS.map(({ key }) => {
    const mine = rows.filter((r) => r.variant === key && r.status !== 'info');
    const failed = mine.filter((r) => r.status === 'fail');
    return { key, passed: mine.length - failed.length, total: mine.length, failed };
  });
}

export function formatReport({ device, rows, error }) {
  if (error) {
    return `Reflex4You precision check: ${error}\n${navigator.userAgent}`;
  }
  const fmt = (v) => (v == null ? '' : v === 0 ? '0' : v.toExponential(1));
  const lines = [
    `Reflex4You precision check v${CHECK_VERSION}`,
    `GPU: ${device.renderer} (${device.vendor})`,
    `highp: ${device.highp}; parallel compile: ${device.parallelCompile ? 'yes' : 'no'}`,
    `UA: ${device.userAgent}`,
    '',
  ];
  for (const r of rows) {
    if (r.variant !== EFT_VARIANTS[0].key) continue;
    const parts = [r.status.toUpperCase().padEnd(4), r.name];
    if (r.error != null) parts.push(`err ${fmt(r.error)}`);
    if (r.singleError != null) parts.push(`float ${fmt(r.singleError)}`);
    if (r.note) parts.push(r.note);
    lines.push(parts.join(' | '));
  }
  lines.push('', 'Fixes tried (twoSum guard variants):');
  for (const v of summarizeVariants(rows)) {
    const fails = v.failed.map((r) => `${r.name} ${r.error != null ? fmt(r.error) : r.note || ''}`).join('; ');
    lines.push(`${v.key}: ${v.passed}/${v.total} pass${fails ? ` | fails: ${fails}` : ''}`);
  }
  return lines.join('\n');
}
