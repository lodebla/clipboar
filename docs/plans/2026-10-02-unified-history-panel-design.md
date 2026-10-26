# Unified History Panel — Design

Date: 2026-10-02 · Branch: `polish/ux-code-cleanup` · Status: validated

## Goal

One history UI on every surface. The extension popup, the browser Tooltip and the
desktop Tooltip render the same Preact `HistoryPanel`; they differ only in their
wrapper and in their default density (Tooltip compact, popup detailed), which the
user can change per surface.

Non-goals: replacing Quasar (Settings, onboarding and pairing stay Vue), replacing
Electron, changing the Quick Armory.

## Context

- Two implementations of the same list exist today: popup `src/pages/IndexPage.vue`
  + `ClipboardItemCard.vue` + `TabBar.vue` + `SearchBar.vue` (Vue/Quasar), and Tooltip
  `src-bex/tooltip/App.tsx` + `ItemCard.tsx` + `ItemList.tsx` (Preact). Feature parity
  is already close: filters, multi-select, Quick Armory slot assignment, undo, density.
- The Preact Tooltip already runs on desktop (`DesktopTooltipShell.tsx`) through
  `SurfaceClient` (`src/shared/surface-client.ts`).
- One setting, `historyViewDensity` (default `"detailed"`), drives both surfaces and is
  synced browser ↔ desktop (`src-bex/browser-sync.ts`).
- Background invalidations reach only tabs (`browser.tabs.sendMessage` to
  `historySubscribers` / `quickArmorySubscribers`, keyed by `sender.tab.id`); the popup
  has no tab id and would get no live updates.
- The list is virtualized with a fixed row height per density (`ItemList.tsx`).

## 1. Architecture and components

`HistoryPanel` (`src-bex/history-panel/`, Preact) is `App.tsx` minus Tooltip-only
concerns. It owns search, tabs, filters, list, multi-select, slot assignment, undo,
feedback. Props: `client: SurfaceClient`, `actions: HistoryActions`, `density`,
`onDensityChange`, optional `headerSlot`. No positioning, input targeting or focus
lifecycle.

Wrappers:

- **Browser Tooltip** (`my-content-script.ts`): positioning, input icon, focus
  lifecycle, open/close guard; paste = insert into the targeted input.
- **Desktop Tooltip** (`DesktopTooltipShell.tsx`): lock state, settings drawer,
  runtime-owned IPC paste.
- **Popup** (`IndexPage.vue`): thin Vue page keeping the header (Settings, onboarding,
  pairing card); mounts `HistoryPanel` into a `<div>` with Preact `render()` and
  unmounts in `onBeforeUnmount`.

Removed: the list in `IndexPage.vue`, `ClipboardItemCard.vue`, Vue `TabBar.vue` and
`SearchBar.vue`, and the parts of `stores/clipboard.ts` / `composables/useMultiSelect.ts`
used only by that list (confirmed with LSP references before deletion).

## 2. Density and settings

- `historyViewDensity` is replaced by `tooltipDensity` (default `"compact"`, used by
  browser and desktop Tooltip, synced) and `popupDensity` (default `"detailed"`,
  browser only, not synced).
- Migration, once, in data-contract normalization: an existing `historyViewDensity`
  moves to `popupDensity` (the popup looks as before); `tooltipDensity` starts compact;
  the old key is dropped. An incoming sync payload still carrying `historyViewDensity`
  maps to `tooltipDensity`.
- Labels stay "Compatta" / "Dettagliata". Settings shows one choice per surface
  ("Tooltip", "Popup"); the desktop drawer shows only "Tooltip". Each surface's
  in-panel toggle switches between the two values and writes only its own key.

## 3. Data flow and errors

One action contract replaces the two callback families in `App.tsx`
(`onPasteItem`/`onPasteImage`/`onCopyItem` and
`onPasteRequest`/`onCopyRequest`/`onCopyItemsRequest`):

```ts
interface HistoryActions {
  paste(item: TooltipItem): Promise<ActionOutcome>;
  copy(item: TooltipItem): Promise<ActionOutcome>;
  copyMany(items: TooltipItem[]): Promise<ActionOutcome>;
  openLink(item: TooltipItem): Promise<ActionOutcome>;
}
type ActionOutcome = "done" | "copied-only" | "failed" | "handled";
```

