import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createInterface } from "node:readline/promises";
import { arch, release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, firefox, type Browser, type Page } from "playwright";
import { createWriteSuppression } from "../../src-electron/clipboard/write-suppression";
import type { WriteSuppression } from "../../src-electron/clipboard/write-suppression";
import type { PasteTargetAdapter } from "../../src-electron/paste/adapters/paste-target-adapter";
import type {
  ClipboardSnapshot,
  PasteClipboardPort,
  PasteTransactionService,
} from "../../src-electron/paste/paste-transaction-service";
import type { OverlayLeaseCoordinator } from "../../src-electron/paste/overlay-lease-coordinator";
import type {
  PasteResult,
  PasteTargetLease,
} from "../../src/shared/paste-contracts";
import {
  aggregateResults,
  evaluateGate,
  expandRuns,
  matrixIsPartial,
  parseArgs,
  parseMatrix,
} from "./paste-matrix-core";
import type {
  MatrixApp,
  MatrixAttempt,
  MatrixCase,
  MatrixOptions,
  MatrixReport,
  PasteMatrix,
} from "./paste-matrix-core";

const MATRIX_FILE = join(__dirname, "paste-matrix-cases.json");
const PREVIOUS = "matrix previous clipboard";
const EXTERNAL = "matrix external clipboard";

type Source = "tooltip" | "quick-armory";
type MatrixNativeAdapter = PasteTargetAdapter & {
  warm?(): void | Promise<void>;
  dispose?(): void | Promise<void>;
};
type Factories = {
  createWindowsKeystrokeAdapter(options?: {
    timeoutMs?: number;
  }): MatrixNativeAdapter;
  createTargetCaptureService(options: { adapter: PasteTargetAdapter }): {
    capture(): Promise<PasteTargetLease | null>;
  };
  createOverlayLeaseCoordinator(options: {
    capture(): Promise<PasteTargetLease | null>;
    show(source: Source): void | Promise<void>;
    hide(source: Source): void | Promise<void>;
  }): OverlayLeaseCoordinator;
  createPasteTransactionService(options: {
    clipboard: PasteClipboardPort;
    suppression: WriteSuppression;
    adapter: PasteTargetAdapter;
    overlays: { hideTooltip(): Promise<void>; hideArmory(): Promise<void> };
    delayMs: number;
    sleep(ms: number): Promise<void>;
  }): PasteTransactionService;
};

// The native adapter must never load on Linux. Match the dynamic factory loading
// used by windows-paste-smoke.test.ts, while keeping service types static.
async function loadFactories(): Promise<Factories> {
  const [adapter, capture, coordinator, transaction] = await Promise.all([
    import("../../src-electron/paste/adapters/windows-keystroke-adapter"),
    import("../../src-electron/paste/target-capture-service"),
    import("../../src-electron/paste/overlay-lease-coordinator"),
    import("../../src-electron/paste/paste-transaction-service"),
  ]);
  return {
    createWindowsKeystrokeAdapter: adapter.createWindowsKeystrokeAdapter,
    createTargetCaptureService: capture.createTargetCaptureService,
    createOverlayLeaseCoordinator: coordinator.createOverlayLeaseCoordinator,
    createPasteTransactionService: transaction.createPasteTransactionService,
  };
}

/** Keep one warmed native worker for a complete real matrix run. */
export async function withPreparedMatrixAdapter<T>(
  createAdapter: () => MatrixNativeAdapter,
  run: (adapter: MatrixNativeAdapter) => Promise<T>,
): Promise<T> {
  const adapter = createAdapter();
  try {
    await adapter.warm?.();
    return await run(adapter);
  } finally {
    await adapter.dispose?.();
  }
}

interface MatrixDriver {
  prepare(test: MatrixCase): Promise<void>;
  activate(): Promise<void>;
  read(test: MatrixCase): Promise<string>;
  observedAt?: number;
  invalidate(mode: "closed" | "changed"): Promise<void>;
  image?(): Promise<string>;
  decoy?(): Promise<string>;
  verdict?(test: MatrixCase, actual: string, reason?: string): Promise<boolean>;
  provenance?(): string;
  close(): Promise<void>;
}

function encodedPowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function psArgument(value: string): string {
  return psQuote(`"${value.replaceAll('"', '\\"')}"`);
}

function foregroundProcessId(): number {
  return Number(
    powerShell(`Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MatrixForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
}
'@
[uint32]$pidOfWindow = 0
[void][MatrixForeground]::GetWindowThreadProcessId([MatrixForeground]::GetForegroundWindow(), [ref]$pidOfWindow)
[Console]::Out.Write($pidOfWindow)`),
  );
}

