import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { ProfileCryptoService } from "../../src-electron/crypto/profile-crypto";
import { MemoryWindowsKeyStore } from "../../src-electron/crypto/windows-key-store";
import { FileDesktopHistoryRepository } from "../../src-electron/repository/desktop-history-repository";
import {
  captureTexts,
  clickTrayItem,
  E2E_KEY_STORE_KEY,
  launchDesktop,
  openSettings,
  openTooltip,
  readClipboardText,
  tooltip,
  type DesktopApp,
} from "./electron-app";

const FIRST_RUN_ENV = { CLIPBOARD_DESKTOP_ONBOARDING: "1" };
const SEEDED_RECOVERY_KEY = "desktop-e2e-recovery-key-known-only-to-this-test";

let desktop: DesktopApp | undefined;

test.afterEach(async () => {
  await desktop?.close();
  desktop = undefined;
});

async function windowAt(app: ElectronApplication, route: string): Promise<Page> {
  await expect
    .poll(() => app.windows().some((page) => page.url().includes(`#/${route}`)), {
      timeout: 30_000,
    })
    .toBe(true);
  return app.windows().find((page) => page.url().includes(`#/${route}`))!;
}

async function finishOnboarding(app: ElectronApplication): Promise<Page> {
  const onboarding = await windowAt(app, "onboarding");
  await expect(onboarding.getByTestId("onboarding-login")).toBeVisible();
  await onboarding.getByTestId("onboarding-next").click();
  await expect(onboarding.getByTestId("onboarding-pairing")).toBeVisible();
  await expect(onboarding.getByTestId("onboarding-next")).toBeDisabled();
  await onboarding.getByTestId("onboarding-postpone").click();
  await onboarding.getByTestId("onboarding-next").click();
  await expect(onboarding.getByTestId("onboarding-shortcuts")).toBeVisible();
  await onboarding.getByTestId("onboarding-next").click();
  await expect(onboarding.getByTestId("onboarding-paste")).toBeVisible();
  await onboarding.getByTestId("onboarding-next").click();
  await expect(onboarding.getByTestId("onboarding-watcher")).toBeVisible();
  await onboarding.getByTestId("onboarding-finish").click();
  return windowAt(app, "desktop-settings");
}

