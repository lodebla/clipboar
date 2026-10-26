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

test("attached tooltip preserves target focus and mirrors its complete query", async () => {
  const settingsPage = await ctx.context.newPage();
  await settingsPage.goto(
    `chrome-extension://${ctx.extensionId}/www/index.html`,
  );
  await settingsPage.evaluate(async () => {
    await chrome.storage.sync.set({
      settings: {
        tooltipShowIcon: true,
        tooltipOpenOnFocus: true,
        tooltipPosition: "below-input",
        themeName: "midnight",
      },
    });
    await chrome.runtime.sendMessage({
      type: "clipboard:replace-history",
      data: {
        items: [
          {
            id: "matching-query",
            timestamp: Date.now(),
            type: "text",
            content: "needle matching clipboard item",
            isPinned: false,
            source: "extension",
          },
          {
            id: "other-query",
            timestamp: Date.now() - 1_000,
            type: "text",
            content: "unrelated clipboard item",
            isPinned: false,
            source: "extension",
          },
        ],
      },
    });
  });
  await settingsPage.close();

  const page = await ctx.context.newPage();
  const testPagePath = path.resolve(__dirname, "fixtures/test-page.html");
  await page.goto(`file://${testPagePath}`);
  await page.waitForTimeout(1500);

  const target = page.locator("#text-input");
  await target.fill("needle");
  const search = page.locator(
    'input[aria-label="Cerca nella cronologia degli appunti"]',
  );
  await expect(search).toBeVisible();
  await expect(search).toHaveValue("needle");
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.id))
    .toBe("text-input");
  await expect(page.locator(".clipboard-item")).toHaveCount(1);
  await expect(page.locator(".clipboard-item")).toContainText(
    "needle matching clipboard item",
  );

  await target.press("Escape");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document
            .getElementById("clipboard-manager-tooltip-host")
            ?.shadowRoot?.getElementById("preact-tooltip-root")
            ?.childElementCount ?? 0,
      ),
    )
    .toBe(0);
  await target.fill("needle after close");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document
            .getElementById("clipboard-manager-tooltip-host")
            ?.shadowRoot?.getElementById("preact-tooltip-root")
            ?.childElementCount ?? 0,
      ),
    )
    .toBe(0);
  await page.close();
});

test("tooltip icon appears on text inputs when setting is ON", async () => {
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
  await page.waitForTimeout(1500);

  await page.click("#text-input");
  await page.waitForTimeout(500);

  const iconPlacement = await page.evaluate(() => {
    const input = document.querySelector("#text-input");
    const wrapper = document.querySelector(".cb-input-icon-wrapper");
    if (!(input instanceof HTMLElement) || !(wrapper instanceof HTMLElement)) {
      return { exists: false };
    }

    const inputRect = input.getBoundingClientRect();
    const iconRect = wrapper.getBoundingClientRect();

    return {
      exists: true,
      isInsideRightEdge:
        iconRect.left >= inputRect.left && iconRect.right <= inputRect.right,
      isVerticallyAligned:
        iconRect.top + iconRect.height / 2 >= inputRect.top &&
        iconRect.top + iconRect.height / 2 <= inputRect.bottom,
    };
  });
  expect(iconPlacement).toEqual({
    exists: true,
    isInsideRightEdge: true,
    isVerticallyAligned: true,
  });
});

test("tooltip open and close cycles do not accumulate document listeners", async () => {
  const page = await ctx.context.newPage();
  const testPagePath = path.resolve(__dirname, "fixtures/test-page.html");
  await page.goto(`file://${testPagePath}`);
  await page.waitForTimeout(1200);

  const client = await ctx.context.newCDPSession(page);
  const countListeners = async () => {
    const evaluated = await client.send("Runtime.evaluate", {
      expression: "document",
    });
    const listeners = await client.send("DOMDebugger.getEventListeners", {
      objectId: evaluated.result.objectId!,
      depth: -1,
      pierce: true,
    });
    return Object.fromEntries(
      ["keydown", "mousemove", "mouseup"].map((type) => [
        type,
        listeners.listeners.filter((listener) => listener.type === type).length,
      ]),
    );
  };

  const cycle = async () => {
    await page.locator("#text-input").click();
    await page.locator(".cb-input-icon").click();
    await expect(page.locator(".tooltip-container")).toBeVisible();
    await page.locator(".close-btn").click();
  };

  await cycle();
  const afterFirst = await countListeners();
  for (let index = 0; index < 9; index++) await cycle();
  const afterTen = await countListeners();

  expect(afterTen).toEqual(afterFirst);
  await page.close();
});
