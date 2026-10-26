import { test, expect } from "@playwright/test";
import path from "path";
import { setupExtensionContext, teardownExtensionContext, type ExtensionFixture } from "./helpers/test-context";
import { getPopupUrl } from "./helpers/extension-loader";

let ctx: ExtensionFixture;
test.beforeAll(async () => { ctx = await setupExtensionContext(); });
test.afterAll(async () => { await teardownExtensionContext(ctx); });

test("expands a tagged clip in page inputs and contenteditable", async () => {
  const extension = await ctx.context.newPage();
  const page = await ctx.context.newPage();
  try {
    await extension.goto(getPopupUrl(ctx.extensionId));
    await extension.evaluate(async () => {
      const { settings = {} } = await chrome.storage.sync.get("settings");
      await chrome.storage.sync.set({ settings: { ...settings, snippetsEnabled: true, tooltipOpenOnFocus: false } });
      const response = await chrome.runtime.sendMessage({
        type: "clipboard:replace-history",
        data: { items: [{ id: "snippet-e2e", timestamp: Date.now(), type: "text", content: "Testo espanso", snippetTag: "saluto", isPinned: false, source: "extension" }] },
      }) as unknown as { success?: boolean };
      if (!response?.success) throw new Error("Snippet fixture seed failed");
    });
    await page.goto(`file://${path.resolve(__dirname, "fixtures/test-page.html")}?snippet-expansion=1`);
    await page.waitForTimeout(1000);
    const input = page.locator("#text-input");
    await input.pressSequentially("::saluto ");
    await expect(input).toHaveValue("Testo espanso ");
    const editable = page.locator("#editable-div");
    await editable.fill("");
    await editable.pressSequentially("::saluto ");
    await expect(editable).toHaveText("Testo espanso ");
  } finally {
    await page.close();
    await extension.close();
  }
});
