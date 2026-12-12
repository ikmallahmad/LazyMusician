const $ = (s) => document.querySelector(s);

// Side-panel app: navigation, dashboard and one page per tool. Talks to the audio engine
// (offscreen.js) by message; the engine keeps running when the panel is closed.
const STEMS = [
  { k: 'vocals', name: 'Vocals', sub: 'lead and backing voices' },
  { k: 'drums', name: 'Drums', sub: 'kick, snare, hats, percussion' },
  { k: 'bass', name: 'Bass', sub: 'bass guitar or synth bass' },
  { k: 'inst', name: 'Other', sub: 'guitars, keys, strings, pads' },
];
const STEM_KEYS = STEMS.map((s) => s.k);
const NOTES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const EQ_LABELS = ['32', '64', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
const EQ_PRESETS = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'Bass boost': [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  'Vocal clarity': [-3, -2, -1, 0, 1, 3, 4, 3, 1, 0],
  'Guitar focus': [-4, -3, -1, 1, 2, 3, 3, 1, -1, -2],
  'Bass practice': [-6, -4, 2, 4, 3, 0, -2, -3, -4, -4],
  Loudness: [5, 4, 2, 0, -1, -1, 0, 2, 4, 5],
  Treble: [0, 0, 0, 0, 0, 0, 2, 4, 5, 6],
};
// Practice presets, named for what a musician wants to do
const full = () => ({ vocals: 1, drums: 1, bass: 1, inst: 1 });
const STEM_PRESETS = {
  'Full mix': () => ({ stems: full(), mute: off(), solo: off() }),
  'Karaoke': () => ({ stems: { ...full(), vocals: 0 }, mute: off(), solo: off() }),
  'Vocals only': () => ({ stems: full(), mute: off(), solo: { ...off(), vocals: true }, isolation: Math.max(S.isolation, 0.8) }),
  'Drumless': () => ({ stems: { ...full(), drums: 0 }, mute: off(), solo: off() }),
  'Bassless': () => ({ stems: { ...full(), bass: 0 }, mute: off(), solo: off() }),
  'Rhythm section': () => ({ stems: full(), mute: off(), solo: { ...off(), drums: true, bass: true } }),
};
function off() { return { vocals: false, drums: false, bass: false, inst: false }; }

const DEFAULTS = {
  master: 1,
  stems: full(),
  isolation: 0.6,
  mute: off(),
  solo: off(),
  eqOn: true,
  eq: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  eqPreset: 'Flat',
  metro: { on: false, auto: true, bpm: 120, mult: 1, vol: 0.6, beats: 4 },
  pitch: { semi: 0, cents: 0 },
  speed: 1,
  rec: { master: true, vocals: false, drums: false, bass: false, inst: false, restart: true },
};
const REC_TRACKS = [
  { k: 'master', name: 'Master' },
  { k: 'vocals', name: 'Vocals' },
  { k: 'drums', name: 'Drums' },
  { k: 'bass', name: 'Bass' },
  { k: 'inst', name: 'Other' },
];
const SPEED_CHIPS = [0.5, 0.75, 0.9, 1, 1.25, 1.5];

let S;            // settings
let tab;          // active tab
let WINDOW_MODE = false; // true when opened in its own window (browsers without a side panel)
let live = false; // engine capturing *this* tab
let engineUp = false;
let lastStatus = null;

// Must match ENGINE_BUILD in offscreen.js.
const ENGINE_BUILD = 6;

// ---------------- messaging ----------------
async function send(msg) {
  try { return await chrome.runtime.sendMessage({ target: 'offscreen', ...msg }); }
  catch { return null; }
}
// Like send(), but always resolves to {ok, error} with the real reason on failure.
async function sendChecked(msg) {
  try {
    const r = await chrome.runtime.sendMessage({ target: 'offscreen', ...msg });
    return r || { ok: false, error: 'The audio engine did not answer. Reload LazyMusician in chrome://extensions and try again.' };
  } catch (e) {
    return { ok: false, error: 'Audio engine not reachable (' + (e.message || e) + ').' };
  }
}

// An engine left running from an older version (files updated without reloading the extension)
// doesn't understand newer messages. Close it so a fresh one starts with the current code.
async function ensureFreshEngine() {
  if (!(await offscreenExists())) return true;
  const st = await send({ type: 'status' });
  if (st && st.build === ENGINE_BUILD) return true;
  try { await chrome.offscreen.closeDocument(); } catch {}
  engineUp = false;
  live = false;
  return false;
}
async function offscreenExists() {
  const c = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return c.length > 0;
}
async function ensureOffscreen() {
  if (await offscreenExists()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Process captured tab audio (EQ, stems, analysis).',
  });
}

let saveT;
function commit() {
  clearTimeout(saveT);
  saveT = setTimeout(() => chrome.storage.local.set({ settings: S }), 150);
  if (engineUp) send({ type: 'set', settings: S });
  renderState();
}

// ---------------- start / stop ----------------
async function toggle() {
  showError('');
  if (live) {
    await send({ type: 'stop' });
    live = false;
    renderWhere(null);
    return;
  }
  await startCapture();
}

