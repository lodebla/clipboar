import { beforeEach, describe, expect, it, vi } from "vitest";
import FirstRunPage from "../../../src/pages/FirstRunPage";
import { click, input, key, query, renderComponent, settle, text } from "../preact-dom";

const desktop = {
  getSharedSettings: vi.fn().mockRejectedValue(new Error("No profile")),
  onSettingsInvalidated: vi.fn().mockReturnValue(vi.fn()),
  generateRecoveryKey: vi.fn(), createProfile: vi.fn(),
};
beforeEach(() => {
  Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: desktop });
  desktop.generateRecoveryKey.mockResolvedValue("ABCDE-FGHIJ");
  desktop.createProfile.mockResolvedValue({ success: false, error: "RECOVERY_KEY_MISMATCH" });
});

describe("first run", () => {
  it("requires an explicit selection and explains invalid passphrases", async () => {
    const { container } = renderComponent(FirstRunPage);
    expect(query<HTMLButtonElement>(container, '[data-testid="first-run-continue"]').disabled).toBe(true);
    await click(query(container, '[aria-label="Profilo cifrato (consigliato)"]'));
    await input(query<HTMLInputElement>(container, '[data-testid="first-run-passphrase"]'), "        ");
    expect(text(query(container, '[data-testid="first-run-passphrase-issue"]'))).toContain("spazi");
    await input(query<HTMLInputElement>(container, '[data-testid="first-run-passphrase"]'), "password123");
    await input(query<HTMLInputElement>(container, '[data-testid="first-run-passphrase-repeat"]'), "different");
    expect(text(query(container, '[data-testid="first-run-repeat-issue"]'))).toContain("non corrispondono");
    await input(query<HTMLInputElement>(container, '[data-testid="first-run-passphrase-repeat"]'), "password123");
    await click(query(container, '[data-testid="first-run-continue"]'));
    await settle();
    expect(query(container, '[data-testid="first-run-step"]').getAttribute("aria-valuenow")).toBe("2");
    expect(container.querySelector('[data-testid="first-run-copy-key"]')).not.toBeNull();
    await input(query<HTMLInputElement>(container, '[data-testid="first-run-recovery-confirm"]'), "wrong");
    await click(query(container, '[data-testid="first-run-create"]'));
    await settle();
    expect(text(query(container, '[data-testid="first-run-error"]'))).toContain("non corrisponde");
    await click(query(container, ".setup-secondary"));
    expect(document.activeElement).toBe(query(container, "h1"));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await click(query(container, '[data-testid="first-run-continue"]'));
    await settle();
    expect(query<HTMLInputElement>(container, "#recovery-confirm").value).toBe("");
    expect(query<HTMLButtonElement>(container, '[data-testid="first-run-create"]').disabled).toBe(true);
  });

  it("creates a plain profile and describes later encryption", async () => {
    const { container } = renderComponent(FirstRunPage);
    await click(query(container, '[aria-label="Profilo non cifrato"]'));
    expect(text(container)).toContain("Impostazioni > Sicurezza");
    await click(query(container, '[data-testid="first-run-continue"]'));
    await settle();
    expect(desktop.createProfile).toHaveBeenCalledWith({ mode: "plain" });
  });

  it("counts Unicode code points and rejects overlong passphrases inline", async () => {
    const { container } = renderComponent(FirstRunPage);
    await click(query(container, '[aria-label="Profilo cifrato (consigliato)"]'));
    const passphrase = query<HTMLInputElement>(container, '[data-testid="first-run-passphrase"]');
    const repeat = query<HTMLInputElement>(container, '[data-testid="first-run-passphrase-repeat"]');
    await input(passphrase, "😀".repeat(7));
    await input(repeat, "😀".repeat(7));
    expect(query<HTMLButtonElement>(container, '[data-testid="first-run-continue"]').disabled).toBe(true);
    await input(passphrase, "😀".repeat(8));
    await input(repeat, "😀".repeat(8));
    expect(query<HTMLButtonElement>(container, '[data-testid="first-run-continue"]').disabled).toBe(false);
    await input(passphrase, "x".repeat(1025));
    expect(text(query(container, '[data-testid="first-run-passphrase-issue"]'))).toContain("1024");
    expect(query<HTMLButtonElement>(container, '[data-testid="first-run-continue"]').disabled).toBe(true);
  });

  it("disables actions while preparing the recovery key", async () => {
    const pending = Promise.withResolvers<string>();
    desktop.generateRecoveryKey.mockReturnValueOnce(pending.promise);
    const { container } = renderComponent(FirstRunPage);
    await click(query(container, '[aria-label="Profilo cifrato (consigliato)"]'));
    await input(query<HTMLInputElement>(container, '[data-testid="first-run-passphrase"]'), "password123");
    await input(query<HTMLInputElement>(container, '[data-testid="first-run-passphrase-repeat"]'), "password123");
    await click(query(container, '[data-testid="first-run-continue"]'));
    expect(query<HTMLButtonElement>(container, '[data-testid="first-run-continue"]').disabled).toBe(true);
    expect(query<HTMLButtonElement>(container, '[data-testid="first-run-toggle-visibility"]').disabled).toBe(true);
    pending.resolve("ABCDE-FGHIJ");
    await settle();
    expect(query<HTMLButtonElement>(container, '[data-testid="first-run-copy-key"]').disabled).toBe(false);
    expect(document.activeElement).toBe(query(container, "h1"));
  });

  it("supports radio-card keyboard navigation with a single tab stop", async () => {
    const { container } = renderComponent(FirstRunPage);
    const encrypted = query(container, '[data-mode="encrypted"]');
    const plain = query(container, '[data-mode="plain"]');
    expect(encrypted.getAttribute("tabindex")).toBe("0");
    expect(plain.getAttribute("tabindex")).toBe("-1");
    await key(encrypted, { key: "ArrowRight" });
    expect(plain.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(plain);
    await key(plain, { key: "Home" });
    expect(encrypted.getAttribute("aria-checked")).toBe("true");
  });
});
