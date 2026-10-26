import { chromium, type BrowserContext } from "@playwright/test";
import path from "path";

/**
 * `userDataDir` defaults to a throwaway profile; pass one to place per-profile
 * files (e.g. user-level NativeMessagingHosts manifests on Linux). `env`
 * reaches the browser and the native hosts it starts.
 */
export async function launchWithExtension(
  userDataDir = "",
  env?: Record<string, string>,
): Promise<BrowserContext> {
  const extensionPath = path.resolve(__dirname, "../../../dist/bex-chrome");
  const headless = shouldRunHeadless();

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless,
    ...(env ? { env: { ...process.env, ...env } as Record<string, string> } : {}),
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      "--no-first-run",
      "--disable-default-apps",
      "--disable-popup-blocking",
      ...getWindowFocusArgs(headless),
    ],
  });

  let serviceWorker = context.serviceWorkers()[0];
  if (!serviceWorker) {
    serviceWorker = await context.waitForEvent("serviceworker");
  }

  return context;
}

function shouldRunHeadless(): boolean {
  if (process.argv.includes("--headed")) return false;
  return process.env.PLAYWRIGHT_HEADLESS === "1";
}

function getWindowFocusArgs(headless: boolean): string[] {
  if (
    headless ||
    process.argv.includes("--headed") ||
    process.env.PLAYWRIGHT_FOREGROUND === "1"
  ) {
    return [];
  }
  return [
    "--start-minimized",
    "--window-position=-32000,-32000",
    "--window-size=1280,720",
  ];
}

export async function getExtensionId(context: BrowserContext): Promise<string> {
  const serviceWorker = context.serviceWorkers()[0];
  const url = serviceWorker.url();
  const match = url.match(/chrome-extension:\/\/([^/]+)/);
  if (!match)
    throw new Error("Could not extract extension ID from service worker URL");
  return match[1];
}

export function getPopupUrl(extensionId: string): string {
  return `chrome-extension://${extensionId}/www/index.html`;
}
