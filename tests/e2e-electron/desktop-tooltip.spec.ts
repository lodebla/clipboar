import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { ProfileCryptoService } from "../../src-electron/crypto/profile-crypto";
import { MemoryWindowsKeyStore } from "../../src-electron/crypto/windows-key-store";
import { FileDesktopHistoryRepository } from "../../src-electron/repository/desktop-history-repository";
import {
  clickTrayItem,
  blurOverlay,
  captureTexts,
  E2E_KEY_STORE_KEY,
  injections,
  isOverlayVisible,
  launchDesktop,
  openTooltip,
  overlayBounds,
  readClipboardText,
  setTargetAvailable,
  setTargetReadiness,
  tooltip,
  writeClipboardImage,
  type DesktopApp,
} from "./electron-app";

/**
 * Desktop Tooltip parity (plan Task 8 Step 5), driven through the real
 * Electron main process, preload bridge, file repository, clipboard watcher,
 * and paste transaction. Only the Windows foreground window is simulated by
 * the E2E target adapter (`notepad.exe`).
 */

let desktop: DesktopApp;

test.afterEach(async () => {
  await desktop?.close();
});

async function started(texts: readonly string[] = []) {
  desktop = await launchDesktop();
  const page = await openTooltip(desktop.app);
  await expect(tooltip(page)).toBeVisible();
  if (texts.length > 0) await captureTexts(desktop.app, page, texts);
  return { app: desktop.app, page };
}

function item(page: Page, preview: string) {
  return tooltip(page).locator(".clipboard-item", { hasText: preview }).first();
}


async function revealActions(page: Page, preview: string, overflow = false) {
  const row = item(page, preview);
  await row.hover();
  if (overflow && await row.locator(".item-overflow").count()) {
    if (await row.locator(".item-overflow:not([open])").count())
      await row.getByLabel("Altre azioni").click();
  }
}
async function reopen(app: ElectronApplication, page: Page) {
  await page.keyboard.press("Escape");
  await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);
  await openTooltip(app);
  // Each opening starts a fresh session: wait for its first page to render.
  await expect(tooltip(page).locator(".clipboard-item").first()).toBeVisible();
  return page;
}

test("dragstart exports original text and keeps Tooltip visible across blur", async () => {
  const original = "Drag original " + "testo ".repeat(100);
  const { app, page } = await started();
  await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), original);
  const row = tooltip(page).locator(".clipboard-item", { hasText: "Drag original" }).first();
  await expect(row).toHaveAttribute("draggable", "true");
  expect(await row.evaluate(element => {
    const dataTransfer = new DataTransfer();
    const started = element.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
    return { cancelled: !started, text: dataTransfer.getData("text/plain") };
  })).toEqual({ cancelled: true, text: "" });
  await row.hover();
  await expect.poll(() => row.evaluate(element => {
    const dataTransfer = new DataTransfer();
    element.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
    return dataTransfer.getData("text/plain");
  })).toBe(original);
  await expect(row).toHaveAttribute("data-clip-drag-active", "true");
  await blurOverlay(app, "tooltip");
  await page.waitForTimeout(300);
  expect(await isOverlayVisible(app, "tooltip")).toBe(true);
  await row.dispatchEvent("dragend");
  await openTooltip(app);
  await blurOverlay(app, "tooltip");
  await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);
});

test("desktop image dragstart reaches native startDrag with a private original file", async () => {
  const { app, page } = await started();
  await app.evaluate(({ BrowserWindow, nativeImage }) => {
    const window = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes("#/tooltip"))!;
    window.webContents.startDrag = item => {
      (globalThis as typeof globalThis & { imageDragWidth?: number }).imageDragWidth = nativeImage.createFromPath(item.file).getSize().width;
    };
  });
  await writeClipboardImage(app);
  const row = tooltip(page).locator(".clipboard-item.is-image").first();
  await expect(row).toHaveAttribute("draggable", "true");
  expect(await row.evaluate(element => !element.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true })))).toBe(true);
  await expect.poll(() => app.evaluate(() => (globalThis as typeof globalThis & { imageDragWidth?: number }).imageDragWidth ?? 0)).toBe(64);
});

