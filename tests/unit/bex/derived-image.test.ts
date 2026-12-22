import { describe, expect, it } from 'vitest';
import { isDerivedImageDataUrl, MAX_DERIVED_IMAGE_CHARS } from '../../../src/shared/derived-image';
import { parseAddDerivedImageRequest } from '../../../src/desktop-bridge/validation';
describe('derived-image capture boundary', () => {
  it('accepts only bounded base64 PNG, JPEG and WebP', () => {
    for (const format of ['png', 'jpeg', 'webp']) expect(isDerivedImageDataUrl(`data:image/${format};base64,YQ==`)).toBe(true);
    for (const value of ['https://example.com/a.png', 'data:image/svg+xml;base64,YQ==', 'data:image/png;base64,', 'data:image/png;base64,a', `data:image/png;base64,${'a'.repeat(MAX_DERIVED_IMAGE_CHARS)}`]) expect(isDerivedImageDataUrl(value)).toBe(false);
  });
  it('rejects unknown fields and malformed IPC requests', () => {
    expect(parseAddDerivedImageRequest({ dataUrl: 'data:image/png;base64,YQ==' })).toEqual({ dataUrl: 'data:image/png;base64,YQ==' });
    expect(parseAddDerivedImageRequest({ dataUrl: 'data:image/png;base64,YQ==', id: 'original' })).toBeNull();
    expect(parseAddDerivedImageRequest(null)).toBeNull();
  });
});
