/** Spawn-to-tray and whole-process-tree memory, using the same protocol as the saved baseline. */
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import {
  PROTOCOL, captureHost, captureLoad, killProcessTree, median, runSummary,
  sleep, snapshotTree, waitForQuietBox,
} from "./metrics";

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}
const binaryOption = option("--binary");
const profileOption = option("--profile");
const outputOption = option("--output");
if (!binaryOption || !profileOption || !outputOption) {
  throw new Error("Usage: tsx scripts/perf/tauri-measure.ts --binary <release-e2e-binary> --profile <synthetic-10k-500-userData> --output <report.json>");
}
const binary = resolve(binaryOption);
const sourceProfile = resolve(profileOption);
const output = resolve(outputOption);
let nextId = 0;

interface Discovery { port: number; token: string }
async function discovery(file: string): Promise<Discovery> {
  const value: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!value || typeof value !== "object" || !("port" in value) || !("token" in value)
    || !Number.isInteger(value.port) || Number(value.port) < 1 || Number(value.port) > 65535
    || typeof value.token !== "string" || value.token.length < 16) {
    throw new Error("Invalid test-control discovery file");
  }
  return value as Discovery;
}
async function request(control: Discovery, method: string): Promise<unknown> {
  const { promise, resolve: resolveReply, reject } = Promise.withResolvers<unknown>();
  const socket = connect(control.port, "127.0.0.1");
  const id = ++nextId;
  let pending = "";
  socket.setEncoding("utf8");
  socket.setTimeout(5000, () => socket.destroy(new Error("Test control request timed out")));
  socket.once("error", reject);
  socket.once("connect", () => socket.write(`${JSON.stringify({ id, token: control.token, method, params: {} })}\n`));
  socket.on("data", (chunk: string) => {
    pending += chunk;
    if (pending.length > 1024 * 1024) return socket.destroy(new Error("Oversized control response"));
    const newline = pending.indexOf("\n");
    if (newline < 0) return;
    try {
      const reply = JSON.parse(pending.slice(0, newline));
      if (reply.id !== id) throw new Error("Mismatched control response");
      if (reply.error !== undefined) throw new Error(String(reply.error));
      resolveReply(reply.result);
    } catch (error) { reject(error); }
    socket.destroy();
  });
  socket.once("close", () => reject(new Error("Test control closed before its reply")));
  return promise;
}

async function launch(userData: string, memory: boolean) {
  await waitForQuietBox();
  const loadBefore = captureLoad();
  const controlFile = join(userData, "perf-control.json");
  await rm(controlFile, { force: true });
  const start = performance.now();
  const child = spawn(binary, [], { env: {
    ...process.env,
    CLIPBOARD_DESKTOP_E2E: "1",
    CLIPBOARD_DESKTOP_E2E_KEY: "7".repeat(64),
    CLIPBOARD_DESKTOP_USER_DATA: userData,
    CLIPBOARD_NATIVE_HOST_CONFIG_DIR: join(userData, "native-host"),
    CLIPBOARD_DESKTOP_E2E_CONTROL: controlFile,
  }, stdio: ["ignore", "ignore", "ignore"] });
  if (!child.pid) throw new Error("Failed to spawn desktop binary");
  const exitSignal = Promise.withResolvers<{ code: number | null; signal: string | null }>();
  const exited = exitSignal.promise;
  child.once("error", exitSignal.reject);
  child.once("exit", (code, signal) => exitSignal.resolve({ code, signal }));
  let control: Discovery | undefined;
  try {
    let polls = 0;
    let readyAt = 0;
    let previousPollMs: number | null = null;
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("Desktop exited before tray readiness");
      const elapsed = performance.now() - start;
      if (elapsed > PROTOCOL.trayReadyTimeoutMs) throw new Error("Desktop tray readiness timed out");
      if (!control) {
        try { control = await discovery(controlFile); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      if (control) {
        const state = await request(control, "runtimeStatus") as { trayReady?: boolean };
        polls += 1;
        if (state.trayReady === true) { readyAt = performance.now(); break; }
        previousPollMs = performance.now() - start;
      }
      await sleep(PROTOCOL.trayPollIntervalMs);
    }
    const samples = [];
    if (memory) {
      await sleep(Math.max(0, readyAt + PROTOCOL.idleAfterTrayReadyMs - performance.now()));
      const sampleStart = performance.now();
      for (const offset of PROTOCOL.memorySampleOffsetsMs) {
        await sleep(Math.max(0, sampleStart + offset - performance.now()));
        samples.push(snapshotTree(child.pid));
      }
    }
    const quitAt = performance.now();
    // The quit response may be dropped as the authenticated listener drains.
    await request(control!, "quit").catch(() => undefined);
    const deadline = Promise.withResolvers<never>();
    const timeout = setTimeout(() => deadline.reject(new Error("Desktop quit timed out")), PROTOCOL.quitTimeoutMs);
    const exit = await Promise.race([exited, deadline.promise]).finally(() => clearTimeout(timeout));
    if (exit.code !== 0) throw new Error(`Desktop quit failed (${exit.code ?? exit.signal})`);
    return { trayReadyMs: readyAt - start, previousPollMs, polls, loadBefore, memory: samples,
      quit: { ...exit, durationMs: performance.now() - quitAt } };
  } finally {
    if (child.exitCode === null && child.signalCode === null) killProcessTree(child.pid);
    await rm(controlFile, { force: true });
  }
}

async function main(): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "clipboar-tauri-perf-"));
  const seeded = join(base, "seeded");
  await cp(sourceProfile, seeded, { recursive: true });
  const report: Record<string, unknown> = { schemaVersion: 1, runtime: "tauri", binary, host: captureHost(), protocol: PROTOCOL,
    note: "Release-mode e2e binary, bare spawn; no WebDriver/inspector attached. Memory includes every descendant WebKit process. Fresh process launches with warm filesystem cache, as in the saved baseline." };
  try {
    for (const profile of ["empty", "seeded"] as const) {
      const launches = [];
      for (let i = 0; i < PROTOCOL.launchesPerProfile; i += 1) {
        const dir = profile === "seeded" ? seeded : await mkdtemp(join(base, "empty-"));
        launches.push(await launch(dir, false));
      }
      report[profile] = { launches, trayReadyMs: runSummary(launches.map((run) => run.trayReadyMs)) };
      await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
    }
    const runs = [];
    for (let i = 0; i < PROTOCOL.memoryRepetitions; i += 1) runs.push(await launch(seeded, true));
    const allSamples = runs.flatMap((run) => run.memory);
    report.idle = { runs, processCount: median(allSamples.map((sample) => sample.processCount)),
      rssMiB: median(allSamples.map((sample) => sample.rssKiB)) / 1024,
      pssMiB: median(allSamples.map((sample) => sample.pssKiB)) / 1024 };
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