test("opens on the captured target with status, drawer, pin and geometry", async () => {
  const { app, page } = await started(["drawer clip"]);

  await expect(page.getByTestId("tooltip-target-status").locator(".desktop-target-label")).toHaveText(
    "notepad.exe",
  );
  await expect(page.getByTestId("tooltip-watcher-status")).toHaveText(
    "Cattura attiva",
  );
  await expect(page.getByTestId("tooltip-sync-status")).toHaveText(
    "Sincronizzazione non disponibile",
  );

  // Default placement: 720x560 centred on the active display work area.
  const initial = await overlayBounds(app, "tooltip");
  expect(initial).toMatchObject({ width: 720, height: 560 });
  const workArea = await app.evaluate(
    ({ screen }) => screen.getPrimaryDisplay().workArea,
  );
  expect(initial!.x).toBe(Math.round(workArea.x + (workArea.width - 720) / 2));

  // Drawer exposes the operational settings and explicit retention label.
  await tooltip(page)
    .getByRole("button", { name: "Impostazioni rapide" })
    .click();
  const drawer = tooltip(page).getByRole("dialog", {
    name: "Impostazioni rapide",
  });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByTestId("armory-retain-description")).toContainText(
    "Ctrl+V manuale successivo",
  );
  await drawer
    .getByLabel("Mantieni negli appunti la clip confermata")
    .uncheck();
  await expect(drawer.getByTestId("armory-retain-description")).toContainText(
    "ripristinato il contenuto precedente",
  );
  await drawer.getByLabel("Metti in pausa la cattura degli appunti").check();
  await expect(page.getByTestId("tooltip-watcher-status")).toHaveText(
    "Cattura in pausa",
  );
  await drawer.getByLabel("Metti in pausa la cattura degli appunti").uncheck();
  // Escape closes the drawer first, keeping the Tooltip and its target.
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  expect(await isOverlayVisible(app, "tooltip")).toBe(true);
  await expect(page.getByTestId("tooltip-target-status").locator(".desktop-target-label")).toHaveText(
    "notepad.exe",
  );
  // The lease survived the drawer: a paste still reaches the captured target.
  await tooltip(page).getByRole("textbox").first().press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect
    .poll(() => injections(app))
    .toEqual([{ windowId: "0xE2E", clipboardText: "drawer clip" }]);
  await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);
  await openTooltip(app);

  // Pinned: losing focus keeps the Tooltip open; unpinned: blur hides it.
  await tooltip(page).getByRole("button", { name: "Mantieni aperto" }).click();
  await expect(
    tooltip(page).getByRole("button", { name: "Mantieni aperto" }),
  ).toHaveAttribute("aria-pressed", "true");
  await blurOverlay(app, "tooltip");
  // Asserting that something does NOT happen needs a bounded real wait: the
  // blur handler reads settings asynchronously before deciding.
  await page.waitForTimeout(500);
  expect(await isOverlayVisible(app, "tooltip")).toBe(true);

  // User move/resize is stored for this display and restored on reopen.
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((candidate) =>
      candidate.webContents.getURL().includes("#/tooltip"),
    )!;
    window.setBounds({ x: 40, y: 50, width: 800, height: 600 });
    window.emit("resized");
  });
  await expect
    .poll(async () => {
      const settings = JSON.parse(
        await readFile(
          join(desktop.userData, "settings", "desktop.json"),
          "utf8",
        ),
      );
      return Object.values(settings.tooltipBoundsByDisplay ?? {});
    })
    .toContainEqual(expect.objectContaining({ width: 800, height: 600 }));
  await tooltip(page).getByRole("button", { name: "Mantieni aperto" }).click();
  await expect(
    tooltip(page).getByRole("button", { name: "Mantieni aperto" }),
  ).toHaveAttribute("aria-pressed", "false");
  await openTooltip(app); // refocus, then lose focus for real
  await blurOverlay(app, "tooltip");
  await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);
  await openTooltip(app);
  expect(await overlayBounds(app, "tooltip")).toMatchObject({
    width: 800,
    height: 600,
  });
});

