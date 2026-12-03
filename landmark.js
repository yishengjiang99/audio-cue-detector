/*
 * Landmark (peak-pair) audio fingerprinting, Shazam-style.
 *
 * Spell sounds are fixed recordings that the game replays verbatim, so instead of
 * comparing coarse spectral shape we find spectrogram peaks, pair nearby peaks
 * into hashes (f1, f2, dt), and look for many hash hits that agree on a single
 * time offset against one clip. Additive noise removes some peaks but rarely
 * creates offset-consistent matches, so false alarms stay low.
 *
 * Shared by the browser (app.js) and Node tools (training/). Pure ES module.
 */

import { fft } from "./audio-dsp.js";

export const LANDMARK = {
  rate: 16000,
  fftSize: 512,          // 32 ms window, 31.25 Hz bins
  hop: 128,              // 8 ms frames
  minBin: 4,             // ignore < 125 Hz (rumble, mains hum, phone-mic roll-off)
  maxBin: 232,           // ignore > 7.25 kHz (resampler anti-alias band)
  peakTime: 5,           // local-max neighbourhood: ±5 frames (±40 ms)
  peakFreq: 6,           // … and ±6 bins (±188 Hz)
  peaksPerFrame: 4,      // cap peak density
  peakFloorDb: 8,        // peak must exceed the frame's mean log-magnitude by this
  fanout: 6,             // pairs per anchor peak
  pairMinDt: 2,          // target zone: 16 ms …
  pairMaxDt: 50,         // … to 400 ms after the anchor
  pairMaxDf: 48,         // … within ±1.5 kHz
  maxClipFrames: 375,    // fingerprint at most the first 3 s of a clip
  hashFreqShift: 0,      // drop low bits of peak bins in hashes (1 = 62.5 Hz cells) for drift/reverb tolerance
};

const HANN = Float32Array.from({ length: LANDMARK.fftSize }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (LANDMARK.fftSize - 1)));
const BINS = LANDMARK.maxBin - LANDMARK.minBin;

export function makeHash(f1, f2, dt) {
  return ((f1 & 255) << 14) | ((f2 & 255) << 6) | (dt & 63);
}

/* Streaming spectrogram → peaks → peak-pair hashes. */
export class LandmarkStream {
  constructor() {
    this.buffer = new Float32Array(LANDMARK.fftSize * 4);
    this.length = 0;            // valid samples in buffer
    this.frames = [];           // { index, mag: Float32Array(BINS) }
    this.nextFrame = 0;
    this.re = new Float32Array(LANDMARK.fftSize);
    this.im = new Float32Array(LANDMARK.fftSize);
    this.recentPeaks = [];      // confirmed peaks within pairing reach, for pairing
  }

  /* Feed samples; returns new landmark hashes [{ hash, t }] (t = anchor frame index). */
  push(samples) {
    const out = [];
    let offset = 0;
    while (offset < samples.length) {
      const space = this.buffer.length - this.length;
      const take = Math.min(space, samples.length - offset);
      this.buffer.set(samples.subarray(offset, offset + take), this.length);
      this.length += take;
      offset += take;
      while (this.length >= LANDMARK.fftSize) {
        this.computeFrame(this.buffer.subarray(0, LANDMARK.fftSize));
        this.buffer.copyWithin(0, LANDMARK.hop, this.length);
        this.length -= LANDMARK.hop;
        this.confirmPeaks(out, false);
      }
    }
    return out;
  }

  /* End of input: confirm the trailing frames (whole-clip fingerprinting). */
  flush() {
    const out = [];
    this.confirmPeaks(out, true);
    this.pairAll(out, true);
    return out;
  }

  computeFrame(samples) {
    const { fftSize, minBin } = LANDMARK;
    for (let i = 0; i < fftSize; i += 1) {
      this.re[i] = samples[i] * HANN[i];
      this.im[i] = 0;
    }
    fft(this.re, this.im);
    const mag = new Float32Array(BINS);
    let mean = 0;
    for (let b = 0; b < BINS; b += 1) {
      const k = b + minBin;
      mag[b] = 10 * Math.log10(this.re[k] * this.re[k] + this.im[k] * this.im[k] + 1e-10);
      mean += mag[b];
    }
    this.frames.push({ index: this.nextFrame, mag, mean: mean / BINS, done: false });
    this.nextFrame += 1;
    const keep = LANDMARK.peakTime * 2 + 1;
    if (this.frames.length > keep + 1) this.frames.shift();
  }

