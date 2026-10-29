import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  createWindowsClipboardReader,
  type WindowsClipboardReaderOptions,
} from "../../../src-electron/clipboard/windows-clipboard-reader";
vi.mock("node:child_process", () => {
  const spawn = vi.fn();
  return { spawn, default: { spawn } };
});

const HELPER_PATH = "/fixtures/clipboard-win-helper.exe";
const createReader = (options: WindowsClipboardReaderOptions = {}) =>
  createWindowsClipboardReader({ helperPath: HELPER_PATH, ...options });

interface FakeWorker extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: Mock;
}
function worker(): FakeWorker {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  }) as FakeWorker;
  vi.mocked(spawn).mockReturnValueOnce(child as never);
  return child;
}
afterEach(() => { vi.useRealTimers(); vi.mocked(spawn).mockReset(); });

describe("native Windows clipboard reader", () => {
  it("keeps a missing helper unavailable without throwing during warmup", async () => {
    const reader = createReader({ helperPath: null });
    await expect(reader.warm()).resolves.toBeUndefined();
    await expect(reader.readSnapshot()).resolves.toBeNull();
    await expect(reader.getSequence()).resolves.toBeNull();
    expect(reader.getSourceAppLookupCounts()).toEqual({ ok: 0, timeout: 0, failed: 1, "no-owner": 0 });
    expect(spawn).not.toHaveBeenCalled();
    reader.dispose();
  });

  it("preserves multi-file Unicode paths and owner metadata from one native snapshot", async () => {
    const child = worker();
    const reader = createReader();
    const result = reader.readSnapshot();
    await Promise.resolve();
    await sendReady(child);
    const snapshot = { sequence: 8, source: { name: "Editor", executable: "C:\\editor.exe", windowTitle: "私的な文書" }, paths: ["C:\\日本語\\ a.txt", "C:\\second.png"] };
    child.stdout.write(JSON.stringify(snapshot) + "\n");
    expect(await result).toEqual(snapshot);
    expect(reader.getSourceAppLookupCounts()).toEqual({ ok: 1, timeout: 0, failed: 0, "no-owner": 0 });
    const sequence = reader.getSequence();
    await Promise.resolve(); await Promise.resolve();
    child.stdout.write("8\n");
    expect(await sequence).toBe(8);
    expect(spawn).toHaveBeenCalledTimes(1);
    reader.dispose();
    expect(child.kill).toHaveBeenCalled();
  });
  it("launches the clipboard helper with an explicit owner pid and only commands on stdin", async () => {
    const child = worker();
    const spawnWorker = vi.fn(() => child as never);
    const reader = createReader({ spawn: spawnWorker as typeof spawn });
    const warming = reader.warm();
    await Promise.resolve();
    expect(spawnWorker).toHaveBeenCalledWith(
      HELPER_PATH,
      ["clipboard", "--owner-pid", String(process.pid)],
      { windowsHide: true, stdio: "pipe" },
    );
    await sendReady(child);
    await warming;
    const result = reader.readSnapshot();
    await Promise.resolve();
    expect(child.stdin.read()?.toString()).toBe("snapshot\n");
    child.stdout.write(JSON.stringify({ sequence: 1, source: null, paths: [] }) + "\n");
    await expect(result).resolves.toEqual({ sequence: 1, source: null, paths: [] });
    reader.dispose();
  });
  it("counts a snapshot without an external owner without retaining clip context", async () => {
    const child = worker(); const reader = createReader();
    const result = reader.readSnapshot(); await Promise.resolve();
    await sendReady(child);
    const snapshot = { sequence: 1, source: null, paths: [] };
    child.stdout.write(JSON.stringify(snapshot) + "\n");
    expect(await result).toEqual(snapshot);
    expect(reader.getSourceAppLookupCounts()).toEqual({ ok: 0, timeout: 0, failed: 0, "no-owner": 1 });
    reader.dispose();
  });
  it("rejects unsafe native path payloads without exposing partial data", async () => {
    const child = worker(); const reader = createReader();
    const result = reader.readSnapshot(); await Promise.resolve();
    await sendReady(child);
    child.stdout.write(JSON.stringify({ sequence: 1, source: null, paths: ["C:\\bad\npath"] }) + "\n");
    expect(await result).toBeNull();
    expect(reader.getSourceAppLookupCounts().failed).toBe(1);
    reader.dispose();
  });
  it("distinguishes a detected clipboard race from an unavailable query", async () => {
    const child = worker(); const reader = createReader();
    const result = reader.readSnapshot(); await Promise.resolve();
    await sendReady(child);
    child.stdout.write(JSON.stringify("stale") + "\n");
    expect(await result).toBe("stale");
    expect(reader.getSourceAppLookupCounts().failed).toBe(1);
    reader.dispose();
  });
  it("keeps cold startup outside the request deadline but bounds both phases", async () => {
    vi.useFakeTimers();
    const child = worker();
    const reader = createReader({ startupTimeoutMs: 5_000, requestTimeoutMs: 1_200 });
    const result = reader.readSnapshot();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_200);
    expect(child.kill).not.toHaveBeenCalled();
    await sendReady(child);
    await vi.advanceTimersByTimeAsync(1_199);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeNull();
    expect(reader.getSourceAppLookupCounts()).toEqual({ ok: 0, timeout: 1, failed: 0, "no-owner": 0 });
    expect(child.kill).toHaveBeenCalled();
    expect(await reader.readSnapshot()).toBeNull();
    expect(spawn).toHaveBeenCalledTimes(1);
    reader.dispose(); child.emit("close");
  });
  it("bounds startup and refuses replacement until the timed-out helper closes", async () => {
    vi.useFakeTimers();
    const child = worker(); const reader = createReader({ startupTimeoutMs: 5_000 });
    const result = reader.readSnapshot(); await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBeNull();
    expect(reader.getSourceAppLookupCounts().timeout).toBe(1);
    expect(child.kill).toHaveBeenCalled();
    expect(await reader.readSnapshot()).toBeNull();
    expect(spawn).toHaveBeenCalledTimes(1);
    reader.dispose(); child.emit("close");
  });
});

async function sendReady(child: FakeWorker): Promise<void> {
  child.stdout.write('{"event":"ready","version":1}\n');
  await Promise.resolve(); await Promise.resolve();
}
