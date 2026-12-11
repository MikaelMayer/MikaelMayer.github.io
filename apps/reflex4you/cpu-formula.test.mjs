import test from 'node:test';
import assert from 'node:assert/strict';

import { parseFormulaInput } from './arithmetic-parser.mjs';
import { buildFormulaFunction, compileFormulaForCpu, translateFormulaGlslToJs } from './cpu-formula.mjs';
import { c_cos, c_div, c_exp, c_gamma, c_ln, c_mul, c_sin, c_sqrt, renderRows } from './cpu-complex.mjs';

const F1 = [0.3, 0.2];
const F2 = [-1.25, 0.5];
const D1 = [-0.5, 0.1];
const W0 = [0.1, -0.2];
const W1 = [1.5, 0.25];
const UNIFORMS = {
  fixed: [F1, F2],
  dynamic: [D1],
  // Slot 0 is W1, slot 1 is W0 (see parseFingerLabel in core-engine.mjs).
  w: [W1, W0],
  qA: [1, 0],
  qB: [0, 0],
  rA: [1, 0],
  rB: [0, 0],
};

const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const scale = (a, k) => [a[0] * k, a[1] * k];

function compile(source) {
  const parsed = parseFormulaInput(source);
  assert.ok(parsed.ok, `parse failed: ${parsed.message}`);
  const { source: js } = compileFormulaForCpu(parsed.value);
  return buildFormulaFunction(js, UNIFORMS);
}

function close(actual, expected, label) {
  const err = Math.hypot(actual[0] - expected[0], actual[1] - expected[1]);
  const size = Math.max(1, Math.hypot(expected[0], expected[1]));
  assert.ok(err <= 1e-12 * size, `${label}: got ${actual}, expected ${expected}`);
}

const POINTS = [
  [0.3, 0.7],
  [-1.2, 0.4],
  [2.5, -1.75],
  [-0.05, -2.2],
  [111.51986064000410, 1.8684574700000702],
];

