import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import {
  captureTexts,
  injections,
  isOverlayVisible,
  launchDesktop,
  openArmory,
  openTooltip,
  overlayBounds,
  reactivations,
  readClipboardText,
  setTargetAvailable,
  setTargetReadiness,
  tooltip,
  writeClipboardText,
  type DesktopApp,
} from "./electron-app";

/**
 * Desktop Quick Armory (plan Task 9) through the real Electron runtime:
 * placement, navigation that never touches the clipboard, confirmation into
 * the captured (fake Windows) target, clipboard retention on/off, Escape,
 * live refresh, and Tooltip → Armory hand-off without losing the lease.
 */

let desktop: DesktopApp;

test.afterEach(async () => {
  await desktop?.close();
});

function hud(page: Page) {
  return page.locator(".quick-armory-app");
}

function centre(page: Page) {
  return page.locator('[data-position="center"]');
}

async function seeded(texts: readonly string[]) {
  desktop = await launchDesktop();
  const tooltipPage = await openTooltip(desktop.app);
  await captureTexts(desktop.app, tooltipPage, texts);
  await tooltipPage.keyboard.press("Escape");
  await expect.poll(() => isOverlayVisible(desktop.app, "tooltip")).toBe(false);
  return { app: desktop.app, tooltipPage };
}

async function setRetention(app: ElectronApplication, page: Page, retain: boolean) {
  await page.evaluate(
    (value) =>
      window.clipboardDesktop.updateDesktopSettings({
        armoryRetainConfirmedItemInClipboard: value,
      }),
    retain,
  );
  void app;
}

test("opens bottom-center and moves the centred card without touching the clipboard", async () => {
  const { app, tooltipPage } = await seeded(["alpha clip", "bravo clip", "charlie clip"]);
  await writeClipboardText(app, "outside value");
  // Wait for the capture through the Tooltip's own history query (the Armory
  // session channel belongs to the Armory window only).
  await expect
    .poll(() =>
      tooltipPage.evaluate(
        async () =>
          (
            await window.clipboardDesktop.queryHistory({
              clientId: "armory-spec",
              token: Date.now(),
              query: "",
              category: "all",
              filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
              offset: 0,
              limit: 1,
            })
          ).items[0]?.preview,
      ),
    )
    .toBe("outside value");
  // Closing the seeding Tooltip with Escape already handed the target back.
  const handedBack = await reactivations(app);
  expect(handedBack).toEqual(["0xE2E"]);
  const page = await openArmory(app);
  await expect(hud(page)).toBeVisible();
  await expect(centre(page)).toContainText("outside value");

  const bounds = await overlayBounds(app, "armory");
  const workArea = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea);
  expect(bounds!.y + bounds!.height).toBe(workArea.y + workArea.height - 20);
  expect(bounds!.x).toBe(Math.round(workArea.x + (workArea.width - bounds!.width) / 2));

  await page.keyboard.press("ArrowRight");
  await expect(centre(page)).toContainText("charlie clip");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("1"); // empty slot: feedback only
  expect(await readClipboardText(app)).toBe("outside value");
  expect(await injections(app)).toEqual([]);
  expect(await reactivations(app)).toEqual(handedBack);

  // Dismissing hands the foreground back to the captured app, so the next
  // opening captures it again instead of finding nothing in front.
  await page.keyboard.press("Escape");
  await expect.poll(() => isOverlayVisible(app, "armory")).toBe(false);
  await expect.poll(() => reactivations(app)).toEqual([...handedBack, "0xE2E"]);
  expect(await readClipboardText(app)).toBe("outside value");
});

test("confirms into the captured target and keeps the clip when retention is on", async () => {
  const { app } = await seeded(["keep me in clipboard"]);
  const before = await reactivations(app);
  const page = await openArmory(app);
  await expect(centre(page)).toContainText("keep me in clipboard");
  await page.keyboard.press("Enter");

  await expect.poll(() => injections(app)).toEqual([
    { windowId: "0xE2E", clipboardText: "keep me in clipboard" },
  ]);
  await expect.poll(() => isOverlayVisible(app, "armory")).toBe(false);
  expect(await readClipboardText(app)).toBe("keep me in clipboard");
  // Only the paste brought the target forward; hiding added no hand-back.
  expect(await reactivations(app)).toEqual([...before, "0xE2E"]);
});

test("restores the previous clipboard after confirmation when retention is off", async () => {
  const { app, tooltipPage } = await seeded(["transient clip"]);
  await setRetention(app, tooltipPage, false);
  await writeClipboardText(app, "previous clipboard");
  const page = await openArmory(app);
  // Newest first: the just-copied value, then the seeded clip.
  await page.keyboard.press("ArrowRight");
  await expect(centre(page)).toContainText("transient clip");
  await page.keyboard.press("Enter");

  await expect.poll(() => injections(app)).toEqual([
    { windowId: "0xE2E", clipboardText: "transient clip" },
  ]);
  await expect.poll(() => readClipboardText(app)).toBe("previous clipboard");
});

test("refreshes live and hands off from the Tooltip without losing its target", async () => {
  const { app } = await seeded(["first entry"]);
  const tooltipPage = await openTooltip(app);
  const page = await openArmory(app);
  // Opening Armory closes the Tooltip without discarding its lease.
  await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);
  const tooltipState = await tooltipPage.evaluate(() =>
    window.clipboardDesktop.getOverlayState("tooltip"),
  );
  expect(tooltipState.target?.label).toBe("notepad.exe");
  await writeClipboardText(app, "arrived while open");
  // The new clip joins the carousel; the selected clip stays centred.
  await expect(hud(page)).toContainText("arrived while open", { timeout: 15_000 });
  await expect(centre(page)).toContainText("first entry");
  await expect(page.getByTestId("armory-target-status").locator(".desktop-target-label")).toHaveText("notepad.exe");

  // Armory was opened while the Tooltip owned the foreground: it inherited
  // the Tooltip's captured destination, so Enter pastes there.
  await page.keyboard.press("Enter");
  await expect.poll(() => injections(app)).toEqual([
    { windowId: "0xE2E", clipboardText: "first entry" },
  ]);
  void tooltip;
});

test("shows the copy confirmation hint until a new opening captures a target", async () => {
  const { app } = await seeded(["warmup hint clip"]);
  await setTargetAvailable(app, false);
  const page = await openArmory(app);
  const hint = page.getByTestId("armory-confirm-hint");
  await expect(hint).toHaveText("Invio Copia");
  await page.keyboard.press("Escape");
  await expect.poll(() => isOverlayVisible(app, "armory")).toBe(false);
  await setTargetAvailable(app, true);
  await setTargetReadiness(app, "starting");
  await openArmory(app);
  await expect(page.getByTestId("armory-target-status")).toHaveAttribute("data-target", "starting");
  await expect(hint).toHaveText("Invio Copia");
  await setTargetReadiness(app, "ready");
  await expect(page.getByTestId("armory-target-status")).toHaveAttribute("data-target", "ready-next-open");
  await expect(hint).toHaveText("Invio Copia");
  await page.keyboard.press("Escape");
  await expect.poll(() => isOverlayVisible(app, "armory")).toBe(false);
  await openArmory(app);
  await expect(hint).toHaveText("Invio Incolla");
});
