import { flushPromises, shallowMount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import DesktopOnboardingPage from "../../../src/pages/DesktopOnboardingPage.vue";
import FirstRunPage from "../../../src/pages/FirstRunPage.vue";

vi.mock("vue-router", () => ({ useRouter: () => ({ replace: vi.fn() }) }));

const getSharedSettings = vi.fn();
const getOnboardingState = vi.fn().mockRejectedValue(new Error("No profile"));
let invalidate: (() => void) | undefined;
const unsubscribe = vi.fn();
const desktop = {
  getSharedSettings,
  getOnboardingState,
  onSettingsInvalidated: vi.fn((listener: () => void) => {
    invalidate = listener;
    return unsubscribe;
  }),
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
    Object.defineProperty(window, "clipboardDesktop", {
      configurable: true,
      value: desktop,
    });
    getSharedSettings.mockResolvedValueOnce({ themeName: "noir" });
    const wrapper = shallowMount(Page);
    try {
      await flushPromises();
      expect(document.documentElement.dataset.theme).toBe("noir");
      getSharedSettings.mockResolvedValueOnce({ themeName: "phosphor" });
      invalidate?.();
      await flushPromises();
      expect(document.documentElement.dataset.theme).toBe("phosphor");
    } finally {
      wrapper.unmount();
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});

it.each([
  [true, "midnight"],
  [false, "light"],
] as const)(
  "uses system theme before the profile exists (%s)",
  async (dark, expected) => {
    Object.defineProperty(window, "clipboardDesktop", {
      configurable: true,
      value: desktop,
    });
    vi.stubGlobal(
      "matchMedia",
      vi
        .fn()
        .mockReturnValue({
          matches: dark,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
    );
    getSharedSettings.mockRejectedValueOnce(new Error("No profile"));
    const wrapper = shallowMount(FirstRunPage);
    await flushPromises();
    expect(document.documentElement.dataset.theme).toBe(expected);
    wrapper.unmount();
  },
);
