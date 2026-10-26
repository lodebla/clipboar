import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertDisposableSmokeTarget,
  hasBroadReadAcl,
  registryEntryExists,
  registryProbeResultExists,
  upgradeMarkerPath,
} from "./installer-smoke";

const cleanTarget = {
  appDataAvailable: true,
  localAppDataAvailable: true,
  installDirectoryExists: false,
  profileDirectoryExists: false,
  hostRegistrationKeys: [] as string[],
  hostManifestFiles: [] as string[],
  startupEntries: [] as string[],
};

describe("installer smoke disposable-account guard", () => {
  it("allows a clean target with both per-user data roots", () => {
    expect(() => assertDisposableSmokeTarget(cleanTarget)).not.toThrow();
  });

  it.each([
    ["an existing per-user install", { installDirectoryExists: true }],
    ["an existing profile", { profileDirectoryExists: true }],
    [
      "an existing host registration",
      {
        hostRegistrationKeys: [
          "HKCU\\...\\NativeMessagingHosts\\com.lorenzo.clipboard_manager",
        ],
      },
    ],
    [
      "an existing host manifest",
      { hostManifestFiles: ["com.lorenzo.clipboard_manager.chromium.json"] },
    ],
    ["an existing startup entry", { startupEntries: ["ClipBoard Manager"] }],
  ])("refuses to run when it finds %s", (_description, artifact) => {
    expect(() =>
      assertDisposableSmokeTarget({ ...cleanTarget, ...artifact }),
    ).toThrow();
  });

  it("fails closed when Windows per-user data roots are unavailable", () => {
    expect(() =>
      assertDisposableSmokeTarget({ ...cleanTarget, appDataAvailable: false }),
    ).toThrow();
    expect(() =>
      assertDisposableSmokeTarget({ ...cleanTarget, localAppDataAvailable: false }),
    ).toThrow();
  });
});

describe("installer smoke registry probe", () => {
  it("detects an existing registry key even when it has no default value", () => {
    expect(registryProbeResultExists("PRESENT\r\n")).toBe(true);
  });

  it("treats an absent registry key or value as absent", () => {
    expect(registryProbeResultExists("MISSING\r\n")).toBe(false);
  });

  it("fails closed when the registry probe returns an unknown result", () => {
    expect(() => registryProbeResultExists("Access denied")).toThrow();
  });

  it.skipIf(process.platform !== "win32")(
    "detects existing keys and values without requiring REG_SZ defaults",
    () => {
      const key = `HKCU\\Software\\CodexInstallerSmokeTest\\${randomUUID()}`;
      const runReg = (args: string[]) =>
        execFileSync("reg", args, { stdio: "ignore", windowsHide: true });

      runReg(["add", key, "/f"]);
      try {
        expect(registryEntryExists(key)).toBe(true);
        expect(registryEntryExists(key, "MissingValue")).toBe(false);

        runReg([
          "add",
          key,
          "/v",
          "NonStringValue",
          "/t",
          "REG_DWORD",
          "/d",
          "1",
          "/f",
        ]);
        expect(registryEntryExists(key, "NonStringValue")).toBe(true);
      } finally {
        try {
          runReg(["delete", key, "/f"]);
        } catch {
          // The test key may already be absent if creation failed partway.
        }
      }
    },
  );
});

describe("installer smoke upgrade marker", () => {
  it("stores its marker inside the profile being preserved", () => {
    const profile = "C:\\Users\\smoke\\AppData\\ClipBoard Manager\\profile";
    expect(upgradeMarkerPath(profile)).toBe(
      join(profile, ".installer-upgrade-smoke-marker"),
    );
  });
});

describe("installer smoke ACL SID check", () => {
  it.each([
    ["Everyone", "S-1-1-0"],
    ["the built-in Users group", "S-1-5-32-545"],
    ["authenticated users", "S-1-5-11"],
  ])("detects readable access granted to %s by SID", (_name, sid) => {
    expect(hasBroadReadAcl(`${sid}\tAllow\t131241\r\n`)).toBe(true);
  });

  it("ignores deny-only and write-only entries for broad groups", () => {
    expect(
      hasBroadReadAcl(
        "S-1-1-0\tDeny\t131241\r\nS-1-5-32-545\tAllow\t278\r\n",
      ),
    ).toBe(false);
  });

  it.each([
    ["generic read", "-2147483648"],
    ["generic all", "268435456"],
  ])("detects %s rights on a broad group", (_name, rights) => {
    expect(hasBroadReadAcl(`S-1-5-32-545\tAllow\t${rights}\n`)).toBe(true);
  });

  it("ignores read grants for a specific user", () => {
    expect(
      hasBroadReadAcl("S-1-5-21-123-456-789-1001\tAllow\t131241\n"),
    ).toBe(false);
  });
});
