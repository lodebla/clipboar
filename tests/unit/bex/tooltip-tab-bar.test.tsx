import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { TabBar } from "../../../src-bex/tooltip/TabBar";
import { createHistoryTabs } from "../../../src/shared/history-view";

const tabs = createHistoryTabs([
  {
    id: "custom",
    name: "Ticket rule",
    regex: "TKT-",
    flags: "i",
    targetCategory: "custom",
    customCategoryName: "Tickets",
    exclusive: false,
  },
]);

let container: HTMLDivElement;

async function tick() {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  render(null, container);
  container.remove();
  vi.restoreAllMocks();
});

describe("tooltip TabBar", () => {
  it("renders custom tabs with tab semantics and counts", () => {
    render(
      h(TabBar, {
        tabs,
        activeTab: "Tickets",
        onTabChange: vi.fn(),
        counts: { Tickets: 3 },
      }),
      container,
    );

    const ticket = container.querySelector('[role="tab"][data-tab-name="Tickets"]');
    expect(ticket?.getAttribute("aria-selected")).toBe("true");
    expect(ticket?.getAttribute("tabindex")).toBe("0");
    expect(ticket?.textContent).toContain("Tickets");
    expect(ticket?.textContent).toContain("3");
  });

  it("moves focused tabs with arrows and wraps without leaving the tablist", () => {
    const mount = (activeTab: string) => render(
      h(TabBar, { tabs, activeTab, onTabChange: mount }), container,
    );
    mount("all");
    const first = container.querySelector<HTMLButtonElement>('[role="tab"]')!;
    first.focus();
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    const last = container.querySelector<HTMLButtonElement>('[data-tab-name="Tickets"]')!;
    expect(document.activeElement).toBe(last);
    expect(last.getAttribute("aria-selected")).toBe("true");
    last.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(document.activeElement).toBe(first);
    expect(first.getAttribute("aria-selected")).toBe("true");
  });

  it("shows accessible controls when overflowing and scrolls forward", async () => {
    render(h(TabBar, { tabs, activeTab: "all", onTabChange: vi.fn() }), container);
    const viewport = container.querySelector(".tooltip-tabs-scroll") as HTMLElement;
    Object.defineProperties(viewport, {
      clientWidth: { configurable: true, value: 200 },
      scrollWidth: { configurable: true, value: 800 },
      scrollLeft: { configurable: true, writable: true, value: 0 },
    });
    const scrollBy = vi.fn();
    viewport.scrollBy = scrollBy;
    window.dispatchEvent(new Event("resize"));
    await tick();

    const forward = container.querySelector(
      '[aria-label="Scorri schede avanti"]',
    ) as HTMLButtonElement;
    expect(forward).toBeTruthy();
    expect(
      (container.querySelector('[aria-label="Scorri schede indietro"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    forward.click();
    expect(scrollBy).toHaveBeenCalledWith({ left: 140, behavior: "smooth" });
    forward.focus();
    viewport.scrollLeft = 600;
    viewport.dispatchEvent(new Event("scroll"));
    await tick();
    expect(document.activeElement).toBe(viewport.lastElementChild);
    const back = container.querySelector<HTMLButtonElement>('[aria-label="Scorri schede indietro"]')!;
    back.focus();
    viewport.scrollLeft = 0;
    viewport.dispatchEvent(new Event("scroll"));
    await tick();
    expect(document.activeElement).toBe(viewport.firstElementChild);
    expect(viewport.firstElementChild?.getAttribute("aria-selected")).toBe("true");
  });

  it("keeps scroll icons decorative inside the controls", async () => {
    render(h(TabBar, { tabs, activeTab: "all", onTabChange: vi.fn() }), container);
    const viewport = container.querySelector(".tooltip-tabs-scroll") as HTMLElement;
    Object.defineProperties(viewport, {
      clientWidth: { configurable: true, value: 200 },
      scrollWidth: { configurable: true, value: 800 },
      scrollLeft: { configurable: true, writable: true, value: 0 },
    });
    window.dispatchEvent(new Event("resize"));
    await tick();

    const controls = container.querySelectorAll<HTMLButtonElement>(
      ".tooltip-tab-scroll-control",
    );
    expect(controls).toHaveLength(2);
    for (const control of controls) {
      const icon = control.querySelector("svg");
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("reveals the active custom tab", async () => {
    const reveal = HTMLElement.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    render(h(TabBar, { tabs, activeTab: "Tickets", onTabChange: vi.fn() }), container);
    await tick();
    expect(reveal).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
  });

  it("recalculates overflow when a tab count changes without adding tabs", async () => {
    const counts = { Tickets: 0 };
    render(h(TabBar, { tabs, activeTab: "all", onTabChange: vi.fn(), counts }), container);
    const viewport = container.querySelector(".tooltip-tabs-scroll") as HTMLElement;
    Object.defineProperties(viewport, {
      clientWidth: { configurable: true, value: 200 },
      scrollWidth: { configurable: true, value: 200 },
      scrollLeft: { configurable: true, writable: true, value: 0 },
    });
    window.dispatchEvent(new Event("resize"));
    await tick();
    expect(container.querySelector('[aria-label="Scorri schede avanti"]')).toBeNull();

    Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 800 });
    render(h(TabBar, { tabs, activeTab: "all", onTabChange: vi.fn(), counts: { Tickets: 99 } }), container);
    await tick();
    expect(container.querySelector('[aria-label="Scorri schede avanti"]')).toBeTruthy();
  });
});
