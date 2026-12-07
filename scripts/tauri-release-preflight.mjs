#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCT = "ClipBoard Manager";
// `mainBinaryName` in src-tauri/tauri.windows.conf.json.
const APP_BINARY = "clipboar.exe";
const TARGET = "x86_64-pc-windows-msvc";
const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const FIREFOX_GUID_PATTERN = /^\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}$/;
const CERTIFICATE_PROBE = [
  "$certificates = [System.Security.Cryptography.X509Certificates.X509Certificate2Collection]::new()",
  "$certificates.Import($env:CLIPBOARD_CERTIFICATE_FILE, $env:CLIPBOARD_CERTIFICATE_PASSWORD, [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet)",
  "$thumbprints = @(",
  "  foreach ($certificate in $certificates) {",
  "    $constraints = $certificate.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.19' } | Select-Object -First 1",
  "    if ($null -eq $constraints -or -not ([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]$constraints).CertificateAuthority) {",
  "      $certificate.Thumbprint",
  "    }",
  "  }",
  ")",
  "[pscustomobject]@{ thumbprints = $thumbprints } | ConvertTo-Json -Compress",
].join("\n");

function packageVersion(root = ROOT) {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
}

function firefoxExtensionId(root = ROOT) {
  const manifest = JSON.parse(readFileSync(join(root, "src-bex", "manifest.json"), "utf8"));
  const id = manifest?.firefox?.browser_specific_settings?.gecko?.id;
  if (typeof id !== "string" || !(isFirefoxEmailId(id) || FIREFOX_GUID_PATTERN.test(id))) {
    throw new Error("src-bex/manifest.json must define a valid Firefox add-on ID");
  }
  return id;
}

function isFirefoxEmailId(id) {
  if (id.length > 80 || id.trim() !== id) return false;
  const [localPart, domain, ...extraParts] = id.split("@");
  if (extraParts.length || !localPart || localPart.length > 64 || !domain) return false;
  if (localPart.split(".").some((part) => !/^[a-zA-Z0-9_-]+$/.test(part))) return false;
  const labels = domain.split(".");
  return labels.length >= 2 && labels.every((label) =>
    label.length <= 63 && /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label),
  );
}

export function validateReleaseEnvironment(env = process.env, platform = process.platform, root = ROOT) {
  if (platform !== "win32") {
    throw new Error("Signed Tauri Windows releases must be built and verified on Windows.");
  }
  const chromeExtensionId = env.CLIPBOARD_CHROME_EXTENSION_ID?.trim() ?? "";
  const edgeExtensionId = env.CLIPBOARD_EDGE_EXTENSION_ID?.trim() ?? "";
  const certificateFile = env.WIN_CSC_FILE?.trim() ?? "";
  const certificatePassword = env.WIN_CSC_KEY_PASSWORD ?? "";
  const problems = [];

  if (!EXTENSION_ID_PATTERN.test(chromeExtensionId)) {
    problems.push("CLIPBOARD_CHROME_EXTENSION_ID must be 32 lowercase letters a through p");
  }
  if (!EXTENSION_ID_PATTERN.test(edgeExtensionId)) {
    problems.push("CLIPBOARD_EDGE_EXTENSION_ID must be 32 lowercase letters a through p");
  }
  const resolvedCertificate = certificateFile ? resolve(root, certificateFile) : "";
  if (!resolvedCertificate) {
    problems.push("WIN_CSC_FILE must point to a PFX signing certificate");
  } else if (!existsSync(resolvedCertificate) || !statSync(resolvedCertificate).isFile()) {
    problems.push(`WIN_CSC_FILE does not name a file: ${certificateFile}`);
  }
  if (!certificatePassword.trim()) problems.push("WIN_CSC_KEY_PASSWORD must be non-empty");
  const firefoxId = firefoxExtensionId(root);

  if (problems.length) throw new Error(`Tauri Windows release preflight failed:\n- ${problems.join("\n- ")}`);
  return { chromeExtensionId, edgeExtensionId, certificateFile: resolvedCertificate, certificatePassword, firefoxId };
}

