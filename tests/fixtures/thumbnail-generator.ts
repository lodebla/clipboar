import type { DesktopThumbnailGenerator } from "../../src-electron/repository/types";

export const thumbnailGenerator: DesktopThumbnailGenerator = {
  maxWidth: 32,
  maxHeight: 32,
  async generate(payload, mediaRevision) {
    const dataUrl = "data:image/png;base64,AA==";
    return { id: payload.id, dataUrl, width: 1, height: 1, format: "image/png", byteLength: Buffer.byteLength(dataUrl), mediaRevision };
  },
};
