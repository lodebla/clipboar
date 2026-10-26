import { expect, test } from "@playwright/test";
import type { DesktopApp } from "./electron-app";
import {
  captureTexts, injections, isOverlayVisible, launchDesktop, openTooltip,
  overlayPage, readClipboardText, setTargetReadiness, toggleOverlayShortcut, tooltip, writeClipboardText,
} from "./electron-app";

let desktop: DesktopApp;
test.afterEach(async () => { await desktop?.close(); });

for (const surface of ["tooltip", "quick-armory"] as const) {
  test(`${surface} shortcut opens copy-only while helper starts and connects on next opening`, async () => {
    desktop = await launchDesktop();
    const { app } = desktop;
    const seedPage = await openTooltip(app);
    await captureTexts(app, seedPage, ["warmup clip"]);
    await seedPage.keyboard.press("Escape");
    await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);
    await setTargetReadiness(app, "starting");
    const route = surface === "tooltip" ? "tooltip" : "armory";
    const page = await overlayPage(app, route);
    const chip = page.getByTestId(surface === "tooltip" ? "tooltip-target-status" : "armory-target-status");
    const attribute = surface === "tooltip" ? "data-state" : "data-target";
    await toggleOverlayShortcut(app, surface);
    await expect.poll(() => isOverlayVisible(app, route)).toBe(true);
    await expect(chip).toHaveAttribute(attribute, "starting");
    if (surface === "tooltip") await tooltip(page).getByRole("textbox").first().press("ArrowDown");
    await writeClipboardText(app, "");
    expect(await readClipboardText(app)).toBe("");
    await page.keyboard.press("Enter");
    await expect.poll(() => readClipboardText(app)).toBe("warmup clip");
    expect(await injections(app)).toEqual([]);
    await setTargetReadiness(app, "ready");
    await expect(chip).toHaveAttribute(attribute, "ready-next-open");
    // Copy-only feedback may close the overlay itself; otherwise dismiss it.
    if (await isOverlayVisible(app, route)) await page.keyboard.press("Escape");
    await expect.poll(() => isOverlayVisible(app, route)).toBe(false);
    await toggleOverlayShortcut(app, surface);
    await expect.poll(() => isOverlayVisible(app, route)).toBe(true);
    await expect(chip).toHaveAttribute(attribute, "connected");
  });
}
