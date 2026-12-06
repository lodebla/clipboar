import type { SpawnSyncOptions } from "node:child_process";

export function signingConfiguration(env?: NodeJS.ProcessEnv): { certificateFile: string; password: string } | null;
export function signWindowsExecutable(filePath: string, options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  spawn?: (command: string, args: string[], options: SpawnSyncOptions) => { status: number | null; error?: Error };
}): { path: string; signed: boolean };
