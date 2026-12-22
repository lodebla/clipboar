import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PasteResultStatus } from "./paste-matrix-core";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

type MatrixSource = "tooltip" | "quick-armory";
type Payload = { id: string; type: "text" | "image"; content: string };

export interface RustTargetLease {
  id: string;
  generation: number;
  capturedAt: number;
  platform: string;
  windowId: string;
  processId: number;
  executableName?: string;
  displayId: string;
  adapter: string;
  caretBounds?: { x: number; y: number; width: number; height: number };
  displayBounds?: { x: number; y: number; width: number; height: number };
}

export interface RustPasteResult {
  status: PasteResultStatus;
  copied: boolean;
  injected: boolean;
  adapter: string;
  diagnosticCode?: string;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout: NodeJS.Timeout;
  onRestoreWindow?: () => Promise<void>;
  eventError?: Error;
}

export class PasteInteropClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private buffer = "";
  private stderr = "";
  private nextId = 1;
  private closed = false;

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.receive(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-16_384);
    });
    child.once("error", (error) => this.failPending(error));
    child.once("close", (code, signal) => {
      this.closed = true;
      this.failPending(
        new Error(
          `Rust paste CLI exited (${signal ?? `code ${code}`})${this.stderr ? `: ${this.stderr.trim()}` : ""}`,
        ),
      );
    });
  }

  static start(): PasteInteropClient {
    const child = spawn(
      process.env.CARGO ?? "cargo",
      [
        "run",
        "--quiet",
        "--manifest-path",
        join(REPO_ROOT, "src-tauri", "Cargo.toml"),
        "--package",
        "desktop-e2e-tools",
        "--bin",
        "paste-interop",
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          CARGO_TARGET_DIR:
            process.env.CARGO_TARGET_DIR ?? join(REPO_ROOT, "native", "target"),
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    return new PasteInteropClient(child);
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message: {
        id: number;
        result?: unknown;
        error?: unknown;
        event?: string;
      };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        this.failPending(new Error("Rust paste CLI returned invalid JSON"));
        continue;
      }
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      if (message.event === "restore-window") {
        void this.handleRestoreWindow(message.id, pending);
        continue;
      }
      clearTimeout(pending.timeout);
      this.pending.delete(message.id);
      if (Object.hasOwn(message, "error")) {
        pending.reject(new Error(String(message.error)));
      } else if (pending.eventError) {
        pending.reject(pending.eventError);
      } else {
        pending.resolve(message.result);
      }
    }
  }

  private async handleRestoreWindow(
    requestId: number,
    pending: PendingRequest,
  ): Promise<void> {
    try {
      await pending.onRestoreWindow?.();
    } catch (error) {
      pending.eventError =
        error instanceof Error ? error : new Error(String(error));
    }
    try {
      await this.request("release-restore", { request_id: requestId });
    } catch (error) {
      pending.eventError ??=
        error instanceof Error ? error : new Error(String(error));
    }
  }
  private failPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private request<T>(
    op: string,
    params: Record<string, unknown> = {},
    onRestoreWindow?: () => Promise<void>,
  ): Promise<T> {
    if (this.closed || this.child.stdin.destroyed)
      return Promise.reject(new Error("Rust paste CLI is not running"));
    const id = this.nextId++;
    const { promise, resolve: resolveRequest, reject } =
      Promise.withResolvers<unknown>();
    const timeout = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`Rust paste CLI ${op} request timed out`));
    }, 30_000);
    this.pending.set(id, {
      resolve: resolveRequest,
      reject,
      timeout,
      onRestoreWindow,
    });
    this.child.stdin.write(
      `${JSON.stringify({ id, op, ...params })}\n`,
      (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timeout);
        this.pending.delete(id);
        pending.reject(error);
      },
    );
    return promise as Promise<T>;
  }

  async capture(): Promise<RustTargetLease | null> {
    const result = await this.request<{ lease: RustTargetLease | null }>("capture");
    return result.lease;
  }

  async validate(lease: RustTargetLease): Promise<boolean> {
    const result = await this.request<{ valid: boolean }>("validate", { lease });
    return result.valid;
  }

  paste(
    lease: RustTargetLease,
    payload: Payload,
    source: MatrixSource,
    retainConfirmedItem: boolean,
    delayMs: number,
    onRestoreWindow?: () => Promise<void>,
  ): Promise<RustPasteResult> {
    return this.request<RustPasteResult>(
      "paste",
      {
        lease,
        payload,
        source,
        retain_confirmed_item: retainConfirmedItem,
        delay_ms: delayMs,
        external_mutation: onRestoreWindow !== undefined,
      },
      onRestoreWindow,
    );
  }
  copyOnly(payload: Payload, source: MatrixSource): Promise<RustPasteResult> {
    return this.request("copy-only", {
      payload,
      source,
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.child.stdin.end();
    const { promise: timeoutPromise, resolve: timeout } =
      Promise.withResolvers<void>();
    const timer = setTimeout(timeout, 10_000);
    await Promise.race([
      once(this.child, "close").then(() => undefined),
      timeoutPromise,
    ]);
    clearTimeout(timer);
    if (!this.closed) this.child.kill();
  }
}
