#!/usr/bin/env tsx
/**
 * Renders a `docs/perf/<runtime>-baseline.json` file (written by the runtime's runner)
 * as markdown tables, so write-ups never transcribe numbers by hand.
 *
 *   npx tsx scripts/perf/summary.ts [docs/perf/electron-baseline.json]
 */
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  SPEC_SCALAR_METRICS,
  SPEC_SUMMARY_METRICS,
  readJsonRecord,
  type CompressionEstimate,
  type HostInfo,
  type LoadSnapshot,
  type MemoryResult,
  type QuietResult,
  type SpecMedians,
  type SpecReport,
  type StartupResult,
  type TreeSize,
  type UnattendedMemory,
} from "./metrics";
import type { SeededProfile } from "./seed-profile";

interface SpecAttempt {
  run: number;
  wallSeconds: number;
  exitCode: number | null;
  loadBefore: LoadSnapshot;
  quietBefore?: QuietResult;
  report: SpecReport | null;
}

interface Baseline {
  environment?: {
    host: HostInfo;
    versions: Record<string, string | null>;
    baselineCheckout: { commit: string; subject: string };
  };
  build?: { wallSeconds: number[] };
  bundle?: {
    unpackagedApp: TreeSize;
    electronRuntime: TreeSize;
    combinedApparentBytes: number;
    compressedEstimates: CompressionEstimate[];
    nativeHost: { files: Array<{ name: string; bytes: number }> };
  };
  startup?: { seeded: StartupResult; empty: StartupResult; seededProfile: SeededProfile };
  memory?: { result: MemoryResult; unattendedControl: UnattendedMemory; seededProfile: SeededProfile };
  spec?: {
    runs: SpecAttempt[];
    failedAttempts?: SpecAttempt[];
    medianOfRuns: SpecMedians | null;
  };
}

const fixed = (value: number, digits = 1): string => value.toFixed(digits);
const mib = (kib: number): string => fixed(kib / 1024);
const megabytes = (bytes: number): string => fixed(bytes / 1_048_576);

