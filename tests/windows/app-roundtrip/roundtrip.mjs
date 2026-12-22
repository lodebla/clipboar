#!/usr/bin/env node
/**
 * Windows round trip of the installed app (CI job `windows-app-roundtrip`, WIN4): text copied
 * in another program reaches the app's history, and an item chosen in the app is pasted into
 * another program and read back from it. Everything a user does goes through real Win32 input
 * (SendInput, see Win32Native.cs): the global shortcut, the arrow keys and Enter in the Tooltip,
 * Ctrl+A/Ctrl+C in Notepad, the right click on the tray icon. The WebView2 DevTools protocol only
 * reads what the app shows (history rows, selection, target label) and completes the first run.
 *
 *   node tests/windows/app-roundtrip/roundtrip.mjs <phase>
 *
 * Phases, one CI step each, sharing <out>/state.json:
 *   probe          session, foreground and SendInput behaviour on the runner, with Notepad
 *   install        silent install of the unsigned installer
 *   start          first start with DevTools opened by the WebView2 policy; first run completed
 *   copy           1a: text copied in Notepad is the newest history item
 *   paste          1b: an older item chosen in the Tooltip is pasted into Notepad, into an Edge
 *                  textarea and into a Firefox textarea; the text read back is identical
 *                  (non-ASCII, emoji, line break)
 *   shortcut-tray  1d: global shortcuts as real key input; tray icon present, its menu works
 *   image          1c: an image copied by another program is pasted into an Edge field and
 *                  read back pixel for pixel
 *   refusal        1e: the Tooltip's target is closed before Enter; the clip stays on the
 *                  clipboard, nothing reaches another window, and Windows holds the app's toast
 *   stop           stops the app and removes the policies
 *   summary        criteria table; fails unless every criterion passed
 *
 * Runs only on a disposable GitHub-hosted runner: it installs the app, sets machine-wide
 * WebView2 and Edge policies, and drives the interactive desktop.
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const phase = process.argv[2];
const PHASES = ["probe", "install", "start", "copy", "paste", "busy", "shortcut-tray", "image", "refusal", "stop", "summary"];
if (!PHASES.includes(phase)) throw new Error(`Usage: roundtrip.mjs <${PHASES.join("|")}>`);
if (!["summary"].includes(phase) && (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted")) {
  console.log(`::error::Refusing to run phase '${phase}' outside a GitHub-hosted runner: it installs the app, sets machine-wide policies and sends input to the desktop.`);
  process.exit(1);
}

const OUT = resolve(process.env.APP_ROUNDTRIP_OUT ?? join(process.env.RUNNER_TEMP ?? ".", "app-roundtrip"));
const SHOTS = join(OUT, "screenshots");
const LOGS = join(OUT, "logs");
mkdirSync(SHOTS, { recursive: true });
mkdirSync(LOGS, { recursive: true });
const STATE_FILE = join(OUT, "state.json");
const PRODUCT = "ClipBoard Manager";
const INSTALL_DIR = join(process.env.LOCALAPPDATA ?? "", PRODUCT);
// `mainBinaryName` in src-tauri/tauri.windows.conf.json; the WebView2 policy value is keyed by it.
const APP_EXE_NAME = "clipboar.exe";
const APP_EXE = join(INSTALL_DIR, APP_EXE_NAME);
const APP_DEVTOOLS = 9222;
const EDGE_DEVTOOLS = 9333;
const WEBVIEW_POLICY = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
const EDGE_POLICY = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge";
const EDGE_EXE = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find(existsSync);
const FIREFOX_EXE = ["C:\\Program Files\\Mozilla Firefox\\firefox.exe", "C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe"].find(existsSync);
const TOOLTIP_SHORTCUT = "ctrl+shift+v";
const ARMORY_SHORTCUT = "ctrl+shift+k";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : { criteria: {}, phases: {} };
const phaseLog = { startedAt: new Date().toISOString(), steps: [] };
state.phases[phase] = phaseLog;
const saveState = () => writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);

function step(name, detail = {}) {
  const entry = { phase, name, at: new Date().toISOString(), ...detail };
  phaseLog.steps.push(entry);
  console.log(`ROUNDTRIP ${JSON.stringify(entry)}`);
  return entry;
}

function criterion(id, verdict, evidence) {
  state.criteria[id] = { verdict, evidence, phase };
  console.log(`${verdict === "pass" ? "" : "::error::"}CRITERION ${id} ${verdict}: ${evidence}`);
}

function summary(lines) {
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`, { flag: "a" });
  for (const line of lines) console.log(line);
}

/** LF line breaks: Notepad returns CRLF (Edit) or CR (RichEdit); a textarea returns LF. */
const normalize = (text) => String(text ?? "").replace(/\r\n?/g, "\n");
const codepoints = (text) => Array.from(String(text ?? ""), (char) => `U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`).join(" ");
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const fromB64 = (text) => (text == null ? null : Buffer.from(text, "base64").toString("utf8"));

async function waitFor(what, probe, timeoutMs, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}${last ? `: ${last.message}` : ""}`);
    await sleep(intervalMs);
  }
}

/**
 * Polls the clipboard for up to timeoutMs: a busy clipboard (OpenClipboard failing while the app
 * reads its own change notification) or a read before the write is visible is "try again", not
 * a result. Returns the accepted read, or null, and every distinct raw read with its repeat count.
 */
async function readClipboardUntil(agent, accept, timeoutMs = 5_000, intervalMs = 150) {
  const reads = [];
  let lastKey;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value = null;
    let entry;
    try {
      value = await agent.clipboard();
      entry = { sequence: value.sequence, ownerPid: value.ownerPid, formats: value.formats, text: value.text };
    } catch (error) {
      entry = { error: error.message };
    }
    const key = JSON.stringify(entry);
    if (key === lastKey) reads.at(-1).count++;
    else reads.push({ ...entry, count: 1 });
    lastKey = key;
    if (value && accept(value)) return { value, reads };
    if (Date.now() > deadline) return { value: null, reads };
    await sleep(intervalMs);
  }
}

/**
 * Runs write (which puts something on the clipboard) and waits until accept passes on a read-back;
 * if it never does, runs write once more. Returns the accepted read (null if none) and, per
 * attempt, the writer's own result and every raw read.
 */
async function writeClipboardVerified(agent, write, accept, timeoutMs = 5_000) {
  const attempts = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const writer = await write(attempt);
    const { value, reads } = await readClipboardUntil(agent, accept, timeoutMs);
    attempts.push({ attempt, writer, reads });
    if (value) return { value, attempts };
  }
  return { value: null, attempts };
}

/** Exit code, stdout and stderr of a spawnSync result, for diagnostics. */
const spawnResult = (result) => ({ exit: result.status, signal: result.signal, stdout: result.stdout?.trim(), stderr: result.stderr?.trim(), error: result.error?.message });

// ------------------------------------------------------------------ Win32 agent

class Agent {
  static async start() {
    const child = spawn("pwsh", ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File", join(HERE, "win32-agent.ps1")], {
      stdio: ["pipe", "pipe", "pipe"],
    });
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
    child.stderr.on("data", (chunk) => { this.stderr += chunk; });
    child.on("exit", (code) => {
      const error = new Error(`win32 agent exited (${code}): ${this.stderr.trim()}`);
      this.exited = error;
      reject(error);
      for (const waiter of this.pending.values()) waiter.reject(error);
      this.pending.clear();
    });
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          console.log(`agent output: ${line}`);
          continue;
        }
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
    if (this.exited) return Promise.reject(this.exited);
    const id = ++this.nextId;
    const { promise, resolve: done, reject } = Promise.withResolvers();
    this.pending.set(id, { resolve: done, reject, cmd });
    this.child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
    return promise;
  }

  close() { this.child.stdin.end(); }

  session() { return this.call("session"); }
  foreground() { return this.call("foreground"); }
  async windows(pid) { return [].concat(await this.call("windows", { pid }) ?? []); }
  activate(hwnd) { return this.call("activate", { hwnd }); }
  /** Stops every thread of `pid` for `ms`; the agent resumes it after `ms` on its own. */
  suspend(pid, ms) { return this.call("suspend", { pid, ms }); }
  keys(chord) { return this.call("keys", { chord }); }
  type(text) { return this.call("type", { textB64: b64(text) }); }
  click(x, y, button = "left") { return this.call("click", { x, y, button }); }
  close_(hwnd) { return this.call("close", { hwnd }); }
  async text(hwnd) {
    const result = await this.call("gettext", { hwnd });
    return { edit: result.edit, text: fromB64(result.textB64) };
  }
  async clipboard() {
    const result = await this.call("clipboard");
    return { ...result, text: fromB64(result.textB64 ?? null), textB64: undefined };
  }
  async screenshot(name) {
    try {
      const result = await this.call("screenshot", { path: join(SHOTS, `${phase}-${name}.png`) });
      console.log(`screenshot: ${result.path}`);
    } catch (error) {
      console.log(`screenshot ${name} failed: ${error.message}`);
    }
  }
}

// ------------------------------------------------------------------ DevTools protocol

async function cdpTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  return (await response.json()).filter((target) => target.type === "page");
}

class Page {
  static async open(target) {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((done, fail) => {
      socket.addEventListener("open", done, { once: true });
      socket.addEventListener("error", () => fail(new Error(`CDP socket failed for ${target.url}`)), { once: true });
    });
    return new Page(socket, target.url);
  }

  static async find(port, fragment, timeoutMs = 30_000) {
    const target = await waitFor(`a DevTools page matching ${fragment} on port ${port}`,
      async () => (await cdpTargets(port)).find((candidate) => candidate.url.includes(fragment)), timeoutMs);
    return Page.open(target);
  }

  constructor(socket, url) {
    this.socket = socket;
    this.url = url;
    this.nextId = 0;
    this.pending = new Map();
    /** Network requests seen since `watchNetwork` (the app's Tauri IPC goes through them). */
    this.capture = [];
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method) {
        this.onEvent(message.method, message.params);
        return;
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    // A WebView or Edge that dies with a request outstanding must not hang the job.
    socket.addEventListener("close", () => {
      this.closed = true;
      for (const waiter of this.pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`DevTools connection to ${this.url} closed during ${waiter.method}`));
      }
      this.pending.clear();
    });
  }

  onEvent(method, params) {
    if (method === "Network.requestWillBeSent" && !params.request.url.startsWith("data:")) {
      this.capture.push({ requestId: params.requestId, url: params.request.url, method: params.request.method,
        body: params.request.postData?.slice(0, 600) ?? null, at: Date.now() });
      if (this.capture.length > 300) this.capture.shift();
    } else if (method === "Network.responseReceived") {
      const entry = this.capture.find((candidate) => candidate.requestId === params.requestId);
      if (entry) entry.status = params.response.status;
    } else if (method === "Network.loadingFinished") {
      const entry = this.capture.find((candidate) => candidate.requestId === params.requestId);
      if (entry) entry.finished = true;
    }
  }

  async watchNetwork() {
    await this.send("Network.enable", { maxPostDataSize: 4096 });
  }

  /** Captured requests other than history queries and thumbnails, with their response bodies. */
  async network() {
    const entries = this.capture.filter((entry) => !/query|thumbnail|preview|icon/i.test(entry.url)).slice(-40);
    for (const entry of entries) {
      if (!entry.finished || entry.reply !== undefined) continue;
      try {
        const { body, base64Encoded } = await this.send("Network.getResponseBody", { requestId: entry.requestId });
        entry.reply = (base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body).slice(0, 1200);
      } catch (error) {
        entry.reply = `<${error.message}>`;
      }
    }
    return entries.map(({ requestId, ...entry }) => entry);
  }

  /** Every request has a deadline: a page that stops answering fails the step, not the job timeout. */
  send(method, params = {}, timeoutMs = 15_000) {
    if (this.closed) return Promise.reject(new Error(`DevTools connection to ${this.url} is closed (${method})`));
    const id = ++this.nextId;
    const { promise, resolve: done, reject } = Promise.withResolvers();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`DevTools ${method} on ${this.url} got no answer in ${timeoutMs} ms`));
    }, timeoutMs);
    this.pending.set(id, { resolve: done, reject, timer, method });
    this.socket.send(JSON.stringify({ id, method, params }));
    return promise;
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }

  async screenshot(name) {
    try {
      const { data } = await Promise.race([
        this.send("Page.captureScreenshot", { format: "png" }),
        sleep(5_000).then(() => { throw new Error("timed out"); }),
      ]);
      writeFileSync(join(SHOTS, `${phase}-${name}.png`), Buffer.from(data, "base64"));
    } catch (error) {
      console.log(`page screenshot ${name} failed: ${error.message}`);
    }
  }

  close() { this.socket.close(); }
}

/** Deep query helper injected into the app's pages: the Tooltip renders in a shadow root. */
const DEEP = `const deepAll = (selector) => {
  const found = [];
  const walk = (root) => {
    for (const element of root.querySelectorAll('*')) {
      if (element.matches(selector)) found.push(element);
      if (element.shadowRoot) walk(element.shadowRoot);
    }
  };
  walk(document);
  return found;
};`;

async function tooltipView(page) {
  return page.evaluate(`(() => {
    ${DEEP}
    const status = deepAll('[data-testid="tooltip-target-status"]')[0];
    const feedback = deepAll('[data-testid="tooltip-feedback"]')[0];
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    return {
      visibility: document.visibilityState,
      focused: document.hasFocus(),
      targetState: status ? status.getAttribute('data-state') : null,
      targetLabel: status ? status.innerText.trim() : null,
      targetTitle: status ? status.getAttribute('title') : null,
      feedback: feedback ? feedback.innerText.trim() : null,
      active: active ? (active.tagName + (active.getAttribute('role') ? '[role=' + active.getAttribute('role') + ']' : '') + (active.className ? '.' + String(active.className).split(' ').join('.') : '')) : null,
      rows: deepAll('.clipboard-item').map((row) => ({
        text: row.innerText,
        selected: row.getAttribute('aria-selected'),
        image: !!row.querySelector('img') || /image|immagine/i.test(row.className + ' ' + (row.getAttribute('aria-label') || '')),
        cls: String(row.className),
        imageSrc: (row.querySelector('img') || {}).src ? row.querySelector('img').src.slice(0, 40) : null,
        // Thumbnail identity: natural size and mean colour (null if the canvas is tainted).
        thumb: (() => {
          const img = row.querySelector('img');
          if (!img || !img.complete || !img.naturalWidth) return null;
          let mean = null;
          try {
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
            const context = canvas.getContext('2d');
            context.drawImage(img, 0, 0);
            const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
            const sum = [0, 0, 0];
            for (let i = 0; i < data.length; i += 4) { sum[0] += data[i]; sum[1] += data[i + 1]; sum[2] += data[i + 2]; }
            const n = data.length / 4;
            mean = sum.map((value) => Math.round(value / n));
          } catch (error) { mean = null; }
          return { width: img.naturalWidth, height: img.naturalHeight, mean };
        })(),
      })),
    };
  })()`);
}

// ------------------------------------------------------------------ app and helpers

function appPid() {
  if (!state.app?.pid) throw new Error("The app was not started (no pid in state)");
  return state.app.pid;
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function assertAppAlive() {
  const pid = appPid();
  if (!processAlive(pid)) throw new Error(`The app process ${pid} is no longer running`);
}

function reg(args) {
  const result = spawnSync("reg", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`reg ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

