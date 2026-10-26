import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { getPopupUrl } from "./helpers/extension-loader";
import { CLIPBOARD_MESSAGES } from "../../src/shared/clipboard-messages";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";

const FIXTURE_URL = "https://link-preview.test";
const FIXTURE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAA0klEQVR4nBXKoU4FIBQAUH/jZaKZaCaaiWai22vYNErT5kZxs1jYLG42vut6OPncXNJf3KafuEvfcZ8+4yF9xGN6i+f0Gu/pJb7SU/yma9xcspjFLGYxi1nMYhazmE8sYhGLWMQiFrGIRSxiObGKVaxiFatYxSpWsYr1xCY2sYlNbGITm9jEJrYTu9jFLnaxi13sYhe72E8c4hCHOMQhDnGIQxziOHGKU5ziFKc4xSlOcYrzxCUucYlLXOISl7jEJa4Tt7jFLW5xi1vc4ha3uK/xD0Pn9n1bH9O0AAAAAElFTkSuQmCC",
  "base64",
);
const FIXTURE_HTML = readFileSync(
  path.resolve(__dirname, "fixtures/link-preview-page.html"),
  "utf8",
);
let contextFixture: ExtensionFixture;
let queryToken = 0;
let extensionProfileDir = "";

test.beforeAll(async () => {
  extensionProfileDir = await mkdtemp(
    path.join(tmpdir(), "clipboard-link-preview-"),
  );
  contextFixture = await setupExtensionContext(extensionProfileDir);
});

test.afterAll(async () => {
  try {
    await teardownExtensionContext(contextFixture);
  } finally {
    if (extensionProfileDir) {
      await rm(extensionProfileDir, { recursive: true, force: true });
    }
  }
});

async function readLinkClips(
  page: Page,
): Promise<Array<{ id: string; preview: string }>> {
  const token = ++queryToken;
  return page.evaluate(async ({ messageType, token }) => {
    const response: unknown = await chrome.runtime.sendMessage({
      type: messageType,
      data: {
        clientId: "link-preview-capture-e2e",
        token,
        query: "",
        category: "all",
        filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
        offset: 0,
        limit: 50,
      },
    });
    if (
      typeof response !== "object" ||
      response === null ||
      !("items" in response) ||
      !Array.isArray(response.items)
    ) {
      return [];
    }
    const links: Array<{ id: string; preview: string }> = [];
    const entries: unknown[] = response.items;
    for (const entry of entries) {
      if (typeof entry !== "object" || entry === null) continue;
      if (
        "id" in entry &&
        "type" in entry &&
        "preview" in entry &&
        entry.type === "link" &&
        typeof entry.id === "string" &&
        typeof entry.preview === "string"
      ) {
        links.push({ id: entry.id, preview: entry.preview });
      }
    }
    return links;
  }, { messageType: CLIPBOARD_MESSAGES.queryHistory, token });
}

async function readSavedPreview(page: Page, itemId: string): Promise<unknown> {
  return page.evaluate(async ({ messageType, id }) => {
    const response: unknown = await chrome.runtime.sendMessage({
      type: messageType,
      data: { id },
    });
    return typeof response === "object" && response !== null && "preview" in response
      ? response.preview
      : null;
  }, { messageType: CLIPBOARD_MESSAGES.getLinkPreview, id: itemId });
}

async function readStoredPreviewRecord(page: Page, itemId: string): Promise<unknown> {
  return page.evaluate(async (id) => {
    const key = `history:v2:preview:${id}`;
    const stored = await chrome.storage.local.get(key);
    return stored[key] ?? null;
  }, itemId);
}

