import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeAtomicFile } from "../repository/atomic-file";
import { resolveWinHelperPath } from "../windows/win-helper-path";

/**
 * Where the desktop app and the native host meet (plan Task 12). Electron
 * publishes a descriptor (no secrets) and a per-start link secret in the
 * native-host config directory — the same directory the installer writes the
 * browser manifests to. The host reads them to reach the live pipe or, when
 * Electron is closed, to write the offline mailbox of the right profile.
 */

export const NATIVE_HOST_CONFIG_ENV = "CLIPBOARD_NATIVE_HOST_CONFIG_DIR";
export const DESKTOP_ENDPOINT_FILE = "desktop-endpoint.json";
export const DESKTOP_LINK_SECRET_FILE = "desktop-link.secret";
export const MAILBOX_QUOTA_BYTES = 512 * 1024 * 1024;

/** Where the desktop publishes its endpoint and the native host manifests live. */
export function nativeHostConfigDir(options: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
}): string {
  const override = options.env[NATIVE_HOST_CONFIG_ENV];
  if (override) return path.resolve(override);
  if (options.platform === "win32") {
    const base = options.env.LOCALAPPDATA || path.join(options.homeDir, "AppData", "Local");
    return path.join(base, "ClipBoardManager", "native-host");
  }
  return path.join(options.homeDir, ".clipboard-manager", "native-host");
}

export interface DesktopEndpointDescriptor {
  schemaVersion: 1;
  profileId: string;
  /** Absolute path of `userData/profile` (the mailbox lives under it). */
  profileRoot: string;
  profileMode: "plain" | "encrypted";
  /** Named pipe (Windows) or Unix socket path of the live link. */
  endpoint: string;
  /** Base64URL X25519 key sealed incoming records are encrypted to (encrypted profiles). */
  mailboxPublicKey?: string;
  mailboxQuotaBytes: number;
}

export function desktopLinkEndpoint(options: {
  platform: NodeJS.Platform;
  configDir: string;
  profileRoot: string;
}): string {
  const id = createHash("sha256").update(path.resolve(options.profileRoot)).digest("hex").slice(0, 16);
  if (options.platform === "win32") return `\\\\.\\pipe\\clipboard-manager-${id}`;
  // Unix socket paths are limited to ~104 bytes: keep the name short.
  return path.join(options.configDir, `desktop-${id.slice(0, 8)}.sock`);
}

export function parseDesktopEndpointDescriptor(value: unknown): DesktopEndpointDescriptor | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const allowed = new Set([
    "schemaVersion",
    "profileId",
    "profileRoot",
    "profileMode",
    "endpoint",
    "mailboxPublicKey",
    "mailboxQuotaBytes",
  ]);
  if (Object.keys(record).some((key) => !allowed.has(key))) return null;
  if (record.schemaVersion !== 1) return null;
  if (typeof record.profileId !== "string" || record.profileId.length === 0) return null;
  if (typeof record.profileRoot !== "string" || !path.isAbsolute(record.profileRoot)) return null;
  if (record.profileMode !== "plain" && record.profileMode !== "encrypted") return null;
  if (typeof record.endpoint !== "string" || record.endpoint.length === 0) return null;
  if (!Number.isSafeInteger(record.mailboxQuotaBytes) || (record.mailboxQuotaBytes as number) <= 0) return null;
  if (record.profileMode === "encrypted") {
    if (typeof record.mailboxPublicKey !== "string") return null;
    if (Buffer.from(record.mailboxPublicKey, "base64url").byteLength !== 32) return null;
  } else if (record.mailboxPublicKey !== undefined) {
    return null;
  }
  return {
    schemaVersion: 1,
    profileId: record.profileId,
    profileRoot: record.profileRoot,
    profileMode: record.profileMode,
    endpoint: record.endpoint,
    ...(record.mailboxPublicKey === undefined ? {} : { mailboxPublicKey: record.mailboxPublicKey as string }),
    mailboxQuotaBytes: record.mailboxQuotaBytes as number,
  };
}

export async function writeDesktopEndpoint(
  configDir: string,
  descriptor: DesktopEndpointDescriptor,
): Promise<void> {
  await writeAtomicFile(
    path.join(configDir, DESKTOP_ENDPOINT_FILE),
    new TextEncoder().encode(`${JSON.stringify(descriptor, null, 2)}\n`),
  );
}

export async function readDesktopEndpoint(configDir: string): Promise<DesktopEndpointDescriptor | null> {
  try {
    return parseDesktopEndpointDescriptor(
      JSON.parse(await readFile(path.join(configDir, DESKTOP_ENDPOINT_FILE), "utf8")),
    );
  } catch {
    return null;
  }
}

/** Protects the link secret at rest for the current user. */
export interface SecretProtector {
  readonly kind: "dpapi" | "file-permissions";
  protect(secret: Uint8Array): Promise<Uint8Array>;
  unprotect(stored: Uint8Array): Promise<Uint8Array>;
}

export type WinHelperRunner = (
  operation: "protect" | "unprotect",
  input: string,
) => Promise<string>;

/**
 * Electron protects the raw CurrentUser DPAPI blob through the native helper;
 * the Rust host reads the same bytes through native/dpapi. Elsewhere (development
 * and tests), the secret relies on 0600 permissions only.
 */
export function createSecretProtector(
  platform: NodeJS.Platform,
  runHelper: WinHelperRunner = runWindowsHelper,
): SecretProtector {
  if (platform !== "win32") {
    return {
      kind: "file-permissions",
      protect: async (secret) => new Uint8Array(secret),
      unprotect: async (stored) => new Uint8Array(stored),
    };
  }
  const dpapi = async (operation: "protect" | "unprotect", bytes: Uint8Array) => {
    const output = await runHelper(operation, Buffer.from(bytes).toString("base64"));
    return new Uint8Array(Buffer.from(output.trim(), "base64"));
  };
  return {
    kind: "dpapi",
    protect: (secret) => dpapi("protect", secret),
    unprotect: (stored) => dpapi("unprotect", stored),
  };
}

function runWindowsHelper(operation: "protect" | "unprotect", input: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const fail = () => reject(new Error("DPAPI_FAILED"));
  const helper = resolveWinHelperPath();
  if (!helper) {
    fail();
    return promise;
  }
  try {
    const child = execFile(
      helper,
      ["dpapi", operation],
      { windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout) => (error ? fail() : resolve(stdout)),
    );
    if (!child.stdin) fail();
    else {
      child.stdin.on("error", fail);
      child.stdin.end(input);
    }
  } catch {
    fail();
  }
  return promise;
}

export async function writeLinkSecret(
  configDir: string,
  secret: Uint8Array,
  protector: SecretProtector,
): Promise<void> {
  await writeAtomicFile(path.join(configDir, DESKTOP_LINK_SECRET_FILE), await protector.protect(secret));
}

export async function readLinkSecret(configDir: string, protector: SecretProtector): Promise<Uint8Array | null> {
  let stored: Uint8Array;
  try {
    stored = new Uint8Array(await readFile(path.join(configDir, DESKTOP_LINK_SECRET_FILE)));
  } catch {
    return null;
  }
  try {
    const secret = await protector.unprotect(stored);
    return secret.byteLength === 32 ? secret : null;
  } catch {
    return null;
  }
}