async function seedEncryptedProfile(
  passphrase: string,
  recoveryKey = SEEDED_RECOVERY_KEY,
): Promise<string> {
  const userData = await mkdtemp(join(tmpdir(), "kb-passphrase-e2e-"));
  const crypto = new ProfileCryptoService({
    keyStore: new MemoryWindowsKeyStore(Buffer.from(E2E_KEY_STORE_KEY, "hex")),
  });
  await crypto.createEncryptedProfile({
    profileId: "passphrase-e2e-profile",
    passphrase,
    recoveryKey,
  });
  const repository = new FileDesktopHistoryRepository({
    root: join(userData, "profile"),
    actorId: "desktop-app",
    cryptoProfile: crypto,
  });
  await repository.open();
  await repository.close();
  return userData;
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

test("first-run validation stays inline and continues only for a matching policy-valid passphrase", async () => {
  desktop = await launchDesktop(undefined, FIRST_RUN_ENV);
  const setup = await windowAt(desktop.app, "first-run");
  const next = setup.getByTestId("first-run-continue");
  const passphrase = setup.getByTestId("first-run-passphrase");
  const repeat = setup.getByTestId("first-run-passphrase-repeat");
  const issue = setup.getByTestId("first-run-passphrase-issue");
  const repeatIssue = setup.getByTestId("first-run-repeat-issue");

  await setup.getByRole("radio", { name: "Profilo cifrato (consigliato)" }).click();
  await expect(next).toBeDisabled();
  await expect(issue).toHaveCount(0);
  await expect(repeatIssue).toHaveCount(0);

  await passphrase.fill("abc");
  await expect(issue).toHaveText("Usa almeno 8 caratteri.");
  await expect(next).toBeDisabled();

  await passphrase.fill("        ");
  await expect(issue).toHaveText("La passphrase non può contenere solo spazi.");
  await expect(next).toBeDisabled();

  await passphrase.fill("correct1");
  await repeat.fill("different");
  await expect(repeatIssue).toHaveText("Le passphrase non corrispondono.");
  await expect(next).toBeDisabled();

  await repeat.fill("correct1");
  await expect(repeatIssue).toHaveCount(0);
  await expect(next).toBeEnabled();
});

test("first-run passphrase visibility toggles accessibly and the policy caps at 1024 code points", async () => {
  desktop = await launchDesktop(undefined, FIRST_RUN_ENV);
  const setup = await windowAt(desktop.app, "first-run");
  await setup.getByRole("radio", { name: "Profilo cifrato (consigliato)" }).click();

  const passphrase = setup.getByTestId("first-run-passphrase");
  const toggle = setup.getByTestId("first-run-toggle-visibility");
  await expect(passphrase).toHaveAttribute("type", "password");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(passphrase).toHaveAttribute("type", "text");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await toggle.click();
  await expect(passphrase).toHaveAttribute("type", "password");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  await passphrase.focus();
  await setup.keyboard.type("x".repeat(1025));
  await expect(setup.getByTestId("first-run-passphrase-issue")).toHaveText(
    "Usa al massimo 1024 caratteri.",
  );
  await expect(setup.getByTestId("first-run-continue")).toBeDisabled();
  await passphrase.fill("x".repeat(1024));
  await setup.getByTestId("first-run-passphrase-repeat").fill("x".repeat(1024));
  await expect(setup.getByTestId("first-run-passphrase-issue")).toHaveCount(0);
  await expect(setup.getByTestId("first-run-continue")).toBeEnabled();
});

test("first-run recovery rejects a mismatch, copies the key, and accepts lowercase spaced confirmation", async () => {
  test.setTimeout(120_000);
  desktop = await launchDesktop(undefined, FIRST_RUN_ENV);
  const setup = await windowAt(desktop.app, "first-run");
  await setup.getByRole("radio", { name: "Profilo cifrato (consigliato)" }).click();
  await setup.getByTestId("first-run-passphrase").fill("recovery confirmation passphrase");
  await setup.getByTestId("first-run-passphrase-repeat").fill("recovery confirmation passphrase");
  await setup.getByTestId("first-run-continue").click();

  const recoveryKey = (await setup.getByTestId("first-run-recovery-key").textContent())!.trim();
  await setup.getByTestId("first-run-copy-key").click();
  await expect.poll(() => readClipboardText(desktop!.app)).toBe(recoveryKey);

  const confirmation = setup.getByTestId("first-run-recovery-confirm");
  await confirmation.fill("WRONG-KEY");
  await setup.getByTestId("first-run-create").click();
  await expect(setup.getByTestId("first-run-error")).toHaveText(
    "La chiave riscritta non corrisponde: controllala e riprova.",
  );

  await confirmation.fill(recoveryKey.toLowerCase().replaceAll("-", " "));
  await setup.getByTestId("first-run-create").click();
  const onboarding = await windowAt(desktop.app, "onboarding");
  await expect(onboarding.getByTestId("onboarding-login")).toBeVisible();
});

test("Unicode passphrases preserve leading and trailing spaces through lock and unlock", async () => {
  test.setTimeout(120_000);
  const exactPassphrase = "  pässwörd🔐 ok  ";
  desktop = await launchDesktop(undefined, FIRST_RUN_ENV);
  const setup = await windowAt(desktop.app, "first-run");
  await setup.getByRole("radio", { name: "Profilo cifrato (consigliato)" }).click();
  await setup.getByTestId("first-run-passphrase").fill(exactPassphrase);
  await setup.getByTestId("first-run-passphrase-repeat").fill(exactPassphrase);
  await setup.getByTestId("first-run-continue").click();
  const recoveryKey = (await setup.getByTestId("first-run-recovery-key").textContent())!.trim();
  await setup.getByTestId("first-run-recovery-confirm").fill(recoveryKey);
  await setup.getByTestId("first-run-create").click();

  const settings = await finishOnboarding(desktop.app);
  await expect(settings.getByTestId("crypto-status")).toContainText("sbloccato");
  await clickTrayItem(desktop.app, "lock");
  await expect(settings.getByTestId("crypto-status")).toContainText("bloccato");

  const unlock = settings.getByLabel("Passphrase", { exact: true });
  await unlock.fill(exactPassphrase.trim());
  await settings.getByRole("button", { name: "Sblocca", exact: true }).click();
  await expect(settings.locator(".security").getByRole("alert")).toHaveText("Passphrase non corretta.");

  await unlock.fill(exactPassphrase);
  await settings.getByRole("button", { name: "Sblocca", exact: true }).click();
  await expect(settings.getByTestId("crypto-status")).toContainText("sbloccato");
});

test("a plain profile can be encrypted without losing history or plaintext protection across restart", async () => {
  test.setTimeout(180_000);
  desktop = await launchDesktop(undefined, FIRST_RUN_ENV);
  const setup = await windowAt(desktop.app, "first-run");
  await setup.getByRole("radio", { name: "Profilo non cifrato" }).click();
  await setup.getByTestId("first-run-continue").click();
  const settings = await finishOnboarding(desktop.app);
  await expect(settings.getByTestId("crypto-status")).toContainText("Profilo non cifrato");

  const sentinel = "E2E_SENTINEL_PLAINTEXT_MIGRATION_314159";
  const page = await openTooltip(desktop.app);
  await captureTexts(desktop.app, page, [sentinel]);
  await expect(tooltip(page).locator(".clipboard-item", { hasText: sentinel })).toBeVisible();

  await settings.getByTestId("crypto-enable-start").click();
  const nextPassphrase = settings.getByTestId("crypto-enable-passphrase");
  await nextPassphrase.fill("short");
  await expect(settings.getByTestId("crypto-enable-passphrase-issue")).toHaveText(
    "Usa almeno 8 caratteri.",
  );
  await expect(settings.getByTestId("crypto-enable-continue")).toBeDisabled();
  await nextPassphrase.fill("migration encryption passphrase");
  await settings.getByTestId("crypto-enable-repeat").fill("migration encryption passphrase");
  await settings.getByTestId("crypto-enable-continue").click();

  const recoveryKey = (await settings.getByTestId("crypto-enable-recovery-key").textContent())!.trim();
  const confirmation = settings.getByTestId("crypto-enable-confirmation");
  await confirmation.fill("WRONG-KEY");
  await settings.getByTestId("crypto-enable-submit").click();
  await expect(settings.getByTestId("crypto-enable-error")).toHaveText(
    "La chiave riscritta non corrisponde: controllala e riprova.",
  );
  await confirmation.fill(recoveryKey);
  await settings.getByTestId("crypto-enable-submit").click();
  await expect(settings.getByTestId("crypto-status")).toContainText("Profilo cifrato");
  await expect(settings.getByTestId("crypto-status")).toContainText("sbloccato");
  await expect(settings.getByTestId("crypto-action-success")).toContainText("Cifratura attivata.");
  await expect(tooltip(page).locator(".clipboard-item", { hasText: sentinel })).toBeVisible();
  expect(await plaintextMatches(desktop.userData, sentinel)).toEqual([]);

  const userData = desktop.userData;
  await desktop.app.close();
  desktop = await launchDesktop(userData);
  const restartedSettings = await openSettings(desktop.app);
  await expect(restartedSettings.getByTestId("crypto-status")).toContainText("sbloccato");
  const restartedTooltip = await openTooltip(desktop.app);
  await expect(tooltip(restartedTooltip).locator(".clipboard-item", { hasText: sentinel })).toBeVisible();

  await clickTrayItem(desktop.app, "lock");
  await expect(restartedSettings.getByTestId("crypto-status")).toContainText("bloccato");
  await restartedSettings.getByLabel("Passphrase", { exact: true }).fill("migration encryption passphrase");
  await restartedSettings.getByRole("button", { name: "Sblocca", exact: true }).click();
  await expect(restartedSettings.getByTestId("crypto-status")).toContainText("sbloccato");

  await clickTrayItem(desktop.app, "lock");
  await expect(restartedSettings.getByTestId("crypto-status")).toContainText("bloccato");
  await restartedSettings
    .getByLabel("Chiave di recupero")
    .fill(recoveryKey.toLowerCase().replaceAll("-", ""));
  await restartedSettings.getByRole("button", { name: "Sblocca con chiave di recupero" }).click();
  await expect(restartedSettings.getByTestId("crypto-status")).toContainText("sbloccato");
  const recoveredTooltip = await openTooltip(desktop.app);
  await expect(tooltip(recoveredTooltip).locator(".clipboard-item", { hasText: sentinel })).toBeVisible();
});

test("a recovery key resets a forgotten passphrase and preserves recovery access", async () => {
  test.setTimeout(150_000);
  desktop = await launchDesktop(await seedEncryptedProfile("original passphrase"));
  const settings = await openSettings(desktop.app);
  await clickTrayItem(desktop.app, "lock");
  await expect(settings.getByTestId("crypto-status")).toContainText("bloccato");
  await settings.getByTestId("crypto-forgot-start").click();

  const recovery = settings.getByTestId("crypto-forgot-recovery");
  const nextPassphrase = settings.getByTestId("crypto-forgot-passphrase");
  const repeat = settings.getByTestId("crypto-forgot-repeat");
  await recovery.fill("WRONG-RECOVERY-KEY");
  await nextPassphrase.fill("replacement passphrase");
  await repeat.fill("replacement passphrase");
  await settings.getByTestId("crypto-forgot-submit").click();
  await expect(settings.getByTestId("crypto-forgot-error")).toHaveText(
    "Chiave di recupero non corretta.",
  );

  await recovery.fill(SEEDED_RECOVERY_KEY);
  await nextPassphrase.fill("short");
  await repeat.fill("short");
  await expect(settings.getByTestId("crypto-forgot-passphrase-issue")).toHaveText(
    "Usa almeno 8 caratteri.",
  );
  await expect(settings.getByTestId("crypto-forgot-submit")).toBeDisabled();

  const newPassphrase = "replacement passphrase";
  await nextPassphrase.fill(newPassphrase);
  await repeat.fill(newPassphrase);
  await settings.getByTestId("crypto-forgot-submit").click();
  await expect(settings.getByTestId("crypto-status")).toContainText("sbloccato");
  await expect(settings.getByTestId("crypto-action-success")).toContainText("Passphrase reimpostata.");

  await clickTrayItem(desktop.app, "lock");
  await expect(settings.getByTestId("crypto-status")).toContainText("bloccato");
  const unlock = settings.getByLabel("Passphrase", { exact: true });
  await unlock.fill("original passphrase");
  await settings.getByRole("button", { name: "Sblocca", exact: true }).click();
  await expect(settings.locator(".security").getByRole("alert")).toHaveText("Passphrase non corretta.");
  await unlock.fill(newPassphrase);
  await settings.getByRole("button", { name: "Sblocca", exact: true }).click();
  await expect(settings.getByTestId("crypto-status")).toContainText("sbloccato");

  await clickTrayItem(desktop.app, "lock");
  await expect(settings.getByTestId("crypto-status")).toContainText("bloccato");
  await settings.getByLabel("Chiave di recupero").fill(SEEDED_RECOVERY_KEY);
  await settings.getByRole("button", { name: "Sblocca con chiave di recupero" }).click();
  await expect(settings.getByTestId("crypto-status")).toContainText("sbloccato");
});

test("Settings rotation rejects a wrong current and short next passphrase before replacing the old secret", async () => {
  test.setTimeout(150_000);
  desktop = await launchDesktop(await seedEncryptedProfile("rotation original passphrase"));
  const settings = await openSettings(desktop.app);

  const current = settings.getByLabel("Passphrase attuale");
  const nextPassphrase = settings.getByTestId("crypto-rotate-passphrase");
  const repeat = settings.getByTestId("crypto-rotate-repeat");
  const change = settings.getByRole("button", { name: "Cambia passphrase" });
  await current.fill("wrong current passphrase");
  await nextPassphrase.fill("rotation replacement passphrase");
  await repeat.fill("rotation replacement passphrase");
  await change.click();
  await expect(settings.locator(".security").getByRole("alert")).toHaveText("Passphrase non corretta.");

  await current.fill("rotation original passphrase");
  await nextPassphrase.fill("short");
  await repeat.fill("short");
  await expect(settings.getByTestId("crypto-rotate-passphrase-issue")).toHaveText(
    "Usa almeno 8 caratteri.",
  );
  await expect(change).toBeDisabled();

  const newPassphrase = "rotation replacement passphrase";
  await nextPassphrase.fill(newPassphrase);
  await repeat.fill(newPassphrase);
  await change.click();
  await expect(settings.getByTestId("crypto-action-success")).toContainText("Passphrase aggiornata.");

  await clickTrayItem(desktop.app, "lock");
  await expect(settings.getByTestId("crypto-status")).toContainText("bloccato");
  const unlock = settings.getByLabel("Passphrase", { exact: true });
  await unlock.fill("rotation original passphrase");
  await settings.getByRole("button", { name: "Sblocca", exact: true }).click();
  await expect(settings.locator(".security").getByRole("alert")).toHaveText("Passphrase non corretta.");
  await unlock.fill(newPassphrase);
  await settings.getByRole("button", { name: "Sblocca", exact: true }).click();
  await expect(settings.getByTestId("crypto-status")).toContainText("sbloccato");
});

test("the Tooltip forgotten-passphrase action opens a visible Settings window", async () => {
  desktop = await launchDesktop(await seedEncryptedProfile("tooltip locked passphrase"));
  const page = await openTooltip(desktop.app);
  await clickTrayItem(desktop.app, "lock");
  const unlockForm = tooltip(page).getByRole("form", { name: "Sblocca profilo" });
  await expect(unlockForm).toBeVisible();
  await unlockForm.getByTestId("tooltip-forgot-passphrase").click();

  const settings = await windowAt(desktop.app, "desktop-settings");
  await expect
    .poll(() =>
      desktop!.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some(
          (window) =>
            window.webContents.getURL().endsWith("#/desktop-settings") &&
            window.isVisible(),
        ),
      ),
    )
    .toBe(true);
  await expect(settings.getByTestId("crypto-status")).toBeVisible();
});
