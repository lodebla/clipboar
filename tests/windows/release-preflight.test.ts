import { X509Certificate } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  findPackagedExecutables,
  runReleasePackaging,
  readAuthenticodeSignature,
  readWindowsExecutableSignature,
  verifyAuthenticodeSignatures,
  validateReleaseEnvironment,
  validateFirefoxManifest,
} from "../../scripts/release-preflight.mjs";
import type {
  SigningToolExecutor,
  ReleaseEnvironment,
} from "../../scripts/release-preflight.mjs";

const chromeId = "a".repeat(32);
const edgeId = "b".repeat(32);
const firefoxId = "clipboard-manager@lorenzo.dev";
const packageVersion = JSON.parse(
  readFileSync(join(process.cwd(), "package.json"), "utf8"),
).version;

interface UnpackedArtifactsFixture {
  includeApp?: boolean;
  includeNativeHost?: boolean;
  includeExtensionIds?: boolean;
  includeWinHelper?: boolean;
  extensionIds?: Record<string, string>;
}

function makeReleaseEnv(certificatePath: string): ReleaseEnvironment {
  return {
    CLIPBOARD_CHROME_EXTENSION_ID: chromeId,
    CLIPBOARD_EDGE_EXTENSION_ID: edgeId,
    WIN_CSC_FILE: certificatePath,
    WIN_CSC_KEY_PASSWORD: "test-password",
  };
}

function writeUnpackedArtifacts(
  outputDir: string,
  fixture: UnpackedArtifactsFixture = {},
): void {
  const unpackedDir = join(outputDir, "win-unpacked");
  const nativeHostDir = join(unpackedDir, "resources", "native-host");
  mkdirSync(nativeHostDir, { recursive: true });
  const helperDir = join(unpackedDir, "resources", "win-helper");
  mkdirSync(helperDir, { recursive: true });

  if (fixture.includeApp !== false) {
    writeFileSync(join(unpackedDir, "ClipBoard Manager.exe"), "app fixture");
  }
  if (fixture.includeNativeHost !== false) {
    writeFileSync(
      join(nativeHostDir, "clipboard-manager-host.exe"),
      "native host fixture",
    );
  }
  if (fixture.includeWinHelper !== false) {
    writeFileSync(join(helperDir, "clipboard-win-helper.exe"), "Windows helper fixture");
  }
  if (fixture.includeExtensionIds !== false) {
    const extensionIds = fixture.extensionIds ?? {
      chrome: chromeId,
      edge: edgeId,
      firefox: firefoxId,
    };
    writeFileSync(
      join(nativeHostDir, "extension-ids.json"),
      JSON.stringify(extensionIds),
    );
  }
}

