import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchDesktop, type DesktopApp } from "./desktop-app";
import { seedEncryptedProfile } from "./seed-profile";
import {
  captureTexts,
  clickTrayItem,
  openSettings,
  openTooltip,
  windowAt,
  type TauriWindow,
  type WebElement,
} from "./windows";

const FIRST_RUN_ENV = { CLIPBOARD_DESKTOP_ONBOARDING: "1" };
const SEEDED_RECOVERY_KEY = "desktop-e2e-recovery-key-known-only-to-this-test";

let desktop: DesktopApp | undefined;

/** The key element renders before the generated key text arrives. */
async function recoveryKeyOf(setup: TauriWindow): Promise<string> {
  let recoveryKey = "";
  await expect.poll(async () => {
    recoveryKey = (await (await setup.testId("first-run-recovery-key")).getText()).trim();
    return recoveryKey;
  }).toMatch(/^([A-Z2-9]{5}-){7}[A-Z2-9]{5}$/);
  return recoveryKey;
}

async function displayed(element: WebElement): Promise<boolean> {
  return await element.isDisplayed().catch(() => false);
}
async function hasDisplayedMatch(
  window: TauriWindow,
  selector: string,
  text: string,
): Promise<boolean> {
  for (const element of await window.matching(selector, text)) {
    if (await displayed(element)) return true;
  }
  return false;
}

async function seededEncryptedDesktop(
  passphrase: string,
  recoveryKey = SEEDED_RECOVERY_KEY,
): Promise<DesktopApp> {
  const userData = await mkdtemp(join(tmpdir(), "kb-passphrase-e2e-"));
  try {
    await seedEncryptedProfile(userData, {
      profileId: "passphrase-e2e-profile",
      passphrase,
      recoveryKey,
    });
    return await launchDesktop(userData);
  } catch (error) {
    await rm(userData, { recursive: true, force: true });
    throw error;
  }
}

async function finishOnboarding(app: DesktopApp): Promise<TauriWindow> {
  const onboarding = await windowAt(app, "onboarding", "settings");
  await expect.poll(async () => displayed(await onboarding.testId("onboarding-login"))).toBe(true);
  await (await onboarding.testId("onboarding-next")).click();
  await expect.poll(async () => displayed(await onboarding.testId("onboarding-pairing"))).toBe(true);
  const next = await onboarding.testId("onboarding-next");
  await expect.poll(() => next.isEnabled()).toBe(false);
  await (await onboarding.testId("onboarding-postpone")).click();
  await (await onboarding.testId("onboarding-next")).click();
  await expect.poll(async () => displayed(await onboarding.testId("onboarding-shortcuts"))).toBe(true);
  await (await onboarding.testId("onboarding-next")).click();
  await expect.poll(async () => displayed(await onboarding.testId("onboarding-paste"))).toBe(true);
  await (await onboarding.testId("onboarding-next")).click();
  await expect.poll(async () => displayed(await onboarding.testId("onboarding-watcher"))).toBe(true);
  await (await onboarding.testId("onboarding-finish")).click();
  return windowAt(app, "desktop-settings", "settings");
}

async function plaintextMatches(root: string, sentinel: string): Promise<string[]> {
  const utf8 = Buffer.from(sentinel, "utf8");
  const needles = [
    utf8,
    Buffer.from(sentinel, "utf16le"),
    Buffer.from(utf8.toString("base64")),
    Buffer.from(utf8.toString("base64url")),
  ];
  const hits: string[] = [];

  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (needles.some((needle) => Buffer.from(entry.name).includes(needle))) {
        hits.push(file);
      }
      if (entry.isDirectory()) {
        await visit(file);
      } else if (entry.isFile()) {
        const contents = await readFile(file);
        if (needles.some((needle) => contents.includes(needle))) hits.push(file);
      }
    }
  }

  await visit(root);
  return hits;
}

test.afterEach(async () => {
  await desktop?.close();
  desktop = undefined;
});

