import { existsSync } from "node:fs";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import {
  captureTexts,
  encryptedProfile,
  launchDesktop,
  openTooltip,
  tooltip,
  type DesktopApp,
} from "./electron-app";
import { EXTENSION_DIR, linkBrowser, pairBrowser, type LinkedBrowser } from "./browser-link";
import { clipIdFor, PLAIN_CLIP_ID_KEY } from "../../src/shared/clip-identity";

/**
 * Plan Task 14 across real processes (Chromium extension ↔ bundled native
 * host ↔ Electron): changes on either surface reach the other live, deletes
 * stay deleted, and changes made while Electron is closed go through the
 * offline mailbox and apply exactly once at the next start. The encrypted
 * profile syncs only after pairing, with bodies encrypted end to end.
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

const addFromBrowser = (linked: LinkedBrowser, id: string, content: string) =>
  linked.send({
    type: "clipboard:add",
    data: { id, type: "text", content, timestamp: Date.now(), isPinned: false, source: "extension" },
  });

const desktopItem = (page: Page, text: string) => tooltip(page).locator(".clipboard-item", { hasText: text });

test("plain profile: live in both directions, and offline changes apply once after a restart", async () => {
  test.setTimeout(180_000);
  const userData = await mkdtemp(join(tmpdir(), "kb-desktop-sync-"));
  const first = await launchDesktop(userData);
  desktop = first;
  const linked = await linkBrowser(first);
  browser = linked.context;
  await expect.poll(linked.nativeStatus, { timeout: 30_000 }).toMatchObject({ sync: "live", profile: "plain" });

  // Browser → desktop.
  await addFromBrowser(linked, "from-browser-1", "copied in the browser");
  const page = await openTooltip(first.app);
  await expect(desktopItem(page, "copied in the browser")).toBeVisible({ timeout: 15_000 });

  // Desktop → browser (a real clipboard capture), then a desktop pin.
  await captureTexts(first.app, page, ["copied on the desktop"]);
  await expect.poll(async () => (await linked.items()).map((item) => item.content), { timeout: 15_000 }).toContain(
    "copied on the desktop",
  );
  // Both surfaces name the clip by its content (Sync Conflict Rule 3).
  const browserClip = await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "copied in the browser");
  await page.evaluate((id) => window.clipboardDesktop.setPinned(id, true), browserClip);
  await expect
    .poll(async () => (await linked.items()).find((item) => item.id === browserClip)?.isPinned, { timeout: 15_000 })
    .toBe(true);

  // A browser delete removes it on the desktop and it stays removed.
  await linked.send({ type: "clipboard:delete", data: { ids: [browserClip] } });
  await expect(desktopItem(page, "copied in the browser")).toHaveCount(0, { timeout: 15_000 });

  // Electron closes: the browser's next change goes to the offline mailbox…
  const closed = first.app.waitForEvent("close");
  await first.app.evaluate(({ app }) => app.quit());
  await closed;
  await expect.poll(linked.nativeStatus, { timeout: 30_000 }).toMatchObject({ sync: "offline", mailbox: "available" });
  await addFromBrowser(linked, "while-closed-1", "copied while the desktop was closed");
  const incoming = join(userData, "profile", "mailbox", "incoming");
  const mailboxFiles = async () =>
    (await readdir(incoming, { recursive: true }).catch(() => [])).filter((name) => String(name).endsWith(".json"));
  await expect.poll(async () => (await mailboxFiles()).length, { timeout: 15_000 }).toBeGreaterThan(0);
  // Acknowledged by the mailbox: nothing left in the browser outbox.
  await expect
    .poll(() => linked.page.evaluate(async () => ((await chrome.storage.local.get("operations-outbox"))["operations-outbox"] as unknown[] | undefined)?.length ?? 0), {
      timeout: 15_000,
    })
    .toBe(0);

  // …and applies exactly once when it starts again.
  desktop = await launchDesktop(userData);
  const restarted = await openTooltip(desktop.app);
  await expect(desktopItem(restarted, "copied while the desktop was closed")).toHaveCount(1, { timeout: 30_000 });
  await expect(desktopItem(restarted, "copied in the browser")).toHaveCount(0);
  await expect.poll(mailboxFiles, { timeout: 30_000 }).toEqual([]);
  // The link comes back too.
  await expect.poll(linked.nativeStatus, { timeout: 30_000 }).toMatchObject({ sync: "live" });
});

test("encrypted profile: syncs after pairing, with bodies the relay cannot read", async () => {
  test.setTimeout(180_000);
  desktop = await launchDesktop(await encryptedProfile());
  const linked = await linkBrowser(desktop);
  browser = linked.context;
  await expect.poll(linked.nativeStatus, { timeout: 30_000 }).toMatchObject({ sync: "live", profile: "encrypted" });
  await pairBrowser(desktop, linked);
  await expect.poll(async () => (await linked.pairingState()).session, { timeout: 15_000 }).toBe("open");

  await addFromBrowser(linked, "enc-browser-1", "secret from the browser");
  const page = await openTooltip(desktop.app);
  await expect(desktopItem(page, "secret from the browser")).toBeVisible({ timeout: 15_000 });

  await captureTexts(desktop.app, page, ["secret from the desktop"]);
  await expect.poll(async () => (await linked.items()).map((item) => item.content), { timeout: 15_000 }).toContain(
    "secret from the desktop",
  );
});
