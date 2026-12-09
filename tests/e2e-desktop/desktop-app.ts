import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { test } from "@playwright/test";
import { DesktopControl, type RuntimeStatus } from "./control";
import { CARGO_TARGET_DIR, E2E_KEY_STORE_KEY } from "./paths";
import { startWebDriver, stopWebDriver, type DesktopWebDriver } from "./webdriver";
import { seedProfile } from "./seed-profile";
import { parkNativePointer } from "./windows";
import { win32Agent } from "../windows/win32-agent-client";

const delay = async (milliseconds: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, milliseconds);
  await promise;
};

function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}


function sanitizedLogs(lines: readonly string[]): string {
  return `${JSON.stringify(lines.filter(Boolean).map((line) => {
    const level = /\b(ERROR|WARN|INFO|DEBUG|TRACE)\b/i.exec(line)?.[1]?.toUpperCase() ?? "OUTPUT";
    const source = /(?:src|crates|desktop)[/\\][\w./\\-]+|[\w-]+::[\w:]+/.exec(line)?.[0] ?? "tauri-driver";
    const code = /^DESKTOP_STARTUP_FAILED:([A-Z_]+)$/.exec(line)?.[1];
    return { level, source, message: "[message redacted]", ...(code ? { code } : {}) };
  }), null, 2)}\n`;
}

async function waitForControlFile(path: string, driver: ChildProcess): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (driver.exitCode !== null || driver.signalCode !== null) {
      throw new Error(`tauri-driver exited while the desktop runtime was starting (${driver.exitCode})`);
    }
    try {
      const text = await readFile(path, "utf8");
      const discovery = JSON.parse(text) as { port?: unknown; token?: unknown };
      if (Number.isInteger(discovery.port) && typeof discovery.token === "string" && discovery.token.length > 0) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    await delay(100);
  }
  throw new Error("Tauri runtime did not publish its E2E control discovery file within 30 seconds");
}

export interface DesktopLaunchOptions {
  userData?: string;
  env?: Record<string, string>;
}

export class DesktopApp {
  readonly userData: string;
  readonly controlPath: string;
  readonly control: DesktopControl;
  readonly driver: DesktopWebDriver;
  readonly driverProcess: ChildProcess;
  private readonly driverOutput: string[];
  private stopped = false;
  private evidenceSaved = false;

  private constructor(
    userData: string,
    controlPath: string,
    control: DesktopControl,
    browser: DesktopWebDriver,
    driverProcess: ChildProcess,
    driverOutput: string[],
  ) {
    this.userData = userData;
    this.controlPath = controlPath;
    this.control = control;
    this.driver = browser;
    this.driverProcess = driverProcess;
    this.driverOutput = driverOutput;
  }

