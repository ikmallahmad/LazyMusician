// StemTab audio engine. Lives in an offscreen document so processing continues after the popup closes.
//
// Graph:
//   tab stream ─┬─► [LP 200]  ─► bass gain ───────────────┐
//               ├─► [BP 200–5k] ─► M/S ─► vocals (mid) ───┤
//               │                     └─► guitar/keys (side)┤─► 10-band EQ ─► master ─► speakers
//               ├─► [HP 5k]   ─► cymbals/air gain ────────┘   (EQ ─► pitch shifter ─► master)
//                                                                              master ─► spectrum analyser
//               ├─► key analyser (FFT 16384)
//               └─► onset worklet (BPM / beat phase)
//   metronome clicks ─► metro gain ─► speakers (not affected by EQ)

const { detectKey, chromaFromSpectrum, detectTempo, median } = self.StemAnalysis;

const EQ_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const X_LOW = 200;
const X_HIGH = 5000;
const ONSET_SECONDS = 10;

let ctx = null;
let stream = null;
let g = {};
let tabInfo = null;
let settings = null;
let timers = [];

// analysis state
let onset = { t: [], v: [], dt: 512 / 48000 };
let tempo = { bpm: 0, conf: 0, hist: [] };
let chromaAcc = new Float64Array(12);
let keyRes = null;
let keyBuf = null;
let lastLoud = 0;

// metronome state
let grid = { t0: 0, period: 0.5 };
let lastClick = -1;

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'offscreen') return;
  switch (msg.type) {
    case 'start':
      start(msg.streamId, msg.settings, msg.tab)
        .then(() => sendResponse({ ok: true }))
        .catch((e) => { stop(); sendResponse({ ok: false, error: String(e && e.message || e) }); });
      return true;
    case 'stop':
      stop();
      sendResponse({ ok: true });
      break;
    case 'set':
      apply(msg.settings);
      sendResponse({ ok: true });
      break;
    case 'tap':
      if (ctx) {
        // user taps on what they *hear*; shift back by output latency to land on the graph clock
        grid.t0 = ctx.currentTime - (ctx.outputLatency || 0) - (ctx.baseLatency || 0);
        lastClick = -1;
      }
      sendResponse({ ok: true });
      break;
    case 'reset':
      resetAnalysis();
      sendResponse({ ok: true });
      break;
    case 'status':
      sendResponse(getStatus());
      break;
  }
});

async function start(streamId, s, tab) {
  stop();
  tabInfo = tab;
  settings = s;
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false,
  });
  ctx = new AudioContext({ latencyHint: 'interactive' });
  await ctx.audioWorklet.addModule('worklet.js');
  build();
  resetAnalysis();
  apply(s);
  stream.getAudioTracks()[0].addEventListener('ended', stop);
  timers.push(setInterval(keyTick, 200));
  timers.push(setInterval(tempoTick, 1000));
  timers.push(setInterval(metroTick, 25));
  chrome.runtime.sendMessage({ target: 'bg', type: 'live' }).catch(() => {});
}

function stop() {
  timers.forEach(clearInterval);
  timers = [];
  if (stream) stream.getTracks().forEach((t) => t.stop());
  if (ctx) ctx.close().catch(() => {});
  const wasLive = !!ctx;
  stream = null;
  ctx = null;
  g = {};
  tabInfo = null;
  if (wasLive) chrome.runtime.sendMessage({ target: 'bg', type: 'ended' }).catch(() => {});
}

