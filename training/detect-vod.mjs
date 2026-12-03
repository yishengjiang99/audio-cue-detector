#!/usr/bin/env node
/*
 * Test spell-sound detection on recorded arena audio (e.g. YouTube VODs).
 *
 *   node training/detect-vod.mjs <audio...> [--threshold=0.86] [--inject] [--json=out.json]
 *
 * Scan mode (default): runs the phone's matcher (training/lib/live-matcher.mjs,
 * a replica of cue-processor.js) over the audio and prints every call the phone
 * would make ("Run" / "Attack"), with YouTube timestamp links for checking.
 *
 * --inject: VODs have no ground truth, so this mixes HELD-OUT Wowhead clips
 * (their own fingerprints removed from the library) into the real arena audio
 * at known times and SNRs (+6 / 0 / -6 dB vs local background), then measures
 * recall, confusions and false alarms.
 */

import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeFileToMono16k } from "./lib/audio-utils.mjs";
import { CallPolicy, HOP, LiveMatcher, RATE } from "./lib/live-matcher.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PRESET = path.join(ROOT, "presets", "wowhead-fingerprints.json");
const HARVEST = path.join(__dirname, "sounds", "wowhead", "harvest.json");
const WINDOW = 512;

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.split("=")[1] : fallback;
};
const files = args.filter((arg) => !arg.startsWith("--"));
const threshold = Number(opt("threshold", 0.86));
const inject = args.includes("--inject");
const jsonOut = opt("json", null);

const fmt = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
const youtubeId = (file) => path.basename(file).replace(/\.[^.]+$/, "").match(/^[A-Za-z0-9_-]{11}$/)?.[0];

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* Run the matcher over 16 kHz samples, hop by hop, exactly like the worklet. */
function runMatcher(samples, cues) {
  const matcher = new LiveMatcher(cues, { threshold });
  const verdicts = [];
  const bestBySpell = new Map();
  for (let end = WINDOW; end <= samples.length; end += HOP) {
    const { verdict, perCue } = matcher.analyze(samples.subarray(end - WINDOW, end));
    const timeSec = end / RATE;
    if (perCue) {
      for (let c = 0; c < perCue.length; c += 1) {
        const spell = cues[c].metadata.spellName;
        const prev = bestBySpell.get(spell);
        if (!prev || perCue[c] > prev.score) bestBySpell.set(spell, { score: perCue[c], timeSec });
      }
    }
    if (verdict) verdicts.push({ timeSec, cue: cues[verdict.cueIndex], score: verdict.score });
  }
  return { verdicts, bestBySpell };
}

function toCalls(verdicts) {
  const policy = new CallPolicy();
  return verdicts.map((v) => policy.onVerdict(v.cue, v.timeSec, v.score)).filter(Boolean);
}

async function decodeStream(file) {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-ac", "1", "-ar", String(RATE), "-f", "f32le", "pipe:1"]);
    const chunks = [];
    proc.stdout.on("data", (chunk) => chunks.push(chunk));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg failed on ${file}`));
      const buffer = Buffer.concat(chunks);
      resolve(new Float32Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 4)));
    });
  });
}

async function scan(file, cues) {
  const samples = await decodeStream(file);
  const started = Date.now();
  const { verdicts, bestBySpell } = runMatcher(samples, cues);
  const calls = toCalls(verdicts);
  const minutes = samples.length / RATE / 60;
  const id = youtubeId(file);
  console.log(`\n=== ${path.basename(file)} (${minutes.toFixed(1)} min, matched in ${((Date.now() - started) / 1000).toFixed(1)}s)`);
  console.log(`raw verdicts=${verdicts.length}  phone calls=${calls.length} (${(calls.length / minutes).toFixed(1)}/min)`);
  for (const call of calls) {
    const link = id ? `  https://youtu.be/${id}?t=${Math.max(0, Math.floor(call.atSec - (call.kind === "scheduled" ? 0 : 2)))}` : "";
    const when = call.kind === "scheduled" ? `${fmt(call.atSec)} (heard ${call.spell} → timer)` : fmt(call.atSec);
    console.log(`  ${when.padEnd(34)} "${call.say}"  ${call.spell} [${call.role}] score=${call.score.toFixed(3)}${link}`);
  }
  const top = [...bestBySpell.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, 8);
  console.log("  top spell scores (any time):", top.map(([s, v]) => `${s} ${v.score.toFixed(3)}@${fmt(v.timeSec)}`).join(", "));
  return { file, minutes, verdicts: verdicts.length, calls, top };
}

