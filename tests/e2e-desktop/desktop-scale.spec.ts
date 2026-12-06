import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchDesktop, type DesktopApp } from "./desktop-app";
import { seedProfile } from "./seed-profile";
import { openArmory, openTooltip, type TauriWindow } from "./windows";

const TEXT_CLIPS = 10_000;
const IMAGE_CLIPS = 500;

let desktop: DesktopApp | undefined;

test.afterEach(async () => {
  await desktop?.close();
  desktop = undefined;
});

async function renderedCount(window: TauriWindow): Promise<number> {
  return window.count(".clipboard-item");
}

test("keeps Tooltip and Armory DOM bounded with 10,000 texts and 500 images", async () => {
  test.setTimeout(240_000);
  const base = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
  const userData = await mkdtemp(join(base, "kb-tauri-scale-"));
  try {
    const seed = await seedProfile(userData, {
      generate: [
        { kind: "text", count: TEXT_CLIPS, batch: 500 },
        { kind: "image", count: IMAGE_CLIPS, timestampOffset: -TEXT_CLIPS, batch: 100 },
      ],
    });
    expect(seed.added).toBe(TEXT_CLIPS + IMAGE_CLIPS);
    desktop = await launchDesktop(userData);
  } catch (error) {
    await rm(userData, { recursive: true, force: true });
    throw error;
  }

  await expect.poll(() => desktop!.driver.getWindowHandles().then((handles) => handles.length), { timeout: 60_000 })
    .toBeGreaterThanOrEqual(2);
  const tooltip = await openTooltip(desktop);
  await expect.poll(() => renderedCount(tooltip), { timeout: 60_000 }).toBeGreaterThan(0);

  const initial = await renderedCount(tooltip);
  expect(initial).toBeLessThan(40);

  const viewport = await tooltip.testId("tooltip-item-viewport");
  for (let step = 0; step < 5; step += 1) {
    await tooltip.execute((element) => (element as HTMLElement).scrollTo(0, (element as HTMLElement).scrollHeight), viewport);
    await desktop.driver.pause(200);
  }
  await expect.poll(async () => {
    const labels = await Promise.all((await tooltip.all(".clipboard-item")).map((card) => tooltip.innerText(card)));
    return Math.max(0, ...labels.map((text) => Number(/number (\d+)/.exec(text)?.[1] ?? 0)));
  }).toBeGreaterThan(100);
  expect(await renderedCount(tooltip)).toBeLessThan(40);

  const totalNodes = await tooltip.execute(() => {
    const host = document.getElementById("clipboard-manager-tooltip-host");
    return host?.shadowRoot?.querySelectorAll("*").length ?? 0;
  });
  expect(totalNodes).toBeLessThan(2_500);

  await (await tooltip.role("tab", /Immagini/)).click();
  const image = await tooltip.find(".clipboard-item img.item-image");
  await expect.poll(() => tooltip.isVisible(image)).toBe(true);
  expect(await renderedCount(tooltip)).toBeLessThan(40);

  const armory = await openArmory(desktop);
  await expect.poll(async () => armory.isVisible(await armory.find(".quick-armory-app"))).toBe(true);
  expect(await armory.count(".quick-armory-card")).toBeLessThanOrEqual(5);
});
