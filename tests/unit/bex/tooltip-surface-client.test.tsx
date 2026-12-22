import { afterEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";

// The BEX adapter module imports the polyfill for its default runtime; these
// tests inject their own runtime port, so the polyfill only needs to load.
vi.mock("webextension-polyfill", () => ({ default: { runtime: {} } }));

import HistoryPanel from "../../../src-bex/history-panel/HistoryPanel";
import type { HistoryActions } from "../../../src-bex/history-panel/actions";
import {
  createBexSurfaceClient,
  type BexRuntimePort,
} from "../../../src-bex/tooltip/bex-surface-client";
import { createDesktopSurfaceClient } from "../../../src/desktop/desktop-surface-client";
import { normalizeInvokeError } from "../../../src/desktop-bridge/errors";
import { parseHistoryQueryRequest } from "../../../src/desktop-bridge/validation";
import { CLIPBOARD_MESSAGES } from "../../../src/shared/clipboard-messages";
import type {
  HistoryPage,
  HistorySummary,
} from "../../../src/shared/history-query";
import type { HistoryMutation } from "../../../src/shared/history-repository";
import type { QuickSlotView } from "../../../src/shared/quick-armory";
import type { QuickSlotNumber } from "../../../src/shared/quick-slots";
import type {
  SurfaceClient,
  SurfaceInvalidation,
} from "../../../src/shared/surface-client";
import type { ClipboardDesktopApi } from "../../../src/types/desktop-bridge";

type Kind = "bex" | "desktop";

/**
 * One in-memory history backend. Each runtime fixture exposes it through the
 * platform's own transport shape (runtime messages vs. `clipboardDesktop`), so
 * the same Tooltip assertions prove both adapters behave identically.
 */
function createBackend() {
  const items: HistorySummary[] = [
    summary("clip-1", false),
    summary("clip-2", false),
  ];
  let revision = 1;
  let slots: QuickSlotView[] = [];
  const mutation = (
    reason: HistoryMutation["reason"],
    ids: string[],
    undoToken?: string,
  ): HistoryMutation => ({
    revision: ++revision,
    reason,
    ids,
    ...(undoToken ? { undoToken, expiresAt: Date.now() + 6000 } : {}),
  });
  return {
    queryHistory: vi.fn(
      async (): Promise<HistoryPage> => ({
        success: true,
        items: items.map((item) => ({ ...item })),
        revision,
        token: 1,
        hasMore: false,
        reset: false,
        facets: { tabCounts: { all: items.length }, languages: [], apps: [], formats: [] },
      }),
    ),
    getPayload: vi.fn(async (id: string) => ({
      success: true,
      payload: { id, type: "text" as const, content: `${id} full payload` },
    })),
    deleteItems: vi.fn(async (ids: string[]) =>
      mutation("delete", ids, "undo-1"),
    ),
    restoreDelete: vi.fn(async (_token: string) =>
      mutation("restore", ["clip-1"]),
    ),
    setPinned: vi.fn(async (id: string, isPinned: boolean) => {
      const item = items.find((entry) => entry.id === id);
      if (item) item.isPinned = isPinned;
      return mutation("pin", [id]);
    }),
    getQuickSlots: vi.fn(async () => slots),
    assignQuickSlot: vi.fn(
      async (slot: QuickSlotNumber, itemId: string, replace: boolean) => {
        const occupant = slots.find((entry) => entry.slot === slot);
        if (occupant && occupant.item.id !== itemId && !replace)
          return { success: false, slots, conflict: occupant };
        slots = [
          ...slots.filter((entry) => entry.slot !== slot),
          slotView(slot, itemId, "assigned preview"),
        ];
        return { success: true, slots };
      },
    ),
    setSnippetTag: vi.fn(async (id: string, tag: string | null) => {
      if (tag === "taken") throw new Error("SNIPPET_TAG_CONFLICT");
      return mutation("update-snippet", [id]);
    }),
    occupy(slot: QuickSlotNumber, itemId: string, preview: string) {
      slots = [slotView(slot, itemId, preview)];
    },
  };
}

type Backend = ReturnType<typeof createBackend>;

interface ClientFixture {
  client: SurfaceClient;
  backend: Backend;
  emit(event: SurfaceInvalidation): void;
  listenerCount(): number;
}

interface BexRequestData {
  id: string;
  ids: string[];
  token: string;
  isPinned: boolean;
  slot: QuickSlotNumber;
  itemId: string;
  replace: boolean;
  tag: string | null;
}

function createBexFixture(backend: Backend): ClientFixture {
  const listeners = new Set<(message: unknown) => void>();
  const runtime: BexRuntimePort = {
    sendMessage: async (raw: unknown) => {
      // Test-local transport: every request below carries this known shape.
      const message = raw as { type: string; data: BexRequestData };
      switch (message.type) {
        case CLIPBOARD_MESSAGES.queryHistory:
          return backend.queryHistory();
        case CLIPBOARD_MESSAGES.getHistoryPayload:
          return backend.getPayload(message.data.id);
        case CLIPBOARD_MESSAGES.delete: {
          const result = await backend.deleteItems(message.data.ids);
          return { success: true, revision: result.revision, mutation: result };
        }
        case CLIPBOARD_MESSAGES.restore: {
          const result = await backend.restoreDelete(message.data.token);
          return { success: true, revision: result.revision, mutation: result };
        }
        case CLIPBOARD_MESSAGES.setPinned: {
          const result = await backend.setPinned(
            message.data.id,
            message.data.isPinned,
          );
          return { success: true, revision: result.revision, mutation: result };
        }
        case CLIPBOARD_MESSAGES.getQuickSlots:
          return { success: true, slots: await backend.getQuickSlots() };
        case CLIPBOARD_MESSAGES.assignQuickSlot: {
          const result = await backend.assignQuickSlot(
            message.data.slot,
            message.data.itemId,
            message.data.replace,
          );
          // The browser background reports conflicts as `occupant`.
          return result.conflict
            ? {
                success: false,
                error: "Quick slot is occupied",
                occupant: result.conflict,
                slots: result.slots,
              }
            : { success: true, slots: result.slots };
        }
        case CLIPBOARD_MESSAGES.setSnippetTag:
          // The browser background answers a taken tag with the stable code.
          try {
            const result = await backend.setSnippetTag(message.data.id, message.data.tag);
            return { success: true, revision: result.revision, mutation: result };
          } catch (error) {
            return { success: false, error: (error as Error).message };
          }
        default:
          return { success: true };
      }
    },
    onMessage: {
      addListener: (listener) => listeners.add(listener),
      removeListener: (listener) => listeners.delete(listener),
    },
  };
  return {
    client: createBexSurfaceClient(runtime),
    backend,
    emit(event) {
      const message =
        event.type === "history-invalidated"
          ? {
              type: CLIPBOARD_MESSAGES.tooltipHistoryInvalidated,
              data: { revision: event.revision, reason: "add" },
            }
          : event.type === "quick-armory-invalidated"
            ? { type: CLIPBOARD_MESSAGES.quickArmoryInvalidated }
            : { type: "unrelated" };
      for (const listener of [...listeners]) listener(message);
    },
    listenerCount: () => listeners.size,
  };
}

function createDesktopFixture(backend: Backend): ClientFixture {
  type Listener = (event: SurfaceInvalidation) => void;
  const channels = new Map<string, Set<Listener>>();
  const on = (channel: string) => (listener: Listener) => {
    const set = channels.get(channel) ?? new Set();
    channels.set(channel, set);
    set.add(listener);
    return () => set.delete(listener);
  };
  const channelFor: Record<SurfaceInvalidation["type"], string> = {
    "history-invalidated": "history",
    "quick-armory-invalidated": "armory",
    "settings-invalidated": "settings",
    "lock-state-changed": "lock",
    "sync-status-changed": "sync",
  };
  const api = {
    // Same request validation as the real desktop bridge.
    queryHistory: (query: unknown) =>
      parseHistoryQueryRequest(query)
        ? backend.queryHistory()
        : Promise.reject(new Error("INVALID_IPC_PAYLOAD")),
    getPayload: (id: string) => backend.getPayload(id),
    getThumbnail: async (id: string) => ({
      success: false,
      id,
      state: "missing" as const,
    }),
    deleteItems: (ids: string[]) => backend.deleteItems(ids),
    restoreDelete: (token: string) => backend.restoreDelete(token),
    setPinned: (id: string, isPinned: boolean) =>
      backend.setPinned(id, isPinned),
    updateLanguage: async () => ({
      revision: 1,
      reason: "update-language" as const,
      ids: [],
    }),
    getQuickSlots: () => backend.getQuickSlots(),
    assignQuickSlot: (slot: QuickSlotNumber, itemId: string, replace: boolean) =>
      backend.assignQuickSlot(slot, itemId, replace),
    removeQuickSlot: async () => ({ success: true, slots: [] }),
    // The desktop bridge rejects backend failures as `<CODE>: <message>` errors.
    setSnippetTag: (id: string, tag: string | null) =>
      backend.setSnippetTag(id, tag).catch((error: Error) => {
        throw normalizeInvokeError(`${error.message}: ${error.message}`);
      }),
    onHistoryInvalidated: on("history"),
    onQuickArmoryInvalidated: on("armory"),
    onSettingsInvalidated: on("settings"),
    onLockStateChanged: on("lock"),
    onSyncStatusChanged: on("sync"),
  } as unknown as ClipboardDesktopApi;
  return {
    client: createDesktopSurfaceClient(api),
    backend,
    emit(event) {
      for (const listener of [...(channels.get(channelFor[event.type]) ?? [])])
        listener(event);
    },
    listenerCount: () =>
      [...channels.values()].reduce((total, set) => total + set.size, 0),
  };
}

function createClientFixture(kind: Kind): ClientFixture {
  const backend = createBackend();
  return kind === "bex"
    ? createBexFixture(backend)
    : createDesktopFixture(backend);
}

const container = document.createElement("div");
document.body.appendChild(container);

function createActions(overrides: Partial<HistoryActions> = {}): HistoryActions {
  return {
    paste: vi.fn<HistoryActions["paste"]>(async () => "handled"),
    copy: vi.fn<HistoryActions["copy"]>(async () => "handled"),
    copyMany: vi.fn<HistoryActions["copyMany"]>(async () => "handled"),
    pasteMany: vi.fn<HistoryActions["pasteMany"]>(async () => "handled"),
    openLink: vi.fn<HistoryActions["openLink"]>(async () => "handled"),
    ...overrides,
  };
}

function renderTooltip(
  fixture: ClientFixture,
  props: Partial<Parameters<typeof HistoryPanel>[0]> = {},
) {
  render(
    h(HistoryPanel, {
      client: fixture.client,
      actions: createActions(),
      density: "detailed",
      onDensityChange: vi.fn(),
      ...props,
    }),
    container,
  );
  return { unmount: () => render(null, container) };
}

async function flushPromises() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(selector: string) {
  const element = container.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`Missing element: ${selector}`);
  await act(async () => {
    element.click();
  });
  await flushPromises();
}

