const { test, expect } = require('@playwright/test');
const zlib = require('zlib');

function bufferToBase64Url(buffer) {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64UrlToBuffer(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padding = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padding);
  return Buffer.from(padded, 'base64');
}

function encodeFormulaToFormulab64(formula) {
  const compressed = zlib.gzipSync(Buffer.from(formula, 'utf8'));
  return bufferToBase64Url(compressed);
}

function decodeFormulab64(value) {
  const compressed = base64UrlToBuffer(value);
  return zlib.gunzipSync(compressed).toString('utf8');
}

async function waitForReflexReady(page) {
  await page.waitForFunction(() => typeof window.__reflexReady !== 'undefined');
  await page.evaluate(() => window.__reflexReady);
}

async function detectCompressionCapability(page) {
  await page.goto('/index.html');
  await waitForReflexReady(page);
  const enabled = await page.evaluate(() => Boolean(window.__reflexCompressionEnabled));
  await page.evaluate(() => localStorage.clear());
  return enabled;
}

async function expectNoRendererError(page) {
  const error = page.locator('#error');
  const severity = await error.getAttribute('data-error-severity');
  if (severity === 'fatal') {
    return;
  }
  await expect(error).toBeHidden();
}

const SIMPLE_FORMULA = '(z - 1) * (z + 1)';
const COMMENT_FORMULA = 'z # comment about z\n+ 1';
const SEEDED_FORMULA = 'z + 2';
const DYNAMIC_SET_FORMULA = 'set c = sin(z $ D1) in (1 - c + c * z) / (c + (1 - c) * z)';
const FIXED_SET_FORMULA = 'set c = sin(z + F1) in (z - c) * (z + c)';

test('formula page renders sqrt(...) as sqrt (not exp/ln desugaring)', async ({ page }) => {
  await page.goto(`/formula.html?formula=${encodeURIComponent('sqrt(z)')}`);
  const render = page.locator('#formula-render');
  await expect(render).toBeVisible();
  await expect.poll(async () => await render.getAttribute('data-latex')).toContain('\\sqrt');
  await expect.poll(async () => await render.getAttribute('data-latex')).not.toContain('\\exp');
  await expect.poll(async () => await render.getAttribute('data-latex')).not.toContain('\\ln');
});

test('formula page renders gamma(...) with Γ', async ({ page }) => {
  await page.goto(`/formula.html?formula=${encodeURIComponent('gamma(z)')}`);
  const render = page.locator('#formula-render');
  await expect(render).toBeVisible();
  await expect.poll(async () => await render.getAttribute('data-latex')).toContain('\\Gamma');
});

test('formula page renders fact(...) with postfix ! (no parens for atoms)', async ({ page }) => {
  await page.goto(`/formula.html?formula=${encodeURIComponent('fact(z)')}`);
  const render = page.locator('#formula-render');
  await expect(render).toBeVisible();
  await expect.poll(async () => await render.getAttribute('data-latex')).toBe('z!');

  await page.goto(`/formula.html?formula=${encodeURIComponent('fact(z+1)')}`);
  await expect(render).toBeVisible();
  await expect.poll(async () => await render.getAttribute('data-latex')).toContain('\\left(z + 1\\right)!');
});

test('formula page renders heav(...) as a function name', async ({ page }) => {
  await page.goto(`/formula.html?formula=${encodeURIComponent('heav(z)')}`);
  const render = page.locator('#formula-render');
  await expect(render).toBeVisible();
  await expect.poll(async () => await render.getAttribute('data-latex')).toContain('\\operatorname{heav}');
});

test('formula page does not double-parenthesize factors for multiplication', async ({ page }) => {
  await page.goto(`/formula.html?formula=${encodeURIComponent('(z-D1)*(z-D2)')}`);
  const render = page.locator('#formula-render');
  await expect(render).toBeVisible();
  await expect.poll(async () => await render.getAttribute('data-latex')).not.toBeNull();
  const latex = await render.getAttribute('data-latex');
  expect(latex).not.toContain('\\left(\\left(');
  expect(latex).not.toContain('\\right)\\right)');
  // Also ensure we aren't on an older cached renderer that still uses \cdot.
  expect(latex).not.toContain('\\cdot');
});

