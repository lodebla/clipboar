#!/usr/bin/env tsx
/**
 * Real Windows ready-latency/RSS benchmark (no Linux stub measurements).
 * npx tsx tests/windows/helper-startup-bench.ts --iterations 30 [--helper <exe>] [--mode paste|clipboard|both]
 * Run after a cold login as well as warm; keep those reports separate.
 * RSS is sampled after ready via tasklist (its Mem Usage working-set value,
 * rounded to KiB). It is not a peak-RSS or cold-cache measurement.
 */
import { execFileSync, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const HELPER_NAME = "clipboard-win-helper.exe";

export function resolveWinHelperPath(options: {
  override?: string;
  env?: NodeJS.ProcessEnv;
  root?: string;
} = {}): string {
  const root = options.root ?? ROOT;
  const env = options.env ?? process.env;
  const explicit = options.override ?? env.CLIPBOARD_WIN_HELPER;
  const isFile = (candidate: string): boolean => {
    const path = isAbsolute(candidate) ? candidate : resolve(root, candidate);
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };
  if (explicit) {
    const path = isAbsolute(explicit) ? explicit : resolve(root, explicit);
    if (!isFile(path))
      throw new Error(`Windows helper override is not a file: ${path}`);
    return path;
  }
  const candidates = [
    join(root, "dist", "win-helper", HELPER_NAME),
    join(root, "resources", "win-helper", HELPER_NAME),
    ...[env.LOCALAPPDATA, env.ProgramFiles]
      .filter((directory): directory is string => Boolean(directory))
      .flatMap((directory) => [
        join(directory, "ClipBoard Manager", "resources", "win-helper", HELPER_NAME),
        join(directory, "Programs", "ClipBoard Manager", "resources", "win-helper", HELPER_NAME),
      ]),
  ];
  const helper = candidates.find(isFile);
  if (!helper) {
    throw new Error(
      "Windows helper is unavailable; build it with scripts/build-win-helper.mjs or pass --helper",
    );
  }
  return isAbsolute(helper) ? helper : resolve(root, helper);
}

type HelperMode = "paste" | "clipboard";

/** Nearest-rank percentiles keep every observation, including a slow first run. */
export function summarizeSamples(values: readonly number[]): { p50: number; p95: number; min: number; max: number } {
  if (values.length === 0 || values.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error("Expected finite non-negative benchmark samples");
  }
  const sorted = [...values].sort((left, right) => left - right);
  return {
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1]!,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
    min: sorted[0]!, max: sorted[sorted.length - 1]!,
  };
}

/** tasklist CSV quotes the grouped, localized Mem Usage column. */
export function parseTasklistRss(output: string, pid: number): number {
  for (const line of output.split(/\r?\n/)) {
    const row = /^"[^"]*","(\d+)","[^"]*","[^"]*","([^"]*)"/.exec(line.trim());
    if (row && Number(row[1]) === pid) {
      const kib = Number(row[2]!.replace(/\D/g, ""));
      if (Number.isSafeInteger(kib) && kib > 0) return kib * 1024;
    }
  }
  throw new Error("tasklist did not report helper working-set memory");
}

async function measure(helper: string, mode: HelperMode): Promise<{ readyMs: number; rssBytes: number }> {
  const ready = Promise.withResolvers<number>();
  const closed = Promise.withResolvers<void>();
  const started = performance.now();
  const child = spawn(helper, mode === "paste" ? ["paste"] : ["clipboard", "--owner-pid", String(process.pid)], {
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  let received = "";
  const timeout = setTimeout(() => {
    ready.reject(new Error("Helper did not become ready within 10 seconds"));
    child.kill();
  }, 10_000);
  child.once("error", () => ready.reject(new Error("Unable to start Windows helper")));
  child.once("close", () => {
    clearTimeout(timeout);
    closed.resolve();
    ready.reject(new Error("Helper exited before ready"));
  });
  child.stdin.on("error", () => ready.reject(new Error("Helper stdin failed")));
  child.stderr.on("data", () => ready.reject(new Error("Helper wrote unexpected stderr")));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    received += chunk;
    if (Buffer.byteLength(received, "utf8") > 64 * 1024) {
      ready.reject(new Error("Helper exceeded the output line cap"));
      return;
    }
    if (!received.includes("\n")) return;
    try {
      const event = JSON.parse(received.trim()) as { event?: string; version?: number };
      if (event.event !== "ready" || event.version !== 1) throw new Error();
      ready.resolve(performance.now() - started);
    } catch {
      ready.reject(new Error("Helper did not emit the v1 ready event"));
    }
  });
  try {
    const readyMs = await ready.promise;
    clearTimeout(timeout);
    const output = execFileSync("tasklist.exe", ["/FI", `PID eq ${child.pid}`, "/FO", "CSV", "/NH"], {
      encoding: "utf8", windowsHide: true, timeout: 5_000, maxBuffer: 64 * 1024,
    });
    return { readyMs, rssBytes: parseTasklistRss(output, child.pid!) };
  } finally {
    clearTimeout(timeout);
    child.stdin.end();
    const terminate = setTimeout(() => child.kill(), 2_000);
    try { await closed.promise; }
    finally { clearTimeout(terminate); }
  }
}

async function main(): Promise<void> {
  if (process.argv.includes("--help")) {
    console.log("Usage: npx tsx tests/windows/helper-startup-bench.ts [--iterations 30] [--helper <exe>] [--mode paste|clipboard|both]");
    return;
  }
  let iterations = 30;
  let mode = "both";
  let override: string | undefined;
  for (let index = 2; index < process.argv.length; index += 2) {
    const option = process.argv[index];
    const value = process.argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${option}`);
    if (option === "--iterations") {
      if (!/^\d+$/.test(value)) throw new Error("--iterations must be between 1 and 1000");
      iterations = Number(value);
    } else if (option === "--helper") override = value;
    else if (option === "--mode") mode = value;
    else throw new Error(`Unknown option ${option}`);
  }
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 1000) {
    throw new Error("--iterations must be between 1 and 1000");
  }
  if (!["paste", "clipboard", "both"].includes(mode)) throw new Error("--mode must be paste, clipboard, or both");
  if (process.platform !== "win32") throw new Error("This benchmark requires real Windows Win32 APIs");
  const helper = resolveWinHelperPath({ override });
  const modes: HelperMode[] = mode === "both" ? ["paste", "clipboard"] : [mode as HelperMode];
  const reports = [];
  for (const selected of modes) {
    const samples = [];
    for (let index = 0; index < iterations; index += 1) samples.push(await measure(helper, selected));
    reports.push({
      mode: selected, iterations,
      readyMs: summarizeSamples(samples.map((sample) => sample.readyMs)),
      rssBytes: summarizeSamples(samples.map((sample) => sample.rssBytes)),
      samples,
    });
  }
  console.log(JSON.stringify({
    measuredAt: new Date().toISOString(), helper, platform: process.platform, arch: process.arch,
    rssMethod: "tasklist post-ready working set (KiB precision; not peak)", reports,
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
