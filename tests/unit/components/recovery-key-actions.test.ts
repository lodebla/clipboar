import { afterEach, describe, expect, it, vi } from "vitest";
import RecoveryKeyActions from "../../../src/components/RecoveryKeyActions";
import { click, query, queryAll, renderComponent, settle, text } from "../preact-dom";

afterEach(() => vi.restoreAllMocks());

describe("recovery key actions", () => {
  it("copies the key and provides feedback", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { container } = renderComponent(RecoveryKeyActions, { recoveryKey: "ABCDE", prefix: "key" });
    await click(query(container, '[data-testid="key-copy-key"]'));
    await settle();
    expect(writeText).toHaveBeenCalledWith("ABCDE");
    expect(text(container)).toContain("Copiata");
  });

  it("downloads a text file and disables both actions while busy", async () => {
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn().mockReturnValue("blob:key") });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe("clipboard-manager-chiave-di-recupero.txt");
    });
    const { container, rerender } = renderComponent(RecoveryKeyActions, { recoveryKey: "ABCDE", prefix: "key" });
    await click(query(container, '[data-testid="key-save-key"]'));
    expect(anchorClick).toHaveBeenCalledOnce();
    await rerender({ busy: true });
    expect(queryAll<HTMLButtonElement>(container, "button").every(button => button.disabled)).toBe(true);
  });
});
