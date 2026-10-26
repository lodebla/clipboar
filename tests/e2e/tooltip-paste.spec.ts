import { test, expect, type Page } from "@playwright/test";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";
import path from "path";

let ctx: ExtensionFixture;
const TEST_PAGE = path.resolve(__dirname, "fixtures/test-page.html");

test.beforeAll(async () => {
  ctx = await setupExtensionContext();

  const settingsPage = await ctx.context.newPage();
  await settingsPage.goto(
    `chrome-extension://${ctx.extensionId}/www/index.html`,
  );
  await settingsPage.evaluate(() =>
    chrome.storage.sync.set({
      settings: {
        tooltipShowIcon: true,
        tooltipOpenOnFocus: true,
        tooltipPosition: "below-input",
        themeName: "midnight",
      },
    }),
  );
  await settingsPage.close();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

async function copySampleTextAndOpenTooltip(page: Page) {
  await page.goto(`file://${TEST_PAGE}`);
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

  await page.click("#text-input");
  await page.waitForTimeout(1000);
}

async function sendMessageToFixture(
  extensionPage: Page,
  fixtureUrl: string,
  message: Record<string, unknown>,
) {
  return extensionPage.evaluate(
    async ({ targetUrl, message }) => {
      const [targetTab] = await chrome.tabs.query({ url: targetUrl });
      if (!targetTab?.id)
        throw new Error("Tooltip target fixture tab was not found");
      return chrome.tabs.sendMessage(targetTab.id, message);
    },
    { targetUrl: fixtureUrl, message },
  );
}

test.describe("Tooltip paste", () => {
  test("ArrowDown then Enter pastes the selected item and closes the tooltip", async () => {
    const page = await ctx.context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await copySampleTextAndOpenTooltip(page);

    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(300);

    const selectedCount = await page.evaluate(() => {
      const shadow = document.getElementById(
        "clipboard-manager-tooltip-host",
      )?.shadowRoot;
      return (
        shadow?.querySelectorAll(".clipboard-item.keyboard-selected").length ??
        0
      );
    });
    expect(selectedCount).toBe(1);

    await page.keyboard.press("Enter");
    await page.waitForTimeout(800);

    const inputValue = await page.inputValue("#text-input");
    expect(inputValue).toBe("This is sample text to copy for testing purposes.");

    const tooltipClosed = await page.evaluate(() => {
      const el = document
        .getElementById("clipboard-manager-tooltip-host")
        ?.shadowRoot?.getElementById("clipboard-manager-tooltip");
      if (!el) return true;
      return getComputedStyle(el).display === "none";
    });
    expect(tooltipClosed).toBe(true);
    await expect(page.locator("#text-input")).toBeFocused();
    expect(pageErrors).toEqual([]);

    await page.close();
  });

  test("pasting before a pending focus auto-open cannot reopen the tooltip", async () => {
    const extensionPage = await ctx.context.newPage();
    const page = await ctx.context.newPage();
    try {
      await extensionPage.goto(
        `chrome-extension://${ctx.extensionId}/www/index.html`,
      );
      await page.goto(`file://${TEST_PAGE}?tooltip-pending-auto-open=1`);
      await page.waitForTimeout(1500);

      const startedAt = Date.now();
      const iconOpened = await page.evaluate(() => {
        const input = document.querySelector<HTMLInputElement>("#text-input");
        if (!input) return false;
        input.focus();
        const icon = document.querySelector<HTMLElement>(".cb-input-icon");
        if (!icon) return false;
        icon.click();
        return true;
      });
      expect(iconOpened).toBe(true);

      const response = await sendMessageToFixture(extensionPage, page.url(), {
        type: "paste-to-active",
        data: { content: "pending-auto-open paste" },
      });
      expect(response).toMatchObject({ success: true });
      expect(Date.now() - startedAt).toBeLessThan(300);

      await expect(page.locator("#text-input")).toHaveValue(
        "pending-auto-open paste",
      );
      await page.waitForTimeout(400);

      const tooltipVisible = await page.evaluate(() => {
        const tooltip = document
          .getElementById("clipboard-manager-tooltip-host")
          ?.shadowRoot?.getElementById("clipboard-manager-tooltip");
        return Boolean(tooltip && getComputedStyle(tooltip).display !== "none");
      });
      expect(tooltipVisible).toBe(false);
    } finally {
      await page.close();
      await extensionPage.close();
    }
  });

  test("popup paste targets the Tooltip field or the last focused field, and reports real failures", async () => {
    const extensionPage = await ctx.context.newPage();
    const page = await ctx.context.newPage();
    try {
      await extensionPage.goto(
        `chrome-extension://${ctx.extensionId}/www/index.html`,
      );
      await page.goto(`file://${TEST_PAGE}`);
      await page.waitForTimeout(1500);
      const pasteThroughBackground = async (content: string) => {
        await page.bringToFront();
        return extensionPage.evaluate(
          (content) =>
            chrome.runtime.sendMessage({ type: "paste-to-active", data: { content } }),
          content,
        );
      };
      const tooltipVisible = () =>
        page.evaluate(() => {
          const tooltip = document
            .getElementById("clipboard-manager-tooltip-host")
            ?.shadowRoot?.getElementById("clipboard-manager-tooltip");
          return Boolean(tooltip && getComputedStyle(tooltip).display !== "none");
        });

      // 1. Tooltip open on the field.
      await page.click("#text-input");
      await page.waitForTimeout(1000);
      expect(await tooltipVisible()).toBe(true);
      const pasted = await pasteThroughBackground("popup paste ok");
      expect(pasted, JSON.stringify(pasted)).toMatchObject({ success: true });
      await expect(page.locator("#text-input")).toHaveValue("popup paste ok");

      // 2. Tooltip closed, field still the last one focused.
      await page.locator("#text-input").fill("");
      await page.waitForTimeout(500);
      await page.keyboard.press("Escape");
      expect(await tooltipVisible()).toBe(false);
      const closed = await pasteThroughBackground("closed tooltip paste");
      expect(closed, JSON.stringify(closed)).toMatchObject({ success: true });
      await expect(page.locator("#text-input")).toHaveValue("closed tooltip paste");

      // 3. The user clicked away from every field: no destination, no false success.
      await page.locator("#outside-button").click();
      expect(await pasteThroughBackground("popup paste lost")).toMatchObject({ success: false });
      await expect(page.locator("#text-input")).toHaveValue("closed tooltip paste");
      await expect(page.locator("body")).not.toContainText("popup paste lost");
    } finally {
      await page.close();
      await extensionPage.close();
    }
  });

  test("typing searches immediately, then ArrowDown and Enter paste the result", async () => {
    const page = await ctx.context.newPage();
    await copySampleTextAndOpenTooltip(page);

    await page.keyboard.type("sample text to copy");
    await page.waitForTimeout(400);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(800);

    const inputValue = await page.inputValue("#text-input");
    expect(inputValue).toBe("sample text to copyThis is sample text to copy for testing purposes.");

    const tooltipClosed = await page.evaluate(() => {
      const el = document
        .getElementById("clipboard-manager-tooltip-host")
        ?.shadowRoot?.getElementById("clipboard-manager-tooltip");
      if (!el) return true;
      return getComputedStyle(el).display === "none";
    });
    expect(tooltipClosed).toBe(true);

    await page.close();
  });

  test("Escape closes the tooltip without pasting", async () => {
    const page = await ctx.context.newPage();
    await copySampleTextAndOpenTooltip(page);

    const beforeValue = await page.inputValue("#text-input");
    expect(beforeValue).toBe("");

    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);

    const tooltipClosed = await page.evaluate(() => {
      const el = document
        .getElementById("clipboard-manager-tooltip-host")
        ?.shadowRoot?.getElementById("clipboard-manager-tooltip");
      if (!el) return true;
      return getComputedStyle(el).display === "none";
    });
    expect(tooltipClosed).toBe(true);

    const afterValue = await page.inputValue("#text-input");
    expect(afterValue).toBe("");
    await expect(page.locator("#text-input")).toBeFocused();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe(
      "text-input",
    );

    await page.close();
  });
});
