import { describe, expect, it, vi } from "vitest";
import { createQuickPasteCommandHandler } from "../../../src-bex/quick-paste-commands";
import type { HistoryCatalogSnapshot } from "../../../src/shared/history-repository";

describe("quick paste commands", () => {
  it("resolves only exact numbered commands and loads only the selected payload", async () => {
    const getPayload = vi.fn(async (id: string) => ({ id, content: id, type: "text" as const }));
    const paste = vi.fn();
    const handler = createQuickPasteCommandHandler({
      getCatalogSnapshot: async () => ({ entries: [{ id: "older", timestamp: 1 }, { id: "latest", timestamp: 2 }] }) as HistoryCatalogSnapshot,
      getSlots: async () => [], getPayload, paste,
    });
    expect(await handler("paste-item-1")).toBe(true);
    expect(getPayload).toHaveBeenCalledExactlyOnceWith("latest");
    expect(paste).toHaveBeenCalledWith({ id: "latest", content: "latest", type: "text" });
    expect(await handler("paste-1")).toBe(false);
    expect(await handler("paste-item-10")).toBe(false);
    await handler("paste-item-9");
    expect(paste).toHaveBeenCalledOnce();
  });
  it("does nothing for empty assigned slots and missing payloads", async () => {
    const paste = vi.fn();
    const handler = createQuickPasteCommandHandler({
      getCatalogSnapshot: async () => ({ entries: [{ id: "clip", timestamp: 1 }] }) as HistoryCatalogSnapshot,
      getSlots: async () => [{ slot: 2, itemId: "clip" }], getPayload: async () => null, paste,
    });
    await handler("paste-item-1");
    await handler("paste-item-2");
    expect(paste).not.toHaveBeenCalled();
  });
});
