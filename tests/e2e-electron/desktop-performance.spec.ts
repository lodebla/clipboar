import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { FileDesktopHistoryRepository } from "../../src-electron/repository/desktop-history-repository";
import type { DesktopThumbnailGenerator } from "../../src-electron/repository/types";
import { HISTORY_QUERY_DEBOUNCE_MS } from "../../src/shared/history-query";
import {
  isOverlayVisible,
  launchDesktop,
  openArmory,
  openTooltip,
  tooltip,
  type DesktopApp,
} from "./electron-app";

const TEXT_CLIPS = 10_000;
const FULL_TEXT_MARKER = "full-body-tail-";
const FULL_IMAGE_MARKER = "full-image-original";
const IMAGE_BODY_PADDING = "A".repeat(32 * 1024);
const IMAGE_CLIPS = 500;
const SAMPLES = 30;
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

async function seedProfile(): Promise<string> {
  const base = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
  const userData = await mkdtemp(join(base, "kb-desktop-performance-"));
  const repository = new FileDesktopHistoryRepository({
    root: join(userData, "profile"),
    actorId: "desktop-app",
    thumbnailGenerator: thumbnails,
  });
  await repository.open();
  try {
    const now = Date.now();
    for (let start = 0; start < TEXT_CLIPS; start += 500) {
      await repository.transact(
        Array.from({ length: 500 }, (_, offset) => {
          const index = start + offset;
          return {
            type: "add" as const,
            item: {
              id: `text-${index}`,
              type: "text" as const,
              // Every 100th clip is far longer than the preview, with a marker
              // only its full body contains.
              content:
                index % 100 === 0
                  ? `scale text clip number ${index} ${"lorem ipsum ".repeat(400)}${FULL_TEXT_MARKER}${index}`
                  : `scale text clip number ${index}`,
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
              // Image bodies are large; only the originals carry the marker.
              content: `${PIXEL}#${index}-${IMAGE_BODY_PADDING}${FULL_IMAGE_MARKER}`,
              timestamp: now - TEXT_CLIPS - index,
              isPinned: false,
              source: "desktop" as const,
            },
          };
        }),
      );
    }
  } finally {
    await repository.close();
  }
  return userData;
}

type Surface = "tooltip" | "armory";
type InstrumentedWindow = Window & {
  __gateLongTasks?: number[];
  __gateOpening?: Promise<number>;
};

async function instrument(page: Page): Promise<void> {
  await page.evaluate(() => {
    const gate = window as InstrumentedWindow;
    gate.__gateLongTasks = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        gate.__gateLongTasks!.push(entry.duration);
    }).observe({ entryTypes: ["longtask"] });
  });
}

async function prepareOpening(page: Page, surface: Surface): Promise<void> {
  await page.evaluate((route) => {
    const gate = window as InstrumentedWindow;
    gate.__gateOpening = new Promise<number>((resolve, reject) => {
      const start = performance.now();
      const selector =
        route === "tooltip" ? ".clipboard-item" : ".quick-armory-card";
      const host =
        route === "tooltip"
          ? "#clipboard-manager-tooltip-host"
          : "#clipboard-manager-quick-armory-host";
      const rendered = () =>
        document.querySelector(host)?.shadowRoot?.querySelector(selector);
      let shown = false;
      const deadline = window.setTimeout(() => {
        dispose();
        reject(
          new Error(
            `${route}: ${shown ? "shown without rendered cards" : "no visible overlay state"} after 10 s`,
          ),
        );
      }, 10_000);
      // First frame after the main process reports the overlay visible with cards rendered.
      const frame = () => {
        if (!rendered()) {
          requestAnimationFrame(frame);
          return;
        }
        clearTimeout(deadline);
        resolve(performance.now() - start);
      };
      const dispose = window.clipboardDesktop.onOverlayStateChanged(
        ({ state }) => {
          if (
            shown ||
            !state.visible ||
            state.surface !== (route === "armory" ? "quick-armory" : "tooltip")
          )
            return;
          shown = true;
          dispose();
          requestAnimationFrame(frame);
        },
      );
    });
  }, surface);
}

async function openingTime(page: Page): Promise<number> {
  return page.evaluate(() => (window as InstrumentedWindow).__gateOpening!);
}

