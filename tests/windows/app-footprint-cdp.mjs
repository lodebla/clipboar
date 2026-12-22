#!/usr/bin/env node
/**
 * DevTools-protocol driver of the footprint job (tests/windows/app-footprint.ps1, WIN8). It drives
 * the Electron app (0.11.2) and the Tauri app the same way, through their shared renderer API
 * `window.clipboardDesktop`; the Electron app gets --remote-debugging-port on its command line, the
 * Tauri app's WebView2 the same switch through the HKLM AdditionalBrowserArguments policy.
 *
 *   node app-footprint-cdp.mjs <command> --port <port> --out <dir> --name <name> [options]
 *
 * Commands:
 *   setup    First run: the first-run page is loaded (--start-ms: the app process creation time,
 *            epoch ms, gives the time to that page), the profile is created plain (createProfile),
 *            the ready pipe appears, the onboarding is completed with pairing postponed
 *            (completeOnboarding), as electron-upgrade-cdp.mjs electron-setup does.
 *   seed     Imports --texts text clips and --images PNG image clips through importHistory (the
 *            app's own Settings import), then counts them back through queryHistory.
 *   tooltip  Opens the Tooltip --opens times with the real global shortcut (Ctrl+Shift+V through
 *            SendInput, app-roundtrip/win32-agent.ps1) over a Notepad window. Per open: ms from
 *            the key press to the first poll that sees a newly visible top-level window of --pid
 *            and Tooltip rows (.clipboard-item) in the Tooltip page. --shortcut replaces the
 *            default chord (agent syntax, e.g. ctrl+alt+t) for a profile with another shortcut.
 *   tag      Which renderer process holds which page (window): for each page in turn 128 MiB are
 *            filled in the page; the process of --pids whose private working set grew by at
 *            least 96 MiB is that page's renderer.
 * Writes <out>/cdp-<name>.json; exit 1 when the command could not run.
 * No dependencies: Node 22's fetch and WebSocket only.
 */
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { deflateSync } from "node:zlib";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string" }, out: { type: "string" }, name: { type: "string" }, "start-ms": { type: "string" },
    texts: { type: "string" }, images: { type: "string" }, opens: { type: "string" }, pid: { type: "string" },
    pids: { type: "string" }, agent: { type: "string" }, shortcut: { type: "string" },
  },
});
const command = positionals[0];
if (!command || !values.port || !values.out || !values.name) {
  throw new Error("Usage: app-footprint-cdp.mjs <setup|seed|tooltip|tag> --port <port> --out <dir> --name <name>");
}
const base = `http://127.0.0.1:${values.port}`;
const out = values.out;
const started = performance.now();
const report = { command, name: values.name, steps: [], error: null };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const elapsed = () => Math.round(performance.now() - started);
const TOOLTIP_SHORTCUT = values.shortcut ?? "ctrl+shift+v";
const TAG_BYTES = 128 * 1024 * 1024;

function step(name, detail = {}) {
  const entry = { name, atMs: elapsed(), ...detail };
  report.steps.push(entry);
  console.log(`FOOTPRINT_STEP ${JSON.stringify(entry)}`);
}

async function targets() {
  const response = await fetch(`${base}/json/list`);
  return (await response.json()).filter((target) => target.type === "page" && !target.url.startsWith("devtools://"));
}

async function waitFor(what, probe, timeoutMs, intervalMs = 200) {
  const deadline = performance.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
    await sleep(intervalMs);
  }
}

class Page {
  static async open(target) {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error(`CDP socket failed for ${target.url}`)), { once: true });
    });
    return new Page(socket, target.url);
  }

  constructor(socket, url) {
    this.socket = socket;
    this.url = url;
    this.nextId = 0;
    this.pending = new Map();
    this.isClosed = false;
    const { promise, resolve } = Promise.withResolvers();
    this.closed = promise;
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    // A window that closes drops its socket: fail the calls in flight instead of leaving them pending.
    socket.addEventListener("close", () => {
      this.isClosed = true;
      for (const waiter of this.pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`CDP socket closed for ${url}`));
      }
      this.pending.clear();
      resolve();
    });
  }

  send(method, params = {}, timeoutMs = 60_000) {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`CDP socket closed for ${this.url}`));
    const id = ++this.nextId;
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`${method} on ${this.url} got no answer in ${timeoutMs} ms`));
    }, timeoutMs);
    this.pending.set(id, { resolve, reject, timer });
    this.socket.send(JSON.stringify({ id, method, params }));
    return promise;
  }

  async evaluate(expression, timeoutMs) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }

  close() { this.socket.close(); }
}

