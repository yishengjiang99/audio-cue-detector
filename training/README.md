# YouTube Training Pipeline (Node.js / Python)

Offline tooling to build **fingerprint-only** cue libraries from labeled segments
in YouTube arena VODs. Output is compatible with **Cue Library → Import
Fingerprints** in the browser coach.

The browser app does not download YouTube audio. Training runs locally on your
machine with tools you install (`yt-dlp`, `ffmpeg`, `node`; Python optional).

## Example source

Midnight Season 1 arena VOD (edit timestamps after listening):

- [THE 3v3 GRIND BEGINS! - Midnight Season 1 Arena](https://www.youtube.com/watch?v=H6SrKEvYOKE)

Copy and customize the manifest:

```bash
cp training/sources.example.json training/sources.json
```

`training/sources.json` is gitignored — keep your labels local.

## Prerequisites

```bash
# macOS (Homebrew)
brew install yt-dlp ffmpeg node

# Python path (optional — stdlib only, calls Node for fingerprints)
python3 --version
```

## Label format (`sources.json`)

```json
{
  "sources": [
    {
      "url": "https://www.youtube.com/watch?v=H6SrKEvYOKE",
      "title": "THE 3v3 GRIND BEGINS! - Midnight Season 1 Arena",
      "segments": [
        { "start": 45.0, "end": 46.2, "label": "gate_pressure", "action": "PUSH" }
      ]
    }
  ]
}
```

- **start / end** — seconds in the VOD (fractions OK)
- **action** — `PUSH`, `PULL`, or `NEUTRAL`
- **localAudio** (optional) — skip re-download if already cached under `training/downloads/`

## Node.js trainer

```bash
node training/youtube-train.mjs training/sources.json
# or example manifest:
npm run train:youtube
```

Writes `training/output/fingerprints-<timestamp>.json`.

## Python trainer

Delegates fingerprint math to the shared `landmark.js` (via Node):

```bash
python3 training/youtube_train.py training/sources.json
# or:
npm run train:youtube:py
```

## Import into the coach

Production app: https://yishengjiang99.github.io/audio-cue-detector/

1. Open the app → **Cue Library** → **Import Fingerprints**
2. Select the JSON from `training/output/`
3. Review labels/actions; tune **Min matches** on **Live Coach**

## Data boundaries

- Use only VODs and segments you are allowed to study (your uploads, creator
  permission, commentary/review use you are comfortable with).
- Downloaded audio stays in `training/downloads/` (gitignored).
- YouTube VOD audio stays local. Only numeric fingerprints and your labels are
  committed.
- Wowhead spell clips are the exception: they are committed under
  `training/sounds/wowhead/` (see below) and excluded from the Pages deploy.
- Do not datamine WoW client assets.

## Suggested workflow for 2400 Solo Shuffle

1. Watch the VOD with combat awareness; note timestamps for audible cues (enemy
   cooldowns, trinkets, healer CC, wincon horns, etc.).
2. Add segments to `sources.json` with `PUSH` / `PULL` / `NEUTRAL`.
3. Run Node or Python trainer → import fingerprints.
4. Validate with **microphone** pointed at speakers while replaying short clips,
   or refine labels in **Analysis Session** when you have a matching combat log.
## Wowhead spell library (retail / Midnight)

Builds `presets/wowhead-fingerprints.json`, the built-in library that the
phone companion loads when you tap **Start**.

1. **Pick spells:** edit `training/wowhead-spells.json`. Each spell has a
   `role`:
   - `threat`: enemy offensive cooldown → “Run”.
   - `defensive`: enemy defensive → “Attack” when the buff ends.
   - `cc`: crowd control on a healer → “Attack”.

   Set `buffDuration` on a spell to override the duration scraped from
   Wowhead.
2. **Harvest:** run `npm run harvest:wowhead`.
   - A visible Chrome window, using a persistent profile in
     `training/.chrome-profile/`, opens each `https://www.wowhead.com/spell=<id>`
     page one at a time, 4–8 s apart.
   - It reads the page's **Sounds** listview (`g_listviews.sounds`, with sound
     kits and `wow.zamimg.com` file URLs) and the Spell Details
     **Duration** / **Cooldown**.
   - It downloads up to 8 clips per spell into
     `training/sounds/wowhead/<spellId>/<soundKitId>-<fileId>.ogg` and records
     everything in `training/sounds/wowhead/harvest.json`.
   - **Captcha:** the harvester prints `CAPTCHA_WAIT <url>` and waits up to
     5 min. Solve the challenge in the Chrome window and it continues.
   - Options:
     - `--only=1719,642`: harvest only these spells.
     - `--force`: re-fetch spells already harvested.
     - `--discover`: dump raw page data to
       `training/downloads/wowhead/_discover.json`.
3. **Fingerprint:** run `npm run train:wowhead`.
   - It decodes every clip at 16 kHz mono and keeps the cast, impact and
     precast sounds. Looping “state” sounds and clips longer than 4 s are
     skipped.
   - It writes the preset and prints, per spell, how many cues were made and
     what was skipped.
4. Commit the clips, `harvest.json`, and the preset. The Pages workflow
   excludes `training/sounds/` from the deployed site.

## Testing detection on arena VODs

Method and results: `docs/detection-testing.md`.

`training/detect-vod.mjs` runs the phone's landmark matcher (`landmark.js`)
over recorded audio.

```bash
# What the phone would say on a VOD (prints YouTube timestamp links to check by ear)
node training/detect-vod.mjs training/downloads/<id>.webm

# Recall test: mix library clips into real arena audio at +6/0/-6 dB
node training/detect-vod.mjs --inject training/downloads/<id>.webm
#   --room       simulate laptop speaker + room reverb + phone mic noise/clock drift
#   --holdout    remove each injected clip's own fingerprint (unknown-variant test)
#   --min-matches=8

# Independent waveform check of detections (no landmarks involved)
node training/verify-xcorr.mjs <audio> <startSec> <endSec> '[{"t":24208,"spellId":1719,"spell":"Recklessness","m":21}]'
```

Tuning: `LANDMARK_OVERRIDES='{"pairMaxDt":25}'` overrides `LANDMARK` settings
in both `train:wowhead` and `detect-vod`. Rebuild the preset with the same
overrides, and copy any winning values into `landmark.js`.
