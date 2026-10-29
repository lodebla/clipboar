import { act } from "preact/test-utils";
import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopArmoryShell } from "../../../src-electron/renderer/armory-entry";
import { parseQuickArmorySessionResponse } from "../../../src-electron/ipc/validate";
import { buildQuickArmorySession } from "../../../src/shared/quick-armory";
import { createElectronArmoryClient } from "../../../src-electron/renderer/electron-armory-client";
import type { QuickArmoryEntry, QuickArmorySession } from "../../../src/shared/quick-armory";
import type { ClipboardDesktopApi } from "../../../src/types/desktop-bridge";
import type { SharedSettings } from "../../../src/shared/desktop-settings";
import { QuickArmoryCard } from "../../../src-bex/quick-armory/Card";

const imageUrl = "data:image/png;base64,aGVsbG8=";
const entries: QuickArmoryEntry[] = [
  { id: "image", timestamp: 4, type: "image", preview: "", isPinned: false, customCategory: "Design" },
  { id: "link", timestamp: 3, type: "link", preview: "https://example.org", isPinned: false },
  { id: "code", timestamp: 2, type: "code", preview: "const answer = 42", isPinned: false },
  { id: "far", timestamp: 1, type: "image", preview: "", isPinned: false },
  { id: "text", timestamp: 1, type: "text", preview: "Appunti", isPinned: false },
];
const session: QuickArmorySession = { mode: "chronological", entries, lanes: [], slots: [], selectedId: "image" };
const armorySettings = (overrides: Partial<SharedSettings> = {}): SharedSettings => ({
  historyLimit: 100,
  retentionDays: 30,
  tooltipDensity: "compact",
  themeName: "midnight",
  categoryRules: [],
  armoryMode: "chronological",
  armoryHistoryLimit: 9,
  armorySize: "standard",
  dateFormat: "relative",
  showAbsoluteDateInDetail: true,
  linkPreviews: false,
  ocrEnabled: true,
  colorCategory: false,
  multiPasteSeparator: "newline",
  ...overrides,
});
const container = document.createElement("div");
document.body.appendChild(container);

async function flush() {
  const { promise, resolve } = Promise.withResolvers<void>();
  await act(async () => { setTimeout(resolve, 0); await promise; });
}

afterEach(() => render(null, container));

