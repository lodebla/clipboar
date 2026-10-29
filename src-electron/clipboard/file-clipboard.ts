import { execFile as nodeExecFile } from "node:child_process";
import { access } from "node:fs/promises";
import type { FileEntry } from "../../src/shared/types";
import { resolveWinHelperPath } from "../windows/win-helper-path";

/** References only: availability is evaluated at use time, never persisted. */
export async function areFilesAvailable(files: readonly FileEntry[]): Promise<boolean> {
  if (files.length === 0) return false;
  try {
    await Promise.all(files.map((file) => access(file.path)));
    return true;
  } catch {
    return false;
  }
}

export interface WriteWindowsFileListOptions {
  helperPath?: string | null;
  execFile?: typeof nodeExecFile;
}

/** Windows clipboard CF_HDROP, with paths passed as stdin rather than executable code. */
export function writeWindowsFileList(
  paths: readonly string[],
  options: WriteWindowsFileListOptions = {},
): Promise<void> {
  const helperPath = options.helperPath === undefined ? resolveWinHelperPath() : options.helperPath;
  const execute = options.execFile ?? nodeExecFile;
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("FILE_CLIPBOARD_WRITE_FAILED"));
    if (helperPath === null) {
      fail();
      return;
    }
    try {
      const child = execute(
        helperPath,
        ["write-files"],
        { windowsHide: true, timeout: 5_000, maxBuffer: 16_384 },
        (error) => {
          if (error) fail();
          else resolve();
        },
      );
      if (!child.stdin) {
        fail();
        return;
      }
      child.stdin.on("error", fail);
      child.stdin.end(JSON.stringify(paths), "utf8");
    } catch {
      fail();
    }
  });
}
