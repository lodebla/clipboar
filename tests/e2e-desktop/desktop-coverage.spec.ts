import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchDesktop, type DesktopApp } from "./desktop-app";
import { addClips, seedEncryptedProfile, seedProfile, type EncryptedProfileOptions, type ProfileSeedSpec } from "./seed-profile";
import {
  captureTexts,
  clickTrayItem,
  openArmory,
  openSettings,
  openTooltip,
  overlayBounds,
  type TauriWindow,
} from "./windows";

let desktop: DesktopApp | undefined;

async function hasDisplayedMatch(window: TauriWindow, selector: string, text: string | RegExp): Promise<boolean> {
  for (const element of await window.matching(selector, text)) {
    if (await window.isVisible(element)) return true;
  }
  return false;
}

async function seededDesktop(spec: ProfileSeedSpec, prefix: string): Promise<DesktopApp> {
  const userData = await mkdtemp(join(tmpdir(), prefix));
  try {
    await seedProfile(userData, spec);
    return await launchDesktop(userData);
  } catch (error) {
    await rm(userData, { recursive: true, force: true });
    throw error;
  }
}

async function seededEncryptedDesktop(
  options: EncryptedProfileOptions,
  prefix: string,
): Promise<DesktopApp> {
  const userData = await mkdtemp(join(tmpdir(), prefix));
  try {
    await seedEncryptedProfile(userData, options);
    return await launchDesktop(userData);
  } catch (error) {
    await rm(userData, { recursive: true, force: true });
    throw error;
  }
}

test.afterEach(async () => {
  await desktop?.close();
  desktop = undefined;
});

test("a category rule created and deleted in Settings adds and removes the Tooltip tab", async () => {
  desktop = await launchDesktop();
  const settings = await openSettings(desktop);
  await expect.poll(() => settings.count('section[aria-labelledby="settings-history"]')).toBe(1);
  const createRule = await settings.role("button", "Crea la tua prima regola");
  await settings.scrollIntoView(createRule);
  await expect.poll(() => settings.isVisible(createRule)).toBe(true);
  await createRule.click();
  const dialog = await settings.role("dialog");
  await (await settings.label("Nome della regola", { within: dialog })).setValue("Ticket");
  await (await settings.label("Espressione regolare", { within: dialog })).setValue("^TICKET-");
  await (await settings.label("Categoria di destinazione", { within: dialog })).click();
  await (await settings.role("option", "Personalizzata")).click();
  await (await settings.label("Nome della categoria personalizzata", { within: dialog })).setValue("Ticket");
  await (await settings.role("button", "Salva regola")).click();
  await expect.poll(() => hasDisplayedMatch(settings, ".rule-card", "Ticket")).toBe(true);

  const page = await openTooltip(desktop);
  await captureTexts(desktop, page, ["TICKET-42 printer jammed", "unmatched note"]);
  const ticketTab = await page.role("tab", /Ticket/);
  await expect.poll(() => page.isVisible(ticketTab)).toBe(true);
  await ticketTab.click();
  await expect.poll(() => hasDisplayedMatch(page, ".clipboard-item", "TICKET-42 printer jammed")).toBe(true);
  await expect.poll(() => page.matching(".clipboard-item", "unmatched note")).toHaveLength(0);

  const ruleCard = (await settings.matching(".rule-card", "Ticket"))[0]!;
  const actions = await settings.all(".rule-actions button", ruleCard);
  await actions[actions.length - 1]!.click();
  await expect.poll(() => settings.matching(".rule-card", "Ticket")).toHaveLength(0);
  await expect.poll(() => page.matching('[role="tab"]', /Ticket/)).toHaveLength(0);
});

test("history density configured in Settings persists when the Tooltip reopens", async () => {
  desktop = await launchDesktop();
  const settings = await openSettings(desktop);
  await expect.poll(() => settings.count('section[aria-labelledby="settings-history"]')).toBe(1);
  const density = await settings.role("radiogroup", "Densità elenco");
  await (await settings.role("radio", "Compatta", { within: density })).click();
  const page = await openTooltip(desktop);
  await captureTexts(desktop, page, ["density round trip"]);
  await expect.poll(() => hasDisplayedMatch(page, ".clipboard-item.density-compact", "density round trip")).toBe(true);
  await page.press("Escape");
  await openTooltip(desktop);
  await expect.poll(() => hasDisplayedMatch(page, ".clipboard-item.density-compact", "density round trip")).toBe(true);
});

