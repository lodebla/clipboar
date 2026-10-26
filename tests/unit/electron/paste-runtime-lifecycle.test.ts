import { describe, expect, it, vi } from "vitest";
import type { PasteTargetLease } from "../../../src/shared/paste-contracts";
import { createPasteRuntimeComposition } from "../../../src-electron/paste/paste-runtime-composition";
import type { PasteTargetAdapter } from "../../../src-electron/paste/adapters/paste-target-adapter";
import { createE2ETargetAdapter } from "../../../src-electron/testing/e2e-target-adapter";

function createOptions(adapter: PasteTargetAdapter) {
  return {
    adapter,
    clipboard: {
      writeText() {},
      writeImage() {},
      readText: () => "",
      readImage: () => null,
    },
    fingerprint: (value: string) => value,
    overlays: {
      showTooltip() {},
      showArmory() {},
      hideTooltip() {},
      hideArmory() {},
    },
    settings: {
      async getDesktopSettings() {
        return {
          pasteDelayMs: 0,
          armoryRetainConfirmedItemInClipboard: true,
          autoPasteEnabled: true,
        };
      },
    },
    async resolvePayload() {
      return null;
    },
  };
}

describe("paste runtime adapter lifecycle", () => {
  it("keeps a starting session copy-only until the next opening and clears warmup for real targets", async () => {
    const adapter = createE2ETargetAdapter(() => "");
    adapter.setReadiness("starting");
    const changed = vi.fn();
    const runtime = createPasteRuntimeComposition({ ...createOptions(adapter), onPasteWarmupChange: changed });
    await runtime.coordinator.openTooltip();
    expect(runtime.coordinator.pasteWarmupFor("tooltip")).toBe("starting");
    expect(runtime.coordinator.leaseFor("tooltip")).toBeNull();
    adapter.setReadiness("ready");
    expect(runtime.coordinator.pasteWarmupFor("tooltip")).toBe("ready-next-open");
    expect(changed).toHaveBeenCalledWith("tooltip");
    expect(runtime.coordinator.leaseFor("tooltip")).toBeNull();
    adapter.setReadiness("unavailable");
    expect(runtime.coordinator.pasteWarmupFor("tooltip")).toBeNull();
    adapter.setReadiness("ready");
    await runtime.coordinator.openTooltip();
    expect(runtime.coordinator.pasteWarmupFor("tooltip")).toBeNull();
    expect(runtime.coordinator.leaseFor("tooltip")).not.toBeNull();
    adapter.setReadiness("starting");
    await runtime.coordinator.openArmory();
    expect(runtime.coordinator.pasteWarmupFor("quick-armory")).toBe("starting");
    adapter.setReadiness("unavailable");
    expect(runtime.coordinator.pasteWarmupFor("quick-armory")).toBeNull();
    await runtime.stop();
  });
  it("starts adapter warmup without waiting and disposes it on runtime stop", async () => {
    const warm = vi.fn();
    const dispose = vi.fn(async () => undefined);
    const adapter: PasteTargetAdapter & {
      warm(): void;
      dispose(): Promise<void>;
    } = {
      warm,
      dispose,
      async capture(): Promise<PasteTargetLease | null> {
        return null;
      },
      async isValid() {
        return false;
      },
      async reactivate() {
        return false;
      },
      async injectPaste() {
        return "failed";
      },
    };

    const runtime = createPasteRuntimeComposition(createOptions(adapter));
    expect(warm).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    await runtime.stop();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("disposes the helper before waiting for active capture so stop cannot hang", async () => {
    let releaseCapture!: (lease: PasteTargetLease | null) => void;
    const pendingCapture = new Promise<PasteTargetLease | null>((resolve) => {
      releaseCapture = resolve;
    });
    const adapter: PasteTargetAdapter & { dispose(): Promise<void> } = {
      async capture() {
        return pendingCapture;
      },
      async isValid() {
        return false;
      },
      async reactivate() {
        return false;
      },
      async injectPaste() {
        return "failed";
      },
      async dispose() {
        releaseCapture(null);
      },
    };
    const runtime = createPasteRuntimeComposition(createOptions(adapter));

    const opening = runtime.coordinator.openTooltip();
    await Promise.resolve();
    const stopping = runtime.stop();
    await expect(opening).resolves.toBeUndefined();
    await expect(stopping).resolves.toBeUndefined();
  });
});
