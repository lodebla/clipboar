import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { HISTORY_QUERY_DEBOUNCE_MS } from "../../src/shared/history-query";
import { launchDesktop, type DesktopApp } from "./desktop-app";
import { seedProfile } from "./seed-profile";
import { isOverlayVisible, leaveApp, openArmory, openTooltip, type TauriWindow } from "./windows";

const TEXT_CLIPS = 10_000;
const IMAGE_CLIPS = 500;
const SAMPLES = 30;

type Surface = "tooltip" | "armory";
type InstrumentedWindow = Window & {
  __gateBlockingSamples?: number[];
  __gateBlockingKind?: "longtask" | "animation-frame-gap";
  __gateOpening?: Promise<number>;
};

async function seedScaleProfile(): Promise<string> {
  const base = existsSync("/dev/shm") ? "/dev/shm" : undefined;
  const userData = await mkdtemp(join(base ?? tmpdir(), "kb-tauri-performance-"));
  try {
    await seedProfile(userData, {
      generate: [
        {
          kind: "text",
          count: TEXT_CLIPS,
          longEvery: 100,
          longTemplate: "scale text clip number {index} {lorem x400}full-body-tail-{index}",
        },
        {
          kind: "image",
          count: IMAGE_CLIPS,
          timestampOffset: -10_000,
          padding: 32_768,
          contentTemplate: "{pixel}#{index}-{padding}full-image-original",
        },
      ],
    });
    return userData;
  } catch (error) {
    await rm(userData, { recursive: true, force: true });
    throw error;
  }
}

async function instrument(page: TauriWindow): Promise<void> {
  await page.execute((route) => {
    const gate = window as InstrumentedWindow;
    gate.__gateBlockingSamples = [];
    const supportsLongTasks = PerformanceObserver.supportedEntryTypes.includes("longtask");
    gate.__gateBlockingKind = supportsLongTasks ? "longtask" : "animation-frame-gap";
    if (supportsLongTasks) {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) gate.__gateBlockingSamples!.push(entry.duration);
      }).observe({ entryTypes: ["longtask"] });
      return;
    }

    // WebKit does not expose Long Task entries on every supported OS release.
    // Measure actual missed animation-frame intervals while this surface is visible.
    let visible = true;
    let previousFrame = performance.now();
    window.clipboardDesktop.onOverlayStateChanged(({ state }) => {
      visible = state.visible && state.surface === (route === "armory" ? "quick-armory" : "tooltip");
      previousFrame = performance.now();
    });
    const sampleFrame = () => {
      const now = performance.now();
      if (visible && document.visibilityState === "visible" && now - previousFrame > 50) {
        gate.__gateBlockingSamples!.push(now - previousFrame);
      }
      previousFrame = now;
      requestAnimationFrame(sampleFrame);
    };
    requestAnimationFrame(sampleFrame);
  }, page.route);
}

async function prepareOpening(page: TauriWindow, surface: Surface): Promise<void> {
  await page.execute((route) => {
    const gate = window as InstrumentedWindow;
    gate.__gateOpening = new Promise<number>((resolve, reject) => {
      const start = performance.now();
      const selector = route === "tooltip" ? ".clipboard-item" : ".quick-armory-card";
      const host = route === "tooltip" ? "#clipboard-manager-tooltip-host" : "#clipboard-manager-quick-armory-host";
      const rendered = () => document.querySelector(host)?.shadowRoot?.querySelector(selector);
      let dispose: () => void = () => {};
      let shown = false;
      const deadline = window.setTimeout(() => {
        dispose();
        reject(new Error(`${route}: ${shown ? "shown without rendered cards" : "no visible overlay state"} after 10 s`));
      }, 10_000);
      dispose = window.clipboardDesktop.onOverlayStateChanged(({ state }) => {
        if (shown || !state.visible || state.surface !== (route === "armory" ? "quick-armory" : "tooltip")) return;
        shown = true;
        dispose();
        const frame = () => {
          if (!rendered()) {
            requestAnimationFrame(frame);
            return;
          }
          clearTimeout(deadline);
          resolve(performance.now() - start);
        };
        requestAnimationFrame(frame);
      });
    });
  }, surface);
}

async function openingTime(page: TauriWindow): Promise<number> {
  return page.execute(() => (window as InstrumentedWindow).__gateOpening!);
}