class OverlayWindow {
  private pid?: number;
  async show(source: Source): Promise<void> {
    const script = `$form = New-Object Windows.Forms.Form
$form.Text = ${psQuote(`Paste matrix ${source}`)}
$form.Width = 320
$form.Height = 120
$form.TopMost = $true
$form.Add_Shown({ $form.Activate() })
[Windows.Forms.Application]::Run($form)`;
    const launched = powerShell(`Add-Type -AssemblyName System.Windows.Forms
$p = Start-Process powershell.exe -ArgumentList @('-NoLogo','-NoProfile','-STA','-WindowStyle','Hidden','-EncodedCommand',${psQuote(encodedPowerShell(`Add-Type -AssemblyName System.Windows.Forms\n${script}`))}) -PassThru
[Console]::Out.Write($p.Id)`);
    this.pid = Number(launched);
    if (!Number.isSafeInteger(this.pid) || this.pid <= 0)
      throw new Error("Overlay did not start");
    for (let i = 0; i < 40; i++) {
      if (foregroundProcessId() === this.pid) return;
      if (i % 4 === 0)
        powerShell(`$shell = New-Object -ComObject WScript.Shell
[void]$shell.AppActivate(${psQuote(`Paste matrix ${source}`)})`);
      await sleep(50);
    }
    await this.hide();
    throw new Error("Overlay did not take foreground focus");
  }
  async hide(): Promise<void> {
    if (this.pid === undefined) return;
    const pid = this.pid;
    this.pid = undefined;
    powerShell(`$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if ($null -ne $p) { [void]$p.CloseMainWindow(); if (-not $p.WaitForExit(2000)) { $p.Kill() } }`);
  }
}
function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function powerShell(script: string, timeout = 20_000): string {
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

function normalizeText(value: string): string {
  return value.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
}

function imagePixelsEqual(left: string, right: string): boolean {
  const encodedLeft = /^data:image\/png;base64,(.+)$/.exec(left);
  const encodedRight = /^data:image\/png;base64,(.+)$/.exec(right);
  if (!encodedLeft || !encodedRight) return false;
  return (
    powerShell(`Add-Type -AssemblyName System.Drawing
$aStream = New-Object IO.MemoryStream(,[Convert]::FromBase64String('${encodedLeft[1]}'))
$bStream = New-Object IO.MemoryStream(,[Convert]::FromBase64String('${encodedRight[1]}'))
try {
  $a = [Drawing.Bitmap]::FromStream($aStream)
  $b = [Drawing.Bitmap]::FromStream($bStream)
  try {
    if ($a.Width -ne $b.Width -or $a.Height -ne $b.Height) { [Console]::Out.Write('false'); exit 0 }
    for ($y = 0; $y -lt $a.Height; $y++) {
      for ($x = 0; $x -lt $a.Width; $x++) {
        if ($a.GetPixel($x,$y).ToArgb() -ne $b.GetPixel($x,$y).ToArgb()) { [Console]::Out.Write('false'); exit 0 }
      }
    }
    [Console]::Out.Write('true')
  } finally { $a.Dispose(); $b.Dispose() }
} finally { $aStream.Dispose(); $bStream.Dispose() }`) === "true"
  );
}

function windowsClipboard(): PasteClipboardPort {
  const writeText = (content: string): void => {
    const b64 = Buffer.from(content, "utf8").toString("base64");
    powerShell(`Add-Type -AssemblyName System.Windows.Forms
$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))
if ($text.Length -eq 0) {
  $data = New-Object Windows.Forms.DataObject
  $data.SetData([Windows.Forms.DataFormats]::UnicodeText, $text)
  [Windows.Forms.Clipboard]::SetDataObject($data, $true)
} else { [Windows.Forms.Clipboard]::SetText($text) }`);
  };
  const writeImage = (content: string): void => {
    const match = /^data:image\/png;base64,(.+)$/.exec(content);
    if (!match) throw new Error("Expected PNG data URL");
    powerShell(`Add-Type -AssemblyName System.Windows.Forms
$bytes = [Convert]::FromBase64String('${match[1]}')
$stream = New-Object IO.MemoryStream(,$bytes)
try { $image = [Drawing.Image]::FromStream($stream); try { [Windows.Forms.Clipboard]::SetImage($image) } finally { $image.Dispose() } } finally { $stream.Dispose() }`);
  };
  const snapshot = (): {
    type: "text" | "image";
    content: string;
    complete: boolean;
  } => {
    const output = powerShell(`Add-Type -AssemblyName System.Windows.Forms
$data = [Windows.Forms.Clipboard]::GetDataObject()
$formats = if ($null -eq $data) { @() } else { @($data.GetFormats($false)) }
if ([Windows.Forms.Clipboard]::ContainsImage()) {
  $image = [Windows.Forms.Clipboard]::GetImage()
  $stream = New-Object IO.MemoryStream
  try { $image.Save($stream, [Drawing.Imaging.ImageFormat]::Png); $content = 'data:image/png;base64,' + [Convert]::ToBase64String($stream.ToArray()) } finally { $stream.Dispose(); $image.Dispose() }
  $type = 'image'; $complete = ($formats | Where-Object { $_ -notin @('Bitmap','DeviceIndependentBitmap','PNG') }).Count -eq 0
} else {
  $text = [Windows.Forms.Clipboard]::GetText()
  $content = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text))
  $type = 'text'; $complete = ($formats | Where-Object { $_ -notin @('UnicodeText','Text','OEMText') }).Count -eq 0
}
[pscustomobject]@{ type = $type; content = $content; complete = $complete } | ConvertTo-Json -Compress`);
    const parsed = JSON.parse(output) as {
      type: "text" | "image";
      content: string;
      complete: boolean;
    };
    return {
      ...parsed,
      content:
        parsed.type === "text"
          ? Buffer.from(parsed.content, "base64").toString("utf8")
          : parsed.content,
    };
  };
  return {
    writeText,
    writeImage,
    readText: () => {
      const current = snapshot();
      return current.type === "text" ? current.content : "";
    },
    readImage: () => {
      const current = snapshot();
      return current.type === "image" ? current.content : "";
    },
    snapshot,
  };
}

function memoryClipboard(): PasteClipboardPort {
  let current: { type: "text" | "image"; content: string } = {
    type: "text",
    content: "",
  };
  return {
    writeText(content) {
      current = { type: "text", content };
    },
    writeImage(content) {
      current = { type: "image", content };
    },
    readText: () => (current.type === "text" ? current.content : ""),
    readImage: () => (current.type === "image" ? current.content : ""),
    snapshot: () => ({ ...current }),
  };
}

class SimulatedDriver implements MatrixDriver {
  private text = "";
  private start = 0;
  private end = 0;
  private valid = true;
  observedAt?: number;

  async prepare(test: MatrixCase): Promise<void> {
    this.text = test.initialTarget.text;
    this.start =
      test.initialTarget.mode === "end"
        ? this.text.length
        : (test.initialTarget.start ?? this.text.length);
    this.end =
      test.initialTarget.mode === "selection"
        ? (test.initialTarget.end ?? this.start)
        : this.start;
    this.valid = test.initialTarget.mode !== "none";
    this.observedAt = undefined;
  }
  async activate(): Promise<void> {
    /* in-process foreground */
  }
  async read(): Promise<string> {
    return this.text;
  }
  async invalidate(mode: "closed" | "changed"): Promise<void> {
    if (mode === "closed") this.valid = false;
  }
  async close(): Promise<void> {
    /* no native resources */
  }
  isValid(): boolean {
    return this.valid;
  }
  async applyPaste(content: string, type: "text" | "image"): Promise<void> {
    const pasted = type === "image" ? "[image]" : content;
    this.text =
      this.text.slice(0, this.start) + pasted + this.text.slice(this.end);
    this.observedAt = performance.now();
    this.end = this.start += pasted.length;
  }
}

function simulatedAdapter(
  driver: SimulatedDriver,
  clipboard: PasteClipboardPort,
  adapterId: MatrixOptions["adapter"],
  injected: () => void,
  mutate: () => void,
): PasteTargetAdapter {
  return {
    async capture() {
      if (!driver.isValid()) return null;
      return {
        id: "simulated",
        generation: 0,
        capturedAt: Date.now(),
        platform: "win32",
        windowId: "0x1",
        processId: 1,
        displayId: "simulated",
        adapter: adapterId,
      };
    },
    async isValid() {
      return driver.isValid();
    },
    async reactivate() {
      return driver.isValid();
    },
    async injectPaste() {
      const snapshot = clipboard.snapshot?.();
      if (!snapshot) return "failed";
      await driver.applyPaste(snapshot.content, snapshot.type);
      injected();
      mutate();
      return "confirmed";
    },
  };
}

function sendKeys(title: string, keys: string): void {
  powerShell(`$shell = New-Object -ComObject WScript.Shell
if (-not $shell.AppActivate(${psQuote(title)})) { throw 'matrix-target-activation-failed' }
Start-Sleep -Milliseconds 75
$shell.SendKeys(${psQuote(keys)})`);
}

function positionKeys(test: MatrixCase): string {
  const { mode, start = 0, end = start } = test.initialTarget;
  if (mode !== "caret" && mode !== "selection") return "^{END}";
  return (
    "^{HOME}" +
    "{RIGHT}".repeat(start) +
    (mode === "selection" ? "+{RIGHT}".repeat(end - start) : "")
  );
}

class FileDriver implements MatrixDriver {
  private directory = "";
  private file = "";
  private title = "";
  private closed = false;
  observedAt?: number;
  private decoyFile = "";
  private decoyTitle = "";
  constructor(private readonly kind: "notepad" | "vscode" | "word") {}

  async prepare(test: MatrixCase): Promise<void> {
    this.directory = mkdtempSync(join(tmpdir(), "paste-matrix-"));
    const extension = this.kind === "word" ? "docx" : "txt";
    this.file = join(
      this.directory,
      `matrix-${Date.now()}-${Math.random().toString(36).slice(2)}.${extension}`,
    );
    const filename = this.file.split(/[\\/]/).pop()!;
    this.title =
      this.kind === "word" ? filename.replace(/\.docx$/, "") : filename;
    if (this.kind === "word") {
      const text = Buffer.from(test.initialTarget.text, "utf8").toString(
        "base64",
      );
      powerShell(
        `$word = New-Object -ComObject Word.Application
$word.Visible = $true
$doc = $word.Documents.Add()
$doc.Content.Text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${text}'))
$doc.SaveAs2(${psQuote(this.file)}, 16)
$doc.Activate()`,
        30_000,
      );
    } else {
      writeFileSync(this.file, test.initialTarget.text, "utf8");
      if (this.kind === "notepad") {
        powerShell(`$p = Start-Process notepad.exe -ArgumentList @(${psArgument(this.file)}) -PassThru
$deadline = [DateTime]::UtcNow.AddSeconds(10)
do { Start-Sleep -Milliseconds 100; $p.Refresh() } while ($p.MainWindowHandle -eq 0 -and -not $p.HasExited -and [DateTime]::UtcNow -lt $deadline)
if ($p.MainWindowHandle -eq 0) { throw 'notepad-window-timeout' }`);
      } else {
        powerShell(
          `Start-Process code -ArgumentList @('--new-window', ${psArgument(this.file)})`,
        );
        await sleep(1200);
      }
    }
    await this.activate();
    sendKeys(this.title, positionKeys(test));
  }
  async activate(): Promise<void> {
    powerShell(`$shell = New-Object -ComObject WScript.Shell
if (-not $shell.AppActivate(${psQuote(this.title)})) { throw 'matrix-target-activation-failed' }`);
  }
  async read(test: MatrixCase): Promise<string> {
    if (this.closed) {
      if (this.kind !== "word")
        return normalizeText(readFileSync(this.file, "utf8"));
      const output = powerShell(`$word = New-Object -ComObject Word.Application
$word.Visible = $false
try {
  $doc = $word.Documents.Open(${psQuote(this.file)}, $false, $true)
  try { [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($doc.Content.Text))) }
  finally { $doc.Close($false) }
} finally { $word.Quit() }`);
      return normalizeText(
        Buffer.from(output, "base64").toString("utf8").replace(/\r$/, ""),
      );
    }
    if (this.kind === "word") {
      if (test.kind === "image") return "[image]";
      let observed = "";
      for (let i = 0; i < 20; i++) {
        const output =
          powerShell(`$word = [Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application')
$doc = @($word.Documents) | Where-Object { $_.FullName -eq ${psQuote(this.file)} } | Select-Object -First 1
if ($null -eq $doc) { throw 'matrix-word-document-not-found' }
[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($doc.Content.Text)))`);
        observed = normalizeText(
          Buffer.from(output, "base64").toString("utf8").replace(/\r$/, ""),
        );
        if (observed === test.expected.targetText) {
          this.observedAt = performance.now();
          break;
        }
        await sleep(50);
      }
      return observed;
    }
    // Read the live editor before saving it: a stale disk file cannot prove a paste.
    await this.activate();
    const clipboard = windowsClipboard();
    const prior = clipboard.snapshot!();
    if (!prior.complete)
      throw new Error("Cannot preserve clipboard while observing target");
    let observed = "";
    try {
      for (let i = 0; i < 20; i++) {
        sendKeys(this.title, "^a^c");
        await sleep(50);
        observed = normalizeText(clipboard.readText());
        if (observed === test.expected.targetText) {
          this.observedAt = performance.now();
          break;
        }
      }
    } finally {
      if (prior.type === "image") clipboard.writeImage(prior.content);
      else clipboard.writeText(prior.content);
    }
    sendKeys(this.title, "^s");
    return observed;
  }
  async image(): Promise<string> {
    if (this.kind !== "word" || this.closed) return "";
    // Inspect the live document before saving; restore the staged clipboard.
    const clipboard = windowsClipboard();
    const prior = clipboard.snapshot!();
    if (!prior.complete)
      throw new Error("Cannot preserve clipboard while observing image");
    try {
      for (let i = 0; i < 20; i++) {
        const observed = powerShell(`Add-Type -AssemblyName System.Windows.Forms
$word = [Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application')
$doc = @($word.Documents) | Where-Object { $_.FullName -eq ${psQuote(this.file)} } | Select-Object -First 1
if ($null -eq $doc) { throw 'matrix-word-document-not-found' }
if ($doc.InlineShapes.Count -gt 1) { throw 'matrix-image-count-mismatch' }
if ($doc.InlineShapes.Count -eq 1) {
  $doc.InlineShapes.Item(1).Range.Copy()
  if (-not [Windows.Forms.Clipboard]::ContainsImage()) { throw 'matrix-image-unavailable' }
  $image = [Windows.Forms.Clipboard]::GetImage()
  $stream = New-Object IO.MemoryStream
  try {
    $image.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
    [Console]::Out.Write('data:image/png;base64,' + [Convert]::ToBase64String($stream.ToArray()))
  } finally { $stream.Dispose(); $image.Dispose() }
}`);
        if (observed) {
          this.observedAt = performance.now();
          return observed;
        }
        await sleep(50);
      }
      return "";
    } finally {
      if (prior.type === "image") clipboard.writeImage(prior.content);
      else clipboard.writeText(prior.content);
    }
  }
  async decoy(): Promise<string> {
    if (!this.decoyFile) return "";
    // The foreground decoy is checked before reactivating the original editor.
    const clipboard = windowsClipboard();
    const prior = clipboard.snapshot!();
    if (!prior.complete)
      throw new Error("Cannot preserve clipboard while observing decoy");
    const marker = `matrix-empty-decoy-${Date.now()}-${Math.random()}`;
    try {
      clipboard.writeText(marker);
      sendKeys(this.decoyTitle, "^a^c");
      await sleep(100);
      const copied = clipboard.readText();
      return copied === marker ? "" : copied;
    } finally {
      if (prior.type === "image") clipboard.writeImage(prior.content);
      else clipboard.writeText(prior.content);
    }
  }
  async invalidate(mode: "closed" | "changed"): Promise<void> {
    if (mode === "closed") {
      await this.activate();
      sendKeys(this.title, "%{F4}");
      this.closed = true;
    }
    this.decoyFile = join(this.directory, `matrix-decoy-${Date.now()}.txt`);
    writeFileSync(this.decoyFile, "", "utf8");
    this.decoyTitle = this.decoyFile.split(/[\\/]/).pop()!;
    powerShell(
      `Start-Process notepad.exe -ArgumentList @(${psArgument(this.decoyFile)})`,
    );
    for (let i = 0; i < 30; i++) {
      try {
        sendKeys(this.decoyTitle, "");
        return;
      } catch {
        await sleep(100);
      }
    }
    throw new Error("Decoy window unavailable");
  }
  async close(): Promise<void> {
    try {
      if (!this.closed && this.kind === "word") {
        powerShell(`$word = [Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application')
$doc = @($word.Documents) | Where-Object { $_.FullName -eq ${psQuote(this.file)} } | Select-Object -First 1
if ($null -ne $doc) { $doc.Close($false) }`);
      } else if (!this.closed) sendKeys(this.title, "%{F4}");
      if (this.decoyTitle) sendKeys(this.decoyTitle, "%{F4}");
    } finally {
      if (this.directory)
        rmSync(this.directory, { recursive: true, force: true });
    }
  }
}

const EDITOR_HTML = `<!doctype html><html><head><title>Paste matrix editor</title></head><body>
<div id="editor" contenteditable="true" role="textbox" aria-label="Paste matrix editor" style="min-height:400px;white-space:pre-wrap"></div>
<script>
document.addEventListener('paste', async event => {
  const selection = window.getSelection();
  if (!selection.rangeCount || !document.querySelector('#editor').contains(selection.anchorNode)) return;
  const file = Array.from(event.clipboardData.items).find(item => item.type.startsWith('image/'))?.getAsFile() ?? event.clipboardData.files[0];
  const node = file ? document.createElement('img') : document.createTextNode(event.clipboardData.getData('text/plain'));
  if (file) { node.alt = 'pasted image'; node.src = URL.createObjectURL(file); }
  event.preventDefault();
  const range = selection.getRangeAt(0);
  range.deleteContents();
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  const editor = document.querySelector('#editor');
  const text = Array.from(editor.childNodes).map(child => child.nodeName === 'IMG' ? '[image]' : child.textContent ?? '').join('');
  const image = file ? await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  }) : '';
  await fetch('/state' + location.search, { method: 'POST', body: JSON.stringify({ text, image, images: editor.querySelectorAll('img').length }) });
});
</script>
</body></html>`;

class BrowserDriver implements MatrixDriver {
  private server?: Server;
  private browser?: Browser;
  private page?: Page;
  private decoyPage?: Page;
  private observed = "";
  private decoyObserved = "";
  private pastedImage = "";
  private imageCount = 0;
  observedAt?: number;
  private expectedText = "";
  private expectedKind: "text" | "image" = "text";
  constructor(private readonly appId: string) {}
  async prepare(test: MatrixCase): Promise<void> {
    this.observed = test.initialTarget.text;
    this.expectedText = test.expected.targetText;
    this.expectedKind = test.kind;
    this.server = createServer(async (request, response) => {
      if (request.method === "POST" && request.url?.startsWith("/state?")) {
        let body = "";
        for await (const chunk of request) body += chunk.toString("utf8");
        const parsed: unknown = JSON.parse(body);
        if (
          parsed === null ||
          typeof parsed !== "object" ||
          !("text" in parsed) ||
          typeof parsed.text !== "string" ||
          !("image" in parsed) ||
          typeof parsed.image !== "string" ||
          !("images" in parsed) ||
          typeof parsed.images !== "number"
        ) {
          response.writeHead(400);
          response.end();
          return;
        }
        if (request.url === "/state?decoy") this.decoyObserved = parsed.text;
        else if (request.url === "/state?target") {
          this.observed = parsed.text;
          this.pastedImage = parsed.image;
          this.imageCount = parsed.images;
          if (
            parsed.text === this.expectedText &&
            (this.expectedKind === "text" ||
              (parsed.images === 1 && parsed.image))
          )
            this.observedAt ??= performance.now();
        } else {
          response.writeHead(400);
          response.end();
          return;
        }
        response.writeHead(204);
        response.end();
        return;
      }
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(EDITOR_HTML);
    });
    await new Promise<void>((done) =>
      this.server!.listen(0, "127.0.0.1", done),
    );
    const address = this.server.address();
    if (!address || typeof address === "string")
      throw new Error("Browser fixture did not bind TCP port");
    this.browser = await (this.appId === "firefox"
      ? firefox.launch({ headless: false })
      : chromium.launch({
          channel: this.appId === "edge" ? "msedge" : "chrome",
          headless: false,
        }));
    this.page = await this.browser.newPage();
    await this.page.goto(`http://127.0.0.1:${address.port}/?target`);
    await this.page.evaluate((text) => {
      document.querySelector("#editor")!.textContent = text;
    }, test.initialTarget.text);
    await this.activate();
    await this.page.evaluate(({ mode, start, end }) => {
      const editor = document.querySelector("#editor")!;
      const node =
        editor.firstChild ?? editor.appendChild(document.createTextNode(""));
      const selection = window.getSelection()!;
      const range = document.createRange();
      const offset =
        mode === "caret" || mode === "selection"
          ? (start ?? 0)
          : node.textContent!.length;
      range.setStart(node, offset);
      range.setEnd(node, mode === "selection" ? (end ?? offset) : offset);
      selection.removeAllRanges();
      selection.addRange(range);
    }, test.initialTarget);
  }
  async activate(): Promise<void> {
    await this.page?.bringToFront();
    powerShell(`$shell = New-Object -ComObject WScript.Shell
if (-not $shell.AppActivate('Paste matrix editor')) { throw 'matrix-browser-activation-failed' }`);
    await this.page?.locator("#editor").focus();
  }
  async read(test: MatrixCase): Promise<string> {
    if (test.initialTarget.mode === "closed") return this.observed;
    // Only the paste event pushes an observation; reading must not synthesize
    // a successful state from DOM text after the transaction has completed.
    for (let i = 0; i < 40 && this.observed !== test.expected.targetText; i++)
      await sleep(50);
    return this.observed;
  }
  async image(): Promise<string> {
    return this.imageCount === 1 ? this.pastedImage : "";
  }
  async decoy(): Promise<string> {
    const visible = await this.decoyPage?.locator("#editor").innerText();
    return visible || this.decoyObserved;
  }
  async invalidate(mode: "closed" | "changed"): Promise<void> {
    if (mode === "closed") {
      this.observed = await this.page!.locator("#editor").innerText();
      await this.page?.close();
    }
    const address = this.server!.address();
    if (!address || typeof address === "string")
      throw new Error("Browser fixture lost TCP port");
    this.decoyPage = await this.browser!.newPage();
    await this.decoyPage.goto(`http://127.0.0.1:${address.port}/?decoy`);
    await this.decoyPage.bringToFront();
    powerShell(`$shell = New-Object -ComObject WScript.Shell
if (-not $shell.AppActivate('Paste matrix editor')) { throw 'matrix-browser-decoy-activation-failed' }`);
    await this.decoyPage.locator("#editor").focus();
  }
  async close(): Promise<void> {
    await this.browser?.close();
    if (this.server)
      await new Promise<void>((done) => this.server!.close(() => done()));
  }
}

class CollaborationDriver implements MatrixDriver {
  private readonly alternatives: string[];
  private chosen = "";
  private version = "";
  constructor(app: MatrixApp) {
    this.alternatives = app.alternatives ?? [app.label];
  }
  async prepare(test: MatrixCase): Promise<void> {
    process.stdout.write(
      `Select collaboration app (${this.alternatives.join(" / ")}):\n`,
    );
    const chosen = (await operatorInput()).trim();
    if (
      !this.alternatives.some(
        (value) => value.toLowerCase() === chosen.toLowerCase(),
      )
    )
      throw new Error("Operator app unavailable");
    this.chosen = this.alternatives.find(
      (value) => value.toLowerCase() === chosen.toLowerCase(),
    )!;
    process.stdout.write(
      `Enter ${this.chosen} application version (About screen):\n`,
    );
    this.version = (await operatorInput()).trim();
    if (!this.version) throw new Error("Operator version unavailable");
    process.stdout.write(
      `Open ${this.chosen} ${this.version}; prepare a draft with ${JSON.stringify(test.initialTarget.text)} and selection ${JSON.stringify(test.initialTarget)}. Press Enter when focused.\n`,
    );
    await operatorInput();
    process.stdout.write(
      `Press Enter, then focus ${this.chosen} within three seconds.\n`,
    );
    await operatorInput();
    await sleep(3000);
  }
  provenance(): string {
    return `${this.chosen} ${this.version}`;
  }
  async activate(): Promise<void> {
    /* operator supplies and preserves focus */
  }
  async read(test: MatrixCase): Promise<string> {
    process.stdout.write(
      `Inspect ${this.chosen} draft for ${test.id}. Enter observed text as a JSON string (use \\n for line breaks; for image use "[image]"):\n`,
    );
    const value: unknown = JSON.parse(await operatorInput());
    if (typeof value !== "string")
      throw new Error("Operator observation unavailable");
    return value;
  }
  async invalidate(mode: "closed" | "changed"): Promise<void> {
    process.stdout.write(
      `${mode === "closed" ? "Close" : "Keep the original open and switch to a different"} ${this.chosen} draft; press Enter after focusing the decoy.\n`,
    );
    await operatorInput();
  }
  async verdict(
    test: MatrixCase,
    actual: string,
    reason?: string,
  ): Promise<boolean> {
    process.stdout.write(
      `Verify ${this.chosen} ${this.version}, ${test.id}: target actually shows ${JSON.stringify(test.expected.targetText)} (reported ${JSON.stringify(actual)}), ` +
        `decoy/replacement received no paste, clipboard and status match; ` +
        (test.kind === "image"
          ? "exactly one pasted image has the payload's 1x1 dimensions and matching color; "
          : "") +
        `automatic check ${reason ?? "passed"}. Type PASS or FAIL after visual inspection:\n`,
    );
    return (await operatorInput()).trim().toUpperCase() === "PASS";
  }
  async close(): Promise<void> {
    /* operator controls their own app */
  }
}

async function operatorInput(): Promise<string> {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return await prompt.question("> ");
  } finally {
    prompt.close();
  }
}

