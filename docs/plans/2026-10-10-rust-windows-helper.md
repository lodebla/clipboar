---
lastUpdated: 2026-10-28
---

# Plan: replace the PowerShell Win32 bridges with a Rust helper

Status: approved direction (option C), not implemented. Implement in a dedicated worktree/branch (for example `feat/rust-win-helper`).

## Why

On Windows every native call of the desktop app goes through PowerShell:

| File | Use | Lifetime |
|---|---|---|
| `src-electron/paste/adapters/windows-keystroke-adapter.ts` | Capture the foreground target, validate it, bring it back to the foreground (paste and dismissal hand-back), send Ctrl+V | Long-lived STA worker, JSON lines |
| `src-electron/clipboard/windows-clipboard-reader.ts` | Clipboard sequence number, owner/foreground source app (name, executable, window title), CF_HDROP file list | Long-lived STA worker, one command per line |
| `src-electron/clipboard/file-clipboard.ts` | Write a CF_HDROP file list to the clipboard | One-shot process per paste of a file clip |
| `src-electron/sync/desktop-endpoint.ts` | DPAPI protect/unprotect of `desktop-link.secret` | One-shot process; also used by the plain-Node native host |

Every PowerShell start compiles C# with `Add-Type` and loads Windows Forms. Right after login this takes tens of seconds (observed by the user: shortcuts opened only after tens of seconds or minutes). Version 0.11.1 mitigates this: overlays open after at most 500 ms in copy-only mode with a "Avvio incolla diretto…" notice, and a slow startup is no longer killed. Direct paste and focus hand-back still stay unavailable until PowerShell is ready.

A small native Rust executable starts in milliseconds, has no runtime dependency, and its Win32 code can be reused unchanged in a future Tauri migration.

## Goals

1. One new executable, `clipboard-win-helper.exe`, replaces the PowerShell scripts of the paste adapter, the clipboard reader and the file-list writer (phases 1-3). DPAPI is phase 4, optional (see below).
2. Exactly the same observable behavior and the same TypeScript-side contracts (`PasteTargetAdapter`, `WindowsClipboardReader`, `writeWindowsFileList`). The renderer and the paste coordinator do not change.
3. Clean cutover: the PowerShell scripts are deleted, with no PowerShell fallback. A missing or blocked helper means readiness `unavailable` and copy-only, as today when PowerShell fails.
4. Helper ready in under 100 ms after spawn on a normal Windows 10/11 machine, visible in diagnostics as `PASTE_HELPER_READY { durationMs }`.

Non-goals: macOS/Linux adapters, a Tauri migration, behavior changes to paste transactions.

## Design

### Executable and modes

One crate, one binary, several modes chosen by argument. Each mode runs in its own process, so a paste waiting for modifier release (up to 600 ms) never blocks clipboard polling:

| Mode | Replaces | Lifetime |
|---|---|---|
| `clipboard-win-helper.exe paste` | Keystroke-adapter worker | Long-lived; exits on stdin EOF |
| `clipboard-win-helper.exe clipboard --owner-pid <electron pid>` | Clipboard-reader worker | Long-lived; exits on stdin EOF |
| `clipboard-win-helper.exe write-files` | `writeWindowsFileList` | One-shot: JSON array of paths on stdin, exit code 0/1 |
| `clipboard-win-helper.exe dpapi protect\|unprotect` (phase 4) | DPAPI runner | One-shot: base64 on stdin, base64 on stdout |

Rules for every mode:
- No console window (`#![windows_subsystem = "windows"]`, spawn with `windowsHide: true`).
- UTF-8 JSON lines on stdin/stdout. Never write clipboard content, paths or titles to stderr; stderr stays empty (the adapter stops the worker on unexpected stderr).
- Line cap 8 KiB in, 64 KiB out (matches `MAX_LINE_BYTES`).
- Exit on stdin EOF. Also exit if the parent process dies (watch the parent with `OpenProcess(SYNCHRONIZE)` + `WaitForSingleObject` on a thread), so no orphan helper survives a crash of Electron.
- The thread that touches windows and the clipboard calls `OleInitialize` / runs as STA where needed.

