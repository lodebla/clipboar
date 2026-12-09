#!/usr/bin/env node
/**
 * Drives the Electron app (0.11.2) and the Tauri app through their renderer API,
 * `window.clipboardDesktop`, over the Chrome DevTools protocol, for the Electron upgrade job
 * (tests/windows/electron-upgrade.ps1). Both apps expose the same API names; every call goes
 * through the app's own IPC, never to its files.
 *
 * Electron is started with --remote-debugging-port; the Tauri app's WebView2 receives the port
 * through the machine-wide AdditionalBrowserArguments policy the job sets.
 *
 *   node electron-upgrade-cdp.mjs <command> --port <port> --out <dir> --name <name> [options]
 *
 * Commands:
 *   electron-setup  First run of Electron: Phase A through the setup window's API (plain, or
 *                   encrypted with --passphrase), ready pipe, Phase B completed (pairing postponed).
 *   create          Creates the recognisable data: text items copied to the system clipboard and
 *                   captured by the app, one pinned item, one Quick Slot, one snippet tag, changed
 *                   shared and desktop settings. Writes <out>/expected.json, then reads back.
 *   read            Reads crypto status, every item with its content, Quick Slots and settings.
 *                   --unlock with --passphrase unlocks a locked profile through the app.
 *                   --expect <file> compares with expected.json.
 * Options: --exe <path>: when no Settings page exposes the API, start that executable once (a
 * second instance opens Settings in both apps). --marker <text> goes into the first item.
 * Writes <out>/cdp-<name>.json; exit 1 when the command could not run.
 * No dependencies: Node 22's fetch and WebSocket only.
 */
import { execFileSync, spawn } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string" }, out: { type: "string" }, name: { type: "string" }, mode: { type: "string" },
    passphrase: { type: "string" }, exe: { type: "string" }, expect: { type: "string" }, unlock: { type: "boolean" },
    marker: { type: "string" },
  },
});
const command = positionals[0];
if (!command || !values.port || !values.out || !values.name) {
  throw new Error("Usage: electron-upgrade-cdp.mjs <electron-setup|create|read> --port <port> --out <dir> --name <name>");
}
const base = `http://127.0.0.1:${values.port}`;
const out = values.out;
const started = performance.now();
const report = { command, name: values.name, steps: [], error: null };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const elapsed = () => Math.round(performance.now() - started);

function step(name, detail = {}) {
  const entry = { name, atMs: elapsed(), ...detail };
  report.steps.push(entry);
  console.log(`UPGRADE_STEP ${JSON.stringify(entry)}`);
}

async function targets() {
  const response = await fetch(`${base}/json/list`);
  return (await response.json()).filter((target) => target.type === "page");
}

async function waitFor(what, probe, timeoutMs) {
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
    await sleep(200);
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
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    // A window that closes or navigates away drops its socket: fail the calls in flight instead of
    // leaving them pending (node would exit with an unsettled top-level await).
    socket.addEventListener("close", () => {
      this.isClosed = true;
      for (const waiter of this.pending.values()) waiter.reject(new Error(`CDP socket closed for ${url}`));
      this.pending.clear();
      resolve();
    });
  }

  send(method, params = {}) {
    // WebSocket.send on a closed socket drops the message silently: the call would never settle.
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`CDP socket closed for ${this.url}`));
    const id = ++this.nextId;
    const { promise, resolve, reject } = Promise.withResolvers();
    this.pending.set(id, { resolve, reject });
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
      // A hidden window may never produce a frame; do not let evidence block the flow.
      const { data } = await Promise.race([
        this.send("Page.captureScreenshot", { format: "png" }),
        sleep(5_000).then(() => { throw new Error("timed out"); }),
      ]);
      writeFileSync(join(out, `${name}.png`), Buffer.from(data, "base64"));
    } catch (error) {
      console.log(`screenshot ${name} failed: ${error.message}`);
    }
  }

  close() { this.socket.close(); }
}

function appPipes() {
  return readdirSync("\\\\.\\pipe\\").filter((name) => name.startsWith("clipboard-manager-"));
}

