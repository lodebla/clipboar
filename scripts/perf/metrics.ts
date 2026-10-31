/**
 * Runtime-neutral performance protocol for the Electron -> Tauri desktop comparison.
 *
 * This module is the single definition of WHAT is measured and HOW. The Electron
 * launcher (`electron-runner.ts`) and a future Tauri launcher both implement the
 * small `AppDriver`/`AppProcess` contract below and reuse the procedures here, so
 * both runtimes produce the same JSON fields measured the same way.
 *
 * Metrics
 * -------
 * 1. Cold start to tray-ready (`measureStartup`). `trayReadyMs` is the time from the
 *    instant just before the launcher spawns the app process to the first poll
 *    (cadence `PROTOCOL.trayPollIntervalMs`, at most 20 ms) that finds the tray menu
 *    installed (E2E harness: `__clipboardDesktopE2E.runtime.trayMenu()` non-empty).
 *    5 launches per profile. "seeded" = one 10,000 text + 500 image profile reused by
 *    all launches (launch 1 is the first launch after seeding); "empty" = a fresh
 *    empty user-data directory per launch. Reported: median / min / max plus every
 *    raw launch. In-app clocks sampled by the same poll are recorded when the
 *    runtime exposes them.
 * 2. UI latencies (tooltipOpen, armoryOpen, historyQuery, searchQuery, browseQuery,
 *    tabSwitchToRender, typedSearchToRender, maxLongTaskMs) come from the E2E
 *    performance spec (`tests/e2e-electron/desktop-performance.spec.ts`), kept
 *    verbatim. Each summary is nearest-rank p50/p95/max over 30 samples
 *    (`percentileSummary`, identical to the spec's `summary`); `medianOfSpecReports`
 *    takes the median of every field over repeated spec runs.
 * 3. Idle memory (`measureMemory`). Sum over the whole process tree of the launched
 *    PID (main, renderers, GPU, utility, zygote...) of `VmRSS` (/proc/<pid>/status)
 *    and `Pss` (/proc/<pid>/smaps_rollup), read (a) `idleAfterTrayReadyMs` after
 *    tray-ready with every overlay window hidden and (b) `idleAfterOverlaysMs` after
 *    the Tooltip and Armory were each opened (cards rendered) and closed once. Every
 *    reading is `memorySampleOffsetsMs.length` snapshots; the reported value is their
 *    median. No automation channel is attached while a reading is taken.
 *    `measureUnattendedMemory` is a control with no automation channel at all.
 * 4. Bundle size: apparent bytes (sum of file sizes, `du -b` semantics) of the app
 *    directory and of the runtime it needs, separately and summed, plus a compressed
 *    estimate of the combined tree.
 * 5. Build facts: wall time of the build command and size of the native host binary.
 */
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { isRecord } from "../../src/shared/type-guards";

const execFileAsync = promisify(execFile);

/** Fixed parameters of the protocol. Both runtimes must use these values. */
export const PROTOCOL = {
  /** Launches per profile kind for the cold-start metric. */
  launchesPerProfile: 5,
  /** Launcher-side tray-ready poll cadence in ms (the protocol allows <= 20). */
  trayPollIntervalMs: 10,
  /** Give up waiting for the tray after this long (ms since spawn). */
  trayReadyTimeoutMs: 60_000,
  /** First memory reading: this long after tray-ready, overlays hidden (ms). */
  idleAfterTrayReadyMs: 20_000,
  /** Second memory reading: this long after both overlays were opened and closed (ms). */
  idleAfterOverlaysMs: 60_000,
  /** Offsets (ms) of the snapshots that make up one reading; the median is reported. */
  memorySampleOffsetsMs: [0, 1_000, 2_000] as readonly number[],
  /** Independent app launches for the idle-memory metric. */
  memoryRepetitions: 3,
  /** The unattended control reads memory this long after spawn (ms). */
  unattendedAfterSpawnMs: 30_000,
  /** How long an overlay stays open with its cards rendered before it is closed (ms). */
  overlayDwellMs: 2_000,
  /** Budget for an overlay to become visible with rendered cards (ms). */
  overlayTimeoutMs: 30_000,
  /** Budget for a graceful quit before the whole process tree is killed (ms). */
  quitTimeoutMs: 20_000,
  /** Repetitions of the full E2E performance spec. */
  specRuns: 3,
  /**
   * Pre-launch gate: wait for a box that is not busy (see `waitForQuietBox`). 70 % idle over
   * 2 s because the shared box's resident agent sessions alone keep it at 75-85 % idle.
   */
  quiet: { maxWaitMs: 20_000, minIdlePct: 70, windowMs: 2_000 },
};
export type Protocol = typeof PROTOCOL;

