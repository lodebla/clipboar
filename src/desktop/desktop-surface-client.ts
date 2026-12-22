import {
  SNIPPET_TAG_CONFLICT_ERROR,
  type SurfaceClient,
} from "../shared/surface-client";
import type { ClipboardDesktopApi } from "../types/desktop-bridge";

/**
 * Desktop commands reject a taken snippet tag with an error whose message
 * carries the conflict code; surfaces see the same snippet conflict error as
 * the browser client.
 */
function unwrapSnippetConflict(error: unknown): never {
  if (error instanceof Error && error.message.includes(SNIPPET_TAG_CONFLICT_ERROR))
    throw new Error(SNIPPET_TAG_CONFLICT_ERROR);
  throw error;
}

/**
 * `SurfaceClient` backed by the typed `window.clipboardDesktop` bridge.
 * Requests and events are already validated on both sides of the bridge, so
 * the adapter only narrows the renderer to the surface port: the Tooltip
 * never sees paste, settings, crypto, or overlay commands through it.
 */
export function createDesktopSurfaceClient(
  desktop: ClipboardDesktopApi = window.clipboardDesktop,
): SurfaceClient {
  return {
    queryHistory: (query) => desktop.queryHistory(query),
    getPayload: (id) => desktop.getPayload(id),
    getThumbnail: (id) => desktop.getThumbnail(id),
    getLinkPreview: (id) => desktop.getLinkPreview(id),
    ...(desktop.imageDragSupported ? { startImageDrag: (id: string) => desktop.startImageDrag(id) } : {}),
    deleteItems: (ids) => desktop.deleteItems(ids),
    // Undo of a tagged clip rejects when its tag was taken meanwhile.
    restoreDelete: (undoToken) =>
      desktop.restoreDelete(undoToken).catch(unwrapSnippetConflict),
    setPinned: (id, isPinned) => desktop.setPinned(id, isPinned),
    updateLanguage: (id, language) => desktop.updateLanguage(id, language),
    setOcrText: (id, text) => desktop.setOcrText(id, text),
    replaceItemContent: (id, content) => desktop.replaceItemContent(id, content),
    addDerivedImage: (dataUrl) => desktop.addDerivedImage(dataUrl),
    setSnippetTag: (id, tag) =>
      desktop.setSnippetTag(id, tag).catch(unwrapSnippetConflict),
    getItemBySnippetTag: (tag) => desktop.getItemBySnippetTag(tag),
    getAppIcon: (executable) => desktop.getAppIcon(executable),
    getFileAvailability: (id) => desktop.getFileAvailability(id),
    setPreviewOpen: (open) => desktop.setPreviewOpen(open),
    getQuickSlots: () => desktop.getQuickSlots(),
    assignQuickSlot: (slot, itemId, replace) =>
      desktop.assignQuickSlot(slot, itemId, replace),
    removeQuickSlot: (slot) => desktop.removeQuickSlot(slot),
    subscribe(listener) {
      const unsubscribers = [
        desktop.onHistoryInvalidated(listener),
        desktop.onQuickArmoryInvalidated(listener),
        desktop.onSettingsInvalidated(listener),
        desktop.onLockStateChanged(listener),
        desktop.onSyncStatusChanged(listener),
      ];
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        for (const unsubscribe of unsubscribers) unsubscribe();
      };
    },
  };
}
