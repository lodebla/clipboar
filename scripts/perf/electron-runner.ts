#!/usr/bin/env tsx
/**
 * Electron performance baseline runner (see `metrics.ts` for the metric definitions).
 *
 * The code under measurement is NOT the live worktree: it is the pristine checkout
 * named by `ELECTRON_BASELINE_ROOT` (a detached `git worktree` of the baseline
 * commit with `node_modules` symlinked). This script, `metrics.ts` and the output
 * live in the tooling worktree that contains `scripts/perf/`.
 *
 *   export ELECTRON_BASELINE_ROOT=/workspace/klipboard/wt-electron-baseline
 *   cd "$ELECTRON_BASELINE_ROOT"
 *   R=/workspace/klipboard/wt-tauri/scripts/perf/electron-runner.ts
 *   flock /tmp/clipboard-heavy.lock npx tsx $R build [--runs 2]      # build facts, keeps dist/electron/UnPackaged
 *   flock /tmp/clipboard-heavy.lock npx tsx $R bundle                # bundle sizes + compression estimates
 *   flock /tmp/clipboard-heavy.lock npx tsx $R spec --run 1          # E2E performance spec (repeat for 2, 3)
 *   flock /tmp/clipboard-heavy.lock npx tsx $R startup               # spawn -> tray-ready, seeded + empty
 *   flock /tmp/clipboard-heavy.lock npx tsx $R memory                # idle RSS/PSS (+ unattended control)
 *   npx tsx $R host                                                  # machine + versions
 *   npx tsx /workspace/klipboard/wt-tauri/scripts/perf/summary.ts    # markdown tables from the JSON
 *
 * Every measuring command writes its section of `docs/perf/electron-baseline.json`
 * (`--out` overrides, `--smoke` shrinks scale/waits and is meant for a throwaway `--out`).
 * The caller wraps measuring commands in the shared heavy-command flock; the runner
 * re-executes itself under its own `xvfb-run -a` display where one is needed.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isRecord } from "../../src/shared/type-guards";
import { ensureOwnXvfb, installCleanupHandlers, runMemory, runStartup } from "./electron-measure";
import {
  PROTOCOL,
  captureHost,
  captureLoad,
  compressedEstimate,
  killProcessTree,
  largestChildren,
  measureTree,
  medianOfSpecReports,
  mergeJsonFile,
  parseSpecReport,
  readJsonRecord,
  readVmCounters,
  vmDelta,
  waitForQuietBox,
  type SpecReport,
} from "./metrics";

/** Where `scripts/perf` and `docs/perf` live. */
const TOOLING_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** The checkout whose Electron app is built and measured. */
const BASELINE_ROOT = path.resolve(process.env.ELECTRON_BASELINE_ROOT ?? TOOLING_ROOT);
const APP_DIR = path.join(BASELINE_ROOT, "dist", "electron", "UnPackaged");
const DOCS_DIR = path.join(TOOLING_ROOT, "docs", "perf");
const DEFAULT_OUT = path.join(DOCS_DIR, "electron-baseline.json");
const SPEC_FILE = "tests/e2e-electron/desktop-performance.spec.ts";
/** The spec's own test timeout is 6 minutes (`test.setTimeout(360_000)`); beyond this it is hung. */
const SPEC_TIMEOUT_MS = 12 * 60_000;
const SPEC_COMMAND = [
  "xvfb-run",
  "-a",
  "npx",
  "playwright",
  "test",
  "--config",
  "playwright.electron.config.ts",
  SPEC_FILE,
];

/** Untracked state `git status` reports for the baseline checkout that is not a source change. */
const IGNORED_STATUS = /^\?\? (node_modules|dist|test-results)\/?$/;

const tail = (text: string, bytes: number): string => text.slice(Math.max(0, text.length - bytes));

function git(root: string, ...args: string[]): string {
  return spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).stdout.trim();
}

/** Commit and cleanliness of the measured checkout. */
function baselineGit() {
  const dirty = git(BASELINE_ROOT, "status", "--porcelain")
    .split("\n")
    .filter((line) => line && !IGNORED_STATUS.test(line));
  return {
    root: BASELINE_ROOT,
    commit: git(BASELINE_ROOT, "rev-parse", "HEAD"),
    subject: git(BASELINE_ROOT, "log", "-1", "--format=%s"),
    committedAt: git(BASELINE_ROOT, "log", "-1", "--format=%cI"),
    dirtyFiles: dirty,
  };
}

