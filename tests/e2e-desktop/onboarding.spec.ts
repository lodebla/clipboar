import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchDesktop, type DesktopApp } from "./desktop-app";
import { openFirstRun, windowAt, type TauriWindow, type WebElement } from "./windows";

let desktop: DesktopApp | undefined;
let legacyHome: string | undefined;

async function displayed(element: WebElement): Promise<boolean> {
  return await element.isDisplayed().catch(() => false);
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

test.afterEach(async () => {
  await desktop?.close();
  desktop = undefined;
  if (legacyHome) await rm(legacyHome, { recursive: true, force: true });
  legacyHome = undefined;
});

test("first run: encrypted profile with a confirmed recovery key, onboarding with postponed pairing, legacy import", async () => {
  test.setTimeout(120_000);
  legacyHome = await mkdtemp(join(tmpdir(), "kb-legacy-home-"));
  await mkdir(join(legacyHome, ".clipboard-manager"));
  await writeFile(
    join(legacyHome, ".clipboard-manager", "history.json"),
    JSON.stringify([
      {
        id: "old-1",
        type: "text",
        content: "legacy clip from the old app",
        timestamp: Date.now() - 1_000,
        isPinned: true,
        source: "desktop",
      },
    ]),
  );
  const env = {
    CLIPBOARD_DESKTOP_ONBOARDING: "1",
    CLIPBOARD_DESKTOP_E2E_HOME: legacyHome,
  };
  desktop = await launchDesktop(undefined, env);

  // Phase A: nothing else runs yet; the choice is explicit (no preselection).
  const setup = await openFirstRun(desktop);
  const next = await setup.testId("first-run-continue");
  await expect.poll(() => next.isEnabled()).toBe(false);
  await (await setup.role("radio", "Profilo cifrato (consigliato)")).click();
  await (await setup.label("Passphrase (almeno 8 caratteri)")).setValue("correct horse battery");
  await (await setup.label("Ripeti la passphrase")).setValue("correct horse battery");
  await next.click();
  let recoveryKey = "";
  await expect.poll(async () => {
    recoveryKey = (await (await setup.testId("first-run-recovery-key")).getText()).trim();
    return recoveryKey;
  }).toMatch(/^([A-Z2-9]{5}-){7}[A-Z2-9]{5}$/);
  // A wrong confirmation is refused in the main process.
  const confirmation = await setup.label("Riscrivi la chiave di recupero per confermare");
  await confirmation.setValue("WRONG-KEY");
  await (await setup.testId("first-run-create")).click();
  const firstRunError = await setup.testId("first-run-error");
  await expect.poll(() => firstRunError.getText()).toContain("non corrisponde");
  await confirmation.setValue(recoveryKey.toLowerCase());
  await (await setup.testId("first-run-create")).click();

  // Phase B in Settings.
  const onboarding = await windowAt(desktop, "onboarding", "settings");
  await expect.poll(async () => displayed(await onboarding.testId("onboarding-login"))).toBe(true);
  const launchAtLogin = await onboarding.role("checkbox", "Avvia all'accesso a Windows", { exact: true });
  if (await launchAtLogin.isSelected()) await launchAtLogin.click();
  await (await onboarding.testId("onboarding-next")).click();
  const pairing = await onboarding.testId("onboarding-pairing");
  await expect.poll(() => displayed(pairing)).toBe(true);
  await expect.poll(() => onboarding.execute(() => document.activeElement?.textContent)).toBe("Collega il browser");
  const onboardingNext = await onboarding.testId("onboarding-next");
  await expect.poll(() => onboardingNext.isEnabled()).toBe(false);
  await (await onboarding.testId("onboarding-postpone")).click();
  await expect.poll(async () => displayed(await onboarding.testId("onboarding-postponed"))).toBe(true);
  await expect.poll(() => onboarding.execute(() => document.activeElement?.getAttribute("data-testid"))).toBe("onboarding-next");
  await onboardingNext.click();
  await expect.poll(async () => displayed(await onboarding.testId("onboarding-shortcuts"))).toBe(true);
  await onboardingNext.click();
  const pasteStep = '[data-testid="onboarding-paste-direct"], [data-testid="onboarding-paste-copy-only"]';
  await expect.poll(async () => displayed(await onboarding.find(pasteStep))).toBe(true);
  await onboardingNext.click();
  await expect.poll(async () => displayed(await onboarding.testId("onboarding-watcher"))).toBe(true);
  await (await onboarding.testId("onboarding-finish")).click();

  // Release status stays incomplete while no browser is paired.
  const settings = await windowAt(desktop, "desktop-settings", "settings");
  await expect.poll(async () => displayed(await settings.testId("release-incomplete"))).toBe(true);
  await expect.poll(() => (settings.testId("crypto-status")).then((status) => status.getText())).toContain("Profilo cifrato");
  expect(await settings.execute(async () => (await window.clipboardDesktop.getDesktopSettings()).launchAtLogin)).toBe(false);

  // The legacy history was imported and backed up.
  await expect
    .poll(
      () =>
        settings.execute(async () => {
          const page = await window.clipboardDesktop.queryHistory({
            clientId: "onboarding-spec",
            token: Date.now(),
            query: "",
            category: "all",
            filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
            offset: 0,
            limit: 10,
          });
          return page.items.map((item) => item.preview);
        }),
      { timeout: 15_000 },
    )
    .toContain("legacy clip from the old app");
  const legacyFiles = await readdir(join(legacyHome, ".clipboard-manager"));
  expect(legacyFiles).toHaveLength(1);
  expect(legacyFiles[0]).toMatch(/^history\.json\.migrated-/);
  const state = JSON.parse(await readFile(join(desktop.userData, "onboarding.json"), "utf8"));
  expect(state).toMatchObject({
    browserPairing: "postponed",
    completedAt: expect.any(Number),
  });

  // Restart: straight to the tray, no first run, no onboarding window. Settings
  // is prepared hidden at startup for a quick open, so wait for that renderer
  // and assert visibility rather than existence.
  const userData = desktop.userData;
  await desktop.stop();
  desktop = await launchDesktop(userData, env);
  await windowAt(desktop, "desktop-settings", "settings");
  const visibleUrls = (await Promise.all([
    desktop.control.windowInfo("first-run"),
    desktop.control.windowInfo("settings"),
  ])).filter((window) => window.visible).map((window) => window.url ?? "");
  expect(visibleUrls.filter((url) => /#\/(first-run|onboarding|desktop-settings)/.test(url))).toEqual([]);
});

test("closing the first-run window before choosing quits without creating a profile", async () => {
  test.setTimeout(60_000);
  desktop = await launchDesktop(undefined, {
    CLIPBOARD_DESKTOP_ONBOARDING: "1",
  });
  const setup: TauriWindow = await openFirstRun(desktop);
  const { pid } = await desktop.status();
  await setup.activate();
  await desktop.control.closeWindow("first-run");
  await expect.poll(() => processExists(pid), { timeout: 30_000 }).toBe(false);
  await expect(readdir(join(desktop.userData, "profile"))).rejects.toThrow();
});