test("first-run validation stays inline and continues only for a matching policy-valid passphrase", async () => {
  desktop = await launchDesktop(undefined, FIRST_RUN_ENV);
  const setup = await windowAt(desktop, "first-run", "first-run");
  const next = await setup.testId("first-run-continue");

  await (await setup.role("radio", "Profilo cifrato (consigliato)")).click();
  const passphrase = await setup.testId("first-run-passphrase");
  const repeat = await setup.testId("first-run-passphrase-repeat");
  await expect.poll(() => next.isEnabled()).toBe(false);
  await expect.poll(() => setup.count('[data-testid="first-run-passphrase-issue"]')).toBe(0);
  await expect.poll(() => setup.count('[data-testid="first-run-repeat-issue"]')).toBe(0);

  await passphrase.setValue("abc");
  const issue = await setup.testId("first-run-passphrase-issue");
  await expect.poll(() => issue.getText()).toBe("Usa almeno 8 caratteri.");
  await expect.poll(() => next.isEnabled()).toBe(false);

  await passphrase.setValue("        ");
  await expect.poll(() => issue.getText()).toBe("La passphrase non può contenere solo spazi.");
  await expect.poll(() => next.isEnabled()).toBe(false);

  await passphrase.setValue("correct1");
  await repeat.setValue("different");
  const repeatIssue = await setup.testId("first-run-repeat-issue");
  await expect.poll(() => repeatIssue.getText()).toBe("Le passphrase non corrispondono.");
  await expect.poll(() => next.isEnabled()).toBe(false);

  await repeat.setValue("correct1");
  await expect.poll(() => setup.count('[data-testid="first-run-repeat-issue"]')).toBe(0);
  await expect.poll(() => next.isEnabled()).toBe(true);
});

test("first-run passphrase visibility toggles accessibly and the policy caps at 1024 code points", async () => {
  desktop = await launchDesktop(undefined, FIRST_RUN_ENV);
  const setup = await windowAt(desktop, "first-run", "first-run");
  await (await setup.role("radio", "Profilo cifrato (consigliato)")).click();

  const passphrase = await setup.testId("first-run-passphrase");
  const toggle = await setup.testId("first-run-toggle-visibility");
  await expect.poll(() => passphrase.getAttribute("type")).toBe("password");
  await expect.poll(() => toggle.getAttribute("aria-pressed")).toBe("false");
  await toggle.click();
  await expect.poll(() => passphrase.getAttribute("type")).toBe("text");
  await expect.poll(() => toggle.getAttribute("aria-pressed")).toBe("true");
  await toggle.click();
  await expect.poll(() => passphrase.getAttribute("type")).toBe("password");
  await expect.poll(() => toggle.getAttribute("aria-pressed")).toBe("false");

  const atLimit = "x".repeat(1024);
  await setup.fill(passphrase, atLimit);
  await passphrase.addValue("x");
  const issue = await setup.testId("first-run-passphrase-issue");
  await expect.poll(() => issue.getText()).toBe("Usa al massimo 1024 caratteri.");
  await expect.poll(() => (setup.testId("first-run-continue")).then((button) => button.isEnabled())).toBe(false);
  await setup.fill(passphrase, atLimit);
  await setup.fill(await setup.testId("first-run-passphrase-repeat"), atLimit);
  await expect.poll(() => setup.count('[data-testid="first-run-passphrase-issue"]')).toBe(0);
  await expect.poll(() => (setup.testId("first-run-continue")).then((button) => button.isEnabled())).toBe(true);
});

test("first-run recovery rejects a mismatch, copies the key, and accepts lowercase spaced confirmation", async () => {
  test.setTimeout(120_000);
  desktop = await launchDesktop(undefined, FIRST_RUN_ENV);
  const setup = await windowAt(desktop, "first-run", "first-run");
  await (await setup.role("radio", "Profilo cifrato (consigliato)")).click();
  await (await setup.testId("first-run-passphrase")).setValue("recovery confirmation passphrase");
  await (await setup.testId("first-run-passphrase-repeat")).setValue("recovery confirmation passphrase");
  await (await setup.testId("first-run-continue")).click();

  const recoveryKey = await recoveryKeyOf(setup);
  await (await setup.testId("first-run-copy-key")).click();
  await expect.poll(() => desktop!.control.readClipboardText()).toBe(recoveryKey);

  const confirmation = await setup.testId("first-run-recovery-confirm");
  await confirmation.setValue("WRONG-KEY");
  await (await setup.testId("first-run-create")).click();
  const firstRunError = await setup.testId("first-run-error");
  await expect.poll(() => firstRunError.getText()).toBe(
    "La chiave riscritta non corrisponde: controllala e riprova.",
  );

  await confirmation.setValue(recoveryKey.toLowerCase().replaceAll("-", " "));
  await (await setup.testId("first-run-create")).click();
  const onboarding = await windowAt(desktop, "onboarding", "settings");
  await expect.poll(async () => displayed(await onboarding.testId("onboarding-login"))).toBe(true);
});

