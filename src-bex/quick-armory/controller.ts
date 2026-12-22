import { h, render } from "preact";
import type { HistoryDateDisplay } from "../../src/shared/history-date";
import type { HistoryPayload } from "../../src/shared/history-repository";
import type { LinkPreview } from "../../src/shared/link-preview";
import {
  getSessionDefaultIndex,
  resolveRefreshedSelection,
  type QuickArmoryEntry,
  type QuickArmorySession,
} from "../../src/shared/quick-armory";
import type { ArmorySize } from "../../src/shared/types";
import { isTextInputElement } from "../tooltip/targeting";
import { QuickArmoryApp, type ArmoryFeedback } from "./App";
import {
  quickArmoryClient,
  type QuickArmoryClient,
} from "./client";
import {
  copyPayload,
  insertTextIntoTarget,
  pasteImageIntoTarget,
  type ClipboardPayload,
  type ImagePasteResult,
} from "./target-actions";
import { generateQuickArmoryCSS } from "./styles";

export const QUICK_ARMORY_HOST_ID = "clipboard-manager-quick-armory-host";

const QUICK_ARMORY_ROOT_ID = "preact-quick-armory-root";
const QUICK_ARMORY_STYLE_ID = "clipboard-manager-quick-armory-style";

type QuickArmoryControllerClient = Pick<
  QuickArmoryClient,
  "getPayload" | "getSession" | "subscribe" | "unsubscribe"
> &
  Partial<Pick<QuickArmoryClient, "getThumbnail" | "getLinkPreview">>;

export interface QuickArmoryTargetActions {
  insertTextIntoTarget(target: HTMLElement | null, content: string): boolean;
  pasteImageIntoTarget(
    target: HTMLElement | null,
    imageData: string,
  ): Promise<ImagePasteResult>;
  copyPayload(payload: ClipboardPayload): Promise<boolean>;
}

export interface QuickArmoryDisplaySettings {
  themeName: string;
  size: ArmorySize;
  dateDisplay: HistoryDateDisplay;
  linkPreviews: boolean;
  colorCategory?: boolean;
}

export interface QuickArmoryControllerOptions {
  client?: QuickArmoryControllerClient;
  hideTooltip(): void;
  getSettings(): QuickArmoryDisplaySettings;
  showNotification(message: string, kind?: "success" | "error" | "info"): void;
  actions?: QuickArmoryTargetActions;
}

type ControllerPhase = "closed" | "opening" | "open";

/** Owns the isolated Armory host and its short-lived, safe session state. */
export class QuickArmoryController {
  private readonly client: QuickArmoryControllerClient;
  private readonly hideTooltip: () => void;
  private readonly getSettings: () => QuickArmoryDisplaySettings;
  private readonly getThumbnail: (id: string) => Promise<string | null>;
  private readonly getLinkPreview: (id: string) => Promise<LinkPreview | null>;
  private readonly showNotification: (message: string, kind?: "success" | "error" | "info") => void;
  private readonly actions: QuickArmoryTargetActions;
  private outsidePointerHandler: ((event: PointerEvent) => void) | null = null;

  private phase: ControllerPhase = "closed";
  private host: HTMLElement | null = null;
  private root: HTMLElement | null = null;
  private session: QuickArmorySession | null = null;
  private selectedIndex = -1;
  private target: HTMLElement | null = null;
  private generation = 0;
  private subscribed = false;
  private requestedOpen = false;
  private refreshQueued = false;
  private refreshRequest = 0;
  private lifecycleQueue: Promise<void> = Promise.resolve();

  constructor(options: QuickArmoryControllerOptions) {
    this.client = options.client ?? quickArmoryClient;
    this.hideTooltip = options.hideTooltip;
    this.getSettings = options.getSettings;
    this.getThumbnail = (id) => this.client.getThumbnail?.(id) ?? Promise.resolve(null);
    this.getLinkPreview = (id) => this.client.getLinkPreview?.(id) ?? Promise.resolve(null);
    this.showNotification = options.showNotification;
    this.actions = options.actions ?? {
      insertTextIntoTarget,
      pasteImageIntoTarget,
      copyPayload,
    };
  }

  isOpen(): boolean {
    return this.requestedOpen;
  }

  refreshSettings(): void {
    const style = this.host?.shadowRoot?.getElementById(QUICK_ARMORY_STYLE_ID);
    if (style) style.textContent = generateQuickArmoryCSS(this.getSettings().themeName);
    this.renderApp();
  }

