// Real-time spectral stem separator: Vocals / Drums / Bass / Other.
//
// Short-time Fourier transform (2048-point, hop 512, sqrt-Hann windows, ~43 ms latency).
// For every frequency bin of every frame it builds soft masks from three cues a mixing engineer
// would use to pick a part out of a stereo mix:
//
//   1. Sustained vs. hit (harmonic/percussive separation, after Fitzgerald 2010): compare a median
//      over time (steady tones) with a median over frequency (broadband hits). Drums are hits.
//   2. Stereo position (after Avendano & Jot 2004): how strongly L and R agree in level and phase.
//      Lead vocals are mixed dead centre; guitars, keys, reverb and room are spread out.
//   3. Register: the bass range goes to Bass, the vocal range (fundamentals to sibilance) to Vocals.
//
// The four masks add up to exactly 1 for every bin, so the stems sum back to the original song.
// It is still not an AI model: a centred instrument that holds notes (a mono synth lead, a centred
// piano) can leak into Vocals, and a vocal's reverb tail goes to Other.
(function (root) {
  const N = 2048, HOP = 512, NB = N / 2 + 1;
  const T_MED = 9;  // frames in the time median above 300 Hz (causal: current + 8 past ≈ 95 ms)
  const T_LOW = 21; // below 300 Hz (~230 ms), so a ringing kick drum is not mistaken for a held bass note
  const F_MED = 17; // bins in the frequency median
  const STEMS = ['vocals', 'drums', 'bass', 'inst'];

  const smooth = (a, b, x) => (x <= a ? 0 : x >= b ? 1 : ((x - a) / (b - a)) ** 2 * (3 - 2 * ((x - a) / (b - a))));

  function makeFFT(n) {
    const lev = Math.log2(n), rev = new Uint32Array(n), cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < lev; b++) r |= ((i >> b) & 1) << (lev - 1 - b); rev[i] = r; }
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = Math.sin((2 * Math.PI * i) / n); }
    // in-place complex FFT; inverse=true gives the unscaled inverse
    return (re, im, inverse) => {
      for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
      const sg = inverse ? 1 : -1;
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = 0, k = 0; j < half; j++, k += step) {
            const a = i + j, b = a + half;
            const wr = cos[k], wi = sg * sin[k];
            const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
            re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
          }
        }
      }
    };
  }

  class StemSeparator {
    /** @param sampleRate Hz, @param strength 0 (gentle, fewer artefacts) … 1 (aggressive isolation) */
    constructor(sampleRate, strength = 0.6, opts = {}) {
      this.sr = sampleRate;
      this.combFmax = opts.combFmax ?? 800; this.combW = opts.combW ?? 1.3; this.combHmax = opts.combHmax ?? 8;
      this.fft = makeFFT(N);
      this.win = new Float64Array(N);
      for (let i = 0; i < N; i++) this.win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)); // periodic sqrt-Hann
      this.inL = new Float64Array(N); this.inR = new Float64Array(N);
      this.dryL = new Float64Array(HOP); this.dryR = new Float64Array(HOP);
      this.sw = new Float64Array(F_MED); // sliding sorted window for the frequency median
      this.acc = STEMS.map(() => [new Float64Array(N), new Float64Array(N)]);
      this.ready = STEMS.map(() => [new Float32Array(HOP), new Float32Array(HOP)]);
      this.pos = 0;
      this.re = new Float64Array(N); this.im = new Float64Array(N);
      this.Lr = new Float64Array(NB); this.Li = new Float64Array(NB); this.Rr = new Float64Array(NB); this.Ri = new Float64Array(NB);
      this.hist = Array.from({ length: T_LOW }, () => new Float64Array(NB)); this.hi = 0;
      this.tmpL = new Float64Array(T_LOW);
      this.comb = new Float64Array(NB);
      this.kLow = Math.round((300 * N) / sampleRate);
      this.prevC = new Float64Array(NB);
      this.mag = new Float64Array(NB);
      this.masks = STEMS.map(() => new Float64Array(NB));
      this.tmpT = new Float64Array(T_MED); this.tmpF = new Float64Array(F_MED);
      // per-bin frequency weights
      this.wBass = new Float64Array(NB); this.wVoc = new Float64Array(NB);
      for (let k = 0; k < NB; k++) {
        const f = (k * sampleRate) / N;
        this.wBass[k] = 1 - smooth(140, 260, f);
        this.wVoc[k] = smooth(80, 160, f) * (1 - smooth(11000, 16000, f));
      }
      this.setStrength(strength);
    }

    setStrength(s) {
      this.strength = Math.max(0, Math.min(1, s));
      this.c0 = 0.55 + 0.38 * this.strength;   // how close to dead centre counts as "vocal"
      this.cPow = 1 + 2 * this.strength;       // sharpen the centre mask
      this.pPow = 2;                           // harmonic/percussive Wiener exponent
    }

    /** Process one block. inL/inR: Float32Array; outs[stem][ch]: Float32Array of same length. */
    process(inL, inR, outs) {
      const n = inL.length;
      for (let i = 0; i < n; i++) {
        const p = this.pos;
        this.inL[N - HOP + p] = inL[i];
        this.inR[N - HOP + p] = inR ? inR[i] : inL[i];
        for (let s = 0; s < 4; s++) { outs[s][0][i] = this.ready[s][0][p]; outs[s][1][i] = this.ready[s][1][p]; }
        if (++this.pos === HOP) { this.pos = 0; this.frame(); }
      }
    }

    frame() {
      const { re, im, win, Lr, Li, Rr, Ri, mag } = this;
      // 1. Forward FFT of L + iR, then split into the two real spectra
      for (let i = 0; i < N; i++) { re[i] = this.inL[i] * win[i]; im[i] = this.inR[i] * win[i]; }
      this.fft(re, im, false);
      for (let k = 0; k < NB; k++) {
        const j = (N - k) % N;
        Lr[k] = 0.5 * (re[k] + re[j]); Li[k] = 0.5 * (im[k] - im[j]);
        Rr[k] = 0.5 * (im[k] + im[j]); Ri[k] = -0.5 * (re[k] - re[j]);
        mag[k] = Math.sqrt(0.5 * (Lr[k] * Lr[k] + Li[k] * Li[k] + Rr[k] * Rr[k] + Ri[k] * Ri[k]));
      }
      // the oldest hop of the window is what this frame's output stands for (used for "Other")
      this.dryL.set(this.inL.subarray(0, HOP)); this.dryR.set(this.inR.subarray(0, HOP));
      // shift the input window by one hop
      this.inL.copyWithin(0, HOP); this.inR.copyWithin(0, HOP);

      // 2. Masks (a "follower" reuses another separator's masks: used by tests to measure leakage)
      if (this.follow) { for (let s = 0; s < 4; s++) this.masks[s].set(this.follow.masks[s]); this.synth(); return; }
      this.hist[this.hi].set(mag); this.hi = (this.hi + 1) % T_LOW;
      this.bassComb();
      const [mV, mD, mB, mO] = this.masks;
      const tT = this.tmpT, h2 = F_MED >> 1, sw = this.sw, at = (q) => (q >= 0 && q < NB ? mag[q] : 0);
      for (let q = -h2; q <= h2; q++) sw[q + h2] = at(q);
      sortInPlace(sw);
      for (let k = 0; k < NB; k++) {
        if (k > 0) slide(sw, at(k - h2 - 1), at(k + h2));
        // harmonic estimate: median over time
        let H;
        if (k < this.kLow) { const tl = this.tmpL; for (let t = 0; t < T_LOW; t++) tl[t] = this.hist[t][k]; H = median(tl); }
        else { for (let t = 0; t < T_MED; t++) tT[t] = this.hist[(this.hi - 1 - t + 2 * T_LOW) % T_LOW][k]; H = median(tT); }
        // percussive estimate: median over frequency (sliding window)
        let P = sw[h2];
        // Low band: a kick is a short low *tone*, not broadband, so also count a sudden rise
        // above the held level as a hit.
        if (k < this.kLow) P = Math.max(P, 1.5 * (mag[k] - H));
        const hp = H * H, pp = P * P;
        const perc = hp + pp > 1e-20 ? pp / (hp + pp) : 0;
        // stereo position: 1 = identical in L and R (dead centre), 0 = hard-panned or unrelated
        const pw = Lr[k] * Lr[k] + Li[k] * Li[k] + Rr[k] * Rr[k] + Ri[k] * Ri[k];
        const coh = pw > 1e-20 ? (2 * (Lr[k] * Rr[k] + Li[k] * Ri[k])) / pw : 0;
        let cen = Math.pow(smooth(this.c0, 1, coh), this.cPow);
        cen = 0.6 * cen + 0.4 * this.prevC[k]; // light smoothing over time against "musical noise"
        this.prevC[k] = cen;
        const harm = 1 - perc;
        const bass = harm * Math.max(this.wBass[k], this.comb[k]);
        const rest = harm - bass;
        const voc = rest * cen * this.wVoc[k];
        mD[k] = perc; mB[k] = bass; mV[k] = voc; mO[k] = rest - voc;
      }

      this.synth();
    }

    // Bass overtones: find the bass note (strongest peak 35–125 Hz, E1–B2) and claim its lower
    // harmonics for Bass, so the bass guitar's "growl" doesn't land in Vocals.
    bassComb() {
      const comb = this.comb, mag = this.mag, binHz = this.sr / N;
      comb.fill(0);
      const k0 = Math.ceil(35 / binHz), k1 = Math.floor(125 / binHz); // E1..B2, where bass lines live
      let best = -1, bm = 0, loud = 0;
      for (let k = k0; k <= k1; k++) if (mag[k] > bm && mag[k] >= mag[k - 1] && mag[k] >= mag[k + 1]) { bm = mag[k]; best = k; }
      for (let k = k1; k < Math.ceil(1000 / binHz); k++) if (mag[k] > loud) loud = mag[k];
      if (best < 0 || bm < 0.3 * loud) return; // no clear bass note
      // parabolic interpolation for the exact fundamental bin
      const a = mag[best - 1], b = mag[best], c = mag[best + 1], den = a - 2 * b + c;
      const kf = best + (den < 0 ? (0.5 * (a - c)) / den : 0);
      for (let h = 2; h <= this.combHmax && h * kf * binHz < this.combFmax; h++) {
        const kc = h * kf, w = this.combW; // narrow: at this FFT size low-note harmonics are only ~3 bins apart
        for (let k = Math.max(0, Math.floor(kc - w)); k <= Math.ceil(kc + w) && k < NB; k++) {
          const d = Math.abs(k - kc) / w;
          if (d < 1) comb[k] = Math.max(comb[k], 0.9 * (1 - d * d));
        }
      }
    }

    // 3. Inverse FFT per stem (L + iR packed), overlap-add
    synth() {
      const { re, im, win, Lr, Li, Rr, Ri } = this;
      for (let s = 0; s < 3; s++) {
        const m = this.masks[s];
        for (let k = 0; k < NB; k++) {
          // Y = mL + i·mR  →  Y_k = (Lr - Ri) + i(Li + Rr)
          const a = m[k];
          re[k] = a * (Lr[k] - Ri[k]); im[k] = a * (Li[k] + Rr[k]);
          if (k > 0 && k < N / 2) {
            const j = N - k; // conj-symmetric parts: conj(L) + i·conj(R)
            re[j] = a * (Lr[k] + Ri[k]); im[j] = a * (Rr[k] - Li[k]);
          }
        }
        this.fft(re, im, true);
        const [aL, aR] = this.acc[s];
        const g = 0.5 / N; // 1/N for the inverse, 1/2 for sqrt-Hann² at 75% overlap
        for (let i = 0; i < N; i++) { aL[i] += re[i] * win[i] * g; aR[i] += im[i] * win[i] * g; }
        const [rL, rR] = this.ready[s];
        for (let i = 0; i < HOP; i++) { rL[i] = aL[i]; rR[i] = aR[i]; }
        aL.copyWithin(0, HOP); aR.copyWithin(0, HOP);
        aL.fill(0, N - HOP); aR.fill(0, N - HOP);
      }
      // Other = original − (vocals + drums + bass): exact, since the masks sum to 1
      const [oL, oR] = this.ready[3], r = this.ready;
      for (let i = 0; i < HOP; i++) {
        oL[i] = this.dryL[i] - r[0][0][i] - r[1][0][i] - r[2][0][i];
        oR[i] = this.dryR[i] - r[0][1][i] - r[1][1][i] - r[2][1][i];
      }
    }
  }

  // in-place insertion sort (tiny arrays, no allocation on the audio thread)
  function sortInPlace(b) {
    for (let i = 1; i < b.length; i++) { const v = b[i]; let j = i - 1; while (j >= 0 && b[j] > v) { b[j + 1] = b[j]; j--; } b[j + 1] = v; }
  }
  // sorted window: remove one value, insert another, keep it sorted
  function slide(b, out, inn) {
    const n = b.length;
    let i = 0; while (i < n - 1 && b[i] !== out) i++;
    // remove at i
    for (; i < n - 1; i++) b[i] = b[i + 1];
    // insert inn into b[0..n-2]
    let j = n - 2; while (j >= 0 && b[j] > inn) { b[j + 1] = b[j]; j--; } b[j + 1] = inn;
  }
  function median(b) {
    sortInPlace(b);
    const n = b.length;
    return n & 1 ? b[n >> 1] : 0.5 * (b[n / 2 - 1] + b[n / 2]);
  }

  StemSeparator.LATENCY = N;
  StemSeparator.STEMS = STEMS;
  root.StemSeparator = StemSeparator;
})(typeof globalThis !== 'undefined' ? globalThis : self);
