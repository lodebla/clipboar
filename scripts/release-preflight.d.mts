import type { ExecFileSyncOptionsWithStringEncoding } from "node:child_process";

export interface ReleaseEnvironment {
  CLIPBOARD_CHROME_EXTENSION_ID?: string;
  CLIPBOARD_EDGE_EXTENSION_ID?: string;
  WIN_CSC_FILE?: string;
  WIN_CSC_KEY_PASSWORD?: string;
  [name: string]: string | undefined;
}

export interface AuthenticodeResult {
  status: string;
  statusMessage?: string | null;
  signerSubject?: string | null;
  signerThumbprint?: string | null;
  signerThumbprints?: string[];
  certificateThumbprints?: string[];
}

export interface VerifiedArtifact {
  path: string;
  signerSubject: string | null;
}

export type AuthenticodeReader = (
  installer: string,
  certificateFile: string,
  certificatePassword: string,
) => AuthenticodeResult;

export type SigningToolExecutor = (
  command: string,
  args: string[],
  options: ExecFileSyncOptionsWithStringEncoding,
) => string;

export interface ReleasePackagingOptions {
  env?: ReleaseEnvironment;
  platform?: NodeJS.Platform;
  build?: () => void;
  outputDir?: string;
  findInstallers?: (outputDir: string) => string[];
  readAuthenticode?: AuthenticodeReader;
}

export function validateReleaseEnvironment(env?: ReleaseEnvironment): {
  chromeExtensionId: string;
  edgeExtensionId: string;
  certificateFile: string;
};
export function validateFirefoxManifest(manifest: unknown): string;
export function findPackagedExecutables(outputDir: string): string[];
export function verifyAuthenticodeSignatures(
  installers: string[],
  readAuthenticode: AuthenticodeReader,
  certificateFile: string,
  certificatePassword: string,
): VerifiedArtifact[];
export function readAuthenticodeSignature(
  installer: string,
  certificateFile: string,
  certificatePassword: string,
  execute?: SigningToolExecutor,
): AuthenticodeResult;
export function readWindowsExecutableSignature(
  installer: string,
  execute?: SigningToolExecutor,
): AuthenticodeResult;
export function runReleasePackaging(
  options?: ReleasePackagingOptions,
): VerifiedArtifact[];