// Pages that expose the API, ranked: Tooltip, Settings, Armory, anything else.
function rank(url) {
  if (/tooltip/.test(url)) return 0;
  if (/settings|onboarding/.test(url)) return 1;
  if (/armory/.test(url)) return 2;
  return 3;
}

let apiPages = [];
async function findApiPages() {
  const found = [];
  for (const target of await targets()) {
    if (/first-run|ocr\.html/.test(target.url)) continue;
    let page;
    try {
      page = await Page.open(target);
      if (await page.evaluate("typeof window.clipboardDesktop?.queryHistory === 'function'")) found.push(page);
      else page.close();
    } catch {
      page?.close();
    }
  }
  return found.sort((a, b) => rank(a.url) - rank(b.url));
}

async function connectApi() {
  await waitFor("the DevTools endpoint", () => targets(), 60_000);
  const hasSettings = (pages) => pages.some((page) => rank(page.url) === 1);
  try {
    // With --exe, Settings is required (crypto and settings channels); without, any API page.
    apiPages = await waitFor("a page exposing window.clipboardDesktop", async () => {
      const pages = await findApiPages();
      if (pages.length && (!values.exe || hasSettings(pages))) return pages;
      for (const page of pages) page.close();
      return null;
    }, values.exe ? 10_000 : 30_000);
  } catch (error) {
    if (!values.exe) throw error;
    step("no Settings page: starting a second instance to open Settings", { exe: values.exe, reason: error.message });
    spawn(values.exe, [], { detached: true, stdio: "ignore" }).unref();
    apiPages = await waitFor("a Settings page exposing window.clipboardDesktop after the second instance", async () => {
      const pages = await findApiPages();
      if (hasSettings(pages)) return pages;
      for (const page of pages) page.close();
      return null;
    }, 45_000);
  }
  report.apiPages = apiPages.map((page) => page.url);
  step("API pages", { pages: report.apiPages });
}

/** Calls window.clipboardDesktop[method](...args) on the first page that answers. */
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

async function optional(method, ...args) {
  try { return await api(method, ...args); } catch (error) { return { error: error.message }; }
}

const FILTERS = { date: "all", pin: "all", source: "all", language: "", app: "", format: "" };
let queryToken = 0;
async function listItems() {
  const items = [];
  for (let offset = 0; ; offset += 100) {
    queryToken += 1;
    const page = await api("queryHistory", {
      clientId: "electron-upgrade", token: queryToken, query: "", category: "all", filters: FILTERS, offset, limit: 100,
    });
    if (!page.success) throw new Error(`queryHistory: ${page.error ?? JSON.stringify(page)}`);
    items.push(...page.items);
    if (!page.hasMore) return items;
  }
}

// The item's full text through getPayload. The list preview is never a substitute: a failed read is
// returned with its reason, and compare() fails on it.
async function payloadOf(id) {
  try {
    const response = await api("getPayload", id);
    if (response?.success && typeof response.payload?.content === "string") return { content: response.payload.content, error: null };
    return { content: null, error: `getPayload answered ${JSON.stringify(response)?.slice(0, 300)}` };
  } catch (error) {
    return { content: null, error: String(error?.message ?? error).split("\n")[0] };
  }
}

const pinnedOf = (item) => Boolean(item.isPinned ?? item.pinned);
const normalize = (text) => (text ?? "").replace(/\r\n/g, "\n");
const settingsOf = (response) => response?.settings ?? response;

