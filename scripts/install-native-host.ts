#!/usr/bin/env tsx
/**
 * Development installer for the Rust native messaging host. The Rust
 * `desktop-services` registration tool owns planning, validation, writes, and
 * the protocol HELLO probe; this script only forwards the documented options.
 *
 *   npx tsx scripts/install-native-host.ts --chrome <id> [--edge <id>]
 *        [--firefox [<gecko-id>]] [--host <path>] [--config-dir <dir>]
 *        [--dry-run] [--skip-probe]
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main(argv: string[]): Promise<void> {
  const args = argv.map((value, index) =>
    index > 0 && ["--host", "--config-dir"].includes(argv[index - 1]!) && !value.startsWith("--")
      ? path.resolve(value)
      : value,
  );
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const child = spawn(
    process.env.CARGO ?? "cargo",
    [
      "run",
      "--manifest-path",
      path.join(REPO_ROOT, "src-tauri/crates/services/Cargo.toml"),
      "--package",
      "desktop-services",
      "--bin",
      "register-native-host",
      "--",
      ...args,
    ],
    { cwd: REPO_ROOT, stdio: "inherit", windowsHide: true },
  );
  child.once("error", reject);
  child.once("close", (code, signal) => {
    if (code === 0) resolve();
    else reject(new Error(`Rust native-host installer failed (${signal ?? `exit ${code}`})`));
  });
  await promise;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(
      `Native host installation failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}
