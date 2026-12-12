// Instant export: decode a song file and render the master + stems with an OfflineAudioContext,
// which runs much faster than real time. Uses the same mixing graph as live mode (graph.js).
const $ = (s) => document.querySelector(s);

// Inside the side panel's Export page: hide the page header and report our height to the parent.
if (new URLSearchParams(location.search).has('embed')) {
  document.documentElement.classList.add('embed');
  const report = () => parent.postMessage({ lmExportHeight: document.documentElement.scrollHeight }, '*');
  new ResizeObserver(report).observe(document.documentElement);
  addEventListener('load', report);
}
const { createKeyAccumulator, detectTempo } = self.StemAnalysis;

const TRACKS = [
  { k: 'master', label: 'Master', name: 'Master' },
  { k: 'vocals', label: 'Vocals', name: 'Vocals' },
  { k: 'drums', label: 'Drums', name: 'Drums' },
  { k: 'bass', label: 'Bass', name: 'Bass' },
  { k: 'inst', label: 'Other', name: 'Other' },
];
const DEFAULTS = {
  master: 1,
  stems: { vocals: 1, drums: 1, bass: 1, inst: 1 },
  mute: { vocals: false, drums: false, bass: false, inst: false },
  solo: { vocals: false, drums: false, bass: false, inst: false },
  isolation: 0.6,
  eqOn: true,
  eq: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  pitch: { semi: 0, cents: 0 },
  speed: 1,
  rec: { master: true, vocals: false, drums: false, bass: false, inst: false, autosave: true },
  exp: { useMix: true, stemsFx: false },
};
const FLAT = { ...DEFAULTS, eqOn: false };

let S = structuredClone(DEFAULTS);
let queue = Promise.resolve();

// ---------------- settings ----------------
async function loadSettings() {
  const stored = (await chrome.storage.local.get('settings')).settings || {};
  S = structuredClone(DEFAULTS);
  for (const k of Object.keys(stored)) {
    S[k] = typeof DEFAULTS[k] === 'object' && !Array.isArray(DEFAULTS[k]) ? { ...DEFAULTS[k], ...stored[k] } : stored[k];
  }
  render();
}
function save() {
  chrome.storage.local.get('settings').then(({ settings }) => {
    chrome.storage.local.set({ settings: { ...(settings || {}), rec: S.rec, exp: S.exp } });
  });
  render();
}

function mixSummary() {
  const parts = [];
  const anySolo = Object.values(S.solo).some(Boolean);
  for (const t of TRACKS.slice(1)) {
    let v = S.stems[t.k];
    if (S.mute[t.k] || (anySolo && !S.solo[t.k])) v = 0;
    if (Math.abs(v - 1) > 0.001) parts.push(`${t.name} ${Math.round(v * 100)}%`);
  }
  if (S.eqOn && S.eq.some((x) => x)) parts.push('EQ on');
  if (S.pitch.semi || S.pitch.cents) parts.push(`Transpose ${S.pitch.semi > 0 ? '+' : ''}${S.pitch.semi}${S.pitch.cents ? ` (${S.pitch.cents > 0 ? '+' : ''}${S.pitch.cents}¢)` : ''}`);
  if (S.speed !== 1) parts.push(`Speed ${S.speed}×`);
  if (S.master !== 1) parts.push(`Volume ${Math.round(S.master * 100)}%`);
  return parts.length ? parts.join(' · ') : 'No changes yet: the master will sound like the original.';
}

function render() {
  document.querySelectorAll('#pick button').forEach((b) => b.classList.toggle('on', !!S.rec[b.dataset.k]));
  $('#useMix').checked = S.exp.useMix;
  $('#stemsFx').checked = S.exp.stemsFx;
  $('#mixSummary').textContent = S.exp.useMix ? mixSummary() : 'Master will be the original song.';
}

function showError(m) { const el = $('#error'); el.hidden = !m; el.textContent = m; }

// ---------------- audio helpers ----------------
async function decode(file) {
  const data = await file.arrayBuffer();
  const tmp = new OfflineAudioContext(2, 1, 44100);
  const buf = await tmp.decodeAudioData(data);
  if (buf.numberOfChannels >= 2) return buf;
  // mono file → stereo, so the centre/sides split works
  const st = new AudioBuffer({ numberOfChannels: 2, length: buf.length, sampleRate: buf.sampleRate });
  st.copyToChannel(buf.getChannelData(0), 0);
  st.copyToChannel(buf.getChannelData(0), 1);
  return st;
}

