import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { NATIVE_PROTOCOL_VERSION } from "../../src/shared/native-protocol";
import { writeAtomicFile } from "../repository/atomic-file";

/**
 * Native messaging host registration (plan Tasks 11 and 17): the single
 * source for the development installer (`scripts/install-native-host.ts`)
 * and the packaged app, which registers its bundled host at startup.
 *
 * Windows: one manifest per browser family in the native-host config
 * directory, referenced by `HKCU\Software\<vendor>\NativeMessagingHosts\<name>`.
 * Linux/macOS: `<name>.json` in each browser's per-user directory.
 */

export const NATIVE_HOST_NAME = "com.lorenzo.clipboard_manager";
const HOST_DESCRIPTION = "ClipBoard Manager native messaging relay";

export type BrowserFamily = "chrome" | "edge" | "firefox";

export interface ExtensionIds {
  chrome?: string;
  edge?: string;
  firefox?: string;
}

export interface RegistrationPlan {
  files: Array<{ path: string; content: string }>;
  registry: Array<{ browser: BrowserFamily; key: string; value: string }>;
}

export function validateChromiumExtensionId(id: unknown): id is string {
  return typeof id === "string" && /^[a-p]{32}$/.test(id);
}

export function validateFirefoxExtensionId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    (/^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$/.test(id) ||
      /^\{[0-9a-fA-F-]{36}\}$/.test(id))
  );
}

/** Refuses ids a browser would not accept; returns the first problem or null. */
export function validateExtensionIds(ids: ExtensionIds): string | null {
  if (!ids.chrome && !ids.edge && !ids.firefox)
    return "No browser extension id is configured";
  if (ids.chrome && !validateChromiumExtensionId(ids.chrome))
    return `Invalid Chrome extension id: ${ids.chrome}`;
  if (ids.edge && !validateChromiumExtensionId(ids.edge))
    return `Invalid Edge extension id: ${ids.edge}`;
  if (ids.firefox && !validateFirefoxExtensionId(ids.firefox))
    return `Invalid Firefox extension id: ${ids.firefox}`;
  return null;
}

export function registryKey(browser: BrowserFamily): string {
  const vendor =
    browser === "chrome"
      ? "Google\\Chrome"
      : browser === "edge"
        ? "Microsoft\\Edge"
        : "Mozilla";
  return `HKCU\\Software\\${vendor}\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`;
}

/** Checks the host is an absolute path to a launchable file. Returns an error or null. */
export async function verifyHostPath(
  hostPath: string,
  platform: NodeJS.Platform,
): Promise<string | null> {
  if (!path.isAbsolute(hostPath)) return "Host path must be absolute";
  try {
    if (!(await stat(hostPath)).isFile())
      return `Host is not a file: ${hostPath}`;
  } catch {
    return `Host not found: ${hostPath} (run npm run build:native-host)`;
  }
  if (platform === "win32") {
    return /\.(exe|cmd|bat)$/i.test(hostPath)
      ? null
      : "Windows host must be an .exe, .cmd, or .bat";
  }
  try {
    await access(hostPath, fsConstants.X_OK);
  } catch {
    return `Host is not executable: ${hostPath}`;
  }
  return null;
}

