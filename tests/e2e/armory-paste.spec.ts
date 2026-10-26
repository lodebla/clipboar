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

async function readClipboardFromExtension(): Promise<string> {
  const extensionPage = await ctx.context.newPage();
  try {
    await extensionPage.goto(getPopupUrl(ctx.extensionId));
    return await extensionPage.evaluate(() => navigator.clipboard.readText());
  } finally {
    await extensionPage.close();
  }
}

test.describe("Quick Armory paste", () => {
  test("confirms into the original text target and falls back to copy without one", async () => {
    await seedArmory({
      mode: "chronological",
      items: [item("copy-target", 10, "confirmed armory payload")],
    });
    const page = await openFixture("confirm-target");
    await page.locator("#text-area").focus();
    await openArmory(page);
    await page.keyboard.press("Enter");
    await expect(page.locator("#text-area")).toHaveValue(
      "confirmed armory payload",
    );
    await expect(
      page.locator("#clipboard-manager-quick-armory-host"),
    ).toHaveCount(0);

    await page.locator("body").click({ position: { x: 2, y: 2 } });
    await openArmory(page);
    await page.keyboard.press("Enter");
    await expect
      .poll(readClipboardFromExtension)
      .toBe("confirmed armory payload");
    await page.close();
  });

  test("copies when its original editable target disconnects before confirmation", async () => {
    await seedArmory({
      mode: "chronological",
      items: [item("removed-target", 10, "disconnected target payload")],
    });
    const page = await openFixture("disconnected-target");
    await page.locator("#text-area").focus();
    await openArmory(page);
    await page.evaluate(() => document.getElementById("text-area")?.remove());
    await page.keyboard.press("Enter");

    await expect
      .poll(readClipboardFromExtension)
      .toBe("disconnected target payload");
    await page.close();
  });
});
