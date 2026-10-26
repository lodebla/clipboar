import { describe, expect, it } from "vitest";
import { resolveQuickPasteItem } from "../../../src/shared/quick-paste";

const history = [
  { id: "pinned", timestamp: 1 },
  { id: "newest", timestamp: 3 },
  { id: "second", timestamp: 2 },
];
describe("resolveQuickPasteItem", () => {
  it("uses capture recency independent of pinned display ordering", () => {
    expect(resolveQuickPasteItem(history, [], 1)?.id).toBe("newest");
    expect(resolveQuickPasteItem(history, [], 2)?.id).toBe("second");
    expect(history[0]?.id).toBe("pinned");
  });
  it("uses assignments exclusively, leaving empty and stale slots empty", () => {
    const slots = [{ slot: 2 as const, itemId: "pinned" }];
    expect(resolveQuickPasteItem(history, slots, 2)?.id).toBe("pinned");
    expect(resolveQuickPasteItem(history, slots, 1)).toBeNull();
    expect(resolveQuickPasteItem(history, [{ slot: 1, itemId: "gone" }], 1)).toBeNull();
  });
  it("returns nothing for short history or invalid indexes", () => {
    for (const index of [0, 4, 9, 10, 1.5]) expect(resolveQuickPasteItem(history, [], index)).toBeNull();
  });
});
