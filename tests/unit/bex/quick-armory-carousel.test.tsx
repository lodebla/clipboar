import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";

vi.mock("webextension-polyfill", () => ({
  default: {
    runtime: {
      sendMessage: vi.fn(),
    },
  },
}));

import { CLIPBOARD_MESSAGES } from "../../../src/shared/clipboard-messages";
import { DEFAULT_HISTORY_DATE_DISPLAY } from "../../../src/shared/history-date";
import { buildQuickArmorySession } from "../../../src/shared/quick-armory";
import type {
  HistoryCatalogEntry,
  HistoryCatalogSnapshot,
} from "../../../src/shared/history-repository";
import type {
  QuickArmoryEntry,
  QuickArmorySession,
} from "../../../src/shared/quick-armory";
import {
  QuickArmoryApp,
  type QuickArmoryAppProps,
} from "../../../src-bex/quick-armory/App";
import { QuickArmoryCard } from "../../../src-bex/quick-armory/Card";
import { QuickArmoryCarousel } from "../../../src-bex/quick-armory/Carousel";
import {
  createQuickArmoryClient,
  type QuickArmoryClient,
} from "../../../src-bex/quick-armory/client";

let container: HTMLDivElement;

function entry(
  id: string,
  options: Partial<QuickArmoryEntry> = {},
): QuickArmoryEntry {
  return {
    id,
    timestamp: 1,
    type: "text",
    preview: id,
    isPinned: false,
    ...options,
  };
}

function session(
  entries: QuickArmoryEntry[],
  lanes: QuickArmorySession["lanes"] = [],
): QuickArmorySession {
  return {
    mode: "chronological",
    entries,
    lanes,
    slots: entries.flatMap((item) =>
      item.slot === undefined ? [] : [{ slot: item.slot, item }],
    ),
    selectedId: entries[0]?.id ?? null,
  };
}

function catalogEntry(id: string, timestamp: number): HistoryCatalogEntry {
  return {
    id,
    timestamp,
    type: "text",
    preview: id,
    isPinned: false,
    source: "extension",
    hasPayload: true,
    thumbnailState: "missing",
  };
}

function catalog(entries: HistoryCatalogEntry[]): HistoryCatalogSnapshot {
  return {
    schemaVersion: 2,
    revision: 1,
    mediaRevision: 0,
    entries,
  };
}

function client(): Pick<QuickArmoryClient, "getPayload"> {
  return {
    getPayload: vi.fn<QuickArmoryClient["getPayload"]>(async (id: string) => ({
      success: true,
      payload: { id, type: "text", content: `original-${id}` },
    })),
  };
}

function ControlledApp(
  props: Omit<QuickArmoryAppProps, "selectedIndex" | "onSelectIndex" | "size" | "dateDisplay"> & Partial<Pick<QuickArmoryAppProps, "size" | "dateDisplay">> & {
    initialIndex?: number;
  },
) {
  const [selectedIndex, setSelectedIndex] = useState(props.initialIndex ?? 0);
  return h(QuickArmoryApp, {
    size: "standard",
    dateDisplay: DEFAULT_HISTORY_DATE_DISPLAY,
    ...props,
    selectedIndex,
    onSelectIndex: setSelectedIndex,
  });
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  });
}

