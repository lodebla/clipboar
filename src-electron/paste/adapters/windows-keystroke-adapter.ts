import { spawn as nodeSpawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  parseDesktopRectangle,
  type PasteTargetLease,
} from "../../../src/shared/paste-contracts";
import type {
  PasteAdapterReadiness,
  PasteInjectionResult,
  PasteTargetAdapter,
} from "./paste-target-adapter";

interface OutputStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
}

interface InputStream {
  write(chunk: string): boolean;
  end?(): void;
  on(event: "error", listener: (error: Error) => void): this;
}

interface SpawnedChild {
  stdin: InputStream | null;
  stdout: OutputStream | null;
  stderr: OutputStream | null;
  once(event: "error", listener: (error: Error) => void): this;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  kill?(signal?: NodeJS.Signals | number): boolean;
}

export type PowerShellSpawn = (
  file: string,
  args: string[],
  options: {
    windowsHide: boolean;
    stdio: ["pipe", "pipe", "pipe"];
  },
) => SpawnedChild;

export interface WindowsKeystrokeAdapterOptions {
  spawn?: PowerShellSpawn;
  /** Deadline for target validation, foregrounding, and paste injection. */
  timeoutMs?: number;
  /**
   * How long a capture may wait for a worker that is still starting.
   * Defaults to 500 ms so overlays open copy-only during slow helper startup.
   */
  captureReadyTimeoutMs?: number;
  /** Response deadline for a foreground capture once the worker is ready. */
  captureTimeoutMs?: number;
  /** Maximum time the background PowerShell worker may take to become ready. */
  startupTimeoutMs?: number;
  executable?: string;
  onDiagnostic?(event: { code: string; durationMs?: number }): void;
}

type WorkerOperation = "capture" | "validate" | "reactivate" | "paste";

interface WorkerRequest {
  version: 1;
  id: string;
  op: WorkerOperation;
  handle?: number;
  processId?: number;
}

interface WorkerResponse {
  id: string;
  ok: boolean;
  result?: unknown;
}

interface PendingRequest {
  operation: WorkerOperation;
  resolve(value: unknown): void;
  timer: NodeJS.Timeout;
}

interface WorkerSession {
  child: SpawnedChild;
  startedAt: number;
  pending: Map<string, PendingRequest>;
  ready: Promise<boolean>;
  resolveReady(value: boolean): void;
  readyState: "pending" | "ready" | "failed";
  decoder: StringDecoder;
  outputBuffer: string;
  stderrBuffer: string;
  stderrPreambleSeen: boolean;
  stderrBytes: number;
  startupTimer: NodeJS.Timeout;
  closePromise: Promise<void>;
  resolveClosed(): void;
  ended: boolean;
  closeObserved: boolean;
}

const DEFAULT_TIMEOUT_MS = 3_000;
// A warm capture normally answers in tens of milliseconds, but slow or
// heavily scanned machines run PowerShell several times slower. Missing the
// deadline silently degrades every confirmation to copy-only.
const DEFAULT_CAPTURE_TIMEOUT_MS = 750;
const CAPTURE_READY_WAIT_MS = 500;
const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;
const MAX_LINE_BYTES = 64 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;

/**
 * One hidden STA PowerShell process owns the Win32 bridge. Requests are fixed
 * JSON lines with operation names and validated numeric HWND/process IDs;
 * neither source text nor clipboard content crosses this boundary.
 */
