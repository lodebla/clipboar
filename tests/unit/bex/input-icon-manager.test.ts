import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { themes } from '../../../src/themes';
import { InputIconManager } from '../../../src-bex/tooltip/inputIconManager';

describe('InputIconManager', () => {
  let manager: InputIconManager;

  beforeEach(() => {
    manager = new InputIconManager();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    manager.removeAll();
    document.body.innerHTML = '';
  });

  function createTextInput(): HTMLInputElement {
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);
    return input;
  }

  function countWrappers() {
    return document.querySelectorAll('.cb-input-icon-wrapper').length;
  }

  it('injects a wrapper on injectIcon', () => {
    const input = createTextInput();
    manager.injectIcon(input, () => {});

    expect(countWrappers()).toBe(1);
  });

  it('repeated focus on the same input leaves exactly one wrapper', () => {
    const input = createTextInput();

    manager.injectIcon(input, () => {});
    manager.injectIcon(input, () => {});
    manager.injectIcon(input, () => {});

    expect(countWrappers()).toBe(1);
  });

  it('removes stale duplicate wrappers during injection', () => {
    const input = createTextInput();

    // create 3 stray wrappers
    for (let i = 0; i < 3; i++) {
      const stray = document.createElement('div');
      stray.className = 'cb-input-icon-wrapper';
      document.body.appendChild(stray);
    }

    expect(countWrappers()).toBe(3);

    manager.injectIcon(input, () => {});

    expect(countWrappers()).toBe(1);
  });

  it('removeAll clears the wrapper', () => {
    const input = createTextInput();
    manager.injectIcon(input, () => {});
    expect(countWrappers()).toBe(1);

    manager.removeAll();

    expect(countWrappers()).toBe(0);
    expect(manager.hasActiveInput()).toBe(false);
  });

  it('setEnabled false removes icon', () => {
    const input = createTextInput();
    manager.injectIcon(input, () => {});
    expect(countWrappers()).toBe(1);

    manager.setEnabled(false);

    expect(countWrappers()).toBe(0);
  });

  it('hasActiveInput returns false when nothing injected', () => {
    expect(manager.hasActiveInput()).toBe(false);
  });

  it('hasActiveInput returns true after injection', () => {
    const input = createTextInput();
    manager.injectIcon(input, () => {});
    expect(manager.hasActiveInput()).toBe(true);
  });

  it('wrapper count stays at one with alternate inputs', () => {
    const input1 = createTextInput();
    manager.injectIcon(input1, () => {});
    expect(countWrappers()).toBe(1);

    const input2 = document.createElement('textarea');
    document.body.appendChild(input2);
    manager.injectIcon(input2, () => {});
    expect(countWrappers()).toBe(1);

    // old input icon removed
    manager.removeIcon(input1);
    expect(countWrappers()).toBe(1);
  });

  it('declares the selected palette on the icon, shadowing host-page variables, and repaints live', () => {
    document.body.style.setProperty('--cb-primary', '#123456');
    const input = createTextInput();
    manager.injectIcon(input, () => {});
    const icon = document.querySelector<HTMLElement>('.cb-input-icon')!;

    manager.setTheme('nord');
    expect(icon.style.getPropertyValue('--cb-primary')).toBe(themes.nord['--cb-primary']);
    expect(icon.style.getPropertyValue('--cb-bg')).toBe(themes.nord['--cb-bg']);
    expect(icon.style.color).toBe('var(--cb-primary)');

    manager.setTheme('light');
    expect(document.querySelector('.cb-input-icon')).toBe(icon);
    expect(icon.style.getPropertyValue('--cb-primary')).toBe(themes.light['--cb-primary']);
    document.body.style.removeProperty('--cb-primary');
  });

  describe('keyboard access', () => {
    function inject() {
      const input = createTextInput();
      const onClick = vi.fn();
      manager.injectIcon(input, onClick);
      return { input, onClick, icon: document.querySelector<HTMLElement>('.cb-input-icon')! };
    }

    function press(icon: HTMLElement, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
      icon.dispatchEvent(event);
      return event;
    }

    it('is a named, focusable button', () => {
      const { icon } = inject();

      expect(icon.getAttribute('role')).toBe('button');
      expect(icon.getAttribute('aria-label')).toBe('Apri la cronologia appunti');
      expect(icon.tabIndex).toBe(0);
      expect(icon.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    });

    it.each([['Enter'], [' ']])('activates on %j without letting the host page see the key', (key) => {
      const hostShortcut = vi.fn();
      document.addEventListener('keydown', hostShortcut);
      try {
        const { icon, onClick } = inject();

        const event = press(icon, key);

        expect(onClick).toHaveBeenCalledTimes(1);
        expect(event.defaultPrevented).toBe(true);
        expect(hostShortcut).not.toHaveBeenCalled();
      } finally {
        document.removeEventListener('keydown', hostShortcut);
      }
    });

    it('ignores other keys and auto-repeat', () => {
      const { icon, onClick } = inject();

      const tab = press(icon, 'Tab');
      press(icon, 'a');
      press(icon, 'Enter', { repeat: true });

      expect(onClick).not.toHaveBeenCalled();
      expect(tab.defaultPrevented).toBe(false);
    });

    it('keeps focus in the page input on a pointer press and still opens on click', () => {
      const { input, icon, onClick } = inject();
      input.focus();

      const pointerdown = new Event('pointerdown', { bubbles: true, cancelable: true });
      icon.dispatchEvent(pointerdown);
      icon.click();

      expect(pointerdown.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(input);
      expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('shows the focus ring while the icon has focus', () => {
      const { icon } = inject();

      icon.focus();
      expect(icon.style.boxShadow).toContain('var(--cb-primary)');
      expect(icon.style.opacity).toBe('1');

      icon.blur();
      expect(icon.style.boxShadow).toBe('');
      expect(icon.style.opacity).toBe('0.6');
    });

    it('keeps the icon while it holds focus and retires it once focus drops to the page', () => {
      vi.useFakeTimers();
      try {
        const { input, icon } = inject();
        input.focus();
        icon.focus();

        // The input's own focusout arrives with focus already on the icon.
        manager.removeIcon(input);
        expect(manager.ownsElement(document.activeElement)).toBe(true);
        expect(countWrappers()).toBe(1);

        icon.blur();
        vi.runAllTimers();

        expect(countWrappers()).toBe(0);
        expect(manager.hasActiveInput()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
