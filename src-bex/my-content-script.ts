// Content Script for ClipBoard Manager
// This runs in the context of web pages

import { render, h } from "preact";
import { IconAnchor, IconPin, IconPinFilled, IconRefresh, IconX } from "@tabler/icons-preact";
import HistoryPanel from "./history-panel/HistoryPanel";
import type {
  ActionOutcome,
  HistoryActions,
  TooltipItem,
} from "./history-panel/actions";
import {
  createBexSurfaceClient,
  unsubscribeBexTooltipHistory,
} from "./tooltip/bex-surface-client";
import { loadTooltipPayloadContent } from "./tooltip/loadItems";
import { resolveMultiPasteText } from "../src/shared/multi-paste";
import { InputIconManager } from "./tooltip/inputIconManager";
import { findActiveTextInput, isTextInputElement } from "./tooltip/targeting";
import { createSnippetExpansionController } from "./snippet-expansion";
import { QuickArmoryController } from "./quick-armory/controller";
import {
  copyPayload,
  insertTextIntoTarget,
  pasteImageIntoTarget,
  IMAGE_NOT_INSERTABLE,
} from "./quick-armory/target-actions";
import {
  getRestorableInput,
  restoreInputFocus,
} from "./tooltip/focusLifecycle";
import {
  createDefaultUserSettings,
  normalizeUserSettings,
} from "../src/shared/data-contracts";
import type {
  ClipboardItem as ClipboardHistoryItem,
  UserSettings,
} from "../src/shared/types";
import {
  sanitizeLinkPageHints,
  type LinkPagePreviewHints,
} from "../src/shared/link-preview";
import { CLIPBOARD_MESSAGES } from "../src/shared/clipboard-messages";
import { captureDocumentSourceContext } from "../src/shared/source-context";
import {
  captureExplicitCopyText,
  captureObservedText,
  selectExplicitCopySupplementalTypes,
  type TextCaptureState,
} from "./copy-capture";
import { generateTooltipCSS } from "./tooltip/styles";
import { resolveTheme, THEME_SCALE } from "../src/themes";
import type { HistoryViewDensity } from "./tooltip/density";

type TooltipOpenOrigin = "auto-focus" | "explicit";

type ClipboardWithChangeEvent = Clipboard & {
  addEventListener?: (type: "clipboardchange", listener: () => void) => void;
};

// Category detection is now handled by the shared category-engine.ts

// Convert blob to base64
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      resolve(result);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function createImageClipboardItem(
  content: string,
  sourceContext: ClipboardHistoryItem["sourceContext"],
): ClipboardHistoryItem {
  return {
    id: Math.random().toString(36).substring(2, 15),
    timestamp: Date.now(),
    type: "image",
    content,
    isPinned: false,
    source: "extension",
    sourceContext,
    searchableText: "image",
  };
}

function captureLinkPageHints(): LinkPagePreviewHints | null {
  const getMeta = (selector: string) =>
    document.querySelector<HTMLMetaElement>(selector)?.content;
  const resolveUrl = (value: string | undefined) => {
    if (!value) return undefined;
    try {
      return new URL(value, document.baseURI).href;
    } catch {
      return undefined;
    }
  };
  const canonical = document.querySelector<HTMLLinkElement>(
    'link[rel~="canonical"]',
  );
  const icon = Array.from(
    document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'),
  ).find((link) => link.href);
  return sanitizeLinkPageHints({
    pageUrl: window.location.href,
    canonicalUrl: canonical?.href,
    ogUrl: resolveUrl(getMeta('meta[property="og:url"]')),
    title:
      getMeta('meta[property="og:title"]') ||
      getMeta('meta[name="twitter:title"]') ||
      document.title,
    siteName: getMeta('meta[property="og:site_name"]'),
    imageUrl: resolveUrl(
      getMeta('meta[property="og:image"]') ||
        getMeta('meta[property="og:image:secure_url"]') ||
        getMeta('meta[name="twitter:image"]') ||
        getMeta('meta[name="twitter:image:src"]'),
    ),
    iconUrl: icon?.href,
  });
}

function sendCapturedItem(item: ClipboardHistoryItem): void {
  const pageHints = item.type === "link" ? captureLinkPageHints() : null;
  const data = item.type === "link" ? { item, pageHints } : item;
  chrome.runtime.sendMessage({ type: CLIPBOARD_MESSAGES.add, data });
}

// Tooltip implementation
const TOOLTIP_HOST_ID = "clipboard-manager-tooltip-host";
const TOOLTIP_ELEMENT_ID = "clipboard-manager-tooltip";
const TOOLTIP_ROOT_ID = "preact-tooltip-root";
const TOOLTIP_STYLE_ID = "clipboard-manager-tooltip-style";

let tooltipHost: HTMLElement | null = null;
let tooltipShadowRoot: ShadowRoot | null = null;
let tooltipElement: HTMLElement | null = null;
let tooltipStyleElement: HTMLStyleElement | null = null;
let preactRoot: HTMLElement | null = null;
const tooltipSurfaceClient = createBexSurfaceClient();
let currentInput: HTMLElement | null = null;
let lastFocusedInput: HTMLElement | null = null;
let tooltipAutoOpenTimeout: number | null = null;
let suppressAutoOpenForFocusTarget: HTMLElement | null = null;
let currentTooltipOpenOrigin: TooltipOpenOrigin = "explicit";
let externalSearchQuery = "";
let tooltipQueryTarget: HTMLElement | null = null;

function readTooltipTargetText(target: HTMLElement): string {
  const tagName = target.tagName.toLowerCase();
  if (
    (tagName === "input" || tagName === "textarea") &&
    "value" in target
  ) {
    return String((target as HTMLInputElement | HTMLTextAreaElement).value);
  }
  return target.textContent || "";
}

function handleTooltipTargetInput(): void {
  if (
    currentTooltipOpenOrigin !== "auto-focus" ||
    !tooltipQueryTarget ||
    tooltipQueryTarget !== currentInput
  ) {
    return;
  }
  externalSearchQuery = readTooltipTargetText(tooltipQueryTarget);
  renderTooltipContent();
}

function detachTooltipQueryBridge(): void {
  tooltipQueryTarget?.removeEventListener("input", handleTooltipTargetInput);
  tooltipQueryTarget = null;
}

function getLastFocusedInput() {
  if (
    lastFocusedInput &&
    document.contains(lastFocusedInput) &&
    isTextInputElement(lastFocusedInput)
  ) {
    return lastFocusedInput;
  }
  lastFocusedInput = null;
  return null;
}

