import { afterEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import browser from "webextension-polyfill";

const historyFixture = vi.hoisted(() => ({ items: [] as any[] }));

vi.mock("../../../src-bex/tooltip/hooks/useTooltipHistoryQuery", () => ({
  useTooltipHistoryQuery: () => ({
    items: historyFixture.items,
    facets: { tabCounts: { all: historyFixture.items.length }, languages: [], apps: [], formats: [] },
    loading: false,
    error: null,
    hasMore: false,
    loadMore: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock("webextension-polyfill", () => ({
  default: {
    runtime: {
      sendMessage: vi.fn(),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  },
}));

import HistoryPanel from "../../../src-bex/history-panel/HistoryPanel";
import type { HistoryActions, TooltipItem } from "../../../src-bex/history-panel/actions";
import { createBexSurfaceClient } from "../../../src-bex/tooltip/bex-surface-client";
import { CLIPBOARD_MESSAGES } from "../../../src/shared/clipboard-messages";
import type { QuickSlotView } from "../../../src/shared/quick-armory";

// The real BEX adapter over the mocked runtime, so assertions below pin the
// background message contract the Tooltip reaches through its SurfaceClient.
const client = createBexSurfaceClient();

const actions: HistoryActions = {
  paste: vi.fn<HistoryActions["paste"]>(async () => "handled"),
  copy: vi.fn<HistoryActions["copy"]>(async () => "handled"),
  copyMany: vi.fn<HistoryActions["copyMany"]>(async () => "handled"),
  pasteMany: vi.fn<HistoryActions["pasteMany"]>(async () => "handled"),
  openLink: vi.fn<HistoryActions["openLink"]>(async () => "handled"),
};

type PanelExtras = Partial<Omit<
  Parameters<typeof HistoryPanel>[0],
  "client" | "actions" | "onDensityChange"
>>;

function TooltipWithClient(props: PanelExtras) {
  return h(HistoryPanel, {
    ...props,
    client,
    actions,
    density: props.density ?? "detailed",
    onDensityChange: vi.fn(),
  });
}

const host = document.createElement("div");
const shadowRoot = host.attachShadow({ mode: "open" });
document.body.appendChild(host);

function item(id: string): TooltipItem {
  return {
    id,
    timestamp: 1,
    type: "text",
    preview: `${id} preview`,
    content: `${id} preview`,
    hasPayload: true,
    isPinned: false,
    source: "extension",
    thumbnailState: "missing",
  };
}

function occupiedSlot(
  slot: number,
  preview = "existing clip preview",
): QuickSlotView {
  return {
    slot: slot as QuickSlotView["slot"],
    item: {
      id: "existing-item",
      timestamp: 2,
      type: "text",
      preview,
      isPinned: true,
      slot: slot as QuickSlotView["slot"],
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function installMessageHandler(
  assign: (message: {
    data?: { replace?: boolean };
  }) => Promise<unknown> | unknown,
) {
  vi.mocked(browser.runtime.sendMessage).mockImplementation(
    async (message: any) => {
      if (message?.type === CLIPBOARD_MESSAGES.getQuickSlots)
        return { success: true, slots: [] };
      if (message?.type === CLIPBOARD_MESSAGES.assignQuickSlot)
        return assign(message);
      if (message?.type === CLIPBOARD_MESSAGES.getHistoryPayload) {
        return {
          success: true,
          payload: {
            id: message.data?.id,
            type: "text",
            content: "full clipboard payload",
          },
        };
      }
      if (message?.type === CLIPBOARD_MESSAGES.queryHistory) {
        return {
          success: true,
          items: [],
          revision: 1,
          hasMore: false,
          reset: false,
          facets: { tabCounts: {}, languages: [], apps: [], formats: [] },
        };
      }
      return { success: true };
    },
  );
}

async function click(selector: string) {
  const button = shadowRoot.querySelector<HTMLButtonElement>(selector);
  if (!button) throw new Error(`Missing button: ${selector}`);
  await act(async () => {
    button.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function openPicker(itemId: string) {
  await click(
    `[data-item-id="${itemId}"] [aria-label="Assegna a Quick Armory"]`,
  );
  await vi.waitFor(() =>
    expect(shadowRoot.querySelector('[aria-label="Slot 1"]')).not.toBeNull(),
  );
}

afterEach(() => {
  render(null, shadowRoot as unknown as Element);
  vi.mocked(browser.runtime.sendMessage).mockReset();
  historyFixture.items = [];
});

describe("HistoryPanel Quick Armory slot picker", () => {
  it("assigns a summary to a slot without retrieving its payload", async () => {
    installMessageHandler(async () => ({ success: true, slots: [] }));
    historyFixture.items = [item("item-1"), item("item-2")];
    render(
      h(TooltipWithClient, {
        density: "detailed",
      }),
      shadowRoot as unknown as Element,
    );

    await openPicker("item-2");
    await click('[aria-label="Slot 2"]');

    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 2, itemId: "item-2", replace: false },
    });
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: CLIPBOARD_MESSAGES.getHistoryPayload,
      }),
    );
  });
  it("reports a successful assignment after closing the picker", async () => {
    installMessageHandler(async () => ({ success: true, slots: [] }));
    historyFixture.items = [item("item-1")];
    render(h<PanelExtras>(TooltipWithClient, {}), shadowRoot as unknown as Element);

    await openPicker("item-1");
    await click('[aria-label="Slot 1"]');

    expect(shadowRoot.querySelector(".tooltip-quick-slot-picker")).toBeNull();
    expect(shadowRoot.querySelector('.tooltip-toast[role="status"]')?.textContent)
      .toContain("Slot 1 assegnato");
  });

  it("reports a rejected pin and permits retry of the original state", async () => {
    let attempts = 0;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
      if (message && typeof message === "object" && "type" in message && message.type === CLIPBOARD_MESSAGES.setPinned) {
        attempts++;
        return attempts === 1
          ? { success: false, error: "offline" }
          : { success: true, mutation: { ids: ["item-1"] } };
      }
      return { success: true };
    });
    historyFixture.items = [item("item-1")];
    render(h<PanelExtras>(TooltipWithClient, {}), shadowRoot as unknown as Element);

    await click('[data-item-id="item-1"] [aria-label="Fissa in alto"]');
    expect(shadowRoot.querySelector('.tooltip-toast[role="alert"]')?.textContent)
      .toContain("Impossibile fissare");
    await click('[data-item-id="item-1"] [aria-label="Fissa in alto"]');
    const pins = vi.mocked(browser.runtime.sendMessage).mock.calls
      .map(([message]) => message)
      .filter((message): message is { type: string; data: { isPinned: boolean } } =>
        Boolean(message && typeof message === "object" && "type" in message &&
          message.type === CLIPBOARD_MESSAGES.setPinned && "data" in message));
    expect(pins.map((message) => message.data.isPinned)).toEqual([true, true]);
  });

  it("keeps failed deletion selectable and reports rejected Undo", async () => {
    let deletionAttempt = 0;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
      if (message && typeof message === "object" && "type" in message) {
        if (message.type === CLIPBOARD_MESSAGES.delete) {
          deletionAttempt++;
          return deletionAttempt === 1
            ? { success: false, error: "offline" }
            : { success: true, mutation: { ids: ["item-1"], undoToken: "undo-1", expiresAt: Date.now() + 6000 } };
        }
        if (message.type === CLIPBOARD_MESSAGES.restore)
          return { success: false, error: "offline" };
      }
      return { success: true };
    });
    historyFixture.items = [item("item-1")];
    render(h<PanelExtras>(TooltipWithClient, {}), shadowRoot as unknown as Element);

    await click('[data-item-id="item-1"] [aria-label="Elimina"]');
    expect(shadowRoot.querySelector('.tooltip-toast[role="alert"]')?.textContent)
      .toContain("Impossibile eliminare");
    expect(shadowRoot.querySelector('[data-item-id="item-1"]')).not.toBeNull();

    await click('[data-item-id="item-1"] [aria-label="Elimina"]');
    await click('.tooltip-toast button');
    expect(shadowRoot.querySelector('.tooltip-toast[role="alert"]')?.textContent)
      .toContain("Impossibile ripristinare");
  });


  it("shows an occupied summary before a separate explicit replacement", async () => {
    installMessageHandler(async (message) =>
      message.data?.replace
        ? { success: true, slots: [] }
        : {
            success: false,
            error: "Quick slot is occupied",
            occupant: occupiedSlot(2),
            slots: [occupiedSlot(2)],
          },
    );
    historyFixture.items = [item("item-2")];
    render(
      h(TooltipWithClient, {
        density: "detailed",
      }),
      shadowRoot as unknown as Element,
    );

    await openPicker("item-2");
    await click('[aria-label="Slot 2"]');

    await vi.waitFor(() =>
      expect(shadowRoot.textContent).toContain("existing clip preview"),
    );
    expect(
      shadowRoot.querySelector('[aria-label="Conferma sostituzione slot"]'),
    ).not.toBeNull();
    expect(browser.runtime.sendMessage).toHaveBeenLastCalledWith({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 2, itemId: "item-2", replace: false },
    });

    await click('[aria-label="Conferma sostituzione slot"]');

    expect(browser.runtime.sendMessage).toHaveBeenLastCalledWith({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 2, itemId: "item-2", replace: true },
    });
  });

  it("ignores an old assignment response after closing and reopening the picker", async () => {
    const stale = deferred<unknown>();
    const current = deferred<unknown>();
    let assignments = 0;
    installMessageHandler(() => {
      assignments += 1;
      return assignments === 1 ? stale.promise : current.promise;
    });
    historyFixture.items = [item("item-1"), item("item-2")];
    render(
      h(TooltipWithClient, {
        density: "detailed",
      }),
      shadowRoot as unknown as Element,
    );

    await openPicker("item-1");
    await click('[aria-label="Slot 1"]');
    await click('[aria-label="Annulla assegnazione slot"]');
    await openPicker("item-2");
    await click('[aria-label="Slot 2"]');

    stale.resolve({
      success: false,
      error: "Quick slot is occupied",
      occupant: occupiedSlot(1, "stale occupant preview"),
      slots: [],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      shadowRoot.querySelector('[data-quick-slot-item-id="item-2"]'),
    ).not.toBeNull();
    expect(shadowRoot.textContent).not.toContain("stale occupant preview");
    expect(
      shadowRoot.querySelector<HTMLButtonElement>('[aria-label="Slot 3"]')
        ?.disabled,
    ).toBe(true);

    current.resolve({ success: true, slots: [] });
  });

  it("lets Tab and Enter reach picker controls without pasting the selected history item", async () => {
    const paste = vi.mocked(actions.paste);
    paste.mockClear();
    installMessageHandler(async () => ({ success: true, slots: [] }));
    historyFixture.items = [item("item-1")];
    render(h(TooltipWithClient, { density: "detailed" }), shadowRoot as unknown as Element);

    await openPicker("item-1");
    const slot = shadowRoot.querySelector<HTMLButtonElement>(
      '[aria-label="Slot 1"]',
    )!;
    const reachedNativeControl = vi.fn((event: KeyboardEvent) => {
      if (event.key === "Enter" && !event.defaultPrevented) slot.click();
    });
    slot.addEventListener("keydown", reachedNativeControl);

    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    const enterEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    await act(async () => {
      slot.dispatchEvent(tabEvent);
      slot.dispatchEvent(enterEvent);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(reachedNativeControl).toHaveBeenCalledTimes(2);
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(enterEvent.defaultPrevented).toBe(false);
    expect(
      shadowRoot
        .querySelector('[role="tab"][aria-selected="true"]')
        ?.getAttribute("data-tab-name"),
    ).toBe("all");
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 1, itemId: "item-1", replace: false },
    });
    expect(paste).not.toHaveBeenCalled();
  });

  it("closes only the picker on Escape", async () => {
    const hideTooltip = vi.fn();
    const contentScriptEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") hideTooltip();
    };
    installMessageHandler(async () => ({ success: true, slots: [] }));
    document.addEventListener("keydown", contentScriptEscape);
    try {
      historyFixture.items = [item("item-1")];
      render(
        h(TooltipWithClient, {
          density: "detailed",
        }),
        shadowRoot as unknown as Element,
      );

      await openPicker("item-1");
      const slot = shadowRoot.querySelector<HTMLButtonElement>(
        '[aria-label="Slot 1"]',
      )!;
      await act(async () => {
        slot.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
            composed: true,
          }),
        );
        await Promise.resolve();
      });

      expect(shadowRoot.querySelector(".tooltip-quick-slot-picker")).toBeNull();
      expect(shadowRoot.querySelector(".tooltip-container")).not.toBeNull();
      expect(hideTooltip).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", contentScriptEscape);
    }
  });

  describe("focus management", () => {
    const openerSelector = '[data-item-id="item-1"] [aria-label="Assegna a Quick Armory"]';

    function renderTooltip() {
      installMessageHandler(async () => ({ success: true, slots: [] }));
      historyFixture.items = [item("item-1")];
      render(h(TooltipWithClient, { density: "detailed" }), shadowRoot as unknown as Element);
      return shadowRoot.querySelector<HTMLButtonElement>(openerSelector)!;
    }

    function dialog() {
      return shadowRoot.querySelector<HTMLElement>('[role="dialog"]')!;
    }

    function press(target: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, composed: true, ...init });
      target.dispatchEvent(event);
      return event;
    }

    it("moves focus into the dialog on open", async () => {
      renderTooltip().focus();

      await openPicker("item-1");

      expect(shadowRoot.activeElement).toBe(dialog());
    });

    it.each([
      ["its close button", async () => click('[aria-label="Annulla assegnazione slot"]')],
      ["Escape", async () => act(async () => void press(shadowRoot.querySelector('[aria-label="Slot 1"]')!, "Escape"))],
      ["a successful assignment", async () => click('[aria-label="Slot 1"]')],
    ])("returns focus to the opening control when closed with %s", async (_name, close) => {
      const opener = renderTooltip();
      opener.focus();
      await openPicker("item-1");
      expect(shadowRoot.activeElement).not.toBe(opener);

      await close();

      expect(shadowRoot.querySelector(".tooltip-quick-slot-picker")).toBeNull();
      expect(shadowRoot.activeElement).toBe(opener);
    });

    it("settles on the results when the opening control is gone", async () => {
      const opener = renderTooltip();
      await openPicker("item-1");
      opener.remove();

      await click('[aria-label="Annulla assegnazione slot"]');

      expect(shadowRoot.activeElement).toBe(shadowRoot.querySelector(".tooltip-container"));
    });

    it("wraps Tab and Shift+Tab at the dialog edges and leaves inner moves to the browser", async () => {
      renderTooltip();
      await openPicker("item-1");
      const close = shadowRoot.querySelector<HTMLElement>('[aria-label="Annulla assegnazione slot"]')!;
      const lastSlot = shadowRoot.querySelector<HTMLElement>('[aria-label="Slot 9"]')!;
      const middleSlot = shadowRoot.querySelector<HTMLElement>('[aria-label="Slot 4"]')!;

      lastSlot.focus();
      await act(async () => void press(lastSlot, "Tab"));
      expect(shadowRoot.activeElement).toBe(close);

      const backwards = press(close, "Tab", { shiftKey: true });
      expect(backwards.defaultPrevented).toBe(true);
      expect(shadowRoot.activeElement).toBe(lastSlot);

      const inner = press(middleSlot, "Tab");
      expect(inner.defaultPrevented).toBe(false);
    });

    it("pulls Tab back into the dialog when focus is outside it", async () => {
      renderTooltip();
      await openPicker("item-1");
      const outside = shadowRoot.querySelector<HTMLElement>(".tooltip-container")!;
      outside.focus();

      const tab = press(outside, "Tab");

      expect(tab.defaultPrevented).toBe(true);
      expect(dialog().contains(shadowRoot.activeElement)).toBe(true);

      outside.focus();
      press(outside, "Tab", { shiftKey: true });
      expect(shadowRoot.activeElement).toBe(shadowRoot.querySelector('[aria-label="Slot 9"]'));
    });
  });
});