  toggle(target: HTMLElement | null): Promise<void> {
    if (this.requestedOpen) return this.requestClose();

    this.requestedOpen = true;
    return this.enqueue(() => this.open(target));
  }

  close(): Promise<void> {
    return this.requestClose();
  }

  async refresh(): Promise<void> {
    if (!this.requestedOpen) return;
    if (this.phase !== "open") {
      this.refreshQueued = true;
      return;
    }

    const refreshGeneration = this.generation;
    const request = ++this.refreshRequest;
    try {
      const response = await this.client.getSession();
      if (
        request !== this.refreshRequest ||
        !this.isCurrentOpen(refreshGeneration) ||
        !response.success ||
        !response.session
      ) {
        return;
      }

      const previousId = this.session?.entries[this.selectedIndex]?.id;
      const previousIndex = this.selectedIndex;
      this.session = response.session;
      this.selectedIndex = resolveRefreshedSelection(
        response.session,
        previousId,
        previousIndex,
      );
      this.renderApp();
    } catch {
      if (request === this.refreshRequest && this.isCurrentOpen(refreshGeneration))
        this.showNotification("Impossibile aggiornare Quick Armory.", "error");
    }
  }

  private async open(target: HTMLElement | null): Promise<void> {
    if (!this.requestedOpen) return;
    const openingGeneration = ++this.generation;
    this.phase = "opening";
    this.target = target;

    // Tooltip owns a capture-phase keyboard listener, so close it before mount.
    this.hideTooltip();

    try {
      const response = await this.client.subscribe();
      if (!this.isCurrentOpening(openingGeneration)) {
        await this.unsubscribeAfterAbandonedOpen();
        return;
      }

      if (!response.success || !response.session) {
        this.phase = "closed";
        this.session = null;
        this.selectedIndex = -1;
        this.target = null;
        this.requestedOpen = false;
        this.refreshQueued = false;
        this.refreshRequest += 1;
        await this.unsubscribeAfterAbandonedOpen();
        this.showNotification(response.error || "Quick Armory non disponibile.", "error");
        return;
      }

      this.subscribed = true;
      this.session = response.session;
      this.selectedIndex = getSessionDefaultIndex(response.session);
      this.mount();
      this.phase = "open";
      if (this.refreshQueued) {
        this.refreshQueued = false;
        void this.refresh();
      }
    } catch {
      if (openingGeneration !== this.generation) {
        await this.unsubscribeAfterAbandonedOpen();
        return;
      }
      this.phase = "closed";
      this.session = null;
      this.selectedIndex = -1;
      this.target = null;
      this.requestedOpen = false;
      this.refreshQueued = false;
      this.refreshRequest += 1;
      await this.unsubscribeAfterAbandonedOpen();
      this.showNotification("Quick Armory non disponibile.", "error");
    }
  }

  private async unsubscribeAfterAbandonedOpen(): Promise<void> {
    try {
      await this.client.unsubscribe();
    } catch {
      // A failed subscription may still have reached the background listener.
    }
  }

  private requestClose(): Promise<void> {
    const hasActiveLifecycle =
      this.requestedOpen || this.phase !== "closed" || this.subscribed;
    if (!hasActiveLifecycle) return Promise.resolve();

    this.requestedOpen = false;
    this.refreshQueued = false;
    this.refreshRequest += 1;
    this.generation += 1;
    return this.enqueue(() => this.closeInternal());
  }

