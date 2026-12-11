// CPU renderer, formula side: translates the GLSL that core-engine generates
// for a formula (normal precision: vec2 values, c_* library calls) into
// JavaScript running in double precision.
//
// The generated GLSL is a small, regular subset (one operation per line:
// declarations, if/else, counted for loops, calls). The translation is line
// based and strict: any line it does not recognise throws, and the caller
// keeps the GPU image for that formula.
//
// The JavaScript is scalar: a complex variable X becomes two numbers X$r and
// X$i, additions, multiplications and divisions are inlined, and functions
// (library s_* and the formula's own) return complex results through the
// shared scratch array T. Nothing is allocated per operation.

import { compileFormulaGlslFunctionsForCpu } from './core-engine.mjs';
import { CPU_SCALAR_LIBRARY } from './cpu-complex.mjs';

const TYPES = '(?:vec2|float|bool|int)';
const PROTOTYPE = /^vec2 \w+\(.*\);$/;
const FUNCTION_HEADER = /^vec2 (\w+)\((.*)\) \{$/;
const DECLARATION = new RegExp(`^(${TYPES}) (\\w+) = (.*);$`);
const DECLARATION_NO_VALUE = /^vec2 (\w+);$/;
const ASSIGNMENT = /^(\w+) = (.*);$/;
const IF_OPEN = /^if \((.*)\) \{$/;
const FOR_OPEN = /^for \(int (\w+) = 0; (\w+) < (\w+); (\w+)\+\+\) \{$/;
const RETURN = /^return (\w+);$/;
const IDENT = /^\w+$/;

const LIBRARY_FUNCTIONS = new Set(
  Object.keys(CPU_SCALAR_LIBRARY)
    .filter((name) => name.startsWith('s_'))
    .map((name) => `c_${name.slice(2)}`),
);

function fail(what, text) {
  throw new Error(`cpu-formula: unsupported ${what}: ${text}`);
}

// Splits "a, f(b, c), d" at top-level commas.
function splitArgs(text) {
  const args = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (ch === ',' && depth === 0) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = text.slice(start).trim();
  if (last) args.push(last);
  return args;
}

// A call `name(args)` spanning the whole expression, or null.
function wholeCall(expr) {
  const m = /^(\w+)\((.*)\)$/.exec(expr);
  if (!m) return null;
  // Make sure the outer parentheses match each other.
  let depth = 0;
  for (let i = m[1].length; i < expr.length; i += 1) {
    if (expr[i] === '(') depth += 1;
    else if (expr[i] === ')') {
      depth -= 1;
      if (depth === 0 && i !== expr.length - 1) return null;
    }
  }
  return { name: m[1], args: splitArgs(m[2]) };
}

function translateFunctionBody(lines) {
  const out = [];
  let vec2Names = new Set();

  // Scalar (float/bool/int) expression.
  const scalar = (expr) => {
    let out = expr
      .replace(/\blength\((\w+)\)/g, (_, v) => `Math.sqrt(${v}$r * ${v}$r + ${v}$i * ${v}$i)`)
      .replace(/\bdot\((\w+), (\w+)\)/g, (_, a, b) => `(${a}$r * ${b}$r + ${a}$i * ${b}$i)`)
      .replace(/\bc_is_error\((\w+)\)/g, (_, v) => `s_is_error(${v}$r, ${v}$i)`)
      .replace(/\bint\(/g, 'Math.trunc(')
      .replace(/\bfloat\(/g, '(')
      .replace(/\b(\w+)\.x\b/g, '$1$r')
      .replace(/\b(\w+)\.y\b/g, '$1$i');
    if (/\b(vec\d|mat\d|texture|mix|clamp|step|smoothstep|c_\w+)\b/.test(out)) {
      fail('expression', expr);
    }
    // A complex variable may only appear through its parts.
    for (const name of out.match(/[A-Za-z_$][\w$]*/g) || []) {
      if (vec2Names.has(name)) fail('complex value in a real expression', expr);
    }
    return out;
  };

  const complexArg = (arg) => {
    if (IDENT.test(arg) && vec2Names.has(arg)) return `${arg}$r, ${arg}$i`;
    return scalar(arg);
  };

  // Statement(s) setting complex `t` (declared with `let` when decl) to expr.
  const complex = (t, expr, decl) => {
    const set = (re, im) => (decl ? `let ${t}$r = ${re}, ${t}$i = ${im};` : `${t}$r = ${re}; ${t}$i = ${im};`);
    if (IDENT.test(expr) && vec2Names.has(expr)) {
      return set(`${expr}$r`, `${expr}$i`);
    }
    let m;
    if ((m = /^(u_\w+)(\[\d+\])?$/.exec(expr))) {
      const base = `${m[1]}${m[2] || ''}`;
      return set(`${base}[0]`, `${base}[1]`);
    }
    if ((m = /^(\w+) ([+-]) (\w+)$/.exec(expr)) && vec2Names.has(m[1]) && vec2Names.has(m[3])) {
      const [, a, op, b] = m;
      return set(`${a}$r ${op} ${b}$r`, `${a}$i ${op} ${b}$i`);
    }
    const call = wholeCall(expr);
    if (!call) fail('complex expression', expr);
    const { name, args } = call;
    if (name === 'vec2') {
      if (args.length !== 2) fail('vec2 constructor', expr);
      return set(scalar(args[0]), scalar(args[1]));
    }
    if (name === 'floor' && args.length === 1 && vec2Names.has(args[0])) {
      return set(`Math.floor(${args[0]}$r)`, `Math.floor(${args[0]}$i)`);
    }
    const allComplex = args.every((a) => IDENT.test(a) && vec2Names.has(a));
    if (name === 'c_mul' && args.length === 2 && allComplex) {
      const [a, b] = args;
      return set(`${a}$r * ${b}$r - ${a}$i * ${b}$i`, `${a}$r * ${b}$i + ${a}$i * ${b}$r`);
    }
    let callee;
    if (LIBRARY_FUNCTIONS.has(name)) callee = `s_${name.slice(2)}`;
    else if (/^let_fn_\d+$/.test(name) || name === 'f') callee = name;
    else fail('function', name);
    return `${callee}(${args.map(complexArg).join(', ')}); ${set('T[0]', 'T[1]')}`;
  };

  for (const raw of lines) {
    const indent = raw.match(/^\s*/)[0];
    const line = raw.trim();
    if (!line || line.startsWith('//') || PROTOTYPE.test(line)) {
      continue;
    }
    let m;
    if ((m = FUNCTION_HEADER.exec(line))) {
      vec2Names = new Set();
      const params = m[2]
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => {
          const pm = /^vec2 (\w+)$/.exec(p);
          if (!pm) fail('parameter', p);
          vec2Names.add(pm[1]);
          return `${pm[1]}$r, ${pm[1]}$i`;
        });
      out.push(`${indent}function ${m[1]}(${params.join(', ')}) {`);
    } else if ((m = DECLARATION.exec(line))) {
      if (m[1] === 'vec2') {
        // Translate before registering the name (the expression cannot use it).
        const stmt = complex(m[2], m[3], true);
        vec2Names.add(m[2]);
        out.push(`${indent}${stmt}`);
      } else {
        out.push(`${indent}let ${m[2]} = ${scalar(m[3])};`);
      }
    } else if ((m = DECLARATION_NO_VALUE.exec(line))) {
      vec2Names.add(m[1]);
      out.push(`${indent}let ${m[1]}$r, ${m[1]}$i;`);
    } else if ((m = FOR_OPEN.exec(line))) {
      if (m[1] !== m[2] || m[1] !== m[4]) fail('loop', line);
      out.push(`${indent}for (let ${m[1]} = 0; ${m[1]} < ${m[3]}; ${m[1]}++) {`);
    } else if ((m = IF_OPEN.exec(line))) {
      out.push(`${indent}if (${scalar(m[1])}) {`);
    } else if ((m = RETURN.exec(line))) {
      if (!vec2Names.has(m[1])) fail('return', line);
      out.push(`${indent}T[0] = ${m[1]}$r; T[1] = ${m[1]}$i; return;`);
    } else if (line === '}' || line === '} else {') {
      out.push(`${indent}${line}`);
    } else if ((m = ASSIGNMENT.exec(line))) {
      if (!vec2Names.has(m[1])) fail('assignment', line);
      // Compute into temporaries first: the right side may read the target.
      out.push(`${indent}{ ${complex('$t', m[2], true)} ${m[1]}$r = $t$r; ${m[1]}$i = $t$i; }`);
    } else {
      fail('line', line);
    }
  }
  return out.join('\n');
}

export function translateFormulaGlslToJs(glsl) {
  return translateFunctionBody(String(glsl).split('\n'));
}

const LIBRARY_NAMES = Object.keys(CPU_SCALAR_LIBRARY);

// Compiles a parsed formula for the CPU. Returns { source, uniformCounts }:
// `source` is the body of a function (lib, U) -> f, where lib is
// CPU_SCALAR_LIBRARY (or CPU_LIBRARY), U the uniform values, and f(z) maps
// [re, im] to [re, im] (see buildFormulaFunction).
export function compileFormulaForCpu(ast) {
  const { funcs, uniformCounts } = compileFormulaGlslFunctionsForCpu(ast);
  const js = translateFormulaGlslToJs(funcs);
  const source = [
    `const { ${LIBRARY_NAMES.join(', ')} } = lib;`,
    'const u_fixedOffsets = U.fixed;',
    'const u_dynamicOffsets = U.dynamic;',
    'const u_wOffsets = U.w;',
    'const u_qA = U.qA, u_qB = U.qB, u_rA = U.rA, u_rB = U.rB;',
    'const u_loopOne = 1;',
    js,
    'return (z) => { f(z[0], z[1]); return [T[0], T[1]]; };',
  ].join('\n');
  // Rotation uniforms the formula reads (others need not trigger a refresh).
  const usedRotations = ['qA', 'qB', 'rA', 'rB'].filter((name) => new RegExp(`\\bu_${name}\\b`).test(js));
  return { source, uniformCounts, usedRotations };
}

// Instantiates a compiled formula. `uniforms`: { fixed, dynamic, w: arrays of
// [x, y]; qA, qB, rA, rB: [x, y] }.
export function buildFormulaFunction(source, uniforms, lib = CPU_SCALAR_LIBRARY) {
  // eslint-disable-next-line no-new-func
  return new Function('lib', 'U', source)(lib, uniforms);
}
