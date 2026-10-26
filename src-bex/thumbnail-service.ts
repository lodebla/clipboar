import type {
  HistoryCatalogSnapshot,
  HistoryPayload,
  HistoryThumbnail,
  HistoryThumbnailState,
} from "../src/shared/history-repository";
import type { HistoryThumbnailResponse } from "../src/shared/history-query";

/**
 * Image rows show the thumbnail across the full Tooltip width (about 500 CSS
 * px), so it is bounded at twice the old 320×240 to stay sharp; an encoding
 * over the byte cap retries once at half size before failing.
 */
export const THUMBNAIL_MAX_WIDTH = 640;
export const THUMBNAIL_MAX_HEIGHT = 480;
export const THUMBNAIL_MAX_BYTES = 128 * 1024;
export const THUMBNAIL_WEBP_QUALITY = 0.75;
export const THUMBNAIL_FAILURE_COOLDOWN_MS = 5 * 60_000;

interface ThumbnailRepository {
  getCatalogSnapshot(): Promise<HistoryCatalogSnapshot>;
  getPayload(id: string): Promise<HistoryPayload | null>;
  getThumbnail(id: string): Promise<HistoryThumbnail | null>;
  saveThumbnail(
    thumbnail: Omit<HistoryThumbnail, "mediaRevision">,
  ): Promise<HistoryThumbnail>;
  setThumbnailState(
    id: string,
    state: HistoryThumbnailState,
    retryAt?: number,
  ): Promise<HistoryCatalogSnapshot>;
}

export interface DecodedThumbnailSource {
  width: number;
  height: number;
  encode(
    format: "image/webp" | "image/png",
    quality: number | undefined,
    width: number,
    height: number,
  ): Promise<string | null>;
  close(): void;
}

export interface ThumbnailCodec {
  decode(dataUrl: string): Promise<DecodedThumbnailSource>;
}

interface ThumbnailOptions {
  now?: () => number;
  failureCooldownMs?: number;
}

export class ThumbnailService {
  private readonly operations = new Map<string, Promise<HistoryThumbnailResponse>>();
  private readonly queue: Array<{
    run: () => Promise<HistoryThumbnailResponse>;
    resolve: (value: HistoryThumbnailResponse) => void;
    reject: (error: unknown) => void;
  }> = [];
  private active = false;
  private readonly now: () => number;
  private readonly failureCooldownMs: number;

  constructor(
    private readonly repository: ThumbnailRepository,
    private readonly codec: ThumbnailCodec = browserThumbnailCodec,
    options: ThumbnailOptions = {},
  ) {
    this.now = options.now || Date.now;
    this.failureCooldownMs =
      options.failureCooldownMs ?? THUMBNAIL_FAILURE_COOLDOWN_MS;
  }

  getOrCreate(id: string): Promise<HistoryThumbnailResponse> {
    const existing = this.operations.get(id);
    if (existing) return existing;
    const operation = this.lookupOrQueue(id).finally(() => {
      this.operations.delete(id);
    });
    this.operations.set(id, operation);
    return operation;
  }

  private async lookupOrQueue(id: string): Promise<HistoryThumbnailResponse> {
    const thumbnail = await this.repository.getThumbnail(id);
    if (thumbnail)
      return { success: true, id, thumbnail, state: "ready" };
    const snapshot = await this.repository.getCatalogSnapshot();
    const entry = snapshot.entries.find((value) => value.id === id);
    if (!entry)
      return { success: false, id, state: "missing", error: "Clipboard item no longer exists" };
    if (entry.type !== "image")
      return { success: false, id, state: "missing", error: "Clipboard item is not an image" };
    if (
      entry.thumbnailState === "failed" &&
      (entry.thumbnailRetryAt || 0) > this.now()
    ) {
      return { success: false, id, state: "failed", error: "Thumbnail generation is cooling down" };
    }
    return new Promise<HistoryThumbnailResponse>((resolve, reject) => {
      this.queue.push({ run: () => this.generate(id), resolve, reject });
      this.pump();
    });
  }

  private pump(): void {
    if (this.active) return;
    const job = this.queue.shift();
    if (!job) return;
    this.active = true;
    void job.run().then(job.resolve, job.reject).finally(() => {
      this.active = false;
      this.pump();
    });
  }

  private async generate(id: string): Promise<HistoryThumbnailResponse> {
    await this.repository.setThumbnailState(id, "pending");
    const payload = await this.repository.getPayload(id);
    if (!payload || payload.type !== "image")
      return this.fail(id, "Original image payload is missing");
    let decoded: DecodedThumbnailSource | null = null;
    try {
      decoded = await this.codec.decode(payload.content);
      const bounded = boundedSize(decoded.width, decoded.height);
      const originalBytes = encodedBytes(payload.content);
      for (const scale of [1, 0.5]) {
        const width = Math.max(1, Math.round(bounded.width * scale));
        const height = Math.max(1, Math.round(bounded.height * scale));
        let format: "image/webp" | "image/png" = "image/webp";
        let dataUrl = await decoded.encode(
          format,
          THUMBNAIL_WEBP_QUALITY,
          width,
          height,
        );
        if (!dataUrl || !dataUrl.startsWith("data:image/webp")) {
          format = "image/png";
          dataUrl = await decoded.encode(format, undefined, width, height);
        }
        if (!dataUrl) return this.fail(id, "Thumbnail encoding failed");
        const byteLength = encodedBytes(dataUrl);
        if (
          byteLength > THUMBNAIL_MAX_BYTES ||
          byteLength > Math.floor(originalBytes / 2)
        ) {
          continue;
        }
        const saved = await this.repository.saveThumbnail({
          id,
          dataUrl,
          width,
          height,
          format,
          byteLength,
        });
        return { success: true, id, thumbnail: saved, state: "ready" };
      }
      return this.fail(id, "Thumbnail would not reduce the original payload");
    } catch (error) {
      return this.fail(
        id,
        error instanceof Error ? error.message : "Thumbnail generation failed",
      );
    } finally {
      decoded?.close();
    }
  }

  private async fail(id: string, error: string): Promise<HistoryThumbnailResponse> {
    await this.repository.setThumbnailState(
      id,
      "failed",
      this.now() + this.failureCooldownMs,
    );
    return { success: false, id, state: "failed", error };
  }
}

export function boundedSize(
  sourceWidth: number,
  sourceHeight: number,
): { width: number; height: number } {
  const width = Math.max(1, sourceWidth);
  const height = Math.max(1, sourceHeight);
  const scale = Math.min(
    1,
    THUMBNAIL_MAX_WIDTH / width,
    THUMBNAIL_MAX_HEIGHT / height,
  );
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

const browserThumbnailCodec: ThumbnailCodec = {
  async decode(dataUrl) {
    const response = await fetch(dataUrl);
    const bitmap = await createImageBitmap(await response.blob());
    return {
      width: bitmap.width,
      height: bitmap.height,
      async encode(format, quality, width, height) {
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext("2d");
        if (!context) return null;
        context.drawImage(bitmap, 0, 0, width, height);
        const blob = await canvas.convertToBlob({ type: format, quality });
        if (format === "image/webp" && blob.type !== "image/webp") return null;
        return blobToDataUrl(blob);
      },
      close() {
        bitmap.close();
      },
    };
  },
};

async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return `data:${blob.type};base64,${btoa(binary)}`;
}

function encodedBytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
