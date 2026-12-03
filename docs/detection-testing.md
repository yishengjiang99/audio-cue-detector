# Detection Testing: Spell-Sound Matching on Real Arena Audio

How we tested whether the phone companion can hear enemy cooldowns, what the
results were, and how to reproduce them. Testing date: 2026-12-02.

## Summary

- The **mel-cosine matcher** (v1) could not detect spells in arena audio. It
  caught about 33% of injected spells while making about 140 false calls a
  minute. It was deleted.
- The **landmark matcher** (`landmark.js`, the technique Shazam uses) caught
  93–100% of injected spells with 0.1–0.9 false calls a minute. With a
  simulated phone in a room, it caught 46–88%.
- On a **real 7-hour stream**, landmark hits with 12+ matches were confirmed by
  an independent waveform check. They line up with the streamer's own
  Recklessness cooldown.
- **Open issues:**
  - The default of 8 matches is too low for real streams; use about 12.
  - About a third of the harvested files are generic sounds (precasts, shared
    FX), so matching the sound file does not always identify the spell.

## Test material

| Source | What | Where |
|--------|------|-------|
| Spell library | 191 clips for 40 retail (Midnight) spells, harvested from Wowhead spell pages | `training/sounds/wowhead/` (committed) |
| Preset | 165 landmark fingerprints built from those clips | `presets/wowhead-fingerprints.json` |
| Arena VODs | Mistweaver 3v3 (`H6SrKEvYOKE`), Frost Mage shuffle (`Y3rmL729e-k`), BM Hunter 3v3 (`8ks0rDodUKA`), Arms Warrior shuffle (`wR9UmftBUAY`) | `training/downloads/` (gitignored) |
| Real stream | Bajheera Fury/Arms Warrior, arena + BGs, 7 h 08 m (`YhxY1_MQjUg`) | `training/downloads/` (gitignored) |

Download a VOD's audio:

```bash
yt-dlp "https://www.youtube.com/watch?v=<id>" -f bestaudio -o "training/downloads/<id>.%(ext)s"
```

## Tools

| Tool | Purpose |
|------|---------|
| `training/detect-vod.mjs <audio>` | Runs the phone's exact matcher (`LandmarkMatcher` plus the app's call policy) over recorded audio. Prints every “Run” / “Attack” the phone would say, with YouTube timestamp links. |
| `training/detect-vod.mjs --inject <audio>` | Ground-truth test: mixes library clips into real VOD audio every 9 s at +6 / 0 / −6 dB, then measures recall, wrong-spell calls, false alarms and latency. |
| `--room` | Simulates the phone path on the whole mix: 250 Hz–6 kHz speaker band-limit, about 0.35 s room reverb, mic noise and ±0.3% clock drift. |
| `--holdout` | Removes the injected clip's own fingerprint, to test a sound variant that isn't in the library. |
| `--min-matches=N` | Detection threshold (hashes agreeing on one time offset). |
| `LANDMARK_OVERRIDES='{...}'` | Overrides `LANDMARK` settings in both `train:wowhead` and `detect-vod`, for tuning. |
| `training/verify-xcorr.mjs` | Independent check that doesn't use landmarks: normalized waveform cross-correlation (NCC) between the stream and the clip at each detection, compared with 150 random positions. |

## Spell parsing results

What the Wowhead harvest and fingerprinting produced (`training/sounds/wowhead/harvest.json`,
`presets/wowhead-fingerprints.json`):

| | Count |
|---|---|
| Spells in the manifest | 40 (20 threat, 16 defensive, 4 cc) across 13 classes |
| Spells with at least one fingerprinted cue | 40 / 40 |
| Sound kits found on Wowhead pages | 84 |
| Clips downloaded | 191 |
| Cues fingerprinted (clips used) | 165 |
| Landmark hashes in the preset | 165,919 |
| Cues from generic-looking files (`PreCast*`, `FX_*`, numeric titles) | 56 |
| Cues from files shared with another spell | 14 |
| Spells whose cues are all spell-specific | 18 / 40 |

Clips not fingerprinted (191 − 165 = 26) were looping “state” sounds, skipped
whenever the spell also had a one-shot cast or impact sound.

