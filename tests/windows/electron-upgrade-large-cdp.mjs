#!/usr/bin/env node
/**
 * Large-profile driver of the Electron upgrade job (tests/windows/electron-upgrade.ps1, phases
 * large-*, WIN14). Like electron-upgrade-cdp.mjs it drives the Electron app (0.11.2) and the Tauri
 * app only through their renderer API `window.clipboardDesktop` over the DevTools protocol.
 *
 *   node electron-upgrade-large-cdp.mjs <command> --port <port> --out <dir> --name <name> [options]
 *
 * Commands:
 *   seed     Electron: non-default shared settings, then --texts text clips (mixed sizes, some over
 *            100 kB, links and code) and --images PNG clips (sizes up to 3840x2160, some with alpha)
 *            imported through importHistory in documents of at most 12 M characters; pins, Quick
 *            Slots 2-6 (one an image) and snippet tags on imported clips. Then the digest, written to
 *            --write: the reference the Tauri app is compared with.
 *   digest   Every item of the history (queryHistory pages), each read in full through getPayload
 *            and hashed (SHA-256 of the UTF-8 content) inside the page, its catalog fields, the order,
 *            the Quick Slots, the shared and desktop settings. --reference compares with a digest
 *            file, --write saves this one. --unlock with --passphrase unlocks a locked profile first.
 *   writes   Tauri: a text and an image copied by another window and captured, one clip deleted, one
 *            pinned, one shared setting changed; checks the app shows exactly those changes against
 *            --reference and writes the new digest to --write.
 *   prompt   Locked profile: crypto status locked, the Tooltip opened with --shortcut over Notepad
 *            (Win32 agent --agent), its unlock form shown; --wrong typed into the form and submitted:
 *            the form must answer "Passphrase non valida." and the profile stay locked.
 *   unlock   The right --passphrase typed into the same form: the profile must unlock.
 * Options: --exe <path> starts a second instance when no Settings page exposes the API (both apps
 * open Settings then). --fault <name> injects a fault for the fault runs (see FAULTS).
 * Writes <out>/cdp-<name>.json; exit 1 when the command could not run (a data mismatch is not an
 * exit failure: the comparison is in the report and the job judges it).
 * No dependencies: Node 22's fetch, WebSocket, crypto and zlib only.
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { deflateSync } from "node:zlib";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string" }, out: { type: "string" }, name: { type: "string" }, exe: { type: "string" },
    texts: { type: "string" }, images: { type: "string" }, reference: { type: "string" }, write: { type: "string" },
    unlock: { type: "boolean" }, passphrase: { type: "string" }, wrong: { type: "string" }, shortcut: { type: "string" },
    agent: { type: "string" }, fault: { type: "string" },
  },
});
const command = positionals[0];
if (!command || !values.port || !values.out || !values.name) {
  throw new Error("Usage: electron-upgrade-large-cdp.mjs <seed|digest|writes|prompt|unlock> --port <port> --out <dir> --name <name>");
}
const base = `http://127.0.0.1:${values.port}`;
const out = values.out;
const started = performance.now();
const report = { command, name: values.name, steps: [], error: null };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const elapsed = () => Math.round(performance.now() - started);
// Fault runs (criterion 4): each turns one check red through the app, never by editing a check.
//   change-after-reference  seed: after the reference is written, Electron unpins a pinned clip,
//                           clears Quick Slot 2 and changes a shared setting.
//   skip-write              writes: the setting change is not made (the writes check must fail).
const FAULTS = new Set(["change-after-reference", "skip-write"]);
if (values.fault && !FAULTS.has(values.fault)) throw new Error(`Unknown --fault ${values.fault}`);

function step(name, detail = {}) {
  const entry = { name, atMs: elapsed(), ...detail };
  report.steps.push(entry);
  console.log(`LARGE_STEP ${JSON.stringify(entry).slice(0, 4000)}`);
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
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    socket.addEventListener("close", () => {
      this.isClosed = true;
      for (const waiter of this.pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`CDP socket closed for ${url}`));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, timeoutMs = 120_000) {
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

// ------------------------------------------------------------------ window.clipboardDesktop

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
    if (/first-run|ocr/.test(target.url)) continue;
    let page;
    try {
      page = await Page.open(target);
      if (await page.evaluate("typeof window.clipboardDesktop?.queryHistory === 'function'", 10_000)) found.push(page);
      else page.close();
    } catch {
      page?.close();
    }
  }
  return found.sort((a, b) => rank(a.url) - rank(b.url));
}

async function connectApi() {
  const t0 = performance.now();
  await waitFor("the DevTools endpoint", () => targets(), 60_000);
  const hasSettings = (pages) => pages.some((page) => rank(page.url) === 1);
  try {
    apiPages = await waitFor("a page exposing window.clipboardDesktop", async () => {
      const pages = await findApiPages();
      if (pages.length && (!values.exe || hasSettings(pages))) return pages;
      for (const page of pages) page.close();
      return null;
    }, values.exe ? 15_000 : 60_000);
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
  step("API pages", { pages: report.apiPages, ms: Math.round(performance.now() - t0) });
}

/** Evaluates an expression on the first API page that answers without throwing. */
async function onApiPage(expression, timeoutMs, pages = apiPages) {
  const errors = [];
  for (const page of pages) {
    try {
      return { page, value: await page.evaluate(expression, timeoutMs) };
    } catch (error) {
      errors.push(`${page.url}: ${error.message.split("\n")[0]}`);
    }
  }
  throw new Error(`${expression.slice(0, 80)} failed on every page: ${errors.join(" | ")}`);
}

