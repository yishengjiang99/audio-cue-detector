# Solo Shuffle Audio Coach

**Production:** https://yishengjiang99.github.io/audio-cue-detector/

An audio-only companion for retail WoW arena (Midnight). You open the web page
on your **phone** and set it next to your PC speakers while you play. It listens
for spell sounds and talks back:

- **“Run”** when an enemy offensive cooldown is heard (Recklessness,
  Combustion, Pillar of Frost…).
- **“Attack”** when an enemy defensive wears off. The page hears Ice Block,
  Divine Shield, Cloak… being cast, counts down the buff, and calls as it ends.
- **“Attack”** right away when crowd control on a healer is heard
  (Polymorph, Cyclone, Fear, Hex).

It does not attach to World of Warcraft, read game memory, inspect packets,
send inputs, or infer hidden state.

**Advisory only.** This tool coaches human decisions from audio you provide or
route into the browser. It never automates gameplay.

## Project Layout

```text
index.html          Web UI (Live Coach, Cue Library, Analysis Session)
app.js              Detection, library management, session workflow
combat-log.js       WoW combat log parser and alignment helpers
styles.css          Dark-themed UI styles
actions.example.json  Example strategy substring map
presets/wowhead-fingerprints.json  Built-in spell library (fingerprints + roles)
training/wowhead-*  Wowhead spell-sound harvester + fingerprinter
training/sounds/wowhead/  Harvested spell clips + harvest.json (committed)
bin/audio-cue-coach.js  Local static file server
training/           Optional Node.js / Python YouTube fingerprint trainers
package.json        npm start / audio-cue-coach bin entry
agent.md            Contributor and agent workflow notes
```

## Run

From the project directory:

```bash
npm start
```

Or run the bin script directly:

```bash
node bin/audio-cue-coach.js
```

Optional custom port:

```bash
node bin/audio-cue-coach.js 8080
# or
PORT=8080 npm start
```

After linking globally (`npm link`), you can also run:

```bash
audio-cue-coach
```

Open locally:

```text
http://127.0.0.1:4173
```

Or use the public GitHub Pages build (deployed on every push to `main`):

```text
https://yishengjiang99.github.io/audio-cue-detector/
```

Select a **microphone**, click **Choose Microphone** to grant browser access,
load local cue audio files and an optional player-authored strategy map, then
start detection. The hero **Start** button does all of this in one tap: it loads
the built-in Wowhead spell library, asks for the mic, and starts listening.

## Phone Companion Setup

1. On your phone, open https://yishengjiang99.github.io/audio-cue-detector/.
   Microphone access needs HTTPS, so use the Pages URL rather than the local dev
   server.
2. Play WoW through your **PC speakers**, not headphones, so the phone can hear
   the game. Put the phone near a speaker.
3. Tap **Start Live Coach** and allow the microphone. The screen stays awake
   while the coach runs.
4. Calls play through the phone speaker, or one earbud. Settings on Live Coach:
   - **Spoken words**: turn off to get tones instead (high = Attack, low = Run).
   - **Also say the spell name**, e.g. “Run, Combustion”.
   - **Attack lead**: how early “Attack” is called before a defensive ends
     (default 0.5 s).

While a call is playing, the page ignores what the mic hears, so it doesn't
react to its own voice.

## Built-in Spell Library (Wowhead)

`presets/wowhead-fingerprints.json` covers 2–3 key spells per class from
`training/wowhead-spells.json`. Each spell has a role:

| Role | Example | Call |
|------|---------|------|
| `threat` | Recklessness, Combustion, Metamorphosis | “Run” immediately |
| `defensive` | Ice Block, Divine Shield, Cloak of Shadows | “Attack” at cast + buff duration − lead |
| `cc` | Polymorph, Cyclone, Fear, Hex | “Attack” immediately |

Buff durations are scraped from each spell's Wowhead page. To rebuild the
library, or to change roles and spells, see `training/README.md`
(`npm run harvest:wowhead`, then `npm run train:wowhead`).

## Microphone Input Only

Live detection and Analysis Session recording use **physical microphones**
only. Click **Choose Microphone** to pick a mic and open the browser media
input stream. Virtual loopback devices (BlackHole, VB-Cable, Stereo Mix, etc.)
are filtered out of the device list.

Point your mic at your speakers or use open-back headphones if you want room
audio to reach the coach. System output / loopback capture is intentionally not
supported.

## Features

### Live Coach

- Real-time waveform and spectrum visualizers.
- An `AudioWorkletProcessor` resamples the mic to 16 kHz and streams 128 ms
  chunks to the main thread.
- **Landmark fingerprinting** (`landmark.js`), the same technique Shazam uses:
  - It finds spectrogram peaks, pairs nearby peaks into hashes, and reports a
    clip when enough hashes agree on one time offset.
  - Spell sounds are fixed recordings, so this matches them exactly while
    ignoring other game audio.
- Tunable **Min matches** (default 8), per-spell refractory, global action
  cooldown, and Attack lead.
- Spoken calls (“Run” / “Attack”) or tones.
- **Record Example from Live** captures the last ~1.5 s of input while the
  service is running.

