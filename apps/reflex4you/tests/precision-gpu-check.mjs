// GPU check for precision mode (`#precision-mode`), run inside a browser page.
//
// Each case compiles a formula twice (default float32 mode and precision mode),
// evaluates it on the GPU at one point, reads the raw floats back from a
// float render target, and compares both with JavaScript doubles. This catches
// shader compilers that "optimise away" the double-float error terms, which no
// Node test can detect. Used by tests/reflex4you.spec.js; it can also be run by
// hand from the devtools console of any page served with the app:
//   (await import('/tests/precision-gpu-check.mjs')).runPrecisionGpuCheck()

import { parseFormulaInput } from '../arithmetic-parser.mjs';
import { compileFormulaForGpu } from '../core-engine.mjs';
import { splitDouble } from '../precision-mode.mjs';

const C = (re, im = 0) => ({ re, im });
const add = (a, b) => C(a.re + b.re, a.im + b.im);
const sub = (a, b) => C(a.re - b.re, a.im - b.im);
const mul = (a, b) => C(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re);
const div = (a, b) => {
  const d = b.re * b.re + b.im * b.im;
  return C((a.re * b.re + a.im * b.im) / d, (a.im * b.re - a.re * b.im) / d);
};
const exp = (z) => C(Math.exp(z.re) * Math.cos(z.im), Math.exp(z.re) * Math.sin(z.im));
const sin = (z) => C(Math.sin(z.re) * Math.cosh(z.im), Math.cos(z.re) * Math.sinh(z.im));
const cos = (z) => C(Math.cos(z.re) * Math.cosh(z.im), -Math.sin(z.re) * Math.sinh(z.im));
const ln = (z) => C(Math.log(Math.hypot(z.re, z.im)), Math.atan2(z.im, z.re));
const sqrt = (z) => {
  const m = Math.hypot(z.re, z.im);
  const r = Math.sqrt((m + z.re) / 2);
  const i = Math.sqrt((m - z.re) / 2) * (z.im < 0 ? -1 : 1);
  return C(r, i);
};

const PI_TEXT = '3.14159265358979324';
const G_TEXT =
  `z + 0.25 - (z/2 + 0.25)*cos(${PI_TEXT}*z) + (0.5 - cos(${PI_TEXT}*z))*sin(${PI_TEXT}*z)/${PI_TEXT}`;
const G = (z) => {
  const pz = mul(C(Math.PI), z);
  const c = cos(pz);
  const s = sin(pz);
  const f = sub(add(z, C(0.25)), mul(add(div(z, C(2)), C(0.25)), c));
  return add(f, div(mul(sub(C(0.5), c), s), C(Math.PI)));
};

export const PRECISION_GPU_CASES = [
  { name: 'z*z', formula: 'z*z', ref: (z) => mul(z, z) },
  { name: 'z/(z+1)', formula: 'z/(z+1)', ref: (z) => div(z, add(z, C(1))) },
  {
    // Expect ~1e-7 even in precision mode: x near 111.5 is resolved to ~1e-13
    // (48 bits) and the 1e6 factor amplifies that. Float mode is off by ~270%.
    name: 'cancellation (x - 111.51986) * 1e6',
    formula: '(x - 111.51986) * 1000000',
    ref: (z) => C((z.re - 111.51986) * 1e6),
  },
  { name: 'exp(z/50)', formula: 'exp(z/50)', ref: (z) => exp(div(z, C(50))) },
  { name: 'sin(z)', formula: 'sin(z)', ref: sin },
  { name: 'cos(z)', formula: 'cos(z)', ref: cos },
  { name: 'ln(z)', formula: 'ln(z)', ref: ln },
  { name: 'sqrt(z)', formula: 'sqrt(z)', ref: sqrt },
  { name: 'Collatz G(z)', formula: G_TEXT, ref: G },
  {
    name: '(G(z + 1e-7) - G(z)) * 1e7',
    formula: `let g = ${G_TEXT} in (g(z + 0.0000001) - g(z)) * 10000000`,
    ref: (z) => mul(sub(G(add(z, C(1e-7))), G(z)), C(1e7)),
  },
];

const VERTEX = `#version 300 es
precision highp float;
const vec2 P[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
void main() { gl_Position = vec4(P[gl_VertexID], 0.0, 1.0); }`;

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

function evaluateOnGpu(gl, formula, precision, z) {
  const parsed = parseFormulaInput(precision ? `#precision-mode\n${formula}` : formula);
  if (!parsed.ok) {
    throw new Error(`parse failed: ${parsed.message}`);
  }
  let src = compileFormulaForGpu(parsed.value).fragmentSource;
  src = src.slice(0, src.indexOf('void main() {'));
  src += precision
    ? 'uniform vec4 u_testZ;\nvoid main() { outColor = f(u_testZ); }\n'
    : 'uniform vec2 u_testZ;\nvoid main() { outColor = vec4(f(u_testZ), 0.0, 0.0); }\n';
  const program = compileProgram(gl, src);
  gl.useProgram(program);
  const one = gl.getUniformLocation(program, 'u_one');
  if (one) gl.uniform1f(one, 1.0);
  const loc = gl.getUniformLocation(program, 'u_testZ');
  if (precision) {
    const [rh, rl] = splitDouble(z.re);
    const [ih, il] = splitDouble(z.im);
    gl.uniform4f(loc, rh, rl, ih, il);
  } else {
    gl.uniform2f(loc, z.re, z.im);
  }
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const out = new Float32Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, out);
  gl.deleteProgram(program);
  return precision ? C(out[0] + out[1], out[2] + out[3]) : C(out[0], out[1]);
}

export function runPrecisionGpuCheck({ z = C(111.51986064, 1.86845747) } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const gl = canvas.getContext('webgl2');
  if (!gl) {
    return { ok: false, error: 'WebGL2 unavailable' };
  }
  if (!gl.getExtension('EXT_color_buffer_float')) {
    return { ok: false, error: 'EXT_color_buffer_float unavailable' };
  }
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, null);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.viewport(0, 0, 1, 1);
  gl.bindVertexArray(gl.createVertexArray());

  const renderer = (() => {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  })();

  const results = PRECISION_GPU_CASES.map((testCase) => {
    const want = testCase.ref(z);
    const scale = Math.max(Math.hypot(want.re, want.im), 1);
    const errorOf = (got) => Math.hypot(got.re - want.re, got.im - want.im) / scale;
    try {
      const single = evaluateOnGpu(gl, testCase.formula, false, z);
      const precise = evaluateOnGpu(gl, testCase.formula, true, z);
      return {
        name: testCase.name,
        want,
        precise,
        singleError: errorOf(single),
        preciseError: errorOf(precise),
      };
    } catch (error) {
      return { name: testCase.name, error: String(error?.message || error) };
    }
  });
  return { ok: true, renderer, results };
}
