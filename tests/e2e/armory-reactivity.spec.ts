import { test, expect, type Page } from "@playwright/test";
import path from "path";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";
import { getPopupUrl } from "./helpers/extension-loader";

type ArmoryMode = "chronological" | "assigned" | "mixed";

interface ArmoryClip {
  id: string;
  timestamp: number;
  type: "text";
  content: string;
  isPinned: boolean;
  source: "extension";
}

interface SeedOptions {
  mode: ArmoryMode;
  historyLimit?: number;
  items: ArmoryClip[];
  slots?: Array<{ slot: number; itemId: string }>;
}

let ctx: ExtensionFixture;

test.beforeAll(async () => {
  ctx = await setupExtensionContext();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

function fixtureUrl(fragment: string): string {
  const fixture = path.resolve(__dirname, "fixtures/test-page.html");
  return `file://${fixture}?quick-armory-fixture=${encodeURIComponent(fragment)}`;
}

function item(id: string, timestamp: number, content = id): ArmoryClip {
  return {
    id,
    timestamp: Date.now() - 60_000 + timestamp,
    type: "text",
    content,
    isPinned: false,
    source: "extension",
  };
}

function centerCard(page: Page) {
  return page.locator(
    '[data-testid="quick-armory-card"][data-position="center"]',
  );
}

async function seedArmory({
  mode,
  historyLimit = 20,
  items,
  slots = [],
}: SeedOptions): Promise<void> {
  const extensionPage = await ctx.context.newPage();
  try {
    await extensionPage.goto(getPopupUrl(ctx.extensionId));
    await extensionPage.evaluate(
      async ({ mode, historyLimit, items, slots }) => {
        const { settings = {} } = await chrome.storage.sync.get("settings");
        await chrome.storage.sync.set({
          settings: {
            ...settings,
            armoryMode: mode,
            armoryHistoryLimit: historyLimit,
            tooltipShowIcon: true,
            tooltipOpenOnFocus: false,
            tooltipDensity: "detailed",
            popupDensity: "detailed",
          },
        });
        for (let slot = 1; slot <= 9; slot++) {
          await chrome.runtime.sendMessage({
            type: "clipboard:remove-quick-slot",
            data: { slot },
          });
        }
        await chrome.runtime.sendMessage({
          type: "clipboard:replace-history",
          data: { items },
        });
        for (const assignment of slots) {
          await chrome.runtime.sendMessage({
            type: "clipboard:assign-quick-slot",
            data: { ...assignment, replace: false },
          });
        }
      },
      { mode, historyLimit, items, slots },
    );
  } finally {
    await extensionPage.close();
  }
}

async function sendToFixture(
  page: Page,
  message: Record<string, unknown>,
): Promise<unknown> {
  const extensionPage = await ctx.context.newPage();
  try {
    await extensionPage.goto(getPopupUrl(ctx.extensionId));
    return await extensionPage.evaluate(
      async ({ fixtureUrl, message }) => {
        const [targetTab] = await chrome.tabs.query({ url: fixtureUrl });
        if (!targetTab?.id)
          throw new Error("Quick Armory target fixture tab was not found");
        return chrome.tabs.sendMessage(targetTab.id, message);
      },
      { fixtureUrl: page.url(), message },
    );
  } finally {
    await extensionPage.close();
  }
}

async function sendRuntimeMessage(message: Record<string, unknown>) {
  const extensionPage = await ctx.context.newPage();
  try {
    await extensionPage.goto(getPopupUrl(ctx.extensionId));
    return await extensionPage.evaluate(
      (runtimeMessage) => chrome.runtime.sendMessage(runtimeMessage),
      message,
    );
  } finally {
    await extensionPage.close();
  }
}

async function openFixture(fragment: string): Promise<Page> {
  const page = await ctx.context.newPage();
  await page.goto(fixtureUrl(fragment));
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(750);
  return page;
}

async function openArmory(page: Page): Promise<void> {
  await expect(
    sendToFixture(page, { type: "quick-armory:toggle" }),
  ).resolves.toEqual({ success: true });
  await expect(
    page.locator("#clipboard-manager-quick-armory-host"),
  ).toHaveCount(1);
  await expect(
    page.locator('[data-testid="quick-armory-card"][data-position="center"]'),
  ).toHaveCount(1);
}

test.describe("Quick Armory reactivity", () => {
  test("refreshes a deleted selection to the next valid card", async () => {
    await seedArmory({
      mode: "chronological",
      items: [
        item("selected", 20, "selected before deletion"),
        item("fallback", 10, "fallback after deletion"),
      ],
    });
    const page = await openFixture("selection-refresh");
    await openArmory(page);
    await expect(centerCard(page)).toContainText("selected before deletion");

    await sendRuntimeMessage({
      type: "clipboard:delete",
      data: { ids: ["selected"] },
    });
    await expect(centerCard(page)).toContainText("fallback after deletion");
    await page.close();
  });

  test("reflects slot updates made from the popup, tooltip, and Settings while open", async () => {
    await seedArmory({
      mode: "chronological",
      items: [
        item("hud-selected", 30, "hud selected"),
        item("popup-live", 20, "popup live"),
        item("tooltip-live", 10, "tooltip live"),
      ],
    });
    const hudPage = await openFixture("hud");
    await openArmory(hudPage);

    const popup = await ctx.context.newPage();
    await popup.goto(getPopupUrl(ctx.extensionId));
    await expect(popup.locator('[data-item-id="popup-live"]')).toBeVisible();
    await popup
      .locator('[data-item-id="popup-live"]')
      .getByLabel("Assegna a Quick Armory")
      .click();
    await popup.getByRole("button", { name: "Slot 3", exact: true }).click();
    await expect(
      hudPage.locator('.quick-armory-card__slot[aria-label="Slot 3"]'),
    ).toHaveCount(1);
    await hudPage.keyboard.press("3");
    await expect(centerCard(hudPage).locator('[aria-label="Slot 3"]')).toHaveText("3");

    const tooltipPage = await openFixture("tooltip-assignment");
    await tooltipPage.locator("#text-input").click();
    await tooltipPage.locator(".cb-input-icon").click();
    await expect(
      tooltipPage.locator('[data-item-id="tooltip-live"]'),
    ).toBeVisible();
    await tooltipPage
      .locator('[data-item-id="tooltip-live"]')
      .getByLabel("Assegna a Quick Armory")
      .click();
    await tooltipPage.getByLabel("Slot 4").click();
    await expect(
      hudPage.locator('.quick-armory-card__slot[aria-label="Slot 4"]'),
    ).toHaveCount(1);
    await hudPage.keyboard.press("4");
    await expect(centerCard(hudPage).locator('[aria-label="Slot 4"]')).toHaveText("4");

    await popup.getByRole("button", { name: "Impostazioni", exact: true }).click();
    await expect(popup.getByLabel("Cancella slot 3")).toBeVisible();
    await popup.getByLabel("Cancella slot 3").click();
    await expect(
      hudPage.locator('.quick-armory-card__slot[aria-label="Slot 3"]'),
    ).toHaveCount(0);
    await hudPage.keyboard.press("3");
    await expect(hudPage.locator(".quick-armory-feedback")).toContainText(
      "Lo slot 3 è vuoto",
    );
    // An empty slot key leaves the selection where it was (slot 4).
    await expect(
      hudPage.locator(
        '[data-testid="quick-armory-card"][data-position="center"]',
      ),
    ).toHaveAttribute("data-entry-id", "tooltip-live");

    await tooltipPage.close();
    await popup.close();
    await hudPage.close();
  });
});