async function press(key: string): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    window.dispatchEvent(event);
    await Promise.resolve();
  });
  return event;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  render(null, container);
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("QuickArmoryCarousel", () => {
  it("preserves file previews through sessions and renders image, text, metadata and missing state", async () => {
    const files = [
      { path: "C:\\foto.png", name: "foto.png", size: 2048, extension: "png", preview: { kind: "image" as const } },
      { path: "C:\\note.txt", name: "note.txt", size: 12, extension: "txt", preview: { kind: "text" as const, text: "prima riga\nseconda riga" } },
    ];
    const built = buildQuickArmorySession({
      snapshot: catalog([{ ...catalogEntry("files", 1), type: "file", files, mediaRevision: 3 }]),
      slots: [], mode: "chronological", historyLimit: 9,
    });
    expect(built.entries[0]?.files).toEqual(files);
    const getThumbnail = vi.fn(async () => "data:image/png;base64,preview");
    render(h(QuickArmoryCard, { entry: built.entries[0]!, offset: 0, getThumbnail, getFileAvailability: async () => false }), container);
    await flushEffects();
    expect(getThumbnail).toHaveBeenCalledWith("files");
    expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,preview");
    expect(container.textContent).toContain("foto.png");
    expect(container.textContent).toContain("2 KB");
    expect(container.textContent).toContain("+1");
    expect(container.textContent).toContain("File non più disponibile");
    render(h(QuickArmoryCard, { entry: { ...built.entries[0]!, files: [files[1]!] }, offset: 0 }), container);
    await flushEffects();
    expect(container.querySelector(".quick-armory-card__file-preview")?.textContent).toBe("prima riga\nseconda riga");
  });

  it("threads the optional color display setting to cards and resets it live", () => {
    const props: QuickArmoryAppProps = {
      session: session([entry("color", { preview: "#abcd" })]),
      selectedIndex: 0,
      onSelectIndex: vi.fn(),
      onConfirm: vi.fn(async () => {}),
      onClose: vi.fn(),
      size: "standard",
      dateDisplay: DEFAULT_HISTORY_DATE_DISPLAY,
      colorCategory: true,
    };
    render(h(QuickArmoryApp, props), container);
    expect(container.querySelector(".cb-color-swatch")).not.toBeNull();
    expect(container.querySelector(".quick-armory-card__type")?.textContent).toContain("Colore");
    render(h(QuickArmoryApp, { ...props, colorCategory: false }), container);
    expect(container.querySelector(".cb-color-swatch")).toBeNull();
  });
  it("positions a bounded standard ring by circular offset with one hidden card per side", () => {
    const entries = Array.from({ length: 8 }, (_, index) => entry(`clip-${index}`));

    render(h(QuickArmoryCarousel, { entries, selectedIndex: 0, size: "standard", dateDisplay: DEFAULT_HISTORY_DATE_DISPLAY }), container);

    const cards = [...container.querySelectorAll<HTMLElement>('[data-testid="quick-armory-card"]')];
    expect(cards).toHaveLength(5);
    expect(cards.map((card) => Number(card.dataset.offset)).sort((a, b) => a - b))
      .toEqual([-2, -1, 0, 1, 2]);
    expect(container.querySelector('[data-position="center"]')?.textContent).toContain("clip-0");
  });
  it("does not request thumbnails or link previews for hidden ring cards", async () => {
    const getThumbnail = vi.fn(async () => null);
    const getLinkPreview = vi.fn(async () => null);
    const entries = [
      entry("center"),
      entry("near"),
      entry("image-hidden", { type: "image", preview: "" }),
      entry("link-hidden", { type: "link", preview: "https://example.org/" }),
      entry("other-near"),
    ];
    render(h(QuickArmoryCarousel, {
      entries,
      selectedIndex: 0,
      size: "standard",
      dateDisplay: DEFAULT_HISTORY_DATE_DISPLAY,
      getThumbnail,
      getLinkPreview,
    }), container);
    await flushEffects();

    expect(container.querySelector('[data-entry-id="image-hidden"]')?.getAttribute("data-visible"))
      .toBe("false");
    expect(container.querySelector('[data-entry-id="link-hidden"]')?.getAttribute("data-visible"))
      .toBe("false");
    expect(getThumbnail).not.toHaveBeenCalled();
    expect(getLinkPreview).not.toHaveBeenCalled();
  });


  it("renders a single clip once and never duplicates either of two clips", () => {
    render(h(QuickArmoryCarousel, {
      entries: [entry("only")],
      selectedIndex: 0,
      size: "large",
      dateDisplay: DEFAULT_HISTORY_DATE_DISPLAY,
    }), container);
    expect([...container.querySelectorAll<HTMLElement>('[data-testid="quick-armory-card"]')]
      .map((card) => [card.dataset.offset, card.dataset.position])).toEqual([["0", "center"]]);

    const entries = [entry("latest"), entry("older")];
    render(h(QuickArmoryCarousel, { entries, selectedIndex: 0, size: "large", dateDisplay: DEFAULT_HISTORY_DATE_DISPLAY }), container);
    const cards = [...container.querySelectorAll<HTMLElement>('[data-testid="quick-armory-card"]')];
    expect(cards).toHaveLength(2);
    expect(new Set(cards.map((card) => card.dataset.entryId)).size).toBe(2);
  });

  it("keeps card nodes keyed by entry id as the visible offsets shift", () => {
    const entries = Array.from({ length: 8 }, (_, index) => entry(`clip-${index}`));
    render(h(QuickArmoryCarousel, { entries, selectedIndex: 2, size: "standard", dateDisplay: DEFAULT_HISTORY_DATE_DISPLAY }), container);
    const retained = new Map(
      [...container.querySelectorAll<HTMLElement>('[data-testid="quick-armory-card"]')]
        .map((card) => [card.dataset.entryId, card]),
    );

    render(h(QuickArmoryCarousel, {
      entries,
      selectedIndex: 3,
      size: "standard",
      dateDisplay: DEFAULT_HISTORY_DATE_DISPLAY,
      lastMovement: "advance",
    }), container);

    expect(container.querySelector<HTMLElement>('[data-position="center"]')?.dataset.entryId).toBe("clip-3");
    for (const card of container.querySelectorAll<HTMLElement>('[data-testid="quick-armory-card"]')) {
      const previous = retained.get(card.dataset.entryId!);
      if (previous) expect(card).toBe(previous);
    }
  });

  it("renders bounded summaries, Italian type labels, and slot keycaps", () => {
    render(h(QuickArmoryCard, {
      entry: entry("safe", {
        preview: "x".repeat(300),
        type: "code",
        language: "TypeScript",
        slot: 4,
      }),
      offset: 0,
      size: "standard",
      dateDisplay: DEFAULT_HISTORY_DATE_DISPLAY,
    }), container);

    const card = container.querySelector('[data-testid="quick-armory-card"]');
    expect(card?.getAttribute("data-position")).toBe("center");
    expect(card?.getAttribute("data-offset")).toBe("0");
    expect(card?.textContent).toContain("Codice");
    expect(card?.textContent).toContain("TypeScript");
    expect(card?.querySelector("kbd")?.textContent).toBe("4");
    expect(card?.textContent?.length).toBeLessThan(260);
  });

  it("uses the source app icon through the app and falls back to the type icon", async () => {
    const getAppIcon = vi.fn(async () => "data:image/png;base64,aWNvbg==");
    const props = {
      session: buildQuickArmorySession({
        snapshot: catalog([{ ...catalogEntry("editor", 1), source: "desktop", sourceApp: { name: "Editor", executable: "/apps/editor", windowTitle: "Documento.txt" } }]),
        slots: [], mode: "chronological", historyLimit: 9,
      }),
      onConfirm: vi.fn(), onClose: vi.fn(), getAppIcon,
    };
    render(h(ControlledApp, props), container);
    await flushEffects();
    expect(getAppIcon).toHaveBeenCalledWith("/apps/editor");
    expect(container.querySelector(".quick-armory-card__type img")?.getAttribute("src")).toContain("data:image/png");
    expect(container.querySelector(".quick-armory-card__type svg")).toBeNull();
    expect(container.querySelector(".quick-armory-card__domain")?.textContent).toBe("Editor");
    render(h(ControlledApp, { ...props, session: session([entry("plain")]) }), container);
    await flushEffects();
    expect(container.querySelector(".quick-armory-card__type img")).toBeNull();
    expect(container.querySelector(".quick-armory-card__type svg")).not.toBeNull();
  });

  it("loads link preview visuals by clip id when enabled", async () => {
    const getLinkPreview = vi.fn(async () => ({
      url: "https://example.org/article",
      title: "An Example Article",
    }));
    render(h(QuickArmoryCard, {
      entry: entry("article", { type: "link", preview: "https://example.org/article" }),
      offset: 0,
      getLinkPreview,
    }), container);
    await flushEffects();
    await flushEffects();

    expect(getLinkPreview).toHaveBeenCalledWith("article");
    expect(container.querySelector(".link-visual__title")?.textContent).toBe("An Example Article");
  });

  it("moves cards left on ArrowRight and right on ArrowLeft without swapping the ring", async () => {
    render(h(ControlledApp, {
      session: session(Array.from({ length: 7 }, (_, index) => entry(`clip-${index}`))),
      onConfirm: vi.fn(),
      onClose: vi.fn(),
    }), container);
    await flushEffects();

    await press("ArrowRight");
    const right = container.querySelector('[data-position="center"]')!;
    expect(right.textContent).toContain("clip-1");
    expect(container.querySelector('[data-entry-id="clip-0"]')?.getAttribute("data-offset"))
      .toBe("-1");
    expect(container.querySelectorAll('[data-testid="quick-armory-card"]')).toHaveLength(5);

    await press("ArrowLeft");
    const left = container.querySelector('[data-position="center"]')!;
    expect(left.textContent).toContain("clip-0");
    expect(container.querySelector('[data-entry-id="clip-1"]')?.getAttribute("data-offset"))
      .toBe("1");
  });
  it("navigates once per wheel notch and keeps pixel inertia within one gesture", async () => {
    const onConfirm = vi.fn();
    render(h(ControlledApp, {
      session: session([entry("a"), entry("b"), entry("c")], [
        { key: "image", label: "Immagini", entries: [entry("photo", { type: "image" })] },
      ]),
      onConfirm, onClose: vi.fn(),
    }), container);
    await flushEffects();
    const app = container.querySelector(".quick-armory-app")!;
    const wheel = (deltaX: number, deltaY: number, deltaMode: number) => act(async () => {
      app.dispatchEvent(new WheelEvent("wheel", { deltaX, deltaY, deltaMode, bubbles: true, cancelable: true }));
    });
    const center = () => app.querySelector<HTMLElement>('.quick-armory-stage__row--active [data-position="center"]')?.dataset.entryId;
    await wheel(1, 0, 1);
    expect(center()).toBe("b");
    await wheel(1, 0, 1);
    expect(center()).toBe("c");
    await wheel(-21, 0, 0);
    await wheel(-25, 0, 0);
    await wheel(-45, 0, 0);
    expect(center()).toBe("b");
    await wheel(0, 1, 2);
    expect(center()).toBe("photo");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("switches lanes vertically while preserving each lane selection and primary slots", async () => {
    render(h(ControlledApp, {
      session: session(
        [entry("primary", { slot: 1 }), entry("primary-old")],
        [
          { key: "image", label: "Immagini", entries: [entry("image-new"), entry("image-old")] },
          { key: "custom:Design", label: "Design", entries: [entry("design")] },
        ],
      ),
      onConfirm: vi.fn(),
      onClose: vi.fn(),
    }), container);
    await flushEffects();

    expect(container.querySelector('[role="tablist"]')?.getAttribute("aria-orientation"))
      .toBe("vertical");
    expect([...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent))
      .toEqual(["Recenti2", "Immagini2", "Design1"]);

    await press("ArrowDown");
    expect(container.querySelector(".quick-armory-stage__row--active [data-position=\"center\"]")
      ?.getAttribute("data-entry-id")).toBe("image-new");
    await press("ArrowRight");
    await press("ArrowDown");
    await press("ArrowUp");
    expect(container.querySelector(".quick-armory-stage__row--active [data-position=\"center\"]")
      ?.getAttribute("data-entry-id")).toBe("image-old");
    await press("1");
    expect(container.querySelector(".quick-armory-stage__row--active [data-position=\"center\"]")
      ?.getAttribute("data-entry-id")).toBe("primary");
  });

  it("selects a side card on click and confirms only when the selected card is clicked", async () => {
    const onConfirm = vi.fn();
    render(h(ControlledApp, {
      session: session([entry("latest"), entry("older"), entry("oldest")]),
      onConfirm,
      onClose: vi.fn(),
    }), container);
    await flushEffects();

    const sideCard = container.querySelector<HTMLElement>('[data-offset="1"][data-visible="true"]')!;
    await act(async () => { sideCard.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(container.querySelector('[data-position="center"]')?.getAttribute("data-entry-id"))
      .toBe("older");
    expect(onConfirm).not.toHaveBeenCalled();

    const centerCard = container.querySelector<HTMLElement>('[data-position="center"]')!;
    await act(async () => { centerCard.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ id: "older" }));
  });

  it("retargets repeated key navigation and keeps the card count bounded", async () => {
    render(h(ControlledApp, {
      session: session(Array.from({ length: 20 }, (_, index) => entry(`clip-${index}`))),
      onConfirm: vi.fn(),
      onClose: vi.fn(),
    }), container);
    await flushEffects();

    await press("ArrowRight");
    await press("ArrowRight");
    await press("ArrowRight");
    expect(container.querySelector<HTMLElement>('[data-position="center"]')?.dataset.entryId).toBe("clip-3");
    expect(container.querySelectorAll('[data-testid="quick-armory-card"]')).toHaveLength(5);
  });

  it("does not confirm while rendering or moving selection", async () => {
    const onConfirm = vi.fn();
    render(h(ControlledApp, {
      session: session([entry("latest"), entry("older")]),
      onConfirm,
      onClose: vi.fn(),
    }), container);
    await flushEffects();

    await press("ArrowRight");
    await press("1");

    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("confirms the selected entry only after explicit confirmation", async () => {
    const onConfirm = vi.fn();
    render(h(ControlledApp, {
      session: session([entry("latest"), entry("older")]),
      onConfirm,
      onClose: vi.fn(),
    }), container);
    await flushEffects();

    await press("Enter");
    await flushEffects();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ id: "latest" }));
  });

  it("confirms the normalized selection after a session shrink", async () => {
    const onConfirm = vi.fn();
    render(h(QuickArmoryApp, {
      session: session([entry("latest"), entry("older")]),
      selectedIndex: 4,
      onSelectIndex: vi.fn(),
      onConfirm,
      onClose: vi.fn(),
      size: "standard",
      dateDisplay: DEFAULT_HISTORY_DATE_DISPLAY,
    }), container);
    await flushEffects();

    expect(container.querySelector<HTMLElement>('[data-position="center"]')?.dataset.entryId).toBe("latest");
    await press("Enter");
    await flushEffects();
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ id: "latest" }));
  });

  it("shows empty-slot feedback in Italian without changing selection", async () => {
    render(h(ControlledApp, {
      session: session([entry("latest", { slot: 1 }), entry("older")]),
      onConfirm: vi.fn(),
      onClose: vi.fn(),
    }), container);
    await flushEffects();

    await press("2");
    expect(container.querySelector<HTMLElement>('[data-position="center"]')?.dataset.entryId).toBe("latest");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Lo slot 2 è vuoto");
  });

  it("selects an old populated chronological slot instead of reporting it empty", async () => {
    const armorySession = buildQuickArmorySession({
      snapshot: catalog([
        catalogEntry("latest", 30),
        catalogEntry("recent", 20),
        catalogEntry("slot-one", 10),
      ]),
      slots: [{ slot: 1, itemId: "slot-one" }],
      mode: "chronological",
      historyLimit: 1,
    });
    render(h(ControlledApp, {
      session: armorySession,
      onConfirm: vi.fn(),
      onClose: vi.fn(),
    }), container);
    await flushEffects();

    await press("1");
    expect(container.querySelector<HTMLElement>('[data-position="center"]')?.dataset.entryId).toBe("slot-one");
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

});

describe("Quick Armory summary client", () => {
  it("uses summary messages until a caller explicitly requests a payload", async () => {
    const sendMessage = vi.fn(async () => ({ success: true }));
    const armoryClient = createQuickArmoryClient(sendMessage);

    await armoryClient.getSession();
    await armoryClient.getSlots();

    expect(sendMessage).toHaveBeenNthCalledWith(1, {
      type: CLIPBOARD_MESSAGES.getQuickArmorySession,
    });
    expect(sendMessage).toHaveBeenNthCalledWith(2, {
      type: CLIPBOARD_MESSAGES.getQuickSlots,
    });
    expect(sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: CLIPBOARD_MESSAGES.getHistoryPayload }),
    );

    await armoryClient.getPayload("latest");
    expect(sendMessage).toHaveBeenLastCalledWith({
      type: CLIPBOARD_MESSAGES.getHistoryPayload,
      data: { id: "latest" },
    });
  });
  it("caches thumbnail and link requests for an open session and clears them on unsubscribe", async () => {
    const sendMessage = vi.fn(async (message: unknown) => {
      const type = message && typeof message === "object" && "type" in message
        ? message.type
        : undefined;
      if (type === CLIPBOARD_MESSAGES.getHistoryThumbnail) {
        return {
          success: true,
          thumbnail: { dataUrl: "data:image/png;base64,aGVsbG8=" },
        };
      }
      if (type === CLIPBOARD_MESSAGES.getLinkPreview) {
        return {
          success: true,
          preview: { url: "https://example.org/", title: "Example" },
        };
      }
      return { success: true };
    });
    const armoryClient = createQuickArmoryClient(sendMessage);

    const thumbnail = armoryClient.getThumbnail("image");
    expect(armoryClient.getThumbnail("image")).toBe(thumbnail);
    expect(await thumbnail).toBe("data:image/png;base64,aGVsbG8=");
    const preview = armoryClient.getLinkPreview("link");
    expect(armoryClient.getLinkPreview("link")).toBe(preview);
    expect(await preview).toEqual({
      url: "https://example.org/",
      title: "Example",
    });
    expect(sendMessage).toHaveBeenNthCalledWith(1, {
      type: CLIPBOARD_MESSAGES.getHistoryThumbnail,
      data: { id: "image" },
    });
    expect(sendMessage).toHaveBeenNthCalledWith(2, {
      type: CLIPBOARD_MESSAGES.getLinkPreview,
      data: { id: "link" },
    });

    await armoryClient.unsubscribe();
    await armoryClient.getLinkPreview("link");
    expect(sendMessage).toHaveBeenCalledTimes(4);
    expect(sendMessage).toHaveBeenLastCalledWith({
      type: CLIPBOARD_MESSAGES.getLinkPreview,
      data: { id: "link" },
    });
  });

  it("waits for a thumbnail that is still generating and never remembers a miss", async () => {
    vi.useFakeTimers();
    try {
      const answers = [
        { success: false, id: "fresh", state: "pending" },
        { success: false, id: "fresh", state: "pending" },
        {
          success: true,
          id: "fresh",
          state: "ready",
          thumbnail: { dataUrl: "data:image/webp;base64,AA==" },
        },
      ];
      const pendingThenReady = vi.fn(async () => answers.shift());
      const thumbnail = createQuickArmoryClient(pendingThenReady).getThumbnail("fresh");
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(thumbnail).resolves.toBe("data:image/webp;base64,AA==");
      expect(pendingThenReady).toHaveBeenCalledTimes(3);

      const failed = vi.fn(async () => ({ success: false, id: "broken", state: "failed" }));
      const client = createQuickArmoryClient(failed);
      await expect(client.getThumbnail("broken")).resolves.toBeNull();
      await expect(client.getThumbnail("broken")).resolves.toBeNull();
      expect(failed).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
