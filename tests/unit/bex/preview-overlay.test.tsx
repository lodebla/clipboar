import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { PreviewOverlay } from '../../../src-bex/history-panel/preview/PreviewOverlay';
import type { SurfaceClient, SurfaceInvalidation } from '../../../src/shared/surface-client';
import type { HistoryPayloadResponse } from '../../../src/shared/history-query';
import type { HistoryMutation } from '../../../src/shared/history-repository';
const root = document.createElement('div'); document.body.append(root);
const item = { id: 'old', type: 'text' as const, content: 'preview', preview: 'preview', timestamp: 1, isPinned: false, source: 'extension' as const, hasPayload: true, thumbnailState: 'missing' as const };
const client = { getPayload: vi.fn(async () => ({ success: true, payload: { content: 'ciao mondo' } })), replaceItemContent: vi.fn(async () => ({ ids: ['new'], replacement: { from: 'old', to: 'new' }, undoToken: 'undo' })), setSnippetTag: vi.fn(async () => ({ ids: ['old'] })), subscribe: () => () => {} } as unknown as SurfaceClient;
async function settle() { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); }
async function click(label: string) { await act(async () => { const button = [...root.querySelectorAll('button')].find(b => b.textContent === label); if (!button) throw Error(label); button.click(); }); }
afterEach(() => { render(null, root); vi.clearAllMocks(); });
describe('large preview', () => {
  it('does not paste through Enter after the original failed to load', async () => {
    const onPaste = vi.fn();
    vi.mocked(client.getPayload).mockRejectedValueOnce(new Error('offline'));
    act(() => render(h(PreviewOverlay, { item, client, onClose: vi.fn(), onSaved: vi.fn(), onCopy: vi.fn(), onPaste }), root));
    await settle();
    expect(root.textContent).toContain('Impossibile caricare');
    await click('Incolla');
    await act(async () => {
      root.querySelector('[role=dialog]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onPaste).not.toHaveBeenCalled();
  });

  it('loads original content, transforms and saves replacement with Undo receipt', async () => {
    const onSaved = vi.fn(); act(() => render(h(PreviewOverlay, { item, client, onClose: vi.fn(), onSaved, onCopy: vi.fn(), onPaste: vi.fn() }), root)); await settle();
    expect(root.querySelector('textarea')?.value).toBe('ciao mondo');
    await click('MAIUSCOLO'); await click('Salva'); await settle();
    expect(client.replaceItemContent).toHaveBeenCalledWith('old', 'CIAO MONDO');
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ undoToken: 'undo', replacement: { from: 'old', to: 'new' } }), 'CIAO MONDO');
  });
  it('asks inline before discarding edits and closes with Space outside fields', async () => {
    const close = vi.fn(); act(() => render(h(PreviewOverlay, { item, client, onClose: close, onSaved: vi.fn(), onCopy: vi.fn(), onPaste: vi.fn() }), root)); await settle(); await click('MAIUSCOLO');
    await act(async () => { root.querySelector('[role=dialog]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(close).not.toHaveBeenCalled(); expect(root.textContent).toContain('Scartare le modifiche');
    expect(document.activeElement?.textContent).toBe('Continua a modificare');
    await click('Continua a modificare');
    const editor = root.querySelector('textarea')!;
    expect(document.activeElement).toBe(editor);
    expect(editor.value).toBe('CIAO MONDO');
    await act(async () => { editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    await click('Scarta modifiche'); expect(close).toHaveBeenCalledOnce();
  });
  it('validates a tag live and reports conflicts without overwriting it', async () => {
    vi.mocked(client.setSnippetTag).mockRejectedValueOnce(Error('SNIPPET_TAG_CONFLICT'));
    act(() => render(h(PreviewOverlay, { item, client, onClose: vi.fn(), onSaved: vi.fn(), onCopy: vi.fn(), onPaste: vi.fn() }), root)); await settle();
    const input = root.querySelector<HTMLInputElement>('[aria-label="Tag snippet"]')!;
    await act(async () => { input.value = 'bad tag'; input.dispatchEvent(new Event('input', { bubbles: true })); });
    expect(root.textContent).toContain('lettere');
    await act(async () => { input.value = 'Hello-world'; input.dispatchEvent(new Event('input', { bubbles: true })); }); await click('Salva tag'); await settle();
    expect(client.setSnippetTag).toHaveBeenCalledWith('old', 'hello-world'); expect(root.textContent).toContain('Tag già usato da un altro elemento');
  });
  it('renders numbered and highlighted code lines', async () => {
    vi.mocked(client.getPayload).mockResolvedValueOnce({ success: true, payload: { id: 'old', type: 'code', content: 'const a = 1;\nreturn a;' } });
    act(() => render(h(PreviewOverlay, { item: { ...item, type: 'code', language: 'typescript' }, client, onClose: vi.fn(), onSaved: vi.fn(), onCopy: vi.fn(), onPaste: vi.fn() }), root)); await settle();
    expect([...root.querySelectorAll('.clip-preview-code__number')].map(n => n.textContent)).toEqual(['1', '2']); expect(root.querySelector('.clip-preview-token--keyword')?.textContent).toBe('const');
  });
  it.each(['code', 'link'] as const)('hides text transforms and snippet controls for %s', async type => {
    act(() => render(h(PreviewOverlay, { item: { ...item, type }, client, onClose: vi.fn(), onSaved: vi.fn(), onCopy: vi.fn(), onPaste: vi.fn() }), root)); await settle();
    expect(root.querySelector('[aria-label="Trasforma testo"]')).toBeNull();
    expect(root.querySelector('[aria-label="Tag snippet"]')).toBeNull();
  });
  it('uses singular type labels and real browser source', async () => {
    act(() => render(h(PreviewOverlay, { item: { ...item, sourceContext: { domain: 'example.com', pageTitle: 'Example page', faviconUrl: 'https://example.com/favicon.png' } }, client, onClose: vi.fn(), onSaved: vi.fn(), onCopy: vi.fn(), onPaste: vi.fn() }), root)); await settle();
    expect(root.querySelector('.item-type')?.textContent).toBe('Testo');
    expect(root.querySelector('.clip-preview__source')?.textContent).toContain('example.com');
    expect(root.querySelector('.clip-preview__source img')?.getAttribute('src')).toBe('https://example.com/favicon.png');
    expect(root.querySelector('.clip-preview__source--fallback')).toBeNull();
    expect(root.querySelector('.clip-preview__source svg')).toBeNull();
  });
  it('shows desktop app name, icon and title without retaining another app icon', async () => {
    const getAppIcon = vi.fn(async () => 'data:image/png;base64,aWNvbg==');
    const props = { item: { ...item, source: 'desktop' as const, sourceApp: { name: 'Editor', executable: '/apps/editor', windowTitle: 'Documento.txt' } }, client: { ...client, getAppIcon }, onClose: vi.fn(), onSaved: vi.fn(), onCopy: vi.fn(), onPaste: vi.fn() };
    act(() => render(h(PreviewOverlay, props), root)); await settle();
    expect(root.querySelector('.clip-preview__source')?.textContent).toBe('EditorDocumento.txt');
    expect(root.querySelector('.clip-preview__source')?.getAttribute('title')).toBe('Documento.txt');
    expect(root.querySelector('.clip-preview__source img')?.getAttribute('src')).toContain('data:image/png');
    act(() => render(h(PreviewOverlay, { ...props, item: { ...item, source: 'desktop' as const } }), root)); await settle();
    expect(root.querySelector('.clip-preview__source img')).toBeNull();
    expect(root.querySelector('.clip-preview__source')?.textContent).toBe('Desktop');
  });
  it.each([['extension', 'Browser', 'tabler-icon-browser'], ['desktop', 'Desktop', 'tabler-icon-device-desktop']] as const)('marks unknown %s sources as muted icon fallbacks', async (source, label, iconClass) => {
    act(() => render(h(PreviewOverlay, { item: { ...item, source }, client, onClose: vi.fn(), onSaved: vi.fn(), onCopy: vi.fn(), onPaste: vi.fn() }), root)); await settle();
    expect(root.querySelector('.clip-preview__source--fallback')?.textContent).toBe(label);
    expect(root.querySelector(`.clip-preview__source svg.${iconClass}`)).not.toBeNull();
  });
  it('matches the optional color row badge for a detected color', async () => {
    act(() => render(h(PreviewOverlay, { item: { ...item, content: '#8b5cf6' }, colorCategory: true, client, onClose: vi.fn(), onSaved: vi.fn(), onCopy: vi.fn(), onPaste: vi.fn() }), root)); await settle();
    expect(root.querySelector('.item-type')?.textContent).toBe('Colore');
  });
  it('forwards a committed replacement receipt after locking without forwarding private text', async () => {
    const pending = Promise.withResolvers<HistoryMutation>();
    let invalidate: ((event: SurfaceInvalidation) => void) | undefined;
    const onSaved = vi.fn();
    const lockedClient = { ...client, replaceItemContent: () => pending.promise, subscribe: (listener: (event: SurfaceInvalidation) => void) => { invalidate = listener; return () => {}; } };
    act(() => render(h(PreviewOverlay, { item, client: lockedClient, onClose: vi.fn(), onSaved, onCopy: vi.fn(), onPaste: vi.fn() }), root)); await settle();
    await click('MAIUSCOLO');
    await act(async () => { root.querySelector<HTMLButtonElement>('.is-primary')!.click(); });
    const receipt = { revision: 2, reason: 'replace' as const, ids: ['new'], replacement: { from: 'old', to: 'new' }, undoToken: 'undo' };
    await act(async () => { invalidate?.({ type: 'lock-state-changed', locked: true }); pending.resolve(receipt); }); await settle();
    expect(onSaved).toHaveBeenCalledWith(receipt, '');
    expect(root.textContent).not.toContain('CIAO MONDO');
  });
  it('keeps Space native in the editor and wraps Tab within the dialog', async () => {
    const close = vi.fn();
    act(() => render(h(PreviewOverlay, { item, client, onClose: close, onSaved: vi.fn(), onCopy: vi.fn(), onPaste: vi.fn() }), root)); await settle();
    const editor = root.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => { editor.focus(); editor.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })); });
    expect(close).not.toHaveBeenCalled();
    const last = [...root.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Incolla')!;
    await act(async () => { last.focus(); last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(root.querySelector('[aria-label=\"Chiudi anteprima\"]'));
  });
  it('places the in-page modal in its own shadow layer and removes that layer on close', async () => {
    const host = document.createElement('div');
    host.id = 'clipboard-manager-tooltip-host';
    document.body.append(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const tooltip = document.createElement('div');
    shadow.append(tooltip);
    try {
      act(() => render(h(PreviewOverlay, { item, client, onClose: vi.fn(), onSaved: vi.fn(), onCopy: vi.fn(), onPaste: vi.fn() }), tooltip)); await settle();
      expect(tooltip.querySelector('[role="dialog"]')).toBeNull();
      expect(shadow.querySelector('.clip-preview-layer > [role="dialog"]')).not.toBeNull();
      act(() => render(null, tooltip));
      expect(shadow.querySelector('.clip-preview-layer')).toBeNull();
    } finally { host.remove(); }
  });
  it('never republishes a pending private payload after profile lock', async () => {
    const pending = Promise.withResolvers<HistoryPayloadResponse>();
    let invalidate: ((event: SurfaceInvalidation) => void) | undefined;
    const lockedClient = { ...client, getPayload: () => pending.promise, subscribe: (listener: (event: SurfaceInvalidation) => void) => { invalidate = listener; return () => {}; } };
    act(() => render(h(PreviewOverlay, { item: { ...item, sourceApp: { name: 'Private app', executable: '/private/app', windowTitle: 'Private title' } }, client: lockedClient, onClose: vi.fn(), onSaved: vi.fn(), onCopy: vi.fn(), onPaste: vi.fn() }), root));
    await act(async () => { invalidate?.({ type: 'lock-state-changed', locked: true }); pending.resolve({ success: true, payload: { id: 'old', type: 'text', content: 'PRIVATE PAYLOAD' } }); }); await settle();
    expect(root.textContent).toContain('Profilo bloccato');
    expect(root.textContent).not.toContain('PRIVATE PAYLOAD');
    expect(root.textContent).not.toContain('Private title');
    expect(root.querySelector('textarea')).toBeNull();
  });
});