function appPipes() {
  return readdirSync("\\\\.\\pipe\\").filter((name) => name.startsWith("clipboard-manager-"));
}

// ------------------------------------------------------------------ window.clipboardDesktop

let apiPages = [];
/**
 * Connects to every page exposing window.clipboardDesktop. With `required`, waits until one of
 * them also answers that method (called without arguments, so a read-only one) and puts it first:
 * each window reaches only the commands its capability allows.
 */
async function connectApi(required = null, timeoutMs = 60_000) {
  await waitFor("the DevTools endpoint", () => targets(), 60_000);
  const what = required ? `a page answering ${required} within ${timeoutMs / 1000} s` : "a page exposing window.clipboardDesktop";
  apiPages = await waitFor(what, async () => {
    const found = [];
    const listed = [];
    let answering = null;
    for (const target of await targets()) {
      listed.push(target.url);
      if (/first-run|ocr/.test(target.url)) continue;
      let page;
      try {
        page = await Page.open(target);
        if (!(await page.evaluate("typeof window.clipboardDesktop?.queryHistory === 'function'", 10_000))) {
          page.close();
          continue;
        }
        found.push(page);
        if (required && !answering) {
          try {
            await page.evaluate(`window.clipboardDesktop.${required}()`, 10_000);
            answering = page;
          } catch { /* not allowed in this window */ }
        }
      } catch {
        page?.close();
      }
    }
    if (found.length && (!required || answering)) return required ? [answering, ...found.filter((page) => page !== answering)] : found;
    for (const page of found) page.close();
    throw new Error(`pages listed: ${listed.join(", ") || "none"}`);
  }, timeoutMs);
  report.apiPages = apiPages.map((page) => page.url);
  step("API pages", { pages: report.apiPages, ...(required ? { answering: required } : {}) });
}

async function api(method, ...args) {
  const errors = [];
  for (const page of apiPages) {
    try {
      return await page.evaluate(`window.clipboardDesktop.${method}(...${JSON.stringify(args)})`);
    } catch (error) {
      errors.push(`${page.url}: ${error.message.split("\n")[0]}`);
    }
  }
  throw new Error(`${method} failed on every page: ${errors.join(" | ")}`);
}

const FILTERS = { date: "all", pin: "all", source: "all", language: "", app: "", format: "" };
let queryToken = 0;
async function countItems() {
  const byType = {};
  let total = 0;
  for (let offset = 0; ; offset += 100) {
    queryToken += 1;
    const page = await api("queryHistory", {
      clientId: "app-footprint", token: queryToken, query: "", category: "all", filters: FILTERS, offset, limit: 100,
    });
    if (!page.success) throw new Error(`queryHistory: ${page.error ?? JSON.stringify(page)}`);
    for (const item of page.items) {
      byType[item.type] = (byType[item.type] ?? 0) + 1;
      total += 1;
    }
    if (!page.hasMore) return { total, byType };
  }
}

// ------------------------------------------------------------------ setup

