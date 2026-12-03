/* AudioWorkletProcessor: live mic analysis runs in process(); verdicts post to main thread. */

const FFT_SIZE = 512;
const HOP = 256;
const MEL_COUNT = 18;
const HISTORY_LIMIT = 90;
// Fingerprints are computed at 16 kHz; analysis always runs at this rate.
const ANALYSIS_RATE = 16000;
const ANTI_ALIAS_HZ = 7200;

/* RBJ low-pass biquad, used twice (4th order) before decimating to 16 kHz. */
function makeLowpass(rate, cutoff) {
  const w0 = 2 * Math.PI * cutoff / rate;
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const cos = Math.cos(w0);
  const a0 = 1 + alpha;
  const b0 = (1 - cos) / 2 / a0;
  return {
    b0, b1: (1 - cos) / a0, b2: b0,
    a1: (-2 * cos) / a0, a2: (1 - alpha) / a0,
    x1: 0, x2: 0, y1: 0, y2: 0,
  };
}

function runBiquad(f, x) {
  const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
  f.x2 = f.x1; f.x1 = x; f.y2 = f.y1; f.y1 = y;
  return y;
}

function hzToMel(hz) { return 2595 * Math.log10(1 + hz / 700); }
function melToHz(mel) { return 700 * (10 ** (mel / 2595) - 1); }

function makeMelFilters(sampleRate) {
  const minMel = hzToMel(40);
  const maxMel = hzToMel(sampleRate / 2);
  const points = Array.from({ length: MEL_COUNT + 2 }, (_, i) => melToHz(minMel + (maxMel - minMel) * i / (MEL_COUNT + 1)));
  return Array.from({ length: MEL_COUNT }, (_, i) => {
    const left = points[i], center = points[i + 1], right = points[i + 2];
    return Array.from({ length: FFT_SIZE / 2 }, (_, bin) => {
      const hz = bin * sampleRate / FFT_SIZE;
      if (hz < left || hz > right) return 0;
      return hz <= center ? (hz - left) / (center - left) : (right - hz) / (right - center);
    });
  });
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = -2 * Math.PI / len;
    const wlenRe = Math.cos(angle), wlenIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wRe = 1, wIm = 0;
      for (let j = 0; j < len / 2; j += 1) {
        const uRe = re[i + j], uIm = im[i + j];
        const vRe = re[i + j + len / 2] * wRe - im[i + j + len / 2] * wIm;
        const vIm = re[i + j + len / 2] * wIm + im[i + j + len / 2] * wRe;
        re[i + j] = uRe + vRe; im[i + j] = uIm + vIm;
        re[i + j + len / 2] = uRe - vRe; im[i + j + len / 2] = uIm - vIm;
        [wRe, wIm] = [wRe * wlenRe - wIm * wlenIm, wRe * wlenIm + wIm * wlenRe];
      }
    }
  }
}

function melFrame(samples, filters) {
  let rms = 0;
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i += 1) {
    const value = samples[i];
    rms += value * value;
    re[i] = value * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FFT_SIZE - 1)));
  }
  rms = Math.sqrt(rms / FFT_SIZE);
  if (rms < 0.002) return { frame: null, rms, spectrum: null };
  fft(re, im);
  const spectrum = new Float32Array(FFT_SIZE / 2);
  for (let i = 0; i < spectrum.length; i += 1) spectrum[i] = Math.hypot(re[i], im[i]);
  const mel = filters.map((filter) => Math.log1p(filter.reduce((sum, weight, i) => sum + weight * spectrum[i], 0)));
  const mean = mel.reduce((a, b) => a + b, 0) / mel.length;
  const centered = mel.map((value) => value - mean);
  const norm = Math.hypot(...centered) || 1;
  return { frame: Float32Array.from(centered, (value) => value / norm), rms, spectrum };
}

// Phones run this on the audio thread: cap template length and score every 2nd
// match length so ~100 preset cues stay well inside the 16 ms hop budget.
const MAX_TEMPLATE_FRAMES = 48;
const LENGTH_STRIDE = 2;

function flattenTemplate(frames) {
  const length = Math.min(frames.length, MAX_TEMPLATE_FRAMES);
  const data = new Float32Array(length * MEL_COUNT);
  for (let i = 0; i < length; i += 1) {
    for (let j = 0; j < MEL_COUNT; j += 1) data[i * MEL_COUNT + j] = frames[i][j] || 0;
  }
  return { data, length };
}

/* Best mean cosine between the newest `length` observed frames and the template's first `length` frames. */
function scoreSequence(history, template, minFrames) {
  const histLen = history.length;
  const maxLen = Math.min(histLen, template.length);
  if (maxLen < minFrames) return { score: -1 };
  const tpl = template.data;
  let best = -1;
  for (let length = minFrames; ; length += LENGTH_STRIDE) {
    if (length > maxLen) length = maxLen;
    const base = histLen - length;
    let total = 0;
    for (let i = 0; i < length; i += 1) {
      const obs = history[base + i];
      const off = i * MEL_COUNT;
      for (let j = 0; j < MEL_COUNT; j += 1) total += obs[j] * tpl[off + j];
    }
    const score = total / length;
    if (score > best) best = score;
    if (length === maxLen) break;
  }
  return { score: best };
}

class CueProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.filters = makeMelFilters(ANALYSIS_RATE);
    // Resample input to 16 kHz when the context runs at the device rate (iOS, Firefox).
    this.step = sampleRate / ANALYSIS_RATE;
    this.resampling = Math.abs(this.step - 1) > 1e-6;
    this.lowpass = this.resampling && this.step > 1
      ? [makeLowpass(sampleRate, ANTI_ALIAS_HZ), makeLowpass(sampleRate, ANTI_ALIAS_HZ)]
      : [];
    this.phase = 0;
    this.prevInput = 0;
    this.sampleRing = new Float32Array(FFT_SIZE);
    this.ringWrite = 0;
    this.samplesSinceHop = 0;
    this.featureHistory = [];
    this.liveCapture = new Float32Array(ANALYSIS_RATE * 4);
    this.captureWrite = 0;
    this.cues = [];
    this.threshold = 0.86;
    this.minFrames = 5;
    this.metricsCounter = 0;
    this.port.onmessage = (event) => this.onConfig(event.data);
  }

  onConfig(message) {
    if (message.type === "config") {
      this.threshold = message.threshold ?? this.threshold;
      this.minFrames = message.minFrames ?? this.minFrames;
    }
    if (message.type === "cues") {
      this.cues = (message.cues || []).map((cue) => ({ ...cue, template: flattenTemplate(cue.features || []) }));
    }
  }

  pushSample(value) {
    this.sampleRing[this.ringWrite] = value;
    this.ringWrite = (this.ringWrite + 1) % FFT_SIZE;
    this.liveCapture[this.captureWrite] = value;
    this.captureWrite = (this.captureWrite + 1) % this.liveCapture.length;
    this.samplesSinceHop += 1;
  }

  /* Feed one device-rate sample; emits 16 kHz samples via linear interpolation. */
  pushInput(value) {
    if (!this.resampling) {
      this.pushSample(value);
      return;
    }
    let filtered = value;
    for (const f of this.lowpass) filtered = runBiquad(f, filtered);
    // phase = position of the next output sample, in input samples, relative to prevInput.
    while (this.phase <= 1) {
      this.pushSample(this.prevInput + (filtered - this.prevInput) * this.phase);
      this.phase += this.step;
    }
    this.phase -= 1;
    this.prevInput = filtered;
  }

  readWindow() {
    const window = new Float32Array(FFT_SIZE);
    const start = (this.ringWrite + FFT_SIZE - FFT_SIZE) % FFT_SIZE;
    for (let i = 0; i < FFT_SIZE; i += 1) {
      window[i] = this.sampleRing[(start + i) % FFT_SIZE];
    }
    return window;
  }

  analyzeFrame() {
    const { frame, rms, spectrum } = melFrame(this.readWindow(), this.filters);
    if (!frame) return { rms, spectrum, verdict: null };
    this.featureHistory.push(frame);
    if (this.featureHistory.length > HISTORY_LIMIT) this.featureHistory.shift();

    let best = { score: -1, cueIndex: -1 };
    for (let i = 0; i < this.cues.length; i += 1) {
      const scored = scoreSequence(this.featureHistory, this.cues[i].template, this.minFrames);
      if (scored.score > best.score) best = { score: scored.score, cueIndex: i };
    }

    let verdict = null;
    if (best.cueIndex >= 0 && best.score >= this.threshold) {
      const cue = this.cues[best.cueIndex];
      verdict = {
        type: "verdict",
        action: cue.action,
        label: cue.label,
        role: cue.role || null,
        key: cue.key || cue.label,
        spellName: cue.spellName || cue.label,
        buffDuration: cue.buffDuration ?? null,
        score: best.score,
      };
      this.featureHistory = [];
    }
    return { rms, spectrum, verdict, bestScore: Math.max(0, best.score) };
  }

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!input) return true;

    if (output) output.set(input);

    let blockRms = 0;
    for (let i = 0; i < input.length; i += 1) {
      blockRms += input[i] * input[i];
      this.pushInput(input[i]);
    }
    blockRms = Math.sqrt(blockRms / input.length);

    if (this.samplesSinceHop >= HOP) {
      this.samplesSinceHop -= HOP;
      const result = this.analyzeFrame();
      if (result.verdict) {
        this.port.postMessage(result.verdict);
      }
      this.metricsCounter += 1;
      if (this.metricsCounter % 4 === 0) {
        const captureLength = Math.min(this.liveCapture.length, ANALYSIS_RATE * 2);
        const capture = new Float32Array(captureLength);
        const start = (this.captureWrite + this.liveCapture.length - captureLength) % this.liveCapture.length;
        for (let i = 0; i < captureLength; i += 1) {
          capture[i] = this.liveCapture[(start + i) % this.liveCapture.length];
        }
        this.port.postMessage({
          type: "metrics",
          rms: result.rms ?? blockRms,
          bestScore: result.bestScore ?? 0,
          waveform: Float32Array.from(input),
          spectrum: result.spectrum ? Float32Array.from(result.spectrum) : null,
          capture,
        });
      }
    }

    return true;
  }
}

registerProcessor("cue-processor", CueProcessor);