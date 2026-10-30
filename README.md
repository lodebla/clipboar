---
lastUpdated: 2026-10-28
---

# Clipboar

Clipboard history for your browser and your Windows desktop. Everything stays on your machine. Encryption is optional, and you can sync history locally between the browser and the desktop app.

> **Why "Clipboar"?** It's a clipboard that hoards everything, like a boar. The UI is in Italian for now. Inside the app the product is still called **ClipBoard Manager**: that name sets the install folder and the profile location of existing installs, so it was not renamed.

## Features

- **History everywhere**: text, links, code, colors, images and files (desktop), automatically sorted into categories, with custom regex category rules.
- **Fast search**: exact substring search for short queries; queries of four or more characters also use a persistent trigram index for fuzzy matching.
- **Tooltip**: opens a history panel next to the field you are typing in. Paste with the keyboard or the mouse.
- **Quick Armory**: a keyboard-first carousel of pinned or assigned clips, with paste into the original target.
- **Quick Paste 1–9**: paste a clip with one shortcut, by assigned slot or by recency.
- **Snippets**: type `::tag` in any web field to expand a tagged clip (browser).
- **Offline OCR**: text in copied images (Italian + English) becomes searchable. Recognition runs locally with Tesseract and no image leaves the machine.
- **Space preview**: open a clip in an overlay to edit text, apply text transforms, resize images and add snippet tags.
- **Encrypted profile (desktop)**: AES-GCM with a passphrase and a recovery key, protected by Windows DPAPI. You can choose a plain profile and enable encryption later.
- **Browser ↔ desktop sync**: pair browsers with the desktop app through a native messaging host. Sync works in both directions, keys are exchanged with authenticated ECDH, and an offline mailbox stores changes until the desktop app comes back.
- **Themes**, compact/card layouts, ignored apps and source-app metadata (Windows).

## Supported platforms

| Component | Platforms |
| --- | --- |
| Browser extension | Chrome, Edge and other Chromium browsers (Manifest V3); Firefox 109+ |
| Desktop app | Windows 10/11 x64. Linux and macOS can run it from source for development, but native paste, source app and DPAPI are Windows only. |

## Install

