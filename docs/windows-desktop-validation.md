# Windows desktop validation procedure

This procedure closes the Windows-only gates in `docs/plans/desktop-app-implementation-plan.md` (Tasks 6, 14, 15, 17, and 18). Run it in an interactive Windows session reserved for testing. The paste tests activate other applications and change the system clipboard.

## Prepare the test session

1. Use a disposable Windows user or VM for installer tests. `installer-smoke.ts` installs, repairs, stops, and uninstalls the per-user app. It refuses to start when it detects an existing install, profile, native-host registration, or login entry.
2. Install Node/npm, the project dependencies (`npm ci` in a clean checkout), and Playwright Chromium (`npx playwright install chromium`). Confirm Chromium starts before the browser suite. Chrome, Edge, Firefox, VS Code, Word, and Teams or Slack are needed for the full paste matrix.
3. Have the published Chrome and Edge extension IDs available as `CLIPBOARD_CHROME_EXTENSION_ID` and `CLIPBOARD_EDGE_EXTENSION_ID`. Both must be 32 lowercase letters from `a` through `p`. The Firefox ID comes from the extension manifest. Pair and test the actual extension builds that will ship.
4. Keep a previous installer if upgrade coverage is required. Use test data only; record the app version, Windows build, browser versions, and whether Teams or Slack was tested.

## Tauri desktop build and packaging

`package.json` is the release-version source of truth. The `prebuild:desktop` and `prebuild:desktop:windows` lifecycle hooks synchronize it into the extension manifest, TypeScript version, Tauri configuration, Cargo package metadata, and lockfiles. Release wrappers do not enable the test-only `e2e` feature.

```powershell
npm run dev:desktop
npm run build:desktop
npm run build:desktop:windows
```

`dev:desktop` starts the Tauri shell and its Vite UI on `127.0.0.1:9000`. `build:desktop` produces a Linux `.deb` with the standalone native host. `build:desktop:windows` stages the Windows GNU native host as a separate resource, then builds the Tauri application and NSIS bundle for `x86_64-pc-windows-msvc`; on Linux/macOS it uses `cargo-xwin`. Use Tauri's supported MSVC target for the app bundle, not the host's GNU target. `CARGO_TARGET_DIR`, when set, is shared by the Cargo build steps. The direct `tauri:dev` and `tauri:build` scripts are available for Tauri CLI work; use the platform wrappers for distributable bundles.

On Linux, the Windows wrapper uses `cargo-xwin` with its LLVM `clang` backend and `lld-link` to build the supported `x86_64-pc-windows-msvc` Tauri application. Install both Windows Rust targets, `cargo-xwin`, LLVM tools (`clang`, `lld-link`, `llvm-rc`, `llvm-lib`, and `llvm-ar`), Ninja, and MinGW-w64 (`x86_64-w64-mingw32-gcc`) for the standalone GNU resources:

```sh
rustup target add x86_64-pc-windows-msvc x86_64-pc-windows-gnu
cargo install --locked cargo-xwin
cargo xwin cache windows-msvc-sysroot
CARGO_TARGET_DIR=/path/to/shared-cargo-target npm run build:desktop:windows
```

The sysroot cache command is optional when online; `cargo-xwin` fetches it on demand. On native Windows, install MSVC Build Tools and the Windows SDK for the Tauri bundle, plus the GNU Rust target and MinGW-w64 for the standalone resources, then run `npm run build:desktop:windows`.

The Windows bundle is a current-user NSIS installer under `%LOCALAPPDATA%\ClipBoard Manager`. It embeds the WebView2 bootstrapper (about 1.8 MB; internet required, not the roughly 127 MB offline installer). The standalone host is bundled under `resources\native-host`; the Windows clipboard and paste code is linked into the app, which ships no helper executable. The existing profile stays at `%APPDATA%\ClipBoard Manager\profile`; host manifests are in `%LOCALAPPDATA%\ClipBoardManager\native-host`.

