import { test, expect } from "@playwright/test";
import path from "path";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";
import { getPopupUrl } from "./helpers/extension-loader";

let ctx: ExtensionFixture;

type TooltipTestWindow = Window & {
  __tooltipLongTasks: number[];
  __tooltipLongTaskObserver?: PerformanceObserver;
};

test.beforeAll(async () => {
  ctx = await setupExtensionContext();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

test("tooltip search commits the final result and keeps originals off the host page", async () => {
  const admin = await ctx.context.newPage();
  await admin.goto(getPopupUrl(ctx.extensionId));
  await admin.evaluate(async () => {
    const padding = " ".repeat(150_000);
    const imageItems = Array.from({ length: 40 }, (_, index) => ({
      id: `tooltip-image-${index}`,
      timestamp: Date.now() - index,
      type: "image",
      content: `data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><text>ORIGINAL_SECRET-${index}</text>${padding}</svg>`,
      isPinned: false,
      source: "extension",
      searchableText: "image",
    }));
    const textItems = Array.from({ length: 200 }, (_, index) => ({
      id: `tooltip-text-${index}`,
      timestamp: Date.now() - 100 - index,
      type: "text",
      content:
        index === 137
          ? `${"prefix ".repeat(100)}final-result-needle accepted result`
          : `background query fixture ${index}`,
      isPinned: false,
      source: "extension",
    }));
    await chrome.runtime.sendMessage({
      type: "clipboard:replace-history",
      data: { items: [...imageItems, ...textItems] },
    });
    const { settings = {} } = await chrome.storage.sync.get("settings");
    await chrome.storage.sync.set({
      settings: {
        ...settings,
        tooltipShowIcon: true,
        tooltipOpenOnFocus: false,
      },
    });
  });
  await admin.close();

  const page = await ctx.context.newPage();
  await page.addInitScript(() => {
    const testWindow = window as unknown as TooltipTestWindow;
    testWindow.__tooltipLongTasks = [];
    const observer = new PerformanceObserver((list) => {
      testWindow.__tooltipLongTasks.push(
        ...list.getEntries().map((entry) => entry.duration),
      );
    });
    try {
      observer.observe({ entryTypes: ["longtask"] });
    } catch {
      // Unsupported browsers are covered by the direct input timing below.
    }
    testWindow.__tooltipLongTaskObserver = observer;
  });
  await page.goto(
    `file://${path.resolve(__dirname, "fixtures/test-page.html")}`,
  );
  await page.waitForTimeout(1200);

  const openedAt = Date.now();
  await page.locator("#text-input").click();
  await page.locator(".cb-input-icon").click();
  const search = page.getByLabel("Cerca nella cronologia degli appunti");
  await expect(search).toBeVisible({ timeout: 5000 });
  const openDuration = Date.now() - openedAt;

  const dispatchDuration = await search.evaluate((input) => {
    const started = performance.now();
    (input as HTMLInputElement).value = "final-result-needle";
    input.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        composed: true,
        data: "final-result-needle",
        inputType: "insertText",
      }),
    );
    return performance.now() - started;
  });
  const committedAt = Date.now();
  await expect(
    page.getByTestId("tooltip-item-viewport").getByText("final-result-needle", { exact: false }),
  ).toBeVisible({ timeout: 5_000 });
  const commitDuration = Date.now() - committedAt;

  const metrics = await page.evaluate(() => {
    const testWindow = window as unknown as TooltipTestWindow;
    return {
      longTasks: testWindow.__tooltipLongTasks,
      renderedCards:
        document
          .getElementById("clipboard-manager-tooltip-host")
          ?.shadowRoot?.querySelectorAll("[data-item-id]").length || 0,
    };
  });

  expect(openDuration).toBeLessThan(500);
  expect(dispatchDuration).toBeLessThan(50);
  expect(commitDuration).toBeLessThan(500);
  expect(metrics.longTasks.filter((duration) => duration > 100)).toHaveLength(
    0,
  );
  expect(metrics.renderedCards).toBeLessThanOrEqual(20);

  const leakedOriginal = await page.evaluate(() => {
    const shadow = document.getElementById(
      "clipboard-manager-tooltip-host",
    )?.shadowRoot;
    return shadow?.innerHTML.includes("ORIGINAL_SECRET") || false;
  });
  expect(leakedOriginal).toBe(false);

  await page.close();
});
