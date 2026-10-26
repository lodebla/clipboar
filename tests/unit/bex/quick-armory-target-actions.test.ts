import { afterEach, describe, expect, it, vi } from "vitest";
import {
  copyPayload,
  insertTextIntoTarget,
  pasteImageIntoTarget,
} from "../../../src-bex/quick-armory/target-actions";

const originalClipboard = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);
const originalExecCommand = Object.getOwnPropertyDescriptor(
  document,
  "execCommand",
);

function installClipboard(clipboard: Partial<Clipboard>) {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: clipboard,
  });
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  if (originalExecCommand)
    Object.defineProperty(document, "execCommand", originalExecCommand);
  else Reflect.deleteProperty(document, "execCommand");
  Reflect.deleteProperty(globalThis, "ClipboardItem");
});

// The eight-byte PNG signature, as a real image data URL would start.
const PNG_HEADER = "data:image/png;base64,iVBORw0KGgo=";

describe("Quick Armory target actions", () => {
  it("inserts text into a valid target without touching tooltip state", () => {
    const input = document.createElement("textarea");
    input.value = "before";
    input.setSelectionRange(6, 6);
    document.body.append(input);

    expect(insertTextIntoTarget(input, " after")).toBe(true);
    expect(input.value).toBe("before after");
  });

  it("rejects a disconnected target", () => {
    expect(insertTextIntoTarget(document.createElement("textarea"), "text")).toBe(
      false,
    );
  });

  it("propagates a failed contenteditable text insertion", () => {
    const target = document.createElement("div");
    target.contentEditable = "true";
    document.body.append(target);
    const execCommand = vi.fn(() => false);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    });

    expect(insertTextIntoTarget(target, "text")).toBe(false);
    expect(execCommand).toHaveBeenCalledWith("insertText", false, "text");
  });

  it("inserts an image into a connected contenteditable target", async () => {
    const target = document.createElement("div");
    target.contentEditable = "true";
    document.body.append(target);

    await expect(
      pasteImageIntoTarget(target, "data:image/png;base64,ORIGINAL_IMAGE"),
    ).resolves.toBe("inserted");
    expect(target.querySelector("img")?.getAttribute("src")).toBe(
      "data:image/png;base64,ORIGINAL_IMAGE",
    );
  });

  it("copies an image payload when a text input cannot contain an image", async () => {
    const input = document.createElement("input");
    input.type = "text";
    document.body.append(input);
    const write = vi.fn(async () => undefined);
    installClipboard({ write });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(_items: Record<string, Blob>) {}
      },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        blob: async () => new Blob(["image"], { type: "image/png" }),
      })),
    );

    await expect(
      pasteImageIntoTarget(input, "data:image/png;base64,ORIGINAL_IMAGE"),
    ).resolves.toBe("copied");
    expect(write).toHaveBeenCalledOnce();
  });

  it("hands the image to a page that handles paste, like a real Ctrl+V", async () => {
    const target = document.createElement("textarea");
    document.body.append(target);
    const received: { type: string; bytes: number[] }[] = [];
    target.addEventListener("paste", (event) => {
      const file = (event as ClipboardEvent).clipboardData?.files[0];
      if (!file) return;
      event.preventDefault();
      void file.arrayBuffer().then((buffer) =>
        received.push({ type: file.type, bytes: [...new Uint8Array(buffer)] }),
      );
    });
    const write = vi.fn(async () => undefined);
    installClipboard({ write });

    await expect(pasteImageIntoTarget(target, PNG_HEADER)).resolves.toBe("inserted");
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({ type: "image/png", bytes: [137, 80, 78, 71, 13, 10, 26, 10] });
    expect(write).not.toHaveBeenCalled();
  });

  it("lets a contenteditable editor take the pasted file instead of a raw <img>", async () => {
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    document.body.append(editor);
    editor.addEventListener("paste", (event) => event.preventDefault());

    await expect(pasteImageIntoTarget(editor, PNG_HEADER)).resolves.toBe("inserted");
    expect(editor.querySelector("img")).toBeNull();
  });

  it("reports a field that cannot hold images without copying when the caller copies", async () => {
    const input = document.createElement("input");
    document.body.append(input);
    const write = vi.fn(async () => undefined);
    installClipboard({ write });

    await expect(
      pasteImageIntoTarget(input, PNG_HEADER, { copyFallback: false }),
    ).resolves.toBe("failed");
    expect(write).not.toHaveBeenCalled();
  });

  it("copies textual payloads without retaining them in an action result", async () => {
    const writeText = vi.fn(async () => undefined);
    installClipboard({ writeText });

    await expect(
      copyPayload({ type: "text", content: "original text" }),
    ).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("original text");
  });
});
