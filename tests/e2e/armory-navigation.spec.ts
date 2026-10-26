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

test.describe("Quick Armory navigation", () => {
  test("opens chronological clips as a three-card circular carousel", async () => {
    await seedArmory({
      mode: "chronological",
      historyLimit: 3,
      items: [
        item("latest", 30, "latest chronological"),
        item("middle", 20, "middle chronological"),
        item("oldest", 10, "oldest chronological"),
      ],
    });
    const page = await openFixture("chronological");
    await openArmory(page);
    await expect(page.locator('[data-testid="quick-armory-card"]')).toHaveCount(3);

    await expect(centerCard(page)).toContainText("latest chronological");
    await page.keyboard.press("ArrowRight");
    await expect(centerCard(page)).toContainText("middle chronological");
    await page.keyboard.press("ArrowLeft");
    await expect(centerCard(page)).toContainText("latest chronological");
    await page.keyboard.press("ArrowLeft");
    await expect(centerCard(page)).toContainText("oldest chronological");
    await page.keyboard.press("ArrowRight");
    await expect(centerCard(page)).toContainText("latest chronological");
    await page.close();
  });

  test("anchors the HUD 20px above the viewport bottom while the page scrolls", async () => {
    await seedArmory({
      mode: "chronological",
      items: [item("latest", 30, "bottom anchored")],
    });
    const page = await openFixture("bottom-anchor");
    await openArmory(page);

    const placement = await page.evaluate(() => {
      document.body.style.minHeight = "200vh";
      window.scrollTo(0, document.body.scrollHeight);
      const host = document.getElementById(
        "clipboard-manager-quick-armory-host",
      );
      if (!host) throw new Error("Quick Armory host was not mounted");

      const rect = host.getBoundingClientRect();
      const style = getComputedStyle(host);
      return {
        bottomGap: Math.round(window.innerHeight - rect.bottom),
        position: style.position,
        scrollY: window.scrollY,
      };
    });

    expect(placement).toEqual({
      bottomGap: 20,
      position: "fixed",
      scrollY: expect.any(Number),
    });
    expect(placement.scrollY).toBeGreaterThan(0);
    await page.close();
  });

  test("uses numeric slot order in assigned mode and closes with Escape or the same command", async () => {
    await seedArmory({
      mode: "assigned",
      items: [
        item("slot-one", 20, "assigned one"),
        item("slot-nine", 10, "assigned nine"),
      ],
      slots: [
        { slot: 1, itemId: "slot-one" },
        { slot: 9, itemId: "slot-nine" },
      ],
    });
    const page = await openFixture("assigned");
    await openArmory(page);

    await expect(centerCard(page)).toContainText("assigned one");
    await page.keyboard.press("ArrowLeft");
    await expect(centerCard(page)).toContainText("assigned nine");
    await page.keyboard.press("9");
    await expect(centerCard(page).locator('[aria-label="Slot 9"]')).toHaveText("9");
    await page.keyboard.press("Escape");
    await expect(
      page.locator("#clipboard-manager-quick-armory-host"),
    ).toHaveCount(0);

    await openArmory(page);
    await sendToFixture(page, { type: "quick-armory:toggle" });
    await expect(
      page.locator("#clipboard-manager-quick-armory-host"),
    ).toHaveCount(0);
    await page.close();
  });

  test("keeps the approved mixed left-center-right ring order", async () => {
    await seedArmory({
      mode: "mixed",
      historyLimit: 3,
      items: [
        item("latest", 50, "latest mixed"),
        item("penultimate", 40, "penultimate mixed"),
        item("oldest", 30, "oldest mixed"),
        item("slot-one", 20, "slot one mixed"),
        item("slot-nine", 10, "slot nine mixed"),
      ],
      slots: [
        { slot: 1, itemId: "slot-one" },
        { slot: 9, itemId: "slot-nine" },
      ],
    });
    const page = await openFixture("mixed");
    await openArmory(page);

    await expect(centerCard(page)).toContainText("latest mixed");
    await expect(
      page.locator('[data-testid="quick-armory-card"][data-position="left"]'),
    ).toContainText("slot one mixed");
    await expect(
      page.locator('[data-testid="quick-armory-card"][data-position="right"]'),
    ).toContainText("penultimate mixed");
    await page.keyboard.press("ArrowRight");
    await expect(centerCard(page)).toContainText("penultimate mixed");
    await page.keyboard.press("1");
    await expect(centerCard(page).locator('[aria-label="Slot 1"]')).toHaveText("1");
    await page.close();
  });
});
