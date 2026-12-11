/* Air Text pose estimator (v2, 3D).
 * Input per sensor event: raw accelerometer incl. gravity (device frame, m/s^2) and raw rotationRate
 * [alpha, beta, gamma] (deg/s), ~60 Hz.
 * Output: where the phone's screen is in the plane of the movement, so that a big text can be drawn
 * fixed in space: centre position (m, relative to the centre of the movement) and the 2x2 map from
 * screen coordinates (m) to plane coordinates (handles tilt, swing and twist).
 *
 * Method
 *  - Orientation: gyroscope integrated as a quaternion; tilt drift corrected slowly, because over a few
 *    shakes the average acceleration is just gravity. Browsers disagree on gyro axis order (Chrome on
 *    Android: alpha=x, beta=y, gamma=z; the standard: alpha=z): 4 candidate filters run in parallel and
 *    the one most consistent with gravity is used.
 *  - Gravity removed in the world frame (Chrome's own "acceleration" arrives one sample late).
 *  - Plane of the movement = average plane of the screen; "up" = vertical projected on it.
 *  - Drift: the same movement is repeated, so over exactly one period (found by autocorrelation) the mean
 *    acceleration and the mean velocity are zero. That fixes bias and initial velocity at every sample,
 *    with no lag; the mean position over the period is the centre of the text.
 *  - Latency: the movement repeats, so the pose h seconds ahead = now + the change seen one period ago.
 */
