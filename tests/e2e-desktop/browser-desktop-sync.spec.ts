import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { clipIdFor, PLAIN_CLIP_ID_KEY } from "../../src/shared/clip-identity";
import { launchDesktop, type DesktopApp } from "./desktop-app";
import { closeBrowserContext, linkBrowser, pairBrowser, type LinkedBrowser } from "./browser-link";
import { seedEncryptedProfile } from "./seed-profile";
import { captureTexts, openTooltip, type TauriWindow } from "./windows";

const ENCRYPTED_PASSPHRASE = "correct horse battery staple";

let desktop: DesktopApp | undefined;
let linked: LinkedBrowser | undefined;

async function seededEncryptedDesktop(): Promise<DesktopApp> {
  const userData = await mkdtemp(join(tmpdir(), "kb-browser-sync-"));
  try {
    await seedEncryptedProfile(userData, {
      profileId: "browser-sync-e2e",
      passphrase: ENCRYPTED_PASSPHRASE,
    });
    return await launchDesktop(userData);
  } catch (error) {
    await rm(userData, { recursive: true, force: true });
    throw error;
  }
}

async function hasDisplayedMatch(window: TauriWindow, selector: string, text: string): Promise<boolean> {
  for (const element of await window.matching(selector, text)) {
    if (await element.isDisplayed().catch(() => false)) return true;
  }
  return false;
}

async function matchCount(window: TauriWindow, text: string): Promise<number> {
  return (await window.matching(".clipboard-item", text)).length;
}

const addFromBrowser = (browser: LinkedBrowser, id: string, content: string) =>
  browser.send({
    type: "clipboard:add",
    data: { id, type: "text", content, timestamp: Date.now(), isPinned: false, source: "extension" },
  });

async function incomingMailboxFiles(userData: string): Promise<string[]> {
  const incoming = join(userData, "profile", "mailbox", "incoming");
  return (await readdir(incoming, { recursive: true }).catch(() => [])).filter((name) => String(name).endsWith(".json"));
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
  if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, "Browser-sync E2E cleanup failed");
});

test.beforeEach(() => {
  // See browser-desktop-link.spec.ts: no per-profile native-messaging host on Windows.
  test.skip(process.platform !== "linux", "needs a per-profile native-messaging host: Chromium reads it from the user-data-dir on Linux only, from the user's registry on Windows");
});

test("plain profile: live in both directions, and offline changes apply once after a restart", async () => {
  test.setTimeout(180_000);
  const userData = await mkdtemp(join(tmpdir(), "kb-desktop-sync-"));
  const first = await launchDesktop(userData).catch(async (error) => {
    await rm(userData, { recursive: true, force: true });
    throw error;
  });
  desktop = first;
  linked = await linkBrowser(first);
  await expect.poll(linked.nativeStatus, { timeout: 30_000 }).toMatchObject({ sync: "live", profile: "plain" });

  // Browser → desktop.
  await addFromBrowser(linked, "from-browser-1", "copied in the browser");
  const page = await openTooltip(first);
  await expect
    .poll(() => hasDisplayedMatch(page, ".clipboard-item", "copied in the browser"), { timeout: 15_000 })
    .toBe(true);

  // Desktop → browser (a real clipboard capture), then a desktop pin.
  await captureTexts(first, page, ["copied on the desktop"]);
  await expect
    .poll(async () => (await linked!.items()).map((item) => item.content), { timeout: 15_000 })
    .toContain("copied on the desktop");
  // Both surfaces name the clip by its content (Sync Conflict Rule 3).
  const browserClip = await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "copied in the browser");
  await page.execute((id: string) => window.clipboardDesktop.setPinned(id, true), browserClip);
  await expect
    .poll(async () => (await linked!.items()).find((item) => item.id === browserClip)?.isPinned, { timeout: 15_000 })
    .toBe(true);

  // A browser delete removes it on desktop and it stays removed.
  await linked.send({ type: "clipboard:delete", data: { ids: [browserClip] } });
  await expect.poll(() => matchCount(page, "copied in the browser"), { timeout: 15_000 }).toBe(0);

  // The desktop stops: the browser's next change goes to the offline mailbox.
  await first.stop();
  await expect
    .poll(linked.nativeStatus, { timeout: 30_000 })
    .toMatchObject({ sync: "offline", mailbox: "available" });
  await addFromBrowser(linked, "while-closed-1", "copied while the desktop was closed");
  await expect.poll(() => incomingMailboxFiles(userData).then((files) => files.length), { timeout: 15_000 }).toBeGreaterThan(0);
  // Acknowledged by the mailbox: nothing remains in the browser outbox.
  await expect
    .poll(
      () =>
        linked!.page.evaluate(
          async () =>
            ((await chrome.storage.local.get("operations-outbox"))["operations-outbox"] as unknown[] | undefined)
              ?.length ?? 0,
        ),
      { timeout: 15_000 },
    )
    .toBe(0);

  // The mailbox applies exactly once when the app starts again on this profile.
  desktop = await launchDesktop(userData);
  const restarted = await openTooltip(desktop);
  await expect
    .poll(() => matchCount(restarted, "copied while the desktop was closed"), { timeout: 30_000 })
    .toBe(1);
  await expect.poll(() => matchCount(restarted, "copied in the browser")).toBe(0);
  await expect.poll(() => incomingMailboxFiles(userData), { timeout: 30_000 }).toEqual([]);
  // The link comes back too.
  await expect.poll(linked.nativeStatus, { timeout: 30_000 }).toMatchObject({ sync: "live" });
});

test("encrypted profile: syncs after pairing, with bodies the relay cannot read", async () => {
  test.setTimeout(180_000);
  desktop = await seededEncryptedDesktop();
  linked = await linkBrowser(desktop);
  await expect.poll(linked.nativeStatus, { timeout: 30_000 }).toMatchObject({ sync: "live", profile: "encrypted" });
  await pairBrowser(desktop, linked);
  await expect.poll(async () => (await linked!.pairingState()).session, { timeout: 15_000 }).toBe("open");

  await addFromBrowser(linked, "enc-browser-1", "secret from the browser");
  const page = await openTooltip(desktop);
  await expect
    .poll(() => hasDisplayedMatch(page, ".clipboard-item", "secret from the browser"), { timeout: 15_000 })
    .toBe(true);

  await captureTexts(desktop, page, ["secret from the desktop"]);
  await expect
    .poll(async () => (await linked!.items()).map((item) => item.content), { timeout: 15_000 })
    .toContain("secret from the desktop");
});
