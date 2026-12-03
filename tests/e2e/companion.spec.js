const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "../..");
const mediaMockPath = path.join(__dirname, "../helpers/media-mock.js");
const preset = JSON.parse(fs.readFileSync(path.join(ROOT, "presets/wowhead-fingerprints.json"), "utf8"));
const harvest = JSON.parse(fs.readFileSync(path.join(ROOT, "training/sounds/wowhead/harvest.json"), "utf8"));

/* URL of a harvested clip whose fingerprint is in the preset, for a spell. */
function clipUrl(spellId) {
  const cue = preset.cues.find((c) => c.metadata.spellId === spellId);
  const [, , kitId, fileId] = cue.metadata.presetId.split(":");
  const file = harvest.spells[spellId].files.find((f) => String(f.soundKitId) === kitId && String(f.fileId) === fileId);
  return `/training/${file.localPath}`;
}

/* Record worklet nodes (to stream samples into the app) and stub speech (to assert what is said). */
function companionInit() {
  const Base = window.AudioWorkletNode;
  window.__workletNodes = [];
  window.AudioWorkletNode = class extends Base {
    constructor(...args) {
      super(...args);
      window.__workletNodes.push(this);
    }
  };
  window.__spoken = [];
  Object.defineProperty(window, "speechSynthesis", {
    configurable: true,
    value: {
      speak(utterance) {
        if (utterance.text.trim()) window.__spoken.push(utterance.text);
        setTimeout(() => utterance.onend?.(), 10);
      },
      cancel() {},
    },
  });
}

async function startCoach(page) {
  await page.getByRole("tab", { name: "Cue Library" }).click();
  await page.locator("#loadPreset").click();
  await expect(page.locator("#libraryStatus")).toContainText("Wowhead preset", { timeout: 10_000 });
  await page.getByRole("tab", { name: "Live Coach" }).click();
  await page.locator("#chooseMicrophone").click();
  await expect(page.locator("#startService")).toBeEnabled({ timeout: 10_000 });
  await page.locator("#startService").click();
  await expect(page.locator("#serviceState")).toHaveText("Running");
}

/* Decode a clip at 16 kHz in the page and stream it like the worklet does (2048-sample chunks). */
async function playClipIntoMic(page, url) {
  await page.evaluate(async (clip) => {
    const bytes = await (await fetch(clip)).arrayBuffer();
    const decoded = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(bytes);
    const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000) + 16000, 16000);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0.25);
    const samples = (await offline.startRendering()).getChannelData(0);
    const node = window.__workletNodes.at(-1);
    for (let i = 0; i + 2048 <= samples.length; i += 2048) {
      const chunk = samples.slice(i, i + 2048);
      node.port.onmessage({ data: { type: "samples", samples: chunk, rms: 0.1 } });
    }
  }, url);
}

test.beforeEach(async ({ page }) => {
  await page.clock.install();
  await page.addInitScript({ path: mediaMockPath });
  await page.addInitScript(companionInit);
  await page.goto("/");
});

test("Load Wowhead preset adds spell cues once", async ({ page }) => {
  await page.getByRole("tab", { name: "Cue Library" }).click();
  await page.locator("#loadPreset").click();
  await expect(page.locator("#libraryStatus")).toContainText("Wowhead preset", { timeout: 10_000 });
  const count = Number(await page.locator("#cueCount").textContent());
  expect(count).toBeGreaterThan(10);

  await page.locator("#loadPreset").click();
  await expect(page.locator("#libraryStatus")).toContainText("+0 cues");
  await expect(page.locator("#cueCount")).toHaveText(String(count));
});

test("hero Start auto-loads the preset and starts listening", async ({ page }) => {
  await page.locator("#heroStart").click();
  await expect(page.locator("#serviceState")).toHaveText("Running", { timeout: 10_000 });
  expect(Number(await page.locator("#cueCount").textContent())).toBeGreaterThan(10);
});

test("hearing Recklessness says Run immediately", async ({ page }) => {
  await startCoach(page);
  await playClipIntoMic(page, clipUrl(1719));
  await expect(page.locator("#decision")).toHaveText("PULL");
  await page.clock.runFor(50);
  expect(await page.evaluate(() => window.__spoken)).toEqual(["Run"]);
  await expect(page.locator("#eventLog")).toContainText("Recklessness");
});

test("hearing Ice Block says Attack when it ends, not before", async ({ page }) => {
  await startCoach(page);
  await playClipIntoMic(page, clipUrl(45438));
  await expect(page.locator("#defenseTimers")).toContainText("Ice Block");
  await expect(page.locator("#decision")).toHaveText("NEUTRAL");

  await page.clock.runFor(9000);
  expect(await page.evaluate(() => window.__spoken)).toEqual([]);

  // Ice Block lasts 10 s and the default lead is 0.5 s.
  await page.clock.runFor(700);
  await expect(page.locator("#decision")).toHaveText("PUSH");
  await page.clock.runFor(50);
  expect(await page.evaluate(() => window.__spoken)).toEqual(["Attack"]);
  await expect(page.locator("#defenseTimers")).toBeHidden();
});

test("Stop cancels pending defensive calls", async ({ page }) => {
  await startCoach(page);
  await playClipIntoMic(page, clipUrl(642));
  await expect(page.locator("#defenseTimers")).toContainText(/Divine Shield|Blessing of Protection/);
  await page.locator("#stopService").click();
  await page.clock.runFor(12_000);
  expect(await page.evaluate(() => window.__spoken)).toEqual([]);
  await expect(page.locator("#decision")).toHaveText("NEUTRAL");
});

test("silence and noise produce no calls", async ({ page }) => {
  await startCoach(page);
  await page.evaluate(() => {
    const node = window.__workletNodes.at(-1);
    let seed = 7;
    for (let c = 0; c < 80; c += 1) {
      const chunk = new Float32Array(2048);
      for (let i = 0; i < chunk.length; i += 1) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        chunk[i] = (seed / 0x7fffffff - 0.5) * 0.2;
      }
      node.port.onmessage({ data: { type: "samples", samples: chunk, rms: 0.06 } });
    }
  });
  await page.clock.runFor(100);
  expect(await page.evaluate(() => window.__spoken)).toEqual([]);
  await expect(page.locator("#eventLog li")).toHaveCount(0);
});

test("cue labels are rendered as text, not HTML", async ({ page }) => {
  await page.getByRole("tab", { name: "Cue Library" }).click();
  await page.evaluate(() => {
    const payload = { cues: [{ label: "<img src=x onerror=window.__xss=1>", action: "PUSH", landmarks: [[1, 0]] }] };
    const file = new File([JSON.stringify(payload)], "evil.json", { type: "application/json" });
    const input = document.getElementById("importFingerprints");
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event("change"));
  });
  await expect(page.locator("#cueLibrary")).toContainText("<img src=x");
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
});
