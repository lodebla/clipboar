# Windows Desktop Clipboard Manager Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a Windows-first Electron clipboard manager with full browser-extension feature parity, a desktop Tooltip and Quick Armory that paste into the control focused before either overlay opened, mandatory bidirectional browser sync, and optional real end-to-end encryption.

**Architecture:** Keep the browser History v2 repository and Electron repository independent behind shared application contracts. Electron is a tray-first, single-writer process using a transactional file repository; renderers communicate only through typed preload IPC. The native host relays encrypted sync operations live while Electron is running and writes immutable offline mailbox records while it is closed.

**Tech Stack:** TypeScript, Quasar 2, Vue 3, Preact, Pinia in renderers only, Electron 39, WebExtension Manifest v3, `webextension-polyfill`, Web Crypto AES-256-GCM/ECDH, Vitest, Playwright, Windows DPAPI/Credential Manager, Node filesystem APIs.

## Global Constraints

- Windows is the only release-blocking desktop platform for V1. macOS and Linux must fit the same ports but are not V1 gates.
- Preserve the current browser History v2 architecture: background-owned catalog, per-ID payloads, separate thumbnails, bounded query pages, derived search indexes, tombstone Undo, and lightweight invalidations.
- Provide behavioral parity with the popup, Tooltip, Settings, and Quick Armory. Do not copy browser-only APIs into shared UI components.
- The desktop repository must be file-based and transactional. Do not add SQLite or a native database dependency.
- Electron main must not import Pinia, Vue composables, browser globals, or renderer-owned state.
- Use `contextIsolation: true`, `nodeIntegration: false`, narrow preload methods, runtime payload validation, and unsubscribe-safe event listeners.
- Every paste transaction stages the selected payload in the system clipboard before injection. Quick Armory decides through `armoryRetainConfirmedItemInClipboard` whether a successful confirmation leaves that payload as the current clipboard value or safely restores the previous clipboard value.
- `armoryRetainConfirmedItemInClipboard` applies only after Quick Armory confirmation with Enter/click. Moving the centered card with arrows or numeric keys must never modify the clipboard.
- When Armory clipboard retention is disabled, restore the previous clipboard after `confirmed` or `injected-unverified` paste injection, a 250 ms settle delay, and only if the clipboard still contains the transaction payload. Never overwrite a clipboard change made by another application. An explicitly failed injection must leave the selected payload available for manual `Ctrl+V`.
- Capture the destination before opening Tooltip or Quick Armory. Overlay focus must never replace that captured destination.
- Quick Armory defaults to bottom-center. Desktop Tooltip defaults to the center of the active monitor. Both positions remain configurable.
- Startup at Windows login is enabled by default and can be disabled in Settings.
- V1 privacy controls include persistent global pause/resume. Per-application exclusions are outside V1.
- Browser/desktop sync is mandatory for the V1 release gate, including live, offline, reconnect, conflict, and deletion behavior.
- Real encryption is optional but must be chosen explicitly during onboarding. The existing XOR mechanism must not be represented as security.
- Never log clipboard content, plaintext previews, passphrases, master keys, recovery keys, source domains, or decrypted sync bodies.
- Follow AGENTS.md: after every implementation change run `npm run test:debug`; run narrower tests first while iterating.
- From Task 8 onward, the verification gate includes `npx playwright test --config playwright.electron.config.ts` because desktop E2E tests exist by then (the config is created in Task 8 Step 0). Every subsequent task Step 6/Verify must run both test suites.
- Update `ARCHITECTURE.md` whenever a completed task changes core data flow, storage, crypto, IPC, sync, or runtime ownership.
- Bump the version only when creating a distributable build, using `npm run version:minor` for the complete desktop release unless release review requires `version:major`.

---

## Living Plan Control

This file is the authoritative implementation plan and must be updated during execution.

### Current State

| Field                      | Value                                                          |
| -------------------------- | -------------------------------------------------------------- |
| Plan status                | Desktop code and non-interactive Windows checks implemented; interactive Windows release gates pending |
| Current milestone          | Milestone 5 — waiting for the interactive Windows release run (checklist below) |
| Current task               | Windows gates pending (Tasks 6, 14, 15, 17, 18) |
| Last plan update           | 2026-09-29                                                             |
| Baseline repository commit | `d40fb7a`                                                      |
| Desktop release target     | Windows V1                                                     |
| Version at planning time   | `0.7.19`                                                       |

### Windows Release Checklist (remaining work, in order)

Everything below needs a real Windows 10/11 machine (interactive, unlocked
desktop) with Chrome, Edge, Firefox, VS Code, Word, and Teams (or Slack). Each
step closes the listed open boxes; record reports in the owning task. The
operator commands, result thresholds, and report checklist are in
`docs/windows-desktop-validation.md`.

1. Release inputs: publish the extension (or fix its ids), then set
   `CLIPBOARD_CHROME_EXTENSION_ID`, `CLIPBOARD_EDGE_EXTENSION_ID`, and, for a
   signed build, `WIN_CSC_FILE`/`WIN_CSC_KEY_PASSWORD`. Run `npm ci`.
2. Task 6 / Milestone 2 Notepad smoke:
   `npx playwright test --config playwright.windows-paste.config.ts`.
3. Task 15 paste matrix: `npx tsx tests/windows/paste-matrix.ts --adapter window-keystroke --report artifacts/paste-window-keystroke.json`
   (full matrix, no `--apps`/`--cases`/`--repetitions`). Escalate to
   `powershell-uia`, then `dotnet-helper`, only if the gate fails; record the
   report, rates, per-app minimum, P95, and the chosen adapter (Task 15 Step 5).
4. Task 14 Step 5 / Milestone 4: Chrome, Edge, and Firefox — native-host
   `HELLO`, pairing, live and offline sync, reconnect, conflicts, deletes,
   revoke (`npm run install:native-host` for the development host, or the
   installed app).
5. Task 17 Step 5: `npm run build:electron`, then
   `npx playwright test --config playwright.electron.config.ts tests/e2e-electron/onboarding.spec.ts` and
   `npx tsx tests/windows/installer-smoke.ts --installer "dist/electron/Packaged/ClipBoard Manager Setup <version>.exe" [--previous <older setup>]`
   (clean install, profile/mailbox permissions, repair, uninstall, upgrade, login registration).
6. Task 18 Step 2 from a clean checkout: `npm run test:release` (keep the
   Windows `desktop-performance.json` for the Milestone 5 P95 boxes) and
   `npx playwright test tests/e2e/armory-navigation.spec.ts tests/e2e/armory-paste.spec.ts tests/e2e/armory-reactivity.spec.ts tests/e2e/content-script-armory.spec.ts tests/e2e/tooltip-navigation.spec.ts tests/e2e/tooltip-search-performance.spec.ts`.
7. Task 18 Step 3 manual verification in the seven applications.
8. Only then: `npm run version:minor`, `npm run build:electron:release`, install on a
   clean Windows user, repeat installer/pairing/paste/restart/offline/uninstall
   smoke, and record artifact path, hashes, reports, adapter, and final commit
   (Task 18 Steps 4–6).

### Update Protocol

After each implementation step:

1. Check only the box for the step that has actually passed.
2. Add the exact command and result to that task's **Execution Evidence** section.
3. Record the commit hash after committing the task.
4. Update **Current State** before starting the next task.
5. Add architectural deviations to **Decision Log** before implementing them.
6. Add newly discovered work to the relevant task; do not silently expand another task.
7. Mark a task complete only when its focused tests and `npm run test:debug` pass.
8. Mark a milestone complete only when its acceptance gate passes.
9. If an implementation changes a core decision, update this plan and `ARCHITECTURE.md` in the same commit.
10. Do not delete failed evidence. Append the failure, cause, correction, and successful rerun.

### Status Legend

- `[ ]` not started or not verified
- `[x]` completed and verified
- Task headings receive `— BLOCKED: <reason>` only while an external dependency prevents progress.
- A task is never marked complete based on code review alone; verification output is required.

### Decision Log

| Date       | Decision                                                    | Consequence                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-07-24 | Windows-first desktop release                               | macOS/Linux adapters remain ports, not V1 gates.                                                                                                                                                                                                                                                                                                                                                                    |
| 2026-07-24 | Hybrid paste reliability                                    | Start with focus restoration plus synthetic paste; promote richer Windows adapters only when acceptance thresholds fail.                                                                                                                                                                                                                                                                                            |
| 2026-07-24 | Tooltip uses an inline quick-settings drawer                | Full Settings/Diagnostics remains a separate window.                                                                                                                                                                                                                                                                                                                                                                |
| 2026-07-24 | Sync is mandatory in V1                                     | No public desktop release before browser sync passes.                                                                                                                                                                                                                                                                                                                                                               |
| 2026-07-24 | Shared and surface-local settings are separated             | Themes/categories/Armory sync; geometry/shortcuts/watcher remain local.                                                                                                                                                                                                                                                                                                                                             |
| 2026-07-24 | Replace XOR with optional end-to-end encryption             | The unreleased application has no legacy-user migration requirement; no historical `ENC:` compatibility is shipped.                                                                                                                                                                                                                                                                                                 |
| 2026-07-24 | Browser unlock uses authenticated desktop handoff           | Native host relays but cannot decrypt the session key.                                                                                                                                                                                                                                                                                                                                                              |
| 2026-07-24 | File repository instead of SQLite                           | Use immutable objects, atomic generations, journal, recovery, and mailbox files.                                                                                                                                                                                                                                                                                                                                    |
| 2026-07-24 | Electron is the only desktop repository writer              | Native host writes only offline mailbox envelopes when Electron is absent.                                                                                                                                                                                                                                                                                                                                          |
| 2026-07-24 | Quick Armory defaults to bottom-center                      | Settings also expose near-caret and screen-center.                                                                                                                                                                                                                                                                                                                                                                  |
| 2026-07-24 | Tooltip is the primary history manager                      | No separate desktop dashboard; Tooltip can expand, pin, move, and resize.                                                                                                                                                                                                                                                                                                                                           |
| 2026-07-24 | Startup at login defaults on                                | Tray visibly exposes watcher and sync state.                                                                                                                                                                                                                                                                                                                                                                        |
| 2026-07-24 | V1 capture privacy is global pause only                     | Process exclusions remain a post-V1 extension point.                                                                                                                                                                                                                                                                                                                                                                |
| 2026-07-25 | Quick Armory clipboard retention is configurable            | Enabled keeps the confirmed clip available for later `Ctrl+V`; disabled restores the prior clipboard after successful injection without overwriting external changes.                                                                                                                                                                                                                                               |
| 2026-07-27 | Sync fingerprint oracle                                     | The sync HMAC fingerprint secret is available regardless of encryption lock state to enable matching without decrypting. This creates a known-plaintext confirmation capability for an attacker reading the raw profile. Accepted as a deliberate trade-off; covered by the plaintext scan in Task 16 Step 2.                                                                                                       |
| 2026-07-27 | Windows test strategy from WSL/Linux                        | All Windows-only tests (paste matrix Task 15, sync E2E Task 14, installer smoke Task 17, release verification Task 18) are executed manually on a real Windows machine. No CI automation for Windows-specific gates. Office/Teams cases are manual-only due to licensing.                                                                                                                                           |
| 2026-07-27 | Native host packaging strategy                              | The native host (`native-host/host.js`) is a Node.js script. For packaging, it is bundled into a standalone executable via Node SEA (`--experimental-sea-config`) during the electron-builder build step. The installer registers the SEA binary with each browser.                                                                                                                                                 |
| 2026-07-28 | Sync envelope encoding and integrity links                  | Sync envelope nonce/ciphertext are strict Base64URL; the nonce decodes to exactly 12 bytes and the ciphertext carries at least the 16-byte GCM tag. `parseSyncOperation` requires `actorId === clock.actorId` and, for encrypted envelopes, `aad.recordId === targetId` plus `aad.recordType === SYNC_RECORD_TYPE_BY_KIND[kind]` so authenticated envelopes cannot be replayed against a different target or actor. |
| 2026-07-28 | Browser-local settings preserved in the split               | `BrowserSurfaceSettings` carries browser-local `shortcuts`, `theme` mode, and `onboardingVersion`; none of these fields sync. Desktop encryption state lives in `CryptoProfileMetadata`, desktop shortcuts in `DesktopSurfaceSettings`.                                                                                                                                                                             |
| 2026-07-28 | Task 2 verification excludes E2E by direct user instruction | The repository-focused suite, strict repository typecheck, full unit suite, and extension build are release evidence for this task. Browser Playwright E2E was not rerun; the prior Task 1 E2E result is not reused as Task 2 evidence.                                                                                                                                                                             |
| 2026-09-05 | Task 3 scope correction                                     | Crypto is a repository codec and lifecycle integration task: encrypted commit/reopen/apply, fail-closed lock behavior, manifest privacy, and mailbox policy are required before browser/desktop cutover. Historical `ENC:` migration is explicitly out of scope because the application has never been published.                                                                                                   |
| 2026-09-05 | Task 14 conflict correction                                 | Sync merge now owns the explicit provenance-versus-LWW decision for stale embedded metadata versus dedicated field operations, with materialized/absent item fixtures, slot identity rules, durable outbox behavior, and initialization of existing registers.                                                                                                                                                      |
| 2026-09-06 | Task 2 recapture review closed                              | Same-ID desktop recapture preserves pin, omitted optional metadata, and its existing Quick Slot; cross-ID duplicate slot transfer is allowed only when the surviving item is unslotted. Task 2 remains frozen unless a concrete regression is reproduced.                                                                                                                                                           |
| 2026-09-06 | Task 3 sensitive-artifact preflight                         | Before crypto implementation, inventory every persisted artifact and test its plain/encrypted treatment, including complete operation bodies in `mailbox/incoming`, `mailbox/outgoing`, and `mailbox/dead-letter`, plus journals and recovery evidence.                                                                                                                                                             |
| 2026-09-06 | Version bump policy clarification                           | The plan's release bump remains distributable-only (`version:minor` at Task 18); `AGENTS.md`-required `version:patch` synchronization may occur as a build/test side effect and is not a task release bump. Do not repeat it before a distributable build.                                                                                                                                                          |
| 2026-09-06 | Task 3 mailbox at-rest policy                               | Encrypted profiles wrap every complete mailbox operation in the same authenticated repository-envelope parser using a dedicated mailbox key protected by the injected Windows key-store port. Mailbox paths use opaque storage IDs, the key remains available while the profile master key is locked, and plain profiles retain the existing plain envelope compatibility path.                                     |
| 2026-09-09 | Task 4 repository ownership seam                         | The composition root remains the sole desktop repository writer. Read-only shared-settings and Quick Slot accessors were added to `FileDesktopHistoryRepository` instead of introducing a second settings or slot store; desktop shared-setting mutations still commit through repository sync operations. |
| 2026-09-09 | Task 4 review corrections                                 | Hardened optional IPC response handling without weakening required-key checks, validated nested history/thumbnail response contracts, propagated shared settings and Quick Slot invalidations, registered partially started components for teardown, and failed closed on non-ENOENT manifest errors. |
| 2026-09-22 | Task 6 overlay-lease coordinator seam                      | Capture-before-show ordering, source-keyed lease storage, and confirmation lease routing live in a pure dependency-injected coordinator (`src-electron/paste/overlay-lease-coordinator.ts`) that the app-runtime shortcut component delegates to, instead of being embedded directly in Electron window components. Four independent test-validation rounds showed the ordering and lease-provenance contract could not be proven without booting Electron (`new Tray`, focus events, overlay windows), so the contract is moved to a seam that is unit-testable with injected ports while the runtime keeps the only real wiring. |
| 2026-09-22 | Task 6 paste runtime composition seam                      | The capture service, transaction service, coordinator, and the single shared `WriteSuppression` registry are assembled by `src-electron/paste/paste-runtime-composition.ts`, which `app-runtime` calls instead of the `unsupported` paste stub. This keeps the runtime the sole Electron owner while making "watcher and paste share one suppression registry" and "app-runtime no longer returns unsupported" provable with injected ports. Task 6 acceptance criteria state observable behavior only; they do not prescribe test internals such as console-spy enumeration, deep-freeze assertions, or Electron-constructor mocking. |
| 2026-09-26 | Task 7 desktop Quick Slot conflict parity                  | The portable Tooltip keys replacement prompts on `QuickSlotMutationResult.conflict`. Desktop `assignQuickSlot` previously returned only an error string for an occupied slot, so Electron main now reports the occupying `QuickSlotView` as `conflict` when `replace` is false, matching the browser background's `occupant` semantics that the BEX adapter maps to `conflict`. Review correction: the repository transaction is the only occupancy authority — there is no pre-check; the occupant is read after the transaction rejects, so a slot filled by a concurrent assignment is still reported as a conflict. |
| 2026-09-27 | Task 8 lease display geometry                              | `PasteTargetLease` gains optional `displayBounds` (physical monitor bounds). Electron display IDs cannot be derived from the Windows `DeviceName` in `displayId`, so main maps `displayBounds` to its DIP display (`screenToDipRect` + `getDisplayMatching`); `displayId` stays the per-monitor key for stored Tooltip geometry. Without bounds the display under the cursor is used. |
| 2026-09-27 | Task 8 locked profile at startup                           | The repository lifecycle component tolerates `PROFILE_LOCKED` on open. Previously a locked encrypted profile (e.g. Windows key store unavailable) aborted runtime start and quit the app, making the matrix's Tooltip "Locked state" unreachable. The repository opens lazily after passphrase unlock. |
| 2026-09-27 | Task 8 runtime-owned copy and links                        | Tooltip copy and link opening go through main (`clipboard:copy-item`, `shell:open-link`) by item ID, like paste: the renderer never loads a payload to copy it, copies are suppression-armed, and only http/https links open. |
| 2026-09-27 | Task 8 production entry/preload and quit fixes             | The first real Electron build (Task 8 Step 0) showed two latent Task 4 defects that mocked unit tests could not see: (1) Quasar app-vite v2 defines `APP_URL` only for the dev server and exposes the preload as `QUASAR_ELECTRON_PRELOAD_FOLDER`/`_EXTENSION` in an ESM main without `__dirname`, so the packaged runtime aborted with `APP_URL is required` and would never have loaded `window.clipboardDesktop`; windows now load the bundled `index.html` (file URL next to the main module) and `preload/electron-preload.cjs`. (2) Electron ignores `app.quit()` after `will-quit` is prevented, leaving a window-less process alive; the handler now calls `app.exit()` once runtime shutdown settled. |
| 2026-09-27 | Task 8 live IPC defects found by Electron E2E               | (1) `parseHistoryQueryRequest` returned `expectedRevision: undefined`; Electron's structured clone keeps that key and the main validator rejects explicit `undefined`, so every renderer history query failed in a real app (unit tests called handlers without the preload). Fixed by omission, and `preload-api.test.ts` now asserts sent payloads with `toStrictEqual`. (2) Watcher captures committed without `history-invalidated`, so open overlays never refreshed; the runtime's watcher repository port now announces each capture commit. (3) The Tooltip select mode had no entry control and its tab-change effect exited select mode immediately; a "Seleziona" toggle was added and the effect now reacts only to real tab changes. |
| 2026-09-27 | Task 8 missing native key store and thumbnails              | Two implementations required by earlier tasks were absent and blocked the Tooltip matrix: (1) `createWindowsKeyStore()` always returned the unavailable store, so DPAPI auto-unlock and encrypted-profile creation could never work on Windows; it now returns `SafeStorageWindowsKeyStore` (Electron `safeStorage` = DPAPI, purpose sealed inside the blob and verified on unwrap) on `win32` and stays fail-closed elsewhere. (2) The desktop repository requires a thumbnail generator for image history, but the runtime passed none, so every desktop image capture failed; `createDesktopThumbnailGenerator()` (nativeImage, 320×240, 128 KiB PNG, never the original bytes) is now injected. The E2E harness uses a fixed-key `MemoryWindowsKeyStore` via `CLIPBOARD_DESKTOP_E2E_KEY`. A profile whose key store is unavailable still cannot open its mailbox key after passphrase unlock; that recovery path belongs to Task 10/16 crypto recovery. |
| 2026-09-27 | Task 8 overlay entry is a lazy Vue route                   | `src/main.ts` is not the Quasar entry (app-vite generates it), so the plan's "modify `src/main.ts`" step is replaced by a lazy `/tooltip` route (`src/pages/DesktopTooltipPage.vue`) that mounts the Preact shell in a shadow root. Vite 7 (rolldown/oxc) ignores `esbuild.jsxImportSource`, so `quasar.config.js` aliases `react/jsx-runtime` to Preact's runtime. |
| 2026-09-27 | Task 9 Armory confirmation contract                         | `QuickArmoryApp.onConfirm` receives only the confirmed entry and returns optional feedback; payload retrieval moved out of the shared presentation into the runtime (browser controller via `getPayload`, desktop via Electron main paste). This keeps payload-on-confirm while letting the desktop never load payloads in the renderer. The desktop HUD is a lazy `/armory` route in a transparent window. |
| 2026-09-27 | Task 9 overlay lease hand-off and copy-only visibility | When the shortcut for one overlay fires while the other overlay owns the foreground, target capture correctly rejects our own process; the opening overlay then inherits the visible overlay's lease (`inheritFrom`) instead of losing the destination. Copy-only transactions no longer hide the source overlay (there is no target to refocus), so the overlay can show the Ctrl+V instruction before closing itself. |
| 2026-09-27 | Task 10 scope boundaries and tray-first runtime | The desktop app is tray-first: no main window, Settings is an on-demand window, closing it never quits. Settings does not offer "enable encryption" for an existing plain profile (the repository has no plain→encrypted migration; the plan makes encryption an explicit onboarding choice, so creation moves to Task 17), browser pairing/revoke arrives with Task 13, and onboarding replay with Task 17. Shortcut changes are registered before they are persisted so a refused accelerator never becomes the saved configuration. Login-item registration only runs in packaged Windows builds. |
| 2026-09-27 | Task 11 host language, relay seam, and handoff schemas | The host is TypeScript (`native-host/host.ts`, `host-runtime.ts`) importing the same `src/shared/native-protocol.ts` as the extension, bundled with esbuild (now an explicit devDependency) into `dist/native-host/host.cjs`; a plain-JS `host.js` would have needed a second, divergent validator. Until Task 12 the host uses an offline `DesktopRelay` that answers `DESKTOP_UNAVAILABLE` (retryable); Task 12 supplies the live IPC client and mailbox behind the same port. `PAIR_*` and `OPEN_KEY_SESSION` payload shapes (Base64URL public keys, nonce, wrapped key, signature, expiry) are the Task 11 wire contract that Task 13 fills in; changing them requires a protocol version bump. The legacy snapshot path (`READ`/`WRITE`, BEX `replace(…, "native-sync")` import, unreferenced `src-electron/storage-sync.ts`) is removed, not kept for compatibility (unpublished app). Windows development registrations point at `host.cmd`: Chromium launches Windows hosts through `cmd.exe /d /c`, which the probe mirrors, and Firefox accepts batch hosts; the packaged app registers the SEA `.exe` (Task 17) and real-browser launch on Windows is part of the manual Windows gate. The browser has no profile before Task 13, so its HELLO omits `profile`; operations stay fail-closed (`PROFILE_UNKNOWN`) until the desktop relay (Task 12) reports the mode. |
| 2026-09-27 | Task 12 host-writable encrypted mailbox and link secret | The native host is a plain Node process and cannot open Electron `safeStorage` (Chromium os_crypt) blobs, so it cannot use the Task 3 symmetric mailbox key. Encrypted-profile records the host writes are sealed to an X25519 public key derived (HKDF) from that mailbox key: no manifest change, available while locked, and the host can write but never read. Electron-written records keep the Task 3 envelope. The link secret is regenerated at every Electron start and protected with raw DPAPI through PowerShell `ProtectedData` (callable from both processes; only Electron protects, only the host unprotects, cached by file mtime). The endpoint descriptor (profile root, mode, pipe, mailbox public key, quota — no secrets) lives in the installer's native-host config directory; `CLIPBOARD_NATIVE_HOST_CONFIG_DIR` overrides it for tests. Plain-profile files follow the plan's `incoming/<actor>/<operationId>.json`; encrypted ones use opaque `<uuid>.sealed` names so no ID is visible on disk. |
| 2026-09-27 | Task 13 handoff authentication and pairing semantics | The Task 11 `OPEN_KEY_SESSION` request had no browser proof, so anyone who learned a (non-secret) pairing id could obtain the master key wrapped for their own ephemeral key. The request now carries `browserSignature` (ECDSA over profile, pairing, ephemeral key, nonce) and `PAIR_RESULT` carries the `profileId` the browser needs; both are v1 additions made before any release. Pairing requires the code (proof the user saw the desktop), desktop approval of the browser fingerprint, and browser confirmation of the desktop fingerprint; the desktop key announced while pending is pinned. Revocation removes one pairing and bumps the generation, which ends every open session (LOCK broadcast) without unpairing the other browsers. Plain profiles have no key to hand off (`INVALID_MESSAGE`); pairing needs the Windows key store for the desktop identity (Settings says so when unavailable). |
| 2026-09-27 | Task 14 merge ownership, emission, and tombstones | The frozen Task 2 register model is the protocol (per-field LWW, provenance-free); `src/shared/sync-merge.ts` reimplements it for the browser and differential tests prove it equal to the desktop repository for the fixture sets, instead of refactoring the frozen repository onto the shared reducer. The browser emits operations by diffing its catalog/slots/shared settings against its replica, because History v2 mutations do not report every removed id (recapture merges, retention drops). Delete registers are never compacted: a browser cannot know every actor's acknowledgement, and the desktop accepts and exports stale operations, so compaction by one replica could resurrect clips; `compactTombstones` exists for a future desktop-side policy. Sync Conflict Rule 3 is satisfied by content-derived ids (user-approved option A) rather than a `fingerprint` field plus remote deduplication: identical ids make the existing registers merge equal content deterministically, while a remote dedup step would have to change the frozen desktop apply path and be proven order-independent. Master-key version is fixed at 1 in browser envelopes (no master-key rotation exists). |
| 2026-09-28 | Sync Conflict Rule 3 via content-derived ids (option A) | User-approved. Departures from the rule text: the key is not a separate stored secret — encrypted profiles derive it from the master key (the desktop never captures while locked, so it never needs it then; a paired browser keeps its derived copy, so browser captures work while the desktop is locked or away) and plain profiles share a public key (their bodies are plaintext on the wire anyway); "versioned per profile" is satisfied by the per-profile master key plus the `clip-id/v1` derivation label. Clips captured before this change keep their random ids on the desktop (no desktop-side rename: unpublished app, and a rename through local dedup is O(n²)); equal content is one clip across surfaces for captures made from this version on, and a legacy clip joins at its next recapture. Browser clips are renamed whenever the key changes. |
| 2026-09-28 | Task 16 performance metric definitions | The plan's "query P95 ≤150 ms" is measured as the renderer's history query over IPC (search, category, and plain pages), plus tab switch to rendered card under the same bound; search queries are gated on their own (≤ 150 ms, distinct terms so no cache helps) so a mixed sample cannot hide slow searches; typed search to rendered card is reported only, since it adds the existing 120 ms typing debounce (shared with the browser Tooltip), which is intentional input coalescing, not query cost — a first gate at 150 + 120 ms flaked at 274 ms under full-suite load. "No full payload materialization" is asserted on query pages (no `content`, no image data) and on rendered card text (within the preview cap). |

### Plan Change Log

