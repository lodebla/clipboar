import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  createSettingsWindowController,
  type SettingsWindowHandle,
} from "../../../src-electron/windows/settings-window";

interface FakeSettingsWindow extends SettingsWindowHandle {
  emit(event: "closed" | "ready-to-show"): void;
  isMinimized: Mock<() => boolean>;
  isShown: Mock<() => boolean>;
  show: Mock<() => void>;
  focus: Mock<() => void>;
  restore: Mock<() => void>;
  destroy: Mock<() => void>;
}

function createFakeWindow(): FakeSettingsWindow {
  const listeners = new Map<string, () => void>();
  let destroyed = false;
  let minimized = false;
  let shown = false;
  const window: FakeSettingsWindow = {
    once: vi.fn((event, listener) => {
      listeners.set(event, listener);
      return window;
    }),
    emit: (event) => {
      const listener = listeners.get(event);
      listeners.delete(event);
      if (event === "closed") destroyed = true;
      listener?.();
    },
    show: vi.fn<() => void>(() => {
      shown = true;
    }),
    focus: vi.fn<() => void>(),
    restore: vi.fn<() => void>(() => {
      minimized = false;
      shown = true;
    }),
    isMinimized: vi.fn<() => boolean>(() => minimized),
    isDestroyed: vi.fn(() => destroyed),
    isShown: vi.fn<() => boolean>(() => shown),
    destroy: vi.fn<() => void>(() => {
      destroyed = true;
    }),
  };
  return window;
}

