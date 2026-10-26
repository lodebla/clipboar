import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import DesktopIgnoredApps from "../../../src/components/DesktopIgnoredApps.vue";
import { createDefaultDesktopSettings, type DesktopSurfaceSettings } from "../../../src/shared/desktop-settings";

function setup(apps: string[] = []) {
  const settings = { ...createDefaultDesktopSettings(), ignoredApps: apps };
  const desktop = {
    pickIgnoredAppExecutable: vi.fn().mockResolvedValue("C:\\Apps\\Editor.EXE"),
    getIgnoredAppIcon: vi.fn().mockResolvedValue("data:image/png;base64,aWNvbg=="),
    updateDesktopSettings: vi.fn(async (patch: Partial<DesktopSurfaceSettings>) => ({ ...settings, ...patch })),
  };
  Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: desktop });
  const wrapper = mount(DesktopIgnoredApps, { props: { apps }, global: { stubs: {
    "q-icon": true,
    "q-btn": { props: ["label", "disable"], template: '<button :disabled="disable">{{ label }}<slot /></button>' },
  } } });
  return { desktop, wrapper };
}

describe("desktop ignored apps", () => {
  it("shows executable names and paths and persists removal", async () => {
    const { desktop, wrapper } = setup(["c:/apps/editor.exe"]);
    expect(wrapper.text()).toContain("editor.exe");
    expect(wrapper.text()).toContain("c:/apps/editor.exe");
    await wrapper.get('[aria-label="Rimuovi editor.exe"]').trigger("click");
    await flushPromises();
    expect(desktop.updateDesktopSettings).toHaveBeenCalledWith({ ignoredApps: [] });
    expect(wrapper.emitted("updated")?.[0]?.[0]).toMatchObject({ ignoredApps: [] });
    wrapper.unmount();
  });

  it("normalizes picked paths and does not save cancellation or duplicates", async () => {
    const { desktop, wrapper } = setup();
    await wrapper.get('[data-testid="pick-ignored-app"]').trigger("click");
    await flushPromises();
    expect(desktop.updateDesktopSettings).toHaveBeenCalledWith({ ignoredApps: ["c:/apps/editor.exe"] });
    await wrapper.setProps({ apps: ["c:/apps/editor.exe"] });
    desktop.updateDesktopSettings.mockClear();
    await wrapper.get('[data-testid="pick-ignored-app"]').trigger("click");
    await flushPromises();
    expect(desktop.updateDesktopSettings).not.toHaveBeenCalled();
    desktop.pickIgnoredAppExecutable.mockResolvedValue(null);
    await wrapper.get('[data-testid="pick-ignored-app"]').trigger("click");
    await flushPromises();
    expect(desktop.updateDesktopSettings).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("loads permitted icons and falls back when the icon is unavailable", async () => {
    const { desktop, wrapper } = setup(["editor.exe"]);
    await flushPromises();
    expect(desktop.getIgnoredAppIcon).toHaveBeenCalledWith("editor.exe");
    expect(wrapper.get("img").attributes("src")).toBe("data:image/png;base64,aWNvbg==");
    desktop.getIgnoredAppIcon.mockResolvedValue(null);
    await wrapper.setProps({ apps: ["other.exe"] });
    await flushPromises();
    expect(wrapper.find("img").exists()).toBe(false);
    wrapper.unmount();
  });

  it("keeps the list unchanged and reports a failed save", async () => {
    const { desktop, wrapper } = setup(["editor.exe"]);
    desktop.updateDesktopSettings.mockRejectedValue(new Error("private path"));
    await wrapper.get('[aria-label="Rimuovi editor.exe"]').trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe("Impossibile aggiornare le app ignorate.");
    expect(wrapper.emitted("updated")).toBeUndefined();
    expect(wrapper.text()).toContain("editor.exe");
    wrapper.unmount();
  });
});
