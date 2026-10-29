import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { ImagePreview } from '../../../src-bex/history-panel/preview/ImagePreview';

const root = document.createElement('div');
document.body.append(root);
const content = 'data:image/png;base64,YQ==';

function loadImage(width: number, height: number) {
  const image = root.querySelector('img')!;
  Object.defineProperties(image, { naturalWidth: { value: width, configurable: true }, naturalHeight: { value: height, configurable: true } });
  act(() => { image.dispatchEvent(new Event('load')); });
}

function inputDimension(index: number, value: string) {
  const input = root.querySelectorAll<HTMLInputElement>('input[type="number"]')[index]!;
  act(() => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); });
}

afterEach(() => { render(null, root); vi.restoreAllMocks(); });

describe('image preview', () => {
  it('places original image beside selectable OCR before the image action groups', () => {
    act(() => render(h(ImagePreview, { content, ocrText: 'Testo estratto', onAddImage: vi.fn() }), root));
    const stage = root.querySelector('.clip-preview-image__stage')!;
    const sidebar = root.querySelector('.clip-preview-image__sidebar')!;
    expect(stage.querySelector('img')?.getAttribute('src')).toBe(content);
    expect(sidebar.querySelector('pre')?.textContent).toBe('Testo estratto');
    expect([...sidebar.children].map(element => element.className || element.tagName)).toEqual([
      'clip-preview-image__info', 'clip-preview-ocr', 'FIELDSET', 'FIELDSET', 'SMALL',
    ]);
    expect([...sidebar.querySelectorAll('legend')].map(element => element.textContent)).toEqual(['Ridimensiona', 'Converti']);
  });

  it('keeps locked proportions and disables invalid resize dimensions', () => {
    act(() => render(h(ImagePreview, { content, onAddImage: vi.fn() }), root));
    loadImage(641, 401);
    inputDimension(0, '321');
    expect(root.querySelectorAll<HTMLInputElement>('input[type="number"]')[1]!.value).toBe('201');
    inputDimension(1, '401');
    expect(root.querySelectorAll<HTMLInputElement>('input[type="number"]')[0]!.value).toBe('641');
    inputDimension(0, '1.5');
    const resize = [...root.querySelectorAll('button')].find(button => button.textContent === 'Ridimensiona')!;
    expect(resize.disabled).toBe(true);
    expect(root.textContent).toContain('massimo 32 megapixel');
  });

  it.each([[16385, 1], [8000, 4001]])('blocks conversion of an oversized original %i by %i before allocating a canvas', (width, height) => {
    const onAddImage = vi.fn();
    act(() => render(h(ImagePreview, { content, onAddImage }), root));
    loadImage(width, height);
    const create = vi.spyOn(document, 'createElement');
    const convert = [...root.querySelectorAll('button')].find(button => button.textContent === 'Converti')!;
    expect(convert.disabled).toBe(true);
    act(() => convert.click());
    expect(create.mock.calls.some(([tag]: [string, ElementCreationOptions?]) => tag === 'canvas')).toBe(false);
    expect(onAddImage).not.toHaveBeenCalled();
  });
});
