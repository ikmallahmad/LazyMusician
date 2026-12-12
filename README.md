# LazyMusician

![LazyMusician](store/promo-marquee-1400x560.png)

A Chrome / Edge extension that works on any tab playing audio (YouTube, Spotify Web, SoundCloud, and so on). > **Not AI separation.** LazyMusician splits songs by frequency, stereo position and short hits vs. held notes. That is a faster alternative to AI: it is instant, runs live while the song plays and stays on your computer, but parts can bleed into each other. For studio-clean stems, use an AI separation tool.

It opens as a **side panel** next to the page, with a navigation rail, a **Dashboard** that shows everything at a glance, and a page for each tool. It gives you:

- **Stems**: Vocals, Drums, Bass and Other (guitars, keys, strings), each with volume, mute and solo, separated live. Practice presets: Full mix, Karaoke, Vocals only, Drumless, Bassless and Rhythm section. An **Isolation** control goes from Natural (full sound) to Strong (cuts more of the background).
- **Transpose** ±12 semitones, plus fine tune ±50 cents, without changing the speed. It shows the new key (for example `Am → Bm`).
- **Speed** from 0.25× to 2× without changing the pitch, with quick buttons for 0.5×, 0.75×, 0.9×, 1×, 1.25× and 1.5×.
- **⚡ Instant Export**: drop a song file (MP3, WAV, M4A, FLAC, OGG…) and get the master and any stems as WAV files, without playing the song. Nothing is saved until you choose: **Download all (ZIP)** or any single track. It also shows the song’s key and BPM. All tracks come from one separation pass. Find it on the **Export** page.
- **Process this song** (one click on the Dashboard): restarts the song in the tab, captures it to the end, then lists the Master plus Vocals, Drums, Bass and Other. You choose **Download all (ZIP)** or single tracks; nothing downloads by itself. It runs in real time because the extension can only hear the tab while it plays. It does not download songs from YouTube or other sites.
- **Record & Export** (live, for streaming sites): save the **Master** (exactly what you hear) and/or each **stem** (Vocals, Drums, Bass, Other) as separate WAV files. Just press Record: it starts capturing the tab, rewinds the song, records it and stops when the song ends. The files are then listed for you to download as a ZIP or one by one.
- **10-band EQ** with presets and a live spectrum.
- **Key detection** (for example `Am · 8A`). It reads the chords and the bass the way a musician would, with a chroma display.
- **Tuner**: shows the note you hear, its frequency in Hz and how many cents sharp or flat it is, plus the chord playing now. It also measures the song's own tuning (for example A = 432 Hz) and can retune the song to standard A440 in one click.
- **BPM detection** with beat lights.
- **Metronome** that can follow the song's detected beat, or run manually with tap tempo, ½ / ×2, accented downbeats and its own volume.