test("searches exactly and fuzzily across tabs, filters, density and types", async () => {
  const { page } = await started([
    "alpha meeting notes",
    "https://example.com/docs",
    "const answer = () => { return 42; };",
  ]);
  await reopen(desktop.app, page);
  const search = tooltip(page).getByRole("textbox").first();

  await search.fill("meeting");
  await expect(item(page, "alpha meeting notes")).toBeVisible();
  await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(1);

  await search.fill("metting"); // fuzzy (typo) match
  await expect(item(page, "alpha meeting notes")).toBeVisible();

  await search.fill("");
  await tooltip(page).getByRole("tab", { name: /Link/ }).click();
  await expect(item(page, "https://example.com/docs")).toBeVisible();
  await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(1);

  await tooltip(page).getByRole("tab", { name: /Codice/ }).click();
  await expect(item(page, "const answer")).toBeVisible();

  await tooltip(page).getByRole("tab", { name: /Tutti/ }).click();
  await tooltip(page).getByRole("button", { name: "Filtri", exact: true }).click();
  await tooltip(page).getByLabel("Filtro fissaggio").click();
  await page.getByRole("option", { name: "Fissati", exact: true }).click();
  await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(0);
  await tooltip(page).getByRole("button", { name: "Azzera filtri" }).click();
  await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(3);
  await page.keyboard.press("Escape");

  // Density comes from the shared setting through the drawer.
  await tooltip(page).getByRole("button", { name: "Impostazioni rapide" }).click();
  await expect(tooltip(page).getByLabel("Densità Tooltip")).toBeVisible();
  await expect(tooltip(page).getByLabel("Densità Popup")).toHaveCount(0);
  await tooltip(page).getByRole("radiogroup", { name: "Densità Tooltip" })
    .getByRole("radio", { name: "Compatta" }).click();
  await expect(tooltip(page).locator(".clipboard-item.density-compact").first()).toBeVisible();
  await tooltip(page).getByRole("radiogroup", { name: "Densità Tooltip" })
    .getByRole("radio", { name: "Dettagliata" }).click();
  await expect(tooltip(page).locator(".clipboard-item.density-detailed").first()).toBeVisible();
});

test("lazy-loads image thumbnails from the watcher capture", async () => {
  const { app, page } = await started();
  await writeClipboardImage(app);
  await reopen(app, page);
  await tooltip(page)
    .getByRole("tab", { name: /Immagini/ })
    .click();
  const image = tooltip(page).locator(".clipboard-item img.item-image").first();
  await expect(image).toHaveAttribute("src", /^data:image\/png;base64,/, {
    timeout: 15_000,
  });
});

test("pastes into the captured target, copies, and degrades to copy-only", async () => {
  const { app, page } = await started(["first clip", "second clip"]);
  await reopen(app, page);

  // Keyboard navigation: focus the list, move to the second row, Enter.
  await tooltip(page).getByRole("textbox").first().press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect
    .poll(() => injections(app))
    .toEqual([{ windowId: "0xE2E", clipboardText: "first clip" }]);
  await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);

  // Explicit copy stages the payload without injecting.
  await openTooltip(app);
  await revealActions(page, "second clip");
  await item(page, "second clip").getByRole("button", { name: "Copia negli appunti" }).click();
  await expect.poll(() => readClipboardText(app)).toBe("second clip");
  expect(await injections(app)).toHaveLength(1);

  // No captured target: the Tooltip says so and paste becomes copy-only.
  await setTargetAvailable(app, false);
  await openTooltip(app);
  await expect(page.getByTestId("tooltip-target-status").locator(".desktop-target-label")).toHaveText("Solo copia");
  await revealActions(page, "first clip");
  // The copy-only notice floats over the list instead of pushing it down.
  const body = tooltip(page).locator(".clipboard-tooltip-body");
  const bodyBefore = await body.boundingBox();
  await item(page, "first clip").getByRole("button", { name: "Incolla" }).click();
  await expect(page.getByTestId("tooltip-feedback")).toContainText(
    "premi Ctrl+V",
  );
  expect(await body.boundingBox()).toEqual(bodyBefore);
  await expect.poll(() => readClipboardText(app)).toBe("first clip");
  expect(await injections(app)).toHaveLength(1);
});

