/**
 * Single source of truth for every palette and design token. Each surface
 * (popup/settings SPA, extension shadow roots, Electron overlays) renders the
 * same `--cb-*` custom properties through `themeVariablesRule`/`applyTheme`.
 *
 * Ids are persisted in user settings: never rename one, only add new ones.
 */
export const THEME_NAMES = [
  "midnight",
  "light",
  "nord",
  "cyberpunk",
  "noir",
  "phosphor",
] as const;

export type ThemeName = (typeof THEME_NAMES)[number];

export const DEFAULT_THEME: ThemeName = "midnight";

/** Per-theme look: classic themes stay rounded and quiet, game themes go HUD. */
interface ThemeStyle {
  "--cb-radius-sm": string;
  "--cb-radius-md": string;
  "--cb-radius-lg": string;
  /** Headings, tabs and badges. */
  "--cb-font-display": string;
  /** HUD labels: uppercase + tracking on game themes, untouched on classic ones. */
  "--cb-label-transform": string;
  "--cb-label-tracking": string;
  /** Glow around selected/active elements; `none` on classic themes. */
  "--cb-glow": string;
  /** 1 shows HUD decorations (panel accent lines, corner ticks); 0 hides them. */
  "--cb-hud-accent": string;
}

export interface Theme extends ThemeStyle {
  name: ThemeName;
  label: string;
  colorScheme: "light" | "dark";
  "--cb-bg": string;
  "--cb-surface": string;
  "--cb-elevated": string;
  "--cb-primary": string;
  "--cb-primary-rgb": string;
  /** Text/icon color on `--cb-primary` fills (buttons, active tab, tags); >= 4.5:1. */
  "--cb-on-primary": string;
  "--cb-secondary": string;
  "--cb-secondary-rgb": string;
  "--cb-accent": string;
  "--cb-accent-rgb": string;
  "--cb-text": string;
  "--cb-text-rgb": string;
  "--cb-text-muted": string;
  "--cb-border": string;
  "--cb-glow-primary": string;
  "--cb-danger": string;
  "--cb-danger-rgb": string;
  /** Text/icon color on `--cb-danger` fills; >= 4.5:1. */
  "--cb-on-danger": string;
  "--cb-success": string;
  "--cb-success-rgb": string;
  "--cb-shadow-rgb": string;
  "--cb-toggle-thumb": string;
}

const SYSTEM_FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Ubuntu, Cantarell, sans-serif";
const TECH_FONT = `Bahnschrift, 'DIN Alternate', 'Segoe UI Semibold', ${SYSTEM_FONT}`;
const MONO_FONT = "'Cascadia Mono', Consolas, 'SFMono-Regular', ui-monospace, monospace";

const CLASSIC_STYLE: ThemeStyle = {
  "--cb-radius-sm": "6px",
  "--cb-radius-md": "10px",
  "--cb-radius-lg": "14px",
  "--cb-font-display": SYSTEM_FONT,
  "--cb-label-transform": "none",
  "--cb-label-tracking": "normal",
  "--cb-glow": "none",
  "--cb-hud-accent": "0",
};

const hudStyle = (font: string, glow: string): ThemeStyle => ({
  "--cb-radius-sm": "2px",
  "--cb-radius-md": "4px",
  "--cb-radius-lg": "6px",
  "--cb-font-display": font,
  "--cb-label-transform": "uppercase",
  "--cb-label-tracking": "0.08em",
  "--cb-glow": glow,
  "--cb-hud-accent": "1",
});

