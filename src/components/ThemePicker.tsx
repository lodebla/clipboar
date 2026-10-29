import { h, type JSX } from "preact";
import { useCallback, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { DEFAULT_THEME, isThemeName, THEME_NAMES, themes, type ThemeName } from "../themes";
import "./ThemePicker.css";

export interface ThemePickerProps {
  modelValue: string;
  disabled?: boolean;
  onChange?: (name: ThemeName) => void;
}

const PREVIEW_COLORS = ["--cb-primary", "--cb-secondary", "--cb-accent"] as const;

export default function ThemePicker({ modelValue, disabled = false, onChange }: ThemePickerProps) {
  const rootElement = useRef<HTMLElement>(null);
  const labelId = `theme-picker-label-${useId()}`;
  const [focusableTheme, setFocusableTheme] = useState<ThemeName>(
    isThemeName(modelValue) ? modelValue : DEFAULT_THEME,
  );
  const focusRestore = useRef({
    disabled,
    target: null as HTMLElement | null,
    moved: false,
    generation: 0,
  });
  const trackFocusWhileDisabled = useCallback((event: FocusEvent) => {
    const ownerDocument = rootElement.current?.ownerDocument;
    const target = event.target;
    if (!ownerDocument || target === ownerDocument.body || target === ownerDocument.documentElement || !(target instanceof Node)) return;
    if (!rootElement.current?.contains(target)) focusRestore.current.moved = true;
  }, []);

  // Capture before diffing disables the focused button and the browser releases focus.
  if (focusRestore.current.disabled !== disabled) {
    focusRestore.current.disabled = disabled;
    focusRestore.current.generation += 1;
    if (disabled) {
      const active = rootElement.current?.ownerDocument.activeElement;
      focusRestore.current.target = active instanceof HTMLElement &&
        rootElement.current?.contains(active) && isThemeName(active.dataset.themeName)
        ? active : null;
      focusRestore.current.moved = false;
    }
  }

  useLayoutEffect(() => {
    setFocusableTheme(isThemeName(modelValue) ? modelValue : DEFAULT_THEME);
  }, [modelValue]);

  useLayoutEffect(() => {
    const ownerDocument = rootElement.current?.ownerDocument;
    if (!ownerDocument) return;

    if (disabled) {
      ownerDocument.addEventListener("focusin", trackFocusWhileDisabled, true);
      return;
    }

    const target = focusRestore.current.target;
    const generation = focusRestore.current.generation;
    if (!target) {
      ownerDocument.removeEventListener("focusin", trackFocusWhileDisabled, true);
      return;
    }
    void Promise.resolve().then(() => {
      if (generation !== focusRestore.current.generation) return;
      const active = ownerDocument.activeElement;
      const focusWasReleased = active === ownerDocument.body || active === ownerDocument.documentElement || active === target;
      if (!focusRestore.current.moved && focusWasReleased && target.isConnected && !target.hasAttribute("disabled")) target.focus();
      focusRestore.current.target = null;
      ownerDocument.removeEventListener("focusin", trackFocusWhileDisabled, true);
    });
  }, [disabled, trackFocusWhileDisabled]);

  useLayoutEffect(() => {
    const ownerDocument = rootElement.current?.ownerDocument;
    return () => {
      focusRestore.current.generation += 1;
      focusRestore.current.target = null;
      ownerDocument?.removeEventListener("focusin", trackFocusWhileDisabled, true);
    };
  }, [trackFocusWhileDisabled]);

  const previewTheme = themes[isThemeName(modelValue) ? modelValue : DEFAULT_THEME];
  const headingStyle: JSX.CSSProperties = {
    color: previewTheme["--cb-text"],
    fontFamily: previewTheme["--cb-font-display"],
    textTransform: previewTheme["--cb-label-transform"] as JSX.CSSProperties["textTransform"],
    letterSpacing: previewTheme["--cb-label-tracking"],
  };

  function selectTheme(name: ThemeName) {
    if (disabled) return;
    setFocusableTheme(name);
    onChange?.(name);
  }

  function onKeydown(event: JSX.TargetedKeyboardEvent<HTMLDivElement>) {
    if (disabled) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || !isThemeName(target.dataset.themeName)) return;
    const currentIndex = THEME_NAMES.indexOf(target.dataset.themeName);
    let nextIndex: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        nextIndex = (currentIndex + 1) % THEME_NAMES.length;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        nextIndex = (currentIndex - 1 + THEME_NAMES.length) % THEME_NAMES.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = THEME_NAMES.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const next = THEME_NAMES[nextIndex];
    selectTheme(next);
    event.currentTarget.querySelector<HTMLElement>(`[data-theme-name="${next}"]`)?.focus();
  }

  return (
    <section ref={rootElement} className="theme-picker">
      <h3 id={labelId} className="theme-picker__label">Tema</h3>
      <div className="theme-picker__grid" role="radiogroup" aria-labelledby={labelId} aria-disabled={disabled ? "true" : undefined} onKeyDown={onKeydown}>
        {THEME_NAMES.map((name) => {
          const theme = themes[name];
          const selected = isThemeName(modelValue) && modelValue === name;
          return (
            <button
              key={name}
              type="button"
              role="radio"
              className={`theme-picker__option${selected ? " theme-picker__option--selected" : ""}`}
              aria-label={`Tema ${theme.label}`}
              aria-checked={selected}
              tabIndex={name === focusableTheme ? 0 : -1}
              disabled={disabled}
              data-theme-name={name}
              style={{ borderRadius: theme["--cb-radius-lg"], "--theme-accent": theme["--cb-primary"], "--theme-glow": theme["--cb-glow"] }}
              onClick={() => selectTheme(name)}
            >
              <span className="theme-picker__swatch" aria-hidden="true" style={{ backgroundColor: theme["--cb-bg"], borderRadius: theme["--cb-radius-md"] }}>
                {PREVIEW_COLORS.map((color) => <span key={color} className="theme-picker__swatch-bar" style={{ backgroundColor: theme[color] }} />)}
              </span>
              <span className="theme-picker__name" style={{ fontFamily: theme["--cb-font-display"], textTransform: theme["--cb-label-transform"] as JSX.CSSProperties["textTransform"], letterSpacing: theme["--cb-label-tracking"] }}>{theme.label}</span>
            </button>
          );
        })}
      </div>
      <div className="theme-picker__preview-label">Anteprima</div>
      <article
        className="theme-picker__preview"
        data-testid="theme-preview"
        data-theme-name={previewTheme.name}
        style={{ backgroundColor: previewTheme["--cb-surface"], borderColor: previewTheme["--cb-border"], borderRadius: previewTheme["--cb-radius-lg"] }}
        aria-label="Anteprima di una clip di testo"
      >
        <div className="theme-picker__preview-heading" style={headingStyle}>
          Esempio di clip
          <span className="theme-picker__category" style={{ color: previewTheme["--cb-on-primary"], backgroundColor: previewTheme["--cb-primary"], borderRadius: previewTheme["--cb-radius-sm"] }}>Testo</span>
        </div>
        <p className="theme-picker__sample" style={{ color: previewTheme["--cb-text-muted"] }}>Il testo copiato apparirà qui.</p>
        <div className="theme-picker__palette" aria-label="Colori del tema">
          {PREVIEW_COLORS.map((color) => <span key={color} className="theme-picker__color" style={{ backgroundColor: previewTheme[color] }} aria-hidden="true" />)}
        </div>
      </article>
    </section>
  );
}
