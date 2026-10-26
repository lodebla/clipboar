import { describe, expect, it, vi } from "vitest";
import { HistoryThumbnailClient } from "../../../src/shared/history-thumbnail-client";

describe("HistoryThumbnailClient", () => {
  it("limits fetch concurrency to two", async () => {
    const releases: Array<() => void> = [];
    let active = 0;
    let maximum = 0;
    const loader = vi.fn(async (id: string) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return `thumb:${id}`;
    });
    const client = new HistoryThumbnailClient(loader, 2);
    const leases = ["1", "2", "3"].map((id) => client.request(id));
    await Promise.resolve();
    expect(loader).toHaveBeenCalledTimes(2);
    releases.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(3));
    releases.splice(0).forEach((release) => release());
    await Promise.all(leases.map(({ promise }) => promise));
    expect(maximum).toBe(2);
  });

  it("cancels queued rows that leave the visibility window", async () => {
    let release!: () => void;
    const loader = vi.fn(async (id: string) => {
      if (id === "1") await new Promise<void>((resolve) => { release = resolve; });
      return `thumb:${id}`;
    });
    const client = new HistoryThumbnailClient(loader, 1);
    const first = client.request("1");
    const queued = client.request("2");
    queued.cancel();
    await Promise.resolve();
    release();

    await expect(first.promise).resolves.toBe("thumb:1");
    await expect(queued.promise).resolves.toBe("");
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("deduplicates in-flight requests and reuses the session cache", async () => {
    const loader = vi.fn(async (id: string) => `thumb:${id}`);
    const client = new HistoryThumbnailClient(loader, 2);

    const first = client.request("1");
    const second = client.request("1");
    await expect(Promise.all([first.promise, second.promise]))
      .resolves.toEqual(["thumb:1", "thumb:1"]);
    await expect(client.request("1").promise).resolves.toBe("thumb:1");
    expect(loader).toHaveBeenCalledTimes(1);
  });
});