function driverFor(app: MatrixApp, dryRun: boolean): MatrixDriver {
  if (dryRun) return new SimulatedDriver();
  switch (app.driver) {
    case "notepad":
    case "vscode":
    case "word":
      return new FileDriver(app.driver);
    case "browser":
      return new BrowserDriver(app.id);
    case "collaboration":
      return new CollaborationDriver(app);
    default:
      throw new Error(`Unsupported app driver: ${app.driver}`);
  }
}

function failureReason(
  results: PasteResult[],
  actual: string,
  clipboard: PasteClipboardPort,
  injections: number,
  test: MatrixCase,
): string | undefined {
  const statuses = results.map((result) => result.status);
  if (test.id === "double-enter") {
    if (
      statuses.length !== 2 ||
      statuses.filter((status) => status === "unsupported").length !== 1 ||
      statuses.filter(
        (status) => status === "confirmed" || status === "injected-unverified",
      ).length !== 1
    ) {
      return "status mismatch";
    }
  } else if (
    statuses.length !== (test.expected.statuses.length ? 1 : 0) ||
    statuses.some((status) => !test.expected.statuses.includes(status))
  ) {
    return "status mismatch";
  }
  if (normalizeText(actual) !== test.expected.targetText)
    return "target mismatch";
  if (injections !== test.expected.injections) return "injection mismatch";
  const expectedClipboard =
    test.expected.clipboardAfter === "previous"
      ? PREVIOUS
      : test.expected.clipboardAfter === "external"
        ? EXTERNAL
        : test.payload;
  const snapshot = clipboard.snapshot?.();
  const sameContent =
    snapshot?.type === "image" &&
    expectedClipboard !== snapshot.content &&
    process.platform === "win32"
      ? imagePixelsEqual(snapshot.content, expectedClipboard)
      : snapshot?.content === expectedClipboard;
  if (
    !snapshot ||
    !sameContent ||
    snapshot.type !==
      (test.expected.clipboardAfter === "payload" && test.kind === "image"
        ? "image"
        : "text")
  ) {
    return "clipboard mismatch";
  }
  return undefined;
}

