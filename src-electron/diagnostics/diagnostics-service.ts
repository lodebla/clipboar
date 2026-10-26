/**
 * Desktop diagnostics never carry clipboard content, previews, passphrases,
 * keys, source domains, or decrypted bodies: every record passes an allowlist
 * redactor, so newly added sensitive fields are dropped by default instead of
 * leaking.
 */
export type DiagnosticValue =
  | string
  | number
  | boolean
  | null
  | DiagnosticValue[]
  | { [key: string]: DiagnosticValue };

export type DiagnosticRecord = Record<string, DiagnosticValue>;

/** The only keys that may appear in diagnostics, at any depth. */
const ALLOWED_KEYS = new Set([
  "code",
  "diagnosticCode",
  "operationId",
  "status",
  "adapter",
  "at",
  "timestamp",
  "count",
  "version",
  "platform",
  "arch",
  "mode",
  "locked",
  "keyVersion",
  "watcherPaused",
  "running",
  "sourceAppLookups",
  "ok",
  "timeout",
  "failed",
  "no-owner",
  "lastCaptureAt",
  "lastErrorCode",
  "cadenceMs",
  "surface",
  "durationMs",
  "visible",
  "action",
  "accelerator",
  "applied",
  "conflicts",
  "sync",
  "watcher",
  "crypto",
  "shortcuts",
  "paste",
  "events",
  "launchAtLogin",
  "autoPasteEnabled",
  "pasteDelayMs",
  "tooltipPlacement",
  "armoryPlacement",
  "copied",
  "injected",
  "generatedAt",
]);

const MAX_STRING = 200;
const MAX_EVENTS = 200;

function redactValue(value: unknown): DiagnosticValue | undefined {
  if (value === null) return null;
  if (typeof value === "string") return value.slice(0, MAX_STRING);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value
      .map(redactValue)
      .filter((entry): entry is DiagnosticValue => entry !== undefined);
  }
  if (typeof value === "object") return redactDiagnostic(value as Record<string, unknown>);
  return undefined;
}

export function redactDiagnostic(record: Record<string, unknown>): DiagnosticRecord {
  const redacted: DiagnosticRecord = {};
  for (const [key, value] of Object.entries(record)) {
    if (!ALLOWED_KEYS.has(key)) continue;
    const safe = redactValue(value);
    if (safe !== undefined) redacted[key] = safe;
  }
  return redacted;
}

export interface DiagnosticsSources {
  watcher(): Record<string, unknown> | Promise<Record<string, unknown>>;
  crypto(): Record<string, unknown> | Promise<Record<string, unknown>>;
  sync(): string | Promise<string>;
  shortcuts(): Record<string, unknown> | Promise<Record<string, unknown>>;
  settings(): Record<string, unknown> | Promise<Record<string, unknown>>;
}

export interface DiagnosticsService {
  /** Records one redacted event in a bounded ring buffer. */
  record(event: Record<string, unknown>): void;
  snapshot(): Promise<DiagnosticRecord>;
  /** Redacted JSON for the Settings export. */
  export(): Promise<string>;
}

export function createDiagnosticsService(options: {
  version: string;
  platform: string;
  arch: string;
  now?: () => number;
  sources: DiagnosticsSources;
}): DiagnosticsService {
  const now = options.now ?? Date.now;
  const events: DiagnosticRecord[] = [];

  const settle = async <T>(read: () => T | Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch {
      return null;
    }
  };

  const snapshot = async (): Promise<DiagnosticRecord> => {
    const [watcher, crypto, sync, shortcuts, settings] = await Promise.all([
      settle(options.sources.watcher),
      settle(options.sources.crypto),
      settle(options.sources.sync),
      settle(options.sources.shortcuts),
      settle(options.sources.settings),
    ]);
    return redactDiagnostic({
      generatedAt: now(),
      version: options.version,
      platform: options.platform,
      arch: options.arch,
      watcher,
      crypto,
      sync,
      shortcuts,
      ...(settings ?? {}),
      events: [...events],
    });
  };

  return {
    record(event) {
      events.push(redactDiagnostic({ at: now(), ...event }));
      if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    },
    snapshot,
    async export() {
      return JSON.stringify(await snapshot(), null, 2);
    },
  };
}
