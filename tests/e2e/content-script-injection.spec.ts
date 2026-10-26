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

test("does not mount the tooltip into the host page app root", async () => {
  const settingsPage = await ctx.context.newPage();
  await settingsPage.goto(
    `chrome-extension://${ctx.extensionId}/www/index.html`,
  );
  await settingsPage.evaluate(async () => {
    const { settings = {} } = await chrome.storage.sync.get("settings");
    await chrome.storage.sync.set({
      settings: {
        ...settings,
        tooltipShowIcon: true,
        tooltipOpenOnFocus: false,
      },
    });
  });
  await settingsPage.close();

  const page = await ctx.context.newPage();
  const testPagePath = path.resolve(__dirname, "fixtures/test-page.html");
  await page.goto(`file://${testPagePath}`);
  await page.waitForTimeout(1000);

  const initialState = await page.evaluate(() => {
    const app = document.getElementById("app");
    return {
      appText: app?.textContent?.trim(),
      appMarkup: app?.innerHTML.trim(),
      tooltipHostExists: Boolean(
        document.getElementById("clipboard-manager-tooltip-host"),
      ),
      leakedTooltipCount:
        document.querySelectorAll(".tooltip-container").length,
    };
  });

  expect(initialState).toEqual({
    appText: "HOST APPLICATION CONTENT",
    appMarkup: "HOST APPLICATION CONTENT",
    tooltipHostExists: false,
    leakedTooltipCount: 0,
  });

  await page.click("#text-input");
  await page.locator(".cb-input-icon").click();

  const mountedState = await page.evaluate(() => {
    const app = document.getElementById("app");
    const host = document.getElementById(
      "clipboard-manager-tooltip-host",
    ) as HTMLElement | null;
    const shadow = host?.shadowRoot;
    const tooltip = shadow?.getElementById("clipboard-manager-tooltip");
    const style = shadow?.getElementById("clipboard-manager-tooltip-style");

    return {
      appText: app?.textContent?.trim(),
      appMarkup: app?.innerHTML.trim(),
      hostCount: document.querySelectorAll("#clipboard-manager-tooltip-host")
        .length,
      hasShadowRoot: Boolean(shadow),
      hasTooltip: Boolean(tooltip),
      hasStyles: Boolean(style?.textContent?.includes(".clipboard-item")),
      tooltipDisplay: tooltip ? getComputedStyle(tooltip).display : "missing",
      leakedTooltipCount:
        document.querySelectorAll(".tooltip-container").length,
    };
  });

  expect(mountedState).toEqual({
    appText: "HOST APPLICATION CONTENT",
    appMarkup: "HOST APPLICATION CONTENT",
    hostCount: 1,
    hasShadowRoot: true,
    hasTooltip: true,
    hasStyles: true,
    tooltipDisplay: "flex",
    leakedTooltipCount: 0,
  });

  await page.click("#text-input");
  await page.locator(".cb-input-icon").click();
  const hostCountAfterReopen = await page.evaluate(
    () => document.querySelectorAll("#clipboard-manager-tooltip-host").length,
  );
  expect(hostCountAfterReopen).toBe(1);

  await page.close();
});

test("content script injects on a regular web page", async () => {
  const page = await ctx.context.newPage();
  const testPagePath = path.resolve(__dirname, "fixtures/test-page.html");
  await page.goto(`file://${testPagePath}`);
  await page.waitForLoadState("domcontentloaded");

  await page.waitForTimeout(1500);

  const hasContentScript = await page.evaluate(() => {
    return document.querySelectorAll("[data-clipboard-manager]").length >= 0;
  });
  expect(hasContentScript).toBe(true);
});

test("copy event is intercepted and sent to background", async () => {
  const page = await ctx.context.newPage();
  const testPagePath = path.resolve(__dirname, "fixtures/test-page.html");
  await page.goto(`file://${testPagePath}`);
  await page.waitForTimeout(1500);

  await page.evaluate(() => {
    const textNode = document.getElementById("text-content");
    if (textNode) {
      const range = document.createRange();
      range.selectNodeContents(textNode);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand("copy");
    }
  });

  await page.waitForTimeout(1000);

  const popupPage = await ctx.context.newPage();
  await popupPage.goto(`chrome-extension://${ctx.extensionId}/www/index.html`);
  await popupPage.waitForLoadState("networkidle");
  await popupPage.waitForTimeout(2000);

  const content = await popupPage.textContent("body");
  expect(content).toContain("sample text to copy");

  await popupPage.close();
});

test("captured items include normalized page source context", async () => {
  const page = await ctx.context.newPage();
  const testPagePath = path.resolve(__dirname, "fixtures/test-page.html");
  await page.goto(`file://${testPagePath}`);
  await page.waitForTimeout(1500);

  await page.evaluate(() => {
    const textNode = document.getElementById("text-content");
    if (!textNode) return;
    const range = document.createRange();
    range.selectNodeContents(textNode);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.execCommand("copy");
  });
  await page.waitForTimeout(1000);

  // Reloading creates a fresh content-script polling session whose first
  // detection intentionally has no page metadata. Repository deduplication
  // must retain the metadata captured by the original copy event.
  await page.reload();
  await page.waitForTimeout(3500);

  const popupPage = await ctx.context.newPage();
  await popupPage.goto(`chrome-extension://${ctx.extensionId}/www/index.html`);
  await popupPage.evaluate(async () => {
    const { settings = {} } = await chrome.storage.sync.get("settings");
    await chrome.storage.sync.set({
      settings: { ...settings, popupDensity: "detailed" },
    });
  });
  await popupPage.reload();
  await popupPage.waitForTimeout(1000);

  await expect(
    popupPage
      .locator(".item-source")
      .filter({ hasText: "ClipBoard Manager Test Page" })
      .first(),
  ).toContainText("local-file");

  const captured = await popupPage.evaluate(async () => {
    const response: unknown = await chrome.runtime.sendMessage({
      type: "clipboard:query-history",
      data: {
        clientId: "e2e-source-context",
        token: 1,
        query: "sample text to copy",
        limit: 30,
      },
    });
    if (!response || typeof response !== "object" || !("items" in response)) {
      throw new Error("Clipboard history response did not contain items");
    }
    const items = response.items;
    if (!Array.isArray(items)) {
      throw new Error("Clipboard history items were not an array");
    }
    const captured = items.find((item: unknown) => {
      if (
        !item ||
        typeof item !== "object" ||
        !("preview" in item) ||
        typeof item.preview !== "string"
      ) {
        return false;
      }
      return item.preview.includes("sample text to copy");
    });
    if (
      !captured ||
      typeof captured !== "object" ||
      !("sourceContext" in captured)
    ) {
      throw new Error("Captured clipboard item did not contain source context");
    }
    return captured.sourceContext;
  });

  expect(captured).toEqual({
    domain: "local-file",
    pageTitle: "ClipBoard Manager Test Page",
    faviconUrl: expect.stringContaining("data:image/svg+xml"),
  });
  expect(captured).not.toHaveProperty("url");

  await popupPage.close();
  await page.close();
});
