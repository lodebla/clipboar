import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";
import { getPopupUrl } from "./helpers/extension-loader";

let ctx: ExtensionFixture;

test.beforeAll(async () => {
  ctx = await setupExtensionContext();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

test("delete shows undo snackbar and restores the item", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  await page.evaluate(async () => {
    await chrome.runtime.sendMessage({
      type: "clipboard:replace-history",
      data: {
        items: [
          {
            id: "undo-e2e-item",
            timestamp: Date.now(),
            type: "text",
            content: "Undo snackbar test item",
            isPinned: false,
            source: "extension",
            searchableText: "undo snackbar test item",
          },
        ],
      },
    });
  });
  await page.reload();
  await page.waitForLoadState("networkidle");

  await expect(page.getByText("Undo snackbar test item")).toBeVisible({
    timeout: 5000,
  });
  await page.getByLabel("Elimina").first().click();

  await expect(page.getByText("Elemento eliminato")).toBeVisible({
    timeout: 5000,
  });
  await expect(page.getByText("Annulla")).toBeVisible();

  await page.getByText("Annulla").click();
  await expect(page.getByText("Undo snackbar test item")).toBeVisible({
    timeout: 5000,
  });
});

test("open popup follows background history mutations without reloading", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  await expect(page.getByRole("tablist")).toBeVisible();
  const admin = await ctx.context.newPage();
  await admin.goto(getPopupUrl(ctx.extensionId));
  const backup = await admin.evaluate(() => chrome.storage.local.get("items"));
  try {
    await admin.evaluate(() => chrome.runtime.sendMessage({
      type: "clipboard:replace-history",
      data: { items: [{
        id: "popup-live-item", timestamp: Date.now(), type: "text",
        content: "Live popup invalidation", isPinned: false, source: "extension",
      }] },
    }));
    await expect(page.getByText("Live popup invalidation", { exact: true })).toBeVisible();
    await admin.evaluate(() => chrome.runtime.sendMessage({
      type: "clipboard:replace-history", data: { items: [] },
    }));
    await expect(page.getByText("Live popup invalidation", { exact: true })).toHaveCount(0);
  } finally {
    await admin.evaluate((saved) => chrome.runtime.sendMessage({
      type: "clipboard:replace-history", data: { items: saved.items || [] },
    }), backup);
    await page.close();
    await admin.close();
  }
});

test("compact popup filters and overflow actions stay keyboard and pointer reachable", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  const backup = await page.evaluate(async () => ({
    local: await chrome.storage.local.get("items"),
    sync: await chrome.storage.sync.get("settings"),
  }));
  try {
    await page.evaluate(async () => {
      const { settings } = await chrome.storage.sync.get("settings");
      await chrome.storage.sync.set({ settings: { ...settings, popupDensity: "compact" } });
      await chrome.runtime.sendMessage({
        type: "clipboard:replace-history",
        data: { items: [{
          id: "compact-popup-item", timestamp: Date.now(), type: "text",
          content: "Compact pointer preview and actions", isPinned: false, source: "extension",
        }] },
      });
    });
    const filters = page.getByRole("button", { name: "Filtri", exact: true });
    await filters.focus();
    await filters.press("Enter");
    await expect(page.getByRole("dialog", { name: "Filtri" })).toBeVisible();
    await page.getByLabel("Filtro fissaggio").click();
    await page.getByRole("option", { name: "Non fissati" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Filtri" })).toHaveCount(0);
    await expect(filters).toBeFocused();
    const row = page.locator(".clipboard-item").first();
    await row.hover();
    await expect(page.locator(".history-preview-strip")).toContainText("Compact pointer preview and actions");
    await row.getByLabel("Altre azioni").click();
    await row.getByRole("button", { name: "Elimina", exact: true }).click();
    await expect(page.getByText("Elemento eliminato", { exact: true })).toBeVisible();
    await page.getByText("Annulla", { exact: true }).click();
    await expect(row).toContainText("Compact pointer preview and actions");
  } finally {
    await page.evaluate(async (saved) => {
      await chrome.storage.sync.set(saved.sync);
      await chrome.runtime.sendMessage({
        type: "clipboard:replace-history", data: { items: saved.local.items || [] },
      });
    }, backup);
    await page.close();
  }
});
