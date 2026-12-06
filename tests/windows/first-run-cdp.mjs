#!/usr/bin/env node
/**
 * Completes the installed app's first run (Phase A: plain profile; Phase B: onboarding with
 * postponed pairing) through the WebView2 DevTools protocol, then waits for the app's ready
 * signal: its sync named pipe `\\.\pipe\clipboard-manager-*`, created last during start-up.
 *
 * The app must have been started with
 * WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>.
 * No dependencies: Node 22's global fetch and WebSocket only.
 *
 *   node tests/windows/first-run-cdp.mjs --port 9222 --out <dir>
 *
 * Writes <dir>/first-run-cdp.json and PNG screenshots of each window it drives.
 */
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { port: { type: "string" }, out: { type: "string" } } });
if (!values.port || !values.out) throw new Error("Usage: first-run-cdp.mjs --port <port> --out <dir>");
const base = `http://127.0.0.1:${values.port}`;
const out = values.out;
const started = performance.now();
const report = { steps: [], pipe: null, error: null };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const elapsed = () => Math.round(performance.now() - started);

function step(name, detail = {}) {
  const entry = { name, atMs: elapsed(), ...detail };
  report.steps.push(entry);
  console.log(`FIRST_RUN_STEP ${JSON.stringify(entry)}`);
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
    await sleep(100);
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
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
  }

  send(method, params = {}) {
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

  /** Polls inside the page for an enabled element and clicks it. */
  async click(selector, timeoutMs = 20_000) {
    await waitFor(`${selector} enabled`, () => this.evaluate(
      `(() => { const e = document.querySelector(${JSON.stringify(selector)}); return !!e && !e.disabled; })()`,
    ), timeoutMs);
    await this.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    step(`click ${selector}`);
  }

  async text(selector, timeoutMs = 20_000) {
    return await waitFor(`${selector}`, () => this.evaluate(
      `document.querySelector(${JSON.stringify(selector)})?.innerText ?? ""`,
    ), timeoutMs);
  }

  async screenshot(name) {
    try {
      // A hidden webview may never produce a frame; do not let evidence block the flow.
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

function appPipe() {
  return readdirSync("\\\\.\\pipe\\").find((name) => name.startsWith("clipboard-manager-")) ?? null;
}

async function main() {
  const listed = await waitFor("the DevTools endpoint", () => targets(), 60_000);
  step("devtools endpoint up", { pages: listed.map((target) => target.url) });
  if (appPipe()) throw new Error("The app pipe exists before the first run was completed");

  const firstRunTarget = await waitFor("the first-run page", async () => (await targets()).find((target) => target.url.includes("first-run.html")), 60_000);
  const setup = await Page.open(firstRunTarget);
  report.firstRunUrl = firstRunTarget.url;
  await setup.text('[data-mode="plain"]');
  await setup.screenshot("first-run-choice");
  await setup.click('[data-mode="plain"]');
  await setup.click('[data-testid="first-run-continue"]');
  const createdAt = performance.now();
  setup.close();

  const pipe = await waitFor("the app pipe", () => appPipe(), 60_000);
  report.pipe = { pipe, atEpochMs: Date.now(), msAfterCreate: Math.round(performance.now() - createdAt) };
  step("ready: app pipe listed", report.pipe);

  const onboarding = await waitFor("the onboarding page", async () => {
    for (const target of (await targets()).filter((candidate) => candidate.url.includes("settings.html"))) {
      const page = await Page.open(target);
      if (await page.evaluate(`!!document.querySelector('[data-testid="onboarding-login"]')`)) return page;
      page.close();
    }
    return null;
  }, 30_000);
  report.launchAtLoginDefault = await onboarding.evaluate(
    `document.querySelector('[data-testid="onboarding-launch-at-login"] input')?.checked ?? null`,
  );
  await onboarding.screenshot("onboarding-login");
  await onboarding.click('[data-testid="onboarding-next"]');
  await onboarding.click('[data-testid="onboarding-postpone"]');
  await onboarding.text('[data-testid="onboarding-postponed"]');
  await onboarding.click('[data-testid="onboarding-next"]');
  report.shortcuts = await onboarding.text('[data-testid="onboarding-shortcuts"]');
  step("shortcuts step", { text: report.shortcuts });
  await onboarding.screenshot("onboarding-shortcuts");
  await onboarding.click('[data-testid="onboarding-next"]');
  report.paste = await onboarding.text('[data-testid="onboarding-paste"]');
  step("paste step", { text: report.paste });
  await onboarding.click('[data-testid="onboarding-next"]');
  await onboarding.text('[data-testid="onboarding-watcher"]');
  await onboarding.click('[data-testid="onboarding-finish"]');
  await waitFor("Settings after onboarding", () => onboarding.evaluate(
    `!document.querySelector('[data-testid="onboarding-login"], [data-testid="onboarding-watcher"]') && location.hash.includes("desktop-settings")`,
  ), 20_000);
  step("onboarding finished", { hash: await onboarding.evaluate("location.hash") });
  await onboarding.screenshot("settings-after-onboarding");
  onboarding.close();
}

try {
  await main();
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  console.error(`FIRST_RUN_FAILED ${report.error}`);
  try {
    for (const target of await targets()) {
      const page = await Page.open(target);
      report.steps.push({ name: "page at failure", url: target.url, body: (await page.evaluate("document.body?.innerText ?? ''")).slice(0, 2000) });
      await page.screenshot(`failure-${report.steps.length}`);
      page.close();
    }
  } catch (inner) {
    report.steps.push({ name: "page dump failed", error: inner.message });
  }
  process.exitCode = 1;
} finally {
  writeFileSync(join(out, "first-run-cdp.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit();
