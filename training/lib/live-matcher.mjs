/*
 * Offline replica of cue-processor.js (the phone's AudioWorklet) for testing
 * detection on recorded audio. Same frames, silence gate, history, template cap,
 * length stride, threshold and history reset — so scores match what the phone
 * would compute on the same 16 kHz samples.
 *
 * Scoring is mathematically identical to the worklet but faster: each new frame
 * is dotted once against every template frame, and match scores are diagonal
 * sums over those cached rows.
 */

import { fft, makeMelFilters } from "../../audio-dsp.js";

export const RATE = 16000;
const FFT_SIZE = 512;
export const HOP = 256;
const MEL_COUNT = 18;
const HISTORY_LIMIT = 90;
const MAX_TEMPLATE_FRAMES = 48;
const LENGTH_STRIDE = 2;
const SILENCE_RMS = 0.002;

const HANN = Float32Array.from({ length: FFT_SIZE }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FFT_SIZE - 1)));

function sparseFilters() {
  return makeMelFilters(RATE, FFT_SIZE, MEL_COUNT).map((weights) => {
    const start = weights.findIndex((w) => w > 0);
    const end = weights.length - [...weights].reverse().findIndex((w) => w > 0);
    return { start: Math.max(0, start), weights: Float32Array.from(weights.slice(Math.max(0, start), end)) };
  });
}

export class LiveMatcher {
  constructor(cues, { threshold = 0.86, minFrames = 5 } = {}) {
    this.threshold = threshold;
    this.minFrames = minFrames;
    this.filters = sparseFilters();
    this.cues = cues;
    let total = 0;
    this.offsets = cues.map((cue) => {
      const offset = total;
      cue.templateLength = Math.min(cue.features.length, MAX_TEMPLATE_FRAMES);
      total += cue.templateLength;
      return offset;
    });
    this.totalFrames = total;
    this.templates = new Float32Array(total * MEL_COUNT);
    cues.forEach((cue, c) => {
      for (let i = 0; i < cue.templateLength; i += 1) {
        for (let j = 0; j < MEL_COUNT; j += 1) {
          this.templates[(this.offsets[c] + i) * MEL_COUNT + j] = cue.features[i][j] || 0;
        }
      }
    });
    this.rows = [];
    this.re = new Float32Array(FFT_SIZE);
    this.im = new Float32Array(FFT_SIZE);
    this.mel = new Float32Array(MEL_COUNT);
    this.frame = new Float32Array(MEL_COUNT);
  }

  /* window: Float32Array(512) of the most recent samples. Returns { verdict, best }. */
  analyze(window) {
    let energy = 0;
    for (let i = 0; i < FFT_SIZE; i += 1) {
      const v = window[i];
      energy += v * v;
      this.re[i] = v * HANN[i];
      this.im[i] = 0;
    }
    if (Math.sqrt(energy / FFT_SIZE) < SILENCE_RMS) return { verdict: null, best: null };
    fft(this.re, this.im);

    let mean = 0;
    for (let m = 0; m < MEL_COUNT; m += 1) {
      const { start, weights } = this.filters[m];
      let sum = 0;
      for (let k = 0; k < weights.length; k += 1) sum += weights[k] * Math.hypot(this.re[start + k], this.im[start + k]);
      this.mel[m] = Math.log1p(sum);
      mean += this.mel[m];
    }
    mean /= MEL_COUNT;
    let norm = 0;
    for (let m = 0; m < MEL_COUNT; m += 1) {
      this.frame[m] = this.mel[m] - mean;
      norm += this.frame[m] * this.frame[m];
    }
    norm = Math.sqrt(norm) || 1;

    const row = new Float32Array(this.totalFrames);
    for (let t = 0; t < this.totalFrames; t += 1) {
      let dot = 0;
      const base = t * MEL_COUNT;
      for (let j = 0; j < MEL_COUNT; j += 1) dot += this.frame[j] * this.templates[base + j];
      row[t] = dot / norm;
    }
    this.rows.push(row);
    if (this.rows.length > HISTORY_LIMIT) this.rows.shift();

    const histLen = this.rows.length;
    let bestScore = -1;
    let bestCue = -1;
    const perCue = new Float32Array(this.cues.length).fill(-1);
    for (let c = 0; c < this.cues.length; c += 1) {
      const maxLen = Math.min(histLen, this.cues[c].templateLength);
      if (maxLen < this.minFrames) continue;
      const offset = this.offsets[c];
      let best = -1;
      for (let length = this.minFrames; ; length += LENGTH_STRIDE) {
        if (length > maxLen) length = maxLen;
        const base = histLen - length;
        let total = 0;
        for (let i = 0; i < length; i += 1) total += this.rows[base + i][offset + i];
        const score = total / length;
        if (score > best) best = score;
        if (length === maxLen) break;
      }
      perCue[c] = best;
      if (best > bestScore) { bestScore = best; bestCue = c; }
    }

    let verdict = null;
    if (bestCue >= 0 && bestScore >= this.threshold) {
      verdict = { cueIndex: bestCue, score: bestScore };
      this.rows = [];
    }
    return { verdict, best: { cueIndex: bestCue, score: bestScore }, perCue };
  }
}

/* Mirrors app.js handleWorkletVerdict + fireAction: per-spell refractory, per-action global cooldown. */
export class CallPolicy {
  constructor({ refractoryMs = 1400, globalCooldownMs = 2000, attackLeadSec = 0.5 } = {}) {
    Object.assign(this, { refractoryMs, globalCooldownMs, attackLeadSec });
    this.lastHit = new Map();
    this.lastAction = { PUSH: -Infinity, PULL: -Infinity };
  }

  /* Returns the call the phone would make now (or a scheduled one), or null. */
  onVerdict(cue, timeSec, score) {
    const ms = timeSec * 1000;
    const key = cue.metadata?.spellId != null ? `spell:${cue.metadata.spellId}` : cue.label;
    if (ms - (this.lastHit.get(key) ?? -Infinity) <= this.refractoryMs) return null;
    this.lastHit.set(key, ms);
    const role = cue.metadata?.role;
    const spell = cue.metadata?.spellName || cue.label;
    if (role === "defensive") {
      const duration = Number(cue.metadata?.buffDuration) || 8;
      return { kind: "scheduled", say: "Attack", atSec: timeSec + Math.max(0, duration - this.attackLeadSec), spell, role, score };
    }
    const action = role === "threat" ? "PULL" : role === "cc" ? "PUSH" : cue.action;
    if (action !== "PUSH" && action !== "PULL") return null;
    if (ms - this.lastAction[action] <= this.globalCooldownMs) return null;
    this.lastAction[action] = ms;
    return { kind: "now", say: action === "PULL" ? "Run" : "Attack", atSec: timeSec, spell, role, score };
  }
}
