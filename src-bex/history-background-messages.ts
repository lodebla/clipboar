import { CLIPBOARD_MESSAGES } from "../src/shared/clipboard-messages";
import { isDerivedImageDataUrl } from "../src/shared/derived-image";
import {
  hasValidClipFeatureFields,
  isClipboardType,
  isOcrText,
  normalizeSnippetTag,
} from "../src/shared/data-contracts";
import { SNIPPET_TAG_CONFLICT_ERROR } from "../src/shared/surface-client";
import {
  sanitizeLinkPageHints,
  type LinkPagePreviewContext,
  type LinkPagePreviewHints,
} from "../src/shared/link-preview";
import type {
  HistoryMutation,
  HistoryCatalogSnapshot,
} from "../src/shared/history-repository";
import type {
  HistoryPage,
  HistoryPayloadResponse,
  HistoryQuery,
  HistoryThumbnailResponse,
} from "../src/shared/history-query";
import type { ClipboardItem } from "../src/shared/types";

interface Message {
  type?: string;
  data?: unknown;
}

interface RuntimeSender {
  tab?: {
    url?: string;
    title?: string;
    favIconUrl?: string;
    incognito?: boolean;
  };
}

interface Dependencies {
  repository: {
    put(item: ClipboardItem): Promise<HistoryMutation>;
    delete(ids: string[]): Promise<HistoryMutation>;
    restore(token: string): Promise<HistoryMutation>;
    setPinned(id: string, pinned: boolean): Promise<HistoryMutation>;
    updateLanguage(id: string, language: string): Promise<HistoryMutation>;
    setOcrText(id: string, text: string): Promise<HistoryMutation>;
    replaceItemContent(id: string, newContent: string): Promise<HistoryMutation>;
    setSnippetTag(id: string, tag: string | null): Promise<HistoryMutation>;
    getItemBySnippetTag(tag: string): Promise<ClipboardItem | null>;
    replace(
      items: ClipboardItem[],
      reason?: "replace" | "native-sync" | "startup-prune" | "settings-change",
    ): Promise<HistoryMutation>;
    getCatalogSnapshot(): Promise<HistoryCatalogSnapshot>;
  };
  queryService: {
    getPayload(id: string): Promise<HistoryPayloadResponse>;
    invalidate(revision?: number): void;
  };
  scheduler: { schedule(request: Partial<HistoryQuery>): Promise<HistoryPage> };
  thumbnailService: {
    getOrCreate(id: string): Promise<HistoryThumbnailResponse>;
  };
  onMutation?: (mutation: HistoryMutation) => void | Promise<void>;
  onLinkCaptured?: (
    itemId: string,
    context: LinkPagePreviewContext,
  ) => void | Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

/** Clip ids from page contexts are opaque, non-empty and bounded. */
function clipId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 512
    ? value
    : null;
}

function isClipboardItem(value: unknown): value is ClipboardItem {
  const item = asRecord(value);
  return (
    clipId(item.id) !== null &&
    typeof item.timestamp === "number" &&
    Number.isFinite(item.timestamp) &&
    isClipboardType(item.type) &&
    typeof item.content === "string" &&
    typeof item.isPinned === "boolean" &&
    (item.source === "extension" || item.source === "desktop") &&
    hasValidClipFeatureFields(item)
  );
}

/** `null` clears the tag; any other value must be a valid tag (stored lowercase). */
function readSnippetTagUpdate(value: unknown): { tag: string | null } | null {
  if (value === null) return { tag: null };
  const tag = normalizeSnippetTag(value);
  return tag === null ? null : { tag };
}

const INVALID_REQUEST = { success: false, error: "INVALID_REQUEST" } as const;

function parseHistoryQuery(value: unknown): Partial<HistoryQuery> {
  const source = asRecord(value);
  const filters = asRecord(source.filters);
  const date = filters.date;
  const pin = filters.pin;
  const sourceFilter = filters.source;
  return {
    ...(typeof source.clientId === "string" ? { clientId: source.clientId } : {}),
    ...(typeof source.token === "number" ? { token: source.token } : {}),
    ...(typeof source.query === "string" ? { query: source.query } : {}),
    ...(typeof source.category === "string" ? { category: source.category } : {}),
    ...(typeof source.offset === "number" ? { offset: source.offset } : {}),
    ...(typeof source.limit === "number" ? { limit: source.limit } : {}),
    ...(typeof source.expectedRevision === "number"
      ? { expectedRevision: source.expectedRevision }
      : {}),
    ...(source.filters && typeof source.filters === "object"
      ? {
          filters: {
            date:
              date === "today" || date === "7d" || date === "30d" || date === "all"
                ? date
                : "all",
            pin:
              pin === "pinned" || pin === "unpinned" || pin === "all"
                ? pin
                : "all",
            source:
              sourceFilter === "extension" ||
              sourceFilter === "desktop" ||
              sourceFilter === "all"
                ? sourceFilter
                : "all",
            language:
              typeof filters.language === "string" ? filters.language : "",
            app: typeof filters.app === "string" && filters.app.length <= 4096 && !filters.app.includes("\0") ? filters.app : "",
            format: typeof filters.format === "string" && filters.format.length <= 32 && !filters.format.includes("\0") ? filters.format : "",
          },
        }
      : {}),
  };
}

