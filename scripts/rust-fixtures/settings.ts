import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createDefaultUserSettings } from "../../src/shared/data-contracts";
import {
  createDefaultDesktopSettings,
  normalizeDesktopSettings,
  splitUserSettings,
  mergeSharedSettings,
  normalizeSharedSettingsSyncPatch,
} from "../../src/shared/desktop-settings";
import type { DesktopSurfaceSettings } from "../../src/shared/desktop-settings";
import { buildQuickArmorySession } from "../../src/shared/quick-armory";
import { createHistoryCatalogEntry } from "../../src/shared/history-repository";
import type { ClipboardItem } from "../../src/shared/types";
export async function generateSettings(outputRoot: string): Promise<void> {
  const shared = splitUserSettings(createDefaultUserSettings()).shared;
  const desktop = createDefaultDesktopSettings();
  const patches = [
    { historyLimit: 3.9, retentionDays: 2.8, armoryHistoryLimit: 999 },
    {
      tooltipDensity: "cards",
      themeName: "phosphor",
      armoryMode: "mixed",
      multiPasteSeparator: "none",
    },
    {
      categoryRules: [
        {
          id: "r",
          name: "custom",
          regex: "(?<=a)(b)\\1",
          flags: "g",
          targetCategory: "custom",
          customCategoryName: "Mine",
          exclusive: true,
        },
      ],
    },
    {
      categoryRules: [{ id: "bad", regex: "(", flags: "g" }],
      watcherPaused: true,
    },
    {
      historyLimit: -1,
      retentionDays: null,
      ocrEnabled: "yes",
      themeName: "unknown",
    },
    { historyViewDensity: "cards" },
  ];
  const localPatches = [
    {
      pasteDelayMs: 9.9,
      watcherPaused: true,
      shortcuts: { pasteItem1: "Alt+1" },
    },
    { ignoredApps: [" C:\\Foo.EXE ", "c:/foo.exe", "/BIN/Editor"] },
    {
      ignoredApps: [
        "C:\\apps\\\udc0aΣ",
        "C:\\apps\\\ufdd0dc0aΣ",
        "C:\\apps\\😀Σ",
      ],
    },
    {
      tooltipBoundsByDisplay: {
        monitor: { x: -100, y: 2, width: 300, height: 400 },
      },
    },
    {
      launchAtLogin: 0,
      shortcuts: { toggleArmory: " " },
      ignoredApps: ["bad\0path"],
    },
  ];
  const desktopCases: {
    base?: DesktopSurfaceSettings;
    patch: unknown;
    result: DesktopSurfaceSettings;
  }[] = localPatches.map((patch) => ({
    patch,
    result: normalizeDesktopSettings(patch, desktop),
  }));
  const boundsBase = normalizeDesktopSettings(
    {
      tooltipBoundsByDisplay: { old: { x: 1, y: 2, width: 300, height: 200 } },
    },
    desktop,
  );
  const boundsPatch = {
    tooltipBoundsByDisplay: {
      new: { x: 3, y: 4, width: 500, height: 600, ignored: true },
      " ": { x: 0, y: 0, width: 1, height: 1 },
      bad: { x: 0, y: 0, width: -1, height: 1 },
    },
  };
  desktopCases.push({
    base: boundsBase,
    patch: boundsPatch,
    result: normalizeDesktopSettings(boundsPatch, boundsBase),
  });
  const items: ClipboardItem[] = Array.from({ length: 8 }, (_, n) => ({
    id: `clip-${n}`,
    timestamp: 1000 - n,
    type: n === 2 ? "code" : "text",
    content: n === 4 ? "#abc" : `content ${n}`,
    isPinned: n === 1,
    source: "desktop",
    ...(n === 2 ? { language: "rust" } : {}),
    ...(n === 3 ? { exclusiveCategory: "Hidden" } : {}),
    ...(n === 4 ? { customCategory: "Named" } : {}),
  }));
  const snapshot = {
    schemaVersion: 2 as const,
    revision: 1,
    mediaRevision: 0,
    entries: items.map((item) => createHistoryCatalogEntry(item)),
  };
  const slots = [
    { slot: 1 as const, itemId: "clip-5" },
    { slot: 2 as const, itemId: "clip-2" },
    { slot: 1 as const, itemId: "clip-0" },
    { slot: 3 as const, itemId: "missing" },
    { slot: 4 as const, itemId: "clip-5" },
  ];
  const armory = (["chronological", "assigned", "mixed"] as const).flatMap(
    (mode) =>
      [1, 3, 20].map((historyLimit) => ({
        snapshot,
        slots,
        mode,
        historyLimit,
        colorCategory: true,
        result: buildQuickArmorySession({
          snapshot,
          slots,
          mode,
          historyLimit,
          colorCategory: true,
        }),
      })),
  );
  await mkdir(path.join(outputRoot, "ipc-settings-category"), {
    recursive: true,
  });
  await writeFile(
    path.join(outputRoot, "ipc-settings-category/settings.json"),
    JSON.stringify(
      {
        shared,
        desktop,
        sharedCases: patches.map((patch) => ({
          patch,
          result: mergeSharedSettings(shared, patch),
          syncPatch: normalizeSharedSettingsSyncPatch(patch),
        })),
        desktopCases,
      },
      null,
      2,
    ) + "\n",
  );
  await writeFile(
    path.join(outputRoot, "ipc-settings-category/armory.json"),
    JSON.stringify({ cases: armory }, null, 2) + "\n",
  );
}
