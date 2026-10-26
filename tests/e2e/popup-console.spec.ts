import { test, expect } from "@playwright/test";
import type { ConsoleMessage, Page } from "@playwright/test";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";
import { getPopupUrl } from "./helpers/extension-loader";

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

test("popup page has no console errors", async () => {
  const page = await ctx.context.newPage();
  const logs = collectConsoleLogs(page);
  const failedRequests: string[] = [];
  page.on("requestfailed", (request) => {
    failedRequests.push(request.url());
  });

  await page.goto(getPopupUrl(ctx.extensionId));
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(3000);

  const errors = logs.filter((l) => l.type === "error");
  const warnings = logs.filter((l) => l.type === "warning");

  console.log("\n=== POPUP CONSOLE LOGS ===");
  logs.forEach((l) =>
    console.log(`[${l.type.toUpperCase()}] ${l.text} (${l.location})`),
  );
  console.log(`=== ${errors.length} errors, ${warnings.length} warnings ===\n`);

  expect(errors).toEqual([]);
  expect(
    failedRequests.filter((url) => /favicon|\/icons\//i.test(url)),
  ).toEqual([]);

  await page.close();
});
