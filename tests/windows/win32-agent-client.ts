import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";

/**
 * Client of the round-trip Win32 agent (`app-roundtrip/win32-agent.ps1` over `Win32Native.cs`):
 * one persistent pwsh process that sends real input with SendInput, activates windows, and reads
 * and writes the clipboard as another application. Used by the desktop E2E specs and the paste
 * matrix on Windows; `roundtrip.mjs` keeps its own copy because it runs as plain Node.
 */

const AGENT_SCRIPT = join(__dirname, "app-roundtrip", "win32-agent.ps1");

export interface AgentWindow {
  Hwnd: string;
  Pid: number;
  ClassName: string;
  Title: string;
  Visible: boolean;
  Iconic: boolean;
  Left: number;
  Top: number;
  Width: number;
  Height: number;
  ExStyle: string;
  Owner: string;
}

export interface AgentActivation {
  Ok: boolean;
  Method: string;
  Attempts: string[];
  ForegroundBefore: string;
  ForegroundAfter: string;
}

export interface AgentClipboard {
  sequence: number;
  ownerPid: number;
  formats: string[];
  text: string | null;
}

export interface ClipboardWrite {
  sequence: number;
  owner: string;
  source: string;
}

interface Waiter {
  resolve(value: unknown): void;
  reject(error: Error): void;
  cmd: string;
  timer: NodeJS.Timeout;
}

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

export class Win32Agent {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Waiter>();
  private readonly ready: Promise<void>;
  private nextId = 0;
  private stderr = "";
  private exited: Error | undefined;

  private constructor() {
    this.child = spawn("pwsh", ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File", AGENT_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    // Compiling Win32Native.cs takes a few seconds; the timer also keeps Node alive meanwhile.
    const startup = setTimeout(() => reject(new Error(`win32 agent did not start within 60 s: ${this.stderr.trim()}`)), 60_000);
    this.ready = promise.finally(() => clearTimeout(startup));
    // The agent never keeps Node alive by itself (it ends when its stdin closes with the process):
    // only a pending call does, through its timeout timer.
    this.child.unref();
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      if ("unref" in stream && typeof stream.unref === "function") stream.unref();
    }
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-8_192);
    });
    const fail = (error: Error): void => {
      this.exited = error;
      reject(error);
      for (const waiter of this.pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
      this.pending.clear();
    };
    this.child.once("error", fail);
    this.child.once("exit", (code) => fail(new Error(`win32 agent exited (${code}): ${this.stderr.trim()}`)));
    let buffer = "";
    this.child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message: { ready?: boolean; id?: number; result?: unknown; error?: string };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          process.stderr.write(`win32 agent output: ${line}\n`);
          continue;
        }
        if (message.ready) {
          resolve();
          continue;
        }
        const waiter = message.id === undefined ? undefined : this.pending.get(message.id);
        if (!waiter) continue;
        this.pending.delete(message.id!);
        clearTimeout(waiter.timer);
        if (message.error) waiter.reject(new Error(`win32 agent ${waiter.cmd}: ${message.error}`));
        else waiter.resolve(message.result);
      }
    });
  }

  static async start(): Promise<Win32Agent> {
    const agent = new Win32Agent();
    await agent.ready;
    return agent;
  }

  call<T>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    if (this.exited) return Promise.reject(this.exited);
    const id = ++this.nextId;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`win32 agent ${cmd} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    this.pending.set(id, { resolve, reject, cmd, timer });
    this.child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
    return promise as Promise<T>;
  }

  close(): void {
    this.child.stdin.end();
  }

  foreground(): Promise<AgentWindow> {
    return this.call("foreground");
  }

  /** Top-level windows of `pid`; 0 lists the visible windows of every process. */
  async windows(pid: number): Promise<AgentWindow[]> {
    return ([] as AgentWindow[]).concat((await this.call<AgentWindow[] | AgentWindow | null>("windows", { pid })) ?? []);
  }

  activate(hwnd: string): Promise<AgentActivation> {
    return this.call("activate", { hwnd });
  }

  /** One chord such as "ctrl+shift+v", "escape" or "alt+f4". */
  keys(chord: string): Promise<{ sent: number }> {
    return this.call("keys", { chord });
  }

  type(text: string): Promise<{ sent: number }> {
    return this.call("type", { textB64: b64(text) });
  }

  move(x: number, y: number): Promise<{ sent: number }> {
    return this.call("move", { x: Math.round(x), y: Math.round(y) });
  }

  button(up: boolean, button: "left" | "right" = "left"): Promise<{ sent: number }> {
    return this.call("button", { button, up });
  }

  close_(hwnd: string): Promise<{ posted: boolean }> {
    return this.call("close", { hwnd });
  }

  async clipboard(): Promise<AgentClipboard> {
    const { textB64, ...rest } = await this.call<Omit<AgentClipboard, "text"> & { textB64?: string | null }>("clipboard");
    return { ...rest, text: textB64 == null ? null : Buffer.from(textB64, "base64").toString("utf8") };
  }

  /** The clipboard image as a PNG data URL, or "" when it holds none. */
  async clipboardImage(): Promise<string> {
    const { pngB64 } = await this.call<{ pngB64: string | null }>("clipboardimage");
    return pngB64 ? `data:image/png;base64,${pngB64}` : "";
  }

  /** The clipboard's CF_HDROP paths ([] when it holds none). */
  async clipboardFiles(): Promise<string[]> {
    return ([] as string[]).concat((await this.call<string[] | string | null>("clipboardfiles")) ?? []);
  }

  writeText(text: string): Promise<ClipboardWrite> {
    return this.call("setclipboard", { kind: "text", textB64: b64(text) });
  }

  writeSolidImage(size: number, [red, green, blue]: readonly [number, number, number]): Promise<ClipboardWrite> {
    return this.call("setclipboard", { kind: "solid", size, red, green, blue });
  }

  /** Writes a PNG data URL as a 24-bit CF_DIB (alpha is flattened). */
  writePng(dataUrl: string): Promise<ClipboardWrite> {
    const match = /^data:image\/png;base64,(.+)$/.exec(dataUrl);
    if (!match) throw new Error("Expected a PNG data URL");
    return this.call("setclipboard", { kind: "png", pngB64: match[1] });
  }

  clear(): Promise<ClipboardWrite> {
    return this.call("setclipboard", { kind: "empty" });
  }

  screenshot(path: string): Promise<{ path: string; size: string }> {
    return this.call("screenshot", { path });
  }
}

let shared: Promise<Win32Agent> | undefined;

/** One agent per process, started on first use. */
export function win32Agent(): Promise<Win32Agent> {
  if (process.platform !== "win32") throw new Error("The Win32 agent runs only on Windows");
  shared ??= Win32Agent.start().catch((error: unknown) => {
    shared = undefined;
    throw error;
  });
  return shared;
}