// Starts capturing the current tab. Returns true when live.
async function startCapture() {
  showError('');
  try {
    await ensureFreshEngine();
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    await ensureOffscreen();
    engineUp = true;
    const r = await sendChecked({ type: 'start', streamId, settings: S, tab: { id: tab.id, title: tab.title } });
    if (!r.ok) throw new Error(r.error || 'Audio engine did not respond.');
    live = true;
    if (S.speed !== 1) applySpeed();
  } catch (e) {
    const m = String(e.message || e);
    showError(
      /chrome:\/\/|Chrome pages|webstore/i.test(m)
        ? 'Chrome does not allow capturing this page. Open a normal website (YouTube, Spotify Web, SoundCloud…).'
        : /active stream/i.test(m)
        ? 'This tab is already being captured. Press Stop, then Start again.'
        : /not been invoked|activeTab/i.test(m)
        ? 'Chrome needs one click on the LazyMusician icon in the toolbar while you are on this tab. Click it, then press Start.'
        : m
    );
  }
  renderWhere(live ? { tab: { id: tab.id, title: tab.title } } : null);
  return live;
}

function showError(m) { const el = $('#error'); el.hidden = !m; el.textContent = m; }

// ---------------- UI build ----------------
function buildStems() {
  const wrap = $('#stems');
  for (const st of STEMS) {
    const row = document.createElement('div');
    row.className = 'stem';
    row.dataset.k = st.k;
    row.innerHTML = `
      <div class="name">${st.name}<small>${st.sub}</small></div>
      <button class="ghost m" title="Mute">M</button>
      <button class="ghost s" title="Solo">S</button>
      <input type="range" min="0" max="1.5" step="0.01" />
      <output></output>`;
    const [m, s] = row.querySelectorAll('button');
    const r = row.querySelector('input');
    m.onclick = () => { S.mute[st.k] = !S.mute[st.k]; commit(); };
    s.onclick = () => { S.solo[st.k] = !S.solo[st.k]; commit(); };
    r.oninput = () => { S.stems[st.k] = +r.value; commit(); };
    r.ondblclick = () => { S.stems[st.k] = 1; commit(); };
    wrap.appendChild(row);
  }
  const chips = $('#stemPresets');
  for (const name of Object.keys(STEM_PRESETS)) {
    const b = document.createElement('button');
    b.className = 'pill';
    b.textContent = name;
    b.onclick = () => { Object.assign(S, STEM_PRESETS[name]()); if (!S.stems) S.stems = { ...DEFAULTS.stems }; commit(); };
    chips.appendChild(b);
  }
}

function buildEq() {
  const eq = $('#eq');
  EQ_LABELS.forEach((lab, i) => {
    const d = document.createElement('div');
    d.className = 'band';
    d.innerHTML = `<input type="range" min="-12" max="12" step="0.5" title="${lab} Hz"/><span>${lab}</span>`;
    const r = d.querySelector('input');
    r.oninput = () => { S.eq[i] = +r.value; S.eqPreset = 'Custom'; commit(); };
    r.ondblclick = () => { S.eq[i] = 0; S.eqPreset = 'Custom'; commit(); };
    eq.appendChild(d);
  });
  const sel = $('#eqPreset');
  for (const n of [...Object.keys(EQ_PRESETS), 'Custom']) sel.add(new Option(n, n));
  sel.onchange = () => {
    if (EQ_PRESETS[sel.value]) S.eq = [...EQ_PRESETS[sel.value]];
    S.eqPreset = sel.value;
    commit();
  };
  $('#eqOn').onchange = (e) => { S.eqOn = e.target.checked; commit(); };
}

function buildMetro() {
  const setBpm = (v) => { S.metro.bpm = Math.max(30, Math.min(300, Math.round(v * 10) / 10)); };
  $('#metroOn').onchange = (e) => { S.metro.on = e.target.checked; commit(); };
  $('#metroAuto').onchange = (e) => {
    S.metro.auto = e.target.checked;
    if (!S.metro.auto && lastStatus && lastStatus.bpm) setBpm(lastStatus.bpm); // freeze at detected tempo
    commit();
  };
  $('#metroBeats').onchange = (e) => { S.metro.beats = +e.target.value; commit(); };
  $('#metroVol').oninput = (e) => { S.metro.vol = +e.target.value; commit(); };
  $('#bpmDown').onclick = () => { manual(); setBpm(S.metro.bpm - 1); commit(); };
  $('#bpmUp').onclick = () => { manual(); setBpm(S.metro.bpm + 1); commit(); };
  $('#half').onclick = () => {
    if (S.metro.auto) S.metro.mult = Math.max(0.25, (S.metro.mult || 1) / 2); else setBpm(S.metro.bpm / 2);
    commit();
  };
  $('#double').onclick = () => {
    if (S.metro.auto) S.metro.mult = Math.min(4, (S.metro.mult || 1) * 2); else setBpm(S.metro.bpm * 2);
    commit();
  };
  function manual() {
    if (S.metro.auto) {
      S.metro.auto = false;
      if (lastStatus && lastStatus.bpm) S.metro.bpm = Math.round(lastStatus.bpm);
    }
  }

  // Tap tempo: average of recent intervals; each tap also re-aligns the downbeat.
  let taps = [];
  $('#tap').onclick = () => {
    const now = performance.now();
    taps = taps.filter((t) => now - t < 3000);
    taps.push(now);
    if (taps.length >= 2) {
      const iv = [];
      for (let i = 1; i < taps.length; i++) iv.push(taps[i] - taps[i - 1]);
      S.metro.auto = false;
      setBpm(60000 / (iv.reduce((a, b) => a + b) / iv.length));
    }
    commit();
    send({ type: 'tap' });
  };
}

