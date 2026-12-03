import {
  parseCombatLog,
  filterEventsInRecording,
  eventToLabel,
  suggestAlignmentOffset,
  buildAudioEnvelope,
} from "./combat-log.js";
import { fingerprintClip, LandmarkMatcher } from "./landmark.js";

const LOOPBACK_DEVICE_PATTERN = /loopback|blackhole|soundflower|vb-audio|virtual|cable output|stereo mix|what u hear|aggregate device|multi[- ]output|monitor of/i;

const ANALYSIS_SAMPLE_RATE = 16000;
const PRESET_URL = "./presets/wowhead-fingerprints.json";
const SPOKEN_PHRASE = { PUSH: "Attack", PULL: "Run" };
const SELF_TRIGGER_GUARD_MS = 300;
const LIVE_CAPTURE_SAMPLES = ANALYSIS_SAMPLE_RATE * 4;

class AdvisoryAudioQueue {
  constructor(audioContext) {
    this.audioContext = audioContext;
    this.queue = [];
    this.playing = false;
    this.spoken = [];
  }

  /* cue: { action, detail? } — detail is the spell name, spoken when enabled. */
  enqueue(cue) {
    const action = normalizeAction(typeof cue === "string" ? cue : cue.action);
    if (action === "NEUTRAL" || !el.playTone.checked) return;
    const detail = typeof cue === "string" ? "" : cue.detail || "";
    this.queue.push({ action, detail });
    if (navigator.vibrate) navigator.vibrate(action === "PULL" ? [120, 60, 120] : 200);
    this.drain();
  }

  async drain() {
    if (this.playing || !this.queue.length) return;
    this.playing = true;
    while (this.queue.length) {
      const cue = this.queue.shift();
      state.suppressUntil = Number.POSITIVE_INFINITY;
      if (el.speakCues.checked && window.speechSynthesis) await this.speak(cue);
      else await this.playTone(cue.action);
      state.suppressUntil = performance.now() + SELF_TRIGGER_GUARD_MS;
    }
    this.playing = false;
  }

  speak({ action, detail }) {
    const text = [SPOKEN_PHRASE[action], el.speakSpellName.checked ? detail : ""].filter(Boolean).join(", ");
    this.spoken.push(text);
    return new Promise((resolve) => {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = 1.25;
      utterance.pitch = action === "PULL" ? 0.8 : 1.15;
      utterance.volume = 1;
      const done = () => { window.clearTimeout(fallback); resolve(); };
      const fallback = window.setTimeout(done, 2500);
      utterance.onend = done;
      utterance.onerror = done;
      window.speechSynthesis.speak(utterance);
    });
  }