  private async closeInternal(): Promise<void> {
    this.phase = "closed";
    this.unmount();
    this.session = null;
    this.selectedIndex = -1;
    this.target = null;

    if (!this.subscribed) return;
    this.subscribed = false;
    try {
      await this.client.unsubscribe();
    } catch {
      // Local cleanup still prevents page-side capture and stale UI.
    }
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.lifecycleQueue.then(operation, operation);
    this.lifecycleQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private mount(): void {
    document.getElementById(QUICK_ARMORY_HOST_ID)?.remove();

    const host = document.createElement("div");
    host.id = QUICK_ARMORY_HOST_ID;
    host.setAttribute("data-clipboard-manager", "quick-armory-host");
    host.style.setProperty("all", "initial");
    host.style.setProperty("position", "fixed", "important");
    host.style.setProperty("bottom", "20px", "important");
    host.style.setProperty("left", "50%", "important");
    host.style.setProperty("transform", "translateX(-50%)", "important");
    host.style.setProperty("z-index", "2147483647", "important");
    host.style.setProperty("pointer-events", "auto", "important");
    document.documentElement.appendChild(host);

    const shadowRoot = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.id = QUICK_ARMORY_STYLE_ID;
    style.textContent = generateQuickArmoryCSS(this.getSettings().themeName);
    shadowRoot.appendChild(style);

    const root = document.createElement("div");
    root.id = QUICK_ARMORY_ROOT_ID;
    shadowRoot.appendChild(root);
    this.host = host;
    this.root = root;
    this.renderApp();
    this.outsidePointerHandler = (event) => {
      if (event.composedPath().includes(host)) return;
      void this.close();
    };
    document.addEventListener("pointerdown", this.outsidePointerHandler, true);
  }

  private unmount(): void {
    if (this.outsidePointerHandler) {
      document.removeEventListener("pointerdown", this.outsidePointerHandler, true);
      this.outsidePointerHandler = null;
    }
    if (this.root) render(null, this.root);
    this.host?.remove();
    this.host = null;
    this.root = null;
  }

  private renderApp(): void {
    if (!this.root || !this.session) return;
    const renderedGeneration = this.generation;
    const settings = this.getSettings();

    render(
      h(QuickArmoryApp, {
        session: this.session,
        selectedIndex: this.selectedIndex,
        size: settings.size,
        dateDisplay: settings.dateDisplay,
        colorCategory: settings.colorCategory,
        getThumbnail: this.getThumbnail,
        getLinkPreview: this.getLinkPreview,
        onSelectIndex: (index) => {
          if (!this.session) return;
          this.selectedIndex = resolveRefreshedSelection(
            this.session,
            this.session.entries[index]?.id,
            index,
          );
          this.renderApp();
        },
        onConfirm: (entry) => this.confirm(entry, renderedGeneration),
        onClose: () => {
          void this.close();
        },
      }),
      this.root,
    );
  }

  private async confirm(
    entry: QuickArmoryEntry,
    confirmationGeneration: number,
  ): Promise<ArmoryFeedback | void> {
    if (!this.isCurrentOpen(confirmationGeneration)) return;
    const response = await this.client.getPayload(entry.id);
    if (!response.success || !response.payload) {
      return { kind: "error", message: response.error || "Clip non disponibile." };
    }
    const payload: HistoryPayload = response.payload;
    if (!this.isCurrentOpen(confirmationGeneration)) return;

    const target = this.target;
    if (!target || !target.isConnected || !isTextInputElement(target)) {
      await this.copyWhenTargetUnavailable(payload, confirmationGeneration);
      if (this.isCurrentOpen(confirmationGeneration)) await this.close();
      return;
    }

    if (payload.type === "image") {
      const result = await this.actions.pasteImageIntoTarget(target, payload.content);
      if (!this.isCurrentOpen(confirmationGeneration)) return;
      if (result === "inserted") this.showNotification("Inserito", "success");
      else if (result === "copied")
        this.showNotification("Questo campo non accetta immagini: immagine copiata, incollala con Ctrl+V.");
      else this.showNotification("Impossibile incollare o copiare l'immagine. Riprova.");
    } else {
      const inserted = this.actions.insertTextIntoTarget(target, payload.content);
      if (!this.isCurrentOpen(confirmationGeneration)) return;
      if (inserted) this.showNotification("Inserito", "success");
      else await this.copyWhenTargetUnavailable(payload, confirmationGeneration);
    }
    if (this.isCurrentOpen(confirmationGeneration)) await this.close();
  }

  private async copyWhenTargetUnavailable(
    payload: ClipboardPayload,
    confirmationGeneration: number,
  ): Promise<void> {
    const copied = await this.actions.copyPayload(payload);
    if (!this.isCurrentOpen(confirmationGeneration)) return;
    this.showNotification(
      copied
        ? "La destinazione non è più modificabile. Clip copiata negli appunti."
        : "Impossibile copiare negli appunti.",
    );
  }

  private isCurrentOpening(generation: number): boolean {
    return (
      generation === this.generation &&
      this.requestedOpen &&
      this.phase === "opening"
    );
  }

  private isCurrentOpen(generation: number): boolean {
    return (
      generation === this.generation &&
      this.requestedOpen &&
      this.phase === "open"
    );
  }
}