async function api(method, ...args) {
  return (await onApiPage(`window.clipboardDesktop.${method}(...${JSON.stringify(args)})`)).value;
}

const settingsOf = (response) => response?.settings ?? response;
const FILTERS = { date: "all", pin: "all", source: "all", language: "", app: "", format: "" };
let queryToken = 0;
async function listItems() {
  const items = [];
  for (let offset = 0; ; offset += 100) {
    queryToken += 1;
    const page = await api("queryHistory", {
      clientId: "electron-upgrade-large", token: queryToken, query: "", category: "all", filters: FILTERS, offset, limit: 100,
    });
    if (!page.success) throw new Error(`queryHistory: ${page.error ?? JSON.stringify(page)}`);
    items.push(...page.items);
    if (!page.hasMore) return items;
  }
}

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const canonical = (value) => JSON.stringify(value, (key, inner) =>
  inner && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b))) : inner);

// Runs inside the page: reads each id through getPayload and hashes the content there, so a 3,000-item
// history crosses the DevTools socket as hashes. Without SubtleCrypto it returns the content instead.
const PAGE_DIGEST = `async (ids, hashInPage) => {
  const hex = (buffer) => Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
  const rows = [];
  for (const id of ids) {
    let response;
    try { response = await window.clipboardDesktop.getPayload(id); }
    catch (error) { rows.push({ id, error: String(error && error.message || error).split("\\n")[0] }); continue; }
    const content = response && response.success && response.payload ? response.payload.content : undefined;
    if (typeof content !== "string") { rows.push({ id, error: "getPayload answered " + String(JSON.stringify(response)).slice(0, 300) }); continue; }
    const row = { id, length: content.length, payloadType: response.payload.type, payloadId: response.payload.id };
    if (hashInPage) row.sha256 = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content)));
    else row.content = content;
    rows.push(row);
  }
  return rows;
}`;

// Catalog fields compared per item (the list entry); content is compared by hash.
const META_FIELDS = ["type", "timestamp", "isPinned", "snippetTag", "language", "ocrText", "positionId", "source"];

async function digest(label) {
  const t0 = performance.now();
  const items = await listItems();
  const listMs = Math.round(performance.now() - t0);
  const hashInPage = (await onApiPage("Boolean(globalThis.crypto && crypto.subtle && typeof TextEncoder === 'function')")).value === true;
  const batch = hashInPage ? 50 : 4;
  const rows = new Map();
  let pages = apiPages;
  const t1 = performance.now();
  for (let index = 0; index < items.length; index += batch) {
    const ids = items.slice(index, index + batch).map((item) => item.id);
    const { page, value } = await onApiPage(`(${PAGE_DIGEST})(${JSON.stringify(ids)}, ${hashInPage})`, 300_000, pages);
    pages = [page, ...apiPages.filter((candidate) => candidate !== page)];
    for (const row of value) {
      if (typeof row.content === "string") { row.sha256 = sha256(row.content); delete row.content; }
      rows.set(row.id, row);
    }
  }
  const payloadMs = Math.round(performance.now() - t1);
  const entries = {};
  const byType = {};
  let chars = 0;
  for (const item of items) {
    const row = rows.get(item.id) ?? { error: "no payload row" };
    const meta = Object.fromEntries(META_FIELDS.map((field) => [field, item[field] ?? null]));
    entries[item.id] = { ...meta, length: row.length ?? null, sha256: row.sha256 ?? null, error: row.error ?? null,
      payloadMismatch: row.payloadId && (row.payloadId !== item.id || row.payloadType !== item.type) ? `${row.payloadId}/${row.payloadType}` : null };
    byType[item.type] = (byType[item.type] ?? 0) + 1;
    chars += row.length ?? 0;
  }
  const slotsResponse = await api("getQuickSlots");
  const slotViews = Array.isArray(slotsResponse) ? slotsResponse : slotsResponse?.slots ?? [];
  const result = {
    label, at: new Date().toISOString(), count: items.length, byType, chars, hashedIn: hashInPage ? "page" : "node",
    pinned: items.filter((item) => item.isPinned).map((item) => item.id),
    order: items.map((item) => item.id), entries,
    quickSlots: slotViews.map((view) => ({ slot: view.slot, id: view.item?.id ?? view.itemId ?? null })).filter((view) => view.id).sort((a, b) => a.slot - b.slot),
    shared: settingsOf(await api("getSharedSettings")),
    desktop: settingsOf(await api("getDesktopSettings")),
    crypto: await api("getCryptoStatus"),
    timings: { listMs, payloadMs, totalMs: Math.round(performance.now() - t0) },
  };
  step(`digest ${label}`, { count: result.count, byType, chars, hashedIn: result.hashedIn, pinned: result.pinned.length, quickSlots: result.quickSlots, timings: result.timings,
    payloadErrors: Object.values(entries).filter((entry) => entry.error).length });
  return result;
}

