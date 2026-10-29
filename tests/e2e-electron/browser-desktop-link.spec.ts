import { existsSync } from "node:fs";
import { expect, test, type BrowserContext } from "@playwright/test";
import { encryptedProfile, launchDesktop, openTooltip, type DesktopApp } from "./electron-app";
import { EXTENSION_DIR, linkBrowser, pairBrowser } from "./browser-link";

/**
 * Plan Tasks 12–13 across real processes: the Chromium extension starts the
 * bundled native host, which authenticates to the running Electron app over
 * the local link; the browser pairs with the desktop (code + fingerprint
 * confirmation on both surfaces) and receives the encrypted profile's
 * session key, which desktop lock and revocation take away again.
 */

let desktop: DesktopApp | undefined;
let browser: BrowserContext | undefined;

test.afterEach(async () => {
  await browser?.close();
  await desktop?.close();
  browser = undefined;
  desktop = undefined;
});

test.beforeEach(() => {
  test.skip(process.platform !== "linux", "user-data-dir host lookup is Linux-specific");
  test.skip(!existsSync(EXTENSION_DIR), "build the extension first (npm run build:extension:chrome)");
});

test("the extension reaches the running desktop through the native host", async () => {
  desktop = await launchDesktop();
  const linked = await linkBrowser(desktop);
  browser = linked.context;
  await expect
    .poll(linked.nativeStatus, { timeout: 30_000 })
    .toEqual({ sync: "live", desktop: "live", mailbox: "available", profile: "plain" });
  // The desktop sees the authenticated session too (live sync-status event).
  const tooltipPage = await openTooltip(desktop.app);
  await expect(tooltipPage.getByTestId("tooltip-sync-status")).toHaveText("Sincronizzazione attiva");

  // Electron quits: the host reports offline with the mailbox as fallback.
  await desktop.app.evaluate(({ app }) => app.quit());
  await expect
    .poll(linked.nativeStatus, { timeout: 30_000 })
    .toEqual({ sync: "offline", desktop: "offline", mailbox: "available", profile: "plain" });
});

test("pairs with confirmation on both surfaces and hands off the encrypted profile key", async () => {
  desktop = await launchDesktop(await encryptedProfile());
  const linked = await linkBrowser(desktop);
  browser = linked.context;
  await expect.poll(linked.nativeStatus, { timeout: 30_000 }).toMatchObject({ sync: "live", profile: "encrypted" });

  const settings = await pairBrowser(desktop, linked);
  await expect(linked.page.getByText("Sessione cifrata sbloccata")).toBeVisible({ timeout: 15_000 });
  await expect(settings.getByRole("button", { name: "Revoca Chrome" })).toBeVisible();

  // Desktop lock ends the browser session; unlocking hands the key off again.
  await settings.getByRole("button", { name: "Blocca ora" }).click();
  await expect.poll(async () => (await linked.pairingState()).session, { timeout: 15_000 }).toBe("none");
  await settings.getByLabel("Passphrase", { exact: true }).fill("correct horse battery staple");
  await settings.getByRole("button", { name: "Sblocca", exact: true }).click();
  await expect.poll(async () => (await linked.pairingState()).session, { timeout: 15_000 }).toBe("open");

  // Revoking on the desktop ends it too.
  settings.once("dialog", (dialog) => void dialog.accept());
  await settings.getByRole("button", { name: "Revoca Chrome" }).click();
  await expect.poll(async () => (await linked.pairingState()).session, { timeout: 15_000 }).toBe("none");
});
