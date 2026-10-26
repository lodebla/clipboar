type ShortcutSettingsBrowser = {
  commands?: {
    openShortcutSettings?: () => Promise<unknown>;
  };
  tabs?: {
    create?: (details: { url: string }) => Promise<unknown>;
  };
};

export type ShortcutSettingsOpenResult = 'opened' | 'unsupported';

export async function openBrowserShortcutSettings(
  browserApi: ShortcutSettingsBrowser,
): Promise<ShortcutSettingsOpenResult> {
  const openShortcutSettings = browserApi.commands?.openShortcutSettings;
  if (!openShortcutSettings) {
    return 'unsupported';
  }

  try {
    await openShortcutSettings();
    return 'opened';
  } catch {
    return 'unsupported';
  }
}
