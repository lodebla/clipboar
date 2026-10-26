import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { FileDesktopHistoryRepository } from "../../src-electron/repository/desktop-history-repository";
import type { DesktopThumbnailGenerator } from "../../src-electron/repository/types";
import {
  launchDesktop,
  openArmory,
  openTooltip,
  tooltip,
  type DesktopApp,
} from "./electron-app";

/**
 * Milestone 3 gate: the renderer DOM stays bounded for 10,000 text clips and
 * 500 image records. The profile is seeded directly through the repository
 * (the same single-writer code the app uses), then the real overlays render
 * only a virtual window of summaries.
 */

const TEXT_CLIPS = 10_000;
const IMAGE_CLIPS = 500;
const BATCH = 500;

// 1×1 PNG; each image differs by a trailing query so dedup keeps all of them.
const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const thumbnails: DesktopThumbnailGenerator = {
  maxWidth: 320,
  maxHeight: 240,
  async generate(payload, mediaRevision) {
    const dataUrl = `${PIXEL}#t${payload.id}`;
    return {
      id: payload.id,
      dataUrl,
      width: 1,
      height: 1,
      format: "image/png",
      byteLength: Buffer.byteLength(dataUrl, "utf8"),
      mediaRevision,
    };
  },
};

let desktop: DesktopApp;

test.afterEach(async () => {
  await desktop?.close();
});

test("keeps Tooltip and Armory DOM bounded with 10,000 texts and 500 images", async () => {
  test.setTimeout(240_000);
  // tmpfs when available: seeding is fsync-bound (≈50 ms per durable add on
  // disk), which would dominate the test; the renderer bound is what is tested.
  const base = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
  const userData = await mkdtemp(join(base, "kb-desktop-scale-"));
  const repository = new FileDesktopHistoryRepository({
    root: join(userData, "profile"),
    actorId: "desktop-app",
    thumbnailGenerator: thumbnails,
  });
  await repository.open();
  const now = Date.now();
  for (let start = 0; start < TEXT_CLIPS; start += BATCH) {
    await repository.transact(
      Array.from({ length: BATCH }, (_, offset) => {
        const index = start + offset;
        return {
          type: "add" as const,
          item: {
            id: `text-${index}`,
            type: "text" as const,
            content: `scale text clip number ${index}`,
            timestamp: now - index,
            isPinned: false,
            source: "desktop" as const,
          },
        };
      }),
    );
  }
  for (let start = 0; start < IMAGE_CLIPS; start += 100) {
    await repository.transact(
      Array.from({ length: 100 }, (_, offset) => {
        const index = start + offset;
        return {
          type: "add" as const,
          item: {
            id: `image-${index}`,
            type: "image" as const,
            content: `${PIXEL}#${index}`,
            timestamp: now - TEXT_CLIPS - index,
            isPinned: false,
            source: "desktop" as const,
          },
        };
      }),
    );
  }
  await repository.close();

  desktop = await launchDesktop(userData);
  // Opening a 10,500-record profile precedes overlay creation: allow for load.
  await expect.poll(() => desktop.app.windows().length, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
  const page = await openTooltip(desktop.app);
  await expect(tooltip(page).locator(".clipboard-item").first()).toBeVisible({ timeout: 60_000 });

  const renderedCards = () => tooltip(page).locator(".clipboard-item").count();
  const initial = await renderedCards();
  expect(initial).toBeGreaterThan(0);
  expect(initial).toBeLessThan(40);

  // Scroll deep: pages load, but the rendered window stays small.
  const viewport = tooltip(page).getByTestId("tooltip-item-viewport");
  for (let step = 0; step < 5; step += 1) {
    await viewport.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await page.waitForTimeout(200); // let the next bounded page arrive
  }
  // Deep pages were reached (newest-first: higher indexes are older).
  await expect
    .poll(async () => {
      const labels = await tooltip(page).locator(".clipboard-item").allInnerTexts();
      return Math.max(0, ...labels.map((text) => Number(/number (\d+)/.exec(text)?.[1] ?? 0)));
    })
    .toBeGreaterThan(100);
  expect(await renderedCards()).toBeLessThan(40);
  const totalNodes = await page.evaluate(() => {
    const host = document.getElementById("clipboard-manager-tooltip-host");
    return host?.shadowRoot?.querySelectorAll("*").length ?? 0;
  });
  expect(totalNodes).toBeLessThan(2_500);

  await tooltip(page).getByRole("tab", { name: /Immagini/ }).click();
  await expect(tooltip(page).locator(".clipboard-item img.item-image").first()).toBeVisible();
  expect(await renderedCards()).toBeLessThan(40);

  const armory = await openArmory(desktop.app);
  await expect(armory.locator(".quick-armory-app")).toBeVisible();
  // Standard HUD: three visible cards plus one hidden card beyond each edge.
  expect(await armory.locator(".quick-armory-card").count()).toBeLessThanOrEqual(5);
});
