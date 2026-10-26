import { describe, expect, it } from "vitest";
import {
  createDiagnosticsService,
  redactDiagnostic,
} from "../../../src-electron/diagnostics/diagnostics-service";

describe("diagnostic redaction", () => {
  it("redacts sensitive diagnostic fields", () => {
    expect(
      redactDiagnostic({
        code: "SYNC_FAILED",
        content: "secret",
        passphrase: "hidden",
        operationId: "op-1",
      }),
    ).toEqual({ code: "SYNC_FAILED", operationId: "op-1" });
  });

  it("drops unknown keys at every depth, including inside arrays", () => {
    expect(
      redactDiagnostic({
        watcher: { running: true, lastCapturedText: "password123", lastErrorCode: "X" },
        events: [{ code: "PASTE", preview: "card number", domain: "bank.example" }],
      }),
    ).toEqual({
      watcher: { running: true, lastErrorCode: "X" },
      events: [{ code: "PASTE" }],
    });
  });
});
  it("exports only redacted source-app lookup outcome counters", () => {
    expect(redactDiagnostic({
      watcher: {
        sourceAppLookups: { ok: 2, timeout: 1, failed: 0, "no-owner": 3 },
        windowTitle: "Private title",
        executable: "C:\\Apps\\private.exe",
      },
    })).toEqual({
      watcher: {
        sourceAppLookups: { ok: 2, timeout: 1, failed: 0, "no-owner": 3 },
      },
    });
  });

describe("diagnostics service", () => {
  const sources = {
    watcher: () => ({ running: true, watcherPaused: false, content: "leak" }),
    crypto: () => ({ mode: "encrypted", locked: false, keyVersion: 1, recoveryKey: "R-1" }),
    sync: () => "offline",
    shortcuts: () => ({ conflicts: [{ action: "toggleTooltip", accelerator: "Alt+Space" }] }),
    settings: () => ({ launchAtLogin: true, autoPasteEnabled: true, pasteDelayMs: 100 }),
  };

  it("exports a redacted snapshot with the bounded event log", async () => {
    const service = createDiagnosticsService({
      version: "0.7.21",
      platform: "win32",
      arch: "x64",
      now: () => 1000,
      sources,
    });
    service.record({ code: "PASTE_HELPER_READY", durationMs: 20_000, payload: "top secret" });
    const exported = JSON.parse(await service.export());
    expect(exported).toMatchObject({
      version: "0.7.21",
      watcher: { running: true },
      crypto: { mode: "encrypted", keyVersion: 1 },
      shortcuts: { conflicts: [{ action: "toggleTooltip", accelerator: "Alt+Space" }] },
      launchAtLogin: true,
      events: [{ at: 1000, code: "PASTE_HELPER_READY", durationMs: 20_000 }],
    });
    const text = JSON.stringify(exported);
    for (const secret of ["leak", "R-1", "top secret"]) expect(text).not.toContain(secret);
  });

  it("keeps only the latest 200 events and survives a failing source", async () => {
    const service = createDiagnosticsService({
      version: "1",
      platform: "linux",
      arch: "x64",
      sources: {
        ...sources,
        watcher: () => {
          throw new Error("watcher down");
        },
      },
    });
    for (let index = 0; index < 250; index += 1) service.record({ count: index });
    const snapshot = await service.snapshot();
    const events = snapshot.events as Array<{ count: number }>;
    expect(events).toHaveLength(200);
    expect(events[0]!.count).toBe(50);
    expect(snapshot.watcher).toBeNull();
  });
});