  playTone(action) {
    return new Promise((resolve) => {
      const now = this.audioContext.currentTime;
      const oscillator = this.audioContext.createOscillator();
      const gain = this.audioContext.createGain();
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(action === "PUSH" ? 880 : 330, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.08, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
      oscillator.connect(gain).connect(this.audioContext.destination);
      oscillator.onended = resolve;
      oscillator.start(now);
      oscillator.stop(now + 0.22);
    });
  }

  clear() {
    this.queue = [];
    window.speechSynthesis?.cancel();
  }
}

/* iOS only lets speech play after it was started inside a user gesture. */
function unlockSpeech() {
  if (!window.speechSynthesis || state.speechUnlocked) return;
  const utterance = new SpeechSynthesisUtterance(" ");
  utterance.volume = 0;
  window.speechSynthesis.speak(utterance);
  state.speechUnlocked = true;
}

const state = {
  audioContext: null,
  workletNode: null,
  muteGain: null,
  workletReady: false,
  advisoryQueue: null,
  mediaStream: null,
  microphoneReady: false,
  source: null,
  cues: [],
  liveCapture: [],          // recent 16 kHz chunks from the worklet (~4 s)
  matcher: null,            // LandmarkMatcher over the cue library
  analyser: null,
  spectrumRaf: 0,
  lastHitByCue: new Map(),
  lastActionAt: { PUSH: -Infinity, PULL: -Infinity, NEUTRAL: -Infinity },
  suppressUntil: 0,
  speechUnlocked: false,
  decisionResetId: 0,
  defensiveTimers: new Map(),
  timerTickId: 0,
  wakeLock: null,
  actionMap: {
    alarm: "PULL",
    warning: "PULL",
    reset: "PULL",
    kite: "PULL",
    line: "PULL",
    "detected-stealth": "PULL",
    horn: "PUSH",
    go: "PUSH",
    pressure: "PUSH",
    push: "PUSH",
  },
  session: {
    recorder: null,
    chunks: [],
    audioBuffer: null,
    envelope: [],
    events: [],
    proposals: [],
    activeProposalId: null,
    playingSource: null,
  },
};

const el = Object.fromEntries(
  [
    "audioState", "cueCount", "serviceState", "chooseMicrophone", "deviceSelect",
    "microphoneState",
    "cueFiles", "actionMap", "minMatches", "minMatchesValue",
    "refractory", "refractoryValue", "globalCooldown",
    "globalCooldownValue", "startService", "stopService", "decision",
    "inputLevel", "bestScore", "eventLog", "clearLog", "playTone",
    "waveformCanvas", "spectrumCanvas", "recordLiveCue", "cueLibrary",
    "libraryEmpty", "libraryFilter", "exportFingerprints", "importFingerprints",
    "startSession", "stopSession", "sessionAudioFile", "combatLogFile",
    "logOffset", "logOffsetValue", "suggestOffset", "generateProposals",
    "sessionProgress", "sessionProgressLabel", "sessionTimeline",
    "proposalList", "proposalCount", "proposalEmpty", "recordDialog",
    "recordLabel", "recordAction", "recordNotes", "confirmRecord",
    "proposalDialog", "proposalLabel", "proposalAction", "proposalStart",
    "proposalEnd", "proposalDirection", "proposalNotes", "playProposal",
    "confirmProposal", "heroStart", "visualizers", "speakCues", "speakSpellName",
    "attackLead", "attackLeadValue", "defenseTimers", "loadPreset", "libraryStatus",
  ].map((id) => [id, document.getElementById(id)]),
);

const waveformCtx = el.waveformCanvas.getContext("2d");
const spectrumCtx = el.spectrumCanvas.getContext("2d");
const timelineCtx = el.sessionTimeline.getContext("2d");

function setService(text) { el.serviceState.textContent = text; }
function cueId() { return `cue-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; }

function normalizeAction(action) {
  const value = String(action || "").trim().toUpperCase();
  if (["PUSH", "ATTACK", "GO", "FORWARD"].includes(value)) return "PUSH";
  if (["PULL", "RUN", "RESET", "KITE", "LINE"].includes(value)) return "PULL";
  return "NEUTRAL";
}

function normalizeActionMap(map) {
  return Object.fromEntries(
    Object.entries(map || {}).map(([needle, action]) => [needle, normalizeAction(action)]),
  );
}

function inferAction(name) {
  const lower = name.toLowerCase();
  for (const [needle, action] of Object.entries(state.actionMap)) {
    if (lower.includes(needle.toLowerCase())) return normalizeAction(action);
  }
  return "NEUTRAL";
}

function isLoopbackDeviceLabel(label) {
  return LOOPBACK_DEVICE_PATTERN.test(String(label || ""));
}

function isMicrophoneDevice(device) {
  return device.kind === "audioinput" && !isLoopbackDeviceLabel(device.label);
}

function microphoneConstraints(deviceId) {
  return {
    audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  };
}

function createAudioContext(preferAnalysisRate = true) {
  if (preferAnalysisRate) {
    try {
      return new AudioContext({ sampleRate: ANALYSIS_SAMPLE_RATE });
    } catch {
      // Some browsers reject non-native rates; the worklet resamples instead.
    }
  }
  return new AudioContext();
}

async function ensureAudioContext() {
  if (!state.audioContext) {
    state.audioContext = createAudioContext();
    state.advisoryQueue = new AdvisoryAudioQueue(state.audioContext);
  }
  if (state.audioContext.state !== "running") await state.audioContext.resume();
  el.audioState.textContent = state.audioContext.state;
  updateControlStates();
}

async function ensureWorklet() {
  await ensureAudioContext();
  if (state.workletReady) return;
  await state.audioContext.audioWorklet.addModule(new URL("./cue-processor.js", import.meta.url));
  state.workletReady = true;
}

function cueGroup(cue) {
  return cue.metadata?.spellId != null ? `spell:${cue.metadata.spellId}` : cue.id;
}

/* Rebuild the landmark index whenever the cue library changes. */
function rebuildMatcher() {
  const cues = state.cues
    .filter((cue) => cue.landmarks?.length)
    .map((cue) => ({ landmarks: cue.landmarks, group: cueGroup(cue), cue }));
  state.matcher = cues.length ? new LandmarkMatcher(cues, { minMatches: Number(el.minMatches.value) }) : null;
}

function syncMatcherConfig() {
  state.matcher?.setMinMatches(Number(el.minMatches.value));
}

function setMicrophoneState(text) {
  el.microphoneState.textContent = text;
}

async function refreshDevices(preferredDeviceId = "") {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const microphones = devices.filter(isMicrophoneDevice);
  const previous = preferredDeviceId || el.deviceSelect.value;

  el.deviceSelect.replaceChildren();
  if (!microphones.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No microphones found";
    el.deviceSelect.append(option);
    return;
  }

  for (const [index, device] of microphones.entries()) {
    const option = document.createElement("option");
    option.value = device.deviceId;
    option.textContent = device.label || `Microphone ${index + 1}`;
    el.deviceSelect.append(option);
  }

  const selected = microphones.find((device) => device.deviceId === previous);
  el.deviceSelect.value = selected?.deviceId || microphones[0].deviceId;
}

async function chooseMicrophone() {
  await ensureAudioContext();
  setMicrophoneState("Requesting access…");

  let probeStream = null;
  try {
    if (!el.deviceSelect.options.length || !el.deviceSelect.value) {
      probeStream = await navigator.mediaDevices.getUserMedia(microphoneConstraints());
      probeStream.getTracks().forEach((track) => track.stop());
      probeStream = null;
      await refreshDevices();
    }

    const deviceId = el.deviceSelect.value;
    if (!deviceId) {
      setMicrophoneState("No microphone available");
      state.microphoneReady = false;
      updateControlStates();
      return;
    }

    state.mediaStream?.getTracks().forEach((track) => track.stop());
    if (state.workletNode) stop();

    state.mediaStream = await navigator.mediaDevices.getUserMedia(microphoneConstraints(deviceId));
    state.microphoneReady = true;
    setMicrophoneState(el.deviceSelect.selectedOptions[0]?.textContent || "Microphone ready");
    updateControlStates();
  } catch (error) {
    state.microphoneReady = false;
    setMicrophoneState("Microphone access denied");
    setService("Idle");
    updateControlStates();
    throw error;
  } finally {
    probeStream?.getTracks().forEach((track) => track.stop());
  }
}

async function getMicrophoneStream() {
  if (!state.microphoneReady || !state.mediaStream) {
    throw new Error("Choose a microphone before starting audio capture.");
  }
  const deviceId = el.deviceSelect.value;
  const [track] = state.mediaStream.getAudioTracks();
  if (track?.getSettings().deviceId === deviceId && track.readyState === "live") {
    return state.mediaStream;
  }
  await chooseMicrophone();
  return state.mediaStream;
}

async function decodeToMono16k(arrayBuffer) {
  const decoded = await state.audioContext.decodeAudioData(arrayBuffer.slice(0));
  const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000), 16000);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  return rendered;
}

/* Buffers here are always 16 kHz mono (decodeToMono16k, live capture, session slices). */
async function cueLandmarksFromBuffer(buffer) {
  return fingerprintClip(buffer.getChannelData(0));
}

async function cueLandmarks(file) {
  const rendered = await decodeToMono16k(await file.arrayBuffer());
  return cueLandmarksFromBuffer(rendered);
}

function analyzeStereoBalance(buffer) {
  if (buffer.numberOfChannels < 2) return { balance: 0, approximate: true, note: "mono source" };
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  let leftEnergy = 0;
  let rightEnergy = 0;
  const step = Math.max(1, Math.floor(left.length / 2000));
  for (let i = 0; i < left.length; i += step) {
    leftEnergy += left[i] * left[i];
    rightEnergy += right[i] * right[i];
  }
  const total = leftEnergy + rightEnergy || 1;
  const balance = (rightEnergy - leftEnergy) / total;
  let direction = "center";
  if (balance > 0.15) direction = "right";
  if (balance < -0.15) direction = "left";
  return { balance, direction, approximate: true };
}

async function loadCueFiles(files) {
  await ensureAudioContext();
  setService("Indexing");
  for (const file of files) {
    const landmarks = await cueLandmarks(file);
    if (!landmarks.length) continue;
    state.cues.push({
      id: cueId(),
      label: file.name.replace(/\.[^.]+$/, ""),
      action: inferAction(file.name),
      landmarks,
      source: "file",
      metadata: { fileName: file.name },
      createdAt: Date.now(),
    });
  }
  refreshCueUI();
  rebuildMatcher();
  setService("Idle");
  updateControlStates();
}

function setDecision(action) {
  const normalized = normalizeAction(action).toLowerCase();
  el.decision.className = `decision ${normalized}`;
  el.decision.textContent = normalizeAction(action);
}

function playAdvisoryTone(cue) {
  state.advisoryQueue?.enqueue(cue);
}

/* Small DOM builder so labels from files, logs, and Wowhead never become HTML. */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "className") node.className = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

function logEvent(event) {
  el.eventLog.prepend(h("li", {},
    h("span", {}, event.time),
    h("strong", {}, event.action),
    h("span", {}, event.label),
    h("span", {}, typeof event.score === "number" ? event.score.toFixed(3) : ""),
  ));
}

function drawWaveform(timeData) {
  const { width, height } = el.waveformCanvas;
  waveformCtx.clearRect(0, 0, width, height);
  waveformCtx.fillStyle = "#111719";
  waveformCtx.fillRect(0, 0, width, height);
  waveformCtx.strokeStyle = "#61a8ff";
  waveformCtx.lineWidth = 1.5;
  waveformCtx.beginPath();
  const mid = height / 2;
  for (let i = 0; i < timeData.length; i += 1) {
    const x = (i / timeData.length) * width;
    const y = mid + timeData[i] * mid * 0.9;
    if (i === 0) waveformCtx.moveTo(x, y);
    else waveformCtx.lineTo(x, y);
  }
  waveformCtx.stroke();
}

function drawSpectrum(freqData) {
  const { width, height } = el.spectrumCanvas;
  spectrumCtx.clearRect(0, 0, width, height);
  spectrumCtx.fillStyle = "#111719";
  spectrumCtx.fillRect(0, 0, width, height);
  const bars = 48;
  const step = Math.max(1, Math.floor(freqData.length / bars));
  const barWidth = width / bars;
  let peak = 0;
  for (let i = 0; i < bars; i += 1) peak = Math.max(peak, freqData[i * step] || 0);
  peak = peak || 1;
  for (let i = 0; i < bars; i += 1) {
    const normalized = Math.min(1, (freqData[i * step] || 0) / peak);
    const barHeight = normalized * height;
    const hue = 200 - normalized * 120;
    spectrumCtx.fillStyle = `hsl(${hue}, 80%, 55%)`;
    spectrumCtx.fillRect(i * barWidth, height - barHeight, barWidth - 2, barHeight);
  }
}

function appendLiveCapture(samples) {
  state.liveCapture.push(samples);
  let total = state.liveCapture.reduce((sum, chunk) => sum + chunk.length, 0);
  while (total - state.liveCapture[0].length >= LIVE_CAPTURE_SAMPLES) total -= state.liveCapture.shift().length;
}

function liveCaptureSamples() {
  const out = new Float32Array(state.liveCapture.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of state.liveCapture) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

function drawSpectrumLoop() {
  if (!state.analyser) return;
  const bins = new Uint8Array(state.analyser.frequencyBinCount);
  state.analyser.getByteFrequencyData(bins);
  drawSpectrum(bins);
  state.spectrumRaf = window.requestAnimationFrame(drawSpectrumLoop);
}

/* 16 kHz mic chunk from the worklet → visuals, capture ring, landmark matching. */
function handleWorkletSamples({ samples, rms }) {
  el.inputLevel.value = Math.min(1, rms * 8);
  drawWaveform(samples);
  appendLiveCapture(samples);
  if (!state.matcher) return;
  const { verdicts, bestCount } = state.matcher.push(samples);
  el.bestScore.value = Math.min(1, bestCount / state.matcher.minMatches);
  for (const hit of verdicts) {
    const { cue } = state.matcher.cues[hit.cueIndex];
    handleWorkletVerdict({
      label: cue.label,
      action: cue.action,
      role: cue.metadata?.role || null,
      key: cueGroup(cue),
      spellName: cue.metadata?.spellName || cue.label,
      buffDuration: cue.metadata?.buffDuration ?? null,
      score: hit.score,
      matches: hit.matches,
    });
  }
}

/* Show + speak a recommendation, honoring the per-action global cooldown. */
function fireAction(action, { label, detail, score }) {
  const now = performance.now();
  const globalCooldown = Number(el.globalCooldown.value);
  if (globalCooldown > 0 && now - state.lastActionAt[action] <= globalCooldown) return false;
  state.lastActionAt[action] = now;
  setDecision(action);
  playAdvisoryTone({ action, detail });
  logEvent({ time: new Date().toLocaleTimeString(), label, action, score });
  window.clearTimeout(state.decisionResetId);
  state.decisionResetId = window.setTimeout(() => setDecision("NEUTRAL"), 1500);
  return true;
}

function renderDefenseTimers() {
  if (!el.defenseTimers) return;
  const now = performance.now();
  el.defenseTimers.replaceChildren(...[...state.defensiveTimers.values()].map((timer) => {
    const remaining = Math.max(0, (timer.endsAt - now) / 1000);
    return h("li", { className: "timer-chip" }, h("strong", {}, timer.spellName), ` ${remaining.toFixed(1)}s`);
  }));
  el.defenseTimers.hidden = state.defensiveTimers.size === 0;
}

function ensureTimerTicker() {
  if (state.timerTickId || !state.defensiveTimers.size) return;
  state.timerTickId = window.setInterval(() => {
    renderDefenseTimers();
    if (!state.defensiveTimers.size) {
      window.clearInterval(state.timerTickId);
      state.timerTickId = 0;
    }
  }, 200);
}

/* Enemy defensive heard: say ATTACK when the buff wears off (cast + duration - lead). */
function scheduleDefensiveEnd(verdict) {
  const key = verdict.key || verdict.label;
  const durationSec = Number(verdict.buffDuration) || 8;
  const leadSec = Number(el.attackLead.value);
  const delayMs = Math.max(0, (durationSec - leadSec) * 1000);
  const existing = state.defensiveTimers.get(key);
  if (existing) window.clearTimeout(existing.timeoutId);

  const timer = {
    spellName: verdict.spellName || verdict.label,
    endsAt: performance.now() + durationSec * 1000,
    timeoutId: window.setTimeout(() => {
      state.defensiveTimers.delete(key);
      renderDefenseTimers();
      fireAction("PUSH", {
        label: `${timer.spellName} down`,
        detail: `${timer.spellName} down`,
        score: verdict.score,
      });
    }, delayMs),
  };
  state.defensiveTimers.set(key, timer);
  logEvent({
    time: new Date().toLocaleTimeString(),
    label: `${timer.spellName} up (${durationSec}s)`,
    action: "WAIT",
    score: verdict.score,
  });
  renderDefenseTimers();
  ensureTimerTicker();
}

function clearDefensiveTimers() {
  for (const timer of state.defensiveTimers.values()) window.clearTimeout(timer.timeoutId);
  state.defensiveTimers.clear();
  window.clearInterval(state.timerTickId);
  state.timerTickId = 0;
  renderDefenseTimers();
}

function handleWorkletVerdict(verdict) {
  const now = performance.now();
  // Ignore what the mic hears while we are speaking our own cue.
  if (now < state.suppressUntil) return;

  const key = verdict.key || verdict.label;
  const refractory = Number(el.refractory.value);
  if (now - (state.lastHitByCue.get(key) ?? -Infinity) <= refractory) return;
  state.lastHitByCue.set(key, now);

  const spellName = verdict.spellName || verdict.label;
  if (verdict.role === "defensive") {
    scheduleDefensiveEnd(verdict);
    return;
  }
  if (verdict.role === "threat") {
    fireAction("PULL", { label: verdict.label, detail: spellName, score: verdict.score });
    return;
  }
  if (verdict.role === "cc") {
    fireAction("PUSH", { label: verdict.label, detail: spellName, score: verdict.score });
    return;
  }
  const action = normalizeAction(verdict.action);
  fireAction(action, { label: verdict.label, detail: "", score: verdict.score });
}

function handleWorkletMessage(event) {
  if (event.data?.type === "samples") handleWorkletSamples(event.data);
}

/* Keep the phone screen awake while coaching so the browser doesn't suspend audio. */
async function acquireWakeLock() {
  if (!("wakeLock" in navigator) || state.wakeLock || document.visibilityState !== "visible") return;
  try {
    state.wakeLock = await navigator.wakeLock.request("screen");
    state.wakeLock.addEventListener("release", () => { state.wakeLock = null; });
  } catch {
    state.wakeLock = null;
  }
}

function releaseWakeLock() {
  state.wakeLock?.release().catch(() => {});
  state.wakeLock = null;
}

/* Firefox refuses to connect a mic to a context whose rate differs from the device. */
async function createMicSource(stream) {
  try {
    return state.audioContext.createMediaStreamSource(stream);
  } catch (error) {
    if (state.audioContext.sampleRate === ANALYSIS_SAMPLE_RATE) {
      await state.audioContext.close().catch(() => {});
      state.audioContext = createAudioContext(false);
      state.advisoryQueue = new AdvisoryAudioQueue(state.audioContext);
      state.workletReady = false;
      await ensureWorklet();
      return state.audioContext.createMediaStreamSource(stream);
    }
    throw error;
  }
}

async function start() {
  await ensureWorklet();
  unlockSpeech();
  const stream = await getMicrophoneStream();
  state.source?.disconnect();
  state.workletNode?.disconnect();
  state.muteGain?.disconnect();

  state.source = await createMicSource(stream);
  state.workletNode = new AudioWorkletNode(state.audioContext, "cue-processor");
  state.muteGain = state.audioContext.createGain();
  state.muteGain.gain.value = 0;

  state.workletNode.port.onmessage = handleWorkletMessage;
  state.source.connect(state.workletNode);
  state.analyser = state.audioContext.createAnalyser();
  state.analyser.fftSize = 512;
  state.source.connect(state.analyser);
  state.liveCapture = [];
  drawSpectrumLoop();
  state.workletNode.connect(state.muteGain);
  state.muteGain.connect(state.audioContext.destination);

  syncMatcherConfig();
  rebuildMatcher();

  el.startService.disabled = true;
  el.stopService.disabled = false;
  el.recordLiveCue.disabled = false;
  document.body.classList.add("running");
  setService("Running");
  acquireWakeLock();
}

function stop() {
  state.workletNode?.disconnect();
  state.workletNode = null;
  state.muteGain?.disconnect();
  state.muteGain = null;
  state.source?.disconnect();
  state.source = null;
  state.liveCapture = [];
  window.cancelAnimationFrame(state.spectrumRaf);
  state.analyser?.disconnect();
  state.analyser = null;
  state.advisoryQueue?.clear();
  state.lastHitByCue.clear();
  clearDefensiveTimers();
  releaseWakeLock();
  document.body.classList.remove("running");
  el.startService.disabled = false;
  el.stopService.disabled = true;
  el.recordLiveCue.disabled = true;
  setService("Idle");
  setDecision("NEUTRAL");
  waveformCtx.clearRect(0, 0, el.waveformCanvas.width, el.waveformCanvas.height);
  spectrumCtx.clearRect(0, 0, el.spectrumCanvas.width, el.spectrumCanvas.height);
}

function updateControlStates() {
  const hasAudio = Boolean(state.audioContext);
  const hasCues = state.cues.length > 0;
  const hasMicrophone = state.microphoneReady && Boolean(el.deviceSelect.value);
  el.startService.disabled = !(hasAudio && hasCues && hasMicrophone) || Boolean(state.workletNode);
  el.startSession.disabled = !hasMicrophone || Boolean(state.session.recorder);
  el.stopSession.disabled = !state.session.recorder;
  el.suggestOffset.disabled = !state.session.audioBuffer;
  el.generateProposals.disabled = !(state.session.audioBuffer && state.session.events.length);
}

function refreshCueUI() {
  el.cueCount.textContent = String(state.cues.length);
  const filter = el.libraryFilter.value.trim().toLowerCase();
  const cues = state.cues.filter((cue) => !filter || cue.label.toLowerCase().includes(filter));
  el.libraryEmpty.hidden = state.cues.length > 0;
  el.cueLibrary.replaceChildren(...cues.map((cue) => {
    const meta = cue.metadata?.spellName ? ` · ${cue.metadata.spellName}` : "";
    const role = cue.metadata?.role ? ` · ${cue.metadata.role}` : "";
    const button = (action, text) => h("button", { type: "button", dataset: { action, id: cue.id } }, text);
    return h("li", { className: "cue-item" },
      h("div", { className: "cue-main" },
        h("strong", {}, cue.label),
        h("span", { className: `action-pill ${cue.action.toLowerCase()}` }, cue.action),
        h("span", { className: "subtle" }, `${cue.source || "unknown"}${meta}${role}`),
      ),
      h("div", { className: "cue-actions" },
        button("play", "Play"),
        button("label", "Relabel"),
        button("delete", "Delete"),
      ),
    );
  }));
  updateControlStates();
}

async function playCueAudio(cue) {
  await ensureAudioContext();
  if (cue.audioBlob) {
    const buffer = await decodeToMono16k(await cue.audioBlob.arrayBuffer());
    const source = state.audioContext.createBufferSource();
    source.buffer = buffer;
    source.connect(state.audioContext.destination);
    source.start();
    return;
  }
  playAdvisoryTone(cue.action);
}

function deleteCue(id) {
  state.cues = state.cues.filter((cue) => cue.id !== id);
  refreshCueUI();
  rebuildMatcher();
}

function relabelCue(id) {
  const cue = state.cues.find((item) => item.id === id);
  if (!cue) return;
  const label = window.prompt("Label", cue.label);
  if (label === null) return;
  const action = window.prompt("Action (PUSH / PULL / NEUTRAL)", cue.action);
  if (action === null) return;
  cue.label = label.trim() || cue.label;
  cue.action = normalizeAction(action);
  refreshCueUI();
  rebuildMatcher();
}

function exportFingerprints() {
  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    cues: state.cues.map(({ label, action, landmarks, metadata, source }) => ({
      label, action: normalizeAction(action), landmarks, metadata, source,
    })),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `cue-fingerprints-${Date.now()}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

/* Adds cues from an exported/preset payload; skips preset cues already loaded. Returns count added. */
function importFingerprintPayload(payload) {
  const cues = payload?.cues || payload;
  if (!Array.isArray(cues)) return 0;
  const loadedPresetIds = new Set(state.cues.map((cue) => cue.metadata?.presetId).filter(Boolean));
  let added = 0;
  let legacy = 0;
  for (const entry of cues) {
    if (!entry.landmarks?.length) {
      if (entry.features?.length) legacy += 1;
      continue;
    }
    const presetId = entry.metadata?.presetId;
    if (presetId && loadedPresetIds.has(presetId)) continue;
    state.cues.push({
      id: cueId(),
      label: entry.label || "Imported cue",
      action: normalizeAction(entry.action),
      landmarks: entry.landmarks,
      metadata: entry.metadata || {},
      source: entry.source || "import",
      createdAt: Date.now(),
    });
    added += 1;
  }
  refreshCueUI();
  rebuildMatcher();
  if (legacy && el.libraryStatus) {
    el.libraryStatus.textContent = `Skipped ${legacy} old mel-feature cues; re-export them from source audio.`;
  }
  return added;
}

async function importFingerprints(file) {
  importFingerprintPayload(JSON.parse(await file.text()));
}

async function loadWowheadPreset() {
  const response = await fetch(PRESET_URL, { cache: "no-cache" });
  if (!response.ok) throw new Error(`Preset unavailable (HTTP ${response.status})`);
  const payload = await response.json();
  const added = importFingerprintPayload(payload);
  const spells = new Set(state.cues.map((cue) => cue.metadata?.spellId).filter(Boolean)).size;
  if (el.libraryStatus) el.libraryStatus.textContent = `Wowhead preset: ${spells} spells loaded (+${added} cues)`;
  return added;
}

async function openRecordDialog() {
  if (!state.liveCapture.length) return;
  el.recordLabel.value = `Live clip ${new Date().toLocaleTimeString()}`;
  el.recordAction.value = "NEUTRAL";
  el.recordNotes.value = "";
  el.recordDialog.showModal();
}

async function saveLiveRecording() {
  // The worklet's capture ring is always at the analysis rate, whatever the context rate is.
  const samples = liveCaptureSamples().slice(-Math.round(ANALYSIS_SAMPLE_RATE * 1.5));
  const buffer = state.audioContext.createBuffer(1, samples.length, ANALYSIS_SAMPLE_RATE);
  buffer.copyToChannel(samples, 0);
  const landmarks = await cueLandmarksFromBuffer(buffer);
  const blob = bufferToWavBlob(buffer);
  state.cues.push({
    id: cueId(),
    label: el.recordLabel.value.trim() || "Live clip",
    action: normalizeAction(el.recordAction.value),
    landmarks,
    audioBlob: blob,
    metadata: { notes: el.recordNotes.value.trim() },
    source: "live",
    createdAt: Date.now(),
  });
  refreshCueUI();
  rebuildMatcher();
}

function bufferToWavBlob(buffer) {
  const channel = buffer.getChannelData(0);
  const samples = new Int16Array(channel.length);
  for (let i = 0; i < channel.length; i += 1) {
    samples[i] = Math.max(-1, Math.min(1, channel[i])) * 0x7fff;
  }
  const dataSize = samples.length * 2;
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeStr = (offset, text) => { for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i)); };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);
  return new Blob([header, samples], { type: "audio/wav" });
}

