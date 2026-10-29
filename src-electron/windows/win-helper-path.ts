import { statSync } from "node:fs";
import path from "node:path";

export interface WinHelperPathOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  isPackaged?: boolean;
  resourcesPath?: string;
}

/** Resolves only real helper files; unavailable installations never fail startup. */
export function resolveWinHelperPath(options: WinHelperPathOptions = {}): string | null {
  // Keep this module usable by plain Node tools as well as Electron. The default
  // Electron app sets defaultApp; installed applications do not.
  const runtime = process as NodeJS.Process & { resourcesPath?: string; defaultApp?: boolean };
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const resourcesPath = options.resourcesPath ?? runtime.resourcesPath;
  const isPackaged = options.isPackaged ?? (Boolean(resourcesPath) && !runtime.defaultApp);
  const override = env.CLIPBOARD_WIN_HELPER;
  const candidate = override
    ? path.resolve(cwd, override)
    : isPackaged
      ? resourcesPath && path.resolve(resourcesPath, "win-helper", "clipboard-win-helper.exe")
      : path.resolve(cwd, "dist", "win-helper", "clipboard-win-helper.exe");
  if (!candidate) return null;
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}