test("Unicode passphrases preserve leading and trailing spaces through lock and unlock", async () => {
  test.setTimeout(120_000);
  const exactPassphrase = "  pässwörd🔐 ok  ";
  desktop = await launchDesktop(undefined, FIRST_RUN_ENV);
  const setup = await windowAt(desktop, "first-run", "first-run");
  await (await setup.role("radio", "Profilo cifrato (consigliato)")).click();
  await (await setup.testId("first-run-passphrase")).setValue(exactPassphrase);
  await (await setup.testId("first-run-passphrase-repeat")).setValue(exactPassphrase);
  await (await setup.testId("first-run-continue")).click();
  const recoveryKey = await recoveryKeyOf(setup);
  await (await setup.testId("first-run-recovery-confirm")).setValue(recoveryKey);
  await (await setup.testId("first-run-create")).click();

  const settings = await finishOnboarding(desktop);
  await expect.poll(async () => (await settings.testId("crypto-status")).getText()).toContain("sbloccato");
  await clickTrayItem(desktop, "lock");
  await expect.poll(async () => (await settings.testId("crypto-status")).getText()).toMatch(/\bbloccato\b/);

  const unlock = await settings.label("Passphrase", { exact: true });
  await unlock.setValue(exactPassphrase.trim());
  await (await settings.role("button", "Sblocca", { exact: true })).click();
  await expect.poll(async () => (await settings.find('.security [role="alert"]')).getText()).toBe("Passphrase non corretta.");

  await unlock.setValue(exactPassphrase);
  await (await settings.role("button", "Sblocca", { exact: true })).click();
  await expect.poll(async () => (await settings.testId("crypto-status")).getText()).toContain("sbloccato");
});

