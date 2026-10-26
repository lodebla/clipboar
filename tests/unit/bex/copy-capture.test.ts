import { describe, expect, it } from "vitest";
import { createDefaultUserSettings } from "../../../src/shared/data-contracts";
import * as copyCapture from "../../../src-bex/copy-capture";
import {
  captureExplicitCopyText,
  captureObservedText,
  type TextCaptureState,
} from "../../../src-bex/copy-capture";

describe("copy text capture boundary", () => {
  it("keeps explicit-copy async reads limited to image candidates", () => {
    const select = (copyCapture as Record<string, unknown>)
      .selectExplicitCopySupplementalTypes;
    expect(select).toBeTypeOf("function");

    expect(
      (select as (types: readonly string[]) => string[])([
        "text/plain",
        "text/html",
        "text/uri-list",
        "image/png",
      ]),
    ).toEqual(["text/uri-list", "image/png"]);
  });

  it("commits Firefox-shaped selected text with source metadata and suppresses identical polling", () => {
    const input = document.createElement("input");
    input.value = "Firefox selected text";
    input.setSelectionRange(0, input.value.length);
    document.body.append(input);
    const state: TextCaptureState = { lastClipboardText: "" };
    const sent: unknown[] = [];
    const event = {
      target: input,
      clipboardData: { getData: () => "" },
    } as unknown as ClipboardEvent;

    const copied = captureExplicitCopyText(
      event,
      state,
      createDefaultUserSettings(),
      { domain: "docs.example", pageTitle: "Documentation" },
      (item) => sent.push(item),
    );
    const polled = captureObservedText(
      "Firefox selected text",
      state,
      createDefaultUserSettings(),
      (item) => sent.push(item),
    );

    expect(copied?.sourceContext).toEqual({
      domain: "docs.example",
      pageTitle: "Documentation",
    });
    expect(polled).toBeNull();
    expect(sent).toHaveLength(1);
    input.remove();
  });

  it("leaves source metadata absent when polling discovers new text", () => {
    const state: TextCaptureState = { lastClipboardText: "" };
    const captured = captureObservedText(
      "outside browser",
      state,
      createDefaultUserSettings(),
      () => undefined,
    );

    expect(captured).toMatchObject({
      content: "outside browser",
      source: "extension",
    });
    expect(captured).not.toHaveProperty("sourceContext");
  });

  it("does not let a message failure escape the copy event", () => {
    const input = document.createElement("input");
    input.value = "copy that must not break the page";
    input.setSelectionRange(0, input.value.length);
    document.body.append(input);
    const state: TextCaptureState = { lastClipboardText: "" };
    const event = {
      target: input,
      clipboardData: { getData: () => "" },
    } as unknown as ClipboardEvent;

    expect(() =>
      captureExplicitCopyText(
        event,
        state,
        createDefaultUserSettings(),
        { domain: "docs.example", pageTitle: "Documentation" },
        () => {
          throw new Error("extension context invalidated");
        },
      ),
    ).not.toThrow();
    expect(state.lastClipboardText).toBe("copy that must not break the page");
    input.remove();
  });

  it("persists all custom-category fields from the configured rules", () => {
    const settings = {
      ...createDefaultUserSettings(),
      categoryRules: [
        {
          id: "errors",
          name: "Errors",
          regex: "^ERROR:",
          flags: "i",
          targetCategory: "custom" as const,
          customCategoryName: "Errors",
          exclusive: true,
        },
        {
          id: "tickets",
          name: "Tickets",
          regex: "\\bTKT-\\d{4,6}\\b",
          flags: "i",
          targetCategory: "custom" as const,
          customCategoryName: "Tickets",
          exclusive: false,
        },
      ],
    };

    expect(copyCapture.createTextClipboardItem("ERROR: boom", settings)).toMatchObject({
      type: "text",
      language: undefined,
      customCategory: "Errors",
      exclusiveCategory: "Errors",
    });
    expect(copyCapture.createTextClipboardItem("See TKT-12345", settings)).toMatchObject({
      type: "text",
      language: undefined,
      customCategory: "Tickets",
      exclusiveCategory: undefined,
    });
  });
});
