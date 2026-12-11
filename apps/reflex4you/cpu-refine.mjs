// CPU refinement of precision-mode images.
//
// The GPU stays in charge of everything interactive (dragging, animation).
// When a `#precision-mode` formula's view has been still for a moment, Web
// Workers recompute the image in JavaScript doubles (~1e-16 relative, beyond
// any GPU arithmetic and independent of driver compilers) and paint it, strip
// by strip, on a 2D canvas laid over the WebGL canvas. Any new frame (finger
// move, formula change, resize, animation) cancels the work and hides the
// overlay, so the live GPU image is shown again.

import { isPrecisionModeAst } from './core-engine.mjs';
import { compileFormulaForCpu } from './cpu-formula.mjs';

const DEFAULT_IDLE_MS = 400;
// Rows per strip are adapted so one strip takes about this long: small enough
// for cancellation to be prompt, large enough to keep message overhead low.
const STRIP_TARGET_MS = 60;
// A job that gets no strip back for this long has lost its workers (mobile
// browsers may freeze or kill workers while the page is in the background):
// the workers are replaced and the job restarted.
const STALL_MS = 4000;

export class CpuRefiner {
  constructor(core, { idleMs = DEFAULT_IDLE_MS, maxWorkers = null, onStatus = null } = {}) {
    this.core = core;
    this.idleMs = idleMs;
    this.onStatus = onStatus;
    this.enabled = typeof Worker === 'function' && typeof document !== 'undefined';
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
    this.workerCount = Math.max(1, Math.min(maxWorkers ?? 8, cores - 1));
    this.workers = [];
    this.timer = null;
    this.job = null;
    this.nextJobId = 1;
    this.compiled = { ast: null, result: null, error: null };
    this.overlay = null;
    // State key of the image on the overlay (finished or in progress).
    this.overlayKey = null;
    this.unsubscribe = core.addRenderListener(() => this.handleRender());
    this.watchdog = null;
    this.onVisibility = () => {
      if (document.visibilityState === 'visible' && this.job) {
        this.restartWithFreshWorkers('page visible again');
      }
    };
    document.addEventListener?.('visibilitychange', this.onVisibility);
  }

  restartWithFreshWorkers(reason) {
    console.warn(`[reflex4you] CPU refinement restarted (${reason})`);
    this.cancel();
    this.workers.forEach((worker) => worker.terminate());
    this.workers = [];
    this.start();
  }