async function setup() {
  const startMs = Number(values["start-ms"]);
  if (!Number.isFinite(startMs)) throw new Error("setup needs --start-ms (the app process creation time, epoch ms)");
  await waitFor("the DevTools endpoint", () => targets(), 60_000, 50);
  report.browser = await (await fetch(`${base}/json/version`)).json();
  if (appPipes().length) throw new Error(`An app pipe exists before the first run: ${appPipes().join(", ")}`);
  // Loaded = the first-run document is complete and its setup API is installed.
  let setupPage = null;
  await waitFor("the first-run page loaded", async () => {
    if (!setupPage || setupPage.isClosed) {
      const target = (await targets()).find((candidate) => candidate.url.includes("first-run"));
      if (!target) return null;
      setupPage = await Page.open(target);
    }
    return setupPage.evaluate("document.readyState === 'complete' && typeof window.clipboardDesktop?.createProfile === 'function'", 5_000);
  }, 60_000, 50);
  report.firstRunLoadedAtMs = Date.now();
  report.firstRunMsFromProcessStart = report.firstRunLoadedAtMs - startMs;
  report.firstRunUrl = setupPage.url;
  step("first-run page loaded", { msFromProcessStart: report.firstRunMsFromProcessStart, url: setupPage.url });
  // createProfile is the last setup action; Electron may close the first-run window before the
  // reply reaches DevTools (see electron-upgrade-cdp.mjs): a closed socket then means success.
  let created;
  try {
    created = await setupPage.evaluate(`window.clipboardDesktop.createProfile(${JSON.stringify({ mode: "plain" })})`);
  } catch (error) {
    await Promise.race([setupPage.closed, sleep(5_000)]);
    if (!setupPage.isClosed) throw new Error(`createProfile failed: ${error.message}`);
    step("first-run window closed while createProfile was in flight", { error: error.message });
  }
  if (created !== undefined) {
    step("createProfile", { result: created });
    if (!created?.success) throw new Error(`createProfile failed: ${JSON.stringify(created)}`);
  }
  setupPage.close();
  const pipe = await waitFor("the app pipe", () => appPipes()[0], 60_000, 50);
  report.pipeAtMs = Date.now();
  step("ready: app pipe listed", { pipe });
  // The Tauri app opens its Settings window (the onboarding) after its runtime has started, so
  // after the pipe: the Armory and Tooltip pages listed before it may not read the onboarding.
  await connectApi("getOnboardingState", 30_000);
  const crypto = await api("getCryptoStatus");
  const before = await api("getOnboardingState");
  if (crypto?.mode !== "plain" || crypto?.locked !== false || before?.active !== true) {
    throw new Error(`Setup not confirmed: want a plain unlocked profile with onboarding pending, got crypto ${JSON.stringify(crypto)}, onboarding ${JSON.stringify(before)}`);
  }
  await api("completeOnboarding", "postponed");
  const after = await api("getOnboardingState");
  step("onboarding completed (pairing postponed)", { before, after });
  if (after?.active !== false) throw new Error(`Onboarding still active after completeOnboarding: ${JSON.stringify(after)}`);
  report.items = await countItems();
}

