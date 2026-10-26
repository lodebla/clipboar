import { describe, expect, it } from "vitest";
import { readImageDimensions } from "../../../src/shared/image-dimensions";

function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  new DataView(bytes.buffer).setUint32(16, width, false);
  new DataView(bytes.buffer).setUint32(20, height, false);
  return bytes;
}

function jpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
  ]);
}

describe("readImageDimensions", () => {
  it("reads PNG, JPEG, GIF, WebP and ICO headers", () => {
    expect(readImageDimensions(png(640, 480))).toEqual({ format: "png", width: 640, height: 480 });
    expect(readImageDimensions(jpeg(320, 200))).toEqual({ format: "jpeg", width: 320, height: 200 });
    expect(readImageDimensions(new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00,
    ]))).toEqual({ format: "gif", width: 320, height: 240 });

    const vp8x = new Uint8Array(30);
    vp8x.set([0x52, 0x49, 0x46, 0x46], 0);
    vp8x.set([0x57, 0x45, 0x42, 0x50], 8);
    vp8x.set([0x56, 0x50, 0x38, 0x58], 12);
    vp8x.set([0x3f, 0x01, 0x00], 24);
    vp8x.set([0xc7, 0x00, 0x00], 27);
    expect(readImageDimensions(vp8x)).toEqual({ format: "webp", width: 320, height: 200 });

    const vp8l = new Uint8Array(25);
    vp8l.set([0x52, 0x49, 0x46, 0x46], 0);
    vp8l.set([0x57, 0x45, 0x42, 0x50], 8);
    vp8l.set([0x56, 0x50, 0x38, 0x4c], 12);
    vp8l[20] = 0x2f;
    vp8l[21] = 0x3f;
    vp8l[22] = 0xc1;
    vp8l[23] = 0x31;
    expect(readImageDimensions(vp8l)).toEqual({ format: "webp", width: 320, height: 200 });

    const vp8 = new Uint8Array(30);
    vp8.set([0x52, 0x49, 0x46, 0x46], 0);
    vp8.set([0x57, 0x45, 0x42, 0x50], 8);
    vp8.set([0x56, 0x50, 0x38, 0x20], 12);
    vp8.set([0x9d, 0x01, 0x2a], 23);
    vp8[26] = 0x40;
    vp8[27] = 0x01;
    vp8[28] = 0xf0;
    expect(readImageDimensions(vp8)).toEqual({ format: "webp", width: 320, height: 240 });

    expect(readImageDimensions(new Uint8Array([
      0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
      0x40, 0x40, 0x00, 0x00, 0x01, 0x00, 0x20, 0x00,
      0x00, 0x10, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
    ]))).toEqual({ format: "ico", width: 64, height: 64 });
  });

  it("rejects malformed and unsupported headers", () => {
    expect(readImageDimensions(new Uint8Array([0x89, 0x50, 0x4e]))).toBeNull();
    expect(readImageDimensions(new Uint8Array([0, 1, 2, 3]))).toBeNull();
    expect(readImageDimensions(jpeg(0, 10))).toBeNull();
  });
});
