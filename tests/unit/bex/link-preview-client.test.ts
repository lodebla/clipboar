import { describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import {
  createBexSurfaceClient,
  type BexRuntimePort,
} from "../../../src-bex/tooltip/bex-surface-client";
import { CLIPBOARD_MESSAGES } from "../../../src/shared/clipboard-messages";
import type { LinkPreview } from "../../../src/shared/link-preview";

vi.mock("webextension-polyfill", () => ({ default: { runtime: {} } }));

const preview: LinkPreview = {
  url: "https://example.com/",
  title: "Example",
};

function runtime(): BexRuntimePort & { sendMessage: Mock } {
  return {
    sendMessage: vi.fn(async () => ({ success: true, preview })),
    onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
  };
}

describe("browser link preview surface client", () => {
  it("deduplicates in-flight reads and requests again after completion", async () => {
    const port = runtime();
    const client = createBexSurfaceClient(port);
    const first = client.getLinkPreview!("clip-1");
    const second = client.getLinkPreview!("clip-1");

    expect(second).toBe(first);
    await expect(first).resolves.toEqual(preview);
    expect(port.sendMessage).toHaveBeenCalledOnce();

    await expect(client.getLinkPreview!("clip-1")).resolves.toEqual(preview);
    expect(port.sendMessage).toHaveBeenCalledTimes(2);
    expect(port.sendMessage).toHaveBeenCalledWith({
      type: CLIPBOARD_MESSAGES.getLinkPreview,
      data: { id: "clip-1" },
    });
  });

  it("uses separate in-flight request maps for each SurfaceClient instance", async () => {
    const port = runtime();
    const first = createBexSurfaceClient(port);
    const second = createBexSurfaceClient(port);

    await Promise.all([
      first.getLinkPreview!("clip-1"),
      second.getLinkPreview!("clip-1"),
    ]);

    expect(port.sendMessage).toHaveBeenCalledTimes(2);
  });
});