/** Computes every file and registry value to write. Pure. */
export function planRegistration(options: {
  platform: NodeJS.Platform;
  homeDir: string;
  configDir: string;
  hostPath: string;
  ids: ExtensionIds;
}): RegistrationPlan {
  const { platform, homeDir, configDir, hostPath, ids } = options;
  const base = {
    name: NATIVE_HOST_NAME,
    description: HOST_DESCRIPTION,
    path: hostPath,
    type: "stdio",
  };
  const chromiumIds = [ids.chrome, ids.edge].filter((id): id is string =>
    Boolean(id),
  );
  const chromium = `${JSON.stringify(
    {
      ...base,
      allowed_origins: chromiumIds.map((id) => `chrome-extension://${id}/`),
    },
    null,
    2,
  )}\n`;
  const firefox = ids.firefox
    ? `${JSON.stringify({ ...base, allowed_extensions: [ids.firefox] }, null, 2)}\n`
    : "";
  const files: RegistrationPlan["files"] = [];
  const registry: RegistrationPlan["registry"] = [];

  if (platform === "win32") {
    const chromiumFile = path.join(
      configDir,
      `${NATIVE_HOST_NAME}.chromium.json`,
    );
    const firefoxFile = path.join(
      configDir,
      `${NATIVE_HOST_NAME}.firefox.json`,
    );
    if (chromiumIds.length > 0)
      files.push({ path: chromiumFile, content: chromium });
    if (ids.firefox) files.push({ path: firefoxFile, content: firefox });
    if (ids.chrome)
      registry.push({
        browser: "chrome",
        key: registryKey("chrome"),
        value: chromiumFile,
      });
    if (ids.edge)
      registry.push({
        browser: "edge",
        key: registryKey("edge"),
        value: chromiumFile,
      });
    if (ids.firefox)
      registry.push({
        browser: "firefox",
        key: registryKey("firefox"),
        value: firefoxFile,
      });
    return { files, registry };
  }

  const directories =
    platform === "darwin"
      ? {
          chrome: path.join(
            homeDir,
            "Library",
            "Application Support",
            "Google",
            "Chrome",
            "NativeMessagingHosts",
          ),
          edge: path.join(
            homeDir,
            "Library",
            "Application Support",
            "Microsoft Edge",
            "NativeMessagingHosts",
          ),
          firefox: path.join(
            homeDir,
            "Library",
            "Application Support",
            "Mozilla",
            "NativeMessagingHosts",
          ),
        }
      : {
          chrome: path.join(
            homeDir,
            ".config",
            "google-chrome",
            "NativeMessagingHosts",
          ),
          edge: path.join(
            homeDir,
            ".config",
            "microsoft-edge",
            "NativeMessagingHosts",
          ),
          firefox: path.join(homeDir, ".mozilla", "native-messaging-hosts"),
        };
  const fileName = `${NATIVE_HOST_NAME}.json`;
  if (ids.chrome)
    files.push({
      path: path.join(directories.chrome, fileName),
      content: chromium,
    });
  if (ids.edge)
    files.push({
      path: path.join(directories.edge, fileName),
      content: chromium,
    });
  if (ids.firefox)
    files.push({
      path: path.join(directories.firefox, fileName),
      content: firefox,
    });
  return { files, registry };
}

/** HKCU default values of the host keys. */
export interface RegistryPort {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

/** `reg.exe` through execFile: arguments are never interpreted by a shell. */
export function createRegExeRegistry(): RegistryPort {
  const reg = (args: string[]) =>
    new Promise<string>((resolve, reject) => {
      execFile("reg", args, { windowsHide: true }, (error, stdout) =>
        error ? reject(error) : resolve(stdout),
      );
    });
  return {
    async read(key) {
      try {
        const output = await reg(["query", key, "/ve"]);
        const match = /REG_SZ\s+(.+?)\s*$/m.exec(output);
        return match ? match[1]! : null;
      } catch {
        return null;
      }
    },
    async write(key, value) {
      await reg(["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"]);
    },
    async remove(key) {
      try {
        await reg(["delete", key, "/f"]);
      } catch {
        // Already absent.
      }
    },
  };
}

export interface HostStatus {
  hostVersion: string;
  desktop: string;
}

/**
 * Starts the host like a browser would, sends a protocol HELLO, and resolves
 * with the STATUS body or rejects with a reason.
 */
export function probeHost(
  hostPath: string,
  options: { timeoutMs?: number } = {},
): Promise<HostStatus> {
  return new Promise((resolve, reject) => {
    const windowsScript =
      process.platform === "win32" && /\.(cmd|bat)$/i.test(hostPath);
    const child = windowsScript
      ? spawn("cmd.exe", ["/d", "/s", "/c", `"${hostPath}"`], {
          stdio: ["pipe", "pipe", "ignore"],
          windowsVerbatimArguments: true,
          windowsHide: true,
        })
      : spawn(hostPath, [], {
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        });
    const id = `probe-${Date.now().toString(36)}`;
    let buffer = Buffer.alloc(0);
    let done = false;
    const finish = (error: Error | null, value?: HostStatus) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(
      () => finish(new Error("Host did not answer HELLO in time")),
      options.timeoutMs ?? 5_000,
    );
    child.on("error", (error) =>
      finish(new Error(`Host failed to start: ${error.message}`)),
    );
    child.on("exit", () =>
      finish(new Error("Host exited before answering HELLO")),
    );
    // A host that exits at once closes the pipe: the HELLO write fails with EPIPE.
    child.stdin.on("error", () =>
      finish(new Error("Host closed its input before answering HELLO")),
    );
    child.stdout.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32LE(0);
      if (buffer.length < 4 + length) return;
      let reply: {
        protocolVersion?: unknown;
        type?: unknown;
        replyTo?: unknown;
        status?: HostStatus;
      };
      try {
        reply = JSON.parse(buffer.subarray(4, 4 + length).toString("utf8"));
      } catch {
        finish(new Error("Host answered with malformed JSON"));
        return;
      }
      if (
        reply?.protocolVersion !== NATIVE_PROTOCOL_VERSION ||
        reply.type !== "STATUS" ||
        reply.replyTo !== id
      ) {
        finish(
          new Error(
            `Host answered HELLO with ${String(reply?.type ?? "an invalid message")}`,
          ),
        );
        return;
      }
      finish(null, reply.status);
    });
    const body = Buffer.from(
      JSON.stringify({
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        id,
        type: "HELLO",
        client: { kind: "probe" },
      }),
      "utf8",
    );
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    child.stdin.write(Buffer.concat([header, body]));
  });
}

export type RegistrationOutcome =
  | { status: "unchanged" }
  | {
      status: "registered";
      replaced: Array<{ browser: BrowserFamily; previous: string }>;
    }
  | { status: "probe-failed"; reason: string };

/**
 * Brings the registrations in line with `plan`. Nothing changes when they
 * already match; otherwise the host must answer a HELLO probe first, so a
 * working registration (e.g. a legacy host) is never replaced by a broken
 * one. Manifests are written before the registry values that point at them.
 */
export async function ensureNativeHostRegistration(options: {
  plan: RegistrationPlan;
  registry: RegistryPort;
  hostPath: string;
  probe?: (hostPath: string) => Promise<HostStatus>;
}): Promise<RegistrationOutcome> {
  const { plan, registry } = options;
  const current = await Promise.all(
    plan.registry.map((entry) => registry.read(entry.key)),
  );
  const filesMatch = await Promise.all(
    plan.files.map(
      async (file) =>
        (await readFile(file.path, "utf8").catch(() => null)) === file.content,
    ),
  );
  if (
    filesMatch.every(Boolean) &&
    plan.registry.every((entry, index) => current[index] === entry.value)
  ) {
    return { status: "unchanged" };
  }
  try {
    await (options.probe ?? probeHost)(options.hostPath);
  } catch (error) {
    return {
      status: "probe-failed",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  for (const file of plan.files) {
    await mkdir(path.dirname(file.path), { recursive: true });
    await writeAtomicFile(file.path, new TextEncoder().encode(file.content));
  }
  const replaced: Array<{ browser: BrowserFamily; previous: string }> = [];
  for (const [index, entry] of plan.registry.entries()) {
    const previous = current[index];
    if (previous === entry.value) continue;
    await registry.write(entry.key, entry.value);
    if (previous) replaced.push({ browser: entry.browser, previous });
  }
  return { status: "registered", replaced };
}

/** Writes a plan without probing (development installer `--skip-probe`). */
export async function applyRegistrationPlan(
  plan: RegistrationPlan,
  registry: RegistryPort,
): Promise<void> {
  for (const file of plan.files) {
    await mkdir(path.dirname(file.path), { recursive: true });
    await writeFile(file.path, file.content, "utf8");
  }
  for (const entry of plan.registry)
    await registry.write(entry.key, entry.value);
}

/** Build-time file next to the packaged host: the store ids of the published extensions. */
export const EXTENSION_IDS_FILE = "extension-ids.json";
export const PACKAGED_HOST_FILE = "clipboard-manager-host.exe";

export type PackagedRegistrationCode =
  | "NATIVE_HOST_REGISTERED"
  | "NATIVE_HOST_UNCHANGED"
  | "NATIVE_HOST_PROBE_FAILED"
  | "NATIVE_HOST_IDS_MISSING"
  | "NATIVE_HOST_MISSING";

/**
 * Packaged Windows app, at every start: registers the bundled SEA host for
 * the configured store extensions (probe-gated, so an upgrade keeps a working
 * registration until the new host answers). Returns a diagnostics code.
 */
export async function registerPackagedNativeHost(options: {
  resourcesPath: string;
  configDir: string;
  homeDir: string;
  registry: RegistryPort;
  probe?: (hostPath: string) => Promise<HostStatus>;
}): Promise<{
  code: PackagedRegistrationCode;
  replaced?: string[];
  reason?: string;
}> {
  const directory = path.join(options.resourcesPath, "native-host");
  const hostPath = path.join(directory, PACKAGED_HOST_FILE);
  if (await verifyHostPath(hostPath, "win32"))
    return { code: "NATIVE_HOST_MISSING" };
  let ids: ExtensionIds;
  try {
    ids = JSON.parse(
      await readFile(path.join(directory, EXTENSION_IDS_FILE), "utf8"),
    );
  } catch {
    return { code: "NATIVE_HOST_IDS_MISSING" };
  }
  const idError = validateExtensionIds(ids);
  if (idError) return { code: "NATIVE_HOST_IDS_MISSING", reason: idError };
  const plan = planRegistration({
    platform: "win32",
    homeDir: options.homeDir,
    configDir: options.configDir,
    hostPath,
    ids,
  });
  const outcome = await ensureNativeHostRegistration({
    plan,
    registry: options.registry,
    hostPath,
    ...(options.probe ? { probe: options.probe } : {}),
  });
  if (outcome.status === "unchanged") return { code: "NATIVE_HOST_UNCHANGED" };
  if (outcome.status === "probe-failed")
    return { code: "NATIVE_HOST_PROBE_FAILED", reason: outcome.reason };
  return {
    code: "NATIVE_HOST_REGISTERED",
    replaced: outcome.replaced.map(({ browser }) => browser),
  };
}