export const themes: Record<ThemeName, Theme> = {
  midnight: {
    ...CLASSIC_STYLE,
    name: "midnight",
    label: "Midnight",
    colorScheme: "dark",
    "--cb-bg": "#050508",
    "--cb-surface": "#11111a",
    "--cb-elevated": "#1a1a24",
    "--cb-primary": "#a5b4fc",
    "--cb-primary-rgb": "165, 180, 252",
    "--cb-on-primary": "#050508",
    "--cb-secondary": "#67e8f9",
    "--cb-secondary-rgb": "103, 232, 249",
    "--cb-accent": "#f9a8d4",
    "--cb-accent-rgb": "249, 168, 212",
    "--cb-text": "#f8fafc",
    "--cb-text-rgb": "248, 250, 252",
    "--cb-text-muted": "#cbd5e1",
    "--cb-border": "rgba(255,255,255,0.15)",
    "--cb-glow-primary": "rgba(165,180,252,0.35)",
    "--cb-danger": "#ef4444",
    "--cb-danger-rgb": "239, 68, 68",
    "--cb-on-danger": "#050508",
    "--cb-success": "#4ade80",
    "--cb-success-rgb": "74, 222, 128",
    "--cb-shadow-rgb": "0, 0, 0",
    "--cb-toggle-thumb": "#ffffff",
  },
  light: {
    ...CLASSIC_STYLE,
    name: "light",
    label: "Light",
    colorScheme: "light",
    "--cb-bg": "#f8fafc",
    "--cb-surface": "#f1f5f9",
    "--cb-elevated": "#ffffff",
    "--cb-primary": "#2563eb",
    "--cb-primary-rgb": "37, 99, 235",
    "--cb-on-primary": "#ffffff",
    "--cb-secondary": "#0891b2",
    "--cb-secondary-rgb": "8, 145, 178",
    "--cb-accent": "#db2777",
    "--cb-accent-rgb": "219, 39, 119",
    "--cb-text": "#1e293b",
    "--cb-text-rgb": "30, 41, 59",
    "--cb-text-muted": "#526077",
    "--cb-border": "rgba(0,0,0,0.18)",
    "--cb-glow-primary": "rgba(37,99,235,0.3)",
    "--cb-danger": "#dc2626",
    "--cb-danger-rgb": "220, 38, 38",
    "--cb-on-danger": "#ffffff",
    "--cb-success": "#15803d",
    "--cb-success-rgb": "21, 128, 61",
    "--cb-shadow-rgb": "15, 23, 42",
    "--cb-toggle-thumb": "#ffffff",
  },
  nord: {
    ...CLASSIC_STYLE,
    name: "nord",
    label: "Nord",
    colorScheme: "dark",
    "--cb-bg": "#242933",
    "--cb-surface": "#2e3440",
    "--cb-elevated": "#3b4252",
    "--cb-primary": "#8fbcbb",
    "--cb-primary-rgb": "143, 188, 187",
    "--cb-on-primary": "#242933",
    "--cb-secondary": "#a3be8c",
    "--cb-secondary-rgb": "163, 190, 140",
    "--cb-accent": "#b48ead",
    "--cb-accent-rgb": "180, 142, 173",
    "--cb-text": "#eceff4",
    "--cb-text-rgb": "236, 239, 244",
    "--cb-text-muted": "#d8dee9",
    "--cb-border": "#4c566a",
    "--cb-glow-primary": "rgba(143,188,187,0.35)",
    "--cb-danger": "#bf616a",
    "--cb-danger-rgb": "191, 97, 106",
    "--cb-on-danger": "#000000",
    "--cb-success": "#a3be8c",
    "--cb-success-rgb": "163, 190, 140",
    "--cb-shadow-rgb": "0, 0, 0",
    "--cb-toggle-thumb": "#ffffff",
  },
  cyberpunk: {
    ...hudStyle(TECH_FONT, "0 0 10px rgba(255,42,255,0.55), 0 0 22px rgba(0,255,255,0.25)"),
    name: "cyberpunk",
    label: "Cyberpunk Neon",
    colorScheme: "dark",
    "--cb-bg": "#000000",
    "--cb-surface": "#0d0016",
    "--cb-elevated": "#1a002a",
    "--cb-primary": "#ff2aff",
    "--cb-primary-rgb": "255, 42, 255",
    "--cb-on-primary": "#000000",
    "--cb-secondary": "#00ffff",
    "--cb-secondary-rgb": "0, 255, 255",
    "--cb-accent": "#ffff00",
    "--cb-accent-rgb": "255, 255, 0",
    "--cb-text": "#ffffff",
    "--cb-text-rgb": "255, 255, 255",
    "--cb-text-muted": "#ffb3ff",
    "--cb-border": "rgba(255,42,255,0.35)",
    "--cb-glow-primary": "rgba(255,42,255,0.55)",
    "--cb-danger": "#ff4466",
    "--cb-danger-rgb": "255, 68, 102",
    "--cb-on-danger": "#000000",
    "--cb-success": "#00ff9c",
    "--cb-success-rgb": "0, 255, 156",
    "--cb-shadow-rgb": "0, 0, 0",
    "--cb-toggle-thumb": "#ffffff",
  },
  noir: {
    ...hudStyle(TECH_FONT, "0 0 0 1px rgba(252,238,10,0.35), 0 0 12px rgba(252,238,10,0.18)"),
    name: "noir",
    label: "Cyberpunk Noir",
    colorScheme: "dark",
    "--cb-bg": "#060608",
    "--cb-surface": "#0e0e12",
    "--cb-elevated": "#16161c",
    "--cb-primary": "#fcee0a",
    "--cb-primary-rgb": "252, 238, 10",
    "--cb-on-primary": "#060608",
    "--cb-secondary": "#02d7f2",
    "--cb-secondary-rgb": "2, 215, 242",
    "--cb-accent": "#ff003c",
    "--cb-accent-rgb": "255, 0, 60",
    "--cb-text": "#e8e6df",
    "--cb-text-rgb": "232, 230, 223",
    "--cb-text-muted": "#a19f97",
    "--cb-border": "rgba(252,238,10,0.18)",
    "--cb-glow-primary": "rgba(252,238,10,0.3)",
    "--cb-danger": "#ff3b5c",
    "--cb-danger-rgb": "255, 59, 92",
    "--cb-on-danger": "#060608",
    "--cb-success": "#3cf2a6",
    "--cb-success-rgb": "60, 242, 166",
    "--cb-shadow-rgb": "0, 0, 0",
    "--cb-toggle-thumb": "#060608",
  },
  phosphor: {
    ...hudStyle(MONO_FONT, "0 0 8px rgba(57,255,20,0.45)"),
    name: "phosphor",
    label: "Retro Terminal",
    colorScheme: "dark",
    "--cb-bg": "#000000",
    "--cb-surface": "#020703",
    "--cb-elevated": "#051008",
    "--cb-primary": "#39ff14",
    "--cb-primary-rgb": "57, 255, 20",
    "--cb-on-primary": "#000000",
    "--cb-secondary": "#7dffc4",
    "--cb-secondary-rgb": "125, 255, 196",
    "--cb-accent": "#ffb000",
    "--cb-accent-rgb": "255, 176, 0",
    "--cb-text": "#c9ffd0",
    "--cb-text-rgb": "201, 255, 208",
    "--cb-text-muted": "#7fd08c",
    "--cb-border": "rgba(57,255,20,0.28)",
    "--cb-glow-primary": "rgba(57,255,20,0.4)",
    "--cb-danger": "#ff5f56",
    "--cb-danger-rgb": "255, 95, 86",
    "--cb-on-danger": "#000000",
    "--cb-success": "#39ff14",
    "--cb-success-rgb": "57, 255, 20",
    "--cb-shadow-rgb": "0, 0, 0",
    "--cb-toggle-thumb": "#000000",
  },
};