  // Turns refinement on or off (e.g. off while recording an animation).
  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this.cancel();
      this.hideOverlay();
    }
  }

  dispose() {
    this.cancel();
    this.unsubscribe?.();
    document.removeEventListener?.('visibilitychange', this.onVisibility);
    this.workers.forEach((worker) => worker.terminate());
    this.workers = [];
    this.overlay?.remove();
    this.overlay = null;
  }

  // Everything the image depends on: formula, finger/rotation values, view,
  // canvas layout. A re-render with the same key (e.g. the GPU's precise
  // program becoming ready) keeps the CPU image.
  stateKey() {
    const core = this.core;
    const ast = core.getFormulaAST?.();
    const compiled = this.compile(ast);
    if (!compiled) return null;
    const snapshot = core.cpuRenderSnapshot(compiled.uniformCounts);
    const canvas = core.canvas;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1;
    // Only the uniforms the formula reads (rotation sensors change constantly).
    const { fixed, dynamic, w, ...rotations } = snapshot.uniforms;
    const used = (compiled.usedRotations || []).map((name) => rotations[name]);
    return JSON.stringify([this.compiled.id, fixed, dynamic, w, used, core.baseHalfSpan, canvas.clientWidth, canvas.clientHeight, dpr]);
  }

  handleRender() {
    const eligible = this.enabled && isPrecisionModeAst(this.core.getFormulaAST?.());
    const key = eligible ? this.stateKey() : null;
    if (key && key === this.overlayKey) {
      return;
    }
    // Same view as the one already waiting for the idle timer: keep counting.
    if (key && this.timer && key === this.armedKey) {
      return;
    }
    this.cancel();
    this.hideOverlay();
    this.onStatus?.({ state: 'cancelled' });
    this.overlayKey = null;
    if (key) {
      this.armedKey = key;
      this.armTimer();
    }
  }

  armTimer() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.start(), this.idleMs);
  }

  cancel() {
    this.overlayKey = null;
    clearTimeout(this.timer);
    this.timer = null;
    clearInterval(this.watchdog);
    this.watchdog = null;
    if (this.job) {
      this.job.cancelled = true;
      this.job = null;
      this.onStatus?.({ state: 'cancelled' });
    }
  }

  compile(ast) {
    if (this.compiled.ast !== ast) {
      this.compiled = { ast, result: null, error: null, id: (this.compiled.id || 0) + 1 };
      try {
        this.compiled.result = compileFormulaForCpu(ast);
      } catch (error) {
        this.compiled.error = error;
        console.info('[reflex4you] CPU refinement unavailable for this formula:', error?.message || error);
      }
    }
    return this.compiled.result;
  }

  start() {
    this.timer = null;
    const core = this.core;
    if (!this.enabled || core._contextLost) {
      return;
    }
    const ast = core.getFormulaAST?.();
    if (!isPrecisionModeAst(ast)) {
      return;
    }
    const compiled = this.compile(ast);
    if (!compiled) {
      return;
    }
    const snapshot = core.cpuRenderSnapshot(compiled.uniformCounts);
    if (!(snapshot.width > 0 && snapshot.height > 0)) {
      return;
    }
    this.ensureWorkers();
    const overlay = this.ensureOverlay(snapshot.width, snapshot.height);
    this.overlayKey = this.stateKey();
    const job = {
      id: this.nextJobId++,
      source: compiled.source,
      snapshot,
      context: overlay.getContext('2d'),
      nextRow: 0,
      rowsDone: 0,
      rowsPerStrip: 2,
      startedAt: performance.now(),
      lastProgressAt: performance.now(),
      cancelled: false,
      shown: false,
    };
    this.job = job;
    this.onStatus?.({ state: 'refining', progress: 0 });
    this.workers.forEach((worker) => this.dispatch(worker, job));
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (this.job !== job) {
        return;
      }
      if (document.visibilityState === 'hidden') {
        job.lastProgressAt = performance.now();
        return;
      }
      if (performance.now() - job.lastProgressAt > STALL_MS) {
        this.restartWithFreshWorkers('no progress');
      }
    }, 1000);
  }

  ensureWorkers() {
    while (this.workers.length < this.workerCount) {
      const worker = new Worker(new URL('./cpu-render-worker.mjs', import.meta.url), { type: 'module' });
      worker.onmessage = (event) => this.handleStrip(worker, event.data);
      worker.onerror = (event) => {
        const message = event?.message || String(event);
        console.warn('[reflex4you] CPU refinement worker error:', message);
        this.onStatus?.({ state: 'error', error: message });
      };
      this.workers.push(worker);
    }
  }

  dispatch(worker, job) {
    const { height, width } = job.snapshot;
    if (job.cancelled || job.nextRow >= height) {
      return;
    }
    const rowStart = job.nextRow;
    const rowEnd = Math.min(height, rowStart + job.rowsPerStrip);
    job.nextRow = rowEnd;
    worker.postMessage({
      jobId: job.id,
      source: job.source,
      uniforms: job.snapshot.uniforms,
      view: job.snapshot.view,
      width,
      height,
      rowStart,
      rowEnd,
    });
  }

  handleStrip(worker, message) {
    const job = this.job;
    if (!job || job.cancelled || message.jobId !== job.id) {
      // A strip of a cancelled job: give the worker the current job's next strip.
      if (job && !job.cancelled) {
        this.dispatch(worker, job);
      }
      return;
    }
    if (message.error) {
      console.warn('[reflex4you] CPU refinement failed:', message.error);
      this.cancel();
      this.onStatus?.({ state: 'error', error: message.error });
      this.hideOverlay();
      return;
    }
    const { width, height } = job.snapshot;
    const rows = message.rowEnd - message.rowStart;
    job.context.putImageData(new ImageData(message.pixels, width, rows), 0, message.rowStart);
    if (!job.shown) {
      job.shown = true;
      this.showOverlay();
    }
    job.rowsDone += rows;
    job.lastProgressAt = performance.now();
    this.onStatus?.({ state: 'refining', progress: job.rowsDone / height });
    // Adapt the strip height to the measured speed.
    const msPerRow = message.ms / Math.max(1, rows);
    job.rowsPerStrip = Math.max(1, Math.min(64, Math.round(STRIP_TARGET_MS / Math.max(0.05, msPerRow))));
    if (job.rowsDone >= height) {
      const ms = performance.now() - job.startedAt;
      this.job = null;
      clearInterval(this.watchdog);
      this.watchdog = null;
      this.onStatus?.({ state: 'done', ms });
      return;
    }
    this.dispatch(worker, job);
  }

  ensureOverlay(width, height) {
    const canvas = this.core.canvas;
    if (!this.overlay) {
      const overlay = document.createElement('canvas');
      overlay.className = 'cpu-refine-overlay';
      overlay.setAttribute('aria-hidden', 'true');
      Object.assign(overlay.style, {
        position: 'fixed',
        pointerEvents: 'none',
        display: 'none',
        zIndex: '0',
      });
      canvas.insertAdjacentElement('afterend', overlay);
      this.overlay = overlay;
    }
    const overlay = this.overlay;
    if (overlay.width !== width || overlay.height !== height) {
      overlay.width = width;
      overlay.height = height;
    } else {
      overlay.getContext('2d').clearRect(0, 0, width, height);
    }
    const rect = canvas.getBoundingClientRect();
    Object.assign(overlay.style, {
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    });
    return overlay;
  }

  showOverlay() {
    if (this.overlay) {
      this.overlay.style.display = 'block';
    }
  }

  hideOverlay() {
    if (this.overlay) {
      this.overlay.style.display = 'none';
    }
  }

  isRefining() {
    return Boolean(this.job);
  }
}
