#!/usr/bin/env tsx
/**
 * Windows installer smoke for the Tauri NSIS bundle. Run on a real Windows
 * machine after `npm run build:desktop:windows`:
 *
 *   npx tsx tests/windows/installer-smoke.ts --installer "<ClipBoard Manager_<v>_x64-setup.exe>"
 *        [--previous "<older Tauri setup.exe>"] [--legacy-electron "<Electron setup.exe>"]
 *
 * Run only in a disposable Windows account. The script refuses to continue if
 * that account already has either app installation, profile, native-host
 * registration/manifest, or startup entry; it later exercises uninstall.
 *
 * `--legacy-electron` installs the prior app in its normal location first and
 * verifies that Tauri reuses the existing profile while leaving that install
 * untouched. The Tauri install remains side-by-side; this script does not
 * silently uninstall Electron.
 *
 * Scenarios, each verified from the outside (files, HKCU, processes):
 *   clean install  → per-user install dir, host registered for configured browsers at first start
 *   permissions    → after first run: profile + offline mailbox not readable by other users
 *   upgrade        → (with --previous) install old Tauri, add a profile marker, install new: profile kept
 *   legacy         → (with --legacy-electron) preserve Electron installation and its profile data
 *   repair         → delete a host manifest and one HKCU key, restart the app: both restored
 *   uninstall      → Tauri binaries, its host keys, Run value, and manifests removed; profile kept
 *
 * Needs an interactive user session. Writes a JSON report next to the installer.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

const PRODUCT = "ClipBoard Manager";
const HOST_NAME = "com.lorenzo.clipboard_manager";
const HOST_KEYS = ["Google\\Chrome", "Microsoft\\Edge", "Mozilla"].map(
  (vendor) => `HKCU\\Software\\${vendor}\\NativeMessagingHosts\\${HOST_NAME}`,
);
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE_NAME = PRODUCT;
const BROAD_READ_SIDS = new Set([
  "S-1-1-0", // Everyone
  "S-1-5-11", // Authenticated Users
  "S-1-5-32-545", // BUILTIN\\Users
]);
// ReadData, ReadExtendedAttributes, ReadAttributes, and ReadPermissions.
const READABLE_FILE_SYSTEM_RIGHTS =
  0x00020089 | 0x80000000 | 0x10000000; // Also GENERIC_READ and GENERIC_ALL.

export interface DisposableSmokeTarget {
  appDataAvailable: boolean;
  localAppDataAvailable: boolean;
  installDirectoryExists: boolean;
  profileDirectoryExists: boolean;
  hostRegistrationKeys: string[];
  hostManifestFiles: string[];
  startupEntries: string[];
}

/** Refuse to let an installer smoke mutate an account containing user data. */
export function assertDisposableSmokeTarget(target: DisposableSmokeTarget): void {
  const existing: string[] = [];
  if (target.installDirectoryExists) existing.push("per-user installation");
  if (target.profileDirectoryExists) existing.push("desktop profile");
  if (target.hostRegistrationKeys.length > 0)
    existing.push("native-host registration");
  if (target.hostManifestFiles.length > 0) existing.push("native-host manifest");
  if (target.startupEntries.length > 0) existing.push("startup entry");

  const missingRoots = [
    ...(target.appDataAvailable ? [] : ["APPDATA"]),
    ...(target.localAppDataAvailable ? [] : ["LOCALAPPDATA"]),
  ];
  if (missingRoots.length > 0) {
    throw new Error(
      `Cannot verify the target account: ${missingRoots.join(" and ")} is unavailable.`,
    );
  }
  if (existing.length > 0) {
    throw new Error(
      `Refusing to run installer smoke: found existing ${existing.join(", ")}. ` +
        "Use a disposable Windows account with no ClipBoard Manager data or registration.",
    );
  }
}

/** Parse SID-based ACE rows emitted by Windows PowerShell Get-Acl. */
export function hasBroadReadAcl(aclRows: string): boolean {
  return aclRows.split(/\r?\n/).some((row) => {
    const [sid, accessType, rightsText] = row.trim().split("\t");
    const rights = Number(rightsText);
    return (
      sid !== undefined &&
      BROAD_READ_SIDS.has(sid) &&
      accessType?.toLowerCase() === "allow" &&
      Number.isFinite(rights) &&
      (rights & READABLE_FILE_SYSTEM_RIGHTS) !== 0
    );
  });
}

interface Scenario {
  name: string;
  passed: boolean;
  checks: Array<{ check: string; ok: boolean }>;
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
}

