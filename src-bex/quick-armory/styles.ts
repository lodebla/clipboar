import { themeVariablesRule } from "../../src/themes";
import { HISTORY_TIME_CSS } from "../ui/HistoryTime";
import { LINK_VISUAL_CSS } from "../ui/LinkVisual";
import { COLOR_SWATCH_CSS } from "../ui/ColorSwatch";

// A card can wrap twice in a row. Changing the animation name restarts it without remounting the image.
const EDGE_ENTRANCE = `
  from {
    opacity: 0;
    transform: translateX(calc(var(--enter-from) * var(--step)))
      translate(-50%, -50%) scale(0.96);
  }
`;

export function generateQuickArmoryCSS(themeName: string): string {
  return `
    :host {
      all: initial;
    }
    ${themeVariablesRule(".quick-armory-app", themeName)}
    .quick-armory-app,
    .quick-armory-app *,
    .quick-armory-app *::before,
    .quick-armory-app *::after {
      box-sizing: border-box;
    }
    .quick-armory-announcement {
      position: absolute;
      width: 1px;
      height: 1px;
      margin: 0;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }
    .quick-armory-app {
      --quick-armory-panel-width: 720px;
      --quick-armory-panel-height: 276px;
      --quick-armory-card-width: 184px;
      --quick-armory-card-height: 150px;
      --step: 188px;
      --quick-armory-lane-width: 104px;
      --quick-armory-padding: 16px;
      --quick-armory-preview-lines: 3;
      --quick-armory-lane-tab-height: 32px;
      --quick-armory-lane-tab-step: 36px;
      --quick-armory-footer-height: 28px;
      display: grid;
      grid-template-rows: minmax(0, 1fr) var(--quick-armory-footer-height);
      gap: 8px;
      width: min(var(--quick-armory-panel-width), calc(100vw - 24px));
      height: var(--quick-armory-panel-height);
      padding: var(--quick-armory-padding);
      overflow: hidden;
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-lg);
      background: var(--cb-bg);
      color: var(--cb-text);
      box-shadow: var(--cb-shadow-lg);
      font-family: var(--cb-font-body);
    }
    .quick-armory-app--large {
      --quick-armory-panel-width: 1172px;
      --quick-armory-panel-height: 340px;
      --quick-armory-card-width: 208px;
      --quick-armory-card-height: 196px;
      --step: 206px;
      --quick-armory-lane-width: 90px;
      --quick-armory-padding: 18px;
      --quick-armory-preview-lines: 6;
      --quick-armory-lane-tab-height: 36px;
      --quick-armory-lane-tab-step: 40px;
      --quick-armory-footer-height: 32px;
    }
    .quick-armory-content {
      display: flex;
      align-items: stretch;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
    }
    .quick-armory-lane-tabs {
      --lane-index: var(--active-lane-index, 0);
      position: relative;
      display: flex;
      flex: 0 0 var(--quick-armory-lane-width);
      flex-direction: column;
      align-items: stretch;
      gap: 4px;
      min-height: 0;
      margin-right: 12px;
      padding: 4px 0;
      overflow: hidden auto;
      scrollbar-width: none;
    }
    .quick-armory-lane-tabs__indicator {
      position: absolute;
      z-index: 0;
      top: 4px;
      left: 0;
      width: 3px;
      height: var(--quick-armory-lane-tab-height);
      border-radius: 99px;
      background: var(--cb-primary);
      opacity: 0.86;
      transform: translateY(calc(var(--lane-index) * var(--quick-armory-lane-tab-step)));
      transition: transform var(--cb-motion-slide) var(--cb-ease-out);
      pointer-events: none;
    }
    .quick-armory-lane-tab {
      position: relative;
      z-index: 1;
      display: flex;
      flex: 0 0 var(--quick-armory-lane-tab-height);
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      width: 100%;
      min-width: 0;
      padding: 0 7px 0 11px;
      border: 1px solid transparent;
      border-radius: var(--cb-radius-sm);
      background: transparent;
      color: var(--cb-text-muted);
      font: inherit;
      font-size: var(--cb-font-xs);
      text-align: left;
      cursor: pointer;
      transition: color var(--cb-motion-fast) var(--cb-ease-out),
        background-color var(--cb-motion-fast) var(--cb-ease-out);
    }
    .quick-armory-lane-tab[aria-selected="true"] {
      color: var(--cb-text);
      background: rgba(var(--cb-primary-rgb), 0.1);
    }
    .quick-armory-lane-tab:focus-visible,
    .quick-armory-card:focus-visible {
      outline: 2px solid var(--cb-primary);
      outline-offset: 2px;
    }
    .quick-armory-lane-tab__label {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .quick-armory-lane-tab__count {
      flex: none;
      min-width: 18px;
      padding: 2px 4px;
      border-radius: var(--cb-radius-sm);
      background: var(--cb-surface);
      color: var(--cb-text-muted);
      font-variant-numeric: tabular-nums;
      text-align: center;
    }
    .quick-armory-stage {
      position: relative;
      flex: 1 1 auto;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
      isolation: isolate;
    }
    .quick-armory-stage__row {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      min-width: 0;
      min-height: 0;
    }
    /* Lane changes animate both rows with the Web Animations API (App.tsx). */
    .quick-armory-stage__row--outgoing {
      z-index: 0;
      pointer-events: none;
    }
    .quick-armory-stage__row--active {
      z-index: 1;
    }
    .quick-armory-carousel {
      position: relative;
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
      contain: layout paint;
    }
    .quick-armory-carousel__track {
      position: absolute;
      inset: 0;
      overflow: hidden;
    }
    .quick-armory-card {
      position: absolute;
      top: 50%;
      left: 50%;
      display: grid;
      grid-template-rows: 20px minmax(0, 1fr) 16px;
      gap: 8px;
      width: var(--quick-armory-card-width);
      height: var(--quick-armory-card-height);
      min-width: 0;
      padding: 12px;
      overflow: hidden;
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-md);
      background: var(--cb-surface);
      color: var(--cb-text);
      opacity: var(--card-opacity, 0.64);
      transform: translateX(calc(var(--offset) * var(--step)))
        translate(-50%, -50%) scale(var(--card-scale, 0.96));
      transition: transform var(--cb-motion-slide) var(--cb-ease-out),
        opacity var(--cb-motion-slide) var(--cb-ease-out);
      cursor: pointer;
      user-select: none;
    }
    .quick-armory-card[data-position="center"] {
      z-index: 2;
      border: 1px solid var(--cb-primary);
      background: var(--cb-elevated);
      box-shadow: var(--cb-shadow-md);
    }
    .quick-armory-card[data-visible="false"] {
      pointer-events: none;
    }
    .quick-armory-carousel:not([data-moving]) .quick-armory-card,
    .quick-armory-card[data-entering] {
      transition: none;
    }
    .quick-armory-card[data-entering][data-visible="true"] {
      animation: armory-enter-left var(--cb-motion-slide) var(--cb-ease-out);
    }
    .quick-armory-card[data-entering="right"][data-visible="true"] {
      animation-name: armory-enter-right;
    }
    @keyframes armory-enter-left { ${EDGE_ENTRANCE} }
    @keyframes armory-enter-right { ${EDGE_ENTRANCE} }
    .quick-armory-card__header {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      color: var(--cb-text-muted);
      font-family: var(--cb-font-display);
      font-size: var(--cb-font-xs);
      font-weight: 700;
      letter-spacing: var(--cb-label-tracking);
      text-transform: var(--cb-label-transform);
    }
    .quick-armory-card__type {
      display: inline-flex;
      flex: none;
      align-items: center;
      gap: 4px;
      min-width: 0;
      color: var(--cb-primary);
    }
    .quick-armory-card__app-icon { flex: none; object-fit: contain; }
    .quick-armory-card__category {
      min-width: 0;
      overflow: hidden;
      color: var(--cb-text-muted);
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .quick-armory-card__slot {
      display: inline-grid;
      flex: none;
      place-items: center;
      min-width: 20px;
      height: 20px;
      margin-left: auto;
      padding: 0 5px;
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-sm);
      background: var(--cb-surface);
      color: var(--cb-text);
      font-family: var(--cb-font-mono);
      font-size: var(--cb-font-xs);
      line-height: 1;
    }
    .quick-armory-card__body {
      min-width: 0;
      min-height: 0;
      margin: 0;
      overflow: hidden;
    }
    .quick-armory-card__body--text,
    .quick-armory-card__body--code {
      padding: 8px;
      border-radius: var(--cb-radius-sm);
      font-size: var(--cb-font-sm);
      line-height: 1.4;
      overflow-wrap: anywhere;
      white-space: pre-wrap;
    }
    /* The body is a grid item (blockified), so the clamp lives on an inner box. */
    .quick-armory-card__clamp {
      display: -webkit-box;
      overflow: hidden;
      font: inherit;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: var(--quick-armory-preview-lines);
    }
    .quick-armory-card__body--text {
      background: var(--cb-surface);
    }
    .quick-armory-card__body--text:has(.cb-color-swatch) { display: flex; align-items: flex-start; gap: 8px; }
    .quick-armory-card__body--code {
      background: rgba(var(--cb-primary-rgb), 0.08);
      color: var(--cb-text);
      font-family: var(--cb-font-mono);
      font-size: var(--cb-font-xs);
    }
    .quick-armory-card__body--image,
    .quick-armory-card__body--link {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: var(--cb-radius-sm);
      background: var(--cb-surface);
    }
    .quick-armory-card__thumbnail {
      display: block;
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    .quick-armory-card__skeleton {
      position: absolute;
      z-index: 1;
      inset: 0;
      border-radius: var(--cb-radius-sm);
      background: linear-gradient(100deg, var(--cb-surface) 20%, var(--cb-elevated) 50%, var(--cb-surface) 80%);
      pointer-events: none;
    }
    .quick-armory-card__image-empty {
      color: var(--cb-text-muted);
      font-size: var(--cb-font-xs);
    }
    .quick-armory-card__body--file { padding: 8px; background: var(--cb-surface); border-radius: var(--cb-radius-sm); }
    .quick-armory-card__file-details { min-width: 0; font-size: var(--cb-font-xs); }
    .quick-armory-card__file-summary { display: flex; align-items: baseline; gap: 6px; }
    .quick-armory-card__file-summary strong { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .quick-armory-card__file-summary span { flex: none; color: var(--cb-text-muted); }
    .quick-armory-card__file-preview { margin: 8px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--cb-font-mono); }
    .quick-armory-card__file-missing { display: block; margin-top: 4px; color: var(--cb-danger); }
    .quick-armory-card__body--file-image .quick-armory-card__file-details { position: absolute; inset: auto 0 0; padding: 6px 8px; background: var(--cb-surface); }
    .quick-armory-card__body--link .link-visual {
      border-radius: var(--cb-radius-sm);
    }
    .quick-armory-card__footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-width: 0;
      overflow: hidden;
      color: var(--cb-text-muted);
      font-size: var(--cb-font-xs);
    }
    .quick-armory-card__date,
    .quick-armory-card__domain {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .quick-armory-card__domain {
      margin-left: auto;
      text-align: right;
    }
    .quick-armory-empty {
      display: grid;
      place-items: center;
      width: 100%;
      height: 100%;
      margin: 0;
      color: var(--cb-text-muted);
      font-size: var(--cb-font-md);
      text-align: center;
    }
    .quick-armory-footer {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      min-width: 0;
      height: var(--quick-armory-footer-height);
      overflow: hidden;
      color: var(--cb-text-muted);
      font-size: var(--cb-font-xs);
    }
    .quick-armory-footer__position {
      flex: none;
      font-variant-numeric: tabular-nums;
    }
    .quick-armory-footer__hints {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 10px;
      min-width: 0;
      overflow: hidden;
      white-space: nowrap;
    }
    .quick-armory-footer__hints > span {
      display: inline-flex;
      align-items: center;
      gap: 3px;
    }
    .quick-armory-footer kbd {
      display: inline-grid;
      place-items: center;
      min-width: 18px;
      height: 19px;
      padding: 0 4px;
      border: 1px solid var(--cb-border);
      border-radius: var(--cb-radius-sm);
      background: var(--cb-surface);
      color: var(--cb-text);
      font: inherit;
      line-height: 1;
    }
    .quick-armory-feedback {
      position: absolute;
      inset: 0;
      display: grid;
      place-items: center;
      margin: 0;
      overflow: hidden;
      color: var(--cb-primary);
      font-size: var(--cb-font-sm);
      text-align: center;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .quick-armory-feedback--error { color: var(--cb-danger); }
    ${HISTORY_TIME_CSS}
    ${LINK_VISUAL_CSS}
    ${COLOR_SWATCH_CSS}
    @media (prefers-reduced-motion: reduce) {
      .quick-armory-lane-tabs__indicator,
      .quick-armory-stage__row,
      .quick-armory-card,
      .quick-armory-lane-tab {
        transition: none;
      }
      .quick-armory-card[data-entering][data-visible="true"] { animation: none; }
      .quick-armory-card__skeleton { background: var(--cb-elevated); }
    }
  `;
}