// ---------------- Pitch & speed ----------------
// Runs inside the page: sets playbackRate on every <video>/<audio>, keeps pitch, and
// re-applies when the site starts a new media element (e.g. next YouTube video).
function pageSetRate(rate) {
  window.__stemtabRate = rate;
  const apply = (m) => {
    m.preservesPitch = true;
    if (Math.abs(m.playbackRate - window.__stemtabRate) > 1e-3) m.playbackRate = window.__stemtabRate;
  };
  const media = document.querySelectorAll('video, audio');
  media.forEach(apply);
  if (!window.__stemtabHook) {
    window.__stemtabHook = true;
    const onEv = (e) => {
      if (e.target instanceof HTMLMediaElement && window.__stemtabRate !== 1) apply(e.target);
    };
    document.addEventListener('play', onEv, true);
    document.addEventListener('loadedmetadata', onEv, true);
  }
  return media.length;
}

async function applySpeed() {
  const hint = $('#speedHint');
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: pageSetRate,
      args: [S.speed],
    });
    const found = res.reduce((n, r) => n + (r.result || 0), 0);
    hint.textContent = found
      ? 'Speed keeps the pitch. It controls the video/audio player in this tab.'
      : 'No video/audio player found on this page, so speed can’t be changed here.';
  } catch (e) {
    hint.textContent = 'Speed can’t be changed on this page (' + (e.message || e) + ').';
  }
}

function buildPitch() {
  const setSemi = (v) => { S.pitch.semi = Math.max(-12, Math.min(12, v)); commit(); };
  $('#semiDown').onclick = () => setSemi(S.pitch.semi - 1);
  $('#semiUp').onclick = () => setSemi(S.pitch.semi + 1);
  $('#cents').oninput = (e) => { S.pitch.cents = +e.target.value; commit(); };
  $('#cents').ondblclick = () => { S.pitch.cents = 0; commit(); };
  const setSpeed = (v) => { S.speed = Math.round(v * 100) / 100; commit(); applySpeed(); };
  $('#speed').oninput = (e) => setSpeed(+e.target.value);
  $('#speed').ondblclick = () => setSpeed(1);
  const chips = $('#speedChips');
  for (const v of SPEED_CHIPS) {
    const b = document.createElement('button');
    b.className = 'pill';
    b.dataset.v = v;
    b.textContent = v + '×';
    b.onclick = () => setSpeed(v);
    chips.appendChild(b);
  }
  $('#psReset').onclick = () => {
    S.pitch = { semi: 0, cents: 0 };
    const sp = S.speed !== 1;
    S.speed = 1;
    commit();
    if (sp) applySpeed();
  };
}

function renderPitch() {
  const semi = S.pitch.semi;
  const el = $('#semi');
  el.textContent = (semi > 0 ? '+' : '') + semi;
  el.className = semi > 0 ? 'up' : semi < 0 ? 'down' : '';
  const k = lastStatus && lastStatus.key;
  if (k && semi) {
    const minor = k.short.endsWith('m');
    const pc = NOTES.indexOf(minor ? k.short.slice(0, -1) : k.short);
    $('#newKey').textContent = `${k.short} → ${NOTES[(((pc + semi) % 12) + 12) % 12]}${minor ? 'm' : ''}`;
  } else {
    $('#newKey').textContent = 'semitones';
  }
  $('#cents').value = S.pitch.cents;
  $('#centsOut').textContent = (S.pitch.cents > 0 ? '+' : '') + S.pitch.cents + '¢';
  $('#speed').value = S.speed;
  $('#speedOut').textContent = String(S.speed) + '×';
  document.querySelectorAll('#speedChips button').forEach((b) => b.classList.toggle('on', +b.dataset.v === S.speed));
}

// ---------------- Record & export ----------------
// Runs inside the page. phase 'prep': pause + rewind (so the take starts at 0:00) and stop the
// recording when the song ends. phase 'play': start playback once recording is armed.
function pageRecordHelper(phase, restart, token) {
  const all = [...document.querySelectorAll('video, audio')];
  if (phase === 'play') {
    if (window.__stemtabRecMedia) window.__stemtabRecMedia.play().catch(() => {});
    return true;
  }
  const media = all.find((m) => !m.paused) || all[0];
  if (!media) return -1;
  window.__stemtabRecToken = token;
  window.__stemtabRecMedia = restart ? media : null;
  media.addEventListener('ended', () => {
    if (window.__stemtabRecToken === token) chrome.runtime.sendMessage({ target: 'offscreen', type: 'recStop' });
  }, { once: true });
  if (restart) {
    media.pause();
    media.currentTime = 0;
  }
  return isFinite(media.duration) ? media.duration : 0; // song length, for the progress bar
}