(function (root) {
  'use strict';
  const D2R = Math.PI / 180, G = 9.81;

  // ---------- small vector / quaternion helpers ----------
  const qmul = (a, b) => [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0]];
  const qnorm = q => { const n = Math.hypot(q[0], q[1], q[2], q[3]); return [q[0] / n, q[1] / n, q[2] / n, q[3] / n]; };
  const qexp = (w, dt) => { // rotation by angular velocity w (rad/s) during dt
    const n = Math.hypot(w[0], w[1], w[2]), a = n * dt * 0.5;
    if (n < 1e-9) return [1, 0, 0, 0];
    const s = Math.sin(a) / n; return [Math.cos(a), w[0] * s, w[1] * s, w[2] * s];
  };
  const rot = (q, v) => { // world = R(q) v
    const [w, x, y, z] = q;
    return [
      (1 - 2 * (y * y + z * z)) * v[0] + 2 * (x * y - w * z) * v[1] + 2 * (x * z + w * y) * v[2],
      2 * (x * y + w * z) * v[0] + (1 - 2 * (x * x + z * z)) * v[1] + 2 * (y * z - w * x) * v[2],
      2 * (x * z - w * y) * v[0] + 2 * (y * z + w * x) * v[1] + (1 - 2 * (x * x + y * y)) * v[2]];
  };
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const nrm = v => { const n = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / n, v[1] / n, v[2] / n]; };
  const qFromTo = (u, v) => { // rotation taking unit u to unit v
    const c = dot(u, v), ax = cross(u, v);
    if (c < -0.9999) return [0, 1, 0, 0];
    return qnorm([1 + c, ax[0], ax[1], ax[2]]);
  };

  const MAPS = [
    { name: 'chrome', f: r => [r[0], r[1], r[2]] },   // alpha=x, beta=y, gamma=z (Chrome/Android)
    { name: 'spec', f: r => [r[1], r[2], r[0]] },     // alpha=z, beta=x, gamma=y (W3C)
  ];

  class Orientation {
    constructor(map, accSign) { this.map = map; this.s = accSign; this.q = null; this.m = [0, 0, G]; this.err = 0; this.w = [0, 0, 0]; }
    init(acc) { const a = [acc[0] * this.s, acc[1] * this.s, acc[2] * this.s]; this.q = qFromTo(nrm(a), [0, 0, 1]); this.m = [0, 0, G]; }
    step(acc, rr, dt, kc) {
      const a = [acc[0] * this.s, acc[1] * this.s, acc[2] * this.s];
      if (!this.q) this.init(acc);
      const w = this.map.f(rr).map(x => x * D2R); this.w = w;
      this.q = qnorm(qmul(this.q, qexp(w, dt)));
      const aw = rot(this.q, a);
      const f = 1 - Math.exp(-dt / 1.2);                      // ~2-3 shakes
      for (let i = 0; i < 3; i++) this.m[i] += f * (aw[i] - this.m[i]);
      const mn = nrm(this.m), e = cross(mn, [0, 0, 1]);       // tilt error (world frame)
      const en = Math.hypot(e[0], e[1], e[2]);
      this.err += (1 - Math.exp(-dt / 3)) * (en - this.err);
      if (kc > 0) { // rotate the estimate slightly towards the average gravity
        const k = Math.min(1, kc * dt);
        this.q = qnorm(qmul([1, e[0] * k * 0.5, e[1] * k * 0.5, e[2] * k * 0.5], this.q));
      }
      return aw;
    }
  }

  class AirEstimator {
    constructor(opts) {
      this.o = Object.assign({
        planeTau: 1.5,          // s, averaging of the screen plane
        tiltGain: 0.6,          // 1/s, slow gravity correction of the orientation
        minPeriod: 0.2, maxPeriod: 1.4,
        minCorr: 0.45,          // autocorrelation needed to call it "shaking"
        periods: 1,             // reconstruction window, in periods
        match: false,           // position: predict from the best-matching moment (rotation always does)
        map: 'auto',            // gyro axis order: 'auto' | 'chrome' | 'spec'
        mirror: false,
      }, opts || {});
      this.reset();
    }

    reset() {
      this.n = 0; this.tReg = 0; this.tLast = 0; this.dtNom = 1 / 60; this.lastRaw = null;
      const maps = this.o.map === 'auto' ? MAPS : MAPS.filter(m => m.name === this.o.map);
      this.cands = maps.map(m => new Orientation(m, 1));
      this.ori = this.cands[0];
      this.nrm = null; this.e1 = [1, 0, 0]; this.e2 = [0, 0, 1];
      this.buf = [];             // {t, a:[x,y], m:[4]}
      this.T = 0; this.corr = 0; this.lastCorrN = -99;
      this.rec = null;           // periodic reconstruction of the last period
      this.shaking = false;
      this.stat = { map: '', still: true, period: 0, corr: 0, amp: 0 };
    }

    /* t, dtNom in seconds; acc = accelerationIncludingGravity [x,y,z] (m/s²); rr = rotationRate [alpha,beta,gamma] (deg/s) */
    push(t, dtNom, acc, rr) {
      const o = this.o;
      const raw = acc.concat(rr);                       // Chrome sometimes repeats a reading: skip it
      if (this.lastRaw && raw.every((x, i) => x === this.lastRaw[i])) return false;
      this.lastRaw = raw;
      if (dtNom > 0.002 && dtNom < 0.1) this.dtNom = dtNom;
      let dt;
      if (this.n === 0) { this.tReg = t; dt = this.dtNom; }
      else {
        const k = Math.max(1, Math.round((t - this.tLast) / this.dtNom));
        dt = Math.min(k, 6) * this.dtNom;
        this.tReg += dt; this.tReg += 0.08 * (t - this.tReg);   // regular clock, slewed to real time
      }
      this.tLast = t; this.n++;
      const tr = this.tReg;

      // ---- orientation (candidates for the gyro axis order) ----
      const amag = Math.hypot(acc[0], acc[1], acc[2]);
      const quiet = Math.abs(amag - G) < 0.6 && Math.hypot(rr[0], rr[1], rr[2]) < 15;
      let best = this.ori, aw = null;
      for (const c of this.cands) {
        const w = c.step(acc, rr, dt, quiet ? 3 : o.tiltGain);
        if (c === this.ori) aw = w;
        if (c.err < best.err * 0.6 && this.n > 60) best = c;
      }
      if (best !== this.ori) { this.ori = best; aw = rot(best.q, acc); this.buf = []; this.rec = null; }
      this.stat.map = this.ori.map.name; this.stat.still = quiet;
      const q = this.ori.q;
      aw = [aw[0], aw[1], aw[2] - G];

      // ---- plane of the movement: average screen plane, "up" = vertical projected on it ----
      const zd = rot(q, [0, 0, 1]);
      if (!this.nrm) this.nrm = zd.slice();
      const fp = 1 - Math.exp(-dt / o.planeTau);
      for (let i = 0; i < 3; i++) this.nrm[i] += fp * (zd[i] - this.nrm[i]);
      const n = nrm(this.nrm);
      let up = [-n[2] * n[0], -n[2] * n[1], 1 - n[2] * n[2]];
      if (Math.hypot(up[0], up[1], up[2]) < 0.15) { const d = dot(this.e2, n); up = [this.e2[0] - d * n[0], this.e2[1] - d * n[1], this.e2[2] - d * n[2]]; }
      this.e2 = nrm(up); this.e1 = cross(this.e2, n);
      if (o.mirror) this.e1 = [-this.e1[0], -this.e1[1], -this.e1[2]];

      const a2 = [dot(aw, this.e1), dot(aw, this.e2)];
      const X = rot(q, [1, 0, 0]), Y = rot(q, [0, 1, 0]);
      const m = [dot(this.e1, X), dot(this.e1, Y), dot(this.e2, X), dot(this.e2, Y)];
      this.buf.push({ t: tr, a: a2, m });
      while (this.buf.length && tr - this.buf[0].t > 3 * o.maxPeriod) this.buf.shift();

      // ---- period of the movement (autocorrelation), every 6 samples ----
      if (this.n - this.lastCorrN >= 6) { this.lastCorrN = this.n; this._period(); }
      this.shaking = this.T > 0 && this.corr > o.minCorr && !quiet;
      if (this.shaking) this._reconstruct(); else this.rec = null;
      return true;
    }

    _period() {
      const o = this.o, b = this.buf, N = b.length, dt = this.dtNom;
      const W = Math.min(N, Math.round(2.2 / dt));
      const lo = Math.max(2, Math.floor(o.minPeriod / dt)), hi = Math.min(Math.floor(o.maxPeriod / dt), W - 10);
      if (hi <= lo) { this.corr = 0; return; }
      const s = N - W; let mx = 0, my = 0;
      for (let i = s; i < N; i++) { mx += b[i].a[0]; my += b[i].a[1]; }
      mx /= W; my /= W;
      const cs = [];
      let bestK = -1, bestC = -1;
      for (let k = lo; k <= hi; k++) {
        let num = 0, d1 = 0, d2 = 0;
        for (let i = s + k; i < N; i++) {
          const ax = b[i].a[0] - mx, ay = b[i].a[1] - my, bx = b[i - k].a[0] - mx, by = b[i - k].a[1] - my;
          num += ax * bx + ay * by; d1 += ax * ax + ay * ay; d2 += bx * bx + by * by;
        }
        cs[k] = num / Math.sqrt(d1 * d2 + 1e-9);
      }
      // first local maximum above threshold (the fundamental, not a multiple)
      for (let k = lo + 1; k < hi; k++) {
        if (cs[k] > o.minCorr && cs[k] >= cs[k - 1] && cs[k] >= cs[k + 1]) { bestK = k; bestC = cs[k]; break; }
      }
      if (bestK < 0) { this.corr = 0; return; }
      const y0 = cs[bestK - 1], y1 = cs[bestK], y2 = cs[bestK + 1], den = y0 - 2 * y1 + y2;
      const d = den !== 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / den)) : 0;
      const T = (bestK + d) * dt;
      this.T = this.T > 0 && Math.abs(T - this.T) < 0.25 * this.T ? this.T + 0.5 * (T - this.T) : T;
      this.corr = bestC; this.stat.period = this.T; this.stat.corr = bestC;
    }

    // Periodic motion => over exactly one period, mean acceleration = 0 and mean velocity = 0.
    // That fixes the bias and the initial velocity; the mean position over the period is the centre.
    // The reconstruction covers 1.6 periods (constraints on the last one) so that prediction can
    // look up the matching moment of the previous shake.
    _reconstruct() {
      const b = this.buf, N = b.length, T = this.T * this.o.periods, t1 = b[N - 1].t;
      const tw = Math.max(b[0].t, t1 - 1.6 * T), ta = t1 - T;
      if (ta <= b[0].t) { this.rec = null; return; }
      let j = 0; while (j < N - 1 && b[j].t < tw) j++;
      const ts = [], as = [], ms = [];
      for (let k = j; k < N; k++) { ts.push(b[k].t); as.push(b[k].a); ms.push(b[k].m); }
      const L = ts.length;
      const cum = f => { const out = [[0, 0]]; for (let k = 1; k < L; k++) { const h = ts[k] - ts[k - 1]; out.push([out[k - 1][0] + 0.5 * (f[k - 1][0] + f[k][0]) * h, out[k - 1][1] + 0.5 * (f[k - 1][1] + f[k][1]) * h]); } return out; };
      const at = (f, t) => { let k = 1; while (k < L - 1 && ts[k] < t) k++; const w = (t - ts[k - 1]) / (ts[k] - ts[k - 1]); return [f[k - 1][0] + w * (f[k][0] - f[k - 1][0]), f[k - 1][1] + w * (f[k][1] - f[k - 1][1])]; };
      const meanLast = f => { const C = cum(f), c1 = C[L - 1], c0 = at(C, ta); return [(c1[0] - c0[0]) / T, (c1[1] - c0[1]) / T]; };
      const ab = meanLast(as);
      const a = as.map(x => [x[0] - ab[0], x[1] - ab[1]]);
      let v = cum(a); const vb = meanLast(v); v = v.map(x => [x[0] - vb[0], x[1] - vb[1]]);
      let p = cum(v); const pb = meanLast(p); p = p.map(x => [x[0] - pb[0], x[1] - pb[1]]);
      // in-plane angle of the screen, unwrapped, and its rate (for matching the rotation phase)
      const th = []; for (let k = 0; k < L; k++) { let x = Math.atan2(ms[k][2], ms[k][0]); if (k) { while (x - th[k - 1] > Math.PI) x -= 2 * Math.PI; while (x - th[k - 1] < -Math.PI) x += 2 * Math.PI; } th.push(x); }
      const om = th.map((x, k) => k === 0 ? 0 : (x - th[k - 1]) / (ts[k] - ts[k - 1]));
      this.rec = { ts, p, v, a, ms, th, om };
      let mnx = 1e9, mxx = -1e9;
      for (let k = 0; k < L; k++) if (ts[k] >= ta) { mnx = Math.min(mnx, p[k][0]); mxx = Math.max(mxx, p[k][0]); }
      this.stat.amp = mxx - mnx;
    }

    _at(arr, t) { // interpolate rec array at time t
      const ts = this.rec.ts, L = ts.length;
      if (t <= ts[0]) return arr[0];
      if (t >= ts[L - 1]) return arr[L - 1];
      let lo = 0, hi = L - 1; while (hi - lo > 1) { const mi = (lo + hi) >> 1; if (ts[mi] <= t) lo = mi; else hi = mi; }
      const w = (t - ts[lo]) / (ts[hi] - ts[lo]);
      return arr[lo].map((x, i) => x + w * (arr[hi][i] - x));
    }

    // Moment of the previous shake that best matches the current state: position & velocity (rot=false)
    // or screen angle & angular rate (rot=true).
    _match(rot) {
      const r = this.rec, L = r.ts.length, t1 = r.ts[L - 1], T = this.T, wv = (T / (2 * Math.PI)) ** 2;
      const P = r.p[L - 1], V = r.v[L - 1], A = r.th[L - 1], W = r.om[L - 1];
      const cost = rot
        ? k => (r.th[k] - A) ** 2 + wv * (r.om[k] - W) ** 2
        : k => { const dp = [r.p[k][0] - P[0], r.p[k][1] - P[1]], dv = [r.v[k][0] - V[0], r.v[k][1] - V[1]]; return dp[0] * dp[0] + dp[1] * dp[1] + wv * (dv[0] * dv[0] + dv[1] * dv[1]); };
      let best = -1, bc = 1e18;
      for (let k = 1; k < L - 1; k++) {
        const dt = t1 - r.ts[k];
        if (dt < 0.7 * T || dt > 1.3 * T) continue;
        const c = cost(k); if (c < bc) { bc = c; best = k; }
      }
      if (best < 0) return t1 - T;
      const c0 = cost(best - 1), c1 = bc, c2 = cost(best + 1), den = c0 - 2 * c1 + c2;
      const d = den > 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (c0 - c2) / den)) : 0;
      return r.ts[best] + d * (d > 0 ? r.ts[best + 1] - r.ts[best] : r.ts[best] - r.ts[best - 1]);
    }

    /* Predicted pose at tTarget (seconds, same clock as push).
       x,y: plane position (m) of the accelerometer relative to the centre of the movement.
       m: [m11, m12, m21, m22] maps screen coordinates (m, x right, y up) to plane coordinates.
       Prediction: the movement repeats, so the change over the next h seconds = the change that followed
       the matching moment of the previous shake. */
    pose(tTarget) {
      const r = this.rec;
      if (!r) return { x: 0, y: 0, m: this.buf.length ? this.buf[this.buf.length - 1].m : [1, 0, 0, 1], ok: false };
      const T = this.T, L = r.ts.length, t1 = r.ts[L - 1];
      const h = Math.max(-0.1, Math.min(0.6 * T, tTarget - t1));
      if (this._mt !== t1) { this._mt = t1; this._tau = this.o.match ? this._match(false) : t1 - T; this._tauR = this._match(true); }
      const tau = this._tau, tauR = this._tauR;
      const P = r.p[L - 1], M = r.ms[L - 1];
      const Pa = this._at(r.p, tau + h), Pb = this._at(r.p, tau);
      const Ma = this._at(r.ms, tauR + h), Mb = this._at(r.ms, tauR);
      return {
        x: P[0] + Pa[0] - Pb[0], y: P[1] + Pa[1] - Pb[1],
        m: M.map((x, i) => x + Ma[i] - Mb[i]), ok: true,
      };
    }
  }

  root.AirEstimator = AirEstimator;
  if (typeof module !== 'undefined' && module.exports) module.exports = AirEstimator;
})(typeof window !== 'undefined' ? window : globalThis);