function readAddMessage(value: unknown): {
  item: ClipboardItem | null;
  pageHints: LinkPagePreviewHints | null;
} {
  const envelope = asRecord(value);
  const candidate = "item" in envelope ? envelope.item : value;
  return {
    item: isClipboardItem(candidate) ? candidate : null,
    pageHints: sanitizeLinkPageHints(envelope.pageHints),
  };
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

export function createHistoryMessageHandler(dependencies: Dependencies) {
  const commit = async (
    operation: Promise<HistoryMutation>,
    afterCommit?: (mutation: HistoryMutation) => void | Promise<void>,
  ) => {
    const mutation = await operation;
    dependencies.queryService.invalidate(mutation.revision);
    if (afterCommit) {
      try {
        await afterCommit(mutation);
      } catch {
        // The item is committed even when an optional preview cannot be captured.
      }
    }
    await dependencies.onMutation?.(mutation);
    return { success: true, revision: mutation.revision, mutation };
  };
  /** Commits an operation that may hit a taken snippet tag (tag set, restore). */
  const commitTagged = async (operation: () => Promise<HistoryMutation>) => {
    try {
      return await commit(operation());
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "SnippetTagConflictError" ||
          error.message === SNIPPET_TAG_CONFLICT_ERROR)
      )
        return { success: false, error: SNIPPET_TAG_CONFLICT_ERROR };
      throw error;
    }
  };

  return async function handleHistoryMessage(
    message: Message,
    sender?: RuntimeSender,
  ): Promise<unknown> {
    const type = message?.type;
    const data = message?.data;
    const fields = asRecord(data);
    switch (type) {
      case CLIPBOARD_MESSAGES.queryHistory:
        return dependencies.scheduler.schedule(parseHistoryQuery(data));

      case CLIPBOARD_MESSAGES.getHistoryPayload:
        return dependencies.queryService.getPayload(stringValue(fields.id));

      case CLIPBOARD_MESSAGES.getHistoryThumbnail:
        return dependencies.thumbnailService.getOrCreate(stringValue(fields.id));

      case CLIPBOARD_MESSAGES.addDerivedImage:
        if (Object.keys(fields).length !== 1 || !isDerivedImageDataUrl(fields.dataUrl)) return INVALID_REQUEST;
        return commit(dependencies.repository.put({
          id: crypto.randomUUID(), type: "image", content: fields.dataUrl,
          timestamp: Date.now(), isPinned: false, source: "extension",
        }));
      case CLIPBOARD_MESSAGES.add: {
        const { item, pageHints } = readAddMessage(data);
        if (!item) return { success: false, error: "INVALID_ITEM" };
        const tab = sender?.tab;
        const context: LinkPagePreviewContext = {
          ...(pageHints ?? {}),
          ...(typeof tab?.url === "string" ? { tabUrl: tab.url } : {}),
          ...(typeof tab?.title === "string" ? { tabTitle: tab.title } : {}),
          ...(typeof tab?.favIconUrl === "string"
            ? { tabFavIconUrl: tab.favIconUrl }
            : {}),
          ...(typeof tab?.incognito === "boolean"
            ? { incognito: tab.incognito }
            : {}),
        };
        return commit(
          dependencies.repository.put(item),
          item.type === "link" && dependencies.onLinkCaptured
            ? (mutation) => {
                const id = mutation.ids[0];
                if (!id || context.incognito === true) return;
                return dependencies.onLinkCaptured?.(id, context);
              }
            : undefined,
        );
      }

      case CLIPBOARD_MESSAGES.delete:
        return commit(dependencies.repository.delete(stringArray(fields.ids)));

      case CLIPBOARD_MESSAGES.restore:
        // Undo of a tagged clip fails with the conflict when the tag was taken meanwhile.
        return commitTagged(() =>
          dependencies.repository.restore(stringValue(fields.token)),
        );

      case CLIPBOARD_MESSAGES.setPinned: {
        const id = stringValue(fields.id);
        let pinned: boolean;
        if (typeof fields.isPinned === "boolean") {
          pinned = fields.isPinned;
        } else {
          const snapshot = await dependencies.repository.getCatalogSnapshot();
          pinned = !Boolean(
            snapshot.entries.find((entry) => entry.id === id)?.isPinned,
          );
        }
        return commit(dependencies.repository.setPinned(id, pinned));
      }

      case CLIPBOARD_MESSAGES.updateLanguage:
        return commit(
          dependencies.repository.updateLanguage(
            stringValue(fields.id),
            stringValue(fields.language),
          ),
        );

      case CLIPBOARD_MESSAGES.setOcrText: {
        const id = clipId(fields.id);
        if (id === null || !isOcrText(fields.text)) return INVALID_REQUEST;
        return commit(dependencies.repository.setOcrText(id, fields.text));
      }

      case CLIPBOARD_MESSAGES.replaceItemContent: {
        const id = clipId(fields.id);
        const content = fields.content;
        if (id === null || typeof content !== "string" || !content.trim())
          return INVALID_REQUEST;
        return commit(dependencies.repository.replaceItemContent(id, content));
      }

      case CLIPBOARD_MESSAGES.setSnippetTag: {
        const id = clipId(fields.id);
        const update = readSnippetTagUpdate(fields.tag);
        if (id === null || update === null) return INVALID_REQUEST;
        return commitTagged(() => dependencies.repository.setSnippetTag(id, update.tag));
      }

      case CLIPBOARD_MESSAGES.getItemBySnippetTag: {
        const tag = normalizeSnippetTag(fields.tag);
        if (tag === null) return INVALID_REQUEST;
        return {
          success: true,
          item: await dependencies.repository.getItemBySnippetTag(tag),
        };
      }

      case CLIPBOARD_MESSAGES.replaceHistory: {
        const items = Array.isArray(fields.items)
          ? fields.items.filter(isClipboardItem)
          : [];
        return commit(dependencies.repository.replace(items));
      }

      case CLIPBOARD_MESSAGES.unsubscribeTooltip:
        return { success: true };

      default:
        return null;
    }
  };
}
