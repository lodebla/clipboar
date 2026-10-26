import { mkdtemp, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { FileDesktopHistoryRepository } from "../../src-electron/repository/desktop-history-repository";
import { launchDesktop, openTooltip, readClipboardText, tooltip } from "./electron-app";

test("file references copy exact paths and report deleted files without injecting", async () => {
  const userData = await mkdtemp(join(tmpdir(), "kb-desktop-files-"));
  const path = join(userData, "relazione  città.txt");
  await writeFile(path, "file fixture", "utf8");
  const repository = new FileDesktopHistoryRepository({ root: join(userData, "profile"), actorId: "desktop-app" });
  await repository.open();
  await repository.transact([{ type: "add", item: { id: "file-e2e", type: "file", content: path,
    files: [{ path, name: "relazione  città.txt", size: 12, extension: "txt" }],
    sourceApp: { name: "File manager fixture", executable: "/usr/bin/file-manager-fixture" },
    timestamp: Date.now(), isPinned: false, source: "desktop" } }]);
  await repository.close();
  const desktop = await launchDesktop(userData);
  try {
    const page = await openTooltip(desktop.app);
    await tooltip(page).getByRole("tab", { name: /File/ }).click();
    await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(1);
    await tooltip(page).getByRole("button", { name: "Filtri", exact: true }).click();
    await tooltip(page).getByLabel("Filtro formato").click();
    await page.getByRole("option", { name: "TXT", exact: true }).click();
    await tooltip(page).getByLabel("Filtro app").click();
    await page.getByRole("option", { name: "File manager fixture", exact: true }).click();
    await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(1);
    expect(await page.evaluate(() => window.clipboardDesktop.getFileAvailability("file-e2e"))).toBe(true);
    const copied = await page.evaluate(() => window.clipboardDesktop.copyItem({ itemId: "file-e2e", source: "tooltip" }));
    expect(copied.copied).toBe(true);
    // CI runs Linux: the documented fallback preserves the full path as text.
    if (process.platform !== "win32") expect(await readClipboardText(desktop.app)).toBe(path);
    await unlink(path);
    expect(await page.evaluate(() => window.clipboardDesktop.getFileAvailability("file-e2e"))).toBe(false);
    const missing = await page.evaluate(() => window.clipboardDesktop.paste({ itemId: "file-e2e", source: "tooltip" }));
    expect(missing).toMatchObject({ copied: true, injected: false, status: "copied-only", diagnosticCode: "file.unavailable" });
    expect(await readClipboardText(desktop.app)).toBe(path);
    const row = tooltip(page).locator(".clipboard-item").first();
    await row.hover();
    await row.getByRole("button", { name: "Copia negli appunti" }).click();
    await expect(page.getByTestId("tooltip-feedback")).toHaveText("File non più disponibile");
    await expect(tooltip(page)).toBeVisible();
  } finally {
    await desktop.close();
  }
});
