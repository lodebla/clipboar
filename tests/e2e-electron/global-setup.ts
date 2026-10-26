import { execSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ELECTRON_APP_DIR, REPO_ROOT } from "./paths";

const SOURCE_ROOTS = ["src", "src-electron", "src-bex", "quasar.config.js", "package.json"];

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
  const sourcesChanged =
    !existsSync(marker) ||
    SOURCE_ROOTS.some(
      (root) => newestMtime(join(REPO_ROOT, root)) > statSync(marker).mtimeMs,
    );
  if (!sourcesChanged) return;
  execSync("npx quasar build -m electron --skip-pkg", {
    cwd: REPO_ROOT,
    stdio: "inherit",
    timeout: 600_000,
  });
}
