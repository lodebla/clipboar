import { describe, expect, it, vi } from "vitest";
import { createBexSurfaceClient, type BexHistoryPort } from "../../../src-bex/tooltip/bex-surface-client";
import { CLIPBOARD_MESSAGES } from "../../../src/shared/clipboard-messages";

vi.mock("webextension-polyfill", () => ({ default: { runtime: {} } }));

function port() {
  const messages = new Set<(message: unknown) => void>();
  const disconnects = new Set<() => void>();
  const connection: BexHistoryPort = {
    onMessage: { addListener: (fn) => { messages.add(fn); }, removeListener: (fn) => { messages.delete(fn); } },
    onDisconnect: { addListener: (fn) => { disconnects.add(fn); }, removeListener: (fn) => { disconnects.delete(fn); } },
    disconnect: vi.fn(() => { for (const fn of [...disconnects]) fn(); }),
  };
  return { connection, emit: (message: unknown) => { for (const fn of messages) fn(message); } };
}

describe("popup history connection", () => {
  it("delivers history and slot invalidations through its port, then stops on unsubscribe", () => {
    const first = port();
    const runtime = { sendMessage: vi.fn(), onMessage: { addListener: vi.fn(), removeListener: vi.fn() } };
    const client = createBexSurfaceClient(runtime, first.connection);
    const events: unknown[] = [];
    const stop = client.subscribe((event) => events.push(event));
    first.emit({ type: CLIPBOARD_MESSAGES.tooltipHistoryInvalidated, data: { revision: 7, reason: "delete" } });
    first.emit({ type: CLIPBOARD_MESSAGES.quickArmoryInvalidated });
    expect(events).toEqual([{ type: "history-invalidated", revision: 7 }, { type: "quick-armory-invalidated" }]);
    stop();
    first.emit({ type: CLIPBOARD_MESSAGES.tooltipHistoryInvalidated, data: { revision: 8 } });
    expect(events).toHaveLength(2);
    expect(first.connection.disconnect).toHaveBeenCalledOnce();
  });

  it("reconnects on the next query after worker disconnect and retains subscriptions", async () => {
    const first = port();
    const second = port();
    const runtime = {
      sendMessage: vi.fn().mockResolvedValue({ revision: 9, items: [], total: 0 }),
      connect: vi.fn(() => second.connection),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    };
    const client = createBexSurfaceClient(runtime, first.connection);
    const events: unknown[] = [];
    const stop = client.subscribe((event) => events.push(event));
    first.connection.disconnect();
    await client.queryHistory({ requestId: 1, query: "", category: "all", limit: 50 } as never);
    second.emit({ type: CLIPBOARD_MESSAGES.tooltipHistoryInvalidated, data: { revision: 9, reason: "add" } });
    expect(events).toEqual([{ type: "history-invalidated", revision: 9 }]);
    expect(runtime.connect).toHaveBeenCalledWith({ name: "history-panel" });
    stop();
    expect(second.connection.disconnect).toHaveBeenCalledOnce();
  });
});