describe("desktop Armory category, media and sync feedback", () => {
  it("passes custom categories from catalog through the validated Armory session", () => {
    const generated = buildQuickArmorySession({
      snapshot: {
        schemaVersion: 2, revision: 1, mediaRevision: 0,
        entries: [{
          id: "custom", timestamp: 1, type: "image", preview: "", isPinned: false,
          source: "desktop", customCategory: "Design", hasPayload: true, thumbnailState: "ready",
        }],
      },
      slots: [{ slot: 1, itemId: "custom" }],
      mode: "assigned", historyLimit: 9,
    });
    expect(parseQuickArmorySessionResponse(generated)?.entries[0]?.customCategory).toBe("Design");
    expect(parseQuickArmorySessionResponse(generated)?.slots[0]?.item.customCategory).toBe("Design");
  });

  it("carries image-file previews through validated sessions and the desktop thumbnail and availability ports", async () => {
    const files = [{ path: "C:\\foto.png", name: "foto.png", size: 2048, extension: "png", preview: { kind: "image" as const } }];
    const generated = buildQuickArmorySession({
      snapshot: { schemaVersion: 2, revision: 1, mediaRevision: 2, entries: [{
        id: "file", timestamp: 1, type: "file", preview: files[0]!.path, files, mediaRevision: 2,
        isPinned: false, source: "desktop", hasPayload: true, thumbnailState: "ready",
      }] },
      slots: [{ slot: 1, itemId: "file" }], mode: "assigned", historyLimit: 9,
    });
    expect(parseQuickArmorySessionResponse(generated)?.slots[0]?.item.files).toEqual(files);
    const desktop = {
      getArmorySession: async () => generated,
      getThumbnail: vi.fn(async () => ({ success: true, id: "file", state: "ready", thumbnail: { dataUrl: imageUrl } })),
      getFileAvailability: vi.fn(async () => false),
      getSharedSettings: async () => armorySettings(), getLinkPreview: async () => null,
      getSyncStatus: async () => "live",
      onSyncStatusChanged: () => vi.fn(), onHistoryInvalidated: () => vi.fn(),
      onQuickArmoryInvalidated: () => vi.fn(), onSettingsInvalidated: () => vi.fn(), onLockStateChanged: () => vi.fn(),
      getOverlayState: async () => ({ surface: "quick-armory", visible: true, target: null, pasteWarmup: null }),
      onOverlayStateChanged: () => vi.fn(), hideArmory: vi.fn(), paste: vi.fn(),
    };
    // The fake implements only preload methods exercised by this shell.
    const client = createElectronArmoryClient(desktop as unknown as ClipboardDesktopApi);
    render(h(DesktopArmoryShell, { client, getSettings: async () => armorySettings() }), container);
    await flush(); await flush(); await flush();
    expect(desktop.getThumbnail).toHaveBeenCalledWith("file");
    expect(desktop.getFileAvailability).toHaveBeenCalledWith("file");
    expect(container.querySelector('[data-position="center"] img')?.getAttribute("src")).toBe(imageUrl);
    expect(container.textContent).toContain("foto.png");
    expect(container.textContent).toContain("File non più disponibile");
  });

  it("renders image thumbnail and custom category badge alongside link and code type badges", async () => {
    const desktop = {
      getArmorySession: vi.fn().mockResolvedValue(session),
      getThumbnail: vi.fn().mockResolvedValue({ success: true, id: "image", state: "ready", thumbnail: { dataUrl: imageUrl } }),
      getSharedSettings: vi.fn().mockResolvedValue(armorySettings({ linkPreviews: true })),
      getLinkPreview: vi.fn().mockResolvedValue({ url: "https://example.org/", title: "Example preview" }),
      getSyncStatus: vi.fn().mockResolvedValue("live"),
      onSyncStatusChanged: vi.fn().mockReturnValue(vi.fn()),
      onHistoryInvalidated: vi.fn().mockReturnValue(vi.fn()),
      onQuickArmoryInvalidated: vi.fn().mockReturnValue(vi.fn()),
      onSettingsInvalidated: vi.fn().mockReturnValue(vi.fn()),
      onLockStateChanged: vi.fn().mockReturnValue(vi.fn()),
      getOverlayState: vi.fn().mockResolvedValue({ surface: "quick-armory", visible: true, target: null, pasteWarmup: null }),
      onOverlayStateChanged: vi.fn().mockReturnValue(vi.fn()),
      hideArmory: vi.fn(), paste: vi.fn(),
    };
    const client = createElectronArmoryClient(desktop as unknown as ClipboardDesktopApi);
    render(h(DesktopArmoryShell, { client, getSettings: async () => armorySettings({ linkPreviews: true }) }), container);
    await flush();
    await flush();
    await flush();
    const center = container.querySelector('[data-position="center"]');
    expect(center?.querySelector(".quick-armory-card__category")?.textContent).toBe("Design");
    expect(center?.querySelector(".quick-armory-card__type")?.textContent).toBe("Immagine");
    expect(center?.querySelector("img")?.getAttribute("src")).toBe(imageUrl);
    expect(center?.textContent).not.toContain(imageUrl);
    expect(container.querySelector('[data-offset="-1"] .quick-armory-card__type')?.textContent).toBe("Testo");
    expect(container.querySelector('[data-offset="1"] .quick-armory-card__type')?.textContent).toBe("Link");
    expect(container.querySelector(".link-visual__title")?.textContent).toBe("Example preview");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    await flush();
    expect(container.querySelector('[data-offset="1"] .quick-armory-card__type')?.textContent).toBe("Codice");
    expect(desktop.getThumbnail).toHaveBeenCalledWith("image");
    expect(desktop.getThumbnail).not.toHaveBeenCalledWith("far");
  });

  it("shows initial offline status, live failure, and clears feedback after recovery", async () => {
    let notify: ((status: "error" | "live") => void) | undefined;
    const client = {
      getSession: vi.fn().mockResolvedValue(session),
      getSharedSettings: vi.fn().mockResolvedValue(armorySettings()),
      getLinkPreview: vi.fn().mockResolvedValue(null),
      getSyncStatus: vi.fn().mockResolvedValue("offline"),
      onSyncStatusChanged: vi.fn((listener: (status: "error" | "live") => void) => { notify = listener; return vi.fn(); }),
      confirm: vi.fn(), close: vi.fn(),
      onSessionChanged: vi.fn().mockReturnValue(vi.fn()),
      onLockChanged: vi.fn().mockReturnValue(vi.fn()),
      getOverlayState: vi.fn().mockResolvedValue({ surface: "quick-armory", visible: true, target: null, pasteWarmup: null }),
      onOverlayState: vi.fn().mockReturnValue(vi.fn()),
    };
    render(h(DesktopArmoryShell, { client, getSettings: async () => armorySettings() }), container);
    await flush();
    await flush();
    expect(container.querySelector('[data-testid="armory-sync-status"]')?.textContent).toContain("offline");
    await act(async () => notify?.("error"));
    expect(container.querySelector('[data-testid="armory-sync-status"]')?.textContent).toContain("Errore");
    await act(async () => notify?.("live"));
    expect(container.querySelector('[data-testid="armory-sync-status"]')).toBeNull();
  });

  it("ignores a stale initial sync read after a live error event", async () => {
    const initial = Promise.withResolvers<"offline">();
    let notify: ((status: "error") => void) | undefined;
    const client = {
      getSession: vi.fn().mockResolvedValue(session),
      getSharedSettings: vi.fn().mockResolvedValue(armorySettings()),
      getLinkPreview: vi.fn().mockResolvedValue(null),
      getSyncStatus: vi.fn().mockReturnValue(initial.promise),
      onSyncStatusChanged: vi.fn((listener: (status: "error") => void) => { notify = listener; return vi.fn(); }),
      confirm: vi.fn(), close: vi.fn(),
      onSessionChanged: vi.fn().mockReturnValue(vi.fn()),
      onLockChanged: vi.fn().mockReturnValue(vi.fn()),
      getOverlayState: vi.fn().mockResolvedValue({ surface: "quick-armory", visible: true, target: null, pasteWarmup: null }),
      onOverlayState: vi.fn().mockReturnValue(vi.fn()),
    };
    render(h(DesktopArmoryShell, { client, getSettings: async () => armorySettings() }), container);
    await flush();
    await flush();
    expect(notify).toBeTypeOf("function");
    await act(async () => notify?.("error"));
    expect(container.querySelector('[data-testid="armory-sync-status"]')?.textContent).toContain("Errore");
    await act(async () => initial.resolve("offline"));
    expect(container.querySelector('[data-testid="armory-sync-status"]')?.textContent).toContain("Errore");
  });

  it("reloads a card's thumbnail when the image is replaced under the same id", async () => {
    const urls = ["data:image/png;base64,b2xk", "data:image/png;base64,bmV3"];
    const getThumbnail = vi.fn().mockImplementation(async () => urls.shift() ?? null);

    const image: QuickArmoryEntry = { id: "same", timestamp: 1, type: "image", preview: "", isPinned: false, mediaRevision: 1 };
    await act(() => {
      render(h(QuickArmoryCard, { entry: image, offset: 0, getThumbnail }), container);
    });
    await flush();
    expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,b2xk");
    // Sync replaced the image: new media revision, same id.
    await act(() => {
      render(h(QuickArmoryCard, { entry: { ...image, mediaRevision: 2 }, offset: 0, getThumbnail }), container);
    });
    await flush();
    expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,bmV3");
    expect(getThumbnail).toHaveBeenCalledTimes(2);
  });
  it("loads source-app icons through the desktop Armory client", async () => {
    const sourceApp = { name: "Editor", executable: "C:\\Apps\\editor.exe", windowTitle: "draft.txt" };
    const sourceSession: QuickArmorySession = {
      ...session,
      entries: [{ id: "source", timestamp: 1, type: "text", preview: "Saluti", isPinned: false, sourceApp }],
      selectedId: "source",
    };
    const desktop = {
      getArmorySession: vi.fn().mockResolvedValue(sourceSession),
      getSharedSettings: vi.fn().mockResolvedValue(armorySettings()),
      getAppIcon: vi.fn().mockResolvedValue(imageUrl),
      getLinkPreview: vi.fn().mockResolvedValue(null),
      getSyncStatus: vi.fn().mockResolvedValue("live"),
      onSyncStatusChanged: vi.fn().mockReturnValue(vi.fn()),
      onHistoryInvalidated: vi.fn().mockReturnValue(vi.fn()),
      onQuickArmoryInvalidated: vi.fn().mockReturnValue(vi.fn()),
      onSettingsInvalidated: vi.fn().mockReturnValue(vi.fn()),
      onLockStateChanged: vi.fn().mockReturnValue(vi.fn()),
      getOverlayState: vi.fn().mockResolvedValue({ surface: "quick-armory", visible: true, target: null, pasteWarmup: null }),
      onOverlayStateChanged: vi.fn().mockReturnValue(vi.fn()),
      hideArmory: vi.fn(),
      paste: vi.fn(),
    };
    const client = createElectronArmoryClient(desktop as unknown as ClipboardDesktopApi);
    render(h(DesktopArmoryShell, { client, getSettings: async () => armorySettings() }), container);
    await flush(); await flush(); await flush();
    expect(desktop.getAppIcon).toHaveBeenCalledWith(sourceApp.executable);
    expect(container.querySelector('[data-position="center"] .quick-armory-card__type img')?.getAttribute("src")).toBe(imageUrl);
  });

  it("deduplicates link previews per session and clears them on shared setting invalidation", async () => {
    let invalidateSettings:
      | Parameters<ClipboardDesktopApi["onSettingsInvalidated"]>[0]
      | undefined;
    const desktop = {
      getLinkPreview: vi.fn(async () => ({
        url: "https://example.org/",
        title: "Example preview",
      })),
      onHistoryInvalidated: vi.fn(() => vi.fn()),
      onQuickArmoryInvalidated: vi.fn(() => vi.fn()),
      onSettingsInvalidated: vi.fn((listener: NonNullable<typeof invalidateSettings>) => {
        invalidateSettings = listener;
        return vi.fn();
      }),
    };
    const client = createElectronArmoryClient(desktop as unknown as ClipboardDesktopApi);
    const changed = vi.fn();
    const unsubscribe = client.onSessionChanged(changed);
    const first = client.getLinkPreview("link");
    expect(client.getLinkPreview("link")).toBe(first);
    await first;
    expect(desktop.getLinkPreview).toHaveBeenCalledTimes(1);

    invalidateSettings?.({ type: "settings-invalidated", namespace: "shared" });
    expect(changed).toHaveBeenCalledTimes(1);
    await client.getLinkPreview("link");
    expect(desktop.getLinkPreview).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
