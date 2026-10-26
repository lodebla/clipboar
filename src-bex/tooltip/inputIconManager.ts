import { resolveTheme, THEME_SCALE } from '../../src/themes';
import {
  calculateInputIconPosition,
  INPUT_ICON_HITBOX_SIZE,
} from './inputIconPosition';

const WRAPPER_CLASS = 'cb-input-icon-wrapper';
const ICON_LABEL = 'Apri la cronologia appunti';

function removeStaleWrappers(except?: HTMLElement) {
  const wrappers = document.querySelectorAll(`.${WRAPPER_CLASS}`);
  for (const wrapper of wrappers) {
    if (wrapper !== except) {
      wrapper.remove();
    }
  }
}

export class InputIconManager {
  private activeInput: HTMLElement | null = null;
  private wrapper: HTMLElement | null = null;
  private icon: HTMLElement | null = null;
  private onClick: (() => void) | null = null;
  private enabled = true;
  private isTracking = false;
  private updateQueued = false;
  private themeName = 'midnight';

  setTheme(themeName: string) {
    this.themeName = themeName;
    this.paintIcon();
  }

  /** Declares the palette inline so host-page `--cb-*` variables can never leak in. */
  private paintIcon() {
    if (!this.icon) return;
    for (const [key, value] of Object.entries(resolveTheme(this.themeName))) {
      if (key.startsWith('--cb-')) this.icon.style.setProperty(key, value);
    }
    this.icon.style.color = 'var(--cb-primary)';
    this.icon.style.background = 'var(--cb-bg)';
    this.icon.style.borderColor = 'var(--cb-border)';
    this.icon.style.borderRadius = 'var(--cb-radius-sm)';
  }

  setEnabled(enabled: boolean) {
    this.enabled = enabled;
    if (!enabled) this.removeAll();
  }

  injectIcon(input: HTMLElement, onClick: () => void) {
    if (!this.enabled) return;
    this.activeInput = input;
    this.onClick = onClick;

    if (!this.wrapper || !this.wrapper.isConnected) this.createIcon();
    if (!this.wrapper) return;

    this.positionIcon();
    this.ensureTracking();
    this.schedulePositionUpdates();
  }

  private createIcon() {
    removeStaleWrappers(undefined);

    this.icon = document.createElement('div');
    this.icon.className = 'cb-input-icon';
    this.icon.setAttribute('role', 'button');
    this.icon.setAttribute('aria-label', ICON_LABEL);
    this.icon.tabIndex = 0;
    this.icon.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="12" x2="15" y2="12"/><line x1="12" y1="9" x2="12" y2="15"/></svg>';
    this.icon.style.cssText =
      `width: 20px; height: 20px; cursor: pointer; opacity: 0.6; transition: opacity ${matchMedia('(prefers-reduced-motion: reduce)').matches ? '0ms' : THEME_SCALE['--cb-motion-fast']} ${THEME_SCALE['--cb-ease']}; display: flex; align-items: center; justify-content: center; border: 1px solid; pointer-events: auto; outline: 2px solid transparent; outline-offset: 2px;`;
    this.paintIcon();
    const icon = this.icon;
    // Hover and keyboard focus share the emphasised state; focus also gets the ring.
    icon.addEventListener('mouseenter', () => {
      icon.style.opacity = '1';
    });
    icon.addEventListener('mouseleave', () => {
      if (document.activeElement !== icon) icon.style.opacity = '0.6';
    });
    icon.addEventListener('focus', () => {
      icon.style.opacity = '1';
      icon.style.boxShadow = THEME_SCALE['--cb-focus-ring'];
    });
    icon.addEventListener('blur', () => {
      icon.style.opacity = '0.6';
      icon.style.boxShadow = '';
      // Focus moving to another control is handled by the page-level focusin;
      // focus dropping to the page background leaves nothing to attach to.
      window.setTimeout(() => {
        const focused = document.activeElement;
        if (this.icon === icon && focused !== icon && focused !== this.activeInput) this.removeAll();
      }, 0);
    });
    // Pointer presses must never move focus out of the page input being filled.
    icon.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    icon.addEventListener('click', (e) => {
      e.stopPropagation();
      this.onClick?.();
    });
    icon.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      // Space would scroll the host page; host shortcuts must not see the activation.
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) this.onClick?.();
    });

    this.wrapper = document.createElement('div');
    this.wrapper.className = WRAPPER_CLASS;
    this.wrapper.style.cssText = `position: fixed; display: flex; align-items: center; justify-content: center; width: ${INPUT_ICON_HITBOX_SIZE}px; height: ${INPUT_ICON_HITBOX_SIZE}px; overflow: visible; pointer-events: none; z-index: 99999;`;
    this.wrapper.appendChild(icon);
    document.body.appendChild(this.wrapper);
  }

  positionIcon() {
    if (!this.activeInput || !this.wrapper) return;
    if (!this.activeInput.isConnected) {
      this.removeAll();
      return;
    }

    const position = calculateInputIconPosition(
      this.activeInput.getBoundingClientRect(),
      window.innerWidth,
      window.innerHeight,
    );
    if (!position.visible) {
      this.wrapper.style.display = 'none';
      return;
    }

    this.wrapper.style.display = 'flex';
    this.wrapper.style.left = `${position.left}px`;
    this.wrapper.style.top = `${position.top}px`;
  }

  private updateAllPositions = () => {
    this.positionIcon();
  };

  private schedulePositionUpdates = () => {
    if (this.updateQueued) return;
    this.updateQueued = true;
    requestAnimationFrame(() => {
      this.updateQueued = false;
      this.updateAllPositions();
    });
  };

  private ensureTracking() {
    if (this.isTracking) return;
    window.addEventListener('scroll', this.schedulePositionUpdates, true);
    window.addEventListener('resize', this.schedulePositionUpdates);
    window.visualViewport?.addEventListener(
      'scroll',
      this.schedulePositionUpdates,
    );
    window.visualViewport?.addEventListener(
      'resize',
      this.schedulePositionUpdates,
    );
    this.isTracking = true;
  }

  private stopTrackingIfIdle() {
    if (!this.isTracking || this.wrapper) return;
    window.removeEventListener('scroll', this.schedulePositionUpdates, true);
    window.removeEventListener('resize', this.schedulePositionUpdates);
    window.visualViewport?.removeEventListener(
      'scroll',
      this.schedulePositionUpdates,
    );
    window.visualViewport?.removeEventListener(
      'resize',
      this.schedulePositionUpdates,
    );
    this.isTracking = false;
  }

  /** True for the icon itself: focus moving onto it must not retire it or its input. */
  ownsElement(node: EventTarget | null): boolean {
    return node !== null && node === this.icon;
  }

  removeIcon(input: HTMLElement) {
    if (this.activeInput === input && !this.ownsElement(document.activeElement)) this.removeAll();
  }

  removeAll() {
    if (this.wrapper) {
      this.wrapper.remove();
    }
    this.activeInput = null;
    this.wrapper = null;
    this.icon = null;
    this.onClick = null;
    this.stopTrackingIfIdle();
  }

  hasActiveInput(): boolean {
    return this.activeInput !== null;
  }
}
