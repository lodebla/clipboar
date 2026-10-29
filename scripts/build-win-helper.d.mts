export interface WinHelperBuildOptions {
  outdir?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  target?: string;
}

export function buildWinHelper(options?: WinHelperBuildOptions): Promise<{
  executable: string;
  target: string;
  size: number;
}>;
