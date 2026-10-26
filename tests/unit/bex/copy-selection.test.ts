import { describe, expect, it } from "vitest";
import { extractCopiedText } from "../../../src-bex/copy-selection";

function copyEvent(overrides: Record<string, unknown> = {}) {
  return {
    clipboardData: { getData: () => "" },
    target: null,
    ...overrides,
  } as unknown as ClipboardEvent;
}

describe("extractCopiedText", () => {
  it("prefers explicit clipboardData text", () => {
    const selection = document.createElement("p");
    selection.textContent = "selection fallback";
    document.body.append(selection);
    const range = document.createRange();
    range.selectNodeContents(selection);
    const browserSelection = window.getSelection()!;
    browserSelection.removeAllRanges();
    browserSelection.addRange(range);

    expect(
      extractCopiedText(
        copyEvent({
          clipboardData: { getData: () => "clipboard text" },
        }),
      ),
    ).toBe("clipboard text");
    selection.remove();
    browserSelection.removeAllRanges();
  });

  it("falls back to a normal document selection", () => {
    const source = document.createElement("p");
    source.textContent = "document selection";
    document.body.append(source);
    const range = document.createRange();
    range.selectNodeContents(source);
    const browserSelection = window.getSelection()!;
    browserSelection.removeAllRanges();
    browserSelection.addRange(range);

    expect(extractCopiedText(copyEvent())).toBe("document selection");
    source.remove();
    browserSelection.removeAllRanges();
  });

  it("extracts the selected substring from an input and textarea", () => {
    const input = document.createElement("input");
    input.value = "alpha beta";
    input.setSelectionRange(6, 10);
    document.body.append(input);
    expect(extractCopiedText(copyEvent({ target: input }))).toBe("beta");

    const textarea = document.createElement("textarea");
    textarea.value = "one two";
    textarea.setSelectionRange(4, 7);
    document.body.append(textarea);
    expect(extractCopiedText(copyEvent({ target: textarea }))).toBe("two");
    input.remove();
    textarea.remove();
  });

  it("uses document selection for contenteditable", () => {
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    editable.textContent = "editable copy";
    document.body.append(editable);
    const range = document.createRange();
    range.selectNodeContents(editable);
    const browserSelection = window.getSelection()!;
    browserSelection.removeAllRanges();
    browserSelection.addRange(range);

    expect(extractCopiedText(copyEvent({ target: editable }))).toBe(
      "editable copy",
    );
    editable.remove();
    browserSelection.removeAllRanges();
  });

  it("returns empty text for collapsed or unavailable selections", () => {
    const input = document.createElement("input");
    input.value = "not copied";
    input.setSelectionRange(2, 2);
    document.body.append(input);
    expect(extractCopiedText(copyEvent({ target: input }))).toBe("");

    const browserSelection = window.getSelection()!;
    browserSelection.removeAllRanges();
    expect(extractCopiedText(copyEvent())).toBe("");
    input.remove();
  });
});