test("a plain profile can be encrypted without losing history or plaintext protection across restart", async () => {
  test.setTimeout(180_000);
  desktop = await launchDesktop(undefined, FIRST_RUN_ENV);
  const setup = await windowAt(desktop, "first-run", "first-run");
  await (await setup.role("radio", "Profilo non cifrato")).click();
  await (await setup.testId("first-run-continue")).click();
  const settings = await finishOnboarding(desktop);
  await expect.poll(async () => (await settings.testId("crypto-status")).getText()).toContain("Profilo non cifrato");

  const sentinel = "E2E_SENTINEL_PLAINTEXT_MIGRATION_314159";
  const page = await openTooltip(desktop);
  await captureTexts(desktop, page, [sentinel]);
  await expect.poll(() => hasDisplayedMatch(page, ".clipboard-item", sentinel)).toBe(true);

  await (await settings.testId("crypto-enable-start")).click();
  const nextPassphrase = await settings.testId("crypto-enable-passphrase");
  await nextPassphrase.setValue("short");
  const issue = await settings.testId("crypto-enable-passphrase-issue");
  await expect.poll(() => issue.getText()).toBe("Usa almeno 8 caratteri.");
  const continueEncryption = await settings.testId("crypto-enable-continue");
  await expect.poll(() => continueEncryption.isEnabled()).toBe(false);
  await nextPassphrase.setValue("migration encryption passphrase");
  await (await settings.testId("crypto-enable-repeat")).setValue("migration encryption passphrase");
  await continueEncryption.click();

  const recoveryKey = (await (await settings.testId("crypto-enable-recovery-key")).getText()).trim();
  const confirmation = await settings.testId("crypto-enable-confirmation");
  await confirmation.setValue("WRONG-KEY");
  await (await settings.testId("crypto-enable-submit")).click();
  const enableError = await settings.testId("crypto-enable-error");
  await expect.poll(() => enableError.getText()).toBe("La chiave riscritta non corrisponde: controllala e riprova.");
  await confirmation.setValue(recoveryKey);
  await (await settings.testId("crypto-enable-submit")).click();
  const cryptoStatus = await settings.testId("crypto-status");
  await expect.poll(() => cryptoStatus.getText()).toContain("Profilo cifrato");
  await expect.poll(() => cryptoStatus.getText()).toContain("sbloccato");
  await expect.poll(async () => (await settings.testId("crypto-action-success")).getText()).toContain("Cifratura attivata.");
  await expect.poll(() => hasDisplayedMatch(page, ".clipboard-item", sentinel)).toBe(true);
  expect(await plaintextMatches(desktop.userData, sentinel)).toEqual([]);

  const userData = desktop.userData;
  await desktop.stop();
  desktop = await launchDesktop(userData);
  const restartedSettings = await openSettings(desktop);
  await expect.poll(async () => (await restartedSettings.testId("crypto-status")).getText()).toContain("sbloccato");
  const restartedTooltip = await openTooltip(desktop);
  await expect.poll(() => hasDisplayedMatch(restartedTooltip, ".clipboard-item", sentinel)).toBe(true);

  await clickTrayItem(desktop, "lock");
  await expect.poll(async () => (await restartedSettings.testId("crypto-status")).getText()).toMatch(/\bbloccato\b/);
  await (await restartedSettings.label("Passphrase", { exact: true })).setValue("migration encryption passphrase");
  await (await restartedSettings.role("button", "Sblocca", { exact: true })).click();
  await expect.poll(async () => (await restartedSettings.testId("crypto-status")).getText()).toContain("sbloccato");

  await clickTrayItem(desktop, "lock");
  await expect.poll(async () => (await restartedSettings.testId("crypto-status")).getText()).toMatch(/\bbloccato\b/);
  await (await restartedSettings.label("Chiave di recupero")).setValue(recoveryKey.toLowerCase().replaceAll("-", ""));
  await (await restartedSettings.role("button", "Sblocca con chiave di recupero")).click();
  await expect.poll(async () => (await restartedSettings.testId("crypto-status")).getText()).toContain("sbloccato");
  const recoveredTooltip = await openTooltip(desktop);
  await expect.poll(() => hasDisplayedMatch(recoveredTooltip, ".clipboard-item", sentinel)).toBe(true);
});

test("a recovery key resets a forgotten passphrase and preserves recovery access", async () => {
  test.setTimeout(150_000);
  desktop = await seededEncryptedDesktop("original passphrase");
  const settings = await openSettings(desktop);
  await clickTrayItem(desktop, "lock");
  await expect.poll(async () => (await settings.testId("crypto-status")).getText()).toMatch(/\bbloccato\b/);
  await (await settings.testId("crypto-forgot-start")).click();

  const recovery = await settings.testId("crypto-forgot-recovery");
  const nextPassphrase = await settings.testId("crypto-forgot-passphrase");
  const repeat = await settings.testId("crypto-forgot-repeat");
  await recovery.setValue("WRONG-RECOVERY-KEY");
  await nextPassphrase.setValue("replacement passphrase");
  await repeat.setValue("replacement passphrase");
  await (await settings.testId("crypto-forgot-submit")).click();
  const forgotError = await settings.testId("crypto-forgot-error");
  await expect.poll(() => forgotError.getText()).toBe("Chiave di recupero non corretta.");

  await recovery.setValue(SEEDED_RECOVERY_KEY);
  await nextPassphrase.setValue("short");
  await repeat.setValue("short");
  const passphraseIssue = await settings.testId("crypto-forgot-passphrase-issue");
  await expect.poll(() => passphraseIssue.getText()).toBe("Usa almeno 8 caratteri.");
  const submit = await settings.testId("crypto-forgot-submit");
  await expect.poll(() => submit.isEnabled()).toBe(false);

  const newPassphrase = "replacement passphrase";
  await nextPassphrase.setValue(newPassphrase);
  await repeat.setValue(newPassphrase);
  await submit.click();
  await expect.poll(async () => (await settings.testId("crypto-status")).getText()).toContain("sbloccato");
  await expect.poll(async () => (await settings.testId("crypto-action-success")).getText()).toContain("Passphrase reimpostata.");

  await clickTrayItem(desktop, "lock");
  await expect.poll(async () => (await settings.testId("crypto-status")).getText()).toMatch(/\bbloccato\b/);
  const unlock = await settings.label("Passphrase", { exact: true });
  await unlock.setValue("original passphrase");
  await (await settings.role("button", "Sblocca", { exact: true })).click();
  await expect.poll(async () => (await settings.find('.security [role="alert"]')).getText()).toBe("Passphrase non corretta.");
  await unlock.setValue(newPassphrase);
  await (await settings.role("button", "Sblocca", { exact: true })).click();
  await expect.poll(async () => (await settings.testId("crypto-status")).getText()).toContain("sbloccato");

  await clickTrayItem(desktop, "lock");
  await expect.poll(async () => (await settings.testId("crypto-status")).getText()).toMatch(/\bbloccato\b/);
  await (await settings.label("Chiave di recupero")).setValue(SEEDED_RECOVERY_KEY);
  await (await settings.role("button", "Sblocca con chiave di recupero")).click();
  await expect.poll(async () => (await settings.testId("crypto-status")).getText()).toContain("sbloccato");
});

