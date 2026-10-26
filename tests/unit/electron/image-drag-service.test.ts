// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createImageDragService } from "../../../src-electron/drag/image-drag-service";
import type { HistoryPayload } from "../../../src/shared/history-repository";

const original = Buffer.from("original raster bytes");
const content = `data:image/png;base64,${original.toString("base64")}`;
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture(platform: NodeJS.Platform = "linux") {
  const root = await mkdtemp(path.join(os.tmpdir(), "image-drag-test-"));
  roots.push(root);
  const image = { isEmpty: () => false, getSize: () => ({ width: 20, height: 10 }) };
  const icon = { ...image };
  const repository = {
    getPayload: vi.fn(async () => ({ id: "clip", type: "image" as const, content })),
    getThumbnail: vi.fn(async () => ({ id: "clip", dataUrl: "data:image/png;base64,dGh1bWI=", width: 2, height: 1, format: "image/png" as const, byteLength: 1, mediaRevision: 1 })),
  };
  const startDrag = vi.fn((_item: { file: string; icon: typeof image }) => {});
  const service = createImageDragService({ root: path.join(root, "image-drag"), platform, repository,
    fromBuffer: () => image, fromDataUrl: () => icon, startDrag });
  return { root, image, icon, repository, startDrag, service };
}
describe("original image native drag lifecycle", () => {
  it("writes original bytes privately and retains them throughout the native loop, deleting only after return", async () => {
    const f = await fixture();
    let file = "";
    f.startDrag.mockImplementation(item => {
      file = item.file;
      expect(readFileSync(file)).toEqual(original);
      expect(item.icon).toBe(f.icon);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    });
    await f.service.initialize();
    await f.service.startImageDrag("clip");
    expect(f.repository.getPayload).toHaveBeenCalledWith("clip");
    expect(f.repository.getThumbnail).toHaveBeenCalledWith("clip");
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(path.join(f.root, "image-drag"))).toEqual([]);
  });
  it("cleans up even when native drag throws", async () => {
    const f = await fixture();
    f.startDrag.mockImplementation(() => { throw new Error("native failure"); });
    await f.service.initialize();
    await expect(f.service.startImageDrag("clip")).rejects.toThrow("native failure");
    expect(await readdir(path.join(f.root, "image-drag"))).toEqual([]);
  });
  it("sweeps crash leftovers on startup and removes its directory on stop, preserving unrelated files", async () => {
    const f = await fixture();
    await mkdir(path.join(f.root, "image-drag", "stale"), { recursive: true });
    await writeFile(path.join(f.root, "image-drag", "stale", "original.png"), original);
    await writeFile(path.join(f.root, "unrelated"), "keep");
    await f.service.initialize();
    expect(await readdir(path.join(f.root, "image-drag"))).toEqual([]);
    await f.service.stop();
    await expect(stat(path.join(f.root, "image-drag"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(f.root, "unrelated"), "utf8")).toBe("keep");
    await expect(f.service.startImageDrag("clip")).rejects.toThrow("IMAGE_DRAG_STOPPED");
  });
  it("does not delete the active file when quit is dispatched inside the native nested loop", async () => {
    const f = await fixture();
    let stopping: Promise<void> | undefined;
    f.startDrag.mockImplementation(({ file }) => {
      stopping = f.service.stop();
      expect(readFileSync(file)).toEqual(original);
    });
    await f.service.initialize();
    await f.service.startImageDrag("clip");
    await stopping;
    await expect(stat(path.join(f.root, "image-drag"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("drains an in-flight repository read on stop without materializing plaintext", async () => {
    const f = await fixture();
    const pending = Promise.withResolvers<HistoryPayload>();
    f.repository.getPayload.mockReturnValue(pending.promise as never);
    await f.service.initialize();
    const dragging = f.service.startImageDrag("clip");
    const stopping = f.service.stop();
    pending.resolve({ id: "clip", type: "image", content });
    await expect(dragging).rejects.toThrow("IMAGE_DRAG_STOPPED");
    await stopping;
    expect(f.startDrag).not.toHaveBeenCalled();
  });
  it.each([null, { id: "clip", type: "text", content }, { id: "clip", type: "image", content: "data:image/svg+xml;base64,PHN2Zz4=" }, { id: "clip", type: "image", content: "data:image/png;base64,%%%" }])("rejects missing, non-image and malformed originals before writing files: %j", async payload => {
    const f = await fixture();
    f.repository.getPayload.mockResolvedValue(payload as never);
    await f.service.initialize();
    await expect(f.service.startImageDrag("clip")).rejects.toThrow("IMAGE_DRAG_INVALID");
    expect(f.startDrag).not.toHaveBeenCalled();
    expect(await readdir(path.join(f.root, "image-drag"))).toEqual([]);
  });
  it("rejects undecodable originals and missing thumbnails", async () => {
    const f = await fixture();
    await f.service.initialize();
    f.image.isEmpty = () => true;
    await expect(f.service.startImageDrag("clip")).rejects.toThrow("IMAGE_DRAG_INVALID");
    f.image.isEmpty = () => false;
    f.repository.getThumbnail.mockResolvedValue(null as never);
    await expect(f.service.startImageDrag("clip")).rejects.toThrow("IMAGE_DRAG_INVALID");
    expect(f.startDrag).not.toHaveBeenCalled();
  });
  it("rejects macOS before reading private originals because its native drag API returns before completion", async () => {
    const f = await fixture("darwin");
    await f.service.initialize();
    await expect(f.service.startImageDrag("clip")).rejects.toThrow("IMAGE_DRAG_UNSUPPORTED");
    expect(f.repository.getPayload).not.toHaveBeenCalled();
  });
  it("refuses a symlinked private root without touching its target", async () => {
    const f = await fixture();
    const target = path.join(f.root, "other");
    await mkdir(target);
    await writeFile(path.join(target, "keep"), "keep");
    await symlink(target, path.join(f.root, "image-drag"));
    await expect(f.service.initialize()).rejects.toThrow("IMAGE_DRAG_DIRECTORY_INVALID");
    expect(await readFile(path.join(target, "keep"), "utf8")).toBe("keep");
  });
});