### Protocol `paste` (unchanged v1, so the TypeScript adapter only changes the spawn line)

- On start: `{"event":"ready","version":1}`. Emit it only after the first `GetForegroundTarget` warm-up call, as the script does today.
- Request: `{"version":1,"id":"<1-20 digits>","op":"capture"|"validate"|"reactivate"|"paste","handle"?:<number>,"processId"?:<number>}`.
- Response: `{"id":"…","ok":true|false,"result":…}`. An invalid request yields `ok:false`; a request without a valid id gets no reply.
- `capture` result:
  - `windowId`: `"0x%016X"` of `GetForegroundWindow`.
  - `processId`: from `GetWindowThreadProcessId`.
  - `executableName`: file name of `QueryFullProcessImageNameW`, with `.exe` appended if missing. Today's `Process.ProcessName` + `.exe` gives the same value.
  - `displayId` and `displayBounds`: `MonitorFromWindow(MONITOR_DEFAULTTONEAREST)` + `GetMonitorInfoW`. `displayId` = `szDevice` (same `\\.\DISPLAYn` string as `Screen.DeviceName`); `displayBounds` = `rcMonitor` in physical pixels.
  - `caretBounds`: `GetGUIThreadInfo` + `ClientToScreen` under `SetThreadDpiAwarenessContext(PER_MONITOR_AWARE_V2)` (= `-4`); width and height at least 1; `null` when there is no caret.
  - Errors: zero foreground window or zero pid means `ok:false`.
- `validate`: `IsWindow` and the pid matches. `IsWindow` false means `false`.
- `reactivate`: `IsWindow`, the pid matches and `SetTargetForeground` succeeds. `SetTargetForeground` = today's logic:
  - `SetForegroundWindow`;
  - otherwise `AttachThreadInput` to the foreground thread, then `BringWindowToTop` + `SetForegroundWindow`, then detach;
  - succeeds only if `GetForegroundWindow` equals the target.
- `paste`:
  - wait for modifier release (Shift, Ctrl, Alt, LWin, RWin via `GetAsyncKeyState`, poll every 15 ms, at most 600 ms), else `"failed"`;
  - re-check that the foreground window and its pid are the target, else `"failed"`;
  - `SendInput` Ctrl down, V down, V up, Ctrl up, then `"unverified"`. This replaces `WScript.Shell.SendKeys('^v')`: same effect, no COM.
- Input validation as in the script: `handle` is an integer in 1…2^53-1 and `processId` an integer in 1…2^31-1, else `ok:false`.

### Protocol `clipboard` (unchanged)

- Input lines are `sequence` or `snapshot`. One output line each:
  - `sequence`: the JSON number from `GetClipboardSequenceNumber`.
  - `snapshot`: `{"sequence":n,"source":…|null,"paths":[…]}`, or `"stale"` if the sequence changed during the read, or `null` on error.
- `source` is resolved from `GetClipboardOwner`, then `GetForegroundWindow`:
  - Owner pid equal to `--owner-pid` gives `{"ownProcess":true}`.
  - Otherwise use the executable path from `QueryFullProcessImageNameW`. The name is `FileDescription`, else `ProductName`, from `GetFileVersionInfoW`/`VerQueryValueW`, else the file name without extension. Cap the name at 160 characters.
  - `windowTitle`: `GetWindowTextW`, at most 512 characters.
- `paths`: `OpenClipboard` (retry a few times for about 50 ms total if it is busy), `IsClipboardFormatAvailable(CF_HDROP)`, `DragQueryFileW`. Return the paths only if there are 100 or fewer, else an empty list.
- No timeouts change on the TypeScript side (1.2 s per request).

### Mode `write-files`