test('formula page renders D1.x.floor without composition glyphs or black rectangles', async ({ page }) => {
  await page.goto(`/formula.html?formula=${encodeURIComponent('D1.x.floor')}`);
  const render = page.locator('#formula-render');
  await expect(render).toBeVisible();
  await expect.poll(async () => await render.getAttribute('data-latex')).toContain('\\left\\lfloor');
  const latex = String(await render.getAttribute('data-latex') || '');
  expect(latex).toContain('\\mathrm{D}_{1}.x');
  expect(latex).not.toContain('\\circ');
});

test('formula page renders underscore-highlight metadata letters as Huge (LEON)', async ({ page }) => {
  const source = '_ln(_exp(_o(si_n, z*z)-3)-1)';
  await page.goto(`/formula.html?formula=${encodeURIComponent(source)}`);
  const render = page.locator('#formula-render');
  await expect(render).toBeVisible();
  await expect.poll(async () => await render.getAttribute('data-latex')).toContain('{\\Huge L}');
  const value = String(await render.getAttribute('data-latex') || '');
  expect(value).toContain('{\\Huge L}');
  expect(value).toContain('{\\Huge E}');
  expect(value).toContain('{\\Huge O}');
  expect(value).toContain('{\\Huge N}');
  // Ensure the letters appear in order within the rendered LaTeX.
  expect(value.indexOf('{\\Huge L}')).toBeLessThan(value.indexOf('{\\Huge E}'));
  expect(value.indexOf('{\\Huge E}')).toBeLessThan(value.indexOf('{\\Huge O}'));
  expect(value.indexOf('{\\Huge O}')).toBeLessThan(value.indexOf('{\\Huge N}'));
});

test('formula page renders sum(...) with fractional powers and $$ repeat composition', async ({ page }) => {
  const source = 'sum(-(-1)^n*(z-D2)^n/n, n, 1, (D1.x*10).floor,1) $$ 8';
  await page.goto(`/formula.html?formula=${encodeURIComponent(source)}`);
  const render = page.locator('#formula-render');
  await expect(render).toBeVisible();
  await expect.poll(async () => await render.getAttribute('data-latex')).toContain('\\sum');
  // Preserve power surface syntax for non-integer powers; in this formula, `^n` stays as a power
  // in display (not lowered to exp/ln).
  await expect.poll(async () => await render.getAttribute('data-latex')).not.toContain('\\exp');
  await expect.poll(async () => await render.getAttribute('data-latex')).not.toContain('\\ln');
  // $$ 8 renders as a repeat composition superscript.
  await expect.poll(async () => await render.getAttribute('data-latex')).toContain('\\circ 8');
});

test('formula page keeps _sum(...) as function call so highlighted letters can render', async ({ page }) => {
  const source = '_sum(z, n, 1, 2)';
  await page.goto(`/formula.html?formula=${encodeURIComponent(source)}`);
  const render = page.locator('#formula-render');
  await expect(render).toBeVisible();
  await expect.poll(async () => await render.getAttribute('data-latex')).not.toBeNull();
  const latex = String(await render.getAttribute('data-latex') || '');
  expect(latex).toContain('\\operatorname');
  expect(latex).toContain('{\\Huge');
  expect(latex).toContain('\\left(');
  expect(latex).not.toContain('\\sum_{');
});