The panel owns feedback (confirmation, toast, in-flight guard) from the outcome;
`"handled"` means the surface already gave feedback or closed.

- Browser Tooltip adapter: resolve payload via `SurfaceClient`, insert into target,
  copy fallback → `"copied-only"`, then close.
- Desktop adapter: IPC to main → `"handled"` (unchanged behavior).
- Popup adapter: `paste-to-active` to the active tab (current `IndexPage.vue` logic);
  the popup stays open; current messages kept ("Incollato", "Impossibile incollare.
  Riprova dalla pagina di destinazione.").

Live updates for the popup: it opens `runtime.connect({ name: "history-panel" })`; the
background keeps open ports next to the tab subscriber sets and posts
`tooltipHistoryInvalidated` / `quickArmoryInvalidated` to them; `onDisconnect` removes
the port. The BEX `SurfaceClient` accepts an optional port and `subscribe()` listens
on it.

Errors: query failure → existing panel error state on all surfaces; locked profile
unchanged (desktop); sleeping service worker → port reconnects on the next query;
undo unchanged via `restoreDelete`.

## 4. Compact mode

- Row height 64 → 40px (`COMPACT_ITEM_HEIGHT`): one line with ellipsis; small category
  badge (color + short label, full name in title/aria); images as 32px thumbnail;
  pinned shown on the badge; no source/time/language inline.
- Actions (copy/paste/pin/⋯) stay in the DOM, hidden via opacity + `visibility` until
  the row is hovered, has `:focus-within`, or is keyboard-highlighted
  (`aria-selected`). Row click still pastes. No reflow.
- Toolbar: in compact, date/pinned/source/language/reset filters move behind one
  "Filtri" button with an active-filter count; it opens an in-surface panel (inside the
  Tooltip shadow DOM), closes on Esc and returns focus to the button. Search, tabs,
  density toggle and multi-select stay visible. Detailed keeps the current toolbar.
- Preview strip: fixed ~88px area at the bottom (compact only) for the highlighted row:
  up to 4 lines of text or a larger thumbnail, plus source, time, language (editable
  for code). Follows arrows and mouse; `aria-live="polite"` only on keyboard changes;
  hidden with no highlighted row. Payload via the existing `payloadCache`. A fixed
  strip keeps the virtualized fixed row heights intact.

## 5. Testing

- Existing Tooltip unit tests (`tooltip-surface-client`, `tooltip-item-list`,
  `tooltip-useKeyboardNav`, `electron-surface-client`) move to `HistoryPanel` unchanged:
  they prove the extraction is behavior-preserving.
- New tests only for new behavior: density migration and sync mapping; outcome →
  feedback; popup port subscription and disconnect; filter panel Esc/focus return;
  preview following keyboard and mouse.
- Tests covering only deleted Vue code are deleted, not ported.
- Popup e2e (`popup-structure`, `-a11y`, `-actions`, `-console`, `-layout-shift`,
  `-large-history`): same scenarios on the new panel; existing `data-testid`/aria kept
  where possible.
- Tooltip and desktop e2e stay green unchanged through phase 1; height/position
  assertions are updated in phase 5.
- `popup-large-history` and `popup-layout-shift` are recorded before and after phase 3
  to measure the performance effect.

## 6. Phases

Each phase ends green and is committed; browser QA runs after user approval of a
scenario list.

| # | Phase | Visible change |
|---|---|---|
| 1 | Extract `HistoryPanel` + `HistoryActions`; browser and desktop Tooltip become wrappers | none |
| 2 | Background `history-panel` port; `SurfaceClient.subscribe` on the port | none |
| 3 | Popup mounts `HistoryPanel`; Vue list components deleted | popup = Tooltip in detailed |
| 4 | `tooltipDensity` / `popupDensity`, migration, Settings, desktop drawer, sync | Tooltip starts compact |
| 5 | Compact redesign: 40px rows, active-row actions, "Filtri" panel, preview strip | new compact |
| 6 | `ARCHITECTURE.md`, AGENTS.md test map and totals, `version:patch` for the build | — |

## Deferred (discussed, not in scope)

- Replacing Quasar with Vite + Preact (completes the single-UI path for Settings).
- Desktop runtime alternatives: Tauri 2 keeps the shared web UI; GPUI would need a
  separate native UI and a Rust rewrite of `src-electron/`. Revisit only with measured
  desktop memory/startup problems.