function compareDigests(want, got) {
  const result = { wantCount: want.count, gotCount: got.count, missing: [], extra: [], payloadFailed: [], contentMismatch: [], metaMismatch: [],
    orderEqual: true, firstOrderDifference: null, slotMismatch: null, settingsMismatch: [] };
  for (const [id, entry] of Object.entries(want.entries)) {
    const other = got.entries[id];
    if (!other) { result.missing.push({ id, type: entry.type, length: entry.length }); continue; }
    if (other.error || !other.sha256) { result.payloadFailed.push({ id, type: entry.type, error: other.error ?? "no hash" }); continue; }
    if (other.sha256 !== entry.sha256 || other.length !== entry.length || other.payloadMismatch) {
      result.contentMismatch.push({ id, type: entry.type, want: `${entry.length}:${entry.sha256}`, got: `${other.length}:${other.sha256}${other.payloadMismatch ? ` payload ${other.payloadMismatch}` : ""}` });
    }
    for (const field of META_FIELDS) {
      if (canonical(entry[field]) !== canonical(other[field])) result.metaMismatch.push({ id, field, want: entry[field], got: other[field] });
    }
  }
  for (const id of Object.keys(got.entries)) if (!want.entries[id]) result.extra.push({ id, type: got.entries[id].type, length: got.entries[id].length });
  const length = Math.max(want.order.length, got.order.length);
  for (let index = 0; index < length; index++) {
    if (want.order[index] !== got.order[index]) {
      result.orderEqual = false;
      result.firstOrderDifference = { index, want: want.order[index] ?? null, got: got.order[index] ?? null };
      break;
    }
  }
  if (canonical(want.quickSlots) !== canonical(got.quickSlots)) result.slotMismatch = { want: want.quickSlots, got: got.quickSlots };
  for (const scope of ["shared", "desktop"]) {
    for (const [key, value] of Object.entries(want[scope] ?? {})) {
      const other = got[scope]?.[key];
      if (canonical(value) !== canonical(other)) result.settingsMismatch.push({ scope, key, want: value, got: other ?? null });
    }
  }
  result.ok = !result.missing.length && !result.extra.length && !result.payloadFailed.length && !result.contentMismatch.length &&
    !result.metaMismatch.length && result.orderEqual && !result.slotMismatch && !result.settingsMismatch.length;
  return result;
}

// Lists become { total, first ten } ("total", not "count": PowerShell hashtables resolve .count to their size).
const shorten = (comparison) => Object.fromEntries(Object.entries(comparison).map(([key, value]) => [key, Array.isArray(value) ? { total: value.length, first: value.slice(0, 10) } : value]));

function writeDigest(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
  step("digest written", { path, count: value.count });
}

async function unlockIfAsked() {
  report.crypto = await api("getCryptoStatus");
  if (report.crypto?.locked && values.unlock && values.passphrase) {
    report.unlock = await api("unlockWithPassphrase", values.passphrase);
    report.cryptoAfterUnlock = await api("getCryptoStatus");
    step("unlocked with the passphrase through the app", { result: report.unlock, crypto: report.cryptoAfterUnlock });
  }
}

// ------------------------------------------------------------------ fixture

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
function xorshift(seed) {
  let state = (seed >>> 0) || 1;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state;
  };
}

