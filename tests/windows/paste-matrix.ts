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
import { PasteInteropClient, type RustPasteResult, type RustTargetLease } from "./paste-interop-client";
import { win32Agent } from "./win32-agent-client";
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
type PasteResult = RustPasteResult;
type ClipboardSnapshot = {
  type: "text" | "image";
  content: string;
  complete?: boolean;
  /** Format ids on the clipboard, for the message when it cannot be restored. */
  formats?: string[];
};
interface PasteClipboardPort {
  writeText(content: string): Promise<void>;
  writeImage(content: string): Promise<void>;
  readText(): Promise<string>;
  readImage(): Promise<string>;
  snapshot(): Promise<ClipboardSnapshot>;
}
type MatrixPayload = {
  id: string;
  type: "text" | "image";
  content: string;
};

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

/**
 * Brings the first visible top-level window whose title contains `title` to the foreground
 * through the Win32 agent (SetForegroundWindow, AttachThreadInput, an Alt tap): Windows refuses
 * `WScript.Shell.AppActivate` from a background PowerShell under the foreground lock.
 */
async function activateWindow(title: string, timeoutMs = 10_000): Promise<string> {
  const agent = await win32Agent();
  const deadline = Date.now() + timeoutMs;
  let last: unknown = "no such window";
  for (;;) {
    const window = (await agent.windows(0)).find((candidate) => candidate.Title.includes(title));
    if (window) {
      const activation = await agent.activate(window.Hwnd);
      if (activation.Ok) return window.Hwnd;
      last = activation;
    }
    if (Date.now() > deadline)
      throw new Error(`matrix-activation-failed: *${title}*: ${JSON.stringify(last)}`);
    await sleep(100);
  }
}