function setSessionProgress(value, label) {
  el.sessionProgress.value = Math.round(value * 100);
  el.sessionProgressLabel.textContent = label;
}

async function loadSessionAudioFromBuffer(buffer) {
  state.session.audioBuffer = buffer;
  state.session.envelope = buildAudioEnvelope(buffer.getChannelData(0));
  drawSessionTimeline();
  updateControlStates();
}

async function loadSessionAudioFile(file) {
  await ensureAudioContext();
  setSessionProgress(0.1, "Decoding session audio…");
  const buffer = await decodeToMono16k(await file.arrayBuffer());
  await loadSessionAudioFromBuffer(buffer);
  setSessionProgress(1, `Audio loaded (${buffer.duration.toFixed(1)} s)`);
}

async function startSessionRecording() {
  await ensureAudioContext();
  const stream = await getMicrophoneStream();
  state.session.chunks = [];
  state.session.recorder = new MediaRecorder(stream);
  state.session.recorder.ondataavailable = (event) => {
    if (event.data.size) state.session.chunks.push(event.data);
  };
  state.session.recorder.onstop = async () => {
    setSessionProgress(0.2, "Processing recording…");
    const blob = new Blob(state.session.chunks, { type: state.session.recorder.mimeType || "audio/webm" });
    await loadSessionAudioFile(new File([blob], "session-recording.webm"));
    state.session.recorder = null;
    updateControlStates();
  };
  state.session.recorder.start(1000);
  setSessionProgress(0, "Recording session…");
  updateControlStates();
}

