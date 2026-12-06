import type { SpawnSyncOptions } from "node:child_process";

export function windowsBuildPlan(platform?: NodeJS.Platform): [string, string[]][];
export function buildWindowsDesktop(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: (command: string, args: string[], options: SpawnSyncOptions) => { status: number | null; error?: Error };
  cwd?: string;
}): void;