/** Visible top-level app windows (pid of the app process). */
async function appWindows(agent) {
  return (await agent.windows(appPid())).filter((window) => window.Visible);
}

async function overlayWindow(agent) {
  return (await appWindows(agent)).find((window) => window.Title === PRODUCT && window.Width > 0);
}

/** Starts a program and returns its first visible top-level window whose title contains `title`. */
async function windowByTitle(agent, title, timeoutMs = 20_000) {
  return waitFor(`a visible window titled *${title}*`, async () => (await agent.windows(0)).find((window) => window.Title.includes(title)), timeoutMs, 200);
}

async function startNotepad(agent, name, text) {
  const file = join(OUT, `${name}.txt`);
  // UTF-8 with BOM, CRLF: what Notepad itself writes.
  writeFileSync(file, `\uFEFF${text.replace(/\n/g, "\r\n")}`, "utf8");
  const child = spawn("notepad.exe", [file], { detached: true, stdio: "ignore" });
  child.unref();
  const window = await windowByTitle(agent, `${name}.txt`);
  step(`notepad ${name} window`, { spawnedPid: child.pid, window });
  return window;
}

function kill(pid) {
  spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8" });
}

async function activate(agent, window, label) {
  const result = await agent.activate(window.Hwnd);
  step(`activate ${label}`, { result });
  if (!result.Ok) throw new Error(`Could not bring ${label} (${window.Hwnd}) to the foreground: ${JSON.stringify(result)}`);
  return result;
}

/** Real Ctrl+Shift+V with `target` in the foreground; returns the Tooltip page once it is shown and ready. */
async function openTooltip(agent, page, target, label) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await activate(agent, target, label);
    const before = await agent.foreground();
    await agent.keys(TOOLTIP_SHORTCUT);
    let overlay;
    try {
      overlay = await waitFor("the Tooltip window", () => overlayWindow(agent), 5_000);
    } catch (error) {
      step("tooltip did not appear", { attempt, before, error: error.message, appWindows: await agent.windows(appPid()) });
      await agent.screenshot(`tooltip-missing-${attempt}`);
      continue;
    }
    const view = await waitFor("Tooltip rows and target status", async () => {
      const current = await tooltipView(page);
      return current.targetState && current.rows.length ? current : null;
    }, 5_000).catch(async () => tooltipView(page));
    // The app shows the window before Windows gives it focus: arrow keys sent earlier would go
    // to the target. The Tooltip HWND must be the foreground window and its page must hold focus
    // (document.hasFocus() is true only in the focused panel, so this also names the panel).
    const focus = await waitFor("the Tooltip HWND in the foreground with a focused page", async () => {
      const [fg, current] = [await agent.foreground(), await tooltipView(page)];
      return fg.Hwnd === overlay.Hwnd && current.focused && current.visibility === "visible" ? { fg, active: current.active } : null;
    }, 3_000).catch(() => null);
    const foreground = await agent.foreground();
    step("tooltip shown", { attempt, shortcut: TOOLTIP_SHORTCUT, foregroundBefore: before, foregroundAfter: foreground, overlay, focus, view: { ...view, rows: view.rows.slice(0, 5) } });
    if (!focus) {
      step("tooltip shown without keyboard focus", { attempt, overlay, foreground });
      await agent.screenshot(`tooltip-unfocused-${attempt}`);
      await agent.keys("escape");
      await sleep(1_000);
      continue;
    }
    if (view.targetState === "connected") return { overlay, view, foregroundBefore: before, foregroundAfter: foreground };
    // Direct paste still warming up: Enter would only copy. Close and reopen.
    await agent.keys("escape");
    await sleep(2_000);
  }
  throw new Error(`The Tooltip did not open connected to ${label} after 4 attempts`);
}

/** Moves the Tooltip selection with real arrow keys to the first row matching `wanted`, then presses Enter. */
async function chooseAndConfirm(agent, page, wanted, description, beforeEnter) {
  const view = await tooltipView(page);
  const index = view.rows.findIndex(wanted);
  if (index < 0) throw new Error(`No Tooltip row is ${description}: ${JSON.stringify(view.rows.map((row) => row.text.slice(0, 80)))}`);
  for (let press = 0; press <= index; press += 1) {
    await agent.keys("down");
    await sleep(120);
  }
  const selected = await waitFor("the chosen row selected", async () => {
    const current = await tooltipView(page);
    const row = current.rows.findIndex((candidate) => candidate.selected === "true");
    return row === index ? { row, text: current.rows[row].text, identity: current.rows[row], active: current.active, focused: current.focused } : null;
  }, 3_000).catch(async () => {
    const current = await tooltipView(page);
    return { row: current.rows.findIndex((candidate) => candidate.selected === "true"), active: current.active, rows: current.rows };
  });
  step("row selected with the arrow keys", { wanted: description, wantedIndex: index, arrowDowns: index + 1, selected });
  if (selected.row !== index) throw new Error(`Arrow keys selected row ${selected.row}, wanted ${index} (${description})`);
  // The selected row itself, re-read just before Enter, must be the intended item (not the decoy).
  if (!wanted(selected.identity)) throw new Error(`The selected row is not ${description}: ${JSON.stringify(selected.identity)}`);
  await agent.screenshot(`selected-${index}`);
  await beforeEnter?.();
  await agent.keys("enter");
  return { index, selected };
}

