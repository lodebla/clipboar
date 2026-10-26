import browser from "webextension-polyfill";
import {
  CLIPBOARD_MESSAGES,
  type ClipboardHistoryResponse,
} from "../../src/shared/clipboard-messages";
import type { HistoryMutation } from "../../src/shared/history-repository";
import type {
  HistoryPage,
  HistoryPayloadResponse,
  HistoryThumbnailResponse,
} from "../../src/shared/history-query";
import type { QuickSlotView } from "../../src/shared/quick-armory";
import type { LinkPreview } from "../../src/shared/link-preview";
import type { ClipboardItem } from "../../src/shared/types";
import type {
  QuickSlotMutationResult,
  SurfaceClient,
} from "../../src/shared/surface-client";
import { surfaceInvalidationFromRuntimeMessage } from "../../src/shared/surface-events";

type RuntimeListener = (message: unknown) => void;

export interface BexHistoryPort {
  onMessage: {
    addListener(listener: RuntimeListener): void;
    removeListener(listener: RuntimeListener): void;
  };
  onDisconnect: {
    addListener(listener: () => void): void;
    removeListener(listener: () => void): void;
  };
  disconnect(): void;
}

/** The slice of `browser.runtime` the BEX adapter needs. */
export interface BexRuntimePort {
  sendMessage(message: unknown): Promise<unknown>;
  connect?(options: { name: string }): BexHistoryPort;
  onMessage: {
    addListener(listener: RuntimeListener): void;
    removeListener(listener: RuntimeListener): void;
  };
}

/** Background response shape for Quick Slot messages. */
interface BexQuickSlotResponse {
  success?: boolean;
  slots?: QuickSlotView[];
  occupant?: QuickSlotView;
  error?: string;
}

interface BexLinkPreviewResponse {
  success?: boolean;
  preview?: LinkPreview | null;
  error?: string;
}

interface BexSnippetItemResponse {
  success?: boolean;
  item?: ClipboardItem | null;
  error?: string;
}

const UNSUBSCRIBE_TIMEOUT_MS = 1500;

/**
 * `SurfaceClient` backed by the extension background's typed runtime
 * messages. Queries stay bounded pages, payloads/thumbnails are fetched per
 * ID, and history changes arrive as lightweight invalidations only.
 */
