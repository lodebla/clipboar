import { describe, expect, it } from "vitest";
import { prioritizeSuggestions } from "../../../src/shared/paste-suggestions";

describe("destination suggestions", () => {
  it("leaves pins in place, keeps recency for ties and never reaches into the next page", () => {
    const clips = ["a", "b", "pin", "c", "d", "e", "next"].map((id) => ({ id, isPinned: id === "pin" }));
    const ranked = prioritizeSuggestions(clips, ["missing", "pin", "e", "next", "d"], 6);
    expect(ranked.map(({ id }) => id)).toEqual(["e", "d", "pin", "a", "b", "c", "next"]);
    expect(clips.map(({ id }) => id)).toEqual(["a", "b", "pin", "c", "d", "e", "next"]);
  });
});
