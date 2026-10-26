import type { ClipboardType } from "../../src/shared/types";

export interface WriteSuppressionEntry {
  type: ClipboardType;
  fingerprint: string;
  expiresAt: number;
}

export interface WriteSuppression {
  arm(entry: WriteSuppressionEntry): void;
  shouldSuppress(type: ClipboardType, fingerprint: string): boolean;
}

export function createWriteSuppression(
  now: () => number = Date.now,
): WriteSuppression {
  const entries = new Map<string, number>();

  return {
    arm(entry): void {
      if (!entry.fingerprint || !Number.isFinite(entry.expiresAt)) return;
      entries.set(`${entry.type}\u0000${entry.fingerprint}`, entry.expiresAt);
    },

    shouldSuppress(type, fingerprint): boolean {
      const key = `${type}\u0000${fingerprint}`;
      const expiresAt = entries.get(key);
      if (expiresAt === undefined) return false;
      entries.delete(key);
      return now() < expiresAt;
    },
  };
}