function stopSessionRecording() {
  state.session.recorder?.stop();
  el.stopSession.disabled = true;
}

async function loadCombatLog(file) {
  setSessionProgress(0, "Parsing combat log…");
  const text = await file.text();
  state.session.events = parseCombatLog(text, (ratio) => {
    setSessionProgress(ratio * 0.9, `Parsing log… ${Math.round(ratio * 100)}%`);
  });
  setSessionProgress(1, `Parsed ${state.session.events.length} audible events`);
  drawSessionTimeline();
  updateControlStates();
}

function drawSessionTimeline() {
  const { width, height } = el.sessionTimeline;
  timelineCtx.clearRect(0, 0, width, height);
  timelineCtx.fillStyle = "#111719";
  timelineCtx.fillRect(0, 0, width, height);

  const buffer = state.session.audioBuffer;
  if (!buffer) return;
  const duration = buffer.duration;
  const offset = Number(el.logOffset.value);

  const envelope = state.session.envelope;
  timelineCtx.strokeStyle = "#61a8ff";
  timelineCtx.beginPath();
  for (let i = 0; i < envelope.length; i += 1) {
    const x = (i / envelope.length) * width;
    const y = height * 0.55 - envelope[i] * height * 0.35;
    if (i === 0) timelineCtx.moveTo(x, y);
    else timelineCtx.lineTo(x, y);
  }
  timelineCtx.stroke();

  const aligned = filterEventsInRecording(state.session.events, offset, duration);
  for (const event of aligned) {
    const x = (event.audioSec / duration) * width;
    timelineCtx.fillStyle = event.eventType.includes("AURA") ? "#ffcc66" : "#47d16c";
    timelineCtx.fillRect(x - 1, height * 0.62, 2, height * 0.3);
  }
}

