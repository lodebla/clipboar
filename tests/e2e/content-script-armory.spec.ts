import { test, expect } from "@playwright/test";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";
import path from "path";

let ctx: ExtensionFixture;

test.beforeAll(async () => {
  ctx = await setupExtensionContext();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

test("Quick Armory mounts in its own shadow host and hides an open tooltip", async () => {
  const seedPage = await ctx.context.newPage();
  await seedPage.goto(`chrome-extension://${ctx.extensionId}/www/index.html`);
  await seedPage.evaluate(async () => {
    const { settings = {} } = await chrome.storage.sync.get("settings");
    await chrome.storage.sync.set({
      settings: {
        ...settings,
        tooltipShowIcon: true,
        tooltipOpenOnFocus: false,
        armoryMode: "chronological",
        armoryHistoryLimit: 3,
      },
    });
    await chrome.runtime.sendMessage({
      type: "clipboard:replace-history",
      data: {
        items: [
          {
            id: "quick-armory-e2e-latest",
            timestamp: Date.now(),
            type: "text",
            content: "latest armory clip",
            isPinned: false,
            source: "extension",
          },
          {
            id: "quick-armory-e2e-middle",
            timestamp: Date.now() - 1_000,
            type: "text",
            content: "middle armory clip",
            isPinned: false,
            source: "extension",
          },
          {
            id: "quick-armory-e2e-oldest",
            timestamp: Date.now() - 2_000,
            type: "text",
            content: "oldest armory clip",
            isPinned: false,
            source: "extension",
          },
        ],
      },
    });
  });
  await seedPage.close();

  const page = await ctx.context.newPage();
  const testPagePath = path.resolve(__dirname, "fixtures/test-page.html");
  await page.goto(`file://${testPagePath}?quick-armory-shadow-host=1`);
  await page.waitForTimeout(1_000);
  await page.click("#text-input");
  await page.locator(".cb-input-icon").click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const tooltip = document
          .getElementById("clipboard-manager-tooltip-host")
          ?.shadowRoot?.getElementById("clipboard-manager-tooltip");
        return tooltip ? getComputedStyle(tooltip).display : "missing";
      }),
    )
    .toBe("flex");

  const worker = ctx.context.serviceWorkers()[0];
  if (!worker) throw new Error("Extension service worker was not available");
  const toggleResponse = await worker.evaluate(async (targetUrl) => {
    if (!chrome.tabs) throw new Error("Chrome tabs API was not available");
    const targetTabs = await chrome.tabs.query({ url: targetUrl });
    const [targetTab] = targetTabs;
    if (!targetTab?.id)
      throw new Error("Quick Armory target tab was not found");
    return chrome.tabs.sendMessage(targetTab.id, {
      type: "quick-armory:toggle",
    });
  }, page.url());
  expect(toggleResponse).toEqual({ success: true });

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.querySelectorAll("#clipboard-manager-quick-armory-host")
            .length,
      ),
    )
    .toBe(1);

  const mountedState = await page.evaluate(() => {
    const armoryHost = document.getElementById(
      "clipboard-manager-quick-armory-host",
    );
    const tooltip = document
      .getElementById("clipboard-manager-tooltip-host")
      ?.shadowRoot?.getElementById("clipboard-manager-tooltip");
    return {
      armoryCards:
        armoryHost?.shadowRoot?.querySelectorAll(
          '[data-testid="quick-armory-card"]',
        ).length ?? 0,
      tooltipDisplay: tooltip ? getComputedStyle(tooltip).display : "missing",
      appText: document.getElementById("app")?.textContent?.trim(),
    };
  });

  expect(mountedState.armoryCards).toBe(3);
  expect(mountedState.tooltipDisplay).toBe("none");
  expect(mountedState.appText).toBe("HOST APPLICATION CONTENT");
  await page.close();
});
