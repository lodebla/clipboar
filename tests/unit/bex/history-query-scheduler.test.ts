import { describe, expect, it, vi } from "vitest";
import { HistoryQueryScheduler } from "../../../src-bex/history-query-scheduler";
import type { HistoryPage, HistoryQuery } from "../../../src/shared/history-query";

function page(request: HistoryQuery): HistoryPage {
  return {
    success: true,
    items: [],
    revision: 1,
    token: request.token,
    hasMore: false,
    reset: false,
    facets: { tabCounts: {}, languages: [], apps: [], formats: [] },
  };
}

describe("HistoryQueryScheduler", () => {
  it("coalesces not-started typing requests per client and executes the latest", async () => {
    const callbacks: Array<() => void> = [];
    const execute = vi.fn(async (request: HistoryQuery) => page(request));
    const scheduler = new HistoryQueryScheduler(execute, (callback) => {
      callbacks.push(callback);
    });

    const first = scheduler.schedule({ clientId: "popup", token: 1, query: "a" });
    const second = scheduler.schedule({ clientId: "popup", token: 2, query: "ab" });
    const third = scheduler.schedule({ clientId: "popup", token: 3, query: "abc" });
    callbacks.splice(0).forEach((callback) => callback());

    const [firstPage, secondPage, thirdPage] = await Promise.all([first, second, third]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ token: 3, query: "abc" }));
    expect([firstPage.stale, secondPage.stale, thirdPage.stale]).toEqual([true, true, undefined]);
  });

  it("keeps independent popup and tooltip sessions", async () => {
    const callbacks: Array<() => void> = [];
    const execute = vi.fn(async (request: HistoryQuery) => page(request));
    const scheduler = new HistoryQueryScheduler(execute, (callback) => callbacks.push(callback));

    const popup = scheduler.schedule({ clientId: "popup", token: 1 });
    const tooltip = scheduler.schedule({ clientId: "tooltip-7", token: 1 });
    callbacks.splice(0).forEach((callback) => callback());
    await Promise.all([popup, tooltip]);

    expect(execute).toHaveBeenCalledTimes(2);
  });
});
