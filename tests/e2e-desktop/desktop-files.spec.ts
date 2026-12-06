import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchDesktop, type DesktopApp } from "./desktop-app";
import { seedProfile } from "./seed-profile";
import { isOverlayVisible, nativeHover, openTooltip, type TauriWindow, type WebElement } from "./windows";

let desktop: DesktopApp | undefined;

test.afterEach(async () => {
  await desktop?.close();
  desktop = undefined;
});

async function item(window: TauriWindow, name: string): Promise<WebElement> {
  const matches = await window.matching(".clipboard-item", name);
  if (matches.length === 0) throw new Error(`No file clip matched ${name}`);
  return matches[0]!;
}

async function revealActions(window: TauriWindow, row: WebElement): Promise<void> {
  await nativeHover(window, row);
  const overflow = await row.$(".item-overflow");
  if (await overflow.isExisting() && await overflow.getAttribute("open") === null) {
    await (await window.role("button", "Altre azioni", { within: row })).click();
  }
}

test("file references copy exact paths and report deleted files without injecting", async () => {
  const userData = await mkdtemp(join(tmpdir(), "kb-desktop-files-"));
  const filename = "relazione  città.txt";
  const path = join(userData, filename);
  try {
    await writeFile(path, "file fixture", "utf8");
    await seedProfile(userData, {
      batches: [[{
        type: "add",
        item: {
          id: "file-e2e",
          type: "file",
          content: path,
          files: [{ path, name: filename, size: 12, extension: "txt" }],
          sourceApp: { name: "File manager fixture", executable: "/usr/bin/file-manager-fixture" },
          timestamp: Date.now(),
          isPinned: false,
          source: "desktop",
        },
      }]],
    });
    desktop = await launchDesktop(userData);
  } catch (error) {
    await rm(userData, { recursive: true, force: true });
    throw error;
  }

  const page = await openTooltip(desktop);
  await (await page.role("tab", /File/)).click();
  await expect.poll(() => page.count(".clipboard-item")).toBe(1);
  await (await page.role("button", "Filtri", { exact: true })).click();
  await (await page.label("Filtro formato")).click();
  await (await page.role("option", "TXT", { exact: true })).click();
  await (await page.label("Filtro app")).click();
  await (await page.role("option", "File manager fixture", { exact: true })).click();
  await expect.poll(() => page.count(".clipboard-item")).toBe(1);
  await expect.poll(() => page.execute((id) => window.clipboardDesktop.getFileAvailability(id), "file-e2e"))
    .toBe(true);

  const row = await item(page, filename);
  await revealActions(page, row);
  await (await page.role("button", "Copia negli appunti", { within: row })).click();
  if (process.platform === "win32") {
    await expect.poll(() => desktop!.control.readClipboardFiles()).toEqual([
      expect.objectContaining({ path, name: filename }),
    ]);
  } else {
    await expect.poll(() => desktop!.control.readClipboardText()).toBe(path);
  }

  // A successful copy closes the Tooltip; the missing-file paste starts from a new opening.
  await expect.poll(() => isOverlayVisible(desktop!, "tooltip")).toBe(false);
  await unlink(path);
  await openTooltip(desktop);
  await expect.poll(() => page.execute((id) => window.clipboardDesktop.getFileAvailability(id), "file-e2e"))
    .toBe(false);
  await expect.poll(async () => (await page.matching(".clipboard-item", filename)).length).toBe(1);
  const missingRow = await item(page, filename);
  // Incolla is in the main action bar; the overflow menu would cover it.
  await nativeHover(page, missingRow);
  await (await page.role("button", "Incolla", { within: missingRow })).click();
  await expect.poll(async () => (await page.innerText(await page.testId("tooltip-feedback"))).trim())
    .toBe("File non più disponibile");
  expect(await desktop.control.injections()).toEqual([]);
  await expect.poll(() => desktop!.control.readClipboardText()).toBe(path);
  expect(await isOverlayVisible(desktop, "tooltip")).toBe(true);
});