/** Theme-independent scale shared by every surface. */
export const THEME_SCALE = {
  "--cb-space-1": "4px",
  "--cb-space-2": "8px",
  "--cb-space-3": "12px",
  "--cb-space-4": "16px",
  "--cb-space-5": "24px",
  "--cb-font-xs": "11px",
  "--cb-font-sm": "12px",
  "--cb-font-md": "13px",
  "--cb-font-lg": "15px",
  "--cb-font-body": SYSTEM_FONT,
  "--cb-font-mono": MONO_FONT,
  "--cb-shadow-sm": "0 2px 8px rgba(var(--cb-shadow-rgb), 0.25)",
  "--cb-shadow-md": "0 8px 24px rgba(var(--cb-shadow-rgb), 0.35)",
  "--cb-shadow-lg": "0 20px 56px rgba(var(--cb-shadow-rgb), 0.5)",
  "--cb-focus-ring": "0 0 0 2px var(--cb-bg), 0 0 0 4px var(--cb-primary)",
  "--cb-ease": "cubic-bezier(0.2, 0.8, 0.2, 1)",
  "--cb-ease-spring": "cubic-bezier(0.34, 1.56, 0.64, 1)",
  /** Decelerating curve for things arriving or settling (selection, slides). */
  "--cb-ease-out": "cubic-bezier(0.22, 1, 0.36, 1)",
  /** Symmetric curve for things that move between two resting places. */
  "--cb-ease-in-out": "cubic-bezier(0.65, 0, 0.35, 1)",
  "--cb-motion-fast": "120ms",
  "--cb-motion-base": "180ms",
  "--cb-motion-slow": "260ms",
  /** Carousel and lane slides: long enough to read the direction. */
  "--cb-motion-slide": "340ms",
} as const;

