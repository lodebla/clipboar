import { expect, test } from "@playwright/test";
import { launchDesktop, type DesktopApp } from "./desktop-app";
import {
  captureTexts,
  isOverlayVisible,
  openArmory,
  openTooltip,
  overlayBounds,
  type TauriWindow,
} from "./windows";

let desktop: DesktopApp | undefined;

test.afterEach(async () => {
  await desktop?.close();
  desktop = undefined;
});

async function seeded(texts: readonly string[]): Promise<{ app: DesktopApp; tooltip: TauriWindow }> {
  desktop = await launchDesktop();
  const tooltip = await openTooltip(desktop);
  await captureTexts(desktop, tooltip, texts);
  await tooltip.press("Escape");
  await expect.poll(() => isOverlayVisible(desktop!, "tooltip")).toBe(false);
  return { app: desktop, tooltip };
}

async function centredCard(window: TauriWindow): Promise<string> {
  return window.innerText(await window.find('[data-position="center"]'));
}

test("opens bottom-center and navigates the centred card without touching the clipboard", async () => {
  const { app, tooltip } = await seeded(["alpha clip", "bravo clip", "charlie clip"]);
  await app.control.writeClipboardText("outside value");
  await expect.poll(() => tooltip.execute(async () => {
    const page = await window.clipboardDesktop.queryHistory({
      clientId: "armory-spec",
      token: Date.now(),
      query: "outside value",
      category: "all",
      filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
      offset: 0,
      limit: 1,
    });
    return page.items[0]?.preview;
  })).toBe("outside value");

  const handedBack = await app.control.reactivations();
  expect(handedBack).toEqual(["0xE2E"]);
  const armory = await openArmory(app);
  await expect.poll(async () => armory.isVisible(await armory.find(".quick-armory-app"))).toBe(true);
  await expect.poll(() => centredCard(armory)).toContain("outside value");

  const bounds = await overlayBounds(app, "armory");
  expect(bounds).not.toBeNull();
  const workArea = await armory.workArea();
  expect(bounds!.y + bounds!.height).toBe(workArea.y + workArea.height - 20);
  expect(bounds!.x).toBe(Math.round(workArea.x + (workArea.width - bounds!.width) / 2));

  await armory.press("ArrowRight");
  await expect.poll(() => centredCard(armory)).toContain("charlie clip");
  await armory.press("ArrowLeft");
  await armory.press("1");
  expect(await app.control.readClipboardText()).toBe("outside value");
  expect(await app.control.injections()).toEqual([]);
  expect(await app.control.reactivations()).toEqual(handedBack);

  await armory.press("Escape");
  await expect.poll(() => isOverlayVisible(app, "armory")).toBe(false);
  await expect.poll(() => app.control.reactivations()).toEqual([...handedBack, "0xE2E"]);
  expect(await app.control.readClipboardText()).toBe("outside value");
});

test("confirms into the captured target and keeps the clip when retention is on", async () => {
  const { app } = await seeded(["keep me in clipboard"]);
  const before = await app.control.reactivations();
  const armory = await openArmory(app);
  await expect.poll(() => centredCard(armory)).toContain("keep me in clipboard");
  await armory.press("Enter");

  await expect.poll(() => app.control.injections()).toEqual([
    { windowId: "0xE2E", clipboardText: "keep me in clipboard" },
  ]);
  await expect.poll(() => isOverlayVisible(app, "armory")).toBe(false);
  expect(await app.control.readClipboardText()).toBe("keep me in clipboard");
  expect(await app.control.reactivations()).toEqual([...before, "0xE2E"]);
});

type ArmoryFrameWindow = Window & {
  __firstCard?: { suggested: boolean; centered: boolean; opacity: number };
};

async function observeNextOpening(armory: TauriWindow): Promise<void> {
  await armory.execute(() => {
    const unsubscribe = window.clipboardDesktop.onOverlayStateChanged(({ state }) => {
      if (!state.visible || state.surface !== "quick-armory") return;
      unsubscribe();
      requestAnimationFrame(() => {
        const host = document.querySelector("#clipboard-manager-quick-armory-host");
        const track = host?.shadowRoot?.querySelector(".quick-armory-stage__row--active .quick-armory-carousel__track");
        const card = track?.querySelector<HTMLElement>('[data-position="center"]');
        if (!card || !track) return;
        const bounds = card.getBoundingClientRect();
        const row = track.getBoundingClientRect();
        (window as ArmoryFrameWindow).__firstCard = {
          suggested: card.dataset.entryId === state.target?.suggestedIds?.[0],
          centered: Math.abs(bounds.left + bounds.width / 2 - row.left - row.width / 2) <= 1,
          opacity: Number(getComputedStyle(card).opacity),
        };
      });
    });
  });
}

