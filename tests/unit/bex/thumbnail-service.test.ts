import { describe, expect, it, vi } from "vitest";
import { ThumbnailService } from "../../../src-bex/thumbnail-service";
import type { HistoryThumbnail } from "../../../src/shared/history-repository";

function repository(original = "data:image/png;base64," + "A".repeat(2_000)) {
  let state: "missing" | "pending" | "ready" | "failed" = "missing";
  let thumbnail: HistoryThumbnail | null = null;
  return {
    getThumbnail: vi.fn(async () => thumbnail),
    getPayload: vi.fn(async () => ({ id: "image", type: "image" as const, content: original })),
    getCatalogSnapshot: vi.fn(async () => ({
      schemaVersion: 2 as const,
      revision: 1,
      mediaRevision: 0,
      entries: [{
        id: "image",
        timestamp: 1,
        type: "image" as const,
        isPinned: false,
        source: "extension" as const,
        preview: "",
        hasPayload: true,
        thumbnailState: state,
      }],
    })),
    setThumbnailState: vi.fn(async (_id: string, next: typeof state) => {
      state = next;
      return {} as never;
    }),
    saveThumbnail: vi.fn(async (input: Omit<HistoryThumbnail, "mediaRevision">) => {
      thumbnail = { ...input, mediaRevision: 1 };
      state = "ready";
      return thumbnail;
    }),
  };
}

describe("ThumbnailService", () => {
  it("preserves aspect ratio inside 640x480 and prefers WebP quality 0.75", async () => {
    const repo = repository();
    const encode = vi.fn(async () => "data:image/webp;base64," + "B".repeat(200));
    const service = new ThumbnailService(repo, {
      decode: async () => ({ width: 1600, height: 1000, encode, close: vi.fn() }),
    });

    const response = await service.getOrCreate("image");

    expect(encode).toHaveBeenCalledWith("image/webp", 0.75, 640, 400);
    expect(response.thumbnail).toMatchObject({ width: 640, height: 400, format: "image/webp" });
  });

  it("falls back to PNG when WebP encoding is unavailable", async () => {
    const repo = repository();
    const encode = vi.fn(async (format: string) =>
      format === "image/webp" ? null : "data:image/png;base64," + "C".repeat(100),
    );
    const service = new ThumbnailService(repo, {
      decode: async () => ({ width: 200, height: 800, encode, close: vi.fn() }),
    });

    const response = await service.getOrCreate("image");

    expect(encode).toHaveBeenNthCalledWith(2, "image/png", undefined, 120, 480);
    expect(response.thumbnail).toMatchObject({ width: 120, height: 480, format: "image/png" });
  });

  it("retries at half size when the full-size rendition is over the byte cap", async () => {
    const repo = repository("data:image/png;base64," + "A".repeat(2_000_000));
    const encode = vi.fn(async (_format: string, _quality: number | undefined, width: number) =>
      // Only the half-size rendition fits the 128 KiB cap.
      "data:image/webp;base64," + "B".repeat(width > 320 ? 200_000 : 50_000),
    );
    const service = new ThumbnailService(repo, {
      decode: async () => ({ width: 1280, height: 960, encode, close: vi.fn() }),
    });

    const response = await service.getOrCreate("image");

    expect(encode).toHaveBeenLastCalledWith("image/webp", 0.75, 320, 240);
    expect(response).toMatchObject({ state: "ready", thumbnail: { width: 320, height: 240 } });
  });

  it("rejects ineffective thumbnails and records a retry cooldown", async () => {
    const repo = repository("data:image/png;base64," + "A".repeat(400));
    const service = new ThumbnailService(repo, {
      decode: async () => ({
        width: 100,
        height: 100,
        encode: async () => "data:image/webp;base64," + "B".repeat(300),
        close: vi.fn(),
      }),
    }, { now: () => 1_000, failureCooldownMs: 5_000 });

    const response = await service.getOrCreate("image");

    expect(response.state).toBe("failed");
    expect(repo.saveThumbnail).not.toHaveBeenCalled();
    expect(repo.setThumbnailState).toHaveBeenLastCalledWith("image", "failed", 6_000);
  });

  it("deduplicates jobs and runs image decoding with concurrency one", async () => {
    const repo = repository();
    let active = 0;
    let maximum = 0;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const decode = vi.fn(async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await blocked;
      active -= 1;
      return {
        width: 20,
        height: 20,
        encode: async () => "data:image/webp;base64,SMALL",
        close: vi.fn(),
      };
    });
    const service = new ThumbnailService(repo, { decode });

    const first = service.getOrCreate("image");
    const duplicate = service.getOrCreate("image");
    await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
    release();
    await Promise.all([first, duplicate]);
    expect(maximum).toBe(1);
  });
});