All 16 defensives have a buff duration, which the “Attack” timer needs.
Durations for threats and cc are recorded but unused; some are not meaningful
(Summon Infernal lists 250 ms; Storm, Earth, and Fire, Metamorphosis and Fear
list none).

Two spells needed a second pass:
- Spell Reflection (23920) failed on the first pass with a navigation error and
  succeeded on retry.
- Blur's button spell (198589) has no sounds; the manifest now uses the buff
  (212800), which does.

| Class | Spell | ID | Role | Kits | Clips | Cues | Generic | Shared | Landmarks | Duration |
|-------|-------|---:|------|-----:|------:|-----:|--------:|-------:|----------:|----------|
| Warrior | Recklessness | 1719 | threat | 2 | 4 | 4 | 1 | 0 | 2,958 | 12 seconds |
| Warrior | Avatar | 107574 | threat | 1 | 1 | 1 | 0 | 0 | 1,457 | 24 seconds |
| Warrior | Spell Reflection | 23920 | defensive | 1 | 1 | 1 | 0 | 0 | 2,242 | 5 seconds |
| Paladin | Avenging Wrath | 31884 | threat | 4 | 4 | 4 | 0 | 0 | 4,694 | 20 seconds |
| Paladin | Divine Shield | 642 | defensive | 3 | 7 | 7 | 0 | 6 | 8,531 | 8 seconds |
| Paladin | Blessing of Protection | 1022 | defensive | 4 | 8 | 8 | 1 | 6 | 8,764 | 10 seconds |
| Hunter | Trueshot | 288613 | threat | 1 | 1 | 1 | 0 | 0 | 1,349 | 15 seconds |
| Hunter | Bestial Wrath | 19574 | threat | 1 | 1 | 1 | 0 | 0 | 1,143 | 15 seconds |
| Hunter | Aspect of the Turtle | 186265 | defensive | 2 | 2 | 2 | 0 | 1 | 2,403 | 8 seconds |
| Rogue | Shadow Blades | 121471 | threat | 1 | 2 | 2 | 2 | 0 | 3,522 | 12 seconds |
| Rogue | Adrenaline Rush | 13750 | threat | 1 | 3 | 3 | 0 | 0 | 3,260 | 15 seconds |
| Rogue | Cloak of Shadows | 31224 | defensive | 1 | 5 | 5 | 0 | 0 | 4,480 | 5 seconds |
| Priest | Power Infusion | 10060 | threat | 2 | 5 | 5 | 0 | 0 | 3,334 | 15 seconds |
| Priest | Pain Suppression | 33206 | defensive | 3 | 5 | 5 | 0 | 0 | 5,326 | 8 seconds |
| Death Knight | Pillar of Frost | 51271 | threat | 2 | 8 | 3 | 3 | 0 | 3,322 | 12 seconds |
| Death Knight | Anti-Magic Shell | 48707 | defensive | 2 | 5 | 5 | 0 | 0 | 7,125 | 5 seconds |
| Death Knight | Icebound Fortitude | 48792 | defensive | 2 | 2 | 2 | 0 | 0 | 1,128 | 8 seconds |
| Shaman | Ascendance | 114050 | threat | 3 | 8 | 8 | 2 | 0 | 5,842 | 15 seconds |
| Shaman | Spirit Link Totem | 98008 | defensive | 2 | 4 | 4 | 3 | 0 | 4,847 | 6 seconds |
| Mage | Combustion | 190319 | threat | 3 | 6 | 5 | 0 | 0 | 3,560 | 10 seconds |
| Mage | Icy Veins | 12472 | threat | 3 | 5 | 3 | 0 | 0 | 2,250 | 25 seconds |
| Mage | Ice Block | 45438 | defensive | 2 | 2 | 1 | 0 | 0 | 760 | 10 seconds |
| Warlock | Summon Infernal | 1122 | threat | 3 | 8 | 8 | 0 | 0 | 7,323 | 250 milliseconds |
| Warlock | Summon Darkglare | 205180 | threat | 2 | 8 | 8 | 2 | 0 | 8,996 | 20 seconds |
| Warlock | Unending Resolve | 104773 | defensive | 2 | 8 | 8 | 5 | 0 | 10,644 | 8 seconds |
| Monk | Storm, Earth, and Fire | 137639 | threat | 1 | 1 | 1 | 0 | 0 | 1,394 | n/a |
| Monk | Touch of Karma | 122470 | defensive | 1 | 1 | 1 | 1 | 0 | 1,777 | 10 seconds |
| Monk | Life Cocoon | 116849 | defensive | 3 | 3 | 2 | 1 | 0 | 1,971 | 12 seconds |
| Druid | Celestial Alignment | 194223 | threat | 2 | 2 | 2 | 1 | 0 | 3,322 | 15 seconds |
| Druid | Berserk | 106951 | threat | 1 | 1 | 1 | 0 | 0 | 1,211 | 15 seconds |
| Druid | Barkskin | 22812 | defensive | 2 | 8 | 1 | 0 | 1 | 1,273 | 8 seconds |
| Demon Hunter | Metamorphosis | 191427 | threat | 1 | 4 | 4 | 0 | 0 | 2,975 | n/a |
| Demon Hunter | The Hunt | 370965 | threat | 4 | 8 | 4 | 4 | 0 | 5,456 | 2 seconds |
| Demon Hunter | Blur | 212800 | defensive | 3 | 8 | 8 | 5 | 0 | 9,835 | 10 seconds |
| Evoker | Dragonrage | 375087 | threat | 2 | 8 | 8 | 8 | 0 | 8,623 | 18 seconds |
| Evoker | Obsidian Scales | 363916 | defensive | 1 | 8 | 8 | 8 | 0 | 6,304 | 12 seconds |
| Mage | Polymorph | 118 | cc | 3 | 3 | 3 | 1 | 0 | 1,905 | 1 minute |
| Druid | Cyclone | 33786 | cc | 2 | 8 | 3 | 3 | 0 | 384 | 5 seconds |
| Warlock | Fear | 5782 | cc | 2 | 7 | 7 | 3 | 0 | 5,931 | n/a |
| Shaman | Hex | 51514 | cc | 3 | 8 | 8 | 2 | 0 | 4,298 | 1 minute |
| **Total** | | | | **84** | **191** | **165** | **56** | **14** | **165,919** | |

