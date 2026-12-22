import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { h, render } from "preact";
import { useKeyboardNav } from "../../../src-bex/tooltip/hooks/useKeyboardNav";
import type { TooltipItem } from "../../../src-bex/history-panel/actions";
import type { HistoryCategory } from "../../../src/shared/history-view";

function makeItem(over: Partial<TooltipItem> = {}): TooltipItem {
  return {
    id: "id-" + Math.random().toString(36).slice(2, 9),
    timestamp: Date.now(),
    type: "text",
    content: "content",
    preview: "content",
    isPinned: false,
    source: "extension",
    hasPayload: true,
    thumbnailState: "missing",
    ...over,
  };
}

interface NavResult {
  selectedIndex: number;
  setSelectedIndex: (n: number) => void;
  handleKeydown: (e: KeyboardEvent) => void;
}

interface KeyboardNavTestOptions {
  items: TooltipItem[];
  onPaste: Mock<(item: TooltipItem) => void>;
  onCopy: Mock<(item: TooltipItem) => void>;
  onTogglePin: Mock<(id: string) => void>;
  onDelete: Mock<(id: string) => void>;
  onOpenLink: Mock<(item: TooltipItem) => void>;
  activeTab: HistoryCategory;
  onTabChange: Mock<(tab: HistoryCategory) => void>;
  tabOrder: readonly HistoryCategory[];
  isSearchFocused: boolean;
  onFocusResults: Mock<() => void>;
  isFilterPopoverOpen?: boolean;
  onFilterPopoverEscape?: Mock<() => void>;
}

// The hook owns the global listener because keyboard events originate from the
// host input, outside the tooltip shadow root.
function Harness(props: Record<string, unknown>) {
  const nav = useKeyboardNav(props as any);
  (globalThis as any).__nav = nav;
  return null;
}

let __container: HTMLDivElement | null = null;

// Flush microtask + setTimeout(20) per dare a Preact la possibilità di
// processare i setState e useEffect pendenti.
async function tick() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((r) => setTimeout(r, 20));
}

