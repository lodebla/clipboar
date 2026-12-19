import { describe, expect, it, vi } from "vitest";
import DesktopIgnoredApps from "../../../src/components/DesktopIgnoredApps";
import { createDefaultDesktopSettings, type DesktopSurfaceSettings } from "../../../src/shared/desktop-settings";
import { click, query, renderComponent, settle, text } from "../preact-dom";

function setup(apps: string[] = []) {
  const settings = { ...createDefaultDesktopSettings(), ignoredApps: apps };
  const desktop = {
    pickIgnoredAppExecutable: vi.fn().mockResolvedValue("C:\\Apps\\Editor.EXE"),
    getIgnoredAppIcon: vi.fn().mockResolvedValue("data:image/png;base64,aWNvbg=="),
    updateDesktopSettings: vi.fn(async (patch: Partial<DesktopSurfaceSettings>) => ({ ...settings, ...patch })),
  };
  Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: desktop });
  const onUpdated = vi.fn();
  return { desktop, onUpdated, ...renderComponent(DesktopIgnoredApps, { apps, onUpdated }) };
}

describe("desktop ignored apps", () => {
  it("shows executable names and paths and persists removal", async () => {
    const { desktop, container, onUpdated } = setup(["c:/apps/editor.exe"]);
    expect(text(container)).toContain("editor.exe");
    expect(text(container)).toContain("c:/apps/editor.exe");
    await click(query(container, '[aria-label="Rimuovi editor.exe"]'));
    await settle();
    expect(desktop.updateDesktopSettings).toHaveBeenCalledWith({ ignoredApps: [] });
    expect(onUpdated.mock.calls[0]?.[0]).toMatchObject({ ignoredApps: [] });
  });

  it("returns to the picker after the focused remove action disappears", async () => {
    const { container, rerender } = setup(["editor.exe"]);
    const remove = query(container, '[aria-label="Rimuovi editor.exe"]');
    remove.focus();
    await click(remove);
    await settle();
    await rerender({ apps: [] });
    expect(document.activeElement).toBe(query(container, '[data-testid="pick-ignored-app"]'));
  });

  it("normalizes picked paths and does not save cancellation or duplicates", async () => {
    const { desktop, container, rerender } = setup();
    await click(query(container, '[data-testid="pick-ignored-app"]'));
    await settle();
    expect(desktop.updateDesktopSettings).toHaveBeenCalledWith({ ignoredApps: ["c:/apps/editor.exe"] });
    await rerender({ apps: ["c:/apps/editor.exe"] });
    desktop.updateDesktopSettings.mockClear();
    await click(query(container, '[data-testid="pick-ignored-app"]'));
    await settle();
    expect(desktop.updateDesktopSettings).not.toHaveBeenCalled();
    desktop.pickIgnoredAppExecutable.mockResolvedValue(null);
    await click(query(container, '[data-testid="pick-ignored-app"]'));
    await settle();
    expect(desktop.updateDesktopSettings).not.toHaveBeenCalled();
  });

  it("loads permitted icons and falls back when the icon is unavailable", async () => {
    const { desktop, container, rerender } = setup(["editor.exe"]);
    await settle();
    expect(desktop.getIgnoredAppIcon).toHaveBeenCalledWith("editor.exe");
    expect(query(container, "img").getAttribute("src")).toBe("data:image/png;base64,aWNvbg==");
    desktop.getIgnoredAppIcon.mockResolvedValue(null);
    await rerender({ apps: ["other.exe"] });
    await settle();
    expect(container.querySelector("img")).toBeNull();
  });

  it("keeps the list unchanged and reports a failed save", async () => {
    const { desktop, container, onUpdated } = setup(["editor.exe"]);
    desktop.updateDesktopSettings.mockRejectedValue(new Error("private path"));
    await click(query(container, '[aria-label="Rimuovi editor.exe"]'));
    await settle();
    expect(text(query(container, '[role="alert"]'))).toBe("Impossibile aggiornare le app ignorate.");
    expect(onUpdated).not.toHaveBeenCalled();
    expect(text(container)).toContain("editor.exe");
  });
});
