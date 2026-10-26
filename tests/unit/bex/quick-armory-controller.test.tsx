import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { DEFAULT_HISTORY_DATE_DISPLAY } from "../../../src/shared/history-date";

vi.mock("webextension-polyfill", () => ({
  default: {
    runtime: {
      sendMessage: vi.fn(),
    },
  },
}));

import type { QuickArmoryClient } from "../../../src-bex/quick-armory/client";
import {
  QUICK_ARMORY_HOST_ID,
  QuickArmoryController,
} from "../../../src-bex/quick-armory/controller";
import type { ImagePasteResult } from "../../../src-bex/quick-armory/target-actions";
import type { HistoryPayload } from "../../../src/shared/history-repository";
import type {
  QuickArmoryEntry,
  QuickArmorySession,
} from "../../../src/shared/quick-armory";
import type { QuickArmoryDisplaySettings } from "../../../src-bex/quick-armory/controller";

type ControllerClient = Pick<
  QuickArmoryClient,
  "getPayload" | "getSession" | "subscribe" | "unsubscribe"
>;
type SessionResponse = Awaited<ReturnType<QuickArmoryClient["subscribe"]>>;
type PayloadResponse = Awaited<ReturnType<QuickArmoryClient["getPayload"]>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function entry(id: string): QuickArmoryEntry {
  return {
    id,
    timestamp: 1,
    type: "text",
    preview: id,
    isPinned: false,
  };
}

function session(
  entries: QuickArmoryEntry[],
  selectedId = entries[0]?.id ?? null,
): QuickArmorySession {
  return {
    mode: "chronological",
    entries,
    lanes: [],
    slots: [],
    selectedId,
  };
}

function payload(id: string): HistoryPayload {
  return { id, type: "text", content: `original-${id}` };
}

function sessionResponse(current: QuickArmorySession): SessionResponse {
  return { success: true, session: current, slots: current.slots };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  });
}

async function press(key: string): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
      }),
    );
    await Promise.resolve();
  });
}

function createHarness(
  initialSession: QuickArmorySession,
  overrides: {
    client?: Partial<ControllerClient>;
    getSettings?: () => QuickArmoryDisplaySettings;
    actions?: Partial<{
      insertTextIntoTarget(target: HTMLElement | null, content: string): boolean;
      pasteImageIntoTarget(
        target: HTMLElement | null,
        imageData: string,
      ): Promise<ImagePasteResult>;
      copyPayload(payload: HistoryPayload): Promise<boolean>;
    }>;
  } = {},
) {
  let currentSession = initialSession;
  const client: ControllerClient = {
    getPayload: vi.fn(async (id: string) => ({
      success: true,
      payload: payload(id),
    })),
    getSession: vi.fn(async () => ({
      success: true,
      session: currentSession,
      slots: currentSession.slots,
    })),
    subscribe: vi.fn(async () => ({
      success: true,
      session: currentSession,
      slots: currentSession.slots,
    })),
    unsubscribe: vi.fn(async () => ({ success: true })),
    ...overrides.client,
  };
  const hideTooltip = vi.fn(() => {
    expect(document.getElementById(QUICK_ARMORY_HOST_ID)).toBeNull();
  });
  const insertTextIntoTarget =
    overrides.actions?.insertTextIntoTarget ?? vi.fn(() => true);
  const pasteImageIntoTarget =
    overrides.actions?.pasteImageIntoTarget ?? vi.fn(async (): Promise<ImagePasteResult> => "inserted");
  const copyPayload = overrides.actions?.copyPayload ?? vi.fn(async () => true);
  const showNotification = vi.fn();
  const defaultSettings: QuickArmoryDisplaySettings = {
    themeName: "midnight",
    size: "standard",
    dateDisplay: DEFAULT_HISTORY_DATE_DISPLAY,
    linkPreviews: false,
  };
  const controller = new QuickArmoryController({
    client,
    hideTooltip,
    getSettings: overrides.getSettings ?? (() => defaultSettings),
    showNotification,
    actions: { insertTextIntoTarget, pasteImageIntoTarget, copyPayload },
  });

  return {
    client,
    controller,
    copyPayload,
    currentSession: (next: QuickArmorySession) => {
      currentSession = next;
    },
    hideTooltip,
    insertTextIntoTarget,
    pasteImageIntoTarget,
    showNotification,
  };
}

