import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  captureTexts,
  clickTrayItem,
  encryptedProfile,
  launchDesktop,
  openSettings,
  openTooltip,
  tooltip,
  trayMenu,
  type DesktopApp,
} from "./electron-app";

/**
 * Desktop Settings/Diagnostics and tray-first lifecycle (plan Task 10) on the
 * real Electron runtime: settings round-trip to the overlays, shortcut
 * conflicts are rejected, startup preference persists, Quick Slots are
 * managed, diagnostics export carries no clipboard content, history can be
 * cleared, and the profile can be locked and unlocked from Settings.
 */

let desktop: DesktopApp;

test.afterEach(async () => {
  await desktop?.close();
});

test("starts tray-first and applies Settings changes to the Tooltip", async () => {
  desktop = await launchDesktop();
  const { app } = desktop;
  // No visible window at startup: only hidden overlays exist.
  await expect
    .poll(() =>
      app.evaluate(
        ({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().filter((window) => window.isVisible())
            .length,
      ),
    )
    .toBe(0);

  const settings = await openSettings(app);
  await expect(
    settings.getByRole("heading", { name: "Impostazioni desktop" }),
  ).toBeVisible();
  const nord = settings.getByRole("radio", { name: "Tema Nord", exact: true });
  await nord.click();
  await expect(nord).toHaveAttribute("aria-checked", "true");

  const page = await openTooltip(app);
  await expect(tooltip(page)).toHaveAttribute("data-theme", "nord");

  // Closing Settings keeps the tray app running.
  await settings.close();
  await expect.poll(() => app.evaluate(() => true)).toBe(true);
});

test("shared display preferences persist through Desktop Settings reloads", async () => {
  desktop = await launchDesktop();
  const settings = await openSettings(desktop.app);
  const dateFormat = settings.getByRole("radiogroup", { name: "Formato data" });
  const armorySize = settings.getByRole("radiogroup", { name: "Dimensione" });
  const showAbsolute = settings.getByLabel(
    "Mostra anche la data assoluta nella vista dettagliata",
  );
  const linkPreviews = settings.getByLabel("Anteprime dei link");

  await dateFormat.getByRole("radio", { name: "Assoluta" }).click();
  await expect(showAbsolute).toBeDisabled();
  await dateFormat.getByRole("radio", { name: "Relativa" }).click();
  await showAbsolute.click();
  await armorySize.getByRole("radio", { name: "Grande" }).click();
  await linkPreviews.click();

  const expected = {
    armorySize: "large",
    dateFormat: "relative",
    showAbsoluteDateInDetail: false,
    linkPreviews: true,
  };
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
      .getByRole("radio", { name: "Relativa" }),
  ).toHaveAttribute("aria-checked", "true");
  await expect(
    settings
      .getByRole("radiogroup", { name: "Dimensione" })
      .getByRole("radio", { name: "Grande" }),
  ).toHaveAttribute("aria-checked", "true");
  await expect(
    settings.getByLabel(
      "Mostra anche la data assoluta nella vista dettagliata",
    ),
  ).not.toBeChecked();
  await expect(settings.getByLabel("Anteprime dei link")).toBeChecked();
  await expect
    .poll(() =>
      settings.evaluate(async () =>
        window.clipboardDesktop.getSharedSettings(),
      ),
    )
    .toMatchObject(expected);
});

test("rejects a conflicting shortcut and persists the startup preference", async () => {
  desktop = await launchDesktop();
  const settings = await openSettings(desktop.app);
  const previous = await settings.evaluate(() =>
    window.clipboardDesktop.getDesktopSettings(),
  );
  const tooltipShortcut = previous.shortcuts.toggleTooltip;
  await settings
    .getByRole("button", {
      name: "Modifica scorciatoia: Apri/chiudi Quick Armory",
      exact: true,
    })
    .click();
  const armory = settings.getByRole("textbox", {
    name: "Scorciatoia: Apri/chiudi Quick Armory",
    exact: true,
  });
  await armory.press("Control+Shift+V");
  await expect(
    settings.locator(".shortcut-recorder [role=alert]"),
  ).toContainText("già usata");
  await armory.press("Escape");
  const stored = await settings.evaluate(() =>
    window.clipboardDesktop.getDesktopSettings(),
  );
  expect(stored.shortcuts.toggleArmory).toBe(previous.shortcuts.toggleArmory);
  expect(stored.shortcuts.toggleArmory).not.toBe(tooltipShortcut);

  await settings.getByLabel("Avvia all'accesso a Windows").click();
  await expect
    .poll(async () => {
      try {
        const file = join(desktop.userData, "settings", "desktop.json");
        return JSON.parse(await readFile(file, "utf8")).launchAtLogin;
      } catch {
        return undefined; // written on the first change
      }
    })
    .toBe(false);
});

test("manages Quick Slots, clears history, and exports redacted diagnostics", async () => {
  desktop = await launchDesktop();
  const page = await openTooltip(desktop.app);
  await captureTexts(desktop.app, page, ["slot candidate", "very secret clip"]);

  const settings = await openSettings(desktop.app);
  await settings.getByRole("combobox", { name: "Assegna allo slot 3" }).click();
  // The picker searches the whole history, not only the first page.
  await settings
    .getByRole("searchbox", { name: "Cerca nella cronologia" })
    .fill("candidate");
  await expect(settings.getByRole("option")).toHaveCount(1);
  await settings.getByRole("option", { name: /slot candidate/ }).click();
  await expect(settings.locator('[data-slot="3"]')).toContainText(
    "slot candidate",
  );
  await settings.getByRole("button", { name: "Libera slot 3" }).click();
  await expect(settings.locator('[data-slot="3"]')).toContainText("Libero");

  const exported = await settings.evaluate(() =>
    window.clipboardDesktop.exportDiagnostics(),
  );
  expect(exported).not.toContain("very secret clip");
  expect(exported).not.toContain("slot candidate");
  expect(JSON.parse(exported)).toMatchObject({ watcher: { running: true } });
  await expect(settings.getByTestId("watcher-status")).toContainText("attiva");

  settings.once("dialog", (dialog) => void dialog.accept());
  await settings.getByRole("button", { name: "Svuota cronologia" }).click();
  await expect(settings.getByTestId("settings-notice")).toContainText(
    "Cronologia svuotata",
  );
  await openTooltip(desktop.app);
  await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(0);

  await settings.bringToFront();
  await settings.getByTestId("settings-undo-clear").click();
  await expect(settings.getByTestId("settings-notice")).toContainText(
    "Cronologia ripristinata",
  );
  await openTooltip(desktop.app);
  await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(2);
});

const label = async (app: DesktopApp["app"], id: string) =>
  (await trayMenu(app)).find((entry) => entry.id === id);

test("tray pauses capture, locks, reports sync, and quits; state survives a restart", async () => {
  const userData = await encryptedProfile();
  const first = await launchDesktop(userData);
  const app = first.app;
  await expect
    .poll(async () => (await trayMenu(app)).map((entry) => entry.id))
    .toEqual([
      "tooltip",
      "armory",
      "watcher",
      "sync",
      "lock",
      "settings",
      "quit",
    ]);
  expect(await label(app, "sync")).toMatchObject({
    label: "Sync: offline",
    enabled: false,
  });

  await clickTrayItem(app, "watcher");
  await expect
    .poll(async () => (await label(app, "watcher"))?.label)
    .toBe("Riprendi cattura");
  await app.evaluate(({ clipboard }) =>
    clipboard.writeText("captured while paused"),
  );

  await clickTrayItem(app, "lock");
  await expect
    .poll(async () => await label(app, "lock"))
    .toMatchObject({ label: "Profilo bloccato", enabled: false });

  const exited = app.waitForEvent("close");
  await clickTrayItem(app, "quit").catch(() => undefined); // the process may exit first
  await exited;

  desktop = await launchDesktop(userData);
  const restarted = desktop.app;
  // Pause persisted; the key store unlocks the profile again at startup.
  await expect
    .poll(async () => (await label(restarted, "watcher"))?.label)
    .toBe("Riprendi cattura");
  await expect
    .poll(async () => (await label(restarted, "lock"))?.label)
    .toBe("Blocca profilo");
  const page = await openTooltip(restarted);
  await expect(
    tooltip(page).locator(".clipboard-item", {
      hasText: "captured while paused",
    }),
  ).toHaveCount(0);

  await clickTrayItem(restarted, "watcher");
  await expect
    .poll(async () => (await label(restarted, "watcher"))?.label)
    .toBe("Metti in pausa la cattura");
  await captureTexts(restarted, page, ["captured after resume"]);
});

test("locks and unlocks the encrypted profile from Settings", async () => {
  desktop = await launchDesktop(await encryptedProfile());
  const settings = await openSettings(desktop.app);
  await expect(settings.getByTestId("crypto-status")).toContainText(
    "sbloccato",
  );
  await settings.getByRole("button", { name: "Blocca ora" }).click();
  await expect(settings.getByTestId("crypto-status")).toContainText("bloccato");
  await expect(settings.getByTestId("settings-error")).toContainText(
    "Il profilo è bloccato",
  );

  await settings
    .getByLabel("Passphrase", { exact: true })
    .fill("correct horse battery staple");
  await settings.getByRole("button", { name: "Sblocca", exact: true }).click();
  await expect(settings.getByTestId("crypto-status")).toContainText(
    "sbloccato",
  );
  await expect(
    settings.getByRole("heading", { name: "Cronologia" }),
  ).toBeVisible();
});
