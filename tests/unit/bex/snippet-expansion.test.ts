// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  createSnippetExpansionController,
  detectSnippetToken,
  type SnippetClip,
  type SnippetExpansionController,
} from "../../../src-bex/snippet-expansion";

const snippet: SnippetClip = { type: "text", content: "expanded text" };
const controllers: SnippetExpansionController[] = [];

function appendInput(value: string, type = "text") {
  const input = document.createElement("input");
  input.type = type;
  input.value = value;
  document.body.append(input);
  input.setSelectionRange(value.length, value.length);
  return input;
}

function appendTextarea(value: string) {
  const textarea = document.createElement("textarea");
  textarea.value = value;
  document.body.append(textarea);
  textarea.setSelectionRange(value.length, value.length);
  return textarea;
}

function appendEditable(value: string) {
  const editable = document.createElement("div");
  editable.contentEditable = "true";
  editable.setAttribute("contenteditable", "true");
  // jsdom has Range/Selection but does not implement this browser property.
  Object.defineProperty(editable, "isContentEditable", { value: true });
  editable.textContent = value;
  document.body.append(editable);
  editable.focus();
  const range = document.createRange();
  range.selectNodeContents(editable);
  range.collapse(false);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  return editable;
}

function inputEvent(target: HTMLElement) {
  target.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
}

function keydown(target: HTMLElement, key: string) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  target.dispatchEvent(event);
  return event;
}

function startController(
  lookup: (tag: string) => Promise<SnippetClip | null>,
  enabled: () => boolean = () => true,
) {
  const controller = createSnippetExpansionController({
    document,
    enabled,
    lookup,
  });
  controller.start();
  controllers.push(controller);
  return controller;
}

async function warmLookup(target: HTMLElement) {
  inputEvent(target);
  await vi.waitFor(() => expect(lookup).toHaveBeenCalled());
  await Promise.resolve();
}

let lookup: Mock<(tag: string) => Promise<SnippetClip | null>>;

afterEach(() => {
  controllers.splice(0).forEach((controller) => controller.stop());
  document.body.replaceChildren();
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
});

