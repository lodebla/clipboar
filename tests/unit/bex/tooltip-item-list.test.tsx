import { afterEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";

const historyFixture = vi.hoisted(() => ({
  items: [] as any[],
  loading: false,
  apps: [] as { name: string; executable: string }[],
  formats: [] as string[],
  query: vi.fn(),
}));

vi.mock("../../../src-bex/tooltip/hooks/useTooltipHistoryQuery", () => ({
  useTooltipHistoryQuery: (options: unknown) => {
    historyFixture.query(options);
    return {
      items: historyFixture.items,
      facets: { tabCounts: Object.fromEntries(["all", "text", "link", "code", "image", "file"].map(type => [type, type === "all" ? historyFixture.items.length : historyFixture.items.filter(item => item.type === type).length])), languages: [], apps: historyFixture.apps, formats: historyFixture.formats },
      loading: historyFixture.loading,
      error: null,
      hasMore: false,
      loadMore: vi.fn(),
      refresh: vi.fn(),
    };
  },
}));

import { ItemList } from "../../../src-bex/tooltip/ItemList";
import HistoryPanel from "../../../src-bex/history-panel/HistoryPanel";
import type { HistoryActions, TooltipItem } from "../../../src-bex/history-panel/actions";
import type { SurfaceClient } from "../../../src/shared/surface-client";
import { HISTORY_CATALOG_PREVIEW_LENGTH } from "../../../src/shared/history-repository";

// History pages come from the mocked hook; the client only needs to exist.
const client: SurfaceClient = {
  queryHistory: vi.fn(),
  getPayload: vi.fn(),
  getThumbnail: vi.fn(),
  deleteItems: vi.fn(),
  restoreDelete: vi.fn(),
  setPinned: vi.fn(),
  updateLanguage: vi.fn(),
  setOcrText: vi.fn(),
  replaceItemContent: vi.fn(),
  addDerivedImage: vi.fn<SurfaceClient["addDerivedImage"]>(),
  setSnippetTag: vi.fn(),
  getItemBySnippetTag: vi.fn(),
  getQuickSlots: vi.fn(),
  assignQuickSlot: vi.fn(),
  removeQuickSlot: vi.fn(),
  subscribe: () => () => undefined,
};

const actions: HistoryActions = {
  paste: vi.fn<HistoryActions["paste"]>(async () => "handled"),
  copy: vi.fn<HistoryActions["copy"]>(async () => "handled"),
  copyMany: vi.fn<HistoryActions["copyMany"]>(async () => "handled"),
  pasteMany: vi.fn<HistoryActions["pasteMany"]>(async () => "handled"),
  openLink: vi.fn<HistoryActions["openLink"]>(async () => "handled"),
};

function TooltipWithClient(props: Partial<Parameters<typeof HistoryPanel>[0]>) {
  return h(HistoryPanel, {
    client,
    actions,
    density: "detailed",
    onDensityChange: vi.fn(),
    ...props,
  });
}

const container = document.createElement("div");
document.body.appendChild(container);

function makeItems(count: number): TooltipItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `item-${index}`,
    timestamp: count - index,
    type: "text",
    preview: `Clipboard item ${index}`,
    content: `Clipboard item ${index}`,
    hasPayload: true,
    isPinned: false,
    source: "extension",
    thumbnailState: "missing",
  }));
}

function makeItemWithSource(): TooltipItem {
  return {
    id: "source-item",
    timestamp: Date.UTC(2026, 0, 2, 3, 4),
    type: "text",
    preview: "Clipboard item with source",
    content: "Clipboard item with source",
    hasPayload: true,
    isPinned: false,
    source: "extension",
    thumbnailState: "missing",
    sourceContext: {
      domain: "docs.example",
      pageTitle: "Project notes",
    },
  };
}

