import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { CARGO_TARGET_DIR, DESKTOP_BINARY, DESKTOP_BUILD_PROFILE, EXTENSION_DIR, REPO_ROOT, SEED_BINARY } from "./paths";

async function waitForWindowManager(child: ChildProcess): Promise<void> {

  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`openbox exited during startup (${child.exitCode ?? child.signalCode})`);
    }
    if (spawnSync("wmctrl", ["-m"], { stdio: "ignore" }).status === 0) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 100);
    await promise;
  }
  throw new Error("openbox did not become available on DISPLAY");
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const artifactRoot = process.env.CLIPBOARD_DESKTOP_E2E_ARTIFACT_ROOT;
  if (!artifactRoot) throw new Error("Playwright config did not define the desktop E2E artifact directory");
  await mkdir(artifactRoot, { recursive: true });

  const cargoEnv = {
    ...process.env,
    CARGO_TARGET_DIR,
    CARGO_INCREMENTAL: "0",
    CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "2",
    TZ: "UTC",
  };
  if (process.env.CLIPBOARD_DESKTOP_E2E_SKIP_BUILD === "1") {
    for (const artifact of [
      DESKTOP_BINARY,
      SEED_BINARY,
      join(EXTENSION_DIR, "manifest.json"),
      join(EXTENSION_DIR, "my-content-script.js"),
      join(EXTENSION_DIR, "background.js"),
      join(EXTENSION_DIR, "ocr-offscreen.js"),
      join(EXTENSION_DIR, "www", "index.html"),
      ...["tooltip", "armory", "settings", "first-run", "ocr"].map(
        (entry) => join(REPO_ROOT, "dist", "desktop-ui", `${entry}.html`),
      ),
    ]) {
      await access(artifact);
    }
  } else {
    execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build:extension:chrome"], {
      cwd: REPO_ROOT,
      env: cargoEnv,
      stdio: "inherit",
      timeout: 600_000,
      shell: process.platform === "win32",
    });
    execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build:desktop-ui"], {
      cwd: REPO_ROOT,
      env: cargoEnv,
      stdio: "inherit",
      timeout: 600_000,
      shell: process.platform === "win32",
    });
    execFileSync("cargo", ["build", "--manifest-path", "src-tauri/Cargo.toml", "-p", "clipboard-desktop", "--features", "e2e,custom-protocol", ...(DESKTOP_BUILD_PROFILE === "release" ? ["--release"] : [])], {
      cwd: REPO_ROOT,
      env: cargoEnv,
      stdio: "inherit",
      timeout: 1_800_000,
    });
    execFileSync("cargo", ["build", "--manifest-path", "src-tauri/Cargo.toml", "-p", "desktop-e2e-tools", "--bin", "seed-profile"], {
      cwd: REPO_ROOT,
      env: cargoEnv,
      stdio: "inherit",
      timeout: 1_800_000,
    });
  }

  let openbox: ChildProcess | undefined;
  if (process.platform === "linux") {
    if (!process.env.DISPLAY) {
      throw new Error("Linux desktop E2E requires Xvfb; launch with `xvfb-run -a npx playwright test --config playwright.desktop.config.ts`");
    }
    if (spawnSync("xdotool", ["version"], { stdio: "ignore" }).status !== 0) {
      throw new Error("Linux desktop E2E requires xdotool: hover, window moves and native drag-and-drop use real XTEST input");
    }
    if (spawnSync("wmctrl", ["-m"], { stdio: "ignore" }).status !== 0) {
      openbox = spawn("openbox", ["--sm-disable"], { stdio: "ignore" });
      await waitForWindowManager(openbox);
    }
  }

  return async () => {
    if (openbox && openbox.exitCode === null) {
      const exited = once(openbox, "exit").then(() => undefined);
      openbox.kill("SIGTERM");
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 2_000);
      await Promise.race([exited, promise]);
    }
  };
}
