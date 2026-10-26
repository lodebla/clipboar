import { test, expect } from "@playwright/test";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";
import {
  CUSTOM_TAB_CONTENT,
  LAST_CUSTOM_CATEGORY,
  LAST_CUSTOM_ITEM,
  MANY_CUSTOM_RULES,
} from "./helpers/custom-tabs";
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
        categoryRules: [],
      },
    }),
  );
  await settingsPage.close();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

test.describe("Tooltip custom tabs", () => {
  test("tooltip exposes and navigates many custom tabs", async () => {
    const seedPage = await ctx.context.newPage();
    await seedPage.goto(`chrome-extension://${ctx.extensionId}/www/index.html`);
    const backup = await seedPage.evaluate(async () => ({
      local: await chrome.storage.local.get("items"),
      sync: await chrome.storage.sync.get("settings"),
    }));
    await seedPage.evaluate(
      async ({ rules, item }) => {
        const current = await chrome.storage.sync.get("settings");
        await chrome.storage.sync.set({
          settings: {
            ...(current.settings || {}),
            tooltipShowIcon: true,
            tooltipOpenOnFocus: true,
            categoryRules: rules,
          },
        });
        await chrome.runtime.sendMessage({
          type: "clipboard:replace-history",
          data: { items: [item] },
        });
      },
      { rules: MANY_CUSTOM_RULES, item: LAST_CUSTOM_ITEM },
    );
    await seedPage.close();

    const page = await ctx.context.newPage();
    try {
      await page.goto(`file://${TEST_PAGE}`);
      await page.waitForTimeout(1500);
      await page.click("#text-input");
      await page.waitForTimeout(1000);
      const forward = page.getByRole("button", { name: "Scorri schede avanti" });
      await expect(forward).toBeEnabled();

      const lastTab = page.getByRole("tab", {
        name: new RegExp(LAST_CUSTOM_CATEGORY),
      });
      await lastTab.click();
      await expect(lastTab).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("tooltip-item-viewport").getByText(CUSTOM_TAB_CONTENT)).toBeVisible();
    } finally {
      const restorePage = await ctx.context.newPage();
      await restorePage.goto(
        `chrome-extension://${ctx.extensionId}/www/index.html`,
      );
      await restorePage.evaluate(async (saved) => {
        await chrome.storage.sync.set(saved.sync);
        await chrome.runtime.sendMessage({
          type: "clipboard:replace-history",
          data: { items: saved.local.items || [] },
        });
      }, backup);
      await restorePage.close();
      await page.close();
    }
  });

  test("removes a custom tab when category rules change while tooltip is open", async () => {
    const seedPage = await ctx.context.newPage();
    await seedPage.goto(`chrome-extension://${ctx.extensionId}/www/index.html`);
    const backup = await seedPage.evaluate(async () => ({
      local: await chrome.storage.local.get("items"),
      sync: await chrome.storage.sync.get("settings"),
    }));
    await seedPage.evaluate(
      async ({ rules, item }) => {
        const current = await chrome.storage.sync.get("settings");
        await chrome.storage.sync.set({
          settings: {
            ...(current.settings || {}),
            tooltipShowIcon: true,
            tooltipOpenOnFocus: true,
            categoryRules: rules,
          },
        });
        await chrome.runtime.sendMessage({
          type: "clipboard:replace-history",
          data: { items: [item] },
        });
      },
      {
        rules: [MANY_CUSTOM_RULES[MANY_CUSTOM_RULES.length - 1]],
        item: LAST_CUSTOM_ITEM,
      },
    );
    await seedPage.close();

    const page = await ctx.context.newPage();
    try {
      await page.goto(`file://${TEST_PAGE}`);
      await page.waitForTimeout(1500);
      await page.click("#text-input");
      await page.waitForTimeout(1000);
      const customTab = page.getByRole("tab", {
        name: new RegExp(LAST_CUSTOM_CATEGORY),
      });
      await expect(customTab).toBeVisible();
      await customTab.click();
      await expect(customTab).toHaveAttribute("aria-selected", "true");

      const settingsPage = await ctx.context.newPage();
      await settingsPage.goto(
        `chrome-extension://${ctx.extensionId}/www/index.html`,
      );
      await settingsPage.evaluate(async () => {
        const current = await chrome.storage.sync.get("settings");
        await chrome.storage.sync.set({
          settings: { ...(current.settings || {}), categoryRules: [] },
        });
      });
      await settingsPage.close();

      await expect(customTab).toHaveCount(0);
      await expect(page.getByRole("tab", { name: "Tutti" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    } finally {
      const restorePage = await ctx.context.newPage();
      await restorePage.goto(
        `chrome-extension://${ctx.extensionId}/www/index.html`,
      );
      await restorePage.evaluate(async (saved) => {
        await chrome.storage.sync.set(saved.sync);
        await chrome.runtime.sendMessage({
          type: "clipboard:replace-history",
          data: { items: saved.local.items || [] },
        });
      }, backup);
      await restorePage.close();
      await page.close();
    }
  });
});
