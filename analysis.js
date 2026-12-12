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

  // ---------------------------------------------------------------------------------------------
  // Chord-aware key detection.
  //  1. Spectral peaks (interpolated, tuning-corrected) → semitone spectrum.
  //  2. NNLS with harmonic note templates (after Mauch & Dixon 2010), so a note's overtones are
  //     credited to that note instead of being heard as extra notes (the 5th harmonic is a major
  //     third, which used to push minor songs to major).
  //  3. Best triad + bass note per frame.
  //  4. Each key is scored the way a musician hears it: note profile, how much of the harmony is
  //     diatonic, how often the tonic chord sounds, V→I cadences, and the bass landing on the tonic.
  // Benchmarked on 144 synthetic songs (12 progressions × 12 keys): 79% exact vs 65% before,
  // with major/minor mix-ups going from 12 to 0.
  const NOTE_LO = 28, NOTE_HI = 100; // E1..E7
  const NBINS = NOTE_HI - NOTE_LO + 1;
  const HARM_DECAY = 0.6, HARMONICS = 8, NNLS_ITERS = 60;
  // Sparse dictionary: for each note, the semitone bins its harmonics fall in, with weights.
  const DICT = Array.from({ length: NBINS }, (_, i) => {
    const m = new Map();
    for (let h = 1; h <= HARMONICS; h++) {
      const b = Math.round(i + 12 * Math.log2(h));
      if (b < NBINS) m.set(b, (m.get(b) || 0) + Math.pow(HARM_DECAY, h - 1));
    }
    return [...m];
  });
  const DIATONIC_MAJ = [[0, false], [2, true], [4, true], [5, false], [7, false], [9, true], [10, false]];
  const DIATONIC_MIN = [[0, true], [3, false], [5, true], [5, false], [7, true], [7, false], [8, false], [10, false]];
  const W = { prof: 1, dia: 0.6, tonic: 1.6, cad: 0.8, bass: 0.6 };

  function nnls(y) {
    const x = new Float64Array(NBINS).fill(1e-3), Dty = new Float64Array(NBINS), Dx = new Float64Array(NBINS);
    for (let i = 0; i < NBINS; i++) { let a = 0; for (const [b, w] of DICT[i]) a += w * y[b]; Dty[i] = a; }
    for (let it = 0; it < NNLS_ITERS; it++) {
      Dx.fill(0);
      for (let i = 0; i < NBINS; i++) if (x[i]) for (const [b, w] of DICT[i]) Dx[b] += w * x[i];
      for (let i = 0; i < NBINS; i++) { let a = 0; for (const [b, w] of DICT[i]) a += w * Dx[b]; x[i] *= Dty[i] / (a + 1e-12); }
    }
    return x;
  }

  function bestChord(c) {
    let sum = 0; for (let k = 0; k < 12; k++) sum += c[k];
    let best = null;
    for (let r = 0; r < 12; r++) for (const minor of [false, true]) {
      const a = c[r], b = c[(r + (minor ? 3 : 4)) % 12], d = c[(r + 7) % 12];
      const s = 1.2 * a + b + d - 0.35 * (sum - a - b - d);
      if (!best || s > best.s) best = { r, minor, s };
    }
    return best.r + (best.minor ? 'm' : '');
  }

  /**
   * Streaming key detector. add() one FFT frame (dB spectrum) at a time; result() ranks all 24 keys.
   * @param opts.group    FFT frames merged into one harmony frame (live mode uses short frames)
   * @param opts.maxFrames keep only the most recent harmony frames (live mode), 0 = keep all
   */
  function createKeyAccumulator({ group = 1, maxFrames = 0 } = {}) {
    let frames = [], tx = 0, ty = 0, tw = 0, pend = null, pendN = 0;
    let lastNote = null, lastChord = null;
    const midiOf = (f) => 69 + 12 * Math.log2(f / 440);
    return {
      add(db, binHz) {
        // 1. interpolated peaks within 60 dB of the loudest one
        const i0 = Math.max(2, Math.floor(38 / binHz)), i1 = Math.min(db.length - 2, Math.ceil(2700 / binHz));
        let mx = -Infinity; for (let i = i0; i <= i1; i++) if (db[i] > mx) mx = db[i];
        if (!(mx > -90)) { lastNote = null; return; } // silence
        const pk = [];
        for (let i = i0; i <= i1; i++) {
          const d = db[i];
          if (!(d > mx - 60) || d < db[i - 1] || d < db[i + 1]) continue;
          const a = db[i - 1], c = db[i + 1], den = a - 2 * d + c;
          const off = den < 0 ? (0.5 * (a - c)) / den : 0;
          const f = (i + off) * binHz, m = Math.pow(10, (d - 0.25 * (a - c) * off) / 20);
          pk.push([f, m]);
          const ph = 2 * Math.PI * (midiOf(f) - Math.round(midiOf(f)));
          tx += m * Math.cos(ph); ty += m * Math.sin(ph); tw += m; // running tuning estimate
        }
        const tuning = Math.atan2(ty, tx) / (2 * Math.PI);
        // 2. semitone spectrum (sqrt-compressed) → NNLS note activations
        const y = new Float64Array(NBINS);
        for (const [f, m] of pk) {
          const b = Math.round(midiOf(f) - tuning) - NOTE_LO;
          if (b >= 0 && b < NBINS) y[b] = Math.max(y[b], Math.sqrt(m));
        }
        const x = nnls(y);
        // Tuner: strongest note in the E2–C6 range, with its exact frequency from the nearest peak
        let bi = -1, bx = 0, sx = 0;
        for (let i = 0; i < NBINS; i++) {
          sx += x[i];
          const midi = i + NOTE_LO;
          if (midi >= 40 && midi <= 84 && x[i] > bx) { bx = x[i]; bi = i; }
        }
        if (bi >= 0 && bx > 0.15 * sx) {
          const midi = bi + NOTE_LO, target = 440 * Math.pow(2, (midi + tuning - 69) / 12);
          let f = target, best = 1e9;
          for (const [pf] of pk) {
            const d = Math.abs(1200 * Math.log2(pf / target));
            if (d < 60 && d < best) { best = d; f = pf; }
          }
          lastNote = { f, midi };
        } else lastNote = null;
        if (!pend) pend = new Float64Array(NBINS);
        for (let i = 0; i < NBINS; i++) pend[i] += x[i];
        if (++pendN < group) return;
        // 3. chroma, bass chroma and chord for this harmony frame
        const c = new Float64Array(12), cb = new Float64Array(12);
        let tot = 0;
        for (let i = 0; i < NBINS; i++) {
          const pc = (i + NOTE_LO) % 12;
          c[pc] += pend[i]; tot += pend[i];
          if (i + NOTE_LO < 52) cb[pc] += pend[i];
        }
        pend = null; pendN = 0;
        if (!(tot > 0)) return;
        for (let k = 0; k < 12; k++) { c[k] /= tot; cb[k] /= tot; }
        let bass = -1, bm = 0;
        for (let k = 0; k < 12; k++) if (cb[k] > bm) { bm = cb[k]; bass = k; }
        const chord = bestChord(c);
        lastChord = chord;
        frames.push({ c, cb, chord, bass });
        if (maxFrames && frames.length > maxFrames) frames.shift();
      },
      reset() { frames = []; tx = ty = tw = 0; pend = null; pendN = 0; lastNote = lastChord = null; },
      /** Song tuning vs A440 in cents (e.g. -14 = A4 is 432 Hz-ish), with 0–1 confidence. */
      tuning() {
        return { cents: (Math.atan2(ty, tx) / (2 * Math.PI)) * 100, conf: tw ? Math.hypot(tx, ty) / tw : 0 };
      },
      /** Latest strongest note {f, midi} (or null) and latest chord id like '9m' (= A minor). */
      now() { return { note: lastNote, chord: lastChord }; },
      frames: () => frames.length,
      chroma() {
        const ch = new Float64Array(12);
        for (const f of frames) for (let k = 0; k < 12; k++) ch[k] += f.c[k];
        return ch;
      },
      /** All 24 keys, best first, each with a 0–1 `confidence` (margin over the runner-up). */
      result() {
        const n = frames.length;
        if (!n) return [];
        const prof = detectKey(this.chroma());
        const profScore = new Map(prof.map((k) => [k.pc + (k.minor ? 'm' : ''), k.score]));
        const out = [];
        for (let r = 0; r < 12; r++) for (const minor of [false, true]) {
          const tonic = r + (minor ? 'm' : '');
          const dia = new Set((minor ? DIATONIC_MIN : DIATONIC_MAJ).map(([d, q]) => ((r + d) % 12) + (q ? 'm' : '')));
          const dom = String((r + 7) % 12), domMin = (r + 7) % 12 + 'm';
          let nDia = 0, nTon = 0, nCad = 0, nBass = 0;
          for (let i = 0; i < n; i++) {
            const id = frames[i].chord;
            if (dia.has(id)) nDia++;
            if (id === tonic) nTon++;
            if (frames[i].bass === r) nBass++;
            if (id === dom || (minor && id === domMin)) {
              for (let j = i + 1; j < Math.min(n, i + 4); j++) {
                if (frames[j].chord === id) continue;
                if (frames[j].chord === tonic) nCad++;
                break;
              }
            }
          }
          const score = W.prof * profScore.get(tonic) + W.dia * nDia / n + W.tonic * nTon / n +
            W.cad * Math.min(1, nCad / Math.max(1, n / 12)) + W.bass * nBass / n;
          out.push({ pc: r, minor, score });
        }
        out.sort((a, b) => b.score - a.score);
        const margin = out[0].score - out[1].score;
        return out.map((k, i) => ({
          ...k,
          confidence: i === 0 ? Math.max(0, Math.min(1, margin / 0.25)) : 0,
          name: NOTES[k.pc] + (k.minor ? ' minor' : ' major'),
          short: NOTES[k.pc] + (k.minor ? 'm' : ''),
          camelot: camelot(k.pc, k.minor),
        }));
      },
    };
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

  root.StemAnalysis = { NOTES, detectKey, chromaFromSpectrum, createKeyAccumulator, detectTempo, median, camelot };
})(typeof self !== 'undefined' ? self : globalThis);
