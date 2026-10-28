#!/usr/bin/env tsx
/**
 * Development installer for the native messaging host (plan Task 11): registers
 * the host for the current user in Chrome, Edge, and Firefox, then proves it
 * with a protocol `HELLO`. The packaged app performs the same registration at
 * startup (`src-electron/install/native-host-registration.ts`).
 *
 *   npx tsx scripts/install-native-host.ts --chrome <id> [--edge <id>]
 *        [--firefox [<gecko-id>]] [--host <path>] [--config-dir <dir>]
 *        [--dry-run] [--skip-probe]
 */
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyRegistrationPlan,
  createRegExeRegistry,
  planRegistration,
  probeHost,
  validateExtensionIds,
  verifyHostPath,
  type ExtensionIds,
} from "../src-electron/install/native-host-registration";
import { nativeHostConfigDir } from "../src-electron/sync/desktop-endpoint";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface Options extends ExtensionIds {
  host?: string;
  configDir?: string;
  dryRun: boolean;
  skipProbe: boolean;
}

function defaultFirefoxExtensionId(): string {
  const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, "src-bex", "manifest.json"), "utf8"));
  return manifest.firefox.browser_specific_settings.gecko.id;
}

export function parseArguments(argv: string[]): Options {
  const options: Options = { dryRun: false, skipProbe: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${argument} needs a value`);
      index += 1;
      return value;
    };
    switch (argument) {
      case "--chrome":
        options.chrome = next();
        break;
      case "--edge":
        options.edge = next();
        break;
      case "--firefox": {
        const value = argv[index + 1];
        if (value && !value.startsWith("--")) {
          options.firefox = value;
          index += 1;
        } else options.firefox = defaultFirefoxExtensionId();
        break;
      }
      case "--host":
        options.host = path.resolve(next());
        break;
      case "--config-dir":
        options.configDir = path.resolve(next());
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--skip-probe":
        options.skipProbe = true;
        break;
      default:
        throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

async function main(argv: string[]): Promise<void> {
  const options = parseArguments(argv);
  const idError = validateExtensionIds(options);
  if (idError) throw new Error(`${idError} (use --chrome <id>, --edge <id>, or --firefox [<id>])`);
  const platform = process.platform;
  if (!["win32", "linux", "darwin"].includes(platform)) throw new Error(`Unsupported platform: ${platform}`);
  const hostPath =
    options.host ?? path.join(REPO_ROOT, "dist", "native-host", `clipboard-manager-host${platform === "win32" ? ".exe" : ""}`);
  const hostError = await verifyHostPath(hostPath, platform);
  if (hostError) throw new Error(hostError);
  const homeDir = os.homedir();
  const plan = planRegistration({
    platform,
    homeDir,
    configDir: options.configDir ?? nativeHostConfigDir({ platform, env: process.env, homeDir }),
    hostPath,
    ids: options,
  });
  for (const file of plan.files) console.log(`${options.dryRun ? "Would write" : "Writing"} ${file.path}`);
  for (const entry of plan.registry) console.log(`${options.dryRun ? "Would register" : "Registering"} ${entry.key}`);
  if (!options.dryRun) await applyRegistrationPlan(plan, createRegExeRegistry());
  if (!options.skipProbe) {
    const status = await probeHost(hostPath);
    console.log(`HELLO probe OK: host ${status.hostVersion}, desktop ${status.desktop}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`Native host installation failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