async function executeAttempt(
  app: MatrixApp,
  test: MatrixCase,
  adapterId: MatrixOptions["adapter"],
  dryRun: boolean,
  factories: Factories,
  matrixAdapter: MatrixNativeAdapter | undefined,
  repetition: number,
  manualProvenance: Set<string>,
): Promise<MatrixAttempt> {
  const driver = driverFor(app, dryRun);
  const overlay = dryRun ? undefined : new OverlayWindow();
  let injections = 0;
  const clipboard = dryRun ? memoryClipboard() : windowsClipboard();
  let prior: ClipboardSnapshot | undefined;
  // Replaced by the outcome; stays a failure if the attempt throws before recording one.
  let attempt: MatrixAttempt = {
    appId: app.id,
    caseId: test.id,
    repetition,
    passed: false,
    latencyMs: null,
    reason: "transaction failed",
    required: app.required,
    ...(app.driver === "collaboration" && !dryRun ? { manual: true } : {}),
  };
  const mutation = (): void => {
    if (test.id === "external-mutation") clipboard.writeText(EXTERNAL);
  };
  try {
    prior = dryRun ? undefined : clipboard.snapshot?.();
    if (prior?.complete === false)
      throw new Error(
        "Original clipboard formats cannot be restored faithfully",
      );
    await driver.prepare(test);
    if (driver.provenance) manualProvenance.add(driver.provenance());
    clipboard.writeText(PREVIOUS);
    const nativeAdapter = dryRun
      ? simulatedAdapter(
          driver as SimulatedDriver,
          clipboard,
          adapterId,
          () => {
            injections++;
          },
          mutation,
        )
      : matrixAdapter;
    if (nativeAdapter === undefined)
      throw new Error("Native matrix adapter is unavailable");
    const adapter: PasteTargetAdapter = dryRun
      ? nativeAdapter
      : {
          capture: () =>
            test.initialTarget.mode === "none"
              ? Promise.resolve(null)
              : nativeAdapter.capture(),
          isValid: (lease) => nativeAdapter.isValid(lease),
          reactivate: (lease) => nativeAdapter.reactivate(lease),
          async injectPaste(lease) {
            const result = await nativeAdapter.injectPaste(lease);
            if (result !== "failed") {
              injections++;
              if (test.id === "external-mutation") await sleep(100);
              mutation();
            }
            return result;
          },
        };
    const capture = factories.createTargetCaptureService({ adapter });
    const coordinator = factories.createOverlayLeaseCoordinator({
      capture: () => capture.capture(),
      show: (source) => overlay?.show(source),
      hide: () => overlay?.hide(),
    });
    await driver.activate();
    if (test.source === "tooltip") await coordinator.openTooltip();
    else await coordinator.openArmory();
    if (
      test.initialTarget.mode === "closed" ||
      test.initialTarget.mode === "changed"
    )
      await driver.invalidate(test.initialTarget.mode);
    const service = factories.createPasteTransactionService({
      clipboard,
      suppression: createWriteSuppression(Date.now),
      adapter,
      overlays: {
        hideTooltip: () => coordinator.hideFor("tooltip"),
        hideArmory: () => coordinator.hideFor("quick-armory"),
      },
      delayMs: dryRun ? 0 : 75,
      sleep: dryRun ? async () => undefined : sleep,
    });
    const lease = coordinator.leaseFor(test.source);
    if (
      !dryRun &&
      (test.initialTarget.mode === "closed" ||
        test.initialTarget.mode === "changed")
    ) {
      const foreground = await nativeAdapter.capture();
      if (!lease || !foreground || foreground.windowId === lease.windowId)
        throw new Error("Decoy failed to replace foreground window");
      if (
        test.initialTarget.mode === "changed" &&
        !(await nativeAdapter.isValid(lease))
      )
        throw new Error("Original target was closed instead of displaced");
      if (
        test.initialTarget.mode === "closed" &&
        (await nativeAdapter.isValid(lease))
      )
        throw new Error("Closed target remains live");
    }
    const payload = {
      id: `${test.id}-${repetition}`,
      type: test.kind,
      content: test.payload,
    };
    const pasteStarted = performance.now();
    let results: PasteResult[] = [];
    if (test.id === "escape") {
      await coordinator.hideFor(test.source);
    } else if (test.id === "copy-only-fallback" && lease === null) {
      results = [
        await service.copyOnly({
          payload,
          source: test.source,
          adapter: adapterId,
          diagnosticCode: "MATRIX_NO_TARGET",
        }),
      ];
    } else if (lease === null) {
      throw new Error("Target capture returned no lease");
    } else {
      const request = {
        lease,
        payload,
        source: test.source,
        retainConfirmedItemInClipboard:
          test.retainConfirmedItemInClipboard ?? true,
      };
      if (test.id === "double-enter")
        results = await Promise.all([
          service.paste(request),
          service.paste(request),
        ]);
      else results = [await service.paste(request)];
    }
    const decoy =
      test.initialTarget.mode === "closed" ||
      test.initialTarget.mode === "changed"
        ? await driver.decoy?.()
        : undefined;
    const actual = await driver.read(test);
    const observedImage =
      test.kind === "image" && !dryRun && app.driver !== "collaboration"
        ? await driver.image?.()
        : undefined;
    const observedLatency =
      driver.observedAt !== undefined && driver.observedAt >= pasteStarted
        ? driver.observedAt - pasteStarted
        : null;
    let reason =
      decoy !== undefined && decoy !== ""
        ? "target mismatch"
        : test.kind === "image" &&
            observedImage !== undefined &&
            !imagePixelsEqual(observedImage ?? "", test.payload)
          ? "target mismatch"
          : failureReason(results, actual, clipboard, injections, test);
    if (
      !reason &&
      injections > 0 &&
      app.driver !== "collaboration" &&
      observedLatency === null
    )
      reason = "target mismatch";
    const latencyMs =
      !reason && injections > 0 && app.driver !== "collaboration"
        ? observedLatency
        : null;
    if (driver.verdict && !(await driver.verdict(test, actual, reason)))
      reason = "operator rejected";
    attempt = {
      appId: app.id,
      caseId: test.id,
      repetition,
      passed: !reason,
      latencyMs,
      ...(reason ? { reason } : {}),
      required: app.required,
      ...(app.driver === "collaboration" && !dryRun ? { manual: true } : {}),
    };
  } catch {
    attempt = {
      appId: app.id,
      caseId: test.id,
      repetition,
      passed: false,
      latencyMs: null,
      reason: "transaction failed",
      required: app.required,
      ...(app.driver === "collaboration" && !dryRun ? { manual: true } : {}),
    };
  } finally {
    try {
      await overlay?.hide();
    } catch {
      attempt.passed = false;
      attempt.reason = "driver unavailable";
    }
    try {
      await driver.close();
    } catch {
      attempt.passed = false;
      attempt.reason = "driver unavailable";
    }
    if (prior?.complete !== false && prior) {
      try {
        if (prior.type === "image") await clipboard.writeImage(prior.content);
        else await clipboard.writeText(prior.content);
      } catch {
        attempt.passed = false;
        attempt.reason = "transaction failed";
      }
    }
  }
  return attempt;
}