// Electron attributes a copy to the clipboard owner's window, or to the foreground window when the owner
// is invisible, and ignores copies attributed to itself. Set-Clipboard's owner window is invisible and the
// app's own Settings window is in front on the runner, so copy from a visible foreground window, as a user
// copying from another app would, and keep it in front for a few watcher polls (750 ms cadence).
const COPY_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Namespace Win7 -Name Fg -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);'
$form = New-Object System.Windows.Forms.Form
$form.Text = 'WIN7 probe source'; $form.TopMost = $true; $form.Width = 360; $form.Height = 140; $form.StartPosition = 'CenterScreen'
$form.Show(); $form.Activate(); [void][Win7.Fg]::SetForegroundWindow($form.Handle); [System.Windows.Forms.Application]::DoEvents()
Set-Clipboard -Value $env:UPGRADE_CLIP
[uint32]$fgPid = 0; [void][Win7.Fg]::GetWindowThreadProcessId([Win7.Fg]::GetForegroundWindow(), [ref]$fgPid)
[Console]::Error.WriteLine("copy helper pid $PID; foreground window pid $fgPid")
$until = (Get-Date).AddMilliseconds(2500)
while ((Get-Date) -lt $until) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 50 }
$form.Close()
`;
function setClipboard(text) {
  execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", COPY_SCRIPT], {
    env: { ...process.env, UPGRADE_CLIP: text }, stdio: "inherit",
  });
}

async function electronSetup() {
  await waitFor("the DevTools endpoint", () => targets(), 60_000);
  if (appPipes().length) throw new Error(`An app pipe exists before the first run: ${appPipes().join(", ")}`);
  const target = await waitFor("the Electron first-run page", async () => (await targets()).find((t) => t.url.includes("first-run")), 60_000);
  const setup = await Page.open(target);
  report.firstRunUrl = target.url;
  await waitFor("the setup API", () => setup.evaluate("typeof window.clipboardDesktop?.createProfile === 'function'"), 20_000);
  await setup.screenshot("electron-first-run");
  let choice = { mode: "plain" };
  if (values.mode === "encrypted") {
    const recoveryKey = await setup.evaluate("window.clipboardDesktop.generateRecoveryKey()");
    report.recoveryKey = recoveryKey; // throwaway test profile on a disposable runner
    choice = { mode: "encrypted", passphrase: values.passphrase, recoveryConfirmation: recoveryKey };
  }
  // createProfile is the final setup action. On success Electron destroys the first-run window right
  // after answering the renderer (profile-setup-window.ts: setTimeout(finish("created"), 0)), often
  // before DevTools delivers the Runtime.evaluate result: the call in flight then fails with the
  // socket. That closure is the expected end of setup only once createProfile was sent; any earlier
  // closure fails above (generateRecoveryKey, or Page.send refusing a closed socket).
  step("createProfile sent", { mode: choice.mode });
  let created;
  try {
    created = await setup.evaluate(`window.clipboardDesktop.createProfile(${JSON.stringify(choice)})`);
  } catch (error) {
    // CDP may answer "target closed" before the socket itself closes: give the close a moment.
    await Promise.race([setup.closed, sleep(5_000)]);
    if (!setup.isClosed) throw new Error(`createProfile failed: ${error.message}`);
    report.setupWindowClosedDuringCreateProfile = error.message;
    step("first-run window closed while createProfile was in flight", { error: error.message });
  }
  if (created !== undefined) {
    step("createProfile", { mode: choice.mode, result: created });
    if (!created?.success) throw new Error(`createProfile failed: ${JSON.stringify(created)}`);
  }
  setup.close();
  const pipe = await waitFor("the Electron app pipe", () => appPipes()[0], 60_000);
  step("ready: app pipe listed", { pipe });
  await connectApi();
  // Positive confirmation that setup finished, whichever way the createProfile call ended: the
  // first-run window is gone, and the main app reports the profile in the requested mode, unlocked,
  // with Phase B pending.
  const leftovers = (await targets()).filter((t) => t.url.includes("first-run")).map((t) => t.url);
  if (leftovers.length) throw new Error(`The first-run window is still open after setup: ${leftovers.join(", ")}`);
  report.cryptoAfterSetup = await api("getCryptoStatus");
  report.onboardingBefore = await api("getOnboardingState");
  const setUp = report.cryptoAfterSetup?.mode === choice.mode && report.cryptoAfterSetup?.locked === false &&
    report.onboardingBefore?.profileMode === choice.mode && report.onboardingBefore?.active === true;
  step("setup confirmed by the main app", { ok: setUp, wantMode: choice.mode, crypto: report.cryptoAfterSetup, onboarding: report.onboardingBefore });
  if (!setUp) {
    throw new Error(`Setup not confirmed: want mode ${choice.mode} unlocked with Phase B pending, got crypto ${JSON.stringify(report.cryptoAfterSetup)}, onboarding ${JSON.stringify(report.onboardingBefore)}`);
  }
  await api("completeOnboarding", "postponed");
  report.onboardingAfter = await api("getOnboardingState");
  step("onboarding completed (pairing postponed)", { before: report.onboardingBefore, after: report.onboardingAfter });
}

const PROBES = [
  { key: "plain", text: `WIN7 upgrade probe 1: plain text ${values.marker ?? ""}`.trim() },
  { key: "unicode", text: "WIN7 probe 2 \u2014 Unicode: \u00e0\u00e8\u00ec\u00f2\u00f9 \u20ac \u65e5\u672c\u8a9e \ud83d\ude42" },
  { key: "link", text: `https://example.com/win7-probe-3?run=${encodeURIComponent(values.marker ?? "local")}` },
  // 2,598 characters: far longer than the 512-unit list preview of both apps, so a preview can
  // never equal this payload.
  { key: "multiline", text: ["WIN7 probe 4", "line two", "\tindented line three",
    ...Array.from({ length: 40 }, (_, i) => `line ${i + 4} of probe 4: longer than the list preview of either app`)].join("\r\n") },
  { key: "pinned", text: "WIN7 probe 5: pinned in Electron" },
  { key: "slot", text: "WIN7 probe 6: Quick Slot 1 in Electron" },
];
const SNIPPET_TAG = "win7-sig";
const SHARED_PATCH = { themeName: "nord", historyLimit: 500, retentionDays: 90 };
const DESKTOP_PATCH = { pasteDelayMs: 250, autoPasteEnabled: false, launchAtLogin: true };
const TOOLTIP_SHORTCUT = "CommandOrControl+Alt+T";