async function openTooltipFor(page: Page): Promise<void> {
  const isVisible = await page.evaluate(() => {
    const tooltip = document
      .getElementById("clipboard-manager-tooltip-host")
      ?.shadowRoot?.getElementById("clipboard-manager-tooltip");
    return Boolean(tooltip && tooltip.style.display !== "none");
  });
  if (isVisible) return;
  const worker = contextFixture.context.serviceWorkers()[0];
  if (!worker) throw new Error("Extension service worker was not available");
  const response = await worker.evaluate(async (targetUrl) => {
    if (!chrome.tabs) throw new Error("Chrome tabs API was not available");
    const tabs = (await chrome.tabs.query({ url: targetUrl })) as unknown as Array<{
      id?: number;
    }>;
    const tab = tabs[0];
    if (!tab?.id) throw new Error("Tooltip target tab was not found");
    return chrome.tabs.sendMessage(tab.id, { type: "toggle-tooltip" });
  }, page.url());
  expect(response).toEqual({ success: true });
}

async function waitForClip(page: Page, url: string): Promise<string> {
  let itemId = "";
  await expect
    .poll(async () => {
      itemId =
        (await readLinkClips(page)).find((clip) => clip.preview === url)?.id || "";
      return Boolean(itemId);
    }, { timeout: 15_000 })
    .toBe(true);
  return itemId;
}

async function waitForSavedPreview(page: Page, itemId: string): Promise<void> {
  await expect
    .poll(() => readSavedPreview(page, itemId), { timeout: 20_000 })
    .toMatchObject({
      title: "Titolo della pagina fixture",
      siteName: "Sito fixture",
      image: expect.stringMatching(/^data:image\/webp;base64,/),
      icon: expect.stringMatching(/^data:image\/webp;base64,/),
    });
}

