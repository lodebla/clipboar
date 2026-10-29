import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ELECTRON_APP_DIR, REPO_ROOT } from "./paths";

const SOURCE_ROOTS = [
  "src",
  "src-electron",
  "src-bex",
  "vendor/ocr-desktop",
  "popup.html",
  "tooltip.html",
  "armory.html",
  "settings.html",
  "first-run.html",
  "vite.desktop.config.ts",
  "vite.extension.config.ts",
  "scripts/build-electron.mjs",
  "electron-builder.yml",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "LICENSE",
];

const REQUIRED_OUTPUTS = [
  "package.json",
  "electron-main.js",
  "preload/electron-preload.cjs",
  "settings.html",
  "tooltip.html",
  "armory.html",
  "first-run.html",
  "ocr/recognition-worker.cjs",
  "icons/icon.png",
];

function newestMtime(path: string): number {
  const stats = statSync(path);
  if (!stats.isDirectory()) return stats.mtimeMs;
  let newest = stats.mtimeMs;
  for (const entry of readdirSync(path)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    newest = Math.max(newest, newestMtime(join(path, entry)));
  }
  return newest;
}

/**
 * Builds the unpackaged Electron app when no build exists or any renderer/main
 * source is newer than it. `ELECTRON_E2E_SKIP_BUILD=1` reuses the last build.
 */
export default function globalSetup(): void {
  const marker = join(ELECTRON_APP_DIR, "package.json");
  if (process.env.ELECTRON_E2E_SKIP_BUILD === "1" && existsSync(marker)) return;
  const builtAt = existsSync(marker) ? statSync(marker).mtimeMs : 0;
  const sourcesChanged =
    REQUIRED_OUTPUTS.some((file) => !existsSync(join(ELECTRON_APP_DIR, file))) ||
    SOURCE_ROOTS.some((root) => {
      const source = join(REPO_ROOT, root);
      return !existsSync(source) || newestMtime(source) > builtAt;
    });
  if (!sourcesChanged) return;
  execFileSync(process.execPath, ["scripts/build-electron.mjs", "--skip-pkg"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    timeout: 600_000,
  });
}