  /* A frame is final once peakTime frames after it exist (or at flush). */
  confirmPeaks(out, final) {
    const { peakTime, peakFreq, peaksPerFrame, peakFloorDb } = LANDMARK;
    for (let c = 0; c < this.frames.length; c += 1) {
      const center = this.frames[c];
      if (center.done) continue;
      const futureFrames = this.frames.length - 1 - c;
      if (futureFrames < peakTime && !final) break;
      center.done = true;
      const lo = Math.max(0, c - peakTime);
      const hi = Math.min(this.frames.length - 1, c + peakTime);
      const floor = center.mean + peakFloorDb;
      const candidates = [];
      for (let b = 0; b < BINS; b += 1) {
        const v = center.mag[b];
        if (v < floor) continue;
        let isMax = true;
        for (let f = lo; f <= hi && isMax; f += 1) {
          const m = this.frames[f].mag;
          const b0 = Math.max(0, b - peakFreq);
          const b1 = Math.min(BINS - 1, b + peakFreq);
          for (let k = b0; k <= b1; k += 1) {
            if (m[k] > v || (m[k] === v && (f < c || (f === c && k < b)))) { isMax = false; break; }
          }
        }
        if (isMax) candidates.push({ f: b + LANDMARK.minBin, v });
      }
      candidates.sort((a, z) => z.v - a.v);
      for (const peak of candidates.slice(0, peaksPerFrame)) {
        this.recentPeaks.push({ t: center.index, f: peak.f });
      }
    }
    this.pairAll(out, final);
  }

  /* Pair anchors whose whole target zone is now known. */
  pairAll(out, final) {
    const { fanout, pairMinDt, pairMaxDt, pairMaxDf } = LANDMARK;
    const latestConfirmed = this.recentPeaks.length ? this.recentPeaks[this.recentPeaks.length - 1].t : -1;
    const frontier = this.nextFrame - 1 - LANDMARK.peakTime; // frames ≤ frontier are confirmed
    let firstKeep = 0;
    for (let a = 0; a < this.recentPeaks.length; a += 1) {
      const anchor = this.recentPeaks[a];
      if (anchor.paired) continue;
      if (!final && anchor.t + pairMaxDt > frontier) break;
      anchor.paired = true;
      let made = 0;
      for (let j = a + 1; j < this.recentPeaks.length && made < fanout; j += 1) {
        const target = this.recentPeaks[j];
        const dt = target.t - anchor.t;
        if (dt < pairMinDt) continue;
        if (dt > pairMaxDt) break;
        if (Math.abs(target.f - anchor.f) > pairMaxDf) continue;
        const q = LANDMARK.hashFreqShift;
        out.push({ hash: makeHash(anchor.f >> q, target.f >> q, dt), t: anchor.t });
        made += 1;
      }
    }
    // Drop anchors that can no longer be a pair target for an unpaired anchor.
    const oldestUnpaired = this.recentPeaks.find((p) => !p.paired);
    const cutoff = oldestUnpaired ? oldestUnpaired.t : latestConfirmed - pairMaxDt;
    while (firstKeep < this.recentPeaks.length && this.recentPeaks[firstKeep].t < cutoff) firstKeep += 1;
    if (firstKeep) this.recentPeaks.splice(0, firstKeep);
  }
}

/* Fingerprint a whole clip: returns [[hash, t], ...] with t relative to the clip start. */
export function fingerprintClip(samples) {
  const maxSamples = LANDMARK.maxClipFrames * LANDMARK.hop + LANDMARK.fftSize;
  const stream = new LandmarkStream();
  const clip = samples.length > maxSamples ? samples.subarray(0, maxSamples) : samples;
  const hashes = [...stream.push(clip), ...stream.flush()];
  return hashes.map(({ hash, t }) => [hash, t]);
}

const CONSUMED_SLOP = 12; // frames (~100 ms)

