#!/usr/bin/env node
/*
 * Wowhead spell-sound harvester (retail / Midnight).
 *
 * Opens a VISIBLE Chrome window (persistent profile) and visits one spell page at
 * a time at a human pace. When a captcha / challenge page appears it prints
 * `CAPTCHA_WAIT <url>` and waits for the human to solve it in the window.
 *
 * Audio clips + harvest.json are saved under training/sounds/wowhead/ and are
 * committed to git (excluded from the GitHub Pages upload). Discovery output and
 * logs go to training/downloads/wowhead/ (gitignored).
 *
 * Usage:
 *   node training/wowhead-harvest.mjs [manifest] [--discover] [--force] [--only=<spellId,...>]
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_DIR = path.join(__dirname, ".chrome-profile");
const OUT_DIR = path.join(__dirname, "downloads", "wowhead");
const SOUNDS_DIR = path.join(__dirname, "sounds", "wowhead");
const HARVEST_INDEX = path.join(SOUNDS_DIR, "harvest.json");
const BASE_URL = "https://www.wowhead.com";
const AUDIO_URL_RE = /(?:https?:)?\/\/wow\.zamimg\.com\/[^"'\s)]+\.(?:ogg|mp3)/gi;
const CAPTCHA_TIMEOUT_MS = 5 * 60 * 1000;

const args = process.argv.slice(2);
const flags = new Set(args.filter((arg) => arg.startsWith("--")).map((arg) => arg.split("=")[0]));
const onlyArg = args.find((arg) => arg.startsWith("--only="));
const onlyIds = onlyArg ? new Set(onlyArg.slice(7).split(",").map(Number)) : null;
const manifestPath = path.resolve(args.find((arg) => !arg.startsWith("--")) || path.join(__dirname, "wowhead-spells.json"));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const humanDelay = () => sleep(4000 + Math.random() * 4000);

function spellUrl(spellId) {
  return `${BASE_URL}/spell=${spellId}`;
}

function absolutize(url) {
  return url.startsWith("//") ? `https:${url}` : url;
}

async function isChallenge(page) {
  const title = (await page.title().catch(() => "")) || "";
  if (/just a moment|attention required|verify you are human|access denied|captcha/i.test(title)) return true;
  const challengeFrame = page.frames().some((frame) => /challenges\.cloudflare\.com|captcha|turnstile/i.test(frame.url()));
  if (challengeFrame) return true;
  // Only treat a missing heading as a challenge once the document has finished loading.
  const ready = await page.evaluate(() => document.readyState).catch(() => "loading");
  if (ready === "loading") return false;
  const hasHeading = await page.locator("h1").first().isVisible().catch(() => false);
  return !hasHeading;
}

async function waitForHuman(page, url) {
  if (!(await isChallenge(page))) return;
  console.log(`CAPTCHA_WAIT ${url}`);
  console.log("  Solve the challenge in the Chrome window; the harvester resumes automatically.");
  const deadline = Date.now() + CAPTCHA_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(2000);
    if (!(await isChallenge(page))) {
      console.log("CAPTCHA_CLEARED");
      await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
      return;
    }
  }
  throw new Error(`Captcha not solved within ${CAPTCHA_TIMEOUT_MS / 1000}s for ${url}`);
}

async function openSpell(page, spellId) {
  const url = spellUrl(spellId);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  await waitForHuman(page, url);
  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  return url;
}

/* Spell Details table: Duration / Cooldown, plus removed-from-game markers. */
async function readSpellDetails(page) {
  return page.evaluate(() => {
    const out = { title: document.querySelector("h1")?.textContent?.trim() || "", details: {} };
    for (const row of document.querySelectorAll("#spelldetails tr, table.grid tr")) {
      const th = row.querySelector("th")?.textContent?.trim();
      const td = row.querySelector("td")?.textContent?.trim();
      if (th && td && !(th in out.details)) out.details[th] = td;
    }
    const body = document.body.innerText;
    out.removed = /removed from the game|no longer available in game|not available in the current/i.test(body);
    return out;
  });
}

