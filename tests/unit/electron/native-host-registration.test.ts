// @vitest-environment node
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nativeHostPath } from "../../helpers/native-host-client";
import {
  NATIVE_HOST_NAME,
  ensureNativeHostRegistration,
  planRegistration,
  probeHost,
  registerPackagedNativeHost,
  registryKey,
  validateExtensionIds,
  verifyHostPath,
  type RegistryPort,
} from "../../../src-electron/install/native-host-registration";

const CHROME_ID = "abcdefghijklmnopabcdefghijklmnop";
const EDGE_ID = "ponmlkjihgfedcbaponmlkjihgfedcba";
const FIREFOX_ID = "clipboard-manager@lorenzo.dev";

let workdir: string;
let hostPath: string;
let probePath: string;

beforeAll(async () => {
  workdir = await mkdtemp(join(tmpdir(), "kb-native-registration-"));
  hostPath = join(workdir, `clipboard-manager-host${process.platform === "win32" ? ".exe" : ""}`);
  await copyFile(nativeHostPath, hostPath);
  await chmod(hostPath, 0o755);
  probePath = hostPath;
});

afterAll(async () => {
  await rm(workdir, { recursive: true, force: true });
});

function memoryRegistry(initial: Record<string, string> = {}): RegistryPort & { values: Record<string, string> } {
  const values = { ...initial };
  return {
    values,
    read: async (key) => values[key] ?? null,
    write: async (key, value) => {
      values[key] = value;
    },
    remove: async (key) => {
      delete values[key];
    },
  };
}