test('reflex4you updates formula query param after successful apply', async ({ page }) => {
  await page.goto('/index.html');
  await waitForReflexReady(page);

  const textarea = page.locator('#formula');
  await expect(textarea).toBeVisible();

  await textarea.fill(SIMPLE_FORMULA);
  await expectNoRendererError(page);
  await expect.poll(async () => {
    const href = await page.evaluate(() => window.location.href);
    const url = new URL(href);
    return {
      base64: url.searchParams.get('formulab64'),
      legacy: url.searchParams.get('formula'),
    };
  }, { timeout: 15000 }).not.toEqual({ base64: null, legacy: null });

  const params = await page.evaluate(() => {
    const url = new URL(window.location.href);
    return {
      base64: url.searchParams.get('formulab64'),
      legacy: url.searchParams.get('formula'),
    };
  });

  if (params.base64) {
    expect(decodeFormulab64(params.base64)).toBe(SIMPLE_FORMULA);
  } else {
    expect(params.legacy).toBe(SIMPLE_FORMULA);
  }

  await expect(textarea).toHaveValue(SIMPLE_FORMULA);
});

test('reflex4you preserves # comments in share URLs (not kept in AST, but encoded)', async ({ page }) => {
  await page.goto('/index.html');
  await waitForReflexReady(page);

  const textarea = page.locator('#formula');
  await expect(textarea).toBeVisible();

  await textarea.fill(COMMENT_FORMULA);
  await expectNoRendererError(page);

  const params = await page.evaluate(() => {
    const url = new URL(window.location.href);
    return {
      base64: url.searchParams.get('formulab64'),
      legacy: url.searchParams.get('formula'),
    };
  });

  if (params.base64) {
    expect(decodeFormulab64(params.base64)).toBe(COMMENT_FORMULA);
  } else {
    expect(params.legacy).toBe(COMMENT_FORMULA);
  }
});

test('undo restores the previous formula after an edit', async ({ page }) => {
  await page.goto('/index.html');
  await waitForReflexReady(page);

  const textarea = page.locator('#formula');
  await expect(textarea).toBeVisible();

  const initialFormula = await textarea.inputValue();
  expect(initialFormula.length).toBeGreaterThan(0);

  const undoButton = page.locator('#undo-button');
  const redoButton = page.locator('#redo-button');

  // Initial state: nothing to undo/redo.
  await expect(undoButton).toBeDisabled();
  await expect(redoButton).toBeDisabled();

  await textarea.fill(SIMPLE_FORMULA);
  await expectNoRendererError(page);

  // Commit the edit into the undo history (change event fires on blur).
  await textarea.blur();

  await expect(undoButton).toBeEnabled();
  await expect(redoButton).toBeDisabled();

  await undoButton.click();

  await expect.poll(async () => await textarea.inputValue()).toBe(initialFormula);
  await expect(undoButton).toBeDisabled();
  await expect(redoButton).toBeEnabled();
});

test('reflex4you loads formulas from query string on startup', async ({ page }) => {
  const supportsCompression = await detectCompressionCapability(page);
  const targetUrl = supportsCompression
    ? `/index.html?formulab64=${encodeURIComponent(encodeFormulaToFormulab64(SEEDED_FORMULA))}`
    : `/index.html?formula=${encodeURIComponent(SEEDED_FORMULA)}`;
  await page.goto(targetUrl);
  await waitForReflexReady(page);

  const textarea = page.locator('#formula');
  await expect(textarea).toHaveValue(SEEDED_FORMULA);
  await expectNoRendererError(page);
});