const localAppData = process.env.LOCALAPPDATA ?? "";
const appData = process.env.APPDATA ?? "";
const installDir = join(localAppData, PRODUCT);
const legacyInstallDir = join(localAppData, "Programs", "clipboard-manager");
const legacyExe = join(legacyInstallDir, `${PRODUCT}.exe`);
const legacyUninstaller = join(legacyInstallDir, `Uninstall ${PRODUCT}.exe`);
// `mainBinaryName` in src-tauri/tauri.windows.conf.json; Electron and Tauri up to 0.13.0 used `${PRODUCT}.exe`.
const exe = join(installDir, "clipboar.exe");
const helperExe = join(installDir, "resources", "win-helper", "clipboard-win-helper.exe");
const hostExe = join(installDir, "resources", "native-host", "clipboard-manager-host.exe");
const manifestsDir = join(localAppData, "ClipBoardManager", "native-host");
const profileDir = join(appData, PRODUCT, "profile");

function regValue(key: string, value?: string): string | null {
  try {
    const output = execFileSync(
      "reg",
      ["query", key, ...(value ? ["/v", value] : ["/ve"])],
      {
        encoding: "utf8",
        windowsHide: true,
      },
    );
    return /REG_SZ\s+(.+?)\s*$/m.exec(output)?.[1] ?? null;
  } catch {
    return null;
  }
}

const REGISTRY_ENTRY_PROBE = [
  "$registryPath = $env:CLIPBOARD_INSTALLER_SMOKE_REGISTRY_PATH",
  "$valueName = $env:CLIPBOARD_INSTALLER_SMOKE_REGISTRY_VALUE",
  "$key = $null",
  "try {",
  "  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($registryPath, $false)",
  "  if ($null -eq $key) {",
  "    [Console]::Out.WriteLine('MISSING')",
  "  } elseif ([string]::IsNullOrEmpty($valueName) -or $key.GetValueNames() -contains $valueName) {",
  "    [Console]::Out.WriteLine('PRESENT')",
  "  } else {",
  "    [Console]::Out.WriteLine('MISSING')",
  "  }",
  "} catch {",
  "  [Console]::Error.WriteLine('REGISTRY_PROBE_FAILED')",
  "  exit 1",
  "} finally {",
  "  if ($null -ne $key) { $key.Dispose() }",
  "}",
].join("\n");

/** Parse the explicit result emitted by the fail-closed registry probe. */
export function registryProbeResultExists(output: string): boolean {
  const result = output.trim();
  if (result === "PRESENT") return true;
  if (result === "MISSING") return false;
  throw new Error("Unable to determine whether the registry entry exists.");
}

export function registryEntryExists(key: string, valueName?: string): boolean {
  const registryPath = /^HKCU\\/i.test(key) ? key.slice(5) : null;
  if (!registryPath)
    throw new Error(`Unsupported registry root while checking ${key}.`);

  let output: string;
  try {
    output = execFileSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", REGISTRY_ENTRY_PROBE],
      {
        encoding: "utf8",
        windowsHide: true,
        env: {
          ...process.env,
          CLIPBOARD_INSTALLER_SMOKE_REGISTRY_PATH: registryPath,
          CLIPBOARD_INSTALLER_SMOKE_REGISTRY_VALUE: valueName ?? "",
        },
      },
    );
  } catch {
    throw new Error(`Cannot verify current-user registry state for ${key}.`);
  }
  return registryProbeResultExists(output);
}

