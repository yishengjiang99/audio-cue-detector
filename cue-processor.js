/*
 * AudioWorkletProcessor: resamples live mic input to 16 kHz and streams it to the
 * main thread in ~128 ms chunks. Matching (landmark.js) runs on the main thread.
 */

// Landmark fingerprints are computed at 16 kHz; the stream always runs at this rate.
const ANALYSIS_RATE = 16000;
const CHUNK = 2048;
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

class CueProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // Resample when the context runs at the device rate (iOS, Firefox).
    this.step = sampleRate / ANALYSIS_RATE;
    this.resampling = Math.abs(this.step - 1) > 1e-6;
    this.lowpass = this.resampling && this.step > 1
      ? [makeLowpass(sampleRate, ANTI_ALIAS_HZ), makeLowpass(sampleRate, ANTI_ALIAS_HZ)]
      : [];
    this.phase = 0;
    this.prevInput = 0;
    this.chunk = new Float32Array(CHUNK);
    this.filled = 0;
  }

  pushSample(value) {
    this.chunk[this.filled] = value;
    this.filled += 1;
    if (this.filled === CHUNK) {
      let energy = 0;
      for (let i = 0; i < CHUNK; i += 1) energy += this.chunk[i] * this.chunk[i];
      const samples = this.chunk;
      this.port.postMessage({ type: "samples", samples, rms: Math.sqrt(energy / CHUNK) }, [samples.buffer]);
      this.chunk = new Float32Array(CHUNK);
      this.filled = 0;
    }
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

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!input) return true;
    if (output) output.set(input);
    for (let i = 0; i < input.length; i += 1) this.pushInput(input[i]);
    return true;
  }
}

registerProcessor("cue-processor", CueProcessor);