test('formula page reports invalid formulab64 while loading default formula', async ({ page }) => {
  // "hello" as base64url decodes, but is not valid gzip payload for formulab64.
  await page.goto('/formula.html?formulab64=aGVsbG8');

  const textarea = page.locator('#formula-input');
  await expect(textarea).toHaveValue('z');

  const error = page.locator('#formula-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('formulab64');
  await expect(error).toContainText('default formula');
});

test('reflex4you upgrades legacy formula query param to formulab64', async ({ page }) => {
  const supportsCompression = await detectCompressionCapability(page);
  await page.goto(`/index.html?formula=${encodeURIComponent(SEEDED_FORMULA)}`);
  await waitForReflexReady(page);

  const textarea = page.locator('#formula');
  await expect(textarea).toHaveValue(SEEDED_FORMULA);

  if (supportsCompression) {
    await expect.poll(async () => {
      const href = await page.evaluate(() => window.location.href);
      const url = new URL(href);
      return url.searchParams.get('formulab64');
    }).not.toBeNull();

    const params = await page.evaluate(() => {
      const url = new URL(window.location.href);
      return {
        base64: url.searchParams.get('formulab64'),
        legacy: url.searchParams.get('formula'),
      };
    });

    expect(params.legacy).toBeNull();
    expect(decodeFormulab64(params.base64)).toBe(SEEDED_FORMULA);
  } else {
    const legacyParam = await page.evaluate(() => {
      const url = new URL(window.location.href);
      return url.searchParams.get('formula');
    });
    expect(legacyParam).toBe(SEEDED_FORMULA);
  }
});

test('shows D1 indicator when dynamic finger only appears inside set binding', async ({ page }) => {
  const supportsCompression = await detectCompressionCapability(page);
  const targetUrl = supportsCompression
    ? `/index.html?formulab64=${encodeURIComponent(encodeFormulaToFormulab64(DYNAMIC_SET_FORMULA))}&edit=true`
    : `/index.html?formula=${encodeURIComponent(DYNAMIC_SET_FORMULA)}&edit=true`;
  await page.goto(targetUrl);
  await waitForReflexReady(page);

  const soloButton = page.locator('#finger-solo-button');
  await expect(soloButton).toBeVisible();
  await expect(soloButton).toHaveText(/Parameters\.\.\./);

  await soloButton.click();
  const d1Row = page.locator('.finger-solo-row[data-finger="D1"]');
  await expect(d1Row).toBeVisible();

  const fRows = page.locator('.finger-solo-row[data-finger^="F"]');
  await expect(fRows).toHaveCount(0);
});

test('shows F1 indicator when fixed finger only appears inside set binding', async ({ page }) => {
  const supportsCompression = await detectCompressionCapability(page);
  const targetUrl = supportsCompression
    ? `/index.html?formulab64=${encodeURIComponent(encodeFormulaToFormulab64(FIXED_SET_FORMULA))}&edit=true`
    : `/index.html?formula=${encodeURIComponent(FIXED_SET_FORMULA)}&edit=true`;
  await page.goto(targetUrl);
  await waitForReflexReady(page);

  const soloButton = page.locator('#finger-solo-button');
  await expect(soloButton).toBeVisible();
  await expect(soloButton).toHaveText(/Parameters\.\.\./);

  await soloButton.click();
  const f1Row = page.locator('.finger-solo-row[data-finger="F1"]');
  await expect(f1Row).toBeVisible();

  const dRows = page.locator('.finger-solo-row[data-finger^="D"]');
  await expect(dRows).toHaveCount(0);
});

test('opens the burger menu dropdown when clicked', async ({ page }) => {
  await page.goto('/index.html');
  await waitForReflexReady(page);

  const dropdown = page.locator('#menu-dropdown');
  await expect(dropdown).not.toBeVisible();

  await page.click('#menu-button');

  await expect(dropdown).toBeVisible();
});

test('solo selection persists across reload without expanding', async ({ page }) => {
  const supportsCompression = await detectCompressionCapability(page);
  const source = 'z + D1 + W1 + W2';
  const targetUrl = supportsCompression
    ? `/index.html?formulab64=${encodeURIComponent(encodeFormulaToFormulab64(source))}&edit=true`
    : `/index.html?formula=${encodeURIComponent(source)}&edit=true`;

  await page.goto(targetUrl);
  await waitForReflexReady(page);

  const soloButton = page.locator('#finger-solo-button');
  await expect(soloButton).toBeVisible();
  await soloButton.click();

  const w1 = page.locator('.finger-solo-row[data-finger="W1"] input[type="checkbox"]');
  const w2 = page.locator('.finger-solo-row[data-finger="W2"] input[type="checkbox"]');
  const d1 = page.locator('.finger-solo-row[data-finger="D1"] input[type="checkbox"]');

  await expect(w1).toBeVisible();
  await expect(w2).toBeVisible();
  await expect(d1).toBeVisible();

  // Solo only W1/W2.
  await w1.check();
  await w2.check();
  await d1.uncheck();

  await expect.poll(async () => {
    const href = await page.evaluate(() => window.location.href);
    const url = new URL(href);
    return url.searchParams.get('solos');
  }).toBe('W1,W2');

  // Reload and ensure solos do not expand.
  const href = await page.evaluate(() => window.location.href);
  await page.goto(href);
  await waitForReflexReady(page);

  await page.locator('#finger-solo-button').click();
  await expect(w1).toBeChecked();
  await expect(w2).toBeChecked();
  await expect(d1).not.toBeChecked();
});

test('parameter value opens inline editor in dropdown', async ({ page }) => {
  const supportsCompression = await detectCompressionCapability(page);
  const source = 'z + D1 + W1 + W2';
  const targetUrl = supportsCompression
    ? `/index.html?formulab64=${encodeURIComponent(encodeFormulaToFormulab64(source))}&edit=true`
    : `/index.html?formula=${encodeURIComponent(source)}&edit=true`;

  await page.goto(targetUrl);
  await waitForReflexReady(page);

  await page.locator('#finger-solo-button').click();

  const valueChip = page.locator('.finger-solo-row[data-finger="D1"] .finger-solo-row__value');
  await expect(valueChip).toBeVisible();
  await valueChip.click();

  const input = page.locator('.finger-solo-row[data-finger="D1"] .finger-solo-row__value-input--current');
  await expect(input).toBeVisible();
});

test('pressing play immediately after opening an animated parameter starts playback (no extra click needed)', async ({ page }) => {
  const supportsCompression = await detectCompressionCapability(page);
  const source = 'z + D1';
  const interval = encodeURIComponent('0+0i..1+0i');
  const targetUrl = supportsCompression
    ? `/index.html?formulab64=${encodeURIComponent(encodeFormulaToFormulab64(source))}&edit=true&D1A=${interval}`
    : `/index.html?formula=${encodeURIComponent(source)}&edit=true&D1A=${interval}`;

  await page.goto(targetUrl);
  await waitForReflexReady(page);

  await page.locator('#finger-solo-button').click();

  const valueChip = page.locator('.finger-solo-row[data-finger="D1"] .finger-solo-row__value');
  await expect(valueChip).toBeVisible();
  await valueChip.click();

  const currentInput = page.locator('.finger-solo-row[data-finger="D1"] .finger-solo-row__value-input--current');
  const startInput = page.locator('.finger-solo-row[data-finger="D1"] .finger-solo-row__value-input--start');
  const endInput = page.locator('.finger-solo-row[data-finger="D1"] .finger-solo-row__value-input--end');
  await expect(currentInput).toBeVisible();
  await expect(startInput).toBeVisible();
  await expect(endInput).toBeVisible();

  const playBtn = page.locator('.finger-solo-row[data-finger="D1"] .finger-solo-row__anim-play');
  await expect(playBtn).toBeVisible();
  await playBtn.click();

  await expect.poll(async () => await playBtn.textContent()).toContain('⏸');
  // Ensure the inline editor didn't collapse while tapping play.
  await expect(startInput).toBeVisible();
  await expect(endInput).toBeVisible();
});

test('menu can copy a share link for the current reflex', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.__copiedText = String(text);
        },
      },
    });
  });

  await page.goto('/index.html');
  await waitForReflexReady(page);

  const textarea = page.locator('#formula');
  await expect(textarea).toBeVisible();
  await textarea.fill(SIMPLE_FORMULA);
  await expectNoRendererError(page);

  await page.click('#menu-button');
  await page.click('[data-menu-action="copy-share-link"]');

  await expect.poll(async () => {
    return await page.evaluate(() => window.__copiedText || null);
  }).not.toBeNull();

  const params = await page.evaluate(() => {
    const url = new URL(window.__copiedText);
    return {
      base64: url.searchParams.get('formulab64'),
      legacy: url.searchParams.get('formula'),
      edit: url.searchParams.get('edit'),
    };
  });

  expect(params.edit).toBeNull();
  if (params.base64) {
    expect(decodeFormulab64(params.base64)).toBe(SIMPLE_FORMULA);
  } else {
    expect(params.legacy).toBe(SIMPLE_FORMULA);
  }
});