async function waitOverlayHidden(agent) {
  return waitFor("the Tooltip to hide", async () => !(await overlayWindow(agent)), 5_000).catch(() => false);
}

// ------------------------------------------------------------------ phases

async function probe(agent) {
  const session = await agent.session();
  step("session", session);
  const text = "probe àèìòù € 🦊\nseconda riga";
  const window = await startNotepad(agent, "probe", "");
  try {
    const children = [].concat(await agent.call("children", { hwnd: window.Hwnd }) ?? []);
    step("notepad children", { classes: children.map((child) => child.ClassName) });
    await activate(agent, window, "Notepad (probe)");
    await agent.type(text);
    const typed = await waitFor("typed text in Notepad", async () => {
      const value = await agent.text(window.Hwnd);
      return normalize(value.text) === text ? value : null;
    }, 5_000).catch(async () => agent.text(window.Hwnd));
    const typedOk = normalize(typed.text) === text;
    step("SendInput unicode typing read back with WM_GETTEXT", { ok: typedOk, edit: typed.edit, read: typed.text, codepoints: codepoints(typed.text) });
    const copied = await writeClipboardVerified(agent, async (attempt) => {
      if (attempt > 1) await activate(agent, window, "Notepad (probe)");
      await agent.keys("ctrl+a");
      await agent.keys("ctrl+c");
      return "SendInput Ctrl+A, Ctrl+C";
    }, (value) => normalize(value.text) === text);
    const clip = copied.value ?? copied.attempts.at(-1).reads.at(-1);
    const copyOk = Boolean(copied.value);
    step("SendInput Ctrl+A, Ctrl+C read back from the clipboard", { ok: copyOk, clipboard: clip, attempts: copied.attempts });
    await agent.screenshot("notepad");
    state.probe = { session, notepadEdit: typed.edit?.ClassName, typedOk, copyOk };
    summary([
      "### Windows app round trip (WIN4)", "",
      "| Runner probe | Result |", "| --- | --- |",
      `| Session / input desktop / apartment / elevated | ${session.sessionId} / ${session.inputDesktop} / ${session.apartment} / ${session.elevated} |`,
      `| Screen / work area | ${session.screen} / ${session.workingArea} |`,
      `| Notepad edit control | \`${typed.edit?.ClassName}\` (${window.ClassName}) |`,
      `| SendInput Unicode typing → WM_GETTEXT | ${typedOk ? "identical" : `**differs**: ${codepoints(typed.text)}`} |`,
      `| SendInput Ctrl+A, Ctrl+C → clipboard | ${copyOk ? "identical" : "**differs**"} (owner pid ${clip.ownerPid}, formats ${clip.formats?.join(", ")}) |`,
      "",
    ]);
    if (!typedOk || !copyOk) throw new Error("The runner desktop does not accept SendInput or clipboard use as needed: see the probe steps");
  } finally {
    kill(window.Pid);
  }
}

function install() {
  const dir = process.env.APP_ROUNDTRIP_INSTALLER_DIR ?? "installer";
  const installers = readdirSync(dir).filter((name) => name.endsWith("-setup.exe"));
  if (installers.length !== 1) throw new Error(`Expected one *-setup.exe in ${dir}, found ${installers.length}`);
  const installer = resolve(dir, installers[0]);
  const sha256 = createHash("sha256").update(readFileSync(installer)).digest("hex");
  const started = Date.now();
  const result = spawnSync(installer, ["/S"], { encoding: "utf8", timeout: 300_000 });
  step("silent install", { installer, sha256, exit: result.status, seconds: (Date.now() - started) / 1000 });
  if (result.status !== 0) throw new Error(`Installer exited with ${result.status}`);
  if (!existsSync(APP_EXE)) throw new Error(`${APP_EXE} missing after install`);
  state.install = { installer: installers[0], sha256, exe: APP_EXE };
  summary([`Installed app under test: \`${installers[0]}\` (SHA-256 \`${sha256}\`), the unsigned release installer built by \`windows-installer\` in this run, silently installed to \`${INSTALL_DIR}\`.`, ""]);
}

async function start(agent) {
  // Elevated runner processes: WebView2 ignores WEBVIEW2_* variables but honours this policy.
  reg(["add", WEBVIEW_POLICY, "/v", APP_EXE_NAME, "/t", "REG_SZ", "/d", `--remote-debugging-port=${APP_DEVTOOLS}`, "/f"]);
  for (const [name, value] of [["HideFirstRunExperience", "1"], ["DefaultBrowserSettingEnabled", "0"], ["BrowserSignin", "0"]]) {
    reg(["add", EDGE_POLICY, "/v", name, "/t", "REG_DWORD", "/d", value, "/f"]);
  }
  const stdout = openSync(join(LOGS, "app.stdout.txt"), "a");
  const stderr = openSync(join(LOGS, "app.stderr.txt"), "a");
  const child = spawn(APP_EXE, [], { cwd: INSTALL_DIR, detached: true, stdio: ["ignore", stdout, stderr] });
  child.unref();
  state.app = { pid: child.pid, startedAt: Date.now() };
  saveState();
  step("app started", { pid: child.pid, exe: APP_EXE });
  const firstRun = spawnSync(process.execPath, [join(HERE, "..", "first-run-cdp.mjs"), "--port", String(APP_DEVTOOLS), "--out", SHOTS], {
    encoding: "utf8", timeout: 240_000,
  });
  console.log(firstRun.stdout);
  console.log(firstRun.stderr);
  if (firstRun.status !== 0) throw new Error(`first-run-cdp.mjs exited with ${firstRun.status}`);
  assertAppAlive();
  // Onboarding leaves Settings open; close it as a user would.
  const settings = await waitFor("the Settings window", async () => (await appWindows(agent)).find((window) => window.Title.includes("Impostazioni")), 10_000).catch(() => null);
  if (settings) {
    await agent.close_(settings.Hwnd);
    await waitFor("Settings to close", async () => !(await appWindows(agent)).some((window) => window.Title.includes("Impostazioni")), 5_000);
  }
  const pages = await cdpTargets(APP_DEVTOOLS);
  step("app windows after the first run", { settingsClosed: Boolean(settings), windows: await agent.windows(appPid()), pages: pages.map((page) => page.url) });
  if (!pages.some((page) => page.url.includes("tooltip.html"))) throw new Error("No Tooltip page in the DevTools list");
  await agent.screenshot("ready");
}

async function copy(agent) {
  assertAppAlive();
  const marker = `WIN4-${Date.now().toString(36)}`;
  const textA = `${marker} copia àèìòù € 🦊\nseconda riga, fine`;
  const textB = `${marker} newest plain`;
  state.texts = { marker, textA, textB };
  const page = await Page.find(APP_DEVTOOLS, "tooltip.html");
  const source = await startNotepad(agent, `source-${marker}`, textA);
  state.windows = { source };
  const results = [];
  try {
    for (const [label, text] of [["A (non-ASCII, emoji, line break)", textA], ["B (plain)", textB]]) {
      await activate(agent, source, "Notepad (source)");
      if (text === textB) {
        await agent.keys("ctrl+a");
        await agent.type(textB);
      }
      const copied = await writeClipboardVerified(agent, async (attempt) => {
        if (attempt > 1) await activate(agent, source, "Notepad (source)");
        await agent.keys("ctrl+a");
        await agent.keys("ctrl+c");
        return "SendInput Ctrl+A, Ctrl+C";
      }, (value) => normalize(value.text) === text);
      if (!copied.value) throw new Error(`Copy of ${label} not on the clipboard after ${copied.attempts.length} Ctrl+C attempts: ${JSON.stringify(copied.attempts)}`);
      const clip = copied.value;
      step(`copied ${label} in Notepad with Ctrl+C`, { ownerPid: clip.ownerPid, notepadPid: source.Pid, formats: clip.formats, sequence: clip.sequence, attempts: copied.attempts.length });
      const firstLine = text.split("\n")[0];
      // The Tooltip page stays loaded while hidden: its history list shows the capture.
      const hidden = await waitFor(`${label} as the newest row of the hidden Tooltip page`, async () => {
        const view = await tooltipView(page);
        return view.rows[0]?.text.includes(firstLine) ? view : null;
      }, 10_000).catch(async () => tooltipView(page));
      step(`history while the Tooltip is hidden`, { newest: hidden.rows[0]?.text, rows: hidden.rows.slice(0, 3).map((row) => row.text) });
      const opened = await openTooltip(agent, page, source, "Notepad (source)");
      const newest = opened.view.rows[0]?.text ?? "";
      const ok = newest.includes(firstLine);
      await agent.screenshot(`tooltip-after-copy-${results.length + 1}`);
      await agent.keys("escape");
      await waitOverlayHidden(agent);
      results.push({ label, ok, newest, rows: opened.view.rows.slice(0, 3).map((row) => row.text) });
      step(`newest Tooltip row after copying ${label}`, { ok, newest });
    }
  } finally {
    page.close();
  }
  const ok = results.every((result) => result.ok);
  criterion("1a", ok ? "pass" : "fail", results.map((result) => `${result.label}: newest row ${JSON.stringify(result.newest.replace(/\s+/g, " ").slice(0, 90))}`).join("; "));
  if (!ok) throw new Error("Copied text is not the newest history item");
}