test("pins, edits language, deletes with Undo, multi-selects and assigns a Quick Slot", async () => {
  const { app, page } = await started([
    "keep me",
    "remove me",
    "SELECT id, name FROM users WHERE active = 1;",
  ]);
  await reopen(app, page);

  await revealActions(page, "keep me");
  await item(page, "keep me").getByRole("button", { name: "Fissa in alto" }).click();
  // The pinned row moves to the top, away from the pointer: hover it again
  // once the list has re-sorted.
  await expect(tooltip(page).locator(".clipboard-item").first()).toContainText("keep me");
  await revealActions(page, "keep me");
  await expect(item(page, "keep me").getByRole("button", { name: "Rimuovi fissaggio" })).toBeVisible();
  await tooltip(page).getByRole("button", { name: "Filtri", exact: true }).click();
  await tooltip(page).getByLabel("Filtro fissaggio").click();
  await page.getByRole("option", { name: "Fissati", exact: true }).click();
  await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(1);
  await tooltip(page).getByRole("button", { name: "Azzera filtri" }).click();
  await page.keyboard.press("Escape");

  const sql = item(page, "SELECT id");
  await revealActions(page, "SELECT id", true);
  await sql.getByLabel("Linguaggio").click();
  await page.getByRole("option", { name: "python" }).click();
  await expect(item(page, "SELECT id").getByLabel("Linguaggio")).toContainText("python");

  await revealActions(page, "remove me", true);
  await item(page, "remove me").getByRole("button", { name: "Elimina" }).click();
  await expect(item(page, "remove me")).toHaveCount(0);
  await tooltip(page)
    .locator(".tooltip-toast")
    .getByRole("button", { name: "Annulla" })
    .click();
  await expect(item(page, "remove me")).toBeVisible();

  await revealActions(page, "keep me", true);
  await item(page, "keep me")
    .getByRole("button", { name: "Assegna a Quick Armory" })
    .first()
    .click();
  const picker = tooltip(page).getByRole("dialog", {
    name: "Assegna a Quick Armory",
  });
  await picker.getByRole("button", { name: "Slot 1" }).click();
  await expect(picker).toBeHidden();
  const slots = await page.evaluate(() =>
    window.clipboardDesktop.getQuickSlots(),
  );
  expect(slots.map((slot) => [slot.slot, slot.item.preview])).toEqual([
    [1, "keep me"],
  ]);

  await tooltip(page)
    .getByRole("button", { name: "Selezione multipla" })
    .click();
  await tooltip(page).getByRole("button", { name: "Seleziona tutto" }).click();
  await expect(tooltip(page).getByText("3 selezionati")).toBeVisible();
  await tooltip(page).getByRole("button", { name: "Elimina tutto" }).click();
  await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(0);
  void app;
});

