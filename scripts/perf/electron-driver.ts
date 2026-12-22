/**
 * Electron implementation of the `AppDriver` contract in `metrics.ts`.
 *
 * The packaged-style app directory built by `scripts/build-electron.mjs --skip-pkg` is
 * launched directly with the Electron binary, exactly like
 * `tests/e2e-electron/electron-app.ts#launchDesktop` does (same env vars, `--no-sandbox`),
 * but WITHOUT Playwright: Playwright's Electron loader delays the app's `ready` event
 * until it is attached and appends ~30 Chromium switches (`--disable-renderer-backgrounding`,
 * `--disable-background-timer-throttling`, ...), which would distort start-up and
 * memory. Automation here is a bare Chrome DevTools Protocol connection to the Node
 * inspector of the main process (`--inspect=0`), used for the same hooks the E2E
 * harness uses (`__clipboardDesktopE2E.runtime`). With `automation: false` the app
 * is started with no inspector at all.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { isRecord } from "../../src/shared/type-guards";
import {
  sleep,
  type AppDriver,
  type AppProcess,
  type QuitResult,
  type Surface,
  type SurfaceOpening,
  type TrayReadyObservation,
  type WindowState,
} from "./metrics";

/** DPAPI stand-in key shared by the harness and profile seeding (`tests/e2e-electron/electron-app.ts:45`). */
const E2E_KEY_STORE_KEY = "7".repeat(64);
const INSPECTOR_LINE = /^Debugger listening on (ws:\/\/\S+)$/m;
const INSPECTOR_TIMEOUT_MS = 30_000;
/** Repeats of an evaluation that ran without `require`, and the pause between them. */
const REQUIRE_RETRIES = 20;
const REQUIRE_RETRY_DELAY_MS = 100;

/** Overlay routes, E2E hooks and DOM probes (`desktop-performance.spec.ts#prepareOpening`, `electron-app.ts`). */
const SURFACES = {
  tooltip: {
    route: "#/tooltip",
    open: "openTooltip",
    toggle: "tooltip",
    host: "#clipboard-manager-tooltip-host",
    cards: ".clipboard-item",
  },
  armory: {
    route: "#/armory",
    open: "openArmory",
    toggle: "quick-armory",
    host: "#clipboard-manager-quick-armory-host",
    cards: ".quick-armory-card",
  },
} as const satisfies Record<Surface, Record<string, string>>;

// Main-process probes, evaluated through the inspector (`require` comes from the
// command line API, as Playwright's own Electron support uses it).

/** Tray menu length plus the app's own clocks at the instant of the poll. */
const TRAY_PROBE = `(() => {
  const menu = globalThis.__clipboardDesktopE2E?.runtime?.trayMenu?.();
  return {
    menu: menu ? menu.length : -1,
    now: performance.now(),
    epoch: Date.now(),
    origin: performance.timeOrigin,
  };
})()`;

const WINDOWS_PROBE = `(() => {
  const { BrowserWindow } = require("electron");
  return BrowserWindow.getAllWindows().map((window) => ({
    url: window.webContents.getURL(),
    visible: window.isVisible(),
    pid: window.webContents.getOSProcessId(),
  }));
})()`;

const APP_INFO_PROBE = `(() => {
  const { app } = require("electron");
  return {
    versions: process.versions,
    platform: process.platform,
    arch: process.arch,
    isPackaged: app.isPackaged,
    argv: process.argv,
    gpuFeatureStatus: app.getGPUFeatureStatus(),
    metrics: app.getAppMetrics().map((metric) => ({
      pid: metric.pid,
      type: metric.type,
      name: metric.name ?? null,
      serviceName: metric.serviceName ?? null,
    })),
  };
})()`;