function expectReleaseLayoutRejected(
  fixture: UnpackedArtifactsFixture,
  expectedError: RegExp,
): void {
  const root = mkdtempSync(join(tmpdir(), "clipboard-release-layout-"));
  const certificatePath = join(root, "signing.pfx");
  const outputDir = join(root, "Packaged");
  const setupPath = join(
    outputDir,
    `ClipBoard Manager Setup ${packageVersion}.exe`,
  );
  const readAuthenticode = vi.fn(() => ({
    status: "Valid",
    signerSubject: "CN=test",
    signerThumbprint: "AABBCCDD",
    certificateThumbprints: ["AABBCCDD"],
  }));
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(certificatePath, "test certificate fixture");

  try {
    expect(() =>
      runReleasePackaging({
        env: makeReleaseEnv(certificatePath),
        platform: "win32",
        build: () => {
          writeFileSync(setupPath, "current setup fixture");
          writeUnpackedArtifacts(outputDir, fixture);
        },
        outputDir,
        readAuthenticode,
      }),
    ).toThrow(expectedError);
    expect(readAuthenticode).not.toHaveBeenCalled();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Windows release preflight", () => {
  const leafCertificate = `-----BEGIN CERTIFICATE-----
MIIBcjCCARigAwIBAgIJN0Je1FtsAwgQMAoGCCqGSM49BAMCMCYxJDAiBgNVBAMT
G0NsaXBCb2FyZCByZWxlYXNlIHRlc3QgbGVhZjAeFw0yNjAxMDEwMDAwMDBaFw0z
NjAxMDEwMDAwMDBaMCYxJDAiBgNVBAMTG0NsaXBCb2FyZCByZWxlYXNlIHRlc3Qg
bGVhZjBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABJAILaMlwkaY4HRprBOJQnyv
xF6Qz3j3gNXX1dDu4BGbh3Ua58OqtqcUtWvwoGXLDcppCrGmMRq45ETxg+6kdpaj
LzAtMAkGA1UdEwQCMAAwCwYDVR0PBAQDAgeAMBMGA1UdJQQMMAoGCCsGAQUFBwMD
MAoGCCqGSM49BAMCA0gAMEUCIQCtTp2JNncn1x3nPiQyrALc4pRbzJGjaUmhJw1f
yVngDgIgFN2StVDa59NuhcNqIv0tZiKqjOvALnHSoW8mkYZq72k=
-----END CERTIFICATE-----`;
  const leafThumbprint = new X509Certificate(leafCertificate).fingerprint.replaceAll(":", "");
  const rootThumbprint = "11".repeat(20);
  const timestampThumbprint = "22".repeat(20);
  const verificationOutput = (thumbprint = leafThumbprint, index = 0) => [
    `Signature Index: ${index} (${index === 0 ? "Primary" : "Secondary"} Signature)`,
    "Signing Certificate Chain:",
    "    Issued to: Root CA",
    `    SHA1 hash: ${rootThumbprint}`,
    "        Issued to: ClipBoard release test leaf",
    `        SHA1 hash: ${thumbprint}`,
    "The signature is timestamped: Thu Oct 29 00:00:00 2026",
    "Timestamp Verified by:",
    "    Issued to: Timestamp authority",
    `    SHA1 hash: ${timestampThumbprint}`,
    "Successfully verified: setup.exe",
  ].join("\r\n");

  it("verifies every embedded signature and passes the PFX password only to OpenSSL's environment", () => {
    const password = "test $password ' value";
    const calls: Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const fakeExec: SigningToolExecutor = (file, args, options) => {
      calls.push({ file, args, env: options.env });
      return args[0] === "verify" ? verificationOutput() : leafCertificate;
    };
    expect(readAuthenticodeSignature("setup.exe", "signing.pfx", password, fakeExec)).toMatchObject({
      status: "Valid",
      signerThumbprint: leafThumbprint,
      signerThumbprints: [leafThumbprint],
      certificateThumbprints: [leafThumbprint],
    });
    expect(calls[0]!.args).toEqual(["verify", "/pa", "/all", "/v", "setup.exe"]);
    expect(calls[1]!.args).toEqual(["pkcs12", "-in", "signing.pfx", "-clcerts", "-nokeys", "-passin", "env:CLIPBOARD_RELEASE_PREFLIGHT_PFX_PASSWORD"]);
    expect(calls.flatMap(({ args }) => args).join(" ")).not.toContain(password);
    expect(calls[0]!.env?.CLIPBOARD_RELEASE_PREFLIGHT_PFX_PASSWORD).toBeUndefined();
    expect(calls[1]!.env?.CLIPBOARD_RELEASE_PREFLIGHT_PFX_PASSWORD).toBe(password);
  });

  it("does not confuse signing-chain or timestamp certificates with the signer", () => {
    const fakeExec: SigningToolExecutor = () => verificationOutput();
    const signature = readWindowsExecutableSignature("helper.exe", fakeExec);
    expect(signature.signerThumbprint).toBe(leafThumbprint);
    expect(() => verifyAuthenticodeSignatures(["helper.exe"], () => ({
      ...signature, certificateThumbprints: [rootThumbprint, timestampThumbprint],
    }), "signing.pfx", "password")).toThrow(/does not match/);
  });

  it("checks every leaf of a dual-signed executable against the configured PFX", () => {
    const otherSigner = "33".repeat(20);
    const fakeExec: SigningToolExecutor = () => `${verificationOutput()}\r\n${verificationOutput(otherSigner, 1)}`;
    const signature = readWindowsExecutableSignature("helper.exe", fakeExec);
    expect(signature.signerThumbprints).toEqual([leafThumbprint, otherSigner]);
    expect(() => verifyAuthenticodeSignatures(["helper.exe"], () => ({
      ...signature, certificateThumbprints: [leafThumbprint],
    }), "signing.pfx", "password")).toThrow(/does not match/);
  });

  it("fails closed when SignTool rejects an unsigned or invalid executable", () => {
    const fakeExec: SigningToolExecutor = () => { throw Object.assign(new Error("verification failed"), { status: 1 }); };
    expect(readWindowsExecutableSignature("helper.exe", fakeExec).status).not.toBe("Valid");
  });

  it("does not accept success without a complete, readable leaf thumbprint", () => {
    const fakeExec: SigningToolExecutor = () => verificationOutput().replace(leafThumbprint, "1234");
    expect(() => readWindowsExecutableSignature("helper.exe", fakeExec)).toThrow(/signer|thumbprint/i);
  });

  it("does not accept a PFX that contains no end-entity certificate", () => {
    const fakeExec: SigningToolExecutor = (_file, args) => args[0] === "verify" ? verificationOutput() : "";
    expect(() => readAuthenticodeSignature("helper.exe", "signing.pfx", "password", fakeExec)).toThrow(/end-entity certificate/);
  });

  it("does not reveal the PFX password if certificate extraction fails", () => {
    const password = "secret $password";
    const fakeExec: SigningToolExecutor = (_file, args) => {
      if (args[0] === "verify") return verificationOutput();
      throw new Error(`OpenSSL failure ${password}`);
    };
    let message = "";
    try { readAuthenticodeSignature("helper.exe", "signing.pfx", password, fakeExec); }
    catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/OpenSSL/);
    expect(message).not.toContain(password);
  });
  it("rejects a missing or malformed Firefox gecko add-on ID", () => {
    expect(
      validateFirefoxManifest({
        firefox: {
          browser_specific_settings: {
            gecko: { id: "clipboard-manager@lorenzo.dev" },
          },
        },
      }),
    ).toBe("clipboard-manager@lorenzo.dev");
    expect(() => validateFirefoxManifest({})).toThrow(/Firefox.*ID/);
    expect(() =>
      validateFirefoxManifest({
        firefox: {
          browser_specific_settings: { gecko: { id: "not an add-on id" } },
        },
      }),
    ).toThrow(/valid.*Firefox.*ID/);
  });

  it.each([
    "@.",
    "clipboard-manager@.",
    "clipboard-manager@.example.com",
    "clipboard-manager@example..com",
    "clipboard-manager@-example.com",
    "clipboard-manager@example-.com",
    "clipboard-manager@localhost",
    ".clipboard-manager@example.com",
    "clipboard..manager@example.com",
    "clipboard-manager@@example.com",
  ])("rejects malformed Firefox email-style ID %s", (id) => {
    expect(() =>
      validateFirefoxManifest({
        firefox: { browser_specific_settings: { gecko: { id } } },
      }),
    ).toThrow(/valid.*Firefox.*ID/);
  });

  it("rejects missing or invalid extension IDs and signing inputs", () => {
    expect(() => validateReleaseEnvironment({})).toThrow(
      /CLIPBOARD_CHROME_EXTENSION_ID.*CLIPBOARD_EDGE_EXTENSION_ID.*WIN_CSC_FILE.*WIN_CSC_KEY_PASSWORD/s,
    );

    const root = mkdtempSync(join(tmpdir(), "clipboard-release-preflight-"));
    try {
      const certificatePath = join(root, "signing.pfx");
      writeFileSync(certificatePath, "test certificate fixture");
      expect(() =>
        validateReleaseEnvironment({
          ...makeReleaseEnv(certificatePath),
          CLIPBOARD_CHROME_EXTENSION_ID: "invalid-extension-id",
        }),
      ).toThrow(/CLIPBOARD_CHROME_EXTENSION_ID.*32-character/s);
      expect(() =>
        validateReleaseEnvironment({
          ...makeReleaseEnv(join(root, "missing.pfx")),
        }),
      ).toThrow(/WIN_CSC_FILE.*does not exist/s);
      expect(() =>
        validateReleaseEnvironment({
          ...makeReleaseEnv(certificatePath),
          WIN_CSC_KEY_PASSWORD: "   ",
        }),
      ).toThrow(/WIN_CSC_KEY_PASSWORD.*non-empty/s);
      expect(
        validateReleaseEnvironment(makeReleaseEnv(certificatePath)),
      ).toEqual({
        chromeExtensionId: chromeId,
        edgeExtensionId: edgeId,
        certificateFile: certificatePath,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails before launching the build when release inputs are missing", () => {
    const build = vi.fn();
    expect(() =>
      runReleasePackaging({
        env: {},
        platform: "win32",
        build,
        outputDir: "unused",
        readAuthenticode: vi.fn(),
      }),
    ).toThrow(/CLIPBOARD_CHROME_EXTENSION_ID/);
    expect(build).not.toHaveBeenCalled();
  });

  it("discovers installer executables recursively and rejects an empty output", () => {
    const root = mkdtempSync(join(tmpdir(), "clipboard-release-output-"));
    try {
      expect(findPackagedExecutables(root)).toEqual([]);
      const nested = join(root, "windows");
      mkdirSync(nested);
      writeFileSync(join(nested, "ClipBoard Manager Setup.exe"), "fixture");
      writeFileSync(join(nested, "latest.yml"), "fixture");
      expect(findPackagedExecutables(root)).toEqual([
        join(nested, "ClipBoard Manager Setup.exe"),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each<[string, UnpackedArtifactsFixture, RegExp]>([
    [
      "the desktop executable is missing",
      { includeApp: false },
      /ClipBoard Manager\.exe/,
    ],
    [
      "the bundled native host executable is missing",
      { includeNativeHost: false },
      /clipboard-manager-host\.exe/,
    ],
    [
      "the bundled Windows helper executable is missing",
      { includeWinHelper: false },
      /clipboard-win-helper\.exe/,
    ],
    [
      "the bundled extension IDs file is missing",
      { includeExtensionIds: false },
      /extension-ids\.json/,
    ],
    [
      "the Chrome ID differs from release configuration",
      {
        extensionIds: {
          chrome: "c".repeat(32),
          edge: edgeId,
          firefox: firefoxId,
        },
      },
      /chrome.*does not match/i,
    ],
    [
      "the Edge ID differs from release configuration",
      {
        extensionIds: {
          chrome: chromeId,
          edge: "d".repeat(32),
          firefox: firefoxId,
        },
      },
      /edge.*does not match/i,
    ],
    [
      "the Firefox ID differs from the manifest",
      {
        extensionIds: {
          chrome: chromeId,
          edge: edgeId,
          firefox: "different-addon@example.org",
        },
      },
      /firefox.*does not match/i,
    ],
  ])("rejects a release package when %s", (_case, fixture, expectedError) => {
    expectReleaseLayoutRejected(fixture, expectedError);
  });

  it("requires this version's root-level setup installer, not only a changed unpacked app", () => {
    const root = mkdtempSync(
      join(tmpdir(), "clipboard-release-unpacked-only-"),
    );
    const certificatePath = join(root, "signing.pfx");
    const outputDir = join(root, "Packaged");
    const unpackedDir = join(outputDir, "win-unpacked");
    const unpackedApp = join(unpackedDir, "ClipBoard Manager.exe");
    const expectedSetupName = `ClipBoard Manager Setup ${packageVersion}.exe`;
    const expectedSetup = join(outputDir, expectedSetupName);
    mkdirSync(unpackedDir, { recursive: true });
    writeFileSync(certificatePath, "test certificate fixture");
    const readAuthenticode = vi.fn(() => ({
      status: "Valid",
      signerSubject: "CN=test",
    }));

    try {
      expect(() =>
        runReleasePackaging({
          env: makeReleaseEnv(certificatePath),
          platform: "win32",
          build: () =>
            writeFileSync(unpackedApp, "updated unpacked executable"),
          outputDir,
          readAuthenticode,
        }),
      ).toThrow(expectedSetupName);
      expect(readAuthenticode).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("does not treat a timestamp-only touch as a new signed setup installer", () => {
    const root = mkdtempSync(join(tmpdir(), "clipboard-release-touched-"));
    const certificatePath = join(root, "signing.pfx");
    const outputDir = join(root, "Packaged");
    const expectedSetup = join(
      outputDir,
      `ClipBoard Manager Setup ${packageVersion}.exe`,
    );
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(certificatePath, "test certificate fixture");
    writeFileSync(expectedSetup, "unchanged previous signed installer");
    const readAuthenticode = vi.fn(() => ({
      status: "Valid",
      signerSubject: "CN=old",
    }));

    try {
      expect(() =>
        runReleasePackaging({
          env: makeReleaseEnv(certificatePath),
          platform: "win32",
          build: () =>
            utimesSync(
              expectedSetup,
              new Date(),
              new Date(Date.now() + 10_000),
            ),
          outputDir,
          readAuthenticode,
        }),
      ).toThrow(/did not produce.*new or updated/i);
      expect(readAuthenticode).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a valid signature made by a certificate outside the configured PFX", () => {
    const root = mkdtempSync(join(tmpdir(), "clipboard-release-wrong-signer-"));
    const certificatePath = join(root, "signing.pfx");
    const outputDir = join(root, "Packaged");
    const setupPath = join(
      outputDir,
      `ClipBoard Manager Setup ${packageVersion}.exe`,
    );
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(certificatePath, "test certificate fixture");
    const readAuthenticode = vi.fn(() => ({
      status: "Valid",
      signerSubject: "CN=another certificate",
      signerThumbprint: "AABBCCDD",
      certificateThumbprints: ["11223344"],
    }));

    try {
      expect(() =>
        runReleasePackaging({
          env: makeReleaseEnv(certificatePath),
          platform: "win32",
          build: () => {
            writeFileSync(setupPath, "new setup artifact");
            writeUnpackedArtifacts(outputDir);
          },
          outputDir,
          readAuthenticode,
        }),
      ).toThrow(/signer.*does not match.*WIN_CSC_FILE/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("does not accept a stale signed installer when the build produces no new artifact", () => {
    const root = mkdtempSync(join(tmpdir(), "clipboard-release-stale-"));
    const certificatePath = join(root, "signing.pfx");
    const staleInstaller = join(
      root,
      `ClipBoard Manager Setup ${packageVersion}.exe`,
    );
    writeFileSync(certificatePath, "test certificate fixture");
    writeFileSync(staleInstaller, "previous release");
    const readAuthenticode = vi.fn(() => ({
      status: "Valid",
      signerSubject: "CN=old",
    }));
    try {
      expect(() =>
        runReleasePackaging({
          env: makeReleaseEnv(certificatePath),
          platform: "win32",
          build: vi.fn(),
          outputDir: root,
          readAuthenticode,
        }),
      ).toThrow(/new or updated.*installer/i);
      expect(readAuthenticode).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("verifies the current setup and every unpacked executable, ignoring older root installers", () => {
    const root = mkdtempSync(join(tmpdir(), "clipboard-release-signature-"));
    const certificatePath = join(root, "signing.pfx");
    const outputDir = join(root, "Packaged");
    const unpackedDir = join(outputDir, "win-unpacked");
    const unchangedUnpackedExe = join(
      unpackedDir,
      "resources",
      "native-host.exe",
    );
    const bundledNativeHost = join(
      unpackedDir,
      "resources",
      "native-host",
      "clipboard-manager-host.exe",
    );
    const bundledWinHelper = join(unpackedDir, "resources", "win-helper", "clipboard-win-helper.exe");
    const setupPath = join(
      outputDir,
      `ClipBoard Manager Setup ${packageVersion}.exe`,
    );
    const oldSetupPath = join(outputDir, "ClipBoard Manager Setup 0.0.0.exe");
    const unpackedApp = join(unpackedDir, "ClipBoard Manager.exe");
    mkdirSync(join(unpackedDir, "resources"), { recursive: true });
    writeFileSync(certificatePath, "test certificate fixture");
    writeFileSync(unchangedUnpackedExe, "unchanged previous native host");
    writeFileSync(oldSetupPath, "older root setup installer");
    const env = makeReleaseEnv(certificatePath);
    const build = vi.fn(() => {
      writeFileSync(setupPath, "current setup");
      writeUnpackedArtifacts(outputDir);
      writeFileSync(unpackedApp, "current app");
      writeFileSync(oldSetupPath, "unexpectedly updated old root setup");
    });
    const readAuthenticode = vi.fn((path: string) => ({
      status: "Valid",
      signerSubject: `CN=${path}`,
      signerThumbprint: "AABBCCDD",
      certificateThumbprints: ["AABBCCDD"],
    }));

    try {
      const verified = runReleasePackaging({
        env,
        platform: "win32",
        build,
        outputDir,
        readAuthenticode,
      });
      const expectedPaths = [
        setupPath,
        unpackedApp,
        unchangedUnpackedExe,
        bundledNativeHost,
        bundledWinHelper,
      ].sort((left, right) => left.localeCompare(right));
      expect(build).toHaveBeenCalledOnce();
      expect(readAuthenticode.mock.calls.map(([path]) => path)).toEqual(
        expectedPaths,
      );
      expect(verified.map(({ path }) => path)).toEqual(expectedPaths);

      writeFileSync(setupPath, "previous setup with a different size");
      writeFileSync(unpackedApp, "previous app with a different size");
      const invalidSignature = vi.fn((path: string) => ({
        status: path === setupPath ? "Valid" : "NotSigned",
        signerSubject: null,
        signerThumbprint: "AABBCCDD",
        certificateThumbprints: ["AABBCCDD"],
      }));
      expect(() =>
        runReleasePackaging({
          env,
          platform: "win32",
          build: () => {
            writeFileSync(
              setupPath,
              "new setup artifact with a different size",
            );
            writeFileSync(
              unpackedApp,
              "new unpacked app with a different size",
            );
          },
          outputDir,
          readAuthenticode: invalidSignature,
        }),
      ).toThrow(/ClipBoard Manager\.exe.*NotSigned/s);
      expect(invalidSignature.mock.calls.map(([path]) => path)).toEqual(
        expectedPaths,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