function renderItemList(
  props: Partial<Parameters<typeof ItemList>[0]> & { items: TooltipItem[] },
) {
  render(
    h(ItemList, {
      selectedIndex: 0,
      onPaste: vi.fn(),
      onCopy: vi.fn(),
      onTogglePin: vi.fn(),
      onDelete: vi.fn(),
      onOpenLink: vi.fn(),
      onAssignQuickSlot: vi.fn(),
      selectMode: false,
      selectedIds: new Set<string>(),
      onToggleSelect: vi.fn(),
      onLoadContent: vi.fn(async () => ""),
      ...props,
    }),
    container,
  );
}

afterEach(() => {
  render(null, container);
  vi.useRealTimers();
  historyFixture.items = [];
  historyFixture.loading = false;
  historyFixture.apps = [];
  historyFixture.formats = [];
  historyFixture.query.mockClear();
});

describe("tooltip ItemList windowing", () => {
  it("renders a responsive grid and virtualizes entire card rows", async () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(620);
    await act(async () => renderItemList({ items: makeItems(100), density: "cards", selectMode: true, selectedIds: new Set(["item-1", "item-0"]) }));
    expect(container.querySelector<HTMLElement>(".tooltip-item-window")?.style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");
    expect(container.querySelectorAll(".clipboard-item").length).toBeLessThan(20);
    expect(container.querySelector('[data-item-id="item-1"] .item-selection-order')?.textContent).toBe("1");
    expect(container.querySelector('[data-item-id="item-0"] .item-selection-order')?.textContent).toBe("2");
    expect(container.querySelectorAll(".item-card-footer").length).toBeGreaterThan(0);
    width.mockRestore();
  });
  it("does not duplicate URL content beneath a card link preview", async () => {
    const link = { ...makeItems(1)[0]!, type: "link" as const, content: "https://example.com/docs" };
    await act(async () => renderItemList({ items: [link], density: "cards" }));
    expect(container.querySelector(".item-content")).toBeNull();
    expect(container.querySelector(".link-visual--tile")).not.toBeNull();
  });
  it("keeps complete summary rows draggable without loading originals on mount", async () => {
    const load = vi.fn(async () => "Original payload");
    const items = (["text", "link", "code"] as const).map(type => ({
      ...makeItems(1)[0]!,
      id: `item-${type}`,
      type,
      preview: "Complete summary",
      content: "Complete summary",
    }));
    await act(async () => renderItemList({ items, onLoadContent: load }));
    expect(load).not.toHaveBeenCalled();
    expect(Array.from(container.querySelectorAll(".clipboard-item")).map(row => row.getAttribute("draggable"))).toEqual(["true", "true", "true"]);
  });
  it.each(["text", "link", "code"] as const)("exports complete %s summary content synchronously", async type => {
    Object.defineProperty(HTMLElement.prototype, "ondragstart", { value: null, configurable: true });
    const summary = "Complete summary content";
    const load = vi.fn(async () => "Different original payload");
    await act(async () => renderItemList({ items: [{ ...makeItems(1)[0]!, type, preview: summary, content: summary }], onLoadContent: load }));
    const data = new Map<string, string>();
    const event = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { setData: (format: string, content: string) => data.set(format, content) } });
    container.querySelector(".clipboard-item")!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(data.get("text/plain")).toBe(summary);
    expect(data.get("text/uri-list")).toBe(type === "link" ? summary : undefined);
    expect(load).not.toHaveBeenCalled();
    Reflect.deleteProperty(HTMLElement.prototype, "ondragstart");
  });
  it.each(["catalog head", "search context"])("cancels a truncated %s drag until intent-loaded original content is ready", async kind => {
    Object.defineProperty(HTMLElement.prototype, "ondragstart", { value: null, configurable: true });
    const original = "complete original ".repeat(40);
    const preview = kind === "catalog head" ? original.slice(0, HISTORY_CATALOG_PREVIEW_LENGTH)
      : original.slice(0, HISTORY_CATALOG_PREVIEW_LENGTH - 2) + "…";
    let resolveContent!: (content: string) => void;
    const loaded = new Promise<string>(resolve => { resolveContent = resolve; });
    const load = vi.fn(() => loaded);
    await act(async () => renderItemList({ items: [{ ...makeItems(1)[0]!, preview, content: preview }], onLoadContent: load }));
    const row = container.querySelector<HTMLElement>(".clipboard-item")!;
    expect(load).not.toHaveBeenCalled();
    expect(row.getAttribute("draggable")).toBe("true");
    await act(async () => { row.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(load).toHaveBeenCalledWith("item-0");
    const data = new Map<string, string>();
    const first = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(first, "dataTransfer", { value: { setData: (format: string, content: string) => data.set(format, content) } });
    row.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    expect(data.get("text/plain")).toBeUndefined();
    await act(async () => { resolveContent(original); await loaded; });
    const retry = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(retry, "dataTransfer", { value: { setData: (format: string, content: string) => data.set(format, content) } });
    row.dispatchEvent(retry);
    expect(retry.defaultPrevented).toBe(false);
    expect(data.get("text/plain")).toBe(original);
    Reflect.deleteProperty(HTMLElement.prototype, "ondragstart");
  });
  it("exports original text on drag without selecting or pasting", async () => {
    // Happy DOM omits this native event property; Preact uses it to normalize event casing.
    Object.defineProperty(HTMLElement.prototype, "ondragstart", { value: null, configurable: true, writable: true });
    const paste = vi.fn(), select = vi.fn(), data = new Map<string, string>();
    const original = "Original complete text ".repeat(30);
    const preview = original.slice(0, HISTORY_CATALOG_PREVIEW_LENGTH);
    await act(async () => renderItemList({ items: [{ ...makeItems(1)[0]!, preview, content: preview }], onPaste: paste, onToggleSelect: select, selectMode: true, onLoadContent: async () => original }));
    const row = container.querySelector<HTMLElement>(".clipboard-item")!;
    await act(async () => { row.dispatchEvent(new MouseEvent("mouseenter")); });
    expect(row.getAttribute("draggable")).toBe("true");
    const event = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { setData: (format: string, content: string) => data.set(format, content), effectAllowed: "" } });
    row.dispatchEvent(event);
    row.click();
    expect(data.get("text/plain")).toBe(original);
    expect(paste).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    Reflect.deleteProperty(HTMLElement.prototype, "ondragstart");
  });
  it("retains native image gesture state until IPC completes, not cancelled DOM dragend", async () => {
    Object.defineProperty(HTMLElement.prototype, "ondragstart", { value: null, configurable: true });
    Object.defineProperty(HTMLElement.prototype, "ondragend", { value: null, configurable: true });
    const pending = Promise.withResolvers<void>();
    const imageDrag = vi.fn(() => pending.promise);
    const paste = vi.fn();
    await act(async () => renderItemList({ items: [{ ...makeItems(1)[0]!, type: "image" }], onImageDrag: imageDrag, onPaste: paste }));
    const row = container.querySelector<HTMLElement>(".clipboard-item")!;
    const start = new Event("dragstart", { bubbles: true, cancelable: true });
    row.dispatchEvent(start);
    expect(start.defaultPrevented).toBe(true);
    expect(imageDrag).toHaveBeenCalledWith("item-0");
    row.dispatchEvent(new Event("dragend", { bubbles: true }));
    expect(row.dataset.clipDragActive).toBe("true");
    row.click();
    expect(paste).not.toHaveBeenCalled();
    await act(async () => { pending.resolve(); await pending.promise; });
    expect(row.dataset.clipDragActive).toBeUndefined();
    Reflect.deleteProperty(HTMLElement.prototype, "ondragstart");
    Reflect.deleteProperty(HTMLElement.prototype, "ondragend");
  });
  it("passes selected app and file format to history queries and clears both", async () => {
    historyFixture.items = [{ ...makeItems(1)[0], type: "file" }];
    historyFixture.apps = [{ name: "Editor", executable: "C:\\Apps\\Editor.EXE" }];
    historyFixture.formats = ["png", "txt"];
    await act(async () => render(h(TooltipWithClient, { density: "detailed" }), container));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Filtro app"]')!.click());
    await act(async () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((node) => node.textContent?.includes("Editor"))!.click());
    expect(historyFixture.query).toHaveBeenLastCalledWith(expect.objectContaining({ filters: expect.objectContaining({ app: "c:/apps/editor.exe" }) }));
    await act(async () => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((node) => node.textContent?.includes("File"))!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Filtro formato"]')!.click());
    await act(async () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((node) => node.textContent === "PNG")!.click());
    expect(historyFixture.query).toHaveBeenLastCalledWith(expect.objectContaining({ category: "file", filters: expect.objectContaining({ app: "c:/apps/editor.exe", format: "png" }) }));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Azzera filtri"]')!.click());
    expect(historyFixture.query).toHaveBeenLastCalledWith(expect.objectContaining({ filters: expect.objectContaining({ app: "", format: "" }) }));
  });
  it("keeps text file previews local without loading payloads or inventing missing state", async () => {
    const file: TooltipItem = {
      ...makeItems(1)[0]!, type: "file", content: "/notes.txt",
      files: [{ path: "/notes.txt", name: "notes.txt", size: 0, extension: "txt", preview: { kind: "text", text: "first captured line" } }],
    };
    const thumbnail = vi.fn(async () => "");
    const payload = vi.fn(async () => "/notes.txt");
    await act(async () => renderItemList({ items: [file], density: "detailed", onLoadThumbnail: thumbnail, onLoadContent: payload }));
    expect(container.querySelector(".item-file-preview")?.textContent).toBe("first captured line");
    expect(container.querySelector(".item-file-size")?.textContent).toBe("0 B");
    expect(container.querySelector(".item-file-count")).toBeNull();
    expect(container.querySelector(".item-file-missing")).toBeNull();
    expect(thumbnail).not.toHaveBeenCalled();
    expect(payload).not.toHaveBeenCalled();
  });
  it.each(["compact", "detailed"] as const)("renders file metadata, thumbnail and runtime missing state in %s", async (density) => {
    const base = makeItems(1)[0]!;
    const file: TooltipItem = {
      ...base, type: "file", source: "desktop",
      content: "/photo.png\n/notes.txt",
      files: [
        { path: "/photo.png", name: "photo.png", size: 2048, extension: "png", preview: { kind: "image" } },
        { path: "/notes.txt", name: "notes.txt", size: 30, extension: "txt" },
      ],
    };
    const thumbnail = vi.fn(async () => "data:image/png;base64,dGh1bWI=");
    const availability = vi.fn(async () => false);
    await act(async () => renderItemList({ items: [file], density, onLoadThumbnail: thumbnail, getFileAvailability: availability }));
    expect((container.querySelector(".tooltip-item-spacer") as HTMLElement).style.height).toBe(density === "compact" ? "96px" : "168px");
    expect(container.querySelector(".clipboard-item.is-file-image.is-image")).not.toBeNull();
    expect(container.querySelector(".item-file-name")?.textContent).toBe("photo.png");
    expect(container.querySelector(".item-file-size")?.textContent).toBe("2 KB");
    expect(container.querySelector(".item-file-count")?.textContent).toBe("+1");
    expect(container.querySelector(".item-file-icon svg")).not.toBeNull();
    await vi.waitFor(() => expect(container.querySelector(".item-file-thumbnail")?.getAttribute("src")).toContain("data:image/png"));
    await vi.waitFor(() => expect(container.textContent).toContain("File non più disponibile"));
    expect(thumbnail).toHaveBeenCalledWith(file.id);
    expect(availability).toHaveBeenCalledWith(file.id);
    expect(container.textContent).not.toContain("/photo.png");
  });

  it("uses the captured thumbnail, not file paths, in the compact preview strip", async () => {
    historyFixture.items = [{
      ...makeItems(1)[0]!, type: "file", source: "desktop", content: "/photo.png", preview: "/photo.png",
      files: [{ path: "/photo.png", name: "photo.png", size: 1, extension: "png", preview: { kind: "image" } }],
    }];
    const getThumbnail = vi.fn(async (id: string) => ({
      success: true, id, state: "ready" as const,
      thumbnail: { id, dataUrl: "data:image/png;base64,dGh1bWI=", width: 20, height: 20, format: "image/png" as const, byteLength: 5, mediaRevision: 0 },
    }));
    const getPayload = vi.fn();
    await act(async () => render(h(TooltipWithClient, { density: "compact", client: { ...client, getThumbnail, getPayload } }), container));
    await act(async () => { container.querySelector<HTMLElement>(".clipboard-item")!.dispatchEvent(new MouseEvent("mouseenter")); });
    await vi.waitFor(() => expect(container.querySelector(".history-preview-strip img")?.getAttribute("src")).toContain("data:image/png"));
    expect(getPayload).not.toHaveBeenCalled();
  });

  it.each(["detailed", "cards"] as const)("shows source app icons and title through the panel client in %s", async (density) => {
    historyFixture.items = [{ ...makeItems(1)[0]!, source: "desktop", sourceApp: { name: "Editor", executable: "/apps/editor", windowTitle: "Documento privato.txt" } }];
    const getAppIcon = vi.fn(async () => "data:image/png;base64,aWNvbg==");
    await act(async () => render(h(TooltipWithClient, { density, client: { ...client, getAppIcon } }), container));
    expect(getAppIcon).toHaveBeenCalledWith("/apps/editor");
    const attribution = container.querySelector(density === "cards" ? ".item-card-source" : ".item-source-app");
    expect(attribution?.textContent).toBe("Editor");
    expect(attribution?.getAttribute("title")).toBe("Editor · Documento privato.txt");
    await vi.waitFor(() => expect(attribution?.querySelector("img")?.getAttribute("src")).toContain("data:image/png"));
  });
  it("omits source app attribution and icon lookup in compact view", async () => {
    historyFixture.items = [{ ...makeItems(1)[0]!, source: "desktop", sourceApp: { name: "Editor", executable: "/apps/editor", windowTitle: "Documento privato.txt" } }];
    const getAppIcon = vi.fn(async () => "data:image/png;base64,aWNvbg==");
    await act(async () => render(h(TooltipWithClient, { density: "compact", client: { ...client, getAppIcon } }), container));
    expect(container.querySelector(".item-source-app")).toBeNull();
    expect(container.querySelector(".item-app-window-title")).toBeNull();
    expect(getAppIcon).not.toHaveBeenCalled();
  });
  it("renders a safe Color swatch and badge without changing density", () => {
    const items = makeItems(1);
    items[0] = { ...items[0]!, content: "#ABCD", preview: "#ABCD" };
    renderItemList({ items, density: "compact", colorCategory: true });
    expect(container.querySelector(".cb-color-swatch")).not.toBeNull();
    expect(container.querySelector(".item-type-label")?.textContent).toBe("COL");
    expect(container.querySelector(".item-type")?.getAttribute("aria-label")).toBe("Colore");
    expect(container.querySelector(".clipboard-item")?.classList.contains("density-compact")).toBe(true);
    renderItemList({ items, density: "compact", colorCategory: false });
    expect(container.querySelector(".cb-color-swatch")).toBeNull();
    expect(container.querySelector(".item-type-label")?.textContent).toBe("TXT");
    renderItemList({ items: [{ ...items[0]!, content: "#abc; background:url(https://evil.test)" }], density: "compact", colorCategory: true });
    expect(container.querySelector(".cb-color-swatch")).toBeNull();
  });
  it("mounts only the visible window for a large history", () => {
    renderItemList({ items: makeItems(500), density: "detailed" });

    expect(
      container.querySelectorAll(".clipboard-item").length,
    ).toBeGreaterThan(0);
    expect(container.querySelectorAll(".clipboard-item").length).toBeLessThan(
      20,
    );
    expect(
      (container.querySelector(".tooltip-item-spacer") as HTMLElement).style
        .height,
    ).toBe("54000px");
  });

  it("uses a shorter fixed spacer for compact density", () => {
    renderItemList({ items: makeItems(500), density: "compact" });

    expect(
      (container.querySelector(".tooltip-item-spacer") as HTMLElement).style
        .height,
    ).toBe("20000px");
  });

  it("gives image rows their taller slot in the virtualized height", () => {
    const items = makeItems(10);
    items[5] = { ...items[5]!, type: "image", preview: "", content: "" };

    renderItemList({ items, density: "compact" });
    expect(
      (container.querySelector(".tooltip-item-spacer") as HTMLElement).style.height,
    ).toBe(`${9 * 40 + 96}px`);

    renderItemList({ items, density: "detailed" });
    expect(
      (container.querySelector(".tooltip-item-spacer") as HTMLElement).style.height,
    ).toBe(`${9 * 108 + 168}px`);
  });

  it("removes only overscan-only cards from the tab order", () => {
    renderItemList({ items: makeItems(20), density: "detailed" });

    const cards = Array.from(
      container.querySelectorAll<HTMLElement>(".clipboard-item"),
    );
    expect(cards.length).toBeGreaterThan(3);

    for (const [index, card] of cards.entries()) {
      const actions = Array.from(
        card.querySelectorAll<HTMLElement>("button, input, summary"),
      );
      if (index < 3) {
        expect(card.getAttribute("aria-hidden")).toBeNull();
        expect(actions.every((action) => action.tabIndex === 0)).toBe(true);
      } else {
        expect(card.getAttribute("aria-hidden")).toBe("true");
        expect(actions.every((action) => action.tabIndex === -1)).toBe(true);
      }
    }
  });

  it("hides source metadata in compact density while keeping its overlay time", () => {
    renderItemList({ items: [makeItemWithSource()], density: "compact" });

    expect(container.querySelector(".clipboard-item")?.className).toContain(
      "density-compact",
    );
    expect(container.querySelector(".item-source")).toBeNull();
    expect(container.querySelector(".item-time--compact")).not.toBeNull();
    expect(container.querySelector(".history-time__absolute")).toBeNull();
  });

  it("shows source metadata in detailed density", () => {
    renderItemList({ items: [makeItemWithSource()], density: "detailed" });

    expect(container.querySelector(".clipboard-item")?.className).toContain(
      "density-detailed",
    );
    expect(container.querySelector(".item-source")?.textContent).toContain(
      "Project notes",
    );
    expect(container.querySelector(".item-time")?.textContent).toBeTruthy();
  });

  it("shows compact relative time and configurable detailed absolute time", () => {
    const timestamp = Date.now() - 65_000;
    const item = { ...makeItems(1)[0], timestamp };
    const dateDisplay = { format: "relative" as const, showAbsoluteInDetail: true };

    renderItemList({ items: [item], density: "compact", dateDisplay });
    expect(container.querySelector(".item-time--compact")?.textContent).toContain("min");
    expect(container.querySelector(".history-time__absolute")).toBeNull();

    renderItemList({ items: [item], density: "detailed", dateDisplay });
    expect(container.querySelector(".item-time")?.textContent).toContain("minuto fa");
    expect(container.querySelector(".history-time__absolute")).not.toBeNull();

    renderItemList({
      items: [item],
      density: "detailed",
      dateDisplay: { ...dateDisplay, showAbsoluteInDetail: false },
    });
    expect(container.querySelector(".history-time__absolute")).toBeNull();
  });

  it("renders compact and detailed link visuals with an item-ID preview loader", async () => {
    const item = {
      ...makeItems(1)[0],
      type: "link" as const,
      content: "https://example.com/design",
    };
    const loadLinkPreview = vi.fn(async () => null);

    renderItemList({ items: [item], density: "compact", loadLinkPreview });
    expect(container.querySelector(".link-visual--icon")).not.toBeNull();
    await vi.waitFor(() => expect(loadLinkPreview).toHaveBeenCalledWith("item-0"));

    renderItemList({ items: [item], density: "detailed", loadLinkPreview });
    expect(container.querySelector(".link-visual--thumb")).not.toBeNull();
  });

  it("keeps a visible focus destination after assigning from detailed controls or compact overflow", async () => {
    const onAssignQuickSlot = vi.fn();

    renderItemList({
      items: [makeItems(1)[0]],
      density: "detailed",
      onAssignQuickSlot,
    });
    const detailedAction = container.querySelector<HTMLButtonElement>(
      '.item-actions > [aria-label="Assegna a Quick Armory"]',
    );
    expect(detailedAction).not.toBeNull();
    await act(async () => detailedAction?.click());
    expect(onAssignQuickSlot).toHaveBeenCalledWith("item-0", detailedAction);

    renderItemList({
      items: [makeItems(1)[0]],
      density: "compact",
      onAssignQuickSlot,
    });
    const compactAction = container.querySelector<HTMLButtonElement>(
      '.item-overflow [aria-label="Assegna a Quick Armory"]',
    );
    expect(compactAction).not.toBeNull();
    const summary = container.querySelector<HTMLElement>(".item-overflow summary")!;
    await act(async () => summary.click());
    await act(async () => compactAction?.click());
    expect(container.querySelector(".item-overflow[open]")).toBeNull();
    expect(document.activeElement).toBe(summary);
    expect(onAssignQuickSlot).toHaveBeenLastCalledWith("item-0", summary);
  });

  it("exposes the list as a named listbox whose highlighted row is the selected option", async () => {
    renderItemList({ items: makeItems(3), density: "detailed", selectedIndex: 1 });

    const listbox = container.querySelector('[role="listbox"]');
    expect(listbox?.getAttribute("aria-label")).toBe("Risultati della cronologia degli appunti");
    const options = Array.from(listbox!.querySelectorAll('[role="option"]'));
    expect(options.map((option) => option.getAttribute("data-item-id"))).toEqual(["item-0", "item-1", "item-2"]);
    expect(options.map((option) => option.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
    expect(options[1].classList.contains("keyboard-selected")).toBe(true);

    renderItemList({ items: makeItems(3), density: "detailed", selectedIndex: 2 });
    await act(async () => undefined);
    expect(
      Array.from(container.querySelectorAll('[role="option"]')).map((option) => option.getAttribute("aria-selected")),
    ).toEqual(["false", "false", "true"]);
  });

  it("reports checked rows, not the keyboard highlight, while selecting several", () => {
    renderItemList({
      items: makeItems(3),
      density: "detailed",
      selectedIndex: 0,
      selectMode: true,
      selectedIds: new Set(["item-2"]),
    });

    expect(container.querySelector('[role="listbox"]')?.getAttribute("aria-multiselectable")).toBe("true");
    expect(
      Array.from(container.querySelectorAll('[role="option"]')).map((option) => option.getAttribute("aria-selected")),
    ).toEqual(["false", "false", "true"]);
  });

  it("loads a persisted thumbnail for a mounted image row without loading its payload", async () => {
    const onLoadThumbnail = vi.fn(async () => "data:image/webp;base64,THUMB");
    const onLoadContent = vi.fn(async () => "data:image/png;base64,ORIGINAL");
    const image = {
      ...makeItems(1)[0],
      id: "image",
      type: "image" as const,
      preview: "",
      content: "",
      thumbnailState: "missing" as const,
    };

    await act(async () => {
      renderItemList({ items: [image], onLoadThumbnail, onLoadContent });
      await Promise.resolve();
    });

    expect(onLoadThumbnail).toHaveBeenCalledWith("image");
    expect(onLoadContent).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(
        container.querySelector<HTMLImageElement>(".item-image")?.src,
      ).toContain("data:image/webp;base64,THUMB"),
    );
  });

  it("cancels a queued thumbnail lease when an image row unmounts", async () => {
    const cancel = vi.fn();
    const onRequestThumbnail = vi.fn(() => ({
      promise: Promise.resolve(""),
      cancel,
    }));
    const image = {
      ...makeItems(1)[0],
      id: "image-cancel",
      type: "image" as const,
      preview: "",
      content: "",
    };

    await act(async () => {
      renderItemList({ items: [image], onRequestThumbnail });
      await Promise.resolve();
    });
    render(null, container);

    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("renders a controlled three-option density selector", async () => {
    historyFixture.items = [makeItemWithSource()];
    const onDensityChange = vi.fn();
    render(
      h(TooltipWithClient, {
        density: "detailed",
        onDensityChange,
      }),
      container,
    );

    const toggle = container.querySelector<HTMLElement>('[aria-label="Visualizzazione"]')!;
    expect(toggle.getAttribute("role")).toBe("radiogroup");
    const options = Array.from(toggle.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(options.map(option => option.getAttribute("aria-label"))).toEqual(["Compatta", "Dettagliata", "Schede"]);
    expect(options.every(option => option.querySelector("svg"))).toBe(true);
    expect(options[1]!.getAttribute("aria-checked")).toBe("true");
    await act(() => options[2]!.click());
    expect(onDensityChange).toHaveBeenCalledWith("cards");
  });

  it("keeps the search field unhighlighted until ArrowDown hands focus to results", async () => {
    historyFixture.items = [makeItemWithSource()];
    render(h(TooltipWithClient, { density: "detailed" }), container);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 0);
      await promise;
    });

    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="Cerca nella cronologia degli appunti"]',
    )!;
    expect(container.querySelector(".clipboard-item.keyboard-selected")).toBeNull();
    expect(search.hasAttribute("aria-activedescendant")).toBe(false);

    search.focus();
    search.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      }),
    );
    await act(async () => Promise.resolve());

    expect(document.activeElement).toBe(container.querySelector(".tooltip-item-viewport"));
    expect(container.querySelector(".clipboard-item.keyboard-selected")).not.toBeNull();
    expect(container.querySelector(".tooltip-item-viewport")?.getAttribute("aria-activedescendant")).not.toBeNull();
  });




  it("keeps initial items visible but unhighlighted while a search is pending", async () => {
    historyFixture.items = [makeItemWithSource()];
    render(
      h(TooltipWithClient, {
        density: "detailed",
      }),
      container,
    );

    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="Cerca nella cronologia degli appunti"]',
    )!;
    await act(async () => {
      search.value = "missing";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });

    expect(container.querySelectorAll(".clipboard-item")).toHaveLength(1);
    expect(container.querySelector(".clipboard-item mark")).toBeNull();
  });

  it("filters and highlights a matching result after the background query completes", async () => {
    vi.useFakeTimers();
    historyFixture.items = [
      {
        id: "matching-item",
        timestamp: 1,
        type: "text",
        preview: "Text containing the needle here",
        isPinned: false,
        source: "extension",
        hasPayload: true,
        thumbnailState: "missing",
      },
    ];

    render(h(TooltipWithClient, { density: "detailed" }), container);
    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="Cerca nella cronologia degli appunti"]',
    )!;
    await act(async () => {
      search.value = "needle";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    await act(async () => Promise.resolve());

    expect(container.querySelectorAll(".clipboard-item")).toHaveLength(1);
    expect(container.querySelector(".clipboard-item mark")?.textContent).toBe(
      "needle",
    );
  });

  it("renders the density supplied by the wrapper after the selector request", async () => {
    const unique = document.createElement("div");
    document.body.appendChild(unique);
    try {
      historyFixture.items = [makeItemWithSource()];
      const onDensityChange = vi.fn();
      render(h(TooltipWithClient, { density: "detailed", onDensityChange }), unique);
      const toggle = unique.querySelector<HTMLButtonElement>('[aria-label="Compatta"]')!;

      expect(unique.querySelector(".tooltip-item-viewport")?.className).toContain("density-detailed");
      await act(() => toggle.click());
      expect(onDensityChange).toHaveBeenCalledWith("compact");

      render(h(TooltipWithClient, { density: "compact", onDensityChange }), unique);
      expect(unique.querySelector(".tooltip-item-viewport")?.className).toContain("density-compact");
    } finally {
      render(null, unique);
      unique.remove();
    }
  });
});