// ------------------------------------------------------------------ seed

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A 1280x720 RGB PNG, distinct per index: a gradient with a coloured grid and a seeded noise band. */
function png(index) {
  const width = 1280;
  const height = 720;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let seed = 0x9e3779b9 ^ (index * 2654435761);
  const random = () => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return (seed >>> 0) & 0xff;
  };
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const at = row + 1 + x * 3;
      const grid = (Math.floor(x / (16 + index)) + Math.floor(y / (16 + index))) % 2 === 0;
      const noise = y > 300 && y < 340 ? random() : 0;
      raw[at] = (x * 255 / width + index * 11 + noise) & 0xff;
      raw[at + 1] = (y * 255 / height + (grid ? 64 : 0)) & 0xff;
      raw[at + 2] = ((x + y) * 128 / (width + height) + index * 7) & 0xff;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2; header[10] = 0; header[11] = 0; header[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const LOREM = "Clipboard history fixture text for the footprint measurement; every item is distinct. ";
function text(index) {
  // Lengths 60..2400 characters, every 50th a 6,000-character multi-line block.
  if (index % 50 === 49) {
    return [`WIN8 item ${index + 1}: multi-line block`, ...Array.from({ length: 80 }, (_, line) => `line ${line + 1} of item ${index + 1}: ${LOREM.slice(0, 60)}`)].join("\r\n");
  }
  const length = [60, 140, 300, 700, 2400][index % 5];
  return `WIN8 item ${index + 1}: ${LOREM.repeat(Math.ceil(length / LOREM.length))}`.slice(0, length);
}

async function seed() {
  const texts = Number(values.texts);
  const images = Number(values.images);
  if (!Number.isInteger(texts) || !Number.isInteger(images)) throw new Error("seed needs --texts and --images");
  await connectApi();
  report.before = await countItems();
  step("history before the import", report.before);
  // Interleaved: one image after every texts/images texts; the newest item first in neither app's
  // import order matters, timestamps decide the order (one minute apart, ending now).
  const items = [];
  const total = texts + images;
  const now = Date.now();
  let imageBytes = 0;
  for (let i = 0, t = 0, m = 0; i < total; i++) {
    const timestamp = now - (total - i) * 60_000;
    const wantImage = m < images && (t >= texts || (i + 1) % Math.max(1, Math.floor(total / images)) === 0);
    if (wantImage) {
      const bytes = png(m);
      imageBytes += bytes.length;
      // ocrText set: a history whose images were already recognised, so neither app starts OCR.
      items.push({ type: "image", content: `data:image/png;base64,${bytes.toString("base64")}`, timestamp, isPinned: false, source: "desktop", ocrText: `WIN8 image ${m + 1}` });
      m += 1;
    } else {
      items.push({ type: "text", content: text(t), timestamp, isPinned: false, source: "desktop" });
      t += 1;
    }
  }
  const json = JSON.stringify({ format: "clipboard-manager-history", version: 1, items });
  report.document = { items: items.length, texts: items.filter((item) => item.type === "text").length, images: items.filter((item) => item.type === "image").length, chars: json.length, pngBytes: imageBytes };
  step("import document", report.document);
  const page = apiPages[0];
  await page.evaluate("globalThis.__win8Seed = []; true");
  for (let offset = 0; offset < json.length; offset += 1_000_000) {
    await page.evaluate(`globalThis.__win8Seed.push(${JSON.stringify(json.slice(offset, offset + 1_000_000))}); true`);
  }
  const t0 = performance.now();
  report.import = await page.evaluate("window.clipboardDesktop.importHistory(globalThis.__win8Seed.join('')).finally(() => { globalThis.__win8Seed = null; })", 900_000);
  report.importMs = Math.round(performance.now() - t0);
  step("importHistory", { result: report.import, ms: report.importMs });
  report.after = await countItems();
  step("history after the import", report.after);
  const gainedTexts = (report.after.byType.text ?? 0) - (report.before.byType.text ?? 0);
  const gainedImages = (report.after.byType.image ?? 0) - (report.before.byType.image ?? 0);
  if (gainedTexts !== texts || gainedImages !== images) {
    throw new Error(`Imported ${gainedTexts} texts and ${gainedImages} images, wanted ${texts} and ${images} (import answered ${JSON.stringify(report.import)})`);
  }
}

// ------------------------------------------------------------------ Win32 agent (app-roundtrip)

class Agent {
  static async start(script) {
    const child = spawn("pwsh", ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File", script], { stdio: ["pipe", "pipe", "pipe"] });
    const agent = new Agent(child);
    await agent.ready;
    return agent;
  }

  constructor(child) {
    this.child = child;
    this.nextId = 0;
    this.pending = new Map();
    this.stderr = "";
    let buffer = "";
    const { promise, resolve: ready, reject } = Promise.withResolvers();
    this.ready = promise;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (data) => { this.stderr += data; });
    child.on("exit", (code) => {
      const error = new Error(`win32 agent exited (${code}): ${this.stderr.trim()}`);
      reject(error);
      for (const waiter of this.pending.values()) waiter.reject(error);
      this.pending.clear();
    });
    child.stdout.on("data", (data) => {
      buffer += data;
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { console.log(`agent output: ${line}`); continue; }
        if (message.ready) { ready(); continue; }
        const waiter = this.pending.get(message.id);
        if (!waiter) continue;
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(`${waiter.cmd}: ${message.error}`));
        else waiter.resolve(message.result);
      }
    });
  }

  call(cmd, args = {}) {
    const id = ++this.nextId;
    const { promise, resolve, reject } = Promise.withResolvers();
    this.pending.set(id, { resolve, reject, cmd });
    this.child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
    return promise;
  }

  async windows(pid) { return [].concat(await this.call("windows", { pid }) ?? []); }
  activate(hwnd) { return this.call("activate", { hwnd }); }
  keys(chord) { return this.call("keys", { chord }); }
  screenshot(path) { return this.call("screenshot", { path }).catch((error) => console.log(`screenshot failed: ${error.message}`)); }
  close() { this.child.stdin.end(); }
}

