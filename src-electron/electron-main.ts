import { homedir } from 'node:os';
import { app, BrowserWindow, clipboard, nativeTheme, safeStorage } from 'electron';
import { createAppRuntime, createWindow, resolveAppUrl } from './runtime/app-runtime';
import { createWindowsKeyStore, MemoryWindowsKeyStore } from './crypto/windows-key-store';
import { profileExists, readOnboardingState } from './install/first-run';
import { runProfileSetup } from './install/profile-setup-window';
import { createRegExeRegistry, registerPackagedNativeHost } from './install/native-host-registration';
import { nativeHostConfigDir } from './sync/desktop-endpoint';
import { createE2ETargetAdapter } from './testing/e2e-target-adapter';

/**
 * Electron E2E harness (Playwright `tests/e2e-electron`). Only active when the
 * launcher sets CLIPBOARD_DESKTOP_E2E=1: isolates userData and replaces the
 * Windows foreground adapter with a deterministic fake so overlay and paste
 * behavior can be driven from Linux. Production launches never set it.
 */
const e2eEnabled = process.env.CLIPBOARD_DESKTOP_E2E === '1';
if (e2eEnabled && process.env.CLIPBOARD_DESKTOP_USER_DATA) {
  app.setPath('userData', process.env.CLIPBOARD_DESKTOP_USER_DATA);
}
const e2eTarget = e2eEnabled
  ? createE2ETargetAdapter(
      () => clipboard.readText(),
      () => /#\/(tooltip|armory)/.test(BrowserWindow.getFocusedWindow()?.webContents.getURL() ?? ''),
    )
  : null;
// Deterministic stand-in for DPAPI so encrypted-profile flows run on Linux.
const e2eKey = e2eEnabled ? process.env.CLIPBOARD_DESKTOP_E2E_KEY : undefined;
const e2eKeyStore =
  e2eKey && /^[0-9a-f]{64}$/i.test(e2eKey)
    ? new MemoryWindowsKeyStore(Buffer.from(e2eKey, 'hex'))
    : undefined;

/**
 * Electron composition root entrypoint.
 *
 * Single-instance ownership is requested before app readiness: a denied second
 * instance quits immediately (the first instance receives `second-instance` and
 * activates its main window), while the accepted instance composes the runtime
 * that owns the transactional repository and every dependent service.
 */
const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  const runtime = createAppRuntime({
    ...(e2eTarget ? { targetAdapter: e2eTarget } : {}),
    ...(e2eKeyStore ? { keyStore: e2eKeyStore } : {}),
  });
  if (e2eTarget) {
    (globalThis as Record<string, unknown>).__clipboardDesktopE2E = {
      runtime,
      target: e2eTarget,
    };
  }
  let shutdownInitiated = false;

  // Tray-first: a second launch or dock activation opens Settings.
  app.on('second-instance', () => {
    runtime.openSettings();
  });

  app.on('activate', () => {
    runtime.openSettings();
  });

  // Closing Settings (the only regular window) must not quit: the tray,
  // watcher, and shortcuts keep running. Quit comes from the tray.
  app.on('window-all-closed', () => undefined);

  app.on('will-quit', (event) => {
    if (runtime.isRunning() && !shutdownInitiated) {
      shutdownInitiated = true;
      // Hold the quit until the runtime shut every component down in reverse
      // order and the repository close/flush settled.
      event.preventDefault();
      // Electron ignores a later `app.quit()` once `will-quit` was prevented,
      // leaving a window-less process alive; exit explicitly instead. Every
      // component, including the repository flush, has stopped by then.
      void runtime
        .stop()
        .then(
          () => 0,
          () => {
            console.error('DESKTOP_RUNTIME_SHUTDOWN_FAILED');
            return 1;
          },
        )
        .then((code) => {
          app.exit(code);
        });
    }
  });

  // First run in installed builds; development and the E2E
  // harness opt in with CLIPBOARD_DESKTOP_ONBOARDING=1.
  const firstRunEnabled = app.isPackaged || process.env.CLIPBOARD_DESKTOP_ONBOARDING === '1';

  void app.whenReady().then(async () => {
    // Installed Windows app: (re)register the bundled native host at every
    // start, independent of the profile (probe-gated, in the background).
    const registration =
      app.isPackaged && process.platform === 'win32'
        ? registerPackagedNativeHost({
            resourcesPath: process.resourcesPath,
            configDir: nativeHostConfigDir({ platform: process.platform, env: process.env, homeDir: homedir() }),
            homeDir: homedir(),
            registry: createRegExeRegistry(),
          }).catch(() => null)
        : null;
    try {
      const userData = app.getPath('userData');
      if (firstRunEnabled && !(await profileExists(userData))) {
        // Phase A: the profile (encrypted or plain) is chosen before anything starts.
        const outcome = await runProfileSetup({
          userData,
          keyStore: () => e2eKeyStore ?? createWindowsKeyStore({ platform: process.platform, safeStorage }),
          appUrl: resolveAppUrl(),
          createWindow: (url, onCreated) =>
            createWindow(
              url,
              {
                width: 620,
                height: 720,
                resizable: false,
                autoHideMenuBar: true,
                title: 'ClipBoard Manager — Configurazione iniziale',
                backgroundColor: nativeTheme.shouldUseDarkColors ? '#050508' : '#f8fafc',
              },
              onCreated,
            ),
        });
        if (outcome === 'cancelled') {
          app.quit();
          return;
        }
      }
      await runtime.start();
      void registration?.then((result) => {
        if (result) runtime.recordDiagnostic({ code: result.code, count: result.replaced?.length ?? 0 });
      });
      // Installed builds import the pre-desktop app's history once. The E2E
      // harness never reads the real home: it names a fixture home explicitly.
      const legacyHome = e2eEnabled ? process.env.CLIPBOARD_DESKTOP_E2E_HOME : homedir();
      if (firstRunEnabled && legacyHome) void runtime.migrateLegacyHistory(legacyHome).catch(() => undefined);
      // Phase B continues in Settings until completed.
      const onboarding = await readOnboardingState(userData);
      if (onboarding && onboarding.completedAt === null) runtime.openSettings();
    } catch {
      console.error('DESKTOP_RUNTIME_START_FAILED');
      app.quit();
    }
  });
}