async function queryAndRender(
  page: TauriWindow,
  action: "text" | "images" | "all" | "search",
  term = "",
): Promise<number> {
  return page.execute(async ({ action, term }) => {
    const root = document.querySelector("#clipboard-manager-tooltip-host")?.shadowRoot;
    if (!root) throw new Error("Tooltip shadow root missing");
    const search = root.querySelector<HTMLInputElement>("input.tooltip-search-input");
    const target = action === "images" ? "image-0" : action === "search" ? `text-${term}` : "text-0";
    const present = () => [...root.querySelectorAll<HTMLElement>(".clipboard-item")].some((card) => card.dataset.itemId === target);
    if (present()) throw new Error(`${target} is rendered before ${action}`);
    const start = performance.now();
    const result = new Promise<number>((resolve, reject) => {
      let observer: MutationObserver;
      const deadline = window.setTimeout(() => {
        observer.disconnect();
        reject(new Error(`No rendered results for ${action}/${term}`));
      }, 5_000);
      observer = new MutationObserver(() => {
        if (present()) {
          observer.disconnect();
          clearTimeout(deadline);
          requestAnimationFrame(() => resolve(performance.now() - start));
        }
      });
      observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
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
      const name = action === "images" ? "Immagini" : action === "text" ? "Testo" : "Tutti";
      const tab = [...root.querySelectorAll<HTMLElement>("[role=tab]")].find((node) => node.textContent?.includes(name));
      if (!tab) throw new Error(`${name} tab missing`);
      tab.click();
    }
    return result;
  }, { action, term });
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

let desktop: DesktopApp | undefined;
test.afterEach(async () => {
  await desktop?.close();
  desktop = undefined;
});

test("gates warm overlays, history queries, renderer memory, and long tasks at scale", async ({}, testInfo) => {
  test.setTimeout(360_000);
  const userData = await seedScaleProfile();
  try {
    desktop = await launchDesktop(userData);
  } catch (error) {
    await rm(userData, { recursive: true, force: true });
    throw error;
  }
  await expect.poll(() => desktop!.driver.getWindowHandles().then((handles) => handles.length), { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
  const tooltipPage = await openTooltip(desktop);
  await expect.poll(() => tooltipPage.count(".clipboard-item"), { timeout: 60_000 }).toBeGreaterThan(0);
  await instrument(tooltipPage);
  const tooltipOpens: number[] = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    await tooltipPage.press("Escape");
    await expect.poll(() => isOverlayVisible(desktop!, "tooltip")).toBe(false);
    // Windows: leave the app before the clock starts (openTooltip would do it inside the timing).
    if (process.platform === "win32") await leaveApp(desktop);
    await prepareOpening(tooltipPage, "tooltip");
    if (process.platform === "win32") await desktop.control.openTooltip();
    else await openTooltip(desktop);
    tooltipOpens.push(await openingTime(tooltipPage));
  }

  // Measure the renderer's real queryHistory requests over the production UI bridge.
  const { searchQueries, browseQueries } = await tooltipPage.execute(async (samples) => {
    const filters = { date: "all", pin: "all", source: "all", language: "", app: "", format: "" } as const;
    const timed = async (query: string, category: "all" | "image", token: number) => {
      const start = performance.now();
      await window.clipboardDesktop.queryHistory({
        clientId: "performance-query", token, query, category, filters, offset: 0, limit: 30,
      });
      return performance.now() - start;
    };
    const search: number[] = [];
    const browse: number[] = [];
    for (let index = 0; index < samples; index += 1) {
      search.push(await timed(`clip number ${6000 + index}`, "all", index * 2 + 1));
      browse.push(await timed("", index % 2 === 0 ? "all" : "image", index * 2 + 2));
    }
    return { searchQueries: search, browseQueries: browse };
  }, SAMPLES);
  const queries = [...searchQueries, ...browseQueries];

  // User-visible tab switches and searches measured until their requested card renders.
  const interactions: Record<"images" | "all" | "search", number[]> = { images: [], all: [], search: [] };
  for (let index = 0; index < SAMPLES / 2; index += 1) {
    interactions.images.push(await queryAndRender(tooltipPage, "images"));
    interactions.all.push(await queryAndRender(tooltipPage, "all"));
    interactions.search.push(await queryAndRender(tooltipPage, "search", String(5000 + index)));
    interactions.all.push(await queryAndRender(tooltipPage, "all"));
  }
  const cards = await tooltipPage.all(".clipboard-item");
  let maxCards = cards.length;
  const viewport = await tooltipPage.testId("tooltip-item-viewport");
  for (let index = 0; index < 5; index += 1) {
    await tooltipPage.execute((element) => (element as HTMLElement).scrollTo(0, (element as HTMLElement).scrollHeight), viewport);
    await new Promise((resolve) => setTimeout(resolve, 150));
    maxCards = Math.max(maxCards, await tooltipPage.count(".clipboard-item"));
  }

  const armoryPage = await openArmory(desktop);
  await expect.poll(() => armoryPage.count(".quick-armory-card"), { timeout: 60_000 }).toBeGreaterThan(0);
  await instrument(armoryPage);
  const armoryOpens: number[] = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    await armoryPage.press("Escape");
    await expect.poll(() => isOverlayVisible(desktop!, "armory")).toBe(false);
    if (process.platform === "win32") await leaveApp(desktop);
    await prepareOpening(armoryPage, "armory");
    if (process.platform === "win32") await desktop.control.openArmory();
    else await openArmory(desktop);
    armoryOpens.push(await openingTime(armoryPage));
  }
  const renderer = await tooltipPage.execute(async () => {
    const gate = window as InstrumentedWindow;
    const root = document.querySelector("#clipboard-manager-tooltip-host")?.shadowRoot;
    const responses = [];
    for (const category of ["all", "image"] as const) {
      const page = await window.clipboardDesktop.queryHistory({
        clientId: "performance-boundary", token: category === "all" ? 1 : 2, query: "", category,
        filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" }, offset: 0, limit: 30,
      });
      responses.push({
        count: page.items.length,
        previewCharacters: page.items.reduce((sum, item) => sum + item.preview.length, 0),
        hasContent: page.items.some((item) => "content" in item),
        hasFullBody: JSON.stringify(page).includes("full-body-tail-") || JSON.stringify(page).includes("full-image-original"),
        hasImageData: page.items.some((item) => item.preview.includes("base64,")),
      });
    }
    return {
      blockingKind: gate.__gateBlockingKind,
      blockingSamples: gate.__gateBlockingSamples,
      responses,
      cardCharacters: [...(root?.querySelectorAll(".clipboard-item") ?? [])].reduce((sum, card) => sum + (card.textContent?.length ?? 0), 0),
      renderedCards: root?.querySelectorAll(".clipboard-item").length ?? 0,
      domHasFullBody: ["full-body-tail-", "full-image-original"].some((marker) => root?.innerHTML.includes(marker) ?? false),
      maxPreviewCharacters: Math.max(...responses.map((response) => response.previewCharacters)),
    };
  });
  const armorySamples = await armoryPage.execute(() => (window as InstrumentedWindow).__gateBlockingSamples);
  const blockingSamples = [...(renderer.blockingSamples ?? []), ...(armorySamples ?? [])];
  const report = {
    environment: { platform: process.platform, arch: process.arch, cpus: cpus().length, display: process.env.DISPLAY ?? null, clips: TEXT_CLIPS + IMAGE_CLIPS },
    tooltipOpen: summary(tooltipOpens),
    historyQuery: summary(queries),
    searchQuery: summary(searchQueries),
    browseQuery: summary(browseQueries),
    tabSwitchToRender: summary([...interactions.images, ...interactions.all]),
    typedSearchToRender: { ...summary(interactions.search), debounceMs: HISTORY_QUERY_DEBOUNCE_MS },
    armoryOpen: summary(armoryOpens),
    maxRenderedCards: maxCards,
    blockingObservation: {
      kind: renderer.blockingKind,
      maxDurationMs: Math.max(0, ...blockingSamples),
      count: blockingSamples.length,
    },
    renderer,
  };
  const artifactRoot = process.env.CLIPBOARD_DESKTOP_E2E_ARTIFACT_ROOT;
  if (!artifactRoot) throw new Error("CLIPBOARD_DESKTOP_E2E_ARTIFACT_ROOT is required for desktop evidence");
  const reportPath = join(artifactRoot, "desktop-performance.json");
  await mkdir(artifactRoot, { recursive: true, mode: 0o700 });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.info("Tauri desktop performance report:\n" + JSON.stringify(report, null, 2));
  await testInfo.attach("desktop-performance", { path: reportPath, contentType: "application/json" });

  expect(report.tooltipOpen.p95).toBeLessThanOrEqual(250);
  expect(report.historyQuery.p95).toBeLessThanOrEqual(150);
  expect(report.tabSwitchToRender.p95).toBeLessThanOrEqual(150);
  expect(report.searchQuery.p95).toBeLessThanOrEqual(150);
  expect(report.browseQuery.p95).toBeLessThanOrEqual(150);
  // Typed search to rendered card is reported, not gated: it includes the intended debounce.
  expect(report.armoryOpen.p95).toBeLessThanOrEqual(120);
  expect(maxCards).toBeLessThan(40);
  expect(report.blockingObservation.maxDurationMs).toBeLessThanOrEqual(200);
  expect(renderer.responses.length).toBe(2);
  expect(renderer.responses.every((response) => response.count === 30 && !response.hasContent && !response.hasFullBody && !response.hasImageData && response.previewCharacters <= 30 * 512)).toBe(true);
  expect(renderer.cardCharacters).toBeLessThanOrEqual(renderer.renderedCards * 600);
  expect(renderer.domHasFullBody).toBe(false);
});
