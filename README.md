---
lastUpdated: 2026-11-04
---

# Clipboar

Clipboard history for your browser and your Windows desktop. Everything stays on your machine. Encryption is optional, and you can sync history locally between the browser and the desktop app.

> **Why "Clipboar"?** It's a clipboard that hoards everything, like a boar. The UI is in Italian for now. Inside the app the product is still called **ClipBoard Manager**: that identity and the existing profile location were retained for compatibility.

## Features

- **History everywhere**: text, links, code, colors, images and files (desktop), automatically sorted into categories, with custom regex category rules.
- **Fast search**: exact substring search for short queries; queries of four or more characters also use a persistent trigram index for fuzzy matching.
- **Tooltip**: opens a history panel next to the field you are typing in. Paste with the keyboard or the mouse.
- **Quick Armory**: a keyboard-first carousel of pinned or assigned clips, with paste into the original target.
- **[Window suggestions](docs/features/window-suggestions.md) (desktop, opt-in)**: turn on *Suggerisci clip per finestra* in Settings. Repeated pastes move up in unfiltered history and Quick Armory’s Recenti. The app learns locally for the current session. Locking the profile, quitting, or turning the option off clears the learned choices.
- **Quick Paste 1–9**: paste a clip with one shortcut, by assigned slot or by recency.
- **Snippets**: type `::tag` in any web field to expand a tagged clip (browser).
- **Offline OCR**: text in copied images (Italian + English) becomes searchable. Recognition runs locally with Tesseract and no image leaves the machine.
- **Space preview**: open a clip to edit text, transform it, resize images or add snippet tags. In multi-select mode, Space and Enter toggle the highlighted row instead.
- **Encrypted profile (desktop)**: AES-GCM with a passphrase and a recovery key, protected by Windows DPAPI. You can choose a plain profile and enable encryption later.
- **Browser ↔ desktop sync**: pair browsers with the desktop app through a native messaging host. Sync works in both directions, keys are exchanged with authenticated ECDH, and an offline mailbox stores changes until the desktop app comes back.
- **Themes**, compact/card layouts, ignored apps and source-app metadata (Windows).

## Supported platforms

| Component | Platforms |
| --- | --- |
| Browser extension | Chrome, Edge and other Chromium browsers (Manifest V3); Firefox 109+ |
| Desktop app | Windows 10/11 x64 is the current released desktop platform. `npm run build:desktop` can build a Linux `.deb` from source, but the release workflow does not publish Linux desktop artifacts. Native paste, source-app integration and DPAPI are Windows-only. |

## Install

