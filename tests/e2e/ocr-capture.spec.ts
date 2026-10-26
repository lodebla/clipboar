import { expect, test } from "@playwright/test";
import { setupExtensionContext, teardownExtensionContext } from "./helpers/test-context";

// Generates its own image; no downloaded fixture or remote OCR service is needed.
test("new image OCR loads local MV3 assets offline and becomes searchable", async () => {
  const fixture = await setupExtensionContext();
  const remoteRequests: string[] = [];
  fixture.context.on("request", (request) => {
    if (/^https?:/i.test(request.url())) remoteRequests.push(request.url());
  });
  await fixture.context.setOffline(true);
  try {
    const page = await fixture.context.newPage();
    await page.goto(`chrome-extension://${fixture.extensionId}/www/index.html`);
    const id = await page.evaluate(async () => {
      await chrome.storage.sync.set({ settings: { ocrEnabled: true, historyLimit: 0, retentionDays: 0 } });
      const canvas = document.createElement("canvas"); canvas.width = 1200; canvas.height = 260;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = "black"; context.font = "48px sans-serif";
      context.fillText("Ciao mondo. Il testo resta sul dispositivo.", 25, 90);
      context.fillText("Hello world. Offline image recognition.", 25, 180);
      const response: unknown = await chrome.runtime.sendMessage({ type: "clipboard:add", data: {
        id: "ocr-capture-fixture", timestamp: Date.now(), type: "image", content: canvas.toDataURL("image/png"),
        isPinned: false, source: "extension",
      } });
      if (typeof response !== "object" || response === null || !("mutation" in response))
        throw new Error("Image capture did not commit");
      return (response.mutation as { ids: string[] }).ids[0]!;
    });
    const query = (text: string) => page.evaluate(async (query) => {
      const response: unknown = await chrome.runtime.sendMessage({ type: "clipboard:query-history", data: {
        clientId: "ocr-e2e", token: Date.now(), query, category: "all", offset: 0, limit: 30,
      } });
      if (typeof response !== "object" || response === null || !("items" in response))
        throw new Error("History query failed");
      return response.items as Array<{ id: string; ocrText?: string }>;
    }, text);
    await expect.poll(async () => (await query("")).find((item) => item.id === id)?.ocrText, { timeout: 20_000 })
      .toContain("Il testo resta sul dispositivo");
    expect((await query("recognition")).some((item) => item.id === id)).toBe(true);
    expect(remoteRequests).toEqual([]);
  } finally {
    await teardownExtensionContext(fixture);
  }
});