export function expectedInstallerPath({ root = ROOT, targetDir, version = packageVersion(root) }) {
  return join(targetDir, TARGET, "release", "bundle", "nsis", `${PRODUCT}_${version}_x64-setup.exe`);
}

export function packagedWindowsExecutables({ root = ROOT, targetDir, version = packageVersion(root) }) {
  const installer = expectedInstallerPath({ root, targetDir, version });
  const resourceRoot = join(root, "dist");
  const appBinary = join(targetDir, TARGET, "release", APP_BINARY);
  const executables = [
    join(resourceRoot, "native-host", "clipboard-manager-host.exe"),
    join(resourceRoot, "win-helper", "clipboard-win-helper.exe"),
    appBinary,
    installer,
  ];
  const missing = executables.filter((path) => !existsSync(path) || !statSync(path).isFile());
  if (missing.length) {
    throw new Error(`Missing Windows release executables:\n- ${missing.join("\n- ")}`);
  }
  const idsPath = join(resourceRoot, "native-host", "extension-ids.json");
  if (!existsSync(idsPath)) throw new Error("dist/native-host/extension-ids.json was not produced");
  return { installer, executables };
}

export function validatePackagedExtensionIds(idsPath, expected) {
  const ids = JSON.parse(readFileSync(idsPath, "utf8"));
  for (const [name, value] of Object.entries(expected)) {
    if (ids[name] !== value) throw new Error(`Packaged native-host ${name} extension ID does not match the release input`);
  }
  return ids;
}

function normalizeThumbprint(value) {
  return typeof value === "string" ? value.replace(/\s/g, "").toUpperCase() : "";
}

function readEmbeddedSignatureThumbprints(executable, execute, env) {
  let output;
  try {
    output = execute(env.TAURI_WINDOWS_SIGNTOOL_PATH || "signtool.exe", [
      "verify", "/pa", "/all", "/v", executable,
    ], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      env,
    });
  } catch {
    throw new Error(`Could not read the Authenticode signature for ${executable}`);
  }

  const signerThumbprints = [];
  // SignTool reports signing chains root-first. Timestamp chains follow the
  // signing chain and must never be mistaken for executable signer leaves.
  for (const signature of output.split(/^\s*Signature Index:/m).slice(1)) {
    const chain = signature
      .split(/^[ \t]*Signing Certificate Chain:[ \t]*\r?$/m)[1]
      ?.split(/^[ \t]*(?:The signature is timestamped:|Timestamp Verified by:|Successfully verified:)/m)[0];
    if (!chain) {
      throw new Error("SignTool did not report a signing certificate chain");
    }
    const hashes = [...chain.matchAll(/^\s*SHA1 hash:\s*(.*?)\s*$/gm)];
    const signerThumbprint = normalizeThumbprint(hashes.at(-1)?.[1]);
    if (!/^[0-9A-F]{40}$/.test(signerThumbprint)) {
      throw new Error("SignTool did not report a complete signer thumbprint");
    }
    signerThumbprints.push(signerThumbprint);
  }
  if (signerThumbprints.length === 0) {
    throw new Error("SignTool did not report any signer thumbprints");
  }
  return signerThumbprints;
}

function readPfxLeafThumbprints(certificateFile, certificatePassword, execute, env) {
  let certificateThumbprints;
  try {
    const certificate = JSON.parse(execute("powershell.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", CERTIFICATE_PROBE,
    ], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      env: {
        ...env,
        CLIPBOARD_CERTIFICATE_FILE: certificateFile,
        CLIPBOARD_CERTIFICATE_PASSWORD: certificatePassword,
      },
    }));
    const thumbprints = Array.isArray(certificate?.thumbprints)
      ? certificate.thumbprints
      : [certificate?.thumbprints];
    certificateThumbprints = thumbprints
      .map(normalizeThumbprint)
      .filter((thumbprint) => /^[0-9A-F]{40}$/.test(thumbprint));
  } catch {
    throw new Error("PowerShell could not read the WIN_CSC_FILE signing certificate");
  }
  if (certificateThumbprints.length === 0) {
    throw new Error("WIN_CSC_FILE contains no readable end-entity certificate");
  }
  return certificateThumbprints;
}