## Install
**[⬇ Download the latest release](https://github.com/ikmallahmad/LazyMusician/releases/latest)** (the `LazyMusician-<version>.zip` file), and unzip it.

1. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose the unzipped folder (the one that contains `manifest.json`).
4. Pin the extension and play a song. Click the LazyMusician icon: the side panel opens and starts listening to that tab (or press **Start**).

Chrome only lets an extension capture a tab after you click its icon on that tab. If you switch to another tab, click the icon once there too.

## How it works
| File | Role |
|---|---|
| `app.*` | The side-panel app: navigation, dashboard and pages. Settings are saved in `chrome.storage`. |
| `separator.js` | Real-time stem separator (see below). Pure JS, shared by the AudioWorklet and the Node tests. |
| `offscreen.js` | Audio engine. It captures the tab with `tabCapture`, then runs the Web Audio graph, the metronome scheduler and the analysis. |
| `analysis.js` | Key detection, tuner and tempo. Key: tuning-corrected spectral peaks → NNLS note transcription (harmonic templates) → chords and bass per frame → each key scored on its note profile, diatonic chords, how often the tonic chord sounds, V→I cadences and the bass. It scored 79% exact on a 144-song synthetic test, up from 65% for the old profile-only method. Tempo/phase uses onset autocorrelation plus a comb filter. Pure JS, so it can be tested in Node. |
| `graph.js` | The shared mixing graph (separator, stem volumes, EQ, transpose, master), used by both live mode and instant export so they sound the same. |
| `zip.js` | Small ZIP writer (store mode, UTF-8 names) for "Download all". |
| `export.*` | Instant export (embedded in the Export page): decodes the file and renders all tracks in one multichannel `OfflineAudioContext` pass, faster than real time. |
| `worklet.js` | AudioWorklets: the onset-strength envelope (for BPM), the real-time pitch shifter (two crossfaded delay-line read heads, about 30 ms latency), and the recorder (16-bit PCM, with every track of a take starting and stopping on the same sample). |
| speed | The popup injects a small script into the tab that sets `playbackRate` (with `preservesPitch`) on its `<video>`/`<audio>` elements and re-applies it when a new video starts. |
| `background.js` | Opens the side panel from the toolbar icon, keeps the "ON" badge in sync and saves finished recordings. |

### Stem separation
A 2048-point STFT (hop 512, about 45 ms delay). Every frequency bin of every frame gets soft masks from three cues:
1. **Hit or held tone**: harmonic/percussive separation with a median over time vs. a median over frequency. Below 300 Hz it also uses a longer window and treats a sudden rise as a hit, so a ringing kick drum is not mistaken for a bass note.
2. **Stereo position**: how closely L and R agree in level and phase. Lead vocals sit dead centre.
3. **Register**: the bass range goes to Bass. The bass note (E1–B2) is tracked each frame and its overtones are claimed for Bass too, so bass "growl" stays out of the vocals.

The masks add up to 1, so Vocals + Drums + Bass + Other equals the original song. Measured on a synthetic multitrack (sung melody with vibrato and reverb, drums, bass, double-tracked guitars, centred piano), scale-invariant SDR, higher is cleaner:

| | Old (crossover + mid/side) | New |
|---|---|---|
| Vocals | −8.4 dB | +0.5 dB |
| Karaoke (all but vocals) | −10.0 dB | +19.8 dB |
| Drums | – | +6.6 dB |
| Bass | −19.5 dB | +4.0 dB |

## Limits
- **The stems are not AI separation.** A centred instrument that holds notes (a mono synth lead, a centred piano or a double-tracked guitar playing the same part) can leak into Vocals, and the vocal's reverb goes to Other. To get Moises-level stems you need a neural model (Demucs / HTDemucs / MDX). Ways to add one:
  - Run it in the browser with `onnxruntime-web` + WebGPU on short chunks. This is heavy and adds a few seconds of delay.
  - Send the audio to a backend running Demucs, then play back the separated stems.
- **Live recording happens in real time** (use Instant Export when you have the song file). A 4-minute song takes 4 minutes to record, because the extension can only hear the tab as it plays. Stems are saved raw (full volume, before EQ and transpose) so you can remix them in any DAW. The Master includes everything you set except the metronome. WAV uses about 11 MB per minute per track, and a take is limited to 20 minutes.
- Chrome blocks capturing `chrome://` pages and the Web Store.
- Key and BPM take about 5–10 s to settle. Detection resets after more than 2.5 s of silence (a song change), or when you press ↻.

- The transpose uses a simple, fast pitch-shift method. Small shifts (±1–3 semitones) sound clean. Big shifts give a slight chorus/"warble" sound, and the music is delayed about 30 ms relative to the metronome while transposing. A phase-vocoder shifter would sound cleaner but adds more delay.
- Speed only works where the page uses a normal `<video>`/`<audio>` element (YouTube, Vimeo, SoundCloud and most others). If a player hides its audio element, the app says no player was found.

## Ideas for next steps
A–B loop, a chord display, a higher-quality phase-vocoder pitch shifter, and AI stems. Contributions are welcome — open an issue or a pull request.

## Publishing (Chrome, Edge, Brave, Opera…)
See **[PUBLISHING.md](PUBLISHING.md)** for step-by-step instructions for the Chrome Web Store (also used by Brave, Vivaldi and Arc), Microsoft Edge Add-ons and Opera add-ons. The listing text is in [store/LISTING.md](store/LISTING.md) and the privacy policy is [PRIVACY.md](PRIVACY.md).

Build the upload zip:
```powershell
powershell -ExecutionPolicy Bypass -File store\package.ps1
```

## Feedback & support
Found a bug or have an idea? [Report a bug](https://github.com/ikmallahmad/LazyMusician/issues/new?template=bug_report.yml) · [Request a feature](https://github.com/ikmallahmad/LazyMusician/issues/new?template=feature_request.yml). You can also open the **Support** page inside the extension.

## License
[MIT](LICENSE)

Made by [ikmallahmad](https://github.com/ikmallahmad).
