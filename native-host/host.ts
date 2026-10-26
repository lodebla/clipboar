import os from "node:os";
import { APP_VERSION } from "../src/shared/version";
import { createSecretProtector, nativeHostConfigDir } from "../src-electron/sync/desktop-endpoint";
import { createNativeHostRuntime } from "./host-runtime";
import { createLocalDesktopRelay } from "./local-desktop-client";

/**
 * Native messaging host entry (plan Tasks 11–12). The browser starts this
 * process and talks over stdin/stdout frames. Bundled by
 * `scripts/build-native-host.mjs` into `dist/native-host/host.cjs`.
 * Diagnostics go only to protocol replies: stdout carries frames exclusively.
 *
 * Flow control: while stdout is congested, browser input is paused (no new
 * requests are read); if queued output still exceeds the quota (desktop
 * events flooding a stalled browser) the session ends — the extension
 * reconnects and resynchronizes.
 */
const MAX_QUEUED_OUTPUT_BYTES = 32 * 1024 * 1024;

async function main(): Promise<void> {
  const relay = await createLocalDesktopRelay({
    configDir: nativeHostConfigDir({ platform: process.platform, env: process.env, homeDir: os.homedir() }),
    protector: createSecretProtector(process.platform),
  });
  let waitingForDrain = false;
  const runtime = createNativeHostRuntime({
    write: (frame) => {
      if (process.stdout.writableLength > MAX_QUEUED_OUTPUT_BYTES) {
        runtime.close();
        process.stdin.destroy();
        return;
      }
      if (process.stdout.write(frame) || waitingForDrain) return;
      waitingForDrain = true;
      process.stdin.pause();
      process.stdout.once("drain", () => {
        waitingForDrain = false;
        process.stdin.resume();
      });
    },
    relay,
    hostVersion: APP_VERSION,
  });

  // stdin stays paused (browser input buffered) until these listeners attach.
  process.stdin.on("data", (chunk: Buffer) => runtime.push(chunk));
  process.stdin.on("end", () => runtime.close());
  process.stdin.on("error", () => runtime.close());
  // The browser closed the pipe (EPIPE): nothing left to answer.
  process.stdout.on("error", () => runtime.close());
}

void main();
