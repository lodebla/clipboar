import { spawn, type ChildProcess } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { remote } from "webdriverio";
import { DESKTOP_BINARY, TAURI_DRIVER_PATH } from "./paths";

export type DesktopWebDriver = WebdriverIO.Browser;

export interface StartedWebDriver {
  browser: DesktopWebDriver;
  driverProcess: ChildProcess;
  driverOutput: string[];
}

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a local WebDriver port");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

/**
 * Waits until every port accepts connections. tauri-driver listens before the WebKitWebDriver it
 * spawned on the native port does; a session request in between is forwarded to a closed port
 * and the socket drops (UND_ERR_SOCKET), most often while a previous app still loads the machine.
 */
async function waitForDriver(ports: readonly number[], child: ChildProcess): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const deadline = setTimeout(() => reject(new Error("tauri-driver did not start its WebDriver listeners")), 20_000);
  const pending = [...ports];
  const poll = () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      reject(new Error(`tauri-driver exited before accepting WebDriver requests (code ${child.exitCode})`));
      return;
    }
    const socket = createConnection({ host: "127.0.0.1", port: pending[0]! });
    socket.once("connect", () => {
      socket.destroy();
      pending.shift();
      if (pending.length === 0) resolve();
      else poll();
    });
    socket.once("error", () => {
      socket.destroy();
      setTimeout(poll, 100);
    });
  };
  poll();
  try {
    await promise;
  } finally {
    clearTimeout(deadline);
  }
}

export async function stopDriverProcess(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    await new Promise<void>((resolve) => {
      killer.once("exit", () => resolve());
      killer.once("error", () => resolve());
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return;
  }
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, 2_000);
      child.once("exit", () => { clearTimeout(timeout); resolve(); });
    });
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export async function stopWebDriver(browser: DesktopWebDriver, child: ChildProcess): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      browser.deleteSession().catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 3_000); }),
    ]);
  } finally {
    clearTimeout(timer);
    await stopDriverProcess(child);
  }
}

export async function startWebDriver(env: NodeJS.ProcessEnv): Promise<StartedWebDriver> {
  const port = await reservePort();
  let nativePort: number;
  do { nativePort = await reservePort(); } while (nativePort === port);
  const output: string[] = [];
  const args = ["--port", String(port), "--native-port", String(nativePort)];
  if (process.env.TAURI_NATIVE_DRIVER) args.push("--native-driver", process.env.TAURI_NATIVE_DRIVER);
  const driverProcess = spawn(TAURI_DRIVER_PATH, args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  for (const source of [driverProcess.stdout, driverProcess.stderr]) {
    source?.setEncoding("utf8");
    let buffered = "";
    source?.on("data", (chunk: string) => {
      buffered += chunk;
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        output.push(line);
        if (output.length > 2_000) output.shift();
      }
    });
  }
  try {
    await waitForDriver([port, nativePort], driverProcess);
  } catch (error) {
    await stopDriverProcess(driverProcess);
    throw error;
  }
  let browser: DesktopWebDriver;
  try {
    const capabilities: WebdriverIO.Capabilities & { "tauri:options": { application: string } } = {
      "tauri:options": { application: DESKTOP_BINARY },
    };
    browser = await remote({
      hostname: "127.0.0.1",
      port,
      path: "/",
      logLevel: "warn",
      connectionRetryCount: 0,
      connectionRetryTimeout: 15_000,
      capabilities,
    });
  } catch (error) {
    await stopDriverProcess(driverProcess);
    throw error;
  }
  return { browser, driverProcess, driverOutput: output };
}
