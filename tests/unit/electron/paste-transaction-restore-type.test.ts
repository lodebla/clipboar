import { describe, expect, it, vi } from "vitest";
import type { PasteTargetLease } from "../../../src/shared/paste-contracts";
import { createPasteTransactionService } from "../../../src-electron/paste/paste-transaction-service";

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const LEASE: PasteTargetLease = {
  id: "restore-type-lease",
  generation: 1,
  capturedAt: 1,
  platform: "win32",
  windowId: "0x0000000000000001",
  processId: 1,
  displayId: "display-1",
  adapter: "window-keystroke",
};

describe("paste transaction restore ownership", () => {
  it("[AC6] preserves an external image that replaces staged empty text", async () => {
    let current: { type: "text" | "image"; content: string } = {
      type: "text",
      content: "clipboard-before-paste",
    };
    const writeText = vi.fn((content: string) => {
      current = { type: "text", content };
    });
    const writeImage = vi.fn((content: string) => {
      current = { type: "image", content };
    });
    const settleStarted = deferred<void>();
    const finishSettle = deferred<void>();

    const service = createPasteTransactionService({
      clipboard: {
        writeText,
        writeImage,
        readText: () => (current.type === "text" ? current.content : ""),
        readImage: () => (current.type === "image" ? current.content : ""),
        snapshot: () => ({ ...current }),
      },
      suppression: {
        arm: vi.fn(),
        shouldSuppress: vi.fn(() => false),
      },
      adapter: {
        capture: vi.fn(async () => LEASE),
        isValid: vi.fn(async () => true),
        reactivate: vi.fn(async () => true),
        injectPaste: vi.fn(async () => "confirmed" as const),
      },
      overlays: {
        hideTooltip: vi.fn(),
        hideArmory: vi.fn(),
      },
      delayMs: 0,
      sleep: vi.fn(async (ms: number) => {
        if (ms !== 250) return;
        settleStarted.resolve();
        await finishSettle.promise;
      }),
    });

    const paste = service.paste({
      lease: LEASE,
      payload: { id: "empty-text", type: "text", content: "" },
      source: "quick-armory",
      retainConfirmedItemInClipboard: false,
    });
    await settleStarted.promise;

    current = {
      type: "image",
      content: "data:image/png;base64,EXTERNAL_IMAGE",
    };
    finishSettle.resolve();

    await expect(paste).resolves.toMatchObject({
      status: "confirmed",
      copied: true,
      injected: true,
    });
    expect(current).toEqual({
      type: "image",
      content: "data:image/png;base64,EXTERNAL_IMAGE",
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("");
    expect(writeImage).not.toHaveBeenCalled();
  });

  it("[AC6] restores through the read fallback when snapshot is omitted", async () => {
    let current: { type: "text" | "image"; content: string } = {
      type: "text",
      content: "clipboard-before-paste",
    };
    const writeText = vi.fn((content: string) => {
      current = { type: "text", content };
    });
    const writeImage = vi.fn((content: string) => {
      current = { type: "image", content };
    });

    const service = createPasteTransactionService({
      clipboard: {
        writeText,
        writeImage,
        readText: () => (current.type === "text" ? current.content : ""),
        readImage: () => (current.type === "image" ? current.content : ""),
      },
      suppression: {
        arm: vi.fn(),
        shouldSuppress: vi.fn(() => false),
      },
      adapter: {
        capture: vi.fn(async () => LEASE),
        isValid: vi.fn(async () => true),
        reactivate: vi.fn(async () => true),
        injectPaste: vi.fn(async () => "confirmed" as const),
      },
      overlays: {
        hideTooltip: vi.fn(),
        hideArmory: vi.fn(),
      },
      delayMs: 0,
      sleep: vi.fn(async () => undefined),
    });

    await expect(
      service.paste({
        lease: LEASE,
        payload: {
          id: "temporary-text",
          type: "text",
          content: "temporary-armory-value",
        },
        source: "quick-armory",
        retainConfirmedItemInClipboard: false,
      }),
    ).resolves.toMatchObject({
      status: "confirmed",
      copied: true,
      injected: true,
    });
    expect(current).toEqual({
      type: "text",
      content: "clipboard-before-paste",
    });
    expect(writeText.mock.calls).toEqual([
      ["temporary-armory-value"],
      ["clipboard-before-paste"],
    ]);
    expect(writeImage).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "formats the snapshot cannot represent (HTML, files)",
      snapshot: { type: "text" as const, content: "plain view", complete: false },
    },
    {
      name: "no text or image to restore",
      snapshot: { type: "text" as const, content: "" },
    },
  ])("[AC6] keeps the Armory payload instead of restoring $name", async ({ snapshot }) => {
    let current = "untouched";
    const writeText = vi.fn((content: string) => {
      current = content;
    });
    const service = createPasteTransactionService({
      clipboard: {
        writeText,
        writeImage: vi.fn(),
        readText: () => current,
        readImage: () => "",
        snapshot: () => ({ ...snapshot }),
      },
      suppression: { arm: vi.fn(), shouldSuppress: vi.fn(() => false) },
      adapter: {
        capture: vi.fn(async () => LEASE),
        isValid: vi.fn(async () => true),
        reactivate: vi.fn(async () => true),
        injectPaste: vi.fn(async () => "confirmed" as const),
      },
      overlays: { hideTooltip: vi.fn(), hideArmory: vi.fn() },
      delayMs: 0,
      sleep: vi.fn(async () => undefined),
    });

    await expect(
      service.paste({
        lease: LEASE,
        payload: { id: "armory", type: "text", content: "armory-value" },
        source: "quick-armory",
        retainConfirmedItemInClipboard: false,
      }),
    ).resolves.toMatchObject({
      status: "confirmed",
      injected: true,
      diagnosticCode: "clipboard.restore-skipped",
    });
    expect(writeText.mock.calls).toEqual([["armory-value"]]);
    expect(current).toBe("armory-value");
  });
});
