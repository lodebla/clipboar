export function buildNativeHost(outdir?: string, target?: string, env?: NodeJS.ProcessEnv): Promise<{
  host: string;
  executable: string;
  size: number;
}>;