const WORKER_SCRIPT = String.raw`
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ClipboardManagerWin32 {
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  public static extern short GetAsyncKeyState(int key);
  public static bool WaitForModifierRelease() {
    var timer = System.Diagnostics.Stopwatch.StartNew();
    int[] modifiers = { 0x10, 0x11, 0x12, 0x5B, 0x5C };
    do {
      bool held = false;
      foreach (int key in modifiers) {
        if ((GetAsyncKeyState(key) & 0x8000) != 0) { held = true; break; }
      }
      if (!held) return true;
      System.Threading.Thread.Sleep(15);
    } while (timer.ElapsedMilliseconds < 600);
    return false;
  }
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")]
  public static extern uint GetCurrentThreadId();
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)]
  public struct GUITHREADINFO {
    public int cbSize; public int flags;
    public IntPtr hwndActive; public IntPtr hwndFocus; public IntPtr hwndCapture;
    public IntPtr hwndMenuOwner; public IntPtr hwndMoveSize; public IntPtr hwndCaret;
    public RECT rcCaret;
  }
  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO info);
  [DllImport("user32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool ClientToScreen(IntPtr hWnd, ref POINT point);
  [DllImport("user32.dll")]
  public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);
}
'@
Add-Type -AssemblyName System.Windows.Forms

function Get-ForegroundTarget {
  try { [void][ClipboardManagerWin32]::SetThreadDpiAwarenessContext([IntPtr](-4)) } catch {}
  $handle = [ClipboardManagerWin32]::GetForegroundWindow()
  if ($handle -eq [IntPtr]::Zero) { throw 'capture-failed' }
  [uint32]$processId = 0
  $threadId = [ClipboardManagerWin32]::GetWindowThreadProcessId($handle, [ref]$processId)
  if ($processId -eq 0) { throw 'capture-failed' }
  # Plain .NET lookup: the Get-Process cmdlet adds module and pipeline cost.
  $process = [System.Diagnostics.Process]::GetProcessById([int]$processId)
  try { $executableName = $process.ProcessName } finally { $process.Dispose() }
  if (-not $executableName.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) {
    $executableName += '.exe'
  }
  $screen = [Windows.Forms.Screen]::FromHandle($handle)
  $caret = $null
  $info = New-Object ClipboardManagerWin32+GUITHREADINFO
  $info.cbSize = [Runtime.InteropServices.Marshal]::SizeOf($info)
  if ([ClipboardManagerWin32]::GetGUIThreadInfo($threadId, [ref]$info) -and $info.hwndCaret -ne [IntPtr]::Zero) {
    $point = New-Object ClipboardManagerWin32+POINT
    $point.X = $info.rcCaret.Left
    $point.Y = $info.rcCaret.Top
    if ([ClipboardManagerWin32]::ClientToScreen($info.hwndCaret, [ref]$point)) {
      $caret = [pscustomobject]@{
        x = $point.X
        y = $point.Y
        width = [Math]::Max(1, $info.rcCaret.Right - $info.rcCaret.Left)
        height = [Math]::Max(1, $info.rcCaret.Bottom - $info.rcCaret.Top)
      }
    }
  }
  return [pscustomobject]@{
    windowId = ('0x{0:X16}' -f $handle.ToInt64())
    processId = [int]$processId
    executableName = $executableName
    displayId = $screen.DeviceName
    displayBounds = [pscustomobject]@{
      x = $screen.Bounds.X; y = $screen.Bounds.Y
      width = $screen.Bounds.Width; height = $screen.Bounds.Height
    }
    caretBounds = $caret
  }
}

function Set-TargetForeground([IntPtr]$handle) {
  $foreground = [ClipboardManagerWin32]::GetForegroundWindow()
  if ($foreground -eq $handle) { return $true }
  if ([ClipboardManagerWin32]::SetForegroundWindow($handle)) { return $true }
  # This long-lived helper is not the foreground process, so Windows may
  # refuse the switch. Sharing the current foreground thread's input state
  # lets the request through without synthesizing keystrokes.
  if ($foreground -eq [IntPtr]::Zero) { return $false }
  [uint32]$ignoredProcessId = 0
  $foregroundThread = [ClipboardManagerWin32]::GetWindowThreadProcessId($foreground, [ref]$ignoredProcessId)
  $currentThread = [ClipboardManagerWin32]::GetCurrentThreadId()
  if ($foregroundThread -eq 0 -or $foregroundThread -eq $currentThread) { return $false }
  if (-not [ClipboardManagerWin32]::AttachThreadInput($currentThread, $foregroundThread, $true)) { return $false }
  try {
    [void][ClipboardManagerWin32]::BringWindowToTop($handle)
    [void][ClipboardManagerWin32]::SetForegroundWindow($handle)
  } finally {
    [void][ClipboardManagerWin32]::AttachThreadInput($currentThread, $foregroundThread, $false)
  }
  return ([ClipboardManagerWin32]::GetForegroundWindow() -eq $handle)
}

# Run the capture path once before announcing readiness: first use of the
# JSON cmdlets and of the capture code loads modules and compiles script
# blocks, which would otherwise make the first real capture miss its deadline.
try {
  $null = ConvertFrom-Json -InputObject '{"version":1,"id":"0","op":"capture"}'
  $null = ConvertTo-Json -InputObject ([pscustomobject]@{ id = '0'; ok = $true; result = (Get-ForegroundTarget) }) -Compress -Depth 5
} catch {}

[Console]::Out.WriteLine('{"event":"ready","version":1}')
[Console]::Out.Flush()

while ($null -ne ($line = [Console]::In.ReadLine())) {
  $requestId = $null
  $ok = $false
  $result = $null
  try {
    if ($line.Length -gt 8192) { throw 'invalid-request' }
    $request = ConvertFrom-Json -InputObject $line -ErrorAction Stop
    $requestId = [string]$request.id
    if ($request.version -ne 1 -or $requestId -notmatch '^[0-9]{1,20}$') {
      throw 'invalid-request'
    }

    switch ([string]$request.op) {
      'capture' {
        $result = Get-ForegroundTarget
        $ok = $true
      }
      { $_ -in @('validate', 'reactivate', 'paste') } {
        if ($request.handle -isnot [ValueType] -or $request.processId -isnot [ValueType]) {
          throw 'invalid-target'
        }
        $handleNumber = [double]$request.handle
        $targetProcessId = [double]$request.processId
        if ($handleNumber -le 0 -or $handleNumber -gt 9007199254740991 -or [Math]::Floor($handleNumber) -ne $handleNumber) {
          throw 'invalid-target'
        }
        if ($targetProcessId -le 0 -or $targetProcessId -gt 2147483647 -or [Math]::Floor($targetProcessId) -ne $targetProcessId) {
          throw 'invalid-target'
        }
        $handle = [IntPtr]::new([int64]$handleNumber)
        $expectedProcessId = [uint32]$targetProcessId
        if (-not [ClipboardManagerWin32]::IsWindow($handle)) {
          $result = if ($request.op -eq 'paste') { 'failed' } else { $false }
          $ok = $true
          break
        }
        [uint32]$actualProcessId = 0
        if ($request.op -eq 'validate') {
          [void][ClipboardManagerWin32]::GetWindowThreadProcessId($handle, [ref]$actualProcessId)
          $result = ($actualProcessId -eq $expectedProcessId)
        } elseif ($request.op -eq 'reactivate') {
          [void][ClipboardManagerWin32]::GetWindowThreadProcessId($handle, [ref]$actualProcessId)
          $result = ($actualProcessId -eq $expectedProcessId -and (Set-TargetForeground $handle))
        } else {
          if (-not [ClipboardManagerWin32]::WaitForModifierRelease()) {
            $result = 'failed'
            $ok = $true
            break
          }
          $foreground = [ClipboardManagerWin32]::GetForegroundWindow()
          if ($foreground -ne $handle) {
            $result = 'failed'
          } else {
            [void][ClipboardManagerWin32]::GetWindowThreadProcessId($foreground, [ref]$actualProcessId)
            if ($actualProcessId -ne $expectedProcessId) {
              $result = 'failed'
            } else {
              $keys = New-Object -ComObject WScript.Shell
              $keys.SendKeys('^v')
              $result = 'unverified'
            }
          }
        }
        $ok = $true
      }
      default { throw 'invalid-operation' }
    }
  } catch {
    $ok = $false
    $result = $null
  }
  if ($null -ne $requestId -and $requestId -match '^[0-9]{1,20}$') {
    $response = [pscustomobject]@{ id = $requestId; ok = $ok; result = $result }
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $response -Compress -Depth 5))
    [Console]::Out.Flush()
  }
}
`;

function encodePowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function parseHandle(windowId: string): number | null {
  const match = /^0x([0-9a-f]{1,16})$/i.exec(windowId);
  if (match === null) return null;
  try {
    const value = BigInt(`0x${match[1]}`);
    if (value === 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  } catch {
    return null;
  }
}

function parseCapture(value: unknown): PasteTargetLease | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const capture = value as Record<string, unknown>;
  if (
    typeof capture.windowId !== "string" ||
    parseHandle(capture.windowId) === null ||
    !Number.isSafeInteger(capture.processId) ||
    (capture.processId as number) <= 0 ||
    typeof capture.displayId !== "string" ||
    capture.displayId.trim().length === 0 ||
    (capture.executableName !== undefined &&
      (typeof capture.executableName !== "string" ||
        capture.executableName.trim().length === 0))
  ) {
    return null;
  }

  const displayBounds = parseDesktopRectangle(capture.displayBounds);
  const caretBounds =
    capture.caretBounds === null || capture.caretBounds === undefined
      ? null
      : parseDesktopRectangle(capture.caretBounds);
  return {
    id: "windows-target-capture",
    generation: 0,
    capturedAt: 0,
    platform: "win32",
    windowId: capture.windowId,
    processId: capture.processId as number,
    executableName: capture.executableName as string | undefined,
    displayId: capture.displayId,
    adapter: "window-keystroke",
    ...(displayBounds ? { displayBounds } : {}),
    ...(caretBounds ? { caretBounds } : {}),
  };
}

