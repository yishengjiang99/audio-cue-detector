#!/usr/bin/env node
/*
 * Independent check of landmark detections (see docs/detection-testing.md).
 *
 * For each detection, finds the best normalized cross-correlation (NCC) between
 * the raw VOD waveform and that spell's harvested clips (first 1.5 s, searched
 * from 4 s before to 1.5 s after the detection). Compares against 150 random
 * positions in the same window. A real playback of the file correlates far
 * above anything random positions produce.
 *
 *   node training/verify-xcorr.mjs <vod-audio> <windowStartSec> <windowEndSec> '<detections-json>'
 *   detections-json: [{ "t": 24208.1, "spellId": 1719, "spell": "Recklessness", "m": 21 }, ...]
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fft } from "../audio-dsp.js";
import { decodeFileToMono16k, decodeSegmentToMono16k } from "./lib/audio-utils.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RATE = 16000;
const [vod, startArg, endArg, detectionsJson] = process.argv.slice(2);
const winStart = Number(startArg), winEnd = Number(endArg);
const detections = JSON.parse(detectionsJson); // [{ t, spellId, spell }]
const harvest = JSON.parse(readFileSync(path.join(ROOT, "training/sounds/wowhead/harvest.json"), "utf8"));

const audio = await decodeSegmentToMono16k(path.join(ROOT, vod), winStart, winEnd);
const CLIP_SEC = 1.5, SEARCH_BEFORE = 4, SEARCH_AFTER = 1.5;

function nextPow2(n) { let p = 1; while (p < n) p <<= 1; return p; }

/* Max normalized cross-correlation of clip within audio[a, b). */
function maxNcc(clip, a, b) {
  const seg = audio.subarray(Math.max(0, a), Math.min(audio.length, b));
  const n = nextPow2(seg.length + clip.length);
  const ar = new Float32Array(n), ai = new Float32Array(n), br = new Float32Array(n), bi = new Float32Array(n);
  ar.set(seg);
  for (let i = 0; i < clip.length; i += 1) br[i] = clip[clip.length - 1 - i];
  fft(ar, ai); fft(br, bi);
  for (let i = 0; i < n; i += 1) {
    const re = ar[i] * br[i] - ai[i] * bi[i], im = ar[i] * bi[i] + ai[i] * br[i];
    ar[i] = re; ai[i] = -im; // conj for inverse via forward FFT
  }
  fft(ar, ai);
  let clipNorm = 0;
  for (const v of clip) clipNorm += v * v;
  clipNorm = Math.sqrt(clipNorm);
  const cum = new Float64Array(seg.length + 1);
  for (let i = 0; i < seg.length; i += 1) cum[i + 1] = cum[i] + seg[i] * seg[i];
  let best = 0, bestLag = 0;
  for (let lag = 0; lag + clip.length <= seg.length; lag += 1) {
    const corr = ar[lag + clip.length - 1] / n;
    const energy = Math.sqrt(cum[lag + clip.length] - cum[lag]) * clipNorm;
    if (energy < 1e-6) continue;
    const v = Math.abs(corr / energy);
    if (v > best) { best = v; bestLag = lag; }
  }
  return { ncc: best, atSec: (Math.max(0, a) + bestLag) / RATE };
}

const clipCache = new Map();
async function clipsFor(spellId) {
  if (!clipCache.has(spellId)) {
    const list = [];
    for (const f of harvest.spells[spellId].files) {
      const s = await decodeFileToMono16k(path.join(ROOT, "training", f.localPath));
      // Skip leading silence, keep CLIP_SEC.
      let start = 0;
      while (start < s.length && Math.abs(s[start]) < 1e-3) start += 1;
      list.push({ title: f.title, samples: s.slice(start, start + CLIP_SEC * RATE) });
    }
    clipCache.set(spellId, list);
  }
  return clipCache.get(spellId);
}

async function score(spellId, tSec) {
  const local = (tSec - winStart) * RATE;
  let best = { ncc: 0 };
  for (const clip of await clipsFor(spellId)) {
    const r = maxNcc(clip.samples, Math.floor(local - SEARCH_BEFORE * RATE), Math.floor(local + SEARCH_AFTER * RATE + clip.samples.length));
    if (r.ncc > best.ncc) best = { ...r, title: clip.title };
  }
  return best;
}

const fmt = (s) => `${Math.floor(s / 3600)}:${String(Math.floor(s % 3600 / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
for (const spellId of [...new Set(detections.map((d) => d.spellId))]) {
  // Null: random positions at least 8 s from any detection.
  let seed = 1234;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const nulls = [];
  while (nulls.length < 150) {
    const t = winStart + SEARCH_BEFORE + rand() * (winEnd - winStart - 10);
    if (detections.some((d) => Math.abs(d.t - t) < 8)) continue;
    nulls.push((await score(spellId, t)).ncc);
  }
  nulls.sort((a, b) => a - b);
  const p99 = nulls[Math.floor(nulls.length * 0.99)], max = nulls.at(-1), median = nulls[nulls.length >> 1];
  const name = detections.find((d) => d.spellId === spellId).spell;
  console.log(`\n${name}: random-position NCC median ${median.toFixed(3)}, p99 ${p99.toFixed(3)}, max ${max.toFixed(3)} (n=${nulls.length})`);
  for (const d of detections.filter((x) => x.spellId === spellId)) {
    const r = await score(spellId, d.t);
    const verdict = r.ncc > max ? "CONFIRMED (above every random position)" : r.ncc > p99 ? "likely" : "not confirmed";
    console.log(`  ${fmt(d.t)} m=${d.m}  NCC ${r.ncc.toFixed(3)} (${(r.ncc / median).toFixed(1)}x median) at ${fmt(r.atSec)} ${r.title}  → ${verdict}`);
  }
}