test("suggests a repeated paste in both overlays and clears learning when switched off", async () => {
  const { app, tooltip } = await seeded(["usual text", "latest text"]);
  await tooltip.execute(() => window.clipboardDesktop.updateDesktopSettings({
    contextualRanking: true, armoryRetainConfirmedItemInClipboard: false,
  }));
  for (let count = 1; count <= 2; count++) {
    const armory = await openArmory(app);
    await expect.poll(() => centredCard(armory)).toContain("latest text");
    await armory.press("ArrowRight");
    await expect.poll(() => centredCard(armory)).toContain("usual text");
    if (count === 2) await observeNextOpening(armory);
    await armory.press("Enter");
    await expect.poll(() => app.control.injections()).toEqual(
      Array.from({ length: count }, () => ({ windowId: "0xE2E", clipboardText: "usual text" })),
    );
    await expect.poll(() => isOverlayVisible(app, "armory")).toBe(false);
    if (count === 1) await expect.poll(() => app.control.readClipboardText()).toBe("latest text");
  }
  const ranked = await openArmory(app);
  await expect.poll(() => centredCard(ranked)).toContain("usual text");
  await expect.poll(() => ranked.execute(() => (window as ArmoryFrameWindow).__firstCard ?? null))
    .toEqual({ suggested: true, centered: true, opacity: 1 });
  await ranked.press("Escape");
  await expect.poll(() => isOverlayVisible(app, "armory")).toBe(false);
  const history = await openTooltip(app);
  const firstPreview = async () => history.innerText(await history.find(".clipboard-item"));
  await expect.poll(firstPreview).toContain("usual text");
  await history.execute(() => window.clipboardDesktop.updateDesktopSettings({ contextualRanking: false }));
  await expect.poll(firstPreview).toContain("latest text");
  await history.press("Escape");
  await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);
  await history.execute(() => window.clipboardDesktop.updateDesktopSettings({ contextualRanking: true }));
  const cold = await openArmory(app);
  await expect.poll(() => centredCard(cold)).toContain("latest text");
});

test("restores the previous clipboard after confirmation when retention is off", async () => {
  const { app } = await seeded(["transient clip"]);
  const tooltip = await openTooltip(app);
  await (await tooltip.role("button", "Impostazioni rapide")).click();
  const drawer = await tooltip.role("dialog", "Impostazioni rapide");
  await (await tooltip.label("Mantieni negli appunti la clip confermata", { within: drawer })).click();
  await expect.poll(() => tooltip.execute(() => window.clipboardDesktop.getDesktopSettings()))
    .toMatchObject({ armoryRetainConfirmedItemInClipboard: false });
  // Escape is scoped: the first closes the drawer, the second dismisses the Tooltip.
  await tooltip.press("Escape");
  await expect.poll(() => tooltip.count('[role="dialog"]')).toBe(0);
  await tooltip.press("Escape");
  await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);

  await app.control.writeClipboardText("previous clipboard");
  const armory = await openArmory(app);
  await armory.press("ArrowRight");
  await expect.poll(() => centredCard(armory)).toContain("transient clip");
  await armory.press("Enter");

  await expect.poll(() => app.control.injections()).toEqual([
    { windowId: "0xE2E", clipboardText: "transient clip" },
  ]);
  await expect.poll(() => app.control.readClipboardText()).toBe("previous clipboard");
});

test("refreshes live and hands off from the Tooltip without losing its target", async () => {
  const { app } = await seeded(["first entry"]);
  const tooltip = await openTooltip(app);
  const armory = await openArmory(app);
  await expect.poll(() => isOverlayVisible(app, "tooltip")).toBe(false);
  const tooltipState = await tooltip.execute(() => window.clipboardDesktop.getOverlayState("tooltip"));
  expect(tooltipState.target?.label).toBe("notepad.exe");

  await app.control.writeClipboardText("arrived while open");
  await expect.poll(async () => armory.innerText(await armory.find(".quick-armory-app"))).toContain("arrived while open");
  await expect.poll(() => centredCard(armory)).toContain("first entry");
  await expect.poll(async () => armory.innerText(await armory.testId("armory-target-status"))).toContain("notepad.exe");
  await armory.press("Enter");
  await expect.poll(() => app.control.injections()).toEqual([
    { windowId: "0xE2E", clipboardText: "first entry" },
  ]);
});

test("shows the copy confirmation hint until a new opening captures a target", async () => {
  const { app } = await seeded(["warmup hint clip"]);
  await app.control.setTargetAvailable(false);
  let armory = await openArmory(app);
  const hint = await armory.testId("armory-confirm-hint");
  await expect.poll(() => armory.renderedText(hint)).toBe("Invio Copia");

  await armory.press("Escape");
  await expect.poll(() => isOverlayVisible(app, "armory")).toBe(false);
  await app.control.setTargetAvailable(true);
  await app.control.setTargetReadiness("starting");
  armory = await openArmory(app);
  const targetStatus = await armory.testId("armory-target-status");
  const reloadedHint = await armory.testId("armory-confirm-hint");
  await expect.poll(() => targetStatus.getAttribute("data-target")).toBe("starting");
  await expect.poll(() => armory.renderedText(reloadedHint)).toBe("Invio Copia");
  await app.control.setTargetReadiness("ready");
  await expect.poll(() => targetStatus.getAttribute("data-target")).toBe("ready-next-open");
  await expect.poll(() => armory.renderedText(reloadedHint)).toBe("Invio Copia");

  await armory.press("Escape");
  await expect.poll(() => isOverlayVisible(app, "armory")).toBe(false);
  armory = await openArmory(app);
  await expect.poll(async () => armory.renderedText(await armory.testId("armory-confirm-hint"))).toBe("Invio Incolla");
});
