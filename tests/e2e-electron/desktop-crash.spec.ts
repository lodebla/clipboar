import { rm } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  launchDesktop,
  openTooltip,
  tooltip,
  writeClipboardText,
  type DesktopApp,
} from "./electron-app";

/**
 * Plan Task 16 Step 3, at the process level: the real Electron app is killed
 * (SIGKILL, no shutdown path) while captures are committing, then restarted
 * on the same profile. The fast per-commit-point matrix lives in
 * tests/integration/electron/crash-recovery.test.ts.
 */
let running: DesktopApp | undefined;
let userData: string | undefined;

test.afterEach(async () => {
  await running?.app.close().catch(() => undefined);
  if (userData) await rm(userData, { recursive: true, force: true });
  running = undefined;
  userData = undefined;
});

async function historyContents(app: DesktopApp["app"]): Promise<string[]> {
  const page = await openTooltip(app);
  return page.evaluate(async () => {
    const contents: string[] = [];
    for (let offset = 0; ; offset += 100) {
      const result = await window.clipboardDesktop.queryHistory({
        clientId: "crash-spec",
        token: offset + 1,
        query: "",
        category: "all",
        filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
        offset,
        limit: 100,
      });
      contents.push(...result.items.map((item) => item.preview));
      if (!result.hasMore) return contents;
    }
  });
}

test("recovers a valid profile after Electron is killed mid-capture, each capture at most once", async () => {
  test.setTimeout(120_000);
  running = await launchDesktop();
  userData = running.userData;
  const page = await openTooltip(running.app);
  // Durable before the crash: confirmed rendered.
  for (const text of ["before crash one", "before crash two"]) {
    await writeClipboardText(running.app, text);
    await expect(
      tooltip(page).locator(".clipboard-item", { hasText: text }).first(),
    ).toBeVisible({ timeout: 15_000 });
  }
  // A burst of captures; the process dies while they are committing.
  const burst = Array.from(
    { length: 12 },
    (_, index) => `burst capture ${index}`,
  );
  for (const text of burst) {
    await writeClipboardText(running.app, text);
    await page.waitForTimeout(60);
  }
  const killed = running.app.process();
  killed.kill("SIGKILL");
  await expect
    .poll(() => killed.signalCode, { timeout: 10_000 })
    .toBe("SIGKILL");

  running = await launchDesktop(userData);
  const contents = await historyContents(running.app);
  expect(contents).toContain("before crash one");
  expect(contents).toContain("before crash two");
  // Nothing duplicated or invented; the burst survived as a prefix-free subset.
  expect(new Set(contents).size).toBe(contents.length);
  for (const content of contents) {
    expect(["before crash one", "before crash two", ...burst]).toContain(
      content,
    );
  }
  // The recovered profile keeps accepting commits.
  await writeClipboardText(running.app, "after restart");
  await expect
    .poll(
      async () =>
        (await historyContents(running!.app)).includes("after restart"),
      { timeout: 15_000 },
    )
    .toBe(true);
});