test("shows the locked state and unlocks the encrypted profile", async () => {
  const userData = await mkdtemp(join(tmpdir(), "kb-desktop-locked-"));
  const keyStore = new MemoryWindowsKeyStore(
    Buffer.from(E2E_KEY_STORE_KEY, "hex"),
  );
  const crypto = new ProfileCryptoService({ keyStore });
  await crypto.createEncryptedProfile({
    profileId: "e2e-locked",
    passphrase: "correct horse battery staple",
  });
  const repository = new FileDesktopHistoryRepository({
    root: join(userData, "profile"),
    actorId: "desktop-app",
    cryptoProfile: crypto,
  });
  await repository.transact([
    {
      type: "add",
      item: {
        id: "secret-1",
        type: "text",
        content: "encrypted secret clip",
        timestamp: Date.now(),
        isPinned: false,
        source: "desktop",
      },
    },
  ]);
  await repository.close();

  // The Windows key-store slot auto-unlocks at startup (DPAPI stand-in).
  desktop = await launchDesktop(userData);
  const page = await openTooltip(desktop.app);
  await expect(item(page, "encrypted secret clip")).toBeVisible();
  await expect(page.getByTestId("tooltip-lock-status")).toHaveText("Sbloccato");

  // Lock from the tray (the Tooltip itself may not lock): it hides history behind the unlock form.
  await clickTrayItem(desktop.app, "lock");
  const unlock = tooltip(page).getByRole("form", { name: "Sblocca profilo" });
  await expect(unlock).toBeVisible();
  await expect(page.getByTestId("tooltip-lock-status")).toHaveText("Bloccato");
  await expect(tooltip(page)).not.toContainText("encrypted secret clip");

  await unlock.getByLabel("Passphrase").fill("wrong passphrase");
  await unlock.getByRole("button", { name: "Sblocca" }).click();
  await expect(unlock.getByRole("alert")).toHaveText("Passphrase non valida.");

  await unlock.getByLabel("Passphrase").fill("correct horse battery staple");
  await unlock.getByRole("button", { name: "Sblocca" }).click();
  await expect(item(page, "encrypted secret clip")).toBeVisible();
  await expect(page.getByTestId("tooltip-lock-status")).toHaveText("Sbloccato");
});

test("bulk copy joins the selection in main without recapturing it", async () => {
  const { app, page } = await started(["bulk one", "bulk two"]);
  await tooltip(page)
    .getByRole("button", { name: "Selezione multipla" })
    .click();
  await tooltip(page).getByRole("button", { name: "Seleziona tutto" }).click();
  await tooltip(page).getByRole("button", { name: "Copia tutto" }).click();
  await expect
    .poll(() => readClipboardText(app))
    .toMatch(/^bulk (two|one)\nbulk (one|two)$/);
  // Suppressed write: the watcher never records the joined text as a clip.
  await openTooltip(app);
  await page.waitForTimeout(1500); // two idle watcher polls must pass
  await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(2);
});

test("opens links through main by item ID and applies theme and density", async () => {
  const { app, page } = await started(["https://example.org/path"]);
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as Record<string, unknown>).__openedLinks = opened;
    shell.openExternal = async (url: string) => {
      opened.push(url);
    };
  });
  await revealActions(page, "https://example.org/path", true);
  await item(page, "https://example.org/path").getByRole("button", { name: "Apri link" }).click();
  await expect
    .poll(() =>
      app.evaluate(() => (globalThis as Record<string, unknown>).__openedLinks),
    )
    .toEqual(["https://example.org/path"]);

  await tooltip(page)
    .getByRole("button", { name: "Impostazioni rapide" })
    .click();
  await tooltip(page).getByLabel("Tema").click();
  await page.getByRole("option", { name: "Nord" }).click();
  await expect(tooltip(page)).toHaveAttribute("data-theme", "nord");

  // Compact density keeps language editing reachable from the overflow menu.
  await tooltip(page).getByRole("radiogroup", { name: "Densità Tooltip" })
    .getByRole("radio", { name: "Compatta" }).click();
  await expect(tooltip(page).locator(".clipboard-item.density-compact").first()).toBeVisible();
});