// ------------------------------------------------------------------ tooltip

/** The Tooltip renders in a shadow root: count its rows through every shadow root. */
const ROWS = `(() => {
  let rows = 0;
  const walk = (root) => {
    for (const element of root.querySelectorAll('*')) {
      if (element.matches('.clipboard-item')) rows += 1;
      if (element.shadowRoot) walk(element.shadowRoot);
    }
  };
  walk(document);
  return { rows, visibility: document.visibilityState, focused: document.hasFocus() };
})()`;

let tooltipPage = null;
async function tooltipView() {
  if (!tooltipPage || tooltipPage.isClosed) {
    const target = (await targets()).find((candidate) => /tooltip/i.test(candidate.url));
    if (!target) return null;
    tooltipPage = await Page.open(target);
    report.tooltipUrl = target.url;
  }
  return tooltipPage.evaluate(ROWS, 5_000);
}

const visibleOf = (windows) => windows.filter((window) => window.Visible && window.Width > 0 && window.Height > 0);

async function tooltip() {
  const pid = Number(values.pid);
  const opens = Number(values.opens);
  if (!Number.isInteger(pid) || !Number.isInteger(opens) || !values.agent) throw new Error("tooltip needs --pid, --opens and --agent");
  const agent = await Agent.start(values.agent);
  const file = join(out, "win8-target.txt");
  writeFileSync(file, "WIN8 Tooltip target\r\n");
  spawn("notepad.exe", [file], { detached: true, stdio: "ignore" }).unref();
  try {
    const notepad = await waitFor("the Notepad window", async () => visibleOf(await agent.windows(0)).find((window) => window.Title.includes("win8-target")), 20_000);
    report.target = notepad;
    report.opens = [];
    for (let index = 1; index <= opens; index++) {
      const activation = await agent.activate(notepad.Hwnd);
      if (!activation.Ok) throw new Error(`Could not bring Notepad to the foreground: ${JSON.stringify(activation)}`);
      await sleep(500);
      const before = new Set(visibleOf(await agent.windows(pid)).map((window) => window.Hwnd));
      const viewBefore = await tooltipView().catch((error) => ({ error: error.message }));
      const t0 = Date.now();
      await agent.keys(TOOLTIP_SHORTCUT);
      const keysMs = Date.now() - t0;
      let polls = 0;
      let shown = null;
      let last = null;
      while (Date.now() - t0 < 10_000) {
        polls += 1;
        const [windows, view] = await Promise.all([agent.windows(pid), tooltipView().catch((error) => ({ error: error.message }))]);
        const fresh = visibleOf(windows).filter((window) => !before.has(window.Hwnd));
        last = { fresh: fresh.map((window) => `${window.Hwnd} ${window.ClassName} '${window.Title}'`), view };
        if (fresh.length && view && view.rows > 0) {
          shown = { ms: Date.now() - t0, window: fresh[0], view };
          break;
        }
      }
      const pollMs = Math.round((Date.now() - t0) / polls);
      // Keyboard focus may follow the show: the first poll whose Tooltip page has focus (2 s at most).
      let focusedMs = shown?.view.focused ? shown.ms : null;
      while (shown && focusedMs === null && Date.now() - t0 < shown.ms + 2_000) {
        const view = await tooltipView().catch(() => null);
        if (view?.focused) focusedMs = Date.now() - t0;
      }
      const entry = { index, keysMs, polls, pollMs, viewBefore, ...(shown ? { ms: shown.ms, focusedMs, window: `${shown.window.Hwnd} ${shown.window.ClassName} '${shown.window.Title}' ${shown.window.Width}x${shown.window.Height}`, rows: shown.view.rows, visibility: shown.view.visibility, focused: shown.view.focused } : { error: "not shown with rows within 10 s", last }) };
      report.opens.push(entry);
      step(`tooltip open ${index}`, entry);
      if (index === 1) await agent.screenshot(join(out, `${values.name}-open-1.png`));
      if (!shown) throw new Error(`Tooltip open ${index}: no newly visible window of pid ${pid} with Tooltip rows within 10 s (last poll ${JSON.stringify(last)})`);
      await sleep(300);
      await agent.keys("escape");
      await waitFor("the Tooltip to hide", async () => !visibleOf(await agent.windows(pid)).some((window) => window.Hwnd === shown.window.Hwnd), 5_000, 100)
        .catch(async () => {
          // Escape went elsewhere (no keyboard focus): moving the focus back to Notepad hides it.
          await agent.activate(notepad.Hwnd);
          await waitFor("the Tooltip to hide after Notepad was activated", async () => !visibleOf(await agent.windows(pid)).some((window) => window.Hwnd === shown.window.Hwnd), 5_000, 100);
        });
      await sleep(1_500);
    }
  } finally {
    tooltipPage?.close();
    for (const window of visibleOf(await agent.windows(0).catch(() => [])).filter((candidate) => candidate.Title.includes("win8-target"))) {
      spawnSync("taskkill", ["/PID", String(window.Pid), "/F"]);
    }
    agent.close();
  }
}

