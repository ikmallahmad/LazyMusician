// Shared mixing graph, used by the live engine (offscreen.js) and instant file export (export.js),
// so both sound identical.
//
//   input ─┬─► [LP 200]    ─► bass gain ──────────────────┐
//          ├─► [BP 200–5k] ─► M/S ─► vocals (mid) ────────┤
//          │                     └─► guitar/keys (side) ──┤─► 10-band EQ ─► pitch shifter ─► master
//          └─► [HP 5k]     ─► cymbals/air gain ───────────┘
//
// g.taps.{vocals,inst,bass,high} are the raw stereo stems (before stem volumes, EQ and pitch);
// g.taps.master is the finished mix. The caller connects g.master to wherever it should go.
// Requires the 'pitch' processor from worklet.js to be loaded in the context.
(function (root) {
  const EQ_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const X_LOW = 200;
  const X_HIGH = 5000;
  const STEM_KEYS = ['vocals', 'inst', 'bass', 'high'];

  function buildMixGraph(ctx, input) {
    const g = {};
    const filt = (type, f) => {
      const b = ctx.createBiquadFilter();
      b.type = type;
      b.frequency.value = f;
      b.Q.value = Math.SQRT1_2;
      return b;
    };
    const chain = (...n) => { for (let i = 0; i < n.length - 1; i++) n[i].connect(n[i + 1]); return n; };
    const mono = (gain = 1) => {
      const n = ctx.createGain();
      n.channelCount = 1;
      n.channelCountMode = 'explicit';
      n.channelInterpretation = 'discrete';
      n.gain.value = gain;
      return n;
    };

    // Band split (Linkwitz-Riley style 24 dB/oct crossovers)
    const low = chain(filt('lowpass', X_LOW), filt('lowpass', X_LOW));
    const mid = chain(filt('highpass', X_LOW), filt('highpass', X_LOW), filt('lowpass', X_HIGH), filt('lowpass', X_HIGH));
    const high = chain(filt('highpass', X_HIGH), filt('highpass', X_HIGH));
    input.connect(low[0]);
    input.connect(mid[0]);
    input.connect(high[0]);

    g.bass = ctx.createGain();
    g.high = ctx.createGain();
    low[low.length - 1].connect(g.bass);
    high[high.length - 1].connect(g.high);

    // Mid band → Mid/Side: centre (vocals) vs stereo sides (guitars, keys, pads)
    const split = ctx.createChannelSplitter(2);
    mid[mid.length - 1].connect(split);
    const hL = mono(0.5), hR = mono(0.5), nR = mono(-0.5);
    split.connect(hL, 0);
    split.connect(hR, 1);
    split.connect(nR, 1);
    g.vocals = mono();
    g.inst = mono();
    hL.connect(g.vocals); hR.connect(g.vocals); // M = (L+R)/2
    hL.connect(g.inst); nR.connect(g.inst);     // S = (L-R)/2
    const outL = mono(), outR = mono(), inv = mono(-1);
    g.vocals.connect(outL); g.vocals.connect(outR);               // L = M+S
    g.inst.connect(outL); g.inst.connect(inv); inv.connect(outR); // R = M-S
    const merge = ctx.createChannelMerger(2);
    outL.connect(merge, 0, 0);
    outR.connect(merge, 0, 1);

    // Raw stereo stem taps (before stem volumes, EQ and pitch)
    const rawM = mono(), rawS = mono(), rawSinv = mono(-1);
    hL.connect(rawM); hR.connect(rawM);
    hL.connect(rawS); nR.connect(rawS); rawS.connect(rawSinv);
    const vocStereo = ctx.createChannelMerger(2);
    rawM.connect(vocStereo, 0, 0); rawM.connect(vocStereo, 0, 1);
    const instStereo = ctx.createChannelMerger(2);
    rawS.connect(instStereo, 0, 0); rawSinv.connect(instStereo, 0, 1);
    g.taps = {
      bass: low[low.length - 1],
      high: high[high.length - 1],
      vocals: vocStereo,
      inst: instStereo,
    };

    const stems = ctx.createGain();
    g.bass.connect(stems);
    merge.connect(stems);
    g.high.connect(stems);

    // 10-band graphic EQ
    g.eq = EQ_FREQS.map((f, i) => {
      const b = ctx.createBiquadFilter();
      b.type = i === 0 ? 'lowshelf' : i === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
      b.frequency.value = f;
      b.Q.value = 1.1;
      b.gain.value = 0;
      return b;
    });
    chain(stems, ...g.eq);

    // Pitch shift (transpose)
    g.pitch = new AudioWorkletNode(ctx, 'pitch', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    g.eq[g.eq.length - 1].connect(g.pitch);

    g.master = ctx.createGain();
    g.pitch.connect(g.master);
    g.taps.master = g.master;
    return g;
  }

  function pitchRatio(settings) {
    const p = (settings && settings.pitch) || { semi: 0, cents: 0 };
    return Math.pow(2, (p.semi + p.cents / 100) / 12);
  }

  /**
   * Apply stem volumes / mute / solo, EQ, master volume and pitch.
   * @param smooth  glide to new values (live) instead of setting them at once (offline render)
   * @param ratioOverride  pitch-shifter ratio to use instead of the transpose setting
   */
  function applyMix(ctx, g, s, { smooth = true, ratioOverride } = {}) {
    const T = ctx.currentTime;
    const set = smooth ? (p, v) => p.setTargetAtTime(v, T, 0.03) : (p, v) => p.setValueAtTime(v, T);
    const anySolo = STEM_KEYS.some((k) => s.solo && s.solo[k]);
    for (const k of STEM_KEYS) {
      let v = s.stems[k];
      if ((s.mute && s.mute[k]) || (anySolo && !s.solo[k])) v = 0;
      set(g[k].gain, v);
    }
    g.eq.forEach((f, i) => set(f.gain, s.eqOn ? s.eq[i] : 0));
    set(g.master.gain, s.master);
    const ratio = ratioOverride !== undefined ? ratioOverride : pitchRatio(s);
    g.pitch.parameters.get('ratio').setValueAtTime(Math.max(0.25, Math.min(4, ratio)), T);
  }

  root.LMGraph = { EQ_FREQS, STEM_KEYS, buildMixGraph, applyMix, pitchRatio };
})(typeof self !== 'undefined' ? self : globalThis);