/**
 * Duration in ms of a `--cb-motion-*` token for timers that must end together
 * with their CSS animation. 0 under `prefers-reduced-motion`, like the CSS,
 * where `themeVariablesRule` zeroes the tokens.
 */
export function motionDurationMs(token: "fast" | "base" | "slow" | "slide"): number {
  if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return 0;
  return Number.parseFloat(THEME_SCALE[`--cb-motion-${token}`]);
}

export function isThemeName(value: unknown): value is ThemeName {
  return (THEME_NAMES as readonly unknown[]).includes(value);
}

/** Unknown or legacy names fall back to the default palette. */
export function resolveTheme(name: unknown): Theme {
  return themes[isThemeName(name) ? name : DEFAULT_THEME];
}

function declarations(entries: Record<string, string>, indent: string): string {
  return Object.entries(entries)
    .filter(([key]) => key.startsWith("--"))
    .map(([key, value]) => `${indent}${key}: ${value};`)
    .join("\n");
}

/**
 * Complete CSS for `selector`: palette, style and scale tokens plus the
 * reduced-motion override that zeroes every `--cb-motion-*` duration.
 */
export function themeVariablesRule(
  selector: string,
  name: unknown,
  extra: Record<string, string> = {},
): string {
  const theme = resolveTheme(name);
  return `${selector} {
${declarations({ ...theme, ...THEME_SCALE, ...extra }, "  ")}
  color-scheme: ${theme.colorScheme};
}
@media (prefers-reduced-motion: reduce) {
  ${selector} {
    --cb-motion-fast: 0ms;
    --cb-motion-base: 0ms;
    --cb-motion-slow: 0ms;
    --cb-motion-slide: 0ms;
  }
}`;
}

/** Quasar brand colors follow the palette so `color="primary"` etc. match. */
const QUASAR_BRAND = {
  "--q-primary": "var(--cb-primary)",
  "--q-secondary": "var(--cb-secondary)",
  "--q-accent": "var(--cb-accent)",
  "--q-negative": "var(--cb-danger)",
  "--q-positive": "var(--cb-success)",
  "--q-dark": "var(--cb-surface)",
  "--q-dark-page": "var(--cb-bg)",
};

const THEME_STYLE_ID = "clipboard-theme-variables";

export function applyTheme(name: unknown): void {
  if (typeof document === "undefined") return;

  const theme = resolveTheme(name);
  let style = document.getElementById(THEME_STYLE_ID);
  if (!style) {
    style = document.createElement("style");
    style.id = THEME_STYLE_ID;
    document.head.appendChild(style);
  }
  style.textContent = themeVariablesRule(":root", theme.name, QUASAR_BRAND);

  const root = document.documentElement;
  root.classList.remove(...THEME_NAMES.map((themeName) => `theme-${themeName}`));
  root.classList.add(`theme-${theme.name}`);
  root.dataset.theme = theme.name;
}
