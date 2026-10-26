import { resolve } from "node:path";

/** Tests run from the repository root (Playwright config directory). */
export const REPO_ROOT = resolve(process.cwd());
export const ELECTRON_APP_DIR = resolve(REPO_ROOT, "dist", "electron", "UnPackaged");
