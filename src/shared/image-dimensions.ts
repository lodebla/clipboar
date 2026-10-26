import { LINK_PREVIEW_LIMITS } from "./link-preview";
export type PreviewImageFormat = "png" | "jpeg" | "gif" | "webp" | "ico";

export interface ImageDimensions {
  format: PreviewImageFormat;
  width: number;
  height: number;
}

/** Reads dimensions without invoking a potentially expensive image decoder. */
export function readImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  let dimensions: ImageDimensions | null = null;
  if (isPng(bytes)) {
    dimensions = {
      format: "png",
      width: readUint32BigEndian(bytes, 16),
      height: readUint32BigEndian(bytes, 20),
    };
  } else if (isJpeg(bytes)) {
    dimensions = readJpegDimensions(bytes);
  } else if (isGif(bytes)) {
    dimensions = {
      format: "gif",
      width: bytes[6]! | (bytes[7]! << 8),
      height: bytes[8]! | (bytes[9]! << 8),
    };
  } else if (isWebP(bytes)) {
    dimensions = readWebpDimensions(bytes);
  } else if (isIco(bytes)) {
    dimensions = readIcoDimensions(bytes);
  }
  return dimensions && dimensions.width > 0 && dimensions.height > 0
    ? dimensions
    : null;
}
export function isSafeImageDimensions(
  dimensions: Pick<ImageDimensions, "width" | "height">,
): boolean {
  const { width, height } = dimensions;
  return (
    width > 0 &&
    height > 0 &&
    width <= LINK_PREVIEW_LIMITS.sourceImageDimension &&
    height <= LINK_PREVIEW_LIMITS.sourceImageDimension &&
    width * height <= LINK_PREVIEW_LIMITS.sourceImagePixels
  );
}

function isPng(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    asciiEquals(bytes, 1, "PNG\r\n\x1a\n") &&
    asciiEquals(bytes, 12, "IHDR")
  );
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

function isGif(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 10 &&
    (asciiEquals(bytes, 0, "GIF87a") || asciiEquals(bytes, 0, "GIF89a"))
  );
}

function isWebP(bytes: Uint8Array): boolean {
  return bytes.length >= 16 && asciiEquals(bytes, 0, "RIFF") && asciiEquals(bytes, 8, "WEBP");
}

function isIco(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 6 &&
    bytes[0] === 0 &&
    bytes[1] === 0 &&
    bytes[2] === 1 &&
    bytes[3] === 0
  );
}

function readJpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  let cursor = 2;
  while (cursor < bytes.length) {
    while (cursor < bytes.length && bytes[cursor] !== 0xff) cursor += 1;
    if (cursor >= bytes.length) return null;
    while (cursor < bytes.length && bytes[cursor] === 0xff) cursor += 1;
    if (cursor >= bytes.length) return null;
    const marker = bytes[cursor++]!;
    if (marker === 0x00) continue;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7))
      continue;
    if (cursor + 2 > bytes.length) return null;
    const segmentLength = (bytes[cursor]! << 8) | bytes[cursor + 1]!;
    if (segmentLength < 2 || cursor + segmentLength > bytes.length) return null;
    if (isJpegStartOfFrame(marker)) {
      if (segmentLength < 7) return null;
      return {
        format: "jpeg",
        height: (bytes[cursor + 3]! << 8) | bytes[cursor + 4]!,
        width: (bytes[cursor + 5]! << 8) | bytes[cursor + 6]!,
      };
    }
    cursor += segmentLength;
  }
  return null;
}

function isJpegStartOfFrame(marker: number): boolean {
  return (
    marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3 ||
    marker === 0xc5 || marker === 0xc6 || marker === 0xc7 || marker === 0xc9 ||
    marker === 0xca || marker === 0xcb || marker === 0xcd || marker === 0xce ||
    marker === 0xcf
  );
}

function readWebpDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (asciiEquals(bytes, 12, "VP8X") && bytes.length >= 30) {
    return {
      format: "webp",
      width: 1 + readUint24LittleEndian(bytes, 24),
      height: 1 + readUint24LittleEndian(bytes, 27),
    };
  }
  if (asciiEquals(bytes, 12, "VP8L") && bytes.length >= 25 && bytes[20] === 0x2f) {
    const b1 = bytes[21]!;
    const b2 = bytes[22]!;
    const b3 = bytes[23]!;
    const b4 = bytes[24]!;
    return {
      format: "webp",
      width: 1 + b1 + ((b2 & 0x3f) << 8),
      height: 1 + ((b2 >> 6) | (b3 << 2) | ((b4 & 0x0f) << 10)),
    };
  }
  if (
    asciiEquals(bytes, 12, "VP8 ") &&
    bytes.length >= 30 &&
    bytes[23] === 0x9d &&
    bytes[24] === 0x01 &&
    bytes[25] === 0x2a
  ) {
    return {
      format: "webp",
      width: ((bytes[27]! & 0x3f) << 8) | bytes[26]!,
      height: ((bytes[29]! & 0x3f) << 8) | bytes[28]!,
    };
  }
  return null;
}

function readIcoDimensions(bytes: Uint8Array): ImageDimensions | null {
  const count = bytes[4]! | (bytes[5]! << 8);
  if (count === 0 || 6 + count * 16 > bytes.length) return null;
  let width = 0;
  let height = 0;
  for (let index = 0; index < count; index += 1) {
    const offset = 6 + index * 16;
    width = Math.max(width, bytes[offset] || 256);
    height = Math.max(height, bytes[offset + 1] || 256);
  }
  return { format: "ico", width, height };
}

function readUint32BigEndian(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! * 0x1000000 +
    bytes[offset + 1]! * 0x10000 +
    bytes[offset + 2]! * 0x100 +
    bytes[offset + 3]!
  );
}

function readUint24LittleEndian(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function asciiEquals(bytes: Uint8Array, offset: number, expected: string): boolean {
  if (offset + expected.length > bytes.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (bytes[offset + index] !== expected.charCodeAt(index)) return false;
  }
  return true;
}