/** Render one track. Returns an AudioBuffer. */
// Settings for one exported track: playback speed and pitch-shifter ratio.
function trackFx(key) {
  const fx = key === 'master' ? S.exp.useMix : S.exp.stemsFx;
  const speed = fx ? S.speed || 1 : 1;
  const pitch = fx ? LMGraph.pitchRatio(S) : 1;
  return { speed, ratio: pitch / speed }; // playbackRate changes speed AND pitch; the shifter undoes the pitch part
}

/**
 * Render several tracks that share the same speed/pitch in ONE pass, so the song is separated once.
 * Each track goes to its own pair of channels of a multichannel OfflineAudioContext.
 * @returns {Object<string, AudioBuffer>} key → stereo buffer
 */
async function renderGroup(buffer, keys, { speed, ratio }, onProgress) {
  const sr = buffer.sampleRate;
  const outLen = Math.ceil(buffer.length / speed) + Math.round(sr * 0.1);
  const ctx = new OfflineAudioContext(2 * keys.length, outLen + 4096, sr); // + room for the separator's delay
  await LMGraph.loadWorklets(ctx);

  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.playbackRate.value = speed;
  const g = LMGraph.buildMixGraph(ctx, src, { strength: S.isolation });
  const mixSettings = keys.includes('master') && S.exp.useMix ? S : { ...FLAT, isolation: S.isolation };
  LMGraph.applyMix(ctx, g, mixSettings, { smooth: false, ratioOverride: ratio });

  const merge = ctx.createChannelMerger(2 * keys.length);
  keys.forEach((key, i) => {
    let out = g.taps[key];
    if (key !== 'master' && Math.abs(ratio - 1) > 1e-4) {
      const ps = new AudioWorkletNode(ctx, 'pitch', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
      ps.parameters.get('ratio').setValueAtTime(ratio, 0);
      out.connect(ps);
      out = ps;
    }
    const split = ctx.createChannelSplitter(2);
    out.connect(split);
    split.connect(merge, 0, 2 * i);
    split.connect(merge, 1, 2 * i + 1);
  });
  merge.connect(ctx.destination);
  src.start(0);

  const steps = 20, length = ctx.length;
  for (let i = 1; i < steps; i++) {
    const t = (Math.floor((length * i) / steps / 128) * 128) / sr;
    ctx.suspend(t).then(() => { onProgress(i / steps); ctx.resume(); });
  }
  const out = await ctx.startRendering();
  // drop the separator's delay so every file starts exactly with the song
  const skip = Math.round(g.latency * sr), res = {};
  keys.forEach((key, i) => {
    const b = new AudioBuffer({ numberOfChannels: 2, length: outLen, sampleRate: sr });
    for (let c = 0; c < 2; c++) b.copyToChannel(out.getChannelData(2 * i + c).subarray(skip, skip + outLen), c);
    res[key] = b;
  });
  return res;
}

function wavBlob(buf) {
  const ch = buf.numberOfChannels, n = buf.length;
  const data = new Int16Array(n * ch);
  const chans = Array.from({ length: ch }, (_, c) => buf.getChannelData(c));
  for (let i = 0, j = 0; i < n; i++) {
    for (let c = 0; c < ch; c++, j++) {
      const x = Math.max(-1, Math.min(1, chans[c][i]));
      data[j] = x < 0 ? x * 0x8000 : x * 0x7fff;
    }
  }
  const h = new DataView(new ArrayBuffer(44));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); h.setUint32(4, 36 + data.byteLength, true); str(8, 'WAVE');
  str(12, 'fmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, ch, true);
  h.setUint32(24, buf.sampleRate, true); h.setUint32(28, buf.sampleRate * ch * 2, true);
  h.setUint16(32, ch * 2, true); h.setUint16(34, 16, true);
  str(36, 'data'); h.setUint32(40, data.byteLength, true);
  return new Blob([h.buffer, data.buffer], { type: 'audio/wav' });
}

// ---------------- key & BPM of the whole file ----------------
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

function analyse(buffer) {
  const sr = buffer.sampleRate, n = buffer.length;
  const L = buffer.getChannelData(0), R = buffer.getChannelData(1);
  // Key: chord-aware detector over ~400 spectra spread across the song
  const N = 16384, win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const acc = createKeyAccumulator();
  const frames = Math.min(400, Math.floor(n / N));
  const re = new Float64Array(N), im = new Float64Array(N), db = new Float32Array(N / 2);
  for (let f = 0; f < frames; f++) {
    const off = Math.floor((f * (n - N)) / Math.max(1, frames - 1));
    for (let i = 0; i < N; i++) { re[i] = 0.5 * (L[off + i] + R[off + i]) * win[i]; im[i] = 0; }
    fft(re, im);
    for (let i = 0; i < N / 2; i++) db[i] = 10 * Math.log10((re[i] * re[i] + im[i] * im[i]) / (N * N) + 1e-20);
    acc.add(db, sr / N);
  }
  const ranked = acc.result();
  const key = ranked.length ? ranked[0] : null;
  const tuning = acc.tuning();

  // BPM: same onset envelope as the live worklet, over the middle 60 s of the song
  const hop = 512, aLow = 1 - Math.exp((-2 * Math.PI * 150) / sr), aHigh = 1 - Math.exp((-2 * Math.PI * 4000) / sr);
  const start = Math.max(0, Math.floor(n / 2 - 30 * sr)), end = Math.min(n, start + 60 * sr);
  let lpL = 0, lpH = 0, e = [0, 0, 0], prev = [0, 0, 0], cnt = 0;
  const env = [];
  for (let i = start; i < end; i++) {
    const x = 0.5 * (L[i] + R[i]);
    lpL += aLow * (x - lpL); lpH += aHigh * (x - lpH);
    const lo = lpL, hi = x - lpH, mi = lpH - lpL;
    e[0] += lo * lo; e[1] += mi * mi; e[2] += hi * hi;
    if (++cnt === hop) {
      const c = e.map((v) => Math.log1p((1000 * v) / hop));
      env.push(1.5 * Math.max(0, c[0] - prev[0]) + Math.max(0, c[1] - prev[1]) + 0.7 * Math.max(0, c[2] - prev[2]));
      prev = c; e = [0, 0, 0]; cnt = 0;
    }
  }
  const tempo = detectTempo(env, hop / sr);
  return { key, bpm: tempo ? tempo.bpm : 0, tuning: tuning.conf > 0.25 ? tuning.cents : null };
}

// ---------------- jobs ----------------
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const fmtSize = (b) => (b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.round(b / 1e3) + ' KB');
const baseName = (f) =>
  f.name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|~]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[. ]+$/, '') || 'Song';

