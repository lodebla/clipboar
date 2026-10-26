import { describe, expect, it, vi } from 'vitest';
import { openBrowserShortcutSettings } from '../../../src/shared/browser-shortcut-settings';

describe('openBrowserShortcutSettings', () => {
  it('uses the Firefox shortcut settings API instead of opening about:addons', async () => {
    const openShortcutSettings = vi.fn().mockResolvedValue(undefined);
    const createTab = vi.fn();

    const result = await openBrowserShortcutSettings({
      commands: { openShortcutSettings },
      tabs: { create: createTab },
    });

    expect(result).toBe('opened');
    expect(openShortcutSettings).toHaveBeenCalledOnce();
    expect(createTab).not.toHaveBeenCalled();
  });

  it('reports unsupported when the browser does not expose the shortcut settings API', async () => {
    const createTab = vi.fn();

    const result = await openBrowserShortcutSettings({
      commands: {},
      tabs: { create: createTab },
    });

    expect(result).toBe('unsupported');
    expect(createTab).not.toHaveBeenCalled();
  });

  it('reports unsupported when the browser shortcut settings API rejects', async () => {
    const openShortcutSettings = vi.fn().mockRejectedValue(new Error('not available'));

    const result = await openBrowserShortcutSettings({
      commands: { openShortcutSettings },
    });

    expect(result).toBe('unsupported');
    expect(openShortcutSettings).toHaveBeenCalledOnce();
  });
});