test('pwa relaunch restores last reflex when opened without query string', async ({ page }) => {
  await page.goto('/index.html');
  await waitForReflexReady(page);

  const textarea = page.locator('#formula');
  await expect(textarea).toBeVisible();
  await textarea.fill(SIMPLE_FORMULA);
  await expectNoRendererError(page);

  // Simulate a PWA relaunch that goes to the bare start_url without query params.
  await page.goto('/index.html');
  await waitForReflexReady(page);
  await expect(page.locator('#formula')).toHaveValue(SIMPLE_FORMULA);
});

test('re-runs parse/desugar pipeline when D1 changes for $$ repeat counts', async ({ page }) => {
  await page.goto('/index.html');
  await waitForReflexReady(page);

  const hasRenderer = await page.evaluate(() => Boolean(window.__reflexCore));
  test.skip(!hasRenderer, 'Renderer unavailable (no WebGL2 in this browser environment)');

  const textarea = page.locator('#formula');
  await expect(textarea).toBeVisible();

  await textarea.fill('sin $$ D1.x.abs.floor');
  await expectNoRendererError(page);

  // Force D1.x to change the repeat count: floor(abs(x)) = 1 -> 2.
  await page.evaluate(() => window.__reflexCore.setFingerValue('D1', 1.2, 0));
  const shaderAtOne = await page.evaluate(() => window.__reflexCore.lastFragmentSource);
  expect(typeof shaderAtOne).toBe('string');

  await page.evaluate(() => window.__reflexCore.setFingerValue('D1', 2.2, 0));
  await expect.poll(async () => {
    return await page.evaluate(() => window.__reflexCore.lastFragmentSource);
  }).not.toBe(shaderAtOne);
});

