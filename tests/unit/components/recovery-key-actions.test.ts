import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import RecoveryKeyActions from "../../../src/components/RecoveryKeyActions.vue";
afterEach(() => vi.restoreAllMocks());
describe("recovery key actions", () => {
  it("copies the key and provides feedback", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const wrapper = mount(RecoveryKeyActions, {
      props: { recoveryKey: "ABCDE", prefix: "key" },
    });
    await wrapper.get('[data-testid="key-copy-key"]').trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith("ABCDE");
    expect(wrapper.text()).toContain("Copiata");
  });
  it("downloads a text file and disables both actions while busy", async () => {
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn().mockReturnValue("blob:key"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        expect(this.download).toBe("clipboard-manager-chiave-di-recupero.txt");
      });
    const wrapper = mount(RecoveryKeyActions, {
      props: { recoveryKey: "ABCDE", prefix: "key" },
    });
    await wrapper.get('[data-testid="key-save-key"]').trigger("click");
    expect(click).toHaveBeenCalledOnce();
    await wrapper.setProps({ busy: true });
    expect(
      wrapper
        .findAll("button")
        .every((button) => button.attributes("disabled") !== undefined),
    ).toBe(true);
  });
});