Read a JSON array of strings from stdin. Build a `DROPFILES` structure with wide paths and a double NUL terminator in `GlobalAlloc(GMEM_MOVEABLE)`, then `OpenClipboard`, `EmptyClipboard`, `SetClipboardData(CF_HDROP)`. Optionally also set `Preferred DropEffect` = `DROPEFFECT_COPY` (the .NET `SetFileDropList` does not; keep parity unless tested). Exit code 0 on success, 1 otherwise. The TypeScript caller keeps its 5 s timeout and error code `FILE_CLIPBOARD_WRITE_FAILED`.

### Phase 4 (optional): DPAPI

`CryptProtectData`/`CryptUnprotectData` with entropy `clipboard-manager/desktop-link/v1` and CurrentUser scope must stay byte-compatible with `ProtectedData`, so existing `desktop-link.secret` files remain readable. The native messaging host has now migrated to `native/host` and directly uses reusable `native/dpapi`; the helper should reuse that crate rather than adding another DPAPI implementation or a host-to-helper subprocess.

### Crate layout

```
native/win-helper/
  Cargo.toml          # [[bin]] name = "clipboard-win-helper"; deps: windows (features listed below), serde, serde_json
  src/main.rs         # arg parsing, mode dispatch, parent watchdog
  src/protocol.rs     # request/response types + validation (unit tested, platform-independent)
  src/paste.rs        # capture/validate/reactivate/paste
  src/clipboard.rs    # sequence/snapshot
  src/write_files.rs  # CF_HDROP writer
  # DPAPI support reuses ../dpapi rather than defining a second wrapper.
```

`windows` crate features (approximate): `Win32_Foundation`, `Win32_UI_WindowsAndMessaging`, `Win32_UI_Input_KeyboardAndMouse`, `Win32_UI_HiDpi`, `Win32_Graphics_Gdi`, `Win32_System_Threading`, `Win32_System_DataExchange`, `Win32_System_Memory`, `Win32_System_Ole`, `Win32_UI_Shell`, `Win32_Storage_FileSystem` (version info), `Win32_Security_Cryptography` (phase 4). Release profile: `opt-level = "z"`, `lto = true`, `panic = "abort"`, `strip = true`. A panic must never print content.

### Build and packaging

- `scripts/build-win-helper.mjs`:
  - runs `cargo build --release --target x86_64-pc-windows-msvc` (on Windows), or `cargo xwin build --release --target x86_64-pc-windows-msvc` (cross-compiling from Linux; prefer msvc over gnu for fewer antivirus false positives and no MinGW runtime);
  - copies the result to `dist/win-helper/clipboard-win-helper.exe`.
- `package.json`: `prebuild:electron` runs it next to `build-native-host.mjs --target win-x64`; the standalone `scripts/build-electron.mjs` also builds both before packaging.
- `electron-builder.yml` `extraResources`: add `{ from: "dist/win-helper/clipboard-win-helper.exe", to: "win-helper/clipboard-win-helper.exe" }`.
- `scripts/release-preflight.mjs`: require the file. The code signing step (`WIN_CSC_FILE`) must sign it like the app and the native host.
- Path resolution in main: packaged builds use `path.join(process.resourcesPath, "win-helper", "clipboard-win-helper.exe")`; development uses `dist/win-helper/…` or the env override `CLIPBOARD_WIN_HELPER`. A missing file means readiness `unavailable` (no throw at startup).
- Toolchain: document rustup + target (and `cargo-xwin` if chosen for this later helper) in ARCHITECTURE.md and AGENTS.md. Full Vitest runs now require Cargo for the Rust native-host binary; Windows helper tests can continue using their fake spawn harness until that helper migrates.

### TypeScript changes

- `windows-keystroke-adapter.ts`:
  - delete `WORKER_SCRIPT`, `encodePowerShell` and the PowerShell CLIXML stderr preamble handling;
  - spawn `[helperPath, ["paste"]]`;
  - keep readiness, the 500 ms capture wait, the 120 s hung bound (it could drop to about 10 s once the helper is native), diagnostics, the request/response parsing and the fallbacks;
  - rename the `executable` option default and the comments.
