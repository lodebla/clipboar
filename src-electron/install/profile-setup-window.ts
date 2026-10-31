import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import type { WindowsKeyStore } from "../crypto/windows-key-store";
import { SETUP_IPC_CHANNELS } from "../../src/desktop-bridge/channels";
import {
  IpcPayloadError,
  parseEmptyRequest,
  parseProfileChoiceRequest,
  requireValid,
  type ProfileChoiceRequest,
} from "../../src/desktop-bridge/validation";
import {
  createInitialProfile,
  generateRecoveryKey,
  sameRecoveryKey,
} from "./first-run";
import { passphraseIssue } from "../../src/shared/passphrase-policy";

/**
 * Phase A of first run (plan Task 17): a dedicated window where the user
 * chooses an encrypted or plain profile before anything else starts. Only the
 * two setup channels exist meanwhile, answered only to this window. Resolves
 * `created` once the profile is on disk, `cancelled` if the window closes first.
 */
export function runProfileSetup(options: {
  userData: string;
  keyStore: () => WindowsKeyStore;
  createWindow(
    url: string,
    onCreated: (window: BrowserWindow) => void,
  ): BrowserWindow;
  appUrl: string;
}): Promise<"created" | "cancelled"> {
  return new Promise((resolve) => {
    let recoveryKey: string | null = null;
    let settled = false;
    // One creation at a time; closing the window waits for it to settle.
    let creating: Promise<{ success: boolean; error?: string }> | null = null;
    const window = options.createWindow(
      new URL("first-run.html#/first-run", options.appUrl).href,
      () => undefined,
    );
    const owned = (event: IpcMainInvokeEvent) =>
      !window.isDestroyed() && event.sender === window.webContents;
    const finish = (outcome: "created" | "cancelled") => {
      if (settled) return;
      settled = true;
      ipcMain.removeHandler(SETUP_IPC_CHANNELS.generateRecoveryKey);
      ipcMain.removeHandler(SETUP_IPC_CHANNELS.createProfile);
      if (!window.isDestroyed()) window.destroy();
      resolve(outcome);
    };
    ipcMain.handle(SETUP_IPC_CHANNELS.generateRecoveryKey, (event, payload) => {
      if (!owned(event)) throw new IpcPayloadError();
      requireValid(parseEmptyRequest(payload));
      // One key per setup session; shown to the user and confirmed before use.
      recoveryKey ??= generateRecoveryKey();
      return recoveryKey;
    });
    const create = async (
      choice: ProfileChoiceRequest,
    ): Promise<{ success: boolean; error?: string }> => {
      if (choice.mode === "encrypted") {
        if (
          !recoveryKey ||
          !sameRecoveryKey(recoveryKey, choice.recoveryConfirmation ?? "")
        ) {
          return { success: false, error: "RECOVERY_KEY_MISMATCH" };
        }
        if (passphraseIssue(choice.passphrase ?? ""))
          return { success: false, error: "PASSPHRASE_INVALID" };
      }
      try {
        await createInitialProfile({
          userData: options.userData,
          keyStore: options.keyStore,
          choice:
            choice.mode === "encrypted"
              ? {
                  mode: "encrypted",
                  passphrase: choice.passphrase!,
                  recoveryKey: recoveryKey!,
                }
              : { mode: "plain" },
        });
      } catch (error) {
        return {
          success: false,
          error:
            error instanceof Error ? error.message : "PROFILE_SETUP_FAILED",
        };
      }
      // Let the renderer receive the answer before its window goes away.
      setTimeout(() => finish("created"), 0);
      return { success: true };
    };
    ipcMain.handle(SETUP_IPC_CHANNELS.createProfile, async (event, payload) => {
      if (!owned(event)) throw new IpcPayloadError();
      const choice = requireValid(parseProfileChoiceRequest(payload));
      if (creating) return { success: false, error: "PROFILE_SETUP_BUSY" };
      creating = create(choice);
      try {
        return await creating;
      } finally {
        creating = null;
      }
    });
    window.on("closed", () => {
      const pending = creating;
      if (!pending) {
        finish("cancelled");
        return;
      }
      // A profile being written when the window closed still starts the app.
      void pending.then(
        (outcome) => finish(outcome.success ? "created" : "cancelled"),
        () => finish("cancelled"),
      );
    });
  });
}
