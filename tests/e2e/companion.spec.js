const { test, expect } = require("@playwright/test");
const path = require("path");

const mediaMockPath = path.join(__dirname, "../helpers/media-mock.js");
const testCuePath = path.join(__dirname, "../fixtures/test-cue.wav");

/* Record worklet nodes (to inject verdicts) and stub speech (to assert what is said). */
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
  await page.locator("#cueFiles").setInputFiles(testCuePath);
  await expect(page.locator("#cueCount")).toHaveText("1", { timeout: 15_000 });
  await page.locator("#chooseMicrophone").click();
  await expect(page.locator("#startService")).toBeEnabled({ timeout: 10_000 });
  await page.locator("#startService").click();
  await expect(page.locator("#serviceState")).toHaveText("Running");
}

async function postVerdict(page, verdict) {
  await page.evaluate((data) => {
    const node = window.__workletNodes.at(-1);
    node.port.onmessage({ data: { type: "verdict", score: 0.93, ...data } });
  }, verdict);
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

test("enemy offensive cooldown says Run immediately", async ({ page }) => {
  await startCoach(page);
  await postVerdict(page, {
    action: "PULL", label: "Recklessness (Warrior) · cast", role: "threat",
    key: "spell:1719", spellName: "Recklessness",
  });
  await expect(page.locator("#decision")).toHaveText("PULL");
  await page.clock.runFor(50);
  expect(await page.evaluate(() => window.__spoken)).toEqual(["Run"]);
});

test("enemy defensive says Attack when the buff ends, not before", async ({ page }) => {
  await startCoach(page);
  await postVerdict(page, {
    action: "NEUTRAL", label: "Ice Block (Mage) · cast", role: "defensive",
    key: "spell:45438", spellName: "Ice Block", buffDuration: 10,
  });
  await expect(page.locator("#defenseTimers")).toContainText("Ice Block");
  await expect(page.locator("#decision")).toHaveText("NEUTRAL");

  await page.clock.runFor(9000);
  expect(await page.evaluate(() => window.__spoken)).toEqual([]);

  // Default lead is 0.5 s, so the call lands at 9.5 s.
  await page.clock.runFor(600);
  await expect(page.locator("#decision")).toHaveText("PUSH");
  await page.clock.runFor(50);
  expect(await page.evaluate(() => window.__spoken)).toEqual(["Attack"]);
  await expect(page.locator("#defenseTimers")).toBeHidden();
});

test("Stop cancels pending defensive calls", async ({ page }) => {
  await startCoach(page);
  await postVerdict(page, {
    action: "NEUTRAL", label: "Divine Shield (Paladin) · cast", role: "defensive",
    key: "spell:642", spellName: "Divine Shield", buffDuration: 8,
  });
  await expect(page.locator("#defenseTimers")).toContainText("Divine Shield");
  await page.locator("#stopService").click();
  await page.clock.runFor(10_000);
  expect(await page.evaluate(() => window.__spoken)).toEqual([]);
  await expect(page.locator("#decision")).toHaveText("NEUTRAL");
});

test("cue labels are rendered as text, not HTML", async ({ page }) => {
  await page.getByRole("tab", { name: "Cue Library" }).click();
  await page.evaluate(() => {
    const payload = { cues: [{ label: "<img src=x onerror=window.__xss=1>", action: "PUSH", features: [[1, 0]] }] };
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