test("pages long histories and filters by custom category, source and language", async () => {
  desktop = await launchDesktop();
  const page = await openTooltip(desktop.app);
  await page.evaluate(() =>
    window.clipboardDesktop.updateSharedSettings({
      categoryRules: [
        {
          id: "rule-ticket",
          name: "Ticket",
          regex: "^TICKET-",
          flags: "",
          targetCategory: "custom",
          customCategoryName: "Ticket",
          exclusive: false,
        },
      ],
    }),
  );
  const texts = Array.from(
    { length: 34 },
    (_, index) => `note number ${index + 1}`,
  );
  await captureTexts(desktop.app, page, [
    ...texts,
    "TICKET-42 printer jammed",
    "SELECT name FROM users WHERE id = 7;",
  ]);

  // 36 clips > one 30-item page: scrolling loads the next page.
  const viewport = tooltip(page).getByTestId("tooltip-item-viewport");
  await viewport.evaluate((element) =>
    element.scrollTo(0, element.scrollHeight),
  );
  await expect(item(page, "note number 1")).toBeVisible();

  await tooltip(page)
    .getByRole("tab", { name: /Ticket/ })
    .click();
  await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(1);
  await expect(item(page, "TICKET-42 printer jammed")).toBeVisible();

  await tooltip(page).getByRole("tab", { name: /Tutti/ }).click();
  await tooltip(page).getByRole("button", { name: "Filtri", exact: true }).click();
  await tooltip(page).getByLabel("Filtro origine").click();
  await page.getByRole("option", { name: "Estensione" }).click();
  await expect(tooltip(page).locator(".clipboard-item")).toHaveCount(0);
  await tooltip(page).getByRole("button", { name: "Azzera filtri" }).click();

  await tooltip(page).getByRole("tab", { name: /Codice/ }).click();
  await tooltip(page).getByLabel("Filtro lingua").click();
  await page.getByRole("option", { name: "sql" }).click();
  await expect(item(page, "SELECT name FROM users")).toBeVisible();
});

test("drawer opens desktop-backed Settings and the window pin survives double clicks", async () => {
  const { app, page } = await started();
  const pin = tooltip(page).getByRole("button", { name: "Mantieni aperto" });
  await pin.dblclick();
  await expect(pin).toHaveAttribute("aria-pressed", "false");

  await tooltip(page)
    .getByRole("button", { name: "Impostazioni rapide" })
    .click();
  await tooltip(page)
    .getByRole("button", { name: "Apri impostazioni complete" })
    .click();
  const settings = await expect
    .poll(() =>
      app
        .windows()
        .some((candidate) => candidate.url().endsWith("#/desktop-settings")),
    )
    .toBe(true)
    .then(() =>
      app
        .windows()
        .find((candidate) => candidate.url().endsWith("#/desktop-settings"))!,
    );
  await expect(
    settings.getByRole("heading", { name: "Impostazioni desktop" }),
  ).toBeVisible();
  const cyberpunk = settings.getByRole("radio", {
    name: "Tema Cyberpunk Neon",
    exact: true,
  });
  await cyberpunk.click();
  await expect(cyberpunk).toHaveAttribute("aria-checked", "true");
  await expect(tooltip(page)).toHaveAttribute("data-theme", "cyberpunk");
});

test("visibly explains Enter while direct paste starts and becomes ready", async () => {
  const { app, page } = await started(["warmup guidance clip"]);
  await page.keyboard.press("Escape");
  await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);
  await setTargetReadiness(app, "starting");
  await openTooltip(app);
  const notice = page.getByTestId("tooltip-paste-warmup-notice");
  const chip = page.getByTestId("tooltip-target-status");
  await expect(notice).toHaveText("Incolla diretto in avvio: per ora Invio copia la clip, poi incolli tu con Ctrl+V.");
  await expect(notice).toHaveAttribute("role", "status");
  await expect(notice).toHaveAttribute("aria-live", "polite");
  await expect(chip).not.toHaveAttribute("aria-live");
  await setTargetReadiness(app, "ready");
  await expect(notice).toHaveText("Incolla diretto pronto dalla prossima apertura. Per questa volta Invio copia.");
  await page.keyboard.press("Escape");
  await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);
  await openTooltip(app);
  await expect(notice).toHaveCount(0);
});
