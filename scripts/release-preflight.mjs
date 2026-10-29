#!/usr/bin/env node
/**
 * Build and verify a signed Windows release installer.
 *
 * Usage: npm run build:electron:release
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUTPUT_DIR = join(ROOT, "dist", "electron", "Packaged");
const PACKAGE_VERSION = JSON.parse(
  readFileSync(join(ROOT, "package.json"), "utf8"),
).version;
const EXPECTED_SETUP_INSTALLER = `ClipBoard Manager Setup ${PACKAGE_VERSION}.exe`;
const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const FIREFOX_GUID_PATTERN =
  /^\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}$/;

function isValidFirefoxEmailId(id) {
  if (id.length > 80 || id.trim() !== id) return false;

  const [localPart, domain, ...extraParts] = id.split("@");
  if (extraParts.length > 0 || !localPart || localPart.length > 64 || !domain) {
    return false;
  }

  const localSegments = localPart.split(".");
  if (localSegments.some((segment) => !/^[a-zA-Z0-9_-]+$/.test(segment))) {
    return false;
  }

  const domainLabels = domain.split(".");
  return (
    domainLabels.length >= 2 &&
    domainLabels.every(
      (label) =>
        label.length <= 63 &&
        /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label),
    )
  );
}

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Checks all required release inputs without echoing signing secrets. */
export function validateReleaseEnvironment(env = process.env) {
  const problems = [];
  const chromeExtensionId = env.CLIPBOARD_CHROME_EXTENSION_ID?.trim() ?? "";
  const edgeExtensionId = env.CLIPBOARD_EDGE_EXTENSION_ID?.trim() ?? "";
  const certificateFile = env.WIN_CSC_FILE?.trim() ?? "";
  const certificatePassword = env.WIN_CSC_KEY_PASSWORD ?? "";

  if (!EXTENSION_ID_PATTERN.test(chromeExtensionId)) {
    problems.push(
      "CLIPBOARD_CHROME_EXTENSION_ID must be a 32-character extension ID containing only letters a through p",
    );
  }
  if (!EXTENSION_ID_PATTERN.test(edgeExtensionId)) {
    problems.push(
      "CLIPBOARD_EDGE_EXTENSION_ID must be a 32-character extension ID containing only letters a through p",
    );
  }
  if (!certificateFile) {
    problems.push("WIN_CSC_FILE must point to a PFX signing certificate file");
  } else if (!isRegularFile(certificateFile)) {
    problems.push(
      `WIN_CSC_FILE does not exist or is not a file: ${certificateFile}`,
    );
  }
  if (!certificatePassword.trim()) {
    problems.push("WIN_CSC_KEY_PASSWORD must be non-empty");
  }

  if (problems.length) {
    throw new Error(
      `Windows release preflight failed:\n- ${problems.join("\n- ")}`,
    );
  }

  return { chromeExtensionId, edgeExtensionId, certificateFile };
}

/** Validates the Firefox add-on ID required for native-host registration. */
export function validateFirefoxManifest(manifest) {
  const id = manifest?.firefox?.browser_specific_settings?.gecko?.id;
  const validEmail = typeof id === "string" && isValidFirefoxEmailId(id);
  const validGuid = typeof id === "string" && FIREFOX_GUID_PATTERN.test(id);
  if (!validEmail && !validGuid) {
    throw new Error(
      "src-bex/manifest.json must define a valid Firefox add-on ID at firefox.browser_specific_settings.gecko.id",
    );
  }
  return id;
}

