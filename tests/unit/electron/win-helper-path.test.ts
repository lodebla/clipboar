// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveWinHelperPath } from "../../../src-electron/windows/win-helper-path";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "kb-win-helper-"));
  roots.push(root);
  return root;
}

async function executable(root: string, relativePath: string): Promise<string> {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "helper fixture");
  return filePath;
}

describe("Windows helper path resolution", () => {
  it("resolves an environment override before the packaged path", async () => {
    const root = await fixture();
    const helper = await executable(root, "custom/helper.exe");
    expect(resolveWinHelperPath({
      env: { CLIPBOARD_WIN_HELPER: "custom/helper.exe" },
      cwd: root,
      isPackaged: true,
      resourcesPath: path.join(root, "resources"),
    })).toBe(helper);
  });

  it("uses the exact helper resource in installed builds", async () => {
    const root = await fixture();
    const helper = await executable(root, "resources/win-helper/clipboard-win-helper.exe");
    expect(resolveWinHelperPath({
      env: {},
      cwd: root,
      isPackaged: true,
      resourcesPath: path.join(root, "resources"),
    })).toBe(helper);
  });

  it("uses dist in development even when Electron has a resources directory", async () => {
    const root = await fixture();
    const helper = await executable(root, "dist/win-helper/clipboard-win-helper.exe");
    expect(resolveWinHelperPath({
      env: {},
      cwd: root,
      isPackaged: false,
      resourcesPath: path.join(root, "electron/resources"),
    })).toBe(helper);
  });

  it("does not replace a missing override or packaged helper with a development executable", async () => {
    const root = await fixture();
    await executable(root, "dist/win-helper/clipboard-win-helper.exe");
    expect(resolveWinHelperPath({ env: { CLIPBOARD_WIN_HELPER: "missing.exe" }, cwd: root })).toBeNull();
    expect(resolveWinHelperPath({
      env: {}, cwd: root, isPackaged: true, resourcesPath: path.join(root, "resources"),
    })).toBeNull();
    expect(resolveWinHelperPath({ env: {}, cwd: root, isPackaged: true })).toBeNull();
  });

  it("returns null without throwing for absent helpers, directories, and inaccessible paths", async () => {
    const root = await fixture();
    expect(resolveWinHelperPath({ env: {}, cwd: root, isPackaged: false })).toBeNull();
    expect(resolveWinHelperPath({ env: { CLIPBOARD_WIN_HELPER: root } })).toBeNull();
    expect(resolveWinHelperPath({ env: { CLIPBOARD_WIN_HELPER: "bad\0path.exe" }, cwd: root })).toBeNull();
  });

  it.each([true, false])("uses the runtime paths when the default app flag is %s", async (defaultApp) => {
    const root = await fixture();
    const helper = await executable(root, defaultApp
      ? "dist/win-helper/clipboard-win-helper.exe"
      : "resources/win-helper/clipboard-win-helper.exe");
    vi.stubEnv("CLIPBOARD_WIN_HELPER", "");
    vi.stubGlobal("process", {
      ...process,
      env: process.env,
      cwd: () => root,
      resourcesPath: path.join(root, "resources"),
      defaultApp,
    });
    expect(resolveWinHelperPath()).toBe(helper);
  });
});
