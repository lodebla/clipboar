import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DesktopPairingCard from "../../../src/components/DesktopPairingCard";
import { CLIPBOARD_MESSAGES } from "../../../src/shared/clipboard-messages";
import type { BrowserPairingState } from "../../../src/shared/pairing-contracts";
import { click, input, query, renderComponent, settle, text } from "../preact-dom";

const state = (status: BrowserPairingState["status"], overrides: Partial<BrowserPairingState> = {}): BrowserPairingState => ({
  status, browserFingerprint: "ABCD-EFGH-JKLM-NPQR", session: "none", ...overrides,
});
const responses: Array<{ success: boolean; state?: BrowserPairingState; error?: string }> = [];
const sendMessage = vi.fn((_request: unknown, callback: (response: unknown) => void) => {
  callback(responses.shift() ?? { success: true, state: state("unpaired") });
});
async function show(initial: BrowserPairingState) {
  responses.push({ success: true, state: initial });
  const view = renderComponent(DesktopPairingCard);
  await settle();
  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
  responses.length = 0;
  sendMessage.mockClear();
  vi.stubGlobal("chrome", { runtime: { sendMessage } });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("DesktopPairingCard", () => {
  it("hides entirely when extension messaging is unavailable", async () => {
    vi.stubGlobal("chrome", undefined);
    const { container } = renderComponent(DesktopPairingCard);
    await settle();
    expect(text(container)).toBe("");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("sends an uppercase eight-character code and presents a failed request without throwing", async () => {
    const { container } = await show(state("unpaired"));
    await input(query<HTMLInputElement>(container, '[data-testid="pairing-code-input"]'), "abcd1234");
    responses.push({ success: false, error: "NOT_CONNECTED" });
    await click(query(container, '[aria-label="Associa browser al desktop"]'));
    await settle();
    expect(sendMessage).toHaveBeenLastCalledWith(
      { type: CLIPBOARD_MESSAGES.nativePair, data: { code: "ABCD1234" } }, expect.any(Function),
    );
    expect(text(container)).toContain("desktop");
    expect(text(container)).toContain("connessione");
  });

  it("polls only while awaiting approval and stops polling after unmount", async () => {
    const { container, unmount } = await show(state("awaiting-desktop"));
    expect(text(query(container, '[data-testid="browser-fingerprint"]'))).toContain("ABCD-EFGH-JKLM-NPQR");
    responses.push({ success: true, state: state("awaiting-confirmation", { desktopFingerprint: "ZZZZ-YYYY-XXXX-WWWW" }) });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(text(query(container, '[data-testid="desktop-fingerprint"]'))).toContain("ZZZZ-YYYY-XXXX-WWWW");
    responses.push({ success: true, state: state("paired", { desktopFingerprint: "ZZZZ-YYYY-XXXX-WWWW", session: "open" }) });
    await click(query(container, '[aria-label="Conferma impronta desktop"]'));
    await settle();
    expect(sendMessage).toHaveBeenLastCalledWith({ type: CLIPBOARD_MESSAGES.nativePairConfirm }, expect.any(Function));
    expect(text(container)).toContain("Sessione cifrata sbloccata");
    await vi.advanceTimersByTimeAsync(4000);
    expect(sendMessage).toHaveBeenCalledTimes(3);
    unmount();
    await vi.advanceTimersByTimeAsync(4000);
    expect(sendMessage).toHaveBeenCalledTimes(3);
  });

  it("cancels desktop confirmation without requiring a second confirmation", async () => {
    const { container } = await show(state("awaiting-confirmation", { desktopFingerprint: "ZZZZ-YYYY-XXXX-WWWW" }));
    responses.push({ success: true, state: state("unpaired") });
    await click(query(container, '[aria-label="Annulla associazione desktop"]'));
    await settle();
    expect(sendMessage).toHaveBeenLastCalledWith({ type: CLIPBOARD_MESSAGES.nativeUnpair }, expect.any(Function));
    expect(container.querySelector('[data-testid="pairing-code-input"]')).not.toBeNull();
  });

  it("reports rejected and expired codes in Italian", async () => {
    const { container } = await show(state("rejected", { error: "CODE_REJECTED" }));
    expect(text(container)).toContain("Codice rifiutato");
    responses.push({ success: true, state: state("error", { error: "EXPIRED" }) });
    await input(query<HTMLInputElement>(container, '[data-testid="pairing-code-input"]'), "ABCDEFGH");
    await click(query(container, '[aria-label="Associa browser al desktop"]'));
    await settle();
    expect(text(container)).toContain("Codice scaduto");
  });

  it("requires confirmation before unpairing and sends the unpair message", async () => {
    const { container } = await show(state("paired", { desktopFingerprint: "ZZZZ-YYYY-XXXX-WWWW" }));
    expect(text(container)).toContain("Sessione non attiva");
    expect(container.querySelector('[data-testid="browser-fingerprint"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="desktop-fingerprint"]')).not.toBeNull();
    await click(query(container, '[aria-label="Dissocia browser dal desktop"]'));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    responses.push({ success: true, state: state("unpaired") });
    await click(query(query(document, '[role="dialog"]'), '[aria-label="Conferma dissociazione"]'));
    await settle();
    expect(sendMessage).toHaveBeenLastCalledWith({ type: CLIPBOARD_MESSAGES.nativeUnpair }, expect.any(Function));
    expect(container.querySelector('[data-testid="pairing-code-input"]')).not.toBeNull();
  });
});
