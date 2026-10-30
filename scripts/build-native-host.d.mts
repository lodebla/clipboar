export function buildNativeHost(outdir?: string, target?: string): Promise<{
  host: string;
  executable: string;
  size: number;
}>;
