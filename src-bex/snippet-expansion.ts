import { normalizeSnippetTag } from "../src/shared/data-contracts";
import type { ClipboardItem } from "../src/shared/types";
import { isTextInputElement } from "./tooltip/targeting";

export type SnippetClip = Pick<ClipboardItem, "type" | "content">;
export interface SnippetToken { tag: string; start: number; end: number }
export interface SnippetExpansionController { start(): void; stop(): void; invalidate(): void }
interface Options { document: Document; enabled(): boolean; lookup(tag: string): Promise<SnippetClip | null> }
interface Snapshot { target: HTMLElement; text: string; caret: number }

export function detectSnippetToken(text: string, caret: number): SnippetToken | null {
  const match = /(?:^|\s)::([a-z0-9]+(?:-[a-z0-9]+)*)$/i.exec(text.slice(0, caret));
  const tag = match && normalizeSnippetTag(match[1]);
  return tag ? { tag, start: caret - tag.length - 2, end: caret } : null;
}

function snapshot(target: HTMLElement): Snapshot | null {
  if (!isTextInputElement(target) || (target.tagName === "INPUT" && (target as HTMLInputElement).type === "password")) return null;
  if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") {
    const input = target as HTMLInputElement | HTMLTextAreaElement;
    return input.selectionStart !== null && input.selectionStart === input.selectionEnd
      ? { target, text: input.value, caret: input.selectionStart } : null;
  }
  const selection = target.ownerDocument.getSelection();
  if (!selection?.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!target.contains(range.endContainer)) return null;
  const prefix = range.cloneRange();
  prefix.selectNodeContents(target);
  prefix.setEnd(range.endContainer, range.endOffset);
  return { target, text: target.textContent || "", caret: prefix.toString().length };
}

function textRange(target: HTMLElement, start: number, end: number): Range | null {
  const range = target.ownerDocument.createRange();
  const walker = target.ownerDocument.createTreeWalker(target, NodeFilter.SHOW_TEXT);
  let offset = 0;
  let began = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length || 0;
    if (!began && start <= offset + length) { range.setStart(node, start - offset); began = true; }
    if (began && end <= offset + length) { range.setEnd(node, end - offset); return range; }
    offset += length;
  }
  return null;
}

function replaceToken(state: Snapshot, token: SnippetToken, content: string): boolean {
  const { target } = state;
  const input = target.tagName === "INPUT" || target.tagName === "TEXTAREA"
    ? target as HTMLInputElement | HTMLTextAreaElement : null;
  const selection = target.ownerDocument.getSelection();
  if (input) input.setSelectionRange(token.start, token.end);
  else {
    const range = textRange(target, token.start, token.end);
    if (!range || !selection) return false;
    selection.removeAllRanges();
    selection.addRange(range);
  }
  let receivedInput = false;
  const observe = () => { receivedInput = true; };
  target.addEventListener("input", observe);
  let inserted = false;
  try { inserted = target.ownerDocument.execCommand?.("insertText", false, content) === true; } catch { /* Fall back to DOM editing. */ }
  if (!inserted && input) {
    // Native range editing bypasses React's instance value tracker and keeps
    // surrounding text/selection intact; execCommand above retains undo where available.
    input.setRangeText(content, token.start, token.end, "end");
    inserted = true;
  } else if (!inserted && selection?.rangeCount) {
    const range = selection.getRangeAt(0);
    range.deleteContents();
    const text = target.ownerDocument.createTextNode(content);
    range.insertNode(text);
    range.setStart(text, content.length);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    inserted = true;
  }
  target.removeEventListener("input", observe);
  if (inserted && !receivedInput) target.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertReplacementText", data: content }));
  return inserted;
}

export function createSnippetExpansionController(options: Options): SnippetExpansionController {
  const cache = new Map<string, { item?: SnippetClip | null; expires: number; pending: Promise<SnippetClip | null> }>();
  let generation = 0;
  let composing = false;
  let active = false;
  const resolve = (tag: string) => {
    const existing = cache.get(tag);
    if (existing && existing.expires > Date.now()) return existing;
    const version = generation;
    const entry: { item?: SnippetClip | null; expires: number; pending: Promise<SnippetClip | null> } = {
      expires: Date.now() + 3000,
      pending: options.lookup(tag).catch(() => null).then((item) => {
        const supported = item && ["text", "link", "code"].includes(item.type) ? item : null;
        if (version === generation) entry.item = supported;
        return version === generation ? supported : null;
      }),
    };
    if (cache.size >= 64) cache.delete(cache.keys().next().value!);
    cache.set(tag, entry);
    return entry;
  };
  const readEvent = (event: Event) => {
    const target = event.composedPath().find((node) => isTextInputElement(node as Element)) as HTMLElement | undefined;
    return target ? snapshot(target) : null;
  };
  const onInput = (event: Event) => {
    if (!options.enabled() || composing || (event as InputEvent).isComposing) return;
    const state = readEvent(event);
    const token = state && detectSnippetToken(state.text, state.caret);
    if (token) resolve(token.tag);
  };
  const onKey = (event: KeyboardEvent) => {
    if (!options.enabled() || composing || event.isComposing || event.keyCode === 229 || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || ![" ", "Tab", "Enter"].includes(event.key)) return;
    const state = readEvent(event);
    const token = state && detectSnippetToken(state.text, state.caret);
    if (!state || !token) return;
    const entry = resolve(token.tag);
    if (entry.item) {
      const suffix = event.key === "Tab" ? "\t" : event.key === "Enter" && state.target.tagName !== "INPUT" ? "\n" : "";
      if (replaceToken(state, token, entry.item.content + suffix) && event.key !== " ") event.preventDefault();
      return;
    }
    // Cold lookup never delays typing or cancels an unmatched key. Space can
    // safely expand afterwards only while the original token and caret survive.
    // Tab/Enter retain their native action until a positive prefetched match exists.
    if (event.key !== " " || entry.item === null) return;
    const version = generation;
    void entry.pending.then((item) => {
      if (!item || !active || version !== generation || !options.enabled() || composing) return;
      const current = snapshot(state.target);
      if (!current || current.caret !== token.end + 1 || current.text !== `${state.text.slice(0, token.end)} ${state.text.slice(token.end)}`) return;
      if (replaceToken(current, token, item.content)) {
        const input = current.target as HTMLInputElement | HTMLTextAreaElement;
        if (current.target.tagName === "INPUT" || current.target.tagName === "TEXTAREA") input.setSelectionRange(token.start + item.content.length + 1, token.start + item.content.length + 1);
        else {
          const range = textRange(current.target, token.start + item.content.length + 1, token.start + item.content.length + 1);
          if (range) { const selection = options.document.getSelection(); selection?.removeAllRanges(); selection?.addRange(range); }
        }
      }
    });
  };
  const onCompositionStart = () => { composing = true; };
  const onCompositionEnd = () => { composing = false; };
  return {
    invalidate() { generation++; cache.clear(); },
    start() {
      if (active) return;
      active = true;
      options.document.addEventListener("input", onInput, true);
      options.document.addEventListener("keydown", onKey, true);
      options.document.addEventListener("compositionstart", onCompositionStart, true);
      options.document.addEventListener("compositionend", onCompositionEnd, true);
    },
    stop() {
      active = false; generation++; cache.clear();
      options.document.removeEventListener("input", onInput, true);
      options.document.removeEventListener("keydown", onKey, true);
      options.document.removeEventListener("compositionstart", onCompositionStart, true);
      options.document.removeEventListener("compositionend", onCompositionEnd, true);
    },
  };
}
