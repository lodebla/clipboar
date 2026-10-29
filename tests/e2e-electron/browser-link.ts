import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, expect, type BrowserContext, type Page } from "@playwright/test";
import { NATIVE_HOST_NAME } from "../../src/shared/native-protocol";
import { openSettings, REPO_ROOT, type DesktopApp } from "./electron-app";

/**
 * Chromium with the built extension whose native host (bundled, per test)
 * reaches a running Electron app: the real extension ↔ host ↔ desktop path.
 * Chromium on Linux reads user-level hosts from <user-data-dir>/NativeMessagingHosts;
 * browsers start hosts without our environment, so a wrapper script points
 * the host at this run's config directory.
 */

export const EXTENSION_DIR = join(REPO_ROOT, "dist", "bex-chrome");

export interface LinkedBrowser {
  context: BrowserContext;
  /** The extension popup page (runtime messages are sent from here). */
  page: Page;
  nativeStatus(): Promise<unknown>;
  pairingState(): Promise<{ status: string; session: string }>;
  /** Items in the extension's History v2 storage: id, content, pin. */
  items(): Promise<Array<{ id: string; content: string; isPinned: boolean }>>;
  send(message: unknown): Promise<unknown>;
}

export async function linkBrowser(app: DesktopApp, profileDir = join(app.userData, "chromium")): Promise<LinkedBrowser> {
  const configDir = join(app.userData, "native-host");
  await expect.poll(() => existsSync(join(configDir, "desktop-endpoint.json"))).toBe(true);
  const hostDir = join(app.userData, "host");
  // Keep the ESM build script outside Playwright's CommonJS transform.
  execFileSync(process.execPath, [join(REPO_ROOT, "scripts", "build-native-host.mjs"), "--outdir", hostDir]);
  const executable = join(hostDir, `clipboard-manager-host${process.platform === "win32" ? ".exe" : ""}`);
  const wrapper = join(hostDir, "host-e2e.sh");
  await writeFile(
    wrapper,
    `#!/bin/sh\nCLIPBOARD_NATIVE_HOST_CONFIG_DIR='${configDir}' exec '${executable}' "$@"\n`,
  );
  await chmod(wrapper, 0o755);

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    args: [
      `--disable-extensions-except=${EXTENSION_DIR}`,
      `--load-extension=${EXTENSION_DIR}`,
      "--no-first-run",
      "--start-minimized",
      "--window-position=-32000,-32000",
    ],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extensionId = new URL(worker.url()).host;
  await mkdir(join(profileDir, "NativeMessagingHosts"), { recursive: true });
  await writeFile(
    join(profileDir, "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
    JSON.stringify({
      name: NATIVE_HOST_NAME,
      description: "ClipBoard Manager native messaging relay",
      path: wrapper,
      type: "stdio",
      allowed_origins: [`chrome-extension://${extensionId}/`],
    }),
  );
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/www/index.html`);
  const send = (message: unknown) => page.evaluate((body) => chrome.runtime.sendMessage(body), message);
  return {
    context,
    page,
    send,
    nativeStatus: async () => ((await send({ type: "clipboard:get-native-status" })) as { status: unknown }).status,
    pairingState: async () =>
      ((await send({ type: "clipboard:native-pairing-state" })) as { state: { status: string; session: string } }).state,
    items: () =>
      page.evaluate(async () => {
        const catalog = (await chrome.storage.local.get("history:v2:catalog"))["history:v2:catalog"] as
          | { entries: Array<{ id: string; isPinned: boolean }> }
          | undefined;
        const entries = catalog?.entries ?? [];
        const payloads = await chrome.storage.local.get(entries.map(({ id }) => `history:v2:payload:${id}`));
        return entries.map(({ id, isPinned }) => ({
          id,
          isPinned,
          content: (payloads[`history:v2:payload:${id}`] as { content: string } | undefined)?.content ?? "",
        }));
      }),
  };
}

/** The full two-surface pairing: code shown on the desktop, fingerprints confirmed on both. */
export async function pairBrowser(app: DesktopApp, browser: LinkedBrowser, label = "Chrome"): Promise<Page> {
  const settings = await openSettings(app.app);
  await settings.getByRole("button", { name: "Associa un browser" }).click();
  const code = (await settings.getByTestId("pairing-code").innerText()).trim();
  const { page } = browser;
  await page.getByRole("button", { name: "Impostazioni", exact: true }).click();
  await page.getByTestId("pairing-code-input").fill(code);
  await page.getByRole("button", { name: "Associa browser al desktop" }).click();
  const browserFingerprint = (await page.getByTestId("browser-fingerprint").innerText()).trim();
  await expect(settings.getByTestId("pairing-pending-fingerprint")).toContainText(browserFingerprint);
  await settings.getByRole("button", { name: `Approva ${label}` }).click();
  const desktopFingerprint = (await settings.getByTestId("desktop-fingerprint").innerText()).trim();
  await expect(page.getByTestId("desktop-fingerprint")).toHaveText(desktopFingerprint, { timeout: 15_000 });
  await page.getByRole("button", { name: "Conferma impronta desktop" }).click();
  return settings;
}
