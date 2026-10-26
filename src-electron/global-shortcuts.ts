import { QUICK_PASTE_SHORTCUT_ACTIONS, type QuickPasteShortcutAction } from "../src/shared/quick-paste";
/**
 * Desktop core shortcuts are applied atomically. Quick-paste bindings are
 * independent best-effort registrations: one refusal cannot disable the core
 * shortcuts or the other numbered bindings. Settings and diagnostics expose
 * every refusal.
 */
export type ShortcutAction = "toggleTooltip" | "toggleArmory" | "pauseWatcher" | QuickPasteShortcutAction;

export type ShortcutBindings = Record<ShortcutAction, string>;

export interface ShortcutConflict {
  action: ShortcutAction;
  accelerator: string;
}

export interface ShortcutApplyResult {
  applied: boolean;
  conflicts: ShortcutConflict[];
}

export interface GlobalShortcutPort {
  register(accelerator: string, handler: () => void): boolean;
  unregister(accelerator: string): void;
}

export interface GlobalShortcutManager {
  apply(bindings: ShortcutBindings): ShortcutApplyResult;
  /** Release registrations while preserving the last committed binding set. */
  setSuspended(suspended: boolean): ShortcutConflict[];
  /** Conflicts of the last apply (empty when it succeeded). */
  conflicts(): ShortcutConflict[];
  unregisterAll(): void;
}

const ACTIONS: readonly ShortcutAction[] = [
  "toggleTooltip",
  "toggleArmory",
  "pauseWatcher",
];

function createCoreShortcutManager(options: {
  port: GlobalShortcutPort;
  handlers: Record<ShortcutAction, () => void>;
}): GlobalShortcutManager {
  let desired: ShortcutBindings | null = null;
  let registered: ShortcutBindings | null = null;
  let lastConflicts: ShortcutConflict[] = [];
  let suspended = false;
  let terminal = false;
  let registrationVersion = 0;

  const safeRegister = (
    accelerator: string,
    action: ShortcutAction,
    version: number,
  ): boolean => {
    try {
      return options.port.register(accelerator, () => {
        if (terminal || suspended || version !== registrationVersion) return;
        return options.handlers[action]();
      });
    } catch {
      // Electron throws for malformed accelerators; treat as a refusal.
      return false;
    }
  };

  const release = (
    bindings: ShortcutBindings | null,
    actions = ACTIONS,
  ): void => {
    if (!bindings) return;
    for (const action of actions) {
      try {
        options.port.unregister(bindings[action]);
      } catch {
        // A failed OS release cannot make a partially-applied set usable.
      }
    }
  };

  /** Register a complete set; on refusal, release every successful probe. */
  const registerAll = (bindings: ShortcutBindings): ShortcutConflict[] => {
    const version = ++registrationVersion;
    const registeredActions: ShortcutAction[] = [];
    const conflicts: ShortcutConflict[] = [];
    const seen = new Set<string>();
    for (const action of ACTIONS) {
      const accelerator = bindings[action];
      const normalized = accelerator.toLowerCase();
      if (seen.has(normalized) || !safeRegister(accelerator, action, version)) {
        conflicts.push({ action, accelerator });
        continue;
      }
      seen.add(normalized);
      registeredActions.push(action);
    }
    if (conflicts.length > 0) {
      release(bindings, registeredActions);
      ++registrationVersion;
      registered = null;
      return conflicts;
    }
    registered = { ...bindings };
    return [];
  };

  const releaseRegistered = (): void => {
    if (!registered) return;
    // Invalidate callbacks before releasing OS registrations. Electron can
    // already have queued a callback when unregister() returns.
    ++registrationVersion;
    release(registered);
    registered = null;
  };

  const copyConflicts = (conflicts: ShortcutConflict[]): ShortcutConflict[] =>
    conflicts.map((conflict) => ({ ...conflict }));

  const combineConflicts = (
    conflicts: ShortcutConflict[],
    restoreConflicts: ShortcutConflict[],
  ): ShortcutConflict[] => [
    ...conflicts,
    ...restoreConflicts.filter(
      (lost) => !conflicts.some((conflict) => conflict.action === lost.action),
    ),
  ];

  return {
    apply(bindings) {
      if (terminal)
        return { applied: false, conflicts: copyConflicts(lastConflicts) };
      const previous = desired;
      releaseRegistered();

      const conflicts = registerAll(bindings);
      if (conflicts.length === 0) {
        desired = { ...bindings };
        if (suspended) releaseRegistered();
        lastConflicts = [];
        return { applied: true, conflicts: [] };
      }

      // A suspended edit probes the OS too, so Settings can reject taken keys
      // immediately. Its successful rollback is released before returning.
      const restoreConflicts = previous ? registerAll(previous) : [];
      if (suspended && restoreConflicts.length === 0) releaseRegistered();
      // Keep the last committed configuration even if an OS app took one of
      // its bindings while Settings had our registrations suspended.
      desired = previous ? { ...previous } : { ...bindings };
      lastConflicts = combineConflicts(conflicts, restoreConflicts);
      return { applied: false, conflicts: copyConflicts(lastConflicts) };
    },
    setSuspended(nextSuspended) {
      if (terminal || nextSuspended === suspended) return [];
      suspended = nextSuspended;
      if (suspended) {
        releaseRegistered();
        return [];
      }
      if (!desired) {
        lastConflicts = [];
        return [];
      }
      lastConflicts = registerAll(desired);
      return copyConflicts(lastConflicts);
    },
    conflicts: () => copyConflicts(lastConflicts),
    unregisterAll() {
      if (terminal) return;
      terminal = true;
      suspended = true;
      desired = null;
      lastConflicts = [];
      releaseRegistered();
    },
  };
}