export function verifyAuthenticodeSignature(
  executable,
  certificateFile,
  certificatePassword,
  execute = execFileSync,
  baseEnv = process.env,
) {
  const safeEnv = { ...baseEnv };

  delete safeEnv.WIN_CSC_KEY_PASSWORD;
  delete safeEnv.CLIPBOARD_RELEASE_PREFLIGHT_PFX_PASSWORD;
  delete safeEnv.CLIPBOARD_CERTIFICATE_FILE;
  delete safeEnv.CLIPBOARD_CERTIFICATE_PASSWORD;

  const signerThumbprints = readEmbeddedSignatureThumbprints(executable, execute, safeEnv);
  const certificateThumbprints = readPfxLeafThumbprints(
    certificateFile,
    certificatePassword,
    execute,
    safeEnv,
  );
  if (signerThumbprints.some((thumbprint) => !certificateThumbprints.includes(thumbprint))) {
    throw new Error(`${executable}: Authenticode signer does not match WIN_CSC_FILE`);
  }
  return { path: executable, signerThumbprints };
}


export function runTauriWindowsRelease({
  env = process.env,
  platform = process.platform,
  root = ROOT,
  build = () => {
    const sync = spawnSync(process.execPath, [join(root, "scripts", "sync-version.js")], { cwd: root, env, stdio: "inherit", windowsHide: true });
    if (sync.error || sync.status !== 0) throw new Error(`Release version synchronization failed${sync.status === null ? `: ${sync.error?.message ?? "process failed"}` : ` (exit ${sync.status})`}`);
    const script = join(root, "scripts", "build-desktop-windows.mjs");
    const result = spawnSync(process.execPath, [script], { cwd: root, env, stdio: "inherit", windowsHide: true });
    if (result.error || result.status !== 0) throw new Error(`Tauri Windows build failed${result.status === null ? `: ${result.error?.message ?? "process failed"}` : ` (exit ${result.status})`}`);
  },
  execute = execFileSync,
} = {}) {
  env = { ...env, CARGO_TARGET_DIR: resolve(root, env.CARGO_TARGET_DIR || join("native", "target")) };
  const release = validateReleaseEnvironment(env, platform, root);
  env.WIN_CSC_FILE = release.certificateFile;
  build();
  const targetDir = resolve(root, env.CARGO_TARGET_DIR || join("src-tauri", "target"));
  const { installer, executables } = packagedWindowsExecutables({ root, targetDir });
  validatePackagedExtensionIds(join(root, "dist", "native-host", "extension-ids.json"), {
    chrome: release.chromeExtensionId,
    edge: release.edgeExtensionId,
    firefox: release.firefoxId,
  });
  const verified = executables.map((executable) =>
    verifyAuthenticodeSignature(executable, release.certificateFile, release.certificatePassword, execute, env),
  );
  const sha256 = createHash("sha256").update(readFileSync(installer)).digest("hex");
  return { installer, sha256, verified };
}

export function assertReleaseArguments(args) {
  if (args.length > 0) {
    throw new Error("release:desktop:windows accepts no extra arguments; production bundles do not enable e2e.");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assertReleaseArguments(process.argv.slice(2));
    const result = runTauriWindowsRelease();
    console.log(`Signed Windows installer: ${result.installer}`);
    console.log(`SHA-256: ${result.sha256}`);
    for (const artifact of result.verified) {
      console.log(`Verified ${artifact.path} (${artifact.signerThumbprints.join(", ")})`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
