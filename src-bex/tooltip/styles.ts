import { resolveTheme, themeVariablesRule } from "../../src/themes";
import { HISTORY_TIME_CSS } from "../ui/HistoryTime";
import { LINK_VISUAL_CSS } from "../ui/LinkVisual";
import { SELECT_CSS } from "../ui/Select";
import { SEGMENTED_CONTROL_CSS } from "../ui/SegmentedControl";
import { COLOR_SWATCH_CSS } from "../ui/ColorSwatch";
import { PREVIEW_STYLES } from "../history-panel/preview/styles";
export type ThemeColors = {
  bg: string;
  surface: string;
  elevated: string;
  primary: string;
  primaryRgb: string;
  secondary: string;
  secondaryRgb: string;
  accent: string;
  accentRgb: string;
  text: string;
  textRgb: string;
  textMuted: string;
  border: string;
  glow: string;
  danger: string;
  dangerRgb: string;
  shadowRgb: string;
  toggleThumb: string;
};

export function getTooltipThemeColors(themeName: string): ThemeColors {
  const theme = resolveTheme(themeName);

  return {
    bg: theme["--cb-bg"],
    surface: theme["--cb-surface"],
    elevated: theme["--cb-elevated"],
    primary: theme["--cb-primary"],
    primaryRgb: theme["--cb-primary-rgb"],
    secondary: theme["--cb-secondary"],
    secondaryRgb: theme["--cb-secondary-rgb"],
    accent: theme["--cb-accent"],
    accentRgb: theme["--cb-accent-rgb"],
    text: theme["--cb-text"],
    textRgb: theme["--cb-text-rgb"],
    textMuted: theme["--cb-text-muted"],
    border: theme["--cb-border"],
    glow: theme["--cb-glow-primary"],
    danger: theme["--cb-danger"],
    dangerRgb: theme["--cb-danger-rgb"],
    shadowRgb: theme["--cb-shadow-rgb"],
    toggleThumb: theme["--cb-toggle-thumb"],
  };
}