/** Image m of the fixture: size, alpha and noise vary with m; every image is distinct. */
function imageSpec(m) {
  if (m % 25 === 0) return { width: 3840, height: 2160, alpha: false };
  if (m % 10 === 5) return { width: 1920, height: 1080, alpha: true };
  if (m % 5 === 2) return { width: 800, height: 600, alpha: true };
  if (m % 7 === 3) return { width: 16, height: 16, alpha: true };
  return { width: 640, height: 480, alpha: false };
}
function png(m) {
  const { width, height, alpha } = imageSpec(m);
  const channels = alpha ? 4 : 3;
  const stride = width * channels + 1;
  const raw = Buffer.alloc(stride * height);
  const random = xorshift(0x9e3779b9 ^ Math.imul(m + 1, 2654435761));
  const band = Math.floor(height * 0.45);
  const bandRows = Math.max(1, Math.floor(height / 24));
  const cx = width / 2, cy = height / 2, radius = Math.min(width, height) * 0.4;
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const at = row + 1 + x * channels;
      const grid = (Math.floor(x / (8 + (m % 17))) + Math.floor(y / (8 + (m % 13)))) % 2 === 0;
      const noise = y >= band && y < band + bandRows ? random() & 0xff : 0;
      raw[at] = (x * 255 / width + m * 11 + noise) & 0xff;
      raw[at + 1] = (y * 255 / height + (grid ? 64 : 0)) & 0xff;
      raw[at + 2] = ((x + y) * 128 / (width + height) + m * 7) & 0xff;
      if (alpha) {
        const inside = (x - cx) ** 2 + (y - cy) ** 2 < radius ** 2;
        raw[at + 3] = inside ? 255 : (m % 2 ? 0 : (x * 255 / width) & 0xff);
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = alpha ? 6 : 2; header[10] = 0; header[11] = 0; header[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const WORDS = ["clipboard", "history", "naïve", "Straße", "café", "résumé", "日本語", "テキスト", "данные", "שלום", "مرحبا", "λ→∞", "😀", "🚀", "€ 12,50", "\t", "  ", "«quoted»", "<tag attr=\"x\">", "C:\\Users\\path"];
/** Text t of the fixture: one in 100 is 100-400 kB, one in 10 is 5-20 kB, the rest 20-2,000 characters. */
function textItem(t) {
  const random = xorshift(0x51ed270b ^ Math.imul(t + 1, 2246822519));
  // Mostly short texts, as a clipboard history is; a few over 100 kB. Electron 0.11.2 rewrites its
  // whole search index (every text in full) on each of the per-clip import transactions, so the
  // seeding time grows with the square of the history and with its total text.
  let length;
  if (t % 500 === 99) length = [120_000, 250_000, 400_000][Math.floor(t / 500) % 3];
  else if (t % 20 === 19) length = 2_000 + (random() % 10_000);
  else length = 20 + (random() % 780);
  if (t % 29 === 7) {
    return { type: "link", content: `https://example.com/win14/${t}/${WORDS[t % 5]}?q=${t * 7}&lang=${t % 3 ? "it" : "en"}#section-${t % 11}` };
  }
  if (t % 23 === 5) {
    const lines = [`// WIN14 item ${t}: code`, `export function item${t}(value: number): string {`];
    while (lines.join("\n").length < length) lines.push(`  const v${lines.length} = value * ${lines.length} + ${random() % 1000}; // ${WORDS[random() % WORDS.length]}`);
    lines.push("  return String(value);", "}");
    return { type: "code", language: "typescript", content: lines.join("\n") };
  }
  const lines = [];
  let size = 0;
  for (let line = 1; size < length; line++) {
    const words = Array.from({ length: 4 + (random() % 12) }, () => WORDS[random() % WORDS.length]);
    const text = `WIN14 item ${t} line ${line}: ${words.join(" ")}`;
    lines.push(text);
    size += text.length + 2;
  }
  let content = lines.join(t % 3 === 0 ? "\r\n" : "\n").slice(0, length);
  // Never end on half a surrogate pair: the content stays valid UTF-16.
  const last = content.charCodeAt(content.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) content = content.slice(0, -1);
  return { type: "text", content };
}

const LARGE_SHARED_PATCH = { historyLimit: 10_000, retentionDays: 365, tooltipDensity: "detailed", armoryHistoryLimit: 7, armorySize: "large",
  dateFormat: "absolute", showAbsoluteDateInDetail: false, ocrEnabled: false, colorCategory: true, multiPasteSeparator: "space" };
const SNIPPET_TAGS = ["win14-alpha", "win14-beta", "win14-gamma"];
const DOCUMENT_CHARS = 12_000_000;

async function importDocument(items) {
  const json = JSON.stringify({ format: "clipboard-manager-history", version: 1, items });
  const page = apiPages.find((candidate) => rank(candidate.url) === 1) ?? apiPages[0];
  await page.evaluate("globalThis.__win14Seed = []; true");
  for (let offset = 0; offset < json.length; offset += 1_000_000) {
    await page.evaluate(`globalThis.__win14Seed.push(${JSON.stringify(json.slice(offset, offset + 1_000_000))}); true`);
  }
  const t0 = performance.now();
  const result = await page.evaluate("window.clipboardDesktop.importHistory(globalThis.__win14Seed.join('')).finally(() => { globalThis.__win14Seed = null; })", 1_800_000);
  return { result, ms: Math.round(performance.now() - t0), chars: json.length, items: items.length, page: page.url };
}

async function seed() {
  const texts = Number(values.texts);
  const images = Number(values.images);
  if (!Number.isInteger(texts) || !Number.isInteger(images) || !values.write) throw new Error("seed needs --texts, --images and --write");
  await connectApi();
  await unlockIfAsked();
  const shared = settingsOf(await api("updateSharedSettings", LARGE_SHARED_PATCH));
  for (const [key, value] of Object.entries(LARGE_SHARED_PATCH)) {
    if (shared[key] !== value) throw new Error(`Shared setting ${key} not applied: ${JSON.stringify(shared[key])}`);
  }
  step("non-default shared settings applied", { patch: LARGE_SHARED_PATCH });
  // Fixture: texts and images interleaved, one minute apart and older than the WIN7 probes; every
  // 150th clip imported pinned.
  const total = texts + images;
  const now = Date.now() - 3_600_000;
  const fixture = [];
  for (let i = 0, t = 0, m = 0; i < total; i++) {
    const timestamp = now - (total - i) * 60_000;
    const isPinned = i % 150 === 75;
    if (m < images && (t >= texts || i % Math.max(1, Math.floor(total / images)) === 7)) {
      const bytes = png(m);
      fixture.push({ type: "image", content: `data:image/png;base64,${bytes.toString("base64")}`, timestamp, isPinned, source: "desktop", ocrText: `WIN14 image ${m + 1}` });
      m += 1;
    } else {
      fixture.push({ ...textItem(t), timestamp, isPinned, source: i % 4 === 0 ? "extension" : "desktop" });
      t += 1;
    }
  }
  const stats = { items: fixture.length, texts: fixture.filter((item) => item.type !== "image").length, images: fixture.filter((item) => item.type === "image").length,
    over100k: fixture.filter((item) => item.type !== "image" && item.content.length > 100_000).length,
    largestText: Math.max(...fixture.filter((item) => item.type !== "image").map((item) => item.content.length)),
    largestImageChars: Math.max(...fixture.filter((item) => item.type === "image").map((item) => item.content.length)),
    alphaImages: Array.from({ length: images }, (_, m) => imageSpec(m)).filter((spec) => spec.alpha).length,
    pinned: fixture.filter((item) => item.isPinned).length, chars: fixture.reduce((sum, item) => sum + item.content.length, 0) };
  report.fixture = stats;
  step("fixture", stats);
  // importHistory takes one document of at most 64 Mi characters (MAX_HISTORY_TRANSFER_CHARS in 0.11.2):
  // documents of at most 12 M characters keep the renderer's copies small.
  report.imports = [];
  let documentItems = [];
  let documentChars = 0;
  const flush = async () => {
    if (!documentItems.length) return;
    const outcome = await importDocument(documentItems);
    report.imports.push(outcome);
    step("importHistory", outcome);
    if (outcome.result?.imported !== documentItems.length) throw new Error(`importHistory imported ${JSON.stringify(outcome.result)} of ${documentItems.length}`);
    documentItems = [];
    documentChars = 0;
  };
  for (const item of fixture) {
    if (documentChars + item.content.length > DOCUMENT_CHARS) await flush();
    documentItems.push(item);
    documentChars += item.content.length + 200;
  }
  await flush();
  report.importMs = report.imports.reduce((sum, entry) => sum + entry.ms, 0);
  let reference = await digest("electron-after-import");
  // Imported clips are found by content hash: the id is derived from the content by the app.
  const idByHash = new Map(Object.entries(reference.entries).map(([id, entry]) => [entry.sha256, id]));
  const fixtureIds = fixture.map((item) => idByHash.get(sha256(item.content)) ?? null);
  report.fixtureFidelity = { exact: fixtureIds.filter(Boolean).length, of: fixture.length,
    notFound: fixture.map((item, index) => (fixtureIds[index] ? null : { index, type: item.type, length: item.content.length })).filter(Boolean).slice(0, 20) };
  step("fixture contents read back byte for byte through getPayload", report.fixtureFidelity);
  const pick = (predicate, skip = 0) => fixtureIds.filter((id, index) => id && predicate(fixture[index], index))[skip];
  const slotIds = [
    pick((item) => item.type === "image"),
    pick((item) => item.type === "text" && item.content.length > 100_000),
    pick((item) => item.type === "link"),
    pick((item) => item.type === "code"),
    pick((item) => item.type === "text" && item.content.length < 300, 3),
  ];
  for (const [index, id] of slotIds.entries()) {
    if (!id) throw new Error(`No fixture clip for Quick Slot ${index + 2}`);
    const result = await api("assignQuickSlot", index + 2, id, true);
    if (result?.success === false) throw new Error(`assignQuickSlot ${index + 2} failed: ${JSON.stringify(result)}`);
  }
  step("Quick Slots 2-6 assigned", { ids: slotIds });
  // Electron 0.11.2 accepts snippet tags on text clips only ("Snippet tags require a text clip").
  const tagIds = [pick((item) => item.type === "text", 10), pick((item) => item.type === "text", 20), pick((item) => item.type === "text", 30)];
  for (const [index, id] of tagIds.entries()) {
    const result = await api("setSnippetTag", id, SNIPPET_TAGS[index]);
    if (result?.success === false) throw new Error(`setSnippetTag ${SNIPPET_TAGS[index]} failed: ${JSON.stringify(result)}`);
  }
  step("snippet tags set", { ids: tagIds, tags: SNIPPET_TAGS });
  reference = await digest("electron-reference");
  writeDigest(values.write, reference);
  report.digest = { items: reference.count, byType: reference.byType, chars: reference.chars, pinned: reference.pinned.length, quickSlots: reference.quickSlots, timings: reference.timings };
  if (values.fault === "change-after-reference") {
    const pinned = reference.pinned.find((id) => !reference.quickSlots.some((slot) => slot.id === id));
    report.fault = {
      unpinned: pinned, unpin: await api("setPinned", pinned, false),
      slot: await api("removeQuickSlot", 2),
      setting: settingsOf(await api("updateSharedSettings", { themeName: "phosphor" }))?.themeName,
    };
    step("FAULT change-after-reference: changed through Electron after the reference was written", report.fault);
  }
}

async function digestCommand() {
  await connectApi();
  await unlockIfAsked();
  const got = await digest(values.name);
  report.digest = { items: got.count, byType: got.byType, chars: got.chars, pinned: got.pinned.length, quickSlots: got.quickSlots, crypto: got.crypto, timings: got.timings, hashedIn: got.hashedIn };
  if (values.write) writeDigest(values.write, got);
  if (values.reference) {
    const comparison = compareDigests(JSON.parse(readFileSync(values.reference, "utf8")), got);
    report.comparison = shorten(comparison);
    step("comparison with the reference", report.comparison);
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
  close() { this.child.stdin.end(); }
}

// ------------------------------------------------------------------ writes (Tauri)

async function captureNew(agent, label, setClipboard, known, matches) {
  await setClipboard();
  return waitFor(`capture of ${label}`, async () => {
    queryToken += 1;
    // Pinned clips come first in the list (28 in the full fixture): look well past them.
    const page = await api("queryHistory", { clientId: "electron-upgrade-large", token: queryToken, query: "", category: "all", filters: FILTERS, offset: 0, limit: 100 });
    for (const item of page.items ?? []) {
      if (known.has(item.id)) continue;
      known.add(item.id);
      if (await matches(item)) return item;
    }
    return null;
  }, 20_000, 300);
}

async function writes() {
  if (!values.reference || !values.write || !values.agent) throw new Error("writes needs --reference, --write and --agent");
  await connectApi();
  await unlockIfAsked();
  const reference = JSON.parse(readFileSync(values.reference, "utf8"));
  const before = await digest("tauri-before-writes");
  const beforeComparison = compareDigests(reference, before);
  if (!beforeComparison.ok) step("the Tauri app does not show the reference before its writes", shorten(beforeComparison));
  const known = new Set(before.order);
  const agent = await Agent.start(values.agent);
  const plan = {};
  try {
    const text = `WIN14 written by the Tauri app ${new Date().toISOString()} \u2014 \u00e0\u00e8 \u65e5\u672c \ud83d\ude80\r\nsecond line`;
    const textItem = await captureNew(agent, "a text copied in another window", () => agent.call("setclipboard", { kind: "text", textB64: Buffer.from(text, "utf8").toString("base64") }), known,
      async (item) => item.type === "text" && (await api("getPayload", item.id))?.payload?.content?.includes("WIN14 written by the Tauri app"));
    plan.addedText = textItem.id;
    step("text captured by the Tauri app", { id: textItem.id });
    const imageBytes = png(7);
    const imageItem = await captureNew(agent, "an image copied in another window", () => agent.call("setclipboard", { kind: "png", pngB64: imageBytes.toString("base64") }), known,
      async (item) => item.type === "image");
    plan.addedImage = imageItem.id;
    step("image captured by the Tauri app", { id: imageItem.id });
  } finally {
    agent.close();
  }
  // Deleted: an unpinned imported text in the middle of the history, in no slot and without a tag.
  const slotIds = new Set(before.quickSlots.map((slot) => slot.id));
  const candidates = before.order.filter((id) => {
    const entry = before.entries[id];
    return entry.type === "text" && !entry.isPinned && !entry.snippetTag && !slotIds.has(id);
  });
  plan.deleted = candidates[Math.floor(candidates.length / 2)];
  plan.pinned = candidates[Math.floor(candidates.length / 3)];
  const deletion = await api("deleteItems", [plan.deleted]);
  step("deleteItems", { id: plan.deleted, result: deletion });
  if (deletion?.success === false) throw new Error(`deleteItems failed: ${JSON.stringify(deletion)}`);
  const pin = await api("setPinned", plan.pinned, true);
  step("setPinned", { id: plan.pinned, result: pin });
  if (pin?.success === false) throw new Error(`setPinned failed: ${JSON.stringify(pin)}`);
  plan.setting = { key: "themeName", from: before.shared.themeName, to: before.shared.themeName === "cyberpunk" ? "noir" : "cyberpunk" };
  if (values.fault === "skip-write") step("FAULT skip-write: the setting change is not made");
  else {
    const shared = settingsOf(await api("updateSharedSettings", { themeName: plan.setting.to }));
    step("updateSharedSettings", { themeName: shared?.themeName });
  }
  // Past the 6 s undo window of the deletion.
  await sleep(7_000);
  const after = await digest("tauri-after-writes");
  // What must differ from the digest before the writes, and nothing else.
  const expected = structuredClone(before);
  delete expected.entries[plan.deleted];
  expected.order = expected.order.filter((id) => id !== plan.deleted);
  expected.entries[plan.pinned].isPinned = true;
  expected.shared = { ...expected.shared, [plan.setting.key]: plan.setting.to };
  for (const id of [plan.addedText, plan.addedImage]) if (after.entries[id]) expected.entries[id] = after.entries[id];
  // The order is the app's to decide for the new and the newly pinned clips: compare it as the app shows it.
  expected.order = after.order;
  expected.pinned = after.pinned;
  const comparison = compareDigests(expected, after);
  const added = [plan.addedText, plan.addedImage].every((id) => after.entries[id] && !after.entries[id].error);
  report.plan = plan;
  report.writes = { ok: comparison.ok && added && !after.entries[plan.deleted], added, deletedGone: !after.entries[plan.deleted],
    pinned: after.entries[plan.pinned]?.isPinned === true, setting: after.shared?.[plan.setting.key], comparison: shorten(comparison) };
  step("writes as the Tauri app shows them", report.writes);
  writeDigest(values.write, after);
  report.digest = { items: after.count, byType: after.byType, pinned: after.pinned.length, timings: after.timings };
}

// ------------------------------------------------------------------ unlock prompt (Tooltip)

/** Inside the Tooltip page: the unlock form through every shadow root. */
const FIND_FORM = `(() => {
  const walk = (root) => {
    for (const element of root.querySelectorAll('*')) {
      if (element.matches('form.desktop-unlock')) return element;
      if (element.shadowRoot) { const found = walk(element.shadowRoot); if (found) return found; }
    }
    return null;
  };
  return walk(document);
})()`;
const FORM_STATE = `(() => {
  const form = ${FIND_FORM};
  if (!form) return { form: false, visibility: document.visibilityState, body: (document.body && document.body.innerText || '').slice(0, 300) };
  const alert = form.querySelector('[role=alert]');
  return { form: true, text: form.innerText.slice(0, 400), alert: alert ? alert.textContent : null, visibility: document.visibilityState,
    input: Boolean(form.querySelector('input[type=password]')), focused: document.hasFocus() };
})()`;
const submitScript = (passphrase) => `(() => {
  const form = ${FIND_FORM};
  if (!form) return { submitted: false, reason: 'no unlock form' };
  const input = form.querySelector('input[type=password]');
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, ${JSON.stringify(passphrase)});
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return { submitted: true };
})()`;
const CLICK_SUBMIT = `(() => {
  const form = ${FIND_FORM};
  const button = form && form.querySelector('button[type=submit]');
  if (!button) return false;
  button.click();
  return true;
})()`;

async function tooltipPage() {
  const target = await waitFor("the Tooltip page", async () => (await targets()).find((candidate) => /tooltip/i.test(candidate.url)), 30_000);
  return Page.open(target);
}

async function submitPassphrase(page, passphrase) {
  const typed = await page.evaluate(submitScript(passphrase));
  if (!typed.submitted) throw new Error(`Could not type into the unlock form: ${JSON.stringify(typed)}`);
  // Preact applies the input on its next render: give it a frame before the submit.
  await sleep(300);
  if (!(await page.evaluate(CLICK_SUBMIT))) throw new Error("No submit button in the unlock form");
}

async function prompt() {
  if (!values.wrong || !values.shortcut || !values.agent) throw new Error("prompt needs --wrong, --shortcut and --agent");
  await connectApi();
  report.crypto = await api("getCryptoStatus");
  step("crypto status at start", { crypto: report.crypto });
  const page = await tooltipPage();
  report.tooltipUrl = page.url;
  const agent = await Agent.start(values.agent);
  const file = join(out, "win14-unlock-target.txt");
  writeFileSync(file, "WIN14 unlock prompt target\r\n");
  spawn("notepad.exe", [file], { detached: true, stdio: "ignore" }).unref();
  try {
    const notepad = await waitFor("the Notepad window", async () => (await agent.windows(0)).find((window) => window.Visible && window.Title.includes("win14-unlock-target")), 20_000);
    await agent.call("activate", { hwnd: notepad.Hwnd });
    await sleep(500);
    await agent.call("keys", { chord: values.shortcut });
    report.promptShown = await waitFor("the unlock form in a visible Tooltip", async () => {
      const state = await page.evaluate(FORM_STATE);
      return state.form && state.visibility === "visible" ? state : null;
    }, 10_000).catch(async (error) => ({ error: error.message, last: await page.evaluate(FORM_STATE).catch(() => null) }));
    step("unlock prompt after the Tooltip shortcut", report.promptShown);
    await agent.call("screenshot", { path: join(out, `${values.name}-prompt.png`) }).catch(() => {});
    report.formBefore = await page.evaluate(FORM_STATE);
    if (!report.formBefore.form) throw new Error(`No unlock form in the Tooltip: ${JSON.stringify(report.formBefore)}`);
    await submitPassphrase(page, values.wrong);
    report.wrongAnswer = await waitFor("the answer to the wrong passphrase", async () => {
      const state = await page.evaluate(FORM_STATE);
      return state.alert ? state : null;
    }, 30_000).catch(async (error) => ({ error: error.message, last: await page.evaluate(FORM_STATE).catch(() => null) }));
    report.cryptoAfterWrong = await api("getCryptoStatus");
    step("wrong passphrase submitted through the form", { answer: report.wrongAnswer, crypto: report.cryptoAfterWrong });
    await agent.call("screenshot", { path: join(out, `${values.name}-wrong.png`) }).catch(() => {});
    report.refused = report.wrongAnswer?.alert === "Passphrase non valida." && report.cryptoAfterWrong?.locked === true;
  } finally {
    page.close();
    for (const window of (await agent.windows(0).catch(() => [])).filter((candidate) => candidate.Title?.includes("win14-unlock-target"))) {
      spawnSync("taskkill", ["/PID", String(window.Pid), "/F"]);
    }
    agent.close();
  }
}

async function unlock() {
  if (!values.passphrase) throw new Error("unlock needs --passphrase");
  await connectApi();
  report.crypto = await api("getCryptoStatus");
  const page = await tooltipPage();
  try {
    report.formBefore = await page.evaluate(FORM_STATE);
    if (!report.formBefore.form) throw new Error(`No unlock form in the Tooltip: ${JSON.stringify(report.formBefore)}`);
    const t0 = performance.now();
    await submitPassphrase(page, values.passphrase);
    report.cryptoAfterUnlock = await waitFor("the profile to unlock", async () => {
      const status = await api("getCryptoStatus");
      return status?.locked === false ? status : null;
    }, 60_000).catch(async (error) => ({ error: error.message, last: await api("getCryptoStatus").catch(() => null) }));
    report.unlockMs = Math.round(performance.now() - t0);
    report.formAfter = await page.evaluate(FORM_STATE);
    report.unlocked = report.cryptoAfterUnlock?.locked === false;
    step("right passphrase submitted through the form", { crypto: report.cryptoAfterUnlock, ms: report.unlockMs, formAfter: report.formAfter });
  } finally {
    page.close();
  }
  if (!report.unlocked) return;
  // Unlocked is not readable: poll queryHistory for 60 s on fresh page connections (Electron reloads
  // its windows after an unlock) and keep every distinct error seen.
  const t1 = performance.now();
  const errors = [];
  report.history = await waitFor("the history to be readable after the unlock", async () => {
    try {
      for (const stale of apiPages) stale.close();
      apiPages = await findApiPages();
      queryToken += 1;
      const result = await api("queryHistory", { clientId: "electron-upgrade-large", token: queryToken, query: "", category: "all", filters: FILTERS, offset: 0, limit: 1 });
      if (!result?.success) throw new Error(`queryHistory: ${result?.error ?? JSON.stringify(result)}`);
      return { readableMs: Math.round(performance.now() - t1), total: result.total ?? null };
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error).slice(0, 600);
      if (!errors.includes(message)) errors.push(message);
      return null;
    }
  }, 60_000, 2_000).catch((error) => ({ readableMs: null, error: error.message }));
  report.history.errors = errors;
  report.readable = report.history.readableMs !== null;
  step("history after the unlock", report.history);
  // What the unlocked session can read at all: one call per kind of data, each answer or error.
  const reference = values.reference ? JSON.parse(readFileSync(values.reference, "utf8")) : null;
  const someId = reference?.order?.[0] ?? null;
  const probes = [
    ["getCryptoStatus"], ["getSharedSettings"], ["getDesktopSettings"], ["getQuickSlots"],
    ["queryHistory", { clientId: "electron-upgrade-large", token: ++queryToken, query: "", category: "all", filters: FILTERS, offset: 0, limit: 5 }],
    ...(someId ? [["getPayload", someId]] : []),
  ];
  report.probes = {};
  for (const [name, ...args] of probes) {
    try {
      for (const stale of apiPages) stale.close();
      apiPages = await findApiPages();
      const value = await api(name, ...args);
      const failed = value && typeof value === "object" && value.success === false;
      report.probes[name] = { ok: !failed, answer: JSON.stringify(value)?.slice(0, 300) ?? null };
    } catch (error) {
      report.probes[name] = { ok: false, error: String(error instanceof Error ? error.message : error).slice(0, 300) };
    }
  }
  step("what the unlocked session reads", report.probes);
}

try {
  if (command === "seed") await seed();
  else if (command === "digest") await digestCommand();
  else if (command === "writes") await writes();
  else if (command === "prompt") await prompt();
  else if (command === "unlock") await unlock();
  else throw new Error(`Unknown command ${command}`);
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  console.error(`LARGE_CDP_FAILED ${report.error}`);
  process.exitCode = 1;
} finally {
  for (const page of apiPages) page.close();
  writeFileSync(join(out, `cdp-${values.name}.json`), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit();
