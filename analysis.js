// Pure analysis helpers (no DOM / no chrome APIs) so they can be unit-tested in Node.
(function (root) {
  const NOTES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  // Krumhansl–Kessler key profiles
  const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  function pearson(a, b) {
    let ma = 0, mb = 0;
    for (let i = 0; i < 12; i++) { ma += a[i]; mb += b[i]; }
    ma /= 12; mb /= 12;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < 12; i++) {
      const x = a[i] - ma, y = b[i] - mb;
      num += x * y; da += x * x; db += y * y;
    }
    return da && db ? num / Math.sqrt(da * db) : 0;
  }

  function camelot(pc, minor) {
    const majPc = minor ? (pc + 3) % 12 : pc;
    return (((majPc * 7) % 12 + 7) % 12 + 1) + (minor ? 'A' : 'B');
  }

  /** Returns keys ranked by correlation with the chroma vector. */
  function detectKey(chroma) {
    const out = [];
    for (let r = 0; r < 12; r++) {
      const pMaj = new Array(12), pMin = new Array(12);
      for (let i = 0; i < 12; i++) {
        pMaj[i] = MAJOR[(i - r + 12) % 12];
        pMin[i] = MINOR[(i - r + 12) % 12];
      }
      out.push({ pc: r, minor: false, score: pearson(chroma, pMaj) });
      out.push({ pc: r, minor: true, score: pearson(chroma, pMin) });
    }
    out.sort((a, b) => b.score - a.score);
    return out.map((k) => ({
      ...k,
      name: NOTES[k.pc] + (k.minor ? ' minor' : ' major'),
      short: NOTES[k.pc] + (k.minor ? 'm' : ''),
      camelot: camelot(k.pc, k.minor),
    }));
  }

  /** Fold an FFT magnitude spectrum (dB) into a 12-bin chroma vector. Returns null if silent. */
  function chromaFromSpectrum(db, binHz, fMin = 80, fMax = 2000) {
    const c = new Float64Array(12);
    let tot = 0;
    const i0 = Math.max(1, Math.floor(fMin / binHz));
    const i1 = Math.min(db.length - 1, Math.ceil(fMax / binHz));
    for (let i = i0; i <= i1; i++) {
      const d = db[i];
      if (!(d > -90)) continue;
      // keep only local spectral peaks to reduce leakage smear
      if (db[i] < db[i - 1] || db[i] < db[i + 1]) continue;
      const m = Math.pow(10, d / 20);
      const midi = 69 + 12 * Math.log2((i * binHz) / 440);
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      c[pc] += m;
      tot += m;
    }
    if (tot <= 0) return null;
    for (let k = 0; k < 12; k++) c[k] /= tot;
    return c;
  }

  /**
   * Tempo + beat phase from an onset-strength envelope.
   * @param v onset values, @param dt seconds per frame
   * @returns {bpm, conf, phaseFrames, lag} or null
   */
  function detectTempo(v, dt, minBpm = 60, maxBpm = 200) {
    const N = v.length;
    if (N < 200) return null;
    // remove local mean (adaptive threshold) and half-wave rectify
    const o = new Float64Array(N);
    const W = 8;
    let acc = 0;
    const pre = new Float64Array(N + 1);
    for (let i = 0; i < N; i++) { acc += v[i]; pre[i + 1] = acc; }
    for (let i = 0; i < N; i++) {
      const a = Math.max(0, i - W), b = Math.min(N, i + W + 1);
      const mean = (pre[b] - pre[a]) / (b - a);
      o[i] = Math.max(0, v[i] - mean);
    }
    let e0 = 0;
    for (let i = 0; i < N; i++) e0 += o[i] * o[i];
    e0 /= N;
    if (e0 < 1e-8) return null;

    const minLag = Math.max(2, Math.floor(60 / maxBpm / dt));
    const maxLag = Math.ceil(60 / minBpm / dt);
    const top = Math.min(N - 1, 2 * maxLag + 2);
    const ac = new Float64Array(top + 1);
    for (let lag = 1; lag <= top; lag++) {
      let s = 0;
      for (let i = lag; i < N; i++) s += o[i] * o[i - lag];
      ac[lag] = s / (N - lag);
    }
    let best = -Infinity, bestLag = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      const bpm = 60 / (lag * dt);
      const w = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2)); // prefer ~120 BPM
      const harm = 2 * lag <= top ? 0.5 * ac[2 * lag] : 0;
      const s = w * (ac[lag] + harm);
      if (s > best) { best = s; bestLag = lag; }
    }
    if (!bestLag) return null;
    // parabolic interpolation for sub-frame lag
    let lag = bestLag;
    if (bestLag > 1 && bestLag < top) {
      const a = ac[bestLag - 1], b = ac[bestLag], c = ac[bestLag + 1];
      const den = a - 2 * b + c;
      if (den < 0) lag = bestLag + (0.5 * (a - c)) / den;
    }
    const bpm = 60 / (lag * dt);
    const conf = Math.max(0, Math.min(1, ac[bestLag] / e0));

    // beat phase: comb filter over the most recent ~5 seconds
    const span = Math.min(N, Math.round(5 / dt));
    let bestPhase = 0, bestScore = -1;
    for (let ph = 0; ph < Math.ceil(lag); ph++) {
      let s = 0;
      for (let k = 0; ; k++) {
        const back = Math.round(ph + k * lag);
        if (back >= span) break;
        const idx = N - 1 - back;
        s += o[idx] + 0.5 * ((o[idx - 1] || 0) + (o[idx + 1] || 0));
      }
      if (s > bestScore) { bestScore = s; bestPhase = ph; }
    }
    return { bpm, conf, phaseFrames: bestPhase, lag };
  }

  function median(a) {
    const s = [...a].sort((x, y) => x - y);
    return s[s.length >> 1];
  }

  root.StemAnalysis = { NOTES, detectKey, chromaFromSpectrum, detectTempo, median, camelot };
})(typeof self !== 'undefined' ? self : globalThis);
