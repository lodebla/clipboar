import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { win32 } from "node:path";
import { isSourceApp } from "../../src/shared/data-contracts";
import type { CaptureSource, SourceAppLookupCounts, SourceAppLookupOutcome } from "./source-app";

export interface NativeClipboardSnapshot {
  sequence: number;
  source: CaptureSource;
  paths: string[];
}

export interface WindowsClipboardReader {
  /** Starts the bounded STA worker and waits only for its Add-Type ready signal. */
  warm(): Promise<void>;
  readSnapshot(): Promise<NativeClipboardSnapshot | "stale" | null>;
  getSequence(): Promise<number | null>;
  getSourceAppLookupCounts(): SourceAppLookupCounts;
  dispose(): void;
}

export interface WindowsClipboardReaderOptions {
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
}

const WINDOWS_CLIPBOARD_SCRIPT = `
[Console]::InputEncoding=New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class ClipboardSourceNative {
 [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
 [DllImport("user32.dll")] public static extern IntPtr GetClipboardOwner();
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder b, int n);
}
'@
[Console]::WriteLine('{"event":"ready","version":1}')
[Console]::Out.Flush()
while($null -ne ($command=[Console]::ReadLine())) {
 try {
  $sequence=[ClipboardSourceNative]::GetClipboardSequenceNumber()
  if($command -eq 'sequence'){[Console]::WriteLine(($sequence|ConvertTo-Json -Compress));continue}
  $source=$null
  $windows=@([ClipboardSourceNative]::GetClipboardOwner(),[ClipboardSourceNative]::GetForegroundWindow())
  for($index=0;$index -lt $windows.Count;$index++) {
   $h=$windows[$index]
   if($h -eq [IntPtr]::Zero){continue}
   if($index -eq 0 -and ![ClipboardSourceNative]::IsWindowVisible($h)){continue}
   [uint32]$ownerId=0
   [void][ClipboardSourceNative]::GetWindowThreadProcessId($h,[ref]$ownerId)
   if($ownerId -eq ${process.pid}){$source=@{ownProcess=$true};break}
   try {
    $p=Get-Process -Id $ownerId -ErrorAction Stop
    $path=$p.Path
    if(!$path){continue}
    $fallbackName=$null
    try {$fallbackName=[IO.Path]::GetFileNameWithoutExtension($path)} catch { }
    if(!$fallbackName -or !$fallbackName.Trim()){$fallbackName=$p.ProcessName}
    $name=$fallbackName
    try {
     $info=[System.Diagnostics.FileVersionInfo]::GetVersionInfo($path)
     if($info.FileDescription -and $info.FileDescription.Trim()){$name=$info.FileDescription.Trim()}
     elseif($info.ProductName -and $info.ProductName.Trim()){$name=$info.ProductName.Trim()}
    } catch { }
    if(!$name -or !$name.Trim()){$name=$fallbackName}
    $title=New-Object Text.StringBuilder 513
    [void][ClipboardSourceNative]::GetWindowText($h,$title,513)
    $source=@{name=$name.Substring(0,[Math]::Min(160,$name.Length));executable=$path;windowTitle=$title.ToString()}
    break
   } catch { continue }
  }
  $paths=@()
  if([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
   $drop=[System.Windows.Forms.Clipboard]::GetFileDropList()
   if($drop.Count -le 100){$paths=@($drop|ForEach-Object {[string]$_})}
  }
  if($sequence -ne [ClipboardSourceNative]::GetClipboardSequenceNumber()){[Console]::WriteLine('"stale"');continue}
  [Console]::WriteLine((@{sequence=$sequence;source=$source;paths=$paths}|ConvertTo-Json -Compress -Depth 4))
 } catch {[Console]::WriteLine('null')}
}
`;

const SOURCE_APP_TIMEOUT = Symbol("source-app-timeout");
const SOURCE_APP_FAILED = Symbol("source-app-failed");
const SOURCE_APP_CANCELLED = Symbol("source-app-cancelled");
type WorkerReadiness = "ready" | "timeout" | "failed" | "cancelled";