async function runInPage(...args) {
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: pageRecordHelper, args });
    return r && r.result;
  } catch { return -1; /* page without a scriptable player: user records manually */ }
}
let songDuration = 0; // seconds of audio the current take should last (0 = unknown)

function buildRecord() {
  const pick = $('#recPick');
  for (const t of REC_TRACKS) {
    const b = document.createElement('button');
    b.className = 'pill';
    b.dataset.k = t.k;
    b.textContent = t.name;
    b.onclick = () => { S.rec[t.k] = !S.rec[t.k]; commit(); };
    pick.appendChild(b);
  }
  const allStems = document.createElement('button');
  allStems.className = 'pill';
  allStems.textContent = 'All';
  allStems.onclick = () => {
    const on = !REC_TRACKS.every((t) => S.rec[t.k]);
    REC_TRACKS.forEach((t) => (S.rec[t.k] = on));
    commit();
  };
  pick.appendChild(allStems);
  $('#recRestart').onchange = (e) => { S.rec.restart = e.target.checked; commit(); };

  $('#recBtn').onclick = async () => {
    showError('');
    if (lastStatus && lastStatus.rec) { send({ type: 'recStop' }); return; }
    const which = REC_TRACKS.map((t) => t.k).filter((k) => S.rec[k]);
    if (!which.length) { showError('Pick at least one track to record.'); return; }
    if (live && !(await ensureFreshEngine())) live = false; // outdated engine: restart it
    if (!live && !(await startCapture())) return; // Record starts capturing this tab by itself
    send({ type: 'set', settings: S }); // engine needs the latest auto-save choice
    const dur = await runInPage('prep', S.rec.restart, String(Date.now()));
    songDuration = S.rec.restart && dur > 0 ? dur / (S.speed || 1) : 0;
    const r = await sendChecked({ type: 'recStart', which });
    if (!r.ok) {
      if (S.rec.restart) runInPage('play'); // don't leave the song paused
      showError('Could not start recording: ' + r.error);
      return;
    }
    if (S.rec.restart) setTimeout(() => runInPage('play'), 120);
  };
}

function renderRecordPick() {
  document.querySelectorAll('#recPick button[data-k]').forEach((b) => b.classList.toggle('on', !!S.rec[b.dataset.k]));
  $('#recRestart').checked = S.rec.restart;
}

