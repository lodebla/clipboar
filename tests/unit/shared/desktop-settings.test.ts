import { describe, expect, it } from 'vitest';
import {
  createDefaultDesktopSettings,
  DEFAULT_DESKTOP_SETTINGS,
  mergeSharedSettings,
  migratePersistedSharedDensity,
  normalizeDesktopSettings,
  splitUserSettings,
} from '../../../src/shared/desktop-settings';
import { createDefaultUserSettings } from '../../../src/shared/data-contracts';

describe('desktop settings contracts', () => {
  it('keeps shared settings separate from desktop settings', () => {
    const result = normalizeDesktopSettings({});
    expect(result.launchAtLogin).toBe(true);
    expect(result.watcherPaused).toBe(false);
    expect(result.contextualRanking).toBe(false);
    expect(result.armoryPlacement).toBe('bottom-center');
    expect(result.armoryRetainConfirmedItemInClipboard).toBe(true);
    expect('categoryRules' in result).toBe(false);
  });

  it('applies defaults for missing and malformed input', () => {
    expect(normalizeDesktopSettings(undefined)).toEqual(DEFAULT_DESKTOP_SETTINGS);
    expect(normalizeDesktopSettings(null)).toEqual(DEFAULT_DESKTOP_SETTINGS);
    expect(normalizeDesktopSettings([])).toEqual(DEFAULT_DESKTOP_SETTINGS);
    expect(normalizeDesktopSettings('junk')).toEqual(DEFAULT_DESKTOP_SETTINGS);
  });

  it('preserves valid stored values', () => {
    const result = normalizeDesktopSettings({
      launchAtLogin: false,
      watcherPaused: true,
      autoPasteEnabled: false,
      contextualRanking: true,
      pasteDelayMs: 250,
      armoryRetainConfirmedItemInClipboard: false,
      tooltipPlacement: 'near-caret',
      armoryPlacement: 'screen-center',
      tooltipPinned: true,
      shortcuts: {
        toggleTooltip: 'CommandOrControl+Alt+V',
        toggleArmory: 'CommandOrControl+Alt+K',
        pauseWatcher: 'CommandOrControl+Alt+P',
      },
    });

    expect(result.launchAtLogin).toBe(false);
    expect(result.watcherPaused).toBe(true);
    expect(result.autoPasteEnabled).toBe(false);
    expect(result.contextualRanking).toBe(true);
    expect(result.pasteDelayMs).toBe(250);
    expect(result.armoryRetainConfirmedItemInClipboard).toBe(false);
    expect(result.tooltipPlacement).toBe('near-caret');
    expect(result.armoryPlacement).toBe('screen-center');
    expect(result.tooltipPinned).toBe(true);
    expect(result.shortcuts.toggleTooltip).toBe('CommandOrControl+Alt+V');
  });

  it('falls back per field for invalid enums and numbers', () => {
    const result = normalizeDesktopSettings({
      pasteDelayMs: -50,
      tooltipPlacement: 'somewhere-else',
      armoryPlacement: 'top-left',
      launchAtLogin: 'yes',
      shortcuts: { toggleTooltip: '' },
    });

    expect(result.pasteDelayMs).toBe(DEFAULT_DESKTOP_SETTINGS.pasteDelayMs);
    expect(result.tooltipPlacement).toBe('active-monitor-center');
    expect(result.armoryPlacement).toBe('bottom-center');
    expect(result.launchAtLogin).toBe(true);
    expect(result.shortcuts.toggleTooltip).toBe(
      DEFAULT_DESKTOP_SETTINGS.shortcuts.toggleTooltip,
    );
    expect(result.shortcuts.toggleArmory).toBe(
      DEFAULT_DESKTOP_SETTINGS.shortcuts.toggleArmory,
    );
  });

  it('keeps only valid tooltip bounds per display', () => {
    const result = normalizeDesktopSettings({
      tooltipBoundsByDisplay: {
        'DISPLAY-1': { x: 10, y: 20, width: 320, height: 300 },
        'DISPLAY-2': { x: 0, y: 0, width: -5, height: 100 },
        'DISPLAY-3': { x: Number.NaN, y: 0, width: 100, height: 100 },
        'DISPLAY-4': 'junk',
      },
    });

    expect(Object.keys(result.tooltipBoundsByDisplay)).toEqual(['DISPLAY-1']);
    expect(result.tooltipBoundsByDisplay['DISPLAY-1']).toEqual({
      x: 10,
      y: 20,
      width: 320,
      height: 300,
    });
  });

  it('returns independent copies that never share references with defaults', () => {
    const first = normalizeDesktopSettings({});
    const second = createDefaultDesktopSettings();

    first.shortcuts.toggleTooltip = 'changed';
    first.tooltipBoundsByDisplay['D1'] = { x: 0, y: 0, width: 1, height: 1 };

    expect(second.shortcuts.toggleTooltip).toBe(
      DEFAULT_DESKTOP_SETTINGS.shortcuts.toggleTooltip,
    );
    expect(DEFAULT_DESKTOP_SETTINGS.tooltipBoundsByDisplay).toEqual({});
    expect(second.tooltipBoundsByDisplay).toEqual({});
  });

  it('splits user settings into shared and browser surface namespaces', () => {
    const userSettings = createDefaultUserSettings();
    userSettings.historyLimit = 75;
    userSettings.popupDensity = 'compact';
    userSettings.tooltipDensity = 'detailed';
    userSettings.themeName = 'nord';
    userSettings.armoryMode = 'mixed';
    userSettings.armorySize = 'large';
    userSettings.dateFormat = 'absolute';
    userSettings.linkPreviews = true;
    userSettings.tooltipShowIcon = false;
    userSettings.tooltipDocked = false;
    const { shared, browser } = splitUserSettings(userSettings);

    expect(shared).toEqual({
      historyLimit: 75,
      retentionDays: userSettings.retentionDays,
      tooltipDensity: 'detailed',
      themeName: 'nord',
      categoryRules: userSettings.categoryRules,
      armoryMode: 'mixed',
      armoryHistoryLimit: userSettings.armoryHistoryLimit,
      armorySize: 'large',
      dateFormat: 'absolute',
      showAbsoluteDateInDetail: true,
      linkPreviews: true,
      ocrEnabled: true,
      colorCategory: false,
      multiPasteSeparator: 'newline',
    });
    expect(browser.popupDensity).toBe('compact');
    expect(browser.tooltipShowIcon).toBe(false);
    expect(browser.tooltipOpenOnFocus).toBe(userSettings.tooltipOpenOnFocus);
    expect(browser.tooltipPosition).toBe(userSettings.tooltipPosition);
    expect(browser.tooltipDocked).toBe(false);
    expect(browser.shortcuts).toEqual(userSettings.shortcuts);
    expect(browser.theme).toBe(userSettings.theme);
    expect(browser.onboardingVersion).toBe(userSettings.onboardingVersion);
    expect('launchAtLogin' in shared).toBe(false);
    expect('watcherPaused' in shared).toBe(false);
    expect('historyLimit' in browser).toBe(false);
  });

  it('keeps browser-local settings independent from the source object', () => {
    const userSettings = createDefaultUserSettings();
    userSettings.shortcuts.popup = 'Ctrl+Shift+Y';

    const { browser } = splitUserSettings(userSettings);
    browser.shortcuts.popup = 'changed';

    expect(userSettings.shortcuts.popup).toBe('Ctrl+Shift+Y');
  });

  it('merges shared settings per field and rejects invalid values', () => {
    const base = splitUserSettings(createDefaultUserSettings()).shared;
    base.themeName = 'midnight';
    base.armoryHistoryLimit = 20;

    const merged = mergeSharedSettings(base, {
      themeName: 'cyberpunk',
      armoryHistoryLimit: 10,
      historyLimit: 'many',
      retentionDays: -5,
      tooltipDensity: 'spacious',
      armoryMode: 'unknown-mode',
      categoryRules: 'not-an-array',
      armorySize: 'huge',
      dateFormat: 'yesterday',
      showAbsoluteDateInDetail: 'yes',
      linkPreviews: 1,
    });

    expect(merged.themeName).toBe('cyberpunk');
    expect(merged.armoryHistoryLimit).toBe(10);
    expect(merged.historyLimit).toBe(base.historyLimit);
    expect(merged.retentionDays).toBe(base.retentionDays);
    expect(merged.tooltipDensity).toBe(base.tooltipDensity);
    expect(merged.armoryMode).toBe(base.armoryMode);
    expect(merged.categoryRules).toEqual(base.categoryRules);
    expect(merged.armorySize).toBe(base.armorySize);
    expect(merged.dateFormat).toBe(base.dateFormat);
    expect(merged.showAbsoluteDateInDetail).toBe(base.showAbsoluteDateInDetail);
    expect(merged.linkPreviews).toBe(base.linkPreviews);
    expect(
      mergeSharedSettings(base, {
        armorySize: 'large',
        dateFormat: 'absolute',
        showAbsoluteDateInDetail: false,
        linkPreviews: true,
      }),
    ).toMatchObject({
      armorySize: 'large',
      dateFormat: 'absolute',
      showAbsoluteDateInDetail: false,
      linkPreviews: true,
    });
  });

  it('clamps the armory history limit to the shared 1-20 product range', () => {
    const base = splitUserSettings(createDefaultUserSettings()).shared;

    expect(mergeSharedSettings(base, { armoryHistoryLimit: 30 }).armoryHistoryLimit).toBe(20);
    expect(mergeSharedSettings(base, { armoryHistoryLimit: 0 }).armoryHistoryLimit).toBe(1);
    expect(
      mergeSharedSettings(base, { armoryHistoryLimit: 'many' }).armoryHistoryLimit,
    ).toBe(base.armoryHistoryLimit);
  });

  it('accepts a fully valid category rule and rejects incomplete ones atomically', () => {
    const base = splitUserSettings(createDefaultUserSettings()).shared;
    const validRule = {
      id: 'rule-1',
      name: 'Tickets',
      regex: 'JIRA-\\\\d+',
      flags: 'i',
      targetCategory: 'custom',
      customCategoryName: 'Work',
      exclusive: true,
    };

    const accepted = mergeSharedSettings(base, { categoryRules: [validRule] });
    expect(accepted.categoryRules).toEqual([validRule]);

    const incomplete = { ...validRule, name: '' };
    expect(
      mergeSharedSettings(base, { categoryRules: [validRule, incomplete] })
        .categoryRules,
    ).toEqual(base.categoryRules);

    const unknownTarget = { ...validRule, targetCategory: 'somewhere' };
    expect(
      mergeSharedSettings(base, { categoryRules: [unknownTarget] }).categoryRules,
    ).toEqual(base.categoryRules);

    const arbitrary = { arbitrary: true };
    expect(
      mergeSharedSettings(base, { categoryRules: [arbitrary] }).categoryRules,
    ).toEqual(base.categoryRules);

    const customWithoutName = { ...validRule, customCategoryName: undefined };
    expect(
      mergeSharedSettings(base, { categoryRules: [customWithoutName] })
        .categoryRules,
    ).toEqual(base.categoryRules);

    const invalidRegex = { ...validRule, regex: '(' };
    expect(
      mergeSharedSettings(base, { categoryRules: [invalidRegex] }).categoryRules,
    ).toEqual(base.categoryRules);

    const invalidFlags = { ...validRule, flags: 'x' };
    expect(
      mergeSharedSettings(base, { categoryRules: [invalidFlags] }).categoryRules,
    ).toEqual(base.categoryRules);
  });

  it('does not mutate the base when merging shared settings', () => {
    const base = splitUserSettings(createDefaultUserSettings()).shared;
    const merged = mergeSharedSettings(base, { themeName: 'light' });

    expect(base.themeName).toBe('midnight');
    expect(merged.themeName).toBe('light');
    expect(merged).not.toBe(base);
  });

  describe('persisted legacy density migration', () => {
    const clock = { wallTime: 200, counter: 0, actorId: 'remote-actor' };
    const legacy = 'setting:historyViewDensity';
    const tooltip = 'setting:tooltipDensity';

    it('maps a legacy winner onto the Tooltip register at its own clock and asks for a compact reset above it', () => {
      const result = migratePersistedSharedDensity(
        { historyLimit: 5, historyViewDensity: 'detailed' },
        { [legacy]: clock },
        { [legacy]: 'detailed' },
      );

      expect(result).toEqual({
        sharedSettings: { historyLimit: 5, tooltipDensity: 'detailed' },
        clocks: { [tooltip]: clock },
        values: { [tooltip]: 'detailed' },
        changed: true,
        reset: { density: 'compact', floor: clock },
      });
    });

    it('asks for no reset when the winner is compact or the Tooltip register is newer', () => {
      const compact = migratePersistedSharedDensity(
        { historyViewDensity: 'compact' },
        { [legacy]: clock },
        { [legacy]: 'compact' },
      );
      expect(compact.reset).toBeNull();
      expect(compact.sharedSettings).toEqual({ tooltipDensity: 'compact' });
      expect(compact.clocks).toEqual({ [tooltip]: clock });

      const newerTooltip = { ...clock, wallTime: 300 };
      const loser = migratePersistedSharedDensity(
        { historyViewDensity: 'compact', tooltipDensity: 'detailed' },
        { [legacy]: clock, [tooltip]: newerTooltip },
        { [legacy]: 'compact', [tooltip]: 'detailed' },
      );
      expect(loser).toEqual({
        sharedSettings: { tooltipDensity: 'detailed' },
        clocks: { [tooltip]: newerTooltip },
        values: { [tooltip]: 'detailed' },
        changed: true,
        reset: null,
      });
    });

    it('takes the value from the settings when the generation predates register values', () => {
      const result = migratePersistedSharedDensity(
        { historyViewDensity: 'detailed' },
        { [legacy]: clock },
        undefined,
      );

      expect(result.sharedSettings).toEqual({ tooltipDensity: 'detailed' });
      expect(result.values).toBeUndefined();
      expect(result.reset).toEqual({ density: 'compact', floor: clock });
    });

    it('starts a default-valued legacy setting without a register at the compact density', () => {
      const result = migratePersistedSharedDensity(
        { historyViewDensity: 'detailed' },
        {},
        {},
      );

      expect(result.sharedSettings).toEqual({ tooltipDensity: 'compact' });
      expect(result.reset).toBeNull();
    });

    it('leaves absent, malformed, and contradictory data for the strict parsers', () => {
      const settings = { tooltipDensity: 'detailed' };
      const absent = migratePersistedSharedDensity(settings, {}, {});
      expect(absent.changed).toBe(false);
      expect(absent.sharedSettings).toBe(settings);

      const malformed: Array<[unknown, unknown, unknown]> = [
        [{ historyViewDensity: 'detailed' }, { [legacy]: { wallTime: -1 } }, { [legacy]: 'detailed' }],
        [{ historyViewDensity: 'spacious' }, { [legacy]: clock }, { [legacy]: 'spacious' }],
        [{ historyViewDensity: 'compact' }, { [legacy]: clock }, { [legacy]: 'detailed' }],
        [{}, { [legacy]: clock }, {}],
        [{}, {}, { [legacy]: 'detailed' }],
        ['junk', { [legacy]: clock }, { [legacy]: 'detailed' }],
      ];
      for (const [sharedSettings, clocks, values] of malformed) {
        const result = migratePersistedSharedDensity(sharedSettings, clocks, values);
        expect(result.changed).toBe(false);
        expect(result.sharedSettings).toBe(sharedSettings);
        expect(result.clocks).toBe(clocks);
        expect(result.values).toBe(values);
      }
    });
  });
});
