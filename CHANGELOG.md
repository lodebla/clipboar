# Changelog

All notable changes to this project are documented here. Versions follow [Semantic Versioning](https://semver.org/).

## [0.12.1] - 2026-10-29

### Changed

- Replaced Vue, Quasar, and Pinia with Preact pages, shared accessible controls, plain state modules, and explicit Vite entries across the extension and desktop renderer.
- Added independent Chrome/Firefox extension builds with generated manifests and preserved local OCR assets.
- Replaced the desktop mode builder with a multi-page Vite renderer, esbuild main/preload bundles, and `electron-builder.yml`, retaining the Rust host/helper build hooks, resources, and signing configuration.
- Ported component, page, and settings-store tests to Preact DOM tests without removing behavioral cases.

### Fixed

- Kept newer local Settings edits when browser storage acknowledges an earlier save, preserving continuous slider and keyboard adjustments.
- Corrected native slider commit ordering so browser Settings persists the current value rather than the previous step.
- Preserve numeric desktop Settings drafts until native change or blur instead of saving each keystroke.
- Reset searchable selects to their default results whenever they reopen.
- Focus non-modal introductory dialogs on open and restore the opener on close without trapping focus.

## [0.12.0] - 2026-10-29

### Changed

- Replaced the Windows paste, clipboard-reader, file-list writer and desktop-link DPAPI bridges with the standalone Rust `clipboard-win-helper`, sharing the native host's CurrentUser DPAPI implementation.
- Packaged and signed the helper with the Windows app, added fail-closed release/installer checks and a real-Windows ready-latency/RSS benchmark, and retained copy-only behavior when the helper is missing or blocked.
- Return focus from a dismissed, focused overlay even without a captured target by minimizing before hiding and restoring only on explicit reopen; blur dismissal does not steal focus.

## [0.11.3] - 2026-10-28

### Changed

- Replaced the JavaScript native messaging host with a standalone Rust executable, preserving browser/desktop protocol and offline mailbox compatibility.
- Build the Windows host with the GNU Rust target and use raw CurrentUser DPAPI without starting PowerShell in the host.

### Fixed

- Bound Windows native-host pipe writes to 15 seconds, canceling stalled I/O before dropping the desktop connection so relay reconnect and offline mailbox work can resume.
- Reject excessive JSON nesting with a protocol validation error instead of overflowing the native-host stack, for both direct frames and reassembled transfers.

## [0.11.2] - 2026-10-26

First public open-source release.

### Added

- Browser extension (Chrome/Edge/Firefox) with popup history, input Tooltip, Quick Armory, Quick Paste 1–9, `::tag` snippets, offline OCR and link previews.
- Windows desktop app with a tray, global shortcuts, native paste into the focused app, file and source-app capture, and an optional encrypted profile with a recovery key.
- Browser ↔ desktop pairing and sync through a native messaging host, with an offline mailbox.
- MIT license, contribution and security guides, CI and release workflows.
