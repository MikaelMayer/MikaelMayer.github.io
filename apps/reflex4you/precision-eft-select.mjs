// Chooses, per GPU, how precision mode computes rounding errors (see the
// FLOAT_EFT_GLSL / INTEGER_EFT_GLSL comment in precision-mode.mjs).
//
// A small self-test runs the fast float version on random inputs on this GPU
// and compares with exact JavaScript results. If every result is exact, the
// float version is used; otherwise the compact integer version (exact on every
// GPU measured, one integer twoSum per addition). If a formula's shader is too
// large to compile, core-engine falls back to 'ordered' for that formula (see
// EFT_COMPILE_FALLBACK). 'ordered' and 'hybrid' are not picked by the test:
// on ARM Mali they pass it but lose precision inside large shaders. The
// decision is cached in localStorage per GPU renderer.

import { applyEftMode, buildDoubleFloatGlslLibrary, splitDouble } from './precision-mode.mjs';

const CACHE_PREFIX = 'reflex4you.precisionEft.v6:';
const MODES = ['float', 'compact', 'barrier', 'ordered', 'hybrid', 'integer'];
const N = 64;

const VERTEX = `#version 300 es
precision highp float;
const vec2 P[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
void main() { gl_Position = vec4(P[gl_VertexID], 0.0, 1.0); }`;

function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const dfValue = (p) => p[0] + p[1];

// [name, glsl computing r.xy from vec2 a, b, input kind, reference, tolerance,
//  scale?]. The error is relative to scale(a, b) when given (default: the
// exact result). Additions are judged against the operands' size: the compact
// mode's addition is accurate to ~2^-48 of the operands, not of the result.
const operandScale = (a, b) => Math.max(Math.abs(dfValue(a)), Math.abs(dfValue(b)));
const CASES = [
  ['twoSum (b much smaller)', 'r.xy = df_twoSum(a.x, b.x);', 'tiny', (a, b) => a[0] + b[0], 1e-15],
  ['twoSum', 'r.xy = df_twoSum(a.x, b.x);', 'any', (a, b) => a[0] + b[0], 0],
  ['twoProd', 'r.xy = df_twoProd(a.x, b.x);', 'any', (a, b) => a[0] * b[0], 0],
  ['df_add', 'r.xy = df_add(a, b);', 'any', (a, b) => dfValue(a) + dfValue(b), 1e-14, operandScale],
  ['df_add (b much smaller)', 'r.xy = df_add(a, b);', 'tiny', (a, b) => dfValue(a) + dfValue(b), 1e-14, operandScale],
  ['df_mul', 'r.xy = df_mul(a, b);', 'any', (a, b) => dfValue(a) * dfValue(b), 1e-14],
  ['df_div', 'r.xy = df_div(a, b);', 'any', (a, b) => dfValue(a) / dfValue(b), 1e-14],
];

function inputs(kind, random) {
  const mag = (lo, hi) => Math.exp(Math.log(lo) + random() * (Math.log(hi) - Math.log(lo)));
  const sign = () => (random() < 0.5 ? -1 : 1);
  const as = [];
  const bs = [];
  for (let i = 0; i < N; i += 1) {
    const a = sign() * mag(1e-3, 1e3);
    const b = kind === 'tiny' ? a * sign() * mag(1e-12, 1e-7) : sign() * mag(1e-3, 1e3);
    as.push(splitDouble(a));
    bs.push(splitDouble(b));
  }
  return { as, bs };
}

function fragmentSource(mode) {
  const lib = applyEftMode(buildDoubleFloatGlslLibrary(), mode);
  const from = lib.indexOf('/*DF_EFT_BEGIN*/');
  const to = lib.indexOf('vec2 df_sqrt(vec2 a) {');
  if (from < 0 || to < from) {
    throw new Error('precision library layout changed');
  }
  const branches = CASES.map(([, glsl], i) => `  ${i ? 'else ' : ''}if (u_case == ${i}) { ${glsl} }`).join('\n');
  return `#version 300 es
precision highp float;
precision highp int;
uniform float u_one;
uniform int u_case;
uniform vec2 u_as[${N}];
uniform vec2 u_bs[${N}];
out highp uvec4 outBits;
${lib.slice(from, to)}
void main() {
  int idx = int(gl_FragCoord.x);
  vec2 a = u_as[idx];
  vec2 b = u_bs[idx];
  vec4 r = vec4(0.0);
${branches}
  outBits = floatBitsToUint(r);
}
`;
}

