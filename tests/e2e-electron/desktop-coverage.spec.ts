import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ProfileCryptoService } from "../../src-electron/crypto/profile-crypto";
import { MemoryWindowsKeyStore } from "../../src-electron/crypto/windows-key-store";
import { FileDesktopHistoryRepository } from "../../src-electron/repository/desktop-history-repository";
import {
  captureTexts,
  clickTrayItem,
  E2E_KEY_STORE_KEY,
  launchDesktop,
  openArmory,
  openSettings,
  openTooltip,
  overlayBounds,
  tooltip,
  type DesktopApp,
} from "./electron-app";

let desktop: DesktopApp;

test.afterEach(async () => {
  await desktop?.close();
});

test("a category rule created and deleted in Settings adds and removes the Tooltip tab", async () => {
  desktop = await launchDesktop();
  const settings = await openSettings(desktop.app);
  await expect(settings.getByRole("heading", { name: "Categorie personalizzate" })).toBeVisible();
  await settings
    .getByRole("button", { name: "Crea la tua prima regola" })
    .click();
  const dialog = settings.getByRole("dialog");
  await dialog.getByLabel("Nome della regola").fill("Ticket");
  await dialog.getByLabel("Espressione regolare").fill("^TICKET-");
  await dialog.getByLabel("Categoria di destinazione").click();
  await settings.getByRole("option", { name: "Personalizzata" }).click();
  await dialog.getByLabel("Nome della categoria personalizzata").fill("Ticket");
  await dialog.getByRole("button", { name: "Salva regola" }).click();
  await expect(settings.locator(".rule-card", { hasText: "Ticket" })).toBeVisible();

  const page = await openTooltip(desktop.app);
  await captureTexts(desktop.app, page, ["TICKET-42 printer jammed", "unmatched note"]);
  const ticketTab = tooltip(page).getByRole("tab", { name: /Ticket/ });
  await expect(ticketTab).toBeVisible();
  await ticketTab.click();
  await expect(tooltip(page).locator(".clipboard-item", { hasText: "TICKET-42 printer jammed" })).toBeVisible();
  await expect(tooltip(page).locator(".clipboard-item", { hasText: "unmatched note" })).toHaveCount(0);

  await settings.locator(".rule-card", { hasText: "Ticket" }).locator(".rule-actions button").last().click();
  await expect(settings.locator(".rule-card", { hasText: "Ticket" })).toHaveCount(0);
  await expect(ticketTab).toHaveCount(0);
});

test("history density configured in Settings persists when the Tooltip reopens", async () => {
  desktop = await launchDesktop();
  const settings = await openSettings(desktop.app);
  await settings
    .getByRole("radiogroup", { name: "Densità elenco" })
    .getByRole("radio", { name: "Compatta" })
    .click();
  const page = await openTooltip(desktop.app);
  await captureTexts(desktop.app, page, ["density round trip"]);
  await expect(tooltip(page).locator(".clipboard-item.density-compact")).toBeVisible();
  await page.keyboard.press("Escape");
  await openTooltip(desktop.app);
  await expect(tooltip(page).locator(".clipboard-item.density-compact")).toBeVisible();
});

test("Quick Settings drawer preferences persist into Desktop Settings", async () => {
  desktop = await launchDesktop();
  const page = await openTooltip(desktop.app);
  await tooltip(page).getByRole("button", { name: "Impostazioni rapide" }).click();
  const drawer = tooltip(page).getByRole("dialog", {
    name: "Impostazioni rapide",
  });
  await drawer.getByRole("radiogroup", { name: "Formato data" })
    .getByRole("radio", { name: "Assoluta" }).click();
  await drawer.getByRole("radiogroup", { name: "Dimensione Quick Armory" })
    .getByRole("radio", { name: "Grande" }).click();

  const settings = await openSettings(desktop.app);
  const expected = { dateFormat: "absolute", armorySize: "large" };
  await expect
    .poll(() =>
      settings.evaluate(async () =>
        window.clipboardDesktop.getSharedSettings(),
      ),
    )
    .toMatchObject(expected);

  await settings.reload();
  await expect(
    settings
      .getByRole("radiogroup", { name: "Formato data" })
      .getByRole("radio", { name: "Assoluta" }),
  ).toHaveAttribute("aria-checked", "true");
  await expect(
    settings
      .getByRole("radiogroup", { name: "Dimensione" })
      .getByRole("radio", { name: "Grande" }),
  ).toHaveAttribute("aria-checked", "true");
});