test("saves page-context previews for explicit and polled link copies", async () => {
  await contextFixture.context.grantPermissions(
    ["clipboard-read", "clipboard-write"],
    { origin: FIXTURE_URL },
  );
  const pageRequests: string[] = [];
  await contextFixture.context.route(`${FIXTURE_URL}/**`, async (route) => {
    const url = new URL(route.request().url());
    pageRequests.push(url.pathname);
    if (url.pathname.endsWith(".png")) {
      await route.fulfill({
        status: 200,
        contentType: "image/png",
        body: FIXTURE_PNG,
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: FIXTURE_HTML,
    });
  });

  let extensionPage: Page | undefined;
  let explicitPage: Page | undefined;
  let polledPage: Page | undefined;
  let reloadedExtensionPage: Page | undefined;
  try {
    const extension = await contextFixture.context.newPage();
    extensionPage = extension;
    await extension.goto(
      `chrome-extension://${contextFixture.extensionId}/www/index.html`,
    );
    await extension.evaluate(async (replaceType) => {
      const { settings = {} } = await chrome.storage.sync.get("settings");
      await chrome.storage.sync.set({
        settings: {
          ...settings,
          linkPreviews: false,
          tooltipDensity: "compact",
          popupDensity: "compact",
        },
      });
      await chrome.runtime.sendMessage({
        type: replaceType,
        data: { items: [] },
      });
    }, CLIPBOARD_MESSAGES.replaceHistory);

    const explicit = await contextFixture.context.newPage();
    explicitPage = explicit;
    await explicit.goto(`${FIXTURE_URL}/explicit`);
    await explicit.bringToFront();
    await explicit.evaluate(() => {
      const target = document.querySelector("#copy-target");
      if (!target) throw new Error("Missing explicit-copy target");
      const selection = window.getSelection();
      if (!selection) throw new Error("Selection API unavailable");
      const range = document.createRange();
      range.selectNodeContents(target);
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await explicit.keyboard.press("Control+C");
    const explicitUrl = `${FIXTURE_URL}/explicit`;
    const explicitId = await waitForClip(extension, explicitUrl);
    await waitForSavedPreview(extension, explicitId);
    await expect.poll(() => readStoredPreviewRecord(extension, explicitId))
      .toMatchObject({ id: explicitId });

    await openTooltipFor(explicit);
    const tooltipRow = explicit.locator(`[data-item-id="${explicitId}"]`);
    await expect(tooltipRow.locator(".link-visual--icon .link-visual__icon"))
      .toHaveClass(/is-loaded/);
    await tooltipRow.hover();
    const detailStrip = explicit.locator(".history-preview-strip");
    await expect(detailStrip).toContainText("Titolo della pagina fixture");
    await expect(detailStrip.locator(".link-visual__image")).toBeVisible();
    await extension.evaluate(async () => {
      const { settings = {} } = await chrome.storage.sync.get("settings");
      await chrome.storage.sync.set({
        settings: { ...settings, tooltipDensity: "detailed" },
      });
    });
    await expect
      .poll(() => tooltipRow.locator(".link-visual--thumb .link-visual__icon").count())
      .toBe(1);
    await expect(tooltipRow.locator(".link-visual--thumb .link-visual__icon"))
      .toHaveClass(/is-loaded/);
    await extension.evaluate(async (itemId) => {
      const { settings = {} } = await chrome.storage.sync.get("settings");
      await chrome.storage.sync.set({
        settings: { ...settings, armoryMode: "assigned" },
      });
      await chrome.runtime.sendMessage({
        type: "clipboard:remove-quick-slot",
        data: { slot: 1 },
      });
      await chrome.runtime.sendMessage({
        type: "clipboard:assign-quick-slot",
        data: { slot: 1, itemId, replace: false },
      });
    }, explicitId);
    const worker = contextFixture.context.serviceWorkers()[0];
    if (!worker) throw new Error("Extension service worker was not available");
    const armoryResponse = await worker.evaluate(async (targetUrl) => {
      if (!chrome.tabs) throw new Error("Chrome tabs API was not available");
      const tabs = (await chrome.tabs.query({ url: targetUrl })) as unknown as Array<{
        id?: number;
      }>;
      const tab = tabs[0];
      if (!tab?.id) throw new Error("Quick Armory target tab was not found");
      return chrome.tabs.sendMessage(tab.id, { type: "quick-armory:toggle" });
    }, explicit.url());
    expect(armoryResponse).toEqual({ success: true });
    const armoryCard = explicit.locator(
      '#clipboard-manager-quick-armory-host [data-testid="quick-armory-card"][data-position="center"]',
    );
    await expect(armoryCard.locator(".link-visual__title"))
      .toContainText("Titolo della pagina fixture");
    await expect(armoryCard.locator(".link-visual__image")).toBeVisible();

    const polled = await contextFixture.context.newPage();
    polledPage = polled;
    await polled.goto(`${FIXTURE_URL}/poll`);
    await polled.bringToFront();
    await polled.locator("h1").click();
    await polled.evaluate(async () => {
      await navigator.clipboard.writeText(window.location.href);
    });
    const polledUrl = `${FIXTURE_URL}/poll`;
    const polledId = await waitForClip(extension, polledUrl);
    await waitForSavedPreview(extension, polledId);
    await expect.poll(() => readStoredPreviewRecord(extension, polledId))
      .toMatchObject({ id: polledId });

    expect(pageRequests).toContain("/preview.png");
    expect(pageRequests).toContain("/favicon.png");
    expect(pageRequests.filter((request) => request === "/explicit")).toHaveLength(1);
    expect(pageRequests.filter((request) => request === "/poll")).toHaveLength(1);

    await teardownExtensionContext(contextFixture);
    contextFixture = await setupExtensionContext(extensionProfileDir);
    const reloadedPage = await contextFixture.context.newPage();
    reloadedExtensionPage = reloadedPage;
    await reloadedPage.goto(getPopupUrl(contextFixture.extensionId));
    await waitForSavedPreview(reloadedPage, explicitId);
    await waitForSavedPreview(reloadedPage, polledId);
    await expect.poll(() => readStoredPreviewRecord(reloadedPage, explicitId))
      .toMatchObject({ id: explicitId });
    await expect.poll(() => readStoredPreviewRecord(reloadedPage, polledId))
      .toMatchObject({ id: polledId });
    const reloadedRow = reloadedPage.locator(`[data-item-id="${explicitId}"]`);
    await expect(reloadedRow).toBeVisible();
    await expect(reloadedRow.locator(".link-visual--icon .link-visual__icon"))
      .toHaveClass(/is-loaded/);
    await reloadedRow.hover();
    const reloadedDetailStrip = reloadedPage.locator(".history-preview-strip");
    await expect(reloadedDetailStrip).toContainText("Titolo della pagina fixture");
    await expect(reloadedDetailStrip.locator(".link-visual__image")).toBeVisible();

    await reloadedPage.evaluate(async ({ deleteType, ids }) => {
      await chrome.runtime.sendMessage({ type: deleteType, data: { ids } });
    }, { deleteType: CLIPBOARD_MESSAGES.delete, ids: [explicitId] });
    await expect.poll(() => readSavedPreview(reloadedPage, explicitId)).toBeNull();
    await waitForSavedPreview(reloadedPage, polledId);
    await expect.poll(() => readStoredPreviewRecord(reloadedPage, explicitId)).toBeNull();
  } finally {
    await contextFixture.context.unroute(`${FIXTURE_URL}/**`).catch(() => undefined);
    for (const page of [extensionPage, explicitPage, polledPage, reloadedExtensionPage]) {
      if (page && !page.isClosed()) await page.close().catch(() => undefined);
    }
  }
});

test("enables remote link previews from the detail strip", async () => {
  const page = await contextFixture.context.newPage();
  const remoteUrl = "https://remote-preview.test/landing";
  const remoteRequests: string[] = [];
  await contextFixture.context.route("https://remote-preview.test/**", async (route) => {
    const url = new URL(route.request().url());
    remoteRequests.push(url.pathname);
    if (url.pathname.endsWith(".png")) {
      await route.fulfill({
        status: 200,
        contentType: "image/png",
        body: FIXTURE_PNG,
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: FIXTURE_HTML.replaceAll(FIXTURE_URL, "https://remote-preview.test"),
    });
  });
  try {
    await page.goto(getPopupUrl(contextFixture.extensionId));
    await page.evaluate(async ({ replaceType, url }) => {
      const { settings = {} } = await chrome.storage.sync.get("settings");
      await chrome.storage.sync.set({
        settings: { ...settings, linkPreviews: false, popupDensity: "compact" },
      });
      await chrome.runtime.sendMessage({
        type: replaceType,
        data: {
          items: [{
            id: "remote-link-preview-opt-in",
            timestamp: Date.now(),
            type: "link",
            content: url,
            isPinned: false,
            source: "extension",
            searchableText: url,
          }],
        },
      });
    }, { replaceType: CLIPBOARD_MESSAGES.replaceHistory, url: remoteUrl });
    await page.reload();
    await page.waitForLoadState("networkidle");

    const row = page.locator(".clipboard-item").first();
    await expect(row).toContainText(remoteUrl);
    await row.hover();
    await expect(page.getByRole("button", { name: "Carica anteprime dei link" }))
      .toBeVisible();
    await expect(page.getByText("Per caricarle verranno contattati i siti collegati."))
      .toBeVisible();
    await expect(page.locator(".history-preview-strip .link-visual--tile"))
      .toBeVisible();
    expect(remoteRequests).toEqual([]);
    const actionButton = page.getByRole("button", { name: "Carica anteprime dei link" });
    await actionButton.click({ timeout: 5_000 });

    await expect
      .poll(() =>
        page.evaluate(async () => {
          const { settings } = await chrome.storage.sync.get("settings");
          return settings?.linkPreviews === true;
        }),
      )
      .toBe(true);
    await expect
      .poll(() => readSavedPreview(page, "remote-link-preview-opt-in"), {
        timeout: 20_000,
      })
      .toMatchObject({
        title: "Titolo della pagina fixture",
        siteName: "Sito fixture",
        image: expect.stringMatching(/^data:image\/webp;base64,/),
      });
    await expect(page.locator(".history-preview-strip .link-visual__title"))
      .toContainText("Titolo della pagina fixture");
    await expect(page.locator(".history-preview-strip .link-visual__image"))
      .toBeVisible();
    expect(remoteRequests).toContain("/landing");
    expect(remoteRequests).toContain("/preview.png");
  } finally {
    await contextFixture.context.unroute("https://remote-preview.test/**").catch(() => undefined);
    await page.close().catch(() => undefined);
  }
});