// Always-on-top mode: when true, click-outside and ESC are ignored until mode is toggled off
let isAlwaysOnTop = false;
const DEFAULT_TOOLTIP_SIZE = { width: 520, height: 520 };
function setAlwaysOnTop(value: boolean) {
  isAlwaysOnTop = value;
  if (!tooltipElement) return;
  const pinBtn = tooltipElement.querySelector(".pin-btn");
  if (!pinBtn) return;
  const label = value
    ? "Disattiva il primo piano"
    : "Mantieni sempre in primo piano";
  pinBtn.classList.toggle("pinned", value);
  pinBtn.setAttribute("aria-pressed", String(value));
  pinBtn.setAttribute("title", label);
  pinBtn.setAttribute("aria-label", label);
  pinBtn.innerHTML = tooltipHeaderIcon(value ? "pin-filled" : "pin");
}
function setTooltipDockButton(button: Element | null, docked: boolean) {
  if (!button) return;
  const label = docked ? "Sgancia dalla finestra" : "Aggancia al campo";
  button.classList.toggle("docked", docked);
  button.setAttribute("aria-pressed", String(docked));
  button.setAttribute("title", label);
  button.setAttribute("aria-label", label);
}

// Tooltip state helpers
function saveTooltipState(
  size?: { width: number; height: number },
  offset?: { x: number; y: number },
  docked?: boolean,
) {
  try {
    chrome.storage.sync.get("settings", (result: any) => {
      const current = result.settings || {};
      const updates: any = {};
      if (size) {
        current.tooltipSize = size;
        updates.tooltipSize = size;
      }
      if (offset) {
        current.tooltipOffset = offset;
        updates.tooltipOffset = offset;
      }
      if (docked !== undefined) {
        updates.tooltipDocked = docked;
      }
      chrome.storage.sync.set({ settings: { ...current, ...updates } });
    });
  } catch {}
}

function saveTooltipDensity(density: HistoryViewDensity) {
  const previous = settings;
  settings = normalizeUserSettings(
    { ...settings, tooltipDensity: density },
    settings,
  );
  renderTooltipContent();

  const revert = () => {
    if (settings.tooltipDensity !== density) return;
    settings = previous;
    renderTooltipContent();
    showNotification("Impossibile salvare la vista. Riprova.", "error");
  };
  try {
    chrome.storage.sync.get("settings", (result: { settings?: unknown }) => {
      if (chrome.runtime.lastError) {
        revert();
        return;
      }
      const current = normalizeUserSettings(result.settings || {}, settings);
      const next = normalizeUserSettings(
        { ...current, tooltipDensity: density },
        settings,
      );
      chrome.storage.sync.set({ settings: next }, () => {
        if (chrome.runtime.lastError) {
          revert();
        } else if (settings.tooltipDensity === density) {
          settings = next;
          const toggle = tooltipElement?.querySelector<HTMLElement>(
            ".history-density-toggle",
          );
          if (toggle && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
            toggle.animate(
              [{ transform: "scale(1)", opacity: 1 }, { transform: "scale(1.08)", opacity: 0.75 }, { transform: "scale(1)", opacity: 1 }],
              { duration: parseFloat(THEME_SCALE["--cb-motion-slow"]), easing: THEME_SCALE["--cb-ease-spring"] },
            );
          }
        }
      });
    });
  } catch {
    revert();
  }
}

function enableLinkPreviews(): Promise<void> {
  if (settings.linkPreviews) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    chrome.storage.sync.get("settings", (result: { settings?: unknown }) => {
      if (chrome.runtime.lastError) {
        reject(new Error("Unable to read shared settings"));
        return;
      }
      const current = normalizeUserSettings(result.settings || {}, settings);
      const next = normalizeUserSettings(
        { ...current, linkPreviews: true },
        settings,
      );
      chrome.storage.sync.set({ settings: next }, () => {
        if (chrome.runtime.lastError) {
          reject(new Error("Unable to save shared settings"));
          return;
        }
        settings = next;
        renderTooltipContent();
        resolve();
      });
    });
  });
}