export { sleep };

/** Sleeps until the launcher clock (`performance.now()`) reaches `targetPerfMs`. */
export const sleepUntil = (targetPerfMs: number): Promise<void> =>
  sleep(Math.max(0, targetPerfMs - performance.now()));

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

/** Nearest-rank percentile, exactly as the E2E spec's `summary` computes p50/p95. */
export function nearestRank(values: readonly number[], quantile: number): number {
  if (values.length === 0) throw new Error("nearestRank: no samples");
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.max(0, Math.ceil(ordered.length * quantile) - 1)]!;
}

/** Same shape as the spec's `summary()`: count, p50, p95, max. */
export interface PercentileSummary {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

export function percentileSummary(values: readonly number[]): PercentileSummary {
  return {
    count: values.length,
    p50: nearestRank(values, 0.5),
    p95: nearestRank(values, 0.95),
    max: Math.max(...values),
  };
}

/** True median (mean of the two middle values for an even count). */
export function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error("median: no samples");
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 1
    ? ordered[middle]!
    : (ordered[middle - 1]! + ordered[middle]!) / 2;
}

/** Summary used for a handful of independent launches/runs. */
export interface RunSummary {
  count: number;
  median: number;
  min: number;
  max: number;
  mean: number;
}

export function runSummary(values: readonly number[]): RunSummary {
  if (values.length === 0) throw new Error("runSummary: no samples");
  return {
    count: values.length,
    median: median(values),
    min: Math.min(...values),
    max: Math.max(...values),
    mean: values.reduce((sum, value) => sum + value, 0) / values.length,
  };
}

// ---------------------------------------------------------------------------
// E2E performance spec reports
// ---------------------------------------------------------------------------

/** The `test-results/desktop-performance.json` fields this protocol aggregates. */
export interface SpecReport {
  environment: Record<string, unknown>;
  tooltipOpen: PercentileSummary;
  historyQuery: PercentileSummary;
  searchQuery: PercentileSummary;
  browseQuery: PercentileSummary;
  tabSwitchToRender: PercentileSummary;
  typedSearchToRender: PercentileSummary & { debounceMs: number };
  armoryOpen: PercentileSummary;
  maxRenderedCards: number;
  maxLongTaskMs: number;
  longTaskCount: number;
  renderer: Record<string, unknown>;
}

export const SPEC_SUMMARY_METRICS = [
  "tooltipOpen",
  "historyQuery",
  "searchQuery",
  "browseQuery",
  "tabSwitchToRender",
  "typedSearchToRender",
  "armoryOpen",
] as const;

export const SPEC_SCALAR_METRICS = [
  "maxRenderedCards",
  "maxLongTaskMs",
  "longTaskCount",
] as const;

export type SpecMedians = {
  [K in (typeof SPEC_SUMMARY_METRICS)[number]]: Pick<PercentileSummary, "p50" | "p95" | "max">;
} & { [K in (typeof SPEC_SCALAR_METRICS)[number]]: number };

function isPercentileSummary(value: unknown): value is PercentileSummary {
  return (
    isRecord(value) &&
    typeof value.count === "number" &&
    typeof value.p50 === "number" &&
    typeof value.p95 === "number" &&
    typeof value.max === "number"
  );
}

/**
 * Validates the E2E spec's `desktop-performance.json` (a file produced outside this
 * script) and returns it typed; throws naming the first missing metric.
 */
export function parseSpecReport(text: string): SpecReport {
  const report: unknown = JSON.parse(text);
  if (!isRecord(report)) throw new Error("spec report is not a JSON object");
  for (const metric of SPEC_SUMMARY_METRICS)
    if (!isPercentileSummary(report[metric])) throw new Error(`spec report: bad ${metric}`);
  for (const metric of SPEC_SCALAR_METRICS)
    if (typeof report[metric] !== "number") throw new Error(`spec report: bad ${metric}`);
  if (!isRecord(report.environment) || !isRecord(report.renderer))
    throw new Error("spec report: missing environment/renderer");
  return report as unknown as SpecReport;
}

/**
 * Median over repeated spec runs, per metric and per field (median of the p50s,
 * median of the p95s, median of the maxima; median of each scalar).
 */
export function medianOfSpecReports(reports: readonly SpecReport[]): SpecMedians {
  if (reports.length === 0) throw new Error("medianOfSpecReports: no reports");
  const medians: Record<string, unknown> = {};
  for (const metric of SPEC_SUMMARY_METRICS) {
    medians[metric] = {
      p50: median(reports.map((report) => report[metric].p50)),
      p95: median(reports.map((report) => report[metric].p95)),
      max: median(reports.map((report) => report[metric].max)),
    };
  }
  for (const metric of SPEC_SCALAR_METRICS) {
    medians[metric] = median(reports.map((report) => report[metric]));
  }
  return medians as SpecMedians;
}