async function queryAndRender(
  page: Page,
  action: "text" | "images" | "all" | "search",
  term = "",
): Promise<number> {
  return page.evaluate(
    async ({ action, term }) => {
      const root = document.querySelector(
        "#clipboard-manager-tooltip-host",
      )?.shadowRoot;
      if (!root) throw new Error("Tooltip shadow root missing");
      const search = root.querySelector<HTMLInputElement>(
        "input.tooltip-search-input",
      );
      const target =
        action === "images"
          ? "image-0"
          : action === "search"
            ? `text-${term}`
            : "text-0";
      const present = () =>
        [...root.querySelectorAll<HTMLElement>(".clipboard-item")].some(
          (card) => card.dataset.itemId === target,
        );
      // A card already on screen would make the measurement meaningless.
      if (present()) throw new Error(`${target} is rendered before ${action}`);
      const start = performance.now();
      const result = new Promise<number>((resolve, reject) => {
        const deadline = window.setTimeout(() => {
          observer.disconnect();
          reject(new Error(`No rendered results for ${action}/${term}`));
        }, 5000);
        const observer = new MutationObserver(() => {
          if (present()) {
            observer.disconnect();
            clearTimeout(deadline);
            requestAnimationFrame(() => resolve(performance.now() - start));
          }
        });
        observer.observe(root, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
        });
      });
      if (action === "search") {
        if (!search) throw new Error("Search input missing");
        search.value = `clip number ${term}`;
        search.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        if (search && search.value) {
          search.value = "";
          search.dispatchEvent(new Event("input", { bubbles: true }));
        }
        const name =
          action === "images" ? "Immagini" : action === "text" ? "Testo" : "Tutti";
        const tab = [...root.querySelectorAll<HTMLElement>("[role=tab]")].find(
          (node) => node.textContent?.includes(name),
        );
        if (!tab) throw new Error(`${name} tab missing`);
        tab.click();
      }
      return result;
    },
    { action, term },
  );
}

function summary(values: number[]) {
  const ordered = [...values].sort((a, b) => a - b);
  return {
    count: ordered.length,
    p50: ordered[Math.ceil(ordered.length * 0.5) - 1],
    p95: ordered[Math.ceil(ordered.length * 0.95) - 1],
    max: ordered[ordered.length - 1],
  };
}

let desktop: DesktopApp;
test.afterEach(async () => {
  await desktop?.close();
});

