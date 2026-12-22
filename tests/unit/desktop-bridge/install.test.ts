import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  installDesktopBridge,
  type DesktopBridgeHost,
} from "../../../src/desktop-bridge/install";
import type { ClipboardDesktopApi } from "../../../src/types/desktop-bridge";

const tauri = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));

type PageHideListener = (event: PageTransitionEvent) => void;

interface FakeHost {
  host: DesktopBridgeHost;
  addEventListener: Mock<DesktopBridgeHost["addEventListener"]>;
  pageHide(persisted: boolean): void;
}

/** A page hide event; `persisted` marks entry into the back/forward cache. */
function pageHideEvent(persisted: boolean): PageTransitionEvent {
  return Object.assign(new Event("pagehide"), { persisted });
}

function createHost(runtime?: unknown): FakeHost {
  const listeners: PageHideListener[] = [];
  const addEventListener = vi.fn((_type: "pagehide", listener: PageHideListener) => {
    listeners.push(listener);
  });
  const host: DesktopBridgeHost = { __CLIPBOARD_DESKTOP_RUNTIME__: runtime, addEventListener };
  return {
    host,
    addEventListener,
    pageHide(persisted) {
      for (const listener of listeners) listener(pageHideEvent(persisted));
    },
  };
}

function installedApi(host: DesktopBridgeHost): ClipboardDesktopApi {
  const descriptor = Object.getOwnPropertyDescriptor(host, "clipboardDesktop");
  if (descriptor === undefined) throw new Error("clipboardDesktop was not installed");
  return descriptor.value;
}

beforeEach(() => {
  tauri.invoke.mockReset();
  tauri.listen.mockReset();
});

describe("installDesktopBridge", () => {
  it("defines clipboardDesktop as a frozen, read-only, enumerable property", () => {
    const { host } = createHost({ imageDragSupported: true });

    installDesktopBridge(host);

    expect(Object.getOwnPropertyDescriptor(host, "clipboardDesktop")).toMatchObject({
      enumerable: true,
      writable: false,
      configurable: false,
    });
    const api = installedApi(host);
    expect(Object.isFrozen(api)).toBe(true);
    expect(Object.keys(api)).toHaveLength(69);
  });

  it("cannot be replaced, redefined or deleted by page scripts", () => {
    const { host } = createHost();
    installDesktopBridge(host);
    const api = installedApi(host);

    expect(Reflect.set(host, "clipboardDesktop", {})).toBe(false);
    expect(() => Object.defineProperty(host, "clipboardDesktop", { value: {} })).toThrow(TypeError);
    expect(Reflect.deleteProperty(host, "clipboardDesktop")).toBe(false);
    expect(installedApi(host)).toBe(api);
  });

  it("is a no-op the second time", () => {
    const { host, addEventListener } = createHost({ imageDragSupported: true });

    installDesktopBridge(host);
    const api = installedApi(host);
    installDesktopBridge(host);

    expect(installedApi(host)).toBe(api);
    expect(addEventListener).toHaveBeenCalledTimes(1);
    expect(addEventListener).toHaveBeenCalledWith("pagehide", expect.any(Function));
  });

  it("does not replace a bridge that is already present", () => {
    const { host, addEventListener } = createHost();
    const existing = Object.freeze({ marker: true });
    Object.defineProperty(host, "clipboardDesktop", { value: existing });

    installDesktopBridge(host);

    expect(installedApi(host)).toBe(existing);
    expect(addEventListener).not.toHaveBeenCalled();
  });

  it.each([
    [{ imageDragSupported: true }, true],
    [{ imageDragSupported: false }, false],
    [undefined, false],
    [null, false],
    ["yes", false],
    [[true], false],
    [{}, false],
    [{ imageDragSupported: "true" }, false],
    [{ imageDragSupported: 1 }, false],
  ])("derives imageDragSupported from the native runtime fact %j", (runtime, expected) => {
    const { host } = createHost(runtime);

    installDesktopBridge(host);

    expect(installedApi(host).imageDragSupported).toBe(expected);
  });

  it("treats a host without a runtime fact as unsupported", () => {
    const host: DesktopBridgeHost = { addEventListener: vi.fn() };

    installDesktopBridge(host);

    expect(installedApi(host).imageDragSupported).toBe(false);
  });

  it("reads the runtime fact once", () => {
    const runtime = { imageDragSupported: true };
    const { host } = createHost(runtime);

    installDesktopBridge(host);
    runtime.imageDragSupported = false;

    expect(installedApi(host).imageDragSupported).toBe(true);
  });

  it("releases the event listeners when the page is discarded, not when it is cached", async () => {
    const unlisten = vi.fn();
    tauri.listen.mockResolvedValue(unlisten);
    const fake = createHost();
    installDesktopBridge(fake.host);
    installedApi(fake.host).onHistoryInvalidated(vi.fn());
    await Promise.resolve();

    fake.pageHide(true);
    expect(unlisten).not.toHaveBeenCalled();

    fake.pageHide(false);
    await Promise.resolve();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("installs on the global window by default", async () => {
    const unlisten = vi.fn();
    tauri.listen.mockResolvedValue(unlisten);

    installDesktopBridge();

    expect(Object.keys(window.clipboardDesktop)).toHaveLength(69);
    expect(window.clipboardDesktop.imageDragSupported).toBe(false);
    window.clipboardDesktop.onLockStateChanged(vi.fn());
    await Promise.resolve();
    window.dispatchEvent(new Event("pagehide"));
    await Promise.resolve();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});
