import { describe, expect, it } from "vitest";
import { parseCopyItemsRequest } from "../../../src/desktop-bridge/validation";

describe("multi-paste request boundary", () => {
  it.each(['newline', 'space', 'none'] as const)("preserves selection order and %s separator", separator => {
    expect(parseCopyItemsRequest({ itemIds: ['second', 'first'], source: 'tooltip', separator })).toEqual({ itemIds: ['second', 'first'], source: 'tooltip', separator });
  });
  it.each([
    { itemIds: [], source: 'tooltip' },
    { itemIds: ['a'], source: 'tooltip', separator: 'html' },
    { itemIds: ['a'], source: 'tooltip', separator: undefined },
    { itemIds: ['a'], source: 'tooltip', content: 'forged plaintext' },
    { itemIds: ['a\0'], source: 'tooltip' },
    { itemIds: Array(501).fill('a'), source: 'tooltip' },
  ])("rejects hostile or malformed payload %#", request => {
    expect(parseCopyItemsRequest(request)).toBeNull();
  });
});