function suggestOffset() {
  const buffer = state.session.audioBuffer;
  if (!buffer || !state.session.events.length) return;
  const suggested = suggestAlignmentOffset(
    state.session.envelope,
    state.session.events,
    buffer.duration,
  );
  el.logOffset.value = suggested.toFixed(1);
  el.logOffsetValue.textContent = `${suggested.toFixed(1)} s`;
  drawSessionTimeline();
}

async function generateProposals() {
  const buffer = state.session.audioBuffer;
  if (!buffer || !state.session.events.length) return;
  setSessionProgress(0.1, "Generating proposals…");
  const offset = Number(el.logOffset.value);
  const duration = buffer.duration;
  const aligned = filterEventsInRecording(state.session.events, offset, duration);
  const segmentPad = 0.35;
  const minGap = 0.25;
  const proposals = [];
  let lastEnd = -1;

  for (const event of aligned) {
    const start = Math.max(0, event.audioSec - segmentPad);
    const end = Math.min(duration, event.audioSec + segmentPad);
    if (start < lastEnd + minGap) continue;
    lastEnd = end;

    const startSample = Math.floor(start * buffer.sampleRate);
    const endSample = Math.floor(end * buffer.sampleRate);
    const slice = buffer.getChannelData(0).slice(startSample, endSample);
    const sliceBuffer = state.audioContext.createBuffer(1, slice.length, buffer.sampleRate);
    sliceBuffer.copyToChannel(slice, 0);
    const landmarks = await cueLandmarksFromBuffer(sliceBuffer);
    if (!landmarks.length) continue;

    const stereo = analyzeStereoBalance(sliceBuffer);
    const label = eventToLabel(event);
    proposals.push({
      id: cueId(),
      label,
      action: inferAction(label),
      landmarks,
      audioBlob: bufferToWavBlob(sliceBuffer),
      start,
      end,
      metadata: {
        eventType: event.eventType,
        spellName: event.spellName,
        spellId: event.spellId,
        sourceName: event.sourceName,
        destName: event.destName,
        position: event.position,
        stereo,
        approximatePosition: true,
      },
      notes: event.position
        ? `Approx. map ${event.position.mapId ?? "?"} @ (${event.position.x?.toFixed?.(1)}, ${event.position.y?.toFixed?.(1)})`
        : `Stereo hint: ${stereo.direction} (approximate)`,
    });
  }

  state.session.proposals = proposals;
  renderProposals();
  setSessionProgress(1, `Generated ${proposals.length} proposals`);
}