export function createGlobalShortcutManager(options: {
  port: GlobalShortcutPort;
  handlers: Record<ShortcutAction, () => void>;
}): GlobalShortcutManager {
  const core = createCoreShortcutManager(options);
  let desired: ShortcutBindings | null = null;
  let suspended = false;
  let terminal = false;
  let version = 0;
  let quickConflicts: ShortcutConflict[] = [];
  const registered = new Map<QuickPasteShortcutAction, string>();
  const releaseQuick = () => {
    ++version;
    for (const accelerator of registered.values()) {
      try { options.port.unregister(accelerator); } catch { /* OS release is best effort. */ }
    }
    registered.clear();
  };
  const registerQuick = (bindings: ShortcutBindings) => {
    releaseQuick();
    const currentVersion = version;
    const seen = new Set(ACTIONS.map((action) => bindings[action].toLowerCase()));
    quickConflicts = [];
    for (const action of QUICK_PASTE_SHORTCUT_ACTIONS) {
      const accelerator = bindings[action];
      const normalized = accelerator.toLowerCase();
      let available = false;
      if (!seen.has(normalized)) {
        try {
          available = options.port.register(accelerator, () => {
            if (!terminal && !suspended && version === currentVersion) options.handlers[action]();
          });
        } catch { /* Invalid accelerators are reported as conflicts. */ }
      }
      seen.add(normalized);
      if (available) registered.set(action, accelerator);
      else quickConflicts.push({ action, accelerator });
    }
    if (suspended) releaseQuick();
  };
  return {
    apply(bindings) {
      if (terminal) return { applied: false, conflicts: [...core.conflicts(), ...quickConflicts] };
      const coreUnchanged = desired && core.conflicts().length === 0 && ACTIONS.every((action) => desired![action] === bindings[action]);
      if (!coreUnchanged) releaseQuick();
      const result = coreUnchanged ? { applied: true, conflicts: [] } : core.apply(bindings);
      const previous = desired;
      if (result.applied) {
        desired = { ...bindings };
        registerQuick(bindings);
      } else {
        desired ??= { ...bindings };
        const lostCore = result.conflicts.some(({ action, accelerator }) => previous?.[action] === accelerator);
        if (previous && !lostCore) registerQuick(previous);
      }
      return { applied: result.applied, conflicts: [...result.conflicts, ...quickConflicts] };
    },
    setSuspended(value) {
      if (terminal || value === suspended) return [];
      suspended = value;
      if (value) releaseQuick();
      const conflicts = core.setSuspended(value);
      if (!value && desired && conflicts.length === 0) registerQuick(desired);
      return [...conflicts, ...quickConflicts];
    },
    conflicts: () => [...core.conflicts(), ...quickConflicts].map((conflict) => ({ ...conflict })),
    unregisterAll() {
      terminal = true;
      releaseQuick();
      core.unregisterAll();
    },
  };
}
