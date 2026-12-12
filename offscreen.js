// LazyMusician audio engine. Lives in an offscreen document so processing continues after the popup closes.
//
// Graph:
//   tab stream ─┬─► mixing graph (graph.js: stems, EQ, pitch) ─► master ─► speakers + spectrum analyser
//               ├─► key analyser (FFT 16384)
//               └─► onset worklet (BPM / beat phase)
//   metronome clicks ─► metro gain ─► speakers (not affected by EQ)

const { createKeyAccumulator, detectTempo, median } = self.StemAnalysis;

// Bump together with ENGINE_BUILD in popup.js whenever the popup<->engine messages change.
// The popup restarts an engine whose build doesn't match (e.g. files updated without a reload).
const ENGINE_BUILD = 5;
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
const keyAcc = createKeyAccumulator({ group: 3, maxFrames: 100 });
let keyTicks = 0;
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
    case 'recStart':
      try { sendResponse(recStart(msg.which)); }
      catch (e) { rec = null; sendResponse({ ok: false, error: 'Recorder error: ' + (e && e.message || e) }); }
      break;
    case 'recStop':
      recStop();
      sendResponse({ ok: true });
      break;
    case 'deleteTake': {
      const i = takes.findIndex((t) => t.id === msg.id);
      if (i >= 0) {
        takes[i].files.forEach((f) => URL.revokeObjectURL(f.url));
        takes.splice(i, 1);
      }
      sendResponse({ ok: true });
      break;
    }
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
  await LMGraph.loadWorklets(ctx);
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
  if (rec) finishRec(); // tab closed mid-recording: keep what was captured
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

  // --- Analysis taps (pre-processing, so detection ignores your mix) ---
  g.keyAn = ctx.createAnalyser();
  g.keyAn.fftSize = 16384;
  g.keyAn.smoothingTimeConstant = 0;
  src.connect(g.keyAn);

  g.onset = new AudioWorkletNode(ctx, 'onset', { numberOfInputs: 1, numberOfOutputs: 1 });
  g.onset.port.onmessage = (e) => onOnset(e.data);
  g.sink = ctx.createGain(); // silent output that keeps analysis/record nodes running
  g.sink.gain.value = 0;
  g.sink.connect(ctx.destination);
  src.connect(g.onset).connect(g.sink);

  // --- Stem split, EQ, pitch and master (shared with instant export) ---
  Object.assign(g, LMGraph.buildMixGraph(ctx, src));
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
  LMGraph.applyMix(ctx, g, settings);
  g.metro.gain.setTargetAtTime(settings.metro.vol, ctx.currentTime, 0.03);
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
    if (beatTime !== undefined) grid.t0 = beatTime + (g.latency || 0); // music is heard after the separator's delay
    grid.period = 60 / effectiveBpm();
  }
}

// ---------------- Key, chord & tuner ----------------
// 200 ms FFT frames, merged 3 at a time into harmony frames; key judged over the last ~60 s.
function keyTick() {
  if (!ctx) return;
  const an = g.keyAn;
  if (!keyBuf || keyBuf.length !== an.frequencyBinCount) keyBuf = new Float32Array(an.frequencyBinCount);
  an.getFloatFrequencyData(keyBuf);
  keyAcc.add(keyBuf, ctx.sampleRate / an.fftSize);
  if (++keyTicks % 3 === 0 && keyAcc.frames() >= 5) {
    const ranked = keyAcc.result();
    keyRes = ranked.length ? { best: ranked[0], alt: ranked[1] } : null;
  }
}

function resetAnalysis() {
  onset.t = [];
  onset.v = [];
  tempo = { bpm: 0, conf: 0, hist: [] };
  keyAcc.reset();
  keyRes = null;
}

// ---------------- Record & export ----------------
// Records in real time (the tab only plays at normal speed), then builds one WAV per track.
const REC_LABELS = { master: 'Master', vocals: 'Vocals', drums: 'Drums', bass: 'Bass', inst: 'Other' };
const MAX_REC_MS = 20 * 60 * 1000;
let rec = null;
let takes = [];
let takeId = 0;