function download(name, label, url, ext = 'wav') {
  return chrome.downloads
    .download({ url, filename: `LazyMusician/${name} - ${label}.${ext}` })
    .catch((e) => showError('Download failed: ' + (e.message || e)));
}

// Pack every track of a job into one ZIP (built on first click, then reused).
async function downloadZip(name, results, btn) {
  if (!results.zipUrl) {
    const label = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = 'Making ZIP…';
    try {
      const zip = await LMZip.makeZip(results.map((r) => ({ name: `${name} - ${r.label}.wav`, blob: r.blob })));
      results.zipUrl = URL.createObjectURL(zip);
      results.zipSize = zip.size;
    } catch (e) {
      showError('Could not make the ZIP: ' + (e.message || e));
      btn.innerHTML = label; btn.disabled = false;
      return;
    }
    btn.disabled = false;
    btn.innerHTML = `Download all (ZIP)<small>${fmtSize(results.zipSize)}</small>`;
  }
  download(name, 'Stems', results.zipUrl, 'zip');
}

function addJob(file) {
  const el = document.createElement('div');
  el.className = 'job';
  el.innerHTML = `<div class="top"><b></b><small class="dur"></small></div>
    <div class="info"></div><div class="bar"><i></i></div><div class="status">Waiting…</div><div class="files"></div>`;
  el.querySelector('b').textContent = file.name;
  $('#jobs').prepend(el);
  queue = queue.then(() => runJob(file, el));
}