async function prompt(question: string): Promise<void> {
  const readline = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  await readline.question(question);
  readline.close();
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function runInstaller(
  installer: string,
  args: string[] = ["/S"],
): Promise<void> {
  execFileSync(installer, args, {
    stdio: "ignore",
    windowsHide: true,
    timeout: 180_000,
  });
  await sleep(2_000);
}

async function startApp(): Promise<void> {
  spawn(exe, [], { detached: true, stdio: "ignore" }).unref();
  // Registration runs in the background after start (probe first).
  for (let waited = 0; waited < 30_000; waited += 1_000) {
    if (HOST_KEYS.some((key) => regValue(key))) break;
    await sleep(1_000);
  }
  await sleep(2_000);
}

/** Stops the Tauri app and any app still named `${PRODUCT}.exe` (Electron, Tauri up to 0.13.0). */
function stopApp(): void {
  for (const image of ["clipboar.exe", `${PRODUCT}.exe`]) {
    try {
      execFileSync("taskkill", ["/IM", image, "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      // Not running.
    }
  }
}

function scenario(name: string, checks: Array<[string, boolean]>): Scenario {
  const mapped = checks.map(([check, ok]) => ({ check, ok }));
  const result = { name, passed: mapped.every(({ ok }) => ok), checks: mapped };
  console.log(`${result.passed ? "PASS" : "FAIL"} ${name}`);
  for (const { check, ok } of mapped)
    console.log(`  ${ok ? "ok  " : "FAIL"} ${check}`);
  return result;
}

function registeredManifests(): string[] {
  return HOST_KEYS.map((key) => regValue(key)).filter(
    (value): value is string => value !== null,
  );
}

function existingTargetArtifacts(): DisposableSmokeTarget {
  const appDataAvailable = Boolean(appData.trim());
  const localAppDataAvailable = Boolean(localAppData.trim());
  const registeredHostKeys = HOST_KEYS.filter((key) => registryEntryExists(key));
  const hostManifestFiles = localAppDataAvailable
    ? [
        join(manifestsDir, `${HOST_NAME}.chromium.json`),
        join(manifestsDir, `${HOST_NAME}.firefox.json`),
      ].filter((file) => existsSync(file))
    : [];
  const startupEntries = [
    `electron.app.${PRODUCT}`,
    RUN_VALUE_NAME,
  ].filter((value) => registryEntryExists(RUN_KEY, value));

  return {
    appDataAvailable,
    localAppDataAvailable,
    installDirectoryExists:
      localAppDataAvailable &&
      (existsSync(installDir) || existsSync(legacyInstallDir)),
    profileDirectoryExists: appDataAvailable && existsSync(profileDir),
    hostRegistrationKeys: registeredHostKeys,
    hostManifestFiles,
    startupEntries,
  };
}

/** Marker location used to verify that an upgrade preserves profile contents. */
export function upgradeMarkerPath(profileDirectory: string): string {
  return join(profileDirectory, ".installer-upgrade-smoke-marker");
}

function aclRowsForDirectory(directory: string): string | null {
  try {
    return execFileSync(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        [
          "$target = $env:CLIPBOARD_INSTALLER_SMOKE_ACL_PATH",
          "$acl = Get-Acl -LiteralPath $target",
          "foreach ($entry in $acl.Access) {",
          "  $sid = $entry.IdentityReference.Value",
          "  try { $sid = $entry.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch {}",
          "  [Console]::Out.WriteLine((\"{0}`t{1}`t{2}\" -f $sid, $entry.AccessControlType, [int]$entry.FileSystemRights))",
          "}",
        ].join("\n"),
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        env: {
          ...process.env,
          CLIPBOARD_INSTALLER_SMOKE_ACL_PATH: directory,
        },
      },
    );
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  if (process.platform !== "win32") {
    console.error("installer-smoke runs on Windows only");
    process.exitCode = 2;
    return;
  }
  const installer = option("--installer");
  if (!installer || !existsSync(installer))
    throw new Error("--installer <path to the NSIS setup .exe> is required");
  const previous = option("--previous");
  if (previous && !existsSync(previous))
    throw new Error(`--previous installer does not exist: ${previous}`);
  const legacyElectron = option("--legacy-electron");
  if (legacyElectron && !existsSync(legacyElectron))
    throw new Error(`--legacy-electron installer does not exist: ${legacyElectron}`);

  // This must run before stopApp(), install, or any other operation that can
  // change account state. The script ends by uninstalling the current build.
  assertDisposableSmokeTarget(existingTargetArtifacts());
  const results: Scenario[] = [];

  if (legacyElectron) {
    await runInstaller(legacyElectron, ["/S"]);
    stopApp();
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(upgradeMarkerPath(profileDir), "kept");
  }


  // Clean install.
  stopApp();
  await runInstaller(installer);
  await startApp();
  const manifests = registeredManifests();
  results.push(
    scenario("clean install", [
      ["installed per user under %LOCALAPPDATA%", existsSync(exe)],
      ["bundled Rust host present", existsSync(hostExe)],
      ["bundled Windows helper present", existsSync(helperExe)],
      ["host registered for at least one browser", manifests.length > 0],
      [
        "registered manifests exist and point at the bundled host",
        manifests.every(
          (file) =>
            existsSync(file) &&
            readFileSync(file, "utf8").includes("clipboard-manager-host.exe"),
        ),
      ],
    ]),
  );
  if (legacyElectron) {
    const marker = upgradeMarkerPath(profileDir);
    results.push(
      scenario("legacy Electron profile reuse", [
        ["Tauri installation is separate from the existing Electron installation", existsSync(legacyExe) && existsSync(exe)],
        ["existing profile data remains available", existsSync(marker) && readFileSync(marker, "utf8") === "kept"],
      ]),
    );
  }

  // First run is interactive (explicit profile choice): the operator completes it once.
  await prompt(
    "Complete the ClipBoard Manager first-run window (any profile), then press Enter… ",
  );
  await sleep(3_000);
  const mailboxDir = join(profileDir, "mailbox");
  const profileAcl = existsSync(profileDir)
    ? aclRowsForDirectory(profileDir)
    : null;
  const mailboxAcl = existsSync(mailboxDir)
    ? aclRowsForDirectory(mailboxDir)
    : null;
  results.push(
    scenario("profile and offline mailbox permissions", [
      ["profile created under %APPDATA%", existsSync(profileDir)],
      [
        "profile does not grant read access to broad user groups",
        profileAcl !== null && !hasBroadReadAcl(profileAcl),
      ],
      ["offline mailbox directory exists", existsSync(mailboxDir)],
      [
        "offline mailbox does not grant read access to broad user groups",
        mailboxAcl !== null && !hasBroadReadAcl(mailboxAcl),
      ],
    ]),
  );

  // Upgrade (optional older installer). Complete first run before installing
  // the older build so the upgrade check verifies actual profile data, not an
  // empty path. The disposable-account guard above makes the downgrade step
  // safe to exercise here.
  if (previous) {
    stopApp();
    await runInstaller(previous, ["/S"]);
    const marker = join(profileDir, ".installer-tauri-upgrade-smoke-marker");
    writeFileSync(marker, "kept");
    await runInstaller(installer, ["/S"]);
    await startApp();
    results.push(
      scenario("upgrade", [
        [
          "profile content kept across installs",
          existsSync(profileDir) &&
            existsSync(marker) &&
            readFileSync(marker, "utf8") === "kept",
        ],
        ["host re-registered after upgrade", registeredManifests().length > 0],
      ]),
    );
    rmSync(marker, { force: true });
  }

  // Repair: a damaged registration of a configured browser is restored at the next start.
  stopApp();
  const repairKey = HOST_KEYS.find((key) => regValue(key) !== null);
  const repairManifest = repairKey ? regValue(repairKey) : null;
  if (repairManifest) rmSync(repairManifest, { force: true });
  if (repairKey)
    execFileSync("reg", ["delete", repairKey, "/f"], {
      stdio: "ignore",
      windowsHide: true,
    });
  await startApp();
  results.push(
    scenario("repair", [
      ["a configured browser registration existed", repairKey !== undefined],
      [
        "deleted manifest restored",
        repairManifest !== null && existsSync(repairManifest),
      ],
      [
        "deleted HKCU key restored",
        repairKey !== undefined && regValue(repairKey) !== null,
      ],
    ]),
  );

  // Uninstall.
  stopApp();
  const uninstaller = join(installDir, "uninstall.exe");
  await runInstaller(uninstaller, ["/S"]);
  await sleep(3_000);
  results.push(
    scenario("uninstall", [
      ["binaries removed", !existsSync(exe)],
      ["bundled native host removed", !existsSync(hostExe)],
      ["bundled Windows helper removed", !existsSync(helperExe)],
      [
        "host registrations removed",
        HOST_KEYS.every((key) => regValue(key) === null),
      ],
      [
        "exact login Run value removed",
        regValue(RUN_KEY, RUN_VALUE_NAME) === null &&
          !registryEntryExists(
            "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run",
            RUN_VALUE_NAME,
          ),
      ],
      [
        "host manifests removed",
        !existsSync(join(manifestsDir, `${HOST_NAME}.chromium.json`)) &&
          !existsSync(join(manifestsDir, `${HOST_NAME}.firefox.json`)),
      ],
      ["user profile kept", existsSync(profileDir)],
    ]),
  );
  if (legacyElectron) {
    const marker = upgradeMarkerPath(profileDir);
    results.push(
      scenario("legacy Electron remains after Tauri uninstall", [
        ["legacy Electron install was not removed", existsSync(legacyExe)],
        ["legacy profile data remains", existsSync(marker) && readFileSync(marker, "utf8") === "kept"],
      ]),
    );
    await runInstaller(legacyUninstaller, ["/S"]);
    results.push(
      scenario("legacy Electron cleanup", [
        ["legacy binaries removed by their own uninstaller", !existsSync(legacyExe)],
        ["legacy profile data remains after its uninstall", existsSync(profileDir) && existsSync(marker)],
      ]),
    );
    rmSync(marker, { force: true });
  }

  const report = resolve(installer, "..", "installer-smoke-report.json");
  writeFileSync(
    report,
    `${JSON.stringify({ installer, at: new Date().toISOString(), results }, null, 2)}\n`,
  );
  console.log(`Report: ${report}`);
  process.exitCode = results.every(({ passed }) => passed) ? 0 : 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