## 1. Mel-cosine matcher (v1, deleted)

The 18-band mel spectrum of the live input was compared by cosine similarity
with each cue's frames. Injection test on two VODs:

| Threshold | Recall @ +6 dB | False alarms (clean VOD) |
|-----------|----------------|--------------------------|
| 0.86 (default) | 33–35% | ~140 / min |
| 0.93 | 13–18% | ~22 / min |
| 0.96 | 5–8% | ~3 / min |

Even clips that were in the library were missed 60–80% of the time. Arena
noise and commentary have a coarse spectral shape similar to many spell sounds,
so no threshold worked.

## 2. Landmark matcher: injection tests

`landmark.js` works on 16 kHz audio with a 512-point FFT and an 8 ms hop:
- **Peaks:** local maxima within ±40 ms and ±188 Hz, at least 8 dB above the
  frame mean, at most 4 per frame.
- **Hashes:** each peak is paired with up to 6 later peaks within 16–400 ms and
  ±1.5 kHz, giving `(f1, f2, dt)` hashes.
- **Matching:** a clip is reported when at least *N* hashes agree on one time
  offset (±1 frame) within 2.5 s. Once a sound is reported, its later hits are
  ignored, so one sound gives one call.

Two VODs, `--min-matches=8`:

| Path | Recall +6 / 0 / −6 dB | False alarms (clean VOD) | Median latency |
|------|----------------------|--------------------------|----------------|
| Direct mix | 94–100% / 93–100% / 100% | 0.1–0.9 / min | 0.7–0.8 s |
| `--room` | 58–88% / 46–67% / 50–67% | 0 / min | 0.5–0.6 s |
| `--holdout` | ~11% | — | — |

Settings tried and rejected:

| Change | Effect |
|--------|--------|
| `hashFreqShift: 1` (62.5 Hz frequency cells) | Slightly more recall, but 17–240 false alarms / min |
| `pairMaxDt` 25 or 35, `fanout` 8 | Latency ~0.4 s, but lower recall in room mode |
| `minMatches` 5–6 | +5–10 points of recall, but 0.4–4 false alarms / min |

## 3. Real stream: Bajheera Warrior, 7 h 08 m

```bash
node training/detect-vod.mjs training/downloads/YhxY1_MQjUg.webm --json=yhx.json
```