test("gates warm overlays, history queries, renderer memory, and long tasks at scale", async ({}, testInfo) => {
  test.setTimeout(360_000);
  const userData = await seedProfile();
  desktop = await launchDesktop(userData);
  await expect
    .poll(() => desktop.app.windows().length, { timeout: 60_000 })
    .toBeGreaterThanOrEqual(2);
  const tooltipPage = await openTooltip(desktop.app);
  await expect(
    tooltip(tooltipPage).locator(".clipboard-item").first(),
  ).toBeVisible({ timeout: 60_000 });
  await instrument(tooltipPage);
  const tooltipOpens: number[] = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    await tooltipPage.keyboard.press("Escape");
    await expect
      .poll(() => isOverlayVisible(desktop.app, "tooltip"))
      .toBe(false);
    await prepareOpening(tooltipPage, "tooltip");
    await openTooltip(desktop.app);
    tooltipOpens.push(await openingTime(tooltipPage));
  }

  // History query: the renderer's own request over IPC, answered by the main
  // process query service. Searches (distinct terms, so no result cache) and
  // browsing (category/plain pages) are gated separately.
  const { searchQueries, browseQueries } = await tooltipPage.evaluate(
    async (samples) => {
      const filters = { date: "all", pin: "all", source: "all", language: "", app: "", format: "" } as const;
      const timed = async (
        query: string,
        category: "all" | "image",
        token: number,
      ) => {
        const start = performance.now();
        await window.clipboardDesktop.queryHistory({
          clientId: "performance-query",
          token,
          query,
          category,
          filters,
          offset: 0,
          limit: 30,
        });
        return performance.now() - start;
      };
      const search: number[] = [];
      const browse: number[] = [];
      for (let index = 0; index < samples; index += 1) {
        search.push(
          await timed(`clip number ${6000 + index}`, "all", index * 2 + 1),
        );
        browse.push(
          await timed("", index % 2 === 0 ? "all" : "image", index * 2 + 2),
        );
      }
      return { searchQueries: search, browseQueries: browse };
    },
    SAMPLES,
  );
  const queries = [...searchQueries, ...browseQueries];

  // User-visible: tab switches and typed searches until the expected card renders.
  // Searches include the deliberate HISTORY_QUERY_DEBOUNCE_MS typing debounce.
  const interactions: Record<"images" | "all" | "search", number[]> = {
    images: [],
    all: [],
    search: [],
  };
  for (let index = 0; index < SAMPLES / 2; index += 1) {
    interactions.images.push(await queryAndRender(tooltipPage, "images"));
    interactions.all.push(await queryAndRender(tooltipPage, "all"));
    interactions.search.push(
      await queryAndRender(tooltipPage, "search", String(5000 + index)),
    );
    interactions.all.push(await queryAndRender(tooltipPage, "all"));
  }
  const cards = tooltip(tooltipPage).locator(".clipboard-item");
  let maxCards = await cards.count();
  const viewport = tooltip(tooltipPage).getByTestId("tooltip-item-viewport");
  for (let index = 0; index < 5; index += 1) {
    await viewport.evaluate((element) =>
      element.scrollTo(0, element.scrollHeight),
    );
    await tooltipPage.waitForTimeout(150);
    maxCards = Math.max(maxCards, await cards.count());
  }
  const armoryPage = await openArmory(desktop.app);
  await expect(armoryPage.locator(".quick-armory-card").first()).toBeVisible();
  await instrument(armoryPage);
  const armoryOpens: number[] = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    await armoryPage.keyboard.press("Escape");
    await expect
      .poll(() => isOverlayVisible(desktop.app, "armory"))
      .toBe(false);
    await prepareOpening(armoryPage, "armory");
    await openArmory(desktop.app);
    armoryOpens.push(await openingTime(armoryPage));
  }
  const renderer = await tooltipPage.evaluate(async () => {
    const gate = window as InstrumentedWindow;
    const root = document.querySelector(
      "#clipboard-manager-tooltip-host",
    )?.shadowRoot;
    const responses = [];
    for (const category of ["all", "image"] as const) {
      const page = await window.clipboardDesktop.queryHistory({
        clientId: "performance-boundary",
        token: category === "all" ? 1 : 2,
        query: "",
        category,
        filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
        offset: 0,
        limit: 30,
      });
      responses.push({
        count: page.items.length,
        previewCharacters: page.items.reduce(
          (sum, item) => sum + item.preview.length,
          0,
        ),
        hasContent: page.items.some((item) => "content" in item),
        hasFullBody:
          JSON.stringify(page).includes("full-body-tail-") ||
          JSON.stringify(page).includes("full-image-original"),
        hasImageData: page.items.some((item) =>
          item.preview.includes("base64,"),
        ),
      });
    }
    return {
      longTasks: gate.__gateLongTasks,
      responses,
      // Text actually rendered in cards (style sheets excluded).
      cardCharacters: [
        ...(root?.querySelectorAll(".clipboard-item") ?? []),
      ].reduce((sum, card) => sum + (card.textContent?.length ?? 0), 0),
      renderedCards: root?.querySelectorAll(".clipboard-item").length ?? 0,
      domHasFullBody: ["full-body-tail-", "full-image-original"].some(
        (marker) => root?.innerHTML.includes(marker) ?? false,
      ),
      maxPreviewCharacters: Math.max(
        ...responses.map((response) => response.previewCharacters),
      ),
    };
  });
  const armoryTasks = await armoryPage.evaluate(
    () => (window as InstrumentedWindow).__gateLongTasks,
  );
  const longTasks = [...(renderer.longTasks ?? []), ...(armoryTasks ?? [])];
  const report = {
    environment: {
      platform: process.platform,
      arch: process.arch,
      cpus: cpus().length,
      display: process.env.DISPLAY ?? null,
      clips: TEXT_CLIPS + IMAGE_CLIPS,
    },
    tooltipOpen: summary(tooltipOpens),
    historyQuery: summary(queries),
    searchQuery: summary(searchQueries),
    browseQuery: summary(browseQueries),
    tabSwitchToRender: summary([...interactions.images, ...interactions.all]),
    typedSearchToRender: {
      ...summary(interactions.search),
      debounceMs: HISTORY_QUERY_DEBOUNCE_MS,
    },
    armoryOpen: summary(armoryOpens),
    maxRenderedCards: maxCards,
    maxLongTaskMs: Math.max(0, ...longTasks),
    longTaskCount: longTasks.length,
    renderer,
  };
  const reportPath = join("test-results", "desktop-performance.json");
  await mkdir("test-results", { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  await testInfo.attach("desktop-performance", {
    path: reportPath,
    contentType: "application/json",
  });
  expect(report.tooltipOpen.p95).toBeLessThanOrEqual(250);
  expect(report.historyQuery.p95).toBeLessThanOrEqual(150);
  expect(report.tabSwitchToRender.p95).toBeLessThanOrEqual(150);
  expect(report.searchQuery.p95).toBeLessThanOrEqual(150);
  expect(report.browseQuery.p95).toBeLessThanOrEqual(150);
  // Typed search to rendered card is reported, not gated: it adds the deliberate
  // HISTORY_QUERY_DEBOUNCE_MS input coalescing to the gated search query above.
  expect(report.armoryOpen.p95).toBeLessThanOrEqual(120);
  expect(maxCards).toBeLessThan(40);
  expect(report.maxLongTaskMs).toBeLessThanOrEqual(200);
  expect(renderer.responses.length).toBe(2);
  expect(
    renderer.responses.every(
      (response) =>
        response.count === 30 &&
        !response.hasContent &&
        !response.hasFullBody &&
        !response.hasImageData &&
        response.previewCharacters <= 30 * 512,
    ),
  ).toBe(true);
  // Cards show bounded previews, never full payloads (preview cap 512 per card).
  expect(renderer.cardCharacters).toBeLessThanOrEqual(
    renderer.renderedCards * 600,
  );
  expect(renderer.domHasFullBody).toBe(false);
});
