/**
 * Electron start-up and idle-memory measurements: wires the Electron driver and the
 * seeded profile into the generic procedures of `metrics.ts` and persists the
 * result sections. See `electron-runner.ts` for the command-line entry point.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { createElectronDriver, killAllLaunched } from "./electron-driver";
import {
  PROTOCOL,
  measureMemory,
  measureStartup,
  measureUnattendedMemory,
  mergeJsonFile,
  type Protocol,
  type ProfileLease,
} from "./metrics";
import { profileBase, type SeededProfile } from "./seed-profile";

/** Reduced protocol for `--smoke` (developing the harness): same code paths, short waits. */
const SMOKE_PROTOCOL: Protocol = {
  ...PROTOCOL,
  launchesPerProfile: 2,
  idleAfterTrayReadyMs: 3_000,
  idleAfterOverlaysMs: 4_000,
  memorySampleOffsetsMs: [0, 500],
  memoryRepetitions: 1,
  unattendedAfterSpawnMs: 8_000,
  overlayDwellMs: 500,
  quiet: { ...PROTOCOL.quiet, maxWaitMs: 4_000 },
};
const SMOKE_SEED = ["--text", "200", "--images", "20"];

export interface MeasureOptions {
  baselineRoot: string;
  toolingRoot: string;
  out: string;
  smoke: boolean;
}

/**
 * Re-executes the current command under its own `xvfb-run -a` display (the E2E suite's
 * display setup), so a measurement never shares an X server with anything else.
 * Returns only in the re-executed child.
 */
export function ensureOwnXvfb(): void {
  if (process.env.PERF_RUNNER_XVFB === "1") return;
  const result = spawnSync(
    "xvfb-run",
    ["-a", process.execPath, ...process.execArgv, ...process.argv.slice(1)],
    { stdio: "inherit", env: { ...process.env, PERF_RUNNER_XVFB: "1" } },
  );
  process.exit(result.status ?? 1);
}

/** Kills every launched app when the runner is interrupted, so none keeps the flock. */
export function installCleanupHandlers(): void {
  process.on("exit", killAllLaunched);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => {
      killAllLaunched();
      process.exit(1);
    });
}

/** Seeds the production profile in a child process so its memory is released before launches. */
function seedInChild(options: MeasureOptions): SeededProfile {
  const script = path.join(options.toolingRoot, "scripts", "perf", "seed-profile.ts");
  const args = [
    ...process.execArgv,
    script,
    "--root",
    options.baselineRoot,
    ...(options.smoke ? SMOKE_SEED : []),
  ];
  const result = spawnSync(process.execPath, args, {
    cwd: options.baselineRoot,
    encoding: "utf8",
    maxBuffer: 1 << 20,
  });
  const line = /^PERF_SEED (.*)$/m.exec(result.stdout);
  if (result.status !== 0 || !line)
    throw new Error(`seeding failed (exit ${result.status}):\n${result.stdout}\n${result.stderr}`);
  // Printed by seed-profile.ts from its own `SeededProfile`.
  const seeded: SeededProfile = JSON.parse(line[1]!);
  return seeded;
}

export async function runStartup(options: MeasureOptions): Promise<void> {
  const protocol = options.smoke ? SMOKE_PROTOCOL : PROTOCOL;
  const driver = createElectronDriver(options.baselineRoot);
  const seeded = seedInChild(options);
  try {
    const seededResult = await measureStartup(
      driver,
      {
        label: "seeded",
        launches: protocol.launchesPerProfile,
        profile: async () => ({ dir: seeded.userData, release: async () => undefined }),
      },
      protocol,
    );
    const emptyResult = await measureStartup(
      driver,
      {
        label: "empty",
        launches: protocol.launchesPerProfile,
        // A fresh empty profile per launch, in RAM like the seeded one.
        profile: async (): Promise<ProfileLease> => {
          const dir = mkdtempSync(path.join(profileBase(), "kb-perf-electron-empty-"));
          return { dir, release: async () => rmSync(dir, { recursive: true, force: true }) };
        },
      },
      protocol,
    );
    await mergeJsonFile(options.out, {
      startup: {
        measuredAt: new Date().toISOString(),
        definition:
          "spawn of the Electron binary -> first launcher poll (every trayPollIntervalMs) that finds __clipboardDesktopE2E.runtime.trayMenu() non-empty; inspector (--inspect=0) attached; seeded = one profile reused by all launches, empty = fresh empty profile per launch",
        protocol: {
          launchesPerProfile: protocol.launchesPerProfile,
          trayPollIntervalMs: protocol.trayPollIntervalMs,
        },
        smoke: options.smoke,
        seededProfile: seeded,
        seeded: seededResult,
        empty: emptyResult,
      },
    });
    console.log(
      `startup median ms: seeded ${seededResult.trayReadyMs.median.toFixed(0)}, empty ${emptyResult.trayReadyMs.median.toFixed(0)}`,
    );
  } finally {
    rmSync(seeded.userData, { recursive: true, force: true });
  }
}

export async function runMemory(options: MeasureOptions): Promise<void> {
  const protocol = options.smoke ? SMOKE_PROTOCOL : PROTOCOL;
  const driver = createElectronDriver(options.baselineRoot);
  const seeded = seedInChild(options);
  try {
    const result = await measureMemory(driver, seeded.userData, protocol.memoryRepetitions, protocol);
    const unattended = await measureUnattendedMemory(
      driver,
      seeded.userData,
      protocol.unattendedAfterSpawnMs,
      protocol,
    );
    await mergeJsonFile(options.out, {
      memory: {
        measuredAt: new Date().toISOString(),
        definition:
          "sum over the process tree of the launched pid of VmRSS (/proc/<pid>/status) and Pss (/proc/<pid>/smaps_rollup); idle = idleAfterTrayReadyMs after tray-ready with all overlays hidden, afterOverlays = idleAfterOverlaysMs after the Tooltip and the Armory were opened (cards rendered) and closed once; each reading is the median of memorySampleOffsetsMs snapshots; no inspector client attached during a reading",
        protocol: {
          idleAfterTrayReadyMs: protocol.idleAfterTrayReadyMs,
          idleAfterOverlaysMs: protocol.idleAfterOverlaysMs,
          memorySampleOffsetsMs: protocol.memorySampleOffsetsMs,
          memoryRepetitions: protocol.memoryRepetitions,
          unattendedAfterSpawnMs: protocol.unattendedAfterSpawnMs,
        },
        smoke: options.smoke,
        seededProfile: seeded,
        result,
        unattendedControl: unattended,
      },
    });
    console.log(
      `memory idle PSS ${(result.idle.pssKiB / 1024).toFixed(0)} MiB / RSS ${(result.idle.rssKiB / 1024).toFixed(0)} MiB, ${result.idle.processCount} processes`,
    );
  } finally {
    rmSync(seeded.userData, { recursive: true, force: true });
  }
}