function setupTooltipDrag(tooltip: HTMLElement) {
  const header = tooltip.querySelector(
    ".clipboard-tooltip-header",
  ) as HTMLElement;
  if (!header) return;

  let isDragging = false;
  let startX = 0;
  let startY = 0;
  let initialLeft = 0;
  let initialTop = 0;

  header.addEventListener("mousedown", (e) => {
    isDragging = true;
    startX = e.clientX;
    startY = e.clientY;
    const rect = tooltip.getBoundingClientRect();
    initialLeft = rect.left;
    initialTop = rect.top;
    tooltip.style.position = "fixed";
    tooltip.style.transform = "none";
    e.preventDefault();
  });

  document.addEventListener("mousemove", (e) => {
    if (!isDragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    const newLeft = Math.max(
      0,
      Math.min(window.innerWidth - tooltip.offsetWidth, initialLeft + dx),
    );
    const newTop = Math.max(
      0,
      Math.min(window.innerHeight - tooltip.offsetHeight, initialTop + dy),
    );
    tooltip.style.left = `${newLeft}px`;
    tooltip.style.top = `${newTop}px`;
  });

  document.addEventListener("mouseup", () => {
    if (!isDragging) return;
    isDragging = false;
    const rect = tooltip.getBoundingClientRect();
    settings.tooltipDocked = false;
    settings.tooltipOffset = { x: rect.left, y: rect.top };
    const dockBtn = tooltip.querySelector(".dock-btn");
    if (dockBtn) dockBtn.classList.remove("docked");
    saveTooltipState(undefined, { x: rect.left, y: rect.top }, false);
  });
}

function setupTooltipResize(tooltip: HTMLElement) {
  const handle = tooltip.querySelector(".resize-handle") as HTMLElement;
  if (!handle) return;

  let isResizing = false;
  let startX = 0;
  let startY = 0;
  let startWidth = 0;
  let startHeight = 0;

  handle.addEventListener("mousedown", (e) => {
    isResizing = true;
    startX = e.clientX;
    startY = e.clientY;
    startWidth = tooltip.offsetWidth;
    startHeight = tooltip.offsetHeight;
    e.preventDefault();
    e.stopPropagation();
  });

  document.addEventListener("mousemove", (e) => {
    if (!isResizing) return;
    const newWidth = Math.max(
      200,
      Math.min(window.innerWidth - 40, startWidth + e.clientX - startX),
    );
    const newHeight = Math.max(
      150,
      Math.min(window.innerHeight - 40, startHeight + e.clientY - startY),
    );
    tooltip.style.width = `${newWidth}px`;
    tooltip.style.height = `${newHeight}px`;
  });

  document.addEventListener("mouseup", () => {
    if (!isResizing) return;
    isResizing = false;
    const rect = tooltip.getBoundingClientRect();
    saveTooltipState(
      { width: tooltip.offsetWidth, height: tooltip.offsetHeight },
      { x: rect.left, y: rect.top },
    );
  });
}

function tooltipHeaderIcon(
  name: "dock" | "pin" | "pin-filled" | "reset" | "close",
): string {
  const icons = {
    dock: IconAnchor,
    pin: IconPin,
    "pin-filled": IconPinFilled,
    reset: IconRefresh,
    close: IconX,
  };
  const iconRoot = document.createElement("span");
  render(
    h(icons[name], { "aria-hidden": true, size: 16, stroke: 1.75 }),
    iconRoot,
  );
  return iconRoot.innerHTML;
}

// Create tooltip element
function createTooltip() {
  if (
    tooltipHost?.isConnected &&
    tooltipShadowRoot &&
    tooltipElement &&
    preactRoot
  ) {
    return tooltipElement;
  }

  tooltipHost = document.getElementById(TOOLTIP_HOST_ID);
  if (!tooltipHost) {
    tooltipHost = document.createElement("div");
    tooltipHost.id = TOOLTIP_HOST_ID;
    tooltipHost.setAttribute("data-clipboard-manager", "tooltip-host");
    tooltipHost.style.setProperty("all", "initial", "important");
    document.documentElement.appendChild(tooltipHost);
  }

  tooltipShadowRoot =
    tooltipHost.shadowRoot ?? tooltipHost.attachShadow({ mode: "open" });

  tooltipElement = tooltipShadowRoot.getElementById(TOOLTIP_ELEMENT_ID);
  if (!tooltipElement) {
    tooltipElement = document.createElement("div");
    tooltipElement.id = TOOLTIP_ELEMENT_ID;
    tooltipShadowRoot.appendChild(tooltipElement);
  }

  tooltipElement.setAttribute("role", "dialog");
  tooltipElement.setAttribute("aria-modal", "false");
  tooltipElement.setAttribute(
    "aria-labelledby",
    "clipboard-manager-tooltip-title",
  );

  tooltipElement.innerHTML = `
    <div class="clipboard-tooltip-header">
      <span id="clipboard-manager-tooltip-title">Cronologia appunti</span>
      <div class="header-actions">
        <button class="dock-btn" type="button" title="Aggancia al campo" aria-label="Aggancia al campo" aria-pressed="${settings.tooltipDocked !== false}">${tooltipHeaderIcon("dock")}</button>
        <button class="pin-btn" type="button" title="Mantieni sempre in primo piano" aria-label="Mantieni sempre in primo piano" aria-pressed="${isAlwaysOnTop}">${tooltipHeaderIcon(isAlwaysOnTop ? "pin-filled" : "pin")}</button>
        <button class="reset-btn" type="button" title="Ripristina posizione e dimensioni" aria-label="Ripristina posizione e dimensioni">${tooltipHeaderIcon("reset")}</button>
        <button class="close-btn" type="button" title="Chiudi" aria-label="Chiudi">${tooltipHeaderIcon("close")}</button>
      </div>
    </div>
    <div class="clipboard-tooltip-body">
      <div class="clipboard-tooltip-content" id="${TOOLTIP_ROOT_ID}"></div>
    </div>
    <div class="resize-handle" title="Ridimensiona"></div>
  `;

  tooltipStyleElement = tooltipShadowRoot.getElementById(
    TOOLTIP_STYLE_ID,
  ) as HTMLStyleElement | null;
  if (!tooltipStyleElement) {
    tooltipStyleElement = document.createElement("style");
    tooltipStyleElement.id = TOOLTIP_STYLE_ID;
    tooltipShadowRoot.prepend(tooltipStyleElement);
  }
  tooltipStyleElement.textContent = generateTooltipCSS(
    settings.themeName || "midnight",
  );

  preactRoot = tooltipShadowRoot.getElementById(TOOLTIP_ROOT_ID);

  // Add event listeners

  const closeBtn = tooltipElement.querySelector(".close-btn");
  if (closeBtn) {
    closeBtn.addEventListener("click", hideTooltipAndRestoreFocus);
  }

  const resetBtn = tooltipElement.querySelector(".reset-btn");
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      saveTooltipState(DEFAULT_TOOLTIP_SIZE, { x: 0, y: 0 }, true);
      settings.tooltipDocked = true;
      settings.tooltipOffset = { x: 0, y: 0 };
      if (tooltipElement) {
        tooltipElement.style.width = `${DEFAULT_TOOLTIP_SIZE.width}px`;
        tooltipElement.style.height = `${DEFAULT_TOOLTIP_SIZE.height}px`;
        setTooltipDockButton(tooltipElement.querySelector(".dock-btn"), true);
        positionTooltip(
          tooltipElement,
          currentInput,
          settings.tooltipPosition || "below-input",
          DEFAULT_TOOLTIP_SIZE,
          { x: 0, y: 0 },
        );
      }
    });
  }

  const dockBtn = tooltipElement.querySelector(".dock-btn");
  if (dockBtn) {
    setTooltipDockButton(dockBtn, settings.tooltipDocked !== false);
    dockBtn.addEventListener("click", () => {
      const isDocked = dockBtn.classList.contains("docked");
      if (isDocked) {
        setTooltipDockButton(dockBtn, false);
        settings.tooltipDocked = false;
        if (tooltipElement) {
          const rect = tooltipElement.getBoundingClientRect();
          settings.tooltipOffset = { x: rect.left, y: rect.top };
          tooltipElement.style.position = "fixed";
          tooltipElement.style.left = `${rect.left}px`;
          tooltipElement.style.top = `${rect.top}px`;
          tooltipElement.style.bottom = "auto";
          tooltipElement.style.right = "auto";
          tooltipElement.style.transform = "none";
          saveTooltipState(undefined, { x: rect.left, y: rect.top }, false);
        }
      } else {
        setTooltipDockButton(dockBtn, true);
        settings.tooltipDocked = true;
        settings.tooltipOffset = { x: 0, y: 0 };
        saveTooltipState(undefined, { x: 0, y: 0 }, true);
        if (tooltipElement && currentInput) {
          positionTooltip(
            tooltipElement,
            currentInput,
            settings.tooltipPosition || "below-input",
            undefined,
            { x: 0, y: 0 },
          );
        }
      }
    });
  }

  const pinBtn = tooltipElement.querySelector(".pin-btn");
  if (pinBtn) {
    setAlwaysOnTop(isAlwaysOnTop);
    pinBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      setAlwaysOnTop(!isAlwaysOnTop);
    });
  }

  // Hide on click outside (skipped when in always-on-top mode)
  document.addEventListener("click", (e) => {
    if (isAlwaysOnTop) return;
    const eventPath = e.composedPath();
    if (
      tooltipElement &&
      tooltipHost &&
      !eventPath.includes(tooltipHost) &&
      !currentInput?.contains(e.target as Node)
    ) {
      hideTooltip();
    }
  });

  // Hide on escape key (in always-on-top mode, first press exits the mode, second press closes)
  document.addEventListener("keydown", (e) => {
    if (
      (e as KeyboardEvent).key === "Escape" &&
      tooltipElement &&
      tooltipElement.style.display !== "none"
    ) {
      if (isAlwaysOnTop) {
        setAlwaysOnTop(false);
        return;
      }
      hideTooltipAndRestoreFocus();
    }
  });

  setupTooltipDrag(tooltipElement);
  setupTooltipResize(tooltipElement);

  return tooltipElement;
}

