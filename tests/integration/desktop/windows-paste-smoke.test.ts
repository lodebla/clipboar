import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import { launchDesktop, type DesktopApp } from "../../e2e-desktop/desktop-app";
import {
  PasteInteropClient,
  type RustPasteResult,
  type RustTargetLease,
} from "../../windows/paste-interop-client";

const WINDOWS_ONLY = process.platform === "win32";
const PASTE_DELAY_MS = 75;

interface NotepadFixture {
  pid: number;
  filePath: string;
  activate(): Promise<void>;
  selectAll(): Promise<void>;
  saveAndRead(): Promise<string>;
  close(): Promise<void>;
}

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
    if ($text.Length -eq 0) { [Windows.Forms.Clipboard]::Clear() }
    else { [Windows.Forms.Clipboard]::SetText($text) }
    exit 0
  } catch { Start-Sleep -Milliseconds 25 }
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
  } catch { Start-Sleep -Milliseconds 25 }
} while ([DateTime]::UtcNow -lt $deadline)
throw 'clipboard-read-timeout'
`);
  return Buffer.from(encoded, "base64").toString("utf8");
}

interface SmokeClipboardSnapshot {
  type: "text" | "image";
  content: string;
  complete: boolean;
}

function readClipboardSnapshot(): SmokeClipboardSnapshot {
  const output = runPowerShell(`
Add-Type -AssemblyName System.Windows.Forms
$data = [Windows.Forms.Clipboard]::GetDataObject()
$formats = if ($null -eq $data) { @() } else { @($data.GetFormats($false)) }
if ([Windows.Forms.Clipboard]::ContainsImage()) {
  $image = [Windows.Forms.Clipboard]::GetImage()
  $stream = New-Object IO.MemoryStream
  try {
    $image.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
    $content = 'data:image/png;base64,' + [Convert]::ToBase64String($stream.ToArray())
  } finally { $stream.Dispose(); $image.Dispose() }
  $type = 'image'
  $complete = ($formats | Where-Object { $_ -notin @('Bitmap','DeviceIndependentBitmap','PNG') }).Count -eq 0
} else {
  $text = [Windows.Forms.Clipboard]::GetText()
  $content = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text))
  $type = 'text'
  $complete = ($formats | Where-Object { $_ -notin @('UnicodeText','Text','OEMText') }).Count -eq 0
}
[pscustomobject]@{ type = $type; content = $content; complete = $complete } | ConvertTo-Json -Compress
`);
  const snapshot = JSON.parse(output) as SmokeClipboardSnapshot;
  if (snapshot.type === "text")
    snapshot.content = Buffer.from(snapshot.content, "base64").toString("utf8");
  return snapshot;
}

function writeClipboardImage(content: string): void {
  const match = /^data:image\/png;base64,(.+)$/.exec(content);
  if (!match) throw new Error("Expected PNG data URL for clipboard restoration");
  runPowerShell(`
