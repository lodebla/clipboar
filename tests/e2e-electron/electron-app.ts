import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _electron as electron,
  expect,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import electronBinary from "electron";
import { ProfileCryptoService } from "../../src-electron/crypto/profile-crypto";
import { MemoryWindowsKeyStore } from "../../src-electron/crypto/windows-key-store";
import { FileDesktopHistoryRepository } from "../../src-electron/repository/desktop-history-repository";
import { ELECTRON_APP_DIR } from "./paths";

export { ELECTRON_APP_DIR, REPO_ROOT } from "./paths";

export interface DesktopApp {
  app: ElectronApplication;
  userData: string;
  close(): Promise<void>;
}

/** Shape of the harness object electron-main installs on `globalThis`. */
interface E2EHarness {
  runtime: {
    openTooltip(): Promise<void>;
    openArmory(): Promise<void>;
    toggleOverlay(surface: "tooltip" | "quick-armory"): Promise<void>;
    openSettings(): void;
    trayMenu(): Array<{ id?: string; label?: string; enabled?: boolean; click?: () => void }>;
  };
  target: {
    injections: Array<{ windowId: string; clipboardText: string }>;
    reactivations: string[];
    setTargetAvailable(available: boolean): void;
    setReadiness(state: "starting" | "ready" | "unavailable"): void;
  };
}

type HarnessGlobal = typeof globalThis & { __clipboardDesktopE2E: E2EHarness };
type OverlayRoute = "tooltip" | "armory";

/** Fixed DPAPI stand-in key shared by the harness and test-side profile seeding. */
export const E2E_KEY_STORE_KEY = "7".repeat(64);

