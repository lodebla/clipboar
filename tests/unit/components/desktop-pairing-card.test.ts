import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DesktopPairingCard from "../../../src/components/DesktopPairingCard.vue";
import { CLIPBOARD_MESSAGES } from "../../../src/shared/clipboard-messages";
import type { BrowserPairingState } from "../../../src/shared/pairing-contracts";

const state = (status: BrowserPairingState["status"], overrides: Partial<BrowserPairingState> = {}): BrowserPairingState => ({
  status,
  browserFingerprint: "ABCD-EFGH-JKLM-NPQR",
  session: "none",
  ...overrides,
});
const responses: Array<{ success: boolean; state?: BrowserPairingState; error?: string }> = [];
const sendMessage = vi.fn((_request: unknown, callback: (response: unknown) => void) => {
  callback(responses.shift() ?? { success: true, state: state("unpaired") });
});
let wrapper: VueWrapper | undefined;
const stubs = {
  "q-card": { template: "<section><slot /></section>" },
  "q-card-section": { template: "<section><slot /></section>" },
  "q-card-actions": { template: "<footer><slot /></footer>" },
  "q-btn": {
    props: ["label", "disable"],
    emits: ["click"],
    template: '<button :disabled="disable" v-bind="$attrs" @click="$emit(\'click\')">{{ label }}</button>',
  },
  "q-dialog": {
    props: ["modelValue"],
    template: '<div v-if="modelValue"><slot /></div>',
  },
};
async function show(initial: BrowserPairingState) {
  responses.push({ success: true, state: initial });
  wrapper = mount(DesktopPairingCard, { global: { stubs } });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.useFakeTimers();
  responses.length = 0;
  sendMessage.mockClear();
  vi.stubGlobal("chrome", { runtime: { sendMessage } });
});
afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("DesktopPairingCard", () => {
  it("hides entirely when extension messaging is unavailable", async () => {
    vi.stubGlobal("chrome", undefined);
    wrapper = mount(DesktopPairingCard, { global: { stubs } });
    await flushPromises();
    expect(wrapper.text()).toBe("");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("sends an uppercase eight-character code and presents a failed request without throwing", async () => {
    const view = await show(state("unpaired"));
    await view.get('[data-testid="pairing-code-input"]').setValue("abcd1234");
    responses.push({ success: false, error: "NOT_CONNECTED" });
    await view.get('[aria-label="Associa browser al desktop"]').trigger("click");
    await flushPromises();
    expect(sendMessage).toHaveBeenLastCalledWith(
      { type: CLIPBOARD_MESSAGES.nativePair, data: { code: "ABCD1234" } },
      expect.any(Function),
    );
    expect(view.text()).toContain("desktop");
    expect(view.text()).toContain("connessione");
  });

  it("polls only while awaiting approval and stops polling after unmount", async () => {
    const view = await show(state("awaiting-desktop"));
    expect(view.get('[data-testid="browser-fingerprint"]').text()).toContain("ABCD-EFGH-JKLM-NPQR");
    responses.push({ success: true, state: state("awaiting-confirmation", { desktopFingerprint: "ZZZZ-YYYY-XXXX-WWWW" }) });
    await vi.advanceTimersByTimeAsync(2000);
    await flushPromises();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(view.get('[data-testid="desktop-fingerprint"]').text()).toContain("ZZZZ-YYYY-XXXX-WWWW");
    responses.push({ success: true, state: state("paired", { desktopFingerprint: "ZZZZ-YYYY-XXXX-WWWW", session: "open" }) });
    await view.get('[aria-label="Conferma impronta desktop"]').trigger("click");
    await flushPromises();
    expect(sendMessage).toHaveBeenLastCalledWith({ type: CLIPBOARD_MESSAGES.nativePairConfirm }, expect.any(Function));
    expect(view.text()).toContain("Sessione cifrata sbloccata");
    await vi.advanceTimersByTimeAsync(4000);
    expect(sendMessage).toHaveBeenCalledTimes(3);
    view.unmount();
    wrapper = undefined;
    await vi.advanceTimersByTimeAsync(4000);
    expect(sendMessage).toHaveBeenCalledTimes(3);
  });

  it("cancels desktop confirmation without requiring a second confirmation", async () => {
    const view = await show(state("awaiting-confirmation", { desktopFingerprint: "ZZZZ-YYYY-XXXX-WWWW" }));
    responses.push({ success: true, state: state("unpaired") });
    await view.get('[aria-label="Annulla associazione desktop"]').trigger("click");
    await flushPromises();
    expect(sendMessage).toHaveBeenLastCalledWith({ type: CLIPBOARD_MESSAGES.nativeUnpair }, expect.any(Function));
    expect(view.find('[data-testid="pairing-code-input"]').exists()).toBe(true);
  });

  it("reports rejected and expired codes in Italian", async () => {
    const view = await show(state("rejected", { error: "CODE_REJECTED" }));
    expect(view.text()).toContain("Codice rifiutato");
    responses.push({ success: true, state: state("error", { error: "EXPIRED" }) });
    await view.get('[data-testid="pairing-code-input"]').setValue("ABCDEFGH");
    await view.get('[aria-label="Associa browser al desktop"]').trigger("click");
    await flushPromises();
    expect(view.text()).toContain("Codice scaduto");
  });

  it("requires confirmation before unpairing and sends the unpair message", async () => {
    const view = await show(state("paired", { desktopFingerprint: "ZZZZ-YYYY-XXXX-WWWW" }));
    expect(view.text()).toContain("Sessione non attiva");
    expect(view.get('[data-testid="browser-fingerprint"]').exists()).toBe(true);
    expect(view.get('[data-testid="desktop-fingerprint"]').exists()).toBe(true);
    await view.get('[aria-label="Dissocia browser dal desktop"]').trigger("click");
    expect(sendMessage).toHaveBeenCalledTimes(1);
    responses.push({ success: true, state: state("unpaired") });
    await view.get('[aria-label="Conferma dissociazione"]').trigger("click");
    await flushPromises();
    expect(sendMessage).toHaveBeenLastCalledWith({ type: CLIPBOARD_MESSAGES.nativeUnpair }, expect.any(Function));
    expect(view.find('[data-testid="pairing-code-input"]').exists()).toBe(true);
  });
});