function readFirefoxExtensionId(
  manifestPath = join(ROOT, "src-bex", "manifest.json"),
) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read src-bex/manifest.json: ${error.message ?? error}`,
    );
  }
  return validateFirefoxManifest(manifest);
}

/** Returns every .exe in the configured electron-builder output directory. */
export function findPackagedExecutables(outputDir) {
  let entries;
  try {
    entries = readdirSync(outputDir, { withFileTypes: true });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return [];
    throw error;
  }

  const executables = [];
  for (const entry of entries) {
    const entryPath = join(outputDir, entry.name);
    if (entry.isDirectory()) {
      executables.push(...findPackagedExecutables(entryPath));
    } else if (entry.isFile() && /\.exe$/i.test(entry.name)) {
      executables.push(entryPath);
    }
  }
  return executables.sort((left, right) => left.localeCompare(right));
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/** Checks each generated executable, including the setup installer, with Authenticode. */
function normalizeThumbprint(value) {
  return typeof value === "string"
    ? value.replace(/\s/g, "").toUpperCase()
    : "";
}

/** Checks each changed executable and matches its signer to the configured PFX. */
export function verifyAuthenticodeSignatures(
  installers,
  readAuthenticode,
  certificateFile,
  certificatePassword,
) {
  if (installers.length === 0) {
    throw new Error(
      "No Windows installer .exe files were produced in dist/electron/Packaged",
    );
  }

  const verified = [];
  const failures = [];
  for (const installer of installers) {
    try {
      const signature = readAuthenticode(
        installer,
        certificateFile,
        certificatePassword,
      );
      if (signature.status !== "Valid") {
        const detail = signature.statusMessage
          ? `: ${signature.statusMessage}`
          : "";
        failures.push(
          `${installer}: Authenticode status ${signature.status}${detail}`,
        );
        continue;
      }

      const signerThumbprints = Array.isArray(signature.signerThumbprints)
        ? signature.signerThumbprints.map(normalizeThumbprint)
        : [normalizeThumbprint(signature.signerThumbprint)];
      const pfxThumbprints = Array.isArray(signature.certificateThumbprints)
        ? signature.certificateThumbprints.map(normalizeThumbprint)
        : [];
      if (signerThumbprints.length === 0 ||
          signerThumbprints.some((thumbprint) => !thumbprint || !pfxThumbprints.includes(thumbprint))) {
        failures.push(
          `${installer}: Authenticode signer does not match WIN_CSC_FILE`,
        );
        continue;
      }
      verified.push({
        path: installer,
        signerSubject: signature.signerSubject ?? null,
      });
    } catch (error) {
      failures.push(
        `${installer}: could not read Authenticode signature (${error.message ?? error})`,
      );
    }
  }

  if (failures.length) {
    throw new Error(
      `Windows release signature verification failed:\n- ${failures.join("\n- ")}`,
    );
  }
  return verified;
}
/** Verify all embedded signatures with the Windows SDK's SignTool. */
export function readWindowsExecutableSignature(installer, execute = execFileSync) {
  const env = { ...process.env };
  delete env.CLIPBOARD_RELEASE_PREFLIGHT_PFX_PASSWORD;
  let output;
  try {
    output = execute("signtool.exe", ["verify", "/pa", "/all", "/v", installer], {
      encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024, env,
    });
  } catch {
    return { status: "Invalid", statusMessage: "SignTool verification failed" };
  }

  const signerThumbprints = [];
  let signerSubject = null;
  // SignTool prints each signing chain root-first, ending at its leaf. Do not
  // mistake the root or the separate timestamp chain for the executable signer.
  for (const signature of output.split(/^\s*Signature Index:/m).slice(1)) {
    const chain = signature.split(/^[ \t]*Signing Certificate Chain:[ \t]*\r?$/m)[1]
      ?.split(/^[ \t]*(?:The signature is timestamped:|Timestamp Verified by:|Successfully verified:)/m)[0];
    if (!chain) throw new Error("SignTool did not report a signing certificate chain");
    const hashes = [...chain.matchAll(/^\s*SHA1 hash:\s*(.*?)\s*$/gm)];
    const leaf = normalizeThumbprint(hashes.at(-1)?.[1]);
    if (!/^[0-9A-F]{40}$/.test(leaf)) {
      throw new Error("SignTool did not report a complete signer thumbprint");
    }
    signerThumbprints.push(leaf);
    const subjects = [...chain.matchAll(/^\s*Issued to:\s*(.*?)\s*$/gm)];
    signerSubject = subjects.at(-1)?.[1] ?? null;
  }
  if (signerThumbprints.length === 0) {
    throw new Error("SignTool did not report any signer thumbprints");
  }
  return {
    status: "Valid", signerSubject,
    signerThumbprint: signerThumbprints[0], signerThumbprints,
  };
}

/** Match the executable's verified signer leaves to the configured PKCS#12. */
export function readAuthenticodeSignature(
  installer,
  certificateFile,
  certificatePassword,
  execute = execFileSync,
) {
  const signature = readWindowsExecutableSignature(installer, execute);
  if (signature.status !== "Valid") return signature;
  let certificates;
  try {
    certificates = execute("openssl", [
      "pkcs12", "-in", certificateFile, "-clcerts", "-nokeys",
      "-passin", "env:CLIPBOARD_RELEASE_PREFLIGHT_PFX_PASSWORD",
    ], {
      encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024,
      env: { ...process.env, CLIPBOARD_RELEASE_PREFLIGHT_PFX_PASSWORD: certificatePassword },
    });
  } catch {
    throw new Error("OpenSSL could not read the signing certificate");
  }
  const certificateThumbprints = [
    ...certificates.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g),
  ].map(([pem]) => normalizeThumbprint(new X509Certificate(pem).fingerprint.replaceAll(":", "")));
  if (certificateThumbprints.length === 0) {
    throw new Error("Signing PFX contains no readable end-entity certificate");
  }
  return { ...signature, certificateThumbprints };
}

function validatePackagedArtifacts(
  outputDir,
  releaseInputs,
  firefoxExtensionId,
) {
  const unpackedDir = join(outputDir, "win-unpacked");
  const nativeHostDir = join(unpackedDir, "resources", "native-host");
  const applicationPath = join(unpackedDir, "ClipBoard Manager.exe");
  const nativeHostPath = join(nativeHostDir, "clipboard-manager-host.exe");
  const winHelperPath = join(unpackedDir, "resources", "win-helper", "clipboard-win-helper.exe");
  const extensionIdsPath = join(nativeHostDir, "extension-ids.json");

  for (const requiredFile of [
    applicationPath,
    nativeHostPath,
    winHelperPath,
    extensionIdsPath,
  ]) {
    if (!isRegularFile(requiredFile)) {
      throw new Error(
        `Electron build is missing required packaged file: ${requiredFile}`,
      );
    }
  }

  let extensionIds;
  try {
    extensionIds = JSON.parse(readFileSync(extensionIdsPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read packaged extension IDs file ${extensionIdsPath}: ${error.message ?? error}`,
    );
  }

  const expectedExtensionIds = {
    chrome: releaseInputs.chromeExtensionId,
    edge: releaseInputs.edgeExtensionId,
    firefox: firefoxExtensionId,
  };
  for (const [browser, expectedId] of Object.entries(expectedExtensionIds)) {
    if (extensionIds?.[browser] !== expectedId) {
      throw new Error(
        `Packaged ${browser} extension ID does not match its validated release value`,
      );
    }
  }
}

