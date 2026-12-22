import { afterEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import {
  useArmoryKeyboard,
  type ArmoryKeyboardOptions,
} from "../../../src-bex/quick-armory/hooks/useArmoryKeyboard";

let container: HTMLDivElement | null = null;

function Harness(props: ArmoryKeyboardOptions) {
  useArmoryKeyboard(props);
  return null;
}

async function mount(options: ArmoryKeyboardOptions): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  render(h(Harness, options), container);
  await flushEffects();
}

async function unmount(): Promise<void> {
  if (!container) return;
  render(null, container);
  container.remove();
  container = null;
  await flushEffects();
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  });
}

async function press(key: string): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    window.dispatchEvent(event);
    await Promise.resolve();
  });
  return event;
}

function options(
  overrides: Partial<ArmoryKeyboardOptions> = {},
): ArmoryKeyboardOptions {
  return {
    entryCount: 3,
    selectedIndex: 0,
    primaryEntryCount: 3,
    slotIndexes: [-1, 2, -1, 1],
    laneIndex: 0,
    laneCount: 1,
    onSelectIndex: vi.fn(),
    onSelectPrimaryIndex: vi.fn(),
    onChangeLane: vi.fn(),
    onConfirm: vi.fn(),
    onClose: vi.fn(),
    onEmptySlot: vi.fn(),
    onNavigate: vi.fn(),
    ...overrides,
  };
}

afterEach(async () => {
  await unmount();
});

describe("useArmoryKeyboard", () => {
  it("captures Enter when it is pressed immediately after the Armory mounts", () => {
    const onConfirm = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    render(h(Harness, options({ onConfirm })), container);

    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(event);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true }));

    expect(event.defaultPrevented).toBe(true);
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("moves right through the circular entry ring in capture phase", async () => {
    const onSelectIndex = vi.fn();
    const onNavigate = vi.fn();
    await mount(options({ onSelectIndex, onNavigate }));

    const event = await press("ArrowRight");

    expect(event.defaultPrevented).toBe(true);
    expect(onSelectIndex).toHaveBeenCalledWith(1);
    expect(onNavigate).toHaveBeenCalledWith("advance");
  });

  it("moves left and wraps from the first entry to the last", async () => {
    const onSelectIndex = vi.fn();
    const onNavigate = vi.fn();
    await mount(options({ onSelectIndex, onNavigate }));

    await press("ArrowLeft");

    expect(onSelectIndex).toHaveBeenCalledWith(2);
    expect(onNavigate).toHaveBeenCalledWith("retreat");
  });

  it("wraps right from the last entry to the first", async () => {
    const onSelectIndex = vi.fn();
    await mount(options({ selectedIndex: 2, onSelectIndex }));

    await press("ArrowRight");

    expect(onSelectIndex).toHaveBeenCalledWith(0);
  });

  it("selects a populated primary-lane slot without confirming it", async () => {
    const onSelectPrimaryIndex = vi.fn();
    const onConfirm = vi.fn();
    await mount(options({
      laneIndex: 1,
      primaryEntryCount: 4,
      onSelectPrimaryIndex,
      onConfirm,
    }));

    const event = await press("1");

    expect(event.defaultPrevented).toBe(true);
    expect(onSelectPrimaryIndex).toHaveBeenCalledWith(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("changes lanes vertically without wrapping beyond either end", async () => {
    const onChangeLane = vi.fn();
    await mount(options({ laneIndex: 1, laneCount: 3, onChangeLane }));

    await press("ArrowDown");
    await press("ArrowUp");

    expect(onChangeLane).toHaveBeenNthCalledWith(1, 2);
    expect(onChangeLane).toHaveBeenNthCalledWith(2, 0);
    onChangeLane.mockClear();
    await unmount();
    await mount(options({ laneIndex: 0, laneCount: 3, onChangeLane }));
    await press("ArrowUp");
    expect(onChangeLane).not.toHaveBeenCalled();
  });

  it("leaves selection unchanged and reports an empty numeric slot", async () => {
    const onSelectIndex = vi.fn();
    const onConfirm = vi.fn();
    const onEmptySlot = vi.fn();
    await mount(options({ onSelectIndex, onConfirm, onEmptySlot }));

    await press("2");

    expect(onSelectIndex).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onEmptySlot).toHaveBeenCalledWith(2);
  });

  it("confirms only when Enter is pressed and closes on Escape", async () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    await mount(options({ onConfirm, onClose }));

    await press("Enter");
    await press("Escape");

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stops handled Armory keys before they reach page handlers", async () => {
    const pageHandler = vi.fn();
    document.addEventListener("keydown", pageHandler);
    await mount(options());

    const event = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      document.body.dispatchEvent(event);
      await Promise.resolve();
    });

    expect(event.defaultPrevented).toBe(true);
    expect(pageHandler).not.toHaveBeenCalled();
    document.removeEventListener("keydown", pageHandler);
  });

  it("does not navigate an empty session", async () => {
    const onSelectIndex = vi.fn();
    await mount(options({ entryCount: 0, selectedIndex: -1, onSelectIndex }));

    await press("ArrowRight");
    await press("ArrowLeft");

    expect(onSelectIndex).not.toHaveBeenCalled();
  });

  it("does not slide a single clip onto itself", async () => {
    const onSelectIndex = vi.fn();
    const onNavigate = vi.fn();
    const onConfirm = vi.fn();
    await mount(options({ entryCount: 1, selectedIndex: 0, onSelectIndex, onNavigate, onConfirm }));

    await press("ArrowRight");
    await press("ArrowLeft");
    await press("Enter");

    expect(onNavigate).not.toHaveBeenCalled();
    expect(onSelectIndex).not.toHaveBeenCalled();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("removes its capture listener on unmount", async () => {
    const onSelectIndex = vi.fn();
    await mount(options({ onSelectIndex }));
    await unmount();

    await press("ArrowRight");

    expect(onSelectIndex).not.toHaveBeenCalled();
  });
});