function renderTooltipContent() {
  if (!tooltipElement || !preactRoot) return;

  render(
    h(HistoryPanel, {
      client: tooltipSurfaceClient,
      actions: tooltipHistoryActions,
      density: settings.tooltipDensity,
      multiPasteSeparator: settings.multiPasteSeparator,
      onDensityChange: saveTooltipDensity,
      categoryRules: settings.categoryRules,
      colorCategory: settings.colorCategory,
      dateDisplay: {
        format: settings.dateFormat,
        showAbsoluteInDetail: settings.showAbsoluteDateInDetail,
      },
      linkPreviewsEnabled: settings.linkPreviews,
      onEnableLinkPreviews: enableLinkPreviews,
      autoFocusSearch: currentTooltipOpenOrigin === "explicit",
      externalSearchQuery:
        currentTooltipOpenOrigin === "auto-focus" ? externalSearchQuery : undefined,
    }),
    preactRoot,
  );
}

// Show tooltip with clipboard items
function showTooltip(
  input: HTMLElement | null,
  mode: "paste" | "copy" = "paste",
  openOrigin: TooltipOpenOrigin = "explicit",
) {
  if (mode === "paste" && (!input || !isTextInputElement(input))) return;
  detachTooltipQueryBridge();
  currentInput = input;
  currentTooltipOpenOrigin = openOrigin;
  externalSearchQuery =
    openOrigin === "auto-focus" && input ? readTooltipTargetText(input) : "";
  if (openOrigin === "auto-focus" && input) {
    tooltipQueryTarget = input;
    tooltipQueryTarget.addEventListener("input", handleTooltipTargetInput);
  }
  if (input) {
    lastFocusedInput = input;
  }
  currentTooltipMode = mode;
  const tooltip = createTooltip();

  const dockBtn = tooltip.querySelector(".dock-btn");
  const isDocked = settings.tooltipDocked !== false;
  if (dockBtn) {
    if (isDocked) {
      dockBtn.classList.add("docked");
    } else {
      dockBtn.classList.remove("docked");
    }
  }

  const size = settings.tooltipSize || DEFAULT_TOOLTIP_SIZE;
  const offset = settings.tooltipOffset || { x: 0, y: 0 };
  positionTooltip(
    tooltip,
    input,
    settings.tooltipPosition || "below-input",
    size,
    offset,
  );
  tooltip.style.display = "flex";
  tooltip.style.flexDirection = "column";

  renderTooltipContent();
}

function cancelPendingTooltipAutoOpen() {
  if (tooltipAutoOpenTimeout === null) return;
  window.clearTimeout(tooltipAutoOpenTimeout);
  tooltipAutoOpenTimeout = null;
}

interface HideTooltipOptions {
  restoreFocusTo?: HTMLElement | null;
}

// Hide tooltip
function hideTooltip({ restoreFocusTo = null }: HideTooltipOptions = {}) {
  cancelPendingTooltipAutoOpen();
  detachTooltipQueryBridge();
  externalSearchQuery = "";
  currentTooltipOpenOrigin = "explicit";
  const focusTarget = getRestorableInput(restoreFocusTo);
  if (preactRoot) {
    render(null, preactRoot);
  }
  if (tooltipElement) {
    tooltipElement.style.display = "none";
  }
  void unsubscribeBexTooltipHistory();
  isAlwaysOnTop = false;
  currentInput = null;
  suppressAutoOpenForFocusTarget = focusTarget;
  restoreInputFocus(focusTarget);
  suppressAutoOpenForFocusTarget = null;
}

function hideTooltipAndRestoreFocus() {
  hideTooltip({ restoreFocusTo: currentInput });
}

let currentTooltipMode: "paste" | "copy" = "paste";

// Copy item content to clipboard (for copy mode). Failure feedback belongs to the
// panel, which keeps the Tooltip open; success is announced on the page because
// the Tooltip closes.
async function copyItemToClipboard(content: string, type: string) {
  const copied = await copyPayload({
    content,
    type: type as ClipboardHistoryItem["type"],
  });
  if (copied) showNotification("Copiato", "success");
  return copied;
}

// Paste content into the Tooltip's field, or into an explicit target (popup paste)
function pasteIntoInput(content: string, input: HTMLElement | null = currentInput) {
  const target = getRestorableInput(input);
  if (!insertTextIntoTarget(target, content)) {
    showNotification("Nessun campo modificabile: seleziona un campo e riprova.", "error");
    detachTooltipQueryBridge();
    currentInput = null;
    return false;
  }

  flashPastedTarget(target);
  hideTooltip({ restoreFocusTo: target });
  return true;
}

function flashPastedTarget(target: HTMLElement | null) {
  if (!target || matchMedia("(prefers-reduced-motion: reduce)").matches || !target.animate) return;
  const originalShadow = getComputedStyle(target).boxShadow;
  const theme = resolveTheme(settings.themeName || "midnight");
  target.animate(
    [
      { boxShadow: originalShadow },
      { boxShadow: `0 0 0 3px ${theme["--cb-success"]}` },
      { boxShadow: originalShadow },
    ],
    { duration: parseFloat(THEME_SCALE["--cb-motion-slow"]), easing: THEME_SCALE["--cb-ease"] },
  );
}

// Paste an image into the Tooltip's field like a real Ctrl+V; a field that cannot
// hold images gets it on the clipboard instead.
async function pasteImageIntoInput(imageData: string): Promise<ActionOutcome> {
  const target = getRestorableInput(currentInput);
  if (!target) {
    showNotification("Nessun campo modificabile: seleziona un campo e riprova.", "error");
    detachTooltipQueryBridge();
    currentInput = null;
    return "handled";
  }

  const result = await pasteImageIntoTarget(target, imageData);
  if (result === "failed") return "failed";
  if (result === "inserted") flashPastedTarget(target);
  else
    showNotification("Questo campo non accetta immagini: immagine copiata, incollala con Ctrl+V.");
  hideTooltip({ restoreFocusTo: target });
  return result === "inserted" ? "done" : "handled";
}

// Always resolve originals, never concatenate truncated catalog previews.
const loadTooltipItemContent = (item: TooltipItem) =>
  loadTooltipPayloadContent(tooltipSurfaceClient, item.id);

/**
 * Browser Tooltip adapter for HistoryPanel: payloads are resolved through the
 * surface client and applied to the targeted page input. Actions that close
 * the Tooltip report through the host-page notification instead of the panel.
 */