// ---------------------------------------------------------------------------
// Linux /proc readers: load, memory pressure, process trees
// ---------------------------------------------------------------------------

function readProc(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // The process exited between listing and reading: not an error.
    if (code === "ENOENT" || code === "ESRCH") return null;
    throw error;
  }
}

/** Parses `Key:   123 kB` / `Key: 123` lines into a map of numbers. */
function parseNumericFields(text: string): Record<string, number> {
  const fields: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const match = /^([A-Za-z_]+):\s+(\d+)(?:\s+kB)?$/.exec(line);
    if (match) fields[match[1]!] = Number(match[2]);
  }
  return fields;
}

/** Cumulative kernel counters whose deltas reveal swapping during a measurement. */
export interface VmCounters {
  pswpin: number;
  pswpout: number;
  /** zswap (compressed swap cache) page-ins/outs: the swap counters on boxes that use zswap. */
  zswpin: number;
  zswpout: number;
  pgmajfault: number;
}

export function readVmCounters(): VmCounters {
  const fields = parseNumericFields(readFileSync("/proc/vmstat", "utf8").replace(/ /g, ": "));
  return {
    pswpin: fields.pswpin ?? 0,
    pswpout: fields.pswpout ?? 0,
    zswpin: fields.zswpin ?? 0,
    zswpout: fields.zswpout ?? 0,
    pgmajfault: fields.pgmajfault ?? 0,
  };
}

export function vmDelta(before: VmCounters, after: VmCounters): VmCounters {
  return {
    pswpin: after.pswpin - before.pswpin,
    pswpout: after.pswpout - before.pswpout,
    zswpin: after.zswpin - before.zswpin,
    zswpout: after.zswpout - before.zswpout,
    pgmajfault: after.pgmajfault - before.pgmajfault,
  };
}

/** Box state at one instant: how noisy the measurement environment is. */
export interface LoadSnapshot {
  at: string;
  /** 1, 5, 15 minute load averages. */
  loadAverage: [number, number, number];
  /** "runnable/total" scheduling entities from /proc/loadavg. */
  runnable: string;
  memAvailableKiB: number;
  swapTotalKiB: number;
  swapFreeKiB: number;
  /** PSI `some avg10` percentages (share of the last 10 s with stalled tasks). */
  pressureSomeAvg10: { cpu: number; memory: number; io: number };
  vm: VmCounters;
}

function pressureAvg10(resource: "cpu" | "memory" | "io"): number {
  const text = readProc(`/proc/pressure/${resource}`);
  const match = text ? /^some avg10=([\d.]+)/m.exec(text) : null;
  return match ? Number(match[1]) : Number.NaN;
}

export function captureLoad(): LoadSnapshot {
  const meminfo = parseNumericFields(readFileSync("/proc/meminfo", "utf8"));
  const loadavg = readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/);
  const [one, five, fifteen] = os.loadavg() as [number, number, number];
  return {
    at: new Date().toISOString(),
    loadAverage: [one, five, fifteen],
    runnable: loadavg[3] ?? "",
    memAvailableKiB: meminfo.MemAvailable ?? 0,
    swapTotalKiB: meminfo.SwapTotal ?? 0,
    swapFreeKiB: meminfo.SwapFree ?? 0,
    pressureSomeAvg10: {
      cpu: pressureAvg10("cpu"),
      memory: pressureAvg10("memory"),
      io: pressureAvg10("io"),
    },
    vm: readVmCounters(),
  };
}

/** Aggregate CPU idle share between two instants, from /proc/stat. */
function cpuTimes(): { idle: number; total: number } {
  const fields = readFileSync("/proc/stat", "utf8")
    .split("\n")[0]!
    .trim()
    .split(/\s+/)
    .slice(1, 9)
    .map(Number);
  return {
    idle: (fields[3] ?? 0) + (fields[4] ?? 0),
    total: fields.reduce((sum, value) => sum + value, 0),
  };
}

export interface QuietResult {
  /** True when the box was idle enough before the budget ran out. */
  reached: boolean;
  waitedMs: number;
  /** Aggregate CPU idle percentage over the last observed window. */
  idlePct: number;
}

/**
 * Waits until the whole box is at least `minIdlePct` idle over a `windowMs` window,
 * for at most `maxWaitMs`. Other agents' background work cannot be stopped, but a
 * launch never starts on top of a just-finished build: the wait is reported.
 */