const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const fmtSize = (b) => (b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.round(b / 1e3) + ' KB');
const safeName = (s) =>
  (s || 'Recording').replace(/ - YouTube$/, '').replace(/[\\/:*?"<>|~]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[. ]+$/, '') || 'Recording';

function download(take, file, ext = 'wav') {
  chrome.downloads
    .download({ url: file.url, filename: `LazyMusician/${safeName(take.name)} - ${file.label}.${ext}` })
    .catch((e) => showError('Download failed: ' + (e.message || e)));
}

let takesSig = '';
function renderRecord(st) {
  const r = st && st.rec;
  const btn = $('#recBtn');
  btn.classList.toggle('on', !!r);
  btn.textContent = r ? (r.stopping ? 'Saving…' : '■ Stop') : '● Record';
  const liveEl = $('#recLive');
  liveEl.hidden = !r;
  if (r) liveEl.textContent = `● REC ${fmtTime(r.seconds)} · ${r.tracks.length} track${r.tracks.length > 1 ? 's' : ''}`;

  const takes = (st && st.takes) || [];
  const sig = takes.map((t) => t.id).join(',');
  if (sig === takesSig) return; // only rebuild when the list changes
  takesSig = sig;
  const wrap = $('#takes');
  wrap.innerHTML = '';
  for (const take of takes) {
    const d = document.createElement('div');
    d.className = 'take';
    const head = document.createElement('div');
    head.className = 't';
    const title = document.createElement('b');
    title.textContent = safeName(take.name);
    title.title = take.name;
    const len = document.createElement('small');
    len.textContent = fmtTime(take.seconds);
    const del = document.createElement('button');
    del.className = 'pill tiny';
    del.textContent = '✕';
    del.title = 'Delete this take';
    del.onclick = () => send({ type: 'deleteTake', id: take.id });
    head.append(title, len, del);
    d.append(head, takeFileButtons(take));
    wrap.appendChild(d);
  }
}

// ZIP + one button per track for a recorded take
function takeFileButtons(take) {
    const files = document.createElement('div');
    files.className = 'files';
    if (take.files.length > 1) {
      const all = document.createElement('button');
      all.className = 'all';
      all.innerHTML = `Download all (ZIP)<small>${fmtSize(take.files.reduce((n, f) => n + f.bytes, 0))}</small>`;
      all.onclick = async () => {
        if (!take.zipUrl) {
          all.disabled = true; all.textContent = 'Making ZIP…';
          try {
            const parts = await Promise.all(take.files.map(async (f) => ({ name: `${safeName(take.name)} - ${f.label}.wav`, blob: await (await fetch(f.url)).blob() })));
            take.zipUrl = URL.createObjectURL(await LMZip.makeZip(parts));
          } catch (e) { showError('Could not make the ZIP: ' + (e.message || e)); }
          all.disabled = false;
          all.innerHTML = `Download all (ZIP)<small>${fmtSize(take.files.reduce((n, f) => n + f.bytes, 0))}</small>`;
        }
        if (take.zipUrl) download(take, { url: take.zipUrl, label: 'Stems' }, 'zip');
      };
      files.appendChild(all);
    }
    for (const f of take.files) {
      const b = document.createElement('button');
      b.className = 'pill';
      b.innerHTML = `${f.label}<small>${fmtSize(f.bytes)}</small>`;
      b.onclick = () => download(take, f);
      files.appendChild(b);
    }
    return files;
}

// ---------------- UI render ----------------
function renderState() {
  document.querySelectorAll('.stem').forEach((row) => {
    const k = row.dataset.k;
    const anySolo = STEM_KEYS.some((x) => S.solo[x]);
    row.querySelector('.m').classList.toggle('on', S.mute[k]);
    row.querySelector('.s').classList.toggle('on', S.solo[k]);
    row.querySelector('input').value = S.stems[k];
    row.querySelector('output').textContent = Math.round(S.stems[k] * 100) + '%';
    row.classList.toggle('off', S.mute[k] || (anySolo && !S.solo[k]) || S.stems[k] === 0);
  });
  document.querySelectorAll('.band input').forEach((r, i) => (r.value = S.eq[i]));
  $('#eqPreset').value = S.eqPreset || 'Custom';
  $('#eqOn').checked = S.eqOn;
  $('.eqwrap').classList.toggle('off', !S.eqOn);
  $('#metroOn').checked = S.metro.on;
  $('#metroAuto').checked = S.metro.auto;
  $('#metroBeats').value = String(S.metro.beats);
  $('#metroVol').value = S.metro.vol;
  $('#master').value = S.master;
  $('#masterOut').textContent = Math.round(S.master * 100) + '%';
  $('#isolation').value = S.isolation;
  $('#isolationOut').textContent = S.isolation < 0.35 ? 'Natural' : S.isolation < 0.75 ? 'Balanced' : 'Strong';
  renderMetroBpm();
  renderBeats(null);
  renderPitch();
  renderRecordPick();
  renderDash();
}

function renderMetroBpm() {
  const st = lastStatus;
  if (S.metro.auto) {
    $('#metroBpm').textContent = st && st.bpm ? st.bpm.toFixed(1) : '…';
    const m = S.metro.mult || 1;
    $('#metroMode').textContent = 'following song' + (m !== 1 ? ` ×${m}` : '');
  } else {
    $('#metroBpm').textContent = (+S.metro.bpm).toFixed(1).replace(/\.0$/, '');
    $('#metroMode').textContent = 'manual';
  }
}

function renderWhere(st) {
  const el = $('#where');
  const p = $('#power');
  $('#liveDot').className = st && st.tab ? (st.tab.id === tab.id ? 'live' : 'other') : '';
  if (st && st.tab && st.tab.id === tab.id) {
    live = true;
    el.innerHTML = '';
    el.append('Live on ');
    const b = document.createElement('b'); b.textContent = tab.title || 'this tab'; el.append(b);
    p.textContent = 'Stop'; p.classList.add('live');
  } else if (st && st.tab) {
    live = false;
    el.innerHTML = '';
    el.append('Running on another tab: ');
    const b = document.createElement('b'); b.textContent = st.tab.title || ''; el.append(b);
    p.textContent = 'Use this tab'; p.classList.remove('live');
  } else {
    live = false;
    el.textContent = 'Play music in this tab, then press Start.';
    p.textContent = 'Start'; p.classList.remove('live');
  }
}

let beatEls = [];
function renderBeats(beat) {
  const n = Math.max(1, S.metro.beats === 1 ? 4 : S.metro.beats);
  if (beatEls.length !== n) {
    const w = $('#beats'); w.innerHTML = '';
    beatEls = Array.from({ length: n }, () => w.appendChild(document.createElement('i')));
  }
  const cur = beat == null ? -1 : ((beat % n) + n) % n;
  beatEls.forEach((el, i) => { el.className = i === cur ? 'on' + (i === 0 && S.metro.beats > 1 ? ' down' : '') : ''; });
}

function buildChroma() {
  const w = $('#chroma');
  for (const n of NOTES) {
    const d = document.createElement('div');
    d.innerHTML = `<b></b><span>${n}</span>`;
    w.appendChild(d);
  }
}

function renderStatus(st) {
  lastStatus = st;
  renderWhere(st && st.active ? st : null);
  renderRecord(st);
  if (!st || !st.active) return;
  if (st.key) {
    $('#key').textContent = st.key.short;
    const pct = Math.round(Math.max(0, st.key.conf) * 100);
    $('#keySub').textContent = `${st.key.name} · ${st.key.camelot} · ${pct >= 60 ? 'sure' : pct >= 25 ? 'likely' : 'maybe ' + st.alt.short}`;
  } else {
    $('#key').textContent = '—';
    $('#keySub').textContent = 'Listening…';
  }
  $('#bpm').textContent = st.bpm ? Math.round(st.bpm) : '—';
  const rootPc = st.key ? NOTES.indexOf(st.key.short.replace('m', '')) : -1;
  $('#chroma').querySelectorAll('b').forEach((b, i) => {
    b.style.height = Math.max(2, (st.chroma[i] || 0) * 32) + 'px';
    b.classList.toggle('root', i === rootPc);
  });
  renderTuner(st.tuner);
  renderDashLive(st);
  renderBeats(st.tab && st.tab.id === tab.id ? st.beat : null);
  renderMetroBpm();
  renderPitch();
  drawSpectrum(st.spectrum);
}

// Tuner. The analyser listens before pitch shifting, so add transpose + fine tune to show what you hear.
let tunerHold = 0;
function renderTuner(t) {
  if (!t) return;
  const shift = S.pitch.semi * 100 + S.pitch.cents; // cents
  if (t.note) {
    tunerHold = 8;
    const f = t.note.f * Math.pow(2, shift / 1200);
    const midiF = 69 + 12 * Math.log2(f / 440);
    const midi = Math.round(midiF), off = Math.round((midiF - midi) * 100);
    $('#tNote').textContent = NOTES[((midi % 12) + 12) % 12];
    $('#tOct').textContent = Math.floor(midi / 12) - 1;
    $('#tHz').textContent = f.toFixed(1) + ' Hz';
    const n = $('#tNeedle');
    n.style.left = 50 + Math.max(-50, Math.min(50, off)) + '%';
    n.classList.toggle('ok', Math.abs(off) <= 5);
    $('#tCents').classList.toggle('ok', Math.abs(off) <= 5);
    $('#tCents').textContent = Math.abs(off) <= 5 ? 'In tune' : off > 0 ? `${off} cents sharp` : `${-off} cents flat`;
  } else if (tunerHold > 0 && --tunerHold === 0) {
    $('#tNote').textContent = '—'; $('#tOct').textContent = ''; $('#tHz').textContent = '— Hz';
    $('#tCents').textContent = 'Waiting for sound';
    $('#tNeedle').style.left = '50%'; $('#tNeedle').classList.remove('ok');
  }
  if (t.chord) {
    const pc = parseInt(t.chord, 10), shiftSemi = Math.round(shift / 100);
    $('#tChord').textContent = NOTES[(((pc + shiftSemi) % 12) + 12) % 12] + (t.chord.endsWith('m') ? 'm' : '');
  }
  const btn = $('#tRetune');
  if (t.refConf > 0.25) {
    const ref = t.refCents, a4 = 440 * Math.pow(2, ref / 1200);
    const heard = ref + S.pitch.cents;
    $('#tRef').textContent = Math.abs(ref) < 3
      ? 'Standard (A = 440 Hz)'
      : `A = ${a4.toFixed(1)} Hz (${ref > 0 ? '+' : ''}${Math.round(ref)} cents)`;
    btn.disabled = Math.abs(Math.round(heard)) < 3 || Math.abs(ref) > 50;
    btn.textContent = Math.abs(Math.round(heard)) < 3 && Math.abs(ref) >= 3 ? 'Retuned to A440' : 'Retune to A440';
  } else {
    $('#tRef').textContent = 'Measuring…';
    btn.disabled = true;
  }
}

function drawSpectrum(bands) {
  const c = $('#spec'), x = c.getContext('2d');
  x.clearRect(0, 0, c.width, c.height);
  if (!bands) return;
  const w = c.width / bands.length;
  const grad = x.createLinearGradient(0, c.height, 0, 0);
  grad.addColorStop(0, 'rgba(255,60,0,0.25)');
  grad.addColorStop(1, 'rgba(255,60,0,0.9)');
  x.fillStyle = grad;
  bands.forEach((v, i) => {
    const h = (v / 255) * c.height;
    x.fillRect(i * w + 1, c.height - h, w - 2, h);
  });
}

// ---------------- init ----------------
(async function init() {
  const qs = new URLSearchParams(location.search);
  WINDOW_MODE = qs.has('win');
  if (WINDOW_MODE) {
    document.documentElement.classList.add('win');
    tab = await chrome.tabs.get(+qs.get('tab')).catch(() => null);
  } else {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  }
  const stored = (await chrome.storage.local.get('settings')).settings || {};
  S = structuredClone(DEFAULTS);
  for (const k of Object.keys(stored)) {
    S[k] = typeof DEFAULTS[k] === 'object' && !Array.isArray(DEFAULTS[k]) ? { ...DEFAULTS[k], ...stored[k] } : stored[k];
  }

  buildStems();
  buildEq();
  buildMetro();
  buildChroma();
  buildPitch();
  buildRecord();
  buildDash();
  buildRouter();
  buildSupport();
  $('#isolation').oninput = (e) => { S.isolation = +e.target.value; commit(); };
  $('#master').oninput = (e) => { S.master = +e.target.value; commit(); };
  $('#power').onclick = toggle;
  $('#redetect').onclick = () => send({ type: 'reset' });
  $('#tRetune').onclick = () => {
    const t = lastStatus && lastStatus.tuner;
    if (!t) return;
    S.pitch.cents = Math.max(-50, Math.min(50, -Math.round(t.refCents)));
    commit();
  };
  renderState();

  if (!chrome.downloads || !chrome.scripting) {
    showError('LazyMusician was updated but not reloaded. Open chrome://extensions and press ↻ on LazyMusician.');
  }
  if (!(await ensureFreshEngine())) {
    showError('LazyMusician was updated, so its audio engine restarted. Press Start or Record again.');
  }
  engineUp = await offscreenExists();
  followActiveTab();
  // Opened from the toolbar icon in its own window: start on that tab right away.
  if (WINDOW_MODE && tab && tab.audible && !live) startCapture();
  const poll = async () => {
    if (engineUp) renderStatus(await send({ type: 'status' }));
    setTimeout(poll, 50);
  };
  poll();
})();

// ---------------- Support ----------------
function buildSupport() {
  const v = chrome.runtime.getManifest().version;
  $('#ver').textContent = 'v' + v;
  // Pre-fill the bug form with the version and browser (no personal data).
  const ua = navigator.userAgentData;
  const browser = ua && ua.brands ? ua.brands.filter((b) => !/Not.?A.?Brand|Chromium/i.test(b.brand)).map((b) => b.brand + ' ' + b.version).join(', ') || 'Chromium' : '';
  const bug = document.querySelector('[data-bug]');
  bug.href += '&version=' + encodeURIComponent(v) + (browser ? '&browser=' + encodeURIComponent(browser) : '');
  // Open links in a normal tab (the side panel cannot navigate away).
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-ext]');
    if (!a) return;
    e.preventDefault();
    chrome.tabs.create({ url: a.href });
  });
}

