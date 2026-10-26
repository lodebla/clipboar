import { describe, expect, it } from 'vitest';
import { historyDragData } from '../../../src/shared/history-drag';
describe('history drag data', () => {
  it('exports exact text and code without HTML', () => {
    expect(historyDragData('text', '<b>test</b>')).toEqual({ 'text/plain': '<b>test</b>' });
    expect(historyDragData('code', 'let x = 1')).toEqual({ 'text/plain': 'let x = 1' });
  });
  it('exports both link formats', () => {
    expect(historyDragData('link', 'https://example.com')).toEqual({ 'text/plain': 'https://example.com', 'text/uri-list': 'https://example.com' });
  });
  it('allows only already available cheap raster image data URLs', () => {
    expect(historyDragData('image', 'data:image/png;base64,YQ==')).toEqual({ 'text/uri-list': 'data:image/png;base64,YQ==' });
    expect(historyDragData('image', 'Anteprima')).toEqual({});
    expect(historyDragData('image', 'data:image/png;base64,' + 'a'.repeat(128 * 1024))).toEqual({});
    expect(historyDragData('image', 'data:image/svg+xml;base64,YQ==')).toEqual({});
    expect(historyDragData('file', '/private/file')).toEqual({});
  });
});
