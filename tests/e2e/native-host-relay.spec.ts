import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type BrowserContext } from "@playwright/test";
import { NATIVE_HOST_NAME } from "../../src/shared/native-protocol";
import { getExtensionId, getPopupUrl, launchWithExtension } from "./helpers/extension-loader";

/**
 * Real browser ↔ native host handshake (plan Task 11): the extension's bridge
 * reports the missing host, then — once the host manifest is registered —
 * reconnects on its own backoff and completes the versioned HELLO.
 * Chromium on Linux reads user-level hosts from <user-data-dir>/NativeMessagingHosts.
 */

let context: BrowserContext | undefined;
let workdir: string;

test.afterEach(async () => {
  await context?.close();
  await rm(workdir, { recursive: true, force: true });
});

test("the extension completes a versioned HELLO once the native host is registered", async () => {
  test.skip(process.platform !== "linux", "user-data-dir host lookup is Linux-specific");
  workdir = await mkdtemp(join(tmpdir(), "kb-native-relay-"));
  const hostDir = join(workdir, "host");
  // Keep the ESM build script outside Playwright's CommonJS transform.
  execFileSync(process.execPath, [join(__dirname, "../../scripts/build-native-host.mjs"), "--outdir", hostDir]);
  const host = join(hostDir, `clipboard-manager-host${process.platform === "win32" ? ".exe" : ""}`);
  const userDataDir = join(workdir, "profile");
  // No desktop endpoint for this run, whatever the machine has installed.
  context = await launchWithExtension(userDataDir, { CLIPBOARD_NATIVE_HOST_CONFIG_DIR: join(workdir, "no-desktop") });
  const extensionId = await getExtensionId(context);
  const page = await context.newPage();
  await page.goto(getPopupUrl(extensionId));
  const nativeStatus = () =>
    page.evaluate(async () => {
      const response = await chrome.runtime.sendMessage<{ status: unknown }>({ type: "clipboard:get-native-status" });
      return response.status;
    });

  await expect.poll(nativeStatus).toEqual({ sync: "offline", lastError: "HOST_UNAVAILABLE" });

  await mkdir(join(userDataDir, "NativeMessagingHosts"), { recursive: true });
  await writeFile(
    join(userDataDir, "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
    JSON.stringify({
      name: NATIVE_HOST_NAME,
      description: "ClipBoard Manager native messaging relay",
      path: host,
      type: "stdio",
      allowed_origins: [`chrome-extension://${extensionId}/`],
    }),
  );

  // Reconnect backoff is 0.5–1 s after the first failure, doubling up to 30 s.
  await expect
    .poll(nativeStatus, { timeout: 20_000 })
    .toEqual({ sync: "offline", desktop: "offline", mailbox: "unavailable", profile: "unknown" });
});
