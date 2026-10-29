// @vitest-environment node
import { execFile } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSecretProtector } from "../../../src-electron/sync/desktop-endpoint";
import { resolveWinHelperPath } from "../../../src-electron/windows/win-helper-path";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
vi.mock("../../../src-electron/windows/win-helper-path", () => ({ resolveWinHelperPath: vi.fn() }));

afterEach(() => vi.resetAllMocks());

function helper() {
  const stdin = new PassThrough();
  let complete: (error: Error | null, output: string) => void = () => undefined;
  vi.mocked(resolveWinHelperPath).mockReturnValue("/fixtures/clipboard-win-helper.exe");
  vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: unknown, callback: typeof complete) => {
    complete = callback;
    return { stdin };
  }) as unknown as typeof execFile);
  return { stdin, complete: (error: Error | null = null, output = "AP8=\n") => complete(error, output) };
}

describe("desktop link secret protection", () => {
  it.each(["protect", "unprotect"] as const)("frames %s as one helper mode and base64 stdin/stdout", async (operation) => {
    const child = helper();
    const protector = createSecretProtector("win32");
    const result = protector[operation](new Uint8Array([0, 255]));
    expect(protector.kind).toBe("dpapi");
    expect(execFile).toHaveBeenCalledWith(
      "/fixtures/clipboard-win-helper.exe", ["dpapi", operation],
      { windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024, encoding: "utf8" },
      expect.any(Function),
    );
    expect(child.stdin.read()?.toString("utf8")).toBe("AP8=");
    expect(child.stdin.writableEnded).toBe(true);
    child.complete();
    await expect(result).resolves.toEqual(new Uint8Array([0, 255]));
  });

  it("fails closed when the helper is missing, blocked, or its pipe fails", async () => {
    vi.mocked(resolveWinHelperPath).mockReturnValue(null);
    await expect(createSecretProtector("win32").protect(new Uint8Array([42])))
      .rejects.toThrow(/^DPAPI_FAILED$/);
    expect(execFile).not.toHaveBeenCalled();

    vi.mocked(resolveWinHelperPath).mockReturnValue("/fixtures/clipboard-win-helper.exe");
    vi.mocked(execFile).mockImplementationOnce(() => { throw new Error("private path"); });
    await expect(createSecretProtector("win32").protect(new Uint8Array([42])))
      .rejects.toThrow(/^DPAPI_FAILED$/);

    const child = helper();
    const result = createSecretProtector("win32").protect(new Uint8Array([42]));
    child.stdin.emit("error", new Error("private secret"));
    child.complete();
    await expect(result).rejects.toThrow(/^DPAPI_FAILED$/);
  });

  it("normalizes helper exit errors without exposing private process output", async () => {
    const child = helper();
    const result = createSecretProtector("win32").unprotect(new Uint8Array([42]));
    child.complete(new Error("private process output"));
    await expect(result).rejects.toThrow(/^DPAPI_FAILED$/);
  });

  it("keeps non-Windows file-permissions copies independent of the caller buffer", async () => {
    const protector = createSecretProtector("linux");
    const input = new Uint8Array([42]);
    const stored = await protector.protect(input);
    const plain = await protector.unprotect(stored);
    input[0] = 1;
    expect(protector.kind).toBe("file-permissions");
    expect(stored).toEqual(new Uint8Array([42]));
    expect(plain).toEqual(new Uint8Array([42]));
    expect(plain).not.toBe(stored);
    expect(execFile).not.toHaveBeenCalled();
  });
});