export function generateTooltipCSS(themeName: string): string {
  return `
    :host {
      all: initial !important;
    }
${themeVariablesRule("#clipboard-manager-tooltip", themeName)}
    #clipboard-manager-tooltip {
      position: absolute;
      z-index: 999999;
      background: var(--cb-bg);
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-lg);
      box-shadow: var(--cb-shadow-lg);
      font-family: var(--cb-font-body);
      font-size: var(--cb-font-md);
      color: var(--cb-text);
      min-width: 200px;
      min-height: 150px;
      display: none;
      box-sizing: border-box;
    }
    #clipboard-manager-tooltip::before {
      content: "";
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      height: 2px;
      background: linear-gradient(90deg, var(--cb-primary), transparent 70%);
      opacity: var(--cb-hud-accent);
      pointer-events: none;
      z-index: 1;
    }
    #clipboard-manager-tooltip *,
    #clipboard-manager-tooltip *::before,
    #clipboard-manager-tooltip *::after { box-sizing: border-box; }
    #clipboard-manager-tooltip button,
    #clipboard-manager-tooltip input { font: inherit; }
    #clipboard-manager-tooltip button { font-family: var(--cb-font-display); text-transform: var(--cb-label-transform); letter-spacing: var(--cb-label-tracking); }
    .tooltip-search {
      padding: 4px 8px;
      border-bottom: 1px solid var(--cb-surface);
    }
    .tooltip-search-input {
      width: 100%;
      min-height: 32px;
      padding: 4px 8px;
      box-sizing: border-box;
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-md);
      outline: 2px solid transparent;
      background: var(--cb-surface);
      color: var(--cb-text);
      font-size: var(--cb-font-sm);
    }
    .tooltip-container {
      display: flex;
      flex-direction: column;
      height: 100%;
      position: relative;
    }
    .tooltip-tab-bar {
      display: flex;
      align-items: center;
      gap: 2px;
      min-width: 0;
      padding: 4px 8px;
      border-bottom: 1px solid var(--cb-surface);
    }
    .tooltip-tabs-scroll {
      flex: 1 1 auto;
      min-width: 0;
      /* Vertical padding (cancelled by the margin) leaves room for the focus ring inside the scroller's clip. */
      margin: -4px 0;
      padding: 4px 0;
      overflow-x: auto;
      scrollbar-width: none;
      display: flex;
      gap: 2px;
    }
    .tooltip-tabs-scroll::-webkit-scrollbar { display: none; }
    .tooltip-tabs-scroll [role="tab"] {
      flex: 0 0 auto;
      min-width: max-content;
      min-height: 32px;
      padding: 4px 8px;
      border: 1px solid transparent;
      border-radius: var(--cb-radius-sm);
      background: transparent;
      color: var(--cb-text-muted);
      cursor: pointer;
      font-family: var(--cb-font-display);
      font-size: var(--cb-font-xs);
      font-weight: 400;
      text-transform: var(--cb-label-transform);
      letter-spacing: var(--cb-label-tracking);
      white-space: nowrap;
      transition: color var(--cb-motion-fast) var(--cb-ease), background-color var(--cb-motion-fast) var(--cb-ease);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 3px;
    }
    .tooltip-tabs-scroll [role="tab"]:hover,
    .tooltip-tabs-scroll [role="tab"][aria-selected="true"] {
      background: var(--cb-elevated);
      color: var(--cb-text);
    }
    .tooltip-tabs-scroll [role="tab"][aria-selected="true"] { font-weight: 600; border-color: var(--cb-primary); box-shadow: var(--cb-glow); }
    .tooltip-tab-scroll-control {
      flex: 0 0 36px;
      width: 36px;
      height: 36px;
      padding: 0;
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-sm);
      background: var(--cb-surface);
      color: var(--cb-text-muted);
      cursor: pointer;
      display: grid;
      place-items: center;
    }
    .tooltip-tab-scroll-control:hover:not(:disabled) {
      background: var(--cb-elevated);
      color: var(--cb-text);
    }
    .tooltip-tab-scroll-control:disabled {
      cursor: default;
      opacity: 0.45;
    }
    .clipboard-tooltip-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: var(--cb-space-2) var(--cb-space-3);
      border-bottom: 1px solid var(--cb-surface);
      font-family: var(--cb-font-display);
      text-transform: var(--cb-label-transform);
      letter-spacing: var(--cb-label-tracking);
      font-weight: 500;
      cursor: grab;
    }
    .clipboard-tooltip-header:active { cursor: grabbing; }
    .close-btn {
      background: none; border: none; color: var(--cb-text-muted);
      font-size: 16px; cursor: pointer; padding: 0;
      width: 32px; height: 32px;
      display: flex; align-items: center; justify-content: center;
      border-radius: var(--cb-radius-sm);
    }
    .close-btn:hover { background: var(--cb-elevated); color: var(--cb-text); }
    .clipboard-tooltip-body {
      flex: 1;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      min-height: 0;
    }
    .clipboard-tooltip-content {
      flex: 1;
      overflow-y: auto;
      min-height: 0;
    }
    .tooltip-filter-row {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 4px 8px;
      border-bottom: 1px solid var(--cb-surface);
      overflow-x: auto;
      scrollbar-width: none;
    }
    .tooltip-filter-row::-webkit-scrollbar { display: none; }
    .tooltip-filter-row .cb-select { flex: 0 0 112px; width: 112px; min-width: 112px; max-width: 112px; }
    .tooltip-filter-row .cb-select__trigger {
      min-height: 32px;
      padding: 0 7px;
      font-size: var(--cb-font-xs);
    }
    .tooltip-clear-filters {
      min-height: 32px;
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-sm);
      background: transparent;
      color: var(--cb-text-muted);
      cursor: pointer;
      font-family: var(--cb-font-display);
      font-size: var(--cb-font-xs);
      white-space: nowrap;
    }
    .tooltip-clear-filters:hover {
      background: var(--cb-elevated);
      color: var(--cb-text);
    }
    .loading { padding: 16px; text-align: center; color: var(--cb-text-muted); }
    .empty-state { padding: 16px; text-align: center; color: var(--cb-text-muted); }
    .header-actions { display: flex; align-items: center; gap: 4px; }
    .reset-btn {
      background: none; border: none; color: var(--cb-text-muted);
      font-size: var(--cb-font-md); cursor: pointer; padding: 0;
      width: 32px; height: 32px;
      display: flex; align-items: center; justify-content: center;
      border-radius: var(--cb-radius-sm);
    }
    .reset-btn:hover { background: var(--cb-elevated); color: var(--cb-text); }
    .resize-handle {
      position: absolute; bottom: 0; right: 0;
      width: 16px; height: 16px;
      cursor: se-resize;
      background: linear-gradient(135deg, transparent 50%, var(--cb-border) 50%);
      border-bottom-right-radius: var(--cb-radius-lg);
      z-index: 1;
    }
    .tooltip-item-viewport {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      contain: strict;
      scrollbar-width: thin;
      scrollbar-color: var(--cb-border) transparent;
    }
    .tooltip-item-viewport::-webkit-scrollbar { width: 8px; }
    .tooltip-item-viewport::-webkit-scrollbar-thumb {
      border-radius: 999px;
      background: var(--cb-border);
    }
    /* The highlighted row is the focus indicator (aria-activedescendant): no
       ring around the whole list when focus moves into it. Forced-colors
       mode drops row backgrounds, so it keeps a system outline. */
    .tooltip-item-viewport:focus { outline: none; }
    @media (forced-colors: active) {
      .tooltip-item-viewport:focus-visible { outline: 2px solid CanvasText; outline-offset: -2px; }
    }
    .tooltip-item-viewport::-webkit-scrollbar-track { background: transparent; }
    @supports selector(::-webkit-scrollbar) {
      .tooltip-item-viewport { scrollbar-width: auto; scrollbar-color: auto; }
    }
    .tooltip-item-spacer { position: relative; width: 100%; }
    .tooltip-item-window { position: absolute; top: 0; left: 0; right: 0; will-change: transform; }
    .clipboard-item {
      position: relative;
      box-sizing: border-box;
      padding: var(--cb-space-2) var(--cb-space-3);
      border: 1px solid transparent;
      border-bottom-color: var(--cb-surface);
      border-radius: var(--cb-radius-md);
      cursor: pointer;
      overflow: hidden;
      contain: layout paint style;
      transition: background-color var(--cb-motion-fast) var(--cb-ease-out);
    }
    .item-confirmation {
      position: absolute;
      top: var(--cb-space-2);
      right: var(--cb-space-2);
      display: grid;
      place-items: center;
      width: 32px;
      height: 32px;
      color: var(--cb-success);
      pointer-events: none;
      animation: tooltip-check var(--cb-motion-base) linear both;
    }
    @keyframes tooltip-check {
      0%, 100% { opacity: 0; }
      20% { opacity: 1; }
    }
    .clipboard-item.is-selecting { padding-left: 32px; }
    .clipboard-item:hover { background: var(--cb-surface); }
    .clipboard-item:last-child { border-bottom: none; }
    .item-header {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 4px;
      min-width: 0;
    }
    .item-type {
      font-family: var(--cb-font-display);
      font-size: var(--cb-font-xs);
      padding: 2px 6px;
      border-radius: var(--cb-radius-sm);
      text-transform: var(--cb-label-transform);
      letter-spacing: var(--cb-label-tracking);
      font-weight: 500;
      color: var(--cb-text);
    }
    .item-type.text { background: var(--cb-surface); color: var(--cb-text); }
    .item-type.link { background: rgba(var(--cb-accent-rgb), 0.18); color: var(--cb-accent); }
    .item-type.code { background: color-mix(in srgb, var(--cb-primary) 20%, transparent); color: var(--cb-primary); }
    .item-type.image { background: rgba(var(--cb-secondary-rgb), 0.18); color: var(--cb-secondary); }
    .item-main-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .item-image {
      display: block;
      width: 100%;
      height: 48px;
      border-radius: var(--cb-radius-sm);
      object-fit: cover;
      object-position: center;
      background: var(--cb-elevated);
      /* A hairline keeps light images (screenshots) from merging into the
         panel; the inset outline draws over the image edge without resizing it. */
      outline: 1px solid color-mix(in srgb, var(--cb-text) 12%, transparent);
      outline-offset: -1px;
    }
    .item-image.is-whole { object-fit: contain; }
    .item-actions { margin-left: auto; display: flex; gap: 2px; flex-shrink: 0; }
    .item-action {
      display: grid;
      place-items: center;
      width: 32px;
      height: 32px;
      padding: 0;
      border: 0;
      border-radius: var(--cb-radius-sm);
      background: transparent;
      color: var(--cb-text-muted);
      cursor: pointer;
      opacity: 0.72;
      transition: color var(--cb-motion-fast) var(--cb-ease), background-color var(--cb-motion-fast) var(--cb-ease), opacity var(--cb-motion-fast) var(--cb-ease);
    }
    .item-action:hover, .item-action.active { color: var(--cb-primary); background: var(--cb-surface); opacity: 1; }
    .item-action:active, .item-overflow summary:active { transform: scale(0.97); }
    .item-action--confirmed { animation: tooltip-pin-pop var(--cb-motion-slow) var(--cb-ease-spring); }
    @keyframes tooltip-pin-pop {
      50% { transform: scale(1.25); }
      to { transform: scale(1); }
    }
    .item-select-checkbox { position: absolute; left: 8px; top: 38px; cursor: pointer; }

    .item-language { flex: 0 0 112px; width: 112px; min-width: 112px; max-width: 112px; }
    .item-language .cb-select__trigger {
      min-height: 32px;
      font-size: var(--cb-font-xs);
    }
    .item-time { font-size: var(--cb-font-xs); color: var(--cb-text-muted); }
    .item-time--compact {
      position: absolute;
      top: 50%;
      right: 8px;
      transform: translateY(-50%);
      transition: opacity var(--cb-motion-fast) var(--cb-ease), visibility var(--cb-motion-fast) var(--cb-ease);
      pointer-events: none;
    }
    .item-source {
      min-width: 0;
      flex: 1;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
      color: var(--cb-text-muted);
      font-size: var(--cb-font-xs);
    }
    .item-source-app { display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 160px; color: var(--cb-text-muted); font-size: var(--cb-font-xs); }
    .item-app-icon { flex: none; object-fit: contain; width: 16px; height: 16px; }
    .item-app-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .item-type.file { background: var(--cb-surface); color: var(--cb-text-muted); }
    .item-file { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
    .item-file-icon { display: flex; flex: none; color: var(--cb-text-muted); }
    .item-file-details { flex: 1; min-width: 0; }
    .item-file-summary { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
    .item-file-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--cb-font-md); color: var(--cb-text); }
    .item-file-size, .item-file-count { flex: none; color: var(--cb-text-muted); font-size: var(--cb-font-xs); white-space: nowrap; }
    .item-file-missing { display: block; font-size: var(--cb-font-xs); color: var(--cb-text-muted); }
    .item-file-preview { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-wrap; font-size: var(--cb-font-xs); color: var(--cb-text-muted); }
    .density-compact .item-file { padding-right: 100px; gap: 5px; }
    .clipboard-item.is-file-image .item-file { position: absolute; z-index: 1; bottom: 8px; left: 8px; right: 8px; width: auto; padding: 4px 6px; border-radius: var(--cb-radius-sm); background: var(--cb-bg); }
    .clipboard-item.density-compact.is-file-image .item-file { right: 100px; padding-right: 6px; }
    .clipboard-item.is-file-image .item-file-thumbnail { width: 100%; }
    .clipboard-item.is-file-image .item-main-row { position: relative; }
    .clipboard-item.is-file-image .item-source-app { background: var(--cb-bg); border-radius: var(--cb-radius-sm); padding: 2px 4px; }
    .item-content { min-width: 0; flex: 1; font-size: var(--cb-font-md); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--cb-text); }
    .clipboard-item.density-compact {
      display: flex;
      align-items: center;
      gap: 6px;
      height: 40px;
      min-height: 40px;
      padding: 4px 8px;
    }
    .clipboard-item.density-compact .item-header {
      flex: 0 0 auto;
      margin: 0;
    }
    .clipboard-item.density-compact .item-type {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 2px 4px;
    }
    .clipboard-item.density-compact .item-type-label { line-height: 1; }
    .item-type-pin { display: block; flex: none; width: 12px; height: 12px; color: var(--cb-primary); }
    .clipboard-item.density-compact .item-main-row {
      flex: 1;
      min-width: 0;
      height: 32px;
      align-items: center;
    }
    .clipboard-item.density-compact .item-content {
      padding-right: 138px;
      font-size: var(--cb-font-md);
    }
    /* Image rows: the thumbnail spans the row, center-cropped; badge, time
       and actions sit over it on opaque pills. */
    .clipboard-item.density-compact.is-image {
      height: 96px;
      min-height: 96px;
      align-items: stretch;
    }
    .clipboard-item.density-compact.is-image .item-header {
      position: absolute;
      top: 10px;
      left: 14px;
      z-index: 1;
    }
    .clipboard-item.density-compact.is-image .item-main-row { height: 88px; }
    .clipboard-item.density-compact .item-image {
      flex: 1 1 auto;
      height: 88px;
      border-radius: var(--cb-radius-md);
    }
    .clipboard-item.density-compact.is-image .item-type,
    .clipboard-item.density-compact.is-image .item-time--compact {
      background: color-mix(in srgb, var(--cb-bg) 80%, transparent);
    }
    .clipboard-item.density-compact.is-image .item-time--compact {
      top: auto;
      right: 14px;
      bottom: 10px;
      padding: 2px 6px;
      border-radius: 999px;
      color: var(--cb-text);
      transform: none;
    }
    .clipboard-item.density-compact.is-image .item-actions {
      top: 10px;
      right: 14px;
      padding: 0 2px;
    }
    .clipboard-item.density-compact .item-actions {
      position: absolute;
      top: 3px;
      right: 6px;
      height: 32px;
      margin-left: 0;
      gap: 2px;
      padding-left: 4px;
      border-radius: var(--cb-radius-sm);
      background: var(--cb-surface);
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      z-index: 1;
      transition: opacity var(--cb-motion-fast) var(--cb-ease), visibility var(--cb-motion-fast) var(--cb-ease);
    }
    .clipboard-item.density-compact:hover .item-actions,
    .clipboard-item.density-compact:focus-within .item-actions,
    .clipboard-item.density-compact[aria-selected="true"] .item-actions {
      opacity: 1;
      visibility: visible;
      pointer-events: auto;
    }
    .clipboard-item.density-compact:hover .item-time--compact,
    .clipboard-item.density-compact:focus-within .item-time--compact,
    .clipboard-item.density-compact[aria-selected="true"] .item-time--compact {
      opacity: 0;
      visibility: hidden;
    }
    .clipboard-item.density-compact .item-action,
    .clipboard-item.density-compact .item-overflow summary {
      width: 32px;
      height: 32px;
    }
    .clipboard-item.density-compact .item-select-checkbox {
      top: 50%;
      transform: translateY(-50%);
    }
    .clipboard-item.density-detailed {
      height: 108px;
      min-height: 108px;
      padding-top: 8px;
      padding-bottom: 8px;
    }
    .clipboard-item.density-detailed .item-main-row { align-items: flex-start; }
    .clipboard-item.density-detailed .item-content { white-space: normal; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; line-height: 1.35; }
    .clipboard-item.density-detailed .item-content.code { font-family: var(--cb-font-mono); font-size: var(--cb-font-sm); }
    .clipboard-item.density-detailed.is-image { height: 168px; min-height: 168px; }
    .clipboard-item.density-detailed.is-image .item-main-row { position: relative; }
    .clipboard-item.density-detailed .item-image { height: 124px; border-radius: var(--cb-radius-md); }
    .clipboard-item.density-detailed.is-image .item-actions {
      position: absolute;
      top: 6px;
      right: 6px;
      padding: 2px;
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-md);
      background: color-mix(in srgb, var(--cb-surface) 88%, transparent);
    }
    .history-panel { container-type: size; }
    .history-panel-compact-toolbar {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      padding: 4px 8px;
      border-bottom: 1px solid var(--cb-surface);
    }
    .history-panel-filter-control { position: relative; flex: 0 0 auto; }
    .history-panel-filter-button { display: inline-flex; align-items: center; gap: 5px; padding: 0 8px; }
    .history-panel-filter-count {
      display: inline-grid;
      place-items: center;
      min-width: 18px;
      height: 18px;
      padding: 0 4px;
      border-radius: 999px;
      background: var(--cb-primary);
      color: var(--cb-on-primary);
      font-size: var(--cb-font-xs);
      line-height: 1;
    }
    .history-panel-filter-popover {
      position: absolute;
      top: calc(100% + 4px);
      left: 0;
      z-index: 10;
      min-width: 210px;
      max-width: min(340px, calc(100vw - 24px));
      padding: 8px;
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-md);
      background: var(--cb-elevated);
      box-shadow: var(--cb-shadow-md);
    }
    .history-panel-filter-popover .tooltip-filter-row {
      flex-wrap: wrap;
      gap: 6px;
      padding: 0;
      border: 0;
      overflow: visible;
    }
    .history-panel-filter-popover .tooltip-filter-row .cb-select { flex: 1 1 112px; width: 112px; min-width: 0; max-width: none; }
    .history-panel-toolbar-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
      margin-left: auto;
    }
    .history-panel-compact-toolbar > .tooltip-clear-filters { padding: 0 8px; }
    .history-panel .tooltip-filter-row > .tooltip-clear-filters { padding: 0 8px; }
    .history-preview-strip {
      display: flex;
      flex: 0 0 88px;
      flex-direction: column;
      min-height: 88px;
      height: 88px;
      gap: 4px;
      overflow: hidden;
      padding: 6px 10px;
      border-top: 1px solid var(--cb-border);
      background: var(--cb-elevated);
    }
    .history-preview-strip__main { display: flex; flex: 1; align-items: center; min-height: 0; overflow: hidden; }
    .history-preview-strip__content {
      display: -webkit-box;
      overflow: hidden;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 4;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      color: var(--cb-text);
      font-size: var(--cb-font-sm);
      line-height: 1.2;
    }
    .history-preview-strip__content.is-code { font-family: var(--cb-font-mono); font-size: var(--cb-font-xs); }
    .history-preview-strip__color-value { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
    .history-preview-strip__main img {
      width: auto;
      max-width: 100%;
      max-height: 70px;
      border-radius: var(--cb-radius-sm);
      object-fit: contain;
    }
    .history-preview-strip__main > .link-visual--tile { flex: 1 1 auto; min-width: 0; }
    .history-preview-strip__link-opt-in {
      display: flex;
      flex: 0 1 44%;
      flex-direction: column;
      align-items: flex-start;
      gap: 2px;
      min-width: 0;
      padding-left: 12px;
    }
    .history-preview-strip__link-opt-in button {
      padding: 0;
      border: 0;
      border-radius: var(--cb-radius-sm);
      background: transparent;
      color: var(--cb-primary);
      font: inherit;
      font-size: var(--cb-font-xs);
      font-weight: 600;
      text-align: left;
      cursor: pointer;
    }
    .history-preview-strip__link-opt-in button:hover { text-decoration: underline; }
    .history-preview-strip__link-opt-in span {
      display: -webkit-box;
      overflow: hidden;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      color: var(--cb-text-muted);
      font-size: var(--cb-font-xs);
      line-height: 1.3;
    }
    .history-preview-strip__metadata {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      color: var(--cb-text-muted);
      font-size: var(--cb-font-xs);
    }
    .history-preview-strip__metadata > span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .history-preview-strip__metadata time { flex: 0 0 auto; }
    .history-preview-strip__metadata .cb-select {
      flex: 0 0 112px;
      width: 112px;
      min-width: 112px;
      max-width: 112px;
      margin-left: auto;
    }
    @container (max-height: 420px) {
      .history-preview-strip {
        flex: 0 0 48px;
        flex-direction: row;
        min-height: 48px;
        height: 48px;
        align-items: center;
        gap: 8px;
        padding: 4px 8px;
      }
      .history-preview-strip__main {
        flex: 0 0 40px;
        width: 40px;
        height: 40px;
      }
      .history-preview-strip__main > img {
        max-width: 40px;
        max-height: 40px;
      }
      .history-preview-strip__content { -webkit-line-clamp: 2; font-size: var(--cb-font-xs); }
      .history-preview-strip__metadata { flex: 1; }
      .history-preview-strip__link-opt-in { display: none; }
    }
    @container (max-height: 320px) {
      .history-preview-strip {
        flex-basis: 36px;
        min-height: 36px;
        height: 36px;
        padding: 2px 8px;
      }
      .history-preview-strip__main { flex-basis: 32px; width: 32px; height: 32px; }
      .history-preview-strip__main > img { max-width: 32px; max-height: 32px; }
      .history-preview-strip__metadata .cb-select { display: none; }
    }
    .history-panel-toolbar-actions .cb-segmented--icons { width: 96px; min-height: 30px; flex: none; }
    .item-overflow { position: relative; flex-shrink: 0; }
    .item-overflow summary { list-style: none; width: 32px; height: 32px; display: grid; place-items: center; border-radius: var(--cb-radius-sm); color: var(--cb-text-muted); cursor: pointer; }
    .item-overflow summary::-webkit-details-marker { display: none; }
    .item-overflow summary:hover, .item-overflow[open] summary { color: var(--cb-primary); background: var(--cb-surface); }
    .item-overflow-menu { display: flex; gap: 2px; }
    .item-overflow .item-overflow-menu { position: absolute; right: 0; top: 34px; padding: 4px; border: 1px solid var(--cb-border); border-radius: var(--cb-radius-md); background: var(--cb-elevated); box-shadow: var(--cb-shadow-md); z-index: 3; }
    .density-compact .item-overflow .item-overflow-menu { right: 32px; top: -2px; padding: 2px; }
    .item-content mark,
    .item-source mark {
      padding: 0 1px;
      border-radius: var(--cb-radius-sm);
      background: color-mix(in srgb, var(--cb-accent) 35%, transparent);
      color: var(--cb-text);
    }
    .tooltip-tab-count {
      min-width: 16px;
      height: 14px;
      padding: 0 4px;
      border-radius: var(--cb-radius-sm);
      background: var(--cb-surface);
      color: var(--cb-text-muted);
      font-size: var(--cb-font-xs);
      line-height: 14px;
    }
    .tooltip-toast {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 10px;
      border-top: 1px solid var(--cb-border);
      background: var(--cb-elevated);
      color: var(--cb-text);
      font-size: var(--cb-font-sm);
      box-shadow: var(--cb-shadow-md);
    }
    .tooltip-toast--success { border-top-color: var(--cb-success); }
    .tooltip-toast--error { border-top-color: var(--cb-danger); }
    .tooltip-toast__check { color: var(--cb-success); font-weight: 700; }
    .tooltip-toast { animation: tooltip-toast-in var(--cb-motion-base) var(--cb-ease) both; }
    @keyframes tooltip-toast-in {
      from { transform: translateY(8px); opacity: 0; }
      to { transform: translateY(0); opacity: 1; }
    }
    .tooltip-toast.is-leaving { animation: tooltip-toast-out var(--cb-motion-base) var(--cb-ease) both; }
    @keyframes tooltip-toast-out {
      from { transform: translateY(0); opacity: 1; }
      to { transform: translateY(8px); opacity: 0; }
    }
    .tooltip-toast button,
    .tooltip-bulk-actions button {
      border: 1px solid transparent;
      border-radius: var(--cb-radius-sm);
      min-height: 32px;
      padding: 3px 8px;
      background: var(--cb-primary);
      color: var(--cb-on-primary);
      cursor: pointer;
      font-family: var(--cb-font-display);
      font-size: var(--cb-font-sm);
      font-weight: 600;
      text-transform: var(--cb-label-transform);
      letter-spacing: var(--cb-label-tracking);
    }
    .tooltip-toast button:hover:not(:disabled),
    .tooltip-bulk-actions button:hover:not(:disabled) {
      background-image: linear-gradient(rgba(var(--cb-text-rgb), 0.12), rgba(var(--cb-text-rgb), 0.12));
    }
    .tooltip-bulk-actions {
      position: sticky;
      bottom: 0;
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      flex-shrink: 0;
      gap: 3px;
      padding: 6px var(--cb-space-2);
      border-top: 1px solid var(--cb-border);
      background: var(--cb-elevated);
      color: var(--cb-text);
      font-size: var(--cb-font-xs);
      box-shadow: var(--cb-shadow-md);
    }
    .tooltip-bulk-actions__count { flex: 1 0 auto; color: var(--cb-text-muted); white-space: nowrap; }
    .tooltip-bulk-actions__note { flex-basis: 100%; color: var(--cb-text-muted); }
    .tooltip-bulk-actions button { font-size: var(--cb-font-xs); min-height: 28px; padding: 4px; flex: none; display: grid; place-items: center; }
    .tooltip-bulk-actions button:disabled { cursor: not-allowed; opacity: 0.4; }
    .tooltip-bulk-actions .tooltip-bulk-actions__secondary {
      border-color: var(--cb-border);
      background: var(--cb-surface);
      color: var(--cb-text);
    }
    .tooltip-bulk-actions .tooltip-bulk-actions__danger {
      border-color: var(--cb-danger);
      background: rgba(var(--cb-danger-rgb), 0.12);
      color: var(--cb-danger);
    }
    .tooltip-quick-slot-picker {
      position: absolute;
      inset: 0;
      z-index: 5;
      display: grid;
      place-items: center;
      padding: 12px;
      background: rgba(var(--cb-shadow-rgb), 0.48);
    }
    .tooltip-quick-slot-picker__panel {
      width: min(100%, 360px);
      max-height: 100%;
      overflow: auto;
      padding: 12px;
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-lg);
      background: var(--cb-elevated);
      box-shadow: var(--cb-shadow-lg);
    }
    .tooltip-quick-slot-picker__header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 10px;
    }
    .tooltip-quick-slot-picker__header strong { color: var(--cb-text); font-family: var(--cb-font-display); font-size: var(--cb-font-md); text-transform: var(--cb-label-transform); letter-spacing: var(--cb-label-tracking); }
    .tooltip-quick-slot-picker__header p {
      margin: 3px 0 0;
      color: var(--cb-text-muted);
      font-size: var(--cb-font-xs);
      overflow-wrap: anywhere;
    }
    .tooltip-quick-slot-picker__header button {
      width: 32px;
      height: 32px;
      padding: 0;
      border: 0;
      border-radius: var(--cb-radius-sm);
      background: transparent;
      color: var(--cb-text-muted);
      cursor: pointer;
      font-size: 20px;
      line-height: 1;
    }
    .tooltip-quick-slot-picker__header button:hover { background: var(--cb-surface); color: var(--cb-text); }
    .tooltip-quick-slot-picker__status,
    .tooltip-quick-slot-picker__error { margin: var(--cb-space-2) 0; color: var(--cb-text-muted); font-size: var(--cb-font-sm); }
    .tooltip-quick-slot-picker__error { color: var(--cb-danger); }
    .history-query-error {
      display: flex; align-items: center; justify-content: space-between; gap: var(--cb-space-2);
      margin: var(--cb-space-2); padding: var(--cb-space-2);
      border: 1px solid var(--cb-danger); border-radius: var(--cb-radius-sm);
      color: var(--cb-text); font-size: var(--cb-font-sm);
    }
    .history-query-error button {
      flex: 0 0 auto; padding: 2px var(--cb-space-2); border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-sm); background: var(--cb-surface); color: var(--cb-text); cursor: pointer;
    }
    .history-query-error button:focus-visible { box-shadow: var(--cb-focus-ring); outline: none; }
    .tooltip-quick-slot-picker__slots {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 6px;
    }
    .tooltip-quick-slot-picker__slot {
      min-height: 54px;
      padding: 6px;
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-md);
      background: var(--cb-surface);
      color: var(--cb-text);
      cursor: pointer;
      text-align: left;
    }
    .tooltip-quick-slot-picker__slot:hover:not(:disabled) { border-color: var(--cb-primary); background: var(--cb-elevated); }
    .tooltip-quick-slot-picker__slot:focus-visible { border-color: var(--cb-primary); }
    .tooltip-quick-slot-picker__slot.is-occupied { border-color: rgba(var(--cb-accent-rgb), 0.6); }
    .tooltip-quick-slot-picker__slot:disabled { cursor: wait; opacity: 0.65; }
    .tooltip-quick-slot-picker__slot span { display: block; color: var(--cb-primary); font-family: var(--cb-font-display); font-size: var(--cb-font-md); font-weight: 700; }
    .tooltip-quick-slot-picker__slot small {
      display: -webkit-box;
      margin-top: 3px;
      overflow: hidden;
      color: var(--cb-text-muted);
      font-size: var(--cb-font-xs);
      line-height: 1.2;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
    }
    .tooltip-quick-slot-picker__replacement {
      margin-top: 10px;
      padding-top: 10px;
      border-top: 1px solid var(--cb-border);
      color: var(--cb-text);
      font-size: var(--cb-font-sm);
    }
    .tooltip-quick-slot-picker__replacement p { margin: 0 0 8px; }
    .tooltip-quick-slot-picker__replacement div { display: flex; justify-content: flex-end; gap: 6px; }
    .tooltip-quick-slot-picker__replacement button {
      min-height: 32px;
      padding: 4px 8px;
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-sm);
      background: var(--cb-surface);
      color: var(--cb-text);
      cursor: pointer;
      font-family: var(--cb-font-display);
      font-size: var(--cb-font-sm);
      text-transform: var(--cb-label-transform);
      letter-spacing: var(--cb-label-tracking);
    }
    .tooltip-quick-slot-picker__replacement button:first-child { border-color: var(--cb-primary); background: var(--cb-primary); color: var(--cb-on-primary); }
    .dock-btn, .pin-btn { background: none; border: none; color: var(--cb-text-muted); width: 32px; height: 32px; cursor: pointer; border-radius: var(--cb-radius-sm); padding: 0; display: inline-flex; align-items: center; justify-content: center; }
    .dock-btn:hover, .pin-btn:hover, .dock-btn.docked, .pin-btn.pinned { background: var(--cb-elevated); color: var(--cb-primary); }
    .dock-btn svg, .pin-btn svg, .reset-btn svg, .close-btn svg {
      width: 16px;
      height: 16px;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.75;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
    .tooltip-tab-scroll-control svg { display: block; width: 16px; height: 16px; }
    .tooltip-quick-slot-picker:focus-visible {
      outline: 2px solid var(--cb-primary);
      outline-offset: -4px;
    }
    #clipboard-manager-tooltip button:focus-visible,
    #clipboard-manager-tooltip input:focus-visible,
    #clipboard-manager-tooltip summary:focus-visible {
      /* The transparent outline stays visible in forced-colors mode, where box-shadow is dropped. */
      outline: 2px solid transparent;
      outline-offset: 2px;
      box-shadow: var(--cb-focus-ring);
    }
    .clipboard-item.keyboard-selected {
      background: rgba(var(--cb-primary-rgb), 0.2);
    }
    .clipboard-item.multi-selected {
      background: color-mix(in srgb, var(--cb-primary) 12%, transparent);
    }
    .tooltip-item-viewport.density-cards { padding-top: 8px; }
    .clipboard-item.density-cards {
      height: 164px; min-height: 164px; padding: 8px; border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-md); display: flex; flex-direction: column; overflow: hidden;
      background: var(--cb-bg);
    }
    .clipboard-item.density-cards:last-child { border-bottom: 1px solid var(--cb-border); }
    .density-cards .item-header { position: absolute; z-index: 2; top: 12px; left: 12px; margin: 0; gap: 4px; min-width: 0; }
    .density-cards .item-type { border-radius: 999px; background: var(--cb-elevated); box-shadow: var(--cb-shadow-sm); }
    .density-cards .item-header .item-source, .density-cards .item-header .item-source-app,
    .density-cards .item-header .item-time { display: none; }
    .density-cards .item-main-row { flex: none; height: 96px; min-height: 96px; display: flex; flex-direction: column; align-items: stretch; position: static; gap: 0; overflow: hidden; }
    .density-cards .item-content { flex: none; margin-top: 24px; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 16px; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; }
    .density-cards .item-card-language { font-size: 10px; border-radius: 999px; padding: 2px 5px; color: var(--cb-text-muted); background: var(--cb-elevated); }
    .density-cards .item-content.code { font-family: var(--cb-font-mono); font-size: var(--cb-font-xs); -webkit-line-clamp: 4; }
    .density-cards .item-image { width: 100%; height: 96px; min-height: 96px; object-fit: cover; border-radius: var(--cb-radius-sm); }
    .density-cards .item-image.is-whole { object-fit: cover; }
    .density-cards .item-actions { position: absolute; z-index: 4; top: 8px; right: 8px; margin: 0; justify-content: flex-end; gap: 0; border: 1px solid var(--cb-border); border-radius: 999px; background: var(--cb-elevated); box-shadow: var(--cb-shadow-sm); opacity: 0; visibility: hidden; }
    .clipboard-item.density-cards:hover .item-actions, .clipboard-item.density-cards:focus-within .item-actions, .clipboard-item.density-cards.keyboard-selected .item-actions { opacity: 1; visibility: visible; }
    .clipboard-item.density-cards:hover .item-card-language, .clipboard-item.density-cards:focus-within .item-card-language, .clipboard-item.density-cards.keyboard-selected .item-card-language { visibility: hidden; }
    .density-cards .item-action { width: 22px; height: 26px; }
    .density-cards .item-overflow-menu { display: flex; gap: 0; }
    .density-cards .item-overflow summary { width: 22px; height: 26px; }
    .density-cards .cb-color-swatch { width: 100%; height: 96px; flex: none; }
    .density-cards .cb-color-swatch + .item-content { display: none; }
    .density-cards.is-file-image .item-file { display: none; }
    .density-cards .item-file { padding-top: 24px; }
    .density-cards .item-file-preview { -webkit-line-clamp: 4; }
    .item-card-footer { display: flex; align-items: center; gap: 6px; flex: none; margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--cb-border); color: var(--cb-text-muted); font-size: var(--cb-font-xs); white-space: nowrap; }
    .item-card-source { display: flex; align-items: center; gap: 4px; min-width: 0; flex: 1; }
    .item-card-source span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .item-card-source img { object-fit: contain; flex: none; }
    .item-selection-order { position: absolute; left: 8px; top: 8px; z-index: 3; min-width: 20px; height: 20px; display: grid; place-items: center; border-radius: 50%; background: var(--cb-primary); color: var(--cb-on-primary); font-size: 11px; font-weight: 700; pointer-events: none; }
    .is-selecting .item-select-checkbox:checked { opacity: 0; }
    .tooltip-bulk-actions__note { color: var(--cb-text-muted); font-size: 9px; max-width: 104px; line-height: 12px; flex: none; }
    .density-cards .link-visual--tile { height: 96px; min-height: 96px; flex: none; }
    .tooltip-item-viewport::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
    .clipboard-item.density-cards.multi-selected { background: color-mix(in srgb, var(--cb-primary) 12%, var(--cb-bg)); }
    .clipboard-item.density-cards.keyboard-selected { background: color-mix(in srgb, var(--cb-primary) 20%, var(--cb-bg)); }
    .clipboard-item.density-cards.is-selecting .item-header { left: 36px; }
    .clipboard-item.density-cards .item-select-checkbox { top: 12px; left: 10px; margin: 0; width: 16px; height: 16px; }

${HISTORY_TIME_CSS}
${LINK_VISUAL_CSS}
${COLOR_SWATCH_CSS}
${SELECT_CSS}
${SEGMENTED_CONTROL_CSS}
${PREVIEW_STYLES}

  `;
}
