import { describe, expect, it, vi } from "vitest";
import { TooltipPayloadCache } from "../../../src-bex/tooltip/payloadCache";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("TooltipPayloadCache", () => {
  it("deduplicates ids and runs at most two payload requests concurrently", async () => {
    const pending = new Map<string, ReturnType<typeof deferred<string>>>();
    let active = 0;
    let maxActive = 0;
    const loader = vi.fn((id: string) => {
      const item = deferred<string>();
      pending.set(id, item);
      active += 1;
      maxActive = Math.max(maxActive, active);
      return item.promise.finally(() => {
        active -= 1;
      });
    });
    const cache = new TooltipPayloadCache(loader, 2);

    const first = cache.load("a");
    const duplicate = cache.load("a");
    const second = cache.load("b");
    const third = cache.load("c");

    expect(loader).toHaveBeenCalledTimes(2);
    pending.get("a")!.resolve("A");
    await first;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(loader).toHaveBeenCalledTimes(3);
    pending.get("b")!.resolve("B");
    pending.get("c")!.resolve("C");

    await expect(duplicate).resolves.toBe("A");
    await expect(second).resolves.toBe("B");
    await expect(third).resolves.toBe("C");
    expect(maxActive).toBe(2);
    await expect(cache.load("a")).resolves.toBe("A");
    expect(loader).toHaveBeenCalledTimes(3);
  });
});
