import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { buildWindowsDesktop } from "../../scripts/build-desktop-windows.mjs";
import {
  assertReleaseArguments,
  expectedInstallerPath,
  packagedWindowsExecutables,
  runTauriWindowsRelease,
  validatePackagedExtensionIds,
  validateReleaseEnvironment,
  verifyAuthenticodeSignature,
} from "../../scripts/tauri-release-preflight.mjs";
import { signWindowsExecutable, signingConfiguration } from "../../scripts/sign-windows.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryDirectory(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

const signerThumbprint = "a".repeat(40).toUpperCase();
const otherSignerThumbprint = "b".repeat(40).toUpperCase();
const rootThumbprint = "1".repeat(40);
const timestampThumbprint = "2".repeat(40);

function authenticodeSignature(thumbprint = signerThumbprint, index = 0): string {
  return [
    `Signature Index: ${index} (${index === 0 ? "Primary" : "Secondary"} Signature)`,
    "Signing Certificate Chain:",
    "    Issued to: Root CA",
    `    SHA1 hash: ${rootThumbprint}`,
    "        Issued to: ClipBoard release signer",
    `        SHA1 hash: ${thumbprint}`,
    "The signature is timestamped: Thu Oct 29 00:00:00 2026",
    "Timestamp Verified by:",
    "    Issued to: Timestamp authority",
    `    SHA1 hash: ${timestampThumbprint}`,
    "Successfully verified: fixture.exe",
  ].join("\r\n");
}

function createSigningExecutor({
  signatureOutput = authenticodeSignature(),
  certificateThumbprints = [signerThumbprint],
  signatureFailure,
  certificateFailure,
}: {
  signatureOutput?: string;
  certificateThumbprints?: string[];
  signatureFailure?: Error;
  certificateFailure?: Error;
} = {}) {
  const calls: Array<{
    command: string;
    args: string[];
    env?: NodeJS.ProcessEnv;
  }> = [];
  const execute = (
    command: string,
    args: string[],
    options: ExecFileSyncOptionsWithStringEncoding,
  ): string => {
    calls.push({ command, args, env: options.env });
    if (command === "signtool.exe") {
      if (signatureFailure) throw signatureFailure;
      return signatureOutput;
    }
    if (
      command === "powershell.exe" &&
      args[args.length - 1]?.includes("X509Certificate2Collection")
    ) {
      if (certificateFailure) throw certificateFailure;
      return JSON.stringify({ thumbprints: certificateThumbprints });
    }
    throw new Error("Unexpected signing command");
  };
  return { calls, execute };
}


describe("desktop release build plans", () => {
  it("rejects release arguments that could enable test features", () => {
    expect(assertReleaseArguments([])).toBeUndefined();
    expect(() => assertReleaseArguments(["--features", "e2e"])).toThrow("production bundles do not enable e2e");
  });


  it("stops a Windows release plan when any build step fails", () => {
    let calls = 0;
    expect(() => buildWindowsDesktop({
      platform: "linux",
      run: () => ({ status: calls++ === 1 ? 1 : 0, error: undefined }),
    })).toThrow("Windows desktop build step failed (exit 1)");
    expect(calls).toBe(2);
  });
});