function build() {
  const src = ctx.createMediaStreamSource(stream);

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

  // --- Analysis taps (pre-processing, so detection ignores your mix) ---
  g.keyAn = ctx.createAnalyser();
  g.keyAn.fftSize = 16384;
  g.keyAn.smoothingTimeConstant = 0;
  src.connect(g.keyAn);

  g.onset = new AudioWorkletNode(ctx, 'onset', { numberOfInputs: 1, numberOfOutputs: 1 });
  g.onset.port.onmessage = (e) => onOnset(e.data);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  src.connect(g.onset).connect(sink).connect(ctx.destination);

  // --- Band split (Linkwitz-Riley style 24 dB/oct crossovers) ---
  const low = chain(filt('lowpass', X_LOW), filt('lowpass', X_LOW));
  const mid = chain(filt('highpass', X_LOW), filt('highpass', X_LOW), filt('lowpass', X_HIGH), filt('lowpass', X_HIGH));
  const high = chain(filt('highpass', X_HIGH), filt('highpass', X_HIGH));
  src.connect(low[0]);
  src.connect(mid[0]);
  src.connect(high[0]);

  g.bass = ctx.createGain();
  g.high = ctx.createGain();
  low[low.length - 1].connect(g.bass);
  high[high.length - 1].connect(g.high);

  // --- Mid band → Mid/Side: centre (vocals) vs stereo sides (guitars, keys, pads) ---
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
  g.vocals.connect(outL); g.vocals.connect(outR);  // L = M+S
  g.inst.connect(outL); g.inst.connect(inv); inv.connect(outR); // R = M-S
  const merge = ctx.createChannelMerger(2);
  outL.connect(merge, 0, 0);
  outR.connect(merge, 0, 1);

  const stems = ctx.createGain();
  g.bass.connect(stems);
  merge.connect(stems);
  g.high.connect(stems);

  // --- 10-band graphic EQ ---
  g.eq = EQ_FREQS.map((f, i) => {
    const b = ctx.createBiquadFilter();
    b.type = i === 0 ? 'lowshelf' : i === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
    b.frequency.value = f;
    b.Q.value = 1.1;
    b.gain.value = 0;
    return b;
  });
  chain(stems, ...g.eq);

  // --- Pitch shift (transpose) ---
  g.pitch = new AudioWorkletNode(ctx, 'pitch', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
  g.eq[g.eq.length - 1].connect(g.pitch);

  g.master = ctx.createGain();
  g.pitch.connect(g.master);
  g.master.connect(ctx.destination);

  g.outAn = ctx.createAnalyser();
  g.outAn.fftSize = 4096;
  g.outAn.smoothingTimeConstant = 0.75;
  g.master.connect(g.outAn);

  // --- Metronome bus ---
  g.metro = ctx.createGain();
  g.metro.connect(ctx.destination);
}

function apply(s) {
  if (s) settings = s;
  if (!ctx || !settings) return;
  const T = ctx.currentTime;
  const set = (p, v) => p.setTargetAtTime(v, T, 0.03);
  const anySolo = Object.values(settings.solo).some(Boolean);
  for (const k of ['vocals', 'inst', 'bass', 'high']) {
    let v = settings.stems[k];
    if (settings.mute[k] || (anySolo && !settings.solo[k])) v = 0;
    set(g[k].gain, v);
  }
  g.eq.forEach((f, i) => set(f.gain, settings.eqOn ? settings.eq[i] : 0));
  set(g.master.gain, settings.master);
  set(g.metro.gain, settings.metro.vol);
  const p = settings.pitch || { semi: 0, cents: 0 };
  g.pitch.parameters.get('ratio').setValueAtTime(Math.pow(2, (p.semi + p.cents / 100) / 12), T);
  grid.period = 60 / effectiveBpm();
}

function effectiveBpm() {
  const m = settings.metro;
  if (m.auto && tempo.bpm) return tempo.bpm * (m.mult || 1);
  return m.bpm;
}

// ---------------- Metronome ----------------
function metroTick() {
  if (!ctx || !settings || !settings.metro.on) { lastClick = -1; return; }
  const now = ctx.currentTime;
  const horizon = now + 0.15;
  const P = grid.period;
  const from = Math.max(now + 0.005, lastClick + P * 0.6);
  let n = Math.ceil((from - grid.t0) / P);
  let t = grid.t0 + n * P;
  const beats = settings.metro.beats || 4;
  while (t < horizon) {
    click(t, beats > 1 && ((n % beats) + beats) % beats === 0);
    lastClick = t;
    n++;
    t = grid.t0 + n * P;
  }
}

function click(t, accent) {
  const o = ctx.createOscillator();
  const e = ctx.createGain();
  o.type = 'triangle';
  o.frequency.value = accent ? 1800 : 1250;
  e.gain.setValueAtTime(0.0001, t);
  e.gain.exponentialRampToValueAtTime(accent ? 1 : 0.6, t + 0.002);
  e.gain.exponentialRampToValueAtTime(0.0001, t + 0.07);
  o.connect(e).connect(g.metro);
  o.start(t);
  o.stop(t + 0.09);
}

// ---------------- BPM / beat tracking ----------------
function onOnset(d) {
  onset.dt = d.dt;
  for (let i = 0; i < d.v.length; i++) {
    onset.t.push(d.t + i * d.dt);
    onset.v.push(d.v[i]);
  }
  const max = Math.round(ONSET_SECONDS / d.dt);
  if (onset.v.length > max) {
    onset.v.splice(0, onset.v.length - max);
    onset.t.splice(0, onset.t.length - max);
  }
  // A gap of silence (song change, ad, pause) → start detection fresh.
  if (d.energy > 1e-6) {
    if (lastLoud && d.t - lastLoud > 2.5) resetAnalysis();
    lastLoud = d.t;
  }
}

function tempoTick() {
  if (!ctx) return;
  const r = detectTempo(onset.v, onset.dt);
  if (!r || r.conf < 0.08) return;
  tempo.hist.push(r.bpm);
  if (tempo.hist.length > 7) tempo.hist.shift();
  tempo.bpm = median(tempo.hist);
  tempo.conf = tempo.conf ? 0.7 * tempo.conf + 0.3 * r.conf : r.conf;
  if (settings && settings.metro.auto) {
    const N = onset.t.length;
    const beatTime = onset.t[N - 1 - r.phaseFrames];
    if (beatTime !== undefined) grid.t0 = beatTime;
    grid.period = 60 / effectiveBpm();
  }
}

// ---------------- Key detection ----------------
function keyTick() {
  if (!ctx) return;
  const an = g.keyAn;
  if (!keyBuf || keyBuf.length !== an.frequencyBinCount) keyBuf = new Float32Array(an.frequencyBinCount);
  an.getFloatFrequencyData(keyBuf);
  const c = chromaFromSpectrum(keyBuf, ctx.sampleRate / an.fftSize);
  if (!c) return;
  for (let k = 0; k < 12; k++) chromaAcc[k] = chromaAcc[k] * 0.985 + c[k];
  const ranked = detectKey(chromaAcc);
  keyRes = { best: ranked[0], alt: ranked[1] };
}

function resetAnalysis() {
  onset.t = [];
  onset.v = [];
  tempo = { bpm: 0, conf: 0, hist: [] };
  chromaAcc = new Float64Array(12);
  keyRes = null;
}

// ---------------- Status for the popup ----------------
let specBuf = null;
function spectrumBands(n = 48) {
  const an = g.outAn;
  if (!specBuf || specBuf.length !== an.frequencyBinCount) specBuf = new Uint8Array(an.frequencyBinCount);
  an.getByteFrequencyData(specBuf);
  const binHz = ctx.sampleRate / an.fftSize;
  const out = new Array(n);
  const f0 = 25, f1 = 18000;
  for (let b = 0; b < n; b++) {
    const lo = f0 * Math.pow(f1 / f0, b / n);
    const hi = f0 * Math.pow(f1 / f0, (b + 1) / n);
    let i0 = Math.floor(lo / binHz), i1 = Math.max(i0 + 1, Math.ceil(hi / binHz));
    let m = 0;
    for (let i = i0; i < i1 && i < specBuf.length; i++) m = Math.max(m, specBuf[i]);
    out[b] = m;
  }
  return out;
}

function getStatus() {
  if (!ctx) return { active: false };
  const max = Math.max(...chromaAcc) || 1;
  const now = ctx.currentTime;
  const hasGrid = settings.metro.on || tempo.bpm > 0;
  return {
    active: true,
    tab: tabInfo,
    bpm: tempo.bpm ? tempo.bpm * (settings.metro.mult || 1) : 0,
    bpmConf: tempo.conf,
    metroBpm: effectiveBpm(),
    beat: hasGrid ? Math.floor((now - grid.t0) / grid.period + 0.02) : null,
    key: keyRes && { name: keyRes.best.name, short: keyRes.best.short, camelot: keyRes.best.camelot, conf: keyRes.best.score },
    alt: keyRes && { name: keyRes.alt.name, camelot: keyRes.alt.camelot },
    chroma: Array.from(chromaAcc, (x) => x / max),
    spectrum: spectrumBands(),
  };
}