/*
 * Live matcher: push() 16 kHz samples, get verdicts when enough hashes from one
 * clip agree on the same time offset within the recent window.
 *
 * cues: [{ landmarks: [[hash, t], ...], group?, ...meta }]. `group` (e.g. the spell)
 * makes variants of one sound share suppression.
 */
export class LandmarkMatcher {
  constructor(cues, { minMatches = 8, windowSec = 2.5, offsetSlop = 1 } = {}) {
    this.cues = cues;
    this.minMatches = minMatches;
    this.offsetSlop = offsetSlop;
    this.windowFrames = Math.round(windowSec * LANDMARK.rate / LANDMARK.hop);
    this.index = new Map();
    cues.forEach((cue, c) => {
      for (const [hash, t] of cue.landmarks || []) {
        let list = this.index.get(hash);
        if (!list) { list = []; this.index.set(hash, list); }
        list.push(c, t);
      }
      cue.landmarkCount = (cue.landmarks || []).length;
      cue.lengthFrames = (cue.landmarks || []).reduce((max, [, t]) => Math.max(max, t), 0) + LANDMARK.pairMaxDt;
      if (cue.group === undefined) cue.group = c;
    });
    this.stream = new LandmarkStream();
    this.hits = [];          // { frame, key } in arrival order
    this.counts = new Map(); // key = cue * 65536 + (offset & 0xffff) → count
    this.consumed = [];      // reported sound instances: { group, offset, until }
  }

  setMinMatches(value) { this.minMatches = value; }

  push(samples) {
    const verdicts = [];
    const hashes = this.stream.push(samples);
    const now = this.stream.nextFrame;
    for (const { hash, t } of hashes) {
      const list = this.index.get(hash);
      if (!list) continue;
      for (let i = 0; i < list.length; i += 2) {
        const cue = list[i];
        const offset = t - list[i + 1];
        const key = cue * 65536 + (offset & 0xffff);
        this.hits.push({ frame: t, key });
        this.counts.set(key, (this.counts.get(key) || 0) + 1);
      }
    }
    // Expire old hits.
    let drop = 0;
    while (drop < this.hits.length && this.hits[drop].frame < now - this.windowFrames) {
      const { key } = this.hits[drop];
      const left = this.counts.get(key) - 1;
      if (left) this.counts.set(key, left); else this.counts.delete(key);
      drop += 1;
    }
    if (drop) this.hits.splice(0, drop);

    // Score each (cue, offset) with neighbouring offsets (timing jitter of ±slop frames).
    const best = new Map(); // cue → { count, offset }
    for (const [key, count] of this.counts) {
      const cue = Math.floor(key / 65536);
      const offset = key & 0xffff;
      let total = count;
      for (let s = 1; s <= this.offsetSlop; s += 1) {
        total += (this.counts.get(cue * 65536 + ((offset + s) & 0xffff)) || 0);
        total += (this.counts.get(cue * 65536 + ((offset - s) & 0xffff)) || 0);
      }
      const prev = best.get(cue);
      if (!prev || total > prev.count) best.set(cue, { count: total, offset });
    }
    // offset = stream frame where the clip started (16-bit wrapped). An instance already
    // reported for this group near this offset is the same sound still playing.
    this.consumed = this.consumed.filter((entry) => entry.until >= now);
    const near = (a, b) => Math.abs(((a - b + 32768) & 0xffff) - 32768) <= CONSUMED_SLOP;
    const candidates = [...best.entries()]
      .filter(([, hit]) => hit.count >= this.minMatches)
      .sort((a, b) => b[1].count - a[1].count);
    for (const [cue, { count, offset }] of candidates) {
      const group = this.cues[cue].group;
      // Same group already reported, or a stronger cue matched the same moment (shared sound files).
      if (this.consumed.some((e) => near(e.offset, offset) && (e.group === group || e.at === now))) continue;
      verdicts.push({ cueIndex: cue, matches: count, score: count / (count + this.minMatches) });
      this.consumed.push({ group, offset, at: now, until: now + this.cues[cue].lengthFrames + this.windowFrames });
    }
    let bestCount = 0;
    for (const { count } of best.values()) bestCount = Math.max(bestCount, count);
    return { verdicts, frame: now, bestCount };
  }
}
