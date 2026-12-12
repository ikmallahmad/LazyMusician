# LazyMusician

A Chrome / Edge extension that works on any tab playing audio (YouTube, Spotify Web, SoundCloud, and so on). It gives you:

- **Stems**: volume, mute and solo for Vocals, Guitar/Keys, Bass & Kick, and Cymbals & Air. Presets include Karaoke, No bass, Vocals only and Bass only.
- **Transpose** ±12 semitones, plus fine tune ±50 cents, without changing the speed. It shows the new key (for example `Am → Bm`).
- **Speed** from 0.25× to 2× without changing the pitch, with quick buttons for 0.5×, 0.75×, 0.9×, 1×, 1.25× and 1.5×.
- **⚡ Instant Export**: drop a song file (MP3, WAV, M4A, FLAC, OGG…) and get the master and any stems as WAV files in seconds, without playing the song. It also shows the song’s key and BPM. A 4-minute song exports all 5 tracks in about 15 seconds. Open it from the popup’s **Instant export** button.
- **Record & Export** (live, for streaming sites): save the **Master** (exactly what you hear) and/or each **stem** (Vocals, Guitar/Keys, Bass, Cymbals) as separate WAV files. Just press Record: it starts capturing the tab, rewinds the song, records it, stops when the song ends and saves the files to `Downloads/LazyMusician/` automatically, even if the popup is closed.
- **10-band EQ** with presets and a live spectrum.
- **Key detection** (for example `Am · 8A`). It reads the chords and the bass the way a musician would, with a chroma display.
- **Tuner**: shows the note you hear, its frequency in Hz and how many cents sharp or flat it is, plus the chord playing now. It also measures the song's own tuning (for example A = 432 Hz) and can retune the song to standard A440 in one click.
- **BPM detection** with beat lights.
- **Metronome** that can follow the song's detected beat, or run manually with tap tempo, ½ / ×2, accented downbeats and its own volume.

## Install (developer mode)
1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose the project folder (the one that contains `manifest.json`).
4. Pin the extension, play a song, click the icon and press **Start**.

## How it works
| File | Role |
|---|---|
| `popup.*` | Control panel. Settings are saved in `chrome.storage`. |
| `offscreen.js` | Audio engine. It captures the tab with `tabCapture`, then runs the Web Audio graph, the metronome scheduler and the analysis. |
| `analysis.js` | Key detection, tuner and tempo. Key: tuning-corrected spectral peaks → NNLS note transcription (harmonic templates) → chords and bass per frame → each key scored on its note profile, diatonic chords, how often the tonic chord sounds, V→I cadences and the bass. It scored 79% exact on a 144-song synthetic test, up from 65% for the old profile-only method. Tempo/phase uses onset autocorrelation plus a comb filter. Pure JS, so it can be tested in Node. |
| `graph.js` | The shared mixing graph (stem split, EQ, transpose, master), used by both live mode and instant export so they sound the same. |
| `export.*` | Instant export page: decodes the file and renders each track with an `OfflineAudioContext`, much faster than real time. |
| `worklet.js` | AudioWorklets: the onset-strength envelope (for BPM), the real-time pitch shifter (two crossfaded delay-line read heads, about 30 ms latency), and the recorder (16-bit PCM, with every track of a take starting and stopping on the same sample). |
| speed | The popup injects a small script into the tab that sets `playbackRate` (with `preservesPitch`) on its `<video>`/`<audio>` elements and re-applies it when a new video starts. |
| `background.js` | Keeps the toolbar "ON" badge in sync. |

## Limits
- **The stems are not AI separation.** They come from splitting the audio by frequency band and by stereo position (centre vs. sides). This runs in real time with no added delay, but sounds overlap. For example, the snare often sits in the centre with the vocal, and a guitar panned to the centre counts as "vocals". To get Moises-level stems you need a neural model (Demucs / HTDemucs / MDX). Ways to add one:
  - Run it in the browser with `onnxruntime-web` + WebGPU on short chunks. This is heavy and adds a few seconds of delay.
  - Send the audio to a backend running Demucs, then play back the separated stems.
- **Live recording happens in real time** (use Instant Export when you have the song file). A 4-minute song takes 4 minutes to record, because the extension can only hear the tab as it plays. Stems are saved raw (full volume, before EQ and transpose) so you can remix them in any DAW. The Master includes everything you set except the metronome. WAV uses about 11 MB per minute per track, and a take is limited to 20 minutes.
- Chrome blocks capturing `chrome://` pages and the Web Store.
- Key and BPM take about 5–10 s to settle. Detection resets after more than 2.5 s of silence (a song change), or when you press ↻.

- The transpose uses a simple, fast pitch-shift method. Small shifts (±1–3 semitones) sound clean. Big shifts give a slight chorus/"warble" sound, and the music is delayed about 30 ms relative to the metronome while transposing. A phase-vocoder shifter would sound cleaner but adds more delay.
- Speed only works where the page uses a normal `<video>`/`<audio>` element (YouTube, Vimeo, SoundCloud and most others). If a player hides its audio element, the popup says no player was found.

## Ideas for next steps
A–B loop, a chord display, a higher-quality phase-vocoder pitch shifter, and AI stems. Contributions are welcome — open an issue or a pull request.

## License
[MIT](LICENSE)