function renderProposals() {
  const proposals = state.session.proposals;
  el.proposalCount.textContent = `${proposals.length} proposals`;
  el.proposalEmpty.hidden = proposals.length > 0;
  el.proposalList.replaceChildren(...proposals.map((proposal) => {
    const button = (kind, text) => h("button", { type: "button", dataset: { proposal: kind, id: proposal.id } }, text);
    return h("li", { className: "proposal-item" },
      h("div", {},
        h("strong", {}, proposal.label),
        h("span", { className: "subtle" }, `${proposal.start.toFixed(2)}s – ${proposal.end.toFixed(2)}s`),
        h("span", { className: "subtle" }, proposal.notes || ""),
      ),
      h("div", { className: "cue-actions" },
        button("play", "Play"),
        button("review", "Review"),
        button("discard", "Discard"),
      ),
    );
  }));
}

function openProposalReview(id) {
  const proposal = state.session.proposals.find((item) => item.id === id);
  if (!proposal) return;
  state.session.activeProposalId = id;
  el.proposalLabel.value = proposal.label;
  el.proposalAction.value = proposal.action;
  el.proposalStart.value = proposal.start.toFixed(2);
  el.proposalEnd.value = proposal.end.toFixed(2);
  el.proposalDirection.value = proposal.metadata?.stereo?.direction || "";
  el.proposalNotes.value = proposal.notes || "";
  el.proposalDialog.showModal();
}

