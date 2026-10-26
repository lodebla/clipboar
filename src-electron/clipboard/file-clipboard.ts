import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import type { FileEntry } from "../../src/shared/types";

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

/** Windows clipboard CF_HDROP, with paths passed as stdin rather than executable code. */
export function writeWindowsFileList(paths: readonly string[]): Promise<void> {
  const script = `[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
$paths = ConvertFrom-Json ([Console]::In.ReadToEnd())
$list = New-Object System.Collections.Specialized.StringCollection
foreach ($path in $paths) { [void]$list.Add([string]$path) }
[System.Windows.Forms.Clipboard]::SetFileDropList($list)`;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const child = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { windowsHide: true, timeout: 5_000, maxBuffer: 16_384 }, (error) => {
      if (error) reject(new Error("FILE_CLIPBOARD_WRITE_FAILED"));
      else resolve();
    });
  child.stdin?.on("error", () => reject(new Error("FILE_CLIPBOARD_WRITE_FAILED")));
  child.stdin?.end(JSON.stringify(paths), "utf8");
  return promise;
}