describe("browser snippet expansion", () => {
  it("detects only a bounded tag at line start or after whitespace", () => {
    expect(detectSnippetToken("first line\n::Hello-world", 24)).toEqual({
      tag: "hello-world",
      start: 11,
      end: 24,
    });
    expect(detectSnippetToken("inside ::tag", 12)?.tag).toBe("tag");
    expect(detectSnippetToken("http://example.test/::tag", 25)).toBeNull();
    expect(detectSnippetToken(":::tag", 6)).toBeNull();
    expect(detectSnippetToken("prefix::tag", 11)).toBeNull();
    expect(detectSnippetToken(`::${"a".repeat(33)}`, 35)).toBeNull();
    expect(detectSnippetToken("::-tag", 6)).toBeNull();
  });

  it("replaces the token in an input while Space remains a native trailing space", async () => {
    lookup = vi.fn(async () => snippet);
    const controller = startController(lookup);
    const input = appendInput("::tag");
    await warmLookup(input);

    const event = keydown(input, " ");
    expect(event.defaultPrevented).toBe(false);
    input.setRangeText(" ", input.selectionStart!, input.selectionEnd!, "end");
    inputEvent(input);

    expect(input.value).toBe("expanded text ");
    expect(input.selectionStart).toBe(input.value.length);
    controller.stop();
  });

  it("replaces the token in a textarea and keeps Enter as a newline", async () => {
    lookup = vi.fn(async () => snippet);
    const controller = startController(lookup);
    const textarea = appendTextarea("::tag");
    await warmLookup(textarea);

    const event = keydown(textarea, "Enter");

    expect(event.defaultPrevented).toBe(true);
    expect(textarea.value).toBe("expanded text\n");
    expect(textarea.selectionStart).toBe(textarea.value.length);
    controller.stop();
  });

  it("replaces a contenteditable token and inserts a Tab without moving focus", async () => {
    lookup = vi.fn(async () => snippet);
    const controller = startController(lookup);
    const editable = appendEditable("::tag");
    await warmLookup(editable);

    const event = keydown(editable, "Tab");

    expect(event.defaultPrevented).toBe(true);
    expect(editable.textContent).toBe("expanded text\t");
    expect(document.activeElement).toBe(editable);
    const selection = window.getSelection();
    expect(selection?.anchorNode?.textContent).toBe("expanded text\t");
    expect(selection?.anchorOffset).toBe("expanded text\t".length);
    controller.stop();
  });

  it("dispatches a bubbling input event for framework-controlled input fields", async () => {
    lookup = vi.fn(async () => snippet);
    const controller = startController(lookup);
    const input = appendInput("::tag");
    const inputEvents: Event[] = [];
    input.addEventListener("input", (event) => inputEvents.push(event));
    await warmLookup(input);

    keydown(input, "Tab");

    expect(inputEvents.some((event) => event.bubbles)).toBe(true);
    expect(input.value).toBe("expanded text\t");
    controller.stop();
  });

  it("does not look up or expand password fields, URL tokens, or triple colons", async () => {
    lookup = vi.fn(async () => snippet);
    const controller = startController(lookup);
    const password = appendInput("::tag", "password");
    inputEvent(password);
    expect(keydown(password, "Tab").defaultPrevented).toBe(false);

    const url = appendInput("https://example.test/::tag");
    inputEvent(url);
    expect(keydown(url, "Enter").defaultPrevented).toBe(false);

    const tripleColon = appendInput(":::tag");
    inputEvent(tripleColon);
    expect(keydown(tripleColon, "Tab").defaultPrevented).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
    controller.stop();
  });

  it("leaves Tab and Enter untouched when no tagged clip matches", async () => {
    lookup = vi.fn(async () => null);
    const controller = startController(lookup);
    const input = appendInput("::missing");
    await warmLookup(input);

    expect(keydown(input, "Tab").defaultPrevented).toBe(false);
    expect(keydown(input, "Enter").defaultPrevented).toBe(false);
    expect(input.value).toBe("::missing");
    controller.stop();
  });

  it("does not query or suppress triggers when snippet expansion is disabled", async () => {
    lookup = vi.fn(async () => snippet);
    const controller = startController(lookup, () => false);
    const input = appendInput("::tag");
    inputEvent(input);

    const tab = keydown(input, "Tab");
    const enter = keydown(input, "Enter");

    expect(tab.defaultPrevented).toBe(false);
    expect(enter.defaultPrevented).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
    expect(input.value).toBe("::tag");
    controller.stop();
  });

  it("expands a pending lookup after Space and restores the caret after it", async () => {
    const pending = Promise.withResolvers<SnippetClip | null>();
    lookup = vi.fn(() => pending.promise);
    const controller = startController(lookup);
    const input = appendInput("::tag");
    inputEvent(input);

    const event = keydown(input, " ");
    expect(event.defaultPrevented).toBe(false);
    input.setRangeText(" ", input.selectionStart!, input.selectionEnd!, "end");
    inputEvent(input);
    pending.resolve(snippet);
    await vi.waitFor(() => expect(input.value).toBe("expanded text "));

    expect(input.selectionStart).toBe(input.value.length);
    controller.stop();
  });

  it("ignores composition keystrokes", async () => {
    lookup = vi.fn(async () => snippet);
    const controller = startController(lookup);
    const input = appendInput("::tag");
    await warmLookup(input);

    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    input.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(input.value).toBe("::tag");
    controller.stop();
  });
  it("caches negative results and refreshes after invalidation", async () => {
    lookup = vi.fn(async () => null);
    const controller = startController(lookup);
    const input = appendInput("::tag");
    await warmLookup(input);
    inputEvent(input);
    expect(lookup).toHaveBeenCalledTimes(1);
    controller.invalidate();
    lookup.mockResolvedValue(snippet);
    await warmLookup(input);
    expect(keydown(input, "Enter").defaultPrevented).toBe(true);
    expect(input.value).toBe("expanded text");
  });

  it("leaves cold Tab and Enter untouched while lookup is pending", () => {
    const pending = Promise.withResolvers<SnippetClip | null>();
    lookup = vi.fn(() => pending.promise);
    startController(lookup);
    const input = appendInput("::tag");
    inputEvent(input);
    expect(keydown(input, "Tab").defaultPrevented).toBe(false);
    expect(keydown(input, "Enter").defaultPrevented).toBe(false);
    expect(lookup).toHaveBeenCalledTimes(1);
    pending.resolve(null);
  });

  it("finds inputs through composed shadow-root events", async () => {
    lookup = vi.fn(async () => ({ type: "code", content: "const answer = 42;" }));
    startController(lookup);
    const host = document.createElement("div");
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    const input = appendInput("::tag");
    root.append(input);
    await warmLookup(input);
    expect(keydown(input, "Enter").defaultPrevented).toBe(true);
    expect(input.value).toBe("const answer = 42;");
  });

  it("never expands image or file clips", async () => {
    lookup = vi.fn(async () => ({ type: "image", content: "private image" }));
    startController(lookup);
    const input = appendInput("::tag");
    await warmLookup(input);
    expect(keydown(input, "Tab").defaultPrevented).toBe(false);
    expect(input.value).toBe("::tag");
  });
});