  static async launch(options: DesktopLaunchOptions = {}): Promise<DesktopApp> {
    // A real pointer left over a row by an earlier test would hover it in this one.
    if (process.platform === "linux" || process.platform === "win32") await parkNativePointer();
    // The watcher seeds its "already seen" set from the clipboard at startup. On Windows the
    // clipboard outlives the earlier test's app (run 48426527040: "warmup clip" left by one test
    // was never captured in the next); empty it, as an X11 clipboard empties with its owner.
    if (process.platform === "win32") await (await win32Agent()).clear();
    const ownsUserData = options.userData === undefined;
    const userData = options.userData ?? await mkdtemp(join(tmpdir(), "kb-tauri-e2e-"));
    await mkdir(userData, { recursive: true });
    if (ownsUserData && options.env?.CLIPBOARD_DESKTOP_ONBOARDING !== "1") {
      await seedProfile(userData);
    }
    const controlPath = join(userData, "e2e-control.json");
    await rm(controlPath, { force: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLIPBOARD_DESKTOP_E2E: "1",
      CLIPBOARD_DESKTOP_USER_DATA: userData,
      CLIPBOARD_DESKTOP_E2E_KEY: E2E_KEY_STORE_KEY,
      CLIPBOARD_DESKTOP_E2E_CONTROL: controlPath,
      CLIPBOARD_NATIVE_HOST_CONFIG_DIR: join(userData, "native-host"),
      CARGO_TARGET_DIR,
      TZ: "UTC",
      ...options.env,
    };
    await mkdir(env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR!, { recursive: true });

    const started = await startWebDriver(env);
    let control: DesktopControl | undefined;
    let runtimePid: number | undefined;
    try {
      await waitForControlFile(controlPath, started.driverProcess);
      control = await DesktopControl.fromDiscovery(controlPath);
      const app = new DesktopApp(
        userData,
        controlPath,
        control,
        started.browser,
        started.driverProcess,
        started.driverOutput,
      );
      for (let elapsed = 0; elapsed < 30_000; elapsed += 100) {
        const status = await app.control.runtimeStatus();
        runtimePid = status.pid;
        if (status.ready === true && status.trayReady === true) return app;
        if ((await app.control.windowInfo("first-run")).visible) return app;
        await delay(100);
      }
      throw new Error("Tauri runtime and tray did not become ready within 30 seconds");
    } catch (error) {
      control?.close();
      if (runtimePid !== undefined && exists(runtimePid)) {
        try {
          process.kill(runtimePid, "SIGTERM");
        } catch {
          // It may have exited between the process check and signal.
        }
      }
      await stopWebDriver(started.browser, started.driverProcess);
      if (ownsUserData) await rm(userData, { recursive: true, force: true });
      throw error;
    }
  }

  async status(): Promise<RuntimeStatus> {
    return this.control.runtimeStatus();
  }

  private async saveEvidence(): Promise<void> {
    if (this.evidenceSaved) return;
    this.evidenceSaved = true;
    const artifactRoot = process.env.CLIPBOARD_DESKTOP_E2E_ARTIFACT_ROOT;
    if (!artifactRoot) return;
    let testId = "desktop-e2e";
    let retry = 0;
    try {
      const info = test.info();
      testId = info.testId.replaceAll(/[^a-z0-9._-]+/gi, "_").slice(0, 120);
      retry = info.retry;
    } catch {
      // A launch outside a Playwright test has no per-test artifact scope.
    }
    const directory = join(artifactRoot, "evidence", testId, `attempt-${retry}`);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const status = await this.control.runtimeStatus().catch(() => null);
    const visible = new Set<string>();
    if (status) {
      for (const label of ["first-run", "settings", "tooltip", "armory"] as const) {
        if ((await this.control.windowInfo(label)).visible) visible.add(label);
      }
    }
    const handles = visible.size > 0 ? await this.driver.getWindowHandles().catch(() => [] as string[]) : [];
    let index = 0;
    for (const handle of handles) {
      try {
        await this.driver.switchToWindow(handle);
        const label = await this.driver.execute(() =>
          (window as unknown as { __TAURI_INTERNALS__: { metadata: { currentWindow: { label: string } } } })
            .__TAURI_INTERNALS__.metadata.currentWindow.label,
        );
        if (!visible.has(label)) continue;
        await this.driver.execute(() => {
          const redact = (root: Document | ShadowRoot): void => {
            for (const field of root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
              field.value = "[REDACTED]";
            }
            for (const node of root.querySelectorAll<HTMLElement>(
              '[data-testid="pairing-code"], [data-testid*="recovery" i], [data-testid*="secret" i], [class*="recovery" i], [class*="secret" i], [class*="sensitive" i]',
            )) {
              node.textContent = "[REDACTED]";
            }
            for (const node of root.querySelectorAll<HTMLElement>("*")) {
              if (/^(?:[A-Z2-9]{5}-){7}[A-Z2-9]{5}$/.test(node.innerText?.trim() ?? "")) {
                node.textContent = "[REDACTED]";
              }
              if (node.shadowRoot) redact(node.shadowRoot);
            }
          };
          redact(document);
        });
        await this.driver.saveScreenshot(join(directory, `window-${index++}.png`));
      } catch {
        // A window can be destroyed while the runtime is shutting down.
      }
    }
    await writeFile(join(directory, "tauri-driver.log.json"), sanitizedLogs(this.driverOutput), { mode: 0o600 });
    await writeFile(join(directory, "evidence.json"), JSON.stringify({
      profile: "synthetic-isolated-userData",
      processId: status?.pid ?? null,
      screenshotCount: index,
      capturedAt: new Date().toISOString(),
    }, null, 2) + "\n", { mode: 0o600 });
  }

  async waitForExit(timeoutMs = 10_000): Promise<void> {
    const status = await this.control.runtimeStatus().catch(() => null);
    if (!status) return;
    for (let elapsed = 0; elapsed < timeoutMs; elapsed += 100) {
      if (!exists(status.pid)) return;
      await delay(100);
    }
    throw new Error(`Tauri app process ${status.pid} did not exit within ${timeoutMs} ms`);
  }

  async stop(options: { crash?: boolean } = {}): Promise<void> {
    if (this.stopped) return;
    let failure: unknown;
    try {
      // A crash must interrupt live work, not wait for screenshot/evidence RPCs.
      if (!options.crash) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.saveEvidence(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("Desktop evidence capture exceeded 10 seconds")), 10_000);
            }),
          ]);
        } catch (error) {
          failure = error;
        } finally {
          clearTimeout(timer);
        }
      }
      const status = await this.control.runtimeStatus().catch(() => null);
      if (status && options.crash) {
        process.kill(status.pid, "SIGKILL");
      } else if (status) {
        await this.control.quit().catch(() => undefined);
      }
      if (status) {
        for (let elapsed = 0; elapsed < 10_000; elapsed += 100) {
          if (!exists(status.pid)) break;
          await delay(100);
        }
      }
      if (status && !options.crash && exists(status.pid)) {
        failure ??= new Error("Tauri did not exit after its graceful shutdown request");
      }
    } finally {
      this.control.close();
      await stopWebDriver(this.driver, this.driverProcess);
      this.stopped = true;
    }
    if (failure) throw failure;
  }

  async close(): Promise<void> {
    try {
      await this.stop();
    } finally {
      await rm(this.userData, { recursive: true, force: true });
    }
  }
}

export async function launchDesktop(
  userData?: string,
  env: Record<string, string> = {},
): Promise<DesktopApp> {
  return DesktopApp.launch({ userData, env });
}