describe("Settings window controller", () => {
  afterEach(() => vi.useRealTimers());

  it("prepares hidden without opening and reuses the prepared renderer", () => {
    const prepared = createFakeWindow();
    const createWindow = vi.fn(() => prepared);
    const controller = createSettingsWindowController({ createWindow });

    controller.prepare();

    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(prepared.show).not.toHaveBeenCalled();
    expect(prepared.focus).not.toHaveBeenCalled();
    expect(controller.isOpen()).toBe(false);

    // Renderer readiness may arrive before or after the user opens Settings.
    prepared.emit("ready-to-show");
    controller.open();

    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(prepared.show).toHaveBeenCalledOnce();
    expect(prepared.focus).toHaveBeenCalledOnce();
    expect(controller.isOpen()).toBe(true);
  });

  it("waits for a prepared renderer before showing a requested window", () => {
    const prepared = createFakeWindow();
    const controller = createSettingsWindowController({
      createWindow: () => prepared,
    });

    controller.prepare();
    controller.open();

    expect(prepared.show).not.toHaveBeenCalled();
    expect(prepared.focus).not.toHaveBeenCalled();
    expect(controller.isOpen()).toBe(true);

    prepared.emit("ready-to-show");

    expect(prepared.show).toHaveBeenCalledOnce();
    expect(prepared.focus).toHaveBeenCalledOnce();
  });

  it("destroys a renderer that never becomes ready and retries on a later open", () => {
    vi.useFakeTimers();
    const first = createFakeWindow();
    const second = createFakeWindow();
    const createWindow = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    const controller = createSettingsWindowController({ createWindow });

    controller.prepare();
    controller.open();
    vi.advanceTimersByTime(14_999);
    expect(first.destroy).not.toHaveBeenCalled();
    expect(controller.isOpen()).toBe(true);

    vi.advanceTimersByTime(1);
    expect(first.destroy).toHaveBeenCalledOnce();
    expect(controller.isOpen()).toBe(false);
    expect(createWindow).toHaveBeenCalledTimes(1);

    controller.open();
    expect(createWindow).toHaveBeenCalledTimes(2);
    expect(second.show).not.toHaveBeenCalled();
    second.emit("ready-to-show");
    expect(second.show).toHaveBeenCalledOnce();
    expect(second.focus).toHaveBeenCalledOnce();
  });

  it("ignores readiness and close callbacks after a renderer readiness timeout", () => {
    vi.useFakeTimers();
    const first = createFakeWindow();
    const createWindow = vi.fn(() => first);
    const controller = createSettingsWindowController({ createWindow });

    controller.prepare();
    controller.open();
    vi.advanceTimersByTime(15_000);
    first.emit("ready-to-show");
    first.emit("closed");

    expect(first.show).not.toHaveBeenCalled();
    expect(first.focus).not.toHaveBeenCalled();
    expect(controller.isOpen()).toBe(false);
    vi.advanceTimersByTime(300);
    expect(createWindow).toHaveBeenCalledOnce();
  });

  it("cancels the readiness watchdog when disposed", () => {
    vi.useFakeTimers();
    const first = createFakeWindow();
    const createWindow = vi.fn(() => first);
    const controller = createSettingsWindowController({ createWindow });

    controller.prepare();
    controller.dispose();
    vi.advanceTimersByTime(15_000);

    expect(first.destroy).toHaveBeenCalledOnce();
    expect(createWindow).toHaveBeenCalledOnce();
  });

  it("restores and focuses an already open window", () => {
    const opened = createFakeWindow();
    opened.isMinimized.mockReturnValue(true);
    const controller = createSettingsWindowController({
      createWindow: () => opened,
    });

    controller.open();
    opened.emit("ready-to-show");
    opened.restore.mockClear();
    opened.isMinimized.mockReturnValue(true);
    controller.open();

    expect(opened.restore).toHaveBeenCalledOnce();
    expect(opened.focus).toHaveBeenCalledTimes(2);
  });

  it("destroys a closed renderer and prepares a fresh one after idle", () => {
    vi.useFakeTimers();
    const first = createFakeWindow();
    const second = createFakeWindow();
    const createWindow = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    const controller = createSettingsWindowController({ createWindow });

    controller.prepare();
    first.emit("closed");

    expect(controller.isOpen()).toBe(false);
    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(first.isDestroyed()).toBe(true);

    vi.advanceTimersByTime(299);
    expect(createWindow).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);

    expect(createWindow).toHaveBeenCalledTimes(2);
    expect(controller.isOpen()).toBe(false);
    expect(second.show).not.toHaveBeenCalled();
    expect(second.focus).not.toHaveBeenCalled();
  });

  it("does not recreate after dispose cancels idle preparation", () => {
    vi.useFakeTimers();
    const first = createFakeWindow();
    const createWindow = vi.fn(() => first);
    const controller = createSettingsWindowController({ createWindow });

    controller.prepare();
    first.emit("closed");
    controller.dispose();
    vi.runAllTimers();

    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(controller.isOpen()).toBe(false);
  });

  it("keeps failed warm-up retryable without throwing from its timer", () => {
    vi.useFakeTimers();
    const first = createFakeWindow();
    const recovered = createFakeWindow();
    const createWindow = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockImplementationOnce(() => {
        throw new Error("temporary window creation failure");
      })
      .mockReturnValueOnce(recovered);
    const controller = createSettingsWindowController({ createWindow });

    controller.prepare();
    first.emit("closed");

    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
    expect(controller.isOpen()).toBe(false);
    expect(createWindow).toHaveBeenCalledTimes(2);

    controller.open();
    recovered.emit("ready-to-show");

    expect(createWindow).toHaveBeenCalledTimes(3);
    expect(recovered.show).toHaveBeenCalledOnce();
    expect(recovered.focus).toHaveBeenCalledOnce();
  });

  it("does not let an initial warm-up failure abort startup and retries on open", () => {
    const recovered = createFakeWindow();
    const createWindow = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("temporary window creation failure");
      })
      .mockReturnValueOnce(recovered);
    const controller = createSettingsWindowController({ createWindow });

    expect(() => controller.prepare()).not.toThrow();
    expect(controller.isOpen()).toBe(false);

    controller.open();
    recovered.emit("ready-to-show");

    expect(createWindow).toHaveBeenCalledTimes(2);
    expect(recovered.show).toHaveBeenCalledOnce();
    expect(recovered.focus).toHaveBeenCalledOnce();
  });

  it("ignores readiness from a renderer closed while preparation was in flight", () => {
    vi.useFakeTimers();
    const first = createFakeWindow();
    const second = createFakeWindow();
    const createWindow = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    const controller = createSettingsWindowController({ createWindow });

    controller.prepare();
    first.emit("closed");
    first.emit("ready-to-show");

    expect(first.show).not.toHaveBeenCalled();
    expect(first.focus).not.toHaveBeenCalled();
    expect(controller.isOpen()).toBe(false);

    vi.advanceTimersByTime(300);
    expect(createWindow).toHaveBeenCalledTimes(2);
    expect(second.show).not.toHaveBeenCalled();
  });
});
