import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { Key } from "webdriverio";
import { launchDesktop, type DesktopApp } from "./desktop-app";
import { seedEncryptedProfile, type EncryptedProfileOptions } from "./seed-profile";
import {
  captureTexts,
  clickTrayItem,
  openSettings,
  openTooltip,
  type TauriWindow,
} from "./windows";

let desktop: DesktopApp | undefined;

async function waitForDesktopSettings(window: TauriWindow): Promise<void> {
  await expect.poll(() => window.count('section[aria-labelledby="settings-history"]')).toBe(1);
}

async function seededEncryptedDesktop(
  options: EncryptedProfileOptions,
): Promise<DesktopApp> {
  const userData = await mkdtemp(join(tmpdir(), "kb-desktop-settings-"));
  try {
    await seedEncryptedProfile(userData, options);
    return await launchDesktop(userData);
  } catch (error) {
    await rm(userData, { recursive: true, force: true });
    throw error;
  }
}

async function trayEntry(app: DesktopApp, id: string) {
  return (await app.control.trayMenu()).find((entry) => entry.id === id);
}

async function visiblePrimaryWindows(app: DesktopApp): Promise<string[]> {
  const windows = await Promise.all([
    app.control.windowInfo("tooltip"),
    app.control.windowInfo("armory"),
    app.control.windowInfo("settings"),
    app.control.windowInfo("first-run"),
    app.control.windowInfo("ocr-runtime"),
  ]);
  return windows.filter((window) => window.visible).map((window) => window.url ?? "");
}

test.afterEach(async () => {
  await desktop?.close();
  desktop = undefined;
});

test("starts tray-first and applies Settings changes to the Tooltip", async () => {
  desktop = await launchDesktop();
  // No visible window at startup: only hidden overlays exist.
  await expect.poll(() => visiblePrimaryWindows(desktop!)).toHaveLength(0);

  const settings = await openSettings(desktop);
  await waitForDesktopSettings(settings);
  const nord = await settings.role("radio", "Tema Nord", { exact: true });
  await nord.click();
  await expect.poll(() => nord.getAttribute("aria-checked")).toBe("true");

  const page = await openTooltip(desktop);
  const tooltipTheme = await page.find("#clipboard-manager-tooltip");
  await expect.poll(() => tooltipTheme.getAttribute("data-theme")).toBe("nord");

  // Closing Settings keeps the tray app running.
  await settings.activate();
  await desktop.driver.closeWindow();
  await expect.poll(() => desktop!.control.trayMenu()).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: "settings" })]),
  );
});

test("shared display preferences persist through Desktop Settings reloads", async () => {
  desktop = await launchDesktop();
  const settings = await openSettings(desktop);
  await waitForDesktopSettings(settings);
  const dateFormat = await settings.role("radiogroup", "Formato data");
  const armorySize = await settings.role("radiogroup", "Dimensione");
  const showAbsolute = await settings.label("Mostra anche la data assoluta nella vista dettagliata");
  const linkPreviews = await settings.label("Anteprime dei link");

  await (await settings.role("radio", "Assoluta", { within: dateFormat })).click();
  await expect.poll(() => showAbsolute.isEnabled()).toBe(false);
  await (await settings.role("radio", "Relativa", { within: dateFormat })).click();
  await showAbsolute.click();
  await (await settings.role("radio", "Grande", { within: armorySize })).click();
  await linkPreviews.click();

  const expected = {
    armorySize: "large",
    dateFormat: "relative",
    showAbsoluteDateInDetail: false,
    linkPreviews: true,
  };
  await expect.poll(() => settings.execute(async () => window.clipboardDesktop.getSharedSettings())).toMatchObject(expected);

  await settings.reload();
  await waitForDesktopSettings(settings);
  const relative = await settings.role("radio", "Relativa", { within: await settings.role("radiogroup", "Formato data") });
  const large = await settings.role("radio", "Grande", { within: await settings.role("radiogroup", "Dimensione") });
  await expect.poll(() => relative.getAttribute("aria-checked")).toBe("true");
  await expect.poll(() => large.getAttribute("aria-checked")).toBe("true");
  await expect.poll(() => (settings.label("Mostra anche la data assoluta nella vista dettagliata")).then((checkbox) => checkbox.isSelected())).toBe(false);
  await expect.poll(() => (settings.label("Anteprime dei link")).then((checkbox) => checkbox.isSelected())).toBe(true);
  await expect.poll(() => settings.execute(async () => window.clipboardDesktop.getSharedSettings())).toMatchObject(expected);
});

test("rejects a conflicting shortcut and persists the startup preference", async () => {
  desktop = await launchDesktop();
  const settings = await openSettings(desktop);
  await waitForDesktopSettings(settings);
  const previous = await settings.execute(() => window.clipboardDesktop.getDesktopSettings());
  const tooltipShortcut = previous.shortcuts.toggleTooltip;
  await (await settings.role("button", "Modifica scorciatoia: Apri/chiudi Quick Armory", { exact: true })).click();
  const armory = await settings.role("textbox", "Scorciatoia: Apri/chiudi Quick Armory", { exact: true });
  await armory.click();
  await settings.app.driver.keys([Key.Ctrl, Key.Shift, "v"]);
  const shortcutAlert = await settings.find(".shortcut-recorder [role=alert]");
  await expect.poll(() => settings.innerText(shortcutAlert)).toContain("già usata");
  await settings.press("Escape");
  const stored = await settings.execute(() => window.clipboardDesktop.getDesktopSettings());
  expect(stored.shortcuts.toggleArmory).toBe(previous.shortcuts.toggleArmory);
  expect(stored.shortcuts.toggleArmory).not.toBe(tooltipShortcut);

  await (await settings.label("Avvia all'accesso a Windows")).click();
  await expect
    .poll(async () => {
      try {
        const file = join(desktop!.userData, "settings", "desktop.json");
        return JSON.parse(await readFile(file, "utf8")).launchAtLogin;
      } catch {
        return undefined; // written on the first change
      }
    })
    .toBe(false);
});

