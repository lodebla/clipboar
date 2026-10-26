import { randomUUID } from "node:crypto";
import type {
  SharedSettings,
  DesktopSurfaceSettings,
} from "../../src/shared/desktop-settings";
import { identifyCategory } from "../../src/shared/category-engine";
import type { ClipboardItem } from "../../src/shared/types";
import type { DesktopHistoryRepository } from "../repository/types";
import type { ClipboardPort } from "./clipboard-capture";
import type { WriteSuppression } from "./write-suppression";
import { describeClipboardFiles, parseWindowsFileDrop, type FileCapturePort } from "./file-capture";
import { resolveCaptureSource, type SourceAppLookupOutcome } from "./source-app";
import type { NativeClipboardSnapshot, WindowsClipboardReader } from "./windows-clipboard-reader";
type ClipboardSourceType = "text" | "image" | "file";

export interface ClipboardWatcherStatus {
  running: boolean;
  paused: boolean;
  cadenceMs: number;
  sourceAppLookups: Record<SourceAppLookupOutcome, number>;
  lastCaptureAt?: number;
  lastErrorCode?: string;
}

export interface ClipboardWatcher {
  prepare(): Promise<void>;
  start(): void;
  stop(): void;
  pause(): Promise<void>;
  resume(): Promise<void>;
  getStatus(): ClipboardWatcherStatus;
}

export interface ClipboardWatcherOptions {
  clipboard: ClipboardPort;
  repository: Pick<DesktopHistoryRepository, "transact"> & {
    getSharedSettings(): Promise<SharedSettings>;
  };
  settings: {
    getDesktopSettings(): Promise<DesktopSurfaceSettings>;
    updateDesktopSettings(
      patch: Record<string, unknown>,
    ): Promise<DesktopSurfaceSettings>;
    onWatcherPauseChanged?(
      listener: (watcherPaused: boolean) => void | Promise<void>,
    ): () => void;
  };
  suppression: WriteSuppression;
  fingerprint: (value: string) => string;
  querySourceApp?: () => Promise<unknown>;
  nativeReader?: WindowsClipboardReader;
  fileCapture?: FileCapturePort;
  createId?: () => string;
  now?: () => number;
  onActivation?: (listener: () => void) => () => void;
}

const POST_ACTIVITY_CADENCE_MS = 250;
const ACTIVE_CADENCE_MS = 750;
const IDLE_CADENCE_MS = 2_000;
const POST_ACTIVITY_WINDOW_MS = 3_000;
const IDLE_WINDOW_MS = 60_000;

const ERROR_CODE = {
  capture: "CLIPBOARD_CAPTURE_FAILED",
  imageRead: "CLIPBOARD_IMAGE_READ_FAILED",
  poll: "CLIPBOARD_POLL_FAILED",
  settingsRead: "WATCHER_SETTINGS_READ_FAILED",
  settingsWrite: "WATCHER_SETTINGS_WRITE_FAILED",
  textRead: "CLIPBOARD_TEXT_READ_FAILED",
} as const;