const tooltipHistoryActions: HistoryActions = {
  async paste(item) {
    if (currentTooltipMode === "copy") return tooltipHistoryActions.copy(item);
    let content: string;
    try {
      content = await loadTooltipItemContent(item);
    } catch {
      return "failed";
    }
    if (item.type === "image") return pasteImageIntoInput(content);
    return pasteIntoInput(content) ? "done" : "handled";
  },
  async copy(item) {
    let content: string;
    try {
      content = await loadTooltipItemContent(item);
    } catch {
      return "failed";
    }
    if (!(await copyItemToClipboard(content, item.type))) return "failed";
    hideTooltipAndRestoreFocus();
    return "handled";
  },
  async copyMany(items, separator) {
    let text: string;
    try {
      text = await resolveMultiPasteText(items.map(item => item.id), async id => (await tooltipSurfaceClient.getPayload(id)).payload, separator);
    } catch {
      return "failed";
    }
    if (!text) return "handled";
    if (!(await copyItemToClipboard(text, "text"))) return "failed";
    hideTooltipAndRestoreFocus();
    return "handled";
  },
  async pasteMany(items, separator) {
    if (currentTooltipMode === "copy") return tooltipHistoryActions.copyMany(items, separator);
    try {
      const text = await resolveMultiPasteText(items.map(item => item.id), async id => (await tooltipSurfaceClient.getPayload(id)).payload, separator);
      if (!text) return "handled";
      return pasteIntoInput(text) ? "done" : "handled";
    } catch {
      return "failed";
    }
  },
  async openLink(item) {
    let url: string;
    try {
      url = await loadTooltipItemContent(item);
    } catch {
      return "failed";
    }
    try {
      const response = (await chrome.runtime.sendMessage({
        type: "open-url",
        data: { url },
      })) as { success?: boolean } | undefined;
      return response?.success ? "done" : "failed";
    } catch {
      return "failed";
    }
  },
};

let activeNotification: HTMLElement | null = null;
let notificationTimer: number | undefined;
let notificationExitTimer: number | undefined;
let notificationKind: "success" | "error" | "info" = "info";

function refreshNotificationTheme() {
  if (!activeNotification) return;
  const theme = resolveTheme(settings.themeName || "midnight");
  const notification = activeNotification;
  notification.style.background = theme["--cb-elevated"];
  notification.style.color = theme["--cb-text"];
  notification.style.borderColor = notificationKind === "error"
    ? theme["--cb-danger"]
    : notificationKind === "success" ? theme["--cb-success"] : theme["--cb-border"];
  notification.style.borderRadius = theme["--cb-radius-md"];
  notification.style.fontFamily = THEME_SCALE["--cb-font-body"];
  notification.style.fontSize = THEME_SCALE["--cb-font-md"];
  notification.style.boxShadow = THEME_SCALE["--cb-shadow-md"].replace(
    "var(--cb-shadow-rgb)",
    theme["--cb-shadow-rgb"],
  );
}

// One host-DOM feedback channel; repeated messages refresh their lifetime.
function showNotification(message: string, kind: "success" | "error" | "info" = /^(Failed|Quick Armory could not|Quick Armory is unavailable|Clipboard payload is unavailable)/.test(message) ? "error" : "info") {
  if (notificationTimer !== undefined) window.clearTimeout(notificationTimer);
  if (notificationExitTimer !== undefined) window.clearTimeout(notificationExitTimer);
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const duration = reducedMotion ? "0ms" : THEME_SCALE["--cb-motion-slow"];
  const identical = activeNotification?.textContent === message && notificationKind === kind;
  const notification = activeNotification ?? document.createElement("div");
  if (!activeNotification) {
    notification.style.cssText = `
      position: fixed;
      bottom: 20px;
      right: 20px;
      border: 1px solid;
      padding: 12px 16px;
      z-index: 1000000;
      max-width: 300px;
    `;
    if (!document.querySelector("style[data-clipboard-notifications]")) {
      const style = document.createElement("style");
      style.setAttribute("data-clipboard-notifications", "true");
      style.textContent = `
        @keyframes clipboard-notification-in {
          from { transform: translateX(24px); opacity: 0; }
          to { transform: translateX(0); opacity: 1; }
        }
        @keyframes clipboard-notification-out {
          from { transform: translateX(0); opacity: 1; }
          to { transform: translateX(24px); opacity: 0; }
        }
      `;
      document.head.appendChild(style);
    }
    document.body.appendChild(notification);
    activeNotification = notification;
  }
  notificationKind = kind;
  notification.textContent = message;
  notification.setAttribute("role", kind === "error" ? "alert" : "status");
  notification.style.animation = identical ? "none" : `clipboard-notification-in ${duration} ${THEME_SCALE["--cb-ease"]} both`;
  refreshNotificationTheme();
  notificationTimer = window.setTimeout(() => {
    notificationTimer = undefined;
    notification.style.animation = `clipboard-notification-out ${duration} ${THEME_SCALE["--cb-ease"]} both`;
    notificationExitTimer = window.setTimeout(() => {
      notificationExitTimer = undefined;
      notification.remove();
      if (activeNotification === notification) activeNotification = null;
    }, reducedMotion ? 0 : parseFloat(THEME_SCALE["--cb-motion-slow"]));
  }, kind === "error" ? 5000 : kind === "success" ? 1600 : 3000);
}

type TooltipPosition =
  | "above-input"
  | "below-input"
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right"
  | "center";

/** Below this an input-anchored Tooltip overlaps its input instead of shrinking. */
const MIN_ANCHORED_TOOLTIP_HEIGHT = 260;

