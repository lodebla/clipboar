# ClipBoard Manager - Architecture

This document is the high-level map of the project. It should describe the current structure, data flow, design choices, and known gaps. It is not a changelog.

## Product Scope

ClipBoard Manager is a clipboard history manager with two intended surfaces:

- Browser extension: popup UI, content-script clipboard capture, an input tooltip for fast paste, and the keyboard-first Quick Armory carousel.
- Electron desktop app: Windows clipboard watcher, secure transactional profile repository, profile crypto lifecycle, and typed IPC surface.

The Electron composition root owns the repository writer, dependent lifecycle,
secure preload bridge, overlay/tray windows, adaptive clipboard capture, the
source-routed Windows paste runtime, and authenticated local browser sync.
Pairing, encrypted key handoff and the offline mailbox are implemented; real
Windows paste, installer and browser qualification remain release gates.

## Technology Stack

| Area | Main Choices |
| --- | --- |
| App UI | Preact 10, TypeScript/TSX, and a local hash view switch (`navigate` / `useHashView`); no framework router or store plugins |
| Build toolchain | Vite with `@preact/preset-vite` for renderer documents; esbuild for extension scripts and Electron main/preload; stable Rust/Cargo for the native host and Windows helper with MSVC or GNU Windows x64 linker |
| Browser extension | Manifest V3, `webextension-polyfill`, direct typed runtime messages, Chrome and Firefox manifest overrides |
| History UIs | One Preact `HistoryPanel` in the popup and both Tooltips; a shared Preact Quick Armory presentation with platform wrappers |
| UI state | Plain `ClipboardStore` with a Preact subscription hook for settings and bounded Settings slot-picker snapshots; history sessions use panel hooks |
| Local search | Exact substring below four characters; persisted full-text trigram index for fuzzy queries |
| Desktop | Electron, Node filesystem APIs, Web Crypto AES-GCM, PBKDF2, and an injected Windows DPAPI port |
| SPA debug | Plain Vite debug entry with a local WebExtension API mock backed by `localStorage` |
| Tests | Cargo unit/fixture tests and Clippy for Rust; Vitest for shared logic, Preact DOM and native binary integration; Playwright for extension, Electron E2E, and debug SPA probes |
| Styling | Namespaced plain CSS, shared Preact controls, `--cb-*` theme tokens, and local system font stacks |
| Icons | `@tabler/icons-preact` with stroke 1.75 throughout the Preact UI, including Settings and onboarding |
| Versioning | `package.json` is source of truth, synced to `src-bex/manifest.json` and `src/shared/version.ts` |

## Project Layout

| Path | Purpose |
| --- | --- |
| `src/` | Shared Preact pages, Settings/onboarding controls, and renderer entry modules |
| `src/App.tsx`, `src/router/index.ts` | Popup/debug view switch between history and Settings, with a not-found view; `navigate` and `useHashView` manage local hash changes |
| `src/pages/IndexPage.tsx` | Popup header/onboarding wrapper rendering the shared `HistoryPanel` directly in JSX |
| `src/pages/SettingsPage.tsx` | Browser settings, themes, tooltip options, shortcuts, category rules, and data clearing |
| `src/pages/DesktopSettingsPage.tsx`, `DesktopOnboardingPage.tsx`, `FirstRunPage.tsx` | Desktop-backed Settings, Phase B onboarding, and initial profile setup |
| `src/components/` | TSX settings, onboarding, pairing, shortcut recorder, security, and category-rule controls with namespaced CSS; `settings/SettingsSelect.tsx` and `settings/SettingsSegmented.tsx` wrap the shared choice controls |
| `src/stores/clipboard.ts` | Plain `ClipboardStore`, `createClipboardStore`, singleton `clipboardStore`, and `useClipboardStore`; settings persistence and bounded Settings slot-picker snapshots, not history-list filtering or rendering |
| `src/composables/` | Preact `useFeedback` and `useDesktopTheme` hooks |
| `src/entries/` | Production popup and independent desktop Tooltip, Armory, Settings, and first-run roots; `SurfaceRoot.tsx` supplies app CSS, choice-control styles, and `FeedbackHost` |
| `src/css/app.css` | Shared document layout and surface sizing; each page/control keeps its own namespaced CSS |
| `src/shared/` | Cross-surface types and pure logic, including data-contract normalization, history and Quick Slot contracts, message contracts, source context, category and code detection, and repository crypto envelopes |
| `src/themes/` | Theme registry and runtime `--cb-*` token application |
| `src/types/desktop-bridge.d.ts` | Renderer-facing `window.clipboardDesktop` interface; no Electron or filesystem access in UI modules |
| `index.html`, `src/main.ts`, `src/mock/browser-api.ts` | Debug-only entry installs storage/runtime/tabs/commands mocks and seeded demo data before loading the app |
| `popup.html` | Production extension entry; emitted as `www/index.html`, without the debug mock |
| `tooltip.html`, `armory.html`, `settings.html`, `first-run.html` | Independent desktop renderer documents built into `dist/desktop-ui/` |
| `vite.config.ts`, `vite.extension.config.ts`, `vite.desktop.config.ts` | Debug server, target-specific extension popup build, and desktop multipage build |
| `src-bex/` | Browser extension manifest, canonical history and Quick Slot background adapters, content script, and tooltip code |
| `src-bex/history-panel/` | Platform-neutral Preact history panel and `HistoryActions` outcome contract |
| `src-bex/tooltip/` | Shared panel list/cards/search/tabs/hooks, browser `SurfaceClient` adapter, and Tooltip styles |
| `src-bex/quick-armory/` | Preact Quick Armory carousel, background client, target actions, styles, and content-script controller |
| `src-bex/ui/` | Shared Preact controls, feedback host, `Select`, `SegmentedControl`, live dates, link visuals, and color swatches |
| `src-electron/` | Electron main process, clipboard capture/suppression services, crypto profile/key-store ports, transactional repository, preload, runtime composition, global shortcuts, and shared file sync |
| `native/` | Cargo workspace: `host` is the standalone native messaging relay, `dpapi` wraps raw CurrentUser DPAPI for Windows, and `win-helper` implements Windows paste/clipboard/file/DPAPI bridges |
| `scripts/`, `electron-builder.yml` | Explicit extension/Electron builds, version sync/bumping, native-host installer, debug runner/probes, and desktop packaging configuration |
| `tests/unit/` | Vitest shared logic, Preact pages/controls/hooks, stores, BEX helpers, and themes |
| `tests/e2e/`, `tests/e2e-electron/` | Playwright extension and desktop coverage |

## Entries and Builds

| Command | Entry and output |
| --- | --- |
| `npm run dev` | Plain Vite server at `http://127.0.0.1:9000/`; `index.html` loads the debug-only `src/main.ts` |
| `npm run build`, `npm run build:extension`, `npm run build:extension:chrome` | `scripts/build-extension.mjs chrome`; production `popup.html` / `src/entries/popup.tsx` becomes `dist/bex-chrome/www/index.html` |
| `npm run build:extension:firefox` | The same builder with the Firefox manifest override; popup at `dist/bex-firefox/www/index.html` |
| `node scripts/build-extension.mjs all` | Builds both extension targets; the CLI also accepts `chrome`, `firefox`, or `--target <target>` |
| `npm run build:desktop-ui` | Vite multipage build of `tooltip.html`, `armory.html`, `settings.html`, and `first-run.html` into `dist/desktop-ui/` |
| `node scripts/build-electron.mjs --skip-pkg` | Builds/copies desktop UI and bundles ESM main plus CommonJS preload with esbuild into `dist/electron/UnPackaged/`; runnable app for desktop E2E |
| `npm run build:electron` | The same Electron build plus the Rust native host and Windows helper, with per-user NSIS packaging through `electron-builder.yml`; installer output in `dist/electron/Packaged/` |
| `npm run typecheck` | `tsc --noEmit -p .` |

The extension builder merges the base manifest with the selected target, emits Chrome's module service worker or Firefox's classic background script, and keeps the content-script dependency graph in a single IIFE. Imported content-script CSS is combined with `src-bex/assets/content.css` at `assets/content.css`; OCR offscreen scripts and local asset paths retain their existing locations. Background communication uses direct browser runtime messages and ports, not a generated bridge.

Desktop windows load their own documents: `tooltip.html#/tooltip`, `armory.html#/armory`, `settings.html#/desktop-settings`, and `first-run.html#/first-run`. The identifying fragments remain part of their URLs, but do not select a shared renderer bundle. Only the Settings entry switches between its desktop Settings view and `#/onboarding`. Desktop UI modules use `window.clipboardDesktop`; Electron main/preload remain the desktop authority and the native host packaging is unchanged.

## Runtime Surfaces

### Browser Extension

The extension is defined by `src-bex/manifest.json`.

