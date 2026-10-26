import browser from "webextension-polyfill";
import { CLIPBOARD_MESSAGES } from "../../src/shared/clipboard-messages";
import type { HistoryPayloadResponse, HistoryThumbnailResponse } from "../../src/shared/history-query";
import type { LinkPreview } from "../../src/shared/link-preview";
import type {
  QuickArmorySession,
  QuickSlotView,
} from "../../src/shared/quick-armory";

export interface QuickArmorySessionResponse {
  success: boolean;
  session?: QuickArmorySession;
  slots?: QuickSlotView[];
  error?: string;
}

export interface QuickArmorySlotsResponse {
  success: boolean;
  slots?: QuickSlotView[];
  error?: string;
}

export interface QuickArmoryLinkPreviewResponse {
  success: boolean;
  preview?: LinkPreview | null;
}

export interface QuickArmoryClient {
  getSession(): Promise<QuickArmorySessionResponse>;
  getSlots(): Promise<QuickArmorySlotsResponse>;
  subscribe(): Promise<QuickArmorySessionResponse>;
  unsubscribe(): Promise<{ success: boolean; error?: string }>;
  getPayload(id: string): Promise<HistoryPayloadResponse>;
  getThumbnail(id: string): Promise<string | null>;
  getLinkPreview(id: string): Promise<LinkPreview | null>;
}

export type QuickArmoryMessageSender = (message: unknown) => Promise<unknown>;

const THUMBNAIL_PENDING_ATTEMPTS = 6;
const THUMBNAIL_PENDING_RETRY_MS = 500;

function sendRuntimeMessage(message: unknown): Promise<unknown> {
  return browser.runtime.sendMessage(message) as Promise<unknown>;
}

export function createQuickArmoryClient(
  sendMessage: QuickArmoryMessageSender = sendRuntimeMessage,
): QuickArmoryClient {
  const thumbnails = new Map<string, Promise<string | null>>();
  const linkPreviews = new Map<string, Promise<LinkPreview | null>>();
  const clearSessionCaches = () => {
    thumbnails.clear();
    linkPreviews.clear();
  };

  return {
    getSession: () =>
      sendMessage({
        type: CLIPBOARD_MESSAGES.getQuickArmorySession,
      }) as Promise<QuickArmorySessionResponse>,
    getSlots: () =>
      sendMessage({
        type: CLIPBOARD_MESSAGES.getQuickSlots,
      }) as Promise<QuickArmorySlotsResponse>,
    subscribe: () => {
      clearSessionCaches();
      return sendMessage({
        type: CLIPBOARD_MESSAGES.subscribeQuickArmory,
      }) as Promise<QuickArmorySessionResponse>;
    },
    unsubscribe: async () => {
      try {
        return await sendMessage({
          type: CLIPBOARD_MESSAGES.unsubscribeQuickArmory,
        }) as { success: boolean; error?: string };
      } finally {
        clearSessionCaches();
      }
    },
    getPayload: (id) =>
      sendMessage({
        type: CLIPBOARD_MESSAGES.getHistoryPayload,
        data: { id },
      }) as Promise<HistoryPayloadResponse>,
    getThumbnail(id) {
      const pending = thumbnails.get(id);
      if (pending) return pending;
      // A just-copied image may still be generating its thumbnail: poll it a
      // few times; a miss is not cached, so a later card mount asks again.
      const request = (async () => {
        for (let attempt = 0; attempt < THUMBNAIL_PENDING_ATTEMPTS; attempt += 1) {
          let response: HistoryThumbnailResponse | undefined;
          try {
            response = (await sendMessage({
              type: CLIPBOARD_MESSAGES.getHistoryThumbnail,
              data: { id },
            })) as HistoryThumbnailResponse | undefined;
          } catch {
            return null;
          }
          if (response?.success && response.thumbnail?.dataUrl) return response.thumbnail.dataUrl;
          if (response?.state !== "pending") return null;
          await new Promise((resolve) => setTimeout(resolve, THUMBNAIL_PENDING_RETRY_MS));
        }
        return null;
      })();
      thumbnails.set(id, request);
      void request.then((url) => {
        if (url === null && thumbnails.get(id) === request) thumbnails.delete(id);
      });
      return request;
    },
    getLinkPreview(id) {
      const pending = linkPreviews.get(id);
      if (pending) return pending;
      const request = sendMessage({
        type: CLIPBOARD_MESSAGES.getLinkPreview,
        data: { id },
      }).then((response) => {
        const previewResponse = response as QuickArmoryLinkPreviewResponse | undefined;
        return previewResponse?.success ? previewResponse.preview ?? null : null;
      }, () => null);
      linkPreviews.set(id, request);
      return request;
    },
  };
}

export const quickArmoryClient = createQuickArmoryClient();