### Cue Library

- View, play (when audio blob is available), relabel, and delete cues.
- **Export Fingerprints**: JSON with labels, actions and landmark hashes only
  (no audio). Older mel-feature exports are skipped on import.
- **Import Fingerprints** — merge exported libraries from another machine.

### Analysis Session

Combine recorded fight audio with an exported `WoWCombatLog.txt` to rapidly
build labeled training data:

1. **Start Recording** (or upload session audio).
2. Upload the matching combat log (normal or Advanced Combat Logging).
3. Align log events to audio with the **Log offset** slider or **Suggest
   Offset from Audio**.
4. **Generate Proposals** — short segments around audible log events (casts,
   auras, damage).
5. **Review** each proposal: play, adjust boundaries, edit label/action, add
   approximate direction notes, then **Confirm to Library**.

Position hints from Advanced Combat Logging and stereo balance are marked
**approximate** and optional. Nothing is added automatically — you confirm every
example.

## Allowed Inputs

- User-provided audio clips.
- Microphone audio that the user explicitly grants via **Choose Microphone**.
- User-exported combat logs from `_retail_/Logs/WoWCombatLog.txt`.
- User-authored strategy maps such as `actions.example.json`.
- User notes, reviews, or manually exported data that do not require extracting
  hidden game state or game assets.

Do not datamine, reverse engineer, or parse CASC assets.

Spell sound clips downloaded from Wowhead's spell pages are **committed** under
`training/sounds/wowhead/` so the preset can be rebuilt reproducibly. The repo
owner chose this, and they remain Blizzard's audio. The GitHub Pages deploy
excludes that folder, so the live site serves only the fingerprint preset.

## YouTube Training (Node.js / Python, optional)

Build cue fingerprints from labeled segments in arena YouTube VODs — offline
only, not part of the live browser runtime.

Example VOD: [THE 3v3 GRIND BEGINS! - Midnight Season 1 Arena](https://www.youtube.com/watch?v=H6SrKEvYOKE)

1. Copy `training/sources.example.json` → `training/sources.json` and edit
   segment timestamps / `PUSH` `PULL` `NEUTRAL` labels.
2. Install `yt-dlp` and `ffmpeg`.
3. Run either trainer:

```bash
npm run train:youtube          # Node.js
npm run train:youtube:py       # Python (calls Node for fingerprints)
```

4. Import `training/output/fingerprints-*.json` in **Cue Library**.

See `training/README.md` for full workflow and data boundaries.

## Strategy Map

The map matches filename or label substrings to advisory actions:

```json
{
  "pressure": "PUSH",
  "reset": "PULL",
  "unclear": "NEUTRAL"
}
```

Legacy `ATTACK` and `RUN` values are accepted as compatibility aliases and are
normalized to `PUSH` and `PULL`.

## Tuning for 2400 Solo Shuffle

- **Min matches** is how many landmark hashes must agree before a call:
  - Lower it (5–6) to catch quieter sounds, at the cost of occasional false
    calls.
  - Raise it in a loud room.
  - On VOD tests, 8 gave zero false alarms.
- **Refractory** spaces out repeated detections of the *same* spell. Every
  sound variant of one spell counts as that spell.
- **Global cooldown** spaces out repeated `PUSH` or `PULL` recommendations
  across different cues.
- Build a focused library: enemy cooldowns → `PULL`, go windows → `PUSH`,
  ambiguous UI sounds → `NEUTRAL` or discard.

## Limitations

- Live input is microphone-only; game audio must reach the mic acoustically or via speaker playback.
- Landmarks match the exact recordings in the library. Sounds not harvested
  (other variants, other spells) are not detected.
- On an injection test (`training/detect-vod.mjs --inject --room`), the
  simulated phone path caught about 50–88% of spells, with a median call 0.5–0.6 s
  after the sound starts. Detection has not been validated with a real phone.
- Cue library is in-memory only. Reloading clears custom cues; the Wowhead preset reloads with one tap.
- Wowhead clips are clean, isolated sounds. Reverb and speaker band-limits remove peaks, so loud rooms or distant phones lower recall.
- “Defensive down” is timed from the cast sound plus the buff duration. A dispelled or cancelled buff still waits for the full timer.
- Detection has not been validated in real arena conditions; e2e tests use a mocked mic.
- Highest-scoring cue wins with no margin check when PUSH and PULL cues score similarly.
- Combat-log alignment is manual/semi-automatic; clock drift may require offset tweaks.
- Stereo/position metadata is supplementary and approximate.
- Offline-capable after the page loads; no server required for normal use.

See `THREAD_CONTEXT.md` for the full gap assessment and prioritized roadmap,
and `docs/detection-testing.md` for how detection was tested and the results.

## Development

Syntax-check JavaScript:

```bash
node --check app.js
node --check combat-log.js
node --check bin/audio-cue-coach.js
```

End-to-end tests (Playwright, mocked microphone):

```bash
npm install
npx playwright install chromium
npm run test:e2e
```

See `agent.md` for repository boundaries, safety constraints, remote persistence
workflow, and agent commit/push expectations.