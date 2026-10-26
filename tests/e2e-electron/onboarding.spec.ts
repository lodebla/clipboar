import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { launchDesktop, type DesktopApp } from "./electron-app";

/**
 * First run (plan Task 17): Phase A chooses and creates the profile before the
 * runtime starts; Phase B continues in Settings (launch at login, pairing or
 * postpone, shortcuts, paste capability, watcher pause). The pre-desktop app's
 * history is imported once and kept as a timestamped backup.
 */
let desktop: DesktopApp | undefined;
let legacyHome: string | undefined;

test.afterEach(async () => {
  await desktop?.close();
  desktop = undefined;
  if (legacyHome) await rm(legacyHome, { recursive: true, force: true });
  legacyHome = undefined;
});

async function windowAt(
  app: ElectronApplication,
  route: string,
): Promise<Page> {
  await expect
    .poll(
      () => app.windows().some((page) => page.url().includes(`#/${route}`)),
      { timeout: 30_000 },
    )
    .toBe(true);
  return app.windows().find((page) => page.url().includes(`#/${route}`))!;
}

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
  const setup = await windowAt(desktop.app, "first-run");
  const next = setup.getByTestId("first-run-continue");
  await expect(next).toBeDisabled();
  await setup
    .getByRole("radio", { name: "Profilo cifrato (consigliato)" })
    .click();
  await setup.getByLabel("Passphrase (almeno 8 caratteri)")
    .fill("correct horse battery");
  await setup.getByLabel("Ripeti la passphrase")
    .fill("correct horse battery");
  await next.click();
  const recoveryKey = (await setup
    .getByTestId("first-run-recovery-key")
    .textContent())!.trim();
  expect(recoveryKey).toMatch(/^([A-Z2-9]{5}-){7}[A-Z2-9]{5}$/);
  // A wrong confirmation is refused in the main process.
  await setup.getByLabel("Riscrivi la chiave di recupero per confermare")
    .fill("WRONG-KEY");
  await setup.getByTestId("first-run-create").click();
  await expect(setup.getByTestId("first-run-error")).toContainText(
    "non corrisponde",
  );
  await setup.getByLabel("Riscrivi la chiave di recupero per confermare")
    .fill(recoveryKey.toLowerCase());
  await setup.getByTestId("first-run-create").click();

  // Phase B in Settings.
  const onboarding = await windowAt(desktop.app, "onboarding");
  await expect(onboarding.getByTestId("onboarding-login")).toBeVisible();
  await expect(
    onboarding.getByTestId("onboarding-launch-at-login"),
  ).toHaveAttribute("aria-checked", "true");
  await onboarding.getByTestId("onboarding-next").click();
  await expect(onboarding.getByTestId("onboarding-pairing")).toBeVisible();
  await expect(onboarding.getByTestId("onboarding-next")).toBeDisabled();
  await onboarding.getByTestId("onboarding-postpone").click();
  await expect(onboarding.getByTestId("onboarding-postponed")).toBeVisible();
  await onboarding.getByTestId("onboarding-next").click();
  await expect(onboarding.getByTestId("onboarding-shortcuts")).toBeVisible();
  await onboarding.getByTestId("onboarding-next").click();
  await expect(
    onboarding
      .getByTestId("onboarding-paste-direct")
      .or(onboarding.getByTestId("onboarding-paste-copy-only")),
  ).toBeVisible();
  await onboarding.getByTestId("onboarding-next").click();
  await expect(onboarding.getByTestId("onboarding-watcher")).toBeVisible();
  await onboarding.getByTestId("onboarding-finish").click();

  // Release status stays incomplete while no browser is paired.
  const settings = await windowAt(desktop.app, "desktop-settings");
  await expect(settings.getByTestId("release-incomplete")).toBeVisible();
  await expect(settings.getByTestId("crypto-status")).toContainText(
    "Profilo cifrato",
  );

  // The legacy history was imported and backed up.
  await expect
    .poll(
      () =>
        settings.evaluate(async () => {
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
  const state = JSON.parse(
    await readFile(join(desktop.userData, "onboarding.json"), "utf8"),
  );
  expect(state).toMatchObject({
    browserPairing: "postponed",
    completedAt: expect.any(Number),
  });

  // Restart: straight to the tray, no first run, no onboarding window. Settings
  // is prepared hidden at startup for a quick open, so wait for that renderer
  // and assert visibility rather than existence.
  const userData = desktop.userData;
  await desktop.app.close();
  desktop = await launchDesktop(userData, env);
  await windowAt(desktop.app, "desktop-settings");
  const visibleUrls = await desktop.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .filter((window) => window.isVisible())
      .map((window) => window.webContents.getURL()),
  );
  expect(
    visibleUrls.filter((url) => /#\/(first-run|onboarding|desktop-settings)/.test(url)),
  ).toEqual([]);
});

test("closing the first-run window before choosing quits without creating a profile", async () => {
  test.setTimeout(60_000);
  desktop = await launchDesktop(undefined, {
    CLIPBOARD_DESKTOP_ONBOARDING: "1",
  });
  const setup = await windowAt(desktop.app, "first-run");
  const exited = new Promise<void>((resolve) =>
    desktop!.app.process().once("exit", () => resolve()),
  );
  await setup.close();
  await exited;
  await expect(readdir(join(desktop.userData, "profile"))).rejects.toThrow();
});