// ---------------- Side panel: follow the tab you are looking at ----------------

function followActiveTab() {
  const refresh = async (invokedId) => {
    // In its own window the app follows the tab whose toolbar icon was clicked, not its own window.
    const t = WINDOW_MODE
      ? await chrome.tabs.get(typeof invokedId === 'number' ? invokedId : tab && tab.id).catch(() => null)
      : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    if (!t || (tab && t.id === tab.id && t.title === tab.title)) return;
    tab = t;
    renderWhere(lastStatus && lastStatus.active ? lastStatus : null);
  };
  if (!WINDOW_MODE) {
    chrome.tabs.onActivated.addListener(() => refresh());
    chrome.windows.onFocusChanged.addListener(() => refresh());
  }
  chrome.tabs.onUpdated.addListener((id, info) => { if (tab && id === tab.id && info.title) refresh(); });
  // The toolbar icon was clicked on a tab: Chrome now allows capturing it, so start right away.
  chrome.runtime.onMessage.addListener((m) => {
    if (m.target !== 'panel' || m.type !== 'invoked') return;
    refresh(m.tabId).then(() => { if (tab && tab.id === m.tabId && !live && tab.audible) startCapture(); });
  });
}

// ---------------- Navigation ----------------
const PAGE_TITLES = { dashboard: 'Dashboard', stems: 'Stems', tuner: 'Tuner', pitch: 'Pitch & Speed', metronome: 'Metronome', eq: 'Equalizer', export: 'Export', support: 'Support' };
function go(page, sub) {
  if (!PAGE_TITLES[page]) page = 'dashboard';
  document.querySelectorAll('.page').forEach((p) => (p.hidden = p.dataset.page !== page));
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.page === page));
  $('#pageTitle').textContent = PAGE_TITLES[page];
  if (page === 'export') expTab(sub || currentExpTab);
  if (location.hash !== '#' + page) history.replaceState(null, '', '#' + page);
  chrome.storage.local.set({ lastPage: page });
  document.querySelector('.main').scrollTop = 0;
}
let currentExpTab = 'instant';
function expTab(t) {
  currentExpTab = t;
  document.querySelectorAll('#expTabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  document.querySelectorAll('.tabpane').forEach((p) => (p.hidden = p.dataset.tab !== t));
  const f = $('#exportFrame');
  if (t === 'instant' && f.getAttribute('src') === 'about:blank') f.src = 'export.html?embed=1';
}
function buildRouter() {
  document.querySelectorAll('#nav button').forEach((b) => (b.onclick = () => go(b.dataset.page)));
  document.querySelectorAll('[data-go]').forEach((el) => el.addEventListener('click', (e) => {
    if (el.classList.contains('link-card') && e.target.closest('button')) return;
    go(el.dataset.go, el.dataset.tab);
  }));
  document.querySelectorAll('#expTabs button').forEach((b) => (b.onclick = () => expTab(b.dataset.tab)));
  // the embedded export page tells us its height so it never needs its own scrollbar
  window.addEventListener('message', (e) => {
    if (e.data && e.data.lmExportHeight) $('#exportFrame').style.height = e.data.lmExportHeight + 'px';
  });
  const fromHash = location.hash.slice(1);
  if (PAGE_TITLES[fromHash]) go(fromHash);
  else chrome.storage.local.get('lastPage').then((r) => go(r.lastPage || 'dashboard'));
}

// ---------------- Dashboard ----------------
function buildDash() {
  const presets = $('#dPresets');
  for (const name of Object.keys(STEM_PRESETS)) {
    const b = document.createElement('button');
    b.className = 'pill';
    b.textContent = name;
    b.onclick = () => { Object.assign(S, STEM_PRESETS[name]()); commit(); };
    presets.appendChild(b);
  }
  const wrap = $('#dStems');
  for (const st of STEMS) {
    const d = document.createElement('div');
    d.className = 'dstem';
    d.dataset.k = st.k;
    d.innerHTML = `<output></output><input type="range" min="0" max="1.5" step="0.01" aria-label="${st.name} volume" />
      <b>${st.name}</b><div class="ms"><button class="pill m" title="Mute">M</button><button class="pill s" title="Solo">S</button></div>`;
    const r = d.querySelector('input'), [m, so] = d.querySelectorAll('button');
    r.oninput = () => { S.stems[st.k] = +r.value; commit(); };
    r.ondblclick = () => { S.stems[st.k] = 1; commit(); };
    m.onclick = () => { S.mute[st.k] = !S.mute[st.k]; commit(); };
    so.onclick = () => { S.solo[st.k] = !S.solo[st.k]; commit(); };
    wrap.appendChild(d);
  }
  const sp = $('#dSpeed');
  for (const v of [0.5, 0.75, 1, 1.25]) {
    const b = document.createElement('button');
    b.className = 'pill';
    b.dataset.v = v;
    b.textContent = v + '×';
    b.onclick = () => { S.speed = v; commit(); applySpeed(); };
    sp.appendChild(b);
  }
  $('#dSemiDown').onclick = () => $('#semiDown').click();
  $('#dSemiUp').onclick = () => $('#semiUp').click();
  $('#dMetro').onchange = (e) => { S.metro.on = e.target.checked; commit(); };
  // One click: restart the song, capture it to the end, save master + all stems automatically.
  $('#dProcess').onclick = () => {
    if (!(lastStatus && lastStatus.rec)) {
      S.rec = { ...S.rec, master: true, vocals: true, drums: true, bass: true, inst: true, restart: true };
      commit();
    }
    $('#recBtn').click();
  };
}

function renderDash() {
  const anySolo = STEM_KEYS.some((x) => S.solo[x]);
  document.querySelectorAll('.dstem').forEach((d) => {
    const k = d.dataset.k;
    d.querySelector('input').value = S.stems[k];
    d.querySelector('output').textContent = Math.round(S.stems[k] * 100) + '%';
    d.querySelector('.m').classList.toggle('on', S.mute[k]);
    d.querySelector('.s').classList.toggle('on', S.solo[k]);
    d.classList.toggle('off', S.mute[k] || (anySolo && !S.solo[k]) || S.stems[k] === 0);
  });
  const semi = S.pitch.semi;
  $('#dSemi').textContent = (semi > 0 ? '+' : '') + semi;
  document.querySelectorAll('#dSpeed button').forEach((b) => b.classList.toggle('on', +b.dataset.v === S.speed));
  $('#dMetro').checked = S.metro.on;
}

function renderDashLive(st) {
  $('#dNote').textContent = $('#tNote').textContent;
  $('#dHz').textContent = $('#tHz').textContent;
  $('#dCents').textContent = $('#tCents').textContent;
  $('#dCents').classList.toggle('ok', $('#tCents').classList.contains('ok'));
  $('#dChord').textContent = $('#tChord').textContent;
  const r = st && st.rec, btn = $('#dProcess'), bar = $('#dBar'), info = $('#dRecInfo');
  btn.classList.toggle('on', !!r);
  btn.firstChild.textContent = r ? (r.stopping ? 'Finishing…' : 'Stop now') : 'Process this song';
  bar.hidden = !r;
  if (r) {
    const pct = songDuration ? Math.min(100, (100 * r.seconds) / songDuration) : 0;
    bar.firstElementChild.style.width = (songDuration ? pct : 100) + '%';
    bar.classList.toggle('busy', !songDuration);
    info.textContent = songDuration
      ? `Processing ${fmtTime(r.seconds)} / ${fmtTime(songDuration)} · ${r.tracks.length} tracks · keep the tab playing`
      : `Processing ${fmtTime(r.seconds)} · ${r.tracks.length} tracks · press Stop when the song ends`;
    wasProcessing = true;
  } else if (wasProcessing && st && st.takes && st.takes.length) {
    wasProcessing = false;
    info.textContent = '';
  }
  // the newest take's files, ready to download (nothing is downloaded automatically)
  const t = st && st.takes && st.takes[0], box = $('#dFiles');
  if (!t) { box.innerHTML = ''; box.dataset.id = ''; return; }
  if (box.dataset.id === String(t.id)) return;
  box.dataset.id = t.id;
  box.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'ready';
  head.textContent = `Ready: ${safeName(t.name)} (${fmtTime(t.seconds)}). Choose what to download:`;
  box.append(head, takeFileButtons(t));
}
let wasProcessing = false;