function positionTooltip(
  tooltip: HTMLElement,
  input: HTMLElement | null,
  position: TooltipPosition,
  size?: { width: number; height: number },
  offset?: { x: number; y: number },
) {
  const margin = 16;
  const edge = 8;
  // A stored size larger than this viewport is shown at the largest size that fits.
  const tooltipWidth = Math.min(size?.width ?? 320, window.innerWidth - edge * 2);
  const tooltipHeight = Math.min(size?.height ?? 300, window.innerHeight - edge * 2);

  tooltip.style.width = `${tooltipWidth}px`;
  tooltip.style.height = `${tooltipHeight}px`;

  const isDocked = settings.tooltipDocked !== false;

  // If not docked and custom offset exists, apply it as fixed position
  if (!isDocked && offset && (offset.x !== 0 || offset.y !== 0)) {
    tooltip.style.position = "fixed";
    tooltip.style.top = `${offset.y}px`;
    tooltip.style.left = `${offset.x}px`;
    tooltip.style.bottom = "auto";
    tooltip.style.right = "auto";
    tooltip.style.transform = "none";
    return;
  }

  // If not docked but no offset, still show in a reasonable position
  if (!isDocked && (!offset || (offset.x === 0 && offset.y === 0))) {
    tooltip.style.position = "fixed";
    tooltip.style.top = `${margin}px`;
    tooltip.style.left = `${margin}px`;
    tooltip.style.bottom = "auto";
    tooltip.style.right = "auto";
    tooltip.style.transform = "none";
    return;
  }

  if (!input && (position === "above-input" || position === "below-input")) {
    tooltip.style.position = "fixed";
    tooltip.style.top = "50%";
    tooltip.style.left = "50%";
    tooltip.style.transform = "translate(-50%, -50%)";
    tooltip.style.bottom = "auto";
    tooltip.style.right = "auto";
    return;
  }

  if (position === "top-left") {
    tooltip.style.position = "fixed";
    tooltip.style.top = `${margin}px`;
    tooltip.style.left = `${margin}px`;
    tooltip.style.bottom = "auto";
    tooltip.style.right = "auto";
    tooltip.style.transform = "none";
  } else if (position === "top-right") {
    tooltip.style.position = "fixed";
    tooltip.style.top = `${margin}px`;
    tooltip.style.right = `${margin}px`;
    tooltip.style.left = "auto";
    tooltip.style.bottom = "auto";
    tooltip.style.transform = "none";
  } else if (position === "bottom-left") {
    tooltip.style.position = "fixed";
    tooltip.style.bottom = `${margin}px`;
    tooltip.style.left = `${margin}px`;
    tooltip.style.top = "auto";
    tooltip.style.right = "auto";
    tooltip.style.transform = "none";
  } else if (position === "bottom-right") {
    tooltip.style.position = "fixed";
    tooltip.style.bottom = `${margin}px`;
    tooltip.style.right = `${margin}px`;
    tooltip.style.top = "auto";
    tooltip.style.left = "auto";
    tooltip.style.transform = "none";
  } else if (position === "center") {
    tooltip.style.position = "fixed";
    tooltip.style.top = "50%";
    tooltip.style.left = "50%";
    tooltip.style.transform = "translate(-50%, -50%)";
    tooltip.style.bottom = "auto";
    tooltip.style.right = "auto";
  } else if (input) {
    tooltip.style.position = "absolute";
    const rect = input.getBoundingClientRect();
    const scrollY = window.scrollY || window.pageYOffset;
    const scrollX = window.scrollX || window.pageXOffset;
    const gap = 5;
    // Preferred side when the whole Tooltip fits there, else the roomier side
    // with the height it allows (never below a usable list), kept on screen.
    const spaceAbove = rect.top - gap - edge;
    const spaceBelow = window.innerHeight - rect.bottom - gap - edge;
    const preferBelow = position !== "above-input";
    const below =
      (preferBelow ? spaceBelow : spaceAbove) >= tooltipHeight
        ? preferBelow
        : spaceBelow >= spaceAbove;
    const height = Math.max(
      Math.min(tooltipHeight, below ? spaceBelow : spaceAbove),
      Math.min(tooltipHeight, MIN_ANCHORED_TOOLTIP_HEIGHT),
    );
    const viewportTop = Math.min(
      Math.max(below ? rect.bottom + gap : rect.top - gap - height, edge),
      window.innerHeight - height - edge,
    );
    tooltip.style.height = `${height}px`;
    tooltip.style.top = `${viewportTop + scrollY}px`;

    let left = rect.left + scrollX;
    if (left + tooltipWidth > window.innerWidth + scrollX) {
      left = window.innerWidth + scrollX - tooltipWidth - 10;
    }
    if (left < scrollX) left = scrollX + 5;
    tooltip.style.left = `${left}px`;
    tooltip.style.bottom = "auto";
    tooltip.style.right = "auto";
    tooltip.style.transform = "none";
  }
}

let settings: UserSettings = createDefaultUserSettings();
const snippetExpansion = createSnippetExpansionController({
  document,
  enabled: () => settings.snippetsEnabled,
  lookup: (tag) => tooltipSurfaceClient.getItemBySnippetTag(tag),
});
snippetExpansion.start();
tooltipSurfaceClient.subscribe((event) => {
  if (event.type === "history-invalidated" || event.type === "quick-armory-invalidated")
    snippetExpansion.invalidate();
});
const iconManager = new InputIconManager();
const quickArmoryController = new QuickArmoryController({
  hideTooltip,
  getSettings: () => ({
    themeName: settings.themeName || "midnight",
    size: settings.armorySize,
    dateDisplay: {
      format: settings.dateFormat,
      showAbsoluteInDetail: settings.showAbsoluteDateInDetail,
    },
    linkPreviews: settings.linkPreviews,
    colorCategory: settings.colorCategory,
  }),
  showNotification,
  actions: { copyPayload, insertTextIntoTarget, pasteImageIntoTarget },
});

// Track last clipboard content to detect changes
const textCaptureState: TextCaptureState = { lastClipboardText: "" };
let lastClipboardImageHash: string = "";
let clipboardReadInFlight = false;
let clipboardPollTimer: number | null = null;
let clipboardPollFailures = 0;

const CLIPBOARD_POLL_MIN_MS = 2000;
const CLIPBOARD_POLL_MAX_MS = 5000;
const CLIPBOARD_POLL_FAILURE_LIMIT = 3;

