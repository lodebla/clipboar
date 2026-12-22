import type { ExecFileSyncOptionsWithStringEncoding } from "node:child_process";

type SigningExecutor = (command: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding) => string;
interface ReleasePaths { root?: string; targetDir: string; version?: string }
interface VerifiedArtifact { path: string; signerThumbprints: string[] }

export function validateReleaseEnvironment(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, root?: string): {
  chromeExtensionId: string;
  edgeExtensionId: string;
  certificateFile: string;
  certificatePassword: string;
  firefoxId: string;
};
export function expectedInstallerPath(options: ReleasePaths): string;
export function packagedWindowsExecutables(options: ReleasePaths): { installer: string; executables: string[] };
export function validatePackagedExtensionIds(idsPath: string, expected: Record<string, string>): Record<string, string>;
export function verifyAuthenticodeSignature(executable: string, certificateFile: string, certificatePassword: string, execute?: SigningExecutor, baseEnv?: NodeJS.ProcessEnv): VerifiedArtifact;
export function runTauriWindowsRelease(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  root?: string;
  build?: () => void;
  execute?: SigningExecutor;
}): { installer: string; sha256: string; verified: VerifiedArtifact[] };
export function assertReleaseArguments(args: string[]): void;
