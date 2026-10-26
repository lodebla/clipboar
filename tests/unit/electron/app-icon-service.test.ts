// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  APP_ICON_PIXELS,
  MAX_CACHED_APP_ICONS,
  createAppIconService,
  getFileIconWithWindowsPathFallback,
  type AppIconImage,
} from "../../../src-electron/app-icons/app-icon-service";

function fakeImage(width: number, height: number, png = new Uint8Array([1, 2, 3])): AppIconImage {
  return {
    isEmpty: () => width === 0,
    getSize: () => ({ width, height }),
    resize: vi.fn(({ width: w, height: h }: { width: number; height: number }) =>
      fakeImage(w, h, new Uint8Array([9])),
    ),
    toPNG: () => png,
  };
}

function setup(referenced: string[], image: () => AppIconImage = () => fakeImage(32, 32)) {
  const executables = new Set(referenced);
  const getFileIcon = vi.fn(async (_executable: string) => image());
  const service = createAppIconService({
    referencedExecutables: async () => executables,
    getFileIcon,
    maxDataUrlChars: 1_000,
  });
  return { service, getFileIcon, executables };
}

describe("app icon service", () => {
  it("resolves only executables that history references", async () => {
    const { service, getFileIcon } = setup(["C:/Apps/notepad.exe"]);

    await expect(service.getIcon("C:/Windows/System32/cmd.exe")).resolves.toBeNull();
    expect(getFileIcon).not.toHaveBeenCalled();
    await expect(service.getIcon("C:/Apps/notepad.exe")).resolves.toBe(
      `data:image/png;base64,${Buffer.from([1, 2, 3]).toString("base64")}`,
    );
  });
  it("retries Windows extended executable paths in shell-compatible form", async () => {
    const image = fakeImage(32, 32);
    const getFileIcon = vi.fn(async (executable: string) => {
      if (executable.startsWith("\\\\?\\")) throw new Error("unsupported extended path");
      return image;
    });

    await expect(
      getFileIconWithWindowsPathFallback("\\\\?\\C:\\Apps\\editor.exe", getFileIcon),
    ).resolves.toBe(image);
    expect(getFileIcon).toHaveBeenNthCalledWith(2, "C:\\Apps\\editor.exe");
  });

  it("caches each executable's icon in memory until cleared", async () => {
    const { service, getFileIcon } = setup(["C:/Apps/notepad.exe"]);

    await service.getIcon("C:/Apps/notepad.exe");
    await service.getIcon("C:/Apps/notepad.exe");
    expect(getFileIcon).toHaveBeenCalledTimes(1);

    service.clear();
    await service.getIcon("C:/Apps/notepad.exe");
    expect(getFileIcon).toHaveBeenCalledTimes(2);
  });

  it("stops serving an icon once no clip references the executable", async () => {
    const { service, executables } = setup(["C:/Apps/notepad.exe"]);
    await expect(service.getIcon("C:/Apps/notepad.exe")).resolves.not.toBeNull();

    executables.delete("C:/Apps/notepad.exe");
    await expect(service.getIcon("C:/Apps/notepad.exe")).resolves.toBeNull();
  });

  it("reduces large icons to the bounded raster", async () => {
    const large = fakeImage(256, 256);
    const { service } = setup(["C:/Apps/paint.exe"], () => large);

    await expect(service.getIcon("C:/Apps/paint.exe")).resolves.toBe(
      `data:image/png;base64,${Buffer.from([9]).toString("base64")}`,
    );
    expect(large.resize).toHaveBeenCalledWith(
      expect.objectContaining({ width: APP_ICON_PIXELS, height: APP_ICON_PIXELS }),
    );
  });

  it("answers null for empty, oversized or failing icon lookups", async () => {
    const empty = setup(["a.exe"], () => fakeImage(0, 0));
    await expect(empty.service.getIcon("a.exe")).resolves.toBeNull();

    const oversized = setup(["b.exe"], () => fakeImage(16, 16, new Uint8Array(2_000)));
    await expect(oversized.service.getIcon("b.exe")).resolves.toBeNull();

    const failing = setup(["c.exe"], () => {
      throw new Error("no icon");
    });
    await expect(failing.service.getIcon("c.exe")).resolves.toBeNull();
  });

  it("keeps at most the bounded number of icons, dropping the least recently used", async () => {
    const names = Array.from({ length: MAX_CACHED_APP_ICONS + 1 }, (_, index) => `app-${index}.exe`);
    const { service, getFileIcon } = setup(names);

    for (const name of names) await service.getIcon(name);
    // The first icon was evicted by the last insertion; the second is still cached.
    await service.getIcon(names[1]!);
    expect(getFileIcon).toHaveBeenCalledTimes(names.length);
    await service.getIcon(names[0]!);
    expect(getFileIcon).toHaveBeenCalledTimes(names.length + 1);
  });
});