export function createBexSurfaceClient(
  runtime: BexRuntimePort = browser.runtime,
  initialPort?: BexHistoryPort,
): SurfaceClient {
  const usesPort = initialPort !== undefined;
  let port = initialPort;
  const portListeners = new Set<RuntimeListener>();
  const onDisconnect = () => {
    if (!port) return;
    for (const listener of portListeners) port.onMessage.removeListener(listener);
    port.onDisconnect.removeListener(onDisconnect);
    port = undefined;
  };
  port?.onDisconnect.addListener(onDisconnect);
  const ensurePort = () => {
    if (!usesPort || port || !runtime.connect) return;
    port = runtime.connect({ name: "history-panel" });
    port.onDisconnect.addListener(onDisconnect);
    for (const listener of portListeners) port.onMessage.addListener(listener);
  };
  const send = <T>(message: unknown) => {
    ensurePort();
    return runtime.sendMessage(message) as Promise<T>;
  };
  const mutate = async (message: unknown): Promise<HistoryMutation> => {
    const response = await send<ClipboardHistoryResponse | undefined>(message);
    if (!response?.success || !response.mutation)
      throw new Error(response?.error || "History mutation failed");
    return response.mutation;
  };
  const slotMutation = async (
    message: unknown,
  ): Promise<QuickSlotMutationResult> => {
    const response = await send<BexQuickSlotResponse | undefined>(message);
    return {
      success: response?.success === true,
      slots: Array.isArray(response?.slots) ? response.slots : [],
      ...(response?.occupant ? { conflict: response.occupant } : {}),
      ...(response?.error ? { error: response.error } : {}),
    };
  };
  const linkPreviewRequests = new Map<string, Promise<LinkPreview | null>>();
  const getLinkPreview = (itemId: string): Promise<LinkPreview | null> => {
    const existing = linkPreviewRequests.get(itemId);
    if (existing) return existing;
    const pending = send<BexLinkPreviewResponse>({
      type: CLIPBOARD_MESSAGES.getLinkPreview,
      data: { id: itemId },
    }).then((response) => {
      if (!response?.success)
        throw new Error(response?.error || "Link preview unavailable");
      return response.preview ?? null;
    });
    linkPreviewRequests.set(itemId, pending);
    void pending.then(
      () => {
        if (linkPreviewRequests.get(itemId) === pending)
          linkPreviewRequests.delete(itemId);
      },
      () => {
        if (linkPreviewRequests.get(itemId) === pending)
          linkPreviewRequests.delete(itemId);
      },
    );
    return pending;
  };

  return {
    queryHistory: (query) =>
      send<HistoryPage>({ type: CLIPBOARD_MESSAGES.queryHistory, data: query }),
    getPayload: (id) =>
      send<HistoryPayloadResponse>({
        type: CLIPBOARD_MESSAGES.getHistoryPayload,
        data: { id },
      }),
    getThumbnail: (id) =>
      send<HistoryThumbnailResponse>({
        type: CLIPBOARD_MESSAGES.getHistoryThumbnail,
        data: { id },
      }),
    getLinkPreview,
    deleteItems: (ids) =>
      mutate({ type: CLIPBOARD_MESSAGES.delete, data: { ids } }),
    restoreDelete: (token) =>
      mutate({ type: CLIPBOARD_MESSAGES.restore, data: { token } }),
    setPinned: (id, isPinned) =>
      mutate({ type: CLIPBOARD_MESSAGES.setPinned, data: { id, isPinned } }),
    updateLanguage: (id, language) =>
      mutate({
        type: CLIPBOARD_MESSAGES.updateLanguage,
        data: { id, language },
      }),
    setOcrText: (id, text) =>
      mutate({ type: CLIPBOARD_MESSAGES.setOcrText, data: { id, text } }),
    replaceItemContent: (id, content) =>
      mutate({
        type: CLIPBOARD_MESSAGES.replaceItemContent,
        data: { id, content },
      }),
    addDerivedImage: (dataUrl) =>
      mutate({ type: CLIPBOARD_MESSAGES.addDerivedImage, data: { dataUrl } }),
    setSnippetTag: (id, tag) =>
      mutate({ type: CLIPBOARD_MESSAGES.setSnippetTag, data: { id, tag } }),
    getItemBySnippetTag: async (tag) => {
      const response = await send<BexSnippetItemResponse | undefined>({
        type: CLIPBOARD_MESSAGES.getItemBySnippetTag,
        data: { tag },
      });
      if (!response?.success)
        throw new Error(response?.error || "Snippet lookup failed");
      return response.item ?? null;
    },
    getQuickSlots: async () => {
      const response = await send<BexQuickSlotResponse | undefined>({
        type: CLIPBOARD_MESSAGES.getQuickSlots,
      });
      if (!response?.success)
        throw new Error(response?.error || "Quick Slots unavailable");
      return Array.isArray(response.slots) ? response.slots : [];
    },
    assignQuickSlot: (slot, itemId, replace) =>
      slotMutation({
        type: CLIPBOARD_MESSAGES.assignQuickSlot,
        data: { slot, itemId, replace },
      }),
    removeQuickSlot: (slot) =>
      slotMutation({ type: CLIPBOARD_MESSAGES.removeQuickSlot, data: { slot } }),
    subscribe(listener) {
      const onMessage: RuntimeListener = (message) => {
        const event = surfaceInvalidationFromRuntimeMessage(message);
        if (event) listener(event);
      };
      if (usesPort) {
        ensurePort();
        portListeners.add(onMessage);
        port?.onMessage.addListener(onMessage);
      } else {
        runtime.onMessage.addListener(onMessage);
      }
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (usesPort) {
          port?.onMessage.removeListener(onMessage);
          portListeners.delete(onMessage);
          if (portListeners.size === 0 && port) {
            const disconnected = port;
            onDisconnect();
            disconnected.disconnect();
          }
        } else {
          runtime.onMessage.removeListener(onMessage);
        }
      };
    },
  };
}

/**
 * Drops this tab from the background's tooltip invalidation fan-out. The
 * background re-adds the tab on its next history query. Bounded so hiding
 * the Tooltip never waits on a sleeping service worker.
 */
export async function unsubscribeBexTooltipHistory(
  runtime: Pick<BexRuntimePort, "sendMessage"> = browser.runtime,
): Promise<void> {
  let timer: number | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = window.setTimeout(resolve, UNSUBSCRIBE_TIMEOUT_MS);
  });
  try {
    await Promise.race([
      runtime
        .sendMessage({ type: CLIPBOARD_MESSAGES.unsubscribeTooltip })
        .then(() => undefined, () => undefined),
      timeout,
    ]);
  } finally {
    window.clearTimeout(timer);
  }
}