- `windows-clipboard-reader.ts`: spawn `[helperPath, ["clipboard", "--owner-pid", String(process.pid)]]`; delete the script.
- `file-clipboard.ts`: `execFile(helperPath, ["write-files"])` with paths on stdin.
- Phase 4: `desktop-endpoint.ts` `runWindowsPowerShell` becomes `runWinHelper`, also wired in `native-host/`.
- Update the comments in `app-runtime.ts` that mention PowerShell (DPAPI comment near the sync component).

### Focus hand-back without a captured target (do in the same branch)

Today `dismissOverlay` (`app-runtime.ts`) restores focus only through the lease (`paste-runtime-composition.ts` `restoreFocus`). With no lease (opened while the helper was starting, or the helper unavailable), focus stays on nothing after Esc.

Fallback: when the overlay had focus and there is no lease, call `window.minimize()` before `hide()` and leave it minimized and hidden. Restore only on the next explicit open, after settings are ready and before computing placement and showing; Windows `restore()` shows/reactivates even a hidden window. Windows then activates the next window in Z-order on dismissal, usually the previous app. Verify on Windows that:
- it never flashes the taskbar or animates (`skipTaskbar` windows);
- it does nothing when the user dismissed by clicking another window (the blur path must not use it).

With the Rust helper ready in milliseconds this path is rare, but keep it for a blocked helper.

## Tests

- Rust (`cargo test`, platform-independent part): request validation (id pattern, handle/pid bounds, version, line cap), response serialization (exact field names, `0x%016X` format, `caretBounds:null`), DROPFILES encoding (Unicode, spaces, double NUL).
- Existing TypeScript tests keep passing with only spawn-line changes:
  - `tests/unit/electron/windows-keystroke-adapter.test.ts`: fake spawn harness. Delete the assertions about the PowerShell script text and the CLIXML preamble, since they pin removed implementation details.
  - `windows-clipboard-reader.test.ts`, `file-capture.test.ts`, `file-paste.test.ts`, `paste-runtime-fallbacks.test.ts`.
- New unit test: a missing helper path means readiness `unavailable`, overlays open copy-only, and no exception at startup.
- Windows-only (run on the user's PC):
  - `npx tsx tests/windows/paste-matrix.ts --adapter window-keystroke --report artifacts/paste-rust-helper.json`
  - `npx playwright test --config playwright.windows-paste.config.ts`
  - installer smoke `tests/windows/installer-smoke.ts`: the helper is installed, signed, and removed on uninstall.
- Manual Windows check after a cold reboot: press the Tooltip shortcut within 10 s of login; the target chip shows the app name (not "Avvio incolla diretto…"); exported diagnostics show `PASTE_HELPER_READY` with a small `durationMs`.
- Full suites as in AGENTS.md (unit, Electron E2E, browser E2E), `tscdiff` clean.

## Acceptance

- No `powershell.exe` spawned by the app for paste, clipboard reading or file-list writing (phase 4: none at all).
- After a cold login, the first shortcut press opens the overlay with a captured target, and Enter pastes directly.
- Escape after opening without a choice returns focus to the previous window, with or without a lease.
- The installer contains a signed `clipboard-win-helper.exe`; uninstall removes it.
- ARCHITECTURE.md (paste adapter, clipboard reader, packaging, toolchain) and AGENTS.md (test map, toolchain notes) are updated; version bumped with `npm run version:minor`.

## Risks

- Antivirus/SmartScreen reputation of a new unsigned binary: always ship it signed; prefer the msvc target.
- `SendInput` is blocked by UIPI when the target runs elevated and the helper does not. Same limitation as today's SendKeys; the paste result stays `"unverified"` and the clip is already on the clipboard.
- `AttachThreadInput` focus stealing remains best-effort, as today.
- Cross-compiling with `cargo-xwin` downloads the MSVC CRT/SDK headers (license accepted by the tool); building on Windows avoids this.
- The native host DPAPI path (phase 4) touches the installed browser link: test pairing on Windows before shipping.