function runElectronBuild() {
  const npmCli = process.env.npm_execpath;
  const command = process.env.npm_execpath
    ? process.execPath
    : process.platform === "win32"
      ? "npm.cmd"
      : "npm";
  const args = npmCli
    ? [npmCli, "run", "build:electron"]
    : ["run", "build:electron"];
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: "inherit",
    windowsHide: true,
    shell: !npmCli && process.platform === "win32",
  });

  if (result.error) {
    throw new Error(
      `Could not start the Electron build: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `Electron build failed with exit status ${result.status ?? "unknown"}`,
    );
  }
}

/** Validates inputs, builds, and verifies the current setup and unpacked executables. */
export function runReleasePackaging({
  env = process.env,
  platform = process.platform,
  build = runElectronBuild,
  outputDir = DEFAULT_OUTPUT_DIR,
  findInstallers = findPackagedExecutables,
  readAuthenticode = readAuthenticodeSignature,
} = {}) {
  const releaseInputs = validateReleaseEnvironment(env);
  const firefoxExtensionId = readFirefoxExtensionId();
  if (platform !== "win32") {
    throw new Error("Windows release packaging must run on Windows");
  }

  const expectedSetupInstaller = join(outputDir, EXPECTED_SETUP_INSTALLER);
  const previousSetupHash = isRegularFile(expectedSetupInstaller)
    ? sha256File(expectedSetupInstaller)
    : null;
  build();
  if (
    !isRegularFile(expectedSetupInstaller) ||
    (previousSetupHash !== null &&
      previousSetupHash === sha256File(expectedSetupInstaller))
  ) {
    throw new Error(
      `Electron build did not produce a new or updated root-level setup installer: ${expectedSetupInstaller}`,
    );
  }
  validatePackagedArtifacts(outputDir, releaseInputs, firefoxExtensionId);
  const unpackedExecutables = findInstallers(join(outputDir, "win-unpacked"));
  const installers = [
    ...new Set([expectedSetupInstaller, ...unpackedExecutables]),
  ].sort((left, right) => left.localeCompare(right));
  return verifyAuthenticodeSignatures(
    installers,
    readAuthenticode,
    releaseInputs.certificateFile,
    env.WIN_CSC_KEY_PASSWORD,
  );
}

async function main() {
  console.log("Checking Windows release inputs...");
  const verified = runReleasePackaging();
  for (const artifact of verified) {
    const signer = artifact.signerSubject ? ` (${artifact.signerSubject})` : "";
    console.log(`Authenticode valid: ${artifact.path}${signer}`);
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