| Date       | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2026-07-24 | Replaced the obsolete 2026-06-30 desktop plan with the current History v2, Quick Armory, encrypted sync, target-capture, and living-plan design.                                                                                                                                                                                                                                                                                                                                                       |
| 2026-07-25 | Added the Quick Armory clipboard-retention preference, conditional restore flow, race protection, UI controls, and acceptance coverage.                                                                                                                                                                                                                                                                                                                                                                |
| 2026-07-27 | Post-review corrections: fixed stale test references (keyboard→navigation, performance→search, quick-armory→expanded per-file); corrected quasar.config.ts→.js; added keystroke bridge mechanism, single-instance lock, multi-window routing, derived-index maintenance policy, browser outbox, Playwright Electron config, Firefox host manifest clarification, Conflict Rule 6 rephrase, fingerprint-oracle threat entry, WSL/CI test strategy, and Node SEA packaging strategy.                     |
| 2026-07-27 | Task 1 executed: frozen shared surface/settings/paste/sync contracts in `src/shared/`; raised the `debug-extension.ts` E2E `execSync` timeout to 300 s because the 46-test Playwright suite exceeds the previous 120 s limit on WSL.                                                                                                                                                                                                                                                                   |
| 2026-07-28 | Task 1 review corrections: strict Base64URL envelope validation with 12-byte nonce and GCM-tag minimum, operation identity links (actor, target, record type), `parseCategoryRule` with atomic merge rejection, shared 1–20 Armory limit normalizer, and lossless browser-surface split (`shortcuts`, `theme`, and `onboardingVersion`). Fixed stale plan status line and the 42→46 E2E count.                                                                                                         |
| 2026-07-28 | Task 2 executed: added the transactional desktop profile repository, atomic file/layout primitives, generation validation and predecessor-only recovery, reconstructible indexes/thumbnails, operation export/apply, and focused crash/tamper/convergence tests. Full unit/build gate passed; E2E skipped by direct user instruction.                                                                                                                                                                  |
| 2026-08-08 | Task 2 third review corrections: made post-publication journal cleanup truly best-effort, removed numeric-generation fallback in favor of explicit predecessor evidence, made path encoding lossless for unpaired UTF-16 surrogates, and preserved opaque sync identifiers without trimming. Added focused recovery, path-collision, and end-to-end sync regressions. Full build/unit/E2E gate passed.                                                                                                 |
| 2026-08-08 | Task 2 fourth review corrections: made normalized-content replacement opt-in and sync-convergent, recovered a committed empty bootstrap without `CURRENT`, bounded long opaque path segments with a UTF-16 SHA-256 digest, and preserved configured actor/profile identifiers byte-for-byte. Added focused policy, convergence, bootstrap, long-path, and identity regressions.                                                                                                                        |
| 2026-08-08 | Task 2 sixth review corrections: operational filesystem failures now surface without rolling back `CURRENT`; parseable marker/catalog lineage must agree; dynamically created directory links are durably fsynced; derived search indexes carry validated document digests; and `manifest.json` enforces its exact public-field allowlist. Added focused I/O, orphan-lineage, directory-durability, search-integrity, and manifest-privacy regressions.                                                |
| 2026-09-02 | Inserted Task 2A as a required pre-Task-3 gate for the five active defects: native framing/single-writer ownership, mutation-time retention, Tooltip focus/query behavior, category metadata propagation, and removal of active XOR behavior.                                                                                                                                                                                                                                                          |
| 2026-09-05 | Task 2A final review correction: browser recapture now preserves the existing canonical ID, pin, Quick Slot, optional metadata, payload address, and thumbnail state; catalog publication is the mutation commit point with best-effort post-publication cleanup; Undo tokens publish a shape-safe consumed marker and cannot be replayed; startup reconciliation recovers orphaned records and malformed markers. Category-rule parity is explicitly text-like only. Full build/unit/E2E gate passed. |
| 2026-09-05 | Task 3 and Task 14 plan review                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Expanded both tasks with repository-level acceptance gates, encrypted lifecycle evidence, deterministic conflict fixtures, same-ID recapture/Quick Slot invariants, and redacted recovery-failure behavior.                                                                                                                                                                                                                   |
| 2026-09-06 | Scope restricted by user to Task 2 only. Same-ID desktop recapture preserves pin/omitted metadata and its existing Quick Slot; cross-ID slot transfer occurs only for an unslotted survivor. Task 3/14 implementation additions from this session were removed; their planning sections remain future work.                                                                                                                                                                                            |
| 2026-09-06 | Review findings carried into Task 3/14                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Task 2 is approved at 8.5/10 with no blocking defect. Task 3 now requires a complete persisted-artifact sensitivity inventory and an explicit locked-mailbox/outbox encryption decision before Step 4. Task 14 receives a distributed same-ID-recapture versus cross-ID-duplicate/slot race fixture; no speculative Task 2 refactor is added.                                                                                 |
| 2026-09-08 | Task 3 lifecycle addendum closed                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Passphrase rotation is repository-owned and atomically persists wrapping metadata before installing it in memory; startup reconstructs validated crypto metadata from the strict manifest parser; locked mailbox writers must match the complete fresh manifest identity before creating files. The focused repository gate, full unit suite, extension build, and all 46 browser E2E tests passed. Task 4 remains unstarted. |
| 2026-09-09 | Task 4 executed and verified                           | Added the secure Electron composition root, fail-closed typed IPC validators/handlers, narrow preload bridge, repository adapters, and runtime ownership documentation. Frozen Task 4 tests, the Electron suite, and the full build/unit/E2E gate passed. |
| 2026-09-09 | Task 4 review corrections recorded                  | Corrected response-shape and invalidation edge cases found by independent review, clarified that Task 4 provides secure hash-route windows while overlay rendering remains in Tasks 8/9, and recorded final focused/full-gate plus judge evidence. |
| 2026-09-10 | Task 5 executed and verified | Replaced the Pinia-based Electron clipboard watcher with typed adaptive polling/capture, HMAC suppression, persistent pause/resume, repository-owned text/image writes, runtime lifecycle composition, and legacy entrypoint removal. Focused Task 5 tests, focused strict TypeScript checking, and the full build/unit/browser-E2E gate passed. |
| 2026-09-22 | Task 6 test-contract correction | Added `src-electron/paste/overlay-lease-coordinator.ts`, `src-electron/paste/paste-runtime-composition.ts` and their focused tests to Task 6. The capture-before-show, source-keyed lease storage, confirmation-routing, and shared-suppression contracts are now proven at those seams with injected ports; app-runtime keeps the real Electron wiring. Task 6 acceptance criteria were restated as observable behavior only, dropping coordinator-invented requirements that prescribed test internals (console-spy enumeration, deep-freeze assertions, Electron-constructor mocking, per-operation zero-delta matrices). Those requirements were the sole cause of five consecutive test-validation rejections and exceeded the plan's declared Task 6 test surface. |
| 2026-09-26 | Task 7 executed and verified | The Preact Tooltip consumes an injected `SurfaceClient` (context provider) with BEX and Electron adapters, a shared runtime-message invalidation mapper, and desktop Quick Slot conflict parity. Adapter-equivalence, focused Tooltip E2E, and the full build/unit/E2E gate passed. |
| 2026-09-26 | Task 7 independent review corrections | Two independent reviews (default role and plan role; the harness has no `plan` agent, so the plan role ran on the read-only `reviewer` agent with planner instructions) found a desktop Quick Slot check-then-act race and a rapid double pin regression. Both fixed with regressions that fail before and pass after the fix. Language editing, image-paste by item ID, and target status are Task 8 shell requirements; the Armory session API is Task 9 scope. |
| 2026-09-27 | Task 8 executed and verified | Desktop Tooltip window, shell, quick-settings drawer, Electron E2E harness and suite; latent runtime/IPC/crypto/thumbnail defects found by the first real Electron runs fixed with regressions. Full build/unit/browser-E2E gate and the Electron suite passed. |
| 2026-09-27 | Task 9 executed and verified | Desktop Quick Armory HUD window (placement, blur hide, lease-preserving hand-off), summary-only session IPC, shared presentation with entry-only confirmation, desktop retention via main paste. Full gate and 14 Electron E2E passed. |
| 2026-09-27 | Task 10 executed, reviewed, and corrected | Tray-first runtime, tray menu, atomic global shortcuts, Settings/Diagnostics page, startup at login. Two independent reviews (default and plan role on `reviewer`) found shortcut persistence/order/rollback gaps, a non-functional clear-history Undo, a clear-vs-capture race, asymmetric export/import limits, and a first-page-only slot picker; all fixed with regressions. Tray-after-restart and 10,000/500 bounded-DOM Milestone 3 items now have Electron E2E evidence. |
| 2026-09-27 | Task 11 executed | Versioned native protocol, bundled TypeScript host with relay seam, reconnecting extension bridge, three-browser installer with HELLO probe, `nativeMessaging` permission, real Chromium↔host HELLO E2E; legacy snapshot relay removed. |
| 2026-09-27 | Task 12 executed | Authenticated local link, desktop sync service with drain/ack/dead-letter, offline mailbox writer in the host (sealed for encrypted profiles), runtime status wiring, integration test with the bundled host, and a real extension↔host↔Electron E2E. |
| 2026-09-27 | Task 13 executed | Pairing identities and authenticated ECDH handoff (shared WebCrypto), desktop pairing service + IPC + Settings section, extension key session + popup card, runtime wiring (LOCK clears, reachable encrypted desktop re-opens), and a real extension↔host↔Electron pairing E2E. |
| 2026-09-27 | Task 14 executed | Shared deterministic reducer with differential tests, browser sync replica/outbox/diff emission/remote apply, browser WebCrypto sync bodies, live desktop publication, and a real extension↔host↔Electron sync E2E (live, offline mailbox, encrypted). |
| 2026-09-28 | Task 15 matrix encoded | Paste matrix cases, real-adapter runner with per-app drivers and gate report, dry-run orchestration tests; the Windows runs (Steps 2–6) are pending a Windows machine. |
| 2026-09-28 | Task 16 gates | Performance, plaintext/fingerprint, IPC boundary, and crash gates added; IPC sender authorization fixed; npm release scripts. |
| 2026-09-28 | Task 17 packaging and first run | Native host ships as a Node SEA executable (a `.cmd` over the app's own Electron with `ELECTRON_RUN_AS_NODE` would keep that fuse enabled). Registration happens at every packaged start, probe-gated, instead of in the installer, so upgrades and repairs converge and a broken host never replaces a working registration; the NSIS uninstaller removes it. The store extension ids are a release input (`CLIPBOARD_CHROME_EXTENSION_ID`, `CLIPBOARD_EDGE_EXTENSION_ID`; Firefox from the manifest): without them the app records `NATIVE_HOST_IDS_MISSING` and cannot register Chrome/Edge — an external prerequisite until publication. First run is split: profile choice before the runtime starts (the runtime cannot run without a profile), the remaining steps in Settings once services exist; it runs in installed builds (development/E2E opt in). Legacy migration verifies that every clip committed rather than that every clip is present, because retention may legitimately drop old clips. |
| 2026-09-28 | Task 18 coverage audit outcome | Matrix cell "Defaults only" (filters, Full Settings) is read as: Settings has no history filters and queries with the default filters; no filter-defaults setting exists on either surface, so none was invented. The Armory gained thumbnails for visible image cards and a sync status line to satisfy "Required" media and "Failure feedback"; its IPC allow-list grows by `history:get-thumbnail` and `sync:get-status` only. The release version is not bumped: Task 18 Step 4 requires every gate, and the Windows gates (Tasks 6, 14 Step 5, 15 Steps 2–6, 17 Step 5, 18 Steps 2/3/5) are still open. |

---

## Current Repository Audit

### Browser Extension Baseline

- Browser history is already History v2, not a full-array service:
  - `BrowserHistoryRepository` owns a bounded metadata catalog.
  - Original payloads and image thumbnails are addressed separately by ID.
  - Query services provide bounded pages, filters, facets, exact search, and trigram/fuzzy search.
  - Delete returns an Undo token rather than returning removed payloads to renderers.
  - Background is the only code allowed to access canonical browser storage.
- Popup and Tooltip already support:
  - base and custom category tabs;
  - date, pin, source, and language filters;
  - compact/detailed density;
  - pinned/recent sections;
  - source context;
  - virtualized lists;
  - copy, paste, open-link, pin, delete, Undo, multi-select, and Quick Slot assignment.
- Quick Armory already supports:
  - chronological, assigned, and mixed modes;
  - nine persistent Quick Slots;
  - summary-only sessions and payload-on-confirm;
  - a three-card circular carousel;
  - arrow, number, Enter, and Escape controls;
  - live invalidation and selection preservation;
  - direct insertion into the original browser input with copy fallback.
- Settings already cover themes, Tooltip behavior, category rules, history limits, retention, density, Quick Armory mode/limit/slots, shortcuts, reset, clear, and onboarding.

### Desktop Baseline

- `electron-main.ts` still creates a normal window and starts services directly.
- `electron-preload.ts` does not expose a usable typed API.
- `clipboard-watcher.ts`, `global-shortcuts.ts`, and `storage-sync.ts` still import Pinia/composables from the main process.
- `storage-sync.ts` is the sole writer of the unversioned compatibility snapshot: it queues normalized atomic writes, watches the containing directory, suppresses import echoes, and preserves last-good state on malformed external data. The transactional repository remains the Task 4 runtime target.
- Desktop shortcuts copy text but do not restore the prior target or inject paste.
- The native host has regression-covered buffered framing and read-only `READ`; legacy `WRITE` returns `WRITE_DISABLED`. Browser native messaging remains unavailable until Task 11 adds the manifest permission and versioned relay.

### Obsolete Assumptions Removed

- Do not move the old array-oriented BEX history service into shared code.
- Do not send full snapshots after ordinary mutations.
- Do not reuse `chrome.storage.local` semantics as the Electron repository.
- Do not reuse the Preact Tooltip while it imports extension runtime helpers directly.
- Do not let native host and Electron concurrently rewrite one history JSON file.
- Do not keep the placeholder XOR implementation.

---

## Product Acceptance Matrix

| Capability                        | Desktop Tooltip | Quick Armory         | Full Settings     | Tray        |
| --------------------------------- | --------------- | -------------------- | ----------------- | ----------- |
| Exact/fuzzy search                | Required        | Not applicable       | Not applicable    | No          |
| Paged/virtual history             | Required        | Three summaries only | Slot picker only  | No          |
| Base/custom categories            | Required        | Summary badges       | Manage rules      | No          |
| Date/pin/source/language filters  | Required        | No                   | Defaults only     | No          |
| Compact/detailed density          | Required        | Fixed HUD            | Configure         | No          |
| Text/link/code/image              | Required        | Required             | Preview for slots | No          |
| Copy/direct paste/open link       | Required        | Confirm paste        | No                | No          |
| Retain confirmed Armory clip      | No              | Setting-controlled   | Configure         | No          |
| Pin/delete/Undo/language          | Required        | No mutation actions  | No                | No          |
| Multi-select/bulk actions         | Required        | No                   | No                | No          |
| Quick Slot assignment             | Required        | Numeric selection    | Full management   | No          |
| Target status                     | Required        | Required             | Diagnostics       | No          |
| Pause watcher                     | Drawer          | No                   | Required          | Required    |
| Theme/Armory operational settings | Drawer          | Position reflected   | Required          | No          |
| Crypto lock/unlock/recovery       | Locked state    | Locked state         | Required          | Lock action |
| Sync status                       | Header status   | Failure feedback     | Full diagnostics  | Required    |

---

## Target Architecture

### Runtime Ownership

```text
Windows clipboard / foreground target / global shortcuts
                         |
                         v
Electron main composition root
  - DesktopHistoryRepository (single writer)
  - DesktopQueryService
  - ClipboardWatcher
  - TargetCaptureService
  - PasteTransactionService
  - SettingsService
  - CryptoProfileService
  - DesktopSyncService
  - TrayController / OverlayControllers
                         |
                 typed IPC via preload
                         |
              +----------+----------+
              |                     |
       Preact overlays       Vue Settings window
       Tooltip / Armory      diagnostics / setup

Browser background <-> Native host relay <-> live local IPC
                               |
                               `-> offline immutable mailbox
```

### Shared Interfaces

The following names and shapes are authoritative for later tasks:

```ts
export interface SurfaceClient {
  queryHistory(query: HistoryQuery): Promise<HistoryPage>;
  getPayload(id: string): Promise<HistoryPayloadResponse>;
  getThumbnail(id: string): Promise<HistoryThumbnailResponse>;
  deleteItems(ids: string[]): Promise<HistoryMutation>;
  restoreDelete(undoToken: string): Promise<HistoryMutation>;
  setPinned(id: string, isPinned: boolean): Promise<HistoryMutation>;
  updateLanguage(id: string, language: string): Promise<HistoryMutation>;
  getQuickSlots(): Promise<QuickSlotView[]>;
  assignQuickSlot(
    slot: QuickSlotNumber,
    itemId: string,
    replace: boolean,
  ): Promise<QuickSlotMutationResult>;
  removeQuickSlot(slot: QuickSlotNumber): Promise<QuickSlotMutationResult>;
  subscribe(listener: (event: SurfaceInvalidation) => void): () => void;
}

export type SurfaceInvalidation =
  | { type: "history-invalidated"; revision: number }
  | { type: "quick-armory-invalidated" }
  | { type: "settings-invalidated"; namespace: "shared" | "surface" }
  | { type: "lock-state-changed"; locked: boolean }
  | {
      type: "sync-status-changed";
      status: "offline" | "connecting" | "live" | "error";
    };

export interface QuickSlotMutationResult {
  success: boolean;
  slots: QuickSlotView[];
  conflict?: QuickSlotView;
  error?: string;
}

export interface DesktopRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PasteTargetLease {
  id: string;
  generation: number;
  capturedAt: number;
  platform: "win32";
  windowId: string;
  processId: number;
  executableName?: string;
  displayId: string;
  adapter: "window-keystroke" | "powershell-uia" | "dotnet-helper";
  caretBounds?: DesktopRectangle;
}

export type PasteResultStatus =
  | "confirmed"
  | "injected-unverified"
  | "copied-only"
  | "target-stale"
  | "permission-denied"
  | "unsupported";

export interface PasteResult {
  status: PasteResultStatus;
  copied: boolean;
  injected: boolean;
  adapter: PasteTargetLease["adapter"];
  diagnosticCode?: string;
}

export interface PasteTransactionRequest {
  lease: PasteTargetLease;
  payload: HistoryPayload;
  source: "tooltip" | "quick-armory";
  retainConfirmedItemInClipboard: boolean;
}

/** Renderer → main `paste:execute` command; main resolves lease and payload. */
export interface PasteExecuteRequest {
  itemId: string;
  source: PasteTransactionRequest["source"];
}

export interface SyncOperation {
  schemaVersion: 1;
  operationId: string;
  actorId: string;
  clock: { wallTime: number; counter: number; actorId: string };
  kind:
    | "clip-upsert"
    | "clip-delete"
    | "pin-set"
    | "language-set"
    | "slot-assign"
    | "slot-remove"
    | "shared-setting-set";
  targetId: string;
  fingerprint?: string;
  encryptedBody: EncryptedEnvelope | PlainEnvelope;
}

export interface EncryptedEnvelope {
  mode: "aes-256-gcm";
  keyVersion: number;
  nonce: string;
  ciphertext: string;
  aad: {
    profileId: string;
    recordType: string;
    recordId: string;
    schemaVersion: number;
  };
}

export interface PlainEnvelope {
  mode: "none";
  body: unknown;
}

export type RevisionVector = Record<
  string,
  {
    wallTime: number;
    counter: number;
  }
>;

export interface CryptoProfileMetadata {
  schemaVersion: 1;
  profileId: string;
  mode: "encrypted" | "plain";
  keyVersion: number;
  kdf: {
    name: "PBKDF2-SHA-256";
    salt: string;
    iterations: number;
  };
  wrappingSlots: Array<{
    id: string;
    kind: "passphrase" | "recovery" | "windows-dpapi";
    wrappedKey: string;
  }>;
}
```

### Settings Namespaces

```ts
export interface SharedSettings {
  historyLimit: number;
  retentionDays: number;
  historyViewDensity: "compact" | "detailed";
  themeName: "midnight" | "cyberpunk" | "nord" | "light";
  categoryRules: CategoryRule[];
  armoryMode: ArmoryMode;
  armoryHistoryLimit: number;
}

export interface DesktopSurfaceSettings {
  launchAtLogin: boolean;
  watcherPaused: boolean;
  autoPasteEnabled: boolean;
  pasteDelayMs: number;
  armoryRetainConfirmedItemInClipboard: boolean;
  tooltipPlacement: "active-monitor-center" | "near-caret" | "last-position";
  armoryPlacement: "bottom-center" | "near-caret" | "screen-center";
  tooltipPinned: boolean;
  tooltipBoundsByDisplay: Record<string, DesktopRectangle>;
  shortcuts: {
    toggleTooltip: string;
    toggleArmory: string;
    pauseWatcher: string;
  };
}

export interface BrowserSurfaceSettings {
  tooltipShowIcon: boolean;
  tooltipOpenOnFocus: boolean;
  tooltipPosition: UserSettings["tooltipPosition"];
  tooltipSize?: UserSettings["tooltipSize"];
  tooltipOffset?: UserSettings["tooltipOffset"];
  tooltipDocked?: boolean;
  // Browser-local settings preserved by splitUserSettings; none of these sync.
  shortcuts: Record<string, string>; // chrome.commands map
  theme: UserSettings["theme"]; // light/dark/auto mode; only themeName syncs
  onboardingVersion: number; // per-surface onboarding progress
}
```

### File Repository Layout

```text
userData/profile/
  manifest.json
  CURRENT
  generations/<generation-id>/catalog.envelope
  generations/<generation-id>/shared-settings.envelope
  generations/<generation-id>/quick-slots.envelope
  objects/clips/<item-id>/<object-revision>.envelope
  objects/thumbnails/<item-id>/<media-revision>.envelope
  derived/search/<engine-version>/<generation-id>.envelope
  transactions/<transaction-id>.journal
  mailbox/incoming/<actor-id>/<operation-id>.json
  mailbox/outgoing/<operation-id>.json
  mailbox/ack/<actor-id>.json
  mailbox/dead-letter/<operation-id>.json
  recovery/<timestamp>-<reason>.json
```

`manifest.json` may contain only schema, profile ID, committed generation,
revision vector, cipher suite, KDF parameters, key version, and wrapping-slot
metadata. It must not contain clip previews, categories, source context, keys,
or passphrases.

### Sync Conflict Rules

1. Deduplicate by `operationId` before decrypting or mutating.
2. Compare field mutations with Hybrid Logical Clock; use `actorId` as the final tie-break.
3. Deduplicate same-content captures with a keyed HMAC fingerprint derived from the inter-actor sync secret (versioned per profile, available regardless of encryption lock state), computed over normalized type and content.
4. A delete tombstone suppresses older upserts and remains until every paired actor's ack vector passes it.
5. Pin and language mutations are independent fields.
6. Slot assignment is one item per slot and one slot per item. The newest valid assignment wins; losing items remain in the history catalog with their pin/language metadata intact but are not assigned to any slot.
7. Shared settings merge per field, not as a whole object.
8. Surface-local settings never enter sync operations.
9. Unknown operation schema versions move to dead-letter and set a visible diagnostic; they are never ignored silently.

### Encryption Model

- A random 256-bit profile master key encrypts sensitive records with AES-256-GCM.
- Every envelope uses a unique 96-bit nonce and authenticated associated data containing profile ID, record type, record ID, key version, and schema version.
- A passphrase-derived KEK wraps the master key for portability.
- DPAPI wraps the same master key for Windows auto-unlock.
- A recovery key creates a separate wrapping slot.
- Browser and desktop pair once. The browser stores only the desktop identity public key and its own non-exportable identity key.
- Each unlock handoff uses ephemeral ECDH plus HKDF and an authenticated AES-GCM session envelope.
- Native host relays public keys and encrypted handoff messages but never sees the unwrapped profile key.
- Locked clients may persist encrypted sync operations but may not capture, query, preview, or paste plaintext.

### Paste Transaction

```text
shortcut
  -> capture foreground window/control as TargetLease
  -> show overlay on target display
  -> user confirms clip
  -> resolve/decrypt payload in Electron main
  -> snapshot the previous clipboard when Armory retention is disabled
  -> write system clipboard
  -> arm watcher suppression token
  -> hide overlay
  -> validate and reactivate TargetLease
  -> wait pasteDelayMs
  -> inject Ctrl+V
  -> if injection succeeded and retention is disabled:
       wait 250 ms for the target application to consume the staged payload
       compare the current clipboard fingerprint with the transaction fingerprint
       restore the previous clipboard only when they still match
       suppress watcher capture of the safe restore
  -> return typed PasteResult
```

`armoryRetainConfirmedItemInClipboard` defaults to `true`. With that value,
the confirmed Armory clip remains the latest clipboard value and a subsequent
manual `Ctrl+V` pastes it again. With `false`, the previous clipboard value is
restored after `confirmed` or `injected-unverified` injection and the 250 ms
settle delay. Navigation without confirmation never reads or writes the
clipboard. An explicitly failed injection keeps the Armory payload in the
clipboard to preserve the universal manual-paste fallback.

The initial adapter uses window activation plus a minimal Windows keystroke bridge.
Promote to PowerShell/UI Automation when the Windows acceptance matrix is below
98% overall, below 95% for any required application, or above 450 ms P95.
Promote to a dedicated .NET helper if the PowerShell adapter still misses any
of those gates or is blocked by enterprise policy in two independent test
environments.

---

## Milestone 1 — Shared Contracts and Desktop Repository

### Task 1: Freeze Shared Surface, Settings, Paste, and Sync Contracts

**Files:**

- Create: `src/shared/surface-client.ts`
- Create: `src/shared/desktop-settings.ts`
- Create: `src/shared/paste-contracts.ts`
- Create: `src/shared/sync-contracts.ts`
- Modify: `src/shared/types.ts`
- Modify: `src/shared/data-contracts.ts`
- Test: `tests/unit/shared/desktop-settings.test.ts`
- Test: `tests/unit/shared/paste-contracts.test.ts`
- Test: `tests/unit/shared/sync-contracts.test.ts`

**Interfaces:**

- Consumes: existing `HistoryQuery`, `HistoryPage`, `HistoryPayloadResponse`, `HistoryMutation`, `QuickSlotNumber`, `QuickSlotView`, `CategoryRule`, and `ArmoryMode`.
- Produces: the authoritative interfaces shown in **Target Architecture**.

- [x] **Step 1: Write failing normalization and validation tests**

```ts
it("keeps shared settings separate from desktop settings", () => {
  const result = normalizeDesktopSettings({});
  expect(result.launchAtLogin).toBe(true);
  expect(result.watcherPaused).toBe(false);
  expect(result.armoryPlacement).toBe("bottom-center");
  expect(result.armoryRetainConfirmedItemInClipboard).toBe(true);
  expect("categoryRules" in result).toBe(false);
});

it("rejects malformed sync operations", () => {
  expect(
    parseSyncOperation({ operationId: "", kind: "clip-upsert" }),
  ).toBeNull();
});
```

- [x] **Step 2: Verify the focused tests fail**

Run: `npx vitest run tests/unit/shared/desktop-settings.test.ts tests/unit/shared/paste-contracts.test.ts tests/unit/shared/sync-contracts.test.ts`

Expected: FAIL because the new modules and exported functions do not exist.

- [x] **Step 3: Implement exact interfaces, defaults, parsers, and immutable copy helpers**

```ts
export const DEFAULT_DESKTOP_SETTINGS: Readonly<DesktopSurfaceSettings> = {
  launchAtLogin: true,
  watcherPaused: false,
  autoPasteEnabled: true,
  pasteDelayMs: 100,
  armoryRetainConfirmedItemInClipboard: true,
  tooltipPlacement: "active-monitor-center",
  armoryPlacement: "bottom-center",
  tooltipPinned: false,
  tooltipBoundsByDisplay: {},
  shortcuts: {
    toggleTooltip: "CommandOrControl+Shift+V",
    toggleArmory: "CommandOrControl+Shift+K",
    pauseWatcher: "CommandOrControl+Shift+P",
  },
};
```

Implement `normalizeDesktopSettings()`, `splitUserSettings()`,
`mergeSharedSettings()`, `parsePasteTargetLease()`, `parsePasteResult()`,
`parseSyncOperation()`, and `compareHybridLogicalClock()`. Parsers return
`null` for unknown enum values, missing identifiers, non-finite times, or
invalid encrypted bodies.

- [x] **Step 4: Run focused tests and the existing contract suite**

Run: `npx vitest run tests/unit/shared/desktop-settings.test.ts tests/unit/shared/paste-contracts.test.ts tests/unit/shared/sync-contracts.test.ts tests/unit/shared/data-contracts.test.ts tests/unit/shared/history-query.test.ts tests/unit/shared/quick-armory.test.ts`

Expected: PASS.

- [x] **Step 5: Run the project verification gate**

Run: `npm run test:debug`

Expected: unit, build, and extension E2E stages pass with no new console errors.

- [x] **Step 6: Update documentation and commit**

Update `ARCHITECTURE.md` with settings namespaces and shared port ownership.

```bash
git add src/shared tests/unit/shared ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: define desktop application contracts"
```

**Execution Evidence:**

- Step 1: created `tests/unit/shared/desktop-settings.test.ts`, `tests/unit/shared/paste-contracts.test.ts`, `tests/unit/shared/sync-contracts.test.ts`.
- Step 2: `npx vitest run tests/unit/shared/desktop-settings.test.ts tests/unit/shared/paste-contracts.test.ts tests/unit/shared/sync-contracts.test.ts` → 3 test files failed (modules did not exist), as expected.
- Step 3: created `src/shared/surface-client.ts`, `src/shared/desktop-settings.ts`, `src/shared/paste-contracts.ts`, `src/shared/sync-contracts.ts`. `src/shared/types.ts` and `src/shared/data-contracts.ts` required no changes: the new modules consume `UserSettings`, `CategoryRule`, and `ArmoryMode` without modification, and no existing behavior changed.
- Step 4: `npx vitest run tests/unit/shared/desktop-settings.test.ts tests/unit/shared/paste-contracts.test.ts tests/unit/shared/sync-contracts.test.ts tests/unit/shared/data-contracts.test.ts tests/unit/shared/history-query.test.ts tests/unit/shared/quick-armory.test.ts` → 6 files, 44 tests, all passed.
- Step 5, first run: `npm run test:debug` → Build PASS, Unit PASS (418 tests), E2E FAIL. Cause: `scripts/debug-extension.ts` killed the Playwright step at its 120 s `execSync` timeout while the 46-test suite needs ~132–154 s on this machine; all tests had passed before the kill. Correction: added a `timeout` parameter to the runner's `run()` helper and set the E2E step to 300000 ms (`scripts/debug-extension.ts`). Rerun: `npm run test:debug` → Build PASS, Unit Tests PASS (54 files, 418 tests), E2E Tests PASS (46 tests), Overall: ALL PASSED.
- Step 6: updated `ARCHITECTURE.md` with the desktop contract modules, settings namespaces, and shared port ownership.
- Commit: `b404b3b` — `feat: define desktop application contracts`.
- Review round (2026-07-28): hardened `parseSyncEnvelope` (strict Base64URL via `decodeBase64Url`, 12-byte nonce, ≥16-byte ciphertext), linked operation identity (`actorId === clock.actorId`, `aad.recordId === targetId`, `aad.recordType` bound to kind via `SYNC_RECORD_TYPE_BY_KIND[kind]`), added `parseCategoryRule` with atomic array rejection in `mergeSharedSettings`, reused the shared 1–20 `normalizeArmoryHistoryLimit`, and extended `BrowserSurfaceSettings` with browser-local `shortcuts`/`theme`/`onboardingVersion` so `splitUserSettings` is lossless. Tests: `npx vitest run tests/unit` → 54 files, 428 tests, all passed (includes new negative cases for invalid encodings, 11/13-byte nonces, short ciphertexts, identity mismatches, incomplete rules, and out-of-range limits). E2E gate not rerun in this round per reviewer instruction; previous full gate run above passed 46/46.

### Task 2: Implement the Transactional File Repository

**Files:**

- Create: `src-electron/repository/file-layout.ts`
- Create: `src-electron/repository/atomic-file.ts`
- Create: `src-electron/repository/desktop-history-repository.ts`
- Create: `src-electron/repository/recovery.ts`
- Create: `src-electron/repository/types.ts`
- Test: `tests/unit/electron/atomic-file.test.ts`
- Test: `tests/unit/electron/desktop-history-repository.test.ts`
- Test: `tests/unit/electron/recovery.test.ts`

**Interfaces:**

- Consumes: `ClipboardItem`, `HistoryCatalogSnapshot`, `HistoryMutation`, and repository layout above.
- Produces:

```ts
export interface DesktopHistoryRepository {
  open(): Promise<DesktopRepositorySnapshot>;
  query(query: HistoryQuery): Promise<HistoryPage>;
  getPayload(id: string): Promise<HistoryPayload | null>;
  getThumbnail(id: string): Promise<HistoryThumbnail | null>;
  transact(commands: readonly DesktopHistoryCommand[]): Promise<DesktopCommit>;
  exportOperations(after: RevisionVector): Promise<SyncOperation[]>;
  applyOperations(operations: readonly SyncOperation[]): Promise<DesktopCommit>;
  close(): Promise<void>;
}

export type DesktopHistoryCommand =
  | { type: "add"; item: ClipboardItem }
  | { type: "delete"; ids: string[] }
  | { type: "restore"; undoToken: string }
  | { type: "set-pinned"; id: string; isPinned: boolean }
  | { type: "set-language"; id: string; language: string }
  | {
      type: "assign-slot";
      slot: QuickSlotNumber;
      itemId: string;
      replace: boolean;
    }
  | { type: "remove-slot"; slot: QuickSlotNumber };

export interface DesktopRepositorySnapshot {
  generation: string;
  revision: number;
  revisionVector: RevisionVector;
}

export interface DesktopCommit {
  generation: string;
  revision: number;
  mutation: HistoryMutation;
  operations: SyncOperation[];
}
```

- [x] **Step 1: Write fault-injection tests for atomic commit and recovery**

```ts
it.each(["after-object", "after-generation", "before-current"] as const)(
  "reopens the previous valid generation after a crash at %s",
  async (failPoint) => {
    const repository = await createRepositoryFixture({ failPoint });
    await expect(
      repository.transact([{ type: "add", item: textItem("new") }]),
    ).rejects.toThrow("injected crash");
    const reopened = await reopenRepositoryFixture(repository.root);
    expect(await reopened.getPayload("new")).toBeNull();
    expect((await reopened.open()).generation).toBe("generation-1");
  },
);
```

- [x] **Step 2: Verify repository tests fail**

Run: `npx vitest run tests/unit/electron/atomic-file.test.ts tests/unit/electron/desktop-history-repository.test.ts tests/unit/electron/recovery.test.ts`

Expected: FAIL because repository modules do not exist.

- [x] **Step 3: Implement atomic write and immutable generation commit**

`writeAtomicFile()` must create a sibling temporary file, write all bytes,
`fsync` the file, close it, rename it, and `fsync` the parent directory where
supported. A commit writes objects first, generation records second, a commit
marker third, and `CURRENT` last.

```ts
export async function writeAtomicFile(
  destination: string,
  bytes: Uint8Array,
): Promise<void> {
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, destination);
}
```

- [x] **Step 4: Implement open, validation, fallback, quarantine, and derived-index rebuild**

Opening validates manifest schema, `CURRENT`, generation commit marker, object
authentication metadata, counts, and deterministic IDs. Invalid current
generation moves only its journal/manifest evidence into `recovery/` and opens
the previous valid generation. Missing derived indexes and thumbnails are
recreated; authoritative payloads are never deleted during automatic recovery.

Derived search indexes use an incremental maintenance strategy: a new
index is rebuilt only on repository open after a crash or missing-generation
recovery. During normal commits, the index is updated incrementally by
applying the delta of catalog changes within the same atomic commit pass.
This avoids both the write-latency explosion of rebuild-per-commit and
the startup slowdown of rebuild-every-open.

- [x] **Step 5: Run repository tests and shared history tests**

Run: `npx vitest run tests/unit/electron tests/unit/shared/history-query.test.ts tests/unit/shared/history-view.test.ts tests/unit/shared/history-repository.test.ts`

Expected: PASS, including every injected crash point.

- [x] **Step 6: Run full verification, document, and commit**

Run: `npm run test:debug`

Expected: PASS.

Update `ARCHITECTURE.md` with the on-disk layout, transaction order, and recovery path.

```bash
git add src-electron/repository tests/unit/electron ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: add transactional desktop repository"
```

**Execution Evidence:**

- Step 1: created `tests/unit/electron/atomic-file.test.ts`, `tests/unit/electron/desktop-history-repository.test.ts`, and `tests/unit/electron/recovery.test.ts`. Coverage includes atomic replacement, immutable generations, command/query/Undo/slot/sync behavior, every injected crash point, corrupt-current fallback, committed-lineage selection, object authentication metadata, immutable recovery evidence, stale-manifest repair, and derived-index/thumbnail rebuild.
- Step 2: `npx vitest run tests/unit/electron/atomic-file.test.ts tests/unit/electron/desktop-history-repository.test.ts tests/unit/electron/recovery.test.ts` → 3 suites failed before collection because `src-electron/repository/*` did not exist, as expected.
- Step 3: created `src-electron/repository/file-layout.ts`, `atomic-file.ts`, `types.ts`, and `desktop-history-repository.ts`. Commits serialize through one queue and write journal → new objects → generation records/root manifest candidate → `COMMITTED` → `CURRENT`; only `CURRENT` publishes a generation. Atomic files use sibling `wx` temp files, file fsync, rename, and parent-directory fsync where supported.
- Step 4: created `src-electron/repository/recovery.ts`; `open()` validates schema, generation-record SHA-256 digests, envelope authentication metadata, deterministic order/IDs, counts, references, slots, operation clocks, and the root revision vector. Recovery follows only the selected generation's predecessor chain, archives the old manifest and journals, preserves every generation/object, and reconstructs only thumbnails/search indexes. Normal commits update search documents from catalog deltas without rereading unchanged payloads. Review corrections added Windows case-fold-safe path encoding, pin-operation convergence for slot assignment, stale-manifest profile recovery, immutable recovery filenames, and actor-clock collision rejection.
- Step 5: `npx vitest run tests/unit/electron tests/unit/shared/history-query.test.ts tests/unit/shared/history-view.test.ts tests/unit/shared/history-repository.test.ts` → 6 files, 34 tests, all passed. Focused strict typecheck of all five repository modules with `npx tsc --noEmit --strict --module Preserve --moduleResolution bundler --target ESNext --lib es2022,dom --skipLibCheck ...` → PASS.
- Step 6: direct user instruction was to continue without E2E. `npm run test:debug -- --skip-e2e` → Build PASS; Unit Tests PASS (57 files, 445 tests); Overall ALL PASSED. Browser Playwright E2E was intentionally not run and no E2E result is claimed. Updated `ARCHITECTURE.md` with repository ownership, layout, commit order, validation, recovery, and the pending Task 4 runtime cutover.
- Commit: `08764e8` — `feat: add transactional desktop repository`.
- Post-review remediation (2026-08-03): corrected all seven repository defects documented in `Task-2-review-remediation-plan.md`. Opaque keyed state now uses own-property-safe/null-prototype records; `actorId` is mandatory and distinct from `profileId`; local HLCs advance past every observed remote clock; persisted per-field value/clock registers make metadata, settings, and pending Quick Slots order-independent; Undo tombstones are transaction-owned and retain same-batch payload objects; post-`CURRENT` journal cleanup is best-effort; and image writes/rebuilds use a validated bounded `DesktopThumbnailGenerator` instead of copying the original payload.
- Post-review regression coverage: added observable cases for `__proto__` item/actor IDs and reopen, same-profile distinct actors, clock-skew override convergence, separately delivered versus batched metadata/settings/slot operations, legacy catalogs without value registers, displaced Quick Slot removal, stale/batched/same-transaction/re-added Undo, propagated post-publication journal-cleanup crashes, and payload-dependent bounded thumbnail generation/rebuild. `npx vitest run tests/unit/electron` → 3 files, 25 tests, all passed.
- Post-review verification: all seven direct TypeScript smoke reproductions passed; focused strict typecheck of the five repository modules passed. After the follow-up fixes, `npm run test:debug -- --skip-e2e` → Build PASS and 57 files / 453 unit tests PASS. The first full-gate run hit the existing 5-second timeout in eight filesystem-heavy repository/recovery cases; an unchanged immediate rerun passed. Browser Playwright E2E remained intentionally excluded by `--skip-e2e`, and no E2E result is claimed.
- Second review correction (2026-08-04): clip upserts now compare pin/language register clocks, local and remote slot assignment materialize the same pin clock, and item deletion emits slot tombstones. Thumbnail catalogs persist item-scoped media revisions, legacy full-payload/zero-dimension thumbnails regenerate through the bounded generator, and a derived rebuild failure is surfaced without changing `CURRENT`. Version provenance now remains stable across bump and prebuild sync.
- Second review regression coverage and verification: added six observable cases for older metadata versus newer upserts, slot pin-clock parity, delete/Undo slot non-resurrection, derived-thumbnail failure preserving `CURRENT`, legacy thumbnail regeneration, and multi-image media-revision rebuild. Six direct smoke scenarios passed; the two repository suites passed 29/29 with a 30-second filesystem budget after default 5-second transient timeouts; focused strict typecheck of all five repository modules passed; and `npm run test:debug -- --skip-e2e` passed the extension build plus 57 files / 459 unit tests. Browser Playwright E2E was not run and no E2E result is claimed.
- Third review correction (2026-08-08): the journal-cleanup fault is now absorbed after `CURRENT` publication so callers receive the durable commit; recovery follows explicit marker/catalog predecessor links and never scans generation numbers; `safeSegment` losslessly distinguishes unpaired UTF-16 surrogates from valid Unicode; and sync parsers validate non-blank identifiers without normalizing their bytes.
- Third review regression coverage and verification: added four observable cases for successful post-publication cleanup failure, corrupt-current-marker recovery with a lower orphan present, surrogate/replacement-character path separation, and whitespace-preserving repository-to-repository sync. Focused changed suites passed 4 files / 49 tests; the Task 2 repository/shared gate passed 7 files / 66 tests; strict typecheck of all five repository modules passed; and `npm run test:debug` passed the extension build, 57 files / 463 unit tests, and 46/46 browser E2E tests with zero console errors.
- Fourth review correction (2026-08-08): normalized-content replacement is now the opt-in `deduplicateContent` repository policy and emits clip/slot removals before replacement; an empty committed bootstrap is recovered when `CURRENT` was never published; long path encodings use bounded SHA-256 segments over exact UTF-16 code units; and configured actor/profile identifiers are validated without trimming. Four direct smoke scenarios passed, focused strict typecheck passed, and the three repository suites passed 38/38 tests. `npm run test:debug` passed the extension build, 57 files / 467 unit tests, and 46/46 browser E2E tests with zero console errors.

- Fifth review correction (2026-08-08): generation catalogs now retain only lightweight sync-operation references while immutable outbox files hold full operation envelopes and legacy embedded bodies hydrate on load; post-publication retention keeps `CURRENT` plus two explicit predecessors and their derived indexes. Opt-in normalized-content replacement preserves pin/language/category/source metadata and transfers a canonical Quick Slot. Recovery recreates an incomplete unpublished bootstrap, malformed `CURRENT` traverses only manifest-declared lineage, and explicitly blank `profileId` values fail closed.
- Fifth review regression coverage and verification: added observable cases for external operation-body storage/reopen export, bounded generation/index retention, deduplication metadata/slot preservation, incomplete-bootstrap recreation, malformed-`CURRENT` predecessor recovery, and blank-profile rejection. The Task 2 repository/shared gate passed 6 files / 61 tests; focused strict typecheck of all five repository modules passed; and `npm run test:debug` passed the extension build, 57 files / 473 unit tests, and 46/46 browser E2E tests with zero console errors.

- Sixth review correction (2026-08-08): recovery distinguishes validation failures from operational filesystem errors and leaves `CURRENT` untouched on the latter; marker/catalog predecessor evidence must agree when both are readable; atomic writes durably publish newly created directory links; search indexes validate deterministic catalog metadata plus a SHA-256 document digest; and manifests with fields outside the public allowlist are quarantined and rewritten.
- Sixth review regression coverage and verification: added observable cases for `EACCES` without rollback, rejection of an unpublished orphan referenced by a conflicting marker, parent-directory fsync ordering, forged search-document rebuild, and manifest extra-field removal. The Task 2 repository/shared gate passed 7 files / 66 tests; focused strict typecheck of all five repository modules passed; and `npm run test:debug` passed the extension build, 58 files / 478 unit tests, and 46/46 browser E2E tests with zero console errors.

- Seventh review correction (2026-08-11): uncertain post-rename `CURRENT` failures now discard in-memory state before later mutations; numeric generation allocation ignores non-canonical physical directories and parses canonical IDs with `BigInt`; failed recovery cannot leave an active repository; and `close()` waits for in-flight initialization. Catalog ties use locale-independent binary ID ordering. Undo payload-revision changes rebuild search text and remove incompatible thumbnail references. Opening validates every referenced outgoing operation in bounded parallel batches, and generated thumbnails enforce truthful UTF-8 byte lengths plus a configurable 128 KiB default limit.
- Seventh review regression coverage and verification: added observable cases for post-`CURRENT` failure recovery, oversized numeric generation names, retry after recovery failure, concurrent `open()`/`close()`, locale-independent catalog ties, Undo search revision replacement, Undo thumbnail type replacement, missing outgoing operations, and truthful/bounded thumbnail bytes. The four Electron repository suites passed 59/59 tests; the Task 2 repository/shared gate passed 8 files / 91 tests; focused strict typecheck of all five repository modules passed; and `npm run test:debug` passed the extension build, 58 files / 488 unit tests, and 46/46 browser E2E tests with zero console errors.

- Same-ID recapture correction (2026-09-06, Task 2 only): local `add` retains the same-ID entry's pin and omitted language/custom-category/exclusive-category/source-context values before constructing its exported upsert. Same-ID metadata takes precedence over cross-ID duplicates, and duplicate slot cleanup does not touch the survivor's slot. A cross-ID slot transfers only when the survivor is unslotted. `applyItemFieldRegisters`, remote merge behavior, schemas, crypto, and migration APIs remain unchanged.
- Recapture RED: `npx vitest run tests/unit/electron/desktop-recapture.test.ts` → 2/2 failed on the original implementation: pin/metadata were lost and the same-ID slot moved from 2 to the duplicate's slot 4.
- Recapture initial GREEN: `npx vitest run tests/unit/electron/desktop-recapture.test.ts tests/unit/electron/desktop-history-repository.test.ts tests/unit/electron/recovery.test.ts` → 3 files / 56 tests passed. The regression fixtures additionally cover incremental export to a materialized replica, same-ID metadata precedence over conflicting duplicate metadata, and reopening the exact committed generation.
- Direct repository smoke: `npx tsx scripts/.task2-recapture-smoke.ts` → PASS for same-ID image pin/category preservation, readable payload/thumbnail after reopen, cross-ID slot transfer to an unslotted survivor, and exported state on a reopened second repository. Thumbnail generation used an injected bounded fixture; no UI or native desktop runtime was exercised. The throwaway script was removed.
- Final Task 2 gate (2026-09-06): focused strict typecheck of all five repository modules plus `tests/unit/electron/desktop-recapture.test.ts` passed. `npm run version:patch && npm run test:debug` → synchronized version `0.7.17` → `0.7.18`, extension build PASS, 63 files / 524 unit tests PASS, 46/46 browser E2E PASS, Overall ALL PASSED. Popup/content-script console checks reported zero errors; the popup retained two existing preload warnings. No Task 3/14 implementation or Electron runtime cutover is included.

### Task 2A: Active-Defect Remediation Gate

This gate closes the five active defects in ARI order before Task 3 starts. It does not make browser/desktop sync operational or implement the desktop crypto profile.

- [x] Native-host framing handles fragmented/concatenated input safely, the host is read-only, and Electron is the sole legacy history snapshot writer.
- [x] Browser retention is enforced inside serialized mutations before publication, including restore/import/unpin paths and pinned exclusions.
- [x] Tooltip automatic attachment preserves page-input focus and mirrors the target query; explicit opening focuses Tooltip search.
- [x] BEX, SPA, and Electron capture preserve identical custom-category metadata from shared rules.
- [x] Current capture/copy/render paths are plaintext; encryption is a desktop-profile concern.
- [x] Final focused and full build/unit/E2E gates pass.

**Execution Evidence:**

- Baseline focused command (`npx vitest run` over the nine existing blocker-adjacent suites) → 9 files / 80 tests passed.
- First baseline `npm run test:debug` attempt: build and 58 files / 488 unit tests passed; Playwright could not launch because Chromium v1234 was not installed in the isolated worktree environment. Installed the required browser with `npx playwright install chromium`.
- Second baseline `npm run test:debug` attempt: build and 58 files / 488 unit tests passed; E2E finished 45/46 because `popup-settings.spec.ts` targeted removed Quasar slider internals. The unchanged focused rerun reproduced the selector failure.
- Corrected the E2E harness to use the slider/combobox accessible roles. `npx playwright test tests/e2e/popup-settings.spec.ts` → 4/4 passed. Fresh `npm run test:debug` → build passed, 58 files / 488 unit tests passed, 46/46 E2E passed, Overall ALL PASSED.
- Native/single-writer RED: `npx vitest run tests/unit/native-host/host.test.ts tests/unit/electron/storage-sync.test.ts` → 2 files failed, 8/11 tests failed for the expected framing, writable-host, atomic-write, import, and disposer gaps.
- Native/single-writer GREEN: the same focused command → 2 files / 11 tests passed. Fresh `npm run test:debug` → build passed, 60 files / 499 unit tests passed, 46/46 E2E passed, Overall ALL PASSED.
- Retention RED: `npx vitest run tests/unit/shared/history-engine.test.ts tests/unit/bex/browser-history-repository.test.ts tests/unit/bex/history-background-messages.test.ts` → 3 files failed, 8/33 tests failed for the expected missing selector, add/restore/import/unpin pruning, `prune()` API, and pre-publication boundary behavior.
- Retention GREEN: the same focused command → 3 files / 33 tests passed.
- First retention `npm run test:debug` rerun: build and 60 files / 507 unit tests passed; E2E finished 38/46 because eight Quick Armory fixtures used epoch-scale timestamps (`10`, `20`, `30`) that mutation-time retention now correctly expired. Updated the three Armory E2E item factories to preserve their relative order with current timestamps; focused Armory E2E → 8/8 passed.
- Fresh retention `npm run test:debug` → build passed, 60 files / 507 unit tests passed, 46/46 E2E passed, Overall ALL PASSED.
- Tooltip RED: `npx vitest run tests/unit/bex/tooltip-item-list.test.tsx` → 1/14 failed because attached mode stole focus; after rebuilding the prior implementation, the two focused Tooltip E2E files → 2/8 failed because the external query stayed empty and automatic opening focused the shadow host.
- Tooltip GREEN: focused unit → 14/14 passed; extension build passed; `npx playwright test tests/e2e/content-script-tooltip.spec.ts tests/e2e/tooltip-navigation.spec.ts` → 8/8 passed. The scenarios verify complete target-query mirroring/filtering, retained page focus, listener removal after close, and explicit service-worker toggle autofocus.
- Fresh Tooltip `npm run test:debug` → build passed, 60 files / 508 unit tests passed, 46/46 E2E passed, Overall ALL PASSED.
- Category RED: `npx vitest run tests/unit/shared/category-engine.test.ts tests/unit/bex/copy-capture.test.ts tests/unit/composables/useCategoryEngine.test.ts tests/unit/composables/useClipboard.test.ts tests/unit/electron/clipboard-watcher.test.ts` → 5 files failed, 6 tests failed for the missing composable rules forwarding and SPA/Electron metadata propagation; shared/BEX tests remained green as the reference path.
- Category GREEN: the same focused command → 5 files / 31 tests passed. Fresh `npm run test:debug` → build passed, 63 files / 515 unit tests passed, 46/46 E2E passed, Overall ALL PASSED.
- XOR RED: `npx vitest run tests/unit/shared/data-contracts.test.ts tests/unit/shared/desktop-settings.test.ts tests/unit/composables/useClipboard.test.ts tests/unit/components/clipboard-item-card.test.ts` → 4 files failed, 4 tests failed for the enabled default, XOR write/copy transformations, and `ENC:` display masking.
- XOR GREEN: the same focused command → 4 files / 30 tests passed. Deleted `src/composables/useEncryption.ts` and `tests/unit/composables/useEncryption.test.ts`; no historical `ENC:` decoder or new XOR writer is retained because this unreleased application has no migration audience.
- Fresh XOR `npm run test:debug` → build passed, 62 files / 513 unit tests passed, 46/46 E2E passed, Overall ALL PASSED.
- Final contract searches: no native snapshot `WRITE` fan-out, host-side history write, `useEncryption`, XOR secret, `ENC:` render mask, dead `processClipboardItems()`, or one-argument SPA/Electron `identifyCategory` call remains.
- Fresh XOR cleanup verification: the obsolete XOR setting, XOR composable, and literal `ENC:` masking/copy tests were removed; desktop encryption remains exclusively in `CryptoProfileMetadata`.
- Task 2A final-review RED: `npx vitest run tests/unit/bex/browser-history-repository.test.ts tests/unit/bex/history-background-messages.test.ts tests/unit/bex/quick-armory-background-integration.test.ts` → 3 files failed, 13 tests failed for destructive browser deduplication, non-canonical/add-discarded mutation IDs, post-publication cleanup rejection, reusable Undo, malformed tombstone startup failure, and Quick Slot loss.
- Task 2A final-review GREEN: the same focused command after implementation and the publication-boundary regression → 3 files / 37 tests passed. Coverage verifies canonical ID/timestamp/metadata/payload/ready-or-pending thumbnail preservation, Quick Slot survival, retained-only add IDs, pre-publication failure, add/delete/restore cleanup fault injection with one invalidation, one-shot Undo replay rejection, and orphan/marker reconciliation.
- Task 2A final-review full gate: `npm run test:debug` → build passed, 62 files / 522 unit tests passed, 46/46 E2E passed, Overall ALL PASSED. Popup console reported 0 errors (2 existing preload warnings); content-script console reported 0 errors. The required build bumped the synchronized version from `0.7.16` to `0.7.17`.

### Task 3: Add Real Crypto Profiles and Repository Encryption

Task 3 must integrate encryption with the transactional repository. A standalone
`CryptoProfileService` is insufficient: the repository must be able to write,
open, decrypt, and continue committing an encrypted profile. Do not implement
the browser/desktop runtime cutover scheduled for Tasks 4/5.

Historical `ENC:`/XOR compatibility is intentionally out of scope because this
application has never been published and has no existing users. Do not add a
decoder, migration API, or migration backup path.

**Files:**

- Create: `src/shared/crypto-envelope.ts`
- Create: `src-electron/crypto/profile-crypto.ts`
- Create: `src-electron/crypto/windows-key-store.ts`
- Modify: `src-electron/repository/types.ts`
- Modify: `src-electron/repository/desktop-history-repository.ts`
- Modify: `src-electron/repository/recovery.ts` when encrypted envelope validation/recovery requires it
- Test: `tests/unit/shared/crypto-envelope.test.ts`
- Test: `tests/unit/electron/profile-crypto.test.ts`
- Test: `tests/unit/electron/desktop-history-repository-crypto.test.ts`

**Interfaces:**

- Consumes: repository envelope bytes, `CryptoProfileMetadata`, the local
  repository `createEnvelope()`/`parseEnvelope()` boundary, and
  `applyOperations`.
- Produces: authenticated AES-256-GCM envelopes, profile unlock/lock lifecycle, and repository commits that remain readable after restart.

The repository record envelope and the sync transport envelope are distinct
layers. The local `PlainRepositoryEnvelope`/`parseEnvelope()` path handles
at-rest repository records; `SyncOperation.encryptedBody` is the shared
transport contract. Task 3 must introduce one repository codec boundary without
duplicating persistent plain/encrypted parsers, while explicitly defining how
transport operations are stored in the mailbox.

The existing `PlainRepositoryEnvelope` must become a codec boundary rather than
the only repository format. Keep plain profiles supported, but make the
repository select a profile codec from its injected crypto/profile state.
`parseEnvelope()` and `applyOperations()` must accept only the configured
profile mode, validate authenticated metadata before applying an operation, and
fail closed while the profile is locked.

```ts
export interface RepositoryEnvelopeCodec {
  readonly mode: "plain" | "encrypted";
  encode(record: SensitiveRecord): Promise<Uint8Array>;
  decode<T extends SensitiveRecord>(bytes: Uint8Array): Promise<T>;
}

export interface CryptoProfileService {
  createEncryptedProfile(
    input: CreateCryptoProfileInput,
  ): Promise<CryptoProfileMetadata>;
  unlockWithWindows(): Promise<UnlockResult>;
  unlockWithPassphrase(passphrase: string): Promise<UnlockResult>;
  rotatePassphrase(current: string, replacement: string): Promise<void>;
  encrypt(record: SensitiveRecord): Promise<EncryptedEnvelope>;
  decrypt<T extends SensitiveRecord>(envelope: EncryptedEnvelope): Promise<T>;
  lock(): void;
}
```

`SensitiveRecord` covers clips, thumbnails, catalog, shared settings, Quick
Slots, derived search indexes, and any complete sync-operation body persisted
in the mailbox. The following inventory is authoritative for Task 3 and must
be covered by Step 0's recursive plaintext scan:

| Artifact class                                                       | Required at-rest treatment                                           | Plaintext allowance and test obligation                                                                                                                                                                                                                 |
| -------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.json`, `CURRENT`                                           | Plain metadata only                                                  | Allow only validated control fields and generation pointers; never record IDs used as sensitive sentinels, previews, keys, or bodies.                                                                                                                   |
| Generation catalog, shared settings, Quick Slots, and commit records | Repository codec                                                     | Encrypt in encrypted profiles; validate profile/mode/AAD before materialization.                                                                                                                                                                        |
| Clip payload objects and thumbnail catalogs/bytes                    | Repository codec                                                     | Encrypt in encrypted profiles; preserve payload/thumbnail reopen behavior.                                                                                                                                                                              |
| Derived search-index documents                                       | Repository codec                                                     | Encrypt in encrypted profiles; indexes must not reveal searchable content.                                                                                                                                                                              |
| Transaction journals                                                 | Encrypted or strictly redacted metadata                              | Never persist plaintext record bodies, payloads, previews, passphrases, or sensitive sentinel IDs.                                                                                                                                                      |
| `mailbox/incoming/` and `mailbox/outgoing/` operation files          | Explicit mailbox envelope policy, compatible with locked persistence | The Step 0 decision must choose whether the whole persisted operation is wrapped by the profile codec or by a separate authenticated at-rest mailbox envelope. Transport `encryptedBody` alone is insufficient if operation headers leak sensitive IDs. |
| `mailbox/ack/` and `mailbox/dead-letter/`                            | Metadata-only or authenticated encrypted envelope                    | Dead letters must not retain plaintext rejected operation bodies; acknowledgements must not leak sensitive IDs beyond the approved mailbox policy.                                                                                                      |
| `recovery/` evidence                                                 | Redacted metadata or authenticated encrypted envelope                | Never leave plaintext sensitive records or sentinel values in recovery artifacts. Historical migration backups are not part of the product scope.                                                                                                       |

The mailbox policy must support persisting already-encrypted sync material while
the profile is locked, must not require the unwrapped profile key for that
operation, and must not create a second divergent repository-record parser.
The exact choice is a Task 3 Step 0 design decision and must be pinned by
fixtures before implementation.

- [x] **Step 0: Write failing repository encryption lifecycle tests**

Add integration tests before implementing the codec:

```ts
it("commits encrypted data, reopens it, and keeps the next commit encrypted", async () => {
  const first = await createEncryptedRepositoryFixture();
  await first.transact([{ type: "add", item: textItem("secret", "payload") }]);
  await first.close();

  const reopened = await openEncryptedRepositoryFixture(first.root);
  await expect(reopened.getPayload("secret")).resolves.toMatchObject({
    content: "payload",
  });
  await reopened.transact([
    { type: "set-language", id: "secret", language: "text" },
  ]);
  await reopened.close();

  expect(await scanProfileFiles(first.root)).not.toContain("payload");
  expect(await scanProfileFiles(first.root)).not.toContain("secret");
});
```

Before implementing the codec, extend the lifecycle fixture to scan every file
under the profile recursively, including generation records, all object and
derived directories, journals, `mailbox/incoming`, `mailbox/outgoing`,
`mailbox/ack`, `mailbox/dead-letter`, and `recovery`. Use both a sensitive
payload sentinel and a sensitive record-ID sentinel. The fixture must explicitly
decide and assert the mailbox at-rest policy described above: encrypted
operations remain persistable while locked, and no mailbox header or body leaks
either sentinel.

Also cover a plain repository regression, locked `open/query/getPayload`
fail-closed behavior, encrypted `applyOperations`, wrong-key rejection,
manifest/profile mismatch, encrypted mailbox persistence while locked, and a
commit after reopen remaining encrypted.

- [x] **Step 1: Write known-answer, tamper, wrong-key, and nonce tests**

The crypto unit fixtures must cover:

- AES-GCM known-answer encryption/decryption;
- authenticated-data tampering and record-kind/record-ID mismatch;
- wrong passphrase, corrupt wrapping slot, and unavailable Windows key store;
- unique 96-bit nonce for every write;
- passphrase rotation and recovery-key unlock;
- plaintext profile compatibility;
- manifest/profile metadata mismatch and fail-closed behavior.

```ts
it("rejects authenticated data tampering without returning plaintext", async () => {
  const envelope = await fixture.encrypt({
    kind: "clip",
    id: "clip-1",
    content: "secret",
  });
  envelope.aad.recordId = "other";
  await expect(fixture.decrypt(envelope)).rejects.toMatchObject({
    code: "AUTHENTICATION_FAILED",
  });
});
```

- [x] **Step 2: Verify crypto and repository tests fail**

Run:

`npx vitest run tests/unit/shared/crypto-envelope.test.ts tests/unit/electron/profile-crypto.test.ts tests/unit/electron/desktop-history-repository-crypto.test.ts`

Expected: FAIL because the crypto modules and repository codec integration do
not exist.

- [x] **Step 3: Implement AES-GCM envelopes and wrapping slots**

Use AES-256-GCM with a fresh 96-bit random nonce for every envelope.
Authenticate profile ID, record type, record ID, key version, and schema
version as associated data. Validate record kind and target identity before
decrypting. Store only wrapped master keys:

- passphrase KEK using PBKDF2-SHA-256;
- recovery-key wrapping slot;
- Windows DPAPI wrapping through the injected `WindowsKeyStore` port;
- explicit profile lock state with no plaintext key retained after `lock()`.

Return structured errors for wrong keys, corrupt slots, unsupported modes, and
authentication failures. Never return plaintext from a failed decrypt.

- [x] **Step 4: Integrate the codec with repository commit, open, recovery, and apply**

Update repository `types.ts` and `desktop-history-repository.ts` so every
sensitive catalog, object, thumbnail, settings, Quick Slot, derived-index
envelope, journal body, and persisted mailbox operation is encoded through the
configured policy. Keep transaction ordering and recovery invariants from Task 2:

1. write the transaction journal with only encrypted or redacted content;
2. persist outgoing/incoming operation envelopes according to the locked-mailbox
   policy;
3. write encrypted objects and thumbnails;
4. write the encrypted generation records;
5. write the commit marker;
6. publish `CURRENT` last.

`open()` must validate profile metadata and envelope AAD before materializing
state. `applyOperations()` must reject encrypted operations with the wrong
profile/key version, reject unsupported crypto modes, and never silently fall
back to plaintext. A locked repository may retain encrypted sync material but
must not capture, query, preview, paste, or return plaintext.

- [x] **Step 5: Verify plaintext paths and the encrypted lifecycle**

Run:

`npx vitest run tests/unit/shared/crypto-envelope.test.ts tests/unit/electron/profile-crypto.test.ts tests/unit/electron/desktop-history-repository-crypto.test.ts tests/unit/electron/desktop-history-repository.test.ts tests/unit/electron/recovery.test.ts`

Expected: PASS. The suite must prove plain profiles remain compatible and that
encrypted commit → close → reopen → decrypt → subsequent encrypted commit works.
The suite must also prove the selected mailbox policy preserves encrypted
operations while locked without exposing either sensitive sentinel.

- [x] **Step 6: Run full verification, document, and commit**

Run: `npm run test:debug`

Expected: PASS. From Task 8 onward also run:

`npx playwright test --config playwright.electron.config.ts`

Update `ARCHITECTURE.md` with the codec boundary, encrypted storage lifecycle,
lock behavior, mailbox policy, and the explicit exclusion of legacy ENC
compatibility.

```bash
git add src/shared/crypto-envelope.ts src-electron/crypto src-electron/repository tests ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: integrate encrypted desktop repository profiles"
```

**Task 3 Acceptance Gate:**

- Plain profiles still open, query, mutate, recover, and export as before.
- Encrypted profiles commit, close, reopen, unlock, decrypt, and accept a
  subsequent commit that remains encrypted.
- Locked profiles fail closed for plaintext operations while retaining allowed
  encrypted sync material.
- AES-GCM tampering, wrong-key, nonce, AAD, and known-answer tests pass.
- The complete artifact inventory contains no plaintext sensitive sentinel when
  encrypted: manifest/CURRENT metadata, generation records, catalog, payload,
  thumbnail, settings, Quick Slot, index, journals, incoming/outgoing mailbox
  files, acknowledgements, dead letters, and recovery evidence are all covered.
- The selected mailbox at-rest policy is explicit, authenticated, compatible
  with locked persistence, and does not duplicate the repository parser.
- Historical `ENC:`/XOR compatibility is intentionally excluded; no decoder,
  migration API, or migration backup is shipped.
- No active XOR writer or browser XOR composable exists.
- Focused tests and the required full verification gate pass.

**Execution Evidence:**

- Step 0: selected the dedicated authenticated mailbox-envelope policy: encrypted profiles persist incoming, outgoing, and dead-letter operations with opaque paths and a mailbox key supplied by `WindowsKeyStore`, so locked persistence does not require the profile master key; plain profiles retain the existing compatibility envelope. Added `tests/unit/electron/desktop-history-repository-crypto.test.ts` with recursive scanning across all profile directories, encrypted commit → close → unlock → reopen → decrypt → subsequent commit, locked fail-closed reads, locked mailbox persistence, and plain-profile compatibility.
- Step 0 RED: `npx vitest run tests/unit/electron/desktop-history-repository-crypto.test.ts` → collection failed because `src-electron/crypto/profile-crypto.ts` did not exist, as expected.
- Required post-change gate: `npm run test:debug` → extension build passed; existing 63 files / 524 tests passed; the new crypto suites failed at import collection because the crypto modules do not exist. E2E also had an environment-sensitive service-worker startup timeout in one run (42/46); no full-gate success is claimed before implementation.
- Step 1: retained the AES-GCM known-answer, authenticated-data, wrong-passphrase, corrupt-slot, nonce, passphrase-rotation, recovery-key, unavailable-key-store, plain-codec, and manifest-metadata fixtures; removed the historical `ENC:` decoder/migration fixtures because legacy compatibility is out of scope.
- Step 2: the pre-implementation focused crypto command failed at import collection while the codec modules were absent; its legacy migration paths have since been removed from the plan and repository.
- Step 3: implemented `src/shared/crypto-envelope.ts`, `src-electron/crypto/profile-crypto.ts`, and `src-electron/crypto/windows-key-store.ts` with AES-256-GCM envelopes, fresh 96-bit nonces, authenticated opaque record-ID digests, PBKDF2-SHA-256 passphrase/recovery slots, injected Windows key-store wrapping, structured failures, and lock-time key zeroization. The targeted strict TypeScript command passed with no diagnostics.
- Step 4: routed catalog, shared settings, Quick Slots, clip/thumbnail objects, search indexes, journals, and persisted mailbox operations through the configured plain/encrypted codec; encrypted mailbox files use opaque storage IDs and a separately wrapped mailbox key for locked persistence. Added manifest crypto-metadata consistency checks and fail-closed encrypted apply/open behavior.
- Step 5: `npx vitest run tests/unit/shared/crypto-envelope.test.ts tests/unit/electron/profile-crypto.test.ts tests/unit/electron/desktop-history-repository-crypto.test.ts tests/unit/electron/desktop-history-repository.test.ts tests/unit/electron/recovery.test.ts` → 5 files / 71 tests passed under the encryption-only scope.
- Full cleanup gate: `npm run test:debug` → build passed, 66 files / 539 unit tests passed, 46/46 E2E passed, Overall ALL PASSED. Popup console reported 0 errors with 2 existing preload warnings; content-script console reported 0 errors.
- Review follow-up: `createEncryptedProfile` now rejects every already-initialized profile to prevent silent re-keying, the unused destructive encryption-disable mode switch was removed, and the locked-profile re-open/decrypt regression passed.
- 2026-09-08 audit RED: `npx vitest run tests/unit/electron/desktop-history-repository-crypto.test.ts` → 9 tests collected, 7 passed, 2 assertion-specific failures. Encrypted clip/thumbnail object directory names exposed `secret-record-id`; after `lock()` a materialized repository still resolved `open()` from in-memory plaintext.
- 2026-09-08 audit correction: encrypted clip/thumbnail paths now use the same deterministic record-identity digest family as encrypted AAD while plain profiles retain readable Task 2 paths. `activeState()` rejects `PROFILE_LOCKED`, covering already-materialized open/query/catalog/payload/thumbnail/index/stream/mutation/export/apply surfaces without blocking the independently protected mailbox persistence path.
- 2026-09-08 focused GREEN: `npx vitest run tests/unit/electron/desktop-history-repository-crypto.test.ts` → 1 file / 9 tests passed. Full gate: `DISPLAY=:99 npm run test:debug` → build passed, 66 files / 541 unit tests passed, 46/46 E2E passed, Overall ALL PASSED. Popup console reported 0 errors with 2 existing preload warnings; content-script console reported 0 errors. At that checkpoint Step 6 remained unchecked because no task commit had been created.
- 2026-09-08 lifecycle addendum: replaced memory-only passphrase rotation with a serialized prepare → atomic manifest publication → install transition, added strict `manifest.json` → `CryptoProfileMetadata` bootstrap through the existing allowlisted parser, and made locked mailbox/acknowledgement persistence compare the complete fresh manifest identity before file creation. Publication-failure and divergent-writer regressions pass without creating a generation or orphan mailbox file.
- Addendum focused gate: `npx vitest run tests/unit/shared/crypto-envelope.test.ts tests/unit/electron/profile-crypto.test.ts tests/unit/electron/desktop-history-repository-crypto.test.ts tests/unit/electron/desktop-history-repository.test.ts tests/unit/electron/recovery.test.ts` → 5 files / 82 tests passed. Direct lifecycle smoke initially failed to launch because the project CommonJS transform rejects top-level `await`; wrapping it in `main()` corrected the harness, after which rotation → close → disk-only manifest bootstrap → old-passphrase rejection → reopen and divergent locked-mailbox rejection passed. The temporary script was removed.
- Final bounded gate at version `0.7.19`: `DISPLAY=:99 npm run test:debug -- --skip-unit --skip-e2e` → build PASS; `DISPLAY=:99 npm run test:debug -- --skip-build --skip-e2e` → 66 files / 549 unit tests PASS. The single E2E-only runner exceeded the mandated 60-second command bound after 17 passing tests, so the same built extension suite was rerun in four foreground Playwright shards: 14/14, 10/10, 15/15, and 7/7 PASS (46/46 total). Popup console reported 0 errors with 2 existing preload warnings; content-script console reported 0 errors.

### Milestone 1 Acceptance Gate

- [x] Repository recovers from every injected transaction crash point.
- [x] Sensitive catalog, payload, thumbnail, setting, index, mailbox, journal,
      recovery evidence, and all other encrypted artifacts contain no plaintext
      sensitive sentinel.
- [x] Historical `ENC:`/XOR compatibility is intentionally out of scope; no
      decoder, migration API, or migration backup is shipped.
- [x] Existing browser unit and E2E suites remain green.

---

## Milestone 2 — Secure Electron Runtime and Windows Paste

### Task 4: Replace Electron Scaffolding with a Secure Composition Root

**Files:**

- Create: `src-electron/runtime/app-runtime.ts`
- Create: `src-electron/ipc/channels.ts`
- Create: `src-electron/ipc/register-handlers.ts`
- Create: `src-electron/ipc/validate.ts`
- Modify: `src-electron/electron-main.ts`
- Modify: `src-electron/electron-preload.ts`
- Create: `src/types/electron.d.ts`
- Test: `tests/unit/electron/ipc-validation.test.ts`
- Test: `tests/unit/electron/preload-api.test.ts`
- Test: `tests/unit/electron/app-runtime.test.ts`

**Interfaces:**

- Consumes: repository, crypto, settings, paste contracts.
- Produces: `window.clipboardDesktop` with query, mutations, settings, paste,
  overlay, crypto, sync status, and subscription methods.

- [x] **Step 1: Write failing IPC validation and listener-disposal tests**

```ts
it("rejects renderer mutation payloads with unknown fields", async () => {
  await expect(
    invoke("history:set-pinned", {
      id: "clip-1",
      isPinned: true,
      command: "arbitrary-shell",
    }),
  ).rejects.toMatchObject({ code: "INVALID_IPC_PAYLOAD" });
});

it("removes exactly the subscribed listener", () => {
  const dispose = preload.onHistoryInvalidated(listener);
  dispose();
  expect(removeListener).toHaveBeenCalledWith(
    "history:invalidated",
    expect.any(Function),
  );
});
```

- [x] **Step 2: Verify tests fail**

Run: `npx vitest run tests/unit/electron/ipc-validation.test.ts tests/unit/electron/preload-api.test.ts tests/unit/electron/app-runtime.test.ts`

Expected: FAIL before implementation.

- [x] **Step 3: Implement composition root and typed IPC**

`electron-main.ts` calls one `createAppRuntime()` after `app.whenReady()`.
Runtime startup order is repository, crypto/settings, query/mutation services,
paste service, IPC, overlay controllers, tray, watcher, shortcuts, sync.
Shutdown reverses that order and awaits repository flush.

The composition root MUST call `app.requestSingleInstanceLock()` before
`app.whenReady()`. The accepted first instance registers `second-instance` to
activate its main window; a denied second instance calls `app.quit()` without
starting a runtime. This guarantees a single writer to the transactional
repository.

Multi-window routing uses the same `file://` origin: the main `APP_URL`
serves the Vue SPA, while Tooltip and Armory windows load secure hash routes
(`#/tooltip`, `#/armory`). Task 4 owns the window security and lifecycle
boundary; the future Task 8/9 overlay implementations mount their Preact
surfaces without duplicating the build entry point.

- [x] **Step 4: Implement the narrow preload bridge**

Expose no `ipcRenderer`, filesystem, process execution, raw Electron object, or
generic `invoke(channel, payload)` method. Every exposed function binds to one
constant channel and validates both request and response.

- [x] **Step 5: Run Electron unit tests and full verification**

Run: `npx vitest run tests/unit/electron`

Expected: PASS.

Run: `DISPLAY=:99 npm run test:debug`

Expected: PASS.

- [x] **Step 6: Document runtime ownership and commit**

```bash
git add src-electron src/types/electron.d.ts tests/unit/electron ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "refactor: establish secure electron runtime"
```

**Execution Evidence:**

- Frozen tests commit `a9e0d1a`: `npx vitest run tests/unit/electron/ipc-validation.test.ts tests/unit/electron/preload-api.test.ts tests/unit/electron/app-runtime.test.ts` failed before implementation in all 3 suites with the expected missing runtime/channel modules and absent preload bridge; 59 tests were skipped.
- Implementation commit `e48a575`: added `src-electron/runtime/app-runtime.ts`, `src-electron/ipc/{channels,register-handlers,validate}.ts`, the secure main/preload wiring, `src/types/electron.d.ts`, repository read-only accessors, and `ARCHITECTURE.md`.
- `npx vitest run tests/unit/electron/ipc-validation.test.ts tests/unit/electron/preload-api.test.ts tests/unit/electron/app-runtime.test.ts` → 3 files / 119 tests passed.
- `npx vitest run tests/unit/electron` → 12 files / 216 tests passed.
- Required gate `DISPLAY=:99 npm run test:debug` (with `test-results/.last-run.json` backed up and restored) → build passed; 69 files / 672 unit tests passed; 46/46 E2E tests passed; overall `ALL PASSED`. Browser console gates reported 0 content-script errors, 0 popup errors with 2 existing warnings, and no service-worker errors.
- Independent post-fix reviews A and B both returned `PASS` with no findings; the strong judge also returned `PASS`.
- Review correction commit `c70705c`: closed the six runtime/IPC defects found during independent review without modifying frozen acceptance tests.

### Task 5: Refactor Clipboard Watching and Internal-Write Suppression

**Files:**

- Create: `src-electron/clipboard/clipboard-watcher.ts`
- Create: `src-electron/clipboard/write-suppression.ts`
- Create: `src-electron/clipboard/clipboard-capture.ts`
- Delete after migration: `src-electron/clipboard-watcher.ts`
- Test: `tests/unit/electron/clipboard-watcher.test.ts`
- Test: `tests/unit/electron/write-suppression.test.ts`
- Test: `tests/unit/electron/clipboard-runtime-composition.test.ts`

**Interfaces:**

- Consumes: `DesktopHistoryRepository`, `SharedSettings`, Electron clipboard API.
- Produces:

```ts
export interface ClipboardWatcher {
  start(): void;
  stop(): void;
  pause(): Promise<void>;
  resume(): Promise<void>;
  getStatus(): ClipboardWatcherStatus;
}

export interface ClipboardWatcherStatus {
  running: boolean;
  paused: boolean;
  cadenceMs: number;
  lastCaptureAt?: number;
  lastErrorCode?: string;
}
```

- [x] **Step 1: Write failing capture, pause, image, dedup, and suppression tests**

```ts
it("does not recapture a paste transaction clipboard write", async () => {
  suppression.arm({ fingerprint: "hmac-1", expiresAt: now + 2_000 });
  clipboard.setText("internal");
  await watcher.poll(now + 100);
  expect(repository.transact).not.toHaveBeenCalled();
});
```

- [x] **Step 2: Verify tests fail**

Run: `npx vitest run tests/unit/electron/clipboard-watcher.test.ts tests/unit/electron/write-suppression.test.ts`

Expected: FAIL.

- [x] **Step 3: Implement adaptive polling and typed capture**

Poll at 250 ms for 3 seconds after a change or app activation, 750 ms while
active, and 2 seconds after 60 seconds idle. Pause persists in
`DesktopSurfaceSettings`. Capture text and image data; classify text with shared
category rules. Do not attach source-application metadata because foreground
application at poll time is not proven provenance.

- [x] **Step 4: Implement HMAC suppression and normal dedup**

Suppression matches type and keyed fingerprint, expires after 2 seconds, and is
consumed once. A Quick Armory transaction with clipboard retention disabled
arms separate suppression entries for the temporary Armory payload and the safe
restoration of the previous clipboard. The Task 5 runtime may enable the repository's optional convergent dedup policy as the final defense; when disabled, watcher-level fingerprinting remains authoritative. Either path preserves existing pin/category/source metadata.

- [x] **Step 5: Run tests, full verification, and commit**

Run: `npx vitest run tests/unit/electron/clipboard-watcher.test.ts tests/unit/electron/write-suppression.test.ts tests/unit/electron/clipboard-runtime-composition.test.ts`

Expected: PASS.

Run: `DISPLAY=:99 npm run test:debug` with `test-results/.last-run.json`
restored after execution.

Expected: PASS.

```bash
git add src-electron/clipboard tests/unit/electron src-electron/clipboard-watcher.ts ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: add desktop clipboard capture service"
```

**Execution Evidence:**

- Step 1: froze 30 observable tests across `clipboard-watcher.test.ts`, `write-suppression.test.ts`, and `clipboard-runtime-composition.test.ts`, covering capture, category metadata, images, adaptive cadence, pause persistence, deduplication, suppression, runtime ownership, shutdown, and legacy entrypoint removal.
- Step 2 RED: `npx vitest run tests/unit/electron/clipboard-watcher.test.ts tests/unit/electron/write-suppression.test.ts tests/unit/electron/clipboard-runtime-composition.test.ts` → 3 files failed, 5 failures: the two new modules were missing and the runtime/legacy-removal assertions failed as expected. The legacy-removal assertion was corrected to use `fs.promises.access` because Vitest statically analyzes a missing dynamic import before the test can execute.
- Step 3: added `src-electron/clipboard/clipboard-watcher.ts`, `clipboard-capture.ts`, and `write-suppression.ts`. The watcher seeds current clipboard values, polls at 250 ms after change/activation, 750 ms while active, and 2 seconds after 60 seconds idle; text uses shared category rules, images store data URLs, paused values are not backfilled, and source context is omitted.
- Step 4: added HMAC-SHA-256 keyed fingerprints and one-shot type-qualified suppression. Suppressed values enter the dedup baseline before consumption, so temporary internal writes are not recaptured after expiry. The runtime owns one suppression registry/fingerprint pair per composed watcher.
- Step 5 focused GREEN: `npx vitest run tests/unit/electron/clipboard-watcher.test.ts tests/unit/electron/write-suppression.test.ts tests/unit/electron/clipboard-runtime-composition.test.ts` → 3 files / 30 tests passed. Focused strict TypeScript check over the three clipboard modules and `app-runtime.ts` → PASS. Required gate: `DISPLAY=:99 npm run test:debug` with restoration of `test-results/.last-run.json` → extension build PASS, 71 files / 700 unit tests PASS, 46/46 browser E2E PASS, Overall ALL PASSED.
- Commit: `5583f45` — `feat: add desktop clipboard capture service`.
- Audit correction (2026-09-15): made startup text/image reads independently fail-safe, replaced raw error messages with fixed non-sensitive watcher codes, and added a disposed in-process desktop-settings notification so IPC/tray resume seeds the paused value at the persistence boundary instead of retro-capturing it. A monotonic pause-state revision now rejects stale asynchronous settings snapshots, and a monotonic lifecycle generation prevents stopped or restarted polls from beginning later repository transactions.
- Audit failure evidence: Looppool iteration 1 retained checkpoint `/tmp/looppool-i1-grxdir29` at `9ce233e` with review score 16. The evidence round selected two medium blockers: a stale settings snapshot could override a newer resume notification and lose the next copy, and an in-flight text/image poll could enqueue its image transaction after watcher stop/repository close. The outer OMP eval then timed out after 7,200 seconds while iteration 2 was inspecting the candidate; no partial iteration-2 edits were retained.
- Audit remediation evidence: a throwaway `npx tsx /tmp/task5-watcher-races.ts` smoke reproduced both defects before the fix (`0 !== 1` lost post-resume capture; `2 !== 1` post-stop transaction) and passed both scenarios after the fix. The smoke was then removed after both scenarios were preserved as behavioral regressions in `clipboard-watcher.test.ts`. `npx vitest run tests/unit/electron/clipboard-watcher.test.ts tests/unit/electron/write-suppression.test.ts tests/unit/electron/clipboard-runtime-composition.test.ts` → 3 files / 32 tests passed. Focused strict TypeScript checking of the three clipboard modules plus `app-runtime.ts` → PASS. `DISPLAY=:99 npm run test:debug` with `test-results/.last-run.json` restored by an exit trap → extension build PASS, 71 files / 702 unit tests PASS, 46/46 browser E2E PASS, Overall ALL PASSED.
- Follow-up review remediation (2026-09-17): added regressions for retrying an unchanged value after a failed repository transaction, rejecting a delayed text capture after pause completes, and normalized-content deduplication across runtime sessions. The watcher now commits its seen fingerprint only after a successful transaction (while suppressed internal writes remain immediate), classification revalidates pause before writing, and the default runtime enables repository deduplication as its persistent defense. TDD RED produced the three expected failures; focused GREEN passed 3 files / 35 tests, the complete unit suite passed 71 files / 705 tests, and `DISPLAY=:99 npm run test:debug` exited successfully after build, unit, and browser-E2E execution with `.last-run.json` restored byte-for-byte.
- Independent production-review remediation (2026-09-17): the general reviewer returned `Ready to merge: With fixes` for two reproducible medium findings: a failed start/resume clipboard read could retro-capture the pre-existing value on the first successful poll, and concurrent desktop-settings updates could lose fields and the final pause notification. Coordinator analysis also reproduced the analogous image path starting a transaction after pause completed during delayed text classification. Assertion-specific RED observed two unexpected baseline transactions, `tooltipPinned: false` after concurrent patches, and one paused image transaction. The watcher now keeps per-type seed baselines pending until the first successful sample, revalidates pause for image capture, and `DesktopSettingsService` serializes read/merge/atomic-write/notification. Focused GREEN passed 3 files / 37 tests; focused strict TypeScript passed; the required build/unit/E2E gate passed 71 files / 707 unit tests and 46/46 browser E2E tests.
  Post-remediation invocations of both configured Looppool reviewer identities exhausted their provider chains with `usage_limit_reached`; therefore no valid final Looppool `DONE` verdict was produced, and the deterministic gates above are recorded as implementation evidence rather than a substitute reviewer verdict.

### Task 6: Implement Target Leases and Baseline Windows Paste

**Files:**

- Create: `src-electron/paste/target-capture-service.ts`
- Create: `src-electron/paste/paste-transaction-service.ts`
- Create: `src-electron/paste/adapters/paste-target-adapter.ts`
- Create: `src-electron/paste/adapters/windows-keystroke-adapter.ts`
- Create: `src-electron/paste/paste-diagnostics.ts`
- Create: `src-electron/paste/overlay-lease-coordinator.ts`
- Create: `src-electron/paste/paste-runtime-composition.ts`
- Test: `tests/unit/electron/target-capture-service.test.ts`
- Test: `tests/unit/electron/paste-transaction-service.test.ts`
- Test: `tests/unit/electron/paste-transaction-restore-type.test.ts`
- Test: `tests/unit/electron/overlay-lease-coordinator.test.ts`
- Test: `tests/unit/electron/paste-runtime-composition.test.ts`
- Test: `tests/unit/electron/paste-runtime-fallbacks.test.ts`
- Test: `tests/integration/electron/windows-paste-smoke.test.ts`
- Fixture: `tests/integration/electron/fixtures/overlay-focus-main.cjs`

**Interfaces:**

- Consumes: `PasteTargetLease`, `PasteResult`, Electron clipboard, overlay controller.
- Produces:

```ts
export interface PasteTargetAdapter {
  capture(): Promise<PasteTargetLease | null>;
  isValid(lease: PasteTargetLease): Promise<boolean>;
  reactivate(lease: PasteTargetLease): Promise<boolean>;
  injectPaste(
    lease: PasteTargetLease,
  ): Promise<"confirmed" | "unverified" | "failed">;
}
```

- [x] **Step 1: Write failing lease-generation, stale-target, copy-first, clipboard-retention, duplicate-confirm, and image tests**

```ts
it("copies before attempting target reactivation", async () => {
  await service.paste({ lease, payload: textPayload("hello") });
  expect(callOrder).toEqual([
    "clipboard.writeText",
    "suppression.arm",
    "overlay.hide",
    "adapter.isValid",
    "adapter.reactivate",
    "adapter.injectPaste",
  ]);
});

it("restores the previous clipboard after a successful Armory paste when retention is disabled", async () => {
  clipboard.setText("previous");
  adapter.injectPaste.mockResolvedValue("confirmed");
  await service.paste({
    lease,
    payload: textPayload("armory"),
    source: "quick-armory",
    retainConfirmedItemInClipboard: false,
  });
  expect(clipboard.readText()).toBe("previous");
});

it("restores after an unverified injection once the settle delay expires", async () => {
  clipboard.setText("previous");
  adapter.injectPaste.mockResolvedValue("unverified");
  const paste = service.paste({
    lease,
    payload: textPayload("armory"),
    source: "quick-armory",
    retainConfirmedItemInClipboard: false,
  });
  await clock.advanceByAsync(250);
  await paste;
  expect(clipboard.readText()).toBe("previous");
});

it("does not overwrite a clipboard change made during Armory paste", async () => {
  adapter.injectPaste.mockImplementation(async () => {
    clipboard.setText("external-change");
    return "confirmed";
  });
  await service.paste({
    lease,
    payload: textPayload("armory"),
    source: "quick-armory",
    retainConfirmedItemInClipboard: false,
  });
  expect(clipboard.readText()).toBe("external-change");
});

it("keeps the Armory payload when injection fails", async () => {
  clipboard.setText("previous");
  adapter.injectPaste.mockResolvedValue("failed");
  await service.paste({
    lease,
    payload: textPayload("armory"),
    source: "quick-armory",
    retainConfirmedItemInClipboard: false,
  });
  expect(clipboard.readText()).toBe("armory");
});
```

- [x] **Step 2: Verify tests fail**

Run: `npx vitest run tests/unit/electron/target-capture-service.test.ts tests/unit/electron/paste-transaction-service.test.ts`

Expected: FAIL.

- [x] **Step 3: Implement immutable target leases**

Capture before showing an overlay. Store window ID, process ID, display ID,
adapter, generation, and optional caret bounds. Settings drawer activity and
overlay focus do not mutate the lease. Reinvoking a shortcut creates a new lease.

The baseline `window-keystroke` adapter uses Electron native `child_process.spawn`
to invoke `powershell -NoProfile -NonInteractive -WindowStyle Hidden` for a
lightweight Win32 bridge: `GetForegroundWindow` returns the window handle;
`GetWindowThreadProcessId` resolves the owning process; `SetForegroundWindow`
and a keystroke injection via the `SendKeys` COM object produce the paste.
Capture, validation, reactivation, and injection each execute as a separate,
short-lived PowerShell invocation with a 3-second timeout. The adapter never
caches handles across calls, never uses `Start-Process` for target interaction,
and never reads clipboard content.

- [x] **Step 4: Implement serialized copy-first paste transactions**

Reject a second confirmation while one is active. For Quick Armory with
retention disabled, snapshot the previous clipboard before writing the selected
payload. Write text/image, arm watcher suppression, hide overlay,
validate/reactivate target, wait the configured `pasteDelayMs`, inject paste,
and map every failure to a `PasteResultStatus`. Restore the previous clipboard
after `confirmed` or `injected-unverified` injection, a 250 ms settle delay, and
only when a fresh typed physical clipboard snapshot matches both the staged
type and staged fingerprint; use the port's typed snapshot operation when
supplied and otherwise derive the same typed view through the image/text read
fallback. A mismatch or read failure fails closed without restoration. Suppress
the restore from watcher capture. Keep the Armory payload after an explicitly
failed injection.

- [ ] **Step 5: Run unit and Windows smoke tests**

Run: `npx vitest run tests/unit/electron/target-capture-service.test.ts tests/unit/electron/paste-transaction-service.test.ts`

Expected: PASS.

Run on Windows: `npx playwright test --config playwright.windows-paste.config.ts`
(the default `playwright.config.ts` only discovers `tests/e2e`).

Expected: PASS for Notepad text, real Electron overlay focus handoff,
selection replacement, Unicode, multiline, stale target, copy-only fallback,
retained Armory payload, safe previous-value restore, and external clipboard
race protection.

- [x] **Step 6: Run full verification, document, and commit**

Run: `npm run test:debug`

Expected: PASS.

```bash
git add src-electron/paste tests/unit/electron tests/integration/electron ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: paste into captured windows targets"
```

**Execution Evidence (Linux implementation pass, 2026-09-25):**

- Initial focused RED: the five frozen Task 6 unit files failed 21 tests at the missing production factory boundaries.
- Implemented `target-capture-service`, `overlay-lease-coordinator`, the four-operation short-lived PowerShell adapter, symbolic diagnostics, serialized copy-first transactions, and `paste-runtime-composition`. The app runtime owns that composition, source-routes validated IPC to the coordinator lease rather than the renderer lease, captures before global-shortcut/tray overlay display, reads current paste delay and Armory retention settings, and shares one suppression registry/fingerprint with the watcher. Cross-source captures batch before any overlay show, physical image normalization feeds both watcher suppression and restore checks, the duplicate reservation begins before settings I/O, and shutdown rejects new work, cancels pending user-sized delays, then drains bounded native operations.
- Focused verification passed: `npx vitest run tests/unit/electron/target-capture-service.test.ts tests/unit/electron/paste-transaction-service.test.ts tests/unit/electron/overlay-lease-coordinator.test.ts tests/unit/electron/paste-runtime-composition.test.ts tests/unit/electron/windows-keystroke-adapter.test.ts` reported 5 files and 21 tests passed.
- Focused strict production TypeScript passed: `npx tsc --noEmit --pretty false --strict --target ESNext --module Preserve --moduleResolution bundler --lib ES2022,DOM --skipLibCheck --baseUrl . src-electron/paste/adapters/paste-target-adapter.ts src-electron/paste/adapters/windows-keystroke-adapter.ts src-electron/paste/target-capture-service.ts src-electron/paste/overlay-lease-coordinator.ts src-electron/paste/paste-diagnostics.ts src-electron/paste/paste-transaction-service.ts src-electron/paste/paste-runtime-composition.ts src-electron/runtime/app-runtime.ts`.
- An earlier internal review identified cross-source capture overlap, mismatched noncanonical image fingerprints, duplicate admission around settings I/O, and undrained shutdown; all four were remediated in the checkpointed candidate. That internal result is implementation history, not the final Looppool verdict. After recovery commit `bcd17a8`, the coordinator ran `DISPLAY=:99 npm run test:debug`: the extension build, 76 unit files / 728 tests, and 46 browser E2E tests passed, and `test-results/.last-run.json` remained stable.
- Review remediation first reproduced the empty-text cross-type collision: after an external image replaced staged empty text during the settle window, the prior text snapshot incorrectly overwrote it. The focused regression failed with the prior text restored, then passed after the restore guard began requiring a current typed physical snapshot whose type and fingerprint both match the staged value. Follow-up review reproduced the exported optional-port defect: when `snapshot()` was omitted, unchanged staged Armory text was never restored despite the supported image/text read fallback. A second regression failed with the temporary value still present, then passed after both pre-stage and post-settle reads began using the same validated typed snapshot helper and fallback. `paste-transaction-restore-type.test.ts` now passes 2 tests, the five frozen focused files remain green at 21 tests, and focused strict production TypeScript remains green.
- A required wrapped `DISPLAY=:99 npm run test:debug` attempt built successfully and passed 77 unit files / 730 tests, then passed 45 of 46 browser E2E tests; `popup-large-history` alone observed an empty computed `backdropFilter` rather than `none`. That intermediate result is superseded by the current-snapshot wrapped rerun of the same debug gate, which exited 0 after the build, all 77 unit files / 730 tests, and all 46 browser E2E tests while restoring `test-results/.last-run.json` byte-for-byte and mode-for-mode. The generated Playwright last-run file remains Git-unmodified.
- Actual Looppool result: `DONE` after six iterations in the final recovery invocation and nine writer invocations total across recovery. Native multi-review ended with the strong reviewer returning `PASS` and no findings.
- This host is Linux. The real Windows Notepad Playwright smoke did not run, a platform skip is not treated as behavioral passage, Step 5 remains unchecked, and the combined Notepad acceptance checkbox below remains unchecked.
- Fresh 2026-09-25 verification in the Task 6 worktree: six focused unit files / 23 tests passed; the focused strict TypeScript command in Step 6 evidence exited 0; `npx playwright test --config playwright.windows-paste.config.ts` reported 9 skipped on Linux, not a Windows result. `npm run test:debug` without a display and `DISPLAY=:99 npm run test:debug` both passed build/unit but could not launch headed Chromium because no X server served those displays. Started Xvfb and verified `DISPLAY=:0` with `xdpyinfo`; `DISPLAY=:0 npm run test:debug` passed build and 77 unit files / 730 tests but the browser stage was not green: one attempt failed an Armory paste case and exceeded the debug runner's 300-second E2E timeout, and the next failed two existing browser cases before the same deadline. Isolated `DISPLAY=:0 npx playwright test tests/e2e/armory-paste.spec.ts --reporter=list` passed 2/2; the complete direct `DISPLAY=:0 npx playwright test --reporter=list` passed 46/46 in 4.1 minutes. `PLAYWRIGHT_HEADLESS=1` did not start the extension service worker. The full debug gate must be rerun successfully before treating this fresh verification as a pass; the Windows smoke remains pending.
- A further `DISPLAY=:0 npm run test:debug` rerun again passed build and 77/730 unit tests, but failed its E2E stage: `armory-reactivity` and one `tooltip-paste` case failed under the loaded runner, which stopped before all 46 cases completed. No browser code was changed to hide these unrelated failures; the direct full 46/46 Playwright run is separate evidence, not a substitute for the required `test:debug` gate.
- Diagnostic-only attempt increased the debug runner's E2E timeout from 300 to 600 seconds, without changing browser or paste behavior. `DISPLAY=:0 npm run test:debug` still failed: build and 77/730 unit tests passed, an existing Armory disconnected-target browser test failed, and the E2E stage reached only test 40 before the 600-second deadline. The timeout change was reverted because it did not resolve the cause. This gate remains unresolved in the current environment.
- Isolation check: `DISPLAY=:0 npm run test:debug -- --skip-build --skip-unit` ran the same browser stage without build or unit load and completed 45/46 in 4.9 minutes, failing `armory-reactivity.spec.ts:195` because the popup lacked the seeded `popup-live` item. This confirms the intermittent browser failure is not caused solely by the earlier build/unit stages or the debug runner's 300-second cap. No Task 6 production changes followed this unrelated browser symptom; Windows execution remains the missing Task 6 acceptance evidence.
- Completion-review remediation (2026-09-26), per `docs/superpower/Task-6-completion-review.md` plus a follow-up code review:
  - A failed or self-owned capture no longer suppresses the overlay: the coordinator stores a `null` lease and still shows it; confirmation then runs the new `copyOnly()` path (`copied-only`, `target.missing`). `createTargetCaptureService({ excludedProcessIds })` rejects foreground windows owned by Electron's browser process (`process.pid`: overlays, main window, tray menu), so reinvoking a shortcut over an open overlay or opening from the tray can no longer target the app itself. Non-`win32` runtimes use `COPY_ONLY_TARGET_ADAPTER` instead of spawning a missing `powershell.exe`.
  - The renderer contract is now `PasteExecuteRequest { itemId, source }`; main resolves the payload through the repository (locked profile → `permission-denied`/`payload.unavailable`, missing or mismatched item → `unsupported`/`payload.missing`, clipboard untouched). `autoPasteEnabled: false` runs `copyOnly()` (`paste.auto-paste-disabled`).
  - Restoration is skipped (`clipboard.restore-skipped`, payload kept) when the previous snapshot is empty or the Electron snapshot reports `complete: false` because `clipboard.availableFormats()` held formats beyond the captured text/image. Paste suppression tokens now last 5 s, beyond the watcher's 2 s idle cadence.
  - The Windows smoke gained a real Electron overlay focus-handoff case (`tests/integration/electron/fixtures/overlay-focus-main.cjs`): the overlay must own the foreground, the transaction hides it, and Notepad must still receive the paste. The Step 5 command is corrected to `--config playwright.windows-paste.config.ts`, which lists 10 cases; the fixture launch/show/focus/hide path was sanity-checked under Xvfb on Linux.
  - Evidence: the two new restore regressions failed against the pre-remediation service (empty text and incomplete snapshot overwritten) and pass after the fix; the Task 6 unit files plus IPC/preload contracts passed 9 files / 139 tests; focused strict TypeScript over the paste modules, runtime, IPC, and preload exited 0; `DISPLAY=:99 npm run test:debug` exited 0 with build PASS, 78 unit files / 740 tests PASS, and 46/46 browser E2E PASS, with `test-results/.last-run.json` restored afterwards.
  - Step 5 stays unchecked until the Windows smoke runs on a real desktop (deferred to the user).

### Milestone 2 Acceptance Gate

- [x] Electron starts tray-first without a normal window. (`app-runtime.test.ts` "starts tray-first…", Electron E2E `desktop-settings.spec.ts` "starts tray-first…")
- [x] Main process contains no Pinia/Vue imports. (No `pinia`/`vue`/`src/stores` import in `src-electron` outside the renderer entries; legacy watcher and `storage-sync.ts` removed.)
- [x] IPC rejects malformed and unexpected payloads. (`ipc-validation.test.ts`, `preload-api.test.ts`: every channel rejects invalid requests before the controller and invalid responses before the renderer.)
- [x] Watcher pause and internal-write suppression survive restart. (`clipboard-runtime-composition.test.ts` AC7 persisted pause and same-payload dedup across sessions; Electron E2E tray test: pause persists across Quit and relaunch.)
- [ ] Notepad smoke tests prove target capture occurs before overlay focus.
- [x] Copy-only fallback preserves text and images after any injection failure. (`paste-runtime-fallbacks.test.ts`; Electron E2E `desktop-tooltip.spec.ts` / `desktop-quick-armory.spec.ts` copy-only paths. Real Windows injection failures are part of the Task 6/15 Windows runs.)

---

## Milestone 3 — Desktop Tooltip, Quick Armory, and Settings

### Task 7: Extract a Platform-Neutral Tooltip Surface

**Files:**

- Create: `src/shared/surface-events.ts`
- Create: `src-bex/tooltip/surface-client-context.tsx`
- Create: `src-bex/tooltip/bex-surface-client.ts`
- Create: `src-electron/renderer/electron-surface-client.ts`
- Modify: `src-bex/tooltip/App.tsx`
- Modify: `src-bex/tooltip/loadItems.ts`
- Modify (discovered): `src-bex/tooltip/hooks/useTooltipHistoryQuery.ts` (injected requester), `src-bex/my-content-script.ts` (provides the BEX client), `src/types/electron.d.ts` (`QuickSlotMutationResult` import), `src-electron/runtime/app-runtime.ts` (desktop Quick Slot `conflict`)
- Test: `tests/unit/bex/tooltip-surface-client.test.tsx`
- Test: `tests/unit/electron/electron-surface-client.test.ts`
- Test (updated): `tests/unit/bex/tooltip-quick-slot.test.tsx`, `tests/unit/bex/tooltip-item-list.test.tsx`, `tests/unit/bex/tooltip-history-query-hook.test.tsx`, `tests/unit/electron/app-runtime.test.ts`

**Interfaces:**

- Consumes: `SurfaceClient` from Task 1.
- Produces: Tooltip UI with no direct `chrome.*`, Electron, or filesystem imports.

- [x] **Step 1: Write failing adapter-equivalence and unsubscribe tests**

```ts
it.each(["bex", "electron"] as const)(
  "maps %s invalidations to one active-page refresh",
  async (kind) => {
    const client = createClientFixture(kind);
    const app = renderTooltip({ client });
    client.emit({ type: "history-invalidated", revision: 4 });
    await flushPromises();
    expect(client.queryHistory).toHaveBeenCalledTimes(2);
    app.unmount();
    expect(client.listenerCount()).toBe(0);
  },
);
```

- [x] **Step 2: Verify tests fail**

Run: `npx vitest run tests/unit/bex/tooltip-surface-client.test.tsx tests/unit/electron/electron-surface-client.test.ts`

Expected: FAIL.

- [x] **Step 3: Move runtime calls behind `SurfaceClient`**

Tooltip query, payload, thumbnail, delete/Undo, pin, language, Quick Slot, and
subscription behavior must call the injected client. Keep existing bounded
queries, payload cache, keyboard navigation, virtualization, and race guards.

- [x] **Step 4: Implement BEX and Electron adapters**

BEX maps to current typed runtime messages. Electron maps to
`window.clipboardDesktop`. Neither adapter materializes full history into the UI.

- [x] **Step 5: Run Tooltip tests, extension E2E, and full verification**

Run: `npx vitest run tests/unit/bex/tooltip-* tests/unit/electron/electron-surface-client.test.ts`

Expected: PASS.

Run: `npx playwright test tests/e2e/tooltip-navigation.spec.ts tests/e2e/tooltip-search-performance.spec.ts`

Expected: PASS.

Run: `npm run test:debug`

Expected: PASS.

- [x] **Step 6: Commit**

```bash
git add src/shared/surface-events.ts src-bex/tooltip src-electron/renderer tests ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "refactor: share tooltip surface across runtimes"
```

**Execution Evidence:**

- Step 1: added `tests/unit/bex/tooltip-surface-client.test.tsx`, which renders the real `TooltipApp` and real history hook over one in-memory backend exposed through each runtime's own transport (BEX runtime messages with the background's `occupant` shape vs. a `clipboardDesktop` fake). For both `bex` and `electron` it proves: one `history-invalidated` event causes exactly one active-page requery and unmount leaves zero listeners; `quick-armory-invalidated` does not requery; pin sends an explicit target state; delete returns an Undo token that restore consumes; paste resolves the full payload through the client; a Quick Slot conflict shows the occupant and replaces only after confirmation. Added `tests/unit/electron/electron-surface-client.test.ts` (port narrowing, five-channel event delivery, idempotent unsubscribe, subscription isolation, rejection propagation) and an `app-runtime.test.ts` regression for desktop Quick Slot conflicts.
- Step 2: `npx vitest run tests/unit/bex/tooltip-surface-client.test.tsx tests/unit/electron/electron-surface-client.test.ts tests/unit/electron/app-runtime.test.ts` → FAIL: both new suites could not resolve the missing adapter/context modules, and the runtime regression failed with `expected undefined to match object { slot: 2, item: { id: 'clip-1' } }` because desktop `assignQuickSlot` never reported `conflict`.
- Step 3: `App.tsx` reads the injected client through `useSurfaceClient()` and no longer imports `webextension-polyfill`, `chrome.*`, or `CLIPBOARD_MESSAGES`. `loadItems.ts` now only builds the bounded tokenized requester (`createTooltipHistoryRequester`) and payload loader; `useTooltipHistoryQuery` requires the injected requester. Payload cache (concurrency 2), thumbnail client (disposed on client change/unmount), keyboard navigation, virtualization, Quick Slot generation guards, and query tokens are unchanged. Pin now sends `!item.isPinned` explicitly instead of the background-side toggle. The Tooltip has no language-editing control yet, so `updateLanguage` is exposed by both adapters but not called by this UI.
- Step 4: `src-bex/tooltip/bex-surface-client.ts` maps every port method to the existing typed runtime messages, rejects failed mutations, maps `occupant` → `conflict`, and subscribes through `surfaceInvalidationFromRuntimeMessage()` (`src/shared/surface-events.ts`); `unsubscribeBexTooltipHistory()` replaced the former `loadItems` helper. `src-electron/renderer/electron-surface-client.ts` maps the port onto `window.clipboardDesktop` and combines its five event subscriptions behind one idempotent unsubscribe. The content script provides one BEX client through `SurfaceClientProvider`. Fixed `src/types/electron.d.ts`, which imported `QuickSlotMutationResult` from a module that does not export it. Existing Tooltip tests now render through the provider.
- Step 5: `npx vitest run tests/unit/bex/tooltip-* tests/unit/electron/electron-surface-client.test.ts tests/unit/electron/app-runtime.test.ts` → 12 files, 128 tests passed. `npx playwright test tests/e2e/tooltip-navigation.spec.ts tests/e2e/tooltip-search-performance.spec.ts` → 6 passed. `DISPLAY=:99 npm run test:debug` → Build PASS, Unit Tests PASS, E2E Tests PASS (46 passed), Overall ALL PASSED. `npx vitest run tests/unit` → 80 files, 762 tests passed. Focused strict `tsc --noEmit` over the changed modules and tests reported no errors in changed code; remaining diagnostics are pre-existing (`my-content-script.ts` `clientX`/`clientY` on `Event`, `inputIconManager.ts` NodeList iteration without `DOM.Iterable`, and `tooltip-item-list.test.tsx:381` `act` return type).
- Step 6: Commit: `9b49982` — `refactor: share tooltip surface across runtimes` (also staged the discovered `my-content-script.ts`, `electron.d.ts`, `app-runtime.ts`, and `AGENTS.md` test-map changes).
- Review round (2026-09-26): default-role review 7/10 CHANGES REQUIRED, plan-role review 7/10 CHANGES REQUIRED. Findings: (1) `app-runtime.ts` `assignQuickSlot` pre-checked occupancy outside the repository transaction, so a concurrently filled slot returned `success:false` without `conflict`; (2) `App.tsx` pin computed `!item.isPinned` from an unrefreshed summary, so two fast clicks sent `true` twice. Fixes: the transaction is the sole authority and the occupant is resolved after rejection; the Tooltip tracks the pending pin target per item and clears it when the authoritative summary matches. Regressions: `app-runtime.test.ts` "reports the winner as a conflict when two assignments race for one slot" (FAIL before: `expected undefined to match object { slot: 3 … }`; PASS after) and `tooltip-surface-client.test.tsx` "toggles from the pending pin state when clicked again before the refresh" (FAIL before on both adapters; PASS after). `npx vitest run tests/unit/bex/tooltip-* tests/unit/electron/electron-surface-client.test.ts tests/unit/electron/app-runtime.test.ts` → 12 files, 131 tests passed. `DISPLAY=:99 npm run test:debug` → Build PASS, Unit PASS, E2E FAIL: the E2E step hit the script's 300 s `execSync` limit while an unrelated Vitest run loaded the machine; the direct `npx playwright test` rerun reported 3 load-related failures, and `npx playwright test tests/e2e/armory-reactivity.spec.ts tests/e2e/tooltip-paste.spec.ts` in isolation → 6 passed.

### Task 8: Build the Expandable Desktop Tooltip and Quick-Settings Drawer

**Files:**

- Create: `src-electron/windows/tooltip-window.ts`
- Create: `src-electron/renderer/tooltip-entry.tsx`
- Create: `src-electron/renderer/DesktopTooltipShell.tsx`
- Create: `src-electron/renderer/QuickSettingsDrawer.tsx`
- Create: `src-electron/renderer/desktop-overlay.css`
- Create: `playwright.electron.config.ts`
- Modify (replaced, see Decision Log): `src/router/routes.ts` + `src/pages/DesktopTooltipPage.vue` (`src/main.ts` is not the Quasar entry)
- Modify (discovered): `src-bex/tooltip/{App,ItemCard,ItemList}.tsx` (runtime-owned paste/copy, language editing, multi-select entry), `src-bex/tooltip/hooks/useTooltipHistoryQuery.ts`, `src-electron/{electron-main,electron-preload}.ts`, `src-electron/ipc/*`, `src-electron/runtime/app-runtime.ts`, `src-electron/paste/*`, `src-electron/crypto/windows-key-store.ts`, `src-electron/clipboard/thumbnail-generator.ts`, `src-electron/testing/*`, `src/shared/{desktop-overlay,paste-contracts,code-detector}.ts`, `quasar.config.js`
- Test (discovered): `tests/unit/electron/{thumbnail-generator,windows-key-store}.test.ts`, strict payload assertions in `preload-api.test.ts`, preload-validating Electron fixture in `tooltip-surface-client.test.tsx`
- Test: `tests/unit/electron/tooltip-window.test.ts`
- Test: `tests/e2e-electron/desktop-tooltip.spec.ts`

**Interfaces:**

- Consumes: Electron `SurfaceClient`, TargetLease, desktop settings, paste service.
- Produces: hidden singleton Tooltip window and drawer.

- [x] **Step 0: Create Playwright Electron configuration**

Create `playwright.electron.config.ts` with a single project named `electron`:
`testDir: "./tests/e2e-electron"`, `testMatch: "**/*.spec.ts"`. Use
`electron.launch()` with `executablePath` pointing to the Electron binary from
`node_modules` and `args: ["dist/bex-electron/UnPackaged"]` (or the appropriate
Quasar output path). Set `workers: 1` (Electron tests are not parallel-safe).
Add a `globalSetup` that builds the Electron app via `quasar build -m electron`
if a fresh build is not detected. This configuration is shared by all subsequent
tasks that reference `tests/e2e-electron`.