describe("useKeyboardNav (Preact tooltip)", () => {
  let items: TooltipItem[];
  let onPaste: Mock<(item: TooltipItem) => void>;
  let onCopy: Mock<(item: TooltipItem) => void>;
  let onTogglePin: Mock<(id: string) => void>;
  let onDelete: Mock<(id: string) => void>;
  let onOpenLink: Mock<(item: TooltipItem) => void>;
  let onTabChange: Mock<(tab: HistoryCategory) => void>;
  let onFocusResults: Mock<() => void>;

  function baseOpts(): KeyboardNavTestOptions {
    return {
      items,
      onPaste,
      onCopy,
      onTogglePin,
      onDelete,
      onOpenLink,
      activeTab: "all" as HistoryCategory,
      onTabChange,
      tabOrder: ["all", "text", "link", "code", "image"] as const,
      isSearchFocused: false,
      onFocusResults,
    };
  }

  type NavOverrides = Omit<Partial<KeyboardNavTestOptions>, "tabOrder"> & {
    tabOrder?: readonly HistoryCategory[];
  };

  function mount(overrides: NavOverrides = {}): NavResult {
    const opts = { ...baseOpts(), ...overrides };
    (globalThis as any).__nav = null;
    unmount();
    __container = document.createElement("div");
    document.body.appendChild(__container);
    render(h(Harness, opts as any), __container);
    return (globalThis as any).__nav as NavResult;
  }

  function unmount() {
    if (__container) {
      render(null, __container);
      __container.remove();
      __container = null;
    }
    document.body.innerHTML = "";
    (globalThis as any).__nav = null;
  }

  function refreshNav(): NavResult {
    return (globalThis as any).__nav as NavResult;
  }

  function fireKey(
    key: string,
    extra: Partial<KeyboardEventInit> & {
      preventDefault?: () => void;
      stopPropagation?: () => void;
    } = {},
  ): KeyboardEvent {
    const { preventDefault, stopPropagation, ...init } = extra;
    const e = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    (e as any).preventDefault = preventDefault ?? vi.fn();
    (e as any).stopPropagation = stopPropagation ?? vi.fn();
    document.dispatchEvent(e);
    return e;
  }

  beforeEach(() => {
    items = [
      makeItem({ id: "a" }),
      makeItem({ id: "b" }),
      makeItem({ id: "c" }),
    ];
    onPaste = vi.fn<(item: TooltipItem) => void>();
    onCopy = vi.fn<(item: TooltipItem) => void>();
    onTogglePin = vi.fn<(id: string) => void>();
    onDelete = vi.fn<(id: string) => void>();
    onOpenLink = vi.fn<(item: TooltipItem) => void>();
    onTabChange = vi.fn<(tab: HistoryCategory) => void>();
    onFocusResults = vi.fn<() => void>();
  });

  afterEach(() => {
    unmount();
  });

  it("starts with selectedIndex at 0", () => {
    const nav = mount();
    expect(nav.selectedIndex).toBe(0);
  });

  it("ArrowDown moves selection from 0 to 1", async () => {
    mount();
    await tick();
    fireKey("ArrowDown");
    await tick();
    expect(refreshNav().selectedIndex).toBe(1);
  });

  it("ArrowDown clamps to items.length - 1", async () => {
    mount();
    await tick();
    fireKey("ArrowDown");
    await tick();
    fireKey("ArrowDown");
    await tick();
    fireKey("ArrowDown");
    await tick();
    fireKey("ArrowDown");
    await tick();
    expect(refreshNav().selectedIndex).toBe(2);
  });

  it("ArrowUp moves selection from 1 to 0", async () => {
    const nav = mount();
    await tick();
    nav.setSelectedIndex(1);
    await tick();
    fireKey("ArrowUp");
    await tick();
    expect(refreshNav().selectedIndex).toBe(0);
  });

  it("ArrowUp clamps to 0", async () => {
    mount();
    await tick();
    fireKey("ArrowUp");
    await tick();
    fireKey("ArrowUp");
    await tick();
    expect(refreshNav().selectedIndex).toBe(0);
  });

  it("Enter with valid selection calls onPaste with the selected item", async () => {
    const nav = mount();
    await tick();
    nav.setSelectedIndex(1);
    await tick();
    fireKey("Enter");
    expect(onPaste).toHaveBeenCalledWith(items[1]);
  });

  it("never deletes or pastes on key repeat, IME confirmation or modified shortcuts", async () => {
    mount();
    await tick();
    fireKey("d", { ctrlKey: true });
    fireKey("Delete", { repeat: true });
    fireKey("Enter", { isComposing: true });
    fireKey("Enter", { repeat: true });
    expect(onDelete).not.toHaveBeenCalled();
    expect(onPaste).not.toHaveBeenCalled();
  });

  it("Enter safety net: when selectedIndex === -1 selects first and calls onPaste", async () => {
    const nav = mount();
    await tick();
    nav.setSelectedIndex(-1);
    fireKey("Enter");
    expect(onPaste).toHaveBeenCalledWith(items[0]);
    await tick();
    expect(refreshNav().selectedIndex).toBe(0);
  });

  it("Enter on empty items list is a no-op", async () => {
    mount({ items: [] });
    await tick();
    fireKey("Enter");
    expect(onPaste).not.toHaveBeenCalled();
  });

  it("ArrowDown on empty items list is a no-op", async () => {
    mount({ items: [] });
    await tick();
    fireKey("ArrowDown");
    await tick();
    expect(refreshNav().selectedIndex).toBe(-1);
  });

  it("clamps selectedIndex when items shrink", async () => {
    mount();
    await tick();
    const nav = refreshNav();
    nav.setSelectedIndex(2);
    await tick();
    unmount();
    const smaller = [items[0]];
    const nav2 = mount({ items: smaller });
    await tick();
    nav2.setSelectedIndex(5);
    await tick();
    expect(refreshNav().selectedIndex).toBe(0);
  });

  it("resets selectedIndex to -1 when items become empty", async () => {
    const nav = mount();
    await tick();
    nav.setSelectedIndex(1);
    await tick();
    unmount();
    mount({ items: [] });
    await tick();
    expect(refreshNav().selectedIndex).toBe(-1);
  });

  it("restores selectedIndex to 0 when items become non-empty after being empty", async () => {
    mount({ items: [] });
    await tick();
    expect(refreshNav().selectedIndex).toBe(-1);
    unmount();
    mount();
    await tick();
    expect(refreshNav().selectedIndex).toBe(0);
  });

  it("ArrowDown hands focused search off to the first result", async () => {
    mount({ isSearchFocused: true });
    await tick();
    const spyPd = vi.fn();
    const spySp = vi.fn();
    fireKey("ArrowDown", { preventDefault: spyPd, stopPropagation: spySp });
    await tick();
    expect(refreshNav().selectedIndex).toBe(0);
    expect(onFocusResults).toHaveBeenCalledOnce();
    expect(spyPd).toHaveBeenCalled();
    expect(spySp).toHaveBeenCalled();
  });

  it("keeps search focused when ArrowDown has no results", async () => {
    mount({ items: [], isSearchFocused: true });
    await tick();
    const spyPd = vi.fn();
    const spySp = vi.fn();
    fireKey("ArrowDown", { preventDefault: spyPd, stopPropagation: spySp });

    expect(onFocusResults).not.toHaveBeenCalled();
    expect(spyPd).not.toHaveBeenCalled();
    expect(spySp).toHaveBeenCalled();
  });

  it("keeps printable search input keys from propagating to the host page", async () => {
    mount({ isSearchFocused: true });
    await tick();
    const spyPd = vi.fn();
    const spySp = vi.fn();

    fireKey("a", { preventDefault: spyPd, stopPropagation: spySp });

    expect(spyPd).not.toHaveBeenCalled();
    expect(spySp).toHaveBeenCalled();
  });

  it("Escape is not stopped by the hook (lets it bubble to content script)", async () => {
    mount();
    await tick();
    const sp = vi.fn();
    const pd = vi.fn();
    const e = fireKey("Escape", { preventDefault: pd, stopPropagation: sp });
    expect(pd).not.toHaveBeenCalled();
    expect(sp).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });
  it("leaves keyboard events in an open custom select to its listbox", async () => {
    const onFilterPopoverEscape = vi.fn<() => void>();
    const nav = mount({
      isFilterPopoverOpen: true,
      onFilterPopoverEscape,
    });
    await tick();
    const listbox = document.createElement("div");
    listbox.dataset.cbSelectListbox = "true";
    __container!.appendChild(listbox);
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    listbox.dispatchEvent(escape);

    expect(escape.defaultPrevented).toBe(false);
    expect(onFilterPopoverEscape).not.toHaveBeenCalled();
    expect(onPaste).not.toHaveBeenCalled();
    expect(nav.selectedIndex).toBe(0);
  });


  it("p calls onTogglePin on selected item", async () => {
    const nav = mount();
    await tick();
    nav.setSelectedIndex(1);
    await tick();
    fireKey("p");
    expect(onTogglePin).toHaveBeenCalledWith("b");
  });

  it("d calls onDelete on selected item", async () => {
    const nav = mount();
    await tick();
    nav.setSelectedIndex(0);
    await tick();
    fireKey("d");
    expect(onDelete).toHaveBeenCalledWith("a");
  });

  it("m calls onCopy on selected item", async () => {
    const nav = mount();
    await tick();
    nav.setSelectedIndex(2);
    await tick();
    fireKey("m");
    expect(onCopy).toHaveBeenCalledWith(items[2]);
  });

  it("o calls onOpenLink only for link-type items", async () => {
    const linkItems = [
      makeItem({ id: "x", type: "text" }),
      makeItem({ id: "y", type: "link" }),
    ];
    const nav = mount({ items: linkItems });
    await tick();
    nav.setSelectedIndex(0);
    await tick();
    fireKey("o");
    expect(onOpenLink).not.toHaveBeenCalled();
    nav.setSelectedIndex(1);
    await tick();
    fireKey("o");
    expect(onOpenLink).toHaveBeenCalledWith(linkItems[1]);
  });

  it("handleKeydown identity is stable across items changes (no listener re-attach)", async () => {
    const nav = mount();
    await tick();
    const id1 = nav.handleKeydown;
    nav.setSelectedIndex(1);
    await tick();
    const id2 = refreshNav().handleKeydown;
    expect(id1).toBe(id2);
  });

  it("stopPropagation is called on ArrowDown", async () => {
    mount();
    await tick();
    const spy = vi.fn();
    fireKey("ArrowDown", { stopPropagation: spy });
    expect(spy).toHaveBeenCalled();
  });

  it("stopPropagation is called on unhandled keys (no modifier)", async () => {
    mount();
    await tick();
    const spy = vi.fn();
    fireKey("x", { stopPropagation: spy });
    expect(spy).toHaveBeenCalled();
  });

  it("stopPropagation is NOT called on unhandled keys with Alt", async () => {
    mount();
    await tick();
    const spy = vi.fn();
    fireKey("x", { stopPropagation: spy, altKey: true });
    expect(spy).not.toHaveBeenCalled();
  });

  it("stopPropagation is NOT called on unhandled keys with Meta", async () => {
    mount();
    await tick();
    const spy = vi.fn();
    fireKey("x", { stopPropagation: spy, metaKey: true });
    expect(spy).not.toHaveBeenCalled();
  });

  it("stopPropagation is NOT called on unhandled keys with Ctrl", async () => {
    mount();
    await tick();
    const spy = vi.fn();
    fireKey("x", { stopPropagation: spy, ctrlKey: true });
    expect(spy).not.toHaveBeenCalled();
  });

  it("ArrowLeft switches to previous tab (wrap-around)", async () => {
    mount({ activeTab: "all" });
    await tick();
    fireKey("ArrowLeft");
    expect(onTabChange).toHaveBeenCalledWith("image");
  });

  it("ArrowRight switches to next tab (wrap-around)", async () => {
    mount({ activeTab: "all" });
    await tick();
    fireKey("ArrowRight");
    expect(onTabChange).toHaveBeenCalledWith("text");
  });

  it("ArrowLeft from text goes back to all", async () => {
    mount({ activeTab: "text" });
    await tick();
    fireKey("ArrowLeft");
    expect(onTabChange).toHaveBeenCalledWith("all");
  });

  it("ArrowRight from image wraps around to all", async () => {
    mount({ activeTab: "image" });
    await tick();
    fireKey("ArrowRight");
    expect(onTabChange).toHaveBeenCalledWith("all");
  });

  it("Tab switches to next tab", async () => {
    mount({ activeTab: "all" });
    await tick();
    fireKey("Tab");
    expect(onTabChange).toHaveBeenCalledWith("text");
  });

  it("Shift+Tab switches to previous tab", async () => {
    mount({ activeTab: "all" });
    await tick();
    fireKey("Tab", { shiftKey: true });
    expect(onTabChange).toHaveBeenCalledWith("image");
  });

  it("Tab wrap-around from last to first", async () => {
    mount({ activeTab: "image" });
    await tick();
    fireKey("Tab");
    expect(onTabChange).toHaveBeenCalledWith("all");
  });

  it("Shift+Tab wrap-around from first to last", async () => {
    mount({ activeTab: "all" });
    await tick();
    fireKey("Tab", { shiftKey: true });
    expect(onTabChange).toHaveBeenCalledWith("image");
  });

  it("ArrowLeft/Right stop propagation", async () => {
    mount();
    await tick();
    const spy = vi.fn();
    fireKey("ArrowLeft", { stopPropagation: spy });
    expect(spy).toHaveBeenCalled();
    const spy2 = vi.fn();
    fireKey("ArrowRight", { stopPropagation: spy2 });
    expect(spy2).toHaveBeenCalled();
  });

  it("Tab stops propagation", async () => {
    mount();
    await tick();
    const spy = vi.fn();
    fireKey("Tab", { stopPropagation: spy });
    expect(spy).toHaveBeenCalled();
  });

  it("ArrowRight reaches a custom category in dynamic order", async () => {
    mount({
      activeTab: "image",
      tabOrder: ["all", "text", "link", "code", "image", "Tickets"],
    });
    await tick();
    fireKey("ArrowRight");
    expect(onTabChange).toHaveBeenCalledWith("Tickets");
  });

  it("Shift+Tab wraps from all to the last custom category", async () => {
    mount({
      activeTab: "all",
      tabOrder: ["all", "text", "link", "code", "image", "Tickets"],
    });
    await tick();
    fireKey("Tab", { shiftKey: true });
    expect(onTabChange).toHaveBeenCalledWith("Tickets");
  });
});