async function create() {
  await connectApi();
  const crypto = await optional("getCryptoStatus");
  step("crypto status", { crypto });
  const known = new Map();
  for (const item of await listItems()) known.set(item.id, (await payloadOf(item.id)).content);
  step("items before creation", { count: known.size, contents: [...known.values()] });
  const expected = { items: [], pinnedId: null, slot: null, snippet: null, shared: {}, desktop: {}, crypto };
  for (const probe of PROBES) {
    setClipboard(probe.text);
    let captured;
    try {
      captured = await waitFor(`capture of ${probe.key}`, async () => {
        for (const item of await listItems()) {
          if (known.has(item.id)) continue;
          const payload = await payloadOf(item.id);
          if (payload.error) report.payloadError ??= payload.error;
          const text = payload.content ?? item.content ?? item.preview ?? null;
          known.set(item.id, text);
          const firstLine = normalize(probe.text).split("\n")[0];
          if (normalize(text) === normalize(probe.text) || (report.payloadError && normalize(text).includes(firstLine))) return { item, text: probe.text };
        }
        return null;
      }, 20_000);
    } catch (error) {
      // Why nothing was captured: what the clipboard holds, what the app lists, the app's own diagnostics.
      let clipboardNow;
      try {
        clipboardNow = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard -Raw"], { encoding: "utf8" });
      } catch (readError) {
        clipboardNow = `Get-Clipboard failed: ${readError.message}`;
      }
      let helpers;
      try {
        // Electron's native clipboard reader is a long-lived PowerShell child of the app.
        helpers = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command",
          "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'powershell|pwsh|ClipBoard' } | ForEach-Object { '{0} parent {1} {2}: {3}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, ([string]$_.CommandLine).Substring(0, [Math]::Min(300, ([string]$_.CommandLine).Length)) }"], { encoding: "utf8" });
      } catch (listError) {
        helpers = `process list failed: ${listError.message}`;
      }
      step(`capture of ${probe.key} failed`, {
        clipboardNow,
        helpers,
        known: [...known.values()],
        query: await optional("queryHistory", { clientId: "electron-upgrade-diag", token: 1, query: "", category: "all", filters: FILTERS, offset: 0, limit: 20 }),
        diagnostics: await optional("getDiagnostics"),
      });
      throw error;
    }
    expected.items.push({ key: probe.key, id: captured.item.id, type: captured.item.type, content: captured.text, summary: captured.item });
    step(`captured ${probe.key}`, { id: captured.item.id, type: captured.item.type, preview: captured.item.preview });
  }
  const byKey = Object.fromEntries(expected.items.map((item) => [item.key, item]));
  const pin = await api("setPinned", byKey.pinned.id, true);
  step("setPinned", { result: pin });
  if (pin?.success === false) throw new Error(`setPinned failed: ${JSON.stringify(pin)}`);
  expected.pinnedId = byKey.pinned.id;
  const slot = await api("assignQuickSlot", 1, byKey.slot.id, true);
  step("assignQuickSlot 1", { result: slot });
  if (slot?.success === false) throw new Error(`assignQuickSlot failed: ${JSON.stringify(slot)}`);
  expected.slot = { slot: 1, id: byKey.slot.id };
  const tag = await optional("setSnippetTag", byKey.plain.id, SNIPPET_TAG);
  step("setSnippetTag", { result: tag });
  if (!tag?.error && tag?.success !== false) expected.snippet = { tag: SNIPPET_TAG, id: byKey.plain.id };
  report.sharedBefore = settingsOf(await api("getSharedSettings"));
  report.desktopBefore = settingsOf(await api("getDesktopSettings"));
  const shared = settingsOf(await api("updateSharedSettings", SHARED_PATCH));
  const shortcuts = { ...report.desktopBefore.shortcuts, toggleTooltip: TOOLTIP_SHORTCUT };
  const desktop = settingsOf(await api("updateDesktopSettings", { ...DESKTOP_PATCH, shortcuts }));
  step("settings updated", { shared, desktop });
  for (const key of Object.keys(SHARED_PATCH)) {
    if (shared[key] !== SHARED_PATCH[key]) throw new Error(`Shared setting ${key} not applied: ${JSON.stringify(shared[key])}`);
    expected.shared[key] = shared[key];
  }
  for (const key of Object.keys(DESKTOP_PATCH)) {
    if (desktop[key] !== DESKTOP_PATCH[key]) throw new Error(`Desktop setting ${key} not applied: ${JSON.stringify(desktop[key])}`);
    expected.desktop[key] = desktop[key];
  }
  if (desktop.shortcuts?.toggleTooltip !== TOOLTIP_SHORTCUT) throw new Error(`Tooltip shortcut not applied: ${JSON.stringify(desktop.shortcuts)}`);
  expected.desktop["shortcuts.toggleTooltip"] = TOOLTIP_SHORTCUT;
  // The pin state as Electron reports it is the reference (assigning a Quick Slot pins the item too).
  const probeIds = new Set(expected.items.map((item) => item.id));
  expected.pinnedIds = (await listItems()).filter((item) => probeIds.has(item.id) && pinnedOf(item)).map((item) => item.id);
  if (!expected.pinnedIds.includes(expected.pinnedId)) throw new Error(`setPinned did not pin ${expected.pinnedId}: pinned ${JSON.stringify(expected.pinnedIds)}`);
  step("pinned after creation", { pinnedIds: expected.pinnedIds, keys: expected.items.filter((item) => expected.pinnedIds.includes(item.id)).map((item) => item.key) });
  writeFileSync(join(out, "expected.json"), `${JSON.stringify(expected, null, 2)}\n`);
  report.expected = expected;
  await read();
  compare(expected);
}