function recStart(which) {
  if (!ctx) return { ok: false, error: 'Press Start first.' };
  if (rec) return { ok: false, error: 'Already recording.' };
  which = (which || []).filter((k) => g.taps[k]);
  if (!which.length) return { ok: false, error: 'Pick at least one track to record.' };
  const at = ctx.currentTime + 0.05;
  rec = { name: (tabInfo && tabInfo.title) || 'Recording', started: Date.now(), sr: ctx.sampleRate, tracks: {} };
  for (const k of which) {
    const node = new AudioWorkletNode(ctx, 'recorder', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
    });
    const t = { node, chunks: [], bytes: 0, done: false };
    node.port.onmessage = (e) => {
      if (e.data && e.data.done) { t.done = true; maybeFinishRec(); }
      else { t.chunks.push(e.data); t.bytes += e.data.byteLength; }
    };
    g.taps[k].connect(node);
    node.connect(g.sink);
    node.port.postMessage({ cmd: 'start', at });
    rec.tracks[k] = t;
  }
  rec.limit = setTimeout(recStop, MAX_REC_MS);
  return { ok: true };
}

function recStop() {
  if (!rec || rec.stopping || !ctx) return;
  rec.stopping = true;
  clearTimeout(rec.limit);
  const at = ctx.currentTime;
  for (const t of Object.values(rec.tracks)) t.node.port.postMessage({ cmd: 'stop', at });
  rec.fallback = setTimeout(finishRec, 2000);
}

function maybeFinishRec() {
  if (rec && Object.values(rec.tracks).every((t) => t.done)) finishRec();
}

function finishRec() {
  if (!rec) return;
  const r = rec;
  rec = null;
  clearTimeout(r.limit);
  clearTimeout(r.fallback);
  const files = [];
  let seconds = 0;
  for (const [k, t] of Object.entries(r.tracks)) {
    try { t.node.disconnect(); } catch {}
    t.node.port.onmessage = null;
    if (!t.bytes) continue;
    const blob = wavBlob(t.chunks, r.sr, 2);
    seconds = Math.max(seconds, t.bytes / (4 * r.sr));
    files.push({ key: k, label: REC_LABELS[k], url: URL.createObjectURL(blob), bytes: blob.size });
  }
  if (!files.length) return;
  const take = { id: ++takeId, name: r.name, seconds, date: Date.now(), files };
  takes.unshift(take);
  // Save without needing the popup open (it is usually closed when a song ends).
  if (!settings || !settings.rec || settings.rec.autosave !== false) {
    chrome.runtime.sendMessage({
      target: 'bg',
      type: 'download',
      name: take.name,
      live: !!stream,
      files: files.map(({ url, label }) => ({ url, label })),
    }).catch(() => {});
  }
}

function wavBlob(chunks, sampleRate, channels) {
  const dataLen = chunks.reduce((n, c) => n + c.byteLength, 0);
  const h = new DataView(new ArrayBuffer(44));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); h.setUint32(4, 36 + dataLen, true); str(8, 'WAVE');
  str(12, 'fmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, channels, true);
  h.setUint32(24, sampleRate, true); h.setUint32(28, sampleRate * channels * 2, true);
  h.setUint16(32, channels * 2, true); h.setUint16(34, 16, true);
  str(36, 'data'); h.setUint32(40, dataLen, true);
  return new Blob([h.buffer, ...chunks], { type: 'audio/wav' });
}

function recStatus() {
  return {
    rec: rec && { seconds: (Date.now() - rec.started) / 1000, tracks: Object.keys(rec.tracks), stopping: !!rec.stopping },
    takes: takes.map((t) => ({ id: t.id, name: t.name, seconds: t.seconds, date: t.date, files: t.files.map(({ key, label, url, bytes }) => ({ key, label, url, bytes })) })),
  };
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
  if (!ctx) return { active: false, build: ENGINE_BUILD, ...recStatus() };
  const chroma = keyAcc.chroma();
  const max = Math.max(...chroma) || 1;
  const heard = keyAcc.now(), tun = keyAcc.tuning();
  const now = ctx.currentTime;
  const hasGrid = settings.metro.on || tempo.bpm > 0;
  return {
    active: true,
    build: ENGINE_BUILD,
    tab: tabInfo,
    bpm: tempo.bpm ? tempo.bpm * (settings.metro.mult || 1) : 0,
    bpmConf: tempo.conf,
    metroBpm: effectiveBpm(),
    beat: hasGrid ? Math.floor((now - grid.t0) / grid.period + 0.02) : null,
    key: keyRes && { pc: keyRes.best.pc, minor: keyRes.best.minor, name: keyRes.best.name, short: keyRes.best.short, camelot: keyRes.best.camelot, conf: keyRes.best.confidence },
    alt: keyRes && { name: keyRes.alt.name, short: keyRes.alt.short, camelot: keyRes.alt.camelot },
    chroma: Array.from(chroma, (x) => x / max),
    tuner: { note: heard.note, chord: heard.chord, refCents: tun.cents, refConf: tun.conf },
    spectrum: spectrumBands(),
    ...recStatus(),
  };
}