function parseSeconds(text) {
  if (!text) return null;
  const value = String(text).toLowerCase();
  if (/n\/a|until cancelled|channeled/.test(value)) return null;
  const match = value.match(/([\d.]+)\s*(ms|milliseconds?|sec|seconds?|min|minutes?|hours?|hr)/);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2];
  if (unit.startsWith("ms") || unit.startsWith("milli")) return amount / 1000;
  if (unit.startsWith("min")) return amount * 60;
  if (unit.startsWith("h")) return amount * 3600;
  return amount;
}

/* Discovery: dump everything that might carry sound data so the extractor can be locked in. */
async function discover(context, spellId) {
  const page = await context.newPage();
  const audioResponses = [];
  page.on("response", (response) => {
    if (/\.(ogg|mp3)(\?|$)/i.test(response.url())) audioResponses.push(response.url());
  });
  const url = await openSpell(page, spellId);

  const tabs = await page.evaluate(() => [...document.querySelectorAll(".tabs a, [role=tab], ul.tabs li")]
    .map((tab) => tab.textContent.trim()).filter(Boolean));
  const soundTab = page.locator(".tabs a, [role=tab]").filter({ hasText: /^Sounds?/i }).first();
  if (await soundTab.count()) {
    await soundTab.click().catch(() => {});
    await sleep(1500);
  }

  const html = await page.content();
  const htmlAudio = [...new Set((html.match(AUDIO_URL_RE) || []).map(absolutize))];
  const scriptSnippets = await page.evaluate(() => [...document.scripts]
    .map((script) => script.textContent || "")
    .filter((text) => /sound/i.test(text))
    .map((text) => {
      const index = text.search(/template:\s*['"]sound|"files"|soundkit|sound=/i);
      return index >= 0 ? text.slice(Math.max(0, index - 300), index + 1500) : text.slice(0, 400);
    }));
  const listviews = await page.evaluate(() => {
    const lvs = window.g_listviews || {};
    return Object.fromEntries(Object.entries(lvs).map(([key, lv]) => [key, {
      template: lv.template,
      id: lv.id,
      name: lv.name,
      count: lv.data?.length,
      sample: JSON.parse(JSON.stringify((lv.data || []).slice(0, 3), (k, v) => (typeof v === "function" ? undefined : v))),
    }]));
  }).catch((error) => ({ error: String(error) }));
  const audioElements = await page.evaluate(() => [...document.querySelectorAll("audio, audio source, [data-sound], a[href*='sound=']")]
    .map((node) => ({ tag: node.tagName, src: node.src || node.getAttribute("href") || node.dataset.sound, text: node.textContent?.trim()?.slice(0, 80) })));
  const details = await readSpellDetails(page);

  const report = { url, tabs, details, audioResponses, htmlAudio, listviews, audioElements, scriptSnippets };
  await mkdir(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, "_discover.json");
  await writeFile(file, JSON.stringify(report, null, 2));
  console.log(`DISCOVER_DONE ${file}`);
  console.log(`  tabs: ${tabs.join(" | ")}`);
  console.log(`  listviews: ${Object.entries(listviews).map(([k, v]) => `${k}(${v.template}:${v.count})`).join(", ")}`);
  console.log(`  audio in html: ${htmlAudio.length}, audio responses: ${audioResponses.length}`);
  await page.close();
}

async function main() {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await mkdir(OUT_DIR, { recursive: true });
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: "chrome",
    headless: false,
    viewport: null,
  });
  try {
    if (flags.has("--discover")) {
      const target = onlyIds ? [...onlyIds][0] : manifest.spells[0].spellId;
      await discover(context, target);
      return;
    }
    await harvestAll(context, manifest);
  } finally {
    await context.close();
  }
}

const MAX_FILES_PER_SPELL = 8;