async function playProposalSegment() {
  const proposal = state.session.proposals.find((item) => item.id === state.session.activeProposalId);
  if (!proposal?.audioBlob) return;
  await ensureAudioContext();
  state.session.playingSource?.stop();
  const buffer = await decodeToMono16k(await proposal.audioBlob.arrayBuffer());
  const source = state.audioContext.createBufferSource();
  source.buffer = buffer;
  source.connect(state.audioContext.destination);
  source.start();
  state.session.playingSource = source;
}

async function confirmProposal() {
  const proposal = state.session.proposals.find((item) => item.id === state.session.activeProposalId);
  if (!proposal) return;
  const start = Number(el.proposalStart.value);
  const end = Number(el.proposalEnd.value);
  let landmarks = proposal.landmarks;
  let audioBlob = proposal.audioBlob;

  const buffer = state.session.audioBuffer;
  if (buffer && end > start) {
    const startSample = Math.floor(start * buffer.sampleRate);
    const endSample = Math.floor(end * buffer.sampleRate);
    const slice = buffer.getChannelData(0).slice(startSample, endSample);
    const sliceBuffer = state.audioContext.createBuffer(1, slice.length, buffer.sampleRate);
    sliceBuffer.copyToChannel(slice, 0);
    landmarks = await cueLandmarksFromBuffer(sliceBuffer);
    audioBlob = bufferToWavBlob(sliceBuffer);
  }

  state.cues.push({
    id: cueId(),
    label: el.proposalLabel.value.trim() || proposal.label,
    action: normalizeAction(el.proposalAction.value),
    landmarks,
    audioBlob,
    metadata: {
      ...proposal.metadata,
      directionTag: el.proposalDirection.value.trim(),
      approximatePosition: true,
    },
    source: "session",
    createdAt: Date.now(),
  });
  state.session.proposals = state.session.proposals.filter((item) => item.id !== proposal.id);
  renderProposals();
  refreshCueUI();
  rebuildMatcher();
}

