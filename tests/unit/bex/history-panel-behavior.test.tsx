import { afterEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import HistoryPanel from "../../../src-bex/history-panel/HistoryPanel";
import type { HistoryActions, TooltipItem } from "../../../src-bex/history-panel/actions";
import type { HistoryPayloadResponse, HistorySummary } from "../../../src/shared/history-query";
import type { SurfaceClient } from "../../../src/shared/surface-client";
const historyFixture = vi.hoisted(() => ({
  items: [] as HistorySummary[],
  error: null as string | null,
  refresh: (() => undefined) as () => void,
}));

vi.mock("../../../src-bex/tooltip/hooks/useTooltipHistoryQuery", () => ({
  useTooltipHistoryQuery: () => ({
    items: historyFixture.items,
    facets: { tabCounts: { all: historyFixture.items.length }, languages: ["typescript"], apps: [], formats: [] },
    loading: false,
    error: historyFixture.error,
    hasMore: false,
    loadMore: vi.fn(),
    refresh: historyFixture.refresh,
  }),
}));

const client = {
  getPayload: vi.fn(async (id: string) => ({
    success: true,
    payload: { id, type: "text", content: `full payload ${id}` },
  })),
  getThumbnail: vi.fn(async (id: string) => ({
    success: true,
    id,
    thumbnail: { dataUrl: `data:image/webp;base64,${id}` },
    state: "ready",
  })),
  getLinkPreview: vi.fn(async () => null),
  deleteItems: vi.fn(async () => ({ ids: [] })),
  restoreDelete: vi.fn(async () => ({ ids: [] })),
  setPinned: vi.fn(async () => ({ ids: [] })),
  updateLanguage: vi.fn(async () => ({ ids: [] })),
  getQuickSlots: vi.fn(async () => []),
  assignQuickSlot: vi.fn(async () => ({ success: true, slots: [] })),
  removeQuickSlot: vi.fn(async () => ({ success: true, slots: [] })),
  subscribe: () => () => undefined,
} as unknown as SurfaceClient;

const defaultActions: HistoryActions = {
  paste: vi.fn<HistoryActions["paste"]>(async () => "handled"),
  copy: vi.fn<HistoryActions["copy"]>(async () => "handled"),
  copyMany: vi.fn<HistoryActions["copyMany"]>(async () => "handled"),
  pasteMany: vi.fn<HistoryActions["pasteMany"]>(async () => "handled"),
  openLink: vi.fn<HistoryActions["openLink"]>(async () => "handled"),
};

function item(id: string, overrides: Partial<TooltipItem> = {}): TooltipItem {
  return {
    id,
    timestamp: Date.UTC(2026, 0, 2, 3, 4),
    type: "text",
    preview: `preview ${id}`,
    content: `preview ${id}`,
    hasPayload: true,
    isPinned: false,
    source: "extension",
    thumbnailState: "missing",
    ...overrides,
  };
}

const container = document.createElement("div");
document.body.appendChild(container);

function renderPanel(props: Partial<Parameters<typeof HistoryPanel>[0]> = {}) {
  render(
    h(HistoryPanel, {
      client,
      actions: defaultActions,
      density: "compact",
      onDensityChange: vi.fn(),
      ...props,
    }),
    container,
  );
}

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function click(selector: string) {
  const target = container.querySelector<HTMLElement>(selector);
  if (!target) throw new Error(`Missing element: ${selector}`);
  await act(async () => {
    target.click();
    await Promise.resolve();
  });
}

afterEach(() => {
  render(null, container);
  historyFixture.items = [];
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("HistoryPanel action outcomes", () => {
  it("expires delayed Undo at the original deadline without redirecting Enter to Paste", async () => {
    vi.useFakeTimers();
    try {
      historyFixture.items = [item("first"), item("second")];
      renderPanel({ client: {
        ...client,
        deleteItems: async ids => ({ revision: 1, reason: "delete", ids, undoToken: "late", expiresAt: Date.now() + 700 }),
      } });
      await click('[data-item-id="first"] [aria-label="Elimina"]');
      container.querySelector<HTMLButtonElement>(".tooltip-toast button")!.focus();
      await act(async () => { await vi.advanceTimersByTimeAsync(701); });
      expect(container.querySelector(".tooltip-toast button")).toBeNull();
      expect(document.activeElement).toBe(container.querySelector(".tooltip-search-input"));
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(client.restoreDelete).not.toHaveBeenCalled();
      expect(defaultActions.paste).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("announces a completed paste", async () => {
    historyFixture.items = [item("clip-1")];
    const actions = { ...defaultActions, paste: vi.fn(async () => "done" as const) };
    renderPanel({ actions });

    await click('[data-item-id="clip-1"] [aria-label="Incolla"]');

    expect(container.querySelector('.tooltip-toast[role="status"]')?.textContent)
      .toContain("Incollato");
  });

  it("explains that a copied-only paste needs manual insertion", async () => {
    historyFixture.items = [item("clip-1")];
    const actions = { ...defaultActions, paste: vi.fn(async () => "copied-only" as const) };
    renderPanel({ actions });

    await click('[data-item-id="clip-1"] [aria-label="Incolla"]');

    expect(container.querySelector('.tooltip-toast[role="status"]')?.textContent)
      .toContain("Copiato negli appunti");
  });

  it("reports the shared destination-specific paste failure", async () => {
    historyFixture.items = [item("clip-1")];
    const actions = { ...defaultActions, paste: vi.fn(async () => "failed" as const) };
    renderPanel({ actions });

    await click('[data-item-id="clip-1"] [aria-label="Incolla"]');

    expect(container.querySelector('.tooltip-toast[role="alert"]')?.textContent)
      .toBe("Impossibile incollare. Riprova dalla pagina di destinazione.");
  });

  it("leaves feedback to the surface for a handled paste", async () => {
    historyFixture.items = [item("clip-1")];
    const actions = { ...defaultActions, paste: vi.fn(async () => "handled" as const) };
    renderPanel({ actions });

    await click('[data-item-id="clip-1"] [aria-label="Incolla"]');

    expect(actions.paste).toHaveBeenCalledWith(expect.objectContaining({ id: "clip-1" }));
    expect(container.querySelector(".tooltip-toast")).toBeNull();
  });
});

describe("HistoryPanel compact filters", () => {
  it("closes the filter popover on Escape and returns focus to its trigger", async () => {
    historyFixture.items = [item("clip-1")];
    renderPanel();

    await click('[aria-label="Filtri"]');
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Filtri"]')!;
    const panel = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Filtri"]')!;
    const date = panel.querySelector<HTMLButtonElement>('[aria-label="Filtro data"]')!;
    date.focus();
    date.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();

    expect(container.querySelector('[role="dialog"][aria-label="Filtri"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
  it("keeps Select keyboard actions from pasting the highlighted row", async () => {
    historyFixture.items = [item("clip-1")];
    const actions = { ...defaultActions, paste: vi.fn(async () => "handled" as const) };
    renderPanel({ actions });
    await settle();
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Filtri"]')!;
    trigger.focus();
    const enterFilter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    trigger.dispatchEvent(enterFilter);
    expect(enterFilter.defaultPrevented).toBe(false);
    expect(actions.paste).not.toHaveBeenCalled();

    if (!container.querySelector('[role="dialog"][aria-label="Filtri"]')) {
      await click('[aria-label="Filtri"]');
    }
    expect(container.querySelector('[role="dialog"][aria-label="Filtri"]')).not.toBeNull();
    const date = container.querySelector<HTMLButtonElement>('[aria-label="Filtro data"]')!;
    date.focus();
    const openEvent = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    });
    date.dispatchEvent(openEvent);
    await settle();
    expect(openEvent.defaultPrevented).toBe(true);
    const listbox = document.querySelector<HTMLElement>('[role="listbox"][aria-label="Filtro data"]')!;
    const chooseEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    listbox.dispatchEvent(chooseEvent);
    await settle();
    expect(chooseEvent.defaultPrevented).toBe(true);
    expect(container.querySelector('[role="dialog"][aria-label="Filtri"]')).not.toBeNull();
    expect(actions.paste).not.toHaveBeenCalled();
  });

  it("closes filters on Escape and restores focus even when focus left the popover", async () => {
    historyFixture.items = [item("clip-1")];
    renderPanel();
    await settle();
    await click('[aria-label="Filtri"]');
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Filtri"]')!;
    const search = container.querySelector<HTMLInputElement>(
      '[aria-label="Cerca nella cronologia degli appunti"]',
    )!;
    search.focus();
    search.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await settle();

    expect(container.querySelector('[role="dialog"][aria-label="Filtri"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });


  it("counts each active compact filter in the trigger", async () => {
    historyFixture.items = [item("clip-1")];
    renderPanel();
    await click('[aria-label="Filtri"]');

    const date = container.querySelector<HTMLButtonElement>('[aria-label="Filtro data"]')!;
    await act(async () => date.click());
    const today = document.querySelector<HTMLElement>('[role="option"][aria-label="Oggi"]');
    await act(async () => today?.click());

    expect(container.querySelector('[aria-label="Filtri"]')?.textContent).toContain("1");
  });
});


describe("HistoryPanel compact preview", () => {
  it("previews pointer rows while searching, then follows keyboard focus", async () => {
    historyFixture.items = [item("clip-1"), item("clip-2")];
    renderPanel();
    await settle();
    expect(container.querySelector(".clipboard-item.keyboard-selected")).toBeNull();
    expect(container.querySelector(".history-preview-strip")).toBeNull();

    const secondRow = container.querySelector<HTMLElement>('[data-item-id="clip-2"]')!;
    await act(async () => { secondRow.dispatchEvent(new MouseEvent("mouseenter")); });
    await vi.waitFor(() => expect(container.querySelector(".history-preview-strip")?.textContent)
      .toContain("full payload clip-2"));
    expect(container.querySelector(".history-preview-strip")?.getAttribute("aria-live")).toBeNull();

    const list = container.querySelector<HTMLElement>(".tooltip-item-viewport")!;
    await act(async () => { list.dispatchEvent(new MouseEvent("mouseleave")); });
    const search = container.querySelector<HTMLInputElement>('[aria-label="Cerca nella cronologia degli appunti"]')!;
    await act(async () => {
      search.focus();
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(container.querySelector(".history-preview-strip")?.textContent)
      .toContain("full payload clip-1"));

    expect(document.activeElement).toBe(list);
    expect(container.querySelector(".history-preview-strip")?.getAttribute("aria-live")).toBe("polite");
  });

  it("shows at most four lines of a long payload and never its tail", async () => {
    const content = ["line 1", "line 2", "line 3", "line 4", "line 5", "x".repeat(5000), "full-body-tail"].join("\n");
    vi.mocked(client.getPayload).mockResolvedValueOnce({
      success: true,
      payload: { id: "long-1", type: "text", content },
    } as HistoryPayloadResponse);
    historyFixture.items = [item("long-1")];
    renderPanel();
    await settle();
    await act(async () => { container.querySelector<HTMLElement>('[data-item-id="long-1"]')?.dispatchEvent(new MouseEvent("mouseenter")); });


    await vi.waitFor(() => expect(container.querySelector(".history-preview-strip__content")?.textContent)
      .toBe("line 1\nline 2\nline 3\nline 4…"));
    expect(container.innerHTML).not.toContain("full-body-tail");
  });

  it("uses only the thumbnail for an image preview", async () => {
    historyFixture.items = [item("image-1", {
      type: "image",
      preview: "",
      content: "",
      thumbnailState: "missing",
    })];
    renderPanel();
    await settle();
    await act(async () => { container.querySelector<HTMLElement>('[data-item-id="image-1"]')?.dispatchEvent(new MouseEvent("mouseenter")); });


    await vi.waitFor(() => expect(container.querySelector<HTMLImageElement>(".history-preview-strip img")?.src)
      .toContain("data:image/webp;base64,image-1"));

    expect(client.getPayload).not.toHaveBeenCalledWith("image-1");
    expect(client.getThumbnail).toHaveBeenCalledWith("image-1");
  });
  it("hints at recognized image text without exposing it or reading the original", async () => {
    historyFixture.items = [item("ocr-image", { type: "image", content: "", ocrText: "private recognized text" })];
    renderPanel();
    await settle();
    await act(async () => { container.querySelector<HTMLElement>('[data-item-id="ocr-image"]')?.dispatchEvent(new MouseEvent("mouseenter")); });
    await vi.waitFor(() => expect(container.querySelector(".history-preview-strip__metadata")?.textContent).toContain("Testo riconosciuto"));
    expect(container.textContent).not.toContain("private recognized text");
    expect(client.getPayload).not.toHaveBeenCalledWith("ocr-image");
  });
  it("renders a link tile and a detailed date label in the compact preview strip", async () => {
    historyFixture.items = [item("link-1", {
      type: "link",
      content: "https://example.com/design",
      preview: "https://example.com/design",
    })];
    renderPanel();
    await settle();
    await act(async () => { container.querySelector<HTMLElement>('[data-item-id="link-1"]')?.dispatchEvent(new MouseEvent("mouseenter")); });

    await vi.waitFor(() =>
      expect(container.querySelector(".history-preview-strip .link-visual--tile")).not.toBeNull(),
    );
    expect(client.getLinkPreview).toHaveBeenCalledWith("link-1");
    expect(
      container.querySelector(".history-preview-strip__metadata .history-time__absolute"),
    ).not.toBeNull();
  });

  it("renders saved link previews while the network setting is disabled", async () => {
    historyFixture.items = [item("link-1", {
      type: "link",
      content: "https://example.com/design",
      preview: "https://example.com/design",
    })];
    const savedPreview = {
      url: "https://example.com/design",
      title: "Saved headline",
      siteName: "Example Daily",
      image: "data:image/webp;base64,aW1hZ2U=",
      icon: "data:image/webp;base64,aWNvbg==",
    };
    const getPreview = vi
      .spyOn(client, "getLinkPreview")
      .mockResolvedValue(savedPreview);
    renderPanel({ linkPreviewsEnabled: false });
    await settle();
    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-item-id="link-1"]')
        ?.dispatchEvent(new MouseEvent("mouseenter"));
    });

    await vi.waitFor(() =>
      expect(
        container.querySelector(".history-preview-strip .link-visual__title")
          ?.textContent,
      ).toBe("Saved headline"),
    );
    expect(
      container.querySelector(".history-preview-strip .link-visual__subtitle")
        ?.textContent,
    ).toBe("Example Daily");
    expect(
      container.querySelector<HTMLImageElement>(
        ".history-preview-strip .link-visual__image",
      )?.getAttribute("src"),
    ).toBe(savedPreview.image);
    expect(
      container.querySelector(".history-preview-strip__link-opt-in"),
    ).toBeNull();
    getPreview.mockRestore();
  });
  it("requests previews while disabled and offers the opt-in action when none is saved", async () => {
    historyFixture.items = [item("link-1", {
      type: "link",
      content: "https://example.com/design",
      preview: "https://example.com/design",
    })];
    const onEnableLinkPreviews = vi.fn();
    renderPanel({
      linkPreviewsEnabled: false,
      onEnableLinkPreviews,
    });
    await settle();
    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-item-id="link-1"]')
        ?.dispatchEvent(new MouseEvent("mouseenter"));
    });

    await vi.waitFor(() =>
      expect(client.getLinkPreview).toHaveBeenCalledWith("link-1"),
    );
    const action = container.querySelector<HTMLButtonElement>(
      ".history-preview-strip__link-opt-in button",
    );
    expect(action?.textContent).toBe("Carica anteprime dei link");
    expect(container.querySelector(".history-preview-strip__link-opt-in")?.textContent)
      .toContain("verranno contattati i siti collegati");
    await act(async () => {
      container
        .querySelector<HTMLElement>(".tooltip-item-viewport")
        ?.dispatchEvent(new MouseEvent("mouseleave", {
          bubbles: false,
          relatedTarget: action,
        }));
    });
    expect(
      container.querySelector(".history-preview-strip__link-opt-in button"),
    ).not.toBeNull();
    await click(".history-preview-strip__link-opt-in button");
    expect(onEnableLinkPreviews).toHaveBeenCalledOnce();

    vi.mocked(client.getLinkPreview!).mockClear();
    renderPanel({ linkPreviewsEnabled: true, onEnableLinkPreviews });
    await vi.waitFor(() =>
      expect(client.getLinkPreview).toHaveBeenCalledWith("link-1"),
    );
  });


  it("uses the caller's date display on compact result rows", () => {
    historyFixture.items = [item("date-1")];
    renderPanel({
      dateDisplay: { format: "absolute", showAbsoluteInDetail: false },
    });

    const time = container.querySelector(".item-time--compact");
    expect(time).not.toBeNull();
    expect(time?.textContent).not.toMatch(/fa|adesso/);
  });
});

describe("HistoryPanel query errors", () => {
  afterEach(() => {
    historyFixture.error = null;
  });

  it("shows a failed first query as an error with retry, not as an empty history", async () => {
    const refresh = vi.fn();
    historyFixture.items = [];
    historyFixture.error = "History query failed";
    historyFixture.refresh = refresh;
    renderPanel();

    const alert = container.querySelector('[role="alert"].history-query-error');
    expect(alert?.textContent).toContain("Impossibile caricare la cronologia.");
    expect(container.textContent).not.toContain("Nessun elemento trovato");
    await act(async () => alert!.querySelector("button")!.click());
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps stale results visible but marks them as possibly outdated", () => {
    historyFixture.items = [item("clip-1")];
    historyFixture.error = "History query failed";
    renderPanel();

    expect(container.querySelector('[data-item-id="clip-1"]')).not.toBeNull();
    expect(container.querySelector(".history-query-error")?.textContent)
      .toContain("potrebbero non essere attuali");
  });
});

describe("HistoryPanel large preview", () => {
  it("uses Space and Enter to toggle the focused row during multi-select", async () => {
    historyFixture.items = [item("a"), item("b")];
    renderPanel();
    await settle();
    await click('[aria-label="Selezione multipla"]');
    const list = container.querySelector<HTMLElement>(".tooltip-item-viewport")!;
    await act(async () => { list.focus(); });
    const key = (key: string) => act(async () => {
      list.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
    await key("ArrowDown");
    await key(" ");
    const checkbox = container.querySelector<HTMLInputElement>('[data-item-id="b"] input')!;
    expect(checkbox.checked).toBe(true);
    expect(container.querySelector(".clip-preview")).toBeNull();
    await key("Enter");
    expect(checkbox.checked).toBe(false);
    expect(defaultActions.paste).not.toHaveBeenCalled();
  });

  it("does not offer bulk paste or copy for images and counts only transferable clips", async () => {
    historyFixture.items = [item("photo", { type: "image" }), item("text")];
    renderPanel();
    await settle();
    await click('[aria-label="Selezione multipla"]');
    await click('[data-item-id="photo"]');
    const paste = container.querySelector<HTMLButtonElement>(".tooltip-bulk-actions__primary")!;
    const copy = container.querySelector<HTMLButtonElement>('[aria-label="Copia tutto"]')!;
    expect(paste.disabled).toBe(true);
    expect(copy.disabled).toBe(true);
    await click('[data-item-id="text"]');
    expect(paste.disabled).toBe(false);
    expect(copy.disabled).toBe(false);
    expect(paste.textContent).toBe("Incolla 1 elemento");
    await click(".tooltip-bulk-actions__primary");
    expect(defaultActions.pasteMany).toHaveBeenCalledWith([expect.objectContaining({ id: "text" })], undefined);
  });

  it("closes row actions with Escape before dismissing the overlay", async () => {
    historyFixture.items = [item("clip-1")];
    renderPanel();
    await settle();
    const summary = container.querySelector<HTMLElement>(".item-overflow summary")!;
    await click(".item-overflow summary");
    expect(container.querySelector("details[open]")).not.toBeNull();
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    summary.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(container.querySelector("details[open]")).toBeNull();
    expect(document.activeElement).toBe(summary);
  });

  it("keeps Enter on the highlighted clip when live suggestions change", async () => {
    historyFixture.items = [item("recent"), item("usual")];
    renderPanel({ suggestedIds: ["usual"] });
    await settle();
    const search = container.querySelector<HTMLInputElement>('[aria-label="Cerca nella cronologia degli appunti"]')!;
    await act(async () => { search.focus(); });
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const list = container.querySelector<HTMLElement>(".tooltip-item-viewport")!;
    const usual = container.querySelector<HTMLElement>('[data-item-id="usual"]')!;
    expect(list.getAttribute("aria-activedescendant")).toBe(usual.id);
    renderPanel();
    await settle();
    expect(container.querySelector<HTMLElement>("[data-item-id]")?.dataset.itemId).toBe("recent");
    expect(list.getAttribute("aria-activedescendant")).toBe(usual.id);
    await act(async () => {
      list.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(defaultActions.paste).toHaveBeenCalledWith(expect.objectContaining({ id: "usual" }));
  });

  it("ranks only unfiltered results and keeps the original query order when searching", async () => {
    historyFixture.items = [item("recent"), item("usual")];
    const suggestedIds = ["usual"];
    renderPanel({ suggestedIds });
    await settle();
    expect(container.querySelector<HTMLElement>("[data-item-id]")?.dataset.itemId).toBe("usual");
    expect(container.querySelector('[title*="Suggerita per questa finestra"]')).not.toBeNull();
    const search = container.querySelector<HTMLInputElement>('[aria-label="Cerca nella cronologia degli appunti"]')!;
    await act(async () => {
      search.value = "preview";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector<HTMLElement>("[data-item-id]")?.dataset.itemId).toBe("recent");
    expect(container.querySelector('[title*="Suggerita per questa finestra"]')).toBeNull();
  });

  it("opens with Space, closes with Space or Escape and restores list focus", async () => {
    historyFixture.items = [item("clip-1")];
    renderPanel(); await settle();
    const viewport = container.querySelector<HTMLElement>(".tooltip-item-viewport")!;
    await act(async () => { viewport.focus(); });
    await act(async () => { viewport.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })); });
    await settle();
    expect(container.querySelector(".clip-preview")).not.toBeNull();
    await act(async () => { container.querySelector(".clip-preview")!.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })); });
    await new Promise(resolve => setTimeout(resolve, 30)); await settle();
    expect(container.querySelector(".clip-preview")).toBeNull();
    expect(document.activeElement).toBe(viewport);
    await act(async () => { viewport.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })); });
    await settle();
    await act(async () => { container.querySelector(".clip-preview")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await new Promise(resolve => setTimeout(resolve, 30)); await settle();
    expect(document.activeElement).toBe(viewport);
  });
  it("does not open preview from a search field and saves with the shared Undo", async () => {
    historyFixture.items = [item("clip-1")];
    const replacement = vi.fn(async (_id: string, _content: string) => ({
      revision: 1,
      reason: "replace-content" as const,
      ids: ["clip-2"],
      replacement: { from: "clip-1", to: "clip-2" },
      undoToken: "edit-undo",
      expiresAt: Date.now() + 6000,
    }));
    const restore = vi.fn(async (_undoToken: string) => ({
      revision: 2,
      reason: "restore" as const,
      ids: ["clip-1"],
      replacement: { from: "clip-2", to: "clip-1" },
    }));
    renderPanel({ client: { ...client, replaceItemContent: replacement, restoreDelete: restore } }); await settle();
    const search = container.querySelector<HTMLInputElement>(".tooltip-search-input")!;
    await act(async () => { search.focus(); search.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })); });
    expect(container.querySelector(".clip-preview")).toBeNull();
    await click('[aria-label="Anteprima"]'); await settle();
    const editor = container.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => { editor.value = "Changed"; editor.dispatchEvent(new Event("input", { bubbles: true })); });
    await click(".clip-preview__actions .is-primary"); await settle();
    expect(replacement).toHaveBeenCalledWith("clip-1", "Changed");
    expect(container.textContent).toContain("Modifiche salvate");
    container.querySelector<HTMLButtonElement>(".tooltip-toast button")!.focus();
    await click(".tooltip-toast button"); await settle();
    expect(restore).toHaveBeenCalledWith("edit-undo");
    expect(document.activeElement).toBe(container.querySelector(".tooltip-item-viewport"));
  });
});