function getPath(object, path) {
  return path.split(".").reduce((value, key) => (value == null ? value : value[key]), object);
}

async function read() {
  if (!apiPages.length) await connectApi();
  report.crypto = await optional("getCryptoStatus");
  step("crypto status", { crypto: report.crypto });
  if (report.crypto?.locked && values.unlock && values.passphrase) {
    report.unlock = await api("unlockWithPassphrase", values.passphrase);
    report.cryptoAfterUnlock = await optional("getCryptoStatus");
    step("unlocked with the passphrase through the app", { result: report.unlock, crypto: report.cryptoAfterUnlock });
  }
  const items = await listItems();
  report.items = [];
  for (const item of items) {
    const payload = await payloadOf(item.id);
    report.items.push({ ...item, content: payload.content ?? item.content ?? item.preview ?? null, contentSource: payload.error ? "list-preview" : "payload", payloadError: payload.error });
  }
  report.quickSlots = await optional("getQuickSlots");
  report.shared = settingsOf(await optional("getSharedSettings"));
  report.desktop = settingsOf(await optional("getDesktopSettings"));
  report.onboarding = await optional("getOnboardingState");
  report.snippet = await optional("getItemBySnippetTag", SNIPPET_TAG);
  step("read", {
    itemCount: report.items.length,
    items: report.items.map((item) => ({ id: item.id, type: item.type, pinned: pinnedOf(item), content: item.content })),
    quickSlots: report.quickSlots,
    onboarding: report.onboarding,
  });
  if (values.expect) compare(JSON.parse(readFileSync(values.expect, "utf8")));
}

