import { test, expect } from "@playwright/test";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";
import { getPopupUrl } from "./helpers/extension-loader";

let ctx: ExtensionFixture;

type LayoutShiftRecord = {
  value: number;
  sources: string[];
};

type LayoutShiftEntry = PerformanceEntry & {
  hadRecentInput: boolean;
  sources?: Array<{ node: Node | null }>;
  value: number;
};

type LayoutShiftTestWindow = Window & {
  __layoutShifts: LayoutShiftRecord[];
  __layoutShiftObserver?: PerformanceObserver;
  __layoutShiftUnsupported?: boolean;
};

test.beforeAll(async () => {
  ctx = await setupExtensionContext();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

test("popup loading stays within the layout-shift budget", async () => {
  const admin = await ctx.context.newPage();
  await admin.goto(getPopupUrl(ctx.extensionId));
  const backup = await admin.evaluate(() => chrome.storage.local.get("items"));
  const page = await ctx.context.newPage();

  try {
    await admin.evaluate(() =>
      chrome.runtime.sendMessage({
        type: "clipboard:replace-history",
        data: {
          items: Array.from({ length: 80 }, (_, index) => ({
            id: `cls-${index}`,
            timestamp: Date.now() - index,
            type: "text",
            content: `CLS history item ${index}`,
            isPinned: false,
            source: "extension",
          })),
        },
      }),
    );
    await page.addInitScript(() => {
      const testWindow = window as unknown as LayoutShiftTestWindow;
      testWindow.__layoutShifts = [];
      try {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as LayoutShiftEntry[]) {
            if (!entry.hadRecentInput) {
              testWindow.__layoutShifts.push({
                value: entry.value,
                sources: (entry.sources || []).map((source) => {
                  const node = source.node;
                  if (!(node instanceof Element)) return "unknown";
                  return node.getAttribute("class") || node.tagName;
                }),
              });
            }
          }
        });
        observer.observe({
          type: "layout-shift",
          buffered: true,
        } as PerformanceObserverInit);
        testWindow.__layoutShiftObserver = observer;
      } catch {
        testWindow.__layoutShiftUnsupported = true;
      }
    });

    await page.goto(getPopupUrl(ctx.extensionId));
    await expect(page.locator("[data-item-id]").first()).toBeVisible({
      timeout: 5000,
    });
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(500);

    const cls = await page.evaluate(() => {
      const testWindow = window as unknown as LayoutShiftTestWindow;
      return {
        unsupported: Boolean(testWindow.__layoutShiftUnsupported),
        shifts: testWindow.__layoutShifts,
      };
    });

    test.skip(
      cls.unsupported,
      "LayoutShift is unavailable in this Chromium build",
    );
    const total = cls.shifts.reduce((sum, shift) => sum + shift.value, 0);
    test.info().annotations.push({ type: "performance", description: JSON.stringify({ cls: total }) });
    expect(total).toBeLessThan(0.1);
  } finally {
    await admin.evaluate(
      (saved) =>
        chrome.runtime.sendMessage({
          type: "clipboard:replace-history",
          data: { items: saved.items || [] },
        }),
      backup,
    );
    await page.close();
    await admin.close();
  }
});