export async function waitForQuietBox(
  options: { maxWaitMs: number; minIdlePct: number; windowMs: number } = PROTOCOL.quiet,
): Promise<QuietResult> {
  const started = performance.now();
  let idlePct = 0;
  for (;;) {
    const before = cpuTimes();
    await sleep(options.windowMs);
    const after = cpuTimes();
    const total = after.total - before.total;
    idlePct = total > 0 ? (100 * (after.idle - before.idle)) / total : 100;
    const waitedMs = performance.now() - started;
    if (idlePct >= options.minIdlePct) return { reached: true, waitedMs, idlePct };
    if (waitedMs >= options.maxWaitMs) return { reached: false, waitedMs, idlePct };
  }
}

/** Memory of one process, from /proc (all values in KiB). */
export interface ProcessMemory {
  pid: number;
  ppid: number;
  /** /proc/<pid>/status `Name`. */
  name: string;
  /** Chromium `--type=` (`renderer`, `gpu-process`, `utility`, `zygote`), `browser` for the main process. */
  type: string;
  /** Chromium `--utility-sub-type=` when present. */
  subType: string | null;
  /** Runtime-specific description (e.g. the window a renderer serves), filled by the driver. */
  label: string | null;
  threads: number;
  /** `VmRSS`. Shared pages are counted in every process that maps them. */
  rssKiB: number;
  /** `Pss` from smaps_rollup: shared pages split proportionally between mappers. */
  pssKiB: number;
  /** Private_Clean + Private_Dirty (unique set size). */
  ussKiB: number;
  /** Swapped-out anonymous memory (`Swap`): RSS under-reports a process by this much. */
  swapKiB: number;
}

/**
 * Classifies a process by its command line. Chromium-based runtimes use `--type=`;
 * extend this for runtimes with other process layouts (e.g. WebKitGTK helpers).
 */
export function classifyProcess(args: readonly string[]): { type: string; subType: string | null } {
  const type = args.find((arg) => arg.startsWith("--type="));
  const subType = args.find((arg) => arg.startsWith("--utility-sub-type="));
  return {
    type: type ? type.slice("--type=".length) : "browser",
    subType: subType ? subType.slice("--utility-sub-type=".length) : null,
  };
}

/** Reads one process; `null` when it vanished or is a zombie. */
export function readProcessMemory(pid: number): ProcessMemory | null {
  const status = readProc(`/proc/${pid}/status`);
  if (status === null || /^State:\s+Z/m.test(status)) return null;
  const rollup = readProc(`/proc/${pid}/smaps_rollup`);
  const cmdline = readProc(`/proc/${pid}/cmdline`);
  if (rollup === null || cmdline === null) return null;
  const fields = parseNumericFields(status);
  const smaps = parseNumericFields(rollup);
  const { type, subType } = classifyProcess(cmdline.split("\0").filter(Boolean));
  return {
    pid,
    ppid: fields.PPid ?? 0,
    name: /^Name:\s*(.*)$/m.exec(status)?.[1] ?? "",
    type,
    subType,
    label: null,
    threads: fields.Threads ?? 0,
    rssKiB: fields.VmRSS ?? 0,
    pssKiB: smaps.Pss ?? 0,
    ussKiB: (smaps.Private_Clean ?? 0) + (smaps.Private_Dirty ?? 0),
    swapKiB: smaps.Swap ?? 0,
  };
}

/** Children of `pid` across all of its threads (/proc/<pid>/task/<tid>/children). */
function childPids(pid: number): number[] {
  const children = new Set<number>();
  let tids: string[];
  try {
    tids = readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  for (const tid of tids) {
    const text = readProc(`/proc/${pid}/task/${tid}/children`);
    for (const child of text?.split(" ") ?? []) if (child) children.add(Number(child));
  }
  return [...children];
}

export interface TreeTotals {
  processCount: number;
  rssKiB: number;
  pssKiB: number;
  ussKiB: number;
  swapKiB: number;
}

export interface TreeMemory extends TreeTotals {
  /** Launcher clock (`performance.now()`) when the snapshot was taken. */
  takenAtPerfMs: number;
  byType: Record<string, { count: number; rssKiB: number; pssKiB: number }>;
  processes: ProcessMemory[];
}

/** Snapshot of `rootPid` and all its descendants. */
export function snapshotTree(rootPid: number): TreeMemory {
  const processes: ProcessMemory[] = [];
  const seen = new Set<number>();
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const process = readProcessMemory(pid);
    if (!process) continue;
    processes.push(process);
    queue.push(...childPids(pid));
  }
  if (processes.length === 0) throw new Error(`process tree of pid ${rootPid} is empty`);
  const byType: TreeMemory["byType"] = {};
  for (const process of processes) {
    const entry = (byType[process.type] ??= { count: 0, rssKiB: 0, pssKiB: 0 });
    entry.count += 1;
    entry.rssKiB += process.rssKiB;
    entry.pssKiB += process.pssKiB;
  }
  return {
    takenAtPerfMs: performance.now(),
    processCount: processes.length,
    rssKiB: processes.reduce((sum, process) => sum + process.rssKiB, 0),
    pssKiB: processes.reduce((sum, process) => sum + process.pssKiB, 0),
    ussKiB: processes.reduce((sum, process) => sum + process.ussKiB, 0),
    swapKiB: processes.reduce((sum, process) => sum + process.swapKiB, 0),
    byType,
    processes: processes.sort((a, b) => a.pid - b.pid),
  };
}

