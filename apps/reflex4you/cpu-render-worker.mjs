// Web Worker of the CPU renderer (see cpu-refine.mjs). Receives one strip of
// rows at a time and answers with its RGBA pixels.
//
// Message in:  { jobId, source, uniforms, view, width, height, rowStart, rowEnd }
// Message out: { jobId, rowStart, rowEnd, pixels (Uint8ClampedArray), ms }
//          or  { jobId, error }

import { CPU_LIBRARY, renderRows } from './cpu-complex.mjs';

let cachedJobId = null;
let cachedFormula = null;

self.onmessage = (event) => {
  const { jobId, source, uniforms, view, width, height, rowStart, rowEnd } = event.data || {};
  try {
    if (cachedJobId !== jobId) {
      // eslint-disable-next-line no-new-func
      cachedFormula = new Function('lib', 'U', source)(CPU_LIBRARY, uniforms);
      cachedJobId = jobId;
    }
    const started = performance.now();
    const pixels = renderRows(cachedFormula, view, width, height, rowStart, rowEnd);
    const ms = performance.now() - started;
    self.postMessage({ jobId, rowStart, rowEnd, pixels, ms }, [pixels.buffer]);
  } catch (error) {
    self.postMessage({ jobId, error: String(error?.message || error) });
  }
};
