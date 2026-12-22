import { expect, test } from "@playwright/test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, type DesktopApp } from "./desktop-app";
import { captureTexts, openTooltip, type TauriWindow } from "./windows";

let running: DesktopApp | undefined;

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function historyContents(window: TauriWindow): Promise<string[]> {
  const contentElements = await window.all(".clipboard-item .item-content");
  return Promise.all(contentElements.map((item) => window.innerText(item)));
}

test.afterEach(async () => {
  await running?.close();
  running = undefined;
});

test("recovers a valid profile after the Tauri process is killed mid-capture, each capture at most once", async () => {
  test.setTimeout(120_000);
  running = await launchDesktop();
  const userData = running.userData;
  const page = await openTooltip(running);

  // Durable before the crash: confirmed through rendered desktop history.
  await captureTexts(running, page, ["before crash one"]);
  await captureTexts(running, page, ["before crash two"]);

  // A burst of captures; kill the real Rust desktop process while commits may still be in flight.
  const burst = Array.from({ length: 12 }, (_, index) => `burst capture ${index}`);
  for (const text of burst) {
    await running.control.writeClipboardText(text);
    await delay(60);
  }

  const { pid } = await running.control.runtimeStatus();
  process.kill(pid, "SIGKILL");
  await expect.poll(() => processExists(pid), { timeout: 10_000 }).toBe(false);
  // Close the WebDriver/control session after the process has been killed; its profile remains intact.
  await running.stop();

  running = await launchDesktop(userData);
  const restarted = await openTooltip(running);
  await expect.poll(() => restarted.count(".clipboard-item"), { timeout: 15_000 }).toBeGreaterThan(0);
  const contents = await historyContents(restarted);
  expect(contents).toContain("before crash one");
  expect(contents).toContain("before crash two");

  // Nothing was duplicated or invented; a crash may preserve a prefix-free subset of the burst.
  expect(new Set(contents).size).toBe(contents.length);
  const allowed = new Set(["before crash one", "before crash two", ...burst]);
  for (const content of contents) expect(allowed.has(content)).toBe(true);

  // The recovered profile continues accepting commits, visible through the real WebDriver UI.
  await captureTexts(running, restarted, ["after restart"]);
  await expect.poll(() => historyContents(restarted)).toContain("after restart");
});