test('dragging D1 stays continuous when formula uses $$', async ({ page }) => {
  await page.goto('/index.html');
  await waitForReflexReady(page);

  const hasRenderer = await page.evaluate(() => Boolean(window.__reflexCore));
  test.skip(!hasRenderer, 'Renderer unavailable (no WebGL2 in this browser environment)');

  const textarea = page.locator('#formula');
  await expect(textarea).toBeVisible();
  await textarea.fill('sin $$ D1.x.abs.floor');
  await expectNoRendererError(page);
  // `fill()` focuses the textarea, which expands the overlay and can cover the
  // canvas. Blur it so pointer events reach the canvas (mirrors normal usage).
  await textarea.blur();

  const canvas = page.locator('#glcanvas');
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();

  const cx = box.x + box.width / 2;
  // Aim away from the bottom formula overlay.
  const cy = box.y + box.height * 0.25;

  const readD1 = async () =>
    await page.evaluate(() => window.__reflexCore.getFingerValue('D1'));

  const start = await readD1();

  // Hold mouse down and move twice. If pointer capture is released mid-drag,
  // only the first move updates D1 and the second move has no effect.
  await page.mouse.move(cx, cy);
  await page.mouse.down();

  await page.mouse.move(cx + 20, cy);
  await expect.poll(readD1).not.toEqual(start);

  const afterFirst = await readD1();
  await page.mouse.move(cx + 60, cy);
  await expect.poll(readD1).not.toEqual(afterFirst);

  await page.mouse.up();
});

