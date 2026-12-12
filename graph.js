// Shared mixing graph, used by the live engine (offscreen.js) and instant file export (export.js),
// so both sound identical.
//
//   input ─► separator worklet ─┬─► vocals ─► gain ─┐
//            (separator.js)     ├─► drums  ─► gain ─┤
//                               ├─► bass   ─► gain ─┼─► 10-band EQ ─► pitch shifter ─► master
//                               └─► other  ─► gain ─┘
//
// g.taps.{vocals,drums,bass,inst} are the raw stereo stems (before stem volumes, EQ and pitch);
// g.taps.master is the finished mix. g.latency is the separator's delay in seconds.
// Requires separator.js and worklet.js to be loaded into the context's audioWorklet.
(function (root) {
  const EQ_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const STEM_KEYS = ['vocals', 'drums', 'bass', 'inst']; // same order as the separator's outputs
  const SEP_FFT = 2048;

  async function loadWorklets(ctx) {
    await ctx.audioWorklet.addModule('separator.js');
    await ctx.audioWorklet.addModule('worklet.js');
  }

  function buildMixGraph(ctx, input, { strength = 0.6 } = {}) {
    const g = {};
    g.sep = new AudioWorkletNode(ctx, 'separator', {
      numberOfInputs: 1, numberOfOutputs: 4, outputChannelCount: [2, 2, 2, 2],
      channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
      processorOptions: { strength },
    });
    g.sep.strength = strength;
    g.latency = SEP_FFT / ctx.sampleRate;
    input.connect(g.sep);

    const stems = ctx.createGain();
    g.taps = {};
    STEM_KEYS.forEach((k, i) => {
      const tap = ctx.createGain(); // raw stereo stem
      g.sep.connect(tap, i);
      g.taps[k] = tap;
      g[k] = ctx.createGain();
      tap.connect(g[k]).connect(stems);
    });

    // 10-band graphic EQ
    g.eq = EQ_FREQS.map((f, i) => {
      const b = ctx.createBiquadFilter();
      b.type = i === 0 ? 'lowshelf' : i === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
      b.frequency.value = f;
      b.Q.value = 1.1;
      b.gain.value = 0;
      return b;
    });
    stems.connect(g.eq[0]);
    for (let i = 0; i < g.eq.length - 1; i++) g.eq[i].connect(g.eq[i + 1]);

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
   * Apply stem volumes / mute / solo, isolation strength, EQ, master volume and pitch.
   * @param smooth  glide to new values (live) instead of setting them at once (offline render)
   * @param ratioOverride  pitch-shifter ratio to use instead of the transpose setting
   */
  function applyMix(ctx, g, s, { smooth = true, ratioOverride } = {}) {
    const T = ctx.currentTime;
    const set = smooth ? (p, v) => p.setTargetAtTime(v, T, 0.03) : (p, v) => p.setValueAtTime(v, T);
    const anySolo = STEM_KEYS.some((k) => s.solo && s.solo[k]);
    for (const k of STEM_KEYS) {
      let v = s.stems && s.stems[k] !== undefined ? s.stems[k] : 1;
      if ((s.mute && s.mute[k]) || (anySolo && !s.solo[k])) v = 0;
      set(g[k].gain, v);
    }
    const st = typeof s.isolation === 'number' ? s.isolation : 0.6;
    if (g.sep.strength !== st) { g.sep.strength = st; g.sep.port.postMessage({ strength: st }); }
    g.eq.forEach((f, i) => set(f.gain, s.eqOn ? s.eq[i] : 0));
    set(g.master.gain, s.master);
    const ratio = ratioOverride !== undefined ? ratioOverride : pitchRatio(s);
    g.pitch.parameters.get('ratio').setValueAtTime(Math.max(0.25, Math.min(4, ratio)), T);
  }

  root.LMGraph = { EQ_FREQS, STEM_KEYS, loadWorklets, buildMixGraph, applyMix, pitchRatio };
})(typeof self !== 'undefined' ? self : globalThis);