test("Settings rotation rejects a wrong current and short next passphrase before replacing the old secret", async () => {
  test.setTimeout(150_000);
  desktop = await seededEncryptedDesktop("rotation original passphrase");
  const settings = await openSettings(desktop);
  const current = await settings.label("Passphrase attuale");
  const nextPassphrase = await settings.testId("crypto-rotate-passphrase");
  const repeat = await settings.testId("crypto-rotate-repeat");
  const change = await settings.role("button", "Cambia passphrase");
  await current.setValue("wrong current passphrase");
  await nextPassphrase.setValue("rotation replacement passphrase");
  await repeat.setValue("rotation replacement passphrase");
  await change.click();
  await expect.poll(async () => (await settings.find('.security [role="alert"]')).getText()).toBe("Passphrase non corretta.");

  await current.setValue("rotation original passphrase");
  await nextPassphrase.setValue("short");
  await repeat.setValue("short");
  const issue = await settings.testId("crypto-rotate-passphrase-issue");
  await expect.poll(() => issue.getText()).toBe("Usa almeno 8 caratteri.");
  await expect.poll(() => change.isEnabled()).toBe(false);

  const newPassphrase = "rotation replacement passphrase";
  await nextPassphrase.setValue(newPassphrase);
  await repeat.setValue(newPassphrase);
  await change.click();
  await expect.poll(() => settings.execute(() => document.querySelector<HTMLElement>('[data-testid="crypto-action-success"]')?.innerText ?? ""))
    .toContain("Passphrase aggiornata.");
  expect(await settings.count('.security [role="alert"]')).toBe(0);

  await clickTrayItem(desktop, "lock");
  await expect.poll(async () => (await settings.testId("crypto-status")).getText()).toMatch(/\bbloccato\b/);
  const unlock = await settings.label("Passphrase", { exact: true });
  await unlock.setValue("rotation original passphrase");
  await (await settings.role("button", "Sblocca", { exact: true })).click();
  await expect.poll(async () => (await settings.find('.security [role="alert"]')).getText()).toBe("Passphrase non corretta.");
  await unlock.setValue(newPassphrase);
  await (await settings.role("button", "Sblocca", { exact: true })).click();
  await expect.poll(async () => (await settings.testId("crypto-status")).getText()).toContain("sbloccato");
});

test("the Tooltip forgotten-passphrase action opens a visible Settings window", async () => {
  desktop = await seededEncryptedDesktop("tooltip locked passphrase");
  const page = await openTooltip(desktop);
  await clickTrayItem(desktop, "lock");
  const unlockForm = await page.role("form", "Sblocca profilo");
  await expect.poll(() => displayed(unlockForm)).toBe(true);
  await (await page.testId("tooltip-forgot-passphrase")).click();

  const settings = await windowAt(desktop, "desktop-settings", "settings");
  await expect.poll(async () => (await desktop!.control.windowInfo("settings")).visible).toBe(true);
  await expect.poll(async () => displayed(await settings.testId("crypto-status"))).toBe(true);
});