// Simple hash function for image data
function hashString(str: string): string {
  let hash = 0;
  const limit = Math.min(str.length, 1000);
  for (let i = 0; i < limit; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return hash.toString(16);
}

// Function to check clipboard for both text and images
async function checkClipboardChange() {
  if (!navigator.clipboard || !navigator.clipboard.read) {
    return;
  }

  try {
    const clipboardItems = await navigator.clipboard.read();

    for (const clipboardItem of clipboardItems) {
      // Check for images
      const imageTypes = clipboardItem.types.filter((t: string) =>
        t.startsWith("image/"),
      );

      for (const imageType of imageTypes) {
        try {
          const blob = await clipboardItem.getType(imageType);
          if (blob && blob.size > 0) {
            const base64Data = await blobToBase64(blob);
            const hash = hashString(base64Data);

            // Only save if image is different from last one
            if (hash !== lastClipboardImageHash) {
              lastClipboardImageHash = hash;

              const item = {
                id: Math.random().toString(36).substring(2, 15),
                timestamp: Date.now(),
                type: "image",
                content: base64Data,
                isPinned: false,
                source: "extension",
                searchableText: "image",
              };

              chrome.runtime.sendMessage({
                type: CLIPBOARD_MESSAGES.add,
                data: item,
              });
            }
          }
        } catch {
          // Silently ignore image read errors
        }
      }

      // Check for text
      if (clipboardItem.types.includes("text/plain")) {
        try {
          const blob = await clipboardItem.getType("text/plain");
          const text = await blob.text();

          captureObservedText(text, textCaptureState, settings, sendCapturedItem);
        } catch {
          // Silently ignore text read errors
        }
      }
    }
  } catch {
    // Expected to fail without document focus - silently ignore
  }
}

function canRunClipboardFallback() {
  return document.visibilityState === "visible" && document.hasFocus();
}

async function guardedClipboardCheck() {
  if (clipboardReadInFlight || !canRunClipboardFallback()) return;

  clipboardReadInFlight = true;
  try {
    await checkClipboardChange();
    clipboardPollFailures = 0;
  } catch {
    clipboardPollFailures += 1;
  } finally {
    clipboardReadInFlight = false;
  }
}

function clearClipboardPollTimer() {
  if (clipboardPollTimer !== null) {
    window.clearTimeout(clipboardPollTimer);
    clipboardPollTimer = null;
  }
}

function scheduleClipboardPoll(delay = CLIPBOARD_POLL_MIN_MS) {
  clearClipboardPollTimer();
  if (
    !canRunClipboardFallback() ||
    clipboardPollFailures >= CLIPBOARD_POLL_FAILURE_LIMIT
  ) {
    return;
  }

  clipboardPollTimer = window.setTimeout(() => {
    clipboardPollTimer = null;
    void runClipboardPoll();
  }, delay);
}

async function runClipboardPoll() {
  if (!canRunClipboardFallback()) return;

  await guardedClipboardCheck();
  const nextDelay = Math.min(
    CLIPBOARD_POLL_MAX_MS,
    CLIPBOARD_POLL_MIN_MS + clipboardPollFailures * 1000,
  );
  scheduleClipboardPoll(nextDelay);
}

function updateClipboardPollingState() {
  if (canRunClipboardFallback()) {
    scheduleClipboardPoll();
  } else {
    clearClipboardPollTimer();
  }
}

// Fallback function to read text-only from clipboard
async function fallbackReadText() {
  try {
    const text = await navigator.clipboard.readText();

    captureObservedText(text, textCaptureState, settings, sendCapturedItem);
  } catch {}
}

// Main initialization - IIFE that runs immediately
(function init() {
  // Intercept Copy Events (for Ctrl+C)
  document.addEventListener(
    "copy",
    (event) => {
      // Capture page provenance and selected text synchronously before any async
      // clipboard API can outlive the copy event.
      const sourceContext = captureDocumentSourceContext();
      captureExplicitCopyText(
        event as ClipboardEvent,
        textCaptureState,
        settings,
        sourceContext,
        sendCapturedItem,
      );

      // Use navigator.clipboard.read() for images (requires user gesture)
      if (navigator.clipboard && navigator.clipboard.read) {
        navigator.clipboard
          .read()
          .then(async (clipboardItems) => {
            for (const clipboardItem of clipboardItems) {
              const supplementalTypes = selectExplicitCopySupplementalTypes(
                clipboardItem.types,
              );

              // Check for images - try each image type
              const imageTypes = supplementalTypes.filter((type: string) =>
                type.startsWith("image/"),
              );

              for (const imageType of imageTypes) {
                try {
                  const blob = await clipboardItem.getType(imageType);

                  if (blob && blob.size > 0) {
                    const base64Data = await blobToBase64(blob);

                    const item = createImageClipboardItem(
                      base64Data,
                      sourceContext,
                    );

                    chrome.runtime.sendMessage({
                      type: CLIPBOARD_MESSAGES.add,
                      data: item,
                    });
                  }
                } catch (err) {
                  console.error(
                    "BEX Content Script: getType failed for",
                    imageType,
                    ":",
                    err,
                  );
                }
              }

              // Check for text/uri-list which might contain a data URL image
              if (supplementalTypes.includes("text/uri-list")) {
                try {
                  const blob = await clipboardItem.getType("text/uri-list");
                  const text = await blob.text();

                  if (text && text.startsWith("data:image/")) {
                    const item = createImageClipboardItem(text, sourceContext);

                    chrome.runtime.sendMessage({
                      type: CLIPBOARD_MESSAGES.add,
                      data: item,
                    });
                  }
                } catch {}
              }
            }
          })
          .catch((err) => {
            console.error("BEX Content Script: clipboard.read() failed:", err);
            // Fallback to synchronous clipboardData
            handleClipboardDataFallback(event, sourceContext);
          });
      } else {
        // Fallback for browsers without clipboard.read
        handleClipboardDataFallback(event, sourceContext);
      }
    },
    true,
  );

  // Fallback handler using clipboardData (synchronous)
  function handleClipboardDataFallback(
    event: Event,
    sourceContext: ClipboardHistoryItem["sourceContext"],
  ) {
    const clipboardData = (event as ClipboardEvent).clipboardData;
    if (clipboardData && clipboardData.items) {
      let hasImage = false;

      for (let i = 0; i < clipboardData.items.length; i++) {
        const item = clipboardData.items[i];

        if (item.type.startsWith("image/")) {
          hasImage = true;
          const blob = item.getAsFile();
          if (blob) {
            blobToBase64(blob).then((base64Data) => {
              const clipboardItem = createImageClipboardItem(
                base64Data,
                sourceContext,
              );
              chrome.runtime.sendMessage({
                type: CLIPBOARD_MESSAGES.add,
                data: clipboardItem,
              });
            });
          }
        }
      }

      if (!hasImage) {
        const text = clipboardData.getData("text/plain");
        captureObservedText(
          text,
          textCaptureState,
          settings,
          sendCapturedItem,
          sourceContext,
        );
      }
    }
  }

  // Load settings
  try {
    chrome.storage.sync.get("settings", (result: any) => {
      if (result.settings) {
        settings = normalizeUserSettings(result.settings, settings);
      }
      iconManager.setEnabled(settings.tooltipShowIcon !== false);
      iconManager.setTheme(settings.themeName);
      // An Armory opened before this first read used defaults.
      quickArmoryController.refreshSettings();
    });
  } catch {}

  chrome.storage.onChanged.addListener((changes: any, areaName: string) => {
    // Storage changes reach content scripts even when the closed Tooltip has
    // unsubscribed this tab from runtime fan-out. Never retain cached clip text
    // across a profile/key/history transition.
    if (areaName === "local" || (areaName === "sync" && changes.settings))
      snippetExpansion.invalidate();
    if (areaName === "sync" && changes.settings) {
      const previousCategoryRules = JSON.stringify(
        changes.settings.oldValue?.categoryRules || [],
      );
      const nextCategoryRules = JSON.stringify(
        changes.settings.newValue?.categoryRules || [],
      );
      const categoryRulesChanged = previousCategoryRules !== nextCategoryRules;
      const previousDensity = settings.tooltipDensity;
      const previousMultiPasteSeparator = settings.multiPasteSeparator;
      const previousDateFormat = settings.dateFormat;
      const previousAbsoluteDateDetail = settings.showAbsoluteDateInDetail;
      const previousLinkPreviews = settings.linkPreviews;
      const previousColorCategory = settings.colorCategory;
      settings = normalizeUserSettings(changes.settings.newValue, settings);
      const dateDisplayChanged =
        previousDateFormat !== settings.dateFormat ||
        previousAbsoluteDateDetail !== settings.showAbsoluteDateInDetail;
      const linkPreviewsChanged =
        previousLinkPreviews !== settings.linkPreviews;
      iconManager.setEnabled(settings.tooltipShowIcon !== false);
      iconManager.setTheme(settings.themeName);
      quickArmoryController.refreshSettings();
      refreshNotificationTheme();
      if (tooltipElement) {
        if (tooltipStyleElement) {
          tooltipStyleElement.textContent = generateTooltipCSS(
            settings.themeName || "midnight",
          );
        }
        if (
          (categoryRulesChanged ||
            previousDensity !== settings.tooltipDensity ||
            previousMultiPasteSeparator !== settings.multiPasteSeparator ||
            previousColorCategory !== settings.colorCategory ||
            dateDisplayChanged ||
            linkPreviewsChanged) &&
          tooltipElement.style.display !== "none" &&
          preactRoot
        ) {
          renderTooltipContent();
        }
      }
    }
  });

  chrome.runtime.onMessage.addListener(
    (message: any, sender: any, sendResponse: any) => {
      if (message.type === "quick-armory:toggle") {
        void quickArmoryController.toggle(findActiveTextInput());
        sendResponse({ success: true });
        return true;
      }

      if (message.type === CLIPBOARD_MESSAGES.quickArmoryInvalidated) {
        if (quickArmoryController.isOpen())
          void quickArmoryController.refresh();
        sendResponse({ success: true });
        return true;
      }

      if (message.type === "toggle-tooltip") {
        const activeInput = findActiveTextInput() || getLastFocusedInput();

        if (activeInput) {
          if (tooltipElement && tooltipElement.style.display !== "none") {
            hideTooltip();
          } else {
            showTooltip(activeInput, "paste", "explicit");
          }
        } else {
          // No focused input: open in copy mode at center/last position
          if (tooltipElement && tooltipElement.style.display !== "none") {
            hideTooltip();
          } else {
            showTooltip(null, "copy", "explicit");
          }
        }
        sendResponse({ success: true });
        return true;
      }

      if (message.type === "paste-to-active") {
        const content = message.data?.content;
        // The Tooltip's field first; otherwise the last text field the user focused,
        // so popup paste also works while the Tooltip is closed.
        const target = message.data?.copyFallback
          ? findActiveTextInput()
          : currentInput ?? getLastFocusedInput();
        if (!content || !target) {
          if (content && message.data?.copyFallback) {
            void copyPayload({ content, type: message.data?.type ?? "text" }).then(
              (copied) => sendResponse({ success: copied }),
              () => sendResponse({ success: false, error: "Clipboard unavailable" }),
            );
            return true;
          }
          sendResponse({ success: false, error: "No editable target or content missing" });
          return true;
        }
        if (message.data?.type === "image") {
          // The page is not focused while the popup is open, so the clipboard
          // fallback for fields that cannot hold images belongs to the popup.
          void pasteImageIntoTarget(target, content, { copyFallback: message.data?.copyFallback === true }).then((result) => {
            if (result === "copied") {
              sendResponse({ success: true });
              return;
            }
            if (result !== "inserted") {
              sendResponse({ success: false, error: IMAGE_NOT_INSERTABLE });
              return;
            }
            flashPastedTarget(target);
            hideTooltip({ restoreFocusTo: target });
            sendResponse({ success: true });
          });
          return true;
        }
        const inserted = pasteIntoInput(content, target);
        if (!inserted && message.data?.copyFallback) {
          void copyPayload({ content, type: message.data?.type ?? "text" }).then(
            (copied) => sendResponse({ success: copied }),
            () => sendResponse({ success: false, error: "Clipboard unavailable" }),
          );
        } else {
          sendResponse(inserted ? { success: true } : { success: false, error: "No editable target or content missing" });
        }
        return true;
      }
    },
  );

  // Inject icon styles
  const iconStyle = document.createElement("style");
  iconStyle.textContent = `
    .cb-input-icon:hover { opacity: 1 !important; }
    .cb-input-icon-wrapper { position: fixed !important; overflow: visible !important; pointer-events: none !important; }
  `;
  document.head.appendChild(iconStyle);

  // Add focus event listeners to input elements
  document.addEventListener("focusin", (e) => {
    const target = e.target as HTMLElement;

    if (isTextInputElement(target)) {
      const suppressAutoOpen = target === suppressAutoOpenForFocusTarget;
      lastFocusedInput = target;
      // Inject input icon
      iconManager.injectIcon(target, () =>
        showTooltip(target, "paste", "explicit"),
      );

      // Auto-show on focus if enabled
      cancelPendingTooltipAutoOpen();
      if (settings.tooltipOpenOnFocus && !suppressAutoOpen) {
        tooltipAutoOpenTimeout = window.setTimeout(() => {
          tooltipAutoOpenTimeout = null;
          if (document.activeElement === target) {
            showTooltip(target, "paste", "auto-focus");
          }
        }, 300);
      }
    } else if (!iconManager.ownsElement(target)) {
      // Keyboard focus on the icon itself keeps it and the input it fills.
      if (!tooltipHost || !e.composedPath().includes(tooltipHost))
        lastFocusedInput = null;
      iconManager.removeAll();
    }
  });

  document.addEventListener("focusout", (e) => {
    const target = e.target as HTMLElement;
    if (!target || typeof target.tagName !== "string") return;
    window.setTimeout(() => {
      if (document.activeElement !== target) iconManager.removeIcon(target);
    }, 0);
  });

  document.addEventListener("pointerdown", (e) => {
    const target = e.target as Element | null;
    const eventPath = e.composedPath();
    if (
      !isTextInputElement(target) &&
      (!tooltipHost || !eventPath.includes(tooltipHost))
    ) {
      lastFocusedInput = null;
    }
  });

  // Register clipboardchange event if supported (experimental API)
  const clipboardWithChangeEvent =
    navigator.clipboard as ClipboardWithChangeEvent;
  if (clipboardWithChangeEvent.addEventListener) {
    clipboardWithChangeEvent.addEventListener("clipboardchange", () => {
      void guardedClipboardCheck();
    });
  }

  document.addEventListener("visibilitychange", updateClipboardPollingState);
  window.addEventListener("focus", updateClipboardPollingState);
  window.addEventListener("blur", updateClipboardPollingState);
  updateClipboardPollingState();
})();
