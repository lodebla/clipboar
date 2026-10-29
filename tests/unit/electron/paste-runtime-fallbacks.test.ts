import { describe, expect, it, vi } from "vitest";
import type { HistoryPayload } from "../../../src/shared/history-repository";
import type { PasteTargetLease } from "../../../src/shared/paste-contracts";
import type { PasteTargetAdapter, PasteInjectionResult } from "../../../src-electron/paste/adapters/paste-target-adapter";
import { createPasteRuntimeComposition } from "../../../src-electron/paste/paste-runtime-composition";
import { createWindowsKeystrokeAdapter } from "../../../src-electron/paste/adapters/windows-keystroke-adapter";

const APP_PID = 9_000;

const EXTERNAL_LEASE: PasteTargetLease = {
  id: "adapter-lease",
  generation: 0,
  capturedAt: 0,
  platform: "win32",
  windowId: "0x00000000000000A1",
  processId: 4_242,
  displayId: "display-1",
  adapter: "window-keystroke",
};

interface HarnessOptions {
  adapter?: PasteTargetAdapter;
  captured?: PasteTargetLease | null;
  autoPasteEnabled?: boolean;
  resolvePayload?: (itemId: string) => Promise<HistoryPayload | null>;
}

function createHarness(options: HarnessOptions = {}) {
  let clock = 1_000;
  let clipboardText = "before";
  const shown: string[] = [];
  const adapter = {
    capture: vi.fn(async () =>
      options.captured === undefined ? { ...EXTERNAL_LEASE } : options.captured,
    ),
    isValid: vi.fn(async () => true),
    reactivate: vi.fn(async () => true),
    injectPaste: vi.fn(async (): Promise<PasteInjectionResult> => "unverified"),
  };
  const runtime = createPasteRuntimeComposition({
    adapter: options.adapter ?? adapter,
    clipboard: {
      writeText: (value) => {
        clipboardText = value;
      },
      writeImage: () => {
        throw new Error("text-only harness");
      },
      readText: () => clipboardText,
      readImage: () => "",
    },
    fingerprint: (value) => `fp:${value}`,
    overlays: {
      showTooltip: () => {
        shown.push("tooltip");
      },
      showArmory: () => {
        shown.push("quick-armory");
      },
      hideTooltip: () => undefined,
      hideArmory: () => undefined,
    },
    settings: {
      getDesktopSettings: async () => ({
        pasteDelayMs: 0,
        armoryRetainConfirmedItemInClipboard: true,
        autoPasteEnabled: options.autoPasteEnabled ?? true,
      }),
    },
    resolvePayload:
      options.resolvePayload ??
      (async (itemId) => ({ id: itemId, type: "text", content: `content:${itemId}` })),
    excludedProcessIds: [APP_PID],
    sleep: async () => undefined,
    now: () => clock,
  });
  return {
    runtime,
    adapter,
    shown,
    clipboard: () => clipboardText,
    advance(ms: number) {
      clock += ms;
    },
  };
}

function expectNoTargetInteraction(adapter: PasteTargetAdapter) {
  expect(adapter.isValid).not.toHaveBeenCalled();
  expect(adapter.reactivate).not.toHaveBeenCalled();
  expect(adapter.injectPaste).not.toHaveBeenCalled();
}