async function injectionTest(file, preset) {
  const harvest = JSON.parse(await readFile(HARVEST, "utf8"));
  const background = await decodeStream(file);
  const rand = mulberry32(42);

  // Hold out one clip per spell (when the spell has 2+ cues) and remove its fingerprint.
  const bySpell = new Map();
  for (const cue of preset.cues) {
    const list = bySpell.get(cue.metadata.spellId) || [];
    list.push(cue);
    bySpell.set(cue.metadata.spellId, list);
  }
  const heldOut = new Set();
  const injectables = [];
  for (const [spellId, list] of bySpell) {
    const pick = list[Math.floor(rand() * list.length)];
    const seen = list.length < 2;
    if (!seen) heldOut.add(pick.metadata.presetId);
    const [, , kitId, fileId] = pick.metadata.presetId.split(":");
    const fileEntry = harvest.spells[spellId].files.find((f) => String(f.fileId) === fileId && String(f.soundKitId) === kitId);
    injectables.push({ spellId, spell: pick.metadata.spellName, role: pick.metadata.role, seen, localPath: fileEntry.localPath });
  }
  const cues = preset.cues.filter((cue) => !heldOut.has(cue.metadata.presetId));

  // Schedule injections every 9 s, cycling spells (shuffled) and SNRs.
  const snrs = [6, 0, -6];
  const order = [...injectables].sort(() => rand() - 0.5);
  const mixed = Float32Array.from(background);
  const events = [];
  const durationSec = background.length / RATE;
  let k = 0;
  for (let t = 4; t + 3 < durationSec; t += 9, k += 1) {
    const item = order[k % order.length];
    const snr = snrs[Math.floor(k / order.length) % snrs.length];
    const clip = await decodeFileToMono16k(path.join(__dirname, item.localPath));
    const clipLen = Math.min(clip.length, 3 * RATE);
    const start = Math.floor(t * RATE);
    let clipEnergy = 0, bgEnergy = 0, active = 0;
    for (let i = 0; i < clipLen; i += 1) {
      if (Math.abs(clip[i]) > 1e-3) { clipEnergy += clip[i] * clip[i]; active += 1; }
      bgEnergy += background[start + i] ** 2;
    }
    const clipRms = Math.sqrt(clipEnergy / Math.max(1, active));
    const bgRms = Math.sqrt(bgEnergy / clipLen) || 1e-3;
    const gain = (bgRms * 10 ** (snr / 20)) / (clipRms || 1);
    for (let i = 0; i < clipLen; i += 1) mixed[start + i] += clip[i] * gain;
    events.push({ ...item, t, snr, end: t + clipLen / RATE });
  }

  const base = runMatcher(background, cues).verdicts;
  const { verdicts } = runMatcher(mixed, cues);
  const inWindow = (v, e) => v.timeSec >= e.t && v.timeSec <= Math.min(e.end, e.t + 2) + 0.3;
  const results = events.map((event) => {
    const near = verdicts.filter((v) => inWindow(v, event));
    const hit = near.find((v) => v.cue.metadata.spellId === event.spellId);
    const confusedWith = near.filter((v) => v.cue.metadata.spellId !== event.spellId).map((v) => v.cue.metadata.spellName);
    return { ...event, hit: Boolean(hit), latencyMs: hit ? Math.round((hit.timeSec - event.t) * 1000) : null, score: hit?.score ?? null, confusedWith };
  });
  const outside = verdicts.filter((v) => !events.some((e) => inWindow(v, e)));
  const minutes = durationSec / 60;

  const pct = (list) => (list.length ? `${Math.round(100 * list.filter((r) => r.hit).length / list.length)}% (${list.filter((r) => r.hit).length}/${list.length})` : "n/a");
  console.log(`\n=== INJECTION TEST on ${path.basename(file)} (${minutes.toFixed(1)} min background, threshold ${threshold})`);
  console.log(`injected ${results.length} clips; ${heldOut.size} spells tested with their clip held out of the library`);
  for (const snr of snrs) console.log(`  recall @ ${snr >= 0 ? "+" : ""}${snr} dB: ${pct(results.filter((r) => r.snr === snr))}`);
  console.log(`  recall held-out clips: ${pct(results.filter((r) => !r.seen))}   seen (single-clip spells): ${pct(results.filter((r) => r.seen))}`);
  for (const role of ["threat", "defensive", "cc"]) console.log(`  recall ${role}: ${pct(results.filter((r) => r.role === role))}`);
  const latencies = results.filter((r) => r.hit).map((r) => r.latencyMs).sort((a, b) => a - b);
  if (latencies.length) console.log(`  latency after sound onset: median ${latencies[Math.floor(latencies.length / 2)]} ms`);
  const confused = results.filter((r) => r.confusedWith.length);
  console.log(`  wrong-spell verdicts during injections: ${confused.length}${confused.length ? " — " + confused.slice(0, 6).map((r) => `${r.spell}→${r.confusedWith[0]}`).join(", ") : ""}`);
  console.log(`  false alarms on clean VOD: ${base.length} (${(base.length / minutes).toFixed(1)}/min); outside injections in mixed: ${outside.length}`);
  const missed = results.filter((r) => !r.hit && r.snr >= 0).map((r) => `${r.spell}${r.seen ? "*" : ""}@${r.snr}dB`);
  if (missed.length) console.log(`  missed at ≥0 dB: ${missed.join(", ")}`);
  return { file, threshold, results, falseAlarmsClean: base.length, minutes };
}

async function main() {
  if (!files.length) {
    console.error("Usage: node training/detect-vod.mjs <audio...> [--threshold=0.86] [--inject] [--json=out.json]");
    process.exit(1);
  }
  const preset = JSON.parse(await readFile(PRESET, "utf8"));
  console.log(`Preset: ${preset.cues.length} cues, ${new Set(preset.cues.map((c) => c.metadata.spellId)).size} spells; threshold ${threshold}`);
  const report = [];
  for (const file of files) {
    report.push(inject ? await injectionTest(file, preset) : await scan(file, preset.cues));
  }
  if (jsonOut) await writeFile(jsonOut, JSON.stringify(report, (k, v) => (k === "cue" || k === "features" ? undefined : v), 2));
}

main().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exit(1);
});