Add-Type -AssemblyName System.Windows.Forms
$bytes = [Convert]::FromBase64String('${match[1]}')
$stream = New-Object IO.MemoryStream(,$bytes)
try {
  $image = [Drawing.Image]::FromStream($stream)
  try { [Windows.Forms.Clipboard]::SetImage($image) } finally { $image.Dispose() }
} finally { $stream.Dispose() }
`);
}

function restoreClipboard(snapshot: SmokeClipboardSnapshot): void {
  if (!snapshot.complete)
    throw new Error("Original clipboard formats cannot be restored faithfully");
  if (snapshot.type === "image") writeClipboardImage(snapshot.content);
  else setClipboardText(snapshot.content);
}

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
if ($process.HasExited -or $process.MainWindowHandle -eq 0) { throw 'notepad-window-timeout' }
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

function expectInjected(result: RustPasteResult): void {
  expect(["confirmed", "injected-unverified"]).toContain(result.status);
  expect(result).toMatchObject({
    copied: true,
    injected: true,
    adapter: "window-keystroke",
  });
}

let desktop: DesktopApp | undefined;
let pasteCli: PasteInteropClient | undefined;
let originalClipboardSnapshot: SmokeClipboardSnapshot | undefined;

test.describe("Windows Notepad paste smoke", () => {
  test.skip(!WINDOWS_ONLY, "requires a real Windows desktop and Notepad");

  test.beforeAll(async () => {
    if (!WINDOWS_ONLY) return;
    const snapshot = readClipboardSnapshot();
    if (!snapshot.complete)
      throw new Error("Original clipboard formats cannot be restored faithfully");
    originalClipboardSnapshot = snapshot;
    pasteCli = PasteInteropClient.start();
    // The E2E runtime is used only to create a real Tauri overlay window. Its
    // configured fake target is never used for clipboard capture or injection.
    desktop = await launchDesktop();
  });

  test.afterAll(async () => {
    try {
      await desktop?.close();
    } finally {
      try {
        await pasteCli?.close();
      } finally {
        if (WINDOWS_ONLY && originalClipboardSnapshot)
          restoreClipboard(originalClipboardSnapshot);
      }
    }
  });

  test("[AC14] captures Notepad before opening the real Tauri tooltip and pastes text", async () => {
    await withNotepad("", async (notepad) => {
      await notepad.activate();
      const target = await pasteCli!.capture();
      expect(target, "Notepad must be captured before the Tauri overlay opens").not.toBeNull();
      await desktop!.control.openTooltip();
      await expect.poll(() => desktop!.control.windowInfo("tooltip")).toMatchObject({
        visible: true,
        focused: true,
      });
      expect(foregroundProcessId()).toBe((await desktop!.status()).pid);

      await desktop!.control.hide("tooltip");
      const result = await pasteCli!.paste(
        target!,
        { id: `windows-smoke-${basename(target!.windowId)}-${Date.now()}`, type: "text", content: "plain Notepad text" },
        "tooltip",
        true,
        PASTE_DELAY_MS,
      );
      expectInjected(result);
      expect(await notepad.saveAndRead()).toBe("plain Notepad text");
    });
  });

  test("[AC14] replaces the active Notepad selection", async () => {
    await withNotepad("replace this selection", async (notepad) => {
      await notepad.activate();
      const target = await pasteCli!.capture();
      expect(target).not.toBeNull();
      await notepad.selectAll();
      const result = await pasteCli!.paste(
        target!,
        { id: "windows-smoke-selection", type: "text", content: "replacement text" },
        "tooltip",
        true,
        PASTE_DELAY_MS,
      );
      expectInjected(result);
      expect(await notepad.saveAndRead()).toBe("replacement text");
    });
  });

  test("[AC14] preserves Unicode text through Notepad", async () => {
    const content = "Zażółć gęślą jaźń — Καλημέρα — 你好 🌍";
    await withNotepad("", async (notepad) => {
      await notepad.activate();
      const target = await pasteCli!.capture();
      expect(target).not.toBeNull();
      const result = await pasteCli!.paste(
        target!,
        { id: "windows-smoke-unicode", type: "text", content },
        "tooltip",
        true,
        PASTE_DELAY_MS,
      );
      expectInjected(result);
      expect(await notepad.saveAndRead()).toBe(content);
    });
  });

  test("[AC14] preserves multiline text through Notepad", async () => {
    const content = "first line\nsecond line\nthird line";
    await withNotepad("", async (notepad) => {
      await notepad.activate();
      const target = await pasteCli!.capture();
      expect(target).not.toBeNull();
      const result = await pasteCli!.paste(
        target!,
        { id: "windows-smoke-multiline", type: "text", content },
        "tooltip",
        true,
        PASTE_DELAY_MS,
      );
      expectInjected(result);
      expect(await notepad.saveAndRead()).toBe(content);
    });
  });

  test("[AC14] keeps a copy-only fallback when the captured Notepad target is stale", async () => {
    const notepad = await launchNotepad("");
    try {
      await notepad.activate();
      const target = await pasteCli!.capture();
      expect(target).not.toBeNull();
      await notepad.close();
      const content = "stale target manual fallback";
      const result = await pasteCli!.paste(
        target!,
        { id: "windows-smoke-stale", type: "text", content },
        "tooltip",
        true,
        PASTE_DELAY_MS,
      );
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

  test("[AC14] retains the confirmed Armory payload when retention is enabled", async () => {
    await withNotepad("", async (notepad) => {
      await notepad.activate();
      const target = await pasteCli!.capture();
      expect(target).not.toBeNull();
      const content = "retained Armory payload";
      const result = await pasteCli!.paste(
        target!,
        { id: "windows-smoke-armory-retain", type: "text", content },
        "quick-armory",
        true,
        PASTE_DELAY_MS,
      );
      expectInjected(result);
      expect(readClipboardText()).toBe(content);
    });
  });

  test("[AC14] safely restores the previous clipboard after Armory settles", async () => {
    await withNotepad("", async (notepad) => {
      const previous = "clipboard value before Armory paste";
      setClipboardText(previous);
      await notepad.activate();
      const target = await pasteCli!.capture();
      expect(target).not.toBeNull();
      const result = await pasteCli!.paste(
        target!,
        { id: "windows-smoke-armory-restore", type: "text", content: "temporary Armory payload" },
        "quick-armory",
        false,
        PASTE_DELAY_MS,
      );
      expectInjected(result);
      expect(readClipboardText()).toBe(previous);
    });
  });

  test("[AC14] preserves an external clipboard change made during the restore window", async () => {
    await withNotepad("", async (notepad) => {
      setClipboardText("clipboard value before race");
      await notepad.activate();
      const target: RustTargetLease | null = await pasteCli!.capture();
      expect(target).not.toBeNull();
      const result = await pasteCli!.paste(
        target!,
        { id: "windows-smoke-armory-race", type: "text", content: "temporary race payload" },
        "quick-armory",
        false,
        PASTE_DELAY_MS,
        async () => setClipboardText("external clipboard owner"),
      );
      expectInjected(result);
      expect(readClipboardText()).toBe("external clipboard owner");
    });
  });
});
