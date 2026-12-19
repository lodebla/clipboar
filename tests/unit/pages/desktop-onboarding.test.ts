import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import DesktopOnboardingPage from "../../../src/pages/DesktopOnboardingPage";
import type { DesktopOnboardingState } from "../../../src/types/desktop-bridge";
import { click, query, renderComponent, settle } from "../preact-dom";

it("keeps pairing as the next step after a delayed login save and allows retry", async () => {
  const state: DesktopOnboardingState = {
    active: true, completedAt: null, browserPairing: "pending", profileMode: "plain",
    launchAtLogin: true, shortcuts: { toggleTooltip: "", toggleArmory: "", pauseWatcher: "" },
    shortcutConflicts: [], directPaste: false,
  };
  const failed = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  const updateDesktopSettings = vi.fn()
    .mockReturnValueOnce(failed.promise)
    .mockReturnValue(saved.promise);
  vi.stubGlobal("clipboardDesktop", {
    getOnboardingState: async () => state,
    getSharedSettings: async () => ({}),
    onSettingsInvalidated: () => () => {},
    updateDesktopSettings,
    getPairingState: async () => ({ paired: [] }),
    onPairingChanged: () => () => {},
  });

  try {
    const { container, unmount } = renderComponent(DesktopOnboardingPage);
    await settle();
    const next = () => query<HTMLButtonElement>(container, '[data-testid="onboarding-next"]');
    await click(next());
    failed.reject(new Error("offline"));
    await settle();
    expect(query(container, '[role="alert"]').textContent).toContain("avvio automatico");
    expect(next().disabled).toBe(false);

    await act(async () => {
      next().click();
      next().click();
    });
    expect(next().disabled).toBe(true);
    expect(updateDesktopSettings).toHaveBeenCalledTimes(2);
    saved.resolve();
    await settle();
    expect(query(container, '[data-testid="onboarding-pairing"]')).toBeTruthy();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(next().disabled).toBe(true);
    await click(query(container, '[data-testid="onboarding-postpone"]'));
    await click(next());
    expect(query(container, '[data-testid="onboarding-shortcuts"]')).toBeTruthy();
    unmount();
  } finally {
    vi.unstubAllGlobals();
  }
});