Download the files from the [latest release](https://github.com/lodebla/clipboar/releases/latest).

### Desktop app (Windows)

1. Download `Clipboar-Setup-<version>.exe` and run it. It installs only for the current user (`%LOCALAPPDATA%\Programs\clipboard-manager`) and does not need administrator rights.
2. Release builds are not code-signed yet, so Windows SmartScreen may show a warning. Choose **More info → Run anyway**. You can check the download against `SHA256SUMS.txt`.
3. On first start, choose an encrypted or plain profile. If you choose encrypted, store the recovery key somewhere safe. The app then runs from the system tray.

Default desktop shortcuts (change them in Settings → Scorciatoie globali):

| Action | Shortcut |
| --- | --- |
| Tooltip | `Ctrl+Shift+V` |
| Quick Armory | `Ctrl+Shift+K` |
| Pause/resume capture | `Ctrl+Shift+P` |
| Quick Paste 1–9 | `Ctrl+Alt+1` … `Ctrl+Alt+9` |

Uninstalling keeps your profile in `%APPDATA%\ClipBoard Manager`. Delete that folder to remove all data.

### Browser extension

The extension is not on the browser stores yet. Install it manually:

**Chrome / Edge / Brave**

1. Download `Clipboar-<version>-chrome.zip` and extract it to a permanent folder. The browser loads the extension from that folder.
2. Open `chrome://extensions` (or `edge://extensions`), turn on **Developer mode**, click **Load unpacked** and select the extracted folder.

**Firefox**

Firefox installs only signed add-ons permanently. With the unsigned `Clipboar-<version>-firefox.zip` you can:

- load it temporarily: open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → select the zip. It is removed when Firefox restarts.
- or install it in Firefox Developer Edition/Nightly after setting `xpinstall.signatures.required` to `false` in `about:config`.

Default browser shortcuts: Tooltip `Ctrl+Shift+V` (Firefox `Ctrl+Alt+V`), Quick Armory `Ctrl+Shift+K` (Firefox `Ctrl+Alt+K`), popup `Ctrl+Shift+Y`. Change them at `chrome://extensions/shortcuts` or in Firefox → Add-ons → Manage Extension Shortcuts.

### Pair the browser with the desktop app

On startup the desktop app registers its native messaging host for the browsers it was built for. Then:

1. In the desktop app, open Settings → **Browser associati** to get a pairing code.
2. In the extension popup, open Settings → **App desktop**, enter the code and confirm it.

The installer registers the host for the Firefox extension ID shipped in the manifest. It also registers Chrome and Edge **store** IDs when the release was built with them. An unpacked Chromium extension gets an ID derived from its folder, so you must register the host for that ID once, from a clone of this repository:

```powershell
# The extension ID is shown on chrome://extensions
npm ci
npm run install:native-host -- --chrome <extension-id> --host "$env:LOCALAPPDATA\Programs\clipboard-manager\resources\native-host\clipboard-manager-host.exe"
```

Use `--edge <id>` for Edge.

## Build from source

Requirements: Node.js `^20.19` or `>=22.12`, npm 10+, and stable Rust/Cargo. The Windows native host needs `rustup target add x86_64-pc-windows-gnu` and MinGW-w64 (`x86_64-w64-mingw32-gcc`). Building the Windows installer on Linux also needs Wine (including wine32); the Rust host cross-build itself does not use Wine.

```bash
git clone https://github.com/lodebla/clipboar.git
cd clipboar
npm ci
```

| Task | Command | Output |
| --- | --- | --- |
| Chrome/Edge extension | `npm run build:extension:chrome` | `dist/bex-chrome/` |
| Firefox extension | `npm run build:extension:firefox` | `dist/bex-firefox/` |
| Windows installer | `npm run build:electron` | `dist/electron/Packaged/` |
| Development native host | `npm run build:native-host` | `dist/native-host/clipboard-manager-host[.exe]` |
| Windows native host | `npm run build:native-host:windows` | `dist/native-host/clipboard-manager-host.exe` |
| Desktop UI bundle | `npm run build:desktop-ui` | `dist/desktop-ui/` |
| Run the unpackaged desktop app | `node scripts/build-electron.mjs --skip-pkg && npx electron dist/electron/UnPackaged` | `dist/electron/UnPackaged/` |
| Extension UI in a normal tab (mocked browser APIs) | `npm run dev` | `http://localhost:9000/` |

`npm run build:electron` first compiles the standalone Rust host (`scripts/build-native-host.mjs --target win-x64`) and Windows helper (`scripts/build-win-helper.mjs`), builds the desktop UI and Electron main/preload bundles, then packages a Windows installer through `electron-builder.yml`. To register the host for store-published extensions, set `CLIPBOARD_CHROME_EXTENSION_ID` / `CLIPBOARD_EDGE_EXTENSION_ID` before building. Signed release builds (`npm run build:electron:release`) also need `WIN_CSC_FILE` and `WIN_CSC_KEY_PASSWORD`.

The production extension entry is `popup.html`, emitted as `www/index.html` in each extension output; only the debug `index.html` installs mocked browser APIs. Desktop UI builds contain separate `tooltip.html`, `armory.html`, `settings.html`, and `first-run.html` surfaces.

### Rust desktop data core

`src-tauri/` contains the runtime-independent data core for the Tauri migration: contracts and
validation, profile crypto, the durable history/settings store, and desktop link/pairing/sync.
It does not replace the running Electron shell yet. The existing TypeScript implementation is
the compatibility oracle; fixture producers import the production modules directly.
Undo tombstones retain payloads and thumbnails staged and deleted in the same transaction,
including `Put` followed by `Delete` or `Clear`, until restore/expiry.

```bash
# A shared target directory avoids compiling the reusable native crates twice.
export CARGO_TARGET_DIR="$PWD/native/target"
export CARGO_BUILD_JOBS=2
export TZ=UTC # Pin the golden calendar-query boundary, not the production app's timezone.
nice -n 10 cargo build --manifest-path native/Cargo.toml -p clipboard-manager-host
nice -n 10 cargo test --manifest-path native/Cargo.toml --workspace
export CLIPBOARD_NATIVE_HOST_BINARY="$CARGO_TARGET_DIR/debug/clipboard-manager-host"
npx tsx scripts/rust-fixtures/generate.ts --check
nice -n 10 cargo test --manifest-path src-tauri/Cargo.toml --workspace
nice -n 10 cargo clippy --manifest-path src-tauri/Cargo.toml --workspace --all-targets -- -D warnings
# These opt-in tests actually start Node and open Rust output with the TS repository/crypto.
nice -n 10 cargo test --manifest-path src-tauri/Cargo.toml -p desktop-store --test ts_interop -- --ignored
nice -n 10 cargo test --manifest-path src-tauri/Cargo.toml -p desktop-crypto --test handoff rust_reply_is_verified_and_opened_by_real_ts -- --ignored
```

Regenerate fixtures deliberately with `npx tsx scripts/rust-fixtures/generate.ts --write`.
`--check` regenerates into a temporary directory, verifies frozen randomized signatures
semantically, and rejects changed fixture bytes or oracle provenance. Fixture keys and secrets
are deterministic test data, never real user credentials. Live Electron SafeStorage/DPAPI
interoperability additionally requires Windows under the same user account.

For matched profile benchmarks (10,000 text items and 500 deterministic 96×96 PNGs):

```bash
npx tsx scripts/rust-fixtures/benchmark.ts --prepare /tmp/clipboard-core-bench
npx tsx scripts/rust-fixtures/benchmark.ts --run /tmp/clipboard-core-bench
nice -n 10 cargo run --release --manifest-path src-tauri/Cargo.toml -p desktop-store --example benchmark -- /tmp/clipboard-core-bench
```

Measured on Linux x64, Intel i7-4510U, Node 24.22.1 and Rust 1.99.1, with `TZ=UTC`:

| Data-core operation | TypeScript (ms) | Rust release (ms) | Rust comparison |
|---|---:|---:|---|
| Open the 10,500-item profile | 5,862.28 | 1,700.50 | 3.45× faster |
| Query `benchmark needle`, page limit 30 | 13.073 | 0.335 | 39.01× faster |
| Commit one new text capture | 3,933.72 | 376.82 | 10.44× faster |

Each implementation uses an independent copy of the same real TS-written plain profile.
Preparation, copying and compilation are excluded; the filesystem cache is warm.
Results are upper-middle sample medians: five fresh-store opens, twenty queries after one
warm-up query, and five individual durable commits. These measure repository operations,
not application startup or OS clipboard latency. These are matched data-core measurements,
not a blanket Rust speedup claim.

The ordered Rust optimization run used the same prepared source profile and methodology:

| Cumulative Rust stage | Open (ms) | Warm query (ms) | Capture (ms) |
|---|---:|---:|---:|
| Before optimizations | 1,700.40 | 17.784 | 3,424.02 |
| 1. Cache validated retained-generation chain | 1,786.38 | 18.624 | 1,160.98 |
| 2. Share catalog entries/search text; update changed documents | 1,714.79 | 18.351 | 1,138.02 |
| 3. Stream byte-compatible JSON and digests | 1,654.44 | 20.714 | 551.78 |
| 4. Batch directory fsyncs before publication | 2,210.86 | 19.862 | 533.33 |
| 5. Intersect postings; cache eligibility/facets; select top-k | 3,109.44 | 0.314 | 531.09 |
| Stream independent catalog/search files concurrently | 1,647.15 | 0.338 | 472.38 |
| Overlap documents digest with catalog stream (final) | 1,700.50 | 0.335 | 376.82 |

The final five capture samples were 394.31, 367.80, 371.64, 396.55 and 376.82 ms.
Full catalogs/search snapshots are still written in the existing format; fixture-profile tests
compare the streamed bytes and documents digest with the previous Value-based encoder.
Every file fsync is retained. The journal is durable before staged writes, each affected
directory (including new ancestor links) is flushed before `COMMITTED`, and `COMMITTED`
and `CURRENT` each retain their final file/parent-directory fsyncs.

The checked corpus contains 1,895 TS-produced files, all 61 IPC channels and seven events,
31 search-page vectors, and plain/encrypted/legacy profile generations. Opt-in reverse tests
open new and mutated Rust-written plain/encrypted generations with the real TS repository,
write back from TS, and reopen in Rust. The sync test starts the actual native host and
exercises authentication, PUSH/PULL/ACK and oversized CHUNK relay into the durable store.

Remaining validation limits are explicit: the corpus pins `en-US`/UTC/Unicode 17 and is not
an exhaustive locale/timezone proof; real Windows named-pipe, CurrentUser DPAPI and Electron
SafeStorage execution still require Windows validation. The frozen TS/native protocol also
accepts fractional operation HLC times while requiring safe-integer ACK-vector times.
Both domains are covered separately; the host protocol is not relaxed to hide that constraint.

## Tests

```bash
cargo test --manifest-path native/Cargo.toml --workspace
cargo clippy --manifest-path native/Cargo.toml -- -D warnings
npx vitest run                         # unit, security, integration (≈2000 tests)
# Vitest global setup builds the Rust host before binary integration tests.
npm run build:extension:chrome && npm run test:e2e   # extension E2E (headed Chromium)
npx playwright test --config playwright.electron.config.ts  # desktop E2E
```

Windows-only gates (real paste matrix, installer smoke test) are described in [docs/windows-desktop-validation.md](docs/windows-desktop-validation.md).

## Project layout

| Path | Contents |
| --- | --- |
| `src/` | Preact/Vite UI shared by the popup and desktop windows; pure shared logic in `src/shared/` |
| `src-bex/` | Browser extension: manifest, background service worker, content script, Tooltip, Quick Armory |
| `src-electron/` | Electron main process: clipboard watcher, encrypted repository, paste runtime, sync, shortcuts |
| `native/` | Rust workspace: standalone native messaging host and reusable Windows DPAPI crate |
| `src-tauri/` | Rust desktop data-core workspace and TS-generated compatibility fixtures |
| `scripts/` | Build, version and native-host install scripts |
| `tests/` | Vitest and Playwright suites |

[ARCHITECTURE.md](ARCHITECTURE.md) describes data flow, storage, crypto and sync in detail.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Lorenzo De Blasiis.

Bundled third-party components keep their own licenses. One example is Tesseract OCR, its core and its language models (Apache-2.0), in `src-bex/assets/ocr/` and `vendor/ocr-desktop/`.