function compare(expected) {
  const result = { missing: [], payloadFailed: [], contentMismatch: [], pinnedMismatch: [], slotMismatch: null, snippetMismatch: null, settingsMismatch: [], present: [] };
  const byId = new Map(report.items.map((item) => [item.id, item]));
  for (const want of expected.items) {
    const got = byId.get(want.id) ?? report.items.find((item) => normalize(item.content) === normalize(want.content));
    if (!got) { result.missing.push({ key: want.key, id: want.id, content: want.content }); continue; }
    if (got.contentSource !== "payload") result.payloadFailed.push({ key: want.key, id: got.id, error: got.payloadError });
    if (normalize(got.content) !== normalize(want.content)) result.contentMismatch.push({ key: want.key, want: want.content, got: got.content });
    const wantPinned = (expected.pinnedIds ?? [expected.pinnedId]).includes(want.id);
    if (pinnedOf(got) !== wantPinned) result.pinnedMismatch.push({ key: want.key, want: wantPinned, got: pinnedOf(got) });
    result.present.push({ key: want.key, id: got.id, sameId: got.id === want.id, pinned: pinnedOf(got) });
  }
  const slots = Array.isArray(report.quickSlots) ? report.quickSlots : report.quickSlots?.slots ?? [];
  if (expected.slot) {
    const view = slots.find((entry) => entry.slot === expected.slot.slot);
    const id = view?.item?.id ?? view?.itemId ?? null;
    if (id !== expected.slot.id) result.slotMismatch = { want: expected.slot, got: view ?? report.quickSlots ?? null };
  }
  if (expected.snippet) {
    const item = report.snippet?.item ?? report.snippet;
    if ((item?.id ?? null) !== expected.snippet.id) result.snippetMismatch = { want: expected.snippet, got: report.snippet };
  }
  for (const [key, value] of Object.entries(expected.shared)) {
    const got = getPath(report.shared, key);
    if (got !== value) result.settingsMismatch.push({ scope: "shared", key, want: value, got: got ?? null });
  }
  for (const [key, value] of Object.entries(expected.desktop)) {
    const got = getPath(report.desktop, key);
    if (got !== value) result.settingsMismatch.push({ scope: "desktop", key, want: value, got: got ?? null });
  }
  result.ok = !result.missing.length && !result.payloadFailed.length && !result.contentMismatch.length && !result.pinnedMismatch.length &&
    !result.slotMismatch && !result.snippetMismatch && !result.settingsMismatch.length;
  report.comparison = result;
  step("comparison with the Electron data", result);
}

try {
  if (command === "electron-setup") await electronSetup();
  else if (command === "create") await create();
  else if (command === "read") await read();
  else throw new Error(`Unknown command ${command}`);
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  console.error(`UPGRADE_CDP_FAILED ${report.error}`);
  try {
    for (const target of await targets()) {
      const page = await Page.open(target);
      report.steps.push({ name: "page at failure", url: target.url, body: (await page.evaluate("document.body?.innerText ?? ''")).slice(0, 2000) });
      await page.screenshot(`${values.name}-failure-${report.steps.length}`);
      page.close();
    }
  } catch (inner) {
    report.steps.push({ name: "page dump failed", error: inner.message });
  }
  process.exitCode = 1;
} finally {
  for (const page of apiPages) page.close();
  writeFileSync(join(out, `cdp-${values.name}.json`), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit();