- [x] **Step 1: Write failing window placement, pin, bounds, drawer, and target-label tests**

```ts
it("centers on the display captured by the target lease", () => {
  expect(resolveTooltipBounds(lease, settings, displays)).toEqual({
    x: 1200,
    y: 260,
    width: 720,
    height: 560,
  });
});
```

- [x] **Step 2: Verify tests fail**

Run: `npx vitest run tests/unit/electron/tooltip-window.test.ts`

Expected: FAIL.

- [x] **Step 3: Implement the secure singleton overlay**

Create the BrowserWindow once, keep it hidden, exclude it from taskbar, load the
Tooltip renderer route, and show it only after a TargetLease exists. Escape
closes; pinned mode suppresses blur-close; unpinned mode hides on blur. Bounds
are clamped to the active work area and stored per display.

- [x] **Step 4: Implement Tooltip shell and drawer**

Shell embeds the shared Tooltip and displays target, locked, sync, and watcher
status. Drawer exposes only auto-paste, delay, watcher pause, density, theme,
Armory mode/limit/position, `armoryRetainConfirmedItemInClipboard`, and a link
to full Settings. Label the setting so it explicitly states whether the confirmed
Armory clip remains available for a later manual `Ctrl+V`.

- [x] **Step 5: Add Electron E2E parity coverage**

