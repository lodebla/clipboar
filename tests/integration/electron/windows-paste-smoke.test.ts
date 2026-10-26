import { execFileSync, spawn as spawnChild } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
// This real-Windows integration fixture must wait for native focus, SendKeys,
// file-save, and clipboard propagation; deterministic JS timers cannot drive
// those operating-system events.
import { setTimeout as delay } from "node:timers/promises";
import { _electron as electron, test, expect } from "@playwright/test";
import type {
  PasteResult,
  PasteTargetLease,
  PasteTransactionRequest,
} from "../../../src/shared/paste-contracts";
import {
  createWriteSuppression,
  type WriteSuppression,
} from "../../../src-electron/clipboard/write-suppression";

const TARGET_CAPTURE_MODULE =
  "../../../src-electron/paste/target-capture-service";
const WINDOWS_ADAPTER_MODULE =
  "../../../src-electron/paste/adapters/windows-keystroke-adapter";
const TRANSACTION_MODULE =
  "../../../src-electron/paste/paste-transaction-service";
const COORDINATOR_MODULE =
  "../../../src-electron/paste/overlay-lease-coordinator";

const WINDOWS_ONLY = process.platform === "win32";
const PASTE_DELAY_MS = 75;

type InjectionResult = "confirmed" | "unverified" | "failed";
type OverlaySource = PasteTransactionRequest["source"];

interface PasteTargetAdapter {
  warm?(): void | Promise<void>;
  dispose?(): void | Promise<void>;
  capture(): Promise<PasteTargetLease | null>;
  isValid(lease: PasteTargetLease): Promise<boolean>;
  reactivate(lease: PasteTargetLease): Promise<boolean>;
  injectPaste(lease: PasteTargetLease): Promise<InjectionResult>;
}

interface ClipboardPort {
  writeText(content: string): void;
  writeImage(content: string): void;
  readText(): string;
  readImage(): string;
  snapshot(): { type: "text"; content: string };
}

interface Task6Factories {
  createWindowsKeystrokeAdapter(deps: {
    spawn: typeof spawnChild;
    timeoutMs?: number;
  }): PasteTargetAdapter;
  createTargetCaptureService(deps: {
    adapter: PasteTargetAdapter;
    now: () => number;
  }): { capture(): Promise<PasteTargetLease | null> };
  createOverlayLeaseCoordinator(deps: {
    capture(): Promise<PasteTargetLease | null>;
    show(source: OverlaySource): void | Promise<void>;
    hide(source: OverlaySource): void | Promise<void>;
    now: () => number;
  }): {
    openTooltip(): Promise<void>;
    openArmory(): Promise<void>;
    leaseFor(source: OverlaySource): PasteTargetLease | null;
  };
  createPasteTransactionService(deps: {
    clipboard: ClipboardPort;
    suppression: WriteSuppression;
    adapter: PasteTargetAdapter;
    overlays: {
      hideTooltip(): void | Promise<void>;
      hideArmory(): void | Promise<void>;
    };
    delayMs: number | (() => number);
    sleep(ms: number): Promise<void>;
    now: () => number;
  }): { paste(request: PasteTransactionRequest): Promise<PasteResult> };
}

interface NotepadFixture {
  pid: number;
  filePath: string;
  activate(): Promise<void>;
  selectAll(): Promise<void>;
  saveAndRead(): Promise<string>;
  close(): Promise<void>;
}

interface CapturedTarget {
  adapter: PasteTargetAdapter;
  lease: PasteTargetLease;
  order: string[];
}

const nativeAdapters: PasteTargetAdapter[] = [];

function encodedPowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function runPowerShell(script: string, timeout = 15_000): string {
  return execFileSync(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-WindowStyle",
      "Hidden",
      "-EncodedCommand",
      encodedPowerShell(script),
    ],
    { encoding: "utf8", timeout, windowsHide: true },
  ).trim();
}

