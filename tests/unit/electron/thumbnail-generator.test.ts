import { describe, expect, it } from "vitest";
import {
  createDesktopThumbnailGenerator,
  DESKTOP_THUMBNAIL_MAX_BYTES,
  type ThumbnailImage,
} from "../../../src-electron/clipboard/thumbnail-generator";

/** Fake codec: the data URL encodes the size and a padding that scales with area. */
function fakeImage(width: number, height: number, bytesPerPixel = 1): ThumbnailImage {
  return {
    isEmpty: () => width === 0 || height === 0,
    getSize: () => ({ width, height }),
    resize: ({ width: w, height: h }) => fakeImage(w, h, bytesPerPixel),
    toDataURL: () =>
      `data:image/png;base64,${width}x${height}:${"A".repeat(width * height * bytesPerPixel)}`,
  };
}

function fromDataUrl(bytesPerPixel = 1) {
  return (dataUrl: string) => {
    const match = /base64,(\d+)x(\d+):/.exec(dataUrl);
    return match
      ? fakeImage(Number(match[1]), Number(match[2]), bytesPerPixel)
      : fakeImage(0, 0);
  };
}

const payload = (content: string) => ({ id: "img-1", type: "image" as const, content });

describe("desktop thumbnail generator", () => {
  it("scales large images into the 640x480 bounds with a valid record", async () => {
    const generator = createDesktopThumbnailGenerator(fromDataUrl());
    const thumbnail = await generator.generate(payload(fakeImage(1280, 720).toDataURL()), 7);
    expect(thumbnail).toMatchObject({
      id: "img-1",
      width: 640,
      height: 360,
      format: "image/png",
      mediaRevision: 7,
    });
    expect(thumbnail.byteLength).toBe(Buffer.byteLength(thumbnail.dataUrl, "utf8"));
  });

  it("never returns the original bytes for an image already inside the bounds", async () => {
    const generator = createDesktopThumbnailGenerator(fromDataUrl());
    for (const [width, height] of [
      [8, 8],
      [1, 1],
      [2, 2],
    ]) {
      const content = fakeImage(width!, height!).toDataURL();
      const thumbnail = await generator.generate(payload(content), 1);
      expect(thumbnail.dataUrl).not.toBe(content);
      expect(thumbnail.width).toBeLessThanOrEqual(320);
    }
  });

  it("shrinks until the rendition fits the byte cap", async () => {
    const generator = createDesktopThumbnailGenerator(fromDataUrl(4));
    const thumbnail = await generator.generate(payload(fakeImage(320, 240, 4).toDataURL()), 1);
    expect(thumbnail.byteLength).toBeLessThanOrEqual(DESKTOP_THUMBNAIL_MAX_BYTES);
    expect(thumbnail.width).toBeLessThan(320);
  });

  it("rejects an undecodable source", async () => {
    const generator = createDesktopThumbnailGenerator(fromDataUrl());
    await expect(generator.generate(payload("data:image/png;base64,broken"), 1)).rejects.toThrow(
      "THUMBNAIL_SOURCE_INVALID",
    );
  });

  it("generates an item-keyed preview from the first image file", async () => {
    const generator = createDesktopThumbnailGenerator(fromDataUrl(), (path) => {
      expect(path).toBe("C:\\foto.png");
      return fakeImage(800, 600);
    });
    const thumbnail = await generator.generate({
      id: "file-1", type: "file", content: "C:\\foto.png",
      files: [{ path: "C:\\foto.png", name: "foto.png", extension: "png", size: 10, preview: { kind: "image" } }],
    }, 3);
    expect(thumbnail).toMatchObject({ id: "file-1", width: 480, height: 360, mediaRevision: 3 });
  });
});