export async function runMatrix(
  options: MatrixOptions,
  matrix?: PasteMatrix,
): Promise<MatrixReport> {
  if (options.adapter !== "window-keystroke")
    throw new Error(`Unsupported adapter: ${options.adapter}`);
  if (!options.dryRun && process.platform !== "win32")
    throw new Error(
      "Windows desktop required; use --dry-run on other platforms",
    );
  const parsed =
    matrix ?? parseMatrix(JSON.parse(readFileSync(MATRIX_FILE, "utf8")));
  const runs = expandRuns(parsed, options);
  const factories = await loadFactories();
  const startedAt = new Date().toISOString();
  const attempts: MatrixAttempt[] = [];
  const manualProvenance = new Set<string>();
  const executeMatrix = async (
    nativeAdapter: MatrixNativeAdapter | undefined,
  ): Promise<MatrixReport> => {
    for (const run of runs) {
      const attempt = await executeAttempt(
        run.app,
        run.case,
        options.adapter,
        options.dryRun,
        factories,
        nativeAdapter,
        run.repetition,
        manualProvenance,
      );
      if (
        options.dryRun &&
        options.simulateFailureRate > 0 &&
        Math.floor((attempts.length + 1) * options.simulateFailureRate) >
          Math.floor(attempts.length * options.simulateFailureRate)
      ) {
        attempt.passed = false;
        attempt.reason = "simulation failure";
      }
      attempts.push(attempt);
    }
    const report = aggregateResults(
      options.adapter,
      `${options.dryRun ? "dry-run" : "win32"} ${options.dryRun ? process.platform : release()} ${arch()}${manualProvenance.size ? `; manual: ${[...manualProvenance].join(", ")}` : ""}`,
      startedAt,
      attempts,
    );
    report.partial = matrixIsPartial(parsed, options);
    report.manualVerification = [
      ...new Set(
        attempts
          .filter((attempt) => attempt.manual && attempt.passed)
          .map((attempt) => attempt.appId),
      ),
    ];
    mkdirSync(dirname(resolve(options.report)), { recursive: true });
    // The gate verdict travels with the numbers it was computed from (plan Step 5 records both).
    writeFileSync(
      options.report,
      JSON.stringify({ ...report, gate: evaluateGate(report) }, null, 2) + "\n",
      "utf8",
    );
    return report;
  };
  if (options.dryRun) return executeMatrix(undefined);
  return withPreparedMatrixAdapter(
    () => factories.createWindowsKeystrokeAdapter({ timeoutMs: 4_000 }),
    executeMatrix,
  );
}

