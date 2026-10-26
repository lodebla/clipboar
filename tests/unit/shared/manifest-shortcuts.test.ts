import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

type ExtensionManifestSource = {
  all: {
    commands: Record<string, { suggested_key?: Record<string, string> }>;
  };
  firefox?: {
    commands?: Record<string, { suggested_key?: Record<string, string> }>;
  };
};

function readManifestSource(): ExtensionManifestSource {
  const manifestPath = resolve(process.cwd(), 'src-bex/manifest.json');
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as ExtensionManifestSource;
}

describe('BEX manifest shortcuts', () => {
  it('declares nine user-bound quick paste commands on both browsers', () => {
    const manifest = readManifestSource();
    for (let index = 1; index <= 9; index++) {
      for (const commands of [manifest.all.commands, manifest.firefox?.commands]) {
        const command = commands?.[`paste-item-${index}`];
        expect(command).toBeDefined();
        expect(command).not.toHaveProperty('suggested_key');
      }
    }
  });
  it('uses a Firefox-specific tooltip shortcut that avoids Ctrl+Shift+V paste conflicts', () => {
    const manifest = readManifestSource();

    expect(manifest.all.commands['toggle-tooltip']?.suggested_key?.default).toBe('Ctrl+Shift+V');
    expect(manifest.firefox?.commands?.['toggle-tooltip']?.suggested_key?.default).toBe('Ctrl+Alt+V');
  });

  it('registers the Quick Armory toggle shortcut with a Firefox override', () => {
    const manifest = readManifestSource();

    expect(manifest.all.commands['toggle-armory']?.suggested_key?.default).toBe('Ctrl+Shift+K');
    expect(manifest.firefox?.commands?.['toggle-armory']?.suggested_key?.default).toBe('Ctrl+Alt+K');
  });
});