async function renderLoaded(kind: Kind, props = {}) {
  const fixture = createClientFixture(kind);
  const app = renderTooltip(fixture, props);
  await flushPromises();
  await vi.waitFor(() =>
    expect(container.querySelector('[data-item-id="clip-1"]')).not.toBeNull(),
  );
  return { fixture, app };
}

afterEach(() => {
  render(null, container);
});

describe.each(["bex", "desktop"] as const)("Tooltip on the %s SurfaceClient", (kind) => {
  it("maps invalidations to one active-page refresh and unsubscribes on unmount", async () => {
    const { fixture, app } = await renderLoaded(kind);
    expect(fixture.backend.queryHistory).toHaveBeenCalledTimes(1);
    expect(fixture.listenerCount()).toBeGreaterThan(0);

    await act(async () => fixture.emit({ type: "history-invalidated", revision: 4 }));
    await flushPromises();
    expect(fixture.backend.queryHistory).toHaveBeenCalledTimes(2);

    app.unmount();
    expect(fixture.listenerCount()).toBe(0);
  });

  it("does not requery history for non-history invalidations", async () => {
    const { fixture } = await renderLoaded(kind);
    await act(async () => fixture.emit({ type: "quick-armory-invalidated" }));
    await flushPromises();
    expect(fixture.backend.queryHistory).toHaveBeenCalledTimes(1);
  });

  it("pins with an explicit target state and refreshes the page", async () => {
    const { fixture } = await renderLoaded(kind);
    await click('[data-item-id="clip-1"] [aria-label="Fissa in alto"]');
    expect(fixture.backend.setPinned).toHaveBeenCalledWith("clip-1", true);
    await vi.waitFor(() =>
      expect(fixture.backend.queryHistory).toHaveBeenCalledTimes(2),
    );
    await click('[data-item-id="clip-1"] [aria-label="Rimuovi fissaggio"]');
    expect(fixture.backend.setPinned).toHaveBeenLastCalledWith("clip-1", false);
  });

  it("toggles from the pending pin state when clicked again before the refresh", async () => {
    const { fixture } = await renderLoaded(kind);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const applyPin = fixture.backend.setPinned.getMockImplementation()!;
    fixture.backend.setPinned.mockImplementation(async (id, isPinned) => {
      await gate;
      return applyPin(id, isPinned);
    });

    await click('[data-item-id="clip-1"] [aria-label="Fissa in alto"]');
    await click('[data-item-id="clip-1"] [aria-label="Fissa in alto"]');
    release();
    await flushPromises();

    expect(fixture.backend.setPinned.mock.calls).toEqual([
      ["clip-1", true],
      ["clip-1", false],
    ]);
  });

  it("routes a fast ArrowDown+Enter from the search field before any re-render", async () => {
    const paste = vi.fn<HistoryActions["paste"]>(async () => "handled");
    await renderLoaded(kind, { actions: createActions({ paste }) });
    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="Cerca nella cronologia degli appunti"]',
    )!;
    await act(async () => {
      search.focus();
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      (document.activeElement ?? search).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(paste).toHaveBeenCalledTimes(1);
    expect(paste.mock.calls[0]![0]).toMatchObject({ id: "clip-1" });
  });

  it("announces rows only while results own focus", async () => {
    await renderLoaded(kind);
    const search = container.querySelector<HTMLInputElement>('input[aria-label="Cerca nella cronologia degli appunti"]')!;
    const listbox = container.querySelector<HTMLElement>('[role="listbox"][aria-label="Risultati della cronologia degli appunti"]')!;
    const announced = () => {
      const id = listbox.getAttribute("aria-activedescendant");
      const row = id ? container.querySelector(`[id="${id}"]`) : null;
      return { row: row?.getAttribute("data-item-id"), selected: row?.getAttribute("aria-selected") };
    };
    expect(search.hasAttribute("aria-activedescendant")).toBe(false);
    expect(announced()).toEqual({ row: undefined, selected: undefined });
    expect(container.querySelector(".clipboard-item.keyboard-selected")).toBeNull();
    expect(container.querySelector(".tooltip-container")?.hasAttribute("aria-activedescendant")).toBe(false);

    await act(async () => {
      search.focus();
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const first = announced();
    expect(document.activeElement).toBe(listbox);
    expect(first).toEqual({ row: "clip-1", selected: "true" });

    await act(async () => {
      (document.activeElement ?? search).dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    const next = announced();
    expect(search.hasAttribute("aria-activedescendant")).toBe(false);
    expect(next.selected).toBe("true");
    expect(next.row).toBe("clip-2");
  });

  it("deletes through the client and restores with the returned Undo token", async () => {
    const { fixture } = await renderLoaded(kind);
    await click('[data-item-id="clip-1"] [aria-label="Elimina"]');
    expect(fixture.backend.deleteItems).toHaveBeenCalledWith(["clip-1"]);
    await vi.waitFor(() =>
      expect(container.querySelector(".tooltip-toast")).not.toBeNull(),
    );

    await click(".tooltip-toast button");
    expect(fixture.backend.restoreDelete).toHaveBeenCalledWith("undo-1");
  });

  it("passes a summary item to the surface action without resolving its payload", async () => {
    const paste = vi.fn<HistoryActions["paste"]>(async () => "handled");
    const { fixture } = await renderLoaded(kind, { actions: createActions({ paste }) });
    await click('[data-item-id="clip-2"] [aria-label="Incolla"]');
    await vi.waitFor(() => expect(paste).toHaveBeenCalledTimes(1));
    expect(fixture.backend.getPayload).not.toHaveBeenCalledWith("clip-2");
    expect(paste.mock.calls[0]![0]).toMatchObject({
      id: "clip-2",
      content: "clip-2 preview",
    });
  });

  it("copies an item once while its copy is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const copy = vi.fn(async () => {
      await gate;
      return "handled" as const;
    });
    await renderLoaded(kind, { actions: createActions({ copy }) });
    const copyButton = container.querySelector<HTMLButtonElement>(
      '[data-item-id="clip-1"] [aria-label="Copia negli appunti"]',
    )!;

    await act(async () => {
      copyButton.click();
      copyButton.click();
    });
    await flushPromises();
    expect(copy).toHaveBeenCalledTimes(1);
    release();
    await flushPromises();
  });

  it("copies a selected bulk set once while that copy is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const copyMany = vi.fn<HistoryActions["copyMany"]>(async () => {
      await gate;
      return "handled" as const;
    });
    await renderLoaded(kind, { actions: createActions({ copyMany }) });
    await click('[aria-label="Selezione multipla"]');
    await click('[data-item-id="clip-1"] .item-select-checkbox');
    await click('[data-item-id="clip-2"] .item-select-checkbox');
    const copyAll = container.querySelector<HTMLButtonElement>('.tooltip-bulk-actions button[aria-label="Copia tutto"]')!;

    await act(async () => {
      copyAll.click();
      copyAll.click();
    });
    await flushPromises();
    expect(copyMany).toHaveBeenCalledTimes(1);
    expect(copyMany.mock.calls[0]![0].map(({ id }) => id)).toEqual(["clip-1", "clip-2"]);
    release();
    await flushPromises();
  });

  it("surfaces a Quick Slot conflict and replaces only after confirmation", async () => {
    const { fixture } = await renderLoaded(kind);
    fixture.backend.occupy(2, "other-clip", "existing occupant");

    await click('[data-item-id="clip-1"] [aria-label="Assegna a Quick Armory"]');
    await vi.waitFor(() =>
      expect(container.querySelector('[aria-label="Slot 2"]')).not.toBeNull(),
    );
    await click('[aria-label="Slot 2"]');
    expect(fixture.backend.assignQuickSlot).toHaveBeenLastCalledWith(
      2,
      "clip-1",
      false,
    );
    await vi.waitFor(() =>
      expect(container.textContent).toContain("existing occupant"),
    );

    await click('[aria-label="Conferma sostituzione slot"]');
    expect(fixture.backend.assignQuickSlot).toHaveBeenLastCalledWith(
      2,
      "clip-1",
      true,
    );
    await vi.waitFor(() =>
      expect(container.querySelector(".tooltip-quick-slot-picker")).toBeNull(),
    );
  });

  it("assigns snippet tags and reports a taken tag with the same conflict error", async () => {
    const fixture = createClientFixture(kind);

    await expect(fixture.client.setSnippetTag("clip-1", "firma")).resolves.toMatchObject({
      reason: "update-snippet",
      ids: ["clip-1"],
    });
    await expect(fixture.client.setSnippetTag("clip-1", "taken")).rejects.toThrow(
      /^SNIPPET_TAG_CONFLICT$/,
    );
  });
});

function summary(id: string, isPinned: boolean): HistorySummary {
  return {
    id,
    timestamp: 1,
    type: "text",
    preview: `${id} preview`,
    isPinned,
    source: "desktop",
    hasPayload: true,
    thumbnailState: "missing",
  };
}

function slotView(
  slot: QuickSlotNumber,
  itemId: string,
  preview: string,
): QuickSlotView {
  return {
    slot,
    item: { id: itemId, timestamp: 2, type: "text", preview, isPinned: true, slot },
  };
}
