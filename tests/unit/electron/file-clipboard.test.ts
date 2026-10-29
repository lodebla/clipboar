// @vitest-environment node
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { areFilesAvailable, writeWindowsFileList } from "../../../src-electron/clipboard/file-clipboard";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

afterEach(() => vi.mocked(execFile).mockReset());

function writer() {
  const stdin = new PassThrough();
  let complete: (error: Error | null) => void = () => undefined;
  const execute = vi.fn((_file: string, _args: string[], _options: unknown, callback: typeof complete) => {
    complete = callback;
    return { stdin };
  });
  vi.mocked(execFile).mockImplementation(execute as unknown as typeof execFile);
  return { stdin, execute, complete: (error: Error | null = null) => complete(error) };
}

describe("file reference availability", () => {
  it("requires every exact path and observes deletion without cached metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "kb-files-"));
    try {
      const path = join(root, "città  report.txt ");
      await writeFile(path, "fixture");
      const entry = { path, name: "città  report.txt ", size: 7, extension: "txt" };
      expect(await areFilesAvailable([entry])).toBe(true);
      expect(await areFilesAvailable([entry, { ...entry, path: path.trim() }])).toBe(false);
      await rm(path);
      expect(await areFilesAvailable([entry])).toBe(false);
      expect(await areFilesAvailable([])).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("native Windows file clipboard writer", () => {
  const helperPath = "/fixtures/clipboard-win-helper.exe";

  it("sends exact Unicode paths as JSON on stdin to the injected file writer", async () => {
    const child = writer();
    const paths = ["C:\\日本語\\ a.txt ", "C:\\quoted 'name'\\second.png"];
    const result = writeWindowsFileList(paths, {
      helperPath,
      execFile: child.execute as unknown as typeof execFile,
    });
    expect(child.execute).toHaveBeenCalledWith(
      helperPath,
      ["write-files"],
      { windowsHide: true, timeout: 5_000, maxBuffer: 16_384 },
      expect.any(Function),
    );
    expect(child.stdin.read()?.toString("utf8")).toBe(JSON.stringify(paths));
    expect(child.stdin.writableEnded).toBe(true);
    child.complete();
    await expect(result).resolves.toBeUndefined();
  });

  it("rejects an unavailable helper without executing a fallback", async () => {
    await expect(writeWindowsFileList(["C:\\private.txt"], { helperPath: null }))
      .rejects.toThrow("FILE_CLIPBOARD_WRITE_FAILED");
    expect(execFile).not.toHaveBeenCalled();
  });

  it("normalizes process failure without exposing path arguments", async () => {
    const child = writer();
    const result = writeWindowsFileList(["C:\\private.txt"], { helperPath });
    child.complete(new Error("private process output"));
    await expect(result).rejects.toThrow(/^FILE_CLIPBOARD_WRITE_FAILED$/);
  });

  it("normalizes synchronous launch failures", async () => {
    vi.mocked(execFile).mockImplementationOnce(() => { throw new Error("blocked helper"); });
    await expect(writeWindowsFileList(["C:\\private.txt"], { helperPath }))
      .rejects.toThrow(/^FILE_CLIPBOARD_WRITE_FAILED$/);
  });

  it("handles broken stdin and a process without writable stdin", async () => {
    const child = writer();
    const result = writeWindowsFileList(["C:\\private.txt"], { helperPath });
    child.stdin.emit("error", new Error("broken pipe"));
    child.complete();
    await expect(result).rejects.toThrow(/^FILE_CLIPBOARD_WRITE_FAILED$/);

    vi.mocked(execFile).mockReturnValueOnce({ stdin: null } as never);
    await expect(writeWindowsFileList(["C:\\private.txt"], { helperPath }))
      .rejects.toThrow(/^FILE_CLIPBOARD_WRITE_FAILED$/);
  });
});