// Runs the self-test of one EFT mode on `gl`. Returns { ok, failures } where
// failures lists the cases with inexact results. Restores the GL state it
// touches. Throws if the test cannot run.
export function testEft(gl, mode = 'float') {
  const saved = {
    framebuffer: gl.getParameter(gl.FRAMEBUFFER_BINDING),
    viewport: gl.getParameter(gl.VIEWPORT),
    program: gl.getParameter(gl.CURRENT_PROGRAM),
    vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
    texture: gl.getParameter(gl.TEXTURE_BINDING_2D),
  };
  const made = [];
  try {
    const compile = (type, source) => {
      const shader = gl.createShader(type);
      made.push(() => gl.deleteShader(shader));
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(shader) || 'compile failed');
      }
      return shader;
    };
    const program = gl.createProgram();
    made.push(() => gl.deleteProgram(program));
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragmentSource(mode)));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) || 'link failed');
    }
    const tex = gl.createTexture();
    made.push(() => gl.deleteTexture(tex));
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, N, 1, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, null);
    const fb = gl.createFramebuffer();
    made.push(() => gl.deleteFramebuffer(fb));
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('RGBA32UI target unsupported');
    }
    const vao = gl.createVertexArray();
    made.push(() => gl.deleteVertexArray(vao));
    gl.bindVertexArray(vao);
    gl.viewport(0, 0, N, 1);
    gl.useProgram(program);
    gl.uniform1f(gl.getUniformLocation(program, 'u_one'), 1.0);
    const caseLoc = gl.getUniformLocation(program, 'u_case');
    const asLoc = gl.getUniformLocation(program, 'u_as');
    const bsLoc = gl.getUniformLocation(program, 'u_bs');
    const random = seeded(20261210);
    const failures = [];
    for (const [i, [name, , kind, ref, tol, scale]] of CASES.entries()) {
      const { as, bs } = inputs(kind, random);
      gl.uniform1i(caseLoc, i);
      gl.uniform2fv(asLoc, new Float32Array(as.flat()));
      gl.uniform2fv(bsLoc, new Float32Array(bs.flat()));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const out = new Uint32Array(N * 4);
      gl.readPixels(0, 0, N, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, out);
      const f = new Float32Array(out.buffer);
      let bad = 0;
      let worst = 0;
      for (let k = 0; k < N; k += 1) {
        const want = ref(as[k], bs[k]);
        const size = scale ? scale(as[k], bs[k]) : Math.abs(want);
        const error = Math.abs(f[k * 4] + f[k * 4 + 1] - want) / Math.max(size, 1e-300);
        if (!(error <= tol)) {
          bad += 1;
          worst = Math.max(worst, Number.isFinite(error) ? error : Infinity);
        }
      }
      if (bad) {
        failures.push({ name, bad, worst });
      }
    }
    return { ok: failures.length === 0, failures };
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, saved.framebuffer);
    gl.viewport(...saved.viewport);
    gl.useProgram(saved.program);
    gl.bindVertexArray(saved.vao);
    gl.bindTexture(gl.TEXTURE_2D, saved.texture);
    for (const cleanup of made.reverse()) {
      try {
        cleanup();
      } catch (_) {
        // ignore
      }
    }
  }
}

function rendererKey(gl) {
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    return `${renderer} | ${gl.getParameter(gl.VERSION)}`;
  } catch (_) {
    return 'unknown';
  }
}

function readCache(key) {
  try {
    const value = globalThis.localStorage?.getItem(CACHE_PREFIX + key);
    return MODES.includes(value) ? value : null;
  } catch (_) {
    return null;
  }
}

function writeCache(key, mode) {
  try {
    globalThis.localStorage?.setItem(CACHE_PREFIX + key, mode);
  } catch (_) {
    // ignore (private mode, quota)
  }
}

// 'float', 'compact', 'ordered', 'hybrid' or 'integer' for this GPU. `override` (one of those)
// skips the test. Returns { mode, source: 'override' | 'cache' | 'test' |
// 'test-error', failures? } where failures are those of the rejected modes.
export function selectEftMode(gl, { override = null, useCache = true } = {}) {
  if (MODES.includes(override)) {
    return { mode: override, source: 'override' };
  }
  const key = rendererKey(gl);
  if (useCache) {
    const cached = readCache(key);
    if (cached) {
      return { mode: cached, source: 'cache' };
    }
  }
  const failures = [];
  try {
    for (const mode of ['float', 'compact']) {
      const result = testEft(gl, mode);
      if (result.ok) {
        writeCache(key, mode);
        return { mode, source: 'test', failures };
      }
      failures.push(...result.failures.map((f) => ({ ...f, mode })));
    }
    writeCache(key, 'integer');
    return { mode: 'integer', source: 'test', failures };
  } catch (error) {
    // Could not run the test (not cached: it may work next time).
    failures.push({ name: 'self-test', error: String(error?.message || error) });
    return { mode: 'integer', source: 'test-error', failures };
  }
}