function quotePowerShell(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function setClipboardText(content: string): void {
  const encoded = Buffer.from(content, "utf8").toString("base64");
  runPowerShell(`
Add-Type -AssemblyName System.Windows.Forms
$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))
$deadline = [DateTime]::UtcNow.AddSeconds(5)
do {
  try {
    if ($text.Length -eq 0) {
      [Windows.Forms.Clipboard]::Clear()
    } else {
      [Windows.Forms.Clipboard]::SetText($text)
    }
    exit 0
  } catch {
    Start-Sleep -Milliseconds 25
  }
} while ([DateTime]::UtcNow -lt $deadline)
throw 'clipboard-write-timeout'
`);
}

function readClipboardText(): string {
  const encoded = runPowerShell(`
Add-Type -AssemblyName System.Windows.Forms
$deadline = [DateTime]::UtcNow.AddSeconds(5)
do {
  try {
    $text = [Windows.Forms.Clipboard]::GetText()
    [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text)))
    exit 0
  } catch {
    Start-Sleep -Milliseconds 25
  }
} while ([DateTime]::UtcNow -lt $deadline)
throw 'clipboard-read-timeout'
`);
  return Buffer.from(encoded, "base64").toString("utf8");
}

const systemClipboard: ClipboardPort = {
  writeText: setClipboardText,
  writeImage: () => {
    throw new Error("The Notepad smoke fixture accepts text payloads only");
  },
  readText: readClipboardText,
  readImage: () => "",
  snapshot: () => ({ type: "text", content: readClipboardText() }),
};

async function launchNotepad(initialText = ""): Promise<NotepadFixture> {
  const directory = mkdtempSync(join(tmpdir(), "clipboard-manager-notepad-"));
  const filePath = join(directory, "paste-smoke.txt");
  writeFileSync(filePath, initialText, "utf8");

  const rawPid = runPowerShell(`
$path = ${quotePowerShell(filePath)}
$process = Start-Process -FilePath 'notepad.exe' -ArgumentList @($path) -PassThru
$deadline = [DateTime]::UtcNow.AddSeconds(10)
do {
  Start-Sleep -Milliseconds 50
  $process.Refresh()
} while ($process.MainWindowHandle -eq 0 -and -not $process.HasExited -and [DateTime]::UtcNow -lt $deadline)
if ($process.HasExited -or $process.MainWindowHandle -eq 0) {
  throw 'notepad-window-timeout'
}
[Console]::Out.Write($process.Id)
`);
  const pid = Number(rawPid);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    rmSync(directory, { recursive: true, force: true });
    throw new Error("Notepad did not return a valid process id");
  }

  let closed = false;
  const activate = async (): Promise<void> => {
    runPowerShell(`
$wsh = New-Object -ComObject WScript.Shell
if (-not $wsh.AppActivate(${pid})) { throw 'notepad-activation-failed' }
Start-Sleep -Milliseconds 100
`);
    await delay(50);
  };

  const sendKeys = async (keys: string): Promise<void> => {
    await activate();
    runPowerShell(`
$wsh = New-Object -ComObject WScript.Shell
if (-not $wsh.AppActivate(${pid})) { throw 'notepad-activation-failed' }
Start-Sleep -Milliseconds 50
$wsh.SendKeys(${quotePowerShell(keys)})
`);
    await delay(150);
  };

  return {
    pid,
    filePath,
    activate,
    selectAll: () => sendKeys("^a"),
    async saveAndRead(): Promise<string> {
      await sendKeys("^s");
      await delay(250);
      return readFileSync(filePath, "utf8")
        .replace(/^\uFEFF/, "")
        .replaceAll("\r\n", "\n");
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        runPowerShell(`
$process = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if ($null -ne $process) { Stop-Process -Id ${pid} -Force }
`);
      } finally {
        await delay(100);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  };
}

async function withNotepad(
  initialText: string,
  run: (notepad: NotepadFixture) => Promise<void>,
): Promise<void> {
  const notepad = await launchNotepad(initialText);
  try {
    await run(notepad);
  } finally {
    await notepad.close();
  }
}

async function loadTask6Factories(): Promise<Task6Factories> {
  const [adapterModule, captureModule, transactionModule, coordinatorModule] =
    await Promise.all([
      import(WINDOWS_ADAPTER_MODULE),
      import(TARGET_CAPTURE_MODULE),
      import(TRANSACTION_MODULE),
      import(COORDINATOR_MODULE),
    ]);
  const factories = {
    createWindowsKeystrokeAdapter: adapterModule.createWindowsKeystrokeAdapter,
    createTargetCaptureService: captureModule.createTargetCaptureService,
    createPasteTransactionService:
      transactionModule.createPasteTransactionService,
    createOverlayLeaseCoordinator:
      coordinatorModule.createOverlayLeaseCoordinator,
  } as Partial<Task6Factories>;

  for (const [name, factory] of Object.entries(factories)) {
    if (typeof factory !== "function") {
      throw new Error(`Task 6 factory is unavailable: ${name}`);
    }
  }
  return factories as Task6Factories;
}

async function captureTarget(
  factories: Task6Factories,
  source: OverlaySource,
): Promise<CapturedTarget> {
  const order: string[] = [];
  const baseAdapter = factories.createWindowsKeystrokeAdapter({
    spawn: spawnChild,
    timeoutMs: 3_000,
  });
  nativeAdapters.push(baseAdapter);
  await baseAdapter.warm?.();
  const adapter: PasteTargetAdapter = {
    async capture() {
      order.push("capture");
      return baseAdapter.capture();
    },
    isValid: (lease) => baseAdapter.isValid(lease),
    reactivate: (lease) => baseAdapter.reactivate(lease),
    injectPaste: (lease) => baseAdapter.injectPaste(lease),
  };
  const captureService = factories.createTargetCaptureService({
    adapter,
    now: Date.now,
  });
  const coordinator = factories.createOverlayLeaseCoordinator({
    capture: () => captureService.capture(),
    show: (shownSource) => {
      order.push(`show:${shownSource}`);
    },
    hide: () => undefined,
    now: Date.now,
  });

  if (source === "tooltip") await coordinator.openTooltip();
  else await coordinator.openArmory();

  const lease = coordinator.leaseFor(source);
  expect(
    lease,
    "Notepad must be captured before the overlay opens",
  ).not.toBeNull();
  return { adapter, lease: lease!, order };
}

interface OverlayHidePort {
  hideTooltip(): void | Promise<void>;
  hideArmory(): void | Promise<void>;
}

function createTransactionService(
  factories: Task6Factories,
  adapter: PasteTargetAdapter,
  overlays: OverlayHidePort = {
    hideTooltip: () => undefined,
    hideArmory: () => undefined,
  },
) {
  return factories.createPasteTransactionService({
    clipboard: systemClipboard,
    suppression: createWriteSuppression(Date.now),
    adapter,
    overlays,
    delayMs: PASTE_DELAY_MS,
    sleep: delay,
    now: Date.now,
  });
}

const OVERLAY_FIXTURE = join(__dirname, "fixtures", "overlay-focus-main.cjs");

function foregroundProcessId(): number {
  return Number(
    runPowerShell(`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SmokeForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
'@
[uint32]$processId = 0
[void][SmokeForeground]::GetWindowThreadProcessId([SmokeForeground]::GetForegroundWindow(), [ref]$processId)
[Console]::Out.Write($processId)
`),
  );
}

async function pasteText(
  factories: Task6Factories,
  target: CapturedTarget,
  content: string,
  options: {
    source?: OverlaySource;
    retain?: boolean;
    adapter?: PasteTargetAdapter;
    overlays?: OverlayHidePort;
  } = {},
): Promise<PasteResult> {
  const source = options.source ?? "tooltip";
  const service = createTransactionService(
    factories,
    options.adapter ?? target.adapter,
    options.overlays,
  );
  return service.paste({
    lease: target.lease,
    payload: {
      id: `windows-smoke-${basename(target.lease.windowId)}-${Date.now()}`,
      type: "text",
      content,
    },
    source,
    retainConfirmedItemInClipboard: options.retain ?? true,
  });
}

function expectInjected(result: PasteResult): void {
  expect(["confirmed", "injected-unverified"]).toContain(result.status);
  expect(result).toMatchObject({
    copied: true,
    injected: true,
    adapter: "window-keystroke",
  });
}

test.describe("Windows Notepad paste smoke", () => {
  test.skip(!WINDOWS_ONLY, "requires a real Windows desktop and Notepad");

  let factories: Task6Factories;
  let originalClipboardText = "";

  test.beforeAll(async () => {
    factories = await loadTask6Factories();
    originalClipboardText = readClipboardText();
  });

  test.afterAll(() => {
    setClipboardText(originalClipboardText);
  });

  test.afterEach(async () => {
    await Promise.all(
      nativeAdapters.splice(0).map((adapter) => adapter.dispose?.()),
    );
  });

  test("[AC14] captures Notepad before showing the overlay and pastes plain text", async () => {
    await withNotepad("", async (notepad) => {
      await notepad.activate();
      const target = await captureTarget(factories, "tooltip");
      expect(target.order).toEqual(["capture", "show:tooltip"]);

      const result = await pasteText(factories, target, "plain Notepad text");
      expectInjected(result);
      expect(await notepad.saveAndRead()).toBe("plain Notepad text");
    });
  });

  test("[AC14] reactivates Notepad after a real Electron overlay takes and releases focus", async () => {
    await withNotepad("", async (notepad) => {
      await notepad.activate();
      const target = await captureTarget(factories, "tooltip");

      // Production path: the overlay BrowserWindow is shown and focused (see
      // app-runtime showOverlay), then hidden by the paste transaction before
      // a separate PowerShell process must bring the captured target back.
      const overlayApp = await electron.launch({ args: [OVERLAY_FIXTURE] });
      try {
        const overlayPid = overlayApp.process().pid;
        await overlayApp.firstWindow();
        await overlayApp.evaluate(({ BrowserWindow }) => {
          const [overlay] = BrowserWindow.getAllWindows();
          if (overlay.isMinimized()) overlay.restore();
          overlay.show();
          overlay.focus();
        });
        await delay(300);
        expect(
          foregroundProcessId(),
          "the Electron overlay must own the foreground before confirmation",
        ).toBe(overlayPid);

        const hideOverlay = () =>
          overlayApp.evaluate(({ BrowserWindow }) => {
            BrowserWindow.getAllWindows()[0].hide();
          });
        const result = await pasteText(
          factories,
          target,
          "after overlay focus",
          {
            overlays: { hideTooltip: hideOverlay, hideArmory: hideOverlay },
          },
        );

        expectInjected(result);
        expect(await notepad.saveAndRead()).toBe("after overlay focus");
      } finally {
        await overlayApp.close();
      }
    });
  });

  test("[AC14] replaces the active Notepad selection", async () => {
    await withNotepad("replace this selection", async (notepad) => {
      await notepad.activate();
      const target = await captureTarget(factories, "tooltip");
      await notepad.selectAll();

      const result = await pasteText(factories, target, "replacement text");
      expectInjected(result);
      expect(await notepad.saveAndRead()).toBe("replacement text");
    });
  });

  test("[AC14] preserves Unicode text through Notepad", async () => {
    const content = "Zażółć gęślą jaźń — Καλημέρα — 你好 🌍";
    await withNotepad("", async (notepad) => {
      await notepad.activate();
      const target = await captureTarget(factories, "tooltip");

      const result = await pasteText(factories, target, content);
      expectInjected(result);
      expect(await notepad.saveAndRead()).toBe(content);
    });
  });

  test("[AC14] preserves multiline text through Notepad", async () => {
    const content = "first line\nsecond line\nthird line";
    await withNotepad("", async (notepad) => {
      await notepad.activate();
      const target = await captureTarget(factories, "tooltip");

      const result = await pasteText(factories, target, content);
      expectInjected(result);
      expect(await notepad.saveAndRead()).toBe(content);
    });
  });

  test("[AC14] leaves a copy-only fallback when the captured Notepad target is stale", async () => {
    const notepad = await launchNotepad("");
    try {
      await notepad.activate();
      const target = await captureTarget(factories, "tooltip");
      await notepad.close();

      const content = "stale target manual fallback";
      const result = await pasteText(factories, target, content);
      expect(result).toMatchObject({
        status: "target-stale",
        copied: true,
        injected: false,
        adapter: "window-keystroke",
      });
      expect(readClipboardText()).toBe(content);
    } finally {
      await notepad.close();
    }
  });

  test("[AC14] keeps the payload staged after an explicit injection failure", async () => {
    await withNotepad("", async (notepad) => {
      await notepad.activate();
      const target = await captureTarget(factories, "quick-armory");
      const failedAdapter: PasteTargetAdapter = {
        capture: () => target.adapter.capture(),
        isValid: (lease) => target.adapter.isValid(lease),
        reactivate: (lease) => target.adapter.reactivate(lease),
        injectPaste: async () => "failed",
      };
      const content = "copy-only explicit failure";

      const result = await pasteText(factories, target, content, {
        source: "quick-armory",
        retain: false,
        adapter: failedAdapter,
      });
      expect(result).toMatchObject({
        status: "copied-only",
        copied: true,
        injected: false,
        adapter: "window-keystroke",
      });
      expect(readClipboardText()).toBe(content);
    });
  });

  test("[AC14] retains the confirmed Armory payload when retention is enabled", async () => {
    await withNotepad("", async (notepad) => {
      await notepad.activate();
      const target = await captureTarget(factories, "quick-armory");
      const content = "retained Armory payload";

      const result = await pasteText(factories, target, content, {
        source: "quick-armory",
        retain: true,
      });
      expectInjected(result);
      expect(readClipboardText()).toBe(content);
    });
  });

  test("[AC14] safely restores the previous clipboard after Armory settles", async () => {
    await withNotepad("", async (notepad) => {
      const previous = "clipboard value before Armory paste";
      setClipboardText(previous);
      await notepad.activate();
      const target = await captureTarget(factories, "quick-armory");

      const result = await pasteText(
        factories,
        target,
        "temporary Armory payload",
        {
          source: "quick-armory",
          retain: false,
        },
      );
      expectInjected(result);
      expect(readClipboardText()).toBe(previous);
    });
  });

  test("[AC14] preserves an external clipboard change made during the restore window", async () => {
    await withNotepad("", async (notepad) => {
      setClipboardText("clipboard value before race");
      await notepad.activate();
      const target = await captureTarget(factories, "quick-armory");
      let injectionCompleted!: () => void;
      const injected = new Promise<void>((resolve) => {
        injectionCompleted = resolve;
      });
      const observedAdapter: PasteTargetAdapter = {
        capture: () => target.adapter.capture(),
        isValid: (lease) => target.adapter.isValid(lease),
        reactivate: (lease) => target.adapter.reactivate(lease),
        async injectPaste(lease) {
          const result = await target.adapter.injectPaste(lease);
          injectionCompleted();
          return result;
        },
      };

      const paste = pasteText(factories, target, "temporary race payload", {
        source: "quick-armory",
        retain: false,
        adapter: observedAdapter,
      });
      await injected;
      setClipboardText("external clipboard owner");
      const result = await paste;

      expectInjected(result);
      expect(readClipboardText()).toBe("external clipboard owner");
    });
  });
});
