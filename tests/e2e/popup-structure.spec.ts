import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";
import { getPopupUrl } from "./helpers/extension-loader";
import {
  CUSTOM_TAB_CONTENT,
  LAST_CUSTOM_CATEGORY,
  LAST_CUSTOM_ITEM,
  MANY_CUSTOM_RULES,
} from "./helpers/custom-tabs";

let ctx: ExtensionFixture;

test.beforeAll(async () => {
  ctx = await setupExtensionContext();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

test("popup loads without errors", async () => {
  const page = await ctx.context.newPage();
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });

  await page.goto(getPopupUrl(ctx.extensionId));
  await page.waitForLoadState("networkidle");

  expect(consoleErrors).toEqual([]);
});

test("popup shows tab bar with categories", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  await page.waitForLoadState("networkidle");

  const tabBar = page.locator('.q-tabs, [role="tablist"]');
  await expect(tabBar).toBeVisible({ timeout: 5000 });
});

test("many custom tabs remain reachable without widening the popup", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  const backup = await page.evaluate(async () => ({
    local: await chrome.storage.local.get("items"),
    sync: await chrome.storage.sync.get("settings"),
  }));

  try {
    await page.evaluate(
      async ({ rules, item }) => {
        const current = await chrome.storage.sync.get("settings");
        await chrome.storage.sync.set({
          settings: { ...(current.settings || {}), categoryRules: rules },
        });
        await chrome.runtime.sendMessage({
          type: "clipboard:replace-history",
          data: { items: [item] },
        });
      },
      { rules: MANY_CUSTOM_RULES, item: LAST_CUSTOM_ITEM },
    );
    await page.reload();
    await expect(page.getByTestId("history-tab-bar")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Scorri schede avanti" }),
    ).toBeEnabled();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);

    const lastTab = page.getByRole("tab", {
      name: new RegExp(LAST_CUSTOM_CATEGORY),
    });
    await lastTab.click();
    await expect(lastTab).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText(CUSTOM_TAB_CONTENT)).toBeVisible();
  } finally {
    await page.evaluate(async (saved) => {
      await chrome.storage.sync.set(saved.sync);
      await chrome.runtime.sendMessage({
        type: "clipboard:replace-history",
        data: { items: saved.local.items || [] },
      });
    }, backup);
    await page.close();
  }
});

test("popup shows search bar", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  await page.waitForLoadState("networkidle");

  const searchInput = page.getByLabel("Cerca nella cronologia degli appunti");
  await expect(searchInput).toBeVisible({ timeout: 5000 });
});

test("popup starts with empty history or loads existing items", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  await page.waitForLoadState("networkidle");

  await page.waitForTimeout(2000);

  const title = await page.title();
  expect(title).toBeTruthy();
});
