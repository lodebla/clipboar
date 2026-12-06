import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(process.cwd());
const configuredTarget = process.env.CARGO_TARGET_DIR;
if (!configuredTarget) {
  throw new Error("CARGO_TARGET_DIR must point to the checkout's shared native/target cache");
}
export const CARGO_TARGET_DIR = resolve(configuredTarget);
export const DESKTOP_BUILD_PROFILE = process.env.CLIPBOARD_DESKTOP_E2E_RELEASE === "1" ? "release" : "debug";
export const DESKTOP_BINARY = join(
  CARGO_TARGET_DIR,
  DESKTOP_BUILD_PROFILE,
  `clipboard-desktop${process.platform === "win32" ? ".exe" : ""}`,
);
export const SEED_BINARY = join(
  CARGO_TARGET_DIR,
  "debug",
  `seed-profile${process.platform === "win32" ? ".exe" : ""}`,
);
export const TAURI_DRIVER = process.env.TAURI_DRIVER ?? "tauri-driver";
export const TAURI_DRIVER_PATH = process.env.TAURI_DRIVER_PATH
  ? resolve(process.env.TAURI_DRIVER_PATH)
  : TAURI_DRIVER;
export const E2E_KEY_STORE_KEY = "7".repeat(64);
export const EXTENSION_DIR = join(REPO_ROOT, "dist", "bex-chrome");
