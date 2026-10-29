export type SeaTarget = "win-x64" | "linux-x64";

export const SEA_TARGETS: SeaTarget[];

export function buildNativeHost(outdir?: string): Promise<{
  host: string;
  windowsLauncher: string;
}>;

export function buildSeaHost(target: SeaTarget, outdir?: string): Promise<{
  executable: string;
  size: number;
  blobSha256: string;
}>;