async function startEdgeTarget(agent) {
  if (!EDGE_EXE) throw new Error("Microsoft Edge is not installed on this runner");
  const html = join(OUT, "edge-target.html");
  writeFileSync(html, `<!doctype html><html><head><meta charset="utf-8"><title>WIN4 paste target</title></head>
<body><textarea id="text" rows="6" cols="60"></textarea>
<div id="image" contenteditable="true" style="min-height:120px;border:1px solid #888"></div>
<script>
window.__pasted = null;
document.querySelector('#image').addEventListener('paste', async (event) => {
  const types = Array.from(event.clipboardData.types);
  const file = Array.from(event.clipboardData.items).find((item) => item.type.startsWith('image/'))?.getAsFile();
  event.preventDefault();
  if (!file) { window.__pasted = { types, error: 'no image in the paste event' }; return; }
  const bitmap = await createImageBitmap(file);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext('2d');
  context.drawImage(bitmap, 0, 0);
  const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
  const digest = await crypto.subtle.digest('SHA-256', pixels);
  window.__pasted = { types, mime: file.type, bytes: file.size, width: bitmap.width, height: bitmap.height,
    sha256: Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join(''),
    head: Array.from(pixels.slice(0, 16)), pixels: Array.from(pixels) };
});
</script></body></html>`, "utf8");
  const profile = join(OUT, "..", "app-roundtrip-edge-profile");
  const child = spawn(EDGE_EXE, [`--remote-debugging-port=${EDGE_DEVTOOLS}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--disable-features=msEdgeFRE", "--new-window", `file:///${html.replace(/\\/g, "/")}`], { detached: true, stdio: "ignore" });
  child.unref();
  state.edge = { pid: child.pid };
  const window = await windowByTitle(agent, "WIN4 paste target", 30_000);
  const page = await Page.find(EDGE_DEVTOOLS, "edge-target.html");
  step("Edge target window", { window, url: page.url });
  return { window, page };
}

/** A fresh Firefox profile that opens the given page without first-run, default-browser or update prompts. */
const FIREFOX_PREFS = {
  "browser.aboutwelcome.enabled": false,
  "browser.shell.checkDefaultBrowser": false,
  "browser.startup.homepage_override.mstone": "ignore",
  "startup.homepage_welcome_url": "",
  "startup.homepage_welcome_url.additional": "",
  "browser.startup.firstrunSkipsHomepage": true,
  "datareporting.policy.dataSubmissionPolicyBypassNotification": true,
  "toolkit.telemetry.reportingpolicy.firstRun": false,
  "datareporting.policy.firstRunURL": "",
  "browser.startup.page": 0,
  "app.update.auto": false,
  "browser.sessionstore.resume_from_crash": false,
};

/**
 * The runner image's Firefox release (the browser users run, not Playwright's build). Firefox has
 * no DevTools protocol to read the page, so the textarea posts its value to a local server on
 * every input event; `read()` returns the last value posted.
 */
async function startFirefoxTarget(agent) {
  if (!FIREFOX_EXE) throw new Error("Firefox is not installed on this runner");
  let value = "";
  const server = createServer((request, response) => {
    if (request.method === "POST") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => { value = body; response.writeHead(204).end(); });
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(`<!doctype html><html><head><meta charset="utf-8"><title>WIN13 Firefox paste target</title></head>
<body><textarea id="text" rows="6" cols="60" autofocus></textarea>
<script>
const text = document.querySelector('#text');
text.addEventListener('input', () => fetch('/value', { method: 'POST', body: text.value }));
</script></body></html>`);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const profile = join(OUT, "..", "app-roundtrip-firefox-profile");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "user.js"), Object.entries(FIREFOX_PREFS).map(([name, pref]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(pref)});`).join("\n"), "utf8");
  const url = `http://127.0.0.1:${server.address().port}/`;
  // The launcher process may hand over to the browser process and exit: the window's pid is the one to kill.
  spawn(FIREFOX_EXE, ["-no-remote", "-profile", profile, "-new-window", url], { detached: true, stdio: "ignore" }).unref();
  try {
    const window = await windowByTitle(agent, "WIN13 Firefox paste target", 60_000);
    state.firefox = { pid: window.Pid };
    saveState();
    step("Firefox target window", { exe: FIREFOX_EXE, window, url });
    return { window, read: () => value, close: () => { kill(window.Pid); server.close(); } };
  } catch (error) {
    server.close();
    throw error;
  }
}

/**
 * Puts a decoy text on the clipboard from another process and waits until it is there and in the
 * history: at Enter the clipboard must not already hold the payload, so a paste that reads back
 * the payload can only come from the app staging the chosen item.
 */
async function putDecoyText(agent, tooltipPage, decoy) {
  const script = `Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(decoy)}')))`;
  const written = await writeClipboardVerified(agent, () => spawnResult(spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-STA", "-Command", script], { encoding: "utf8", timeout: 60_000 })),
    (value) => value.text === decoy);
  if (!written.value) throw new Error(`Decoy text ${JSON.stringify(decoy)} not on the clipboard after ${written.attempts.length} writes: ${JSON.stringify(written.attempts)}`);
  const clip = written.value;
  const row = await waitFor("the decoy as the newest history row", async () => {
    const view = await tooltipView(tooltipPage);
    return view.rows[0]?.text.includes(decoy) ? view.rows[0].text : null;
  }, 10_000).catch(() => null);
  step("decoy text on the clipboard", { decoy, sequence: clip.sequence, formats: clip.formats, attempts: written.attempts, newestRow: row });
  if (!row) throw new Error(`The decoy ${JSON.stringify(decoy)} did not become the newest history row: ${JSON.stringify((await tooltipView(tooltipPage)).rows.slice(0, 3).map((candidate) => candidate.text))}`);
  return { decoy, verified: true, newestRow: row };
}

async function pasteInto(agent, tooltipPage, target, label, text, read, decoyText, beforeEnter) {
  await tooltipPage.watchNetwork();
  const decoy = await putDecoyText(agent, tooltipPage, decoyText);
  const opened = await openTooltip(agent, tooltipPage, target, label);
  tooltipPage.capture.length = 0;
  const firstLine = text.split("\n")[0];
  const chosen = await chooseAndConfirm(agent, tooltipPage, (row) => row.text.includes(firstLine) && !row.text.includes(decoyText), `the row of ${JSON.stringify(firstLine)}`, beforeEnter);
  const hidden = await waitOverlayHidden(agent);
  let observed = "";
  try {
    observed = await waitFor(`the pasted text in ${label}`, async () => {
      const value = await read();
      observed = value;
      return normalize(value) === text ? value : null;
    }, 6_000);
  } catch { /* compared below */ }
  const decoyPasted = normalize(observed).includes(decoyText);
  const ok = normalize(observed) === text && !decoyPasted;
  const ipc = await tooltipPage.network();
  const clipboardAfter = await agent.clipboard();
  const foregroundAfter = await agent.foreground();
  await agent.screenshot(`pasted-${label.replace(/\W+/g, "-")}`);
  let manual = null;
  if (!ok) {
    // Control: the same target pasted by our own Ctrl+V. If this works, the app's injection failed.
    await activate(agent, target, `${label} (manual Ctrl+V control)`);
    await agent.keys("ctrl+v");
    await sleep(1_000);
    manual = await read();
  }
  step(`paste into ${label}`, {
    ok, decoy, decoyPasted, chosenIndex: chosen.index, chosenRow: chosen.selected.text, newestRow: opened.view.rows[0]?.text, targetLabel: opened.view.targetLabel, tooltipHidden: hidden,
    expected: text, read: observed, readCodepoints: codepoints(observed), clipboardAfter: clipboardAfter.text, foregroundAfter,
    ipc, manualCtrlVControl: manual,
  });
  const pasteReply = ipc.filter((entry) => /paste|confirm/i.test(`${entry.url} ${entry.body}`)).map((entry) => `${decodeURIComponent(entry.url.split("/").pop())} → ${entry.reply}`).join(" ");
  return { ok, label, chosenIndex: chosen.index, targetLabel: opened.view.targetLabel, observed, pasteReply, manual, decoyText, decoyPasted };
}

async function paste(agent) {
  assertAppAlive();
  const { textA, marker } = state.texts ?? {};
  if (!textA) throw new Error("The copy phase did not run: no texts in state");
  const tooltipPage = await Page.find(APP_DEVTOOLS, "tooltip.html");
  const results = [];
  try {
    const notepad = await startNotepad(agent, `target-${marker}`, "");
    try {
      results.push(await pasteInto(agent, tooltipPage, notepad, "Notepad", textA, async () => (await agent.text(notepad.Hwnd)).text, `DECOY-${marker} for Notepad`));
    } finally {
      kill(notepad.Pid);
    }
    const edge = await startEdgeTarget(agent);
    try {
      await activate(agent, edge.window, "Edge");
      await edge.page.evaluate("document.querySelector('#text').focus()");
      results.push(await pasteInto(agent, tooltipPage, edge.window, "Edge textarea", textA, () => edge.page.evaluate("document.querySelector('#text').value"), `DECOY-${marker} for Edge`));
      await edge.page.screenshot("edge-textarea");
    } finally {
      edge.page.close();
    }
    const firefox = await startFirefoxTarget(agent);
    try {
      results.push(await pasteInto(agent, tooltipPage, firefox.window, "Firefox textarea", textA, firefox.read, `DECOY-${marker} for Firefox`));
    } finally {
      firefox.close();
    }
  } finally {
    tooltipPage.close();
  }
  const ok = results.length === 3 && results.every((result) => result.ok);
  criterion("1b", ok ? "pass" : "fail", results.map((result) =>
    `${result.label} (decoy ${JSON.stringify(result.decoyText)} verified on the clipboard before choosing; target label ${JSON.stringify(result.targetLabel)}, row ${result.chosenIndex} chosen with ↓×${result.chosenIndex + 1} + Enter): ${result.ok ? "read back identical, no decoy" : `${result.decoyPasted ? "**the decoy was pasted**; " : ""}read back ${JSON.stringify(result.observed)}; app paste reply ${result.pasteReply || "none recorded"}; our own Ctrl+V into the same field then read ${JSON.stringify(result.manual)}`}`).join("; ")
    + `; text ${JSON.stringify(textA)}`);
  if (!ok) throw new Error("A pasted text was not read back identical");
}

const BUSY_TARGET_MS = 1_000;
/** How long the foreground must have stayed null: well past the old 300 ms cutoff, within 1 s. */
const BUSY_NULL_MIN_MS = 600;
/** When the user "moves on" in 1g, counted from Enter: after the cutoff, before the target resumes. */
const BUSY_LEAVE_AT_MS = 600;
// `<ms>`: the longest time the app saw a null foreground while it waited.
const ACTIVATION_PENDING = /^PASTE_TARGET_ACTIVATION_PENDING:(activated|refused):(\d+)\r?$/gm;

function appLogSince(appLog, start) {
  const log = existsSync(appLog) ? readFileSync(appLog).subarray(start).toString("utf8") : "";
  return { log, pending: [...log.matchAll(ACTIVATION_PENDING)].map((match) => ({ line: match[0].trim(), outcome: match[1], ms: Number(match[2]) })) };
}

/**
 * 1f: the target stops running just before Enter, as a busy app whose UI thread cannot take its
 * activation yet. The app must wait for that queued activation and paste into the target, not
 * refuse; its stderr line `PASTE_TARGET_ACTIVATION_PENDING` proves the foreground stayed null
 * well past the old 300 ms cutoff. 1g: the same busy target, but another window takes the
 * foreground while the app waits, as a user who moved on: the app must refuse, paste nowhere and
 * leave the clip on the clipboard. Both Notepads are killed from here, whatever the agent does.
 */
async function busy(agent) {
  assertAppAlive();
  const { textA, marker } = state.texts ?? {};
  if (!textA) throw new Error("The copy phase did not run: no texts in state");
  const appLog = join(LOGS, "app.stderr.txt");
  const tooltipPage = await Page.find(APP_DEVTOOLS, "tooltip.html");
  const suspend = async (window) => {
    step("target suspended just before Enter", { pid: window.Pid, ms: BUSY_TARGET_MS, reply: await agent.suspend(window.Pid, BUSY_TARGET_MS) });
  };
  let waited;
  let left;
  try {
    let logStart = existsSync(appLog) ? statSync(appLog).size : 0;
    const notepad = await startNotepad(agent, `busy-${marker}`, "");
    const busyDecoy = `DECOY-${marker} for busy Notepad`;
    let result;
    try {
      result = await pasteInto(agent, tooltipPage, notepad, "busy Notepad", textA, async () => (await agent.text(notepad.Hwnd)).text, busyDecoy, () => suspend(notepad));
    } finally {
      kill(notepad.Pid);
    }
    const busyLog = appLogSince(appLog, logStart);
    step("app log during 1f", busyLog);
    const pendingLong = busyLog.pending.some((entry) => entry.outcome === "activated" && entry.ms > BUSY_NULL_MIN_MS);
    waited = result.ok && pendingLong;
    criterion("1f", waited ? "pass" : "fail", `Notepad suspended for ${BUSY_TARGET_MS} ms just before Enter; `
      + `${result.ok ? "read back identical, no decoy" : `${result.decoyPasted ? "**the decoy was pasted**; " : ""}read back ${JSON.stringify(result.observed)}; app paste reply ${result.pasteReply || "none recorded"}; our own Ctrl+V then read ${JSON.stringify(result.manual)}`}; `
      + `app log (null foreground over ${BUSY_NULL_MIN_MS} ms required): ${busyLog.pending.length ? busyLog.pending.map((entry) => entry.line).join(", ") : "no pending activation recorded"}`);

    logStart = existsSync(appLog) ? statSync(appLog).size : 0;
    const target = await startNotepad(agent, `busy-left-${marker}`, "");
    const other = await startNotepad(agent, `busy-other-${marker}`, "");
    try {
      // 1g chooses the 1f decoy, already in the history, while the clipboard holds what 1f pasted:
      // the chosen item on the clipboard afterwards shows the app staged it. No new history row,
      // so the rows later phases choose stay in the Tooltip's view.
      await tooltipPage.watchNetwork();
      const clipboardBefore = await agent.clipboard();
      await openTooltip(agent, tooltipPage, target, "the left Notepad");
      tooltipPage.capture.length = 0;
      await chooseAndConfirm(agent, tooltipPage, (row) => row.text.includes(busyDecoy), `the row of ${JSON.stringify(busyDecoy)}`, () => suspend(target));
      const enterAt = Date.now();
      await sleep(BUSY_LEAVE_AT_MS);
      const moved = await agent.activate(other.Hwnd);
      step("the user moves to another window", { afterEnterMs: Date.now() - enterAt, result: moved });
      await sleep(2_500);
      const texts = { target: (await agent.text(target.Hwnd)).text, other: (await agent.text(other.Hwnd)).text };
      const clipboard = await agent.clipboard();
      const ipc = await tooltipPage.network();
      const reply = ipc.filter((entry) => /paste|confirm/i.test(`${entry.url} ${entry.body}`)).map((entry) => `${decodeURIComponent(entry.url.split("/").pop())} → ${entry.reply}`).join(" ");
      const leftLog = appLogSince(appLog, logStart);
      step("app log during 1g", { ...leftLog, clipboardBefore: clipboardBefore.text });
      await agent.screenshot("busy-left");
      const refusedLogged = leftLog.pending.some((entry) => entry.outcome === "refused");
      const staged = normalize(clipboard.text ?? "") === busyDecoy && normalize(clipboardBefore.text ?? "") !== busyDecoy;
      left = moved.Ok && texts.target === "" && texts.other === "" && staged && /reactivation-failed/.test(reply) && refusedLogged;
      criterion("1g", left ? "pass" : "fail", `left Notepad suspended for ${BUSY_TARGET_MS} ms just before Enter, another Notepad activated ${BUSY_LEAVE_AT_MS} ms after Enter (${moved.Ok ? moved.Method : "activation failed"}); `
        + `left read ${JSON.stringify(texts.target)}, other read ${JSON.stringify(texts.other)}; clipboard ${staged ? "changed to the chosen item" : `before ${JSON.stringify(clipboardBefore.text)}, after ${JSON.stringify(clipboard.text)}`}; `
        + `app paste reply ${reply || "none recorded"}; app log: ${leftLog.pending.map((entry) => entry.line).join(", ") || "no pending activation recorded"}`);
    } finally {
      kill(target.Pid);
      kill(other.Pid);
    }
  } finally {
    tooltipPage.close();
  }
  if (!waited || !left) throw new Error(`${waited ? "" : "1f failed. "}${left ? "" : "1g failed."}`.trim());
}

async function shortcutTray(agent) {
  assertAppAlive();
  const tooltipPage = await Page.find(APP_DEVTOOLS, "tooltip.html");
  const armoryPage = await Page.find(APP_DEVTOOLS, "armory.html", 5_000).catch(() => null);
  const notes = [];
  let shortcutsOk = false;
  let trayOk = false;
  const target = await startNotepad(agent, `shortcut-${Date.now().toString(36)}`, "shortcut target");
  try {
    if (!armoryPage) throw new Error("No DevTools page for armory.html: the panel check needs it");
    const panels = async () => {
      const read = (page) => page.evaluate("({ visibility: document.visibilityState, focused: document.hasFocus() })").catch((error) => ({ error: error.message }));
      return { tooltip: await read(tooltipPage), armory: await read(armoryPage) };
    };
    // Tooltip: Ctrl+Shift+V shows it on top of Notepad (openTooltip requires the Tooltip page to
    // hold keyboard focus in the foreground HWND); the Quick Armory page must not be focused.
    const opened = await openTooltip(agent, tooltipPage, target, "Notepad (shortcut)");
    const tooltipHwnd = opened.overlay.Hwnd;
    const afterV = await panels();
    const tooltipPanel = afterV.tooltip.focused === true && afterV.armory.focused !== true;
    const foregroundIsApp = opened.foregroundAfter.Pid === appPid();
    await agent.keys("escape");
    const tooltipHidden = await waitOverlayHidden(agent);
    // Quick Armory: Ctrl+Shift+K must show a different HWND whose page (armory.html) holds focus.
    await activate(agent, target, "Notepad (shortcut)");
    await agent.keys(ARMORY_SHORTCUT);
    const armory = await waitFor("the Quick Armory window", () => overlayWindow(agent), 5_000).catch(() => null);
    const afterK = await waitFor("the Quick Armory page focused", async () => {
      const state = await panels();
      return state.armory.focused === true && state.tooltip.focused !== true ? state : null;
    }, 3_000).catch(() => panels());
    const armoryPanel = Boolean(armory) && armory.Hwnd !== tooltipHwnd && afterK.armory.focused === true && afterK.tooltip.focused !== true;
    const armoryView = await armoryPage.evaluate("({ visibility: document.visibilityState, focused: document.hasFocus(), text: document.body.innerText.slice(0, 300) })");
    step("Quick Armory after Ctrl+Shift+K", { armory, tooltipHwnd, afterV, afterK, armoryView, foreground: await agent.foreground() });
    await agent.screenshot("armory");
    await agent.keys("escape");
    const armoryHidden = await waitOverlayHidden(agent);
    shortcutsOk = foregroundIsApp && tooltipPanel && tooltipHidden && armoryPanel && armoryHidden;
    notes.push(`Ctrl+Shift+V over Notepad: ${tooltipPanel ? "Tooltip panel" : "**not the Tooltip panel**"} shown (HWND ${tooltipHwnd}, ${opened.overlay.Width}x${opened.overlay.Height}, tooltip.html focused ${afterV.tooltip.focused}, armory.html focused ${afterV.armory.focused}), foreground pid ${opened.foregroundAfter.Pid} ${foregroundIsApp ? "= app" : "≠ app"}, target ${JSON.stringify(opened.view.targetLabel)}; Escape hid it: ${tooltipHidden}`);
    notes.push(`Ctrl+Shift+K: ${armory ? `${armoryPanel ? "Quick Armory panel" : "**not the Quick Armory panel**"} shown (HWND ${armory.Hwnd}, ${armory.Width}x${armory.Height}, armory.html focused ${afterK.armory.focused}, tooltip.html focused ${afterK.tooltip.focused})` : "**no panel shown**"}; Escape hid it: ${armoryHidden}`);
    criterion("1d-shortcut", shortcutsOk ? "pass" : "fail", notes.join("; "));

    // Tray: the shell knows the icon (Shell_NotifyIconGetRect), and a right click opens its menu.
    const windows = await agent.windows(appPid());
    const icons = [];
    for (const window of windows) {
      for (let id = 0; id <= 16; id += 1) {
        const rect = await agent.call("notifyrect", { hwnd: window.Hwnd, id });
        if (rect.ok) icons.push({ window, id, rect });
      }
    }
    const settings = (await agent.call("notifysettings")).filter((entry) => entry.executablePath.toLowerCase().endsWith(`\\${APP_EXE_NAME}`));
    step("tray icon lookup", { icons, notifyIconSettings: settings, appWindows: windows.map((window) => `${window.Hwnd} ${window.ClassName} ${JSON.stringify(window.Title)}`) });
    if (icons.length !== 1) {
      notes.push(`Shell_NotifyIconGetRect found ${icons.length} icons for the app windows`);
      criterion("1d-tray", "fail", notes.slice(2).join("; ") || "no tray icon");
      return;
    }
    let icon = icons[0];
    const screen = (await agent.session()).workingArea;
    // A new icon starts hidden in the overflow, where Shell_NotifyIconGetRect returns the
    // chevron (run 47634225714: a right click there opened nothing). Promote it as Settings >
    // Taskbar would, then wait until UI Automation shows the icon itself as a button in the
    // taskbar's notification area (overflow icons are not in that tree), and click that button.
    const initialRect = icon.rect;
    const promoted = await agent.call("promote", { match: `\\${APP_EXE_NAME}` });
    const visible = await waitFor("the app's icon visible in the notification area", async () => {
      const buttons = [].concat(await agent.call("trayicons", { match: PRODUCT }) ?? [])
        .filter((button) => !button.offscreen && button.right > button.left && button.bottom > button.top);
      // The tray tooltip reads "ClipBoard Manager — cattura …"; a taskbar window button would not.
      return buttons.find((button) => button.name.startsWith(`${PRODUCT} —`)) ?? null;
    }, 15_000).catch(() => null);
    const rect = await agent.call("notifyrect", { hwnd: icon.window.Hwnd, id: icon.id });
    await agent.screenshot("tray-promoted");
    step("tray icon after promotion", { promoted, initialRect, rect, screen, visible, uia: [].concat(await agent.call("trayicons", { match: "" }) ?? []).slice(0, 30) });
    if (!visible) {
      criterion("1d-tray", "fail", `icon not promoted: after setting NotifyIconSettings IsPromoted=1 (${JSON.stringify(promoted)}) no "${PRODUCT}" button appeared in the taskbar notification area within 15 s (Shell_NotifyIconGetRect ${JSON.stringify(rect)})`);
      return;
    }
    if (!rect.ok) notes.push(`Shell_NotifyIconGetRect after promotion failed: ${JSON.stringify(rect)}`);
    icon = { ...icon, rect, route: `promoted (IsPromoted=1 ${JSON.stringify(promoted)}), UIA button ${JSON.stringify(visible.name)}` };
    const x = Math.round((visible.left + visible.right) / 2);
    const y = Math.round((visible.top + visible.bottom) / 2);
    await agent.click(x, y, "right");
    const menu = await waitFor("the tray menu", async () => (await agent.windows(appPid())).find((window) => window.Visible && window.ClassName === "#32768"), 5_000).catch(() => null);
    const items = menu ? await agent.call("menuitems", { hwnd: menu.Hwnd }) : [];
    await agent.screenshot("tray-menu");
    step("tray menu after a right click on the icon", { at: { x, y }, menu, items });
    const open = items.find((item) => item.text.includes("Apri Tooltip"));
    let tooltipFromTray = false;
    let trayPanels = null;
    let trayOverlay = null;
    if (open?.hasRect) {
      await agent.click(Math.round((open.left + open.right) / 2), Math.round((open.top + open.bottom) / 2), "left");
      trayOverlay = await waitFor("the Tooltip opened from the tray", () => overlayWindow(agent), 5_000).catch(() => null);
      trayPanels = await waitFor("the Tooltip page shown and the Quick Armory page not focused", async () => {
        const state = await panels();
        return state.tooltip.visibility === "visible" && state.armory.focused !== true ? state : null;
      }, 3_000).catch(() => panels());
      // The shown HWND must be the Tooltip's (the one Ctrl+Shift+V opened), not the Quick Armory.
      tooltipFromTray = Boolean(trayOverlay) && trayOverlay.Hwnd === tooltipHwnd && trayPanels.armory.focused !== true;
      step("Tooltip from the tray menu", { trayOverlay, tooltipHwnd, trayPanels });
      await agent.screenshot("tooltip-from-tray");
      await agent.keys("escape");
      await waitOverlayHidden(agent);
    } else if (menu) {
      await agent.keys("escape");
    }
    trayOk = Boolean(menu) && tooltipFromTray;
    criterion("1d-tray", trayOk ? "pass" : "fail",
      `icon (hwnd ${icon.window.Hwnd} class ${icon.window.ClassName}, uID ${icon.id}) ${icon.route} at ${JSON.stringify({ left: visible.left, top: visible.top, right: visible.right, bottom: visible.bottom })}; right click at (${x},${y}) → menu ${menu ? `${menu.ClassName} of pid ${menu.Pid} (app) [${items.map((item) => item.text).filter(Boolean).join(" | ")}]` : "**not shown**"}; "Apri Tooltip" → ${trayOverlay ? `HWND ${trayOverlay.Hwnd} ${trayOverlay.Hwnd === tooltipHwnd ? "= Tooltip" : "**≠ Tooltip " + tooltipHwnd + "**"}, armory.html focused ${trayPanels?.armory.focused}` : "**no panel shown**"}${notes.length > 2 ? `; ${notes.slice(2).join("; ")}` : ""}`);
  } finally {
    kill(target.Pid);
    tooltipPage.close();
    armoryPage?.close();
  }
  if (!shortcutsOk || !trayOk) throw new Error("Global shortcut or tray check failed");
}

/** The pixels Edge must receive: 48x32, opaque, every pixel distinct (the copy makes (0, 0) transparent). */
const IMAGE = { width: 48, height: 32, pixel: (x, y) => [(x * 5) % 256, (y * 7) % 256, (x * 3 + y * 11) % 256, 255] };

function expectedImageSha() {
  const bytes = new Uint8Array(IMAGE.width * IMAGE.height * 4);
  for (let y = 0; y < IMAGE.height; y += 1) {
    for (let x = 0; x < IMAGE.width; x += 1) bytes.set(IMAGE.pixel(x, y), (y * IMAGE.width + x) * 4);
  }
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** The decoy other program's image: portrait, one colour, so neither size nor pixels match IMAGE. */
const DECOY_IMAGE = { width: 32, height: 48, color: [200, 30, 90] };
const near = (a, b) => a.every((value, index) => Math.abs(value - b[index]) <= 30);
const isDecoyThumb = (thumb) => Boolean(thumb) && (thumb.mean ? near(thumb.mean, DECOY_IMAGE.color) : thumb.height > thumb.width);
const isSourceThumb = (thumb) => Boolean(thumb) && !isDecoyThumb(thumb) && (thumb.mean ? true : thumb.width > thumb.height);

/** Puts the decoy image on the clipboard from one process and reads it back from another. */
async function putDecoyImage(agent, tooltipPage) {
  const imagesBefore = (await tooltipView(tooltipPage)).rows.filter((row) => row.image).length;
  const [r, g, b] = DECOY_IMAGE.color;
  const write = `Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$bitmap = [Drawing.Bitmap]::new(${DECOY_IMAGE.width}, ${DECOY_IMAGE.height}, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
$graphics = [Drawing.Graphics]::FromImage($bitmap); $graphics.Clear([Drawing.Color]::FromArgb(255, ${r}, ${g}, ${b})); $graphics.Dispose()
[Windows.Forms.Clipboard]::SetImage($bitmap)`;
  const read = `Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$image = [Windows.Forms.Clipboard]::GetImage()
if ($null -eq $image) { Write-Output 'none'; exit }
$pixel = ([Drawing.Bitmap]$image).GetPixel([int]($image.Width / 2), [int]($image.Height / 2))
Write-Output "$($image.Width) $($image.Height) $($pixel.R) $($pixel.G) $($pixel.B)"`;
  const expectedSeen = `${DECOY_IMAGE.width} ${DECOY_IMAGE.height} ${r} ${g} ${b}`;
  // The read-back runs in a third process; a busy clipboard or a read before the write is visible
  // is retried for up to 5 s, then the writer runs once more.
  const attempts = [];
  let seen = "";
  for (let attempt = 1; attempt <= 2 && seen !== expectedSeen; attempt++) {
    const writer = spawnResult(spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-STA", "-Command", write], { encoding: "utf8", timeout: 60_000 }));
    const reads = [];
    const deadline = Date.now() + 5_000;
    for (;;) {
      const reader = spawnResult(spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-STA", "-Command", read], { encoding: "utf8", timeout: 60_000 }));
      reads.push(reader);
      seen = reader.stdout ?? "";
      if (seen === expectedSeen || Date.now() > deadline) break;
      await sleep(200);
    }
    attempts.push({ attempt, writer, reads });
  }
  const verified = seen === expectedSeen;
  // Thumbnails may not load while the Tooltip is hidden: here the decoy shows as one more image
  // row; its identity is asserted on the open Tooltip before Enter.
  const row = await waitFor("the decoy image as a new newest history row", async () => {
    const view = await tooltipView(tooltipPage);
    return view.rows[0]?.image && view.rows.filter((candidate) => candidate.image).length > imagesBefore ? view.rows[0] : null;
  }, 15_000).catch(async () => (await tooltipView(tooltipPage)).rows[0]);
  step("decoy image on the clipboard", { attempts, readBack: seen, verified, imagesBefore, newestRow: row });
  if (!verified) throw new Error(`The decoy image is not on the clipboard after ${attempts.length} writes: ${JSON.stringify(attempts)}`);
  if (!row?.image) throw new Error(`The decoy image did not become the newest history row: ${JSON.stringify(row)}`);
  return { verified, readBack: seen };
}

async function image(agent) {
  assertAppAlive();
  const expected = expectedImageSha();
  // Another program (a separate PowerShell process) puts the image on the clipboard as the
  // registered "PNG" format only, with an alpha channel: pixel (0, 0) is transparent black. With
  // a bitmap format present the app reads that (no alpha), so an opaque CF_BITMAP copy never
  // staged an RGBA item: images with alpha failed to stage before 1ffc14c (clipboard.stage-failed).
  // CF_BITMAP carries no alpha, so the pasted pixels are the opaque IMAGE.
  const script = `Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$bitmap = [Drawing.Bitmap]::new(${IMAGE.width}, ${IMAGE.height}, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
for ($y = 0; $y -lt ${IMAGE.height}; $y++) { for ($x = 0; $x -lt ${IMAGE.width}; $x++) {
  $alpha = if ($x -eq 0 -and $y -eq 0) { 0 } else { 255 }
  $bitmap.SetPixel($x, $y, [Drawing.Color]::FromArgb($alpha, ($x * 5) % 256, ($y * 7) % 256, ($x * 3 + $y * 11) % 256)) } }
$bitmap.Save('${join(OUT, "source-image.png").replace(/'/g, "''")}', [Drawing.Imaging.ImageFormat]::Png)
$png = [IO.MemoryStream]::new()
$bitmap.Save($png, [Drawing.Imaging.ImageFormat]::Png)
$data = [Windows.Forms.DataObject]::new()
$data.SetData('PNG', $false, $png)
[Windows.Forms.Clipboard]::SetDataObject($data, $true)
Write-Output "copied by pid $PID"`;
  // Read back with the agent: a newer clipboard sequence holding formats, none of them a bitmap
  // (CF_BITMAP 2, CF_DIB 8, CF_DIBV5 17), so the app can only read the PNG with its alpha.
  const before = (await readClipboardUntil(agent, () => true)).value;
  const copied = await writeClipboardVerified(agent, () => spawnResult(spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-STA", "-Command", script], { encoding: "utf8", timeout: 60_000 })),
    (value) => value.sequence !== before?.sequence && (value.formats?.length ?? 0) > 0 && !["2", "8", "17"].some((format) => value.formats.includes(format)));
  const copier = copied.attempts.at(-1).writer;
  step("image copied by another process", { exit: copier.exit, output: copier.stdout, error: copier.stderr, clipboard: copied.value, attempts: copied.attempts, expectedSha256: expected.sha256 });
  if (!copied.value || copier.exit !== 0) throw new Error(`The image copier failed or its image is not on the clipboard after ${copied.attempts.length} writes: ${JSON.stringify(copied.attempts)}`);
  const tooltipPage = await Page.find(APP_DEVTOOLS, "tooltip.html");
  let result;
  try {
    const hidden = await waitFor("an image as the newest history row", async () => {
      const view = await tooltipView(tooltipPage);
      return view.rows[0]?.image ? view : null;
    }, 15_000).catch(async () => tooltipView(tooltipPage));
    step("newest history row after the image copy", { newest: hidden.rows[0] });
    if (!hidden.rows[0]?.image) {
      criterion("1c", "fail", `the copied image is not the newest history row: ${JSON.stringify(hidden.rows[0])}`);
      throw new Error("Image not captured");
    }
    // Decoy: the clipboard holds another image at Enter, so the source pixels can only come from
    // the app staging the chosen row.
    const decoy = await putDecoyImage(agent, tooltipPage);
    const edge = await startEdgeOrReuse(agent);
    try {
      await activate(agent, edge.window, "Edge");
      await edge.page.evaluate("window.__pasted = null; document.querySelector('#image').focus()");
      await tooltipPage.watchNetwork();
      const opened = await openTooltip(agent, tooltipPage, edge.window, "Edge (image field)");
      tooltipPage.capture.length = 0;
      const identities = await waitFor("thumbnails telling the decoy and the source apart", async () => {
        const view = await tooltipView(tooltipPage);
        const images = view.rows.filter((row) => row.image);
        return isDecoyThumb(images[0]?.thumb) && images.some((row) => isSourceThumb(row.thumb)) ? images.map((row) => row.thumb) : null;
      }, 5_000).catch(async () => { throw new Error(`Cannot tell the decoy row from the source row by thumbnail: ${JSON.stringify((await tooltipView(tooltipPage)).rows.filter((row) => row.image).map((row) => row.thumb))}`); });
      step("image rows on the open Tooltip", { identities, newest: opened.view.rows[0]?.text });
      const chosen = await chooseAndConfirm(agent, tooltipPage, (row) => row.image && isSourceThumb(row.thumb), "the source image (not the decoy)");
      const selected = chosen.index;
      await waitOverlayHidden(agent);
      const pasted = await waitFor("the image paste event in Edge", () => edge.page.evaluate("window.__pasted"), 6_000).catch(() => null);
      await edge.page.screenshot("edge-image");
      await agent.screenshot("image-pasted");
      let mismatch = null;
      if (pasted?.pixels) {
        for (let index = 0; index < pasted.pixels.length && index < expected.bytes.length; index += 1) {
          if (pasted.pixels[index] !== expected.bytes[index]) { mismatch = { byte: index, pixel: Math.floor(index / 4), got: pasted.pixels[index], want: expected.bytes[index] }; break; }
        }
      }
      const decoyPasted = Boolean(pasted) && pasted.width === DECOY_IMAGE.width && pasted.height === DECOY_IMAGE.height
        && near(pasted.head.slice(0, 3), DECOY_IMAGE.color);
      result = { selected, decoy, decoyPasted, pasted: pasted && { ...pasted, pixels: undefined }, mismatch, ipc: await tooltipPage.network(), clipboardAfter: await agent.clipboard() };
      step("image read back from Edge", result);
      const ok = !decoyPasted && pasted?.width === IMAGE.width && pasted?.height === IMAGE.height && pasted?.sha256 === expected.sha256;
      if (!ok) {
        // Control: our own Ctrl+V of whatever the app left on the clipboard into the same field.
        await activate(agent, edge.window, "Edge (manual Ctrl+V control)");
        await edge.page.evaluate("window.__pasted = null; document.querySelector('#image').focus()");
        await agent.keys("ctrl+v");
        const manual = await waitFor("the manual image paste", () => edge.page.evaluate("window.__pasted"), 3_000).catch(() => null);
        step("manual Ctrl+V control into the Edge image field", { manual: manual && { ...manual, pixels: undefined } });
      }
      criterion("1c", ok ? "pass" : "fail",
        `image ${IMAGE.width}x${IMAGE.height} copied by another process; then decoy ${DECOY_IMAGE.width}x${DECOY_IMAGE.height} rgb(${DECOY_IMAGE.color}) put on the clipboard (read back by a third process: ${JSON.stringify(decoy.readBack)}) → source row chosen by thumbnail with ↓×${selected + 1} + Enter → Edge paste event ${pasted ? `${decoyPasted ? "**the decoy was pasted**: " : ""}${pasted.mime} ${pasted.width}x${pasted.height}, RGBA SHA-256 ${pasted.sha256} ${ok ? "= source, not the decoy" : `≠ source ${expected.sha256}${mismatch ? `, first difference ${JSON.stringify(mismatch)}` : ""}`}` : "**not received**"}`);
      if (!ok) throw new Error("The pasted image differs from the copied one");
    } finally {
      edge.page.close();
    }
  } finally {
    tooltipPage.close();
  }
}

async function startEdgeOrReuse(agent) {
  const existing = (await agent.windows(0)).find((window) => window.Title.includes("WIN4 paste target"));
  if (!existing) return startEdgeTarget(agent);
  return { window: existing, page: await Page.find(EDGE_DEVTOOLS, "edge-target.html") };
}

/** AppUserModelID of the installed app's shortcut, under which the app raises its toasts. */
const APP_ID = JSON.parse(readFileSync(join(HERE, "..", "..", "..", "src-tauri", "tauri.conf.json"), "utf8")).identifier;
/** The sentence the app shows for a paste whose target is gone (`target-stale`, copied). */
const STALE_NOTICE = "La destinazione non è più disponibile: la clip è negli appunti, incolla con Ctrl+V.";

/**
 * The app's toasts Windows keeps in the notification centre, as their text lines. Windows
 * PowerShell, not pwsh: only it projects WinRT types. Text crosses the pipe as base64 UTF-8.
 */
function toastHistory() {
  const script = `$ErrorActionPreference = 'Stop'
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$toasts = @([Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory('${APP_ID}'))
$lines = @($toasts | ForEach-Object { @($_.Content.GetElementsByTagName('text') | ForEach-Object { $_.InnerText }) -join ' | ' })
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject @($lines) -Compress)))`;
  const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 60_000 });
  if (result.status !== 0) throw new Error(`Toast history read failed: ${JSON.stringify(spawnResult(result))}`);
  return [].concat(JSON.parse(fromB64(result.stdout.trim())) ?? []);
}

/**
 * The runner's settings that decide whether a toast banner is drawn: the notifier's own verdict
 * (`ToastNotifier.Setting`), the per-user and per-app registry switches, the policies, the quiet
 * hours / Focus Assist profile (WNF_SHEL_QUIETHOURS_ACTIVE_PROFILE_CHANGED: 0 off, 1 priority
 * only, 2 alarms only) and the shell host that draws banners. Read only, for the record.
 */
function notificationSettings() {
  const script = `$ErrorActionPreference = 'Continue'
function Values($path) {
  if (-not (Test-Path -LiteralPath $path)) { return 'absent' }
  $item = Get-ItemProperty -LiteralPath $path
  $values = [ordered]@{}
  foreach ($name in $item.PSObject.Properties.Name) { if ($name -notlike 'PS*') { $values[$name] = "$($item.$name)" } }
  $values
}
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$notifier = try { "$([Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${APP_ID}').Setting)" } catch { "error: $($_.Exception.Message)" }
$quietHours = try {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class RoundtripWnf {
  [DllImport("ntdll.dll")] static extern int NtQueryWnfStateData(ref ulong name, IntPtr type, IntPtr scope, out uint stamp, byte[] buffer, ref uint size);
  public static string Read(ulong name) {
    var buffer = new byte[16]; uint size = 16, stamp;
    int status = NtQueryWnfStateData(ref name, IntPtr.Zero, IntPtr.Zero, out stamp, buffer, ref size);
    return status != 0 ? "status 0x" + status.ToString("x8") : (size >= 4 ? BitConverter.ToUInt32(buffer, 0).ToString() : "empty");
  }
}
"@
  [RoundtripWnf]::Read([uint64]0x0D83063EA3BF1C75)
} catch { "error: $($_.Exception.Message)" }
$settings = [ordered]@{
  notifierSetting = $notifier
  quietHoursProfile = $quietHours
  pushNotifications = Values 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications'
  notificationSettings = Values 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings'
  appSettings = Values 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings\\${APP_ID}'
  userPolicy = Values 'HKCU:\\Software\\Policies\\Microsoft\\Windows\\CurrentVersion\\PushNotifications'
  machinePolicy = Values 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\CurrentVersion\\PushNotifications'
  explorerPolicy = Values 'HKCU:\\Software\\Policies\\Microsoft\\Windows\\Explorer'
  shellHosts = @(Get-Process -Name ShellExperienceHost, ShellHost -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Name)#$($_.Id) session $($_.SessionId)" })
}
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $settings -Depth 4 -Compress)))`;
  const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 60_000 });
  if (result.status !== 0) return { error: spawnResult(result) };
  try {
    return JSON.parse(fromB64(result.stdout.trim()));
  } catch (error) {
    return { error: String(error), output: spawnResult(result) };
  }
}

/** `after` without one occurrence of each entry of `before`: the toasts added in between. */
function addedToasts(before, after) {
  const remaining = [...before];
  return after.filter((text) => {
    const index = remaining.indexOf(text);
    if (index === -1) return true;
    remaining.splice(index, 1);
    return false;
  });
}

/**
 * 1e: a paste whose target is gone. The Tooltip opens over a Notepad window that is then closed
 * (WM_CLOSE, window destroyed) before Enter: deterministic, the app's check of the captured
 * window (IsWindow and its process) fails whatever the timing. A second, empty Notepad is next
 * in Z-order, the window Windows activates when the Tooltip hides. The foreground is sampled
 * from the hide until the refusal has settled and must be that Notepad throughout, so a Ctrl+V
 * sent anywhere (SendInput goes to the foreground) would show in its text. The app must leave
 * the chosen clip on the clipboard, send nothing, and raise a new toast with its sentence.
 */
async function refusal(agent) {
  assertAppAlive();
  const { textA, marker } = state.texts ?? {};
  if (!textA) throw new Error("The copy phase did not run: no texts in state");
  const firstLine = textA.split("\n")[0];
  const decoyText = `DECOY-${marker} for the closed target`;
  const tooltipPage = await Page.find(APP_DEVTOOLS, "tooltip.html");
  const bystander = await startNotepad(agent, `bystander-${marker}`, "");
  try {
    const target = await startNotepad(agent, `closed-${marker}`, "");
    await tooltipPage.watchNetwork();
    const decoy = await putDecoyText(agent, tooltipPage, decoyText);
    const toastsBefore = toastHistory();
    await activate(agent, bystander, "Notepad (bystander)");
    const opened = await openTooltip(agent, tooltipPage, target, "Notepad (to be closed)");
    tooltipPage.capture.length = 0;
    await agent.close_(target.Hwnd);
    const closed = await waitFor("the target window destroyed", async () => !(await agent.windows(0)).some((window) => window.Hwnd === target.Hwnd), 10_000).catch(() => false);
    const foregroundAtEnter = await agent.foreground();
    step("target closed under the open Tooltip", { target, closed, foregroundAtEnter, tooltip: opened.overlay, toastsBefore });
    if (!closed) throw new Error(`The target Notepad ${target.Hwnd} did not close`);
    if (foregroundAtEnter.Hwnd !== opened.overlay.Hwnd) throw new Error(`The Tooltip lost the foreground when the target closed: ${JSON.stringify(foregroundAtEnter)}`);
    const chosen = await chooseAndConfirm(agent, tooltipPage, (row) => row.text.includes(firstLine) && !row.text.includes(decoyText), `the row of ${JSON.stringify(firstLine)}`);
    const hidden = await waitOverlayHidden(agent);
    // Foreground from the hide until past the paste delay (the app waits 250 ms before Ctrl+V).
    const foregrounds = [];
    const sampleUntil = Date.now() + 2_000;
    while (Date.now() < sampleUntil) {
      const window = await agent.foreground();
      if (foregrounds.at(-1)?.Hwnd !== window.Hwnd) foregrounds.push({ Hwnd: window.Hwnd, Pid: window.Pid, ClassName: window.ClassName, Title: window.Title });
      await sleep(50);
    }
    const clipboard = await readClipboardUntil(agent, (value) => normalize(value.text) === textA);
    const toast = await waitFor("a new toast of the app with its sentence", () => {
      const added = addedToasts(toastsBefore, toastHistory());
      return added.some((text) => text.includes(STALE_NOTICE)) ? added : null;
    }, 10_000, 500).catch(() => null);
    await agent.screenshot("refusal-toast");
    const settings = notificationSettings();
    await sleep(1_500);
    await agent.screenshot("refusal-toast-later");
    const foregroundAfter = await agent.foreground();
    if (foregrounds.at(-1)?.Hwnd !== foregroundAfter.Hwnd) foregrounds.push({ Hwnd: foregroundAfter.Hwnd, Pid: foregroundAfter.Pid, ClassName: foregroundAfter.ClassName, Title: foregroundAfter.Title });
    // The refusal has settled and the toast was seen: the chosen clip must still be there.
    const clipboardAfter = await readClipboardUntil(agent, (value) => normalize(value.text) === textA, 3_000);
    const bystanderText = (await agent.text(bystander.Hwnd)).text;
    // No foreground window (0x0, during the switch) receives no keystroke.
    const strangers = foregrounds.filter((window) => window.Hwnd !== bystander.Hwnd && Number(window.Hwnd) !== 0);
    const ipc = await tooltipPage.network();
    const replies = ipc.filter((entry) => /paste/i.test(`${entry.url} ${entry.body}`)).map((entry) => entry.reply ?? "");
    // The command answers JSON text, which the IPC layer may encode once more as a JSON string.
    const parseReply = (text) => {
      try {
        const value = JSON.parse(text);
        return typeof value === "string" ? JSON.parse(value) : value;
      } catch {
        return null;
      }
    };
    const stale = replies.map(parseReply).some((reply) => reply?.status === "target-stale" && reply.copied === true && reply.injected === false);
    const checks = {
      "reply target-stale, copied, not injected": stale,
      "Tooltip hidden": hidden,
      "clip on the clipboard": Boolean(clipboard.value),
      "clip still on the clipboard once settled": Boolean(clipboardAfter.value),
      [`foreground only the bystander Notepad ${bystander.Hwnd}`]: strangers.length === 0,
      "bystander untouched": bystanderText === "",
      "new toast with the app's sentence": Boolean(toast),
    };
    step("paste into a closed target", { decoy, chosenRow: chosen.selected.text, hidden, clipboard: clipboard.value?.text ?? clipboard.reads, clipboardAfter: clipboardAfter.value?.text ?? clipboardAfter.reads, bystanderText, foregrounds, replies, toastsBefore, toastsAdded: toast, notificationSettings: settings, checks });
    const ok = Object.values(checks).every(Boolean);
    criterion("1e", ok ? "pass" : "fail",
      `Tooltip opened over Notepad ${target.Hwnd} (target label ${JSON.stringify(opened.view.targetLabel)}), Notepad closed (WM_CLOSE, window destroyed) before ↓×${chosen.index + 1} + Enter on the row of ${JSON.stringify(firstLine)} with decoy ${JSON.stringify(decoyText)} on the clipboard → `
      + `${Object.entries(checks).map(([name, passed]) => `${passed ? "" : "**not** "}${name}`).join("; ")}; app reply ${JSON.stringify(replies.join(" ").slice(0, 300))}; `
      + `foreground from the hide on ${JSON.stringify(foregrounds.map((window) => `${window.Hwnd} ${window.ClassName} "${window.Title}"`))}; bystander Notepad text ${JSON.stringify(bystanderText)}; clipboard once settled ${JSON.stringify(clipboardAfter.value?.text ?? clipboardAfter.reads)}; `
      + `toasts of ${APP_ID} added after Enter ${JSON.stringify(toast ?? addedToasts(toastsBefore, toastHistory()))} (before Enter ${toastsBefore.length}); notification settings ${JSON.stringify(settings)}`);
    if (!ok) throw new Error("A paste into a closed target was not reported, or it reached another window");
  } finally {
    kill(bystander.Pid);
    tooltipPage.close();
  }
}

async function stop() {
  if (state.edge?.pid) kill(state.edge.pid);
  if (state.firefox?.pid) kill(state.firefox.pid);
  const pid = state.app?.pid;
  const alive = pid ? processAlive(pid) : false;
  if (pid) kill(pid);
  for (const [key, value] of [[WEBVIEW_POLICY, APP_EXE_NAME]]) spawnSync("reg", ["delete", key, "/v", value, "/f"]);
  const stderr = existsSync(join(LOGS, "app.stderr.txt")) ? readFileSync(join(LOGS, "app.stderr.txt"), "utf8").trim() : "";
  step("app stopped", { pid, aliveAtStop: alive, stderr });
  state.app = { ...state.app, aliveAtStop: alive, stderr };
  summary([`App process ${pid} alive at the end of the run: ${alive}. App stderr: \`${stderr.replace(/\s+/g, " ") || "empty"}\``, ""]);
}

function report() {
  const rows = [
    ["1a", "Text copied in Notepad is the newest history item"],
    ["1b", "Chosen item pasted into Notepad, an Edge textarea and a Firefox textarea, read back identical"],
    ["1c", "Image copied by another program, chosen, pasted into Edge, pixels identical"],
    ["1d-shortcut", "Global shortcuts as real key input"],
    ["1d-tray", "Tray icon present, its menu opens the Tooltip"],
    ["1e", "Paste into a target closed before Enter: clip on the clipboard, nothing sent, Windows toast"],
    ["1f", "Paste into a target busy for 1 s from just before Enter: the app waits for it, pasted read back identical"],
    ["1g", "Paste into a busy target the user leaves for another window while the app waits: refused, nothing typed anywhere, clip on the clipboard"],
  ];
  const lines = ["#### Criteria (installed app)", "", "| Criterion | Check | Verdict | Evidence |", "| --- | --- | --- | --- |"];
  let failed = 0;
  for (const [id, check] of rows) {
    const result = state.criteria[id] ?? { verdict: "not run", evidence: "phase did not reach a verdict" };
    if (result.verdict !== "pass") failed += 1;
    lines.push(`| ${id} | ${check} | ${result.verdict === "pass" ? "pass" : `**${result.verdict}**`} | ${String(result.evidence).replace(/\|/g, "\\|").replace(/\n/g, "\\n")} |`);
  }
  summary([...lines, ""]);
  if (failed) process.exitCode = 1;
}

// ------------------------------------------------------------------ main

let agent;
try {
  if (["probe", "start", "copy", "paste", "busy", "shortcut-tray", "image", "refusal"].includes(phase)) agent = await Agent.start();
  switch (phase) {
    case "probe": await probe(agent); break;
    case "install": install(); break;
    case "start": await start(agent); break;
    case "copy": await copy(agent); break;
    case "paste": await paste(agent); break;
    case "busy": await busy(agent); break;
    case "shortcut-tray": await shortcutTray(agent); break;
    case "image": await image(agent); break;
    case "refusal": await refusal(agent); break;
    case "stop": await stop(); break;
    case "summary": report(); break;
  }
} catch (error) {
  phaseLog.error = error instanceof Error ? error.stack : String(error);
  console.log(`::error::Phase ${phase} failed: ${error instanceof Error ? error.message : error}`);
  if (agent) {
    await agent.screenshot("failure");
    try { step("windows at failure", { foreground: await agent.foreground(), app: state.app?.pid ? await agent.windows(state.app.pid) : null }); } catch { /* best effort */ }
  }
  process.exitCode = 1;
} finally {
  phaseLog.endedAt = new Date().toISOString();
  saveState();
  agent?.close();
}
process.exit();