Download files from the [latest release](https://github.com/lodebla/clipboar/releases/latest).

### Desktop app (Windows)

1. Download `Clipboar-Setup-<version>.exe` and run it. It installs for the current user under `%LOCALAPPDATA%\Programs\ClipBoard Manager` and does not need administrator rights.
2. Before running a download, verify its SHA-256 checksum and Authenticode signer using a trusted source. A file being available from the release page is not, by itself, verification.
3. On first start, choose an encrypted or plain profile. If you choose encrypted, store the recovery key somewhere safe. The app then runs from the system tray.

Default desktop shortcuts (change them in Settings → Scorciatoie globali):

| Action | Shortcut |
| --- | --- |
| Tooltip | `Ctrl+Shift+V` |
| Quick Armory | `Ctrl+Shift+K` |
| Pause/resume capture | `Ctrl+Shift+P` |
| Quick Paste 1–9 | `Ctrl+Alt+1` … `Ctrl+Alt+9` |

On Windows, uninstalling keeps the profile in `%APPDATA%\ClipBoard Manager\profile`. Delete that folder to remove the profile data.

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

The installer registers the host for the Firefox extension ID shipped in the manifest. It also registers Chrome and Edge **store** IDs when the release was built with them. An unpacked Chromium extension gets an ID derived from its folder, so register the host for that ID once, from a clone of this repository:

```powershell
# The extension ID is shown on chrome://extensions
npm ci
npm run install:native-host -- --chrome <extension-id> --host "$env:LOCALAPPDATA\Programs\ClipBoard Manager\native-host\clipboard-manager-host.exe"
```

Use `--edge <id>` for Edge. The packaged host resource is under `<install>\native-host\`, not an Electron `resources\native-host\` directory.

## Profile and identity compatibility

The public name remains **Clipboar**. The internal Tauri product and binary names remain **ClipBoard Manager** (`identifier: clipboard-manager`); the existing profile identity is not renamed.

On Windows, user data remains under `%APPDATA%\ClipBoard Manager\`: the shared profile is `profile/`, and per-device settings are in `settings/desktop.json`. The profile keeps its established format: `manifest.json`, `CURRENT`, generation catalogs/settings/slots, enveloped clip/thumbnail/link-preview objects, transactions and mailboxes. Tauri opens the existing profile and profile ID in place rather than importing it to a new format or location.

The Windows runtime uses Chromium-compatible `lockfile` sharing to prevent Tauri and a legacy desktop process from using the profile concurrently. Real Windows runtime qualification is pending; a source build or cross-build is not that qualification. No released Linux legacy desktop supported shared-profile access, so a Linux build does not promise legacy shared-profile compatibility.

## Build from source

Requirements: Node.js `>=22.12.0`, npm `>=10`, and stable Rust/Cargo.

On Linux, install the Tauri build dependencies used by CI:

```bash
sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev \
  libayatana-appindicator3-dev librsvg2-dev patchelf
```

The Windows app always targets `x86_64-pc-windows-msvc`; its standalone native host resource targets Windows GNU. On native Windows, install MSVC Build Tools and the Windows SDK, plus the GNU Rust target and MinGW-w64 for that sidecar. To cross-build the Windows app from Linux, install both Rust targets, `cargo-xwin`, LLVM (`clang-cl`, `lld-link`, `llvm-rc`, `llvm-lib`, `llvm-ar`), Ninja, and MinGW-w64 (`x86_64-w64-mingw32-gcc`). Keep cargo-xwin's default `clang-cl` driver: QuickJS's MSVC build uses C11 compiler switches that the Unix-style `clang` driver does not accept.

```bash
git clone https://github.com/lodebla/clipboar.git
cd clipboar
npm ci
```

| Task | Command | Output |
| --- | --- | --- |
| Chrome extension | `npm run build:extension:chrome` | `dist/bex-chrome/` |
| Firefox extension | `npm run build:extension:firefox` | `dist/bex-firefox/` |
| Regenerate desktop and extension icons from `src/assets/clipboar.svg` | `npm run generate:icons` | `src-tauri/icons/`, `src-bex/icons/` |
| Desktop UI | `npm run build:desktop-ui` | `dist/desktop-ui/` |
| Linux desktop `.deb` | `npm run build:desktop` | `native/target/release/bundle/deb/` |
| Windows desktop NSIS installer | `npm run build:desktop:windows` | `<CARGO_TARGET_DIR>/x86_64-pc-windows-msvc/release/bundle/nsis/ClipBoard Manager_<version>_x64-setup.exe` |
| Development native host | `npm run build:native-host` | `dist/native-host/clipboard-manager-host[.exe]` |
| Run the desktop app in development | `npm run dev:desktop` | Tauri app with Vite UI at `http://127.0.0.1:9000` |
| Extension UI with mocked browser APIs | `npm run dev` | `http://localhost:9000/` |

The build wrappers use `native/target` by default; set `CARGO_TARGET_DIR` to change it. On Windows the app executable is `clipboar.exe` (`mainBinaryName` in `src-tauri/tauri.windows.conf.json`); the product name, install folder `%LOCALAPPDATA%\ClipBoard Manager`, shortcuts and the Run value `ClipBoard Manager` keep the `ClipBoard Manager` name. Releases up to 0.13.0 installed `ClipBoard Manager.exe`, the name the Electron app also uses; the installer stops and removes that old file on upgrade.

`npm run build:desktop:windows` can produce an unsigned local bundle. A signed local release build must run on Windows with `WIN_CSC_FILE` pointing to a PFX and `WIN_CSC_KEY_PASSWORD` set; `npm run release:desktop:windows` also requires `CLIPBOARD_CHROME_EXTENSION_ID` and `CLIPBOARD_EDGE_EXTENSION_ID` and verifies the packaged signatures and installer hash. This command validates but does not publish.

The hosted [release workflow](.github/workflows/release.yml) runs for a `v<package.json version>` tag and first checks that the tag matches `package.json`. It builds Chrome and Firefox extension zips plus the Windows NSIS installer, then publishes SHA-256 checksums. Configure repository variables `CLIPBOARD_CHROME_EXTENSION_ID` and `CLIPBOARD_EDGE_EXTENSION_ID`, and secrets `WIN_CSC_BASE64` and `WIN_CSC_KEY_PASSWORD`; the workflow requires the signing certificate. Tauri names the generated installer `ClipBoard Manager_<version>_x64-setup.exe` under `<CARGO_TARGET_DIR>/x86_64-pc-windows-msvc/release/bundle/nsis/`; the workflow copies it to `Clipboar-Setup-<version>.exe`.

The production extension entry is `popup.html`, emitted as `www/index.html` in each extension output; only the debug `index.html` installs mocked browser APIs. Desktop UI builds contain separate `tooltip.html`, `armory.html`, `settings.html`, and `first-run.html` surfaces.

### Tauri desktop runtime and Rust data core

`src-tauri/` is the production Tauri v2/Rust desktop application and data-core workspace. The renderer remains Preact/Vite, shared with the extension. `native/` contains the Rust native messaging host and Windows helper; `scripts/rust-fixtures/` uses pinned legacy TypeScript source archives as compatibility oracles, not production desktop dependencies.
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
are deterministic test data, never real user credentials. CurrentUser DPAPI-backed key
interoperability and legacy-runtime profile ownership still require real Windows qualification.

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
an exhaustive locale/timezone proof. Real Windows named-pipe, CurrentUser DPAPI-backed
profile-key and legacy-runtime ownership qualification require a Windows account and have not
been established by a cross-build. The frozen TS/native protocol also accepts fractional
operation HLC times while requiring safe-integer ACK-vector times. Both domains are covered
separately; the host protocol is not relaxed to hide that constraint.

## Tests

```bash
npm run test:security               # Rust security and IPC-boundary tests
npm run test:rust                   # native/ and src-tauri/ Rust workspaces, including crash recovery
npx vitest run                      # tests/unit/ and tests/windows/ TypeScript suites
npm run build:extension:chrome && npm run test:e2e
# Linux Tauri/WebDriver E2E; requires tauri-driver, WebKitWebDriver, Xvfb, openbox, wmctrl and xdotool:
CARGO_TARGET_DIR="$PWD/native/target" xvfb-run -a npm run test:desktop:e2e
```

The browser E2E suite uses `tests/e2e/`; the Tauri desktop E2E suite uses `tests/e2e-desktop/` and Playwright as runner with WebDriverIO, `tauri-driver`, and WebKitWebDriver. Install Chromium for the browser suite with `npx playwright install chromium`. The Tauri test setup builds with its test-only `e2e` feature and loopback control harness; it does not register a real native host or real autostart.

Set `CLIPBOARD_DESKTOP_E2E_RELEASE=1` for optimized desktop performance runs. `CLIPBOARD_DESKTOP_E2E_SKIP_BUILD=1` explicitly reuses current, complete artifacts; use it only after building the app with `e2e,custom-protocol`. Rust workspace tests can replace the debug executable without those features, so keep the default rebuild after those tests or source changes.

[docs/perf/tauri-vs-electron.md](docs/perf/tauri-vs-electron.md) compares the Tauri and Electron desktops on one Linux machine:

- Tauri ships about 9× smaller on disk and its `.deb` is 15.1 MiB.
- Tauri queries are 3–7× faster.
- Tauri starts slower (1.4 s vs 0.28 s on an empty profile), uses about 28% more idle PSS, and has a higher p95 when opening the Tooltip and Armory.

`scripts/perf/tauri-measure.ts` and `scripts/perf/electron-runner.ts` reproduce it.

On a real, interactive Windows account, run the paste matrix with:

```powershell
npm run test:windows-paste -- --adapter window-keystroke --report artifacts/paste-window-keystroke.json
```

The matrix uses the foreground window and system clipboard; `--dry-run` is not a real Windows qualification. Building an installer is not an installer smoke test.

## Project layout

| Path | Contents |
| --- | --- |
| `src/` | Preact/Vite renderer shared by the extension and desktop windows; pure shared logic in `src/shared/` |
| `src-bex/` | Browser extension: manifest, background service worker, content script, Tooltip, Quick Armory |
| `native/` | Rust native messaging host, Windows helper and DPAPI crate |
| `src-tauri/` | Tauri v2 desktop runtime, Rust profile store, crypto, services, sync and platform crates |
| `scripts/` | Build, version synchronization, release and native-host install scripts |
| `tests/` | Vitest, browser and Tauri desktop E2E, Rust integration and Windows qualification suites |

[ARCHITECTURE.md](ARCHITECTURE.md) describes data flow, storage, crypto and sync in detail.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Lorenzo De Blasiis.

Bundled third-party components keep their own licenses. One example is Tesseract OCR, its core and its language models (Apache-2.0), in `src-bex/assets/ocr/` and `vendor/ocr-desktop/`.