beforeEach(() => {
  document.body.replaceChildren();
});

afterEach(() => {
  render(null, document.body);
  document.getElementById(QUICK_ARMORY_HOST_ID)?.remove();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("QuickArmoryController", () => {
  it("mounts only its dedicated host after closing the tooltip and defers payload retrieval", async () => {
    const harness = createHarness(
      session([entry("latest"), entry("older"), entry("oldest")]),
    );
    const target = document.createElement("textarea");
    document.body.append(target);

    await harness.controller.toggle(target);
    await flush();

    const host = document.getElementById(QUICK_ARMORY_HOST_ID);
    expect(harness.hideTooltip).toHaveBeenCalledOnce();
    expect(host).not.toBeNull();
    expect(host?.style.position).toBe("fixed");
    expect(host?.style.bottom).toBe("20px");
    expect(host?.style.left).toBe("50%");
    expect(host?.style.transform).toBe("translateX(-50%)");
    expect(host?.style.top).toBe("");
    expect(host?.shadowRoot?.querySelectorAll('[data-testid="quick-armory-card"]')).toHaveLength(3);
    expect(document.getElementById("clipboard-manager-tooltip-host")).toBeNull();
    expect(harness.client.getPayload).not.toHaveBeenCalled();

    await press("Enter");
    await flush();

    expect(harness.client.getPayload).toHaveBeenCalledOnce();
    expect(harness.client.getPayload).toHaveBeenCalledWith("latest");
    expect(harness.insertTextIntoTarget).toHaveBeenCalledWith(
      target,
      "original-latest",
    );
    expect(harness.showNotification).toHaveBeenCalledWith("Inserito", "success");
  });

  it("serializes rapid image confirmations into one payload request and insertion", async () => {
    const imagePayload: HistoryPayload = {
      id: "image",
      type: "image",
      content: "data:image/png;base64,ORIGINAL_IMAGE",
    };
    const pendingPayload = deferred<PayloadResponse>();
    const pasteImageIntoTarget = vi.fn(async (): Promise<ImagePasteResult> => "inserted");
    const harness = createHarness(session([
      { ...entry("image"), type: "image" },
    ]), {
      client: {
        getPayload: vi.fn(() => pendingPayload.promise),
      },
      actions: { pasteImageIntoTarget },
    });
    const target = document.createElement("textarea");
    document.body.append(target);

    await harness.controller.toggle(target);
    await flush();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }));
      window.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }));
      await Promise.resolve();
    });

    expect(harness.client.getPayload).toHaveBeenCalledOnce();
    pendingPayload.resolve({ success: true, payload: imagePayload });
    await flush();

    expect(pasteImageIntoTarget).toHaveBeenCalledOnce();
    expect(pasteImageIntoTarget).toHaveBeenCalledWith(
      target,
      imagePayload.content,
    );
  });

  it("allows confirmation retry after an unavailable payload", async () => {
    const imagePayload: HistoryPayload = {
      id: "image",
      type: "image",
      content: "data:image/png;base64,ORIGINAL_IMAGE",
    };
    const pasteImageIntoTarget = vi.fn(async (): Promise<ImagePasteResult> => "inserted");
    const harness = createHarness(session([
      { ...entry("image"), type: "image" },
    ]), {
      client: {
        getPayload: vi
          .fn<QuickArmoryClient["getPayload"]>()
          .mockResolvedValueOnce({ success: false, error: "unavailable" })
          .mockResolvedValueOnce({ success: true, payload: imagePayload }),
      },
      actions: { pasteImageIntoTarget },
    });
    const target = document.createElement("textarea");
    document.body.append(target);

    await harness.controller.toggle(target);
    await flush();
    await press("Enter");
    await flush();
    await press("Enter");
    await flush();

    expect(harness.client.getPayload).toHaveBeenCalledTimes(2);
    expect(pasteImageIntoTarget).toHaveBeenCalledOnce();
  });

  it("copies a confirmed payload when the opening target becomes invalid", async () => {
    const harness = createHarness(session([entry("latest")]));
    const target = document.createElement("textarea");
    document.body.append(target);

    await harness.controller.toggle(target);
    await flush();
    target.remove();
    await press("Enter");
    await flush();

    expect(harness.client.getPayload).toHaveBeenCalledWith("latest");
    expect(harness.copyPayload).toHaveBeenCalledWith(payload("latest"));
    expect(harness.showNotification).toHaveBeenCalled();
  });

  it("does not retrieve or copy a payload when the session is empty", async () => {
    const harness = createHarness(session([]));

    await harness.controller.toggle(null);
    await flush();
    await press("Enter");
    await flush();

    expect(harness.client.getPayload).not.toHaveBeenCalled();
    expect(harness.copyPayload).not.toHaveBeenCalled();
  });

  it("retains the selected id on refresh and otherwise uses the former valid index", async () => {
    const harness = createHarness(
      session([entry("alpha"), entry("bravo"), entry("charlie")]),
    );
    const target = document.createElement("textarea");
    document.body.append(target);

    await harness.controller.toggle(target);
    await flush();
    await press("ArrowRight");
    await flush();

    harness.currentSession(
      session([entry("charlie"), entry("alpha"), entry("bravo")]),
    );
    await harness.controller.refresh();
    await flush();
    expect(
      document
        .getElementById(QUICK_ARMORY_HOST_ID)
        ?.shadowRoot?.querySelector('[data-position="center"]')?.textContent,
    ).toContain("bravo");

    harness.currentSession(session([entry("alpha"), entry("charlie")]));
    await harness.controller.refresh();
    await flush();
    expect(
      document
        .getElementById(QUICK_ARMORY_HOST_ID)
        ?.shadowRoot?.querySelector('[data-position="center"]')?.textContent,
    ).toContain("alpha");
  });

  it("unmounts and unsubscribes when toggled closed", async () => {
    const harness = createHarness(session([entry("latest")]));

    await harness.controller.toggle(null);
    await flush();
    await harness.controller.toggle(null);
    await flush();

    expect(document.getElementById(QUICK_ARMORY_HOST_ID)).toBeNull();
    expect(harness.client.unsubscribe).toHaveBeenCalledOnce();
  });
  it("closes on an outside pointerdown but ignores pointerdown inside the host", async () => {
    const harness = createHarness(session([entry("latest")]));

    await harness.controller.toggle(null);
    await flush();
    const host = document.getElementById(QUICK_ARMORY_HOST_ID)!;
    host.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    await flush();
    expect(harness.controller.isOpen()).toBe(true);

    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    await flush();
    expect(harness.controller.isOpen()).toBe(false);
    expect(document.getElementById(QUICK_ARMORY_HOST_ID)).toBeNull();
    expect(harness.client.unsubscribe).toHaveBeenCalledOnce();
  });

  it("discards a payload confirmation that resolves after Escape closes the Armory", async () => {
    const pendingPayload = deferred<PayloadResponse>();
    const harness = createHarness(session([entry("latest")]), {
      client: { getPayload: vi.fn(() => pendingPayload.promise) },
    });
    const target = document.createElement("textarea");
    document.body.append(target);

    await harness.controller.toggle(target);
    await flush();
    await press("Enter");
    expect(harness.client.getPayload).toHaveBeenCalledWith("latest");

    await press("Escape");
    await flush();
    pendingPayload.resolve({ success: true, payload: payload("latest") });
    await flush();

    expect(harness.insertTextIntoTarget).not.toHaveBeenCalled();
    expect(harness.copyPayload).not.toHaveBeenCalled();
    expect(document.getElementById(QUICK_ARMORY_HOST_ID)).toBeNull();
  });

  it("queues an invalidation received while opening and refreshes the mounted session", async () => {
    const pendingSubscribe = deferred<SessionResponse>();
    const staleSession = session([entry("stale")]);
    const freshSession = session([entry("fresh")]);
    const harness = createHarness(staleSession, {
      client: { subscribe: vi.fn(() => pendingSubscribe.promise) },
    });
    const target = document.createElement("textarea");
    document.body.append(target);

    const opening = harness.controller.toggle(target);
    await Promise.resolve();
    expect(harness.controller.isOpen()).toBe(true);
    harness.currentSession(freshSession);
    await harness.controller.refresh();
    pendingSubscribe.resolve(sessionResponse(staleSession));
    await opening;
    await flush();

    expect(harness.client.getSession).toHaveBeenCalledOnce();
    expect(
      document
        .getElementById(QUICK_ARMORY_HOST_ID)
        ?.shadowRoot?.querySelector('[data-position="center"]')?.textContent,
    ).toContain("fresh");
  });

  it("serializes rapid open-close-open toggles without stale unsubscribe cleanup", async () => {
    const firstSubscribe = deferred<SessionResponse>();
    const secondSubscribe = deferred<SessionResponse>();
    const armorySession = session([entry("latest")]);
    const subscribe = vi
      .fn<QuickArmoryClient["subscribe"]>()
      .mockImplementationOnce(() => firstSubscribe.promise)
      .mockImplementationOnce(() => secondSubscribe.promise);
    const harness = createHarness(armorySession, { client: { subscribe } });
    const target = document.createElement("textarea");
    document.body.append(target);

    const first = harness.controller.toggle(target);
    await Promise.resolve();
    const second = harness.controller.toggle(target);
    const third = harness.controller.toggle(target);
    await Promise.resolve();

    expect(subscribe).toHaveBeenCalledOnce();
    firstSubscribe.resolve(sessionResponse(armorySession));
    await first;
    await flush();
    expect(harness.client.unsubscribe).toHaveBeenCalledOnce();
    expect(subscribe).toHaveBeenCalledTimes(2);

    secondSubscribe.resolve(sessionResponse(armorySession));
    await Promise.all([second, third]);
    await flush();

    expect(harness.client.unsubscribe).toHaveBeenCalledOnce();
    expect(harness.controller.isOpen()).toBe(true);
  });

  it("clears the opening request after an unavailable subscription response", async () => {
    const unavailable: SessionResponse = {
      success: false,
      error: "background unavailable",
    };
    const available = session([entry("latest")]);
    const subscribe = vi
      .fn<QuickArmoryClient["subscribe"]>()
      .mockResolvedValueOnce(unavailable)
      .mockResolvedValueOnce(sessionResponse(available));
    const harness = createHarness(available, { client: { subscribe } });

    await harness.controller.toggle(null);
    expect(harness.controller.isOpen()).toBe(false);
    expect(harness.client.unsubscribe).toHaveBeenCalledOnce();
    await harness.controller.toggle(null);
    await flush();

    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(harness.controller.isOpen()).toBe(true);
  });

  it("unsubscribes when a pending opening subscription rejects after close", async () => {
    const pendingSubscribe = deferred<SessionResponse>();
    const harness = createHarness(session([entry("latest")]), {
      client: {
        subscribe: vi.fn(() => pendingSubscribe.promise),
      },
    });

    const opening = harness.controller.toggle(null);
    await Promise.resolve();
    const closing = harness.controller.close();
    pendingSubscribe.reject(new Error("background unavailable"));
    await Promise.all([opening, closing]);

    expect(harness.client.unsubscribe).toHaveBeenCalledOnce();
    expect(harness.controller.isOpen()).toBe(false);
  });

  it("keeps the newest refresh response when older requests resolve later", async () => {
    const firstRefresh = deferred<SessionResponse>();
    const secondRefresh = deferred<SessionResponse>();
    const harness = createHarness(session([entry("initial")]), {
      client: {
        getSession: vi
          .fn<QuickArmoryClient["getSession"]>()
          .mockImplementationOnce(() => firstRefresh.promise)
          .mockImplementationOnce(() => secondRefresh.promise),
      },
    });

    await harness.controller.toggle(null);
    await flush();
    const first = harness.controller.refresh();
    const second = harness.controller.refresh();
    secondRefresh.resolve(sessionResponse(session([entry("newest")])));
    await second;
    firstRefresh.resolve(sessionResponse(session([entry("stale")])));
    await first;
    await flush();

    expect(
      document
        .getElementById(QUICK_ARMORY_HOST_ID)
        ?.shadowRoot?.querySelector('[data-position="center"]')?.textContent,
    ).toContain("newest");
  });

  it("reports a valid text-input image copy failure without retrying it as stale-target fallback", async () => {
    const imagePayload: HistoryPayload = {
      id: "image",
      type: "image",
      content: "data:image/png;base64,ORIGINAL_IMAGE",
    };
    const copyPayload = vi.fn(async () => false);
    const harness = createHarness(session([
      { ...entry("image"), type: "image" },
    ]), {
      client: {
        getPayload: vi.fn(async () => ({
          success: true,
          payload: imagePayload,
        })),
      },
      actions: {
        pasteImageIntoTarget: vi.fn(async (): Promise<ImagePasteResult> => "failed"),
        copyPayload,
      },
    });
    const target = document.createElement("input");
    target.type = "text";
    document.body.append(target);

    await harness.controller.toggle(target);
    await flush();
    await press("Enter");
    await flush();

    expect(harness.pasteImageIntoTarget).toHaveBeenCalledOnce();
    expect(copyPayload).not.toHaveBeenCalled();
    expect(harness.showNotification).toHaveBeenCalledWith(
      "Impossibile incollare o copiare l'immagine. Riprova.",
    );
  });

  it("copies a confirmed text payload when live contenteditable insertion fails", async () => {
    const target = document.createElement("div");
    target.contentEditable = "true";
    document.body.append(target);
    const copyPayload = vi.fn(async () => true);
    const harness = createHarness(session([entry("latest")]), {
      actions: {
        insertTextIntoTarget: vi.fn(() => false),
        copyPayload,
      },
    });

    await harness.controller.toggle(target);
    await flush();
    await press("Enter");
    await flush();

    expect(harness.insertTextIntoTarget).toHaveBeenCalledWith(
      target,
      "original-latest",
    );
    expect(copyPayload).toHaveBeenCalledWith(payload("latest"));
    expect(harness.showNotification).toHaveBeenCalledWith(
      "La destinazione non è più modificabile. Clip copiata negli appunti.",
    );
  });

  it("refreshes mounted size and date settings without remounting", async () => {
    let settings: QuickArmoryDisplaySettings = {
      themeName: "midnight",
      size: "standard",
      dateDisplay: DEFAULT_HISTORY_DATE_DISPLAY,
      linkPreviews: false,
    };
    const harness = createHarness(session([entry("latest")]), {
      getSettings: () => settings,
    });
    await harness.controller.toggle(null);
    const host = document.getElementById(QUICK_ARMORY_HOST_ID)!;
    const initialDate = host.shadowRoot?.querySelector(".quick-armory-card__date")?.textContent;
    expect(host.shadowRoot?.querySelector(".quick-armory-app")?.getAttribute("data-size"))
      .toBe("standard");

    settings = {
      ...settings,
      themeName: "light",
      size: "large",
      dateDisplay: { format: "absolute", showAbsoluteInDetail: true },
      linkPreviews: true,
    };
    harness.controller.refreshSettings();

    expect(document.getElementById(QUICK_ARMORY_HOST_ID)).toBe(host);
    expect(host.shadowRoot?.querySelector(".quick-armory-app")?.getAttribute("data-size"))
      .toBe("large");
    expect(host.shadowRoot?.querySelector(".quick-armory-card__date")?.textContent)
      .not.toBe(initialDate);
  });
});