The Tauri installer does not run or remove the older Electron installer, and it does not delete the Electron installation or profile. They install side by side: the installer smoke expects the Electron app at `%LOCALAPPDATA%\Programs\clipboard-manager` and the Tauri app at `%LOCALAPPDATA%\ClipBoard Manager`. Both use the existing per-user profile location. Tauri uninstall removes only its own browser host registrations when the registry value still points at its manifest, and removes the `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value named exactly `ClipBoard Manager` (and matching StartupApproved entry) only when it still contains the Tauri executable command. It preserves the profile and unrelated installs/data.

For a local unsigned Windows package, run `npm run build:desktop:windows`; without signing credentials the signing hook explicitly leaves binaries unsigned. Signed release validation is a separate Windows-only operation:

```powershell
$env:CLIPBOARD_CHROME_EXTENSION_ID = "<published Chrome extension ID>"
$env:CLIPBOARD_EDGE_EXTENSION_ID = "<published Edge extension ID>"
$env:WIN_CSC_FILE = "C:\secure\release.pfx"
$env:WIN_CSC_KEY_PASSWORD = "<secret from the release secret store>"
npm run release:desktop:windows
```

The release command requires valid published Chrome/Edge IDs, the Firefox ID in `src-bex/manifest.json`, and a readable PFX plus password. It builds the bundle, checks the exact staged IDs, and verifies every embedded Authenticode signature on the standalone host, app executable, and installer against a signer leaf in the supplied PFX; chain roots and timestamp certificates are not treated as executable signers. It then reports the installer SHA-256 and never publishes artifacts. Do not put the password in logs or reports. `WIN_CSC_FILE` and `WIN_CSC_KEY_PASSWORD` must be set together; release preflight must pass on Windows before treating the installer as signed.

## Automated suites

Run from the repository root, and keep each complete log/report:

```powershell
npm run version:sync
npm run test:release
npm run test:desktop:e2e
npx playwright test tests/e2e/armory-navigation.spec.ts tests/e2e/armory-paste.spec.ts tests/e2e/armory-reactivity.spec.ts tests/e2e/content-script-armory.spec.ts tests/e2e/tooltip-navigation.spec.ts tests/e2e/tooltip-search-performance.spec.ts
npx playwright test --config playwright.windows-paste.config.ts
npx tsx tests/windows/paste-matrix.ts --adapter window-keystroke --report artifacts/paste-window-keystroke.json
```

The matrix must be complete: at least 98% overall success, at least 95% for each required app, and P95 under 450 ms. It runs 30 repetitions per supported text case and 10 per image case. Teams/Slack prompts for operator verdicts. A subset or a skipped required app is not a release pass. If the baseline fails, follow Task 15's adapter escalation using the exact failing cases; do not select another adapter without a passing full report.

The browser suite normally opens Chromium minimized and off screen. If it cannot start or the extension service worker does not appear, record that as an environment failure; it does not count as a passed test.

## App and browser checks

1. Start the installed app from a clean profile. Complete first run with an explicit plain or encrypted choice. For an encrypted profile, verify the recovery key and a wrong-key rejection. Restart: the app should return to the tray without replaying first run. Verify login start, disable it in Settings, then verify the opt-out after restart.
2. In Notepad, Chrome, Edge, Firefox, VS Code, Word, and Teams or Slack, focus an editable field before opening Tooltip and Quick Armory. Verify target label and paste of plain text, Unicode, multiline text, caret insertion, and selection replacement. Use images where the target accepts them. Verify a closed target gives a copy fallback with a Windows notification and never pastes into a different foreground window.
3. Navigate Armory cards with arrows and number keys, then cancel with Escape: the clipboard must not change. Confirm a clip with retention enabled and verify it remains available for a later `Ctrl+V`. With retention disabled, verify a successful paste restores the prior clipboard after the settle period, while an external clipboard change is preserved. A failed injection should leave the selected clip available for manual paste.
4. Pair Chrome, Edge, and Firefox separately. In each, verify native-host `HELLO`, live clipboard sync in both directions, offline queue and one-time application after reconnect, pin/delete propagation, and conflict convergence. Lock the desktop profile, unlock with the recovery key, and revoke a browser; the revoked browser must lose access while the others remain paired.
5. Confirm Tooltip warm-open P95 is at most 250 ms, history query P95 at most 150 ms, and Armory open P95 at most 120 ms on the Windows scale fixture (10,000 texts and 500 images). Preserve the test output with the paste report.

A paste that went through is `confirmed` or `injected-unverified`, and the user sees nothing new. `injected-unverified` means the app sent Ctrl+V to the target window it brought back to the foreground, but Windows does not confirm that the target accepted the keystroke: a read-only field, a control that ignores Ctrl+V or a window that drops synthetic input looks the same. If nothing appears, the Tooltip (and Quick Armory with retention on) has left the clip on the clipboard for a manual Ctrl+V. Every other outcome after the panel has hidden (target closed, foreground refused, keystroke rejected) shows a Windows notification from ClipBoard Manager in Italian, for example «Incolla non consentito: la clip è negli appunti, incolla con Ctrl+V.»; a refusal while the panel is still open is shown in the panel.

## Installer and final release

### Verifica rapida delle aperture (profilo esistente)

Questa verifica usa l'app normalmente, senza eseguire lo smoke test dell'installer.

1. Dopo aver installato la nuova build, chiudi l'app precedente dal menu della tray e avvia la nuova. Per misurare le riaperture, attendi 15 secondi perché il componente Windows e le finestre nascoste si preparino. Il test di apertura immediata dopo l'avvio è previsto al punto 6.
2. Copia un testo di prova da Blocco note. Apri il Tooltip con la scorciatoia configurata: annota il tempo fino alla comparsa e ripeti cinque volte. Verifica che il testo copiato compaia nella cronologia.
3. Con Blocco note ancora aperto, seleziona una clip nel Tooltip e conferma. Verifica che venga incollata nello stesso documento. Se il componente Windows non è ancora pronto, l'apertura attende la cattura della destinazione (entro il limite di avvio di 15 secondi) prima di mostrare l'overlay. Confermando una clip, questa deve essere incollata nel campo originale; la sola copia rimane il ripiego se il componente fallisce o la destinazione non è disponibile.
4. Apri Impostazioni dalla tray, chiudile e riaprile cinque volte. I controlli principali devono comparire senza attendere diagnostica o miniature. Annota separatamente la prima apertura e le successive.
5. Con un profilo cifrato, inserisci un valore di prova nel campo passphrase, chiudi Impostazioni e riaprile: il campo deve essere vuoto. Verifica anche apertura, sblocco e nuova chiusura con il profilo bloccato.
6. Chiudi l'app dalla tray: non deve restare un processo PowerShell del componente di incolla. Riavvia e ripeti apertura e incolla, includendo una pressione rapida della scorciatoia subito dopo l'avvio.

Riporta versione, prima apertura, riaperture e risultato dell'incolla. Il tempo misurato nei test con un adattatore simulato non certifica il tempo del componente Windows reale.

### CI first start (unsigned installer)

The `windows-first-start` CI job runs `tests/windows/first-start-smoke.ps1` on a fresh `windows-latest` runner after `windows-installer`, one step per phase; phases that change machine state refuse to run unless `GITHUB_ACTIONS=true` and `RUNNER_ENVIRONMENT=github-hosted`. It removes the runner's Defender exclusions, turns real-time protection on, updates definitions, requires an EICAR detection as positive control and scans the installer. It then enables process-creation auditing (Security event 4688) and audit-policy-change auditing (4719), each with a positive control, plants foreign browser-host registrations (a Chrome registration of the same host name pointing at another host, a sibling host key under Mozilla's) and installs with `/S`; no app, host, helper, install-folder program or shell may be created during the install (checked on 4688 events, not only on live processes). It completes the first run (plain profile, pairing postponed) through the WebView2 DevTools protocol, opened for that one launch by the HKLM `AdditionalBrowserArguments` policy, since runner processes are elevated. The ready signal is the sync pipe `\\.\pipe\clipboard-manager-<id>`, the last start-up step; at ready and 30 s later the launched process must be alive and be the only app instance. The job times 5 cold starts (standby list purged) and 5 warm ones, samples process-tree memory 30 s after ready, starts the app once more with its Firefox host key denied to everyone (start-up must continue and log `NATIVE_HOST_REGISTRATION_FAILED` without user paths), scans the installed folder, uninstalls with `/S` while the app runs 30 s past ready, and checks Defender's detection history after the last launch. The browser-host keys are snapshotted in both registry views before the install, after every launch and after the uninstall; `tests/windows/first-start-registry.json` holds the state the app produced on the runner before its registry access moved in process (`tauri` at f6298ec), and the first start and the uninstall must reproduce it exactly, while every later start must leave values and key last-write times unchanged. The audit replays 4688 as process instances (pid plus event record) and applies an allow-list to every process an app launch tree creates: WebView2 (`msedgewebview2.exe` from the runtime folder) and, on the first start and the registry-error start only, the app's own `clipboard-manager-host.exe` with the `conhost.exe` Windows gives that console program; anything else fails with its command line. It also fails if a shell started outside the runner's own tree during a launch (WMI, COM, scheduler), if the uninstall clean-up (`--cleanup-owned-registration`) started a process, if a harness canary process is missing from the log, if the audit policy changed after setup, or if a launch was observed less than 30 s after ready; after uninstall no live process whose latest creation event belongs to a launch tree may run. The `windows-registry-port` job runs the `RegistryPort` contract tests against the real `HKCU` registry. The job summary holds the numbers; the `windows-first-start-diagnostics` artifact holds logs, the 4688 export, registry snapshots and screenshots. It does not replace the disposable-account installer smoke below: the runner session is elevated, has no legacy install, and does not test upgrades or paste.

The `windows-standard-user` CI job runs the same script with `FIRST_START_STANDARD_USER=clipuser`. Its `standard-user` phase creates that local user (member of Users only, not of Administrators) and keeps its profile hive loaded for the job with a `PING.EXE` process run as that user. Every install, app start and uninstall is then started as that user runas-style, through `CreateProcessWithLogonW` with the user's own profile environment, from the runner's elevated shell into the runner's interactive console session (winsta0\default). The user has no Winlogon logon of its own (no explorer shell, no Run-key autostart at logon), shares the desktop and the clipboard with the runner's account, and nobody could answer a UAC prompt. The job installs per user with `/S`, completes the first run through WebView2 DevTools, starts the app a second time, and uninstalls with the app running. It requires real-time protection on before and at the end of every launch, the same 4688 allow-list, the user's name with a token that is not elevated (4688 elevation type, integrity at most Medium) for every installer, app-tree and uninstaller process, and no `consent.exe`. A global object-access SACL (`auditpol /resourceSACL`) logs every file and registry write of that user. Writes outside its profile and its HKCU fail the job, and so does any denied access. The one exception is the WebView2 runtime's own usage key `HKLM\SOFTWARE\Wow6432Node\Microsoft\EdgeUpdate\ClientStateMedium\{F3017226-…}`, whose ACL grants SetValue to `NT AUTHORITY\INTERACTIVE`. As a positive control, the user writes a file and a registry value outside its profile at audit setup and at the end, and both must be logged. On the second start the job reads the window `clipboard-manager-siw` of the single-instance plugin through the Windows API. It is a 16×16 layered `WS_POPUP` with `WS_EX_TOOLWINDOW|WS_EX_NOACTIVATE|WS_EX_TRANSPARENT`. No layered attributes are set on it, so it is never drawn: the pixels under it must be the same before and after the app stops, hit testing must pass through it, and the shell's tool-window rule keeps it out of the taskbar and Alt+Tab. In both jobs the registry snapshots also cover the host keys under `HKCU\Software\WOW6432Node` and HKLM, which must stay absent. Sibling host keys that the runner image owns are compared with the same run's pre-install snapshot.

Build and smoke-test only in a disposable Windows user or fresh VM:

```powershell
npm run build:desktop:windows
$version = node -p "require('./package.json').version"
$targetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { "src-tauri/target" }
$installer = Join-Path $targetDir "x86_64-pc-windows-msvc\release\bundle\nsis\ClipBoard Manager_${version}_x64-setup.exe"
npx tsx tests/windows/installer-smoke.ts --installer $installer --previous "<older Tauri setup.exe>" --legacy-electron "<Electron setup.exe>"
```

Omit `--previous` when no older Tauri installer is available and mark that upgrade case unverified; omit `--legacy-electron` only when no Electron installer is available and mark the Electron transition unverified. The script pauses for first-run input and writes `installer-smoke-report.json` beside the installer. It checks clean install, Tauri upgrade, side-by-side Electron preservation, registration repair, profile/mailbox ACL, exact uninstall cleanup, and profile preservation. Tauri uninstallation never invokes the Electron uninstaller; the smoke test uses the Electron installer’s own uninstaller only after verifying the Tauri uninstall left it and the profile intact. Do not run this script in the normal Windows account.

The signed release wrapper builds and validates Authenticode signatures and reports the final installer hash, but it does not install or publish the installer. Smoke-test that signed installer in a **new disposable Windows account or fresh VM snapshot** and record its path and SHA-256. The first smoke test keeps the profile, so that account no longer passes the clean-account guard. Do not bump the package version to repeat smoke tests; for a newly approved release, run `npm run version:minor` exactly once before building and signing. Do not put the signing password in a log or report.

Record each gate as **pass**, **fail**, or **not run**, with the command, date, environment, report path, and failing case IDs. Keep incomplete or environment-blocked gates open in the implementation plan.

### CI upgrade from the Electron app

The `windows-electron-upgrade` job (`tests/windows/electron-upgrade.ps1`, driver `tests/windows/electron-upgrade-cdp.mjs`) runs on a disposable `windows-latest` runner as a 2×2 matrix: profile `plain` or `encrypted` × Electron `closed` or `running` while the Tauri installer runs. `windows-electron-installer` builds the Electron 0.11.2 installer unsigned from `main` at the 0.11.2 commit (no release asset exists) and caches it by commit. The job installs Electron, creates six clipboard items (one longer than the 512-unit list preview), a pin, Quick Slot 1, a snippet tag and changed settings through the app's own `window.clipboardDesktop` API (DevTools on port 9223), installs Tauri, reads everything back through Tauri (WebView2 DevTools policy, port 9222), records Run keys, the Startup folder, shortcuts and browser-host registrations after every step, then tests both uninstall orders. Every item's content must come from `getPayload`, in both apps and after both uninstalls; the list preview never stands in for it. The Electron data folder is hashed before any Tauri start: the refused Tauri start (Electron running) and Electron's refused start (Tauri running, which must also print Chromium's process-singleton lock error) must change no app-data file, and every change the Tauri first start makes must be on the named allow-list `$TauriFirstStartWrites` (empty today). The single logon entry must be HKCU Run starting the installed `clipboar.exe`, and the Tauri uninstall must remove its folder, executable and uninstall entry before the reinstall. Every phase refuses to run outside a GitHub-hosted runner. The step summary lists the findings (data loss, two managers running, two at logon) first, then one verdict per criterion: `pass`, `fail` (gates the job), or `report` (matches the code but differs from the ideal upgrade). Snapshots, driver reports and screenshots are in the `windows-electron-upgrade-<profile>-<electron-at-install>` artifact.

### CI footprint: Electron 0.11.2 vs Tauri

**The first start after install is slower in the Tauri app than in Electron 0.11.2, and the cause is not known.** From launch to the first-run page loaded, Tauri was 1.9–5.4 s slower in all six legs measured (runs 48375028296, 48380371195 and 48385537893, two legs each). On every other row of the table below the Tauri app is lighter or faster.

The `windows-app-footprint` job (`tests/windows/app-footprint.ps1`, driver `tests/windows/app-footprint-cdp.mjs`) installs Electron 0.11.2 and the Tauri app one after the other on the same `windows-latest` runner, measures both the same way, uninstalls each and deletes what it leaves (shared profile folder, WebView2/Chromium data, host manifests, updater cache, Run value, host keys) before installing the other. A two-leg matrix runs both orders, so an order effect shows as a difference between legs. Each app completes its first run through its own `window.clipboardDesktop` API (`createProfile` plain, `completeOnboarding`), then gets 5 cold starts (modified list flushed and standby list purged, not a reboot), 5 warm starts, 500 texts and 20 PNG images imported with `importHistory`, 3 starts with that history and 6 real Ctrl+Shift+V presses over Notepad. **Ready** is the first 20 ms poll that lists the app's sync pipe `\\.\pipe\clipboard-manager-*`, timed from process creation; both apps create it last, after the tray, the hidden windows and the global shortcuts, but it does not prove that every hidden page has finished loading. **Idle** is the app's process tree 30 s after ready, without DevTools: private working set (`Working Set - Private`), working set (shared pages counted in every process) and commit (`Private Bytes`) summed over the app and all its descendants, WebView2 and Chromium children included. The job fails only when a measurement is missing, never on a threshold.

Run 48385537893 (sha afad8d8, the commit before the merge of WIN12, which removed the helper executable from the bundle, so today's installed size may be slightly smaller; Electron-first leg on an EPYC 9V45, 2 cores / 4 threads, 16 GiB, Windows Server 2025, WebView2 158; the last column is the Tauri-first leg on an EPYC 9V74):

| Measure (min / **median** / max) | Tauri | Electron 0.11.2 | Tauri ÷ Electron | Tauri-first leg, medians Tauri / Electron |
| --- | --- | --- | --- | --- |
| Installer size | 13.1 MiB | 121.8 MiB | 0.11 | same |
| Installed size (install folder; WebView2 runtime not counted) | 33.6 MiB, 5 files | 471.3 MiB, 87 files | 0.07 | same |
| **First start after install → first-run page loaded** | **4,926 ms** | **1,933 ms** | **2.55** | **6,003 / 650 ms** |
| Cold start → ready (n=5) | 2,552 / **2,656** / 3,414 ms | 3,051 / **3,143** / 3,814 ms | 0.85 | 1,688 / 3,449 ms |
| Warm start → ready (n=5) | 574 / **606** / 614 ms | 1,065 / **1,118** / 1,922 ms | 0.54 | 654 / 1,291 ms |
| Idle, empty: processes | 9 | 10 | 0.90 | 9 / 10 |
| Idle, empty: private working set | 108.7 / **109.9** / 112.3 MiB | 268.6 / **271.9** / 288.6 MiB | 0.40 | 110.8 / 278.4 MiB |
| Idle, empty: working set | 491.8 / **498.2** / 499.9 MiB | 737.6 / **745.7** / 762.1 MiB | 0.67 | 497.4 / 753.1 MiB |
| Idle, empty: commit | 166.7 / **169.9** / 172.7 MiB | 439.5 / **446.5** / 462.9 MiB | 0.38 | 169.5 / 451.3 MiB |
| Start with history → ready (n=3) | 728 / **734** / 766 ms | 1,339 / **1,445** / 1,559 ms | 0.51 | 881 / 1,727 ms |
| Idle, history: processes | 9 | 10 | 0.90 | 9 / 10 |
| Idle, history: private working set | 120.1 / **120.5** / 122.0 MiB | 292.7 / **296.2** / 299.5 MiB | 0.41 | 121.2 / 294.6 MiB |
| Idle, history: working set | 517.2 / **517.7** / 517.9 MiB | 787.5 / **793.7** / 797.8 MiB | 0.65 | 519.5 / 791.9 MiB |
| Idle, history: commit | 179.8 / **180.0** / 181.1 MiB | 467.0 / **470.5** / 472.5 MiB | 0.38 | 179.5 / 469.8 MiB |
| Tooltip, first open → shown with rows | 41 ms | 131 ms | 0.31 | 56 / 94 ms |
| Tooltip, later opens → shown with rows (n=5) | 7 / **7** / 9 ms | 20 / **23** / 30 ms | 0.30 | 9 / 25 ms |
| Tooltip, later opens → keyboard focus (n=5) | 11 / **12** / 18 ms | 20 / **23** / 30 ms | 0.52 | 14 / 25 ms |

How to read it: compare medians within one leg, since runners differ between legs and runs (one Electron cold start took 63 s in run 48375028296, and the same Tauri build is 0.6–0.8 s warm depending on the CPU). The first start after install is the one row where Tauri is slower (1.9–5.4 s over six legs, cause not known). Working set counts each shared DLL page once per process, so it overstates both trees; private working set and commit are the figures to compare. Electron's tree includes two resident `powershell.exe` children (with their `conhost.exe`), about 110 MiB private, more than a third of its total; the Tooltip page is kept rendered while hidden in both apps, so the Tooltip rows measure how fast the window is shown and focused, not how fast the list renders.

Tauri tree with history (run 48380371195, Electron-first leg, 30 s after ready, DevTools attached; each renderer matched to its page by growing the page's heap by 128 MiB and seeing which process grows): `clipboar.exe` 10.9 MiB private, WebView2 browser process 29.5 MiB, GPU 8.8 MiB, network service 6.4 MiB, storage service 2.8 MiB, crash reporter 2.1 MiB, and one renderer per hidden window: Tooltip 23.5 MiB, Quick Armory 17.0 MiB, Settings 24.5 MiB. The three hidden webviews are 65 MiB of the 123 MiB private working set; the OCR webview is not created at idle. In the sensitivity run (run 48380379568, a throwaway build with one more hidden webview and a 1.5 s sleep before the sync pipe, on the same CPU model as that leg), processes went from 9 to 10, idle private working set from about 112 to 137 MiB (the extra renderer alone 18 MiB) and warm ready from about 0.8 to 2.6 s.

### CI app round trip and desktop E2E

The `windows-app-roundtrip` CI job installs the `windows-installer` artifact on a fresh `windows-latest` runner and drives the installed app the way a user does, one step per criterion of `tests/windows/app-roundtrip/roundtrip.mjs`. A persistent PowerShell agent (`win32-agent.ps1` with `Win32Native.cs`) sends real input through `SendInput` (Unicode typing, Ctrl+C, Ctrl+Shift+V, arrows, Enter, mouse clicks), activates windows and reads Notepad's edit control with WM_GETTEXT; the app's DevTools (HKLM `AdditionalBrowserArguments` policy, as in `windows-first-start`) are read-only: they show the Tooltip rows and the `paste_execute` reply. Edge serves a local page with a textarea and an image paste field. Steps: **1a** text with `àèìòù €`, an emoji and a line break copied in Notepad becomes the newest Tooltip row; **1b** an older row chosen with ↓ and Enter is pasted into Notepad and into the Edge textarea and read back identical (on failure the step pastes the clipboard with its own Ctrl+V as a control); **1d** Ctrl+Shift+V over Notepad shows the Tooltip, Ctrl+Shift+K the Quick Armory, Escape hides them, and the tray icon (promoted out of the overflow through `NotifyIconSettings`) opens its menu on a right click and "Apri Tooltip" shows the Tooltip; **1c** an image copied by another process is captured and pasted into Edge with identical RGBA pixels. Diagnostics (screenshots, state, IPC replies) are uploaded as `windows-app-roundtrip-diagnostics`.

Step **1e** proves that a paste that does not go through reaches the user. The Tooltip opens over an empty Notepad, which is then closed (WM_CLOSE: the window is destroyed) before ↓ and Enter, so the app's check of the captured window fails whatever the timing; a closed target is the refusal chosen because it is deterministic, while an elevated target is not one on the runner, where every process is elevated. The step requires the `paste_execute` reply `target-stale` (copied, not injected); the chosen text on the clipboard over a decoy put there first, read again once the refusal has settled; a second empty Notepad that is the only foreground window from the hide until past the paste delay (sampled every 50 ms) and is still empty, so a Ctrl+V sent anywhere would show; and a toast added after Enter whose own text is the app's sentence, in `ToastNotificationManager.History.GetHistory("clipboard-manager")`, read with Windows PowerShell. The history proves that Windows accepted the toast for the app's AppUserModelID, not that the banner was drawn: the step's screenshots on `windows-latest` show no banner, so the step also records the settings that decide it (`ToastNotifier.Setting`, the PushNotifications and Notifications registry values and policies, the quiet hours profile, the shell host process), and the on-screen banner remains a manual check.

The `windows-desktop-e2e` job builds the debug E2E app, `seed-profile`, `paste-interop` and `tauri-driver` on Windows and runs `tests/e2e-desktop` with an msedgedriver matching the WebView2 runtime. Runner processes are elevated, and WebView2 150+ ignores `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` in elevated apps, the variable msedgedriver uses to open DevTools (MicrosoftEdge/WebView2Feedback#5645), so the specs run through `gsudo --integrity Medium`. The job then runs the paste matrix (`tests/windows/paste-matrix.ts`) against Notepad, Chrome, Edge and Firefox with three repetitions; VS Code, Word and Teams/Slack are not on the runner. `tests/windows/desktop-e2e/report.mjs` writes one row per test and per app/case to the job summary.

The job is manual for now: it runs only on `workflow_dispatch` and on `ci/e2e*` branches, because it is known red. Its first run (run 47640196502) gave 20 specs passed, 27 failed and 4 skipped; the matrix scored 0/177. The empty history had a harness cause, not a product one: the watcher drops a clipboard change of its own process, and on Windows the E2E control channel wrote from inside the app while a Clipboar window was in the foreground (run 48406583349 measured it: an own write is not captured with the Tooltip in the foreground, is captured with Notepad in the foreground, and a write by another process is always captured). The specs now copy through the round-trip Win32 agent (`tests/windows/win32-agent-client.ts`), which owns the clipboard with a visible window of its own, and drive native hover, drag, keys and the confirm dialog with `SendInput`. In run 48406583349 `desktop-tooltip.spec.ts` gave 9 passed, 6 failed (focus during an OLE image drag, the fake target label, a hidden Tooltip before Paste, the language picker, the app's own clipboard read returning `CLIPBOARD_UNAVAILABLE`, a pin double click); the other spec files and the reworked paste matrix (agent clipboard and activation, synthesized formats accepted as restorable) have not run on Windows since. The browser↔desktop specs stay skipped on Windows: they need a per-profile native-messaging host, which Chromium reads only from the user's registry there.

## Verifica manuale delle nuove Impostazioni desktop (ottobre 2026)

Questi controlli richiedono la finestra Windows reale. Le verifiche automatiche della UI usano un browser senza finestra e IPC simulato; non certificano la registrazione dei tasti nel sistema operativo.

1. Chiudi la vecchia app dalla tray, installa la nuova build e apri Impostazioni. Controlla schede, titoli, colori e scorrimento; ridimensiona la finestra e verifica che nessuna colonna venga tagliata.
2. Nella sezione Aspetto seleziona un tema, anche usando frecce, Home/End e spazio. Durante il salvataggio il selettore è disabilitato. Dopo la conferma, chiudi e riapri Impostazioni: il tema deve restare selezionato. Controlla anche Tooltip e Quick Armory.
3. Nella sezione Scorciatoie premi Modifica per Tooltip, poi una combinazione libera, ad esempio Ctrl+Alt+T. Attendi la conferma e verifica la nuova etichetta. Registra la combinazione attuale: mentre Impostazioni ha il focus non deve aprire un overlay. Esc annulla; dopo una registrazione il focus deve tornare al pulsante Modifica. Prova anche un tasto del tastierino numerico.
4. Prova una combinazione già assegnata a Quick Armory: deve apparire un errore senza cambiare quella salvata. Se un'altra app riserva una combinazione, il rifiuto deve lasciare la precedente assegnazione. Ripeti per pausa/ripresa della cattura.
5. Porta il focus su Blocco note e prova tutte e tre le scorciatoie. Riavvia l'app e ripeti: le assegnazioni devono persistere. Chiudi Impostazioni mentre una modifica è completata e verifica che le scorciatoie tornino attive.
6. Nella sezione Quick Clips assegna una clip testuale e una immagine di prova; verifica anteprima, scelta della clip e rimozione. Ridimensionando la finestra, le schede devono passare da tre a due o una colonna senza scorrimento orizzontale.
7. Con profilo cifrato ripeti chiusura/riapertura con un valore di prova nel campo passphrase: il campo deve restare vuoto alla nuova apertura.

Annota versione, esito dei punti e combinazioni provate. Le prove di incolla, installer e associazione browser nelle sezioni precedenti restano necessarie per una release.
