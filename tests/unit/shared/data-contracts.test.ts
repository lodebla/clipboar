import { describe, expect, it } from 'vitest';
import {
  createDefaultUserSettings,
  isArmoryMode,
  normalizeClipboardItems,
  normalizeUserSettings,
} from '../../../src/shared/data-contracts';

describe('shared data contracts', () => {
  it('adds non-destructive defaults to legacy settings', () => {
    const legacySettings = {
      historyLimit: 50,
      themeName: 'nord',
      shortcuts: { popup: 'Ctrl+Shift+Y' },
    };

    const normalized = normalizeUserSettings(legacySettings);

    expect(normalized.historyLimit).toBe(50);
    expect(normalized.themeName).toBe('nord');
    expect(normalized.tooltipDensity).toBe('compact');
    expect(normalized.popupDensity).toBe('detailed');
    expect('historyViewDensity' in normalized).toBe(false);
    expect(normalized.onboardingVersion).toBe(0);
    expect(normalized.shortcuts).toEqual({ popup: 'Ctrl+Shift+Y' });
    expect(normalized.categoryRules).toEqual([]);
  });

  it('migrates legacy density to popup while keeping tooltip density independent', () => {
    const migrated = normalizeUserSettings({ historyViewDensity: 'detailed' });
    expect(migrated.popupDensity).toBe('detailed');
    expect(migrated.tooltipDensity).toBe('compact');
    expect('historyViewDensity' in migrated).toBe(false);

    const overridden = normalizeUserSettings({
      historyViewDensity: 'compact',
      tooltipDensity: 'detailed',
      popupDensity: 'detailed',
    });
    expect(overridden.popupDensity).toBe('detailed');
    expect(overridden.tooltipDensity).toBe('detailed');
  });


  it('creates independent default settings instances', () => {
    const first = createDefaultUserSettings();
    const second = createDefaultUserSettings();

    first.shortcuts.popup = 'Ctrl+1';
    first.categoryRules.push({
      id: 'rule',
      name: 'Rule',
      regex: 'test',
      flags: '',
      targetCategory: 'text',
      exclusive: false,
    });

    expect(second.shortcuts).toEqual({});
    expect(second.categoryRules).toEqual([]);
  });

  it('starts the Tooltip at the updated default size', () => {
    expect(createDefaultUserSettings().tooltipSize).toEqual({
      width: 520,
      height: 520,
    });
  });

  it('adds armory defaults to legacy settings', () => {
    const normalized = normalizeUserSettings({ themeName: 'nord' });

    expect(normalized.armoryMode).toBe('chronological');
    expect(normalized.armoryHistoryLimit).toBe(20);
  });

  it('adds shared display defaults to legacy settings', () => {
    const normalized = normalizeUserSettings({ themeName: 'nord' });

    expect(normalized.armorySize).toBe('standard');
    expect(normalized.dateFormat).toBe('relative');
    expect(normalized.showAbsoluteDateInDetail).toBe(true);
    expect(normalized.linkPreviews).toBe(false);
  });

  it('normalizes invalid armory preferences', () => {
    const normalized = normalizeUserSettings({
      armoryMode: 'unsupported',
      armoryHistoryLimit: 99.8,
    });

    expect(normalized.armoryMode).toBe('chronological');
    expect(normalized.armoryHistoryLimit).toBe(20);
    expect(normalizeUserSettings({ armoryHistoryLimit: 0 }).armoryHistoryLimit)
      .toBe(1);
    expect(
      normalizeUserSettings({ armoryHistoryLimit: Number.NaN }).armoryHistoryLimit,
    ).toBe(20);
    expect(
      normalizeUserSettings({ armoryHistoryLimit: '5' }).armoryHistoryLimit,
    ).toBe(20);
  });

  it('recognizes only supported armory modes', () => {
    expect(isArmoryMode('chronological')).toBe(true);
    expect(isArmoryMode('assigned')).toBe(true);
    expect(isArmoryMode('mixed')).toBe(true);
    expect(isArmoryMode('unsupported')).toBe(false);
  });

  it('accepts legacy history items without source context', () => {
    const legacyItem = {
      id: 'legacy',
      timestamp: 1,
      type: 'text',
      content: 'old item',
      isPinned: false,
      source: 'extension',
      searchableText: 'old item',
      legacyMetadata: 'preserved',
    };

    const [normalized] = normalizeClipboardItems([legacyItem]);

    expect(normalized.sourceContext).toBeUndefined();
    expect(normalized).toMatchObject(legacyItem);
  });

  it('preserves valid source context and discards malformed context only', () => {
    const items = normalizeClipboardItems([
      {
        id: 'valid',
        timestamp: 2,
        type: 'link',
        content: 'https://example.com',
        isPinned: false,
        source: 'extension',
        sourceContext: {
          domain: 'example.com',
          pageTitle: 'Example',
          faviconUrl: 'https://example.com/favicon.ico',
        },
      },
      {
        id: 'invalid',
        timestamp: 1,
        type: 'text',
        content: 'text',
        isPinned: false,
        source: 'extension',
        sourceContext: { domain: 'example.com' },
      },
    ]);

    expect(items[0].sourceContext).toEqual({
      domain: 'example.com',
      pageTitle: 'Example',
      faviconUrl: 'https://example.com/favicon.ico',
    });
    expect(items[1].sourceContext).toBeUndefined();
  });
});
