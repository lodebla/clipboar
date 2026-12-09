import { expect, test } from "@playwright/test";
import { launchDesktop, type DesktopApp } from "./desktop-app";
import { captureTexts, isOverlayVisible, leaveApp, openTooltip, type TauriWindow, windowAt } from "./windows";

let desktop: DesktopApp | undefined;

test.afterEach(async () => {
  await desktop?.close();
  desktop = undefined;
});

for (const surface of ["tooltip", "quick-armory"] as const) {
  test(`${surface} opens copy-only while the paste helper starts, then connects on the next opening`, async () => {
    desktop = await launchDesktop();
    const app = desktop;
    const seedWindow = await openTooltip(app);
    await captureTexts(app, seedWindow, ["warmup clip"]);
    await seedWindow.press("Escape");
    await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);

    await app.control.setTargetReadiness("starting");
    const route = surface === "tooltip" ? "tooltip" : "armory";
    const overlaySurface = surface === "tooltip" ? "tooltip" : "quick-armory";
    const targetId = surface === "tooltip" ? "tooltip-target-status" : "armory-target-status";
    const targetAttribute = surface === "tooltip" ? "data-state" : "data-target";
    // Windows: open from another application, as the shortcut does (see leaveApp).
    if (process.platform === "win32") await leaveApp(app);
    await app.control.toggleOverlay(overlaySurface);
    let window: TauriWindow = await windowAt(app, route, surface === "tooltip" ? "tooltip" : "armory");
    const chip = await window.testId(targetId);
    await expect.poll(() => isOverlayVisible(app, route)).toBe(true);
    await expect.poll(() => chip.getAttribute(targetAttribute)).toBe("starting");

    if (surface === "tooltip") {
      await window.focus(await window.role("textbox"));
      await window.press("ArrowDown");
    }
    await app.control.writeClipboardText("");
    expect(await app.control.readClipboardText()).toBe("");
    await window.press("Enter");
    await expect.poll(() => app.control.readClipboardText()).toBe("warmup clip");
    expect(await app.control.injections()).toEqual([]);

    await app.control.setTargetReadiness("ready");
    await expect.poll(() => chip.getAttribute(targetAttribute)).toBe("ready-next-open");
    if (await isOverlayVisible(app, route)) await window.press("Escape");
    await expect.poll(() => isOverlayVisible(app, route)).toBe(false);

    if (process.platform === "win32") await leaveApp(app);
    await app.control.toggleOverlay(overlaySurface);
    window = await windowAt(app, route, surface === "tooltip" ? "tooltip" : "armory");
    const reloadedChip = await window.testId(targetId);
    await expect.poll(() => isOverlayVisible(app, route)).toBe(true);
    await expect.poll(() => reloadedChip.getAttribute(targetAttribute)).toBe("connected");
  });
}
