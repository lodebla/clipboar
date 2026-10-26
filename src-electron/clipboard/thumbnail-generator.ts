import type {
  HistoryPayload,
  HistoryThumbnail,
} from "../../src/shared/history-repository";
import type { DesktopThumbnailGenerator } from "../repository/types";

/**
 * Desktop image and image-file thumbnails (required for image clips).
 * Dimensions match the browser thumbnail service (image rows span the full
 * Tooltip width); the rendition is PNG because Electron's `nativeImage`
 * cannot encode WebP, so its byte cap is twice the browser's WebP cap.
 */
export const DESKTOP_THUMBNAIL_MAX_WIDTH = 640;
export const DESKTOP_THUMBNAIL_MAX_HEIGHT = 480;
export const DESKTOP_THUMBNAIL_MAX_BYTES = 256 * 1024;
const SHRINK_FACTOR = 0.75;

/** The slice of Electron's `NativeImage` the generator needs. */
export interface ThumbnailImage {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width: number; height: number; quality?: "good" }): ThumbnailImage;
  toDataURL(): string;
}

export function createDesktopThumbnailGenerator(
  fromDataUrl: (dataUrl: string) => ThumbnailImage,
  fromPath?: (path: string) => ThumbnailImage,
): DesktopThumbnailGenerator {
  return {
    maxWidth: DESKTOP_THUMBNAIL_MAX_WIDTH,
    maxHeight: DESKTOP_THUMBNAIL_MAX_HEIGHT,
    maxBytes: DESKTOP_THUMBNAIL_MAX_BYTES,
    async generate(
      payload: HistoryPayload,
      mediaRevision: number,
    ): Promise<HistoryThumbnail> {
      const file = payload.type === "file" ? payload.files?.find(entry => entry.preview?.kind === "image") : undefined;
      const image = file && fromPath ? fromPath(file.path) : fromDataUrl(payload.content);
      if (image.isEmpty()) throw new Error("THUMBNAIL_SOURCE_INVALID");
      const original = image.getSize();
      const scale = Math.min(
        1,
        DESKTOP_THUMBNAIL_MAX_WIDTH / original.width,
        DESKTOP_THUMBNAIL_MAX_HEIGHT / original.height,
      );
      let width = Math.max(1, Math.round(original.width * scale));
      let height = Math.max(1, Math.round(original.height * scale));

      for (;;) {
        const dataUrl = image.resize({ width, height, quality: "good" }).toDataURL();
        const byteLength = Buffer.byteLength(dataUrl, "utf8");
        // A thumbnail must never be the original bytes; an image already
        // inside the bounds gets a smaller (or, at 1 px, a 2 px) rendition.
        if (dataUrl === payload.content) {
          if (width === 1 && height === 1) {
            width = 2;
            height = 2;
          } else {
            width = Math.max(1, Math.floor(width / 2));
            height = Math.max(1, Math.floor(height / 2));
          }
          continue;
        }
        if (byteLength <= DESKTOP_THUMBNAIL_MAX_BYTES) {
          return {
            id: payload.id,
            dataUrl,
            width,
            height,
            format: "image/png",
            byteLength,
            mediaRevision,
          };
        }
        if (width === 1 && height === 1) throw new Error("THUMBNAIL_TOO_LARGE");
        width = Math.max(1, Math.floor(width * SHRINK_FACTOR));
        height = Math.max(1, Math.floor(height * SHRINK_FACTOR));
      }
    },
  };
}