describe("native host registration", () => {
  it("validates extension ids per browser family and requires at least one", () => {
    expect(validateExtensionIds({ chrome: CHROME_ID, edge: EDGE_ID, firefox: FIREFOX_ID })).toBeNull();
    expect(validateExtensionIds({ firefox: "{12345678-1234-1234-1234-123456789abc}" })).toBeNull();
    expect(validateExtensionIds({})).toMatch(/No browser/);
    expect(validateExtensionIds({ chrome: "ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP" })).toMatch(/Chrome/);
    expect(validateExtensionIds({ edge: "abcdefghijklmnopqrstuvwxyzabcdef" })).toMatch(/Edge/);
    expect(validateExtensionIds({ firefox: "not an id" })).toMatch(/Firefox/);
  });

  it("registers Chrome, Edge, and Firefox under HKCU on Windows", () => {
    const plan = planRegistration({
      platform: "win32",
      homeDir: "C:\\Users\\me",
      configDir: "C:\\cfg",
      hostPath: "C:\\app\\clipboard-manager-host.exe",
      ids: { chrome: CHROME_ID, edge: EDGE_ID, firefox: FIREFOX_ID },
    });
    expect(plan.registry.map((entry) => entry.key)).toEqual([
      `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    ]);
    const [chromium, firefox] = plan.files.map((file) => JSON.parse(file.content));
    expect(chromium).toMatchObject({
      name: NATIVE_HOST_NAME,
      path: "C:\\app\\clipboard-manager-host.exe",
      type: "stdio",
      allowed_origins: [`chrome-extension://${CHROME_ID}/`, `chrome-extension://${EDGE_ID}/`],
    });
    expect(firefox).toMatchObject({ name: NATIVE_HOST_NAME, allowed_extensions: [FIREFOX_ID] });
    expect(firefox).not.toHaveProperty("allowed_origins");
  });

  it("writes <host-name>.json into each browser's per-user directory on Linux", () => {
    const plan = planRegistration({
      platform: "linux",
      homeDir: "/home/me",
      configDir: "/unused",
      hostPath: "/opt/host",
      ids: { chrome: CHROME_ID, firefox: FIREFOX_ID },
    });
    const name = `${NATIVE_HOST_NAME}.json`;
    expect(plan.files.map((file) => file.path.replaceAll("\\", "/"))).toEqual([
      `/home/me/.config/google-chrome/NativeMessagingHosts/${name}`,
      `/home/me/.mozilla/native-messaging-hosts/${name}`,
    ]);
    expect(plan.registry).toEqual([]);
  });

  it("rejects missing and relative hosts and checks executable bits on POSIX", async () => {
    const script = join(workdir, "not-executable");
    await writeFile(script, "#!/bin/sh\n", "utf8");
    await chmod(script, 0o644);
    await expect(verifyHostPath("relative/host", "linux")).resolves.toMatch(/absolute/);
    await expect(verifyHostPath(join(workdir, "missing"), "linux")).resolves.toMatch(/not found/);
    if (process.platform !== "win32") {
      await expect(verifyHostPath(script, "linux")).resolves.toMatch(/not executable/);
    }
    await expect(verifyHostPath(hostPath, process.platform)).resolves.toBeNull();
    const noExtension = join(workdir, "host-without-extension");
    await copyFile(hostPath, noExtension);
    await expect(verifyHostPath(noExtension, "win32")).resolves.toMatch(/\.exe/);
  });

  it("proves the host with a HELLO probe and rejects a host that does not speak the protocol", async () => {
    await expect(probeHost(probePath)).resolves.toMatchObject({ desktop: "offline" });
    const impostor = join(workdir, "impostor");
    await writeFile(impostor, "#!/bin/sh\necho nope\n", "utf8");
    await chmod(impostor, 0o755);
    await expect(probeHost(impostor, { timeoutMs: 2_000 })).rejects.toThrow();
  });

  it("replaces a legacy registration only after the new host answers, and is idempotent", async () => {
    const configDir = await mkdtemp(join(workdir, "cfg-"));
    const legacyManifest = join(workdir, "legacy", "manifest.json");
    const plan = planRegistration({
      platform: "win32",
      homeDir: workdir,
      configDir,
      hostPath: probePath,
      ids: { chrome: CHROME_ID, firefox: FIREFOX_ID },
    });
    // Upgrade from the pre-desktop host: Chrome points at the old manifest.
    const registry = memoryRegistry({ [registryKey("chrome")]: legacyManifest });

    // A host that fails its probe changes nothing: the legacy registration keeps working.
    const failed = await ensureNativeHostRegistration({
      plan,
      registry,
      hostPath: probePath,
      probe: async () => {
        throw new Error("Host exited before answering HELLO");
      },
    });
    expect(failed).toEqual({ status: "probe-failed", reason: "Host exited before answering HELLO" });
    expect(registry.values).toEqual({ [registryKey("chrome")]: legacyManifest });
    await expect(readFile(plan.files[0]!.path, "utf8")).rejects.toThrow();

    // The real bundled host answers: manifests are written, keys point at them.
    const done = await ensureNativeHostRegistration({
      plan,
      registry,
      hostPath: probePath,
    });
    expect(done).toEqual({ status: "registered", replaced: [{ browser: "chrome", previous: legacyManifest }] });
    expect(registry.values).toEqual({
      [registryKey("chrome")]: plan.registry[0]!.value,
      [registryKey("firefox")]: plan.registry[1]!.value,
    });
    for (const file of plan.files) await expect(readFile(file.path, "utf8")).resolves.toBe(file.content);

    // Next start: nothing to do, no probe needed.
    let probed = false;
    const again = await ensureNativeHostRegistration({
      plan,
      registry,
      hostPath: probePath,
      probe: async () => {
        probed = true;
        return { hostVersion: "x", desktop: "offline" };
      },
    });
    expect(again).toEqual({ status: "unchanged" });
    expect(probed).toBe(false);

    // A tampered manifest is repaired.
    await writeFile(plan.files[0]!.path, "{}", "utf8");
    await expect(
      ensureNativeHostRegistration({ plan, registry, hostPath: probePath }),
    ).resolves.toEqual({ status: "registered", replaced: [] });
    await expect(readFile(plan.files[0]!.path, "utf8")).resolves.toBe(plan.files[0]!.content);
  });

  it("registers the packaged host for the build's extension ids, or reports why not", async () => {
    const resources = await mkdtemp(join(workdir, "resources-"));
    const configDir = join(resources, "cfg");
    const registry = memoryRegistry();
    const probe = async () => ({ hostVersion: "1", desktop: "offline" });
    const run = () => registerPackagedNativeHost({ resourcesPath: resources, configDir, homeDir: workdir, registry, probe });
    await expect(run()).resolves.toEqual({ code: "NATIVE_HOST_MISSING" });
    await mkdir(join(resources, "native-host"));
    await writeFile(join(resources, "native-host", "clipboard-manager-host.exe"), "MZ", "utf8");
    await expect(run()).resolves.toEqual({ code: "NATIVE_HOST_IDS_MISSING" });
    await writeFile(join(resources, "native-host", "extension-ids.json"), JSON.stringify({}), "utf8");
    await expect(run()).resolves.toMatchObject({ code: "NATIVE_HOST_IDS_MISSING", reason: expect.stringMatching(/No browser/) });
    await writeFile(join(resources, "native-host", "extension-ids.json"), JSON.stringify({ edge: EDGE_ID, firefox: FIREFOX_ID }), "utf8");
    await expect(run()).resolves.toEqual({ code: "NATIVE_HOST_REGISTERED", replaced: [] });
    expect(Object.keys(registry.values).sort()).toEqual([registryKey("edge"), registryKey("firefox")].sort());
    await expect(run()).resolves.toEqual({ code: "NATIVE_HOST_UNCHANGED" });
  });
});
