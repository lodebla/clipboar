import type { SurfaceSyncStatus } from "../../src/shared/surface-client";

/**
 * The tray menu is a pure function of runtime state, rebuilt whenever watcher,
 * lock, or sync state changes. It is tested without Electron; only the
 * controller touches the `Tray` object.
 */
export interface TrayState {
  watcherPaused: boolean;
  sync: SurfaceSyncStatus;
  crypto: { mode: "plain" | "encrypted"; locked: boolean };
}

export interface TrayActions {
  openTooltip(): void;
  openArmory(): void;
  toggleWatcher(): void;
  lock(): void;
  openSettings(): void;
  quit(): void;
}

export interface TrayMenuItem {
  id?: string;
  label?: string;
  type?: "separator" | "normal";
  enabled?: boolean;
  click?: () => void;
}

const SYNC_LABELS: Record<SurfaceSyncStatus, string> = {
  offline: "Sync: offline",
  connecting: "Sync: connessione in corso",
  live: "Sync: attivo",
  error: "Sync: errore",
};

export function buildTrayMenuTemplate(
  state: TrayState,
  actions: TrayActions,
): TrayMenuItem[] {
  const canLock = state.crypto.mode === "encrypted" && !state.crypto.locked;
  return [
    { id: "tooltip", label: "Apri Tooltip", click: actions.openTooltip },
    { id: "armory", label: "Apri Quick Armory", click: actions.openArmory },
    { type: "separator" },
    {
      id: "watcher",
      label: state.watcherPaused ? "Riprendi cattura" : "Metti in pausa la cattura",
      click: actions.toggleWatcher,
    },
    { id: "sync", label: SYNC_LABELS[state.sync], enabled: false },
    ...(state.crypto.mode === "encrypted"
      ? [
          {
            id: "lock",
            label: state.crypto.locked ? "Profilo bloccato" : "Blocca profilo",
            enabled: canLock,
            click: actions.lock,
          },
        ]
      : []),
    { type: "separator" },
    { id: "settings", label: "Impostazioni…", click: actions.openSettings },
    { id: "quit", label: "Esci", click: actions.quit },
  ];
}

export function trayToolTip(state: TrayState): string {
  const watcher = state.watcherPaused ? "cattura in pausa" : "cattura attiva";
  const lock =
    state.crypto.mode === "encrypted"
      ? state.crypto.locked
        ? ", profilo bloccato"
        : ", profilo sbloccato"
      : "";
  return `ClipBoard Manager — ${watcher}, ${SYNC_LABELS[state.sync].toLowerCase()}${lock}`;
}

export interface TrayHandle {
  setContextMenu(template: TrayMenuItem[]): void;
  setToolTip(text: string): void;
  destroy(): void;
}

export interface TrayController {
  start(): Promise<void>;
  /** Re-reads state and rebuilds menu and tooltip. */
  refresh(): Promise<void>;
  /** The menu currently installed on the tray (empty when stopped). */
  currentMenu(): TrayMenuItem[];
  stop(): void;
}

export function createTrayController(options: {
  createTray(): TrayHandle;
  getState(): Promise<TrayState>;
  actions: TrayActions;
}): TrayController {
  let tray: TrayHandle | null = null;
  let refreshes = 0;
  let menu: TrayMenuItem[] = [];

  const refresh = async (): Promise<void> => {
    const current = tray;
    if (!current) return;
    const request = ++refreshes;
    let state: TrayState;
    try {
      state = await options.getState();
    } catch {
      return;
    }
    // A newer refresh (or stop) superseded this one.
    if (request !== refreshes || tray !== current) return;
    menu = buildTrayMenuTemplate(state, options.actions);
    current.setContextMenu(menu);
    current.setToolTip(trayToolTip(state));
  };

  return {
    async start() {
      tray ??= options.createTray();
      await refresh();
    },
    refresh,
    currentMenu: () => menu,
    stop() {
      refreshes += 1;
      menu = [];
      tray?.destroy();
      tray = null;
    },
  };
}
