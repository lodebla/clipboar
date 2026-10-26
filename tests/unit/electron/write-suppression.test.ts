import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createKeyedFingerprint } from "../../../src-electron/clipboard/clipboard-capture";
import { createWriteSuppression } from "../../../src-electron/clipboard/write-suppression";

/**
 * The unit under test receives the Electron clipboard as an injected port,
 * so behavior never flows through this mock. It only keeps an incidental
 * `electron` module import resolvable in the plain vitest environment, the
 * same way the runtime composition suite mocks electron.
 */
const electronStubs = vi.hoisted(() => {
  const autoStub = (): any => {
    const cache = new Map<PropertyKey, unknown>();
    const fn: any = vi.fn(() => autoStub());
    return new Proxy(fn, {
      get(_target, prop) {
        if (prop === "then") return undefined;
        if (!cache.has(prop)) cache.set(prop, autoStub());
        return cache.get(prop);
      },
    });
  };
  return {
    module: new Proxy(
      {
        clipboard: {
          readText: () => "",
          readImage: () => ({ isEmpty: () => true, toDataURL: () => "" }),
        },
      },
      {
        get(target, prop) {
          if (prop === "__esModule" || prop === "then") return undefined;
          if (!(prop in target)) (target as any)[prop] = autoStub();
          return (target as any)[prop];
        },
      },
    ),
  };
});
vi.mock("electron", () => electronStubs.module);

/**
 * Task 5 acceptance coverage for main-process internal-write suppression.
 *
 * AC6: suppression matches clipboard type plus keyed fingerprint, expires
 * after the armed 2-second window, is consumed once, and keeps separate
 * temporary-payload (Quick Armory) and safe-restoration entries independent
 * so one paste transaction can arm both without cross-consumption.
 */

const armEntry = (overrides: Record<string, unknown> = {}) => ({
  type: "text" as const,
  fingerprint: "hmac-1",
  expiresAt: Date.now() + 2_000,
  ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("write suppression registry (AC6)", () => {
  it("AC6: suppresses a matching type plus fingerprint exactly once", () => {
    const suppression = createWriteSuppression();
    suppression.arm(armEntry({ fingerprint: "hmac-1" }));

    expect(suppression.shouldSuppress("text", "hmac-1")).toBe(true);
    expect(suppression.shouldSuppress("text", "hmac-1")).toBe(false);
  });

  it("AC6: matches the clipboard type so an image query never consumes a text entry", () => {
    const suppression = createWriteSuppression();
    suppression.arm(armEntry({ fingerprint: "hmac-1" }));

    expect(suppression.shouldSuppress("image", "hmac-1")).toBe(false);
    expect(suppression.shouldSuppress("text", "hmac-1")).toBe(true);
  });

  it("AC6: matches the keyed fingerprint so a different payload is not suppressed", () => {
    const suppression = createWriteSuppression();
    suppression.arm(armEntry({ fingerprint: "hmac-1" }));

    expect(suppression.shouldSuppress("text", "hmac-2")).toBe(false);
    expect(suppression.shouldSuppress("text", "hmac-1")).toBe(true);
  });

  it("AC6: expires after the armed 2-second window", () => {
    const insideWindow = createWriteSuppression();
    insideWindow.arm(armEntry({ fingerprint: "hmac-1" }));
    vi.advanceTimersByTime(1_999);
    expect(insideWindow.shouldSuppress("text", "hmac-1")).toBe(true);

    const expired = createWriteSuppression();
    expired.arm(armEntry({ fingerprint: "hmac-1" }));
    // 1 ms past the window: dead whether an implementation reads expiresAt
    // as inclusive or exclusive, so only the 2-second span itself is frozen.
    vi.advanceTimersByTime(2_001);
    expect(expired.shouldSuppress("text", "hmac-1")).toBe(false);
  });

  it("AC6: keeps temporary-payload and safe-restoration entries independent", () => {
    const suppression = createWriteSuppression();
    suppression.arm(armEntry({ fingerprint: "fp-temporary" }));
    suppression.arm(armEntry({ fingerprint: "fp-restore" }));

    expect(suppression.shouldSuppress("text", "fp-temporary")).toBe(true);
    expect(suppression.shouldSuppress("text", "fp-restore")).toBe(true);
    expect(suppression.shouldSuppress("text", "fp-temporary")).toBe(false);
    expect(suppression.shouldSuppress("text", "fp-restore")).toBe(false);
  });

  it("AC6: suppresses image writes through an image-typed entry", () => {
    const suppression = createWriteSuppression();
    suppression.arm(armEntry({ type: "image", fingerprint: "fp-image" }));

    expect(suppression.shouldSuppress("image", "fp-image")).toBe(true);
  });
});

describe("keyed clipboard fingerprint (AC6)", () => {
  it("AC6: is deterministic per key and sensitive to both key and content", () => {
    const withKeyA = createKeyedFingerprint("key-a");
    const withKeyB = createKeyedFingerprint("key-b");

    expect(withKeyA("payload")).toBe(withKeyA("payload"));
    expect(withKeyA("payload")).not.toBe(withKeyB("payload"));
    expect(withKeyA("one")).not.toBe(withKeyA("two"));
  });
});