function fallback(operation: WorkerOperation): unknown {
  switch (operation) {
    case "capture":
      return null;
    case "validate":
    case "reactivate":
      return false;
    case "paste":
      return "failed" satisfies PasteInjectionResult;
  }
}

function parseResult(
  operation: WorkerOperation,
  response: WorkerResponse,
): unknown {
  if (!response.ok) return fallback(operation);
  switch (operation) {
    case "capture":
      return parseCapture(response.result);
    case "validate":
    case "reactivate":
      return typeof response.result === "boolean" ? response.result : false;
    case "paste":
      return response.result === "confirmed" ||
        response.result === "unverified" ||
        response.result === "failed"
        ? response.result
        : "failed";
  }
}

export function createWindowsKeystrokeAdapter(
  options: WindowsKeystrokeAdapterOptions = {},
): PasteTargetAdapter & { warm(): Promise<void>; dispose(): Promise<void> } {
  const optionalMs = (value: number | undefined, fallbackMs: number): number =>
    Number.isFinite(value) && (value ?? 0) >= 0
      ? Math.trunc(value as number)
      : fallbackMs;
  const timeoutMs = optionalMs(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const captureTimeoutMs = optionalMs(
    options.captureTimeoutMs,
    DEFAULT_CAPTURE_TIMEOUT_MS,
  );
  const startupTimeoutMs = optionalMs(
    options.startupTimeoutMs,
    DEFAULT_STARTUP_TIMEOUT_MS,
  );
  // Readiness wait bounds opening latency independently of helper startup.
  const captureReadyTimeoutMs = optionalMs(
    options.captureReadyTimeoutMs,
    CAPTURE_READY_WAIT_MS,
  );
  const executable = options.executable ?? "powershell.exe";
  const spawnProcess: PowerShellSpawn =
    options.spawn ??
    ((file, args, spawnOptions) =>
      nodeSpawn(file, args, spawnOptions) as unknown as SpawnedChild);

  let worker: WorkerSession | null = null;
  const sessions = new Set<WorkerSession>();
  let disposed = false;
  let nextRequestId = 1;
  let readiness: PasteAdapterReadiness = "starting";
  const readinessListeners = new Set<(state: PasteAdapterReadiness) => void>();
  const setReadiness = (state: PasteAdapterReadiness): void => {
    if (readiness === state) return;
    readiness = state;
    for (const listener of readinessListeners) listener(state);
  };

  const failPending = (session: WorkerSession): void => {
    for (const [id, request] of session.pending) {
      clearTimeout(request.timer);
      session.pending.delete(id);
      request.resolve(fallback(request.operation));
    }
  };

  const stopWorker = (session: WorkerSession, code = "PASTE_HELPER_FAILED"): void => {
    if (session.ended) return;
    session.ended = true;
    clearTimeout(session.startupTimer);
    if (session.readyState === "pending") {
      if (!disposed) options.onDiagnostic?.({ code, durationMs: Date.now() - session.startedAt });
      session.readyState = "failed";
      session.resolveReady(false);
    }
    failPending(session);
    setReadiness("unavailable");
    try {
      session.child.stdin?.end?.();
    } catch {
      // A broken pipe is equivalent to an unavailable helper.
    }
    try {
      session.child.kill?.();
    } catch {
      // The close event or the caller's deadline still settles the operation.
    }
  };

  const markWorkerReady = (session: WorkerSession): void => {
    if (session.ended || session.readyState !== "pending") return;
    session.readyState = "ready";
    clearTimeout(session.startupTimer);
    session.resolveReady(true);
    options.onDiagnostic?.({ code: "PASTE_HELPER_READY", durationMs: Date.now() - session.startedAt });
    setReadiness("ready");
  };

  const consumeLine = (session: WorkerSession, line: string): void => {
    const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (normalized.length === 0) return;
    if (Buffer.byteLength(normalized, "utf8") > MAX_LINE_BYTES) {
      stopWorker(session);
      return;
    }
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(normalized);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return;
      }
      message = parsed as Record<string, unknown>;
    } catch {
      stopWorker(session);
      return;
    }
    if (message.event === "ready" && message.version === 1) {
      markWorkerReady(session);
      return;
    }
    if (typeof message.id !== "string") return;
    const pending = session.pending.get(message.id);
    if (pending === undefined) return;
    session.pending.delete(message.id);
    clearTimeout(pending.timer);
    pending.resolve(
      parseResult(pending.operation, {
        id: message.id,
        ok: message.ok === true,
        result: message.result,
      }),
    );
  };

  const ensureWorker = (): WorkerSession | null => {
    if (disposed) return null;
    if (worker !== null) return worker.ended ? null : worker;
    const args = [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-WindowStyle",
      "Hidden",
      "-EncodedCommand",
      encodePowerShell(WORKER_SCRIPT),
    ];
    let child: SpawnedChild;
    const startedAt = Date.now();
    setReadiness("starting");
    try {
      child = spawnProcess(executable, args, {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      options.onDiagnostic?.({ code: "PASTE_HELPER_FAILED", durationMs: Date.now() - startedAt });
      setReadiness("unavailable");
      return null;
    }

    const { promise: ready, resolve: resolveReady } = Promise.withResolvers<boolean>();
    const { promise: closePromise, resolve: resolveClosed } = Promise.withResolvers<void>();
    const session = {
      child,
      startedAt,
      pending: new Map<string, PendingRequest>(),
      ready,
      resolveReady,
      readyState: "pending" as const,
      decoder: new StringDecoder("utf8"),
      outputBuffer: "",
      stderrBuffer: "",
      stderrPreambleSeen: false,
      stderrBytes: 0,
      startupTimer: setTimeout(() => stopWorker(session, "PASTE_HELPER_STARTUP_TIMEOUT"), startupTimeoutMs),
      closePromise,
      resolveClosed,
      ended: false,
      closeObserved: false,
    } as WorkerSession;
    worker = session;
    sessions.add(session);

    child.stdin?.on("error", () => stopWorker(session));
    child.stdout?.on("error", () => stopWorker(session));
    child.stderr?.on("error", () => stopWorker(session));
    child.stdout?.on("data", (chunk) => {
      if (session.ended) return;
      session.outputBuffer +=
        typeof chunk === "string" ? chunk : session.decoder.write(chunk);
      if (Buffer.byteLength(session.outputBuffer, "utf8") > MAX_LINE_BYTES) {
        stopWorker(session);
        return;
      }
      let newlineIndex = session.outputBuffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = session.outputBuffer.slice(0, newlineIndex);
        session.outputBuffer = session.outputBuffer.slice(newlineIndex + 1);
        consumeLine(session, line);
        if (session.ended) return;
        newlineIndex = session.outputBuffer.indexOf("\n");
      }
    });
    child.stderr?.on("data", (chunk) => {
      if (session.ended) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      session.stderrBytes += Buffer.byteLength(text, "utf8");
      if (session.stderrBytes > MAX_STDERR_BYTES) {
        stopWorker(session);
        return;
      }
      if (!session.stderrPreambleSeen) {
        session.stderrBuffer += text;
        const preamble = "#< CLIXML";
        if (
          session.stderrBuffer.length < preamble.length &&
          preamble.startsWith(session.stderrBuffer)
        ) {
          return;
        }
        if (!session.stderrBuffer.startsWith(preamble)) {
          stopWorker(session);
          return;
        }
        const afterPreamble = session.stderrBuffer.slice(preamble.length);
        session.stderrBuffer = "";
        session.stderrPreambleSeen = true;
        if (afterPreamble.trim().length > 0) stopWorker(session);
        return;
      }
      if (text.trim().length > 0) stopWorker(session);
    });
    child.once("error", () => stopWorker(session));
    child.once("close", () => {
      session.closeObserved = true;
      session.resolveClosed();
      if (!session.ended) {
        session.ended = true;
        clearTimeout(session.startupTimer);
        if (session.readyState === "pending") {
          options.onDiagnostic?.({ code: "PASTE_HELPER_FAILED", durationMs: Date.now() - session.startedAt });
          session.readyState = "failed";
          session.resolveReady(false);
        }
        failPending(session);
        setReadiness("unavailable");
      }
      if (worker === session) worker = null;
      sessions.delete(session);
    });
    return session;
  };

  const waitUntilReady = (
    session: WorkerSession,
    waitMs: number,
  ): Promise<boolean> => {
    if (session.readyState === "ready") return Promise.resolve(true);
    if (session.readyState === "failed" || session.ended || waitMs <= 0) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), waitMs);
      void session.ready.then((ready) => {
        clearTimeout(timer);
        resolve(ready);
      });
    });
  };

  const request = async <T>(
    operation: WorkerOperation,
    lease?: PasteTargetLease,
  ): Promise<T> => {
    const startedAt = Date.now();
    const isCapture = operation === "capture";
    const session = ensureWorker();
    if (session === null) return fallback(operation) as T;
    const ready = await waitUntilReady(
      session,
      isCapture ? captureReadyTimeoutMs : timeoutMs,
    );
    if (!ready || session.ended || worker !== session) {
      if (operation === "paste" || operation === "reactivate") {
        stopWorker(session);
      }
      return fallback(operation) as T;
    }

    // A capture gets its full response budget once the worker is ready; the
    // other operations share one deadline across readiness and response.
    const remainingMs = isCapture
      ? captureTimeoutMs
      : timeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      if (operation === "paste" || operation === "reactivate") {
        stopWorker(session);
      }
      return fallback(operation) as T;
    }

    let handle: number | undefined;
    if (lease !== undefined) {
      handle = parseHandle(lease.windowId) ?? undefined;
      if (
        handle === undefined ||
        !Number.isSafeInteger(lease.processId) ||
        lease.processId <= 0
      ) {
        return fallback(operation) as T;
      }
    }
    const id = String(nextRequestId++);
    const body: WorkerRequest = {
      version: 1,
      id,
      op: operation,
      ...(handle !== undefined ? { handle, processId: lease?.processId } : {}),
    };

    return new Promise<T>((resolve) => {
      let settled = false;
      const settle = (value: unknown): void => {
        if (settled) return;
        settled = true;
        resolve(value as T);
      };
      const timer = setTimeout(() => {
        session.pending.delete(id);
        settle(fallback(operation));
        // A timed-out paste might still send Ctrl+V later. Terminate the
        // helper before accepting another operation.
        if (operation === "paste" || operation === "reactivate") {
          stopWorker(session);
        }
      }, remainingMs);
      session.pending.set(id, {
        operation,
        timer,
        resolve(value) {
          settle(value);
        },
      });
      try {
        session.child.stdin?.write(`${JSON.stringify(body)}\n`);
      } catch {
        clearTimeout(timer);
        session.pending.delete(id);
        settle(fallback(operation));
        stopWorker(session);
      }
    });
  };

  return {
    readiness: () => readiness,
    onReadinessChange(listener) {
      readinessListeners.add(listener);
      return () => readinessListeners.delete(listener);
    },
    warm(): Promise<void> {
      const session = ensureWorker();
      return session === null
        ? Promise.resolve()
        : session.ready.then(() => undefined);
    },
    async dispose(): Promise<void> {
      disposed = true;
      setReadiness("unavailable");
      const activeSessions = [...sessions];
      if (activeSessions.length === 0) return;
      for (const session of activeSessions) stopWorker(session);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 500);
        void Promise.all(
          activeSessions.map((session) => session.closePromise),
        ).then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    capture(): Promise<PasteTargetLease | null> {
      return request("capture");
    },
    isValid(lease): Promise<boolean> {
      return request("validate", lease);
    },
    reactivate(lease): Promise<boolean> {
      return request("reactivate", lease);
    },
    injectPaste(lease): Promise<PasteInjectionResult> {
      return request("paste", lease);
    },
  };
}