const CASES = [
  ['z*z + 1', (z) => add(c_mul(z, z), [1, 0])],
  ['(z - W0)/(W1 - W0)', (z) => c_div(sub(z, W0), sub(W1, W0))],
  ['sin(z) / cos(z) + exp(z/3)', (z) => add(c_div(c_sin(z), c_cos(z)), c_exp(scale(z, 1 / 3)))],
  ['z^3 - F1*z + D1', (z) => add(sub(c_mul(c_mul(z, z), z), c_mul(F1, z)), D1)],
  ['z^-2', (z) => c_div([1, 0], c_mul(z, z))],
  ['ln(z) + sqrt(z)', (z) => add(c_ln(z), c_sqrt(z))],
  ['conj(z) + abs(z) + floor(z)', (z) => add(add([z[0], -z[1]], [Math.hypot(z[0], z[1]), 0]), [Math.floor(z[0]), Math.floor(z[1])])],
  ['if x < 0 then conj(z) else z*F2', (z) => (z[0] < 0 ? [z[0], -z[1]] : c_mul(z, F2))],
  ['if x > 0 && y > 0 then 1 else if x < 0 || y < -1 then 2 else 3', (z) =>
    z[0] > 0 && z[1] > 0 ? [1, 0] : z[0] < 0 || z[1] < -1 ? [2, 0] : [3, 0]],
  ['set c = abs(z) in c / (1 + c)', (z) => {
    const c = Math.hypot(z[0], z[1]);
    return [c / (1 + c), 0];
  }],
  ['let g = z^2 + 0.1 in g $ g $ z', (z) => {
    const g = (w) => add(c_mul(w, w), [0.1, 0]);
    return g(g(z));
  }],
  ['let fn = z^2 + 0.1 $$ 4 in fn', (z) => {
    let w = z;
    for (let i = 0; i < 4; i += 1) w = add(c_mul(w, w), [0.1, 0]);
    return w;
  }],
  ['let derivative(let f) = (f(z + 0.001) - f(z)) / 0.001 in derivative(sin)', (z) =>
    scale(sub(c_sin(add(z, [0.001, 0])), c_sin(z)), 1 / 0.001)],
  ['let fsum(k, acc, term) = acc + term in let fterm(k, acc, term) = term * z / (k + 1) in repeat 12 from 0, 1 by fsum, fterm', (z) => {
    let acc = [0, 0];
    let term = [1, 0];
    for (let k = 0; k < 12; k += 1) {
      [acc, term] = [add(acc, term), c_div(c_mul(term, z), [k + 1, 0])];
    }
    return acc;
  }],
  ['gamma(z + 2)', (z) => c_gamma(add(z, [2, 0]))],
  ['fact(z) + tan(z)', (z) => add(c_gamma(add(z, [1, 0])), c_div(c_sin(z), c_cos(z)))],
  ['arg(z) + arg(z, 1)', (z) => {
    const a = Math.atan2(z[1], z[0]);
    const wrap = (angle, center) => angle - center - 2 * Math.PI * Math.floor((angle - center + Math.PI) / (2 * Math.PI)) + center;
    return [a + wrap(a, 1), 0];
  }],
  ['asin(z/3) + acos(z/3) + atan(z/3)', (z) => {
    // asin + acos = pi/2; atan(w) = (i/2) (ln(1 - iw) - ln(1 + iw)).
    const w = scale(z, 1 / 3);
    const iw = [-w[1], w[0]];
    const at = c_mul([0, 0.5], sub(c_ln(sub([1, 0], iw)), c_ln(add([1, 0], iw))));
    return add([Math.PI / 2, 0], at);
  }],
  ['ifnan(1/(z - z), 7) + isnan(z)', () => [7, 0]],
  ['sum(z^k / (k + 1), k, 0, 5)', (z) => {
    let acc = [0, 0];
    let p = [1, 0];
    for (let k = 0; k <= 5; k += 1) {
      acc = add(acc, scale(p, 1 / (k + 1)));
      p = c_mul(p, z);
    }
    return acc;
  }],
  ['heav(x) + QA*z + RB', (z) => add([z[0] > 0 ? 1 : 0, 0], z)],
];

test('cpu formula translation matches hand-written references', () => {
  for (const [source, reference] of CASES) {
    const f = compile(source);
    for (const z of POINTS) {
      close(f(z), reference(z), `${source} at ${z}`);
    }
  }
});

test('cpu formula translation of the Collatz zoom formula runs and is deterministic', () => {
  const source = `#precision-mode
set t = if F2.x < 0 then 0 else if F2.x > 1 then 1 else F2.x in
set s = if F1.x < -2 then 0 else if F1.x > 2 then 1 else (F1.x + 2)/4 in
set zoom = 2*exp(-18.304482296426183*s) in
set c = (111.51986064000410 + 1.8684574700000702*i) + zoom*z in
let H(set w) =
  set cw = cos(pi*w) in
  w + 0.25 - (w/2 + 0.25)*cw + t*(0.5 - cw)*sin(pi*w)/pi
in
let esc(set w) = if abs(w) > 1000000 then 1 else if abs(w.y) > 12 then 1 else 0 in
let fcol(k, col, w) = if esc(w) > 0.5 then col else k in
let fw(k, col, w) = if esc(w) > 0.5 then w else H(w) in
repeat 100 from 0, c by fcol, fw`;
  const f = compile(source);
  const view = { xMin: -2, xMax: 2, yMin: -4, yMax: 4 };
  const a = renderRows(f, view, 16, 32, 0, 32);
  const b = renderRows(f, view, 16, 32, 0, 32);
  assert.equal(a.length, 16 * 32 * 4);
  assert.deepEqual(a, b);
});

test('cpu formula translation rejects unknown GLSL', () => {
  assert.throws(() => translateFormulaGlslToJs('vec2 f(vec2 z) {\n  vec3 q = vec3(1.0);\n  return z;\n}'));
  assert.throws(() => translateFormulaGlslToJs('vec2 f(vec2 z) {\n  vec2 a = mix(z, z, 0.5);\n  return a;\n}'));
});