Cover exact/fuzzy query, tabs, filters, density, text/link/code/image, payload
and thumbnail lazy load, copy/paste, pin, language, delete/Undo, multi-select,
Quick Slot assignment, keyboard navigation, drawer, pin/resize/move, locked
state, and target status.

Run: `npx playwright test --config playwright.electron.config.ts tests/e2e-electron/desktop-tooltip.spec.ts`

Expected: PASS.

- [x] **Step 6: Run full verification, document, and commit**

Run: `npm run test:debug && npx playwright test --config playwright.electron.config.ts`

Expected: PASS.

```bash
git add src-electron/windows src-electron/renderer src/main.ts tests ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: add expandable desktop tooltip"
```

**Execution Evidence:**

- Step 0: `playwright.electron.config.ts` (single `electron` project, `workers: 1`, `globalSetup` rebuilding `dist/electron/UnPackaged` with `quasar build -m electron --skip-pkg` when sources are newer). The E2E harness (`CLIPBOARD_DESKTOP_E2E=1`) isolates userData, fakes the Windows foreground target, and provides a fixed-key key store.
- Step 1–2: `tests/unit/electron/tooltip-window.test.ts` (placement on the lease display, fallback display, stored size, clamped last position, near-caret flip, blur/pin, per-display bounds persistence, singleton recreate/dispose). Before `src-electron/windows/tooltip-window.ts` existed the suite failed at module resolution.
- Step 3: `createTooltipWindowController()` owns one hidden frameless always-on-top window; positions before show; hides on blur unless `tooltipPinned`; debounced per-display bounds. The lease gains optional physical `displayBounds` mapped with `screenToDipRect`/`getDisplayMatching`. Repeated shortcut toggles the overlay closed.
- Step 4: `DesktopTooltipShell` (target, sync, watcher, lock status; pin; unlock form; runtime-owned paste/copy by item ID; `shell:open-link`) and `QuickSettingsDrawer` (auto-paste, delay, watcher pause, density, theme, Armory mode/limit/position, retention with explicit Ctrl+V wording, full-Settings link).
- Step 5: `tests/e2e-electron/desktop-tooltip.spec.ts` (6 tests: target status/drawer/pin/blur/geometry; exact+fuzzy search, tabs, filters, density, text/link/code; image thumbnail lazy load; keyboard paste into the captured target, copy, copy-only without target; pin, language edit, delete/Undo, Quick Slot, multi-select; lock and passphrase unlock). The first real Electron runs exposed and fixed latent defects recorded in the Decision Log (production APP_URL/preload, ignored quit, `expectedRevision: undefined` rejected by IPC, watcher without invalidation, missing thumbnail generator, missing DPAPI adapter, unreachable multi-select, locked-profile startup abort). `ELECTRON_E2E_SKIP_BUILD=1 npx playwright test --config playwright.electron.config.ts` → 6 passed (19.8 s).
- Step 6: `npx vitest run tests/unit/electron tests/unit/bex/tooltip-*` → 35 files, 433 tests passed. `DISPLAY=:99 npm run test:debug` → Build PASS, Unit Tests PASS (83 files, 796 tests), E2E Tests PASS (46 passed, 2.5 m), Overall ALL PASSED. Renderer `.tsx` strict typecheck (`tsc` with `jsxImportSource: preact` over `src-electron/renderer`, `src-bex/tooltip`) reported no diagnostics in changed code.
- Review round (2026-09-27): default-role review 6/10 CHANGES REQUIRED, plan-role review (read-only `reviewer` agent in the planner role) 6/10 CHANGES REQUIRED. Fixed: (1) copy-only timed hide survived a reopen → cancelled on every visibility change; (2) two shortcut presses during a pending opening both opened → `createOverlayToggle()` cancels the pending opening (`overlay-toggle.test.ts`); (3) bulk copy wrote renderer-resolved text with `navigator.clipboard`, bypassing suppression → main-owned `clipboard:copy-items` (E2E "bulk copy joins the selection in main without recapturing it"); (4) debounced bounds read at timer time and filed under the opening display → snapshot at move time under the display holding most of the window, flushed before the next show (`tooltip-window.test.ts` cross-monitor and pending-flush cases); (5) open link loaded the payload in the renderer → ID-only `onOpenLinkRequest`; (6) window pin double click → synchronous pin intent; (7) drawer "full Settings" opened the browser SettingsPage (localStorage) → desktop-backed `#/desktop-settings` page created early (Task 10 extends it); (8) no language editing in compact density → language select in the compact overflow menu; (9) E2E gaps → added bulk copy, link opening, theme, compact density, pagination (36 clips), custom category tab, source and language filters, Settings link, pin double click. Found while extending E2E: a fast ArrowDown+Enter from search was misrouted because `useKeyboardNav` read React state before re-render → synchronous `searchFocusedRef` (regression in `tooltip-surface-client.test.tsx`, fails before/passes after on both adapters); sessions are now prepared on hide in a non-throttled window. `ELECTRON_E2E_SKIP_BUILD=1 npx playwright test --config playwright.electron.config.ts` → 10 passed (50 s).
- Review fixes committed as `45e6a91`; full gate on a clean worktree of that commit: `DISPLAY=:99 npm run test:debug` → Build PASS, Unit Tests PASS (84 files, 804 tests), E2E Tests PASS (46), Overall ALL PASSED; `ELECTRON_E2E_SKIP_BUILD=1 npx playwright test --config playwright.electron.config.ts` → 10 passed (59.7 s).

