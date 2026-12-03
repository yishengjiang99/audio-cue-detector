# Thread Context

This repository is a non-botting advisory audio cue detector for WoW Solo Shuffle.

## Safety Boundary

Do not automate or control World of Warcraft gameplay. Do not attach to the game
process, read game memory, inspect packets, use hidden game state, send keystrokes
or clicks, or automate rating gain.

The allowed direction is a separate advisory webpage that listens to a
user-chosen **microphone** and emits human-facing guidance such as `PUSH`,
`PULL`, or `NEUTRAL`. Loopback/system output capture is not supported.

## Product Goal (2026-12-02)

An **audio-only phone companion**. The player opens the Pages URL on their phone,
next to the PC speakers, while playing retail WoW arena (Midnight). The phone mic
hears spell sounds:
- An enemy offensive cooldown (`threat`) → it says **“Run”**.
- An enemy defensive (`defensive`) → a countdown of the buff duration, then
  **“Attack”** as it ends.
- Crowd control on a healer (`cc`) → **“Attack”** right away.

## Current Direction

Browser-native Web Audio implementation only. No Python, Swift, Docker, or ffmpeg
in the normal runtime path.

The app runs as a static webpage deployed to GitHub Pages and served locally via
`npm start` / `bin/audio-cue-coach.js`. Live input is microphone-only: user
clicks **Choose Microphone**, loopback/virtual devices are filtered out.

## Evolution (git history)

| Phase | Commits | What shipped |
|-------|---------|--------------|
| Prototype | `ca9f790` → `e431d02` | Dockerized detector; pivoted to browser-native Web Audio |
| Core v1 | `167de13`, PR #1 | Full UI, live coach, cue library, combat-log sessions, npm dev server |
| Safety & perf | `61f15f1`, `0e09b3c` | Microphone-only input; AudioWorklet live detection; advisory tone queue |
| Quality & deploy | `f213a87`, `71fb4db`, `4e08ba7` | GitHub Pages; Playwright e2e (mocked mic); CI workflow |
| Training & polish | `cef6aa6`, `0e24d57` | YouTube VOD fingerprint trainers; 2400-rating hero landing |
| Phone companion | (this pass) | Wowhead spell library, role-based Run/Attack speech, defensive timers, wake lock, worklet resampling |

Early Docker artifacts were removed on pivot; no stale runtime path remains.

## Implemented (v1 complete vs PROMPT.md)

- `index.html`: tabbed UI (Live Coach, Cue Library, Analysis Session) with 2400 hero landing.
- `app.js`: main-thread UI, advisory audio queue, worklet message handling, session workflow.
- `cue-processor.js`: `AudioWorkletProcessor` analysis in `process()`, posts verdicts to main thread.
- `audio-dsp.js`: FFT used by `landmark.js`.
- `landmark.js`: peak-pair hashing + offset-voting matcher (browser + Node).
- Landmark fingerprint matching (`landmark.js`), waveform/spectrum visualizers, cue library, live recording,
  fingerprint export/import, combat-log session workflow.
