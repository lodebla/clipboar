import { afterEach, describe, expect, it, vi } from "vitest";
import DesktopOnboardingPage from "../../../src/pages/DesktopOnboardingPage";
import FirstRunPage from "../../../src/pages/FirstRunPage";
import { renderComponent, settle } from "../preact-dom";

const getSharedSettings = vi.fn();
const getOnboardingState = vi.fn().mockRejectedValue(new Error("No profile"));
let invalidate: (() => void) | undefined;
const unsubscribe = vi.fn();
const desktop = {
  getSharedSettings, getOnboardingState,
  onSettingsInvalidated: vi.fn((listener: () => void) => { invalidate = listener; return unsubscribe; }),
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  invalidate = undefined;
});

describe.each([
  ["first run", FirstRunPage],
  ["onboarding", DesktopOnboardingPage],
])("%s desktop window", (_label, Page) => {
  it("uses shared theme and refreshes on desktop settings invalidation", async () => {
    Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: desktop });
    getSharedSettings.mockResolvedValueOnce({ themeName: "noir" });
    const { unmount } = renderComponent(Page);
    try {
      await settle();
      expect(document.documentElement.dataset.theme).toBe("noir");
      getSharedSettings.mockResolvedValueOnce({ themeName: "phosphor" });
      invalidate?.();
      await settle();
      expect(document.documentElement.dataset.theme).toBe("phosphor");
    } finally {
      unmount();
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});

it.each([
  [true, "midnight"],
  [false, "light"],
] as const)("uses system theme before the profile exists (%s)", async (dark, expected) => {
  Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: desktop });
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: dark, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  getSharedSettings.mockRejectedValueOnce(new Error("No profile"));
  const { unmount } = renderComponent(FirstRunPage);
  await settle();
  expect(document.documentElement.dataset.theme).toBe(expected);
  unmount();
});