describe("signed Windows release preflight", () => {
  function releaseFixture() {
    const root = temporaryDirectory("clipboard-windows-release-");
    const targetDir = join(root, "cargo-target");
    const version = "0.13.0";
    const firefoxId = "clipboard-manager@example.org";
    const extensionIds = {
      chrome: "a".repeat(32),
      edge: "b".repeat(32),
      firefox: firefoxId,
    };
    const dirs = [
      join(root, "src-bex"),
      join(root, "dist", "native-host"),
      join(root, "dist", "win-helper"),
      join(targetDir, "x86_64-pc-windows-msvc", "release", "bundle", "nsis"),
      join(targetDir, "x86_64-pc-windows-msvc", "release"),
    ];
    for (const directory of dirs) mkdirSync(directory, { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(root, "src-bex", "manifest.json"), JSON.stringify({
      firefox: { browser_specific_settings: { gecko: { id: firefoxId } } },
    }));
    writeFileSync(join(root, "dist", "native-host", "clipboard-manager-host.exe"), "native host");
    writeFileSync(join(root, "dist", "native-host", "extension-ids.json"), JSON.stringify(extensionIds));
    writeFileSync(join(root, "dist", "win-helper", "clipboard-win-helper.exe"), "Windows helper");
    writeFileSync(join(targetDir, "x86_64-pc-windows-msvc", "release", "ClipBoard Manager.exe"), "Tauri app");
    writeFileSync(expectedInstallerPath({ root, targetDir, version }), "NSIS installer");
    const certificateFile = join(root, "release.pfx");
    writeFileSync(certificateFile, "test certificate fixture");
    const env = {
      CLIPBOARD_CHROME_EXTENSION_ID: extensionIds.chrome,
      CLIPBOARD_EDGE_EXTENSION_ID: extensionIds.edge,
      CARGO_TARGET_DIR: targetDir,
      WIN_CSC_FILE: certificateFile,
      WIN_CSC_KEY_PASSWORD: "fixture-password",
    };
    return { root, targetDir, extensionIds, env, certificateFile };
  }

  it("requires Windows, published browser IDs, and an existing signing certificate", () => {
    const fixture = releaseFixture();
    expect(() => validateReleaseEnvironment({}, "linux", fixture.root)).toThrow("must be built and verified on Windows");
    expect(() => validateReleaseEnvironment({
      CLIPBOARD_CHROME_EXTENSION_ID: "invalid",
      CLIPBOARD_EDGE_EXTENSION_ID: "b".repeat(32),
      WIN_CSC_KEY_PASSWORD: "fixture-password",
    }, "win32", fixture.root)).toThrow("CLIPBOARD_CHROME_EXTENSION_ID must be 32 lowercase letters a through p");
    expect(() => validateReleaseEnvironment({
      ...fixture.env,
      WIN_CSC_FILE: "missing.pfx",
    }, "win32", fixture.root)).toThrow("WIN_CSC_FILE does not name a file");
  });

  it("checks the signer leaf for the current packaged Windows executables", () => {
    const fixture = releaseFixture();
    const expectedExecutables = [
      join(fixture.root, "dist", "native-host", "clipboard-manager-host.exe"),
      join(fixture.root, "dist", "win-helper", "clipboard-win-helper.exe"),
      join(fixture.targetDir, "x86_64-pc-windows-msvc", "release", "ClipBoard Manager.exe"),
      expectedInstallerPath({
        root: fixture.root,
        targetDir: fixture.targetDir,
        version: "0.13.0",
      }),
    ];
    const executor = createSigningExecutor();
    const release = runTauriWindowsRelease({
      env: fixture.env,
      platform: "win32",
      root: fixture.root,
      build: () => {},
      execute: executor.execute,
    });

    expect(release.verified.map(({ path }) => path)).toEqual(expectedExecutables);
    expect(release.verified.map(({ signerThumbprints }) => signerThumbprints)).toEqual(
      expectedExecutables.map(() => [signerThumbprint]),
    );
  });

  it.each(["chrome", "edge", "firefox"] as const)(
    "rejects a packaged %s extension ID that differs from release configuration",
    (browser) => {
      const fixture = releaseFixture();
      const idsPath = join(fixture.root, "dist", "native-host", "extension-ids.json");
      expect(() =>
        validatePackagedExtensionIds(idsPath, {
          ...fixture.extensionIds,
          [browser]: "stale-extension-id",
        }),
      ).toThrow(`Packaged native-host ${browser} extension ID does not match the release input`);
    },
  );

  it("rejects an unsigned or invalid artifact when SignTool does not verify it", () => {
    const fixture = releaseFixture();
    const executable = join(fixture.root, "dist", "native-host", "clipboard-manager-host.exe");
    const executor = createSigningExecutor({
      signatureFailure: new Error("unsigned fixture"),
    });
    expect(() =>
      verifyAuthenticodeSignature(
        executable,
        fixture.certificateFile,
        "fixture-password",
        executor.execute,
      ),
    ).toThrow(`Could not read the Authenticode signature for ${executable}`);
  });

  it("uses every SignTool signature leaf and excludes roots and timestamp certificates", () => {
    const fixture = releaseFixture();
    const executable = join(fixture.root, "fixture.exe");
    const password = "fixture $password";
    const executor = createSigningExecutor({
      signatureOutput: authenticodeSignature(),
      certificateThumbprints: [signerThumbprint],
    });

    const signingEnv = {
      ...fixture.env,
      WIN_CSC_KEY_PASSWORD: password,
      CLIPBOARD_RELEASE_PREFLIGHT_PFX_PASSWORD: password,
    };
    expect(
      verifyAuthenticodeSignature(
        executable,
        fixture.certificateFile,
        password,
        executor.execute,
        signingEnv,
      ),
    ).toEqual({ path: executable, signerThumbprints: [signerThumbprint] });
    expect(executor.calls[0]).toMatchObject({
      command: "signtool.exe",
      args: ["verify", "/pa", "/all", "/v", executable],
    });
    expect(executor.calls[0]?.args.join(" ")).not.toContain(password);
    expect(executor.calls[0]?.env?.WIN_CSC_KEY_PASSWORD).toBeUndefined();
    expect(executor.calls[0]?.env?.CLIPBOARD_RELEASE_PREFLIGHT_PFX_PASSWORD).toBeUndefined();
    expect(executor.calls[0]?.env?.CLIPBOARD_CERTIFICATE_PASSWORD).toBeUndefined();
    expect(executor.calls[1]?.args.join(" ")).not.toContain(password);
    expect(executor.calls[1]?.env?.WIN_CSC_KEY_PASSWORD).toBeUndefined();
    expect(executor.calls[1]?.env?.CLIPBOARD_RELEASE_PREFLIGHT_PFX_PASSWORD).toBeUndefined();
    expect(executor.calls[1]?.env?.CLIPBOARD_CERTIFICATE_PASSWORD).toBe(password);
  });

  it("rejects any embedded signature whose signer leaf is outside the PFX", () => {
    const fixture = releaseFixture();
    const executor = createSigningExecutor({
      signatureOutput: [
        authenticodeSignature(signerThumbprint, 0),
        authenticodeSignature(otherSignerThumbprint, 1),
      ].join("\r\n"),
      certificateThumbprints: [signerThumbprint],
    });

    expect(() =>
      verifyAuthenticodeSignature(
        join(fixture.root, "dual-signed.exe"),
        fixture.certificateFile,
        "fixture-password",
        executor.execute,
      ),
    ).toThrow(/Authenticode signer does not match WIN_CSC_FILE/);
  });

  it("rejects success without a complete embedded signer leaf", () => {
    const fixture = releaseFixture();
    const executor = createSigningExecutor({
      signatureOutput: authenticodeSignature("1234"),
    });

    expect(() =>
      verifyAuthenticodeSignature(
        join(fixture.root, "malformed.exe"),
        fixture.certificateFile,
        "fixture-password",
        executor.execute,
      ),
    ).toThrow(/complete signer thumbprint/);
  });

  it("rejects an unreadable PFX without exposing its password", () => {
    const fixture = releaseFixture();
    const password = "private $release password";
    const executor = createSigningExecutor({
      certificateFailure: new Error(`PFX decryption failed: ${password}`),
    });
    let message = "";
    try {
      verifyAuthenticodeSignature(
        join(fixture.root, "fixture.exe"),
        fixture.certificateFile,
        password,
        executor.execute,
        { ...fixture.env, WIN_CSC_KEY_PASSWORD: password },
      );
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe("PowerShell could not read the WIN_CSC_FILE signing certificate");
    expect(message).not.toContain(password);
  });

  it("rejects a PFX without a readable leaf certificate", () => {
    const fixture = releaseFixture();
    const executor = createSigningExecutor({ certificateThumbprints: [] });
    expect(() =>
      verifyAuthenticodeSignature(
        join(fixture.root, "fixture.exe"),
        fixture.certificateFile,
        "fixture-password",
        executor.execute,
      ),
    ).toThrow("WIN_CSC_FILE contains no readable end-entity certificate");
  });


  it("does not pretend to sign unsigned local artifacts or accept partial signing credentials", () => {
    const root = temporaryDirectory("clipboard-signing-");
    const executable = join(root, "fixture.exe");
    const certificate = join(root, "release.pfx");
    writeFileSync(executable, "binary fixture");
    writeFileSync(certificate, "certificate fixture");

    expect(signingConfiguration({})).toBeNull();
    expect(signWindowsExecutable(executable, { env: {}, platform: "linux" })).toEqual({ path: executable, signed: false });
    expect(() => signingConfiguration({ WIN_CSC_FILE: certificate })).toThrow("Set both WIN_CSC_FILE and WIN_CSC_KEY_PASSWORD");
    expect(() => signWindowsExecutable(executable, {
      env: { WIN_CSC_FILE: certificate, WIN_CSC_KEY_PASSWORD: "fixture-password" },
      platform: "linux",
    })).toThrow("requires Windows SignTool");
  });
});
