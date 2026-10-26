import { describe, expect, it, vi } from "vitest";
import { createOverlayToggle } from "../../../src-electron/windows/overlay-toggle";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => (resolve = settle));
  return { promise, resolve };
}

function fixture() {
  let visible = false;
  let opening = deferred();
  let now = 0;
  const ports = {
    isVisible: () => visible,
    now: () => now,
    open: vi.fn(async () => {
      await opening.promise;
      visible = true;
    }),
    hide: vi.fn(async () => {
      visible = false;
    }),
  };
  return {
    ports,
    toggle: createOverlayToggle(ports),
    finishOpening() {
      opening.resolve();
      opening = deferred();
    },
    isVisible: () => visible,
    advance(ms: number) { now += ms; },
  };
}

describe("overlay shortcut toggle", () => {
  it("opens when hidden and hides when visible", async () => {
    const f = fixture();
    const first = f.toggle();
    f.finishOpening();
    await first;
    expect(f.isVisible()).toBe(true);
    await f.toggle();
    expect(f.isVisible()).toBe(false);
    expect(f.ports.open).toHaveBeenCalledTimes(1);
  });

  it("a double press within 500 ms cancels a pending opening", async () => {
    const f = fixture();
    const first = f.toggle();
    f.advance(500);
    await f.toggle();
    f.finishOpening();
    await first;
    expect(f.ports.open).toHaveBeenCalledTimes(1);
    expect(f.isVisible()).toBe(false);
  });

  it("ignores a press after 500 ms while opening and ends visible", async () => {
    const f = fixture();
    const first = f.toggle();
    f.advance(501);
    await f.toggle();
    f.finishOpening();
    await first;
    expect(f.ports.open).toHaveBeenCalledTimes(1);
    expect(f.ports.hide).not.toHaveBeenCalled();
    expect(f.isVisible()).toBe(true);
  });
});
