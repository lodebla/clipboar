import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import FirstRunPage from "../../../src/pages/FirstRunPage.vue";
const desktop = {
  getSharedSettings: vi.fn().mockRejectedValue(new Error("No profile")),
  onSettingsInvalidated: vi.fn().mockReturnValue(vi.fn()),
  generateRecoveryKey: vi.fn(),
  createProfile: vi.fn(),
};
beforeEach(() => {
  Object.defineProperty(window, "clipboardDesktop", {
    configurable: true,
    value: desktop,
  });
  desktop.generateRecoveryKey.mockResolvedValue("ABCDE-FGHIJ");
  desktop.createProfile.mockResolvedValue({
    success: false,
    error: "RECOVERY_KEY_MISMATCH",
  });
});
describe("first run", () => {
  it("requires an explicit selection and explains invalid passphrases", async () => {
    const wrapper = mount(FirstRunPage);
    expect(
      wrapper.get('[data-testid="first-run-continue"]').attributes("disabled"),
    ).toBeDefined();
    await wrapper
      .get('[aria-label="Profilo cifrato (consigliato)"]')
      .trigger("click");
    await wrapper
      .get('[data-testid="first-run-passphrase"]')
      .setValue("        ");
    expect(
      wrapper.get('[data-testid="first-run-passphrase-issue"]').text(),
    ).toContain("spazi");
    await wrapper
      .get('[data-testid="first-run-passphrase"]')
      .setValue("password123");
    await wrapper
      .get('[data-testid="first-run-passphrase-repeat"]')
      .setValue("different");
    expect(
      wrapper.get('[data-testid="first-run-repeat-issue"]').text(),
    ).toContain("non corrispondono");
    await wrapper
      .get('[data-testid="first-run-passphrase-repeat"]')
      .setValue("password123");
    await wrapper.get('[data-testid="first-run-continue"]').trigger("click");
    await flushPromises();
    expect(
      wrapper.get('[data-testid="first-run-step"]').attributes("aria-valuenow"),
    ).toBe("2");
    expect(wrapper.find('[data-testid="first-run-copy-key"]').exists()).toBe(
      true,
    );
    await wrapper
      .get('[data-testid="first-run-recovery-confirm"]')
      .setValue("wrong");
    await wrapper.get('[data-testid="first-run-create"]').trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-testid="first-run-error"]').text()).toContain(
      "non corrisponde",
    );
    wrapper.unmount();
  });
  it("creates a plain profile and describes later encryption", async () => {
    const wrapper = mount(FirstRunPage);
    await wrapper.get('[aria-label="Profilo non cifrato"]').trigger("click");
    expect(wrapper.text()).toContain("Impostazioni > Sicurezza");
    await wrapper.get('[data-testid="first-run-continue"]').trigger("click");
    await flushPromises();
    expect(desktop.createProfile).toHaveBeenCalledWith({ mode: "plain" });
    wrapper.unmount();
  });
  it("counts Unicode code points and rejects overlong passphrases inline", async () => {
    const wrapper = mount(FirstRunPage);
    await wrapper.get('[aria-label="Profilo cifrato (consigliato)"]').trigger("click");
    const passphrase = wrapper.get('[data-testid="first-run-passphrase"]');
    const repeat = wrapper.get('[data-testid="first-run-passphrase-repeat"]');
    await passphrase.setValue("😀".repeat(7));
    await repeat.setValue("😀".repeat(7));
    expect(wrapper.get('[data-testid="first-run-continue"]').attributes("disabled")).toBeDefined();
    await passphrase.setValue("😀".repeat(8));
    await repeat.setValue("😀".repeat(8));
    expect(wrapper.get('[data-testid="first-run-continue"]').attributes("disabled")).toBeUndefined();
    await passphrase.setValue("x".repeat(1025));
    expect(wrapper.get('[data-testid="first-run-passphrase-issue"]').text()).toContain("1024");
    expect(wrapper.get('[data-testid="first-run-continue"]').attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });
  it("disables actions while preparing the recovery key", async () => {
    const pending = Promise.withResolvers<string>();
    desktop.generateRecoveryKey.mockReturnValueOnce(pending.promise);
    const wrapper = mount(FirstRunPage);
    await wrapper.get('[aria-label="Profilo cifrato (consigliato)"]').trigger("click");
    await wrapper.get('[data-testid="first-run-passphrase"]').setValue("password123");
    await wrapper.get('[data-testid="first-run-passphrase-repeat"]').setValue("password123");
    await wrapper.get('[data-testid="first-run-continue"]').trigger("click");
    expect(wrapper.get('[data-testid="first-run-continue"]').attributes("disabled")).toBeDefined();
    expect(wrapper.get('[data-testid="first-run-toggle-visibility"]').attributes("disabled")).toBeDefined();
    pending.resolve("ABCDE-FGHIJ");
    await flushPromises();
    expect(wrapper.get('[data-testid="first-run-copy-key"]').attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });
  it("supports radio-card keyboard navigation with a single tab stop", async () => {
    const wrapper = mount(FirstRunPage, { attachTo: document.body });
    const encrypted = wrapper.get('[data-mode="encrypted"]');
    const plain = wrapper.get('[data-mode="plain"]');
    expect(encrypted.attributes("tabindex")).toBe("0");
    expect(plain.attributes("tabindex")).toBe("-1");
    await encrypted.trigger("keydown", { key: "ArrowRight" });
    expect(plain.attributes("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(plain.element);
    await plain.trigger("keydown", { key: "Home" });
    expect(encrypted.attributes("aria-checked")).toBe("true");
    wrapper.unmount();
  });
});