/** SIGKILLs `rootPid` and all its descendants, even those that left its process group. */
export function killProcessTree(rootPid: number): void {
  const found = new Set<number>([rootPid]);
  for (const pid of found)
    for (const child of childPids(pid)) found.add(child);
  for (const pid of found) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

function medianTotals(snapshots: readonly TreeTotals[]): TreeTotals {
  const field = (pick: (totals: TreeTotals) => number) => median(snapshots.map(pick));
  return {
    processCount: field((totals) => totals.processCount),
    rssKiB: field((totals) => totals.rssKiB),
    pssKiB: field((totals) => totals.pssKiB),
    ussKiB: field((totals) => totals.ussKiB),
    swapKiB: field((totals) => totals.swapKiB),
  };
}

// ---------------------------------------------------------------------------
// Host description
// ---------------------------------------------------------------------------

export interface HostInfo {
  capturedAt: string;
  os: string;
  kernel: string;
  arch: string;
  cpuModel: string;
  cpuCount: number;
  totalMemoryKiB: number;
  swapTotalKiB: number;
  /** cgroup v2 limits when the box is containerised ("max" = unlimited). */
  cgroup: { cpuMax: string | null; memoryMax: string | null };
  display: string | null;
  load: LoadSnapshot;
}

function readFirstLine(file: string): string | null {
  return readProc(file)?.split("\n")[0]?.trim() ?? null;
}

export function captureHost(): HostInfo {
  const load = captureLoad();
  const osRelease = readProc("/etc/os-release") ?? "";
  return {
    capturedAt: load.at,
    os: /^PRETTY_NAME="?([^"\n]*)"?$/m.exec(osRelease)?.[1] ?? os.type(),
    kernel: os.release(),
    arch: os.arch(),
    cpuModel: os.cpus()[0]?.model ?? "unknown",
    cpuCount: os.cpus().length,
    totalMemoryKiB: Math.round(os.totalmem() / 1024),
    swapTotalKiB: load.swapTotalKiB,
    cgroup: {
      cpuMax: readFirstLine("/sys/fs/cgroup/cpu.max"),
      memoryMax: readFirstLine("/sys/fs/cgroup/memory.max"),
    },
    display: process.env.DISPLAY ?? null,
    load,
  };
}

// ---------------------------------------------------------------------------
// Bundle size
// ---------------------------------------------------------------------------

export interface TreeSize {
  path: string;
  /** Sum of file sizes (`du -b` semantics; symlinks counted by link length). */
  apparentBytes: number;
  /** Allocated disk blocks (`du` semantics). */
  diskBytes: number;
  files: number;
  directories: number;
  symlinks: number;
}

export function measureTree(root: string): TreeSize {
  const size: TreeSize = {
    path: root,
    apparentBytes: 0,
    diskBytes: 0,
    files: 0,
    directories: 0,
    symlinks: 0,
  };
  const visit = (entry: string): void => {
    const stats = lstatSync(entry);
    size.apparentBytes += stats.size;
    size.diskBytes += stats.blocks * 512;
    if (stats.isDirectory()) {
      size.directories += 1;
      for (const name of readdirSync(entry)) visit(path.join(entry, name));
    } else if (stats.isSymbolicLink()) {
      size.symlinks += 1;
    } else {
      size.files += 1;
    }
  };
  visit(root);
  return size;
}

/** The largest direct children of `root` by apparent size. */
export function largestChildren(
  root: string,
  count: number,
): Array<{ name: string; apparentBytes: number }> {
  return readdirSync(root)
    .map((name) => ({ name, apparentBytes: measureTree(path.join(root, name)).apparentBytes }))
    .sort((a, b) => b.apparentBytes - a.apparentBytes)
    .slice(0, count);
}

