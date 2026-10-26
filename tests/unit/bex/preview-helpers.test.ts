import { describe, expect, it } from 'vitest';
import { transformText, resizeDimensions, aspectRatioDimensions, isValidImageDimensions, imageMime, imageByteSize, highlightCodeLine } from '../../../src-bex/history-panel/preview/helpers';
describe('preview helpers', () => {
  it('transforms Unicode text without changing whitespace', () => {
    expect(transformText('ciao MONDO\nè bello', 'upper')).toBe('CIAO MONDO\nÈ BELLO');
    expect(transformText('CIAO È', 'lower')).toBe('ciao è');
    expect(transformText('ciao MONDO\nè bello', 'title')).toBe('Ciao Mondo\nÈ Bello');
  });
  it('preserves aspect ratio and rounds preset dimensions', () => {
    expect(resizeDimensions(641, 401, 0.5)).toEqual({ width: 321, height: 201 });
    expect(resizeDimensions(1, 1, 0.25)).toEqual({ width: 1, height: 1 });
    expect(() => resizeDimensions(0, 400, 0.5)).toThrow();
  });
  it('enforces integer dimensions and both raster bounds', () => {
    expect(isValidImageDimensions(1, 1)).toBe(true);
    expect(isValidImageDimensions(16384, 1)).toBe(true);
    expect(isValidImageDimensions(8000, 4000)).toBe(true);
    for (const [width, height] of [[0, 1], [1, -1], [1.5, 2], [16385, 1], [1, 16385], [8000, 4001], [NaN, 1], [1, Infinity]]) {
      expect(isValidImageDimensions(width!, height!)).toBe(false);
    }
  });
  it('computes locked dimensions from either axis without hiding invalid inputs', () => {
    expect(aspectRatioDimensions(321, 641, 401, 'width')).toEqual({ width: 321, height: 201 });
    expect(aspectRatioDimensions(201, 641, 401, 'height')).toEqual({ width: 321, height: 201 });
    expect(aspectRatioDimensions(1, 1000, 1, 'width')).toEqual({ width: 1, height: 1 });
    expect(aspectRatioDimensions(0, 641, 401, 'width').width).toBe(0);
    expect(() => aspectRatioDimensions(1, 0, 1, 'width')).toThrow();
  });
  it('rejects presets exceeding raster bounds or using invalid scales', () => {
    expect(resizeDimensions(32000, 4000, 0.25)).toEqual({ width: 8000, height: 1000 });
    for (const scale of [0, -1, Infinity, NaN]) expect(() => resizeDimensions(10, 10, scale)).toThrow();
    expect(() => resizeDimensions(16384, 1, 2)).toThrow();
    expect(() => resizeDimensions(8000, 4001, 1)).toThrow();
    expect(() => resizeDimensions(1.5, 1, 0.5)).toThrow();
  });
  it('maps formats and counts decoded bytes rather than data URL characters', () => {
    expect(imageMime('JPEG')).toBe('image/jpeg');
    expect(imageMime('WebP')).toBe('image/webp');
    expect(imageByteSize('data:image/png;base64,YQ==')).toBe(1);
  });
  it('highlights TypeScript tokens without interpreting markup', () => {
    const tokens = highlightCodeLine('const value = "<script>"; // comment', 'typescript');
    expect(tokens.map(t => t.text).join('')).toBe('const value = "<script>"; // comment');
    expect(tokens.find(t => t.text === 'const')?.kind).toBe('keyword');
    expect(tokens.find(t => t.text === '"<script>"')?.kind).toBe('string');
    expect(highlightCodeLine('const value', 'text')).toEqual([{ text: 'const value', kind: 'plain' }]);
  });
});