test("Quick Settings drawer preferences persist into Desktop Settings", async () => {
  desktop = await launchDesktop();
  const page = await openTooltip(desktop);
  await (await page.role("button", "Impostazioni rapide")).click();
  const drawer = await page.role("dialog", "Impostazioni rapide");
  const dateFormat = await page.role("radiogroup", "Formato data", { within: drawer });
  const armorySize = await page.role("radiogroup", "Dimensione Quick Armory", { within: drawer });
  await (await page.role("radio", "Assoluta", { within: dateFormat })).click();
  await (await page.role("radio", "Grande", { within: armorySize })).click();

  const settings = await openSettings(desktop);
  const expected = { dateFormat: "absolute", armorySize: "large" };
  await expect.poll(() => settings.execute(async () => window.clipboardDesktop.getSharedSettings())).toMatchObject(expected);

  await settings.reload();
  await expect.poll(() => settings.count('section[aria-labelledby="settings-history"]')).toBe(1);
  const dateFormatReloaded = await settings.role("radiogroup", "Formato data");
  const armorySizeReloaded = await settings.role("radiogroup", "Dimensione");
  const absolute = await settings.role("radio", "Assoluta", { within: dateFormatReloaded });
  const large = await settings.role("radio", "Grande", { within: armorySizeReloaded });
  await expect.poll(() => absolute.getAttribute("aria-checked")).toBe("true");
  await expect.poll(() => large.getAttribute("aria-checked")).toBe("true");
});

test("Armory placement configured in Settings centers the next HUD on screen", async () => {
  desktop = await launchDesktop();
  const settings = await openSettings(desktop);
  await expect.poll(() => settings.count('section[aria-labelledby="settings-history"]')).toBe(1);
  await (await settings.role("combobox", "Posizione", { exact: true })).click();
  await (await settings.role("option", "Centro dello schermo")).click();
  // The save is asynchronous; the next opening reads the persisted placement.
  await expect.poll(() => settings.execute(() => window.clipboardDesktop.getDesktopSettings()))
    .toMatchObject({ armoryPlacement: "screen-center" });
  const armory = await openArmory(desktop);
  await expect.poll(async () => armory.isVisible(await armory.find(".quick-armory-app"))).toBe(true);
  const bounds = await overlayBounds(desktop, "armory");
  expect(bounds).not.toBeNull();
  const workArea = await armory.workArea();
  expect(bounds!.x).toBe(Math.round(workArea.x + (workArea.width - bounds!.width) / 2));
  expect(bounds!.y).toBe(Math.round(workArea.y + (workArea.height - bounds!.height) / 2));
});

test("a recovery key unlocks the tray-locked profile and restores readable history", async () => {
  const recoveryKey = "desktop-e2e-recovery-key-known-only-to-this-test";
  desktop = await seededEncryptedDesktop({
    profileId: "recovery-profile",
    passphrase: "correct horse battery staple",
    recoveryKey,
    batches: [[{
      type: "add",
      item: {
        id: "recovered-clip",
        type: "text",
        content: "history recovered with key",
        timestamp: Date.now(),
        isPinned: false,
        source: "desktop",
      },
    }]],
  }, "kb-desktop-recovery-");
  const settings = await openSettings(desktop);
  await expect.poll(async () => settings.innerText(await settings.testId("crypto-status"))).toContain("sbloccato");
  await clickTrayItem(desktop, "lock");
  await expect.poll(async () => settings.innerText(await settings.testId("crypto-status"))).toMatch(/\bbloccato\b/);
  await (await settings.label("Chiave di recupero")).setValue(recoveryKey);
  await (await settings.role("button", "Sblocca con chiave di recupero")).click();
  await expect.poll(async () => settings.innerText(await settings.testId("crypto-status"))).toContain("sbloccato");
  const page = await openTooltip(desktop);
  await expect.poll(() => hasDisplayedMatch(page, ".clipboard-item", "history recovered with key")).toBe(true);
});

test("the Tooltip date filter excludes old seeded clips while retaining recent clips", async () => {
  const now = Date.now();
  desktop = await seededDesktop(addClips([
    {
      id: "older-than-week",
      type: "text",
      content: "archived dated clip",
      timestamp: now - 12 * 24 * 60 * 60 * 1000,
      isPinned: false,
      source: "desktop",
    },
    {
      id: "within-week",
      type: "text",
      content: "recent dated clip",
      timestamp: now - 60 * 60 * 1000,
      isPinned: false,
      source: "desktop",
    },
  ]), "kb-desktop-date-");
  const page = await openTooltip(desktop);
  await expect.poll(() => hasDisplayedMatch(page, ".clipboard-item", "archived dated clip")).toBe(true);
  await expect.poll(() => hasDisplayedMatch(page, ".clipboard-item", "recent dated clip")).toBe(true);
  await (await page.role("button", "Filtri", { exact: true })).click();
  await (await page.label("Filtro data")).click();
  await (await page.role("option", "7 giorni")).click();
  await expect.poll(() => hasDisplayedMatch(page, ".clipboard-item", "recent dated clip")).toBe(true);
  await expect.poll(() => page.matching(".clipboard-item", "archived dated clip")).toHaveLength(0);
});
