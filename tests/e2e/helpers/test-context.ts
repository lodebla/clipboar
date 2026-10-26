import { test as base, type BrowserContext } from "@playwright/test";
import { launchWithExtension, getExtensionId } from "./extension-loader";

/**
 * Shared fixture providing extension context + ID.
 * Each spec file gets its own context via beforeAll/afterAll pair.
 */
export interface ExtensionFixture {
  context: BrowserContext;
  extensionId: string;
}

/**
 * Setup an extension browser context before all tests in a file.
 * Call `afterAll(() => teardownExtensionContext(ctx))` to close it.
 */
export async function setupExtensionContext(
  userDataDir = "",
): Promise<ExtensionFixture> {
  const context = await launchWithExtension(userDataDir);
  const extensionId = await getExtensionId(context);
  return { context, extensionId };
}

export async function teardownExtensionContext(ctx: ExtensionFixture): Promise<void> {
  await ctx.context.close();
}