/** Native format-15 file lists and owner metadata share one revision-bound, bounded worker. */
export function createWindowsClipboardReader(
  options: WindowsClipboardReaderOptions = {},
): WindowsClipboardReader {
  const startupTimeoutValue = options.startupTimeoutMs;
  const requestTimeoutValue = options.requestTimeoutMs;
  const startupTimeoutMs = startupTimeoutValue !== undefined && Number.isInteger(startupTimeoutValue) && startupTimeoutValue > 0
    ? Math.min(startupTimeoutValue, 120_000)
    : 30_000;
  const requestTimeoutMs = requestTimeoutValue !== undefined && Number.isInteger(requestTimeoutValue) && requestTimeoutValue > 0
    ? Math.min(requestTimeoutValue, 120_000)
    : 1_200;
  let child: ChildProcessWithoutNullStreams | null = null;
  let closing = false;
  let epoch = 0;
  let output = "";
  let startupTimer: NodeJS.Timeout | undefined;
  let requestTimer: NodeJS.Timeout | undefined;
  let pending: { promise: Promise<unknown>; resolve(value: unknown): void } | null = null;
  let readiness: { promise: Promise<WorkerReadiness>; resolve(value: WorkerReadiness): void } | null = null;
  let readyState: "starting" | "ready" | "failed" = "failed";
  let activeCommand: "snapshot" | "sequence" | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const sourceAppLookups: SourceAppLookupCounts = {
    ok: 0,
    timeout: 0,
    failed: 0,
    "no-owner": 0,
  };

  const recordLookup = (outcome: SourceAppLookupOutcome): void => {
    sourceAppLookups[outcome] += 1;
  };
  const finish = (value: unknown): void => {
    clearTimeout(requestTimer);
    requestTimer = undefined;
    const request = pending;
    pending = null;
    activeCommand = null;
    request?.resolve(value);
  };
  const terminate = (outcome?: "timeout" | "failed"): void => {
    if (outcome && activeCommand === "snapshot") recordLookup(outcome);
    clearTimeout(startupTimer);
    startupTimer = undefined;
    readyState = "failed";
    readiness?.resolve(outcome ?? "cancelled");
    readiness = null;
    closing = child !== null;
    child?.kill();
    finish(outcome === "timeout" ? SOURCE_APP_TIMEOUT : outcome === "failed" ? SOURCE_APP_FAILED : SOURCE_APP_CANCELLED);
  };
  const startWorker = (): void => {
    const worker = spawn(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-EncodedCommand",
        Buffer.from(WINDOWS_CLIPBOARD_SCRIPT, "utf16le").toString("base64"),
      ],
      { windowsHide: true, stdio: "pipe" },
    );
    child = worker;
    output = "";
    readyState = "starting";
    readiness = Promise.withResolvers<WorkerReadiness>();
    worker.stdout.setEncoding("utf8");
    worker.stdout.on("data", (data: string) => {
      if (worker !== child || closing) return;
      output += data;
      if (output.length > 1024 * 1024) {
        terminate("failed");
        return;
      }
      let newline = output.indexOf("\n");
      while (newline >= 0) {
        const line = output.slice(0, newline).trim();
        output = output.slice(newline + 1);
        if (readyState === "starting") {
          try {
            const message = JSON.parse(line) as { event?: unknown; version?: unknown };
            if (message.event !== "ready" || message.version !== 1) {
              terminate("failed");
              return;
            }
            readyState = "ready";
            clearTimeout(startupTimer);
            startupTimer = undefined;
            readiness?.resolve("ready");
          } catch {
            terminate("failed");
            return;
          }
        } else if (readyState === "ready") {
          try {
            finish(JSON.parse(line));
          } catch {
            terminate("failed");
            return;
          }
        }
        newline = output.indexOf("\n");
      }
    });
    worker.stderr.resume(); // Never log private native clipboard output.
    worker.stdin.on("error", () => terminate("failed"));
    worker.on("error", () => terminate("failed"));
    worker.on("close", () => {
      if (worker !== child) return;
      clearTimeout(startupTimer);
      startupTimer = undefined;
      clearTimeout(requestTimer);
      requestTimer = undefined;
      const hadCommand = activeCommand !== null;
      if (activeCommand === "snapshot") recordLookup("failed");
      readiness?.resolve("failed");
      readiness = null;
      finish(hadCommand ? SOURCE_APP_FAILED : SOURCE_APP_CANCELLED);
      child = null;
      closing = false;
      readyState = "failed";
      output = "";
    });
    startupTimer = setTimeout(() => terminate("timeout"), startupTimeoutMs);
  };

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation);
    queue = result.catch(() => null);
    return result;
  };
  const request = (command: "snapshot" | "sequence"): Promise<unknown> => {
    const requestedEpoch = epoch;
    return enqueue(async () => {
      if (requestedEpoch !== epoch || closing) return SOURCE_APP_CANCELLED;
      activeCommand = command;
      if (!child) {
        try {
          startWorker();
        } catch {
          if (command === "snapshot") recordLookup("failed");
          activeCommand = null;
          return SOURCE_APP_FAILED;
        }
      }
      const worker = child;
      const workerReadiness = readiness;
      if (!worker || !workerReadiness) {
        activeCommand = null;
        return SOURCE_APP_CANCELLED;
      }
      const started: WorkerReadiness = readyState === "ready" ? "ready" : await workerReadiness.promise;
      if (started !== "ready") {
        return started === "timeout" ? SOURCE_APP_TIMEOUT : started === "failed" ? SOURCE_APP_FAILED : SOURCE_APP_CANCELLED;
      }
      if (requestedEpoch !== epoch || worker !== child || closing) return SOURCE_APP_CANCELLED;
      if (readyState !== "ready") return SOURCE_APP_FAILED;
      pending = Promise.withResolvers<unknown>();
      const response = pending.promise;
      requestTimer = setTimeout(() => terminate("timeout"), requestTimeoutMs);
      try {
        worker.stdin.write(`${command}\n`);
      } catch {
        terminate("failed");
      }
      return response;
    });
  };

  return {
    async warm(): Promise<void> {
      const requestedEpoch = epoch;
      try {
        await enqueue(async () => {
          if (requestedEpoch !== epoch || closing) return;
          if (!child) startWorker();
          const workerReadiness = readiness;
          if (workerReadiness) await workerReadiness.promise;
        });
      } catch {
        // The next bounded request will report an unavailable helper.
      }
    },
    async readSnapshot(): Promise<NativeClipboardSnapshot | "stale" | null> {
      const value = await request("snapshot");
      if (value === SOURCE_APP_TIMEOUT || value === SOURCE_APP_FAILED || value === SOURCE_APP_CANCELLED) return null;
      if (value === "stale") {
        recordLookup("failed");
        return "stale";
      }
      if (!value || typeof value !== "object") {
        recordLookup("failed");
        return null;
      }
      const snapshot = value as Record<string, unknown>;
      if (!Number.isInteger(snapshot.sequence) || (snapshot.sequence as number) < 0 || (snapshot.sequence as number) > 0xffffffff || !Array.isArray(snapshot.paths) || snapshot.paths.length > 100 || snapshot.paths.some(path => typeof path !== "string" || !win32.isAbsolute(path) || path.length > 4096 || /[\0\r\n]/.test(path))) {
        recordLookup("failed");
        return null;
      }
      const source = snapshot.source;
      if (isSourceApp(source) && win32.isAbsolute(source.executable)) {
        recordLookup("ok");
        return { sequence: snapshot.sequence as number, paths: snapshot.paths as string[], source };
      }
      if (source === null || (source && typeof source === "object" && "ownProcess" in source && source.ownProcess === true)) {
        recordLookup("no-owner");
        return {
          sequence: snapshot.sequence as number,
          paths: snapshot.paths as string[],
          source: source === null ? null : { ownProcess: true },
        };
      }
      recordLookup("failed");
      return { sequence: snapshot.sequence as number, paths: snapshot.paths as string[], source: null };
    },
    async getSequence(): Promise<number | null> {
      const value = await request("sequence");
      return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff ? value : null;
    },
    getSourceAppLookupCounts(): SourceAppLookupCounts {
      return { ...sourceAppLookups };
    },
    dispose(): void {
      epoch += 1;
      terminate();
    },
  };
}

