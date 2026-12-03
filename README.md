# Solo Shuffle Audio Coach

**Open it:** https://yishengjiang99.github.io/audio-cue-detector/ ·
**How it works:** [Hearing Arena Cooldowns](https://yishengjiang99.github.io/audio-cue-detector/docs/spell-sound-approach.html)

An audio-only companion for retail World of Warcraft arena (Midnight). Open the
website on your **phone**, set the phone next to your PC speakers, and keep
playing. The phone listens for enemy spell sound effects and tells you what to
do:

| You hear | When | Examples |
|----------|------|----------|
| **“Run”** | Right away, when an enemy offensive cooldown is heard | Recklessness, Combustion, Pillar of Frost, Metamorphosis |
| **“Attack”** | As an enemy defensive wears off: the phone hears it cast and counts down its buff duration | Ice Block, Divine Shield, Cloak of Shadows, Barkskin |
| **“Attack”** | Right away, when crowd control on a healer is heard | Polymorph, Cyclone, Fear, Hex |

It's a coaching aid that only listens and talks. It never attaches to the game,
reads memory, inspects network traffic, sends inputs or automates anything.

## Use It on Your Phone

1. On your phone, open https://yishengjiang99.github.io/audio-cue-detector/.
   Use this HTTPS address; browsers only allow the microphone on secure pages.
2. Play WoW through your **PC speakers**, not headphones, so the phone can hear
   the game. Put the phone near a speaker.
3. Tap **Start Live Coach** and allow the microphone. The built-in spell library
   loads automatically, and the screen stays awake while the coach runs.
4. Calls play through the phone speaker or one earbud. While a call is playing,
   the phone ignores the mic so it doesn't react to its own voice.

Settings on **Live Coach**:
- **Spoken words**: turn off to get tones instead (high = Attack, low = Run).
- **Also say the spell name**, e.g. “Run, Combustion”.
- **Attack lead**: how early “Attack” comes before a defensive ends (default
  0.5 s).
- **Min matches**: how strict detection is (see Status).

## How It Works

The game plays the same recorded sound file every time a spell is cast, so the
coach looks for those exact recordings in what the mic hears.

1. **Collect the sounds.** `training/wowhead-harvest.mjs` opens each spell's
   Wowhead page in a visible Chrome window, one at a time (a person solves any
   captcha). It downloads the files listed under **Sounds**, and reads the
   buff **Duration** for the “Attack” timer. 40 spells, 191 clips.
2. **Fingerprint them.** `landmark.js` turns each clip into landmark hashes,
   the technique Shazam uses: spectrogram peaks paired into
   (frequency, frequency, time-gap) hashes. The site ships only these hashes,
   in `presets/wowhead-fingerprints.json` (165 cues).
3. **Listen.** On the phone, an AudioWorklet resamples the mic to 16 kHz, and
   `landmark.js` hashes the live audio the same way. A spell is detected when
   enough hashes agree on one moment in time. Background noise produces scattered
   matches that never line up.
4. **Speak.** Each spell's role (threat, defensive or cc) decides whether the
   phone says “Run” now, “Attack” now, or “Attack” when the buff ends.

The full explanation with test results is on
[Hearing Arena Cooldowns](https://yishengjiang99.github.io/audio-cue-detector/docs/spell-sound-approach.html).
Method details and commands to reproduce are in
[`docs/detection-testing.md`](docs/detection-testing.md).

## Status

Tested on recorded arena VODs and a 7-hour stream, not yet on a real phone in a
real room.

- **Simulated tests:** spell clips mixed into real arena audio were caught
  93–100% of the time, with under 1 false call a minute. With a simulated
  phone-in-a-room path, the rate was 46–88%, with no false calls. Calls come
  about 0.5–0.8 s after the sound starts.
- **Real stream:** detections with 12+ matching hashes were confirmed by an
  independent waveform check, including the streamer's own Recklessness
  casts, spaced to fit its cooldown.
- **Known issues:**
  - The default **Min matches** of 8 is too low for real streams; about 12 is
    the right bar.
  - About a third of the library comes from generic sounds (shared precasts and
    effects), so a match doesn't always identify the exact spell.
  - Divine Shield and Blessing of Protection share the same files.
  - Only harvested recordings are recognised. A sound variant not in the
    library is caught about 11% of the time.
- “Attack” after a defensive is timed from the cast sound. A buff that is
  dispelled or cancelled early still waits out the full timer.

## Spell Library

`training/wowhead-spells.json` lists 2–3 spells per class with their roles:

| Role | Call |
|------|------|
| `threat` | “Run” immediately |
| `defensive` | “Attack” at cast + buff duration − Attack lead |
| `cc` | “Attack” immediately |

To change spells or roles, edit the manifest and rebuild:

```bash
npm run harvest:wowhead   # visible Chrome; prints CAPTCHA_WAIT if a person is needed
npm run train:wowhead     # rebuilds presets/wowhead-fingerprints.json
```

See [`training/README.md`](training/README.md) for options.

## More Tools in the App

- **Cue Library**: view, play, relabel and delete cues; load the Wowhead preset;
  export and import fingerprint files (landmark hashes and labels only, no audio).
- **Record Example from Live**: saves the last ~1.5 s of mic audio as a new cue.
  This is the best way to add sounds exactly as your speakers and room produce
  them.
- **Analysis Session**: record fight audio, load the matching
  `WoWCombatLog.txt`, line the two up, and review proposed clips around casts
  and auras before confirming them into the library.
- **YouTube trainers** (optional, offline): build cues from labelled VOD
  segments with `npm run train:youtube` or `npm run train:youtube:py`.
- **Strategy map**: a JSON file mapping filename or label substrings to
  `PUSH` / `PULL` / `NEUTRAL` for your own cue files (see
  `actions.example.json`).

## Data Boundaries

- Input is microphone-only. Virtual loopback devices (BlackHole, VB-Cable,
  Stereo Mix) are filtered out, and system-output capture isn't supported.
- No datamining, reverse engineering or CASC parsing.
- Wowhead spell clips are committed under `training/sounds/wowhead/` so the
  preset can be rebuilt; this was the repo owner's decision, and the clips
  remain Blizzard's audio. The Pages deploy excludes that folder, so the live
  site serves only fingerprint hashes.
- VOD audio and your own recordings stay out of git.

## Development

Run locally:

```bash
npm start                 # http://127.0.0.1:4173
PORT=8080 npm start       # custom port
```

Phones need HTTPS for the microphone, so test on a phone with the Pages URL. It
redeploys on every push to `main`.

Tests:

```bash
npm install
npx playwright install chromium
npm run test:e2e          # mocked mic; streams real harvested clips through the matcher
```

Detection tests on recorded audio:

```bash
node training/detect-vod.mjs <audio>                 # what the phone would say, with timestamps
node training/detect-vod.mjs --inject --room <audio> # recall test with simulated phone path
```

### Project Layout

```text
index.html, app.js, styles.css   The website (Live Coach, Cue Library, Analysis Session)
landmark.js                      Landmark fingerprinting + live matcher (browser and Node)
cue-processor.js                 AudioWorklet: resamples mic to 16 kHz, streams chunks
audio-dsp.js                     FFT used by landmark.js
combat-log.js                    Combat log parser and alignment helpers
presets/wowhead-fingerprints.json  Built-in spell library (hashes + roles)
training/                        Harvester, fingerprinters, VOD detection tools
training/sounds/wowhead/         Harvested spell clips + harvest.json
docs/                            Approach write-up (HTML) and detection testing notes
bin/audio-cue-coach.js           Local static server
```

Contributor notes: [`agent.md`](agent.md). Roadmap and gap assessment:
[`THREAD_CONTEXT.md`](THREAD_CONTEXT.md).
