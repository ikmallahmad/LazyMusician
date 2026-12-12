# Chrome Web Store listing — LazyMusician

Copy these into the Developer Dashboard (https://chrome.google.com/webstore/devconsole).

## Store listing
**Name:** LazyMusician – Stems, Tuner, Key & BPM

**Summary (132 chars max):**
Practice with any song: fast frequency-based stem split (not AI), tuner, key & BPM, pitch and speed control.

**Category:** Tools (or Entertainment)  **Language:** English

**Description:**
LazyMusician is a practice tool for musicians that works on any tab playing audio, such as YouTube, SoundCloud or Spotify Web. It opens as a side panel next to the page.

STEMS (fast frequency split, not AI) — Turn the Vocals, Drums, Bass and Other (guitars, keys) up, down or off while the song plays. The split uses frequency, stereo position and short hits vs. held notes, so it is instant and works live, but parts can bleed into each other. Presets: Karaoke, Vocals only, Drumless, Bassless and Rhythm section. An Isolation control goes from natural to strong.

TUNER — See the note you hear, its frequency in Hz and how many cents sharp or flat it is, plus the chord playing now. It measures the song's own tuning (for example A = 432 Hz) and can retune it to A440 in one click.

KEY & BPM — Chord-aware key detection (with Camelot code) and tempo with beat lights.

PITCH & SPEED — Transpose ±12 semitones and fine tune ±50 cents. Slow down to 0.25× or speed up to 2× without changing the pitch.

METRONOME — Locks to the song's beat, or use tap tempo and accented downbeats.

EQUALIZER — A 10-band EQ with presets and a live spectrum.

EXPORT — One click on "Process this song" records the master and all four stems; then download them as one ZIP or one by one. Have the song file? Instant Export turns your own MP3, WAV, FLAC or M4A into stems without playing it. Then download everything as one ZIP, or just the tracks you need.

Everything runs on your computer. No account, no uploads, no tracking.

Note: stems are separated by signal processing, not by an AI model. It is a faster alternative: results are best on studio mixes with the vocal in the centre. For studio-clean stems, use an AI separation tool.

## Graphics (in this folder)
- Store icon: `../icons/icon128.png`
- Screenshots (1280×800): `screenshot-1-dashboard.png` … `screenshot-4-export.png`
- Small promo tile (440×280): `promo-small-440x280.png`
- Marquee (1400×560): `promo-marquee-1400x560.png`

## Privacy tab
**Single purpose:** A practice tool that lets the user control and analyse the audio of the browser tab they choose (stems, tuner, key/BPM, pitch, speed, EQ, metronome, export).

**Permission justifications:**
- `tabCapture`: captures the audio of the tab where the user clicked the icon or pressed Start, so it can be separated, analysed and played back with the user's settings.
- `offscreen`: runs the Web Audio engine in an offscreen document so audio keeps playing when the side panel is closed.
- `sidePanel`: the user interface is a side panel.
- `activeTab`: gives access only to the tab the user invoked the extension on.
- `scripting`: on that tab only, sets the media element's playback speed (speed control) and restarts the song for "Process this song".
- `storage`: saves the user's settings on their computer.
- `downloads`: saves the WAV files the user exports.

**Remote code:** No. All JavaScript is in the package. The pages load the Anton and DM Sans fonts as CSS from Google Fonts.

**Data usage:** No user data is collected or transmitted. Tick nothing in the data-collection list, then confirm the three certifications.

**Privacy policy URL:** https://github.com/ikmallahmad/LazyMusician/blob/main/PRIVACY.md

## Links
- Homepage: https://github.com/ikmallahmad/LazyMusician
- Support URL: https://github.com/ikmallahmad/LazyMusician/issues
- Privacy policy: https://github.com/ikmallahmad/LazyMusician/blob/main/PRIVACY.md