function activateTab(tabName) {
  document.querySelectorAll(".tab").forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `tab-${tabName}`);
  });
}

function scrollToVisualizers() {
  el.visualizers?.scrollIntoView({ behavior: "instant", block: "center" });
}

async function beginFromHero() {
  activateTab("coach");
  unlockSpeech();
  try {
    await ensureAudioContext();
    if (!state.cues.length) await loadWowheadPreset().catch(() => {});
    if (!state.microphoneReady) await chooseMicrophone();
    if (!el.startService.disabled) await start();
  } catch {
    // Mic permission denied — still scroll user into the coach readout.
  }
  window.requestAnimationFrame(() => scrollToVisualizers());
}

function setupTabs() {
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => activateTab(tab.dataset.tab));
  });
}

el.heroStart?.addEventListener("click", () => {
  beginFromHero();
});
el.chooseMicrophone.addEventListener("click", () => {
  chooseMicrophone().catch(() => {});
});
el.deviceSelect.addEventListener("change", () => {
  state.microphoneReady = false;
  setMicrophoneState("Click Choose Microphone");
  updateControlStates();
});
el.cueFiles.addEventListener("change", (event) => loadCueFiles([...event.target.files]));
el.actionMap.addEventListener("change", async (event) => {
  const [file] = event.target.files;
  if (file) state.actionMap = normalizeActionMap(JSON.parse(await file.text()));
});
el.minMatches.addEventListener("input", () => {
  el.minMatchesValue.textContent = el.minMatches.value;
  syncMatcherConfig();
});
el.refractory.addEventListener("input", () => { el.refractoryValue.textContent = `${el.refractory.value} ms`; });
el.attackLead.addEventListener("input", () => { el.attackLeadValue.textContent = `${Number(el.attackLead.value).toFixed(1)} s`; });
el.loadPreset.addEventListener("click", () => {
  loadWowheadPreset().catch((error) => {
    el.libraryStatus.textContent = error.message;
  });
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.workletNode) acquireWakeLock();
});
el.globalCooldown.addEventListener("input", () => { el.globalCooldownValue.textContent = `${el.globalCooldown.value} ms`; });
el.startService.addEventListener("click", start);
el.stopService.addEventListener("click", stop);
el.clearLog.addEventListener("click", () => el.eventLog.replaceChildren());
el.recordLiveCue.addEventListener("click", openRecordDialog);
el.confirmRecord.addEventListener("click", (event) => {
  event.preventDefault();
  saveLiveRecording();
  el.recordDialog.close();
});
el.cueLibrary.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const cue = state.cues.find((item) => item.id === button.dataset.id);
  if (!cue) return;
  if (button.dataset.action === "play") playCueAudio(cue);
  if (button.dataset.action === "delete") deleteCue(cue.id);
  if (button.dataset.action === "label") relabelCue(cue.id);
});
el.libraryFilter.addEventListener("input", refreshCueUI);
el.exportFingerprints.addEventListener("click", exportFingerprints);
el.importFingerprints.addEventListener("change", async (event) => {
  const [file] = event.target.files;
  if (file) await importFingerprints(file);
  event.target.value = "";
});
el.startSession.addEventListener("click", startSessionRecording);
el.stopSession.addEventListener("click", stopSessionRecording);
el.sessionAudioFile.addEventListener("change", async (event) => {
  const [file] = event.target.files;
  if (file) await loadSessionAudioFile(file);
});
el.combatLogFile.addEventListener("change", async (event) => {
  const [file] = event.target.files;
  if (file) await loadCombatLog(file);
});
el.logOffset.addEventListener("input", () => {
  el.logOffsetValue.textContent = `${Number(el.logOffset.value).toFixed(1)} s`;
  drawSessionTimeline();
});
el.suggestOffset.addEventListener("click", suggestOffset);
el.generateProposals.addEventListener("click", generateProposals);
el.proposalList.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-proposal]");
  if (!button) return;
  const id = button.dataset.id;
  if (button.dataset.proposal === "play") {
    const proposal = state.session.proposals.find((item) => item.id === id);
    if (proposal) {
      await ensureAudioContext();
      const buffer = await decodeToMono16k(await proposal.audioBlob.arrayBuffer());
      const source = state.audioContext.createBufferSource();
      source.buffer = buffer;
      source.connect(state.audioContext.destination);
      source.start();
    }
  }
  if (button.dataset.proposal === "review") openProposalReview(id);
  if (button.dataset.proposal === "discard") {
    state.session.proposals = state.session.proposals.filter((item) => item.id !== id);
    renderProposals();
  }
});
el.playProposal.addEventListener("click", playProposalSegment);
el.confirmProposal.addEventListener("click", (event) => {
  event.preventDefault();
  confirmProposal();
  el.proposalDialog.close();
});

setupTabs();

if (!navigator.mediaDevices || !window.AudioContext) {
  setService("Unsupported");
  setMicrophoneState("Unsupported");
} else {
  refreshDevices().catch(() => {});
  setMicrophoneState("Click Choose Microphone");
  navigator.mediaDevices.addEventListener("devicechange", () => {
    refreshDevices().catch(() => {});
  });
}