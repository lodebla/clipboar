import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";
import { getPopupUrl } from "./helpers/extension-loader";

let ctx: ExtensionFixture;

async function setQuickClipsMode(page: Page, label: string) {
  await page.getByRole("combobox", { name: "Modalità Quick Armory" }).click();
  await page.getByRole("option", { name: label, exact: true }).click();
}

async function setQuickClipsHistoryLimit(page: Page, value: number) {
  const control = page.getByRole("slider", {
    name: "Limite cronologia Quick Armory",
  });
  await control.focus();
  for (let index = 0; index < 19; index++) await control.press("ArrowLeft");
  for (let index = 1; index < value; index++) await control.press("ArrowRight");
}

test.beforeAll(async () => {
  ctx = await setupExtensionContext();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

test("settings page loads and shows theme options", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1000);

  const settingsBtn = page.getByRole("button", { name: "Impostazioni", exact: true });
  await expect(settingsBtn).toBeVisible({ timeout: 5000 });
  await settingsBtn.click();
  await page.waitForTimeout(1000);

  await expect(page.getByText("Impostazioni", { exact: true })).toBeVisible({
    timeout: 5000,
  });
  await expect(page.getByText("Aspetto", { exact: true })).toBeVisible({
    timeout: 5000,
  });
  await expect(page.getByText("Tooltip", { exact: true })).toBeVisible({
    timeout: 3000,
  });
  await expect(page.getByText("Cronologia", { exact: true })).toBeVisible({
    timeout: 3000,
  });
  await expect(page.getByText("Informazioni", { exact: true })).toBeVisible({
    timeout: 3000,
  });
});

test("Quick Clips mode and chronological limit persist through Settings", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  await page.getByRole("button", { name: "Impostazioni", exact: true }).click();
  await expect(page.getByTestId("quick-clips-mode")).toBeVisible();

  const configurations = [
    { label: "Cronologico", mode: "chronological", limit: 1 },
    { label: "Solo assegnate", mode: "assigned", limit: 20 },
    { label: "Misto", mode: "mixed", limit: 7 },
  ] as const;

  for (const configuration of configurations) {
    await setQuickClipsMode(page, configuration.label);
    await setQuickClipsHistoryLimit(page, configuration.limit);
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const result = await chrome.storage.sync.get("settings");
          return result.settings;
        }),
      )
      .toMatchObject({
        armoryMode: configuration.mode,
        armoryHistoryLimit: configuration.limit,
      });
    await page.reload();
    await expect(page.getByTestId("quick-clips-mode")).toBeVisible();
    await expect(
      page.getByRole("combobox", { name: "Modalità Quick Armory" }),
    ).toContainText(configuration.label);
    await expect(page.getByTestId("quick-clips-history-limit")).toHaveAttribute(
      "aria-valuenow",
      String(configuration.limit),
    );

    const settings = await page.evaluate(async () => {
      const result = await chrome.storage.sync.get("settings");
      return result.settings;
    });
    expect(settings.armoryMode).toBe(configuration.mode);
    expect(settings.armoryHistoryLimit).toBe(configuration.limit);
  }
});

test("shared display preferences persist through browser Settings", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  await page.getByRole("button", { name: "Impostazioni", exact: true }).click();

  const dateFormat = page.getByTestId("date-format");
  const armorySize = page.getByTestId("armory-size");
  const showAbsolute = page.getByLabel(
    "Mostra anche la data assoluta nella vista dettagliata",
  );
  const linkPreviews = page.getByLabel("Anteprime dei link");
  await expect(dateFormat).toBeVisible();
  await expect(page.getByTestId("show-absolute-date-in-detail")).toContainText(
    "Mostra anche la data assoluta nella vista dettagliata",
  );
  await expect(
    page.getByTestId("link-previews-help"),
  ).toContainText("contatta il sito collegato");
  await expect(linkPreviews).not.toBeChecked();

  await page
    .getByRole("radiogroup", { name: "Formato data" })
    .getByRole("radio", { name: "Assoluta" })
    .click();
  await expect(showAbsolute).toBeDisabled();
  await page
    .getByRole("radiogroup", { name: "Formato data" })
    .getByRole("radio", { name: "Relativa" })
    .click();
  await showAbsolute.click();

  await page
    .getByRole("radiogroup", { name: "Dimensione Quick Armory" })
    .getByRole("radio", { name: "Grande" })
    .click();
  await linkPreviews.click();

  await expect
    .poll(async () =>
      page.evaluate(async () => (await chrome.storage.sync.get("settings")).settings),
    )
    .toMatchObject({
      armorySize: "large",
      dateFormat: "relative",
      showAbsoluteDateInDetail: false,
      linkPreviews: true,
    });

  await page.reload();
  await expect(
    page
      .getByRole("radiogroup", { name: "Formato data" })
      .getByRole("radio", { name: "Relativa" }),
  ).toHaveAttribute("aria-checked", "true");
  await expect(showAbsolute).not.toBeChecked();
  await expect(linkPreviews).toBeChecked();
  const settings = await page.evaluate(async () => (await chrome.storage.sync.get("settings")).settings);
  expect(settings).toMatchObject({
    armorySize: "large",
    dateFormat: "relative",
    showAbsoluteDateInDetail: false,
    linkPreviews: true,
  });
});

test("settings toggles render a visible thumb", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: "Impostazioni", exact: true }).click();

  const toggle = page.locator(".settings-toggle").first();
  await expect(toggle).toBeVisible();
  const thumb = await toggle.getByRole("checkbox").evaluate((input) => {
    const element = input.nextElementSibling?.firstElementChild;
    if (!element) throw new Error("Toggle thumb is missing");
    const style = getComputedStyle(element);
    return {
      display: style.display,
      width: parseFloat(style.width),
      height: parseFloat(style.height),
      backgroundColor: style.backgroundColor,
    };
  });

  expect(thumb.display).not.toBe("none");
  expect(thumb.width).toBeGreaterThan(0);
  expect(thumb.height).toBeGreaterThan(0);
  expect(thumb.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
});

test("theme switch applies correct class to document element", async () => {
  const page = await ctx.context.newPage();
  await page.goto(getPopupUrl(ctx.extensionId));
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1000);

  const settingsBtn = page.getByRole("button", { name: "Impostazioni", exact: true });
  await settingsBtn.click();
  await page.waitForTimeout(1000);

  const nordOption = page.locator("text=Nord");
  await nordOption.click();
  await page.waitForTimeout(500);

  const hasThemeClass = await page.evaluate(() => {
    return document.documentElement.className.includes("theme-nord");
  });
  expect(hasThemeClass).toBe(true);

  const midnightOption = page.locator("text=Midnight");
  await midnightOption.click();
  await page.waitForTimeout(500);
});
