#!/usr/bin/env node
/*
 * Turn harvested Wowhead spell sounds (training/sounds/wowhead)
 * into a fingerprint-only preset: presets/wowhead-fingerprints.json.
 *
 * The preset holds landmark hashes ([hash, frame] peak pairs) + labels + spell
 * metadata (no audio). Hashes come from the same landmark.js the browser uses.
 *
 * Usage: node training/wowhead-fingerprint.mjs [manifest]
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LANDMARK, fingerprintClip } from "../landmark.js";

// Tuning hook: LANDMARK_OVERRIDES='{"pairMaxDt":25}' (must match detect-vod / app).
Object.assign(LANDMARK, JSON.parse(process.env.LANDMARK_OVERRIDES || "{}"));
import { SAMPLE_RATE, decodeFileToMono16k, requireTools } from "./lib/audio-utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const HARVEST_INDEX = path.join(__dirname, "sounds", "wowhead", "harvest.json");
const PRESET_PATH = path.join(ROOT, "presets", "wowhead-fingerprints.json");
const USABLE_CATEGORIES = new Set(["cast", "impact", "precast", "other"]);
const ROLE_ACTION = { threat: "PULL", cc: "PUSH", defensive: "NEUTRAL" };
const DEFAULT_DEFENSIVE_SEC = 8;

const round = (value) => Math.round(value * 10000) / 10000;

async function main() {
  await requireTools(["ffmpeg"]);
  const manifestPath = path.resolve(process.argv[2] || path.join(__dirname, "wowhead-spells.json"));
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const harvest = JSON.parse(await readFile(HARVEST_INDEX, "utf8"));

  const cues = [];
  const report = [];
  for (const spell of manifest.spells) {
    const entry = harvest.spells[String(spell.spellId)];
    const row = { spell: `${spell.name} (${spell.class})`, role: spell.role, cues: 0, skipped: [], duration: null };
    report.push(row);
    if (!entry?.files?.length) {
      row.skipped.push("no harvested sounds");
      continue;
    }
    const buffDuration = spell.buffDuration ?? entry.duration ?? (spell.role === "defensive" ? DEFAULT_DEFENSIVE_SEC : null);
    row.duration = buffDuration;
    if (spell.role === "defensive" && spell.buffDuration == null && entry.duration == null) {
      row.skipped.push(`no duration on Wowhead — using ${DEFAULT_DEFENSIVE_SEC}s default`);
    }

    // fingerprintClip uses the first 3 s of each clip. Looping "state" sounds are used only
    // when a spell has nothing else.
    const hasOneShot = entry.files.some((file) => USABLE_CATEGORIES.has(file.category));
    for (const file of entry.files) {
      if (!USABLE_CATEGORIES.has(file.category) && hasOneShot) {
        row.skipped.push(`${file.title} (${file.category})`);
        continue;
      }
      const samples = await decodeFileToMono16k(path.join(__dirname, file.localPath));
      const seconds = samples.length / SAMPLE_RATE;
      const landmarks = fingerprintClip(samples);
      if (landmarks.length < 10) {
        row.skipped.push(`${file.title} (too few landmarks: ${landmarks.length})`);
        continue;
      }
      cues.push({
        label: `${spell.name} (${spell.class}) · ${file.category}`,
        action: ROLE_ACTION[spell.role] || "NEUTRAL",
        landmarks,
        source: "wowhead",
        metadata: {
          presetId: `wowhead:${spell.spellId}:${file.soundKitId}:${file.fileId}`,
          class: spell.class,
          spellId: spell.spellId,
          spellName: spell.name,
          role: spell.role,
          buffDuration,
          cooldown: entry.cooldown,
          soundKitId: file.soundKitId,
          soundCategory: file.category,
          clipSeconds: round(seconds),
          wowheadUrl: entry.url,
          game: "retail",
          trainingPipeline: "wowhead",
        },
      });
      row.cues += 1;
    }
  }

  await mkdir(path.dirname(PRESET_PATH), { recursive: true });
  await writeFile(PRESET_PATH, JSON.stringify({
    version: 2,
    format: "landmarks",
    exportedAt: new Date().toISOString(),
    training: { pipeline: "wowhead", game: "retail", expansion: manifest.expansion || "", spellCount: report.filter((r) => r.cues).length },
    cues,
  }));

  for (const row of report) {
    const notes = row.skipped.length ? ` — skipped: ${row.skipped.join("; ")}` : "";
    const duration = row.role === "defensive" ? ` buff=${row.duration}s` : "";
    console.log(`${row.cues ? "✓" : "✗"} ${row.spell} [${row.role}] cues=${row.cues}${duration}${notes}`);
  }
  console.log(`\nWrote ${cues.length} cues to ${path.relative(ROOT, PRESET_PATH)}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