async function runJob(file, el) {
  const status = el.querySelector('.status');
  const bar = el.querySelector('.bar i');
  const which = TRACKS.filter((t) => S.rec[t.k]);
  if (!which.length) { status.textContent = 'Pick at least one track to export.'; status.classList.add('err'); return; }
  const t0 = performance.now();
  try {
    status.textContent = 'Reading file…';
    const buffer = await decode(file);
    el.querySelector('.dur').textContent = fmtTime(buffer.duration);

    status.textContent = 'Detecting key & BPM…';
    await new Promise((r) => setTimeout(r, 0));
    const a = analyse(buffer);
    el.querySelector('.info').textContent =
      [a.key && `Key ${a.key.name} (${a.key.camelot})`, a.bpm && `${Math.round(a.bpm)} BPM`, a.tuning != null && (Math.abs(a.tuning) < 3 ? 'Tuned to A440' : `Tuned A = ${(440 * Math.pow(2, a.tuning / 1200)).toFixed(1)} Hz`)].filter(Boolean).join(' · ');

    const name = baseName(file);
    // group tracks that share speed/pitch, so the song is separated once per group (usually once)
    const groups = new Map();
    for (const t of which) {
      const fx = trackFx(t.k), id = fx.speed + '|' + fx.ratio.toFixed(6);
      if (!groups.has(id)) groups.set(id, { fx, keys: [] });
      groups.get(id).keys.push(t.k);
    }
    const rendered = {};
    let gi = 0;
    for (const { fx, keys } of groups.values()) {
      status.textContent = `Separating and rendering${groups.size > 1 ? ` (pass ${gi + 1}/${groups.size})` : ''}…`;
      const n = gi;
      Object.assign(rendered, await renderGroup(buffer, keys, fx, (p) => { bar.style.width = ((n + p) / groups.size) * 100 + '%'; }));
      gi++;
    }
    status.textContent = 'Writing files…';
    await new Promise((r) => setTimeout(r, 0));
    const results = which.map((t) => {
      const blob = wavBlob(rendered[t.k]);
      return { label: t.label, blob, url: URL.createObjectURL(blob), bytes: blob.size };
    });
    bar.style.width = '100%';
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    status.textContent = `Done in ${secs} s. Choose what to download:`;

    const files = el.querySelector('.files');
    if (results.length > 1) {
      const all = document.createElement('button');
      all.className = 'all';
      all.innerHTML = `Download all (ZIP)<small>${fmtSize(results.reduce((n, r) => n + r.bytes, 0))}</small>`;
      all.onclick = () => downloadZip(name, results, all);
      files.appendChild(all);
    }
    for (const r of results) {
      const b = document.createElement('button');
      b.className = 'pill';
      b.innerHTML = `${r.label}<small>${fmtSize(r.bytes)}</small>`;
      b.title = `Download ${r.label} as WAV`;
      b.onclick = () => download(name, r.label, r.url);
      files.appendChild(b);
    }
    // nothing is saved until the user picks: one ZIP, or single tracks
  } catch (e) {
    status.textContent = /decod|EncodingError|unable/i.test(String(e))
      ? 'Could not read this file. Try MP3, WAV, M4A, FLAC or OGG.'
      : 'Export failed: ' + (e.message || e);
    status.classList.add('err');
  }
}

// ---------------- init ----------------
(function init() {
  const pick = $('#pick');
  for (const t of TRACKS) {
    const b = document.createElement('button');
    b.className = 'ghost';
    b.dataset.k = t.k;
    b.textContent = t.name;
    b.onclick = () => { S.rec[t.k] = !S.rec[t.k]; save(); };
    pick.appendChild(b);
  }
  const all = document.createElement('button');
  all.className = 'ghost';
  all.textContent = 'All';
  all.onclick = () => { const on = !TRACKS.every((t) => S.rec[t.k]); TRACKS.forEach((t) => (S.rec[t.k] = on)); save(); };
  pick.appendChild(all);

  $('#useMix').onchange = (e) => { S.exp.useMix = e.target.checked; save(); };
  $('#stemsFx').onchange = (e) => { S.exp.stemsFx = e.target.checked; save(); };

  const input = $('#file'), drop = $('#drop');
  input.onchange = () => { [...input.files].forEach(addJob); input.value = ''; };
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    [...e.dataTransfer.files].filter((f) => f.type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|flac|ogg|opus|webm)$/i.test(f.name)).forEach(addJob);
  });
  // let users drop anywhere on the page without the browser opening the file
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  chrome.storage.onChanged.addListener((c) => { if (c.settings) loadSettings(); });
  loadSettings();
})();
