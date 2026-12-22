import { createConnection, type Socket } from "node:net";
import { readFile } from "node:fs/promises";
import { win32 } from "node:path";
import { win32Agent } from "../windows/win32-agent-client";

export type OverlaySurface = "tooltip" | "quick-armory";
export type WindowLabel = "tooltip" | "armory" | "settings" | "first-run" | "ocr-runtime";
export type TargetReadiness = "starting" | "ready" | "unavailable";

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowInfo {
  label: WindowLabel;
  visible: boolean;
  focused: boolean;
  bounds: WindowBounds | null;
  workArea: WindowBounds | null;
  url?: string;
}

export interface TrayEntry {
  id: string;
  label: string;
  enabled: boolean;
}

export interface TargetInjection {
  windowId: string;
  clipboardText: string;
}

export interface RuntimeStatus {
  pid: number;
  ready?: boolean;
  trayReady?: boolean;
  imageDragActive?: boolean;
  privateExportActive?: boolean;
  [key: string]: unknown;
}

interface Discovery {
  port: number;
  token: string;
}

interface PendingRequest {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout: NodeJS.Timeout;
}

export class DesktopControl {
  private readonly port: number;
  private readonly token: string;
  private socket: Socket | undefined;
  private connecting: Promise<void> | undefined;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  private constructor({ port, token }: Discovery) {
    this.port = port;
    this.token = token;
  }

  static async fromDiscovery(path: string): Promise<DesktopControl> {
    const discovery = JSON.parse(await readFile(path, "utf8")) as Discovery;
    if (!Number.isInteger(discovery.port) || discovery.port < 1 || discovery.port > 65535 || !discovery.token) {
      throw new Error("The desktop E2E discovery file is malformed");
    }
    return new DesktopControl(discovery);
  }

  private async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.connecting = promise;
    const socket = createConnection({ host: "127.0.0.1", port: this.port });
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.receive(chunk));
    socket.on("error", (error) => this.failPending(error));
    socket.on("close", () => {
      if (this.socket === socket) this.socket = undefined;
      this.failPending(new Error("desktop E2E control connection closed"));
    });
    socket.once("connect", () => resolve());
    socket.once("error", reject);
    try {
      await promise;
    } finally {
      this.connecting = undefined;
    }
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message: { id: number; result?: unknown; error?: unknown };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        this.failPending(new Error("desktop E2E control returned invalid JSON"));
        continue;
      }
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      clearTimeout(pending.timeout);
      this.pending.delete(message.id);
      if (Object.hasOwn(message, "error")) {
        pending.reject(new Error(`desktop E2E control ${pending.method} failed: ${JSON.stringify(message.error)}`));
      } else {
        pending.resolve(message.result);
      }
    }
  }

  private failPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    await this.connect();
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timeout = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`desktop E2E control method ${method} timed out`));
    }, 30_000);
    this.pending.set(id, { method, resolve, reject, timeout });
    const request = JSON.stringify({ id, token: this.token, method, params });
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.timeout);
        this.pending.delete(id);
        pending.reject(new Error("desktop E2E control request could not be written"));
      }
    } else {
      socket.write(`${request}\n`, (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timeout);
        this.pending.delete(id);
        pending.reject(new Error("desktop E2E control request could not be written"));
      });
    }
    return await promise as T;
  }

  openTooltip(): Promise<void> {
    return this.request("openTooltip");
  }

  openArmory(): Promise<void> {
    return this.request("openArmory");
  }

  openSettings(): Promise<void> {
    return this.request("openSettings");
  }

  toggleOverlay(surface: OverlaySurface): Promise<void> {
    return this.request("toggleOverlay", { surface });
  }

  windowInfo(label: WindowLabel): Promise<WindowInfo> {
    return this.request("windowInfo", { label });
  }

  setBounds(label: WindowLabel, bounds: WindowBounds): Promise<void> {
    return this.request("setBounds", { label, bounds });
  }

  blur(label: WindowLabel): Promise<void> {
    return this.request("blur", { label });
  }

  focus(label: WindowLabel): Promise<void> {
    return this.request("focus", { label });
  }

  hide(label: WindowLabel): Promise<void> {
    return this.request("hide", { label });
  }

  closeWindow(label: WindowLabel): Promise<void> {
    return this.request("closeWindow", { label });
  }

  /**
   * Puts text on the clipboard as a copy made in another application. On Windows the app ignores
   * a clipboard change it made itself: its watcher attributes a change to the clipboard owner's
   * process, or to the foreground window's when no visible window owns it, and drops its own
   * process. The control channel writes from inside the app with no owner while an app window is
   * in the foreground, so on Windows the Win32 agent writes instead, from its own visible window.
   */
  async writeClipboardText(text: string): Promise<void> {
    if (process.platform === "win32") {
      await (await win32Agent()).writeText(text);
      return;
    }
    await this.request("writeClipboardText", { text });
  }

  /**
   * The clipboard's text. On Windows the Win32 agent reads it, as another application would: the
   * app's own read (`SystemClipboard::read_snapshot`) fails with CLIPBOARD_UNAVAILABLE when the
   * clipboard changes or is held open while it reads, which a copy the app just made can cause.
   * Like the app's read, a file list reads as its paths joined by newlines.
   */
  async readClipboardText(): Promise<string> {
    if (process.platform === "win32") {
      const agent = await win32Agent();
      const files = await agent.clipboardFiles();
      return files.length > 0 ? files.join("\n") : (await agent.clipboard()).text ?? "";
    }
    return this.request("readClipboardText");
  }

  readClipboardImage(): Promise<{ dataUrl: string | null }> {
    return this.request("readClipboardImage");
  }

  /** A size×size image of one colour, written like `writeClipboardText`. */
  async writeClipboardImage(size = 64): Promise<void> {
    if (process.platform === "win32") {
      await (await win32Agent()).writeSolidImage(size, [190, 55, 135]);
      return;
    }
    await this.request("writeClipboardImage", { size });
  }

  writeClipboardFiles(paths: string[]): Promise<void> {
    return this.request("writeClipboardFiles", { paths });
  }

  /** The clipboard's file list; on Windows read through the Win32 agent, like `readClipboardText`. */
  async readClipboardFiles(): Promise<Array<{ path: string; name?: string }>> {
    if (process.platform === "win32") {
      return (await (await win32Agent()).clipboardFiles()).map((path) => ({ path, name: win32.basename(path) }));
    }
    return this.request("readClipboardFiles");
  }

  setTargetAvailable(available: boolean): Promise<void> {
    return this.request("setTargetAvailable", { available });
  }

  setTargetReadiness(state: TargetReadiness): Promise<void> {
    return this.request("setTargetReadiness", { state });
  }

  injections(): Promise<TargetInjection[]> {
    return this.request("injections");
  }

  reactivations(): Promise<string[]> {
    return this.request("reactivations");
  }

  trayMenu(): Promise<TrayEntry[]> {
    return this.request("trayMenu");
  }

  clickTrayItem(id: string): Promise<void> {
    return this.request("clickTrayItem", { id });
  }

  externalLinks(): Promise<string[]> {
    return this.request("externalLinks");
  }

  runtimeStatus(): Promise<RuntimeStatus> {
    return this.request("runtimeStatus");
  }

  quit(): Promise<void> {
    return this.request("quit");
  }

  close(): void {
    this.socket?.destroy();
    this.socket = undefined;
    this.failPending(new Error("desktop E2E control client closed"));
  }
}