export interface CompressionEstimate {
  tool: string;
  command: string;
  bytes: number;
  seconds: number;
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Size of `tar -c <entries> | <compressor>`: a streaming estimate, nothing is
 * written to disk. `entries` are `[directory, name]` pairs archived as `-C dir name`.
 */
export async function compressedEstimate(
  tool: string,
  compressor: string,
  entries: ReadonlyArray<readonly [string, string]>,
): Promise<CompressionEstimate> {
  const tar = entries.map(([dir, name]) => `-C ${shellQuote(dir)} ${shellQuote(name)}`).join(" ");
  const command = `tar -cf - ${tar} | ${compressor} | wc -c`;
  const started = performance.now();
  const { stdout } = await execFileAsync("bash", ["-o", "pipefail", "-c", command], {
    maxBuffer: 1 << 20,
  });
  return {
    tool,
    command,
    bytes: Number(stdout.trim()),
    seconds: (performance.now() - started) / 1000,
  };
}

// ---------------------------------------------------------------------------
// Baseline file
// ---------------------------------------------------------------------------

/** Reads a JSON object file; a missing file is an empty object. */
export function readJsonRecord(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isRecord(parsed)) throw new Error(`${file} is not a JSON object`);
  return parsed;
}

/** Shallow-merges `patch` into the JSON object stored at `file` (atomic replace). */
export async function mergeJsonFile(file: string, patch: Record<string, unknown>): Promise<void> {
  const current = readJsonRecord(file);
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ ...current, ...patch }, null, 2)}\n`);
  await rename(temporary, file);
}

// ---------------------------------------------------------------------------
// The driver contract and the generic procedures
// ---------------------------------------------------------------------------

export type Surface = "tooltip" | "armory";

/** One native window of the app. */
export interface WindowState {
  /** `tooltip`, `armory`, `settings`, or the raw URL fragment. */
  name: string;
  visible: boolean;
  /** OS pid of the process rendering the window, when the runtime reports it. */
  osProcessId: number | null;
}

/** First observation of an installed tray menu. */
export interface TrayReadyObservation {
  /** Launcher clock when the positive poll's response arrived. */
  observedAtPerfMs: number;
  /** Launcher clock when the last NEGATIVE poll's response arrived (lower bound), if any. */
  previousPollPerfMs: number | null;
  polls: number;
  /** True when the first poll was already positive: the time is only an upper bound. */
  readyOnFirstPoll: boolean;
  /** App-side clocks read by the positive poll, when the runtime exposes them. */
  inApp: {
    /** Milliseconds since the app's own process time origin. */
    sinceTimeOriginMs: number;
    /** App time origin as a wall-clock epoch (ms). */
    timeOriginEpochMs: number;
    /** App wall clock (ms epoch) when the poll ran. */
    observedEpochMs: number;
  } | null;
}

export interface SurfaceOpening {
  visible: boolean;
  /** True when the surface's first result cards were in the DOM. */
  rendered: boolean;
  /** App-side time from the open request to visible + rendered (ms). */
  ms: number;
}

export interface QuitResult {
  /** True when the app exited by itself within the budget. */
  graceful: boolean;
  exitCode: number | null;
  signal: string | null;
  /** Quit request -> main process exit (ms). */
  durationMs: number;
  /** Tail of the app's stdout/stderr, recorded only when the quit was not graceful. */
  outputTail?: string;
}

/** A launched app. Implemented once per runtime. */
export interface AppProcess {
  /** Root of the process tree that memory is summed over. */
  readonly pid: number;
  /** Wall clock (ms epoch) immediately before the spawn call. */
  readonly spawnEpochMs: number;
  /** Launcher clock (`performance.now()`) immediately before the spawn call. */
  readonly spawnPerfMs: number;
  /** Opens the automation channel (needed by every method below except `quit`/`kill`). */
  attach(): Promise<void>;
  /** Closes the automation channel so it cannot influence a memory reading. */
  detach(): Promise<void>;
  /** Polls every `pollIntervalMs` until the tray menu is installed. */
  waitForTrayReady(pollIntervalMs: number, timeoutMs: number): Promise<TrayReadyObservation>;
  windows(): Promise<WindowState[]>;
  /** Opens the surface through the shortcut hook and waits until its cards are rendered. */
  openSurface(surface: Surface, timeoutMs: number): Promise<SurfaceOpening>;
  closeSurface(surface: Surface, timeoutMs: number): Promise<void>;
  /** Runtime facts (versions, GPU status) and a pid -> label map for the process tree. */
  appInfo(): Promise<{ info: Record<string, unknown>; labels: Record<number, string> }>;
  /** Graceful quit; kills the whole tree when the budget is exceeded. */
  quit(timeoutMs: number): Promise<QuitResult>;
  /** Hard-kills the whole process tree (cleanup). */
  kill(): void;
}

export interface AppDriver {
  readonly runtime: string;
  /**
   * Spawns the app on `profileDir`. With `automation: false` the app is started
   * without any debugging/automation channel, and only `pid`, `quit` and `kill` work.
   */
  launch(profileDir: string, options: { automation: boolean }): Promise<AppProcess>;
}

/** A profile directory for one launch and how to dispose of it. */
export interface ProfileLease {
  dir: string;
  release(): Promise<void>;
}

export interface StartupLaunch {
  /** 1-based. */
  launch: number;
  /** Spawn -> first poll that found the tray menu installed (ms). */
  trayReadyMs: number;
  /** Spawn -> previous (negative) poll, the lower bound of the true instant (ms). */
  previousPollMs: number | null;
  polls: number;
  readyOnFirstPoll: boolean;
  /** In-app view of the same moment; `nativeInitMs` is spawn -> the app's time origin. */
  inApp: { sinceTimeOriginMs: number; nativeInitMs: number; wallClockFromSpawnMs: number } | null;
  quit: QuitResult;
  quietBefore: QuietResult;
  loadBefore: LoadSnapshot;
  /** Swap/major-fault activity of the whole box during the launch. */
  vm: VmCounters;
}

export interface StartupResult {
  profile: string;
  launches: StartupLaunch[];
  trayReadyMs: RunSummary;
}

export interface StartupSpec {
  label: string;
  launches: number;
  /** Profile for launch `n` (1-based): a fresh empty dir, or the same seeded dir. */
  profile(launch: number): Promise<ProfileLease>;
}

/** Metric 1: spawn -> tray-ready, `spec.launches` times. */
export async function measureStartup(
  driver: AppDriver,
  spec: StartupSpec,
  protocol: Protocol = PROTOCOL,
): Promise<StartupResult> {
  const launches: StartupLaunch[] = [];
  for (let launch = 1; launch <= spec.launches; launch += 1) {
    const lease = await spec.profile(launch);
    let app: AppProcess | undefined;
    try {
      const quietBefore = await waitForQuietBox(protocol.quiet);
      const loadBefore = captureLoad();
      app = await driver.launch(lease.dir, { automation: true });
      await app.attach();
      const ready = await app.waitForTrayReady(
        protocol.trayPollIntervalMs,
        protocol.trayReadyTimeoutMs,
      );
      const inApp = ready.inApp;
      const quit = await app.quit(protocol.quitTimeoutMs);
      launches.push({
        launch,
        trayReadyMs: ready.observedAtPerfMs - app.spawnPerfMs,
        previousPollMs:
          ready.previousPollPerfMs === null ? null : ready.previousPollPerfMs - app.spawnPerfMs,
        polls: ready.polls,
        readyOnFirstPoll: ready.readyOnFirstPoll,
        inApp: inApp && {
          sinceTimeOriginMs: inApp.sinceTimeOriginMs,
          nativeInitMs: inApp.timeOriginEpochMs - app.spawnEpochMs,
          wallClockFromSpawnMs: inApp.observedEpochMs - app.spawnEpochMs,
        },
        quit,
        quietBefore,
        loadBefore,
        vm: vmDelta(loadBefore.vm, readVmCounters()),
      });
    } finally {
      app?.kill();
      await lease.release();
    }
  }
  return {
    profile: spec.label,
    launches,
    trayReadyMs: runSummary(launches.map((launch) => launch.trayReadyMs)),
  };
}

/** One memory reading: several snapshots of the tree, summarised by their median. */
export interface MemoryReading {
  /** Nominal delay of the first snapshot after the reference event (ms). */
  afterMs: number;
  /** Actual launcher-clock delay of the first snapshot (ms). */
  actualAfterMs: number;
  snapshots: TreeMemory[];
  median: TreeTotals;
}

async function readMemory(
  rootPid: number,
  referencePerfMs: number,
  afterMs: number,
  offsetsMs: readonly number[],
): Promise<MemoryReading> {
  const snapshots: TreeMemory[] = [];
  for (const offset of offsetsMs) {
    await sleepUntil(referencePerfMs + afterMs + offset);
    snapshots.push(snapshotTree(rootPid));
  }
  return {
    afterMs,
    actualAfterMs: snapshots[0]!.takenAtPerfMs - referencePerfMs,
    snapshots,
    median: medianTotals(snapshots),
  };
}

function labelProcesses(reading: MemoryReading, labels: Record<number, string>): void {
  for (const snapshot of reading.snapshots)
    for (const process of snapshot.processes) process.label = labels[process.pid] ?? null;
}

export interface MemoryRun {
  /** 1-based. */
  run: number;
  trayReadyMs: number;
  /** Reading (a): after tray-ready, overlays hidden. */
  idle: MemoryReading;
  /** Windows and their visibility right after reading (a). */
  idleWindows: WindowState[];
  tooltip: SurfaceOpening;
  armory: SurfaceOpening;
  /** Reading (b): after both overlays were opened and closed once. */
  afterOverlays: MemoryReading;
  afterOverlaysWindows: WindowState[];
  appInfo: Record<string, unknown>;
  quit: QuitResult;
  loadBefore: LoadSnapshot;
  /** Swap/major-fault activity of the whole box during the run. */
  vm: VmCounters;
}

export interface MemoryResult {
  runs: MemoryRun[];
  /** Median over runs of each reading's median totals. */
  idle: TreeTotals;
  afterOverlays: TreeTotals;
}

/** Metric 3: idle memory with all overlays hidden and after opening/closing both once. */
export async function measureMemory(
  driver: AppDriver,
  profileDir: string,
  repetitions: number,
  protocol: Protocol = PROTOCOL,
): Promise<MemoryResult> {
  const runs: MemoryRun[] = [];
  for (let run = 1; run <= repetitions; run += 1) {
    await waitForQuietBox(protocol.quiet);
    const loadBefore = captureLoad();
    const app = await driver.launch(profileDir, { automation: true });
    try {
      await app.attach();
      const ready = await app.waitForTrayReady(
        protocol.trayPollIntervalMs,
        protocol.trayReadyTimeoutMs,
      );
      // No automation channel while memory is read.
      await app.detach();
      const idle = await readMemory(
        app.pid,
        ready.observedAtPerfMs,
        protocol.idleAfterTrayReadyMs,
        protocol.memorySampleOffsetsMs,
      );
      await app.attach();
      const idleWindows = await app.windows();
      const tooltip = await app.openSurface("tooltip", protocol.overlayTimeoutMs);
      await sleep(protocol.overlayDwellMs);
      await app.closeSurface("tooltip", protocol.overlayTimeoutMs);
      const armory = await app.openSurface("armory", protocol.overlayTimeoutMs);
      await sleep(protocol.overlayDwellMs);
      await app.closeSurface("armory", protocol.overlayTimeoutMs);
      const afterOverlaysWindows = await app.windows();
      await app.detach();
      const closedAtPerfMs = performance.now();
      const afterOverlays = await readMemory(
        app.pid,
        closedAtPerfMs,
        protocol.idleAfterOverlaysMs,
        protocol.memorySampleOffsetsMs,
      );
      await app.attach();
      const { info, labels } = await app.appInfo();
      labelProcesses(idle, labels);
      labelProcesses(afterOverlays, labels);
      const quit = await app.quit(protocol.quitTimeoutMs);
      runs.push({
        run,
        trayReadyMs: ready.observedAtPerfMs - app.spawnPerfMs,
        idle,
        idleWindows,
        tooltip,
        armory,
        afterOverlays,
        afterOverlaysWindows,
        appInfo: info,
        quit,
        loadBefore,
        vm: vmDelta(loadBefore.vm, readVmCounters()),
      });
    } finally {
      app.kill();
    }
  }
  return {
    runs,
    idle: medianTotals(runs.map((run) => run.idle.median)),
    afterOverlays: medianTotals(runs.map((run) => run.afterOverlays.median)),
  };
}

export interface UnattendedMemory {
  afterSpawnMs: number;
  reading: MemoryReading;
  quit: QuitResult;
  loadBefore: LoadSnapshot;
  vm: VmCounters;
}

/**
 * Control for the automation overhead: the app is started with no debugging or
 * automation channel and read `afterSpawnMs` after spawn (tray-ready cannot be observed).
 */
export async function measureUnattendedMemory(
  driver: AppDriver,
  profileDir: string,
  afterSpawnMs: number,
  protocol: Protocol = PROTOCOL,
): Promise<UnattendedMemory> {
  await waitForQuietBox(protocol.quiet);
  const loadBefore = captureLoad();
  const app = await driver.launch(profileDir, { automation: false });
  try {
    const reading = await readMemory(
      app.pid,
      app.spawnPerfMs,
      afterSpawnMs,
      protocol.memorySampleOffsetsMs,
    );
    const quit = await app.quit(protocol.quitTimeoutMs);
    return {
      afterSpawnMs,
      reading,
      quit,
      loadBefore,
      vm: vmDelta(loadBefore.vm, readVmCounters()),
    };
  } finally {
    app.kill();
  }
}
