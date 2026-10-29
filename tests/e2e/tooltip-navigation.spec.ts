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

async function toggleTooltipExplicitly(page: Page): Promise<void> {
  const worker = ctx.context.serviceWorkers()[0];
  if (!worker) throw new Error("Extension service worker was not available");
  const response = await worker.evaluate(async (targetUrl) => {
    if (!chrome.tabs) throw new Error("Chrome tabs API was not available");
    const targetTabs = (await chrome.tabs.query({ url: targetUrl })) as unknown as Array<{
      id?: number;
    }>;
    const targetTab = targetTabs[0];
    if (!targetTab?.id) throw new Error("Tooltip target tab was not found");
    return chrome.tabs.sendMessage(targetTab.id, { type: "toggle-tooltip" });
  }, page.url());
  expect(response).toEqual({ success: true });
}

test("Tooltip text drag inserts the original into a page textarea", async () => {
  const page = await ctx.context.newPage();
  await copySampleTextAndOpenTooltip(page);
  const original = await page.locator("#text-content").textContent();
  await page.evaluate(() => {
    const target = document.createElement("textarea");
    target.id = "clip-drag-target";
    target.style.cssText = "position:fixed;right:10px;top:10px;width:200px;height:80px;z-index:2147483647";
    document.body.appendChild(target);
  });
  const row = page.locator("#clipboard-manager-tooltip-host .clipboard-item").first();
  await expect(row).toHaveAttribute("draggable", "true");
  await row.dragTo(page.locator("#clip-drag-target"));
  await expect(page.locator("#clip-drag-target")).toHaveValue(original!.trim());
  await expect(page.locator("#clipboard-manager-tooltip-host #clipboard-manager-tooltip")).toBeVisible();
  await page.close();
});

test("popup text, link and code dragstart synchronously carry complete originals", async () => {
  const page = await ctx.context.newPage();
  await page.goto(`chrome-extension://${ctx.extensionId}/www/index.html`);
  const originals = ["original ".repeat(100), "https://example.com/drag", "const value = 1;"];
  await page.evaluate(async contents => {
    await chrome.runtime.sendMessage({
      type: "clipboard:replace-history",
      data: { items: contents.map((content, index) => ({
        id: `drag-${index}`, type: ["text", "link", "code"][index],
        content, timestamp: Date.now() - index, isPinned: false, source: "extension",
      })) },
    });
  }, originals);
  await page.reload();
  for (const [index, original] of originals.entries()) {
    const row = page.locator(`[data-item-id="drag-${index}"]`);
    await expect(row).toHaveAttribute("draggable", "true");
    if (index === 0) {
      expect(await row.evaluate(element => !element.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true })))).toBe(true);
      await row.hover();
    }
    await expect.poll(() => row.evaluate(element => {
      const dataTransfer = new DataTransfer();
      element.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
      element.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
      return dataTransfer.getData("text/plain");
    })).toBe(original);
  }
  await page.close();
});

