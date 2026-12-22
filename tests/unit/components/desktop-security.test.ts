import { beforeEach, describe, expect, it, vi } from "vitest";
import DesktopSecurity from "../../../src/components/DesktopSecurity";
import { click, fire, input, query, queryAll, renderComponent, settle, text } from "../preact-dom";

const api = {
  prepareEncryption: vi.fn(), enableEncryption: vi.fn(), resetPassphrase: vi.fn(), rotatePassphrase: vi.fn(),
};
beforeEach(() => {
  vi.resetAllMocks();
  Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: api });
  api.prepareEncryption.mockResolvedValue("ABCDE-FGHIJ");
});
const plain = { mode: "plain" as const, locked: false, keyVersion: 0 };
const encrypted = { mode: "encrypted" as const, locked: true, keyVersion: 1 };

async function fill(container: HTMLElement, testId: string, value: string) {
  await input(query<HTMLInputElement>(container, `[data-testid="${testId}"]`), value);
}

describe("Settings security", () => {
  it.each([
    [plain, "crypto-enable-start"],
    [encrypted, "crypto-forgot-start"],
  ] as const)("returns to the security action after cancelling %s", async (status, opener) => {
    const { container } = renderComponent(DesktopSecurity, { status, failed: false });
    const start = () => query(container, `[data-testid="${opener}"]`);
    await click(start());
    expect(document.activeElement).toBe(query(container, "h3"));
    const cancel = queryAll<HTMLButtonElement>(container, "button").find(button => text(button) === "Annulla")!;
    cancel.focus();
    await click(cancel);
    expect(document.activeElement).toBe(start());
  });

  it("prepares a key and enables encryption with validated passphrases", async () => {
    api.enableEncryption.mockResolvedValue({ success: true });
    const onChanged = vi.fn();
    const { container } = renderComponent(DesktopSecurity, { status: plain, failed: false, onChanged });
    await click(query(container, '[data-testid="crypto-enable-start"]'));
    await settle();
    expect(container.querySelector('[data-testid="crypto-enable-recovery-key"]')).toBeNull();
    expect(api.prepareEncryption).not.toHaveBeenCalled();
    expect(query<HTMLButtonElement>(container, '[data-testid="crypto-enable-continue"]').disabled).toBe(true);
    await fill(container, "crypto-enable-passphrase", "password123");
    await fill(container, "crypto-enable-repeat", "password123");
    await fire(query(container, "form"), "submit");
    await settle();
    expect(text(query(container, '[data-testid="crypto-enable-recovery-key"]'))).toBe("ABCDE-FGHIJ");
    expect(text(container)).toContain("I browser associati verranno scollegati");
    await fill(container, "crypto-enable-confirmation", "ABCDE-FGHIJ");
    await fire(query(container, "form"), "submit");
    await settle();
    expect(api.enableEncryption).toHaveBeenCalledWith("password123", "ABCDE-FGHIJ");
    expect(text(query(container, '[data-testid="crypto-action-success"]'))).toContain("Cifratura attivata");
    expect(text(query(container, '[data-testid="crypto-action-success"]'))).toContain("sezione Browser associati");
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it.each([
    ["WRONG_RECOVERY_KEY", "Chiave di recupero non corretta."],
    ["BUSY", "Operazione già in corso."],
  ])("maps reset error %s", async (error, message) => {
    api.resetPassphrase.mockResolvedValue({ success: false, error });
    const { container } = renderComponent(DesktopSecurity, { status: encrypted, failed: false });
    await click(query(container, '[data-testid="crypto-forgot-start"]'));
    await fill(container, "crypto-forgot-recovery", "ABCDE-FGHIJ");
    await fill(container, "crypto-forgot-passphrase", "password123");
    await fill(container, "crypto-forgot-repeat", "password123");
    await fire(queryAll(container, "form")[1], "submit");
    await settle();
    expect(text(query(container, '[data-testid="crypto-forgot-error"]'))).toBe(message);
  });

  it("maps enable confirmation errors and keeps the recovery key available", async () => {
    api.enableEncryption.mockResolvedValue({ success: false, error: "RECOVERY_MISMATCH" });
    const { container } = renderComponent(DesktopSecurity, { status: plain, failed: false });
    await click(query(container, '[data-testid="crypto-enable-start"]'));
    await settle();
    await fill(container, "crypto-enable-passphrase", "password123");
    await fill(container, "crypto-enable-repeat", "password123");
    await fire(query(container, "form"), "submit");
    await settle();
    await fill(container, "crypto-enable-confirmation", "WRONG");
    await fire(query(container, "form"), "submit");
    await settle();
    expect(text(query(container, '[data-testid="crypto-enable-error"]'))).toContain("non corrisponde");
    expect(text(query(container, '[data-testid="crypto-enable-recovery-key"]'))).toBe("ABCDE-FGHIJ");
  });

  it("resets a forgotten passphrase and clears sensitive inputs on success", async () => {
    api.resetPassphrase.mockResolvedValue({ success: true });
    const { container } = renderComponent(DesktopSecurity, { status: encrypted, failed: false });
    await click(query(container, '[data-testid="crypto-forgot-start"]'));
    await fill(container, "crypto-forgot-recovery", "ABCDE-FGHIJ");
    await fill(container, "crypto-forgot-passphrase", "password123");
    await fill(container, "crypto-forgot-repeat", "password123");
    await fire(queryAll(container, "form")[1], "submit");
    await settle();
    expect(api.resetPassphrase).toHaveBeenCalledWith("ABCDE-FGHIJ", "password123");
    expect(text(query(container, '[data-testid="crypto-action-success"]'))).toContain("reimpostata");
    expect(container.querySelector('[data-testid="crypto-forgot-passphrase"]')).toBeNull();
  });

  it("starts with empty masked fields and no validation errors after changing a passphrase", async () => {
    api.rotatePassphrase.mockResolvedValue({ success: true });
    const { container } = renderComponent(DesktopSecurity, { status: { ...encrypted, locked: false }, failed: false });
    await input(query<HTMLInputElement>(container, "#rotation-current"), "current password");
    await fill(container, "crypto-rotate-passphrase", "replacement");
    await fill(container, "crypto-rotate-repeat", "replacement");
    await click(query(container, '[data-testid="crypto-rotate-toggle-visibility"]'));
    await fire(query(container, "form"), "submit");
    await settle();
    expect(text(query(container, '[data-testid="crypto-action-success"]'))).toContain("Passphrase aggiornata");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    for (const id of ["rotation-current", "crypto-rotate-passphrase", "crypto-rotate-repeat"]) {
      const field = query<HTMLInputElement>(container, `#${id}`);
      expect(field.value).toBe("");
      expect(field.type).toBe("password");
    }
  });

  it("distinguishes a wrong current passphrase during rotation", async () => {
    api.rotatePassphrase.mockResolvedValue({ success: false, error: "WRONG_PASSPHRASE" });
    const { container } = renderComponent(DesktopSecurity, { status: { ...encrypted, locked: false }, failed: false });
    await input(query<HTMLInputElement>(container, "#rotation-current"), "wrong");
    await fill(container, "crypto-rotate-passphrase", "password123");
    await fill(container, "crypto-rotate-repeat", "password123");
    await fire(query(container, "form"), "submit");
    await settle();
    expect(text(query(container, '[role="alert"]'))).toBe("Passphrase non corretta.");
  });

  it("returns from recovery to retained passphrases and keeps migration busy", async () => {
    const pending = Promise.withResolvers<{ success: boolean }>();
    api.enableEncryption.mockReturnValue(pending.promise);
    const { container } = renderComponent(DesktopSecurity, { status: plain, failed: false });
    await click(query(container, '[data-testid="crypto-enable-start"]'));
    await fill(container, "crypto-enable-passphrase", "password123");
    await fill(container, "crypto-enable-repeat", "password123");
    await fire(query(container, "form"), "submit");
    await settle();
    await fill(container, "crypto-enable-confirmation", "previous key");
    await click(query(container, '[data-testid="crypto-enable-back"]'));
    expect(container.querySelector('[data-testid="crypto-enable-recovery-key"]')).toBeNull();
    expect(query<HTMLInputElement>(container, '[data-testid="crypto-enable-passphrase"]').value).toBe("password123");
    await fire(query(container, "form"), "submit");
    await settle();
    expect(query<HTMLInputElement>(container, '[data-testid="crypto-enable-confirmation"]').value).toBe("");
    expect(query<HTMLButtonElement>(container, '[data-testid="crypto-enable-submit"]').disabled).toBe(true);
    await fill(container, "crypto-enable-confirmation", "ABCDE-FGHIJ");
    await fire(query(container, "form"), "submit");
    expect(text(query(container, '[data-testid="crypto-enable-submit"]'))).toContain("Cifratura in corso");
    expect(query<HTMLButtonElement>(container, '[data-testid="crypto-enable-submit"]').disabled).toBe(true);
    expect(query<HTMLButtonElement>(container, '[data-testid="crypto-enable-back"]').disabled).toBe(true);
    pending.resolve({ success: true });
    await settle();
    expect(text(query(container, '[data-testid="crypto-action-success"]'))).toContain("Cifratura attivata");
  });
});