export async function launchDesktop(userData?: string, env: Record<string, string> = {}): Promise<DesktopApp> {
  const dataDir = userData ?? (await mkdtemp(join(tmpdir(), "kb-desktop-e2e-")));
  const app = await electron.launch({
    // The bundled chrome-sandbox lacks setuid permissions in unprivileged Linux CI.
    args: ["--no-sandbox", ELECTRON_APP_DIR],
    env: {
      ...process.env,
      CLIPBOARD_DESKTOP_E2E: "1",
      CLIPBOARD_DESKTOP_USER_DATA: dataDir,
      CLIPBOARD_DESKTOP_E2E_KEY: E2E_KEY_STORE_KEY,
      // Endpoint descriptor, link secret, and socket stay inside this run.
      CLIPBOARD_NATIVE_HOST_CONFIG_DIR: join(dataDir, "native-host"),
      ...env,
    },
  });
  return {
    app,
    userData: dataDir,
    async close() {
      await app.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

export async function overlayPage(
  app: ElectronApplication,
  route: OverlayRoute,
): Promise<Page> {
  await expect
    .poll(() => app.windows().some((page) => page.url().includes(`#/${route}`)), {
      // Window registration trails runtime start on a loaded (shared gate) machine.
      timeout: 30_000,
    })
    .toBe(true);
  return app.windows().find((page) => page.url().includes(`#/${route}`))!;
}

export async function openTooltip(app: ElectronApplication): Promise<Page> {
  const page = await overlayPage(app, "tooltip");
  await app.evaluate(() =>
    (globalThis as HarnessGlobal).__clipboardDesktopE2E.runtime.openTooltip(),
  );
  await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(true);
  return page;
}

export async function openArmory(app: ElectronApplication): Promise<Page> {
  const page = await overlayPage(app, "armory");
  await app.evaluate(() =>
    (globalThis as HarnessGlobal).__clipboardDesktopE2E.runtime.openArmory(),
  );
  await expect.poll(() => isOverlayVisible(app, "armory")).toBe(true);
  return page;
}

/** Opens the tray-first Settings window through the runtime. */
export async function openSettings(app: ElectronApplication): Promise<Page> {
  await app.evaluate(() =>
    (globalThis as HarnessGlobal).__clipboardDesktopE2E.runtime.openSettings(),
  );
  await expect
    .poll(() => app.windows().some((page) => page.url().endsWith("#/desktop-settings")))
    .toBe(true);
  return app.windows().find((page) => page.url().endsWith("#/desktop-settings"))!;
}

export function isOverlayVisible(
  app: ElectronApplication,
  route: OverlayRoute,
): Promise<boolean> {
  return app.evaluate(({ BrowserWindow }, hash) => {
    const window = BrowserWindow.getAllWindows().find((candidate) =>
      candidate.webContents.getURL().includes(hash),
    );
    return Boolean(window?.isVisible());
  }, `#/${route}`);
}

export function overlayBounds(app: ElectronApplication, route: OverlayRoute) {
  return app.evaluate(({ BrowserWindow }, hash) => {
    const window = BrowserWindow.getAllWindows().find((candidate) =>
      candidate.webContents.getURL().includes(hash),
    );
    return window?.getBounds() ?? null;
  }, `#/${route}`);
}

/** Moves real OS focus away from the overlay (a genuine blur). */
export function blurOverlay(app: ElectronApplication, route: OverlayRoute) {
  return app.evaluate(({ BrowserWindow }, hash) => {
    BrowserWindow.getAllWindows()
      .find((candidate) => candidate.webContents.getURL().includes(hash))
      ?.blur();
  }, `#/${route}`);
}

export function injections(app: ElectronApplication) {
  return app.evaluate(
    () => (globalThis as HarnessGlobal).__clipboardDesktopE2E.target.injections,
  );
}

export function reactivations(app: ElectronApplication) {
  return app.evaluate(
    () => (globalThis as HarnessGlobal).__clipboardDesktopE2E.target.reactivations,
  );
}

export function setTargetAvailable(app: ElectronApplication, available: boolean) {
  return app.evaluate(
    (_electron, value) =>
      (globalThis as HarnessGlobal).__clipboardDesktopE2E.target.setTargetAvailable(value),
    available,
  );
}

export function setTargetReadiness(app: ElectronApplication, state: "starting" | "ready" | "unavailable") {
  return app.evaluate((_electron, value) =>
    (globalThis as HarnessGlobal).__clipboardDesktopE2E.target.setReadiness(value), state);
}

export function toggleOverlayShortcut(app: ElectronApplication, surface: "tooltip" | "quick-armory") {
  return app.evaluate((_electron, value) =>
    (globalThis as HarnessGlobal).__clipboardDesktopE2E.runtime.toggleOverlay(value), surface);
}

export function writeClipboardText(app: ElectronApplication, text: string) {
  return app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text);
}

export function readClipboardText(app: ElectronApplication) {
  return app.evaluate(({ clipboard }) => clipboard.readText());
}

/** Writes a solid-colour square (BGRA bitmap) as the system clipboard image. */
export function writeClipboardImage(app: ElectronApplication, size = 64) {
  return app.evaluate(({ clipboard, nativeImage }, side) => {
    const pixels = Buffer.alloc(side * side * 4);
    for (let offset = 0; offset < pixels.length; offset += 4) {
      pixels[offset + 2] = 255; // red
      pixels[offset + 3] = 255; // opaque
    }
    clipboard.writeImage(nativeImage.createFromBitmap(pixels, { width: side, height: side }));
  }, size);
}

/** Locator root inside the Tooltip shadow DOM (Playwright pierces open roots). */
export function tooltip(page: Page) {
  return page.locator("#clipboard-manager-tooltip");
}

/**
 * Copies each text through the system clipboard and waits until the watcher
 * captured it and the open Tooltip refreshed (live history invalidation).
 */
export async function captureTexts(
  app: ElectronApplication,
  page: Page,
  texts: readonly string[],
): Promise<void> {
  for (const text of texts) {
    await writeClipboardText(app, text);
    await expect(
      tooltip(page).locator(".clipboard-item", { hasText: text }).first(),
    ).toBeVisible({ timeout: 15_000 });
  }
}

export interface TrayEntry {
  id: string;
  label: string;
  enabled: boolean;
}

/** The menu installed on the real tray (separators omitted). */
export function trayMenu(app: ElectronApplication): Promise<TrayEntry[]> {
  return app.evaluate(() =>
    (globalThis as HarnessGlobal).__clipboardDesktopE2E.runtime
      .trayMenu()
      .filter((item) => item.id !== undefined)
      .map((item) => ({ id: item.id!, label: item.label ?? "", enabled: item.enabled !== false })),
  );
}

/** Invokes a tray item's own click handler, as a native menu click would. */
export function clickTrayItem(app: ElectronApplication, id: string): Promise<void> {
  return app.evaluate((_electron, itemId) => {
    const item = (globalThis as HarnessGlobal).__clipboardDesktopE2E.runtime
      .trayMenu()
      .find((entry) => entry.id === itemId);
    if (!item?.click) throw new Error(`tray item ${itemId} is not clickable`);
    item.click();
  }, id);
}

/** Seeds an encrypted profile the harness key store auto-unlocks. */
export async function encryptedProfile(): Promise<string> {
  const userData = await mkdtemp(join(tmpdir(), "kb-desktop-settings-"));
  const crypto = new ProfileCryptoService({
    keyStore: new MemoryWindowsKeyStore(Buffer.from(E2E_KEY_STORE_KEY, "hex")),
  });
  await crypto.createEncryptedProfile({
    profileId: "settings-profile",
    passphrase: "correct horse battery staple",
  });
  const repository = new FileDesktopHistoryRepository({
    root: join(userData, "profile"),
    actorId: "desktop-app",
    cryptoProfile: crypto,
  });
  await repository.open();
  await repository.close();
  return userData;
}