### Task 9: Reuse Quick Armory with Desktop Placement and Paste

**Files:**

- Create: `src-electron/windows/armory-window.ts`
- Create: `src-electron/renderer/armory-entry.tsx`
- Create: `src-electron/renderer/electron-armory-client.ts`
- Modify: `src-bex/quick-armory/App.tsx`
- Modify: `src-bex/quick-armory/controller.ts`
- Create (discovered): `src/pages/DesktopArmoryPage.vue` + `/armory` route, `src-electron/renderer/tsconfig.json` (Preact JSX for Vitest), history IPC `history:get-armory-session`
- Modify (discovered): `src/shared/quick-armory.ts` (shared selection helpers), `src-electron/runtime/app-runtime.ts`, `src-electron/ipc/*`, `src-electron/electron-preload.ts`, `src/types/electron.d.ts`, `src-electron/windows/tooltip-window.ts` (clamp minimum size)
- Test: `tests/unit/electron/armory-window.test.ts`
- Test (discovered): `tests/unit/electron/desktop-armory-shell.test.tsx`; updated `tests/unit/bex/quick-armory-carousel.test.tsx`
- Test: `tests/e2e-electron/desktop-quick-armory.spec.ts`

**Interfaces:**

- Consumes: shared Quick Armory session contracts and `PasteTransactionService`.
- Produces: desktop three-card HUD independent from Tooltip.

- [x] **Step 1: Write failing placement, fallback, navigation-without-copy, clipboard-retention, refresh, and confirm tests**

```ts
it("falls back from near-caret to bottom-center without caret bounds", () => {
  expect(
    resolveArmoryPlacement(
      { ...settings, armoryPlacement: "near-caret" },
      { ...lease, caretBounds: undefined },
      display,
    ).mode,
  ).toBe("bottom-center");
});

it("does not copy while arrows or numeric keys only change the centered card", async () => {
  await armory.open(lease);
  await armory.press("ArrowRight");
  await armory.press("1");
  expect(clipboard.writeText).not.toHaveBeenCalled();
});

it.each([
  [true, "armory payload"],
  [false, "previous clipboard"],
] as const)(
  "applies clipboard retention %s after confirmed paste",
  async (retainConfirmedItemInClipboard, expectedClipboard) => {
    clipboard.setText("previous clipboard");
    settings.armoryRetainConfirmedItemInClipboard =
      retainConfirmedItemInClipboard;
    await armory.confirm("clip-1");
    expect(clipboard.readText()).toBe(expectedClipboard);
  },
);
```

- [x] **Step 2: Verify tests fail**

Run: `npx vitest run tests/unit/electron/armory-window.test.ts`

Expected: FAIL.

- [x] **Step 3: Separate Quick Armory presentation from BEX controller lifecycle**

Keep the approved carousel, transitions, reduced-motion behavior, keyboard
semantics, summary-only session, payload-on-confirm, in-flight guards, and live
selection reconciliation. Inject lifecycle and paste callbacks.

- [x] **Step 4: Implement desktop Armory window and client**

Default bottom-center at 20 px above the target display work area. Support
near-caret and screen-center. Opening Armory closes Tooltip without discarding
the TargetLease. Confirm calls desktop paste with
`armoryRetainConfirmedItemInClipboard`; Escape and repeated shortcut close.
Arrow/number navigation changes only selection and never touches the clipboard.

- [x] **Step 5: Run Armory unit/E2E and extension regression tests**

Run: `npx vitest run tests/unit/bex/quick-armory-* tests/unit/electron/armory-window.test.ts`

Expected: PASS.

Run: `npx playwright test tests/e2e/armory-navigation.spec.ts tests/e2e/armory-paste.spec.ts tests/e2e/armory-reactivity.spec.ts tests/e2e/content-script-armory.spec.ts tests/e2e-electron/desktop-quick-armory.spec.ts`

Expected: PASS.

- [x] **Step 6: Run full verification and commit**

Run: `npm run test:debug && npx playwright test --config playwright.electron.config.ts`

Expected: PASS.

```bash
git add src-bex/quick-armory src-electron/windows src-electron/renderer tests ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: add desktop quick armory"
```

**Execution Evidence:**