function table(header: string[], rows: string[][]): string {
  const line = (cells: string[]): string => `| ${cells.join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

function startupTable(baseline: Baseline): string {
  const startup = baseline.startup;
  if (!startup) return "_startup not measured_";
  const rows = [startup.seeded, startup.empty].map((result) => [
    result.profile,
    String(result.trayReadyMs.count),
    fixed(result.trayReadyMs.median, 0),
    fixed(result.trayReadyMs.min, 0),
    fixed(result.trayReadyMs.max, 0),
    result.launches.map((launch) => fixed(launch.trayReadyMs, 0)).join(", "),
    result.launches
      .map((launch) => (launch.inApp ? fixed(launch.inApp.sinceTimeOriginMs, 0) : "-"))
      .join(", "),
  ]);
  return table(
    ["profile", "launches", "median ms", "min ms", "max ms", "all launches (ms, in order)", "in-app ms since Node time origin"],
    rows,
  );
}

function specTable(baseline: Baseline): string {
  const spec = baseline.spec;
  if (!spec) return "_spec not run_";
  const header = ["metric (ms)", ...spec.runs.map((run) => `run ${run.run} p50 / p95 / max`), "median p50", "median p95", "median max"];
  const rows = SPEC_SUMMARY_METRICS.map((metric) => [
    metric,
    ...spec.runs.map((run) => {
      const summary = run.report?.[metric];
      return summary ? `${fixed(summary.p50)} / ${fixed(summary.p95)} / ${fixed(summary.max)}` : "-";
    }),
    spec.medianOfRuns ? fixed(spec.medianOfRuns[metric].p50) : "-",
    spec.medianOfRuns ? fixed(spec.medianOfRuns[metric].p95) : "-",
    spec.medianOfRuns ? fixed(spec.medianOfRuns[metric].max) : "-",
  ]);
  for (const metric of SPEC_SCALAR_METRICS)
    rows.push([
      metric,
      ...spec.runs.map((run) => (run.report ? String(run.report[metric]) : "-")),
      spec.medianOfRuns ? String(spec.medianOfRuns[metric]) : "-",
      "",
      "",
    ]);
  return table(header, rows);
}

function specRunsTable(baseline: Baseline): string {
  const spec = baseline.spec;
  if (!spec) return "";
  const attempts = [
    ...(spec.failedAttempts ?? []).map((attempt) => ({ ...attempt, failed: true })),
    ...spec.runs.map((run) => ({ ...run, failed: run.report === null })),
  ];
  return table(
    ["run", "outcome", "wall s", "uptime before (load average 1/5/15 min)", "box idle % gate"],
    attempts.map((attempt) => [
      String(attempt.run),
      attempt.failed ? "FAILED (no report)" : attempt.exitCode === 0 ? "passed all spec assertions" : `report written, exit ${attempt.exitCode}`,
      fixed(attempt.wallSeconds),
      attempt.loadBefore.loadAverage.join(" / "),
      attempt.quietBefore ? `${attempt.quietBefore.reached ? "reached" : "NOT reached"} after ${fixed(attempt.quietBefore.waitedMs / 1000)} s` : "-",
    ]),
  );
}

function memoryTable(baseline: Baseline): string {
  const memory = baseline.memory;
  if (!memory) return "_memory not measured_";
  const rows: string[][] = [];
  for (const run of memory.result.runs) {
    rows.push(["idle (20 s after tray-ready)", `run ${run.run}`, String(run.idle.median.processCount), mib(run.idle.median.rssKiB), mib(run.idle.median.pssKiB), mib(run.idle.median.swapKiB)]);
    rows.push(["after Tooltip+Armory open/close (+60 s)", `run ${run.run}`, String(run.afterOverlays.median.processCount), mib(run.afterOverlays.median.rssKiB), mib(run.afterOverlays.median.pssKiB), mib(run.afterOverlays.median.swapKiB)]);
  }
  rows.push(["idle", "median of runs", String(memory.result.idle.processCount), mib(memory.result.idle.rssKiB), mib(memory.result.idle.pssKiB), mib(memory.result.idle.swapKiB)]);
  rows.push(["after overlays", "median of runs", String(memory.result.afterOverlays.processCount), mib(memory.result.afterOverlays.rssKiB), mib(memory.result.afterOverlays.pssKiB), mib(memory.result.afterOverlays.swapKiB)]);
  const control = memory.unattendedControl.reading.median;
  rows.push([`control: no inspector, ${memory.unattendedControl.afterSpawnMs / 1000} s after spawn`, "single run", String(control.processCount), mib(control.rssKiB), mib(control.pssKiB), mib(control.swapKiB)]);
  return table(["reading", "run", "processes", "RSS MiB (sum VmRSS)", "PSS MiB (sum Pss)", "swapped-out MiB (RSS under-report)"], rows);
}

function processTable(baseline: Baseline): string {
  const run = baseline.memory?.result.runs[0];
  if (!run) return "";
  const rows = run.idle.snapshots[0]!.processes.map((process) => [
    String(process.pid),
    process.type + (process.subType ? `/${process.subType}` : ""),
    process.label ?? "",
    mib(process.rssKiB),
    mib(process.pssKiB),
    mib(process.ussKiB),
    String(process.threads),
  ]);
  return table(["pid", "type", "label", "RSS MiB", "PSS MiB", "USS MiB", "threads"], rows);
}

function bundleTable(baseline: Baseline): string {
  const bundle = baseline.bundle;
  if (!bundle) return "_bundle not measured_";
  const rows = [
    ["app directory (dist/electron/UnPackaged)", String(bundle.unpackagedApp.apparentBytes), megabytes(bundle.unpackagedApp.apparentBytes), String(bundle.unpackagedApp.files)],
    ["Electron runtime (node_modules/electron/dist)", String(bundle.electronRuntime.apparentBytes), megabytes(bundle.electronRuntime.apparentBytes), String(bundle.electronRuntime.files)],
    ["combined", String(bundle.combinedApparentBytes), megabytes(bundle.combinedApparentBytes), ""],
    ...bundle.compressedEstimates.map((estimate) => [`combined, tar | ${estimate.tool}`, String(estimate.bytes), megabytes(estimate.bytes), ""]),
    ...bundle.nativeHost.files.map((file) => [`dist/native-host/${file.name}`, String(file.bytes), megabytes(file.bytes), "1"]),
  ];
  return table(["item", "bytes", "MiB", "files"], rows);
}

function main(): void {
  const file = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "perf", "electron-baseline.json"));
  // Written by this tool chain (the runner's `mergeJsonFile`), not external input.
  const baseline = readJsonRecord(file) as Baseline;
  const host = baseline.environment?.host;
  console.log(`# ${path.basename(file)}\n`);
  if (host)
    console.log(
      `${host.cpuModel} x${host.cpuCount}, ${mib(host.totalMemoryKiB)} MiB RAM; load average at capture ${host.load.loadAverage.join(" ")}; commit ${baseline.environment?.baselineCheckout.commit}\n`,
    );
  console.log(`## Cold start to tray-ready\n\n${startupTable(baseline)}\n`);
  console.log(`## E2E performance spec\n\n${specTable(baseline)}\n\n${specRunsTable(baseline)}\n`);
  console.log(`## Idle memory\n\n${memoryTable(baseline)}\n`);
  console.log(`### Process tree (run 1, idle reading, first snapshot)\n\n${processTable(baseline)}\n`);
  console.log(`## Bundle size\n\n${bundleTable(baseline)}\n`);
  console.log(`## Build wall time (s)\n\n${baseline.build?.wallSeconds.map((seconds) => fixed(seconds)).join(", ") ?? "-"}`);
}

main();