test("manages Quick Slots, clears history, and exports redacted diagnostics", async () => {
  desktop = await launchDesktop();
  const page = await openTooltip(desktop);
  await captureTexts(desktop, page, ["slot candidate", "very secret clip"]);

  const settings = await openSettings(desktop);
  await waitForDesktopSettings(settings);
  await (await settings.role("combobox", "Assegna allo slot 3")).click();
  // The picker searches the whole history, not only the first page.
  await (await settings.role("searchbox", "Cerca nella cronologia")).setValue("candidate");
  await expect.poll(() => settings.count('[role="option"]')).toBe(1);
  await (await settings.role("option", /slot candidate/)).click();
  const slot = await settings.find('[data-slot="3"]');
  await expect.poll(() => settings.innerText(slot)).toContain("slot candidate");
  await (await settings.role("button", "Libera slot 3")).click();
  await expect.poll(() => settings.innerText(slot)).toContain("Libero");

  const exported = await settings.execute(() => window.clipboardDesktop.exportDiagnostics());
  expect(exported).not.toContain("very secret clip");
  expect(exported).not.toContain("slot candidate");
  expect(JSON.parse(exported)).toMatchObject({ watcher: { running: true } });

  // Declining the native confirmation keeps the history.
  await settings.clickAndConfirm(await settings.role("button", "Svuota cronologia"), "cancel");
  await openTooltip(desktop);
  await expect.poll(() => page.count(".clipboard-item")).toBe(2);
  await settings.activate();
  await settings.clickAndConfirm(await settings.role("button", "Svuota cronologia"));
  const notice = () => settings.execute(() => document.querySelector<HTMLElement>('[data-testid="settings-notice"]')?.innerText ?? "");
  await expect.poll(notice).toContain("Cronologia svuotata");
  await openTooltip(desktop);
  await expect.poll(() => page.count(".clipboard-item")).toBe(0);

  await settings.activate();
  await (await settings.testId("settings-undo-clear")).click();
  await expect.poll(notice).toContain("Cronologia ripristinata");
  await openTooltip(desktop);
  await expect.poll(() => page.count(".clipboard-item")).toBe(2);
});

test("tray pauses capture, locks, reports sync, and quits; state survives a restart", async () => {
  desktop = await seededEncryptedDesktop({
    profileId: "settings-profile",
    passphrase: "correct horse battery staple",
  });
  const userData = desktop.userData;
  await expect.poll(async () => (await desktop!.control.trayMenu()).map((entry) => entry.id)).toEqual([
    "tooltip",
    "armory",
    "watcher",
    "sync",
    "lock",
    "settings",
    "quit",
  ]);
  await expect.poll(() => trayEntry(desktop!, "sync")).toMatchObject({
    label: "Sync: offline",
    enabled: false,
  });

  await clickTrayItem(desktop, "watcher");
  await expect.poll(async () => (await trayEntry(desktop!, "watcher"))?.label).toBe("Riprendi cattura");
  await desktop.control.writeClipboardText("captured while paused");

  await clickTrayItem(desktop, "lock");
  await expect.poll(() => trayEntry(desktop!, "lock")).toMatchObject({
    label: "Profilo bloccato",
    enabled: false,
  });

  const { pid } = await desktop.status();
  await clickTrayItem(desktop, "quit").catch(() => undefined); // the process may exit first
  await expect.poll(() => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  }, { timeout: 30_000 }).toBe(false);
  await desktop.stop();

  desktop = await launchDesktop(userData);
  // Pause persisted; the key store unlocks the profile again at startup.
  await expect.poll(async () => (await trayEntry(desktop!, "watcher"))?.label).toBe("Riprendi cattura");
  await expect.poll(async () => (await trayEntry(desktop!, "lock"))?.label).toBe("Blocca profilo");
  const page = await openTooltip(desktop);
  await expect.poll(() => page.matching(".clipboard-item", "captured while paused")).toHaveLength(0);

  await clickTrayItem(desktop, "watcher");
  await expect.poll(async () => (await trayEntry(desktop!, "watcher"))?.label).toBe("Metti in pausa la cattura");
  await captureTexts(desktop, page, ["captured after resume"]);
});

test("locks and unlocks the encrypted profile from Settings", async () => {
  desktop = await seededEncryptedDesktop({
    profileId: "settings-profile",
    passphrase: "correct horse battery staple",
  });
  const settings = await openSettings(desktop);
  await expect.poll(async () => settings.innerText(await settings.testId("crypto-status"))).toContain("sbloccato");
  await (await settings.role("button", "Blocca ora")).click();
  await expect.poll(async () => settings.innerText(await settings.testId("crypto-status"))).toMatch(/\bbloccato\b/);
  await expect.poll(async () => settings.innerText(await settings.testId("settings-error"))).toContain("Il profilo è bloccato");

  await (await settings.label("Passphrase", { exact: true })).setValue("correct horse battery staple");
  await (await settings.role("button", "Sblocca", { exact: true })).click();
  await expect.poll(async () => settings.innerText(await settings.testId("crypto-status"))).toContain("sbloccato");
  await waitForDesktopSettings(settings);
});