test.describe("Tooltip keyboard navigation", () => {
  test("explicit toggle focuses search after attached open preserves target focus", async () => {
    const page = await ctx.context.newPage();
    await copySampleTextAndOpenTooltip(page);

    await expect
      .poll(() => page.evaluate(() => document.activeElement?.id))
      .toBe("text-input");

    await toggleTooltipExplicitly(page);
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
    await toggleTooltipExplicitly(page);

    await expect
      .poll(() =>
        page.evaluate(() => {
          const shadow = document.getElementById(
            "clipboard-manager-tooltip-host",
          )?.shadowRoot;
          return shadow?.activeElement?.getAttribute("aria-label") ?? "";
        }),
      )
      .toBe("Cerca nella cronologia degli appunti");
    const initialFocus = await page.evaluate(() => {
      const shadow = document.getElementById("clipboard-manager-tooltip-host")?.shadowRoot;
      const search = shadow?.querySelector<HTMLInputElement>(
        '[aria-label="Cerca nella cronologia degli appunti"]',
      );
      return {
        highlighted: shadow?.querySelectorAll(".clipboard-item.keyboard-selected").length ?? 0,
        activeDescendant: search?.getAttribute("aria-activedescendant") ?? null,
        preview: shadow?.querySelector(".history-preview-strip") !== null,
      };
    });
    expect(initialFocus).toEqual({
      highlighted: 0,
      activeDescendant: null,
      preview: false,
    });

    await page.keyboard.press("ArrowDown");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const shadow = document.getElementById("clipboard-manager-tooltip-host")?.shadowRoot;
          return {
            highlighted: shadow?.querySelectorAll(".clipboard-item.keyboard-selected").length ?? 0,
            focused: shadow?.activeElement?.getAttribute("role") ?? "",
          };
        }),
      )
      .toEqual({ highlighted: 1, focused: "listbox" });
    await page.close();
  });


  test("result focus shows a visible highlight without an accent selection border", async () => {
    const page = await ctx.context.newPage();

    const seedPage = await ctx.context.newPage();
    await seedPage.goto(`chrome-extension://${ctx.extensionId}/www/index.html`);
    const seedResponse = await seedPage.evaluate(() =>
      chrome.runtime.sendMessage<{ success: boolean }>({
        type: "clipboard:replace-history",
        data: {
          items: [
            {
              id: "seed-1",
              timestamp: Date.now(),
              type: "text",
              content: "first item content",
              isPinned: false,
              source: "extension",
            },
            {
              id: "seed-2",
              timestamp: Date.now() - 1000,
              type: "text",
              content: "second item content",
              isPinned: false,
              source: "extension",
            },
          ],
        },
      }),
    );
    expect(seedResponse.success).toBe(true);
    await seedPage.close();

    await page.goto(`file://${TEST_PAGE}`);
    await page.waitForTimeout(1500);
    await page.click("#text-input");
    await page.waitForTimeout(1000);

    await expect
      .poll(() =>
        page.locator("#clipboard-manager-tooltip-host .clipboard-item").count(),
      )
      .toBeGreaterThanOrEqual(2);
    const initial = await page.evaluate(() => {
      const shadow = document.getElementById("clipboard-manager-tooltip-host")?.shadowRoot;
      const search = shadow?.querySelector<HTMLInputElement>(
        '[aria-label="Cerca nella cronologia degli appunti"]',
      );
      return {
        highlighted: shadow?.querySelectorAll(".clipboard-item.keyboard-selected").length ?? 0,
        activeDescendant: search?.getAttribute("aria-activedescendant") ?? null,
        focused: document.activeElement?.id ?? "",
      };
    });
    expect(initial).toEqual({
      highlighted: 0,
      activeDescendant: null,
      focused: "text-input",
    });

    await page.keyboard.press("ArrowDown");

    await expect
      .poll(() =>
        page.evaluate(() => {
          const shadow = document.getElementById(
            "clipboard-manager-tooltip-host",
          )?.shadowRoot;
          return {
            highlighted: shadow?.querySelectorAll(".clipboard-item.keyboard-selected").length ?? 0,
            focused: shadow?.activeElement?.getAttribute("role") ?? "",
          };
        }),
      )
      .toEqual({ highlighted: 1, focused: "listbox" });

    await expect
      .poll(() =>
        page.evaluate(() => {
          const shadow = document.getElementById("clipboard-manager-tooltip-host")?.shadowRoot;
          const selected = shadow?.querySelector(".clipboard-item.keyboard-selected");
          const unselected = shadow?.querySelector(".clipboard-item:not(.keyboard-selected)");
          return Boolean(
            selected &&
            unselected &&
            getComputedStyle(selected).backgroundColor !==
              getComputedStyle(unselected).backgroundColor,
          );
        }),
      )
      .toBe(true);
    const highlight = await page.evaluate(() => {
      const shadow = document.getElementById(
        "clipboard-manager-tooltip-host",
      )?.shadowRoot;
      const selected = shadow?.querySelector(
        ".clipboard-item.keyboard-selected",
      ) as HTMLElement | null;
      const unselected = shadow?.querySelector(
        ".clipboard-item:not(.keyboard-selected)",
      ) as HTMLElement | null;
      if (!selected || !unselected) return null;
      const selStyle = getComputedStyle(selected);
      const unselStyle = getComputedStyle(unselected);
      return {
        selectedBg: selStyle.backgroundColor,
        selectedBgImg: selStyle.backgroundImage,
        unselectedBg: unselStyle.backgroundColor,
        unselectedBgImg: unselStyle.backgroundImage,
        selectedBorderTop: selStyle.borderTopColor,
        primary: getComputedStyle(shadow!.getElementById("clipboard-manager-tooltip")!)
          .getPropertyValue("--cb-primary").trim(),
        focus: shadow?.activeElement?.getAttribute("role"),
      };
    });

    expect(highlight).not.toBeNull();
    const selectedBgChanged =
      highlight!.selectedBg !== highlight!.unselectedBg ||
      highlight!.selectedBgImg !== highlight!.unselectedBgImg;
    expect(selectedBgChanged, JSON.stringify(highlight)).toBe(true);
    expect(highlight!.selectedBorderTop).not.toBe(highlight!.primary);
    expect(highlight!.focus).toBe("listbox");

    await page.close();
  });

  test("outside click keeps focus on the clicked page control", async () => {
    const page = await ctx.context.newPage();
    await copySampleTextAndOpenTooltip(page);

    await page.locator("#outside-button").click();

    await expect(page.locator("#outside-button")).toBeFocused();
    await expect.poll(() =>
      page.evaluate(() =>
        document.getElementById("clipboard-manager-tooltip-host")
          ?.shadowRoot?.getElementById("clipboard-manager-tooltip")?.style.display,
      ),
    ).toBe("none");
    await page.close();
  });

  test("tooltip exposes non-modal dialog semantics", async () => {
    const page = await ctx.context.newPage();
    await copySampleTextAndOpenTooltip(page);

    const semantics = await page.evaluate(() => {
      const shadow = document.getElementById(
        "clipboard-manager-tooltip-host",
      )?.shadowRoot;
      const panel = shadow?.getElementById("clipboard-manager-tooltip");
      const labelledBy = panel?.getAttribute("aria-labelledby") || "";
      return {
        role: panel?.getAttribute("role"),
        modal: panel?.getAttribute("aria-modal"),
        labelledBy,
        title: labelledBy
          ? shadow?.getElementById(labelledBy)?.textContent?.trim()
          : null,
      };
    });

    expect(semantics).toEqual({
      role: "dialog",
      modal: "false",
      labelledBy: "clipboard-manager-tooltip-title",
      title: "Cronologia appunti",
    });
    await page.close();
  });

  test("only overscan-only cards leave the tab order", async () => {
    const admin = await ctx.context.newPage();
    await admin.goto(`chrome-extension://${ctx.extensionId}/www/index.html`);
    const backup = await admin.evaluate(async () => ({
      local: await chrome.storage.local.get("items"),
      sync: await chrome.storage.sync.get("settings"),
    }));

    const page = await ctx.context.newPage();
    try {
      await admin.evaluate(async () => {
        const current = await chrome.storage.sync.get("settings");
        await chrome.storage.sync.set({
          settings: {
            ...(current.settings || {}),
            tooltipShowIcon: true,
            tooltipOpenOnFocus: true,
            tooltipDensity: "detailed",
          },
        });
        await chrome.runtime.sendMessage({
          type: "clipboard:replace-history",
          data: {
            items: Array.from({ length: 20 }, (_, index) => ({
              id: `overscan-${index}`,
              timestamp: Date.now() - index,
              type: "text",
              content: `Overscan item ${index}`,
              isPinned: false,
              source: "extension",
            })),
          },
        });
      });

      await page.goto(`file://${TEST_PAGE}`);
      await page.waitForTimeout(1500);
      await page.click("#text-input");
      await page.waitForTimeout(1000);

      const audit = await page.evaluate(() => {
        const shadow = document.getElementById(
          "clipboard-manager-tooltip-host",
        )?.shadowRoot;
        const viewport = shadow?.querySelector<HTMLElement>(
          ".tooltip-item-viewport",
        );
        if (!shadow || !viewport) return [];
        const viewportRect = viewport.getBoundingClientRect();
        return Array.from(
          shadow.querySelectorAll<HTMLElement>(".clipboard-item"),
        ).map((card) => {
          const rect = card.getBoundingClientRect();
          const intersects =
            rect.bottom > viewportRect.top && rect.top < viewportRect.bottom;
          const tabIndexes = Array.from(
            card.querySelectorAll<HTMLElement>("button, input, summary"),
          ).map((control) => control.tabIndex);
          return {
            intersects,
            hidden: card.getAttribute("aria-hidden"),
            tabIndexes,
          };
        });
      });

      expect(audit.some((card) => !card.intersects)).toBe(true);
      for (const card of audit) {
        if (card.intersects) {
          expect(card.hidden).toBeNull();
          expect(card.tabIndexes.every((value) => value === 0)).toBe(true);
        } else {
          expect(card.hidden).toBe("true");
          expect(card.tabIndexes.every((value) => value === -1)).toBe(true);
        }
      }
    } finally {
      await admin.evaluate(async (saved) => {
        await chrome.storage.sync.set(saved.sync);
        await chrome.runtime.sendMessage({
          type: "clipboard:replace-history",
          data: { items: saved.local.items || [] },
        });
      }, backup);
      await page.close();
      await admin.close();
    }
  });
});
