import { identifyCategory } from "../src/shared/category-engine";
import type {
  ClipboardItem as ClipboardHistoryItem,
  UserSettings,
} from "../src/shared/types";
import { extractCopiedText } from "./copy-selection";

export interface TextCaptureState {
  lastClipboardText: string;
}

type SendItem = (item: ClipboardHistoryItem) => void;

export function selectExplicitCopySupplementalTypes(
  types: readonly string[],
): string[] {
  return types.filter(
    (type) => type === "text/uri-list" || type.startsWith("image/"),
  );
}

function sendItemSafely(item: ClipboardHistoryItem, send: SendItem): void {
  try {
    send(item);
  } catch (error) {
    console.error("BEX Content Script: Failed to send clipboard item:", error);
  }
}

export function createTextClipboardItem(
  text: string,
  settings: UserSettings,
  sourceContext?: ClipboardHistoryItem["sourceContext"],
): ClipboardHistoryItem {
  const category = identifyCategory(text, settings.categoryRules || []);

  return {
    id: Math.random().toString(36).substring(2, 15),
    timestamp: Date.now(),
    type: category.type,
    content: text,
    language: category.language,
    isPinned: false,
    source: "extension",
    searchableText: text.toLowerCase(),
    customCategory: category.customCategory,
    exclusiveCategory: category.exclusiveCategory,
    ...(sourceContext ? { sourceContext } : {}),
  };
}

export function captureExplicitCopyText(
  event: ClipboardEvent,
  state: TextCaptureState,
  settings: UserSettings,
  sourceContext: ClipboardHistoryItem["sourceContext"],
  send: SendItem,
  documentRef: Document = document,
  windowRef: Window = window,
): ClipboardHistoryItem | null {
  const text = extractCopiedText(event, documentRef, windowRef);
  if (!text) return null;

  const item = createTextClipboardItem(text, settings, sourceContext);
  state.lastClipboardText = text;
  sendItemSafely(item, send);
  return item;
}

export function captureObservedText(
  text: string,
  state: TextCaptureState,
  settings: UserSettings,
  send: SendItem,
  sourceContext?: ClipboardHistoryItem["sourceContext"],
): ClipboardHistoryItem | null {
  if (!text || text === state.lastClipboardText) return null;

  state.lastClipboardText = text;
  const item = createTextClipboardItem(text, settings, sourceContext);
  sendItemSafely(item, send);
  return item;
}