describe("paste runtime fallbacks", () => {
  it.each(["tooltip", "quick-armory"] as const)(
    "opens %s copy-only when the native helper is absent",
    async (source) => {
      const spawn = vi.fn(() => { throw new Error("missing helper must not spawn"); });
      const adapter = createWindowsKeystrokeAdapter({ helperPath: null, spawn });
      const harness = createHarness({ adapter });
      try {
        expect(adapter.readiness?.()).toBe("unavailable");
        await (source === "tooltip"
          ? harness.runtime.coordinator.openTooltip()
          : harness.runtime.coordinator.openArmory());
        expect(harness.shown).toEqual([source]);
        expect(harness.runtime.coordinator.leaseFor(source)).toBeNull();

        const result = await harness.runtime.pasteController.paste({ itemId: "clip-1", source });
        expect(result).toMatchObject({
          status: "copied-only", copied: true, injected: false, diagnosticCode: "target.missing",
        });
        expect(harness.clipboard()).toBe("content:clip-1");
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        await harness.runtime.stop();
      }
    },
  );

  it.each([["newline", "content:second\ncontent:first"], ["space", "content:second content:first"], ["none", "content:secondcontent:first"]] as const)("pastes the ordered selection with %s through the existing transaction", async (separator, expected) => {
    const harness = createHarness({ resolvePayload: async id => ({
      id, type: id === "image" ? "image" : "text", content: `content:${id}`,
    }) });
    await harness.runtime.coordinator.openTooltip();
    const result = await harness.runtime.pasteController.pasteItems({
      itemIds: ["second", "image", "first"], source: "tooltip", separator,
    });
    expect(result).toMatchObject({ copied: true, injected: true });
    expect(harness.clipboard()).toBe(expected);
    expect(harness.runtime.suppression.shouldSuppress("text", `fp:${expected}`)).toBe(true);
    expect(harness.adapter.injectPaste).toHaveBeenCalledOnce();
  });
  it("copies an ordered selection with a chosen separator without injecting", async () => {
    const harness = createHarness();
    await harness.runtime.pasteController.copyItems({ itemIds: ["second", "first"], source: "tooltip", separator: "space" });
    expect(harness.clipboard()).toBe("content:second content:first");
    expectNoTargetInteraction(harness.adapter);
  });
  it("multi-paste uses copy-only fallback without a target and leaves missing selections untouched", async () => {
    const harness = createHarness({ captured: null });
    const result = await harness.runtime.pasteController.pasteItems({ itemIds: ["second", "first"], source: "tooltip" });
    expect(result).toMatchObject({ copied: true, injected: false, status: "copied-only" });
    expect(harness.clipboard()).toBe("content:second\ncontent:first");
    expectNoTargetInteraction(harness.adapter);
    const missing = createHarness({ resolvePayload: async () => null });
    expect(await missing.runtime.pasteController.pasteItems({ itemIds: ["missing"], source: "tooltip" })).toMatchObject({ copied: false, injected: false });
    expect(missing.clipboard()).toBe("before");
  });
  it("retains copy-only fallback when modifier release times out and injection is rejected", async () => {
    const harness = createHarness();
    harness.adapter.injectPaste.mockResolvedValue("failed");
    const result = await harness.runtime.pasteController.pasteForeground("clip-1");
    expect(result).toMatchObject({ status: "copied-only", copied: true, injected: false });
    expect(harness.clipboard()).toBe("content:clip-1");
    expect(harness.shown).toEqual([]);
  });
  it("pastes into a fresh foreground target without opening any overlay", async () => {
    const harness = createHarness();
    const result = await harness.runtime.pasteController.pasteForeground("clip-1");
    expect(result.copied).toBe(true);
    expect(harness.shown).toEqual([]);
    expect(harness.adapter.capture).toHaveBeenCalledOnce();
    expect(harness.adapter.reactivate).toHaveBeenCalledOnce();
    expect(harness.adapter.injectPaste).toHaveBeenCalledOnce();
  });
  it("foreground shortcuts copy only when target capture is unavailable", async () => {
    const harness = createHarness({ captured: null });
    expect(await harness.runtime.pasteController.pasteForeground("clip-1")).toMatchObject({ status: "copied-only" });
    expect(harness.shown).toEqual([]);
    expect(harness.clipboard()).toBe("content:clip-1");
    expectNoTargetInteraction(harness.adapter);
  });
  it.each([
    { name: "capture fails", captured: null },
    { name: "the foreground window is the app's own", captured: { ...EXTERNAL_LEASE, processId: APP_PID } },
  ])("opens the overlay and degrades to copy-only when $name", async ({ captured }) => {
    const harness = createHarness({ captured });

    await harness.runtime.coordinator.openTooltip();
    expect(harness.shown).toEqual(["tooltip"]);
    expect(harness.runtime.coordinator.leaseFor("tooltip")).toBeNull();

    const result = await harness.runtime.pasteController.paste({
      itemId: "clip-1",
      source: "tooltip",
    });

    expect(result).toMatchObject({
      status: "copied-only",
      copied: true,
      injected: false,
      diagnosticCode: "target.missing",
    });
    expect(harness.clipboard()).toBe("content:clip-1");
    expect(harness.runtime.suppression.shouldSuppress("text", "fp:content:clip-1")).toBe(true);
    expectNoTargetInteraction(harness.adapter);
  });

  it("copies without injecting when auto-paste is disabled", async () => {
    const harness = createHarness({ autoPasteEnabled: false });
    await harness.runtime.coordinator.openArmory();
    expect(harness.runtime.coordinator.leaseFor("quick-armory")).not.toBeNull();

    const result = await harness.runtime.pasteController.paste({
      itemId: "clip-2",
      source: "quick-armory",
    });

    expect(result).toMatchObject({
      status: "copied-only",
      copied: true,
      injected: false,
      diagnosticCode: "paste.auto-paste-disabled",
    });
    expect(harness.clipboard()).toBe("content:clip-2");
    expectNoTargetInteraction(harness.adapter);
  });

  it("hands the foreground back to the dismissed overlay's own captured target", async () => {
    const harness = createHarness();
    await harness.runtime.coordinator.openArmory();

    await expect(harness.runtime.restoreFocus("quick-armory")).resolves.toBe(true);
    expect(harness.adapter.reactivate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        windowId: EXTERNAL_LEASE.windowId,
        processId: EXTERNAL_LEASE.processId,
      }),
    );
    // The Tooltip never captured anything, so dismissing it restores nothing.
    await expect(harness.runtime.restoreFocus("tooltip")).resolves.toBe(false);
    expect(harness.adapter.reactivate).toHaveBeenCalledOnce();
    expect(harness.adapter.injectPaste).not.toHaveBeenCalled();
  });

  it("leaves the target to an in-flight paste instead of restoring focus", async () => {
    const payload = Promise.withResolvers<HistoryPayload>();
    const harness = createHarness({ resolvePayload: () => payload.promise });
    await harness.runtime.coordinator.openTooltip();

    const pasting = harness.runtime.pasteController.paste({ itemId: "clip-3", source: "tooltip" });
    await expect(harness.runtime.restoreFocus("tooltip")).resolves.toBe(false);
    expect(harness.adapter.reactivate).not.toHaveBeenCalled();

    payload.resolve({ id: "clip-3", type: "text", content: "clip" });
    await pasting;
    // Only the paste transaction reactivated the target.
    expect(harness.adapter.reactivate).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: "the profile is locked",
      resolvePayload: async () => {
        throw new Error("PROFILE_LOCKED");
      },
      expected: { status: "permission-denied", diagnosticCode: "payload.unavailable" },
    },
    {
      name: "the item no longer exists",
      resolvePayload: async () => null,
      expected: { status: "unsupported", diagnosticCode: "payload.missing" },
    },
    {
      name: "the repository returns a different item",
      resolvePayload: async () => ({ id: "other", type: "text" as const, content: "other" }),
      expected: { status: "unsupported", diagnosticCode: "payload.missing" },
    },
  ])("never touches the clipboard or target when $name", async ({ resolvePayload, expected }) => {
    const harness = createHarness({ resolvePayload });
    await harness.runtime.coordinator.openTooltip();

    const result = await harness.runtime.pasteController.paste({
      itemId: "clip-3",
      source: "tooltip",
    });

    expect(result).toMatchObject({ ...expected, copied: false, injected: false });
    expect(harness.clipboard()).toBe("before");
    expectNoTargetInteraction(harness.adapter);
  });

  it("keeps the staged write suppressed past the watcher's idle poll cadence", async () => {
    const harness = createHarness();
    await harness.runtime.coordinator.openTooltip();
    await harness.runtime.pasteController.paste({ itemId: "clip-4", source: "tooltip" });

    // The watcher polls every 2 s when idle; its first sample after staging
    // can land just past that interval plus the sample's own latency.
    harness.advance(2_500);
    expect(harness.runtime.suppression.shouldSuppress("text", "fp:content:clip-4")).toBe(true);
  });
});
