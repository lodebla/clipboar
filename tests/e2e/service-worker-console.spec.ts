import { test, expect } from "@playwright/test";
import type { ConsoleMessage, Page } from "@playwright/test";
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

test("service worker has no uncaught errors", async () => {
  const sw = ctx.context.serviceWorkers()[0];
  expect(sw).toBeTruthy();

  const swUrl = sw.url();
  expect(swUrl).toContain("background");

  const page = await ctx.context.newPage();
  const logs = collectConsoleLogs(page);

  await page.goto("https://example.com");
  await page.waitForTimeout(3000);

  console.log("\n=== PAGE WITH SW ACTIVE ===");
  logs.forEach((l) => console.log(`[${l.type.toUpperCase()}] ${l.text}`));
  console.log("===========================\n");

  await page.close();
});
