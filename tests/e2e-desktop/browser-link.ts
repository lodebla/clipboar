import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, expect, type BrowserContext, type Page } from "@playwright/test";
import { NATIVE_HOST_NAME } from "../../src/shared/native-protocol";
import { openSettings, type TauriWindow } from "./windows";
import type { DesktopApp } from "./desktop-app";
import { EXTENSION_DIR, REPO_ROOT } from "./paths";

/**
 * Chromium with the built extension whose native host reaches a running Tauri
 * app: the real extension ↔ host ↔ desktop path. A profile-local native host
 * manifest points directly at the host executable; the browser passes an
 * isolated config directory to child native hosts without changing OS-wide
 * registrations.
 */

function safeNetworkOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === "null" ? parsed.protocol : parsed.origin;
  } catch {
    return "invalid-url";
  }
}

const BROWSER_CLOSE_TIMEOUT_MS = 5_000;

async function closeWithin(close: Promise<void>, description: string): Promise<void> {
  const { promise: timedOut, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => reject(new Error(`${description} did not close within ${BROWSER_CLOSE_TIMEOUT_MS} ms`)),
    BROWSER_CLOSE_TIMEOUT_MS,
  );
  try {
    await Promise.race([close, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

export async function closeBrowserContext(context: BrowserContext): Promise<void> {
  try {
    await closeWithin(context.close(), "Chromium context");
  } catch (error) {
    const browser = context.browser();
    if (browser) {
      try {
        await closeWithin(browser.close(), "Chromium browser");
      } catch (browserCloseError) {
        throw new AggregateError([error, browserCloseError], "Chromium context and process cleanup failed");
      }
    }
    throw error;
  }
}

export interface LinkedBrowser {
  context: BrowserContext;
  /** The extension popup page (runtime messages are sent from here). */
  page: Page;
  nativeStatus(): Promise<unknown>;
  pairingState(): Promise<{ status: string; session: string }>;
  /** Items in extension History v2 storage: id, content and pin state. */
  items(): Promise<Array<{ id: string; content: string; isPinned: boolean }>>;
  send(message: unknown): Promise<unknown>;
  /** Saves redacted Chromium UI and metadata-only logs beneath .artifacts/browser-qa. */
  captureEvidence(): Promise<void>;
}

export async function linkBrowser(
  app: DesktopApp,
  profileDir = join(app.userData, "chromium"),
): Promise<LinkedBrowser> {
  const configDir = join(app.userData, "native-host");
  await expect
    .poll(() => existsSync(join(configDir, "desktop-endpoint.json")))
    .toBe(true);

  const hostDir = join(app.userData, "host");
  // Keep the ESM build script outside Playwright's CommonJS transform.
  execFileSync(process.execPath, [join(REPO_ROOT, "scripts", "build-native-host.mjs"), "--outdir", hostDir]);
  const executable = join(hostDir, `clipboard-manager-host${process.platform === "win32" ? ".exe" : ""}`);

  let ownedContext: BrowserContext | undefined;
  try {
    const context = await chromium.launchPersistentContext(profileDir, {
      env: { ...process.env, CLIPBOARD_NATIVE_HOST_CONFIG_DIR: configDir },
      headless: false,
      args: [
        `--disable-extensions-except=${EXTENSION_DIR}`,
        `--load-extension=${EXTENSION_DIR}`,
        "--no-first-run",
        "--start-minimized",
        "--window-position=-32000,-32000",
      ],
    });
    ownedContext = context;

    const evidenceDir = join(
      REPO_ROOT,
      ".artifacts",
      "browser-qa",
      `desktop-chromium-${Date.now()}-${process.pid}-${randomUUID()}`,
    );
    const consoleEvents: Array<{ kind: string; type: string }> = [];
    const networkEvents: Array<{ kind: string; method?: string; origin: string; status?: number }> = [];
    context.on("request", (request) => {
      networkEvents.push({ kind: "request", method: request.method(), origin: safeNetworkOrigin(request.url()) });
    });
    context.on("response", (response) => {
      networkEvents.push({
        kind: "response",
        origin: safeNetworkOrigin(response.url()),
        status: response.status(),
      });
    });
    context.on("requestfailed", (request) => {
      networkEvents.push({ kind: "request-failed", method: request.method(), origin: safeNetworkOrigin(request.url()) });
    });
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker", { timeout: 30_000 }));
    const extensionId = new URL(worker.url()).host;
    await mkdir(join(profileDir, "NativeMessagingHosts"), { recursive: true });
    await writeFile(
      join(profileDir, "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
      JSON.stringify({
        name: NATIVE_HOST_NAME,
        description: "ClipBoard Manager native messaging relay",
        path: executable,
        type: "stdio",
        allowed_origins: [`chrome-extension://${extensionId}/`],
      }),
    );
    const page = await context.newPage();
    page.on("console", (message) => consoleEvents.push({ kind: "console", type: message.type() }));
    page.on("pageerror", (error) => consoleEvents.push({ kind: "page-error", type: error.name }));
    await page.goto(`chrome-extension://${extensionId}/www/index.html`);
    const send = (message: unknown) => page.evaluate((body) => chrome.runtime.sendMessage(body), message);
    return {
      context,
      page,
      send,
      nativeStatus: async () => ((await send({ type: "clipboard:get-native-status" })) as { status: unknown }).status,
      pairingState: async () =>
        ((await send({ type: "clipboard:native-pairing-state" })) as { state: { status: string; session: string } }).state,
      items: () =>
        page.evaluate(async () => {
          const catalog = (await chrome.storage.local.get("history:v2:catalog"))["history:v2:catalog"] as
            | { entries: Array<{ id: string; isPinned: boolean }> }
            | undefined;
          const entries = catalog?.entries ?? [];
          const payloads = await chrome.storage.local.get(entries.map(({ id }) => `history:v2:payload:${id}`));
          return entries.map(({ id, isPinned }) => ({
            id,
            isPinned,
            content: (payloads[`history:v2:payload:${id}`] as { content: string } | undefined)?.content ?? "",
          }));
        }),
      captureEvidence: async () => {
        const capture = async () => {
          await mkdir(evidenceDir, { recursive: true });
          await writeFile(
            join(evidenceDir, "console.jsonl"),
            `${consoleEvents.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
          );
          await writeFile(
            join(evidenceDir, "network.jsonl"),
            `${networkEvents.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
          );
          const redaction = await page.addStyleTag({
            content: `*,
              *::before,
              *::after {
                color: transparent !important;
                -webkit-text-fill-color: transparent !important;
                text-shadow: none !important;
              }`,
          });
          try {
            await page.screenshot({ path: join(evidenceDir, "chromium.png"), fullPage: true });
          } finally {
            await redaction.evaluate((element) => element.parentNode?.removeChild(element));
          }
        };
        const { promise: timedOut, reject } = Promise.withResolvers<never>();
        const timer = setTimeout(() => reject(new Error("Browser evidence capture exceeded 5 seconds")), 5_000);
        try {
          await Promise.race([capture(), timedOut]);
        } finally {
          clearTimeout(timer);
        }
      },
    };
  } catch (error) {
    try {
      if (ownedContext) await closeBrowserContext(ownedContext);
    } catch (closeError) {
      throw new AggregateError([error, closeError], "Browser setup and cleanup failed");
    }
    throw error;
  }
}


/** The full two-surface pairing: code shown on desktop, fingerprints confirmed on both surfaces. */
export async function pairBrowser(
  app: DesktopApp,
  browser: LinkedBrowser,
  label = "Chrome",
): Promise<TauriWindow> {
  const settings = await openSettings(app);
  await (await settings.role("button", "Associa un browser")).click();
  // The code is rendered after an async IPC reply; re-query so a re-render cannot leave a stale node.
  const pairingCode = async () => {
    try {
      return (await settings.innerText(await settings.testId("pairing-code"))).trim();
    } catch {
      return "";
    }
  };
  await expect.poll(pairingCode, { timeout: 15_000 }).not.toBe("");
  const code = await pairingCode();
  const { page } = browser;
  await page.getByRole("button", { name: "Impostazioni", exact: true }).click();
  await page.getByTestId("pairing-code-input").fill(code);
  await page.getByRole("button", { name: "Associa browser al desktop" }).click();

  const fingerprintFormat = /^[A-Z0-9]{4}(?:-[A-Z0-9]{4}){3}$/;
  const browserFingerprintElement = page.getByTestId("browser-fingerprint");
  await expect
    .poll(async () => fingerprintFormat.test((await browserFingerprintElement.innerText()).trim()), { timeout: 15_000 })
    .toBe(true);
  const browserFingerprint = (await browserFingerprintElement.innerText()).trim();
  const pendingFingerprint = async () => {
    try {
      return await settings.innerText(await settings.testId("pairing-pending-fingerprint"));
    } catch {
      return "";
    }
  };
  await expect
    .poll(async () => (await pendingFingerprint()).includes(browserFingerprint), { timeout: 15_000 })
    .toBe(true);

  await (await settings.role("button", `Approva ${label}`)).click();
  const desktopFingerprintElement = await settings.testId("desktop-fingerprint");
  await expect
    .poll(
      async () => fingerprintFormat.test((await settings.innerText(desktopFingerprintElement)).trim()),
      { timeout: 15_000 },
    )
    .toBe(true);
  const desktopFingerprint = (await settings.innerText(desktopFingerprintElement)).trim();
  await expect
    .poll(async () => (await page.getByTestId("desktop-fingerprint").innerText()).trim() === desktopFingerprint, {
      timeout: 15_000,
    })
    .toBe(true);
  await page.getByRole("button", { name: "Conferma impronta desktop" }).click();
  return settings;
}