function openSurfaceProbe(surface: Surface, timeoutMs: number): string {
  const spec = SURFACES[surface];
  const rendered = `Boolean(document.querySelector(${JSON.stringify(spec.host)})?.shadowRoot?.querySelector(${JSON.stringify(spec.cards)}))`;
  return `(async () => {
    const { BrowserWindow } = require("electron");
    const find = () => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().includes(${JSON.stringify(spec.route)}));
    const started = performance.now();
    await globalThis.__clipboardDesktopE2E.runtime.${spec.open}();
    for (;;) {
      const window = find();
      const visible = Boolean(window?.isVisible());
      const rendered = visible && (await window.webContents.executeJavaScript(${JSON.stringify(rendered)}));
      const ms = performance.now() - started;
      if (rendered || ms > ${timeoutMs}) return { visible, rendered: Boolean(rendered), ms };
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  })()`;
}

function closeSurfaceProbe(surface: Surface, timeoutMs: number): string {
  const spec = SURFACES[surface];
  return `(async () => {
    const { BrowserWindow } = require("electron");
    const find = () => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().includes(${JSON.stringify(spec.route)}));
    const started = performance.now();
    if (find()?.isVisible()) await globalThis.__clipboardDesktopE2E.runtime.toggleOverlay(${JSON.stringify(spec.toggle)});
    while (find()?.isVisible()) {
      if (performance.now() - started > ${timeoutMs}) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return true;
  })()`;
}

// ---------------------------------------------------------------------------
// Chrome DevTools Protocol over the Node inspector
// ---------------------------------------------------------------------------

/**
 * Minimal CDP client for the main process's Node inspector (request/response only).
 * Like Playwright's Electron support, evaluation targets the isolate's DEFAULT
 * execution context explicitly (`contextId`): without it V8 evaluates in whichever
 * context is current, which can be an Electron-internal one where the command line
 * API's `require` does not exist.
 */
