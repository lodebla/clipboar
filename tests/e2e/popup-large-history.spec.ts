import { test, expect } from "@playwright/test";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";
import { getPopupUrl } from "./helpers/extension-loader";

let ctx: ExtensionFixture;

type LongTaskTestWindow = Window & {
  __longTasks: number[];
  __longTaskObserver?: PerformanceObserver;
};

type PromiseResolvers<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

declare global {
  interface PromiseConstructor {
    withResolvers<T>(): PromiseResolvers<T>;
  }
}

test.beforeAll(async () => {
  ctx = await setupExtensionContext();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

test("large history keeps tab changes and scrolling responsive", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));

  await page.evaluate(async () => {
    const image = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="blue"/></svg>')}`;
    const types = ["text", "link", "code", "image"] as const;
    const items = Array.from({ length: 500 }, (_, index) => {
      const type = types[index % types.length];
      const content =
        type === "image"
          ? image
          : type === "link"
            ? `https://example.com/item-${index}`
            : type === "code"
              ? `const item${index} = ${index};`
              : `Synthetic clipboard item ${index}`;
      return {
        id: `perf-${index}`,
        timestamp: Date.now() - index,
        type,
        content,
        language: type === "code" ? "javascript" : undefined,
        isPinned: index < 3,
        source: "extension",
        searchableText: content.toLowerCase(),
      };
    });
    await chrome.runtime.sendMessage({
      type: "clipboard:replace-history",
      data: { items },
    });
  });
  await page.reload();
  await expect(page.locator("[data-item-id]").first()).toBeVisible({
    timeout: 5000,
  });

  await page.evaluate(() => {
    const testWindow = window as unknown as LongTaskTestWindow;
    testWindow.__longTasks = [];
    if ("PerformanceObserver" in window) {
      const observer = new PerformanceObserver((list) => {
        testWindow.__longTasks.push(
          ...list.getEntries().map((entry) => entry.duration),
        );
      });
      try {
        observer.observe({ entryTypes: ["longtask"] });
      } catch {
        /* unsupported */
      }
      testWindow.__longTaskObserver = observer;
    }
  });

  const tabStart = Date.now();
  await page.getByRole("tab", { name: "Link" }).click();
  await expect(page.locator("[data-item-id]").first()).toBeVisible();
  const tabDuration = Date.now() - tabStart;

  const virtualScroll = page.getByTestId("tooltip-item-viewport");
  const scrollStart = Date.now();
  await virtualScroll.evaluate(async (element) => {
    for (const ratio of [0.25, 0.5, 0.75, 1]) {
      element.scrollTop = element.scrollHeight * ratio;
      element.dispatchEvent(new Event("scroll"));
      const { promise, resolve } = Promise.withResolvers<void>();
      requestAnimationFrame(() => resolve());
      await promise;
    }
  });
  await page.locator("[data-item-id]").last().hover();
  const scrollDuration = Date.now() - scrollStart;

  const metrics = await page.evaluate(() => {
    const testWindow = window as unknown as LongTaskTestWindow;
    return {
      longTasks: testWindow.__longTasks,
      renderedCards: document.querySelectorAll("[data-item-id]").length,
    };
  });

  test.info().annotations.push({
    type: "performance",
    description: JSON.stringify({ tabDuration, scrollDuration, ...metrics }),
  });

  expect(tabDuration).toBeLessThan(1500);
  expect(scrollDuration).toBeLessThan(1500);
  expect(metrics.longTasks.filter((duration) => duration > 200)).toHaveLength(
    0,
  );
  expect(metrics.renderedCards).toBeLessThan(40);
});