- The popup loads the Preact app from `www/index.html`, emitted from the production `popup.html` entry rather than the debug `index.html`.
- `src-bex/background.ts` is the only browser-extension authority allowed to read or write history and the v1 Quick Slot registry in `chrome.storage.local`. It composes the v2 history repository, `BrowserQuickSlotRepository`, shared query scheduler, thumbnail service, the native relay bridge, browser commands, and lightweight invalidation fan-out.
- `src-bex/browser-history-repository.ts` is the canonical browser adapter. It serializes mutations, initializes or loads only the current v2 schema, performs startup reconciliation, and hides physical catalog, payload, thumbnail, derived-index, and tombstone keys. Recapturing equal content reuses the existing canonical ID so pin, Quick Slot references, metadata (OCR text, snippet tag, source app included), payload address, and thumbnail state remain stable. Catalog entries carry `ocrText`/`files`/`sourceApp`/`snippetTag`/`positionId`; file payloads carry `files`. The catalog is kept in the query's order: pinned, newest, then `positionId ?? id`, then id. `setOcrText` and `setSnippetTag` rewrite one entry without moving it; snippet tags stay unique on every write (setter, capture, import, Undo restore reject with `SNIPPET_TAG_CONFLICT`, remote merges win over a local, not yet synced holder). `replaceItemContent` puts the clip under its new content id with the original's timestamp and `positionId` (the original's, else its id), so it keeps its place even among equal timestamps; it records `history:v2:pending-renames` for the Quick Slots and a sync edit for sync, and stores an Undo tombstone with `replacement: { from, to }` that restores the original as it was. Content another clip holds is refused ("Replacement content matches another clip"), raw-identical content is a no-op, and an edit the content id does not see (surrounding whitespace, line endings) rewrites the payload under the same id. The edit drops the old image's OCR text (Undo restores it). Sync edits (`history:v2:sync-edits`, `SyncEdit`) are ordered events with a unique id, written with the catalog: `from → to` for an edit or Undo (`from === to` in place), and `from: null` when a capture takes an edit's content again (it is a capture from then on, while the edit stays as the ancestry of edits made from it). `syncView` reads them with the catalog; `clearSyncEdits` removes exactly the events a sync pass read.
- `src-bex/browser-quick-slot-repository.ts` persists only slot-to-item-ID associations under `quick-armory:v1:slots`. Its `QuickSlotRepository` contract remains replaceable by a future adapter backed by `ClipboardItem` slot metadata.
- `src-bex/my-content-script.ts` runs on all pages. It reads clipboard data after copy events, injects the input icon, manages tooltip positioning and persistence, mounts the Preact tooltip, and independently mounts Quick Armory on the browser command.
- `src-bex/snippet-expansion.ts` expands browser-local `snippetsEnabled` tokens (`::tag`, only at start or after whitespace) in writable page fields, excluding passwords and IME composition. Every input eagerly prefetches a complete token through `SurfaceClient.getItemBySnippetTag`; a bounded 3-second positive/negative cache clears on received history/Armory invalidations and browser storage changes, including profile/key transitions while the Tooltip is closed. Positive cached matches replace exactly the token through `execCommand("insertText")` where supported, with native `setRangeText`/Range fallbacks and bubbling input events. Space retains native insertion; matched Tab keeps focus and matched Enter avoids form submission. A cold Space lookup replaces asynchronously only if the original token, text and caret remain unchanged. Cold Tab/Enter deliberately retain native behavior until a positive prefetched match exists: browser defaults cannot be canceled retroactively without also suppressing unmatched keys. Composed event paths support page shadow-root fields wherever the content script runs; frames use their own injected document.
- `src-bex/assets/content.css` provides content-script styling.
- Chrome uses a Manifest V3 module service worker. Firefox uses the `firefox` manifest override with background scripts and a different default tooltip shortcut.
- Quick Paste N uses the pure `src/shared/quick-paste.ts` resolver: any Quick Slot assignment switches all nine positions to explicit slots (empty/stale slots silently do nothing); otherwise positions are capture recency, ignoring pins, with display order breaking timestamp ties. Desktop defaults to `Control+Alt+1..9`. Core Tooltip/Armory/pause bindings remain an atomic group; numbered bindings register independently, so a taken default disables only that row and Settings marks it “Non disponibile”. Editing only numbered bindings does not release core registrations. `pasteForeground` captures a fresh target and uses the exclusive paste transaction, focus reactivation, suppression and copy-only fallback without showing a window. Before sending Ctrl+V, the Windows helper polls `GetAsyncKeyState` every 15 ms for Ctrl/Alt/Shift/Win release, bounded to approximately 600 ms; on timeout it rejects injection and the transaction retains the copied clip. Foreground identity is revalidated after waiting. Browser declares `paste-item-1..9` without suggested keys in both manifest command maps, resolves only the selected payload in background, and sends the existing `paste-to-active` content-script path with clipboard fallback enabled, targeting only the focused field. Browser Settings copies the Chrome binding URL; desktop Settings groups the nine recorders under “Incolla rapido”. Restricted browser pages without a content script retain the existing unavailable-paste behavior.
  Modifier polling returns immediately when no modifier is held, so Tooltip/Armory confirmations have no unconditional release delay. A helper deadline returns the normal `failed` injection result without killing the worker; existing paste feedback reports copy-only and later requests continue using the same helper.

### Popup UI

The popup, Settings and onboarding are Preact TSX. `App.tsx` uses the tiny `navigate` / `useHashView` switch for history (`#/`) and browser Settings (`#/settings`); unknown views render `ErrorNotFound.tsx`.

- `IndexPage.tsx` loads settings and renders `src-bex/history-panel/HistoryPanel.tsx` directly in JSX once ready. It owns the Settings header, `OnboardingTour.tsx`, memoized client/actions, and port cleanup on unmount. Browser pairing lives in `DesktopPairingCard.tsx` on the Settings page.
- `HistoryPanel` owns search, dynamic category tabs, date/pin/source/app/language/file-format filters, bounded list queries, multi-select, Quick Slot assignment, delete/Undo, and outcome-based feedback. Props inject `SurfaceClient` (its optional `getLinkPreview` feeds `LinkVisual`), `HistoryActions`, controlled density and its change callback, category rules, `dateDisplay` (`dateFormat` + `showAbsoluteDateInDetail` from shared settings; every wrapper passes it and updates it live), and optional header controls. Targeting, positioning, overlay closure and lock state belong to wrappers.
- `HistoryActions` provides async `paste`, `copy`, `pasteMany`, `copyMany` and `openLink`; bulk methods receive selected summaries in insertion order plus the separator preference. Outcomes are `done`, `copied-only`, `failed`, or `handled`. The panel prevents duplicate in-flight actions and owns confirmation/toasts, except `handled` means a wrapper already gave feedback or closed.
- Popup actions resolve original payloads through the client (one for single actions, the ordered selected set for bulk actions). Paste sends `paste-to-active` to the active tab and leaves the popup open; copy uses the clipboard payload writer; links open browser tabs. Its fixed 400×600 layout and flex-bounded panel keep the multi-selection action bar visible rather than adopting the browser tab viewport height.
- The popup opens `runtime.connect({ name: "history-panel" })`. Background tracks ports alongside tab subscribers and forwards history/Quick Armory invalidations, dropping disconnected ports. The BEX client subscribes through that port, reconnects on the next query after disconnection, and releases it when the panel unsubscribes.
- `createHistoryTabs()` and `src/shared/history-view.ts` provide shared category/action definitions. Filtering, keyboard navigation and multi-select belong to the shared panel hooks, not a second list or the settings store.
- Optional shared `colorCategory` (default off) exposes the non-exclusive `Colori` history tab and Quick Armory lane on both surfaces. `src/shared/color-detector.ts` validates whole text values up to 64 characters (HEX, RGB/RGBA, HSL/HSLA), rebuilding CSS-safe normalized output with strict channel/alpha ranges and at most four decimal places. Colors remain in Testo; no derived color fields are persisted. When enabled, shared `ColorSwatch` renders an outlined checkerboard-backed swatch alongside the value, with `Colore` badges (`COL` in compact rows) in history rows and Armory cards. Disabling the setting restores ordinary text presentation.
- `popupDensity` defaults to detailed and is browser-local; `tooltipDensity` defaults to compact and syncs between browser and desktop. Each surface toggle updates only its own setting. Browser Settings exposes both; desktop Settings and its drawer expose Tooltip only.
- Local `historyViewDensity` migrates to `popupDensity`, then disappears from normalized settings. Legacy incoming sync operations map it to `tooltipDensity`. Persisted browser replicas and desktop generations preserve the legacy register's HLC/value during key migration; a non-compact legacy winner gets a strictly newer durable compact reset, so snapshots, logs, offline outboxes and replay converge. Desktop validates original digests/envelopes before migration and commits the reset through the normal transaction path before opening completes.
- Compact rows are 40px with a one-line preview, short category badge, pin indicator, a link glyph (`LinkVisual` `icon`) for links (image clips use the taller full-width row below), and a short right-aligned live relative time that cross-fades with the actions. Actions (Tabler icons, 32px hit targets) remain in the DOM and reveal on hover, focus-within or keyboard highlight. Advanced filters live behind `Filtri` as `Select` menus with a leading icon (date, pinning, source, language); Escape closes an open menu first, then the panel, and returns focus. A preview strip follows the keyboard highlight or the hovered row (link clips render a `LinkVisual` tile), loads text through the payload cache and images through the thumbnail client, and announces keyboard changes only; it shrinks when the panel is short.
- Detailed rows retain source/language metadata, the full toolbar, a 40px link thumbnail, and a live date label: relative, plus the absolute date when `showAbsoluteDateInDetail` is on. Image clips get a taller row in both densities (compact 96px instead of 40px, detailed 168px instead of 108px): the thumbnail spans the full row width, center-cropped (`object-fit: cover`), with the badge, compact time and actions on opaque pills over it, and a hairline outline so light screenshots keep an edge. A thumbnail that would need more than a 2.5× upscale to cover the row (icons, narrow portraits) is shown whole (`is-whole`, `contain`) instead. The compact preview strip keeps showing the whole, uncropped image. Both densities share virtualization by cumulative row offsets (`rowOffsets`/`getVisibleIndexRange` in `src/shared/visible-range.ts`) and memoized cards; neither materializes the full history.
- The keyboard highlight exists only while the results list owns focus: with focus in search (or, in the browser Tooltip, in the host page's input) no row is highlighted, `aria-activedescendant` is absent and the preview strip shows only a hovered row. ArrowDown from search or the attached input highlights the first row and moves focus to the list. A highlighted row is a tinted background only (no border change) with a 120ms color transition; no keyframe sweeps, glows or scale pulses on highlight, hover or confirmation (a small check fades instead). Panel chrome and labels are Italian.
- Space on a result or its `Anteprima` action opens `history-panel/preview/PreviewOverlay.tsx`. Browser Tooltip previews are portaled into their own themed layer in the existing shadow host, independent of Tooltip geometry: a dimmed backdrop and centered `min(960px, 92vw)` × `min(760px, 86vh)` modal. Popup previews fill the shared surface. Desktop Tooltip previews request `SurfaceClient.setPreviewOpen` through validated Tooltip-only `tooltip:set-preview-open` IPC; the window controller centers/clamps on the current display work area and restores exact pre-preview bounds, without persisting temporary geometry or hiding during resize. Focus returns to the same selected results list; Space/Escape respect typing targets and dirty edits require inline discard confirmation. Motion respects reduced-motion preferences.
- Original payloads load only when opened; locking cancels pending reads and removes private content/context. A replacement committed across a lock still forwards its mutation receipt, without plaintext, so Undo and replacement selection survive. Text/link/code edits save through `replaceItemContent` and the panel’s shared Undo. Case transforms and snippet tags appear only for text clips, in the compact toolbar above the full-height editor. Code uses selectable numbered, language-highlighted lines; edit mode skips tokenization and uses a full-height plain textarea. Header badges are singular, source metadata uses site favicon/domain or desktop app icon/name/window title, and scrollbars/keycaps/header controls share Tooltip styling.
- Image previews use a responsive two-column layout: contained original image over a themed transparency checkerboard, then metadata, selectable OCR text and resize/conversion actions; below 700px the columns stack. Tested helpers enforce integer dimensions from 1 to 16384px and the 32-megapixel canvas bound for both resize and conversion. Aspect-locked resize presets and PNG/JPEG/WebP conversion (JPEG quality and white transparency background) create a **new image capture**, never replace the original. `SurfaceClient.addDerivedImage` validates raster-only base64 URLs under a dedicated 16 MiB character cap (`shared/derived-image.ts`); browser dispatch reuses repository `put`, desktop Tooltip-only `history:add-derived-image` reuses transactional add/content identity, thumbnails, OCR and sync. Only that IPC channel may exceed the generic 1 MiB request cap. The panel clears filters and selects the new clip. File previews remain read-only lists with captured text and live desktop availability.
- `src-bex/ui/` holds Preact primitives shared by history, Quick Armory, Settings and onboarding. `controls.tsx` exports `Button`, `Dialog`, `TextField`, `Toggle`, `Slider`, and `Tooltip`; dialogs portal into `document.body`, trap focus and restore it on close. `HistoryTime` is the live date label over `src/shared/history-date.ts` and re-renders only at its own unit boundary. `LinkVisual` (`tile` / `thumb` / `icon`) draws a local, network-free tile (hue-tinted site monogram, host, path via `describeLinkTarget`) and upgrades to the page image, site icon and title when the link-preview loader returns one. `Select` is a menu button plus listbox popover with optional icon, swatch and description per option, selected check and typeahead; it portals into the trigger's shadow root or `document.body`, copies `--cb-*` variables and flips above when space is short. Escape closes only the menu. `SegmentedControl` is a radiogroup for 2–3 short options with a thumb that slides by `transform`. Settings wrappers add labels, helper text and optional search over those same controls; native `<select>` is not used.

`ClipboardStore` is a plain subscribable class, not a history UI model. `createClipboardStore()` creates isolated instances, `clipboardStore` is the application singleton, and `useClipboardStore(store?)` subscribes through Preact's `useSyncExternalStore`. `updateSettings` or replacing a store property publishes a revision; history surfaces keep query/filter/selection state in their own hooks. Settings alone loads a bounded summary page and Quick Slot views for its picker. `SurfaceRoot.tsx` installs the shared CSS and `FeedbackHost`; `useFeedback` uses that shared deduplicated notification channel.

Local settings edits stay authoritative until storage acknowledges the matching field values. Incoming synchronized settings still update untouched fields, but an earlier save acknowledgment cannot reset a newer slider/keyboard edit. Settings reset uses the same `updateSettings` path.

Sliders update their local setting on `input` and persist only on the native `change` commit, after the current value has been applied.

### SPA Debug Mode

`npm run dev` starts the plain Vite server on port 9000. The debug `index.html` loads `src/main.ts`, whose first side-effect import installs `src/mock/browser-api.ts` before static app imports evaluate. The mock supplies storage/runtime/tabs/commands APIs and seeds demo data in `localStorage`. Its history-panel ports and query/payload/thumbnail handlers use the same `HistoryQueryService` and `ThumbnailService` as the extension over a local debug repository; `ClipboardStore` retains only settings and bounded Settings slot-picker snapshots. The production `popup.html` / `src/entries/popup.tsx` entry imports no mock. Debug mode does not validate real extension permissions, service-worker behavior, content-script injection, or native messaging.

### Content Tooltip

The tooltip currently has two layers:

- DOM shell (imperative), `src-bex/my-content-script.ts`, function `createTooltip()`: creates the extension-owned `#clipboard-manager-tooltip-host` and attaches an open Shadow DOM; builds the inner tooltip container from an `innerHTML` template string — the `.clipboard-tooltip-header` (title "Clipboard History" plus a `.header-actions` row with the dock / pin / reset / close buttons, each with inline SVG icons), the `.clipboard-tooltip-body` wrapper, the `.resize-handle`, and a `<style>` element populated by `generateTooltipCSS()` for theme injection; wires behavior with `addEventListener` and holds state in the DOM (docking/pinning via `classList.add/remove("docked"/"pinned")`, drag/resize/positioning via inline `style` mutations); owns the Preact lifecycle by mounting the root into `#TOOLTIP_ROOT_ID` inside the body on open and rendering `null` on close/unmount. This layer owns the extension-owned frame, not history content.
- Preact UI (declarative), `src-bex/history-panel/HistoryPanel.tsx`: mounted into `#TOOLTIP_ROOT_ID`, with shared primitives in `src-bex/tooltip/`. Search, tabs, filters, list, selection and Undo are declarative. History reads/mutations use the injected `SurfaceClient`, never direct storage; fixed-height windowing and memoized cards bound DOM and rerenders. Browser and desktop Tooltip wrappers supply actions and the shared Tooltip density.
- The content script passes normalized `settings.categoryRules` into the Preact tooltip. Tooltip keyboard navigation receives the current dynamic category order, while category selection continues through the shared history view model without direct storage reads. Its Quick Slot picker also uses the `SurfaceClient` and summary-only responses, never direct slot storage access.
- Platform-neutral seam: `HistoryPanel` receives its `SurfaceClient` directly; it imports no browser, Electron or filesystem API. `createTooltipHistoryRequester()` adds a session client ID and monotonic tokens. Clients supply bounded queries, per-ID payloads/thumbnails, delete/Undo, explicit pin state, Quick Slots and invalidations. BEX adapts typed runtime messages and an optional popup port; Electron adapts the narrowed `window.clipboardDesktop` bridge. History invalidations refresh the active page; subscriptions release on unmount. Wrappers supply paste/copy/link actions separately from the history client.

The content script no longer renders history items imperatively. Preact is the only tooltip history renderer; the DOM shell remains responsible only for the frame: drag, resize, dock, close, reset, positioning, always-on-top, theme-style injection, and mounting/unmounting the Preact root.

### Responsive tooltip data flow

Popup and tooltip request pages of 30 lightweight summaries from `HistoryQueryService`. Summaries contain catalog metadata and bounded text previews, never original image data. Concurrent cold queries share one catalog/index Promise; per-client scheduling coalesces requests that have not started, and UI tokens reject stale responses. Queries shorter than four normalized characters are exact-only. Longer queries use the selected `TrigramHistorySearchEngine`, with exact matches ranked first and pin/timestamp/stable order as tie-breakers. Search-result previews may read only the returned text payloads to center a bounded 512-character context around an exact match.

Image cards and the compact preview strip never use the payload endpoint for preview. Mounted/visible rows request persisted thumbnails through a session client with concurrency two and overscan two. Background generation runs at concurrency one, bounds output to 640x480 (sharp across a full-width row), tries WebP quality 0.75 then PNG, and persists previews no larger than 128 KiB and half the original encoded payload; a full-size rendition over those limits is retried once at half size before the item is marked failed. Thumbnails made under the earlier 320x240 bound stay valid; only new ones are larger. Thumbnail state advances `mediaRevision`, not history/search revision. Original image payloads are fetched only for explicit actions, export or native synchronization; compact text previews use the session payload cache.

The content-script creates the imperative shell once and reuses it across openings, preventing document drag/resize/outside-click listeners from accumulating. Preact is unmounted on close but its host is retained. Keyboard navigation is scoped to the Preact root so search input events are delivered normally. Paste-mode opening and final insertion both validate that the target is still connected and editable.

Tooltip opening has two explicit focus contracts. `auto-focus` is attached mode: the page input/textarea/contenteditable keeps focus, its complete current `.value` or `.textContent` initializes the Tooltip query, and exactly one target `input` listener mirrors subsequent complete text into the debounced history search without cancelling or synthesizing page events. The listener is detached before target/origin changes and on every hide path. `explicit` is command/icon/copy mode: the Tooltip search field autofocuses and owns keyboard query input. The content-script message path marks explicit toggles separately from the existing paste/copy action mode.

**What "single source of truth" means today, and what it does not.**

- Consolidated: the data pipeline (search, filters, counts, ordering via shared `history-view`) and history-item rendering (Preact is the only item renderer).
- Not consolidated: the shell/cornice. The header, the dock/pin/reset/close buttons, the resize handle, drag, positioning, docking, always-on-top mode, and theme-style injection are still imperative — built from an HTML string, driven by `addEventListener`, and kept in `classList` plus inline styles. They sit outside Preact's state and reconciliation.
- Consequence: header control state (docked / pinned) and tooltip geometry live in the DOM rather than in Preact state, so they cannot be driven by the same props and callbacks as the rest of the tooltip and must be kept consistent with Preact by hand. Two rendering paradigms still coexist in one Shadow DOM: an imperative shell wrapping a declarative app.
- To fully consolidate, the header and resize/drag handle would move into Preact (for example a `TooltipShell` component), with the content script reduced to creating the host and Shadow DOM, mounting the root, and passing close / reset / dock / pin / position as callbacks and props. This is the open item tracked under "remove or isolate legacy tooltip rendering code" in Recommended Next Phases.

The browser Tooltip is mounted exclusively inside `#clipboard-manager-tooltip-host`, created lazily by the content script. `HistoryPanel.tsx` is a pure exported component and never auto-mounts into generic host-page selectors such as `#app` or `#root`. Structure, Preact root, theme variables and Tooltip CSS live inside the host Shadow DOM. Outside-click handling uses the event composed path because Shadow DOM retargets events to the host. Input-anchored placement (`positionTooltip`) uses the preferred side when the stored size fits, otherwise the roomier side with the height it allows (at least 260px, overlapping the input if needed), and always keeps the Tooltip inside the viewport; a stored size larger than the viewport is shown at the largest size that fits. The default size is 520×520.

Tooltip search, counts, ranking, filters, highlights and density render through the shared panel. The in-panel density switch updates controlled `tooltipDensity`; the browser wrapper persists it in sync storage, and the desktop wrapper uses settings IPC. No density window event or separate imperative header toggle remains. Delete/bulk delete show a six-second Undo toast; unmount clears the session Undo state. Header controls remain wrapper-owned with SVG icons, focus rings and ARIA state.

### Feature data contracts

`src/shared/types.ts` defines bounded optional clip metadata for OCR (`ocrText`,
image-only, 20,000 characters), desktop file references (`files`, 1–100 entries,
with newline-joined paths as content), desktop source apps (`sourceApp`, including
sensitive window-title context), and unique lowercase snippet tags (`snippetTag`,
32 characters). Shared guards in `data-contracts.ts` validate these fields at
repository, sync and IPC boundaries. File preview text and source window titles
are clip data, not diagnostics. App icon bytes are cached separately by executable
and never embedded in a clip.

Catalog summaries retain these fields, payloads include file references, and
encrypted desktop catalogs/payloads/search indexes and operation envelopes protect
them with the existing profile crypto lifecycle. Search documents index image OCR
instead of original image bytes, plus file names/extensions/text previews, snippet
tags and source-app context. File type categories, history badges and Armory lanes
are valid across surfaces; file capture/paste and richer previews remain separate
feature components.

Repository metadata operations preserve timestamp/order: `setOcrText`,
`setSnippetTag`, and `getItemBySnippetTag`. `replaceItemContent` changes the
content-derived identity while preserving timestamp, pin/category/source/tag and
Quick Slot associations; its opaque Undo restores the original. Replacement
identity is carried in `HistoryMutation.replacement`, and sync uses explicit
replacement and independent metadata registers rather than treating asynchronous
OCR as a recapture.
An internal bounded `positionId` preserves the original identity's tie-break
position when editing clips with equal timestamps. Replacements carry it through
storage/sync; ordinary recapture resets it, and Undo restores the original value.
Same-ID payload edits and their Undo also emit `clip-replace`, preserving the
existing lineage rather than turning an edit into a new capture. Both repositories
reject whitespace-only replacement content with `Invalid clip content`.

Settings normalization and namespace splitting remain in `data-contracts.ts` and
`desktop-settings.ts`: `ocrEnabled` (true), `colorCategory` (false), and
`multiPasteSeparator` (`newline` / `space` / `none`, default newline) are shared
and synced. `snippetsEnabled` (true) is browser-local; bounded normalized
`ignoredApps` (empty by default) is desktop-local. Both history density preferences
accept `cards`. Cards form a responsive two-column grid at 340px and above,
otherwise one column. The list virtualizes whole 164px cards with 12px gaps
through cumulative `rowOffsets`; keyboard arrows move within/across rows without
horizontal wrapping. Cards use 96px previews, overlay badges/hover actions and
one-line source/time/pin footers, with a local source glyph when no app/site icon
is available. The icon-only density control preserves named
radio semantics. Empty built-in tabs are hidden; user-defined categories remain.

Multi-select keeps insertion order in its ID set, shows selection numbers and
passes that order to both paste and copy. Wrappers resolve original payloads and
join non-image content with the shared separator; image exclusion is announced
inline. Paste uses the existing target insertion/desktop transaction, not a new
capture. Browser drag exports original text as `text/plain` and links additionally
as `text/uri-list`. Text/link/code rows remain draggable without mount-time payload
reads. Complete summaries shorter than the 512-character catalog cap export
synchronously. Hover/pointer-down/focus intent prepares uncertain/truncated
originals; if not yet ready, dragstart cancels rather than exporting a prefix,
and a subsequent gesture exports the loaded original. Search context previews
at the boundary with generated ellipses also require the original.
Browser images are draggable only when a raster data URL
is already available and at most 128 KiB; summary-only image rows are not
draggable and never fetch original bytes just for drag.

Desktop image drag uses Tooltip-only `history:start-image-drag` with an ID-only,
exact-key validated request. Main resolves the original unlocked image and
thumbnail, writes an opaque exclusive file under `userData/image-drag/drag-*`,
then calls `webContents.startDrag`. On Windows/Linux, Electron's synchronous
native drag loop returns after completion/cancellation; cleanup runs in `finally`.
Startup and quit sweep crash leftovers. Directories are 0700 and files 0600;
Windows relies on the private user-profile ACL. Unlocked encrypted profiles
intentionally expose plaintext during the native transfer; a crash extends that
window until the next startup sweep. Unlink is not secure erasure, and receiver
copies, filesystem recovery and backups are outside this lifecycle. macOS has
no exposed native completion callback, so its bridge advertises no image-drag
capability and rejects before reading/materializing plaintext.
The shared row marks active DOM/native gestures synchronously. Tooltip blur reads
only this boolean from its trusted renderer and keeps the source window visible;
native image state lasts until the IPC promise completes, not cancelled DOM dragend.
Desktop Tooltip Escape is registered during layout commit so a just-shown shell
can be dismissed before passive initialization/settings effects run.


### Offline image OCR

New image captures on their capturing surface enter `src/shared/ocr-queue.ts` only when shared `ocrEnabled` is enabled (default on). The queue retains IDs, not image bytes, bounds pending work to 16 clips, runs one recognition at a time, and yields 500 ms between jobs. It reads the original payload immediately before recognition, rechecks enablement/profile access and live image membership before writing, collapses whitespace, caps at 20,000 UTF-16 units without splitting a surrogate pair and calls `setOcrText`; no recapture or timestamp change occurs. Imports, sync arrivals and old history do not enqueue OCR. Synced OCR remains private clip metadata. Deletion, opt-out, lock or shutdown discard stale results; idle workers terminate after 30 seconds. A recognition exceeding 120 seconds releases its engine and lets the next queued capture proceed.

The browser uses `src-bex/ocr-recognizer.ts` and a private MV3 offscreen document (`assets/ocr/offscreen.html`, `WORKERS` reason) because service workers lack the image/worker DOM APIs Tesseract needs. `ocr-offscreen.ts` creates a dedicated Tesseract worker with local engine/model URLs and no Blob worker URL. Its private port keeps active jobs alive with content-free heartbeats; idle release closes the document. Firefox uses a hidden extension iframe in its DOM background page. Chrome declares `offscreen`; both manifests allow only local scripts/workers plus `wasm-unsafe-eval`.

Electron main composes the same queue around `src-electron/ocr/recognizer.ts`: recognition and Tesseract initialization run in worker threads, not main. Self-contained Node workers use the local LSTM core and models without installed runtime packages or a CDN. Generated third-party assets live under `vendor/ocr-desktop`, outside audited first-party source roots. `scripts/build-electron.mjs` copies them beside the UnPackaged main bundle; electron-builder excludes that copy from ASAR and places one copy under `resources/ocr` via `extraResources` in `electron-builder.yml`. The resolver handles source development, UnPackaged and installed paths. Permanent error/exit listeners reject active work, discard crashed workers and enforce a one-second retry backoff; failed engine initialization is not cached on either surface.

`scripts/prepare-ocr-assets.mjs` regenerates checked-in assets from Tesseract.js 6 and `tessdata_fast` 4.1.0 integer LSTM `ita`/`eng` models, retaining licenses. The non-SIMD LSTM core avoids shipping duplicate SIMD/legacy engines; browser uses an external WASM sidecar instead of an embedded base64 duplicate. Runtime performs no remote downloads or persistent model-cache writes. Engine/model assets add 6,372,966 bytes in BEX plus its previously measured 81,446-byte offscreen entry, and 6,612,481 bytes in Electron (uncompressed, excluding small integration/UI glue).

Both Settings pages expose “Riconosci il testo nelle immagini” with local-processing copy. The shared compact image preview shows only “Testo riconosciuto” when text exists; it does not expose the recognized text or fetch the original. Focused fake-recognizer tests cover serial/bounded scheduling, deleted/locked/disabled skips, normalization/cap and idle teardown. `tests/e2e/ocr-capture.spec.ts` generates a text image, captures it through BEX, checks recognized/searchable text with networking offline and asserts no remote requests.

### Quick Armory

Quick Armory is a separate Preact content-script surface for the `toggle-armory` command. Its v1 boundary is deliberately narrow:

- The browser background owns the v1 Quick Slot registry in local extension storage.
- Popup, tooltip, and Quick Armory use typed messages; content scripts never read slot storage directly.
- Quick Armory mounts in its own Shadow DOM host and never reuses tooltip host or keyboard state.
- Armory sessions contain catalog summaries only; original payload retrieval happens only on confirmation.
- `QuickSlotRepository` is replaceable by a future adapter backed by `ClipboardItem` slot metadata.

The `toggle-armory` command sends `quick-armory:toggle` to the active tab. The content script captures `findActiveTextInput()` once on receipt, hides any open tooltip, and mounts the controller exclusively in `#clipboard-manager-quick-armory-host` with its own open Shadow DOM. The background builds chronological, assigned, or mixed circular sessions from the catalog snapshot, the 1–9 slot registry, and synchronized `armoryMode` / `armoryHistoryLimit` settings. It sends type-only `clipboard:quick-armory-invalidated` notifications only to subscribed pages after an applicable history or slot mutation.

The controller subscribes only while mounted, fetches a new summary session after invalidation, preserves the selected item ID when possible, then falls back to the former valid index or session default. It reads theme, `armorySize`, date display and link-preview availability from the content-script settings through `getSettings()` and re-renders on settings changes (`refreshSettings()`). Original clip content is never stored in its session or UI state: `QuickArmoryApp` requests exactly one payload only on confirmation. The controller revalidates the opening target immediately before action; text inserts into writable text targets, images insert into contenteditable targets or are copied for regular text inputs, and stale/non-editable targets safely copy the payload with user feedback. Shared target-parameterized actions keep the tooltip's existing copy/paste wrappers independent of Armory state. A capture-phase `pointerdown` outside the host (composed path), registered after mount and removed on close, closes the HUD.

`QuickArmoryApp` (shared by browser and desktop) is a fixed-size HUD: the panel, cards and footer have constant dimensions per shared `armorySize` (`standard`: 3 visible cards; `large`: 5 larger cards with more preview lines), so content, feedback and empty states never resize it.

- Ring (`Carousel.tsx`): cards are keyed by clip ID and absolutely positioned by their offset from the selection (`--offset`, `--step`, scale/opacity by distance), with one hidden card beyond each edge. Offsets are the shortest circular distance; ties (even counts) fall on the side opposite the last movement, and a card whose offset jumps by more than one step (wrap-around) moves without a transition. Moving right/advancing slides every card left with a `--cb-motion-slide` / `--cb-ease-out` transform transition; one clip shows once, two never duplicate. Hidden cards do not request thumbnails or link previews, and a card sliding out keeps what it already shows.
- Lanes: lane 0 is the mode ring (`session.entries`, label from `QUICK_ARMORY_MODE_LABELS`); further lanes come from `session.lanes`, built by `buildQuickArmorySession` as the newest `armoryHistoryLimit` clips per category (link, image, code, text, then custom rule categories; exclusive categories leave the type lanes; empty lanes omitted). A vertical rail lists lanes with counts. ArrowUp/ArrowDown (or vertical wheel) change lane without wrapping: the old row leaves and the new one arrives along the same direction through the Web Animations API, and each lane keeps its own carousel instance so shared clips never slide sideways during the swap. Each lane remembers its selection by clip ID for the open session; `selectedIndex`/`onSelectIndex` props describe lane 0 only, so controller/desktop refresh logic is unchanged. Number keys jump to slots in lane 0.
- Cards: header (Tabler type icon, label, custom category or code language, slot keycap), body (line-clamped text or code, image thumbnail with skeleton, `LinkVisual` tile), footer (`HistoryTime` compact date, source domain). Clicking a side card selects it, clicking the selected card confirms, horizontal wheel steps cards. The footer shows position, key hints, and transient feedback in place.

### Electron Desktop

Desktop capture records optional `sourceApp` (friendly executable name, absolute path and sensitive window title) with the clip. `clipboard/windows-clipboard-reader.ts` owns a bounded STA `clipboard-win-helper.exe clipboard --owner-pid <electron pid>` worker: a separate bounded startup deadline (30 seconds by default) excludes startup from the 1.2-second request deadline, and `ClipboardWatcher.prepare()` warms it before the pre-start baseline. Invisible clipboard-owner windows are skipped in favor of the foreground process; `FileDescription`, then `ProductName`, then the executable basename supplies a name capped at 160 UTF-16 units; window titles are capped at 512. Owner metadata, at most 100 `CF_HDROP` file paths and clipboard sequence share one snapshot. A changed sequence returns `"stale"`; busy clipboard access retries for about 50 ms. After sampling text/image or file paths, the watcher checks the revision before asynchronous persistence. Lookup failures omit app metadata without breaking otherwise-valid captures, and our own process is excluded. Ignored observations are tracked by native revision rather than successful-content dedup, so a later allowed copy of the same value remains eligible. Titles are encrypted clip metadata, shown as escaped source context and never diagnostics. macOS/Linux currently omit source-app attribution.

`sourceApp` remains optional through desktop history/catalog query pages and `QuickArmoryEntry` session summaries; exact-key IPC validators accept only the shared source-app contract. `history:get-app-icon` serves Tooltip and Armory, while main restricts lookup to executable paths referenced by unlocked history and retries Windows extended/normalized path forms when `app.getFileIcon` rejects the stored path. Tooltip shows app icon and name in detailed rows, cards and preview, never compact rows; Armory uses the app icon instead of the type icon when available. Watcher diagnostics export only `ok`, `timeout`, `failed` and `no-owner` outcome counts; titles, paths and clipboard contents are excluded.
Before starting native capture the runtime awaits `ClipboardWatcher.prepare()` to warm the bounded worker and obtain the pre-start file baseline. Resume notifications and the public resume method likewise await the native baseline; polling seeds that baseline's own paths, not whichever file revision happens to arrive first, then reads a separate current snapshot. Explicit stale snapshot results retry without unattributed capture.

Desktop-local `ignoredApps` uses shared executable normalization for Settings and Windows capture gating, where source-app metadata is available. The “App ignorate” Settings section uses an exact-validated, Settings-only picker with a main-owned file dialog and returns bounded icons only for persisted paths; renderers cannot provide dialog options or request icons for arbitrary paths.

Explorer file copies are captured before text/image formats through the native Windows file-drop list (`DragQueryFileW`, predefined `CF_HDROP`), not Electron's registered-name `readBuffer` format lookup; `FileNameW` is an alternate-format fallback. `clipboard/file-capture.ts` preserves ordered Unicode paths, extracts file metadata, marks image previews for item-keyed thumbnail generation and reads at most 16 KiB from recognized text/code files no larger than 1 MiB into a 40-line/4096-character preview. References, not file bytes, are clip payloads; image renditions remain derived thumbnail records. Unavailable image files do not prevent sync/history loading. The shared File tab supports format and app filtering, with source-app icons/context and file metadata in history rows; image files use the same tall thumbnail rows and compact thumbnail-only strip as images.

File paste uses the existing exclusive paste transaction. On Windows a bounded STA helper writes a file-drop list; macOS/Linux copy the exact newline-separated paths as text. Availability is evaluated at use time, not persisted or synced: a missing reference falls back to copy-only and “File non più disponibile”. The id-only `history:get-file-availability` endpoint is restricted to the Tooltip and Quick Armory renderers. File content identity/dedup is type-aware and preserves path whitespace exactly rather than applying text normalization.

The file-list writer invokes `clipboard-win-helper.exe write-files` and passes UTF-8 JSON paths through stdin, never interpolated executable code. The helper writes a wide `DROPFILES` block with a double-NUL terminator through `GlobalAlloc(GMEM_MOVEABLE)` and `SetClipboardData(CF_HDROP)`, transferring allocation ownership only after success. The caller retains its five-second timeout and `FILE_CLIPBOARD_WRITE_FAILED` error. Missing-file Copy and Paste keep the overlay visible with explicit feedback. For nonretained Armory pastes, native file readback compares the exact ordered list before restoring the saved text/image clipboard, so an externally changed list is not overwritten.

Electron entrypoint: `src-electron/electron-main.ts` composes `createAppRuntime()` (`src-electron/runtime/app-runtime.ts`) after `app.requestSingleInstanceLock()` succeeds, so exactly one process owns the transactional repository. A denied second instance quits while the accepted instance receives `second-instance` and opens Settings (tray-first: there is no main window). Startup order is repository, crypto/settings, query/mutation, paste, shortcuts (before IPC so shortcut edits are gated), IPC, overlays, tray, watcher, sync; shutdown reverses that order and awaits the repository close/flush before the process exits. Renderers reach services only through the validated `window.clipboardDesktop` preload bridge (`electron-preload.ts` + `src-electron/ipc/`, with the UI interface declared in `src/types/desktop-bridge.d.ts`): every request and response is validated fail-closed against the frozen contracts, unknown fields and malformed identifiers reject with `INVALID_IPC_PAYLOAD` before a controller runs, and event invalidations are validated before broadcast and delivery. Runtime-owned adapters supply adaptive clipboard capture, persistent pause state and one-shot internal-write suppression, target capture and paste transactions, and sync; none depends on renderer stores or hooks.

`src-electron/clipboard/clipboard-watcher.ts` is the main-process polling boundary. It injects the Electron clipboard port, the repository, desktop settings, and shared-settings accessor; it never imports renderer stores, UI hooks, renderer state, or browser globals. A start samples the current text/image values as the deduplication baseline, then polls at 250 ms for three seconds after a change or activation, 750 ms while active, and 2 seconds after 60 seconds without clipboard activity. Pause persists `DesktopSurfaceSettings.watcherPaused`; values observed while paused become the new baseline and are not backfilled on resume. Text captures run `identifyCategory()` with repository-owned shared rules and omit `sourceContext`; image captures persist the data URL directly. A value joins the watcher deduplication baseline only after a successful repository transaction, so transient failures remain eligible for retry; intentionally suppressed internal writes join immediately. The default desktop repository enables normalized-content deduplication as the persistent defense across runtime sessions.
`DesktopSettingsService` publishes durable watcher-pause changes to the watcher in-process. A persisted resume seeds the clipboard at that boundary, before the settings update returns, so a value copied while paused is never retro-captured while a later copy remains eligible; polling is the fallback for non-notifying settings ports, and watcher stop removes the subscription. A monotonic pause-state revision prevents an older asynchronous settings snapshot from overriding a newer persisted notification. A separate lifecycle generation invalidates continuations already in flight at stop or restart, including between sequential text/image captures, so they cannot begin repository transactions after teardown. Text classification revalidates both lifecycle and pause state before starting its transaction, preventing a delayed shared-settings read from writing after pause completes. Clipboard read, capture, and settings-persistence failures expose fixed non-sensitive status codes; read failures do not abort startup or the polling loop.

A failed start/resume clipboard read leaves that type's baseline pending: the first later successful sample is adopted without capture, preserving the no-backfill boundary through transient native read failures. Text and image paths both revalidate pause immediately before starting a repository transaction. Desktop settings updates serialize the complete read/merge/atomic-write/notification sequence, so concurrent IPC/tray patches cannot lose fields or suppress the final durable pause notification.

`src-electron/clipboard/write-suppression.ts` stores one-shot, type-qualified keyed fingerprints; paste transactions arm them with a five-second expiry so a token outlives the watcher's two-second idle poll plus one sample. `clipboard-capture.ts` produces HMAC-SHA-256 fingerprints from an injected runtime key. The watcher marks suppressed writes as seen before consuming them, so a temporary paste payload cannot be recaptured after expiry. `createPasteRuntimeComposition()` injects the same suppression registry and the same fingerprint function into both the watcher and paste transactions; Electron image writes return their normalized physical data URL so staging suppression and the restore guard hash the same representation that the watcher later reads. The registry therefore accepts independent one-shot entries for a temporary Armory payload and its safe clipboard restoration without a second deduplication authority.

`src-electron/paste/` owns the desktop paste path. `createTargetCaptureService()` rejects any foreground window owned by an excluded process (the runtime passes Electron's browser-process pid, which owns the overlays, main window, and tray menu), replaces adapter-supplied identity metadata with a fresh ID, generation, and timestamp, copies optional caret bounds, and deeply freezes the completed lease. `createOverlayLeaseCoordinator()` captures before either overlay is shown, batches overlapping cross-source captures before any overlay can take foreground focus, and stores independent exact leases for Tooltip and Quick Armory; hide, focus, and settings activity do not rewrite them. A failed or self-owned capture stores a `null` lease but still opens the overlay. Global shortcut and tray openings use that coordinator. The runtime selects `createWindowsKeystrokeAdapter()` on `win32` and `COPY_ONLY_TARGET_ADAPTER` elsewhere, so macOS/Linux overlays open and confirm as copy-only.

The renderer's `paste:execute` request is `PasteExecuteRequest { itemId, source }` only. Electron main source-routes to the coordinator's stored lease, resolves the payload through the repository (which throws while an encrypted profile is locked → `permission-denied`/`payload.unavailable`; a missing or mismatched item → `unsupported`/`payload.missing`, clipboard untouched), and reads `autoPasteEnabled`, `pasteDelayMs`, and Armory retention from desktop settings. A `null` lease (`target.missing`) or disabled auto-paste (`paste.auto-paste-disabled`) runs `copyOnly()`: stage, suppress, hide, and return `copied-only` without touching any target window.

Every baseline paste is a serialized copy-first transaction: snapshot the prior physical clipboard value only for non-retained Quick Armory confirmations, stage exact text/link/code bytes or image data, arm watcher suppression, hide only the source overlay, validate and reactivate the captured target, wait the current desktop `pasteDelayMs`, and invoke the adapter. The `window-keystroke` adapter owns one hidden STA `clipboard-win-helper.exe paste` worker. Paste runtime startup warms it without awaiting readiness. The v1 bounded NDJSON protocol accepts only capture, validation, reactivation, and paste commands with correlated decimal request IDs and validated numeric target identities; clipboard contents never enter that protocol. The worker warms its foreground capture before announcing readiness. Capture returns a fixed-width hexadecimal HWND, process executable name, physical monitor bounds/device ID, and optional caret bounds measured under per-monitor-v2 DPI awareness. A ready worker gets a 750 ms capture deadline; other operations retain a three-second deadline. Reactivation checks the process identity, tries `SetForegroundWindow`, and if necessary briefly attaches to the foreground thread's input (`AttachThreadInput`), brings the target to top, retries and detaches; success requires the target actually be foreground. Paste waits for Shift/Ctrl/Alt/Windows-key release every 15 ms for at most 600 ms, rechecks the foreground HWND and pid, then sends Ctrl+V with `SendInput` and reports `"unverified"` because target consumption cannot be confirmed. The adapter never reads the clipboard, launches the target, or caches a native handle. Quick Armory sets opacity to 0 before hiding and back to 1 before showing to prevent a stale transparent-window frame. Tooltip paste feedback never reflows the layout. Stale, denied, or explicitly failed targets keep the staged copy-only fallback. A successful or unverified non-retained Armory injection waits 250 ms and restores the snapshot only when a fresh typed physical clipboard snapshot has both the staged type and staged fingerprint. The Electron snapshot is `complete: false` when `clipboard.availableFormats()` contains representations beyond its captured text/image view; incomplete or empty snapshots are never restored (`clipboard.restore-skipped`). Read failures, invalid snapshots, and externally replaced values likewise fail closed. A performed restore is suppressed from capture.

Dismissing an overlay hands the foreground back to its captured target. Renderer hides (Escape, close button, outside click) and the shortcut toggle go through `dismissOverlay()` in `app-runtime.ts`: when the overlay window still had focus it hides and calls `PasteRuntimeComposition.restoreFocus(source)`, which reactivates that source's lease through the adapter (process id re-checked). On Windows, if the focused overlay has no lease because the helper was starting or unavailable, it minimizes before hiding so Windows can activate the next window in Z-order. The overlay stays minimized and hidden until the next explicit open: Tooltip and Quick Armory restore only after settings are ready, then compute placement, position and show without an intervening await. Restoring during dismissal would show and reactivate the window again. Blur dismissal never uses that fallback: the user already chose another window. Paste hides bypass dismissal hand-back because the transaction reactivates its target itself. Native taskbar/animation and Z-order behavior still require Windows qualification.

The paste lifecycle slot owns the composed controller and optional watcher, while the watcher lifecycle slot starts and stops that exact instance. Shutdown stops polling first, rejects new paste work, cancels pending user-sized paste/settle delays, and drains remaining bounded capture/helper work before disposing paste state, preserving the established reverse component order. Desktop settings, not renderer fields, supply both delay and Armory retention policy. The main-process import graph remains independent of renderer stores and hooks.

Worker stream errors, malformed/oversized output, and startup failures settle pending requests with fixed fallbacks. Timed-out reactivation or injection terminates the helper; a replacement is refused until the old process reports closure. Late replies cannot satisfy a newer request. Runtime stop disposes every tracked worker session before draining pending paste operations, so no helper is intentionally retained after quit.

`native/win-helper` builds both the `clipboard_win_helper` library and the Windows-subsystem executable. Portable modules validate protocol requests, serialize exact response fields, encode `DROPFILES`, parse arguments and frame DPAPI I/O; Win32 paste/clipboard/runtime modules are behind `cfg(windows)` for future direct linking. Paste, clipboard, file writes and DPAPI run in separate processes so modifier waits do not block polling. Native code calls `OleInitialize` on the operation thread, caps input at 8 KiB and output at 64 KiB per line, never writes content or errors to stderr, exits on stdin EOF, and watches its real parent process handle to terminate after an Electron crash. `windows/win-helper-path.ts` resolves `CLIPBOARD_WIN_HELPER`, installed `resources/win-helper/clipboard-win-helper.exe`, or development `dist/win-helper/clipboard-win-helper.exe`; an absent/blocked helper is unavailable, never a startup exception, and overlays remain copy-only.

Helper warm-up does not delay overlays. A capture waits at most 500 ms (`CAPTURE_READY_WAIT_MS`) for a worker that is still starting, then returns no lease, so the shortcut opens in copy-only mode. The existing 120 s hung-startup bound is retained rather than making an unmeasured Windows startup-timeout change; native cold-login latency still requires qualification on a Windows account. The adapter reports `readiness()` (`starting` / `ready` / `unavailable`) and change events. A no-lease session opened while starting has `OverlayState.pasteWarmup: "starting"`, then `"ready-next-open"` after readiness, and `null` once unavailable or connected. Main re-broadcasts `overlay-state:changed` on readiness changes. Tooltip shows a status chip and copy-only notice; Armory shows the chip and an "Invio Copia" hint whenever no target is connected. Diagnostics record `PASTE_HELPER_READY`, `PASTE_HELPER_STARTUP_TIMEOUT` and `PASTE_HELPER_FAILED` with `durationMs`, plus `OVERLAY_OPENED_WHILE_HELPER_STARTING { surface }`.

Settings readiness is also bounded: a prepared renderer that never emits `ready-to-show` is detached and destroyed after 15 seconds. It does not start an automatic recreation loop; a later explicit open creates a fresh renderer. Ready/closed callbacks from the detached renderer cannot affect its replacement.

Linux-runnable tests cover the Rust helper's validation, exact v1 field names/hex formatting/null caret, bounded framing, Unicode `DROPFILES` encoding and DPAPI base64 I/O, plus TypeScript spawn/lifecycle, missing-helper/copy-only behavior, lease coordination and dismissal fallback. `tests/windows/helper-startup-bench.ts` reports p50/p95 ready latency and sampled helper RSS over repeated native spawns; no Win32 startup claim is inferred from a Linux stub. The Windows smoke (`npx playwright test --config playwright.windows-paste.config.ts`) includes a real Electron overlay that takes foreground focus and is hidden before Notepad is reactivated. Native focus, mixed-DPI caret placement, modifier handling, Unicode/multiline injection, file ownership, CurrentUser DPAPI compatibility, signed installation/uninstallation and cold-login latency remain Windows-only checks.

### Desktop Tooltip overlay (Task 8)

`src-electron/windows/tooltip-window.ts` owns one hidden, frameless, always-on-top, taskbar-less Tooltip window created at overlay startup. Placement is the pure `resolveTooltipBounds(lease, settings, displays)`: default 720×560 centred on the captured display's work area; `last-position` restores the stored rectangle; `near-caret` uses `caretBounds` (flipping above when there is no room below); everything is clamped to the work area. The lease carries optional physical `displayBounds` from `GetMonitorInfoW`; main maps them to the Electron DIP display with `screenToDipRect` + `getDisplayMatching`, falling back to the display under the cursor. User move/resize is debounced and stored in `DesktopSurfaceSettings.tooltipBoundsByDisplay` keyed by `lease.displayId`. Blur hides the window unless `tooltipPinned`; a repeated global shortcut closes instead of re-capturing the app's own overlay.

The dedicated `tooltip.html#/tooltip` document loads `src/entries/tooltip.tsx`, whose layout effect calls `mountDesktopTooltip()` from `src-electron/renderer/tooltip-entry.tsx` and returns its unmount cleanup. The mount creates `DesktopTooltipShell` in a shadow root, isolated from document CSS. The shell embeds the shared Preact `HistoryPanel` over `createElectronSurfaceClient()` and adds desktop chrome: captured-target label (`OverlayState` from `src/shared/desktop-overlay.ts`, never the raw lease), lock/sync/watcher status, pin toggle, unlock form while the encrypted profile is locked, and `QuickSettingsDrawer` (auto-paste, delay, watcher pause, Tooltip density, date format, theme, Armory mode/limit/size/position, `armoryRetainConfirmedItemInClipboard` with an explicit Ctrl+V label, link to full Settings). Drawer choices use `SegmentedControl` and `Select` in plain row containers (a wrapping `<label>` would relabel a composite control's first button and turn a click on the row into a click on it); on/off settings render as switches with the label on the left. Paste, copy, bulk copy, and link opening are runtime-owned: the desktop `HistoryActions` adapter sends only item IDs (`paste:execute`, `clipboard:copy-item`, `clipboard:copy-items`, `shell:open-link`) and returns `handled`; main resolves payloads, joins bulk text, stages every write with watcher suppression (never recaptured), and opens only http/https links. The renderer never loads a payload for these actions. The drawer's full-Settings link opens `settings.html#/desktop-settings` (`src/pages/DesktopSettingsPage.tsx`, `window.clipboardDesktop` only), never the browser `SettingsPage`. Each hide prepares the next Tooltip session (remount + query) in the hidden, non-throttled window, so keys typed right after opening reach the live session; search focus is tracked synchronously (`searchFocusedRef`) so a fast ArrowDown+Enter is never misrouted. Shortcut toggles use `createOverlayToggle()` (`src-electron/windows/overlay-toggle.ts`): a second press within 500 ms of a pending opening cancels it; later presses while it is pending are ignored, so a slow opening cannot be cancelled by repeated presses. Moves/resizes are snapshotted with the display that holds most of the window and flushed before the next show. `overlay:get-state` / `overlay-state:changed` report visibility, target and `pasteWarmup`; each new show remounts the Tooltip session. A locked encrypted profile no longer aborts startup: the repository component tolerates `PROFILE_LOCKED` and opens lazily after unlock.

Electron E2E (`playwright.electron.config.ts`, `tests/e2e-electron/`) launches `dist/electron/UnPackaged` with `CLIPBOARD_DESKTOP_E2E=1`, an isolated `CLIPBOARD_DESKTOP_USER_DATA`, and `src-electron/testing/e2e-target-adapter.ts` in place of the Windows foreground adapter (watcher captures announce `history-invalidated`, so open overlays refresh live); `globalThis.__clipboardDesktopE2E` exposes `openTooltip`/`openArmory`, recorded injections and target reactivations (paste or dismissal hand-back). Production launches never set the variable.

### Desktop Quick Armory (Task 9)

Armory file cards retain catalog file metadata and captured text previews. Both browser and desktop use the Tooltip's `hasHistoryThumbnail` eligibility and item-keyed history thumbnail loader for image-file previews, plus the shared file-size formatter. Cards show the first filename/size, remaining-file count and, on desktop, current missing-file state through the id-only availability port. Navigation never reads file bytes or original payloads.

`src-electron/windows/armory-window.ts` owns one hidden, frameless, transparent, always-on-top HUD window sized by the shared `armorySize` (`ARMORY_WINDOW_SIZES`: standard 800×360, large 1200×420; main reads it from shared settings at every show and uses standard while an encrypted profile is locked). A size change that arrives while the HUD is visible applies at the next opening: the renderer keeps the HUD at the window's size until it hides. `resolveArmoryPlacement()` places it bottom-center 20 px above the captured display's work area by default, or screen-center, or near-caret (falling back to bottom-center without caret bounds). Opening Armory hides the Tooltip; the overlay coordinator keeps one TargetLease per source, so the Tooltip's destination survives. The dedicated `armory.html#/armory` document loads `src/entries/armory.tsx`, which calls `mountDesktopArmory()` to mount `DesktopArmoryShell` (`src-electron/renderer/armory-entry.tsx`) over `createElectronArmoryClient()`: a summary-only session from `history:get-armory-session` (main runs the shared `buildQuickArmorySession()` over the catalog, Quick Slots, and shared Armory mode/limit), refreshed on history, Quick Armory, shared-settings, and lock invalidations; the shell also reads theme, `armorySize` and date display through `getSharedSettings()` on the same invalidations, and link previews through `history:get-link-preview` (cached per session). The shared `QuickArmoryApp` presentation confirms an entry only (`onConfirm(entry)`); the desktop sends `paste({ itemId, source: "quick-armory" })` and main applies `armoryRetainConfirmedItemInClipboard`. Arrow and number keys only move the selection and never reach the clipboard. Each hide prepares the next session (default selection) in the non-throttled hidden window. The HUD shows the captured destination (`armory-target-status`) or copy-only; a lock or unreadable session clears the carousel. A `pointerdown` on the transparent window margin outside `.desktop-armory` closes the HUD; losing focus still hides it. If Armory opens while the Tooltip owns the foreground, capture sees only our own process and the coordinator hands the Tooltip's lease to Armory (`inheritFrom`). The Windows adapter captures caret bounds (`GetGUIThreadInfo`, per-monitor DPI) for near-caret placement; main converts them to DIP. Copy-only results leave the overlay visible so its Ctrl+V hint is readable.

### Link previews

Link clips always render a local `LinkVisual` tile and upgrade to a saved preview (title, site name, Open Graph image, site icon). A preview is captured once per clip, when the link is copied, and saved with that clip: later renders read it offline, with no request. Saved previews are per-surface derived data like thumbnails (sync does not carry them) and are deleted with their clip. Renderers always pass the loader and request previews by clip ID only (`SurfaceClient.getLinkPreview`, `CLIPBOARD_MESSAGES.getLinkPreview`, IPC `history:get-link-preview` allowed for the Tooltip and Armory windows); they never name a URL. The services return a saved preview whatever the setting; only the network path below needs the shared `linkPreviews` setting (default off), because it contacts the linked site.

- Copy-time page capture (browser, always on): the content script attaches bounded DOM hints (`sanitizeLinkPageHints`: page URL, canonical/`og:url`, `og:title`, `og:site_name`, `og:image`/`twitter:image`, title, icon href) to link captures from explicit copies and from clipboard polling; they are never stored in the clip. The background adds `sender.tab` (`url`, `title`, `favIconUrl`, `incognito`; incognito tabs are skipped). `matchLinkCaptureToPage` returns `page` (same origin, path and query ignoring hash and trailing slash, or the canonical/`og:url`), which saves title, site name, favicon and page image, or `host`, which saves the favicon only (merged with a network preview when enabled). Only the page's declared image and icon are fetched (a `data:` tab favicon is decoded and re-encoded); the copied URL itself is never requested on this path. The capture runs after the commit without delaying it or its invalidation, and `getPreview` for that clip waits for the in-flight capture, so a Tooltip opened right after the copy still gets it.
- Network previews (opt-in): the browser prefetches once at copy time when the page did not match; the desktop prefetches after watcher and sync-applied commits of link clips; both resolve older clips lazily on first render. Results are saved like page captures.
- Storage: the browser keeps `history:v2:preview:<id>` records plus `history:v2:preview-index` in `chrome.storage.local` under a 3 MiB aggregate budget (oldest evicted first), removed on delete, bulk delete, clear, retention, import/replace and sync deletions. The desktop repository stores a `link-preview` record per clip through the repository record codec (encrypted, with an opaque object segment, in encrypted profiles; unreadable while locked) under `objects/link-previews/`, referenced crash-safely from generations and pruned with its clip; Undo restores a clip without its deleted preview. Saved fields are bounded: title 300 chars, site name 120, icon data URL 8 KiB (64×64), image data URL 64 KiB (640×360).
- UI: a saved favicon replaces the monogram in every `LinkVisual` variant. In the Tooltip/popup preview strip, a link without a saved preview while `linkPreviews` is off shows a Mail-style inline action, "Carica anteprime dei link" with the note that linked sites will be contacted; it turns the shared setting on (`HistoryPanelProps.onEnableLinkPreviews`: sync storage in the browser, `updateSharedSettings` on the desktop) and the preview loads.
- `src/shared/link-preview.ts`: `LINK_PREVIEW_LIMITS`, `parsePreviewableUrl` (http/https only, no credentials, default ports, no localhost/`.local`/`.localdomain`/`.internal`/single-label hosts or loopback/private/link-local/CGNAT/unique-local IP literals in any IPv4/IPv6 form), a linear `extractLinkMetadata` scanner (service workers have no `DOMParser`; it reads at most the `<head>` or 64 KiB and stops at an unterminated tag), icon candidates ordered with SVG skipped and `/favicon.ico` last, a sensitive-URL rule (token-like query keys or opaque path segments are previewed only through their origin root, so one-time links are never requested), and the local `describeLinkTarget`. `src/shared/image-dimensions.ts` reads PNG/JPEG/GIF/WebP/ICO header dimensions so oversized images are rejected before any decoder runs.
- On the network path, browser `src-bex/link-preview-service.ts` (background) and desktop `src-electron/link-preview/link-preview-service.ts` (main) resolve the clip from their own repository, require `type === "link"` and the setting (re-checked before each network phase, with a generation captured before any await; the setting-independent page capture is not tied to that generation, so clearing the network cache cannot cancel it), then fetch with `credentials: "omit"`, no referrer, `redirect: "error"` (a public URL can never be followed into a private one; redirecting links have no preview), timeouts and streamed byte caps (icons 256 KiB); images and icons are re-encoded within dimension and data-URL caps (`OffscreenCanvas` in the browser; PNG/JPEG only through `nativeImage` on the desktop). The desktop fetches through an in-memory `link-preview` session partition and resolves every page and asset host with DNS first, rejecting any blocked address; opting out, locking and clearing history purge that session (saved previews stay with their clips). The browser has no DNS API, so a public name resolving to a private address remains a documented residual risk there. Results live in a bounded in-memory LRU with in-flight de-duplication; deterministic failures (redirect, non-HTML, 4xx, ineligible) are remembered for six hours and network errors for 30 seconds. The browser mirrors the cache to `storage.session` (never `storage.local`) under a 4 MiB indexed budget pruned across worker restarts, and clears it when the setting turns off.

### Tray, Settings, diagnostics, startup (Task 10)

The desktop runtime is tray-first: startup prepares hidden Tooltip, Armory, and Settings renderers without showing or focusing them. `src-electron/tray/tray-controller.ts` builds the tray menu as a pure function of `{ watcherPaused, sync, crypto }` (Tooltip, Armory, pause/resume capture, sync status, Lock for an unlocked encrypted profile, Settings, Quit) and refreshes on settings and lock changes. `src-electron/windows/settings-window.ts` prepares Settings (`settings.html#/desktop-settings`) after runtime startup and IPC registration, without awaiting renderer readiness. Explicit opens reuse the prepared renderer and reveal it only after `ready-to-show`; second instance and activation open it (early requests are remembered until the runtime has started). Closing destroys the renderer, clearing passphrase/recovery/rotation inputs, then prepares a fresh hidden renderer after a short idle delay. Preparation failures allow a later explicit open to retry; disposal cancels idle work and prevents resurrection. Closing Settings never quits the app. `src-electron/global-shortcuts.ts` applies shortcut bindings atomically (rollback to the previous set on any refusal or duplicate) and the settings service calls it before persisting new accelerators, so a conflict is rejected (`SHORTCUT_CONFLICT`) instead of saved; a rollback that cannot re-register reports the lost bindings, and a failed settings write re-applies the saved bindings. The shortcuts component starts before IPC so every Settings request is gated. `launchAtLogin` (default on) is applied with `app.setLoginItemSettings` in packaged Windows builds at startup and on change. `src-electron/diagnostics/diagnostics-service.ts` redacts every record through an allowlist (content, previews, passphrases, keys, and domains can never appear) and keeps a 200-event ring of paste/copy outcome codes; Settings shows watcher and last-paste status and exports the redacted JSON. Settings (`src/pages/DesktopSettingsPage.tsx`) loads its primary shared/desktop controls concurrently, independently of crypto/sync/diagnostics status, slot thumbnails, and bounded slot-picker queries. Generation guards discard stale loads and slot searches after reload, lock, or unmount. The page also manages Quick Slots, security (lock, passphrase/recovery unlock, passphrase rotation — reachable while locked), history export/import/clear (clear is one `delete all` transaction with an Undo action; export and import share one size bound so every export can be imported back; the Quick Slot picker searches the whole history in bounded pages), and settings reset through `window.clipboardDesktop` only.

`src-electron/repository/` is the desktop History v2 authority:

- `FileDesktopHistoryRepository` serializes all commands through one mutation queue and exposes bounded query pages, per-ID payload/thumbnail reads, transaction-owned opaque tombstone Undo, Quick Slots, and durable sync-operation export/apply. Undo records capture payloads produced earlier in the same command batch, and each returned token identifies exactly that transaction's live tombstone. Restoring an older payload revision rebuilds its search document and removes thumbnail references that do not belong to the restored item type. Normalized-content replacement is an explicit `deduplicateContent` repository policy, disabled by default; when enabled, it exports matching clip/slot removals so peers converge, preserves durable pin/language/category/source metadata, and transfers one canonical duplicate Quick Slot to the replacement.
- Local same-ID recapture preserves the existing pin and omitted language/category/source-context fields even when normalized-content deduplication is disabled. Explicit incoming optional metadata takes precedence; otherwise the same-ID entry takes precedence over cross-ID duplicates. Duplicate cleanup excludes the surviving ID's Quick Slot. A duplicate's slot transfers only when that survivor has no slot, so an unchanged same-ID slot produces no synthetic remove/assign operations. This is local capture normalization before `clip-upsert` creation; it does not change remote LWW registers, persisted envelopes, or crypto behavior.
- `profileId` identifies shared repository data, while the mandatory byte-preserved `actorId` identifies one installation/surface and must remain distinct across synchronizing peers. Local HLCs advance from the maximum observed remote wall time/counter; metadata, shared settings, and pending Quick Slot assignments materialize through per-field clocks so replay convergence is independent of delivery and batching order. Clip upserts compare their clock with remembered pin/language registers instead of blindly applying stale values, and local/remote Quick Slot assignment uses the same clock for its pin side effect. Generations written before value registers existed are hydrated from their materialized catalog, settings, and Quick Slots during load. Moving or deleting a slotted item emits clocked removals so a later removal, Undo, or re-upsert cannot resurrect an obsolete assignment.
- `file-layout.ts` maps the profile root to `manifest.json`, `CURRENT`, immutable generations, per-item objects, reconstructible derived indexes, transaction journals, mailbox namespaces, and recovery evidence. Opaque IDs are handled as own properties in null-prototype keyed records and use a Windows-case-fold-safe path encoding, including `__proto__`, surrounding whitespace, and unpaired UTF-16 surrogate code units; encodings over 120 characters collapse to a collision-resistant SHA-256 segment over the original UTF-16 code units.
- Generation catalogs contain only sync-operation identity/actor/clock references. Full operation envelopes live once under `mailbox/outgoing/`; every referenced envelope is validated in bounded parallel batches during `open()`, and legacy catalogs with embedded bodies are hydrated into that store before validation. Generation allocation considers only canonical, unencoded generation directory names and parses their numeric IDs with `BigInt`; oversized or foreign directory entries are preserved but cannot influence allocation or produce exponential-notation IDs. After publication, best-effort retention keeps `CURRENT` and its two explicit predecessors plus their derived search indexes; it does not delete shared clip or thumbnail objects.
- `atomic-file.ts` durably creates dynamic directory trees by fsyncing each parent that publishes a new directory link, then writes a private sibling temp file, fsyncs it, renames it over the destination, and fsyncs the destination directory where supported. On Windows, `mkdir({ recursive: true })` may return an extended-length `\\?\` path; the first created directory and target are put in the same path namespace before computing the remaining segments.
- `recovery.ts` archives the pre-repair manifest and in-flight journals only; it never moves or deletes authoritative generations or objects. Once `CURRENT` is published the transaction is committed; journal cleanup is best-effort, and a cleanup failure leaves recovery evidence without changing the successful commit result or rolling in-memory state behind the visible generation. If publishing `CURRENT` reports an error after rename, the repository discards in-memory state and reopens the disk-selected generation before any later mutation; failed initialization likewise leaves no active state, and `close()` waits for an in-flight `open()`.
- Image writes require an injected `DesktopThumbnailGenerator` with positive maximum dimensions and an optional positive byte limit (128 KiB by default; the production generator in `src-electron/clipboard/thumbnail-generator.ts` uses 640x480 and 256 KiB of PNG, shrinking until it fits). Generated `byteLength` must equal the UTF-8 size of the data URL. The repository accepts only bounded generated media, stores no full-size payload copy as a thumbnail, persists each item-scoped thumbnail media revision, and uses the same generator to deterministically reconstruct missing or invalid legacy thumbnails without advancing the authoritative generation. A derived rebuild failure is surfaced without selecting a predecessor or rewriting `CURRENT`.
- Repository queries currently reuse the pure `HistoryQueryService` and trigram engine under `src-bex/`; those modules do not access extension APIs. Catalog timestamp ties use locale-independent binary ID ordering. Persisted search documents carry a SHA-256 digest and must match catalog ID order and metadata exactly; a mismatch rebuilds the derived index from authoritative payloads instead of propagating false search content. Browser and desktop persistence adapters remain independent.

- `src-electron/crypto/profile-crypto.ts` owns AES-256-GCM repository records, PBKDF2 passphrase/recovery wrapping slots, the injected Windows key-store port, lock/unlock state, the separately wrapped mailbox key, and the lock-cycle generation. `lock()` advances the generation before zeroizing the in-memory master and mailbox keys; in-flight master-key decrypt/decode and Windows unlock operations reject stale generations, and temporary key copies are zeroized on success, error, and invalidation. Metadata persists only wrapped material.
- Encrypted repository AAD carries profile, record kind, schema, key version, and a deterministic opaque record-ID digest over the original UTF-16 code units. The real record ID and body are authenticated inside ciphertext. Encrypted clip and thumbnail object directories use a hexadecimal form of the same digest, so neither envelope metadata nor filesystem paths expose sensitive record IDs; plain profiles retain the readable Task 2 path encoding.
- Historical `ENC:`/XOR data is intentionally unsupported for this pre-release application; no decoder or migration path is shipped.

A desktop encrypted-profile commit has one visibility switch and two authenticated
storage layers:

```text
journal (encrypted body or redacted metadata)
  -> authenticated mailbox operation envelopes (opaque storage IDs)
  -> immutable encrypted clip/thumbnail objects
  -> encrypted catalog/shared-settings/quick-slots records
  -> encrypted reconstructible search index
  -> root manifest metadata candidate
  -> generation COMMITTED marker
  -> CURRENT (sole visibility switch)
  -> remove journal (best-effort post-commit cleanup)
```

`open()` validates the strict `manifest.json` field allowlist, the current marker, SHA-256 digests for authoritative generation records, repository-envelope authentication metadata, deterministic IDs/order, object references, counts, and the revision vector. Recovery is entered only for missing or structurally invalid evidence; operational filesystem errors such as permission, resource, or I/O failures are surfaced without rewriting `CURRENT`. It follows only explicit predecessor links when authoritative `CURRENT` data is invalid: when marker and catalog lineage are both readable they must agree, a malformed `CURRENT` starts at the manifest candidate solely to discover that candidate's predecessor, and generation numbers are never scanned as substitute lineage. A newer generation that never became current is therefore never promoted. Bootstrap recovery handles two unambiguous empty `generation-1` states: a complete generation with matching manifest is republished when `CURRENT` is missing, while an incomplete generation without a valid `COMMITTED` marker is quarantined and recreated with the same profile identity. Missing/corrupt search indexes and image thumbnails are rebuilt from authoritative payloads, but failure to rebuild a derived record never makes the committed generation invalid. Interrupted journals and the old manifest are preserved under `recovery/`, then `manifest.json`/`CURRENT` are repaired to the selected valid generation.

### Encrypted profile and mailbox lifecycle

`CryptoProfileMetadata` is stored in the repository manifest as public control
metadata: profile ID, cipher suite, KDF parameters, key version, wrapping-slot
identifiers/blobs, and the DPAPI-protected mailbox-key blob. The unwrapped master
key never enters the manifest or a repository record. Passphrase and recovery
slots wrap the same random 256-bit master key with PBKDF2-SHA-256 derived KEKs;
the injected Windows key-store port provides DPAPI wrapping and auto-unlock.

`loadCryptoProfileMetadataFromManifest()` is the strict bootstrap boundary from
the public repository manifest to `CryptoProfileMetadata`. It reuses the
repository manifest allowlist and validation rather than maintaining a second
parser; malformed or unknown-field manifests cannot initialize the crypto
service.

Passphrase rotation is repository-owned and serialized with repository
mutations. The crypto service prepares a non-mutating wrapping-slot candidate,
the repository atomically publishes the updated root manifest without creating
a data generation, and only then installs the candidate in memory. A
pre-publication failure leaves the old passphrase metadata active both on disk
and in memory. Before locked mailbox or acknowledgement persistence, the
repository reads the manifest afresh and compares the complete crypto identity,
including KDF, key version, wrapping slots, and mailbox key; mismatched writers
fail before creating a mailbox file.

`src/shared/passphrase-policy.ts` validates every new passphrase as 8–1024 Unicode
code points, rejects whitespace-only values, and never trims secrets. Existing
passphrase unlock is unchanged. Recovery input is canonicalized to uppercase
five-character groups, with a raw-secret fallback for legacy profiles. Settings
can reset a forgotten passphrase with the recovery slot even while locked; reset
publishes only a replacement passphrase slot through the same atomic manifest
boundary as rotation, retaining recovery and Windows auto-unlock slots.

Settings can enable encryption on an existing plain profile. The serialized
repository writer builds a complete encrypted generation, object set, sealed
sync-operation bodies and mailbox in a private staging directory using the same
profile-creation and generation-record primitives as first run. Migration holds
the native host's cross-process mailbox admission lock; live PID ownership keeps
long migrations exclusive, and cached plain writers reject the encrypted
manifest after cutover. A durable migration journal records old/new file sets;
publication of the encrypted manifest is the sole cutover boundary. Startup
resolves that journal before
crypto composition: before publication it discards the candidate; afterward it
finishes deleting all plain artifacts and repairs CURRENT. Successful migration
retains history/Undo/settings/slots and removes plaintext generations, objects,
search indexes, mailbox and recovery evidence. Deletion is not secure erasure
of filesystem blocks or external backups. Existing browser pairings are revoked
and must be approved again for encrypted key handoff; browser canonical storage
remains plaintext as before. Enable/reset are Settings-only validated IPC and
broadcast lock-state invalidation after success.

UI: first run (`FirstRunPage.tsx`) and Phase B onboarding (`DesktopOnboardingPage.tsx`)
share one mobile-style layout (`src/components/setup-flow.css`, `SetupProgress.tsx`
segmented stepper, pill primary action, text secondary action) and follow the
system light/dark theme before a profile exists (`useDesktopTheme` falls back to
`prefers-color-scheme`; the setup window background follows `nativeTheme`). Every
new-passphrase form (first run, enable encryption, reset, rotation) uses
`PassphraseFields.tsx` (inline policy messages, show/hide) and
`RecoveryKeyActions.tsx` (copy, save as `.txt`). Settings > Sicurezza lives in
`DesktopSecurity.tsx`: two-step "Attiva cifratura" for plain profiles,
"Ho dimenticato la passphrase" (recovery key + new passphrase) and rotation for
encrypted ones; the locked Tooltip links to it. `shortcut-labels.ts`
(`acceleratorKeyLabels`) renders accelerators as keycaps (Ctrl, Maiusc).

Repository records use fresh 96-bit AES-GCM nonces. The serialized AAD is
authenticated before state materialization. Because actual item and operation
IDs are sensitive, encrypted AAD uses a SHA-256 digest of the record type plus
ID encoded as the original UTF-16 code units; the authenticated inner record
restores and verifies the actual identity after decryption. Transport `SyncOperation.encryptedBody` remains a separate envelope
with its target ID in AAD; persisted operation files wrap the complete operation
again under the mailbox key, so locked profiles can retain incoming/outgoing and
dead-letter material without retaining the master key.

Plain profiles retain the legacy repository envelope and mailbox compatibility
path. Encrypted profiles fail closed for catalog, query, payload, thumbnail,
derived-index, mutation, export, and sync-apply operations while locked,
including state materialized before `lock()`; mailbox persistence is the
explicit exception because it uses the independently DPAPI-protected mailbox
key. Recovery artifacts are either redacted metadata or authenticated encrypted
records; historical `ENC:` data is not migrated or deleted automatically.

### Native Messaging Host

Browser ↔ desktop traffic uses the versioned relay contract in `src/shared/native-protocol.ts`. The browser bridge and Electron server retain that TypeScript implementation; `native/host/src/protocol.rs` implements the same validation and framing in Rust, pinned by fixtures generated from the former TypeScript host before its removal.

- Messages: `{ protocolVersion: 1, id, type, replyTo?, … }` with an exact key set per type — `HELLO`, `STATUS`, `PAIR_REQUEST`, `PAIR_RESULT`, `OPEN_KEY_SESSION`, `PUSH_OPERATIONS`, `PULL_OPERATIONS`, `ACK`, `LOCK`, `DIAGNOSTICS`, and structured `ERROR { code, message, retryable, supportedVersions? }`. Validation is direction-aware (`to-host` / `to-browser`); replies echo the request id in `replyTo` and must have the reply type defined in `NATIVE_REPLY_TYPE`. Operations are validated with `parseSyncOperation`; a session whose `HELLO` declares an encrypted profile rejects plaintext (`mode: "none"`) bodies in both directions.
- Framing: `NativeMessageParser` decodes 4-byte little-endian length + UTF-8 JSON across arbitrary chunk boundaries and returns frames in wire order; frames above 1 MiB are reported (`FRAME_TOO_LARGE`) and their bodies skipped as they stream (never buffered) so the stream stays aligned; malformed JSON is reported and decoding continues. Larger logical messages (operations carrying images) are split by `splitNativeMessage` into back-to-back `CHUNK` messages (512 KiB each, ≤128, 64 MiB per transfer) that `NativeChunkAssembler` reassembles before normal validation.
- Host: `native/host` builds the standalone `clipboard-manager-host` binary. Its std-thread runtime requires `HELLO` first, answers `HELLO` with local `STATUS { hostVersion, desktop, mailbox, profile }` and `DIAGNOSTICS` with content-free counters, and relays other requests with a 15 s timeout (14 s desktop deadline). Desktop replies must have the expected type; errors are re-issued with canonical messages, desktop `STATUS` becomes the host's own, and desktop `DIAGNOSTICS` are dropped. The desktop profile mode is authoritative, with the HELLO declaration covering offline use; `PUSH`/`PULL`/`ACK` fail with `PROFILE_UNKNOWN` until known, and encrypted sessions reject plaintext sync bodies in both directions. Blocking stdin/stdout and local IPC run on separate threads; output backpressure pauses browser input and more than 32 MiB queued ends the session. Stdin EOF closes the link and exits. Stdout carries protocol frames only; the panic hook is silent and release panics abort.
- Rust host resource bounds: JSON is pre-scanned before allocating recursive values and capped at 512 nested arrays/objects, including reassembled CHUNK payloads; excess depth returns `INVALID_MESSAGE` without terminating the process. Malformed JSON remains distinct. Windows named-pipe writes use overlapped I/O with a 15 s deadline; timeout cancels and drains the write before the existing connection teardown/reconnect path runs, so a desktop that stops reading cannot wedge the relay worker.
- Extension: `src-bex/native-host-bridge.ts` keeps one native port, sends `HELLO`, correlates replies with deadlines, chunks large requests and reassembles chunked replies, ignores invalid host output (including plaintext bodies once the profile is reported encrypted), and reconnects with exponential backoff (1 s doubling, capped at 30 s, equal jitter) after a missing host, exit, or handshake failure. The background exposes the bridge state through `clipboard:get-native-status`. The manifest declares `nativeMessaging`.
- Registration: `src-electron/install/native-host-registration.ts` is the single source (development installer `npx tsx scripts/install-native-host.ts --chrome <id> [--edge <id>] [--firefox [<gecko-id>]] [--host <path>]`, and the packaged app). It validates extension ids and the host path, writes Chromium (`allowed_origins`) and Firefox (`allowed_extensions`) manifests, registers them under `HKCU\Software\{Google\Chrome,Microsoft\Edge,Mozilla}\NativeMessagingHosts` on Windows or as `<name>.json` in each browser's per-user directory on Linux/macOS, then runs a `HELLO` probe.
- Toolchain/build: install stable Rust through rustup, add `x86_64-pc-windows-gnu`, and provide MinGW-w64 (`x86_64-w64-mingw32-gcc`) for the native host Windows cross-build. `npm run build:native-host` publishes the development binary to `dist/native-host/`; `npm run build:native-host:windows` publishes the GNU Windows executable. `npm run build:win-helper` publishes `dist/win-helper/clipboard-win-helper.exe`, defaulting to `x86_64-pc-windows-msvc` on Windows (install that rustup target and Visual Studio C++ Build Tools/Windows SDK) and GNU on Linux. `WIN_HELPER_TARGET`/`--target` selects the target explicitly; an MSVC cross-build on Linux uses `cargo-xwin` (`cargo install cargo-xwin`, with its SDK/license prerequisites). Prefer signed MSVC release builds; GNU is the available compile-only Linux qualification path. `CARGO_TARGET_DIR` can point to an absolute shared cache; otherwise artifacts live in ignored `native/target`. Workspace release settings are `opt-level = "z"`, LTO, one codegen unit, stripping and panic-abort. `native/host/build.rs` reads the app version from `package.json`. Both executables are standalone with no JavaScript runtime dependency.

### Packaging, first run, and migration (Task 17)

- Installer: electron-builder per-user NSIS (`electron-builder.yml`, invoked by `scripts/build-electron.mjs`; no elevation; `%LOCALAPPDATA%\Programs`), shipping the Rust native host (`resources/native-host/clipboard-manager-host.exe`), Windows helper (`resources/win-helper/clipboard-win-helper.exe`) and extension IDs. `prebuild:electron` and the standalone build script build both native executables; `CLIPBOARD_CHROME_EXTENSION_ID`/`CLIPBOARD_EDGE_EXTENSION_ID` and the Firefox manifest determine registration IDs. The signing configuration includes extra-resource executables. `build/installer.nsh` removes native registration keys, login Run value and host manifests on uninstall; the installer removes both native executables, while the `%APPDATA%` profile stays. `build:electron:release` validates IDs and `WIN_CSC_FILE`/`WIN_CSC_KEY_PASSWORD`, requires the current-version setup, unpacked app, native host and helper, and verifies Authenticode trust and every signing leaf against the configured PFX on every unpacked executable. Windows SDK `signtool.exe` verifies all embedded signatures; OpenSSL extracts only public PFX certificates for thumbprint comparison without exposing the password in arguments. Both tools must be on PATH. The installer smoke requires a disposable account, checks profile/mailbox ACLs, installed helper signature and helper removal. NSIS cross-packaging still needs Wine even though Rust GNU cross-builds do not. The interactive gate procedure is `docs/windows-desktop-validation.md`.
- Native host registration: `src-electron/install/native-host-registration.ts` (single source for the dev installer and the app). The packaged app re-registers at every start in the background (`electron-main`, before first run, so a clean install registers without a profile): nothing changes when manifests and HKCU values already match; otherwise the bundled host must answer `HELLO` before manifests and keys are written, so a legacy or working registration is never replaced by a broken host.
- First run (`src-electron/install/first-run.ts`, installed builds; dev/E2E opt in with `CLIPBOARD_DESKTOP_ONBOARDING=1`): Phase A in `electron-main` before the runtime starts — document `first-run.html#/first-run` with two setup channels answered only to it: explicit encrypted/plain choice, passphrase, and a main-process-generated recovery key the user must type back; `createInitialProfile` writes the profile and `onboarding.json`. Phase B in Settings (`settings.html#/onboarding`, automatic while incomplete, replayable): launch at login (default on), browser pairing via the shared `DesktopBrowserPairing` component or an explicit postpone (Settings then shows "Configurazione incompleta"), shortcut conflicts, the paste capability probe, and the watcher pause. IPC `onboarding:get-state`/`onboarding:complete` are Settings-only.
- Migration (`src-electron/install/profile-migration.ts`): installed builds import the pre-desktop app's `~/.clipboard-manager/history.json` once through the import path (`importClips`), require every clip committed, then rename it to `history.json.migrated-<timestamp>`; only a lossless clip array is retired, and while an encrypted profile is locked the migration waits for the next unlock.

### Release gates (Task 16)

- IPC sender authorization: `registerDesktopIpcHandlers` requires an authorizer and refuses (`INVALID_IPC_PAYLOAD`) any sender that is not the main frame of the runtime's own Tooltip, Armory, or Settings window allowed for that channel (`surfaceMayInvoke` in `app-runtime.ts`: exact per-surface channel sets mirroring the renderer clients — the Armory only its session, paste, hide, its own overlay state, shared settings, thumbnails of its visible cards, and sync status; secrets, destructive operations, diagnostics, and pairing only from Settings). Window creation forces `contextIsolation: true` and `nodeIntegration: false`; UI modules see only the typed `window.clipboardDesktop` methods, never `ipcRenderer`, filesystem/process globals, or a generic invoke escape hatch. Privileged windows cannot navigate or redirect away from their own surface document, open windows, or attach webviews, and the sender must still show that document; matching an identifying hash alone is insufficient. Requests are bounded to 1 MiB serialized (history import: 64 MiB JSON) and opaque ids to 256 characters.
- Gates: `desktop-performance.spec.ts` (P95 budgets at 10,000 texts + 500 images, report in `test-results/desktop-performance.json`), `tests/security/` (plaintext sentinel scan of every encrypted artifact, no fingerprint oracle from disk, hostile IPC per channel), `tests/integration/electron/crash-recovery.test.ts` (SIGKILL at every commit, drain, rotation, and ack point through inert option-injected seams). `npm run test:release` runs everything.

### Windows paste qualification (Task 15)

The hardware matrix warms one native adapter before its attempts, reuses that worker across repetitions, and disposes it in `finally`, including setup/report failures. Its dry run never starts a native helper. The direct Windows Playwright smoke also awaits readiness and disposes all helpers after each test. Production startup observes the warm-up Promise without awaiting it, so hardware qualification does not add a startup delay to the app.

`tests/windows/paste-matrix.ts` qualifies the paste adapter by evidence: it runs every case in `paste-matrix-cases.json` (15 cases × 7 apps, 30 repetitions per text case, 10 per image case) through the real transaction service, coordinator, and target capture with the selected adapter, verifies the target through per-app drivers (Notepad and VS Code files, a local browser page reporting over HTTP, Word COM, operator confirmation for Teams/Slack), and writes a report with the gate verdict (≥ 98 % overall, every required app ≥ 95 %, P95 < 450 ms). The baseline `window-keystroke` adapter now uses the Rust helper; alternative adapters remain outside this migration.

### Desktop sync transport (Task 12)

`src-electron/sync/` connects native hosts to the running desktop app and keeps their writes when it is closed.

- Endpoint: at sync start Electron writes `desktop-endpoint.json` (profile id/root/mode, pipe path, mailbox public key, 512 MiB quota — no secrets) and a fresh 32-byte `desktop-link.secret` into the shared native-host config directory (`%LOCALAPPDATA%\ClipBoardManager\native-host`, `~/.clipboard-manager/native-host`, or `CLIPBOARD_NATIVE_HOST_CONFIG_DIR`). Electron invokes `clipboard-win-helper.exe dpapi protect|unprotect` with bounded base64 stdin/stdout. The helper and native host share `native/dpapi`: raw CurrentUser `CryptProtectData`/`CryptUnprotectData` with UI forbidden and UTF-8 entropy `clipboard-manager/desktop-link/v1`, byte-compatible with existing protected secrets. The host reads secrets directly without a helper subprocess. Other platforms rely on 0600 permissions.
- Live link (`desktop-link.ts`, `local-ipc-server.ts`): per-profile named pipe / Unix socket, 4-byte framed JSON, mutual HMAC-SHA-256 challenge/response before any request, then `{ requestId, deadline, message }` requests (validated native messages, expired deadlines answered `TIMEOUT`), responses, and events.
- `DesktopSyncService`: PUSH → `applyOperations` + per-actor ack vectors (queued in the incoming mailbox while locked); PULL → bounded `exportOperations`; ACK → stored acknowledgement; LOCK → status; PAIR_REQUEST/OPEN_KEY_SESSION → the pairing service (below). Sync status is `live` while a host session is authenticated and is broadcast (`sync-status-changed`) and shown in the tray; lock changes are sent to hosts as `STATUS`/`LOCK`.
- Offline mailbox: `native/host/src/mailbox.rs` mirrors Electron's `mailbox.ts` writer. The link authenticates within 5 s, waits at most 1.5 s before stdin starts, and retries every 5 s. Offline PUSH writes one immutable, exclusively published record per operation: plain `incoming/<safe actorId>/<safe operationId>.json`, or encrypted `incoming/<SHA-256(profile, actor, operation)>.sealed`. Sealed records use ephemeral X25519 + HKDF-SHA-256 + AES-256-GCM with the exact `mailbox-seal.ts` envelope/AAD, so the host can write but cannot read them. Compact JSON uses JavaScript-compatible number formatting/key order for byte-identical records and quota accounting. Admission holds `mailbox/.admission.lock` across the whole-batch quota check and fsync/temp/rename publication; live PID owners are never stolen, dead owners are reclaimed, unowned stale locks expire after 30 s, and contention times out after 5 s with 20 ms retries. A cached plain writer refuses an encrypted manifest after migration. Current incoming usage is capped by the descriptor (512 MiB normally); resends do not count twice, and drained space is reusable. Electron's unchanged drain runs at startup, unlock, host connect, and every 15 s: decode/validate, apply in clock order with operation-id deduplication, persist actor ack vectors, then delete. Proven bad records move unchanged to `dead-letter/`; temporary key-store/lock failures defer. PULL pages the operation log in clock order.

### Pairing and key handoff (Task 13)

Browser and desktop pair once and then exchange the encrypted profile's master key through the relay without the relay being able to read it (`src/shared/key-handoff.ts`, WebCrypto on both sides).

- Identities: ECDSA P-256. The extension's private key is non-extractable and kept as a CryptoKey in IndexedDB (`src-bex/key-session.ts`); the desktop's is protected by the Windows key store (`src-electron/crypto/pairing-service.ts`, `userData/pairing/pairing.json` holds only public keys and metadata). Fingerprints are SHA-256 of the public key in Crockford base32 (`XXXX-XXXX-XXXX-XXXX`).
- Pairing: desktop Settings "Browser associati" shows a single-use 8-character code (5 minutes, 5 attempts); the popup "App desktop" card sends it with the browser public key (`PAIR_REQUEST`) and polls; the desktop user approves the browser fingerprint; the browser user confirms the desktop fingerprint; only then does the extension store `{ pairingId, desktopIdentityKey, profileId }` (`chrome.storage.local`). Revoke removes a pairing and broadcasts `LOCK { reason: "revoked" }`.
- Handoff (`OPEN_KEY_SESSION`): the browser signs a fresh ECDH key and nonce; the desktop checks the paired key, profile, and a 5-minute nonce cache, wraps the master key with AES-256-GCM under HKDF(ECDH) bound to profile/pairing/nonce, and signs the transcript; the browser verifies and unwraps. The key lives only in service-worker memory (never persisted), is cleared on `LOCK` (desktop lock or revocation), unpair, and worker suspension, and is dropped and requested again on every reconnect; an epoch discards handoffs that complete after a clear. The desktop serializes handoffs with revocation and rechecks the lock before releasing a wrapped key. For encrypted profiles the local link serves `PUSH`/`PULL`/`ACK` only on a session bound by a successful handoff to a still-existing pairing; revocation closes those sessions. Re-pairing always needs a fresh code and desktop approval.

### History sync (Task 14)

- Semantics: the desktop repository's per-field registers are the protocol — `clip:<id>:content|delete|pin|language|ocr|snippet|origin|replaced|lineages`, `lineage:<key>`, `slot:<n>`, `setting:<field>` — each written only by a strictly newer HLC (wallTime, counter, actorId). An upsert writes content, pin, language, OCR text and snippet tag at its clock; a newer delete hides older upserts (no resurrection) and a newer upsert (restore) revives; metadata for absent clips waits as pending registers; `ocr-set`/`snippet-set` (like `pin-set`/`language-set`) touch only their own register, never content, timestamp or order (OCR text shows on image clips only; `""` means OCR found nothing). Bodies are parsed strictly with the shared clip guards (`parseSyncClipItem`, `parseOcrSetBody`, `parseSnippetSetBody`, `parseClipReplaceBody`). `clip-replace` (target = new content id, body `{ fromId, lineage, item }`) is an edit, not delete + upsert: a lineage is the clip's identity across edits (`{ rootId, generation }`, from `effectiveReplacementLineage` of `fromId`; generation = newest replacement of the root before its capture), its `lineage:<key>` register holds the newest edit, `clip:<from>:replaced` records that `fromId` was replaced, and the new id joins the grow-only `lineages` set; an edit that keeps the content id is a `clip-replace` with `fromId` = target (it stays in its lineage), while `clip-upsert` is only a capture. `isSupersededByReplacement` derives liveness from those registers only: a clip replaced after its content, or an edit that is not its lineage head, is gone, and a captured clip is gone while a lineage it was produced in has another, newer head — so concurrent edits keep exactly one winner (newest HLC, actor tie-break) whatever the delivery order and however late older upserts of the original or the losing edit arrive; a capture newer than every edit is a new entry. Undo is the reverse `clip-replace` (original item, same lineage). The edited item keeps the original timestamp and carries `positionId` (the original's `positionId ?? id`) as immutable item data, so equal-timestamp ordering does not move. Snippet tags stay unique among live text-like clips (`materializeSnippetTags`: newest snippet register wins, losers keep their register and regain the tag when the holder goes; image and file clips never hold one). `slot-assign` also pins; visible Quick Slots are rebuilt from registers (newest assignment, one slot per item, live items only; a slot of a replaced clip follows `replacementSuccessor` to the live edit). The same operation set gives the same state in any order. `src/shared/sync-merge.ts` is the pure reducer used by the browser and exports these helpers to the desktop; differential tests keep it equal to `FileDesktopHistoryRepository.applyOperations`. Delete registers are retained (never compacted).
- Browser (`src-bex/browser-sync.ts`): a replica of registers, vector, and metadata-only items in `sync:v1:state`, and a durable `operations-outbox`. After local changes (history mutations other than `native-sync`, Quick Slots, shared settings, startup, reconnect, every minute) it diffs the catalog, slots, and shared settings against the replica, appends the resulting operations to the outbox in the same storage write, then pushes them (live, or into the offline mailbox when Electron is closed) and removes only acknowledged ones; with the desktop live it pulls from a contiguous checkpoint (advanced only by PULL pages, never by live events) and acknowledges it. Until the first pull only clips are emitted (the desktop's slots and shared settings win at first link); clips dropped by local retention are forgotten, never sent as deletions; replays and reused actor clocks are refused; `sync()` is single-flight and a `chrome.alarms` alarm wakes the worker every minute. Remote operations (pulled or pushed live) are merged and applied — settings, then history (`applyRemoteChanges`), then slots (`replaceAll`), reason `native-sync`, so they are not re-emitted — and only then is the replica persisted. The first diff against an empty replica is the bootstrap of existing History v2. OCR text and snippet tags go out as `ocr-set`/`snippet-set` on their own registers (a late OCR result never re-sends the clip); `files`/`sourceApp` travel inside the clip. The catalog and the pending sync edits are read together (`syncView`) and replayed in order into each clip's edit ancestry: a new clip goes out as `clip-replace` from its nearest ancestor that is synced, not live, and not taken over by another edit, with `effectiveReplacementLineage` of that ancestor (never as delete + upsert); a synced clip whose own id is among its edit ancestors (in place, or a chain of edits back to its id) goes out as a same-id `clip-replace`; one reached only from an independent capture, a clip a capture took again, and every other new clip go out as `clip-upsert`. Only the edits that pass read are then cleared. When the merge settles a local change differently (a competing replacement won, a snippet tag stays elsewhere), the catalog follows it with reason `native-sync`. For encrypted profiles bodies are encrypted with the handed-off key (`src/shared/sync-body-crypto.ts`, byte-compatible with the desktop codec) and a remote batch is applied only when all of it decrypts.
- Clip identity (Sync Conflict Rule 3): captured clips are named `c-` + HMAC-SHA-256(key, type ‖ normalized content) (`src/shared/clip-identity.ts`), so equal content captured from this version on is one clip on every surface (older random-id clips join at their next recapture). Encrypted profiles key it with HKDF(master key) — the desktop via `ProfileCryptoService.clipIdKey()`, a paired browser from the handed-off key, kept in `storage.local` (`sync:v1:clip-id-key`) — plain profiles with a public key. The desktop runtime names watcher captures and imports before committing; the browser repository names captures through an injected `identify`, and a key change renames existing clips (`rekey`, merging equal content). Renames from recapture or rekey are recorded with the catalog (`history:v2:pending-renames`) and applied to Quick Slots before slot reconciliation and at startup (a merged clip keeps its own slot, else the survivor's); the new key is persisted only after the rename succeeded.
- Desktop: every committed local, remote, and shared-settings commit is published to link sessions as `PUSH_OPERATIONS` (every authenticated session for a plain profile, sessions bound by a handoff for an encrypted one).

The browser extension uses `chrome.storage.local` as its canonical browser history. Only the background repository accesses it directly. Popup and tooltip issue typed commands and bounded queries to the background. Mutation responses contain revision metadata, while runtime invalidations contain revision, reason, and IDs without payloads. The BEX background never imports or writes a history snapshot; desktop data reaches it only as validated sync operations through the native relay.

## Data Model

Core types live in `src/shared/types.ts`.

### ClipboardItem

Important fields:

- `id`: local unique identifier.
- `timestamp`: capture or latest-use time.
- `positionId`: internal identity tie-breaker for edits with equal timestamps.
- `type`: `text`, `image`, `link`, `code`, or `file`.
- `content`: plain text, URL, code, base64 image data URL, or newline-joined file paths.
- `language`: detected programming language for code items.
- `isPinned`: sort priority in history.
- `source`: `extension` or `desktop`.
- `searchableText`: lower-case text used by search.
- `ocrText`: bounded text recognized from an image; indexed instead of image bytes.
- `files`: bounded file references; the desktop stores paths and metadata, not file contents.
- `sourceApp`: optional desktop app name, executable path, and sensitive window title.
- `snippetTag`: unique normalized abbreviation for text-like clips.
- `customCategory`: secondary category assigned by a custom rule.
- `exclusiveCategory`: category override assigned by an exclusive custom rule.
- `sourceContext`: optional normalized page domain, page title, and favicon URL; polling and desktop-origin items may legitimately omit it.

`ClipboardItem` is still the materialized interchange type for capture, explicit actions, export, and native/Electron synchronization. It is not the popup/tooltip startup model.

### Browser v2 records

- `HistoryCatalogEntry`: ID, ordering/filter metadata, bounded original-case preview, payload availability, thumbnail state, and optional retry time. It never contains original image or thumbnail bytes.
- `HistoryPayload`: original `content` plus ID/type, addressed by ID and loaded only by background search preparation or an explicit action.
- `HistoryThumbnail`: bounded WebP/PNG data URL plus encoded dimensions/size and media revision, addressed independently by ID.
- `HistoryCatalogSnapshot`: schema version, monotonic history revision, independent media revision, and ordered entries.
- `HistoryPage`: at most the selected limit (30 by default), facets, revision, token, and `hasMore`; it intentionally has no exact total requirement.
- Derived search documents/indexes are versioned caches. Repository data remains authoritative when they are missing, stale, corrupt, or too large to persist.

### Quick Slots and Armory sessions

- `QuickSlotRepository` is a small persistence boundary for the nine valid `{ slot, itemId }` associations. The browser implementation serializes changes and reconciles mappings against the live history catalog; assigning a slot pins its clip, while clearing a slot never unpins it.
- `QuickArmorySession` contains only `QuickArmoryEntry` and `QuickSlotView` catalog summaries: ID, timestamp, type, bounded preview, pin state, optional custom category, code language, source domain, file references with captured previews, image/image-file media revision, and slot number. It intentionally cannot carry original text or image payloads. `lanes` adds the per-category rings (`{ key, label, entries }`).
- The chronological mode is newest-first and bounds only non-slotted chronological entries to the configured 1–20 limit; populated slots remain directly addressable. Assigned mode follows numeric slot order. Mixed mode starts with assigned entries in descending slot order and continues with the bounded non-slotted chronological segment. All modes wrap circularly. Category lanes are newest-first and bounded by the same limit.

### UserSettings

Settings include:

- History limits and retention values.
- Theme selection.
- Shortcut map.
- Tooltip icon, auto-open, position, size, offset, and docked state.
- Quick Armory mode (`chronological`, `assigned`, or `mixed`), its 1–20 chronological limit, and HUD size `armorySize` (`standard` | `large`).
- Custom category rules.
- `tooltipDensity` (synced, default compact), browser-local `popupDensity` (default detailed), and onboarding version, with defaults applied non-destructively to partial stored settings.
- Dates: `dateFormat` (`relative` default, or `absolute`) and `showAbsoluteDateInDetail` (default on: detailed rows and previews add the absolute date to the relative one). `src/shared/history-date.ts` formats Italian labels ("1 secondo fa", "3 giorni fa"; compact "2 min fa"; absolute "6 ott 2026, 17:38"; compact absolute shows the time today, day and month this year).
- `linkPreviews` (default off): opt-in network link previews.
- `ocrEnabled` (default on), `colorCategory` (default off), and `multiPasteSeparator` (`newline` / `space` / `none`, default newline) are shared.
- `snippetsEnabled` (default on) is browser-local. Desktop-only `ignoredApps` belongs to `DesktopSurfaceSettings`, not `UserSettings`.

Search preferences and filters are session-only UI state. Shared settings include `tooltipDensity`, date options, `armorySize`, link previews, OCR, color category, and the multi-paste separator. `popupDensity` and `snippetsEnabled` stay browser-local; `ignoredApps` stays desktop-local. Missing legacy shared fields, including OCR, color category, and the separator, receive defaults via `LATER_SHARED_SETTING_FIELDS`; fields that are present must still be valid.

Settings are persisted to `chrome.storage.sync` in BEX mode so they can roam with browser profile sync and update content scripts through storage change events.

### Desktop application contracts

`src/shared/` freezes the ports and settings namespaces that the Electron desktop app and the browser extension share (desktop plan Task 1):

- `surface-client.ts` defines `SurfaceClient`, the platform-neutral port every history surface consumes (query pages, per-ID payload/thumbnail loads, mutations with tombstone Undo, Quick Slot management, and `subscribe` invalidations). Browser surfaces are backed by the extension background (`src-bex/tooltip/bex-surface-client.ts`); desktop surfaces are backed by typed preload IPC into Electron main (`src-electron/renderer/electron-surface-client.ts`). `SurfaceInvalidation` covers history revisions, Quick Armory, shared/surface settings, crypto lock state, and sync status; `surface-events.ts` maps browser runtime pushes onto it.
- Clip feature operations on `SurfaceClient`: `setOcrText(id, text)` (image OCR text, no timestamp/order change), `replaceItemContent(id, content)` (new content-derived id keeping pin, Quick Slot, tag, source, timestamp and position; the replacement carries `positionId` = original `positionId ?? id` so equal-timestamp ordering does not move it; the mutation carries `replacement: { from, to }` and an Undo token restored through `restoreDelete`), `setSnippetTag(id, tag | null)` (lowercased `normalizeSnippetTag`, text-like clips only; a taken tag, also on an Undo that would restore a tag taken meanwhile, rejects with `SNIPPET_TAG_CONFLICT_ERROR` on both platforms) and `getItemBySnippetTag(tag)`. Browser: `CLIPBOARD_MESSAGES.setOcrText`/`replaceItemContent`/`setSnippetTag`/`getItemBySnippetTag` in `history-background-messages.ts` validate ids, OCR bounds, non-blank content and tags (`INVALID_REQUEST` otherwise) before the repository. Desktop: `history:set-ocr-text`, `history:replace-content`, `history:set-snippet-tag`, `history:get-by-snippet-tag` (Tooltip only) validated in `ipc/validate.ts` on both sides of the bridge; the Electron client unwraps Electron's wrapped error message back to the conflict code. Catalog entries (including `positionId` via `isHistoryPositionId`), payloads, mutations, settings (`cards` density, `ocrEnabled`, `colorCategory`, `multiPasteSeparator`, desktop `ignoredApps` via `normalizeIgnoredApps`) are validated field by field. Desktop history export/import carries `ocrText`, `files`, `sourceApp`, `snippetTag` and `positionId`; an imported clip whose fields break `hasValidClipFeatureFields` is skipped whole.
- Source-app icons (desktop): optional `SurfaceClient.getAppIcon(executable)` over `history:get-app-icon` (Tooltip only). `src-electron/app-icons/app-icon-service.ts` resolves only executables referenced by a history clip's `sourceApp` (absolute paths, `app.getFileIcon` at `normal` size, reduced to a 32 px PNG, bounded by `MAX_APP_ICON_DATA_URL_CHARS`), keeps at most 64 icons in memory (LRU) and is cleared on profile lock and runtime stop. Icons are never stored on clips.
- `desktop-settings.ts` splits settings into namespaces. `SharedSettings` (history limits, retention, density, theme, category rules, Armory mode/limit/size, date options, link previews, OCR, color category, and multi-paste separator) syncs between browser and desktop. `DesktopSurfaceSettings` (launch at login, watcher pause, auto-paste, paste delay, Armory retention, placements/bounds, ignored apps, and desktop shortcuts including Quick Paste 1–9) stays desktop-local. `splitUserSettings` keeps browser-local settings such as popup density and snippets out of desktop sync.
- `paste-contracts.ts` defines the desktop paste types: `PasteTargetLease` (a captured foreground window/control with generation and adapter), `PasteResult` (`confirmed` through `unsupported`), the renderer-facing `PasteExecuteRequest` (`itemId` + `source` only), and the main-internal `PasteTransactionRequest` (resolved lease and payload). `parsePasteTargetLease`/`parsePasteResult` validate IPC payloads at runtime and return `null` for unknown enums, missing identifiers, or non-finite values.
- `sync-contracts.ts` defines versioned `SyncOperation` envelopes (`aes-256-gcm` with authenticated AAD, or `none`), `HybridLogicalClock`, `RevisionVector`, and `CryptoProfileMetadata`. Nonce and ciphertext must be strict Base64URL (`decodeBase64Url`); the nonce decodes to exactly 12 bytes and the ciphertext carries at least the 16-byte GCM tag. `parseSyncOperation` rejects unknown schema versions/kinds, malformed envelopes, operations whose clock actor differs from the operation actor, and encrypted envelopes whose AAD record ID/type do not match the operation target and kind (`SYNC_RECORD_TYPE_BY_KIND`). `compareHybridLogicalClock` orders wall time, counter, then actor ID for deterministic conflict resolution. Repository at-rest envelopes in `src/shared/crypto-envelope.ts` are intentionally separate from these transport envelopes.

## Browser History v2, Queries, and Invalidation

The content script, popup, and background are isolated extension contexts and communicate asynchronously. Chrome may suspend its Manifest V3 service worker; therefore catalog revisions, tombstones, and derived-index version metadata are durable, while in-memory caches and queues are reconstructible. Firefox keeps the same message boundary even when its background script remains warm longer.

```
capture/import/native item
        |
        v
BrowserHistoryRepository (serialized mutation queue)
        |-- catalog: ordered bounded metadata, history revision, media revision
        |-- payload:<id>: original text/image data
        |-- thumbnail:<id>: bounded derived preview
        |-- derived:<engine>: reconstructible search representation
        `-- tombstone:<token>: six-second Undo payload
        |
        +--> HistoryQueryService --> HistoryQueryScheduler --> popup + tooltip pages
        +--> lightweight history invalidation --> visible clients refresh active page
        `--> explicit materializeAll() --> export/native synchronization only

BrowserQuickSlotRepository (serialized v1 slot registry)
        |-- quick-armory:v1:slots: only { slot, itemId } mappings
        +--> typed Quick Armory session resolver --> popup + tooltip + Armory
        `--> type-only Quick Armory invalidation --> subscribed Armory hosts
```

Every committed history mutation advances the history revision once. Thumbnail ready/failed transitions advance only the media revision and emit no query-page refresh. Runtime invalidations contain revision, reason, and IDs; they never contain item payloads. Add invalidations name only canonical IDs present in the published catalog, so retention-discarded captures cannot trigger derived work. The popup receives `clipboard:history-invalidated`; subscribed content-script tabs receive the tooltip-compatible lightweight invalidation. Clients refresh only their active page. The separate Quick Armory invalidation has no payload or revision body; it causes an open Armory controller to ask the background for a fresh summary session.

Delete writes a repository-side tombstone before removing query-visible catalog entries and returns only `undoToken` plus `expiresAt`. Restore publishes the next catalog value and a discriminated `{ consumed: true }` marker together in one `storage.set()` call, then removes the marker best-effort. Consumed, expired, and malformed markers are rejected and reconciled without blocking startup. This defines one-shot application semantics but does not claim crash-atomicity across separate `chrome.storage` calls or keys. Explicit export and legacy-native comparison are the only flows allowed to materialize all originals.

The successful catalog `storage.set()` is the browser mutation commit point. Failures before it reject the mutation without advancing the in-memory or durable revision. Payload, thumbnail, derived-index, and tombstone deletion after it is best-effort: callers still observe a successful commit and one invalidation, while the next repository initialization retries orphan cleanup.

### Startup and recovery

The browser repository accepts only the current v2 catalog schema. Missing or invalid catalogs initialize as empty; no pre-release `items` array is imported. Startup reconciliation best-effort removes orphaned payload/thumbnail records and consumed, expired, or malformed tombstones. Derived-index failures or quota errors never make authoritative history unreadable.

## Main Data Flows

### Capture From Web Page

1. `src-bex/my-content-script.ts` listens in page context and registers the copy listener in capture phase so page bubbling handlers cannot hide it.
2. `src-bex/copy-selection.ts` extracts proven copied text synchronously: explicit `clipboardData` text, an `input`/`textarea` selection range, or a non-collapsed document selection. It never reads the system clipboard or mutates the page.
3. On every copy event, `src-bex/my-content-script.ts` captures a privacy-limited source context synchronously: normalized hostname, normalized page title, and a resolved HTTP(S) or data favicon when declared. The full page URL is never stored; missing or invalid favicons fall back to generic UI icons. `src-bex/copy-capture.ts` commits selected text with that context before asynchronous clipboard work starts.
4. `navigator.clipboard.read()` remains responsible for images and browser-supported clipboard representations. Text returned by that read is deduplicated against the synchronous copy state and reuses the context captured at event time. Images are converted to base64 data URLs.
5. The adaptive clipboard poller and text-only fallback use the same deduplication state but omit `sourceContext`, because an active page is not evidence that polled clipboard content originated there. Repository deduplication remains defense in depth: equal content/type reuses the existing canonical ID, updates its recapture timestamp and payload, preserves pin/Quick Slot/thumbnail state, and fills optional language/category/source metadata only when the new capture supplies a value.
6. Text content is categorized through `src/shared/category-engine.ts`, and the content script sends `clipboard:add` to the background script. Image acquisition constructs `type: "image"` directly and never evaluates category regexes against the full data URL.
7. `src-bex/background.ts` commits through `BrowserHistoryRepository`, invalidates the shared query cache once, schedules a pending image thumbnail by canonical ID without blocking the commit, and emits a lightweight revision invalidation.

The content script also registers `clipboardchange` when the browser exposes it. The fallback poller is adaptive rather than a fixed 500 ms interval: it runs only while the document is visible and the window has focus, uses a single-read lock to prevent concurrent clipboard reads, schedules checks between 2 and 5 seconds, and stops after repeated failures.

Input helper icons use one reusable content-script DOM node for the active input. Focus changes move that node instead of accumulating one wrapper per visited input, and scroll/resize tracking only repositions the active icon.

### Quick Armory session and confirmation

1. The browser command `toggle-armory` targets the active tab and the content script snapshots the currently active editable target; it does not use tooltip focus fallback state.
2. The controller closes the tooltip, subscribes through `clipboard:subscribe-quick-armory`, and receives a summary-only session resolved by the background from catalog metadata, Quick Slots, and synchronized settings.
3. The popup, tooltip, and Settings assign/remove slots through `clipboard:assign-quick-slot` and `clipboard:remove-quick-slot`; conflicts require an explicit replacement request. The background pins on assignment, serializes slot mutation, reconciles slots after history mutations, and notifies subscribers without sending clip content.
4. The HUD shows the selected lane's ring. Arrow keys, wheel, clicks on side cards and populated `1`–`9` keys select; Enter or a click on the selected card alone calls `clipboard:get-history-payload` for that item.
5. Immediately before insertion, the controller validates the original target. It inserts text where valid, handles image/contenteditable behavior, or copies the explicit payload as the safe fallback, then unmounts and unsubscribes.

## Rendering Performance Model

The popup and both Tooltips share the same bounded Preact rendering mechanism:

- `HistoryPanel` requests page zero and `ItemList.tsx` renders rows of fixed per-type height (image rows are taller) with stable keys and overscan two. Near-end scroll requests the next bounded page.
- Popup and tooltip keep the previous accepted page while a debounced/tokenized request is pending, then commit one fully ranked replacement. They do not render an exact phase followed by a fuzzy phase.
- Search: the background-selected trigram engine indexes full non-image text plus metadata. It retains only the requested offset, page, and one look-ahead result; exact substring receives strongest rank. Derived persistence is versioned and optional under quota pressure.
- Filters: date (`today`, `7d`, `30d`, `all`), pin state, source, and language are pure predicates in `history-view`. Tab badges are counted before search but after active non-query filters.
- Highlighting: Fuse match indices are converted to field-level highlight ranges for content, page title, domain, and language. Direct substring fallback is used when Fuse does not provide renderable indices.
- Tooltip: `ItemList.tsx` renders a window plus overscan inside a spacer representing the complete list, positioned by cumulative row offsets. Keyboard selection adjusts the viewport directly from those offsets (only when the selection moves, not on live refreshes), without mounting off-screen cards, and memoized item cards keep unchanged rows stable.
- Tooltip card memoization: `ItemCard.tsx` exports a `memo()`-wrapped card. On each parent update, Preact compares the previous and next props for that visible card: the item object, keyboard-selected state, multi-select state, select mode, and action callbacks. If those props are unchanged, Preact skips rendering that card. For example, when keyboard selection moves from row 3 to row 4, rows 3 and 4 render because their selected state changed, while the other visible rows are skipped. This complements virtualization: virtualization limits how many cards exist in the DOM, while memoization limits how many of those visible cards re-render on small state changes.
- Repeated cards must not use `backdrop-filter`, entry animations, animated transforms, or animated box shadows. Hover and selection feedback is restricted to background, border, color, and opacity.
- Quick Armory is the scoped exception: it animates only its fixed HUD (card transforms/opacity on selection changes, lane rows on lane changes). Its durations come from the motion tokens, which are zero under `prefers-reduced-motion: reduce`, and it never virtualizes or renders a full history list.
- Image previews use independently persisted thumbnails. Visibility clients deduplicate in-flight IDs, cache the UI session, cancel queued off-window rows, fetch at concurrency two, and never request originals for rendering.
- Initial history reads are independent from asynchronous pruning/settings maintenance in the background.
- `tests/e2e/popup-large-history.spec.ts` seeds 500 items and records tab-switch duration, scroll duration, rendered-card count and long tasks; `popup-layout-shift.spec.ts` records CLS.

### Popup Load And Filtering

1. `IndexPage.tsx` subscribes to the settings store, loads settings and renders `HistoryPanel` with its client/actions.
2. The panel requests `clipboard:query-history` page zero; no full snapshot crosses into popup memory.
3. Mutations use typed commands for multi-delete, restore, pin, language override and Quick Slots.
4. Background serializes and persists mutations, then posts payload-free invalidations to open popup ports and subscribed tabs.
5. Search, active tab, date/pin/source/language filters and selection live in the shared panel session hooks, not `ClipboardStore`.
6. `HistoryQueryService` applies eligibility and exact/trigram ranking before returning a bounded page and facets. The list windows that accepted page and loads more only near the viewport end.

### Copy Or Paste From UI

1. `ItemCard.tsx` and keyboard/bulk controls call the panel's guarded `HistoryActions` adapter.
2. Popup and browser adapters resolve explicit payloads through `SurfaceClient`; desktop actions send item IDs to runtime-owned IPC.
3. Text is copied verbatim; image copy writes a resolved image Blob through `navigator.clipboard.write()`.
4. Popup paste sends `paste-to-active` through background to the active tab's content script, which inserts into the field its Tooltip is attached to or, with the Tooltip closed, into the last text field the user focused (cleared when focus or a click moves to a non-field). The background forwards the real result (no content script or no editable target → failure), so the popup never reports a paste that did not happen. Browser Tooltip paste inserts into its captured editable target or returns a copy-only fallback; a failed Tooltip copy returns `failed` and keeps the Tooltip open. Desktop main owns native paste and feedback.
   Images (Tooltip, Quick Armory, popup) go through `pasteImageIntoTarget` in `src-bex/quick-armory/target-actions.ts`, which pastes like a real Ctrl+V: it dispatches a `paste` event whose `clipboardData` carries the image as a `File`, so pages that accept pasted images (chat/issue composers, rich editors) upload it themselves. If no page handler takes it, a plain contenteditable receives an `<img>`; a field that cannot hold images (plain `input`/`textarea`) gets the image on the clipboard with a Ctrl+V hint. The popup passes `copyFallback: false` (the unfocused page cannot write the clipboard), receives `image-not-insertable`, and copies the image itself. Desktop images keep the native path (system clipboard + real Ctrl+V).
5. The panel translates outcomes into confirmation/toasts unless the wrapper returns `handled`.

### Settings Updates

1. `SettingsPage.tsx` reads `useClipboardStore()` and calls `store.updateSettings(patch)` so subscribers rerender; resetting replaces `store.settings`.
2. `store.saveSettings()` normalizes and writes the settings object to `chrome.storage.sync`, returning a success boolean. Failure restores the last confirmed settings and theme.
3. `SettingsPage.tsx` debounces success notifications through the shared `FeedbackHost`, shows a persistent retry toast on save failure, and offers a confirmed reset to `createDefaultUserSettings()` without clearing history.
4. Popup state and content-script behavior are updated through settings load and `chrome.storage.onChanged` listeners.
5. Themes are applied by `src/themes/index.ts` through CSS custom properties on `:root`, and the settings page renders an interactive tooltip preview using the selected theme, position, and density.
6. Choices use `SettingsSegmented.tsx` (shared `SegmentedControl` radiogroup, sliding thumb and current-option helper line) for 2–3 short options and `SettingsSelect.tsx` (shared `Select` button/listbox with icon, label, muted description, selected check and optional search) for longer lists. Both are controlled TSX wrappers used by browser Settings, desktop Settings and the category-rule editor. The shared popover handles portals, positioning and keyboard focus.

### Custom Categorization

1. Rules are edited in `CategoryRuleEditor.tsx`.
2. Rules are stored in `UserSettings.categoryRules`.
3. `identifyCategory(content, rules)` evaluates rules before built-in image, link, and code detection.
4. First matching rule wins.
5. Non-exclusive rules assign `customCategory`; exclusive rules assign `exclusiveCategory`.

Text-like capture paths use the same shared category contract. BEX `copy-capture.ts` and Electron `clipboard-watcher.ts` pass the configured `categoryRules` and persist the full `{ type, language, customCategory, exclusiveCategory }` result. Exclusive entries stay out of `All`; non-exclusive custom entries remain eligible for `All` and their named tab. Image acquisitions construct `type: "image"` directly and do not run arbitrary regexes over potentially large base64 data URLs. The popup and SPA debug history port consume repository summaries; renderers do not own a separate capture/list pipeline.

## Storage Strategy

| Data                        | Current Storage                                                                                                                                                   |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser history catalog     | `chrome.storage.local` private v2 catalog/schema keys                                                                                                             |
| Browser Quick Slot registry | `chrome.storage.local.quick-armory:v1:slots` (slot-to-item-ID only)                                                                                               |
| Browser originals           | `chrome.storage.local` private per-ID payload keys                                                                                                                |
| Browser thumbnails          | `chrome.storage.local` private per-ID thumbnail keys                                                                                                              |
| Browser search index        | Versioned/reconstructible private derived key when quota permits                                                                                                  |
| Browser settings            | `chrome.storage.sync.settings`                                                                                                                                    |
| Desktop profile repository  | Electron `userData/profile/` transactional generations, encrypted or plain repository envelopes, opaque mailbox records, and redacted/encrypted recovery evidence |
| Version                     | `package.json`, synced to manifest and `src/shared/version.ts`                                                                                                    |

Catalog reads do not read originals and are not blocked by synchronized-settings access. The background alone owns both catalog/payload keys and the v1 Quick Slot registry; the registry stores references only and is reconciled from the final catalog after mutations. `BrowserHistoryRepository` loads cached retention settings inside its mutation queue and applies the shared selector before the single catalog publication for add, restore, controlled/native replacement, and unpin. That publication is the commit point; subsequent physical cleanup is best-effort and retried by startup reconciliation. Startup and settings changes call `repository.prune(...)` without materializing all originals; unchanged ID order is a no-op. Initial settings I/O resolves once before the first retention-sensitive mutation and later settings changes update the cached policy before pruning.

### Lettura e scrittura per superficie

| Superficie                     | Legge da                                                             | Scrive su                                                                                       |
| ------------------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| **Background**                 | `chrome.storage.local` (lettura diretta)                             | `chrome.storage.local` (unica autorità)                                                         |
| **Popup Preact**               | Injected `SurfaceClient` (BEX adapter → background runtime messages) | Injected `SurfaceClient` (BEX adapter → background runtime messages)                            |
| **Tooltip Preact**             | Injected `SurfaceClient` (BEX adapter → background runtime messages) | Injected `SurfaceClient` (BEX adapter → background runtime messages)                            |
| **Content script**             | Background via `chrome.runtime.sendMessage`                          | Background via `chrome.runtime.sendMessage`                                                     |
| **Native host relay**          | Validated protocol messages only                                     | Offline incoming mailbox only; never authoritative history                                      |
| **Desktop renderers**          | Validated `window.clipboardDesktop` methods and events               | Validated `window.clipboardDesktop` requests to main, never direct filesystem writes             |
| **Electron desktop runtime**   | Typed repository/settings ports in the composition root              | `userData/profile/` through the runtime composition root (single writer)                        |
| **Desktop repository adapter** | `userData/profile/` via typed repository methods                     | Single serialized writer; encrypted profiles use AES-GCM records and locked mailbox persistence |
| **Debug SPA**                  | `localStorage` (locale, nessun background)                           | `localStorage` (locale, nessun background)                                                      |

In extension mode the background is the only code that accesses `chrome.storage.local`. The Preact popup, Tooltip, and content script receive bounded query pages, thumbnail responses, typed Quick Armory/session summaries, or an explicitly requested payload—not canonical full snapshots. Desktop renderers use the typed preload bridge; the main-process runtime writes exclusively through the repository composition root. The native host only relays validated protocol messages, and the repository adapter is the authoritative encrypted/plain desktop storage boundary.

Source metadata is provenance-gated. The content script attaches `sourceContext`
only for payloads created from a direct page `copy` event, where the browser page
is known to be the copy origin. Clipboard polling and fallback reads still save
external clipboard content, but they omit `sourceContext` because the focused tab
only proves where the script ran, not where the content came from. Duplicate
history merges keep the existing canonical ID and preserve pin, Quick Slot,
thumbnail state, and existing language/category/source metadata whenever the
new capture omits those optional values.

## Category Detection

Pure category logic lives in `src/shared/category-engine.ts`.

Detection order:

1. Custom rules.
2. Base64 image data URLs.
3. URL-like text.
4. Programming language detection through `src/shared/code-detector.ts`.
5. Plain text fallback.

Browser and Electron capture call the shared engine directly with optional category rules. Image capture bypasses rule evaluation and remains `type: "image"`; category detection is pure shared logic rather than renderer state.

## Theming and design tokens

- **Single registry.** `src/themes/index.ts` is the only source of palettes and tokens; every surface renders the same `--cb-*` custom properties. Theme ids are persisted in user settings: never rename one, only add.
- **Six themes, two visual families.** Classic (`midnight`, `light`, `nord`): rounded corners (`--cb-radius-*` 6/10/14px), system font, no glow, no HUD decorations. HUD (`cyberpunk` "Cyberpunk Neon", `noir` "Cyberpunk Noir", `phosphor` "Retro Terminal"): 2/4/6px radii, local system tech/mono display font stacks, uppercase tracked labels, `--cb-glow`, and `--cb-hud-accent: 1` (panel accent lines). Body text uses the shared system font stack; no font assets are bundled. `resolveTheme` falls back to `midnight` for unknown ids.
- **Token families.** Palette per theme: `--cb-bg/surface/elevated`, `--cb-primary/secondary/accent/danger/success` (+ `-rgb` for alpha), `--cb-text`, `--cb-text-muted`, `--cb-border`, `--cb-toggle-thumb`, and the on-color tokens `--cb-on-primary` / `--cb-on-danger` (labels on filled primary/danger buttons, active tabs and tags). Style per theme: radii, `--cb-font-display`, `--cb-label-transform/tracking`, `--cb-glow`, `--cb-hud-accent`. Theme-independent `THEME_SCALE`: spacing, body/mono fonts, font sizes, shadows, `--cb-focus-ring`, easing (`--cb-ease`, `--cb-ease-out` for arrivals and selection, `--cb-ease-in-out` for moves between rests, `--cb-ease-spring` only for tiny success marks), and `--cb-motion-fast/base/slow/slide` (120/180/260/340ms; `slide` for carousel and lane movement). Literal durations are not allowed in CSS; JS timers and Web Animations that must match the tokens use `motionDurationMs("fast" | "base" | "slow" | "slide")`.
- **Motion rules.** Only `transform` and `opacity` move; colors may cross-fade. Selection never triggers keyframe sweeps, glows or pulses; geometry never depends on content (fixed rows and cards; feedback overlays instead of pushing layout); direction is consistent (next/older to the right, next lane below).
- **Shadow roots.** The content-script Tooltip, Quick Armory and the Electron overlays cannot see page or app CSS, so they emit `themeVariablesRule(selector, name)` (palette + style + scale tokens and the reduced-motion override) into their own `<style>`; `generateTooltipCSS()` builds on it and the desktop overlay layers `desktop-overlay.css` on top.
- **Popup and desktop windows.** `applyTheme(name)` writes the same `--cb-*` rule and `color-scheme` on `:root` (`<style id="clipboard-theme-variables">`) and sets `html.theme-<name>` / `data-theme`; it emits no parallel framework-brand variables. `src/css/app.css` supplies document/surface layout, while namespaced page CSS and `.cb-*` shared controls consume the tokens directly, including dialogs portaled into `document.body`.
- **Host-DOM elements.** The input icon and page notifications live in the visited page, outside any shadow root, so they must not inherit host `--cb-*` values: they call `resolveTheme` and declare the palette inline, and read durations and easing straight from `THEME_SCALE` (`--cb-focus-ring` references the inline-declared `--cb-bg` / `--cb-primary`).
- **Reduced motion.** `themeVariablesRule` zeroes `--cb-motion-*` under `prefers-reduced-motion: reduce`, so every transition and animation collapses without per-rule media queries; JS-side code reads `motionDurationMs` (0 when reduced) or skips the effect.
- **Focus and contrast.** Interactive elements show `--cb-focus-ring` on `:focus-visible` (box-shadow plus a transparent outline that stays visible in forced-colors mode; `.cb-focus-ring` in the popup, one shared rule in `generateTooltipCSS()`, a dedicated rule in `desktop-overlay.css`). `tests/unit/themes/contrast.test.ts` guards 4.5:1 for text and muted text on bg/surface/elevated, `--cb-on-primary` on primary and `--cb-on-danger` on danger, and 3:1 for the focus ring color, in every theme.
- **Feedback channels per surface.** Popup and Settings pages use `useFeedback` → `src-bex/ui/feedback.tsx` / `FeedbackHost`: deduplicated `.cb-feedback` toasts, timed or persistent notices, action buttons, and `role="status"` / `"alert"`. Shared popup/Tooltip history uses the in-panel `.tooltip-toast` with Undo and a fading row check; the browser Tooltip also has a host-page notification and a success ring on the pasted input. Desktop Tooltip uses the `.desktop-feedback` banner (`data-testid="tooltip-feedback"`), pin-saved check and drawer "Salvato" indicator; Settings windows also use inline `role="status"` notices. Quick Armory uses `.quick-armory-feedback` in the fixed footer (`aria-live`).

## Keyboard Shortcuts

Extension commands are declared in `src-bex/manifest.json`.

- `_execute_action`: opens the popup.
- `toggle-tooltip`: toggles the tooltip on the focused input.
- `toggle-armory`: toggles the independent Quick Armory HUD (`Ctrl+Shift+K` on Chrome, `Ctrl+Alt+K` in the Firefox override).

`SettingsPage.tsx` reads commands through `browser.commands.getAll()`. Chrome shortcut updates are attempted through `chrome.commands.update` when available. Firefox is treated as read-only and points the user to browser-managed shortcut settings.

### Desktop shortcut editing and Settings presentation

Desktop Settings reuses `ShortcutRecorder.tsx` through `DesktopShortcutControls.tsx`. The desktop mode converts keyboard events into Electron accelerators, compares aliases for local duplicates, and submits a plain shortcut patch through `window.clipboardDesktop`. The main-process manager probes the complete binding set atomically; refused changes reload the stored values in the renderer. Pending saves disable editors, and optional diagnostics cannot turn a committed change into a reported failure. Browser command editing keeps its browser-specific format and capability checks.

Electron 39 does not expose shortcut suspension. The local `GlobalShortcutManager` therefore separates committed desired bindings from current OS registrations. Settings focus releases registrations while preserving desired bindings; blur/close restores them. Edits during suspension still probe the OS, release the probes, and reject conflicts before persistence. Generation guards invalidate queued/stale callbacks, and shutdown prevents registrations from being restored by window events. Initial registration and resume failures remain visible in diagnostics.

Settings uses scrollable cards, palette previews and responsive Quick Slot cards consistent with the extension tokens. `ThemePicker.tsx` reads the existing theme registry, uses controlled selection and accessible radio keyboard navigation, and previews synthetic content. Its pending-save guard prevents overlapping theme selections. Shared theme updates follow the repository settings path and existing invalidation flow; desktop shortcuts remain desktop-only settings. `src/css/app.css` applies the fixed 400×600 size only to documents marked `data-surface="popup"`; desktop Settings, onboarding and overlay documents use their BrowserWindow viewport. No separate palette registry or history writer is introduced.

## Version Management

`package.json` is the single source of truth.

Scripts:

- `npm run version:patch`
- `npm run version:minor`
- `npm run version:major`
- `npm run version:sync`

The `prebuild` hook runs `version:sync` for `npm run build`; the explicit extension and Electron build scripts preserve version synchronization as well. New builds should bump the version with the appropriate version script before producing artifacts.

## Testing

Unit tests:

- Config: `vitest.config.ts`
- Location: `tests/unit/`
- Command: `npm run test:unit`
- Scope: shared logic, plain stores, Preact pages/controls/hooks, BEX tooltip helpers, and themes. Migrated page/component/store suites retain their existing `.test.ts` filenames; Preact DOM helpers live in `tests/unit/preact-dom.ts`, while existing TSX suites keep their `.test.tsx` names.
- Native Rust: `cargo test --manifest-path native/Cargo.toml --workspace`, `cargo clippy --manifest-path native/Cargo.toml --all-targets -- -D warnings`, `cargo clippy --manifest-path native/Cargo.toml --target x86_64-pc-windows-gnu -p clipboard-win-helper -- -D warnings`, and `cargo build --release --target x86_64-pc-windows-gnu --manifest-path native/Cargo.toml -p clipboard-win-helper`; set an absolute `CARGO_TARGET_DIR` when sharing artifacts. `native/host/tests/fixtures/` pins native-host compatibility; `native/win-helper/tests/protocol.rs` plus library tests cover portable helper contracts. Actual Win32 behavior requires Windows.
- Binary integration: Vitest global setup builds the Rust host once; `tests/unit/native-host/protocol.test.ts` and `tests/integration/native-host/` drive the real executable. Desktop sync/crash/privacy suites use a test-only binary client rather than importing native-host implementation code.
- Vitest uses two file workers to bound the combined memory/I/O of fsync/KDF-heavy repository tests, crash children, and real host processes; production handshake/request deadlines remain unchanged. The Rust operation normalizer moves image/ciphertext storage rather than cloning it, and fixture-backed tests cover JavaScript UTF-16/whitespace/JSON-number semantics as well as protocol bytes.

E2E tests:

- Config: `playwright.config.ts`
- Location: `tests/e2e/`
- Command: `npm run test:e2e`
- Requires a built Chrome extension in `dist/bex-chrome/` (`npm run build:extension:chrome`).
- Browser extension E2E tests need headed Chrome in the current Chromium setup because headless does not start the extension service worker reliably. The default extension launcher still runs headed, but adds minimized/off-screen window flags so Chrome should not steal focus during normal test runs. Use `npm run test:e2e:headed` or `npx playwright test --headed` for a visible browser during manual debugging.

Desktop E2E tests:

- Config: `playwright.electron.config.ts`
- Location: `tests/e2e-electron/`
- Command: `npx playwright test --config playwright.electron.config.ts`
- Global setup rebuilds stale or incomplete `dist/electron/UnPackaged/` output with `node scripts/build-electron.mjs --skip-pkg`; `ELECTRON_E2E_SKIP_BUILD=1` reuses an existing build.

Agent/debug runner:

- Script: `scripts/debug-extension.ts`
- Command: `npm run test:debug`

SPA probes:

- `scripts/test-spa.ts` and `scripts/test-settings.ts` target the debug Vite server on port 9000 (`npm run dev`); `scripts/test-static.ts` expects a separately served UI on port 9001.
- Screenshots are written under ignored `test-results/`; these probes supplement but do not replace extension E2E coverage.

## Current State Assessment

What is in good shape:

- Core extension storage flow exists and is covered by unit and E2E tests.
- Popup history UI has search, category tabs, pinning, deletion, copy/paste actions, and multi-select.
- Popup history UI has fuzzy search, active filter chips, tab counts, language filtering, source metadata, pinned/recent sections, compact/detailed density, and six-second Undo for delete.
- Tooltip uses the shared search/order/filter pipeline, Tabler icons, live relative dates, link visuals, calm selection states, accessible focus states, compact/detailed density switching, and compact Undo for delete.
- Quick Armory has a typed, summary-only session boundary, a background-owned v1 slot registry, popup/tooltip/Settings assignment surfaces, and a dedicated Shadow DOM HUD with a fixed-size directional ring, vertical category lanes, pointer support, two sizes, explicit confirmation and target-safe fallback.
- Shared category and code detection are isolated enough to test.
- Settings UI covers themes, tooltip behavior, tooltip preview, onboarding replay, shortcuts, category rules, history controls, reset defaults, and clear-all.
- Version sync is centralized and build-safe.
- Native compatibility framing and legacy snapshot ownership are regression-covered: the host buffers bounded frames and cannot write, while Electron serializes atomic snapshots and suppresses import echoes.
- Browser History v2 retention is enforced before mutation publication, including restore/import/unpin, with pinned exclusions, single-revision invalidation, and reopen parity.
- Input icon positioning and tooltip keyboard hooks have targeted tests.

- The desktop repository now supports plain and AES-256-GCM encrypted profiles. `CryptoProfileService` owns wrapped master-key lifecycle and zeroization; the repository codec encrypts authoritative records, search indexes, journals, complete persisted mailbox operations, and recovery artifacts. Locked profiles expose only the separately wrapped mailbox persistence path.
- Browser canonical storage remains plaintext; pairing/key sessions encrypt sync-operation bodies for encrypted desktop profiles. The relay cannot read the handed-off master key.
- The desktop composition root composes the repository, crypto/settings, query/mutation, paste, IPC, overlays, tray, watcher, shortcuts, and sync lifecycle behind the typed `window.clipboardDesktop` bridge without importing renderer stores, UI hooks, or browser globals. Clipboard capture, baseline Windows paste injection, authenticated sync, offline mailbox, pairing and key handoff are implemented behind their lifecycle slots.

The Task 4 repository adapter also exposes read-only shared-settings and Quick
Slot accessors. Shared mutations commit as repository sync operations, while
desktop-only settings use atomic JSON under `userData/settings/`; no second
desktop store or writer is introduced.

Main issues to address:

- Windows qualification remains open: real-overlay target/focus handoff and paste matrix, installed-app performance, browser live/offline sync, and installer clean/upgrade/repair/uninstall. See `docs/windows-desktop-validation.md`.
- Theme definitions are shared between the popup/options app and the content-script tooltip; keep new visual tokens in `src/themes/index.ts` and make tooltip styles generate Shadow DOM variables from that source.

## Recommended Next Phases

1. Stabilize extension build and tooltip architecture.
   - Remove or isolate legacy tooltip rendering code.
   - Add a focused E2E test for tooltip open, search focus, keyboard selection, paste, dock, resize, and close.

2. Make settings authoritative.
   - ~~Enforce `historyLimit` and `retentionDays` in background storage.~~ ✅ Done — serialized mutations publish only the retained catalog and startup/settings changes prune without loading all originals.
   - ~~Pass `categoryRules` into every category detection path.~~ ✅ Done — BEX, SPA, and Electron all use the shared classifier and persist full custom-category metadata.
   - Keep shortcut behavior documented per browser.

3. Consolidate shared logic.
   - Move common tooltip categories, tabs, and filtering into shared modules where possible.
   - Keep category behavior in shared logic rather than duplicating it between Preact surfaces and content-script wrappers; theme constants live in `src/themes/index.ts`.
   - When slot metadata becomes part of `ClipboardItem`, replace only the `QuickSlotRepository` adapter while preserving the typed Quick Armory message and summary contracts.

4. Qualify the desktop architecture on Windows.
   - Electron uses IPC-backed storage and an isolated main-process composition root.
   - Complete the Windows hardware and installer release gates.

5. Harden sync and storage.
   - ~~Decide whether `chrome.storage.local`, native file, or another layer is the canonical history source.~~ ✅ Done — `chrome.storage.local` is canonical browser storage; the Electron-written legacy file is a read-only browser import source until the versioned relay replaces it.
   - ~~Make native messaging parsing resilient and eliminate competing snapshot writers.~~ ✅ Done — buffered framing and Electron-only atomic compatibility writes are covered by process/unit regressions.
   - Merge/dedup semantics use shared HLC registers and content-derived clip identities; continue differential browser/desktop coverage.

6. Product polish backlog.
   - Favorites/dashboard for curated clips.
   - Better favorite grouping and metadata.
   - Broader accessibility pass for contrast, labels, and reduced motion.
   - Move the imperative Tooltip header (title, dock/pin/reset/close) into Preact so it can share the Tabler icon set.
   - Link previews do not follow redirects; a same-site redirect allowance (validated hop by hop where the platform exposes `Location`) would cover more links.