class Cdp {
  private nextId = 1;
  private readonly pending = new Map<number, PromiseWithResolvers<unknown>>();
  private readonly defaultContext = Promise.withResolvers<number>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => this.dispatch(String(event.data)));
    socket.addEventListener("close", () => this.failAll(new Error("CDP socket closed")));
  }

  static async connect(url: string, timeoutMs = 10_000): Promise<Cdp> {
    const socket = new WebSocket(url);
    const opened = Promise.withResolvers<void>();
    const timer = setTimeout(() => opened.reject(new Error(`CDP connect timeout: ${url}`)), timeoutMs);
    socket.addEventListener("open", () => opened.resolve(), { once: true });
    socket.addEventListener("error", () => opened.reject(new Error(`CDP connect failed: ${url}`)), { once: true });
    try {
      await opened.promise;
    } catch (error) {
      socket.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    const cdp = new Cdp(socket);
    // Enabling the domain replays `executionContextCreated` for the contexts that already exist.
    await cdp.send("Runtime.enable", {}, timeoutMs);
    if ((await withinMs(cdp.defaultContext.promise, timeoutMs)) === null) {
      socket.close();
      throw new Error("the inspector announced no default execution context");
    }
    return cdp;
  }

  private dispatch(text: string): void {
    const message: unknown = JSON.parse(text);
    if (!isRecord(message)) return;
    if (message.method === "Runtime.executionContextCreated") {
      const context = isRecord(message.params) ? message.params.context : undefined;
      // The first default context announced wins; later resolves are no-ops.
      if (isRecord(context) && typeof context.id === "number" && isRecord(context.auxData) && context.auxData.isDefault === true)
        this.defaultContext.resolve(context.id);
      return;
    }
    if (typeof message.id !== "number") return;
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (isRecord(message.error)) waiter.reject(new Error(`CDP error: ${JSON.stringify(message.error)}`));
    else waiter.resolve(message.result);
  }

  private failAll(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  private async send(method: string, params: object, timeoutMs: number): Promise<unknown> {
    if (this.socket.readyState !== WebSocket.OPEN) throw new Error("CDP socket is not open");
    const id = this.nextId++;
    const response = Promise.withResolvers<unknown>();
    this.pending.set(id, response);
    const timer = setTimeout(() => {
      this.pending.delete(id);
      response.reject(new Error(`CDP ${method} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    this.socket.send(JSON.stringify({ id, method, params }));
    try {
      return await response.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Evaluates `expression` in the main process and returns its JSON value. While the main
   * thread is still starting components, the inspector can run the evaluation without the
   * command line API (`require` undefined); that state is transient, so it is repeated.
   */
  async evaluate(
    expression: string,
    options: { awaitPromise?: boolean; timeoutMs?: number } = {},
  ): Promise<unknown> {
    for (let attempt = 1; ; attempt += 1) {
      const response = await this.send(
        "Runtime.evaluate",
        {
          expression,
          contextId: await this.defaultContext.promise,
          returnByValue: true,
          awaitPromise: options.awaitPromise ?? false,
          includeCommandLineAPI: true,
        },
        options.timeoutMs ?? 10_000,
      );
      if (!isRecord(response)) throw new Error("CDP evaluate: malformed response");
      const failure = response.exceptionDetails;
      if (!isRecord(failure)) return isRecord(response.result) ? response.result.value : undefined;
      const description = JSON.stringify(failure);
      if (attempt < REQUIRE_RETRIES && description.includes("require is not defined")) {
        await sleep(REQUIRE_RETRY_DELAY_MS);
        continue;
      }
      throw new Error(`CDP evaluate threw: ${description}`);
    }
  }

  close(): void {
    this.socket.close();
  }
}

// ---------------------------------------------------------------------------
// Probe result validation
// ---------------------------------------------------------------------------

interface TrayProbe {
  menu: number;
  now: number;
  epoch: number;
  origin: number;
}

function parseTrayProbe(value: unknown): TrayProbe {
  if (
    isRecord(value) &&
    typeof value.menu === "number" &&
    typeof value.now === "number" &&
    typeof value.epoch === "number" &&
    typeof value.origin === "number"
  )
    return { menu: value.menu, now: value.now, epoch: value.epoch, origin: value.origin };
  throw new Error(`unexpected tray probe result: ${JSON.stringify(value)}`);
}

/** `…/tooltip.html#/tooltip` -> `tooltip`; `…#/desktop-settings` -> `settings`. */
function windowName(url: string): string {
  const fragment = (url.split("#")[1] ?? url).replace(/^\//, "");
  return fragment === "desktop-settings" ? "settings" : fragment;
}

function parseWindows(value: unknown): WindowState[] {
  if (!Array.isArray(value)) throw new Error(`unexpected windows probe result: ${JSON.stringify(value)}`);
  return value.map((window: unknown) => {
    if (isRecord(window) && typeof window.url === "string" && typeof window.visible === "boolean")
      return {
        name: windowName(window.url),
        visible: window.visible,
        osProcessId: typeof window.pid === "number" ? window.pid : null,
      };
    throw new Error(`unexpected window entry: ${JSON.stringify(window)}`);
  });
}

function parseOpening(value: unknown): SurfaceOpening {
  if (
    isRecord(value) &&
    typeof value.visible === "boolean" &&
    typeof value.rendered === "boolean" &&
    typeof value.ms === "number"
  )
    return { visible: value.visible, rendered: value.rendered, ms: value.ms };
  throw new Error(`unexpected open probe result: ${JSON.stringify(value)}`);
}

/** Resolves with `null` when `promise` does not settle within `ms`. */
async function withinMs<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  const expired = Promise.withResolvers<null>();
  const timer = setTimeout(() => expired.resolve(null), ms);
  try {
    return await Promise.race([promise, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// The launched app
// ---------------------------------------------------------------------------

/** Apps that may still be running: killed together on abnormal exit of the runner. */
const live = new Set<ElectronProcess>();

export function killAllLaunched(): void {
  for (const app of live) app.kill();
}

class ElectronProcess implements AppProcess {
  readonly pid: number;
  private cdp: Cdp | null = null;
  private exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private reaped = false;
  private output = "";
  private readonly exited = Promise.withResolvers<void>();
  private readonly inspector = Promise.withResolvers<string>();

  constructor(
    child: ChildProcess,
    readonly spawnEpochMs: number,
    readonly spawnPerfMs: number,
    private readonly automation: boolean,
  ) {
    if (child.pid === undefined) throw new Error("failed to spawn the Electron binary");
    this.pid = child.pid;
    // Unused when the app has no inspector: a rejected promise nobody awaits must not crash the runner.
    this.inspector.promise.catch(() => undefined);
    child.stdout?.on("data", (chunk: Buffer) => this.collect(chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      this.collect(chunk);
      const match = INSPECTOR_LINE.exec(this.output);
      if (match) this.inspector.resolve(match[1]!);
    });
    child.once("error", (error) => {
      this.inspector.reject(error);
      this.exited.resolve();
    });
    child.once("exit", (code, signal) => {
      this.exit = { code, signal };
      this.inspector.reject(new Error(`Electron exited (${code ?? signal}) before the inspector was ready:\n${this.output}`));
      this.exited.resolve();
    });
    live.add(this);
  }

  private collect(chunk: Buffer): void {
    this.output = (this.output + chunk.toString("utf8")).slice(-65_536);
  }

  private requireCdp(): Cdp {
    if (!this.cdp) throw new Error("automation channel is not attached");
    return this.cdp;
  }

  async attach(): Promise<void> {
    if (this.cdp) return;
    if (!this.automation) throw new Error("launched without an automation channel");
    const url = await withinMs(this.inspector.promise, INSPECTOR_TIMEOUT_MS);
    if (url === null) throw new Error(`no inspector URL within ${INSPECTOR_TIMEOUT_MS} ms:\n${this.output}`);
    this.cdp = await Cdp.connect(url);
  }

  async detach(): Promise<void> {
    this.cdp?.close();
    this.cdp = null;
  }

  async waitForTrayReady(pollIntervalMs: number, timeoutMs: number): Promise<TrayReadyObservation> {
    const cdp = this.requireCdp();
    let polls = 0;
    let previousPollPerfMs: number | null = null;
    let lastError = "";
    for (;;) {
      if (this.exit)
        throw new Error(`Electron exited (${this.exit.code ?? this.exit.signal}) before the tray was ready:\n${this.output}`);
      polls += 1;
      let probe: TrayProbe | null = null;
      try {
        probe = parseTrayProbe(await cdp.evaluate(TRAY_PROBE));
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      const observedAtPerfMs = performance.now();
      if (probe && probe.menu > 0)
        return {
          observedAtPerfMs,
          previousPollPerfMs,
          polls,
          readyOnFirstPoll: polls === 1,
          inApp: {
            sinceTimeOriginMs: probe.now,
            timeOriginEpochMs: probe.origin,
            observedEpochMs: probe.epoch,
          },
        };
      if (probe) previousPollPerfMs = observedAtPerfMs;
      if (observedAtPerfMs - this.spawnPerfMs > timeoutMs)
        throw new Error(`tray menu not installed ${timeoutMs} ms after spawn (last error: ${lastError || "none"}):\n${this.output}`);
      await sleep(pollIntervalMs);
    }
  }

  async windows(): Promise<WindowState[]> {
    return parseWindows(await this.requireCdp().evaluate(WINDOWS_PROBE));
  }

  async openSurface(surface: Surface, timeoutMs: number): Promise<SurfaceOpening> {
    const opening = parseOpening(
      await this.requireCdp().evaluate(openSurfaceProbe(surface, timeoutMs), {
        awaitPromise: true,
        timeoutMs: timeoutMs + 5_000,
      }),
    );
    if (!opening.visible || !opening.rendered)
      throw new Error(`${surface} did not open with rendered cards: ${JSON.stringify(opening)}`);
    return opening;
  }

  async closeSurface(surface: Surface, timeoutMs: number): Promise<void> {
    const hidden = await this.requireCdp().evaluate(closeSurfaceProbe(surface, timeoutMs), {
      awaitPromise: true,
      timeoutMs: timeoutMs + 5_000,
    });
    if (hidden !== true) throw new Error(`${surface} stayed visible ${timeoutMs} ms after the close request`);
  }

  async appInfo(): Promise<{ info: Record<string, unknown>; labels: Record<number, string> }> {
    const cdp = this.requireCdp();
    const info = await cdp.evaluate(APP_INFO_PROBE);
    if (!isRecord(info)) throw new Error(`unexpected app info: ${JSON.stringify(info)}`);
    const labels: Record<number, string> = {};
    for (const metric of Array.isArray(info.metrics) ? info.metrics : []) {
      if (!isRecord(metric) || typeof metric.pid !== "number") continue;
      const detail = metric.name ?? metric.serviceName;
      labels[metric.pid] = `${String(metric.type)}${typeof detail === "string" ? ` ${detail}` : ""}`;
    }
    for (const window of await this.windows())
      if (window.osProcessId !== null) labels[window.osProcessId] = `Tab (${window.name} window)`;
    return { info, labels };
  }

  async quit(timeoutMs: number): Promise<QuitResult> {
    const started = performance.now();
    let requestError = "";
    if (this.cdp) {
      // The session that polled start-up keeps evaluating without `require` (observed); a fresh one does not.
      await this.detach();
      await this.attach();
      // The request can arrive while the main thread is busy: repeat it until it was accepted.
      while (!this.exit && performance.now() - started < timeoutMs) {
        try {
          await this.cdp.evaluate('require("electron").app.quit()', { timeoutMs: 3_000 });
          requestError = "";
          break;
        } catch (error) {
          requestError = error instanceof Error ? error.message : String(error);
          await sleep(100);
        }
      }
      // A connected inspector would hold the process open ("Waiting for the debugger to disconnect").
      await this.detach();
    } else {
      process.kill(this.pid, "SIGTERM");
    }
    let graceful = (await withinMs(this.exited.promise, Math.max(0, timeoutMs - (performance.now() - started)))) !== null;
    if (!graceful) {
      this.kill();
      await this.exited.promise;
    }
    const durationMs = performance.now() - started;
    this.reap();
    graceful &&= this.exit?.signal === null;
    return {
      graceful,
      exitCode: this.exit?.code ?? null,
      signal: this.exit?.signal ?? null,
      durationMs,
      ...(graceful ? {} : { outputTail: `${requestError}\n${this.output.slice(-1_500)}`.trim() }),
    };
  }

  /** Kills every process of the app's process group (renderers, GPU, helpers). */
  kill(): void {
    if (this.reaped) return;
    this.reap();
  }

  private reap(): void {
    this.reaped = true;
    live.delete(this);
    try {
      process.kill(-this.pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
  }
}

/** Creates the Electron driver for the app built in `baselineRoot`. */
export function createElectronDriver(baselineRoot: string): AppDriver {
  const appDir = path.join(baselineRoot, "dist", "electron", "UnPackaged");
  // node_modules may be a symlink to another checkout's: use the real path.
  const distDir = realpathSync(path.join(baselineRoot, "node_modules", "electron", "dist"));
  const binary = path.join(distDir, readFileSync(path.join(distDir, "..", "path.txt"), "utf8").trim());
  return {
    runtime: "electron",
    async launch(profileDir, { automation }) {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CLIPBOARD_DESKTOP_E2E: "1",
        CLIPBOARD_DESKTOP_USER_DATA: profileDir,
        CLIPBOARD_DESKTOP_E2E_KEY: E2E_KEY_STORE_KEY,
        // Endpoint descriptor, link secret, and socket stay inside this run.
        CLIPBOARD_NATIVE_HOST_CONFIG_DIR: path.join(profileDir, "native-host"),
      };
      // A tsx-injected NODE_OPTIONS would be loaded by the app; Playwright deletes it too.
      delete env.NODE_OPTIONS;
      delete env.ELECTRON_RUN_AS_NODE;
      const args = ["--no-sandbox", ...(automation ? ["--inspect=0"] : []), appDir];
      const spawnEpochMs = Date.now();
      const spawnPerfMs = performance.now();
      const child = spawn(binary, args, {
        cwd: baselineRoot,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        // Own process group: the whole tree can be killed and no stray helper keeps the flock.
        detached: true,
      });
      return new ElectronProcess(child, spawnEpochMs, spawnPerfMs, automation);
    },
  };
}