/** `version` of a package.json, validated at runtime. */
function manifestVersion(file: string): string {
  const manifest: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (isRecord(manifest) && typeof manifest.version === "string") return manifest.version;
  throw new Error(`${file}: no version`);
}

const packageVersion = (name: string): string =>
  manifestVersion(path.join(BASELINE_ROOT, "node_modules", name, "package.json"));

/** The checkout's installed Electron runtime directory (real path: node_modules may be a symlink). */
const electronDistDir = (): string =>
  realpathSync(path.join(BASELINE_ROOT, "node_modules", "electron", "dist"));

function dpkgVersion(name: string): string | null {
  const result = spawnSync("dpkg-query", ["-W", "-f=${Version}", name], { encoding: "utf8" });
  const version = result.status === 0 ? result.stdout.trim() : "";
  return version || null;
}

interface Completion {
  code: number | null;
  output: string;
  wallMs: number;
  /** True when the watchdog killed the command's whole process tree. */
  timedOut: boolean;
}

/** Runs a command to completion (or until `timeoutMs`), capturing the output tail and exit status. */
function runToCompletion(
  command: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<Completion> {
  const { promise, resolve, reject } = Promise.withResolvers<Completion>();
  const started = performance.now();
  const child = spawn(command[0]!, command.slice(1), {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let timedOut = false;
  // A hung run must not hold the shared heavy-command lock: kill everything it started.
  const watchdog =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          killProcessTree(child.pid!);
        }, options.timeoutMs);
  const collect = (chunk: Buffer): void => {
    output = tail(output + chunk.toString("utf8"), 64 * 1024);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.once("error", reject);
  child.once("close", (code) => {
    clearTimeout(watchdog);
    resolve({ code, output, wallMs: performance.now() - started, timedOut });
  });
  return promise;
}

// ---------------------------------------------------------------------------
// host
// ---------------------------------------------------------------------------

async function commandHost(out: string): Promise<void> {
  const xvfbRun = readFileSync("/usr/bin/xvfb-run", "utf8");
  const environment = {
    host: captureHost(),
    versions: {
      electron: packageVersion("electron"),
      electronRuntimeFile: readFileSync(path.join(electronDistDir(), "version"), "utf8").trim(),
      playwright: packageVersion("@playwright/test"),
      tsx: packageVersion("tsx"),
      launcherNode: process.version,
      xvfbPackage: dpkgVersion("xvfb"),
      xorgServerPackage: dpkgVersion("xserver-xorg-core"),
    },
    xvfb: {
      command: "xvfb-run -a (default server args)",
      defaultServerArgs: /^XVFBARGS="([^"]*)"/m.exec(xvfbRun)?.[1] ?? null,
    },
    oomScoreAdj: readFileSync("/proc/self/oom_score_adj", "utf8").trim(),
    baselineCheckout: baselineGit(),
    toolingCheckout: {
      root: TOOLING_ROOT,
      head: git(TOOLING_ROOT, "rev-parse", "HEAD"),
      note: "scripts/perf and docs/perf are new, uncommitted files of the tooling worktree",
    },
  };
  await mergeJsonFile(out, { schemaVersion: 1, runtime: "electron", environment });
  console.log(JSON.stringify(environment, null, 2));
}

// ---------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------

async function commandBuild(out: string, runs: number): Promise<void> {
  const before = baselineGit();
  const builds = [];
  for (let run = 1; run <= runs; run += 1) {
    const loadBefore = captureLoad();
    const result = await runToCompletion([process.execPath, "scripts/build-electron.mjs", "--skip-pkg"], {
      cwd: BASELINE_ROOT,
    });
    builds.push({
      run,
      command: "node scripts/build-electron.mjs --skip-pkg",
      wallSeconds: result.wallMs / 1000,
      exitCode: result.code,
      loadBefore,
      vm: vmDelta(loadBefore.vm, readVmCounters()),
      outputTail: tail(result.output, 2_000),
    });
    if (result.code !== 0) throw new Error(`build failed:\n${result.output}`);
  }
  await mergeJsonFile(out, {
    build: {
      measuredCheckout: before,
      checkoutAfterBuild: baselineGit(),
      wallSeconds: builds.map((build) => build.wallSeconds),
      runs: builds,
      note: "Run 1 is the first build in the fresh worktree; the app directory of the last run is the one measured.",
    },
  });
  console.log(builds.map((build) => `${build.run}: ${build.wallSeconds.toFixed(1)} s`).join("\n"));
}

// ---------------------------------------------------------------------------
// bundle
// ---------------------------------------------------------------------------