test('let-bindings do not break $$ repeat composition in the compiled shader', async ({ page }) => {
  await page.goto('/index.html');
  await waitForReflexReady(page);

  const hasRenderer = await page.evaluate(() => Boolean(window.__reflexCore));
  test.skip(!hasRenderer, 'Renderer unavailable (no WebGL2 in this browser environment)');

  const textarea = page.locator('#formula');
  await expect(textarea).toBeVisible();

  const formulas = [
    'z^2 - D1 $$ 8',
    'let g = z^2 - D1 in\n g $$ 8',
    'let g = z in\n (z^2 - D1 $$ 8)',
  ];

  const countComposeReturns = (shader) => {
    const matches = String(shader || '').match(/return\\s+node\\d+\\(node\\d+\\(z\\)\\);/g);
    return matches ? matches.length : 0;
  };

  for (const src of formulas) {
    await textarea.fill(src);
    await expectNoRendererError(page);
    await expect.poll(async () => {
      const shader = await page.evaluate(() => window.__reflexCore.lastFragmentSource);
      return countComposeReturns(shader);
    }).toBe(7);
  }
});

test('precision mode: shows a preview, then swaps in the double-float shader', async ({ page }) => {
  const formula = '#precision-mode\nlet step(k, s) = s*s/4 + z in\nrepeat 20 from 0 by step';
  await page.goto(`/index.html?formulab64=${encodeFormulaToFormulab64(formula)}`);
  await waitForReflexReady(page);
  const hasRenderer = await page.evaluate(() => Boolean(window.__reflexCore));
  test.skip(!hasRenderer, 'Renderer unavailable (no WebGL2 in this browser environment)');

  await expect
    .poll(() => page.evaluate(() => {
      const core = window.__reflexCore;
      return !core.isProgramCompilePending() && core.programPrecisionMode && !core.isPrecisionRenderPending();
    }), { timeout: 120000 })
    .toBe(true);
  const shader = await page.evaluate(() => window.__reflexCore.lastFragmentSource);
  expect(shader).toContain('vec4 f(vec4 z)');
  expect(shader).toContain('for (int _loop');
  await expectNoRendererError(page);
});

test('precision mode keeps the low-order bits on the GPU', async ({ page }) => {
  await page.goto('/index.html');
  await waitForReflexReady(page);
  const hasRenderer = await page.evaluate(() => Boolean(window.__reflexCore));
  test.skip(!hasRenderer, 'Renderer unavailable (no WebGL2 in this browser environment)');

  const report = await page.evaluate(async () => {
    const { runPrecisionGpuCheck } = await import('/tests/precision-gpu-check.mjs');
    return runPrecisionGpuCheck();
  });
  test.skip(!report.results, `GPU check unavailable: ${report.error}`);
  const byName = Object.fromEntries(report.results.map((r) => [r.name, r]));
  for (const r of report.results) {
    expect(r.error, r.name).toBeUndefined();
  }
  // Float32 cannot resolve this at all; double-float must.
  expect(byName['(G(z + 1e-7) - G(z)) * 1e7'].singleError).toBeGreaterThan(0.1);
  expect(byName['(G(z + 1e-7) - G(z)) * 1e7'].preciseError).toBeLessThan(1e-4);
  for (const name of ['z*z', 'z/(z+1)', 'exp(z/50)', 'ln(z)', 'sqrt(z)']) {
    expect(byName[name].preciseError, `${name} on ${report.renderer}`).toBeLessThan(1e-13);
  }
  for (const name of ['sin(z)', 'cos(z)']) {
    expect(byName[name].preciseError, `${name} on ${report.renderer}`).toBeLessThan(1e-12);
  }
  expect(byName['Collatz G(z)'].preciseError).toBeLessThan(1e-10);
});

test('pi is a built-in constant that set can override', async ({ page }) => {
  await page.goto('/index.html');
  await waitForReflexReady(page);
  const hasRenderer = await page.evaluate(() => Boolean(window.__reflexCore));
  test.skip(!hasRenderer, 'Renderer unavailable (no WebGL2 in this browser environment)');
  const textarea = page.locator('#formula');
  await textarea.fill('sin(pi*z)');
  await expectNoRendererError(page);
  await expect.poll(() => page.evaluate(() => window.__reflexCore.lastFragmentSource)).toContain('3.14159265');
  await textarea.fill('set pi = 3 in pi*z');
  await expectNoRendererError(page);
});
