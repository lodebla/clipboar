import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchDesktop, type DesktopApp } from "./desktop-app";
import { seedEncryptedProfile } from "./seed-profile";
import { openTooltip } from "./windows";
import { closeBrowserContext, linkBrowser, pairBrowser, type LinkedBrowser } from "./browser-link";

const ENCRYPTED_PASSPHRASE = "correct horse battery staple";

let desktop: DesktopApp | undefined;
let linked: LinkedBrowser | undefined;

async function seededEncryptedDesktop(): Promise<DesktopApp> {
  const userData = await mkdtemp(join(tmpdir(), "kb-browser-link-"));
  try {
    await seedEncryptedProfile(userData, {
      profileId: "browser-link-e2e",
      passphrase: ENCRYPTED_PASSPHRASE,
    });
    return await launchDesktop(userData);
  } catch (error) {
    await rm(userData, { recursive: true, force: true });
    throw error;
  }
}

test.afterEach(async () => {
  const cleanupErrors: unknown[] = [];
  try {
    await linked?.captureEvidence();
  } catch (error) {
    cleanupErrors.push(error);
  } finally {
    try {
      if (linked) await closeBrowserContext(linked.context);
    } catch (error) {
      cleanupErrors.push(error);
    } finally {
      try {
        await desktop?.close();
      } catch (error) {
        cleanupErrors.push(error);
      } finally {
        linked = undefined;
        desktop = undefined;
      }
    }
  }
  if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, "Browser-link E2E cleanup failed");
});

test.beforeEach(() => {
  // Chromium finds a native-messaging host in `<user-data-dir>/NativeMessagingHosts` only on
  // Linux and macOS; on Windows only through an HKCU/HKLM registry key, which the harness never
  // writes (it must not register a test host for the real user).
  test.skip(process.platform !== "linux", "needs a per-profile native-messaging host: Chromium reads it from the user-data-dir on Linux only, from the user's registry on Windows");
});

test("the extension reaches the running desktop through the native host", async () => {
  desktop = await launchDesktop();
  linked = await linkBrowser(desktop);
  await expect
    .poll(linked.nativeStatus, { timeout: 30_000 })
    .toEqual({ sync: "live", desktop: "live", mailbox: "available", profile: "plain" });

  const tooltip = await openTooltip(desktop);
  const syncStatus = await tooltip.testId("tooltip-sync-status");
  await expect
    .poll(() =>
      tooltip.execute((node) => {
        const status = node as HTMLElement;
        return status.classList.contains("is-live");
      }, syncStatus),
    )
    .toBe(true);

  // The app quits: the host reports offline with the mailbox as fallback.
  await desktop.stop();
  await expect
    .poll(linked.nativeStatus, { timeout: 30_000 })
    .toEqual({ sync: "offline", desktop: "offline", mailbox: "available", profile: "plain" });
});

test("pairs with confirmation on both surfaces and hands off the encrypted profile key", async () => {
  desktop = await seededEncryptedDesktop();
  linked = await linkBrowser(desktop);
  await expect
    .poll(linked.nativeStatus, { timeout: 30_000 })
    .toMatchObject({ sync: "live", profile: "encrypted" });
  const settings = await pairBrowser(desktop, linked);
  await expect
    .poll(async () => (await linked!.pairingState()).session, { timeout: 15_000 })
    .toBe("open");
  const revoke = await settings.role("button", "Revoca Chrome");
  await expect.poll(() => revoke.isDisplayed()).toBe(true);

  // Desktop lock ends the browser session; unlocking hands the key off again.
  await (await settings.role("button", "Blocca ora")).click();
  await expect.poll(async () => (await linked!.pairingState()).session, { timeout: 15_000 }).toBe("none");
  await (await settings.label("Passphrase", { exact: true })).setValue(ENCRYPTED_PASSPHRASE);
  await (await settings.role("button", "Sblocca", { exact: true })).click();
  await expect.poll(async () => (await linked!.pairingState()).session, { timeout: 15_000 }).toBe("open");

  // Revoking on desktop ends the browser session too.
  await settings.clickAndConfirm(await settings.role("button", "Revoca Chrome"));
  await expect.poll(async () => (await linked!.pairingState()).session, { timeout: 15_000 }).toBe("none");
});