// ------------------------------------------------------------------ tag

/** Private working set (bytes) of every process, from the same performance counter as the job. */
function privateWorkingSets() {
  const script = "Get-CimInstance Win32_PerfRawData_PerfProc_Process -Property IDProcess, WorkingSetPrivate | ForEach-Object { '{0}={1}' -f $_.IDProcess, $_.WorkingSetPrivate }";
  const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`performance counters: ${result.stderr || result.stdout}`);
  const map = new Map();
  for (const line of result.stdout.split(/\r?\n/)) {
    const [pid, bytes] = line.trim().split("=");
    if (pid && bytes) map.set(Number(pid), Number(bytes));
  }
  return map;
}

async function tag() {
  const pids = (values.pids ?? "").split(",").map(Number).filter((pid) => pid > 0);
  if (!pids.length) throw new Error("tag needs --pids");
  report.pages = [];
  let previous = privateWorkingSets();
  for (const target of await targets()) {
    const entry = { url: target.url, title: target.title };
    try {
      const page = await Page.open(target);
      try {
        await page.evaluate(`globalThis.__win8Tag = new Uint8Array(${TAG_BYTES}); globalThis.__win8Tag.fill(1); globalThis.__win8Tag.length`, 30_000);
      } finally {
        page.close();
      }
      await sleep(1_500);
      const now = privateWorkingSets();
      const deltas = pids.map((pid) => ({ pid, delta: (now.get(pid) ?? 0) - (previous.get(pid) ?? 0) })).sort((a, b) => b.delta - a.delta);
      entry.pid = deltas[0].delta >= TAG_BYTES * 0.75 ? deltas[0].pid : null;
      entry.deltaBytes = deltas[0].delta;
      entry.candidatePid = deltas[0].pid;
      previous = now;
    } catch (error) {
      entry.error = error.message;
    }
    report.pages.push(entry);
    step("page tagged", entry);
  }
}

try {
  if (command === "setup") await setup();
  else if (command === "seed") await seed();
  else if (command === "tooltip") await tooltip();
  else if (command === "tag") await tag();
  else throw new Error(`Unknown command ${command}`);
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  console.error(`FOOTPRINT_CDP_FAILED ${report.error}`);
  process.exitCode = 1;
} finally {
  for (const page of apiPages) page.close();
  writeFileSync(join(out, `cdp-${values.name}.json`), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit();
