import { isAbsolute, win32 } from 'node:path';
import { normalizeIgnoredApps } from '../../src/shared/desktop-settings';
import { isSourceApp } from '../../src/shared/data-contracts';
import type { SourceApp } from '../../src/shared/types';

export type SourceAppLookupOutcome = "ok" | "timeout" | "failed" | "no-owner";
export type SourceAppLookupCounts = Record<SourceAppLookupOutcome, number>;
export type CaptureSource = SourceApp | { ownProcess: true } | null;

export async function resolveCaptureSource(
  query: (() => Promise<unknown>) | undefined,
  ignoredApps: readonly string[],
  timeoutMs = 1_200,
): Promise<{
  sourceApp?: SourceApp;
  ignored: boolean;
  outcome?: SourceAppLookupOutcome;
}> {
  if (!query) return { ignored: false };

  type QueryResult =
    | { kind: "value"; value: unknown }
    | { kind: "timeout" }
    | { kind: "failed" };
  const timeout = Promise.withResolvers<QueryResult>();
  const timer = setTimeout(() => timeout.resolve({ kind: "timeout" }), timeoutMs);
  try {
    const result = await Promise.race([
      Promise.resolve()
        .then(query)
        .then(
          (value): QueryResult => ({ kind: "value", value }),
          (): QueryResult => ({ kind: "failed" }),
        ),
      timeout.promise,
    ]);
    if (result.kind === "timeout" || result.kind === "failed") {
      return { ignored: false, outcome: result.kind };
    }

    const value = result.value;
    if (value && typeof value === "object" && "ownProcess" in value && value.ownProcess === true) {
      return { ignored: true, outcome: "no-owner" };
    }
    if (value === null || value === undefined) {
      return { ignored: false, outcome: "no-owner" };
    }
    if (!isSourceApp(value) || (!isAbsolute(value.executable) && !win32.isAbsolute(value.executable))) {
      return { ignored: false, outcome: "failed" };
    }
    const executable = normalizeIgnoredApps([value.executable])?.[0];
    return {
      sourceApp: value,
      ignored: executable !== undefined && (normalizeIgnoredApps([...ignoredApps]) ?? []).includes(executable),
      outcome: "ok",
    };
  } finally {
    clearTimeout(timer);
  }
}