async function main(): Promise<void> {
  try {
    if (process.argv.includes("--help")) {
      process.stdout
        .write(`Usage: paste-matrix [--adapter window-keystroke] [--report path] [--apps id,id] [--cases id,id] [--repetitions N] [--dry-run] [--simulate-failure-rate 0..1] [--help]

Windows hardware prerequisites: run from an interactive, unlocked Windows desktop (not a service/RDP-disconnected session) with PowerShell 5.1 STA, .NET Windows Forms/System.Drawing, Notepad, VS Code CLI (code), Microsoft Word COM, Chrome, Edge, Firefox, and Playwright browser binaries installed. Permit foreground focus and clipboard access; turn off other clipboard managers for the run. Close unsaved fixtures/popups; the runner creates temporary documents and restores only faithfully representable clipboard formats. Keep --report under artifacts/ (default: artifacts/paste-window-keystroke.json). For collaboration runs, sign into Teams or Slack, choose the actual app and About-screen version, and verify each attempted paste, image pixels/dimensions and decoy draft manually. Only a complete hardware matrix can pass the gate; --dry-run exercises orchestration, not desktop integration.
`);
      return;
    }
    const options = parseArgs(process.argv.slice(2));
    if (options.adapter !== "window-keystroke") {
      process.stderr.write(
        "not implemented: only after the baseline gate fails (plan Steps 3/4)\n",
      );
      process.exitCode = 3;
      return;
    }
    if (!options.dryRun && process.platform !== "win32") {
      process.stderr.write("Windows desktop required; use --dry-run.\n");
      process.exitCode = 2;
      return;
    }
    const report = await runMatrix(options);
    const gate = evaluateGate(report);
    process.stdout.write(
      `${gate.pass ? "PASS" : "FAIL"} ${options.report}\n${gate.reasons.join("\n")}\n`,
    );
    process.exitCode = gate.pass ? 0 : 1;
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  void main();
