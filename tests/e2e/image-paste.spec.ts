import { test, expect, type Page } from "@playwright/test";
import path from "path";
import {
  setupExtensionContext,
  teardownExtensionContext,
  type ExtensionFixture,
} from "./helpers/test-context";

let ctx: ExtensionFixture;
const TEST_PAGE = path.resolve(__dirname, "fixtures/test-page.html");
const IMAGE_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9QzwAEIGAUow0DACfpAQ8D1aH2AAAAAElFTkSuQmCC";
const IMAGE = `data:image/png;base64,${IMAGE_BASE64}`;
const IMAGE_BYTES = Buffer.from(IMAGE_BASE64, "base64").length;

test.beforeAll(async () => {
  ctx = await setupExtensionContext();
  const admin = await ctx.context.newPage();
  await admin.goto(`chrome-extension://${ctx.extensionId}/www/index.html`);
  await admin.evaluate(async (image) => {
    await chrome.storage.sync.set({
      settings: {
        tooltipShowIcon: true,
        tooltipOpenOnFocus: true,
        tooltipPosition: "below-input",
        themeName: "midnight",
      },
    });
    await chrome.runtime.sendMessage({
      type: "clipboard:replace-history",
      data: {
        items: [
          {
            id: "only-image",
            timestamp: Date.now(),
            type: "image",
            content: image,
            isPinned: false,
            source: "extension",
            searchableText: "",
          },
        ],
      },
    });
  }, IMAGE);
  await admin.close();
});

test.afterAll(async () => {
  await teardownExtensionContext(ctx);
});

async function openFixture(): Promise<Page> {
  const page = await ctx.context.newPage();
  await page.goto(`file://${TEST_PAGE}`);
  await page.waitForTimeout(1500);
  return page;
}

/** Opens the Tooltip on a field and confirms the only (image) clip with the keyboard. */
async function pasteFromTooltip(page: Page, selector: string) {
  await page.click(selector);
  await page.waitForTimeout(1000);
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(200);
  await page.keyboard.press("Enter");
}

test.describe("Image paste", () => {
  test("Tooltip pastes the image file into a page that accepts pasted images", async () => {
    const page = await openFixture();
    await pasteFromTooltip(page, "#chat-composer");
    await expect(page.locator("#chat-composer")).toHaveAttribute(
      "data-pasted-image",
      `image/png:${IMAGE_BYTES}`,
    );
    // The image was delivered as a file, never as data-URL text.
    await expect(page.locator("#chat-composer")).toHaveValue("");
    await page.close();
  });

  test("Tooltip inserts the image into a plain contenteditable", async () => {
    const page = await openFixture();
    // The attached Tooltip searches with the field's text, so start from an empty editor.
    await page.evaluate(() => document.getElementById("editable-div")?.replaceChildren());
    await pasteFromTooltip(page, "#editable-div");
    await expect(page.locator("#editable-div img")).toHaveAttribute("src", IMAGE);
    await page.close();
  });

  test("popup paste delivers the image file, and reports fields that cannot hold images", async () => {
    const extensionPage = await ctx.context.newPage();
    await extensionPage.goto(`chrome-extension://${ctx.extensionId}/www/index.html`);
    const page = await openFixture();
    const pasteImage = async () => {
      await page.bringToFront();
      return extensionPage.evaluate(
        (content) =>
          chrome.runtime.sendMessage({
            type: "paste-to-active",
            data: { content, type: "image" },
          }),
        IMAGE,
      );
    };

    await page.click("#chat-composer");
    await page.keyboard.press("Escape");
    expect(await pasteImage()).toMatchObject({ success: true });
    await expect(page.locator("#chat-composer")).toHaveAttribute(
      "data-pasted-image",
      `image/png:${IMAGE_BYTES}`,
    );

    // A plain text input cannot hold an image: the popup is told so it can copy it.
    await page.click("#text-input");
    await page.keyboard.press("Escape");
    expect(await pasteImage()).toMatchObject({
      success: false,
      error: "image-not-insertable",
    });
    await expect(page.locator("#text-input")).toHaveValue("");

    await page.close();
    await extensionPage.close();
  });
});