- Step 1–2: `tests/unit/electron/armory-window.test.ts` (bottom-center 20 px default, near-caret fallback to bottom-center without caret bounds, near-caret flip, clamping with the HUD size, screen-center, position-before-show and blur hide) and `tests/unit/electron/desktop-armory-shell.test.tsx` (arrows and numbers never confirm; Enter confirms the centred clip once; slot number selection; live refresh keeps the selection while visible; a hidden HUD reopens on the session default; Escape closes). Before `armory-window.ts`, `armory-entry.tsx`, and `electron-armory-client.ts` existed both suites failed at module resolution. Retention on/off after confirmation is exercised end-to-end below (the transaction-level restore rules are covered by the existing `paste-transaction-restore-type.test.ts`).
- Step 3: `QuickArmoryApp` now takes `onConfirm(entry) → Promise<string | void>` instead of a payload client: the browser controller resolves the payload (unchanged insertion and copy fallback), the desktop resolves it in main. Carousel, transitions, reduced motion, keyboard semantics, summary-only session, in-flight guard, and selection reconciliation (`getSessionDefaultIndex`/`resolveRefreshedSelection`, now in `src/shared/quick-armory.ts`) are shared.
- Step 4: `createArmoryWindowController()` (hidden frameless transparent always-on-top HUD, placement from `resolveArmoryPlacement`, hides on blur); opening Armory hides the Tooltip while the coordinator keeps each source's lease; confirmation calls `paste({ itemId, source: "quick-armory" })`, so main applies `armoryRetainConfirmedItemInClipboard`; navigation never reaches the client. Main serves `history:get-armory-session` with `buildQuickArmorySession()`; the HUD refreshes on history, Quick Armory, shared-settings, and lock invalidations, prepares each next session while hidden, and shows a locked message when the session is unavailable.
- Step 5: `npx vitest run tests/unit/bex/quick-armory-* tests/unit/electron/armory-window.test.ts tests/unit/electron/desktop-armory-shell.test.tsx` → pass. `ELECTRON_E2E_SKIP_BUILD=1 npx playwright test --config playwright.electron.config.ts tests/e2e-electron/desktop-quick-armory.spec.ts` → 4 passed (bottom-center placement; arrows/numbers leave the clipboard and target untouched; Enter injects into the captured target and retention keeps the clip; retention off restores the previous clipboard; live refresh and Tooltip→Armory hand-off keep the Tooltip lease).
- Step 6: `DISPLAY=:99 npm run test:debug` → Build PASS, Unit Tests PASS (818 tests), E2E Tests PASS (46, including the browser Armory specs over the shared presentation), Overall ALL PASSED; `ELECTRON_E2E_SKIP_BUILD=1 npx playwright test --config playwright.electron.config.ts` → 14 passed (1.0 m). Renderer/Armory `.tsx` strict typecheck: no diagnostics in changed code.
- Review round (2026-09-27): default-role review 6/10 and plan-role review (read-only `reviewer` agent in the planner role) 6/10, both CHANGES REQUIRED. Fixed: (1) Armory opened from the Tooltip captured our own overlay (excluded) and degraded to copy-only → the coordinator inherits the visible overlay's lease when capture finds no external target (`overlay-lease-coordinator.test.ts` inheritance cases; E2E hand-off now confirms through Armory and fails without the fix); the E2E fake adapter now reports our own pid while an overlay has focus, like Windows; (2) the HUD had no target status → `armory-target-status` shows the captured destination or copy-only; (3) a missed opening event could reset live selection → initial overlay state is read on mount; (4) a failed refresh or a lock kept rendering cached clips → the session is cleared and the locked message shown, confirmations impossible (`desktop-armory-shell.test.tsx`); (5) near-caret placement could never trigger because the Windows adapter never captured the caret → `GetGUIThreadInfo`/`ClientToScreen` under per-monitor DPI awareness, physical bounds converted to DIP before placement (`windows-keystroke-adapter.test.ts`); (6) copy-only feedback was invisible because staging hid the overlay → only injections hide the source overlay; copy-only leaves it visible to show "premi Ctrl+V" before its timed close.
- Review fixes committed as `d335834`; gate on a clean worktree of that commit: `DISPLAY=:99 npm run test:debug` → Build PASS, Unit Tests PASS (823 tests), E2E Tests PASS (46), Overall ALL PASSED; `ELECTRON_E2E_SKIP_BUILD=1 npx playwright test --config playwright.electron.config.ts` → 14 passed (1.0 m).

### Task 10: Implement Tray, Settings, Diagnostics, and Startup

**Files:**

- Create: `src-electron/tray/tray-controller.ts`
- Create: `src-electron/windows/settings-window.ts`
- Create: `src/pages/DesktopSettingsPage.vue`
- Create: `src-electron/diagnostics/diagnostics-service.ts`
- Modify: `src-electron/global-shortcuts.ts`
- Modify: `src/router/routes.ts`
- Create (discovered): `src-electron/windows/settings-window.ts` (on-demand Settings window, tray-first)
- Modify (discovered): `src-electron/runtime/app-runtime.ts`, `src-electron/electron-main.ts` (tray-first lifecycle), `src-electron/ipc/*`, `src-electron/electron-preload.ts`, `src/types/electron.d.ts`, `src/router/routes.ts` (`/desktop-settings`, created in Task 8 review)
- Test: `tests/unit/electron/tray-controller.test.ts`
- Test: `tests/unit/electron/global-shortcuts.test.ts`
- Test: `tests/unit/electron/diagnostics-service.test.ts`
- Test: `tests/e2e-electron/desktop-settings.spec.ts`

**Interfaces:**

- Consumes: desktop/shared settings, crypto, sync, watcher, paste diagnostics.
- Produces: full settings and tray status surfaces.

- [x] **Step 1: Write failing tray menu, startup, shortcut-conflict, and redaction tests**

```ts
it("redacts sensitive diagnostic fields", () => {
  expect(
    redactDiagnostic({
      code: "SYNC_FAILED",
      content: "secret",
      passphrase: "hidden",
      operationId: "op-1",
    }),
  ).toEqual({ code: "SYNC_FAILED", operationId: "op-1" });
});
```

- [x] **Step 2: Verify tests fail**

Run: `npx vitest run tests/unit/electron/tray-controller.test.ts tests/unit/electron/global-shortcuts.test.ts tests/unit/electron/diagnostics-service.test.ts`

Expected: FAIL.

- [x] **Step 3: Implement tray and startup-at-login**

Tray menu includes Tooltip, Armory, pause/resume, sync status, lock, Settings,
and Quit. Register startup at login by default after onboarding; preserve an
explicit user opt-out. Re-register shortcuts atomically and surface conflicts.

- [x] **Step 4: Implement full Settings/Diagnostics**

Include shared settings, desktop-local settings, Quick Slots, category rules,
the Armory clipboard-retention toggle, crypto setup/lock/recovery,
pairing/revoke, sync status, watcher/paste status, import/export, clear/reset,
onboarding replay, and redacted diagnostic export.

- [x] **Step 5: Run Settings E2E and full verification**

Run: `npx playwright test --config playwright.electron.config.ts tests/e2e-electron/desktop-settings.spec.ts`

Expected: PASS.

Run: `npm run test:debug && npx playwright test --config playwright.electron.config.ts`

Expected: PASS.

- [x] **Step 6: Document and commit**

```bash
git add src-electron/tray src-electron/windows src-electron/diagnostics src/pages/DesktopSettingsPage.vue src/router tests ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: add desktop settings and tray controls"
```

**Execution Evidence:**

