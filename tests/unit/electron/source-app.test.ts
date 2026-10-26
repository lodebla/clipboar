
import { describe, expect, it } from 'vitest';
import { resolveCaptureSource } from '../../../src-electron/clipboard/source-app';

describe('source app capture', () => {
  it('attaches valid source metadata and matches normalized ignored executables', async () => {
    const source = { name: 'Editor', executable: 'C:\\Apps\\Editor.EXE', windowTitle: 'Private title' };
    expect(await resolveCaptureSource(async () => source, [])).toEqual({ sourceApp: source, ignored: false, outcome: "ok" });
    expect((await resolveCaptureSource(async () => source, ['c:/apps/editor.exe'])).ignored).toBe(true);
  });
  it('classifies timeout, failed and ownerless source lookups without exposing source data', async () => {
    expect(await resolveCaptureSource(async () => null, [])).toEqual({ ignored: false, outcome: "no-owner" });
    expect(await resolveCaptureSource(async () => { throw new Error('failure'); }, [])).toEqual({ ignored: false, outcome: "failed" });
    expect(await resolveCaptureSource(async () => ({ name: '', executable: '' }), [])).toEqual({ ignored: false, outcome: "failed" });
    expect(await resolveCaptureSource(() => Promise.withResolvers().promise, [], 10)).toEqual({ ignored: false, outcome: "timeout" });
  });
  it('excludes own process windows from capture', async () => {
    expect(await resolveCaptureSource(async () => ({ ownProcess: true }), [])).toEqual({ ignored: true, outcome: "no-owner" });
  });
});