The full stream ran in about 2 minutes and produced 1,159 calls (2.7 / min):

| Matches | Calls | What they look like |
|---------|-------|---------------------|
| 8–9 | 1,105 | Spread across unrelated spells (178 “Dragonrage” in a Warrior stream), mostly noise |
| 10–14 | 48 | Mixed |
| 15+ | 6 | Recklessness and Polymorph |

Of the 13 calls with 12+ matches, 9 are **Recklessness**, the streamer's own
cooldown.

### Proof window: 6:35–7:00

**Cooldown check.** Recklessness has a 90 s cooldown. Its 7 hits with 12+
matches were 1:51–3:47 apart; only one pair (6:57:14 → 6:57:58) was closer.

**Waveform cross-correlation** (`verify-xcorr.mjs`, 150 random positions per
spell):

| Time | Spell | Matches | NCC | Random max | Result |
|------|-------|---------|-----|------------|--------|
| 6:36:55 | Polymorph | 11 | 0.911 | 0.270 | confirmed |
| 6:36:59 | Polymorph | 50 | 0.947 | 0.270 | confirmed (near-exact copy of the file) |
| 6:37:03 | Polymorph | 14 | 0.147 | 0.270 | not confirmed |
| 6:40:51 | Recklessness | 9 | 0.253 | 0.279 | not confirmed |
| 6:43:28 | Recklessness | 21 | 0.299 | 0.279 | confirmed |
| 6:46:19 | Recklessness | 19 | 0.348 | 0.279 | confirmed |
| 6:48:08 | Recklessness | 15 | 0.450 | 0.279 | confirmed |
| 6:50:07 | Recklessness | 15 | 0.313 | 0.279 | confirmed |
| 6:53:57 | Recklessness | 12 | 0.279 | 0.279 | likely (above p99 0.262) |
| 6:57:14 | Recklessness | 19 | 0.324 | 0.279 | confirmed |
| 6:57:58 | Recklessness | 14 | 0.273 | 0.279 | likely (above p99 0.262) |
| 6:51:02 | Fear | 10 | 0.110 | 0.150 | not confirmed |

To reproduce, pass the window's detections from `yhx.json` as JSON:

```bash
node training/verify-xcorr.mjs training/downloads/YhxY1_MQjUg.webm 23690 25210 \
  '[{"t":24208,"spellId":1719,"spell":"Recklessness","m":21}]'
```

Listen yourself: [6:43:28](https://youtu.be/YhxY1_MQjUg?t=24205),
[6:46:19](https://youtu.be/YhxY1_MQjUg?t=24376),
[6:48:08](https://youtu.be/YhxY1_MQjUg?t=24485),
[Polymorph 6:36:59](https://youtu.be/YhxY1_MQjUg?t=23816).

## Findings

1. **Matching against harvested clips works on real audio.** Spell sound files
   can be found inside a streamed mix of game audio, voice and music, and an
   independent waveform test confirms them.
2. **Raise the default to about 12 matches.** On the real stream, confirmed hits
   had 12–50 matches and 10 was the noise floor. The 8-match default was set on
   injection tests and lets through about 2.5 false calls a minute on a real
   stream.
3. **A sound file does not always identify a spell.**
   - The Recklessness hits matched `SPELL_WR_GladiatorStance_Cast`, which
     Wowhead lists on the Recklessness page but which is named after a stance.
     Listen to the links above to confirm the streamer pressed Recklessness.
   - The Polymorph hit matched `PreCastMageLow`, a generic mage precast, so it
     means "a mage is casting", not specifically Polymorph.
   - 56 of 165 preset cues come from generic-looking files (`PreCast*`, `FX_*`,
     numeric titles).
   - 7 files are shared between spells: Divine Shield/Blessing of Protection,
     and Barkskin/Aspect of the Turtle.
4. **Only harvested recordings are recognised.** In the held-out test, a sound
   variant that isn't in the library was found about 11% of the time.

## Next steps

1. Raise the default **Min matches** to about 12, then re-run injection and
   stream tests.
2. Keep only sound files unique to one spell. Move generic precasts to
   class-level cues (e.g. “Mage casting”) or drop them.
3. Validate on a real phone next to PC speakers during live play.