- `combat-log.js`: WoW combat log parser and timeline alignment helpers.
- `styles.css`: dark-themed UI.
- `actions.example.json`: strategy substring map.
- `bin/audio-cue-coach.js` + `package.json`: local static server.
- `.github/workflows/pages.yml`: deploy static site on push to `main`.
- `.github/workflows/e2e.yml`: Playwright e2e on push/PR to `main`.
- `training/`: optional Node.js / Python YouTube VOD fingerprint trainers.
- `README.md`, `agent.md`, `PROMPT.md`: user and agent documentation.
- Wowhead spell library:
  - `training/wowhead-spells.json`: spell list and roles.
  - `training/wowhead-harvest.mjs`: visible-Chrome harvester with a human captcha step.
  - `training/wowhead-fingerprint.mjs`: builds `presets/wowhead-fingerprints.json`.
  - Clips and `harvest.json` are committed in `training/sounds/wowhead/` (owner's decision) and excluded from Pages by `pages.yml`.
- Phone companion in `app.js` / `cue-processor.js`:
  - Calls are routed by role: `threat` → speak “Run”; `cc` → speak “Attack”;
    `defensive` → `setTimeout` for buff duration − Attack lead, then “Attack”.
  - Speech via `speechSynthesis`, with tones as a fallback.
  - Mic verdicts are ignored while a call is speaking.
  - Refractory is per spell (`lastHitByCue`); hero Start auto-loads the preset;
    Screen Wake Lock keeps the phone awake.
  - The worklet resamples device-rate input to 16 kHz with a 4th-order low-pass
    plus linear interpolation, for iOS/Firefox where `sampleRate: 16000` is
    ignored or rejected.
  - Scoring caps templates at 48 frames and checks every 2nd match length, so
    about 100 preset cues fit the audio-thread budget.
- Labels render through `textContent`, fixing HTML injection from imported labels.

Detection uses rolling Web Audio feature windows with refractory gating and global
action cooldown. User-facing output is `PUSH`, `PULL`, `NEUTRAL`.

Analysis Sessions require user review before examples enter the cue library.

## Known Gaps (assessment 2026-06-28)

### Highest risk: unvalidated in real arena conditions

- E2e tests use a mocked microphone (`tests/helpers/media-mock.js`); no commit covers
  actual arena mic capture.
- Default Min matches (8) is tuned on VOD injection, not on a real phone.
- Browser microphone permission still needs manual verification in the opened page.

### Test coverage holes

E2e (`tests/e2e/app.spec.js`) covers page load, hero CTA, disclaimer, tabs, mic
selection, cue upload, and status grid. **Not tested:**

- Start/stop live detection and verdict → decision display
- Advisory tone playback
- Analysis Session: combat log upload, offset suggest, proposal generate/confirm
- Fingerprint import/export round-trip
- `combat-log.js` parsing (no unit tests)

### Usability gaps

- **Cue library does not persist across reloads.** `state.cues` is in-memory only;
  refresh loses the library unless the user re-imports fingerprints.
- Export/import exists but is manual — friction for daily use.

### Code / doc mismatches

- ~~Global refractory~~: fixed. Refractory is per spell (`state.lastHitByCue`).
- Wowhead clips are clean, isolated sounds; phone-mic scores in a real room are
  not yet measured.
- “Defensive down” is a timer from the cast sound. A dispel or early cancel is
  not detected.
- Matching runs on the main thread (`landmark.js`); the worklet only resamples.
  App and training tools share the same module, so the two can't drift apart.

### Recommendation logic limitations

- Winner-take-all: highest-scoring cue wins; no margin check when PUSH and PULL cues
  score similarly.
- Decision display resets to NEUTRAL after 900 ms even if the sound is ongoing.
- No explicit negative/NEUTRAL cue examples in matching.

### Combat-log alignment

- `suggestAlignmentOffset` correlates audio envelope with event density — workable
  but fragile with clock drift, long pauses, or sparse logs.
- No scrub-to-align or event-click-to-snap UX.

## GitHub State

- Remote: `https://github.com/yishengjiang99/audio-cue-detector`
- Default branch: `main`
- Pages: `https://yishengjiang99.github.io/audio-cue-detector/`
- Merged PR #1 brought `dockerize-audio-cue-detector` into `main`.

## Remote Persistence Policy

Agents should commit and push to `origin/main` at reasonable intervals after
coherent changes, updating relevant docs (`README.md`, `agent.md`,
`THREAD_CONTEXT.md`, `PROMPT.md`) in the same pass. See `agent.md` for the
full checklist.

## Verification Already Run

- `node --check` on `app.js`, `combat-log.js`, `bin/audio-cue-coach.js`.
- Local static server serves `index.html`, `app.js`, `styles.css`.
- GitHub Pages returns 200 for `/` and `/app.js`.
- GitHub Actions Pages deploy succeeds on push to `main`.
- Playwright e2e passes with mocked microphone and AudioWorklet.

## Prioritized Next Work

### Tier 1 — Validate before tuning

1. Manual arena session with physical mic; log false positive/negative rates at default threshold.
2. E2e spec asserting live detection verdict from mocked mic matching test fixture.

### Tier 2 — Daily usability

3. Persist cue library to `localStorage` or IndexedDB (fingerprints + labels; audio blobs optional).
4. Fix refractory semantics: per-cue `Map<cueId, lastHitAt>` or correct UI/README copy.
5. Score-margin gate when multiple cues match (especially PUSH vs PULL conflicts).

### Tier 3 — Data pipeline quality

6. Unit tests for `combat-log.js` (fixture lines + alignment helpers).
7. DSP parity test between `audio-dsp.js` indexing and worklet live path.
8. Analysis Session e2e (combat log + session WAV → proposals → confirm).

### Tier 4 — Detection accuracy (after real-world data)

9. Pre-emphasis / noise gate tuned for speaker bleed.
10. Multi-cue ensemble scoring (aggregate PUSH vs PULL across top-N matches).
11. Position-aware filtering using optional stereo/ACL metadata in live matching.

### Tier 5 — Polish (optional)

12. Browser overlay (picture-in-picture or always-on-top panel).
13. Preset threshold profiles ("Aggressive PUSH", "Defensive PULL", "Quiet room").
14. Training pipeline CI smoke on royalty-free WAV (not copyrighted VOD).

### Recommended next sprint

Make recommendations trustworthy enough for a real arena session:

1. Real mic validation + threshold notes in README
2. Per-cue refractory fix + score-margin gate in `cue-processor.js` / `app.js`
3. `localStorage` persistence for cue library
4. One new e2e test: mocked mic → live verdict
5. Unit tests for combat-log parser (5–10 fixture lines)
## VOD Detection Test (2026-12-02)

Tool: `training/detect-vod.mjs` uses `training/lib/live-matcher.mjs`, an exact
offline replica of the worklet's matching plus the app's call policy.
- Scan mode prints every call the phone would make, with YouTube timestamp links.
- `--inject` mixes held-out Wowhead clips into real VOD audio at known times and
  SNRs to measure recall.

Four Midnight arena VODs (Monk 3v3, Frost Mage, BM Hunter, Arms Warrior):

| Threshold | Phone calls on plain VODs | Injection recall @ +6 dB | False alarms (clean) |
|-----------|---------------------------|--------------------------|----------------------|
| 0.86 (default) | 38–70 / min | 33–35% | 135–147 / min (raw verdicts) |
| 0.93 | 10–20 / min | 13–18% | 20–24 / min |
| 0.96 | 1–4 / min | 5–8% | 2–3 / min |

Even single-clip spells whose exact clip is in the library ("seen") were only
found 20–40% of the time at +6 dB. Commonly confused pairs:
- Blessing of Protection ↔ Divine Shield. Wowhead lists the same sound kit for
  both.
- Life Cocoon → Combustion or Cyclone.
- The Hunt → Combustion.

**Conclusion:** the current matcher (an 18-band mean-centred mel cosine over a
prefix) is not usable on real arena audio. No threshold gives useful recall
without constant false calls. Broadband game noise and commentary look
spectrally similar to many spell sounds. Next step: replace it with
landmark/peak-pair audio fingerprinting. Spell sounds are fixed samples
replayed verbatim, which suits that technique. Re-run `detect-vod.mjs --inject`
to compare.

## Landmark Matcher (replaces mel matcher, 2026-12-02)

The owner decided that matching parsed sound effects against the harvested
clips is the main mechanism, and the mel-cosine approach was deleted
(worklet scoring, `extractFrames`, `scoreSequence`, `live-matcher.mjs`).

`landmark.js`:
- 16 kHz audio, 512-point FFT, 8 ms hop.
- Peaks are local maxima over ±40 ms × ±188 Hz, 8 dB above the frame mean,
  at most 4 per frame.
- Each peak pairs with up to 6 later peaks within 16–400 ms and ±1.5 kHz, giving
  hashes of (f1, f2, dt).
- A clip is reported when at least 8 hashes agree on one offset (±1 frame)
  within 2.5 s.
- Once a sound instance is reported, its later hits are consumed. Cues matching
  the same moment with fewer hits are dropped, so shared files (Divine Shield /
  BoP) produce one call.

Injection results, 2 VODs, `minMatches` 8:

| Path | Recall +6/0/−6 dB | False alarms on clean VOD | Median latency |
|------|-------------------|---------------------------|----------------|
| Direct mix | 94–100% / 93–100% / 100% | 0.1–0.9 / min | 0.7–0.8 s |
| `--room` (speaker + reverb + mic noise + drift) | 58–88% / 46–67% / 50–67% | 0 / min | 0.5–0.6 s |
| `--holdout` (variant not in library) | ~11% | | |

Settings tried and rejected:
- `hashFreqShift: 1` (coarser frequency cells): slightly more recall, but
  17–240 false alarms/min.
- `pairMaxDt` 25 or 35: latency ~0.4 s, but lower recall.

Known confusions:
- Blessing of Protection ↔ Divine Shield share sound files, so they can't be
  told apart.
- Barkskin ↔ Aspect of the Turtle.

Next steps:
- Validate on a real phone next to speakers.
- Record in-room examples with **Record Example from Live**; they are
  fingerprinted the same way.

## Real-stream Proof (2026-12-02): Bajheera Warrior stream YhxY1_MQjUg (7 h 08 m)

Landmark detection over the full stream took about 2 minutes. Of 1,159 calls,
1,105 have only 8–9 matches and are spread across unrelated spells (178
"Dragonrage" in a Warrior stream), so they are mostly noise. Calls with 12 or
more matches are almost all **Recklessness**, the streamer's own button.

Proof window 6:35–7:00:
- 7 Recklessness hits with ≥12 matches, spaced 1:51–3:47 apart, which fits its
  90 s cooldown. One pair is 44 s apart.
- Independent check: normalized waveform cross-correlation against the Wowhead
  file at each hit, compared with 150 random stream positions.
  - Recklessness: 5/7 confirmed (NCC 0.30–0.45 vs random max 0.28) and 2 likely.
  - Polymorph at 6:36:55–59: NCC 0.91–0.95, a near-exact copy of the file.
  - Hits at 10 matches (Fear) were not confirmed.

Findings:
1. **The approach works.** Harvested spell files are detectable inside a real
   streamed mix of game audio, voice and music.
2. **Min matches 8 is too low for real streams.** Confirmed hits had 12–50
   matches; 10 was the noise floor. Raise the default to about 12.
3. **Sound file ≠ spell.** The matched files were
   `SPELL_WR_GladiatorStance_Cast` (listed on the Recklessness page) and
   `PreCastMageLow`, a generic mage precast that is not Polymorph-specific.
   - 56 of 165 preset cues come from generic-looking files (PreCast*, FX_*, numeric
     titles).
   - 7 files are shared between spells (Divine Shield/BoP, Barkskin/Turtle).
   - Next step: keep only files unique to one spell. Generic precasts could be
     relabelled as class-level cues such as "Mage casting".
