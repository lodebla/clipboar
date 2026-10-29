# Changelog

All notable changes to this project are documented here. Versions follow [Semantic Versioning](https://semver.org/).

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