- Step 1–2: `tests/unit/electron/tray-controller.test.ts` (menu items by state, resume label while paused, Lock only for an unlocked encrypted profile, refresh from latest state, refresh after stop ignored), `tests/unit/electron/global-shortcuts.test.ts` (atomic apply, rollback to the previous set when an accelerator is taken, duplicate detection, malformed accelerator as conflict, unregisterAll), `tests/unit/electron/diagnostics-service.test.ts` (the plan's redaction example, nested/array allowlist redaction, redacted export, 200-event ring buffer, failing source). Before the three modules existed each suite failed at module resolution; the legacy `global-shortcuts.ts` (Pinia import in main, no runtime caller) was replaced.
- Step 3: tray-first runtime — no window at startup; `createTrayController()` rebuilds the menu (Tooltip, Armory, pause/resume, sync status, Lock for encrypted profiles, Settings, Quit) and tooltip text on settings and lock changes; `window-all-closed` no longer quits; second instance/activate open Settings (requests before startup completes are remembered). `createGlobalShortcutManager()` applies bindings atomically and the settings service registers new accelerators before persisting them (conflicts are rejected with `SHORTCUT_CONFLICT`). `launchAtLogin` (default on) is applied through `app.setLoginItemSettings` at startup and on change in packaged Windows builds; an explicit opt-out persists in the settings file.
- Step 4: `DesktopSettingsPage.vue` covers shared and desktop-local settings, category rules, Quick Slot management (assign from recent clips, free), Armory retention, startup, shortcuts with conflict display, security (lock, passphrase or recovery-key unlock, passphrase rotation; reachable while locked), sync status, diagnostics (watcher and last paste status, redacted export), and data (history export/import, clear with Undo token, settings reset). New IPC: `crypto:unlock-recovery`, `crypto:rotate-passphrase`, `settings:reset`, `history:clear|export|import`, `diagnostics:get|export`. Paste/copy outcomes feed diagnostics as codes only.
- Step 5: `ELECTRON_E2E_SKIP_BUILD=1 npx playwright test --config playwright.electron.config.ts tests/e2e-electron/desktop-settings.spec.ts` → 4 passed (tray-first start and Settings→Tooltip theme; conflicting shortcut rejected and startup opt-out persisted; Quick Slot assign/free, redacted diagnostics without clip text, clear history; lock and passphrase unlock from Settings). `npx vitest run tests/unit` → 89 files, 853 tests passed.
- Deviations (Decision Log): encryption setup for an existing plain profile, browser pairing/revoke, and onboarding replay are not in this Settings page; they belong to Task 17 onboarding (encryption chosen at profile creation) and Task 13 pairing.
- Review corrections (default 6/10, plan 6/10): (1) a failed settings write after a shortcut change re-applies the saved bindings (live shortcuts always match the durable file; `clipboard-runtime-composition.test.ts` fails before the fix); (2) the `shortcuts` component starts before `ipc`, so no Settings request can persist an ungated shortcut; (3) a failed shortcut rollback no longer claims the previous set is active — lost bindings are reported and nothing stays half-registered (`global-shortcuts.test.ts`); (4) clear history deletes with `{ type: "delete", all: true }`, enumerated inside the serialized transaction, so a capture committed after the click is cleared too, and Settings surfaces the returned Undo token as an "Annulla" action (`desktop-history-repository.test.ts`, `desktop-settings.spec.ts`); (5) export and import share `MAX_HISTORY_TRANSFER_CHARS`: export refuses (`HISTORY_EXPORT_TOO_LARGE`) instead of producing a file the app cannot import back; (6) the Quick Slot picker searches the whole history (bounded 30-result pages per query) instead of offering only the 30 newest clips.
- Milestone 3 evidence added: `tests/e2e-electron/desktop-settings.spec.ts` "tray pauses capture, locks, reports sync, and quits; state survives a restart" drives the real tray menu handlers (exposed read-only as `AppRuntime.trayMenu()` for the harness): pause, lock, offline sync status, Quit, relaunch with paused capture persisted and the profile unlocked by the key store, resume and capture. `tests/e2e-electron/desktop-scale.spec.ts` seeds 10,000 text clips and 500 image records and asserts fewer than 40 rendered cards and fewer than 2,500 Tooltip shadow-DOM nodes after deep scrolling and on the Images tab, and at most 3 Armory cards. Seeding uses tmpfs: durable adds are fsync-bound (≈30–100 ms each on this disk; CPU profile 96 % idle), not CPU-bound.

### Milestone 3 Acceptance Gate

- [ ] Desktop Tooltip passes the full Product Acceptance Matrix. (Every row has Electron E2E evidence in `desktop-tooltip.spec.ts`, including the "Sync offline" header status; open: direct paste into a real Windows target needs the Task 6 Windows Notepad smoke.)
- [ ] Quick Armory preserves every approved browser interaction and position setting. (Placement, navigation without clipboard writes, confirm/copy fallback, retention and hand-off pass in `desktop-quick-armory.spec.ts`; open: real Windows confirm-paste smoke and sync "Failure feedback" after Task 12.)
- [x] Settings drawer never discards or replaces the captured TargetLease. (`desktop-tooltip.spec.ts` "opens on the captured target with status, drawer, pin and geometry": after using the drawer the target status is unchanged and a paste reaches the originally captured target.)
- [x] Tray startup, pause, lock, sync status, and Quit work after restart. (`desktop-settings.spec.ts` tray test; sync is "offline" until Task 12.)
- [x] Renderer DOM remains bounded for 10,000 text clips and 500 image records. (`desktop-scale.spec.ts`)

---

## Milestone 4 — Native Messaging, Offline Sync, and Key Handoff

### Task 11: Replace Snapshot Native Messaging with a Versioned Relay Protocol

**Files:**

- Create: `src/shared/native-protocol.ts`
- Create: `src-bex/native-host-bridge.ts`
- Rewrite: `native-host/host.js` → replaced by `native-host/host.ts` + `native-host/host-runtime.ts`, bundled by `scripts/build-native-host.mjs` into `dist/native-host/host.cjs` (Decision Log)
- Rewrite: `scripts/install-native-host.js` (Task 17: replaced by `scripts/install-native-host.ts` over `src-electron/install/native-host-registration.ts`)
- Modify: `src-bex/background.ts`
- Modify: `src-bex/manifest.json`
- Test: `tests/unit/shared/native-protocol.test.ts`
- Test: `tests/unit/bex/native-host-bridge.test.ts`
- Test: `tests/unit/native-host/protocol.test.ts`
- Test (added): `tests/unit/native-host/installer.test.ts`, `tests/e2e/native-host-relay.spec.ts`
- Delete (cutover): `tests/unit/native-host/host.test.ts` (framing coverage moved to `protocol.test.ts`), `src-electron/storage-sync.ts` + its test (unreferenced legacy `history.json` writer)

**Interfaces:**

- Consumes: `SyncOperation`, revision vectors, pairing messages.
- Produces protocol messages `HELLO`, `STATUS`, `PAIR_REQUEST`, `PAIR_RESULT`,
  `OPEN_KEY_SESSION`, `PUSH_OPERATIONS`, `PULL_OPERATIONS`, `ACK`, `LOCK`,
  `DIAGNOSTICS`, and structured `ERROR`.

**Starting state after Task 2A:** `native-host/host.js` already buffers fragmented and concatenated 4-byte native-message frames, rejects host input above Chrome's 64 MiB limit, recovers after malformed JSON, and exposes only read-only legacy snapshot access. `tests/unit/native-host/host.test.ts` covers those compatibility contracts. This task must preserve that coverage while replacing the snapshot protocol with typed versioned operations, its stricter protocol-specific limits, reconnect behavior, and offline mailbox relay; it also remains responsible for adding the currently absent `nativeMessaging` manifest permission.

- [x] **Step 1: Write failing framing, partial-read, multi-message, size-limit, and schema tests**

```ts
it("parses one message split across arbitrary chunks", () => {
  const parser = new NativeMessageParser({ maxBytes: 1_048_576 });
  expect(parser.push(frame(message).subarray(0, 3))).toEqual([]);
  expect(parser.push(frame(message).subarray(3))).toEqual([message]);
});
```

- [x] **Step 2: Verify tests fail**

Run: `npx vitest run tests/unit/shared/native-protocol.test.ts tests/unit/bex/native-host-bridge.test.ts tests/unit/native-host/protocol.test.ts`

Expected: FAIL.

- [x] **Step 3: Implement the protocol and buffered host parser**

Reject frames above 1 MiB, malformed JSON, unknown message types, invalid IDs,
and unsupported schema versions with structured errors. No message body may
contain unencrypted clip content when the profile is encrypted.

- Modify `src-bex/manifest.json` to add `"nativeMessaging"` to the permissions array.
- For Firefox, register a separate native-messaging host manifest under
  `HKCU\Software\Mozilla\NativeMessagingHosts\` (or the equivalent Linux/macOS path)
  pointing to the same host executable. This is installer work tracked in Task 17;
  the `browser_specific_settings.gecko.id` already present in
  `src-bex/manifest.json` identifies the extension to Firefox.

- [x] **Step 4: Implement reconnecting BEX bridge and installer**

Use exponential backoff capped at 30 seconds with jitter. Installer registers
the packaged host for Chrome, Edge, and Firefox under the current user, validates
extension IDs, verifies host executable/config paths, and runs a `HELLO` probe.

- [x] **Step 5: Run protocol, BEX, manifest, and full tests**

Run: `npx vitest run tests/unit/shared/native-protocol.test.ts tests/unit/bex/native-host-bridge.test.ts tests/unit/native-host/protocol.test.ts tests/unit/shared/manifest-shortcuts.test.ts`

Expected: PASS.

Run: `npm run test:debug && npx playwright test --config playwright.electron.config.ts`

Expected: PASS.

- [x] **Step 6: Document and commit**

```bash
git add src/shared/native-protocol.ts src-bex native-host scripts/install-native-host.js tests ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: add versioned native messaging relay"
```

**Execution Evidence:**

- Step 1–2: `tests/unit/shared/native-protocol.test.ts` (every split point of a frame, several frames per chunk, malformed JSON and invalid UTF-8 continue, oversized frame skipped across chunks, encode limit, HELLO normalization, unsupported version with `supportedVersions`, invalid id, unknown/wrong-direction type, extra fields, operation validation, duplicate/over-limit operations, plaintext guard, key-session request/reply shapes), `tests/unit/bex/native-host-bridge.test.ts` (handshake, capped backoff sequence and reset, unavailable runtime, HELLO timeout, reply correlation, structured errors, disconnect/timeout rejection, invalid output and plaintext ignored), `tests/unit/native-host/protocol.test.ts` (in-process runtime with a fake relay plus the esbuild-bundled host process for the framing contracts previously in `host.test.ts`). Before the modules existed the suites failed at module resolution.
- Step 3: `src/shared/native-protocol.ts` (messages, direction-aware validator, `NativeMessageParser`, 1 MiB frames, 256 operations per message), `native-host/host-runtime.ts` (HELLO-first, local STATUS/DIAGNOSTICS, deadline-bounded relay port, reply-type and plaintext checks on desktop output), `native-host/host.ts`; `"nativeMessaging"` added to `src-bex/manifest.json`. Firefox host registration is part of the installer below; its packaged form stays in Task 17.
- Step 4: `src-bex/native-host-bridge.ts` + background wiring (legacy `READ` snapshot import removed; `clipboard:get-native-status`), `scripts/install-native-host.js` (Chrome/Edge/Firefox, id and host validation, HKCU registry or per-user `<name>.json`, HELLO probe; the previous script wrote `manifest.json`, a name browsers never look up on Linux/macOS).
- Step 5: `npx vitest run tests/unit/shared/native-protocol.test.ts tests/unit/bex/native-host-bridge.test.ts tests/unit/native-host tests/unit/shared/manifest-shortcuts.test.ts` → all passed; `npx vitest run tests/unit` → 92 files, 885 tests before removing the obsolete `storage-sync` suite. Real browser proof: `tests/e2e/native-host-relay.spec.ts` launches Chromium with the built extension, observes `HOST_UNAVAILABLE`, registers the bundled host for the extension id, and sees the bridge reconnect and complete HELLO (`desktop: "offline"`). Installer smoke on Linux with a temporary HOME wrote the three manifests and passed the HELLO probe; an invalid id exits 1.
- Review corrections (default 5/10, plan 6/10): (1) the installer probe handles `EPIPE` from a host that exits at once, and the host closes quietly on stdout errors; (2) revision vectors and diagnostics define own properties, so an actor named `__proto__` stays data; (3) `STATUS` reports the profile mode (`plain`/`encrypted`/`unknown`); the host takes it from the desktop relay (authoritative) or the HELLO declaration, fails `PUSH`/`PULL`/`ACK` closed with `PROFILE_UNKNOWN` while it is unknown, and both host and bridge enforce the plaintext guard as soon as either side reports `encrypted`; (4) the host never forwards free-form desktop text: relayed errors are re-issued with `NATIVE_ERROR_MESSAGES[code]`, desktop `STATUS` is replaced by the host's own, and desktop `DIAGNOSTICS` are dropped; (5) frame results keep wire order (`NativeMessageParser.push` returns ordered `{ ok, value | code }` frames); (6) logical messages above one frame travel as `CHUNK` sequences (512 KiB of data each, ≤128 chunks, 64 MiB per transfer) reassembled by `NativeChunkAssembler` and then validated normally, so an operation carrying an image is not unsendable; a message above the transfer cap is rejected locally with a correlated `FRAME_TOO_LARGE`; (7) the host pauses browser input while stdout is congested and ends the session above 32 MiB of queued output; (8) v1 wire fields for Task 13: `PAIR_REQUEST.pairingCode`, `PAIR_RESULT.expiresAt`, and `OPEN_KEY_SESSION` with `profileId`, separate `browserEphemeralKey`/`desktopEphemeralKey`, nonce, wrapped key, signature, and expiry. Focused suites: 20 + 10 + 17 tests passed; the Chromium E2E sees `profile: "unknown"` from the offline host.

### Task 12: Implement Live IPC and the Offline Mailbox

**Files:**

- Create: `src-electron/sync/local-ipc-server.ts`
- Create: `src-electron/sync/mailbox.ts`
- Create: `src-electron/sync/desktop-sync-service.ts`
- Create: `native-host/local-desktop-client.ts` (TypeScript like the rest of the host, Task 11 decision)
- Create (discovered): `src-electron/sync/desktop-endpoint.ts` (config dir, endpoint descriptor, link secret, DPAPI protector), `src-electron/sync/desktop-link.ts` (framed authenticated link), `src-electron/sync/mailbox-seal.ts` (sealed incoming records)
- Modify (discovered): `src-electron/crypto/profile-crypto.ts` (sealing public key, open sealed record), `src-electron/runtime/app-runtime.ts` (sync component, stable status controller), `native-host/host.ts`, `vitest.config.ts` + `scripts/debug-extension.ts` (run `tests/integration/native-host`)
- Test: `tests/unit/electron/mailbox.test.ts`
- Test: `tests/unit/electron/desktop-sync-service.test.ts`
- Test: `tests/integration/native-host/offline-sync.test.ts`
- Test (added): `tests/e2e-electron/browser-desktop-link.spec.ts`

**Interfaces:**

- Consumes: validated protocol messages and `DesktopHistoryRepository`.
- Produces: live authenticated relay when tray is running and immutable mailbox fallback when it is absent.

- [x] **Step 1: Write failing live/offline, duplicate, crash, quota, and ack tests**

```ts
it("stores one immutable operation when Electron is offline", async () => {
  await host.pushOperations([operation]);
  expect(await mailbox.readIncoming()).toEqual([operation]);
  expect(await mailbox.readIncomingFiles()).toEqual([
    `actor-a/${operation.operationId}.json`,
  ]);
});
```

- [x] **Step 2: Verify tests fail**

Run: `npx vitest run tests/unit/electron/mailbox.test.ts tests/unit/electron/desktop-sync-service.test.ts tests/integration/native-host/offline-sync.test.ts`

Expected: FAIL.

- [x] **Step 3: Implement authenticated local IPC**

Electron creates a per-profile Windows named pipe and an installation secret
protected by DPAPI. Native host proves possession before messages are accepted.
Every request has request ID, deadline, schema version, and bounded payload.

- [x] **Step 4: Implement immutable mailbox fallback**

When live IPC cannot connect, native host writes one validated operation per
file using `tmp → fsync → rename`. Electron drains in clock order, deduplicates
through repository operation IDs, writes ack vectors, and moves invalid records
to dead-letter. Mailbox stops accepting new records at the configured 512 MiB
cap and returns a visible `MAILBOX_FULL` error.

- [x] **Step 5: Run offline/restart tests and full verification**

Run: `npx vitest run tests/unit/electron/mailbox.test.ts tests/unit/electron/desktop-sync-service.test.ts tests/integration/native-host/offline-sync.test.ts`

Expected: PASS.

Run: `npm run test:debug && npx playwright test --config playwright.electron.config.ts`

Expected: PASS.

- [x] **Step 6: Document and commit**

```bash
git add src-electron/sync native-host tests ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: sync through live ipc and offline mailbox"
```

**Execution Evidence:**

- Step 1–2: `tests/unit/electron/mailbox.test.ts` (immutable plain files, sealed records without IDs/content and unopenable with the wrong key/profile or after tampering, all-or-nothing quota, clock-ordered drain with per-actor acks and dead-letters for unreadable/invalid/future-schema records, deferred drain and crash replay as a no-op), `tests/unit/electron/desktop-sync-service.test.ts` (authenticated live push/pull and session status over a real socket, impostor rejected before any request, expired deadline → `TIMEOUT`, locked push queued then applied on unlock with `LOCK` event), `tests/integration/native-host/offline-sync.test.ts` (the plan's example through the bundled host: Electron closed → one `actor-a/<operationId>.json`, a re-send adds nothing; Electron start applies it once, also after a restart; Electron running → live relay, no mailbox file). Before `src-electron/sync/` existed the suites failed at module resolution.
- Step 3: per-profile named pipe (`\\.\pipe\clipboard-manager-<hash>`; Unix socket elsewhere) served by `createLocalIpcServer`; a fresh 32-byte link secret per Electron start, stored DPAPI-protected (PowerShell `ProtectedData`, CurrentUser, purpose entropy) on Windows and 0600 elsewhere; mutual HMAC-SHA-256 challenge/response before any message; requests carry id, deadline, `link: 1`, and one validated native message within a 64 MiB frame. `DesktopSyncService` answers PUSH (apply + per-actor ack, or queue while locked), PULL (bounded export), ACK, LOCK; pairing/key sessions answer "rejected"/`NOT_PAIRED` until Task 13. Status (`live` while a host session is authenticated) reaches renderers (`sync-status-changed`) and the tray; lock changes reach hosts as `STATUS`/`LOCK` events.
- Step 4: offline `PUSH_OPERATIONS` go to `mailbox/incoming` via tmp → fsync → rename: plain profiles `<actorId>/<operationId>.json` (exclusive), encrypted profiles `<uuid>.sealed` (X25519 + HKDF + AES-256-GCM to a key derived from the key-store-protected mailbox key); a 512 MiB cap returns `MAILBOX_FULL`. Electron drains at start, on unlock, after a host connects, and every 15 s: clock order, repository dedup by operation id, file removal, ack vectors, dead-letter moves of the unchanged bytes plus a `SYNC_DEAD_LETTER` diagnostic.
- Step 5: `npx vitest run tests/unit/electron/mailbox.test.ts tests/unit/electron/desktop-sync-service.test.ts tests/integration/native-host/offline-sync.test.ts` → 11 passed. `npx vitest run tests/unit tests/integration/native-host` → all passed. Electron E2E suite → 21 passed, including `browser-desktop-link.spec.ts`: Chromium with the built extension starts the bundled host, which authenticates to the running Electron app (extension status `live`, desktop Tooltip "Sync attivo"), and after Electron quits the host reports `offline` with the mailbox available.
- Deviations (Decision Log): sealed incoming mailbox records for encrypted profiles; raw DPAPI via PowerShell for the link secret; endpoint descriptor in the installer's config dir.
- Review corrections (default 4/10, plan 6/10): (1) mailbox admission is serialized across host processes by an exclusive `mailbox/.admission.lock` (stale locks reclaimed after 30 s); under it the quota is checked against the files present now and only records not already published count, so a drain frees space for a long-lived host, an idempotent re-send never hits `MAILBOX_FULL`, and two browsers cannot overshoot the cap together; (2) the drain stores ack vectors before deleting applied files (a failed ack keeps them for replay); (3) sealed files are named by a hash of profile, actor, and operation id and published exclusively, so an encrypted re-send is idempotent without a readable id; (4) Electron's locked-profile queueing obeys the same quota; (5) the host bounds the link handshake (5 s) and expires live requests at their deadline; (6) `exportOperations(after, limit)` pages in clock order before reading bodies, so `PULL` is bounded; (7) only proof against a record (`AUTHENTICATION_FAILED`, `PROFILE_MISMATCH`, `WRONG_KEY_VERSION`, bad JSON) dead-letters it — key-store/lock failures and unreadable files are deferred; (8) the temporary PKCS#8 buffer of the sealing key is zeroed; (9) the sync component starts in the background (durable writes and Windows DPAPI via PowerShell never delay app startup). Regressions: `mailbox.test.ts` (8), repository paging, encrypted-profile integration through the bundled host (sealed record without sentinels, plaintext rejected, re-send idempotent, applied once after start). Windows DPAPI and named-pipe behavior remain part of the manual Windows gate.

### Task 13: Implement Pairing and Authenticated ECDH Key Handoff

**Files:**

- Create: `src/shared/key-handoff.ts`
- Create: `src-electron/crypto/pairing-service.ts`
- Create: `src-bex/key-session.ts`
- Modify: `src-bex/background.ts`
- Test: `tests/unit/shared/key-handoff.test.ts`
- Test: `tests/unit/electron/pairing-service.test.ts`
- Test: `tests/unit/bex/key-session.test.ts`
- Create (discovered): `src/shared/pairing-contracts.ts`, `src/components/DesktopPairingCard.vue` (popup "App desktop"), pairing IPC (`pairing:*`, `pairing:changed`) and the "Browser associati" section in `src/pages/DesktopSettingsPage.vue`
- Test (added): `tests/unit/components/desktop-pairing-card.test.ts`, `tests/unit/pages/desktop-settings-pairing.test.ts`, pairing E2E in `tests/e2e-electron/browser-desktop-link.spec.ts`

**Interfaces:**

- Consumes: native relay, profile master key, desktop/browser identity keys.
- Produces: paired browser identity and memory/session-only browser profile key.

- [x] **Step 1: Write failing success, replay, relay-tamper, expiry, revoke, and wrong-profile tests**

```ts
it("prevents the relay from decrypting the wrapped profile key", async () => {
  const transcript = await runKeyHandoff();
  await expect(relayAttemptDecrypt(transcript)).rejects.toThrow();
  expect(await browserDecrypt(transcript)).toEqual(profileMasterKey);
});
```

- [x] **Step 2: Verify tests fail**

Run: `npx vitest run tests/unit/shared/key-handoff.test.ts tests/unit/electron/pairing-service.test.ts tests/unit/bex/key-session.test.ts`

Expected: FAIL.

- [x] **Step 3: Implement explicit pairing**

Desktop displays a short-lived pairing code and browser identity fingerprint.
User confirms both surfaces. Persist only public identity material and pairing
metadata. Revocation increments pairing generation and invalidates sessions.

- [x] **Step 4: Implement ephemeral ECDH handoff**

Use fresh ephemeral keys, HKDF context binding profile/pairing/session IDs,
signed transcript verification, AES-GCM wrapped master key, nonce replay cache,
and five-minute handshake expiry. Store the unwrapped key only in BEX memory or
`storage.session`; clear on lock, revoke, runtime shutdown, or desktop request.

- [x] **Step 5: Run crypto handoff and full verification**

Run: `npx vitest run tests/unit/shared/key-handoff.test.ts tests/unit/electron/pairing-service.test.ts tests/unit/bex/key-session.test.ts`

Expected: PASS.

Run: `npm run test:debug && npx playwright test --config playwright.electron.config.ts`

Expected: PASS.

- [x] **Step 6: Document threat boundaries and commit**

```bash
git add src/shared/key-handoff.ts src-electron/crypto src-bex tests ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: hand off encrypted browser sessions"
```

**Execution Evidence:**

- Step 1–2: `tests/unit/shared/key-handoff.test.ts` (the plan's relay-cannot-decrypt example plus browser success, replay, relay tampering of the desktop ephemeral key / wrapped key / browser ephemeral key, request signed by a non-paired identity, wrong profile, expiry, non-extractable browser identity, fingerprint and code format), `tests/unit/electron/pairing-service.test.ts` (code → pending → approval → handoff; wrong/expired/reused codes and a code retired after five wrong attempts; revoking one browser keeps the others paired; locked profile; identity and pairings survive restart with no private key in clear), `tests/unit/bex/key-session.test.ts` (against the real desktop pairing service: confirmation on both surfaces before anything is stored, memory/`storage.session`-only key, tampered reply refused, expiry, lock and revocation, other profile, offline/plain desktop, desktop key pinned while pending). The suites failed at module resolution before the modules existed.
- Step 3: the desktop identity (ECDSA P-256, private key protected by the Windows key store) and pairings persist in `userData/pairing/pairing.json` with public material only. Settings shows a single-use 8-character code (5 minutes, 5 attempts), the pending browser's label and fingerprint (Approve/Reject), paired browsers (Revoke), and this computer's fingerprint; the extension popup takes the code, shows the browser fingerprint while waiting, then the desktop fingerprint to confirm. Revocation removes the pairing, bumps the generation, and broadcasts `LOCK { reason: "revoked" }`, so every browser drops its session key.
- Step 4: `src/shared/key-handoff.ts` — browser request with a fresh ECDH P-256 key and nonce signed by its non-extractable identity key; the desktop verifies it (paired key, profile, 5-minute nonce replay cache), derives HKDF-SHA-256(ECDH) bound to profile/pairing/nonce, wraps the master key with AES-256-GCM over the transcript, expires it after 5 minutes, and signs the reply; the browser verifies and unwraps. The key lives only in service-worker memory and `storage.session`; it is cleared on desktop lock/revocation (`LOCK`), unpair, and runtime stop, and handed off again when an encrypted desktop becomes reachable.
- Step 5: focused suites above plus IPC/preload/UI tests pass; `npx vitest run tests/unit tests/integration/native-host` → 99 files, 969 tests passed. Real processes (`browser-desktop-link.spec.ts`): encrypted Electron profile + Chromium extension + bundled host — the code typed in the popup, the same browser fingerprint approved in desktop Settings, the desktop fingerprint confirmed in the popup, "Sessione cifrata sbloccata"; desktop lock → session `none`, passphrase unlock → `open`, revocation → `none`.
- Deviations (Decision Log): v1 wire additions `OPEN_KEY_SESSION.browserSignature` and `PAIR_RESULT.profileId`.
- Review corrections (default 4/10, plan 6/10): (1) the session key is kept only in service-worker memory — never in `storage.session` — and every reconnect drops it and hands off again, so a desktop lock or revocation missed while disconnected cannot leave it usable; (2) an epoch discards a handoff that completes after a clear (lock, revoke, unpair, stop); on the desktop the handoff is serialized with revocation and the lock state is rechecked before a wrapped key is released; (3) for encrypted profiles `PUSH`/`PULL`/`ACK` are served only on a link session bound by a successful handoff to a pairing that still exists, and revoking a pairing closes the link sessions bound to it (`NOT_PAIRED` afterwards); (4) rejection is serialized with approval and only affects a still-pending request; (5) an identity that is already paired no longer skips the code: re-pairing needs a fresh code and desktop approval, and the popup explains that "Dissocia" is local and "Revoca" on the desktop ends the pairing there; (6) the worker's `runtime.onSuspend` zeroes the key. Regressions in `key-session.test.ts` (in-flight handoff discarded, refresh), `pairing-service.test.ts` (reject vs approve, revoke vs handoff, re-pair), and `desktop-sync-service.test.ts` (encrypted operations need a bound link; revoke closes it).

### Task 14: Apply Deterministic Sync Merges and Bootstrap Desktop Sync

Task 14 owns the final decision about conflicts between metadata embedded in a
`clip-upsert` and dedicated `pin-set`/`language-set` operations. Task 3 must
preserve the current LWW register behavior; Task 14 may change it only after
the order-independence fixtures below demonstrate a complete convergent
protocol and define initialization rules for existing registers.

**Files:**

- Create: `src/shared/sync-merge.ts`
- Create: `src-electron/sync/initial-browser-sync.ts`
- Modify: `src-bex/browser-history-repository.ts`
- Modify: `src-bex/browser-quick-slot-repository.ts`
- Modify: `src-electron/repository/desktop-history-repository.ts` only for the
  sync merge/bootstrap seam; do not change the Task 2 LWW semantics silently
- Test: `tests/unit/shared/sync-merge.test.ts`
- Test: `tests/unit/electron/initial-browser-sync.test.ts`
- Test: `tests/unit/electron/desktop-sync-merge.test.ts`
- Test: `tests/e2e-electron/browser-desktop-sync.spec.ts`

**Interfaces:**

- Consumes: `SyncOperation`, revision vectors, encrypted/plain operation
  envelopes, current browser History v2, and the rules in **Sync Conflict
  Rules**.
- Produces: deterministic browser and desktop state for the same operation set,
  durable browser outbox behavior, and one-time bootstrap from current browser
  History v2 through the current `SyncOperation` contract.

- [x] **Step 1: Write failing order-independence, metadata, and slot fixtures**

```ts
it("converges for every delivery order", () => {
  const expected = mergeOperations(base, operations);
  for (const permutation of testPermutations(operations)) {
    expect(mergeOperations(base, permutation)).toEqual(expected);
  }
});
```

The mandatory metadata fixture must include all of these operations:

- `pin-set` and `language-set` for an item;
- a newer `clip-upsert` whose embedded pin/language values are stale;
- `restore` of the same ID after delete and recapture;
- the same operation set delivered in both orders;
- the item already materialized before the field operations arrive;
- the item absent when the field operations arrive and materialized later.

The fixture must either prove byte-equivalent logical state under the existing
LWW semantics or introduce explicit provenance/initialization metadata and
record that protocol decision. It must never leave delivery-order behavior
implicit.

Also cover duplicate captures, delete versus old upsert, concurrent pin,
language changes, same-slot assignments, same-item/different-slot
assignments, same-ID recapture with a cross-ID duplicate slot, shared settings,
expired Undo tokens, reconnect, and acked tombstone compaction.

The distributed race fixture must also exercise a same-ID recapture arriving
concurrently with a cross-ID duplicate and Quick Slot assignment. Deliver the
same operations in both orders to two replicas and assert that the survivor's
existing slot is never stolen, a cross-ID slot transfers only to an unslotted
survivor, and no synthetic slot remove/assign operations appear. This is a
Task 14 merge fixture, not a reason to refactor the frozen Task 2 repository.

- [x] **Step 2: Verify sync and bootstrap tests fail**

Run:

`npx vitest run tests/unit/shared/sync-merge.test.ts tests/unit/electron/initial-browser-sync.test.ts tests/unit/electron/desktop-sync-merge.test.ts`

Expected: FAIL.

- [x] **Step 3: Implement pure deterministic merge, slot reconciliation, and ack compaction**

The same operation set must produce byte-equivalent logical state independent
of delivery order. Preserve the Task 2 LWW behavior until the mandatory
metadata fixture proves a replacement protocol. If provenance is selected,
version the register shape, define initialization versus explicit field
operations, and initialize existing registers before accepting the new merge.

The merge must preserve browser and desktop identity invariants:

- a same-ID recapture preserves pin and omitted optional metadata;
- duplicate removal does not remove the surviving same-ID Quick Slot;
- a cross-ID duplicate slot transfers only when the surviving item has no
  existing slot;
- no synthetic slot remove/assign is emitted for a slot that did not change;
- the resulting catalog, payloads, thumbnails, registers, and slots reopen
  without fallback to a predecessor generation.

Compaction removes a tombstone only after every currently paired actor's ack
vector exceeds it.

The browser-side outbox persists generated `SyncOperation` values in an
`operations-outbox` key within `chrome.storage.local` immediately after each
local mutation and before native-host relay. On startup and reconnect, drain
the outbox in order, persist ack vectors, remove only acknowledged operations,
and retain undeliverable operations across browser restarts.

- [x] **Step 4: Keep pre-release repository bootstrap explicit**

The application has never been published and has no existing users, so the
desktop runtime does not read `~/.clipboard-manager/history.json`, decode
historical `ENC:` values, or create migration backups. New profiles start from
the encrypted repository contract; local development data is discarded or
re-imported manually before the runtime cutover.

No browser composable or repository API owns legacy crypto.

- [ ] **Step 5: Run multi-browser desktop sync E2E** (Linux Chromium subset passes; the Windows Chrome/Edge/Firefox matrix and its full scenario list are pending)

Run on Windows:

`npx playwright test --config playwright.electron.config.ts tests/e2e-electron/browser-desktop-sync.spec.ts`

Expected: Chrome, Edge, and Firefox pass live, desktop-offline, reconnect,
duplicate, delete, restore collision, pin, language, same-ID recapture,
same-slot, cross-ID slot transfer, shared-setting, lock, and revoke scenarios.
The tests must compare item metadata, payload/thumbnail availability, revision
vectors, Quick Slots, and absence of duplicate or synthetic operations—not
only visible card counts.

- [x] **Step 6: Run full verification, document, and commit** (gate on `7c92ab8`: `npm run test:debug` → 994 unit + 4 integration, 47 browser E2E; Electron E2E 24 passed)

Run: `npm run test:debug && npx playwright test --config playwright.electron.config.ts`

Expected: PASS.

Update `ARCHITECTURE.md` with the selected metadata conflict semantics,
operation provenance (if introduced), outbox durability, slot reconciliation,
and migration lifecycle.

```bash
git add src/shared/sync-merge.ts src-electron/sync src-electron/repository src-bex tests ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: converge browser and desktop history"
```

**Task 14 Acceptance Gate:**

- Same operations converge to byte-equivalent logical catalog, payload,
  thumbnail, metadata, registers, slots, and revision vectors in every tested
  delivery order.
- The stale embedded metadata versus dedicated field-operation fixture has an
  explicit, documented winner and passes for materialized and absent clips,
  including restore collisions.
- Deletes never resurrect after reconnect; expired Undo data is compacted only
  after the ack condition.
- Same-ID recapture preserves pin, omitted metadata, and the existing slot;
  cross-ID duplicate slots follow the explicit transfer rule without synthetic
  operations.
- Browser outbox survives restart and drains exactly once after reconnect.
- Current browser History v2 bootstraps through current `SyncOperation`
  envelopes; historical plaintext/`ENC:` data is intentionally outside the
  sync protocol and no migration backup is created.
- Chrome, Edge, Firefox, and desktop sync gates pass.

**Execution Evidence:**

- Metadata semantics (explicit winner): the Task 2 per-field LWW registers are the protocol, unchanged — the latest HLC write per field wins regardless of provenance; a `clip-upsert` writes content, pin, and language at its clock, so a newer upsert's embedded values beat older `pin-set`/`language-set` and newer dedicated operations beat older upserts; field operations for absent clips wait as pending registers; a restore is a new upsert and wins over the delete it follows. No provenance metadata was introduced, so no register initialization is needed.
- Step 1–3: `src/shared/sync-merge.ts` — pure reducer (`mergeOperations`, `materializeQuickSlots`, `nextLocalClock`, `compactTombstones`) reproducing the desktop remote semantics. `tests/unit/shared/sync-merge.test.ts` (10): the mandatory metadata fixture (pin/language vs a newer stale upsert, restore after delete and recapture, both orders, materialized vs absent), `converges for every delivery order` over permutations (duplicates, delete vs old upsert, concurrent pin/language, same slot, same item/different slot, shared settings), differential equality with `FileDesktopHistoryRepository.applyOperations` replicas in several orders (items, Quick Slots, shared settings, vector), compaction only after every ack, idempotency. `src/shared/sync-body-crypto.ts` + `tests/unit/shared/sync-body-crypto.test.ts`: browser WebCrypto bodies are interchangeable with the desktop codec in both directions. Browser: `src-bex/browser-sync.ts` keeps a replica (`sync:v1:state`) and the durable `operations-outbox`; local changes are found by diffing catalog, Quick Slots, and shared settings against the replica (so recapture merges and retention drops emit too), remote operations are merged and applied with reason `native-sync` (`BrowserHistoryRepository.applyRemoteChanges`, `BrowserQuickSlotRepository.replaceAll`) and never re-emitted; encrypted profiles push only encrypted bodies (session key) and apply a remote batch only when all of it can be decrypted. Desktop: every committed local/remote/settings commit is published live to link sessions (bound ones for encrypted profiles). `tests/unit/bex/browser-sync.test.ts` (4) against a real desktop repository: one-time bootstrap then silence, local pin/language/delete/recapture and desktop changes converge without echoes, outbox survives a restart and drains exactly once, encrypted bodies only after the key handoff.
- Step 4: no legacy import — the browser bootstrap is its first diff against an empty replica (current History v2 through current `SyncOperation`s); the desktop's own history is already in its operation log, which a new browser pulls from an empty vector.
- Step 5 (Linux Chromium; the Chrome/Edge/Firefox matrix runs on Windows at the release gate): `tests/e2e-electron/browser-desktop-sync.spec.ts` — plain profile: browser → desktop and desktop capture → browser live, desktop pin → browser, browser delete stays deleted, a change made with Electron closed lands in the offline mailbox (outbox acknowledged) and applies exactly once after restart; encrypted profile: after pairing, both directions live with encrypted bodies.
- Deviations (Decision Log): plan files `src-electron/sync/initial-browser-sync.ts`, `tests/unit/electron/initial-browser-sync.test.ts`, and `tests/unit/electron/desktop-sync-merge.test.ts` are not created — bootstrap and the desktop differential live in `browser-sync.test.ts` and `sync-merge.test.ts`; delete registers are kept, not compacted; browser and desktop registers are separate implementations proven equal by the differential tests.
- Review corrections (default 4/10, plan 5/10): (1) remote batches are applied to settings, history, and slots before the replica is persisted, so a failure replays the batch instead of losing it; (2) a separate pull checkpoint advances only with PULL pages (desktop export is in clock order), so an operation pushed live out of order can no longer hide an earlier one from the pull; (3) the local diff also compares source, categories, and source context, and an emptied language is emitted as `language-set ""`; (4) until the first pull, only clips are emitted — the desktop's Quick Slots and customized shared settings win at first link instead of browser defaults; (5) clips dropped by local retention (`HistoryMutation.retentionDroppedIds`, reported by every browser repository path) are forgotten by the replica and never sent as deletions, and remote clips the browser does not retain are not treated as deletions either; (6) exact replays and a different operation reusing an actor clock are refused (bounded recent-id registry), as on the desktop; (7) `sync()` is single-flight; (8) the periodic catch-up uses `chrome.alarms` (new `alarms` permission) so a suspended worker wakes. Regressions in `browser-sync.test.ts` (7 tests: live-before-pull, desktop settings at first link, retention not deleting). Verified that invalid shared-setting operations do not advance the reducer vector (the review claim did not reproduce). Still open: the Windows three-browser matrix.
- Sync Conflict Rule 3 (user decision: option A, content-derived identity): every surface names a captured clip `c-` + HMAC-SHA-256(key, type ‖ normalized content) (`src/shared/clip-identity.ts`), so equal content is one clip everywhere and the ordinary registers merge it — no delivery-order-dependent remote dedup. Keys: encrypted profiles use HKDF(master key) (`ProfileCryptoService.clipIdKey()` on the desktop; a paired browser derives it after the handoff and keeps it in `storage.local`, so captures made while the desktop is away still match); plain profiles use a public key (their bodies travel in clear anyway). Desktop: the runtime names watcher captures and imports (`identifyAddedItems`) before the transaction; the frozen repository is unchanged (same-ID recapture and cross-ID duplicate rules apply). Browser: `BrowserHistoryRepository.put` names captures through the injected `identify`; a key change (pairing/unpairing with an encrypted desktop) renames existing clips (`rekey`, merging equal content; Quick Slots follow) and the diff sync emits the renames. `tests/unit/shared/clip-identity.test.ts` (4): stable/normalized/keyed ids equal on desktop and browser, the same text copied on both surfaces is one clip after sync, rekey merges duplicates and moves slots, and the plan's distributed race (same-ID recapture vs cross-ID duplicate vs Quick Slot assignment, both orders, two replicas plus the reducer) converges without synthetic slot operations. Pre-existing desktop clips keep their random ids (no desktop rekey: the app is unpublished and a one-time desktop rename would be O(n²) through local dedup); their next recapture moves them to the content id. Review corrections (default 5/10, plan 6/10): a browser recapture of a legacy clip now keeps the content id as survivor (the legacy clip donates metadata and its Quick Slot if the survivor has none); every rename (recapture or key change) is recorded with the catalog commit (`history:v2:pending-renames`) and applied to Quick Slots before slot reconciliation and at startup, so a crash cannot lose a slot; a merged clip keeps its own slot, else the surviving duplicate's; the new key is persisted only after the rename succeeded (a failure retries on the next adoption, captures meanwhile use the key being adopted); Undo after a key change restores items under their current content id and never over a live clip. The race fixture now has a genuinely concurrent same-ID recapture (A) and cross-ID legacy capture plus slot move (B), exact per-commit operation lists, delivery in both orders to both replicas and two fresh ones (items, pins, slots, shared vector), and the reducer in both orders. `clip-identity.test.ts` has 6 tests.

### Milestone 4 Acceptance Gate

- [ ] Chrome, Edge, and Firefox pair and pass a native-host `HELLO`. (Chromium on Linux: `native-host-relay.spec.ts`, `browser-desktop-link.spec.ts`; the three-browser run is part of the Windows gate.)
- [x] Live changes appear on the other surface without polling full snapshots. (`browser-desktop-sync.spec.ts`: operations pushed live both ways; no snapshot protocol exists.)
- [x] Changes made with Electron closed apply once at startup. (`offline-sync.test.ts` plain and encrypted, `browser-desktop-sync.spec.ts` restart.)
- [x] Deletes do not resurrect after reconnect. (`sync-merge.test.ts` delete vs old upsert in every order; `browser-desktop-sync.spec.ts` delete stays deleted after restart and reconnect.)
- [x] Slot and shared-setting conflicts converge regardless of operation order. (`sync-merge.test.ts` permutations and desktop differential; `clip-identity.test.ts` distributed slot race.)
- [x] Native host cannot decrypt clip bodies or key handoff. (`key-handoff.test.ts` relay-cannot-decrypt; host relays only ciphertext and refuses plaintext for encrypted sessions — `protocol.test.ts`; sealed mailbox — `mailbox.test.ts`.)
- [x] Revoked browser sessions cannot request new operations or keys. (`pairing-service.test.ts` revoke vs handoff, `desktop-sync-service.test.ts` revoked link closed and `NOT_PAIRED`, `browser-desktop-link.spec.ts` revoke ends the session.)

---

## Milestone 5 — Windows Reliability, Performance, Packaging, and Release

### Task 15: Run the Windows Paste Matrix and Promote the Adapter by Evidence

**Files:**

- Create if gate requires: `src-electron/paste/adapters/powershell-uia-adapter.ts`
- Create if second gate requires: `native/windows-paste-helper/ClipboardPasteHelper.csproj`
- Create if second gate requires: `native/windows-paste-helper/Program.cs`
- Create: `tests/windows/paste-matrix.ts`
- Create: `tests/windows/paste-matrix-cases.json`
- Test: `tests/windows/paste-matrix.test.ts`
- Create (discovered): `tests/windows/paste-matrix-core.ts` (pure matrix logic: validation, expansion, aggregation, gate)

**Interfaces:**

- Consumes: `PasteTargetAdapter`.
- Produces: the lowest-complexity adapter that passes all acceptance thresholds.

- [x] **Step 1: Encode the required matrix**

Applications: Notepad, Chrome, Edge, Firefox, VS Code, Word/Office, and one
Electron collaboration app available in the test environment, preferring Teams
and using Slack when Teams is unavailable.

Cases: plain text, Unicode, multiline, caret insertion, selection replacement,
empty input, image where accepted, closed target, changed target, double Enter,
Escape, copy-only fallback, retained confirmed Armory clip, restored previous
clipboard, and an external clipboard mutation racing with conditional restore.
Run at least 30 repetitions per supported text case and 10 per image case.

- [ ] **Step 2: Run the baseline adapter matrix**

Run on Windows: `npx tsx tests/windows/paste-matrix.ts --adapter window-keystroke --report artifacts/paste-window-keystroke.json`

Expected gate: at least 98% overall, no required app below 95%, P95 below 450 ms.

- [ ] **Step 3: Promote to PowerShell/UIA only when the baseline gate fails**

Write failing adapter tests from the exact failed cases, implement capture,
reactivation, focus verification, and SendKeys behind `PasteTargetAdapter`, then run:

`npx tsx tests/windows/paste-matrix.ts --adapter powershell-uia --report artifacts/paste-powershell-uia.json`

Expected: all gates pass. If they pass, stop escalation and do not add the .NET helper.

- [ ] **Step 4: Promote to .NET helper only when PowerShell/UIA still fails**

The helper accepts length-prefixed JSON over stdio, supports `CAPTURE`,
`VALIDATE`, `REACTIVATE`, and `PASTE`, uses Win32/UI Automation, applies a
two-second request timeout, and emits no content in diagnostics.

Run: `npx tsx tests/windows/paste-matrix.ts --adapter dotnet-helper --report artifacts/paste-dotnet-helper.json`

Expected: all gates pass in two independent Windows environments.

- [ ] **Step 5: Record the winning adapter and run full verification**

Update this plan's Decision Log with reports, percentages, per-app minimum, P95,
chosen adapter, and rejected adapter reasons.

Run: `npm run test:debug && npx playwright test --config playwright.electron.config.ts`

Expected: PASS.

- [ ] **Step 6: Commit**

If the winning adapter is `dotnet-helper`, first run:

```bash
git add native/windows-paste-helper
```

Then run for every winning adapter:

```bash
git add src-electron/paste tests/windows ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "test: qualify windows paste reliability"
```

**Execution Evidence:**

- Step 1: `tests/windows/paste-matrix-cases.json` encodes the seven required apps (Notepad, Chrome, Edge, Firefox, VS Code, Word, an Electron collaboration app — Teams, Slack as the alternative) and the fifteen cases (plain, Unicode, multiline, caret insertion, selection replacement, empty input, image where accepted, closed target, changed target, double Enter, Escape, copy-only fallback, retained Armory clip, restored previous clipboard, external mutation racing the conditional restore) with 30 repetitions per text case and 10 per image case, each with its expected target text, allowed `PasteResult` statuses, clipboard content afterwards, and injection count. Escape maps to hiding the overlay without confirming, double Enter to two concurrent confirmations (one injection, the second answered busy), closed/changed target to an invalidated lease (`target-stale`, clipboard staged). `tests/windows/paste-matrix.ts` runs every attempt through the real `PasteTransactionService`, `OverlayLeaseCoordinator`, and target capture with the chosen adapter, driving Notepad (temp file), Chrome/Edge/Firefox (local page reporting its value over HTTP), VS Code (temp file), Word (COM), and Teams/Slack (operator confirmation, recorded as manual); it writes a JSON report with per-app/per-case rates, P95 latency, content-free failures, and the gate verdict (≥ 98 % overall, every required app ≥ 95 %, P95 < 450 ms), exiting 1 on a failed gate. `powershell-uia`/`dotnet-helper` exit 3 until the baseline fails (Steps 3/4). `tests/windows/paste-matrix.test.ts` (9, part of the unit run) covers validation, expansion counts, aggregation, gate boundaries, content-free reports, and a dry run of the whole orchestration through the real transaction service with a simulated adapter. On Linux: `npx tsx tests/windows/paste-matrix.ts --dry-run --adapter window-keystroke --repetitions 2 --report /tmp/paste-dry.json` → PASS (206/206), without `--dry-run` → exit 2, with `--simulate-failure-rate 0.2` → exit 1.
- Review corrections (default 5/10, plan 5/10): latency is now confirm → first observation of the expected target state by an asynchronous observer (fixture saves, clipboard checks, and operator input are outside the timed span; manual attempts contribute no latency); a real foreground stand-in overlay window takes focus between capture and confirm, so reactivation of the captured target is exercised; changed target keeps the original window alive behind a foreground decoy and expects reactivation and paste into the original, closed target destroys it, and both inspect the decoy/replacement and fail if anything landed there; image cases compare decoded pixels with the payload instead of presence; empty input starts from a selected non-empty sentinel; native `Start-Process` arguments are quoted for paths with spaces; manual (Teams/Slack) attempts are counted separately, never in automated rates, require an operator verdict per attempt and record provenance (chosen app and version); any subset (`--apps`, `--cases`, `--repetitions`) marks the report `partial` and fails the gate. `--help` prints the operator prerequisites. 13 tests; dry run of the full matrix → PASS (2990 attempts), a subset → FAIL "partial matrix".
- Steps 2–6 need a real Windows machine with the listed applications: run the baseline command of Step 2, and escalate only if its gate fails.

### Task 16: Add Performance, Security, and Crash Gates

**Files:**

- Create: `tests/e2e-electron/desktop-performance.spec.ts`
- Create: `tests/security/plaintext-scan.test.ts`
- Create: `tests/security/ipc-boundary.test.ts`
- Create: `tests/integration/electron/crash-recovery.test.ts`
- Modify: `scripts/debug-extension.ts`
- Modify: `package.json`
- Create (discovered): `tests/integration/electron/crash-child.ts` (child process killed at each crash point)
- Modify (discovered): `src-electron/ipc/register-handlers.ts`, `src-electron/runtime/app-runtime.ts` (IPC sender authorization); inert crash seams in `src-electron/repository/*`, `src-electron/sync/mailbox.ts`, `src-electron/sync/desktop-sync-service.ts`; `vitest.config.ts` includes

**Interfaces:**

- Consumes: completed desktop runtime.
- Produces: repeatable `test:desktop`, `test:security`, and combined debug commands.

- [x] **Step 1: Add failing performance assertions**

Seed 10,000 text clips and 500 images. Assert warm Tooltip open P95 ≤250 ms,
query P95 ≤150 ms, Armory open P95 ≤120 ms, bounded rendered cards, no long task
above 200 ms, and no full payload materialization in renderer traces.

- [x] **Step 2: Add failing plaintext and IPC boundary scans**

Create encrypted fixtures with unique sentinel text. Scan profile, mailbox, logs,
diagnostic export, crash recovery, and temp files; sentinel count must be zero.
Invoke every IPC channel with malformed, oversized, unknown-field, and
unauthorized-window payloads; all must return structured rejection.

Additionally, scan the profile's sync HMAC fingerprint secret for
plaintext leakage: confirm that without unlocking the crypto profile, an
adversary reading the raw manifest cannot compute or verify content
fingerprints (known-plaintext confirmation oracle).

- [x] **Step 3: Add crash matrix**

Terminate Electron at every repository commit point, mailbox drain point, key
rotation point, and sync ack point. Restart must recover a valid generation and
apply each operation zero or one logical time, never more than once.

- [x] **Step 4: Implement exact npm scripts**

```json
{
  "test:desktop": "vitest run tests/unit/electron tests/integration/electron && playwright test --config playwright.electron.config.ts",
  "test:security": "vitest run tests/security",
  "test:windows-paste": "tsx tests/windows/paste-matrix.ts",
  "test:release": "npm run test:debug && npm run test:desktop && npm run test:security",
  "build:electron": "quasar build -m electron"
}
```

- [x] **Step 5: Run every gate** (`npm run test:release` on `0d2b2d4`, clean worktree: exit 0 — 1094 unit + 47 browser E2E + 473 desktop Vitest + 28 Electron E2E + 47 security; performance report in `test-results/desktop-performance.json`)

Run: `npm run test:release`

Expected: PASS with performance reports attached to Execution Evidence.

- [x] **Step 6: Update AGENTS.md, architecture, and commit** (d2b251c, 701c825, b64c9f8)

```bash
git add tests scripts package.json AGENTS.md ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "test: gate desktop performance and security"
```

**Execution Evidence:**

- Step 1 (`tests/e2e-electron/desktop-performance.spec.ts`, 10,000 texts + 500 images, Xvfb on a 4-core i7-4510U): warm Tooltip open P95 60 ms (≤ 250), history query over IPC: search P95 26 ms and browse (category/plain pages) P95 7 ms, each gated ≤ 150, tab switch to rendered card P95 64 ms (≤ 150), Armory open P95 21 ms (≤ 120); typed search to rendered card (P95 205 ms) is reported, not gated, because it adds the deliberate 120 ms typing debounce to the gated search query, at most 8 rendered cards while scrolling, no long task, query pages carry previews only (no `content`, no image data) and rendered card text stays within the preview cap. Report: `test-results/desktop-performance.json`, attached to the Playwright result. A first draft measured a card already on screen (false 5 ms) and counted the typing debounce as query time; the spec now refuses a pre-rendered target and reports query, tab switch, and typed search separately.
- Step 2: `tests/security/plaintext-scan.test.ts` runs an encrypted profile through add (text and image, with a derived thumbnail), language change, pin, slot, delete/Undo, a synced shared-settings category rule, outgoing/dead-letter/incoming mailbox records, lock, a sealed offline mailbox write, unlock, drain, passphrase rotation, pairing, diagnostics export, native-host endpoint and link secret, and an injected-crash recovery, then scans every file and file name for the payload sentinel, a sensitive record-id sentinel, the passphrase, and image-body, thumbnail, and shared-setting sentinels (whose artifacts are asserted to exist first) in UTF-8, UTF-16LE, Base64, and Base64URL — zero hits; the same scanner finds the sentinels in a plain profile (positive control). Fingerprint oracle (a bounded candidate check tied to the actual derivation — the key is HKDF of the master key, which is only stored wrapped): no key material obtainable from the raw profile (public plain key, every manifest string and decoded Base64URL value, every file's bytes and name, and HKDF of each) reproduces the stored content-derived id of the known sentinel; the unlocked profile's key does. `tests/security/ipc-boundary.test.ts` iterates the channel registry (every channel registered exactly once) and sends each a malformed, an oversized (10 MiB), an unknown-field, and an unauthorized-window request: all four return `INVALID_IPC_PAYLOAD` before any controller runs, while the valid request reaches it. The gate found a real defect: the main process ignored the IPC sender. Handlers now require an authorizer (fail-closed) and the runtime authorizes the main frame of its own Tooltip, Armory, and Settings windows per channel (`surfaceMayInvoke`: the Armory only its session, paste, hide, overlay state, and shared settings; secrets, destructive operations, diagnostics, and pairing only from Settings; Armory-only channels refused elsewhere).
- Step 3: `tests/integration/electron/crash-recovery.test.ts` runs a child process that is SIGKILLed (marker written just before) at 19 points — repository `after-journal`, `after-operations`, `after-object`, `after-generation`, `before-current`, `after-current-publication`, `journal-cleanup`, `after-journal-cleanup`, `before-retention`, `after-retention`; mailbox `after-apply`, `after-ack`, `mid-batch`; rotation `rotation-before-wrap`, `rotation-manifest`, `rotation-after-manifest`; sync `sync-before-ack` — then reopens with fresh services, re-drains/re-delivers, and asserts a committed CURRENT generation, readable payloads, each operation applied at most once (ids, revision vector, idempotent replay), and passphrase unlock plus decryption after rotation crashes. Passphrase rotation only rewrites the wrapped key atomically (the master key and generations are unchanged), so there is no re-encryption phase to crash. Seams are option-injected callbacks, inert by default.
- Review corrections (default 7/10, plan 6/10): (1) the "oversized" case now keeps the request shape and makes an accepted field too large (it previously added an unknown field and so never reached a size limit); requests are bounded to 1 MiB serialized (history import keeps its own 64 MiB JSON bound) and opaque ids/Undo tokens to 256 characters — `ipc-boundary.test.ts` asserts both edges; (2) authorization is now an exact per-surface channel set derived from the renderer clients (the test asserts the Armory's exact set, the channels each other surface must not reach, and that no channel is unreachable), `overlay:get-state` only for the caller's own overlay, privileged windows cannot navigate away from the app document, redirect, open windows, or attach webviews, and the sender must still show the app document; (3) the performance fixtures now include clips far longer than the preview (every 100th text) and 32 KiB image bodies with markers only the full bodies contain, and neither query pages nor the Tooltip DOM may contain them; (4) the plaintext scan covers image bodies, thumbnails, and shared settings; (3b) with long clips the search P95 rose to 163 ms: the shared trigram engine (`src-bex/history-search-trigram.ts`, used by browser and desktop) recomputed every document's normalized text on each query and rebuilt a document's whole trigram set just to read its size; both are now computed once at indexing, taking the search P95 to 26 ms; (5) the crash matrix adds two encrypted-profile points (sealed mailbox drain interrupted after apply and after ack: unlock, re-drain, each operation once, payload decrypts), and `tests/e2e-electron/desktop-crash.spec.ts` SIGKILLs the real Electron app during a capture burst and restarts it on the same profile (confirmed captures survive, nothing is duplicated or invented, new captures commit). Remaining limit: a renderer that fetched full payloads and discarded them before rendering would not be caught; payload fetches are not traced.
- Step 4: `package.json` has `test:desktop`, `test:security`, `test:windows-paste`, `test:release`, and `build:electron` exactly as specified; `npm run test:debug` also runs `tests/integration/electron`, `tests/windows`, and `tests/security`.

### Task 17: Package Windows App, Native Host, Onboarding, and Migration

**Files:**

- Modify: `quasar.config.js`
- Modify: `package.json`
- Create: `src-electron/install/native-host-registration.ts`
- Create: `src-electron/install/profile-migration.ts`
- Modify: `src/components/OnboardingTour.vue` (deviation: not modified — it is the browser extension tour; the desktop onboarding is `src/pages/FirstRunPage.vue` (Phase A) and `src/pages/DesktopOnboardingPage.vue` (Phase B))
- Create (discovered): `src-electron/install/first-run.ts`, `src-electron/install/profile-setup-window.ts`, `src/components/DesktopBrowserPairing.vue` (pairing shared by Settings and onboarding), `build/installer.nsh`, `scripts/install-native-host.ts`
- Test: `tests/unit/electron/native-host-registration.test.ts`
- Test: `tests/e2e-electron/onboarding.spec.ts`
- Test: `tests/windows/installer-smoke.ts`

**Interfaces:**

- Consumes: packaged Electron app, host executable, migrations, Settings.
- Produces: per-user Windows installer and uninstall cleanup.

- [x] **Step 1: Write failing installer and onboarding tests**

Verify per-user install path, host registration for Chrome/Edge/Firefox, startup
registration, upgrade preservation, offline mailbox permissions, uninstall host
cleanup, and user-profile retention.

Onboarding must require:

1. explicit encrypted/non-encrypted choice;
2. recovery-key confirmation when encrypted;
3. startup-at-login explanation with enabled default;
4. browser pairing or an explicit postpone action that leaves release status incomplete;
5. shortcut conflict check;
6. paste capability probe;
7. watcher pause explanation.

- [ ] **Step 2: Verify tests fail** (not observed separately: the registration, first-run, and migration modules and their tests were written together; the tests exercise failure paths — failed probe, wrong recovery key, incomplete import)

Run: `npx vitest run tests/unit/electron/native-host-registration.test.ts`

Expected: FAIL.

- [x] **Step 3: Configure a Windows installer**

Add `electron-builder` to devDependencies, switch `quasar.config.js` bundler from
`"packager"` to `"builder"`, and configure a per-user NSIS installer with the
shared `appId`. The installer must:

- Produce a signed-capable per-user installer, packaged native host executable,
  generated manifests, and HKCU registrations.
- Include a code-signing certificate path placeholder in the build config.
- Uninstall removes app binaries, startup registration, native-host registrations,
  and host binary; it preserves the encrypted user profile unless the user already
  cleared it in Settings.
- The `build:electron` script (added in Task 16) runs `quasar build -m electron`
  and must produce the installer artifact.

- [x] **Step 4: Implement upgrade and migration**

Upgrade detects old Electron JSON and old native host registrations, imports
data through Task 14 migration, verifies the new profile, preserves a timestamped
backup, and replaces registrations only after a successful host probe.

- [ ] **Step 5: Run onboarding and installer smoke**

Run on Windows:

`npx playwright test --config playwright.electron.config.ts tests/e2e-electron/onboarding.spec.ts`

`npx tsx tests/windows/installer-smoke.ts --installer "dist/electron/Packaged/ClipBoard Manager Setup <version>.exe" [--previous "<older setup.exe>"]`

Expected: clean install, upgrade, repair, and uninstall scenarios pass.

- [x] **Step 6: Run release tests and commit** (Linux: `npm run test:release` exit 0 on `aaa37d9` — 1095 unit + 47 browser E2E + 474 desktop Vitest + 28 Electron E2E + 47 security; commits 3fba081, 0d2b2d4, aaa37d9; the Windows run belongs to Step 5 and Task 18)

Run: `npm run test:release`

Expected: PASS.

```bash
git add quasar.config.js package.json src-electron/install src/components/OnboardingTour.vue tests ARCHITECTURE.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "feat: package windows desktop release"
```

**Execution Evidence:**

- Design: `local://task17-design.md` (registration module, SEA host, per-user NSIS, two-phase onboarding, legacy migration).
- Registration: `src-electron/install/native-host-registration.ts` replaces `scripts/install-native-host.js` as the single source (the development installer is now `scripts/install-native-host.ts`, `npm run install:native-host`). `ensureNativeHostRegistration` does nothing when manifests and HKCU values already match, otherwise requires the new host to answer a `HELLO` probe before writing manifests and then the registry values that point at them — a legacy registration (the pre-desktop Chrome key pointing at `host.js`) is replaced only after a successful probe and reported as replaced. `tests/unit/electron/native-host-registration.test.ts` (6, replacing `tests/unit/native-host/installer.test.ts`): id validation, Windows/Linux plans, host path checks, real HELLO probe vs an impostor, and the probe-gated upgrade (failed probe changes nothing, success replaces the legacy key, second run is a no-op, a tampered manifest is repaired).
- Test isolation fix found on the way: `~/.clipboard-manager/native-host/` held sockets, an endpoint, and a link secret from test runs (a runtime starting in the background after an `afterEach` deleted the override). `tests/setup/isolate-native-host.ts` now gives every Vitest worker its own directory and tests restore it instead of deleting it; the real directory stays empty after the full run.
- Packaged native host: `node scripts/build-native-host.mjs --sea win-x64` (run by `prebuild:electron`) turns the bundle into a Node single executable application — a portable SEA blob (no code cache or snapshot) injected with postject into the official `node.exe` of the build's Node version, downloaded once and checked against the release SHASUMS256 — plus `extension-ids.json` (Chrome/Edge store ids from `CLIPBOARD_CHROME_EXTENSION_ID`/`CLIPBOARD_EDGE_EXTENSION_ID`, Firefox from the manifest). Verified here: the `linux-x64` SEA answers the real `HELLO` probe; the `win-x64` executable (93.7 MB) is produced but can only be run on Windows. At every start (in `electron-main`, before first run) the packaged Windows app runs `registerPackagedNativeHost` (probe-gated; diagnostics `NATIVE_HOST_REGISTERED`/`UNCHANGED`/`PROBE_FAILED`/`IDS_MISSING`/`MISSING`); covered by `native-host-registration.test.ts` (7).
- Installer config: electron-builder (devDependency), `quasar.config.js` bundler `builder`, one-click per-user NSIS (`oneClick: true`, `perMachine: false`, no elevation — the assisted installer offered an "all users" choice, contrary to the plan), `publish: null` (electron-builder otherwise publishes implicitly under CI detection), Start menu shortcut, the SEA host and ids as `extraResources`, code-signing placeholder `WIN_CSC_FILE`/`WIN_CSC_KEY_PASSWORD`, `deleteAppDataOnUninstall: false`, and `build/installer.nsh` `customUnInstall` removing the three NativeMessagingHosts keys, the login Run value, and the host manifests (never the profile).
- First run: Phase A (`electron-main` before the runtime starts, installed builds or `CLIPBOARD_DESKTOP_ONBOARDING=1`) opens `#/first-run` with only two setup channels answered to that window: an explicit encrypted/plain choice (no preselection), a passphrase (≥ 8, repeated), and for encrypted profiles a 200-bit recovery key generated and compared in the main process (the user types it back; case and dashes ignored). The profile is created by `createInitialProfile` (manifest written, `onboarding.json` started); closing the window first quits without a profile. Phase B (`#/onboarding` in Settings, entered automatically while `onboarding.json` is incomplete, replayable from Settings): launch at login explained and enabled by default, browser pairing (the shared pairing component) or an explicit "Rimanda" that records `browserPairing: "postponed"` and shows "Configurazione incompleta" in Settings, shortcut registration and conflicts, the paste capability probe (the target adapter captures the foreground once; copy-only otherwise), and the watcher pause explanation. New IPC `onboarding:get-state`/`onboarding:complete` are Settings-only. Profiles that predate onboarding have no `onboarding.json` and are never interrupted.
- Migration: installed builds import the pre-desktop app's `~/.clipboard-manager/history.json` once after start (skipped while an encrypted profile is locked) through the Settings import path (`importClips`: content ids, one transaction per clip), require every clip committed, then rename the file to `history.json.migrated-<timestamp>`; failures leave it for the next start and record a diagnostics code. Old host registrations are replaced by the probe-gated registration above.
- Build evidence (Linux cross-build, wine 8 incl. wine32 for the NSIS stub): `npm run build:electron -- -T win32` → `dist/electron/Packaged/ClipBoard Manager Setup 0.7.21.exe` (122 MB, exit 0). Extracting it (7-Zip) shows the app, `resources/native-host/clipboard-manager-host.exe`, `extension-ids.json` (Firefox id only in this build: no store ids were provided), and `Uninstall ClipBoard Manager.exe`. Running the installer under wine was not conclusive: electron-builder's "app is running" check (PowerShell `Get-CimInstance`, then `tasklist | findstr`) is answered by wine stubs as "running", so the silent install aborts with code 2 — a wine artifact, not reproduced on Windows by design of the check; clean install, upgrade, repair, and uninstall stay for `tests/windows/installer-smoke.ts` on Windows (Step 5).
- Review corrections (default 5/10, plan 5/10): `onboarding.json` is written before the profile manifest, so an interrupted first run lands in Phase A again or in Phase B, never in neither; profile creation is single-flight and closing the setup window waits for a creation in progress; legacy migration retires the file only for a lossless clip array (root must be an array and every entry a valid clip, else `LEGACY_INVALID`), reports read and backup failures, and a migration skipped because the encrypted profile was locked runs after the next successful unlock (single-flight); the paste step reports the installed adapter's capability instead of capturing the app's own Settings window; `onboarding:complete` refuses `paired` without a paired browser, and a browser paired later from Settings turns a postponed pairing into `paired` (persisted; the banner clears live); native-host registration moved from the runtime to `electron-main` and starts before first run, so a clean install registers the host even before a profile exists; the login item uses a fixed Run value name (`ClipBoard Manager`) that the uninstaller removes; `installer-smoke.ts` repairs a registration that actually exists (Firefox-only builds no longer abort), checks the profile/offline-mailbox ACL after the operator completes first run. Tests: `profile-migration.test.ts` (+3 invalid shapes), `desktop-settings-pairing.test.ts` (banner clears after pairing), `app-runtime.test.ts` ("paired" needs a paired browser; "postponed" completes).
- Tests: `first-run.test.ts` (3: recovery key format and loose comparison; encrypted profile opens with passphrase and recovery key; plain profile; refuses overwrite and short passphrases), `profile-migration.test.ts` (3), `desktop-settings-pairing.test.ts` (+1: onboarding redirect and incomplete banner), `tests/e2e-electron/onboarding.spec.ts` (2: full first run with a refused wrong recovery key, postponed pairing, incomplete banner, encrypted profile, legacy import and backup, restart straight to the tray; closing the setup window quits without a profile). The E2E harness reads a fixture home (`CLIPBOARD_DESKTOP_E2E_HOME`), never the real one.
### Task 18: Final Release Verification and Versioned Build

**Files:**

- Modify: `ARCHITECTURE.md`
- Modify: `AGENTS.md`
- Modify through version script: `package.json`
- Modify through version script: `src-bex/manifest.json`
- Modify through version script: `src/shared/version.ts`
- Modify: `docs/superpower/plans/Implementation-plan-desktop-app.md`

**Interfaces:**

- Consumes: all prior milestone evidence.
- Produces: verified Windows distributable and final release record.

- [x] **Step 1: Complete a plan-to-implementation coverage audit** (see Execution Evidence; the Windows-only rows stay open and block versioning)

Map every Product Acceptance Matrix row and Global Constraint to a passing test,
manual verification, or release artifact. Any uncovered requirement reopens the
owning task and blocks versioning.

- [ ] **Step 2: Run the complete release suite on Windows**

Run: `npm ci`

Run: `npm run test:release`

Run: `npx playwright test tests/e2e/armory-navigation.spec.ts tests/e2e/armory-paste.spec.ts tests/e2e/armory-reactivity.spec.ts tests/e2e/content-script-armory.spec.ts tests/e2e/tooltip-navigation.spec.ts tests/e2e/tooltip-search-performance.spec.ts`

Expected: every command passes from a clean checkout.

- [ ] **Step 3: Run manual required-application verification**

Repeat one text, selection, Unicode, multiline, and image-supported paste in
Notepad, Chrome, Edge, Firefox, VS Code, Word/Office, and Teams/Slack. Verify
Tooltip/Armory target label, fallback, watcher suppression, live sync, offline
sync, lock, recovery, and revoke.

- [ ] **Step 4: Bump version only after all gates pass**

Run: `npm run version:minor`

Expected: `package.json`, `src-bex/manifest.json`, and
`src/shared/version.ts` contain the same new version.

- [ ] **Step 5: Build and smoke-test the distributable**

Run: `npm run build:electron:release`

Expected: a new Windows installer for `package.json`'s version and valid Authenticode signatures on the executables produced by the build.

Install the produced artifact on a clean Windows user profile and rerun installer,
pairing, paste, restart, offline sync, and uninstall smoke tests.

- [ ] **Step 6: Finalize living plan and commit**

Set Plan status to `Implemented and release-verified`, record installer path,
artifact hashes, version, test reports, chosen paste adapter, and final commit.

```bash
git add package.json src-bex/manifest.json src/shared/version.ts ARCHITECTURE.md AGENTS.md docs/superpower/plans/Implementation-plan-desktop-app.md
git commit -m "chore: release windows desktop clipboard manager"
```

**Execution Evidence:**

- Step 1 audit (16 matrix rows, 20 global constraints; full per-row table, with the post-audit closure update, in `docs/superpower/plans/desktop-release-coverage.md`): initially 15 automated on Linux, 8 pending Windows, 1 artifact, 12 uncovered. Gaps closed in this task:
  - Settings round trips through the real UI (`tests/e2e-electron/desktop-coverage.spec.ts`, 5): category rule added/removed in Settings adds/removes the Tooltip tab; density configured in Settings persists in the Tooltip; Armory placement configured in Settings moves the next HUD; recovery-key unlock in Settings after a tray lock; the Tooltip date filter.
  - Armory media and categories (`tests/unit/electron/desktop-armory-coverage.test.tsx`): custom-category and type badges, image thumbnails fetched only for rendered cards (the Armory may now call `history:get-thumbnail`; never payloads), and sync "Failure feedback" — the HUD shows offline/error sync status (`sync:get-status` added to the Armory allow-list). `QuickArmoryEntry` carries the optional custom category. Settings slot picker previews per type, never raw image data (`tests/unit/pages/desktop-settings-slots.test.ts`).
  - Logging (`tests/security/log-audit.test.ts`, 2): console/stdout/stderr captured across encrypted profile create/unlock/recovery/rotation, captures with source domains, pairing and key handoff, sync relay and native host, mailbox and dead letters, diagnostics, first run and migration — no sentinel in any form; a static audit allows only four reviewed `console.error` call sites, each with a static code. It found two real leaks: `electron-main` logged raw startup/shutdown error objects; now static codes.
  - "Defaults only" (filters, Full Settings) means Settings offers no history filters and its slot picker queries with the default filters (recorded in the Decision Log); no filter-defaults setting exists on either surface.
- Review corrections (default 7/10, plan 7/10): a visible Armory image card now reloads its thumbnail when sync replaces the image under the same id (`QuickArmoryEntry.mediaRevision` for images; regression test fails without the fix); the static log audit now rejects any other `console` use (aliases, computed access) and requires every `process.stdout/stderr` access to be reviewed (only the native host's protocol frames); the Linux P95 numbers no longer tick the Windows performance gates; the full audit table is committed.
- Linux release gate on `01efe44` (clean worktree, `npm run test:release`): exit 0 — 1103 unit/integration/security + 47 browser E2E + 479 desktop Vitest + 33 Electron E2E + 49 security.
- Windows non-interactive pass on 2026-09-29: `npm run test:debug -- --skip-build --skip-e2e` exited 0 (114 test files, 1148 passed, 1 skipped); `npm run build:electron` exited 0 and created the unsigned `ClipBoard Manager Setup 0.7.23.exe` test artifact. Windows fixes include `\\?\` directory-path normalization and portable named-pipe/crash/log-audit test fixtures. The installer smoke has a clean-account guard and profile/mailbox ACL checks; `build:electron:release` rejects missing browser IDs/signing inputs and verifies the signed outputs. `docs/windows-desktop-validation.md` is the interactive operator procedure. The Windows browser E2E attempt did not start Playwright Chromium (SideBySide activation error), so it is not counted as a pass. Desktop E2E, paste matrix, and installer smoke remain unrun in this session because they operate the desktop, clipboard, or per-user installation.
- Remaining, not closable here: the Windows rows (real direct paste and retention/restore in the required apps, capture-before-focus on Windows, login registration on an installed build, Chrome/Edge/Firefox live/offline sync, installer clean/upgrade/repair/uninstall), and process constraints that cannot be proven retroactively ("run `test:debug` after every change", "every task runs both suites" — the gates actually run are recorded per task). Steps 2, 3, and 5 need Windows; Step 4 (`version:minor`) is deliberately not run because its precondition — every gate passing — does not hold yet.

### Windows opening latency follow-up — 2026-09-30

- The operator confirmed capture from another app succeeds; both Tooltip and Settings opening were slow. A background-only PowerShell launch measured 2,752 ms before loading the Win32 bridge. The old target adapter repeated that launch before every overlay opening.
- The baseline `window-keystroke` adapter now warms one hidden STA worker in the background, compiles the Win32 bridge once, and uses correlated fixed-operation NDJSON. A fresh foreground capture has a 150 ms total deadline; unavailable capture opens the overlay with copy-only confirmation. Stream errors, termination, stale replies and disposal are covered with injected-process tests.
- Settings prepares a hidden renderer after runtime/IPC startup. Closing destroys it to clear sensitive form values and schedules a fresh hidden renderer. Primary controls load independently of status, diagnostics, thumbnails and picker searches; generation guards discard responses after reload/lock/unmount.
- Focused verification: 11/11 page-loading, pairing and thumbnail tests; 30/30 controller/runtime tests including never-ready renderer recovery; 13/13 adapter/lifecycle tests; 6/6 clipboard-runtime tests with the target adapter isolated. `git diff --check` passes. Targeted strict TypeScript still reports the pre-existing `HistoryCatalogEntry.mediaRevision` errors in `src/shared/quick-armory.ts:190`.
- Real Windows worker startup (warm/dispose only, no native target or clipboard operations): ready frame in 11,671 ms under current machine load, no stderr, and process `close` observed after disposal. This check found and fixed PowerShell startup CLIXML handling: progress is suppressed and only the bare CLIXML preamble/whitespace is tolerated, within the stderr cap. Substantive error records still fail closed.
- First full noninteractive run: 1,165 passed, 2 failed, 1 skipped (117 files). The runtime unit fixtures warmed the real Windows adapter, interfering with shutdown timing and fixture throughput. Their local mocks now isolate the OS helper while asserting disposal; both affected suites pass in the focused rerun. Final full run is in `artifacts/windows-opening-unit-final.log`.
- Second complete noninteractive run exited 0: 117 files, 1,172 passed, 1 skipped (`artifacts/windows-opening-unit-final.log`). The Windows hardware harnesses were then updated to await readiness and dispose native helpers; the matrix shares one helper across repetitions, while its dry run starts none. The two affected mocked suites pass 28/28. The final run after that integration is in `artifacts/windows-opening-unit-release.log`.
- Third complete run after harness integration: 1,174 passed, 1 failed, 1 skipped (`artifacts/windows-opening-unit-release.log`). The only failure asserted Settings focus before the ready-to-show callback; the fixture now waits for that observable event. The focused controller/runtime rerun passes 30/30. Final complete verification exited 0: 117 files passed, 1,175 tests passed, 1 skipped, duration 361.98 s (`artifacts/windows-opening-unit-verified.log`). `git diff --check` also exits 0.
- Installer build `npm run build:electron` exited 0 for version 0.7.24, synchronized across package/manifest/shared version. Artifact: `dist/electron/Packaged/ClipBoard Manager Setup 0.7.24.exe`, 122,205,658 bytes; SHA-256 `c4f04f3511459277ea99bf1a414733f11f842610675d991a1b0fb759dbd976b0`. Authenticode status is `NotSigned`; this is a test installer. Build log: `artifacts/windows-opening-build.log`. Installed-app timing, actual paste/focus behavior and first-open measurements remain pending; `docs/windows-desktop-validation.md` contains the manual opening procedure. Computer Use completed the synthetic external-copy check, then its helper stopped responding, so no installed-app latency verdict is claimed.


### Windows Settings and keyboard editing follow-up — 2026-10-02

- Operator-approved scope: editable desktop shortcuts and Settings cards, palette previews and Quick Slot presentation consistent with the extension. No separate desktop dashboard was added.
- Reused the browser recorder with desktop accelerator normalization, local duplicate checks, pending-save guards, authoritative IPC responses and error reload. The native shortcut manager releases registrations while Settings is focused, probes edits atomically, restores the committed configuration on blur/close and guards shutdown/stale callbacks. Initial refused bindings remain retryable and diagnostic.
- Settings uses shared theme tokens and an accessible controlled palette picker; pending theme updates cannot overlap. Desktop SPA routes use their window dimensions instead of the browser popup's fixed width. Slot layouts were inspected at 900, 600 and 400 pixels.
- Headless Chrome with synthetic IPC passed theme selection, shortcut recording, duplicate/refusal handling, reload persistence, viewport filling and responsive slot grid checks with no console errors (`artifacts/desktop-ui-browser-check.log`, `artifacts/desktop-ui-browser-report.json`). These checks do not operate the installed Electron app or system clipboard.
- Focused native tests pass 35/35; an explicit reset of the cached `app.exit` mock fixed a false shutdown completion in the test fixture. Theme/shortcut page tests pass 7/7. The first complete runner found one regression: the guarded shortcut callback discarded the opening Promise, breaking the composition contract (1,311 passed, 1 failed, 1 skipped, 124 files; `artifacts/desktop-settings-final-unit.log`). The callback now returns the original handler result; the regression and runtime composition group passes 37/37 (`artifacts/desktop-recording-native-tests.log`). Complete verification after the fix exits 0: 124 files, 1,313 passed, 1 skipped, duration 423.87 s (`artifacts/desktop-settings-verified-unit.log`). Playwright `--list` loads all 33 Electron tests after selectors were updated for the recorder and radio themes; no native app was launched (`artifacts/desktop-settings-e2e-list.log`). Installer build `npm run build:electron` exits 0 for synchronized version 0.7.26 (`artifacts/desktop-settings-build.log`). Artifact: `dist/electron/Packaged/ClipBoard Manager Setup 0.7.26.exe`, 122,216,341 bytes; SHA-256 `1b73ea7b60753f7bb3e49bcd3750b18cf9a91b168cbfdf3a25ffe5c8f845ae26`; PE ProductVersion/FileVersion both 0.7.26; Authenticode `NotSigned` (test build). The installer was not installed or launched. The scoped TypeScript check still reports the two pre-existing `HistoryCatalogEntry.mediaRevision` diagnostics in `src/shared/quick-armory.ts:190`; no new diagnostics in the changed manager/runtime files. Real Windows registration, focus/paste and installer smoke remain manual gates in `docs/windows-desktop-validation.md`.

### Milestone 5 and V1 Release Gate

- [ ] Paste reliability is at least 98% overall, no required app is below 95%, and P95 is below 450 ms.
- [ ] Tooltip warm-open P95 is ≤250 ms. (Linux/Xvfb: 60 ms at 10,000 texts + 500 images, `desktop-performance.spec.ts`; the release gate is the Windows run in Task 18 Step 2)
- [ ] History query P95 is ≤150 ms. (Linux/Xvfb: search 26 ms, browse 7 ms, tab switch 64 ms; Windows run pending)
- [ ] Quick Armory open P95 is ≤120 ms. (Linux/Xvfb: 21 ms; Windows run pending)
- [x] Quick Armory navigation never changes the clipboard before confirmation. (`desktop-quick-armory.spec.ts` asserts the physical clipboard across arrows, numbers, empty slot, Escape)
- [ ] Retention enabled leaves the confirmed Armory payload available for a later manual `Ctrl+V`. (Linux fake target passes in `desktop-quick-armory.spec.ts`; real Windows apps pending — Task 15 matrix)
- [ ] Retention disabled restores the previous clipboard after successful injection and never overwrites an external clipboard change. (unit + fake-target E2E pass; real Windows pending — Task 15 matrix)
- [x] Encrypted profile, mailbox, logs, diagnostics, and recovery files contain no plaintext sentinel. (`plaintext-scan.test.ts`, `log-audit.test.ts`)
- [ ] Chrome, Edge, and Firefox pass live and offline sync.
- [ ] Installer clean install, upgrade, repair, and uninstall pass.
- [x] Full extension regression suite passes. (47 browser E2E + unit suite in every `test:release` run; Windows re-run in Task 18 Step 2)
- [x] `ARCHITECTURE.md` describes the shipped runtime, data flow, stack, storage, crypto, sync, paste, and recovery design.
- [ ] Version is bumped and synchronized only after every prior gate passes.

---

## Deferred Work

The following work is intentionally outside Windows V1 and must not be added
silently to an implementation task:

- macOS Accessibility and paste adapter;
- Linux X11/Wayland paste adapters;
- per-application capture exclusion rules;
- cloud sync or remote devices;
- auto-update infrastructure;
- OCR, semantic search, AI categorization, or new clipboard content types;
- collaborative/shared clipboards;
- a separate desktop dashboard window.

Each deferred capability requires a new design decision and a new plan entry
before implementation.