test("Armory placement configured in Settings centers the next HUD on screen", async () => {
  desktop = await launchDesktop();
  const settings = await openSettings(desktop.app);
  await settings
    .getByRole("combobox", { name: "Posizione", exact: true })
    .click();
  await settings.getByRole("option", { name: "Centro dello schermo" }).click();
  const armory = await openArmory(desktop.app);
  await expect(armory.locator(".quick-armory-app")).toBeVisible();
  const bounds = await overlayBounds(desktop.app, "armory");
  expect(bounds).not.toBeNull();
  const workArea = await desktop.app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea);
  expect(bounds!.x).toBe(Math.round(workArea.x + (workArea.width - bounds!.width) / 2));
  expect(bounds!.y).toBe(Math.round(workArea.y + (workArea.height - bounds!.height) / 2));
});

test("a recovery key unlocks the tray-locked profile and restores readable history", async () => {
  const recoveryKey = "desktop-e2e-recovery-key-known-only-to-this-test";
  const userData = await mkdtemp(join(tmpdir(), "kb-desktop-recovery-"));
  const crypto = new ProfileCryptoService({
    keyStore: new MemoryWindowsKeyStore(Buffer.from(E2E_KEY_STORE_KEY, "hex")),
  });
  await crypto.createEncryptedProfile({
    profileId: "recovery-profile",
    passphrase: "correct horse battery staple",
    recoveryKey,
  });
  const repository = new FileDesktopHistoryRepository({
    root: join(userData, "profile"),
    actorId: "desktop-app",
    cryptoProfile: crypto,
  });
  await repository.open();
  await repository.transact([{
    type: "add",
    item: {
      id: "recovered-clip",
      type: "text",
      content: "history recovered with key",
      timestamp: Date.now(),
      isPinned: false,
      source: "desktop",
    },
  }]);
  await repository.close();

  desktop = await launchDesktop(userData);
  const settings = await openSettings(desktop.app);
  await expect(settings.getByTestId("crypto-status")).toContainText("sbloccato");
  await clickTrayItem(desktop.app, "lock");
  await expect(settings.getByTestId("crypto-status")).toContainText("bloccato");
  await settings.getByLabel("Chiave di recupero").fill(recoveryKey);
  await settings.getByRole("button", { name: "Sblocca con chiave di recupero" }).click();
  await expect(settings.getByTestId("crypto-status")).toContainText("sbloccato");
  const page = await openTooltip(desktop.app);
  await expect(tooltip(page).locator(".clipboard-item", { hasText: "history recovered with key" })).toBeVisible();
});

test("the Tooltip date filter excludes old seeded clips while retaining recent clips", async () => {
  const userData = await mkdtemp(join(tmpdir(), "kb-desktop-date-"));
  const repository = new FileDesktopHistoryRepository({
    root: join(userData, "profile"),
    actorId: "desktop-app",
  });
  await repository.open();
  const now = Date.now();
  await repository.transact([
    {
      type: "add",
      item: {
        id: "older-than-week",
        type: "text",
        content: "archived dated clip",
        timestamp: now - 12 * 24 * 60 * 60 * 1000,
        isPinned: false,
        source: "desktop",
      },
    },
    {
      type: "add",
      item: {
        id: "within-week",
        type: "text",
        content: "recent dated clip",
        timestamp: now - 60 * 60 * 1000,
        isPinned: false,
        source: "desktop",
      },
    },
  ]);
  await repository.close();

  desktop = await launchDesktop(userData);
  const page = await openTooltip(desktop.app);
  await expect(tooltip(page).locator(".clipboard-item", { hasText: "archived dated clip" })).toBeVisible();
  await expect(tooltip(page).locator(".clipboard-item", { hasText: "recent dated clip" })).toBeVisible();
  await tooltip(page).getByRole("button", { name: "Filtri", exact: true }).click();
  const dateFilter = tooltip(page).getByLabel("Filtro data");
  await dateFilter.click();
  await page.getByRole("option", { name: "7 giorni" }).click();
  await expect(tooltip(page).locator(".clipboard-item", { hasText: "recent dated clip" })).toBeVisible();
  await expect(tooltip(page).locator(".clipboard-item", { hasText: "archived dated clip" })).toHaveCount(0);
});
