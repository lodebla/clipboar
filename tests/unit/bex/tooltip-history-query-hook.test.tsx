import { h, render } from "preact";
import { useEffect } from "preact/hooks";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  useTooltipHistoryQuery,
  type TooltipHistoryQueryState,
} from "../../../src-bex/tooltip/hooks/useTooltipHistoryQuery";
import type { HistoryPage } from "../../../src/shared/history-query";
import type { TooltipHistoryQuery } from "../../../src-bex/tooltip/loadItems";

const container = document.createElement("div");
document.body.appendChild(container);

function page(id: string): HistoryPage {
  return {
    success: true,
    items: [
      {
        id,
        timestamp: 1,
        type: "text",
        preview: id,
        isPinned: false,
        source: "extension",
        hasPayload: true,
        thumbnailState: "missing",
      },
    ],
    revision: 1,
    token: 1,
    hasMore: false,
    reset: false,
    facets: { tabCounts: { all: 1 }, languages: [], apps: [], formats: [] },
  };
}

function Harness(props: {
  query: string;
  requester: (query: TooltipHistoryQuery) => Promise<HistoryPage>;
  onState: (state: TooltipHistoryQueryState) => void;
  app?: string;
  format?: string;
}) {
  const state = useTooltipHistoryQuery({
    query: props.query,
    category: "all",
    filters: { date: "all", pin: "all", source: "all", language: "", app: props.app || "", format: props.format || "" },
    requester: props.requester,
  });
  useEffect(() => props.onState(state), [state, props]);
  return null;
}

afterEach(() => {
  render(null, container);
  vi.useRealTimers();
});

describe("useTooltipHistoryQuery", () => {
  it("refreshes requests when only app or file format changes", async () => {
    vi.useFakeTimers();
    const requester = vi.fn(async () => page("result"));
    const onState = vi.fn();
    await act(async () => render(h(Harness, { query: "", requester, onState }), container));
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    await act(async () => render(h(Harness, { query: "", requester, onState, app: "/editor" }), container));
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    expect(requester).toHaveBeenLastCalledWith(expect.objectContaining({ filters: expect.objectContaining({ app: "/editor", format: "" }) }));
    await act(async () => render(h(Harness, { query: "", requester, onState, app: "/editor", format: "png" }), container));
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    expect(requester).toHaveBeenCalledTimes(3);
    expect(requester).toHaveBeenLastCalledWith(expect.objectContaining({ filters: expect.objectContaining({ app: "/editor", format: "png" }) }));
  });
  it("keeps results from the previous query while the next query is pending", async () => {
    vi.useFakeTimers();
    const requester = vi.fn(async (request: TooltipHistoryQuery) =>
      page(request.query),
    );
    let current: TooltipHistoryQueryState | undefined;
    const onState = (state: TooltipHistoryQueryState) => {
      current = state;
    };

    await act(async () => {
      render(h(Harness, { query: "alpha", requester, onState }), container);
      await Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    await act(async () => Promise.resolve());
    expect(current?.items.map((entry) => entry.id)).toEqual(["alpha"]);

    await act(async () => {
      render(h(Harness, { query: "beta", requester, onState }), container);
      await Promise.resolve();
    });

    expect(current?.items.map((entry) => entry.id)).toEqual(["alpha"]);
  });

  it("debounces search and ignores an older response", async () => {
    vi.useFakeTimers();
    const resolvers = new Map<string, (value: HistoryPage) => void>();
    const requester = vi.fn(
      (request: TooltipHistoryQuery) =>
        new Promise<HistoryPage>((resolve) => {
          resolvers.set(request.query, resolve);
        }),
    );
    let current: TooltipHistoryQueryState | undefined;
    const onState = (state: TooltipHistoryQueryState) => {
      current = state;
    };

    await act(async () => {
      render(h(Harness, { query: "a", requester, onState }), container);
      await Promise.resolve();
    });
    await act(async () => {
      render(h(Harness, { query: "ab", requester, onState }), container);
      await Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(119); });
    expect(requester).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(requester).toHaveBeenCalledTimes(1);
    expect(requester.mock.calls[0][0].query).toBe("ab");

    await act(async () => {
      render(h(Harness, { query: "abc", requester, onState }), container);
      await Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    resolvers.get("abc")!(page("new"));
    await act(async () => Promise.resolve());
    resolvers.get("ab")!(page("old"));
    await act(async () => Promise.resolve());

    expect(current?.items.map((entry) => entry.id)).toEqual(["new"]);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(requester).toHaveBeenCalledTimes(2);
  });

  it("treats a superseded (stale) page as no failure and keeps the shown results", async () => {
    vi.useFakeTimers();
    const requester = vi.fn(async (request: TooltipHistoryQuery) =>
      request.query === "beta"
        ? { ...page("beta"), success: false, stale: true, items: [] }
        : page(request.query),
    );
    let current: TooltipHistoryQueryState | undefined;
    const onState = (state: TooltipHistoryQueryState) => {
      current = state;
    };

    await act(async () => {
      render(h(Harness, { query: "alpha", requester, onState }), container);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    await act(async () => Promise.resolve());
    await act(async () => {
      render(h(Harness, { query: "beta", requester, onState }), container);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    await act(async () => Promise.resolve());

    expect(requester).toHaveBeenCalledWith(expect.objectContaining({ query: "beta" }));
    expect(current?.error).toBeNull();
    expect(current?.items.map((entry) => entry.id)).toEqual(["alpha"]);
  });

  it("reports a real failure and clears it on the next successful page", async () => {
    vi.useFakeTimers();
    const requester = vi.fn(async (request: TooltipHistoryQuery) =>
      request.query === "beta"
        ? { ...page("beta"), success: false, error: "boom", items: [] }
        : page(request.query),
    );
    let current: TooltipHistoryQueryState | undefined;
    const onState = (state: TooltipHistoryQueryState) => {
      current = state;
    };

    await act(async () => {
      render(h(Harness, { query: "beta", requester, onState }), container);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    await act(async () => Promise.resolve());
    expect(current?.error).toBe("boom");

    await act(async () => {
      render(h(Harness, { query: "gamma", requester, onState }), container);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    await act(async () => Promise.resolve());
    expect(current?.error).toBeNull();
    expect(current?.items.map((entry) => entry.id)).toEqual(["gamma"]);
  });
});
