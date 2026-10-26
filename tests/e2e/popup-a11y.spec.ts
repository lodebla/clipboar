import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";
import { getPopupUrl } from "./helpers/extension-loader";

let ctx: ExtensionFixture;

function parseRgb(value: string): number[] {
  const channels = value
    .match(/[\d.]+/g)
    ?.slice(0, 3)
    .map(Number);
  if (!channels || channels.length !== 3) {
    throw new Error(`Unsupported color: ${value}`);
  }
  return channels;
}

function srgbToLinear(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: number[]): number {
  return (
    0.2126 * srgbToLinear(r) +
    0.7152 * srgbToLinear(g) +
    0.0722 * srgbToLinear(b)
  );
}

function contrast(foreground: string, background: string): number {
  const [lighter, darker] = [
    luminance(parseRgb(foreground)),
    luminance(parseRgb(background)),
  ].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

test.beforeAll(async () => {
  ctx = await setupExtensionContext();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

test("popup controls and history region have accessible names", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  const backup = await page.evaluate(() => chrome.storage.local.get("items"));

  try {
    await page.evaluate(() =>
      chrome.runtime.sendMessage({
        type: "clipboard:replace-history",
        data: {
          items: [
            {
              id: "accessibility-region-item",
              timestamp: Date.now(),
              type: "text",
              content: "Accessible history region",
              isPinned: false,
              source: "extension",
            },
          ],
        },
      }),
    );
    await page.reload();

    await expect(
      page.getByRole("button", { name: "Impostazioni", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Filtro data" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Filtro fissaggio" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Filtro origine" })).toBeVisible();
    await expect(
      page.getByRole("listbox", { name: "Risultati della cronologia degli appunti" }),
    ).toBeVisible();

    const viewport = await page
      .locator('meta[name="viewport"]')
      .getAttribute("content");
    expect(viewport).not.toContain("user-scalable=no");
    expect(viewport).not.toContain("maximum-scale=1");
  } finally {
    await page.evaluate(
      (saved) =>
        chrome.runtime.sendMessage({
          type: "clipboard:replace-history",
          data: { items: saved.items || [] },
        }),
      backup,
    );
    await page.close();
  }
});

test("active density and tab labels meet contrast in every theme", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  const backup = await page.evaluate(() => chrome.storage.sync.get("settings"));
  const themes = ["midnight", "light", "nord", "cyberpunk", "noir", "phosphor"] as const;

  try {
    await page.evaluate(async () => {
      await chrome.runtime.sendMessage({ type: "clipboard:replace-history", data: { items: [{ id: "contrast-link", type: "link", content: "https://example.com/contrast", timestamp: Date.now(), source: "extension", isPinned: false }] } });
    });
    for (const themeName of themes) {
      await page.evaluate(async (theme) => {
        const current = await chrome.storage.sync.get("settings");
        await chrome.storage.sync.set({
          settings: {
            ...(current.settings || {}),
            themeName: theme,
            popupDensity: "detailed",
          },
        });
      }, themeName);
      await page.reload();
      await page.getByRole("tab", { name: /^Link\b/ }).click();
      await page.waitForTimeout(200);

      const colors = await page.evaluate(() => {
        function effectiveBackground(element: Element): string {
          let current: Element | null = element;
          while (current) {
            const color = getComputedStyle(current).backgroundColor;
            if (color !== "rgba(0, 0, 0, 0)" && color !== "transparent") {
              return color;
            }
            current = current.parentElement;
          }
          return getComputedStyle(document.documentElement).backgroundColor;
        }

        const density = document.querySelector<HTMLElement>(
          '[aria-label="Visualizzazione"] [role="radio"][aria-checked="true"]',
        );
        const tab = document.querySelector<HTMLElement>(
          '.tooltip-tabs-scroll [role="tab"][aria-selected="true"]',
        );
        const label = tab?.querySelector<HTMLElement>("span");
        if (!density || !tab || !label) throw new Error("Controls not found");
        return {
          densityForeground: getComputedStyle(density).color,
          densityBackground: effectiveBackground(density),
          tabForeground: getComputedStyle(label).color,
          tabBackground: effectiveBackground(tab),
        };
      });

      expect(
        contrast(colors.densityForeground, colors.densityBackground),
        `${themeName} detailed density contrast`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrast(colors.tabForeground, colors.tabBackground),
        `${themeName} active tab contrast`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  } finally {
    await page.evaluate((saved) => chrome.storage.sync.set(saved), backup);
    await page.close();
  }
});

test("search bar text is visible with theme colors", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1000);

  const searchInput = page.getByLabel("Cerca nella cronologia degli appunti");
  await expect(searchInput).toBeVisible({ timeout: 5000 });
  await searchInput.fill("test search text");
  await page.waitForTimeout(500);

  const textColor = await searchInput.evaluate((el) => {
    return window.getComputedStyle(el).color;
  });
  expect(textColor).not.toBe("rgb(0, 0, 0)");
  expect(textColor).toBeTruthy();
});