/** Activates the window titled `title`, then sends each chord ("ctrl+end", "right") as real input. */
async function sendKeys(title: string, chords: readonly string[]): Promise<void> {
  await activateWindow(title);
  await sleep(75);
  const agent = await win32Agent();
  for (const chord of chords) await agent.keys(chord);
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
    await activateWindow(`Paste matrix ${source}`);
    const foreground = await (await win32Agent()).foreground();
    if (foreground.Pid !== this.pid) {
      await this.hide();
      throw new Error(`Overlay did not take foreground focus: ${JSON.stringify(foreground)}`);
    }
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

/**
 * Formats Windows synthesizes beside the one written (CF_TEXT, CF_OEMTEXT and CF_LOCALE beside
 * CF_UNICODETEXT; CF_BITMAP and CF_DIBV5 beside CF_DIB): writing the main format back restores
 * them, so they do not make a clipboard unrestorable. Registered formats read as "<id>:<name>".
 */
const TEXT_FORMATS: Record<string, true> = { "1": true, "7": true, "13": true, "16": true };
const IMAGE_FORMATS: Record<string, true> = { "2": true, "8": true, "17": true };

/** The real clipboard through the Win32 agent, which writes as a separate application would. */
function windowsClipboard(): PasteClipboardPort {
  const snapshot = async (): Promise<ClipboardSnapshot> => {
    const agent = await win32Agent();
    const current = await agent.clipboard();
    if (current.formats.some((format) => IMAGE_FORMATS[format])) {
      return {
        type: "image",
        content: await agent.clipboardImage(),
        complete: current.formats.every((format) => IMAGE_FORMATS[format] || format.endsWith(":PNG")),
        formats: current.formats,
      };
    }
    return {
      type: "text",
      content: current.text ?? "",
      complete: current.formats.every((format) => TEXT_FORMATS[format]),
      formats: current.formats,
    };
  };
  return {
    writeText: async (content) => {
      await (await win32Agent()).writeText(content);
    },
    writeImage: async (content) => {
      await (await win32Agent()).writePng(content);
    },
    readText: async () => {
      const current = await snapshot();
      return current.type === "text" ? current.content : "";
    },
    readImage: async () => {
      const current = await snapshot();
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
    async writeText(content) {
      current = { type: "text", content };
    },
    async writeImage(content) {
      current = { type: "image", content };
    },
    readText: async () => (current.type === "text" ? current.content : ""),
    readImage: async () => (current.type === "image" ? current.content : ""),
    snapshot: async () => ({ ...current }),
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


/** Puts the caret or selection where the case starts, as key chords. */
function positionKeys(test: MatrixCase): string[] {
  const { mode, start = 0, end = start } = test.initialTarget;
  if (mode !== "caret" && mode !== "selection") return ["ctrl+end"];
  return [
    "ctrl+home",
    ...Array<string>(start).fill("right"),
    ...Array<string>(mode === "selection" ? end - start : 0).fill("shift+right"),
  ];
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
    await sendKeys(this.title, positionKeys(test));
  }
  async activate(): Promise<void> {
    await activateWindow(this.title);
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
    const prior = await clipboard.snapshot();
    if (!prior.complete)
      throw new Error(`Cannot preserve clipboard while observing target (formats ${prior.formats?.join(",")})`);
    let observed = "";
    try {
      for (let i = 0; i < 20; i++) {
        await sendKeys(this.title, ["ctrl+a", "ctrl+c"]);
        await sleep(50);
        observed = normalizeText(await clipboard.readText());
        if (observed === test.expected.targetText) {
          this.observedAt = performance.now();
          break;
        }
      }
    } finally {
      if (prior.type === "image") await clipboard.writeImage(prior.content);
      else await clipboard.writeText(prior.content);
    }
    await sendKeys(this.title, ["ctrl+s"]);
    return observed;
  }
  async image(): Promise<string> {
    if (this.kind !== "word" || this.closed) return "";
    // Inspect the live document before saving; restore the staged clipboard.
    const clipboard = windowsClipboard();
    const prior = await clipboard.snapshot();
    if (!prior.complete)
      throw new Error(`Cannot preserve clipboard while observing image (formats ${prior.formats?.join(",")})`);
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
      if (prior.type === "image") await clipboard.writeImage(prior.content);
      else await clipboard.writeText(prior.content);
    }
  }
  async decoy(): Promise<string> {
    if (!this.decoyFile) return "";
    // The foreground decoy is checked before reactivating the original editor.
    const clipboard = windowsClipboard();
    const prior = await clipboard.snapshot();
    if (!prior.complete)
      throw new Error(`Cannot preserve clipboard while observing decoy (formats ${prior.formats?.join(",")})`);
    const marker = `matrix-empty-decoy-${Date.now()}-${Math.random()}`;
    try {
      await clipboard.writeText(marker);
      await sendKeys(this.decoyTitle, ["ctrl+a", "ctrl+c"]);
      await sleep(100);
      const copied = await clipboard.readText();
      return copied === marker ? "" : copied;
    } finally {
      if (prior.type === "image") await clipboard.writeImage(prior.content);
      else await clipboard.writeText(prior.content);
    }
  }
  async invalidate(mode: "closed" | "changed"): Promise<void> {
    if (mode === "closed") {
      await this.activate();
      await sendKeys(this.title, ["alt+f4"]);
      this.closed = true;
    }
    this.decoyFile = join(this.directory, `matrix-decoy-${Date.now()}.txt`);
    writeFileSync(this.decoyFile, "", "utf8");
    this.decoyTitle = this.decoyFile.split(/[\\/]/).pop()!;
    powerShell(
      `Start-Process notepad.exe -ArgumentList @(${psArgument(this.decoyFile)})`,
    );
    await activateWindow(this.decoyTitle);
  }
  async close(): Promise<void> {
    try {
      if (!this.closed && this.kind === "word") {
        powerShell(`$word = [Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application')
$doc = @($word.Documents) | Where-Object { $_.FullName -eq ${psQuote(this.file)} } | Select-Object -First 1
if ($null -ne $doc) { $doc.Close($false) }`);
      } else if (!this.closed && this.title) await sendKeys(this.title, ["alt+f4"]);
      if (this.decoyTitle) await sendKeys(this.decoyTitle, ["alt+f4"]);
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

/**
 * A browser that has just started is still finishing its startup when the paste comes: Firefox's UI
 * thread left the target's activation pending for 0.7-2 s when the overlay hid 2.6-3.5 s after
 * launch, and was idle from about 4 s on (run 48455057884). Each attempt waits that startup out.
 */
const BROWSER_STARTUP_MS = 5_000;

function launchBrowser(appId: string): Promise<Browser> {
  return appId === "firefox"
    ? firefox.launch({ headless: false })
    : chromium.launch({
        channel: appId === "edge" ? "msedge" : "chrome",
        headless: false,
      });
}

class BrowserDriver implements MatrixDriver {
  private server?: Server;
  private browser?: Browser;
  private decoyBrowser?: Browser;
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
    this.browser = await launchBrowser(this.appId);
    const launchedAt = Date.now();
    this.page = await this.browser.newPage();
    await this.page.goto(`http://127.0.0.1:${address.port}/?target`);
    await this.page.evaluate((text) => {
      document.querySelector("#editor")!.textContent = text;
    }, test.initialTarget.text);
    await sleep(Math.max(0, launchedAt + BROWSER_STARTUP_MS - Date.now()));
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
    await activateWindow("Paste matrix editor");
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
    // "changed" in Firefox: the decoy is another browser process. Between two windows of one
    // browser that Playwright drives, Playwright Firefox did not route keys to the editor after the
    // switch back, not even a Ctrl+V sent 1.5 s later (run 48455057884); the same build and the
    // stock Firefox, not driven by Playwright, did (run 48457192315). Chrome and Edge keep the
    // decoy in the target's own browser, which covers a switch between windows of one process.
    if (mode === "changed" && this.appId === "firefox")
      this.decoyBrowser = await launchBrowser(this.appId);
    this.decoyPage = await (this.decoyBrowser ?? this.browser!).newPage();
    await this.decoyPage.goto(`http://127.0.0.1:${address.port}/?decoy`);
    // A title of its own: in "changed" mode the target's window is still titled "Paste matrix editor".
    await this.decoyPage.evaluate(() => {
      document.title = "Paste matrix decoy";
    });
    await this.decoyPage.bringToFront();
    await activateWindow("Paste matrix decoy");
    await this.decoyPage.locator("#editor").focus();
  }
  async close(): Promise<void> {
    await this.decoyBrowser?.close();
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

async function failureReason(
  results: PasteResult[],
  actual: string,
  clipboard: PasteClipboardPort,
  injections: number,
  test: MatrixCase,
): Promise<string | undefined> {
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
  const snapshot = await clipboard.snapshot();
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

function simulatedResult(
  status: PasteResult["status"],
  copied: boolean,
  injected: boolean,
): PasteResult {
  return { status, copied, injected, adapter: "window-keystroke" };
}

async function simulateDryRunPaste(
  driver: SimulatedDriver,
  test: MatrixCase,
  payload: MatrixPayload,
  clipboard: PasteClipboardPort,
): Promise<PasteResult[]> {
  if (test.id === "escape") return [];
  if (test.initialTarget.mode === "none") {
    if (payload.type === "image") await clipboard.writeImage(payload.content);
    else await clipboard.writeText(payload.content);
    return [simulatedResult("copied-only", true, false)];
  }
  if (payload.type === "image") await clipboard.writeImage(payload.content);
  else await clipboard.writeText(payload.content);
  if (!driver.isValid())
    return [simulatedResult("target-stale", true, false)];

  const staged = await clipboard.snapshot();
  await driver.applyPaste(staged.content, staged.type);
  const results = [simulatedResult("confirmed", true, true)];
  if (test.id === "double-enter")
    results.push(simulatedResult("unsupported", false, false));
  if (test.id === "external-mutation") await clipboard.writeText(EXTERNAL);
  else if (
    test.source === "quick-armory" &&
    test.retainConfirmedItemInClipboard === false
  )
    await clipboard.writeText(PREVIOUS);
  return results;
}

async function executeAttempt(
  app: MatrixApp,
  test: MatrixCase,
  dryRun: boolean,
  client: PasteInteropClient | undefined,
  repetition: number,
  manualProvenance: Set<string>,
): Promise<MatrixAttempt> {
  const driver = driverFor(app, dryRun);
  const overlay = dryRun ? undefined : new OverlayWindow();
  const clipboard = dryRun ? memoryClipboard() : windowsClipboard();
  let prior: ClipboardSnapshot | undefined;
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
  try {
    prior = dryRun ? undefined : await clipboard.snapshot();
    if (prior?.complete === false)
      throw new Error(
        `Original clipboard formats cannot be restored faithfully: ${prior.formats?.join(",")}`,
      );
    await driver.prepare(test);
    if (driver.provenance) manualProvenance.add(driver.provenance());
    await clipboard.writeText(PREVIOUS);
    await driver.activate();

    let lease: RustTargetLease | null = null;
    if (!dryRun && test.initialTarget.mode !== "none") {
      if (!client) throw new Error("Rust paste CLI is unavailable");
      lease = await client.capture();
      if (!lease) throw new Error("Target capture returned no lease");
    }
    await overlay?.show(test.source);
    if (
      test.initialTarget.mode === "closed" ||
      test.initialTarget.mode === "changed"
    ) {
      await driver.invalidate(test.initialTarget.mode);
      if (!dryRun) {
        const foreground = await client!.capture();
        if (!lease || !foreground || foreground.windowId === lease.windowId)
          throw new Error("Decoy failed to replace foreground window");
        const originalValid = await client!.validate(lease);
        if (test.initialTarget.mode === "changed" && !originalValid)
          throw new Error("Original target was closed instead of displaced");
        if (test.initialTarget.mode === "closed" && originalValid)
          throw new Error("Closed target remains live");
      }
    }

    const payload: MatrixPayload = {
      id: `${test.id}-${repetition}`,
      type: test.kind,
      content: test.payload,
    };
    const pasteStarted = performance.now();
    let results: PasteResult[] = [];
    if (dryRun) {
      results = await simulateDryRunPaste(
        driver as SimulatedDriver,
        test,
        payload,
        clipboard,
      );
    } else if (test.id === "escape") {
      await overlay?.hide();
    } else if (test.id === "copy-only-fallback" && lease === null) {
      results = [await client!.copyOnly(payload, test.source)];
    } else if (lease === null) {
      throw new Error("Target capture returned no lease");
    } else {
      // The CLI owns the Rust transaction. The runner hides its real foreground
      // window here; the transaction then validates and reactivates the lease.
      await overlay?.hide();
      const paste = (onRestoreWindow?: () => Promise<void>) =>
        client!.paste(
          lease!,
          payload,
          test.source,
          test.retainConfirmedItemInClipboard ?? true,
          75,
          onRestoreWindow,
        );
      if (test.id === "double-enter")
        results = await Promise.all([paste(), paste()]);
      else if (test.id === "external-mutation") {
        results = [
          await paste(async () => {
            // The case writes after the target consumed the paste. Chromium reads the clipboard
            // asynchronously after Ctrl+V, so wait for the browser's paste event first (read()
            // only waits for it); Notepad has read it by the time Ctrl+V returns.
            if (driver instanceof BrowserDriver) await driver.read(test);
            await clipboard.writeText(EXTERNAL);
          }),
        ];
      } else results = [await paste()];
    }
    const injections = results.filter((result) => result.injected).length;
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
          : await failureReason(results, actual, clipboard, injections, test);
    if (
      !reason &&
      injections > 0 &&
      app.driver !== "collaboration" &&
      observedLatency === null
    )
      reason = "target mismatch";
    if (reason && !dryRun)
      process.stderr.write(
        `[paste-matrix] ${app.id}/${test.id}#${repetition} ${reason}: ${JSON.stringify({
          results,
          actual,
          expected: test.expected.targetText,
          decoy,
          injections,
          latency: observedLatency,
        })}\n`,
      );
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
  } catch (error) {
    logAttemptError(app, test, repetition, "attempt", error);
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
    } catch (error) {
      logAttemptError(app, test, repetition, "overlay hide", error);
      attempt.passed = false;
      attempt.reason = "driver unavailable";
    }
    try {
      await driver.close();
    } catch (error) {
      logAttemptError(app, test, repetition, "driver close", error);
      attempt.passed = false;
      attempt.reason = "driver unavailable";
    }
    if (prior?.complete !== false && prior) {
      try {
        if (prior.type === "image") await clipboard.writeImage(prior.content);
        else await clipboard.writeText(prior.content);
      } catch (error) {
        logAttemptError(app, test, repetition, "clipboard restore", error);
        attempt.passed = false;
        attempt.reason = "transaction failed";
      }
    }
  }
  return attempt;
}

/** The verdict keeps only a short reason; the log keeps the error that produced it. */
function logAttemptError(app: MatrixApp, test: MatrixCase, repetition: number, stage: string, error: unknown): void {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`[paste-matrix] ${app.id}/${test.id}#${repetition} ${stage}: ${detail.split("\n").slice(0, 4).join(" | ")}\n`);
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
  const startedAt = new Date().toISOString();
  const attempts: MatrixAttempt[] = [];
  const manualProvenance = new Set<string>();
  const executeMatrix = async (
    client: PasteInteropClient | undefined,
  ): Promise<MatrixReport> => {
    for (const run of runs) {
      const attempt = await executeAttempt(
        run.app,
        run.case,
        options.dryRun,
        client,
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
  const client = options.dryRun ? undefined : PasteInteropClient.start();
  try {
    return await executeMatrix(client);
  } finally {
    await client?.close();
  }
}

async function main(): Promise<void> {
  try {
    if (process.argv.includes("--help")) {
      process.stdout
        .write(`Usage: paste-matrix [--adapter window-keystroke] [--report path] [--apps id,id] [--cases id,id] [--repetitions N] [--dry-run] [--simulate-failure-rate 0..1] [--help]

Windows hardware prerequisites: run from an interactive, unlocked Windows desktop (not a service/RDP-disconnected session) with PowerShell 5.1 STA, PowerShell 7 (pwsh, for the Win32 input and clipboard agent in tests/windows/app-roundtrip), .NET Windows Forms/System.Drawing, Notepad, VS Code CLI (code), Microsoft Word COM, Chrome, Edge, Firefox, and Playwright browser binaries installed. Permit foreground focus and clipboard access; turn off other clipboard managers for the run. Close unsaved fixtures/popups; the runner creates temporary documents and restores only faithfully representable clipboard formats. Keep --report under artifacts/ (default: artifacts/paste-window-keystroke.json). For collaboration runs, sign into Teams or Slack, choose the actual app and About-screen version, and verify each attempted paste, image pixels/dimensions and decoy draft manually. Only a complete hardware matrix can pass the gate; --dry-run exercises orchestration, not desktop integration.
Real runs start the desktop-e2e-tools test-only paste-interop CLI, which uses the Rust Windows clipboard, target adapter, and paste transaction service. --dry-run uses deterministic simulated target state and performs no Windows injection.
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
