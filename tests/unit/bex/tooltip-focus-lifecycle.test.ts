import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getRestorableInput,
  restoreInputFocus,
} from "../../../src-bex/tooltip/focusLifecycle";

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("tooltip focus lifecycle", () => {
  it("restores a connected text input without scrolling", () => {
    const input = document.createElement("input");
    document.body.appendChild(input);
    const focus = vi.spyOn(input, "focus");

    expect(restoreInputFocus(input)).toBe(true);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("rejects detached and non-text targets", () => {
    const detached = document.createElement("textarea");
    const button = document.createElement("button");
    document.body.appendChild(button);

    expect(getRestorableInput(detached)).toBeNull();
    expect(getRestorableInput(button)).toBeNull();
    expect(restoreInputFocus(detached)).toBe(false);
  });

  it("accepts a connected contenteditable target", () => {
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    document.body.appendChild(editable);

    expect(getRestorableInput(editable)).toBe(editable);
  });
});
