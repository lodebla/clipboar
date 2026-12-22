import { isRecord } from "../shared/type-guards";
import { createTauriDesktopBridge } from "./tauri";

declare global {
  interface Window {
    /**
     * Frozen by the native shell's initialization script before any page
     * script runs; the only runtime fact the page cannot derive itself.
     */
    __CLIPBOARD_DESKTOP_RUNTIME__?: { readonly imageDragSupported: boolean };
  }
}

/** The slice of `Window` the installer uses. */
export interface DesktopBridgeHost {
  readonly __CLIPBOARD_DESKTOP_RUNTIME__?: unknown;
  addEventListener(type: "pagehide", listener: (event: PageTransitionEvent) => void): void;
}

function readImageDragSupported(host: DesktopBridgeHost): boolean {
  const runtime = host.__CLIPBOARD_DESKTOP_RUNTIME__;
  return isRecord(runtime) && runtime.imageDragSupported === true;
}

/**
 * Defines `window.clipboardDesktop` exactly once: a frozen, non-writable,
 * non-configurable `ClipboardDesktopApi` over Tauri `invoke`/`listen`. Calling
 * it again is a no-op. Entries call it before Preact mounts, so no component
 * can observe a missing bridge.
 *
 * `imageDragSupported` is read once from the native initialization script's
 * `__CLIPBOARD_DESKTOP_RUNTIME__` (missing or malformed means `false`). Live
 * event listeners are released when the page unloads.
 */
export function installDesktopBridge(host: DesktopBridgeHost = window): void {
  if (Object.getOwnPropertyDescriptor(host, "clipboardDesktop") !== undefined) return;

  const bridge = createTauriDesktopBridge({
    imageDragSupported: readImageDragSupported(host),
  });
  Object.defineProperty(host, "clipboardDesktop", {
    value: bridge.api,
    enumerable: true,
    writable: false,
    configurable: false,
  });
  host.addEventListener("pagehide", (event) => {
    // A page kept in the back/forward cache is resumed with its listeners.
    if (!event.persisted) bridge.dispose();
  });
}