/** Installer sizes the measured commit's own documentation recorded (cited, never estimated). */
function recordedInstallers() {
  const doc = "docs/plans/desktop-app-implementation-plan.md";
  const lines = readFileSync(path.join(BASELINE_ROOT, doc), "utf8").split("\n");
  const found = [];
  for (const [index, line] of lines.entries()) {
    const exact = /ClipBoard Manager Setup (\d+\.\d+\.\d+)\.exe`, ([\d,]+) bytes/.exec(line);
    const approximate = /ClipBoard Manager Setup (\d+\.\d+\.\d+)\.exe`[^()]*\((\d+) MB/.exec(line);
    if (exact)
      found.push({ version: exact[1]!, bytes: Number(exact[2]!.replaceAll(",", "")), precision: "exact", source: `${doc}:${index + 1}` });
    else if (approximate)
      found.push({ version: approximate[1]!, bytes: Number(approximate[2]) * 1_000_000, precision: "approximate (stated in MB)", source: `${doc}:${index + 1}` });
  }
  return found;
}

async function commandBundle(out: string): Promise<void> {
  if (!existsSync(path.join(APP_DIR, "package.json"))) throw new Error(`no build at ${APP_DIR}: run \`build\` first`);
  const runtimeDir = electronDistDir();
  const app = measureTree(APP_DIR);
  const runtime = measureTree(runtimeDir);
  const entries: Array<readonly [string, string]> = [
    [path.dirname(APP_DIR), path.basename(APP_DIR)],
    [path.dirname(runtimeDir), path.basename(runtimeDir)],
  ];
  const gzip = await compressedEstimate("gzip -9", "gzip -9", entries);
  const xz = await compressedEstimate("xz -6 -T2", "xz -6 -T2", entries);
  const hostDir = path.join(BASELINE_ROOT, "dist", "native-host");
  await mergeJsonFile(out, {
    bundle: {
      unpackagedApp: { ...app, largest: largestChildren(APP_DIR, 6) },
      electronRuntime: { ...runtime, largest: largestChildren(runtimeDir, 8) },
      combinedApparentBytes: app.apparentBytes + runtime.apparentBytes,
      combinedDiskBytes: app.diskBytes + runtime.diskBytes,
      compressedEstimates: [gzip, xz],
      zstd: "not installed on this box (`zstd` missing): gzip -9 is the required estimate, xz -6 a closer proxy for NSIS/LZMA",
      nativeHost: {
        dir: hostDir,
        files: readdirSync(hostDir).map((name) => ({
          name,
          bytes: measureTree(path.join(hostDir, name)).apparentBytes,
        })),
        note: "Linux host binary built earlier by scripts/build-native-host.mjs and copied from the tooling worktree; not rebuilt by this baseline",
      },
      windowsInstaller: {
        buildable: false,
        reason: "The NSIS installer needs the Windows packaging step (wine/signing); `build-electron.mjs --skip-pkg` stops before it.",
        recordedBySourceControl: recordedInstallers(),
        currentPackageVersion: manifestVersion(path.join(BASELINE_ROOT, "package.json")),
      },
    },
  });
  console.log(
    `app ${app.apparentBytes} B + runtime ${runtime.apparentBytes} B = ${app.apparentBytes + runtime.apparentBytes} B; gzip -9 ${gzip.bytes} B; xz ${xz.bytes} B`,
  );
}

// ---------------------------------------------------------------------------
// spec
// ---------------------------------------------------------------------------

/** Runs the unmodified E2E performance spec once and records its verbatim report. */
async function commandSpec(out: string, run: number): Promise<void> {
  if (!existsSync(path.join(APP_DIR, "package.json"))) throw new Error(`no build at ${APP_DIR}: run \`build\` first`);
  const resultsDir = path.join(BASELINE_ROOT, "test-results");
  rmSync(resultsDir, { recursive: true, force: true });
  // Other sessions share this machine without taking the heavy-command lock: start on a quiet box.
  const quietBefore = await waitForQuietBox({ ...PROTOCOL.quiet, maxWaitMs: 120_000 });
  const loadBefore = captureLoad();
  const startedAt = new Date().toISOString();
  const result = await runToCompletion(SPEC_COMMAND, {
    cwd: BASELINE_ROOT,
    env: { ...process.env, ELECTRON_E2E_SKIP_BUILD: "1" },
    timeoutMs: SPEC_TIMEOUT_MS,
  });
  const reportPath = path.join(resultsDir, "desktop-performance.json");
  const reportFile = `electron-spec-run-${run}.json`;
  let report: SpecReport | null = null;
  if (existsSync(reportPath)) {
    report = parseSpecReport(readFileSync(reportPath, "utf8"));
    copyFileSync(reportPath, path.join(DOCS_DIR, reportFile));
  }
  rmSync(resultsDir, { recursive: true, force: true });
  const entry = {
    run,
    startedAt,
    command: `${SPEC_COMMAND.join(" ")} (ELECTRON_E2E_SKIP_BUILD=1, cwd=baseline checkout)`,
    exitCode: result.code,
    passedAllSpecAssertions: result.code === 0,
    timedOut: result.timedOut,
    wallSeconds: result.wallMs / 1000,
    playwrightSummary: /^\s*\d+ (passed|failed).*$/m.exec(result.output)?.[0]?.trim() ?? null,
    quietBefore,
    loadBefore,
    uptimeBefore: spawnSync("uptime", { encoding: "utf8" }).stdout.trim(),
    vm: vmDelta(loadBefore.vm, readVmCounters()),
    reportFile: report ? `docs/perf/${reportFile}` : null,
    report,
    outputTail: tail(result.output, 3_000),
  };
  const document = readJsonRecord(out);
  const previousSpec = isRecord(document.spec) ? document.spec : {};
  const previous = Array.isArray(previousSpec.runs) ? previousSpec.runs : [];
  const failedAttempts: unknown[] = Array.isArray(previousSpec.failedAttempts) ? [...previousSpec.failedAttempts] : [];
  const byRun = new Map<number, unknown>();
  for (const earlier of previous)
    if (isRecord(earlier) && typeof earlier.run === "number") byRun.set(earlier.run, earlier);
  // An earlier attempt of this run that never produced a report (infrastructure failure) stays on record.
  const replaced = byRun.get(run);
  if (isRecord(replaced) && replaced.report === null) failedAttempts.push(replaced);
  byRun.set(run, entry);
  const reports = readdirSync(DOCS_DIR)
    .filter((name) => /^electron-spec-run-\d+\.json$/.test(name))
    .sort()
    .map((name) => parseSpecReport(readFileSync(path.join(DOCS_DIR, name), "utf8")));
  await mergeJsonFile(out, {
    spec: {
      spec: SPEC_FILE,
      status:
        reports.length >= PROTOCOL.specRuns
          ? "complete"
          : `INCOMPLETE: ${reports.length} of ${PROTOCOL.specRuns} runs produced a report`,
      // Hand-written notes about attempts that left no entry of their own survive re-runs.
      attempts: Array.isArray(previousSpec.attempts) ? previousSpec.attempts : [],
      runs: [...byRun.entries()].sort(([a], [b]) => a - b).map(([, value]) => value),
      failedAttempts,
      reportsUsedForMedians: reports.length,
      medianOfRuns: reports.length > 0 ? medianOfSpecReports(reports) : null,
    },
  });
  console.log(`spec run ${run}: exit ${result.code}, ${entry.playwrightSummary ?? "no summary"}`);
  if (!report) throw new Error(`spec run ${run} produced no report:\n${tail(result.output, 3_000)}`);
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string" },
      run: { type: "string" },
      runs: { type: "string" },
      smoke: { type: "boolean", default: false },
    },
  });
  // Raise our own OOM score (inherited by every child): if the box runs out of
  // memory the kernel kills the measurement before the other agents' sessions.
  try {
    writeFileSync("/proc/self/oom_score_adj", "800");
  } catch {
    // Best effort: the score is recorded by `host`.
  }
  const command = positionals[0];
  const out = values.out ? path.resolve(values.out) : DEFAULT_OUT;
  const measure = { baselineRoot: BASELINE_ROOT, toolingRoot: TOOLING_ROOT, out, smoke: values.smoke };
  switch (command) {
    case "host":
      return commandHost(out);
    case "build":
      return commandBuild(out, Number(values.runs ?? 2));
    case "bundle":
      return commandBundle(out);
    case "spec":
      return commandSpec(out, Number(values.run ?? 1));
    case "startup":
      ensureOwnXvfb();
      installCleanupHandlers();
      return runStartup(measure);
    case "memory":
      ensureOwnXvfb();
      installCleanupHandlers();
      return runMemory(measure);
    default:
      throw new Error(`unknown command ${String(command)}; see the header of ${fileURLToPath(import.meta.url)}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : error);
    process.exitCode = 1;
  });
}
