import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DesktopSecurity from "../../../src/components/DesktopSecurity.vue";
const api = {
  prepareEncryption: vi.fn(),
  enableEncryption: vi.fn(),
  resetPassphrase: vi.fn(),
  rotatePassphrase: vi.fn(),
};
beforeEach(() => {
  vi.resetAllMocks();
  Object.defineProperty(window, "clipboardDesktop", {
    configurable: true,
    value: api,
  });
  api.prepareEncryption.mockResolvedValue("ABCDE-FGHIJ");
});
const plain = { mode: "plain" as const, locked: false, keyVersion: 0 };
const encrypted = { mode: "encrypted" as const, locked: true, keyVersion: 1 };
describe("Settings security", () => {
  it("prepares a key and enables encryption with validated passphrases", async () => {
    api.enableEncryption.mockResolvedValue({ success: true });
    const wrapper = mount(DesktopSecurity, {
      props: { status: plain, failed: false },
    });
    await wrapper.get('[data-testid="crypto-enable-start"]').trigger("click");
    await flushPromises();
    expect(
      wrapper.find('[data-testid="crypto-enable-recovery-key"]').exists(),
    ).toBe(false);
    expect(api.prepareEncryption).not.toHaveBeenCalled();
    expect(
      wrapper
        .get('[data-testid="crypto-enable-continue"]')
        .attributes("disabled"),
    ).toBeDefined();
    await wrapper
      .get('[data-testid="crypto-enable-passphrase"]')
      .setValue("password123");
    await wrapper
      .get('[data-testid="crypto-enable-repeat"]')
      .setValue("password123");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(
      wrapper.get('[data-testid="crypto-enable-recovery-key"]').text(),
    ).toBe("ABCDE-FGHIJ");
    expect(wrapper.text()).toContain("I browser associati verranno scollegati");
    await wrapper
      .get('[data-testid="crypto-enable-confirmation"]')
      .setValue("ABCDE-FGHIJ");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(api.enableEncryption).toHaveBeenCalledWith(
      "password123",
      "ABCDE-FGHIJ",
    );
    expect(
      wrapper.get('[data-testid="crypto-action-success"]').text(),
    ).toContain("Cifratura attivata");
    expect(
      wrapper.get('[data-testid="crypto-action-success"]').text(),
    ).toContain("sezione Browser associati");
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });
  it.each([
    ["WRONG_RECOVERY_KEY", "Chiave di recupero non corretta."],
    ["BUSY", "Operazione già in corso."],
  ])("maps reset error %s", async (error, message) => {
    api.resetPassphrase.mockResolvedValue({ success: false, error });
    const wrapper = mount(DesktopSecurity, {
      props: { status: encrypted, failed: false },
    });
    await wrapper.get('[data-testid="crypto-forgot-start"]').trigger("click");
    await wrapper
      .get('[data-testid="crypto-forgot-recovery"]')
      .setValue("ABCDE-FGHIJ");
    await wrapper
      .get('[data-testid="crypto-forgot-passphrase"]')
      .setValue("password123");
    await wrapper
      .get('[data-testid="crypto-forgot-repeat"]')
      .setValue("password123");
    await wrapper.findAll("form")[1]!.trigger("submit");
    await flushPromises();
    expect(wrapper.get('[data-testid="crypto-forgot-error"]').text()).toBe(
      message,
    );
  });
  it("maps enable confirmation errors and keeps the recovery key available", async () => {
    api.enableEncryption.mockResolvedValue({
      success: false,
      error: "RECOVERY_MISMATCH",
    });
    const wrapper = mount(DesktopSecurity, {
      props: { status: plain, failed: false },
    });
    await wrapper.get('[data-testid="crypto-enable-start"]').trigger("click");
    await flushPromises();
    await wrapper
      .get('[data-testid="crypto-enable-passphrase"]')
      .setValue("password123");
    await wrapper
      .get('[data-testid="crypto-enable-repeat"]')
      .setValue("password123");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    await wrapper
      .get('[data-testid="crypto-enable-confirmation"]')
      .setValue("WRONG");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(wrapper.get('[data-testid="crypto-enable-error"]').text()).toContain(
      "non corrisponde",
    );
    expect(
      wrapper.get('[data-testid="crypto-enable-recovery-key"]').text(),
    ).toBe("ABCDE-FGHIJ");
  });
  it("resets a forgotten passphrase and clears sensitive inputs on success", async () => {
    api.resetPassphrase.mockResolvedValue({ success: true });
    const wrapper = mount(DesktopSecurity, {
      props: { status: encrypted, failed: false },
    });
    await wrapper.get('[data-testid="crypto-forgot-start"]').trigger("click");
    await wrapper
      .get('[data-testid="crypto-forgot-recovery"]')
      .setValue("ABCDE-FGHIJ");
    await wrapper
      .get('[data-testid="crypto-forgot-passphrase"]')
      .setValue("password123");
    await wrapper
      .get('[data-testid="crypto-forgot-repeat"]')
      .setValue("password123");
    await wrapper.findAll("form")[1]!.trigger("submit");
    await flushPromises();
    expect(api.resetPassphrase).toHaveBeenCalledWith(
      "ABCDE-FGHIJ",
      "password123",
    );
    expect(
      wrapper.get('[data-testid="crypto-action-success"]').text(),
    ).toContain("reimpostata");
    expect(
      wrapper.find('[data-testid="crypto-forgot-passphrase"]').exists(),
    ).toBe(false);
  });
  it("distinguishes a wrong current passphrase during rotation", async () => {
    api.rotatePassphrase.mockResolvedValue({
      success: false,
      error: "WRONG_PASSPHRASE",
    });
    const wrapper = mount(DesktopSecurity, {
      props: { status: { ...encrypted, locked: false }, failed: false },
    });
    await wrapper.get("#rotation-current").setValue("wrong");
    await wrapper
      .get('[data-testid="crypto-rotate-passphrase"]')
      .setValue("password123");
    await wrapper
      .get('[data-testid="crypto-rotate-repeat"]')
      .setValue("password123");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe(
      "Passphrase non corretta.",
    );
  });
  it("returns from recovery to retained passphrases and keeps migration busy", async () => {
    const pending = Promise.withResolvers<{ success: boolean }>();
    api.enableEncryption.mockReturnValue(pending.promise);
    const wrapper = mount(DesktopSecurity, {
      props: { status: plain, failed: false },
    });
    await wrapper.get('[data-testid="crypto-enable-start"]').trigger("click");
    await wrapper
      .get('[data-testid="crypto-enable-passphrase"]')
      .setValue("password123");
    await wrapper
      .get('[data-testid="crypto-enable-repeat"]')
      .setValue("password123");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    await wrapper.get('[data-testid="crypto-enable-back"]').trigger("click");
    expect(
      wrapper.find('[data-testid="crypto-enable-recovery-key"]').exists(),
    ).toBe(false);
    expect(
      wrapper.get<HTMLInputElement>('[data-testid="crypto-enable-passphrase"]')
        .element.value,
    ).toBe("password123");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    await wrapper
      .get('[data-testid="crypto-enable-confirmation"]')
      .setValue("ABCDE-FGHIJ");
    await wrapper.get("form").trigger("submit");
    expect(
      wrapper.get('[data-testid="crypto-enable-submit"]').text(),
    ).toContain("Cifratura in corso");
    expect(
      wrapper
        .get('[data-testid="crypto-enable-submit"]')
        .attributes("disabled"),
    ).toBeDefined();
    expect(
      wrapper.get('[data-testid="crypto-enable-back"]').attributes("disabled"),
    ).toBeDefined();
    pending.resolve({ success: true });
    await flushPromises();
    expect(
      wrapper.get('[data-testid="crypto-action-success"]').text(),
    ).toContain("Cifratura attivata");
  });
});