function soundCategory(name) {
  const value = String(name || "");
  if (/precast/i.test(value)) return "precast";
  if (/impact/i.test(value)) return "impact";
  if (/state|loop|channel/i.test(value)) return "state";
  if (/cast/i.test(value)) return "cast";
  return "other";
}

async function readSoundKits(page) {
  return page.evaluate(() => {
    const lv = window.g_listviews?.sounds;
    if (!lv?.data) return [];
    return lv.data.map((kit) => ({
      soundKitId: kit.id,
      name: kit.name,
      files: (kit.files || []).map((file) => ({ fileId: file.id, title: file.title, url: file.url, type: file.type })),
    }));
  });
}

async function loadIndex() {
  try {
    return JSON.parse(await readFile(HARVEST_INDEX, "utf8"));
  } catch {
    return { version: 1, game: "retail", spells: {} };
  }
}

async function harvestSpell(context, page, spell) {
  const url = await openSpell(page, spell.spellId);
  const { title, details, removed } = await readSpellDetails(page);
  const kits = await readSoundKits(page);
  const entry = {
    spellId: spell.spellId,
    name: spell.name,
    pageTitle: title,
    url,
    removed,
    duration: parseSeconds(details.Duration),
    durationText: details.Duration || null,
    cooldown: parseSeconds(details.Cooldown),
    cooldownText: details.Cooldown || null,
    harvestedAt: new Date().toISOString(),
    files: [],
  };

  const spellDir = path.join(SOUNDS_DIR, String(spell.spellId));
  await mkdir(spellDir, { recursive: true });
  for (const kit of kits) {
    const category = soundCategory(kit.name);
    for (const file of kit.files) {
      if (entry.files.length >= MAX_FILES_PER_SPELL) break;
      const ext = path.extname(new URL(file.url).pathname) || ".ogg";
      const localPath = path.join(spellDir, `${kit.soundKitId}-${file.fileId}${ext}`);
      const response = await context.request.get(file.url, { headers: { referer: url } });
      if (!response.ok()) {
        console.warn(`  ! ${file.url} → HTTP ${response.status()}`);
        continue;
      }
      await writeFile(localPath, await response.body());
      entry.files.push({
        soundKitId: kit.soundKitId,
        kitName: kit.name,
        category,
        fileId: file.fileId,
        title: file.title,
        url: file.url,
        localPath: path.relative(__dirname, localPath),
      });
      await sleep(400 + Math.random() * 600);
    }
  }
  return entry;
}

async function harvestAll(context, manifest) {
  await mkdir(SOUNDS_DIR, { recursive: true });
  const index = await loadIndex();
  const page = await context.newPage();
  const spells = manifest.spells.filter((spell) => !onlyIds || onlyIds.has(spell.spellId));
  let visited = 0;
  for (const spell of spells) {
    const key = String(spell.spellId);
    if (!flags.has("--force") && index.spells[key]?.files?.length) {
      console.log(`SKIP ${spell.name} (${key}) — already harvested`);
      continue;
    }
    if (visited > 0) await humanDelay();
    visited += 1;
    try {
      const entry = await harvestSpell(context, page, spell);
      index.spells[key] = entry;
      await writeFile(HARVEST_INDEX, JSON.stringify(index, null, 2));
      const flag = entry.removed ? " [REMOVED?]" : "";
      console.log(`SPELL_OK ${spell.name} (${key}) files=${entry.files.length} duration=${entry.durationText ?? "n/a"}${flag}`);
    } catch (error) {
      console.log(`SPELL_FAIL ${spell.name} (${key}) ${error.message}`);
      if (/Captcha not solved/.test(error.message)) throw error;
    }
  }
  const missing = spells.filter((spell) => !index.spells[spell.spellId]?.files?.length).map((spell) => spell.name);
  console.log(`HARVEST_DONE spells=${Object.keys(index.spells).length} missing=${missing.join(", ") || "none"}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
