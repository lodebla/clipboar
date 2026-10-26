import { test, expect } from "@playwright/test";
import type { ConsoleMessage, Page } from "@playwright/test";
import path from "path";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";

let ctx: ExtensionFixture;

test.beforeAll(async () => {
  ctx = await setupExtensionContext();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

interface LogEntry {
  type: string;
  text: string;
  url: string;
  location: string;
}

function collectConsoleLogs(page: Page): LogEntry[] {
  const logs: LogEntry[] = [];
  page.on("console", (msg: ConsoleMessage) => {
    logs.push({
      type: msg.type(),
      text: msg.text(),
      url: page.url(),
      location: msg.location()
        ? `${msg.location().url}:${msg.location().lineNumber}`
        : "unknown",
    });
  });
  return logs;
}

test("content script has no console errors on a test page", async () => {
  const page = await ctx.context.newPage();
  const logs = collectConsoleLogs(page);

  const testPagePath = path.resolve(__dirname, "fixtures/test-page.html");
  await page.goto(`file://${testPagePath}`);
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(3000);

  const errors = logs.filter((l) => l.type === "error");

  console.log("\n=== CONTENT SCRIPT CONSOLE LOGS ===");
  logs.forEach((l) =>
    console.log(`[${l.type.toUpperCase()}] ${l.text} (${l.location})`),
  );
  console.log(`=== ${errors.length} errors ===\n`);

  const criticalErrors = errors.filter(
    (e) =>
      !e.text.includes("net::ERR") &&
      !e.text.includes("favicon") &&
      !e.text.includes("DevTools"),
  );

  expect(criticalErrors).toEqual([]);

  await page.close();
});
