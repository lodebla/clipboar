import { describe, expect, it } from 'vitest';
import {
  parsePasteResult,
  parsePasteTargetLease,
} from '../../../src/shared/paste-contracts';

function createValidLease() {
  return {
    id: 'lease-1',
    generation: 3,
    capturedAt: 1721000000000,
    platform: 'win32',
    windowId: 'hwnd-42',
    processId: 1234,
    executableName: 'notepad.exe',
    displayId: 'DISPLAY-1',
    adapter: 'window-keystroke',
    caretBounds: { x: 100, y: 200, width: 8, height: 16 },
  };
}

describe('paste contracts', () => {
  it('parses a valid paste target lease', () => {
    const lease = parsePasteTargetLease(createValidLease());

    expect(lease).not.toBeNull();
    expect(lease?.id).toBe('lease-1');
    expect(lease?.adapter).toBe('window-keystroke');
    expect(lease?.caretBounds).toEqual({ x: 100, y: 200, width: 8, height: 16 });
    expect(lease?.executableName).toBe('notepad.exe');
  });

  it('accepts a lease without optional fields', () => {
    const leaseInput = createValidLease();
    delete (leaseInput as Record<string, unknown>).executableName;
    delete (leaseInput as Record<string, unknown>).caretBounds;

    const lease = parsePasteTargetLease(leaseInput);

    expect(lease).not.toBeNull();
    expect(lease?.executableName).toBeUndefined();
    expect(lease?.caretBounds).toBeUndefined();
  });

  it('rejects leases with missing identifiers', () => {
    for (const key of ['id', 'windowId', 'displayId']) {
      const leaseInput: Record<string, unknown> = createValidLease();
      leaseInput[key] = '';
      expect(parsePasteTargetLease(leaseInput)).toBeNull();
    }
  });

  it('rejects unknown adapter and platform values', () => {
    expect(
      parsePasteTargetLease({ ...createValidLease(), adapter: 'sendkeys' }),
    ).toBeNull();
    expect(
      parsePasteTargetLease({ ...createValidLease(), platform: 'darwin' }),
    ).toBeNull();
  });

  it('rejects non-finite times and process ids', () => {
    expect(
      parsePasteTargetLease({
        ...createValidLease(),
        capturedAt: Number.POSITIVE_INFINITY,
      }),
    ).toBeNull();
    expect(
      parsePasteTargetLease({ ...createValidLease(), capturedAt: -1 }),
    ).toBeNull();
    expect(
      parsePasteTargetLease({ ...createValidLease(), processId: Number.NaN }),
    ).toBeNull();
    expect(
      parsePasteTargetLease({ ...createValidLease(), generation: 1.5 }),
    ).toBeNull();
  });

  it('rejects malformed caret bounds', () => {
    expect(
      parsePasteTargetLease({
        ...createValidLease(),
        caretBounds: { x: 0, y: 0, width: -2, height: 10 },
      }),
    ).toBeNull();
    expect(
      parsePasteTargetLease({ ...createValidLease(), caretBounds: 'junk' }),
    ).toBeNull();
  });

  it('parses a valid paste result', () => {
    const result = parsePasteResult({
      status: 'confirmed',
      copied: true,
      injected: true,
      adapter: 'powershell-uia',
      diagnosticCode: 'UIA_OK',
    });

    expect(result).not.toBeNull();
    expect(result?.status).toBe('confirmed');
    expect(result?.copied).toBe(true);
    expect(result?.injected).toBe(true);
    expect(result?.adapter).toBe('powershell-uia');
    expect(result?.diagnosticCode).toBe('UIA_OK');
  });

  it('rejects paste results with unknown status or adapter', () => {
    expect(
      parsePasteResult({
        status: 'maybe',
        copied: true,
        injected: false,
        adapter: 'window-keystroke',
      }),
    ).toBeNull();
    expect(
      parsePasteResult({
        status: 'copied-only',
        copied: true,
        injected: false,
        adapter: 'clipboard-api',
      }),
    ).toBeNull();
    expect(
      parsePasteResult({
        status: 'confirmed',
        copied: 'yes',
        injected: true,
        adapter: 'window-keystroke',
      }),
    ).toBeNull();
  });
});