export function createClipboardWatcher(
  options: ClipboardWatcherOptions,
): ClipboardWatcher {
  const createId = options.createId ?? randomUUID;
  const now = options.now ?? Date.now;
  const seen: Record<ClipboardSourceType, Set<string>> = {
    text: new Set(),
    image: new Set(),
    file: new Set(),
  };
  const pendingSeedBaseline = new Set<"text" | "image">();

  let running = false;
  let paused = false;
  let cadenceMs = ACTIVE_CADENCE_MS;
  let lastActivityAt = 0;
  let lastCaptureAt: number | undefined;
  let lastErrorCode: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let removeActivationListener: (() => void) | undefined;
  let removeSettingsListener: (() => void) | undefined;
  let lifecycleGeneration = 0;
  let activePollGeneration: number | undefined;
  let pauseStateRevision = 0;
  const querySourceAppLookups: Record<SourceAppLookupOutcome, number> = {
    ok: 0,
    timeout: 0,
    failed: 0,
    "no-owner": 0,
  };

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const isActiveGeneration = (generation: number): boolean =>
    running && generation === lifecycleGeneration;

  const remember = (type: ClipboardSourceType, value: string): string => {
    const digest = options.fingerprint(value);
    seen[type].add(digest);
    return digest;
  };

  const readTextValue = (): string | undefined => {
    try {
      return options.clipboard.readText();
    } catch {
      lastErrorCode = ERROR_CODE.textRead;
      return undefined;
    }
  };

  const readImageValue = (): string | undefined => {
    try {
      const image = options.clipboard.readImage();
      if (image.isEmpty()) return "";
      return image.toDataURL();
    } catch {
      lastErrorCode = ERROR_CODE.imageRead;
      return undefined;
    }
  };

  let nativeSnapshot: NativeClipboardSnapshot | null = null;
  let nativeBaseline: Promise<NativeClipboardSnapshot | "stale" | null> | null = null;
  const readSourceAppLookups = (): Record<SourceAppLookupOutcome, number> => {
    const native = options.nativeReader?.getSourceAppLookupCounts();
    return {
      ok: querySourceAppLookups.ok + (native?.ok ?? 0),
      timeout: querySourceAppLookups.timeout + (native?.timeout ?? 0),
      failed: querySourceAppLookups.failed + (native?.failed ?? 0),
      "no-owner": querySourceAppLookups["no-owner"] + (native?.["no-owner"] ?? 0),
    };
  };
  const ignoredSequences = new Map<ClipboardSourceType, { fingerprint: string; sequence: number }>();

  const readFilePaths = (): string[] => {
    if (!options.clipboard.readBuffer) return [];
    try {
      // FileNameW is a registered format; native CF_HDROP is read by nativeReader.
      return parseWindowsFileDrop(options.clipboard.readBuffer("FileNameW"), true);
    } catch { return []; }
  };

  const commitCapture = async (item: ClipboardItem, generation: number): Promise<boolean> => {
    const settings = await options.settings.getDesktopSettings();
    const snapshot = nativeSnapshot;
    const source = await resolveCaptureSource(snapshot ? async () => snapshot.source : options.querySourceApp, settings.ignoredApps);
    if (!snapshot && options.querySourceApp && source.outcome) {
      querySourceAppLookups[source.outcome] += 1;
    }
    if (!isActiveGeneration(generation) || paused) return false;
    if (source.ignored) {
      if (snapshot) {
        const type: ClipboardSourceType =
          item.type === "image" || item.type === "file" ? item.type : "text";
        ignoredSequences.set(type, {
          fingerprint: options.fingerprint(item.content),
          sequence: snapshot.sequence,
        });
      }
      return false;
    }
    if (source.sourceApp) item.sourceApp = source.sourceApp;
    await options.repository.transact([{ type: "add", item }]);
    return true;
  };

  const seedCurrentClipboard = (): void => {
    if (options.nativeReader && !nativeBaseline) nativeBaseline = options.nativeReader.readSnapshot().catch(() => null);
    const text = readTextValue();
    const paths = readFilePaths();
    if (paths.length) remember("file", paths.join("\n"));
    if (text === undefined) {
      pendingSeedBaseline.add("text");
    } else {
      pendingSeedBaseline.delete("text");
      if (text) remember("text", text);
    }
    const image = readImageValue();
    if (image === undefined) {
      pendingSeedBaseline.add("image");
    } else {
      pendingSeedBaseline.delete("image");
      if (image) remember("image", image);
    }
  };

  const captureText = async (
    content: string,
    generation: number,
  ): Promise<boolean> => {
    const shared: SharedSettings = await options.repository.getSharedSettings();
    if (!isActiveGeneration(generation) || paused) return false;
    const category = identifyCategory(content, shared.categoryRules);
    const item: ClipboardItem = {
      id: createId(),
      timestamp: now(),
      type: category.type,
      content,
      isPinned: false,
      source: "desktop",
      language: category.language,
      customCategory: category.customCategory,
      exclusiveCategory: category.exclusiveCategory,
    };
    return commitCapture(item, generation);
  };

  const captureImage = async (
    content: string,
    generation: number,
  ): Promise<boolean> => {
    if (!isActiveGeneration(generation) || paused) return false;
    const item: ClipboardItem = {
      id: createId(),
      timestamp: now(),
      type: "image",
      content,
      isPinned: false,
      source: "desktop",
    };
    return commitCapture(item, generation);
  };

  const maybeCapture = async (
    type: ClipboardSourceType,
    content: string,
    generation: number,
  ): Promise<void> => {
    if (!content || !isActiveGeneration(generation)) return;
    const fingerprint = options.fingerprint(content);
    const ignored = ignoredSequences.get(type);
    if (nativeSnapshot && ignored?.fingerprint === fingerprint && ignored.sequence === nativeSnapshot.sequence) return;
    if (options.suppression.shouldSuppress(type, fingerprint)) {
      seen[type].add(fingerprint);
      return;
    }

    try {
      let captured: boolean;
      if (type === "file") {
        const files = await describeClipboardFiles(content.split("\n"), options.fileCapture);
        captured = files.length > 0 && await commitCapture({
          id: createId(), timestamp: now(), type: "file", content: files.map(file => file.path).join("\n"),
          files, isPinned: false, source: "desktop",
        }, generation);
      } else {
        captured = type === "text" ? await captureText(content, generation) : await captureImage(content, generation);
      }
      if (captured && isActiveGeneration(generation)) {
        seen[type].add(fingerprint);
        lastCaptureAt = now();
      }
    } catch {
      if (isActiveGeneration(generation)) lastErrorCode = ERROR_CODE.capture;
    }
  };

  const currentCadence = (at: number): number => {
    const elapsed = Math.max(0, at - lastActivityAt);
    if (elapsed < POST_ACTIVITY_WINDOW_MS) return POST_ACTIVITY_CADENCE_MS;
    if (elapsed < IDLE_WINDOW_MS) return ACTIVE_CADENCE_MS;
    return IDLE_CADENCE_MS;
  };

  const schedule = (): void => {
    clearTimer();
    if (!running) return;
    cadenceMs = paused ? IDLE_CADENCE_MS : currentCadence(now());
    timer = setTimeout(() => {
      timer = undefined;
      void poll();
    }, cadenceMs);
  };

  const applyPersistedPause = (watcherPaused: boolean): void => {
    if (watcherPaused === paused) return;
    if (!watcherPaused) seedCurrentClipboard();
    paused = watcherPaused;
    if (!paused) lastActivityAt = now();
    cadenceMs = paused ? IDLE_CADENCE_MS : POST_ACTIVITY_CADENCE_MS;
  };

  const syncPersistedPause = async (generation: number): Promise<void> => {
    const revisionBeforeRead = pauseStateRevision;
    const configured = await options.settings.getDesktopSettings();
    if (
      !isActiveGeneration(generation) ||
      revisionBeforeRead !== pauseStateRevision
    ) {
      return;
    }
    applyPersistedPause(configured.watcherPaused);
  };

  const matchesNativeRevision = async (): Promise<boolean> => {
    const snapshot = nativeSnapshot;
    if (!snapshot || !options.nativeReader) return true;
    const sequence = await options.nativeReader.getSequence().catch(() => null);
    return sequence === snapshot.sequence;
  };

  const poll = async (): Promise<void> => {
    const generation = lifecycleGeneration;
    if (!running || activePollGeneration === generation) return;
    activePollGeneration = generation;
    try {
      await syncPersistedPause(generation);
      if (!isActiveGeneration(generation)) return;
      const baseline = nativeBaseline;
      if (baseline) {
        const initial = await baseline;
        if (!isActiveGeneration(generation)) return;
        if (nativeBaseline === baseline) nativeBaseline = null;
        if (initial && initial !== "stale" && initial.paths.length) remember("file", initial.paths.join("\n"));
      }

      const observation = options.nativeReader ? await options.nativeReader.readSnapshot().catch(() => null) : null;
      if (observation === "stale") return;
      nativeSnapshot = observation;
      if (!isActiveGeneration(generation)) return;
      if (nativeSnapshot) {
        for (const observation of ignoredSequences.values()) {
          if (observation.sequence === nativeSnapshot.sequence) return;
        }
      }
      const paths = nativeSnapshot?.paths.length ? nativeSnapshot.paths : readFilePaths();
      if (paths.length) {
        const content = paths.join("\n");
        const fingerprint = options.fingerprint(content);
        if (paused) remember("file", content);
        else if (!seen.file.has(fingerprint)) {
          if (!(await matchesNativeRevision())) return;
          lastActivityAt = now();
          await maybeCapture("file", content, generation);
        }
        return;
      }
      const text = readTextValue();
      const image = readImageValue();

      if (paused) {
        if (text !== undefined) {
          pendingSeedBaseline.delete("text");
          if (text) remember("text", text);
        }
        if (image !== undefined) {
          pendingSeedBaseline.delete("image");
          if (image) remember("image", image);
        }
        return;
      }

      const at = now();
      if (pendingSeedBaseline.has("text")) {
        if (text !== undefined) {
          pendingSeedBaseline.delete("text");
          if (text) remember("text", text);
        }
      } else if (text) {
        const textFingerprint = options.fingerprint(text);
        if (!seen.text.has(textFingerprint)) {
          if (!(await matchesNativeRevision())) return;
          lastActivityAt = at;
          cadenceMs = POST_ACTIVITY_CADENCE_MS;
          await maybeCapture("text", text, generation);
          if (!isActiveGeneration(generation)) return;
        }
      }
      if (pendingSeedBaseline.has("image")) {
        if (image !== undefined) {
          pendingSeedBaseline.delete("image");
          if (image) remember("image", image);
        }
      } else if (image) {
        const imageFingerprint = options.fingerprint(image);
        if (!seen.image.has(imageFingerprint)) {
          if (!(await matchesNativeRevision())) return;
          lastActivityAt = at;
          cadenceMs = POST_ACTIVITY_CADENCE_MS;
          await maybeCapture("image", image, generation);
        }
      }
    } catch {
      if (isActiveGeneration(generation)) lastErrorCode = ERROR_CODE.poll;
    } finally {
      if (activePollGeneration === generation) {
        activePollGeneration = undefined;
      }
      if (isActiveGeneration(generation)) schedule();
    }
  };

  const activate = (): void => {
    if (!running || paused) return;
    lastActivityAt = now();
    cadenceMs = POST_ACTIVITY_CADENCE_MS;
    schedule();
  };

  const persistPause = async (watcherPaused: boolean): Promise<void> => {
    try {
      await options.settings.updateDesktopSettings({ watcherPaused });
    } catch {
      lastErrorCode = ERROR_CODE.settingsWrite;
      throw new Error(ERROR_CODE.settingsWrite);
    }
  };

  return {
    async prepare(): Promise<void> {
      if (options.nativeReader && !nativeBaseline) {
        nativeBaseline = (async () => {
          await options.nativeReader?.warm();
          return options.nativeReader?.readSnapshot() ?? null;
        })().catch(() => null);
      }
      await nativeBaseline;
    },
    start(): void {
      if (running) return;
      running = true;
      lifecycleGeneration += 1;
      const generation = lifecycleGeneration;
      lastActivityAt = now();
      seedCurrentClipboard();
      removeSettingsListener = options.settings.onWatcherPauseChanged?.(
        (watcherPaused) => {
          if (!isActiveGeneration(generation)) return;
          pauseStateRevision += 1;
          applyPersistedPause(watcherPaused);
          schedule();
          if (!watcherPaused && nativeBaseline) return nativeBaseline.then(() => undefined);
        },
      );
      const revisionBeforeRead = pauseStateRevision;
      void options.settings
        .getDesktopSettings()
        .then((settings) => {
          if (
            !isActiveGeneration(generation) ||
            revisionBeforeRead !== pauseStateRevision
          ) {
            return;
          }
          applyPersistedPause(settings.watcherPaused);
          schedule();
        })
        .catch(() => {
          if (!isActiveGeneration(generation)) return;
          lastErrorCode = ERROR_CODE.settingsRead;
          schedule();
        });
      removeActivationListener = options.onActivation?.(activate);
      schedule();
    },

    stop(): void {
      if (!running) {
        nativeBaseline = null;
        options.nativeReader?.dispose();
        return;
      }
      running = false;
      lifecycleGeneration += 1;
      clearTimer();
      options.nativeReader?.dispose();
      nativeBaseline = null;
      nativeSnapshot = null;
      ignoredSequences.clear();
      removeActivationListener?.();
      removeActivationListener = undefined;
      removeSettingsListener?.();
      removeSettingsListener = undefined;
    },

    async pause(): Promise<void> {
      const generation = lifecycleGeneration;
      await persistPause(true);
      if (!isActiveGeneration(generation)) return;
      pauseStateRevision += 1;
      applyPersistedPause(true);
      schedule();
    },

    async resume(): Promise<void> {
      const generation = lifecycleGeneration;
      await persistPause(false);
      if (!isActiveGeneration(generation)) return;
      pauseStateRevision += 1;
      applyPersistedPause(false);
      schedule();
      await nativeBaseline;
    },

    getStatus(): ClipboardWatcherStatus {
      return {
        running,
        paused,
        cadenceMs,
        sourceAppLookups: readSourceAppLookups(),
        ...(lastCaptureAt === undefined ? {} : { lastCaptureAt }),
        ...(lastErrorCode === undefined ? {} : { lastErrorCode }),
      };
    },
  };
}
