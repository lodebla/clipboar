import { h } from 'preact';
import { createPortal } from 'preact/compat';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { IconBrowser, IconCopy, IconCornerDownLeft, IconDeviceDesktop, IconDeviceFloppy, IconLock, IconX } from '@tabler/icons-preact';
import type { SurfaceClient } from '../../../src/shared/surface-client';
import { SNIPPET_TAG_CONFLICT_ERROR } from '../../../src/shared/surface-client';
import type { HistoryMutation } from '../../../src/shared/history-repository';
import { normalizeSnippetTag } from '../../../src/shared/data-contracts';
import { CODE_LANGUAGES } from '../../../src/shared/code-detector';
import { CLIP_TYPE_LABELS, formatSourceContext } from '../../../src/shared/history-view';
import { HistoryTime } from '../../ui/HistoryTime';
import { DEFAULT_HISTORY_DATE_DISPLAY, type HistoryDateDisplay } from '../../../src/shared/history-date';
import { Select } from '../../ui/Select';
import type { TooltipItem } from '../actions';
import { highlightCodeLine, transformText } from './helpers';
import { ImagePreview } from './ImagePreview';
import { detectColor } from '../../../src/shared/color-detector';
interface Props {
  item: TooltipItem; client: SurfaceClient; onClose: () => void;
  onSaved: (mutation: HistoryMutation, content: string) => void;
  onDerived?: (mutation: HistoryMutation) => void;
  onCopy: (item: TooltipItem) => unknown; onPaste: (item: TooltipItem) => unknown;
  dateDisplay?: HistoryDateDisplay;
  colorCategory?: boolean;
}
export function PreviewOverlay(props: Props) {
  const { item, client } = props;
  const [portal, setPortal] = useState<HTMLElement | null>(null);
  const [appIcon, setAppIcon] = useState<string | null>(null);
  const color = props.colorCategory && item.type === 'text' ? detectColor(item.content) : null;
  const dialog = useRef<HTMLElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const [original, setOriginal] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [discard, setDiscard] = useState(false);
  const [editingCode, setEditingCode] = useState(false);
  const [language, setLanguage] = useState(item.language || 'text');
  const [tag, setTag] = useState(item.snippetTag || '');
  const [savedTag, setSavedTag] = useState(item.snippetTag || '');
  const [tagError, setTagError] = useState('');
  const [tagSaved, setTagSaved] = useState(false);
  const [locked, setLocked] = useState(false);
  const lockedRef = useRef(false);
  const [fileAvailable, setFileAvailable] = useState<boolean | null>(null);
  const dirty = original !== null && text !== original;
  const clipboardDisabled = original === null || busy || locked;
  const textLike = item.type !== 'image' && item.type !== 'file';
  const normalizedTag = tag ? normalizeSnippetTag(tag) : '';
  const tagInvalid = Boolean(tag && normalizedTag === null);
  const lines = useMemo(() => item.type === 'code' && !editingCode ? text.split('\n').map(line => highlightCodeLine(line, language)) : [], [text, language, item.type, editingCode]);
  useEffect(() => {
    let active = true;
    setOriginal(null); setText(''); setError('');
    if (item.type === 'file' && client.getFileAvailability) void client.getFileAvailability(item.id).then(
      available => { if (active) setFileAvailable(available); },
      () => { if (active) setError('Impossibile verificare la disponibilità dei file.'); },
    );
    void client.getPayload(item.id).then(response => {
      if (!active) return;
      if (!response.success || !response.payload) { setError(response.error === 'PROFILE_LOCKED' ? 'Profilo bloccato. Sbloccalo per vedere il contenuto.' : 'Impossibile caricare il contenuto. Riprova.'); return; }
      setOriginal(response.payload.content); setText(response.payload.content);
    }, () => { if (active) setError('Impossibile caricare il contenuto. Il profilo potrebbe essere bloccato.'); });
    const unsubscribe = client.subscribe(event => {
      if (event.type === 'lock-state-changed' && event.locked) {
        active = false; lockedRef.current = true;
        setLocked(true); setOriginal(null); setText(''); setTag(''); setSavedTag('');
      }
    });
    return () => { active = false; unsubscribe(); };
  }, [client, item.id]);
  useLayoutEffect(() => {
    const source = dialog.current;
    const root = source?.getRootNode();
    if (!(root instanceof ShadowRoot) || root.host.id !== 'clipboard-manager-tooltip-host' || !source) {
      source?.focus({ preventScroll: true });
      return;
    }
    const layer = document.createElement('div');
    layer.className = 'clip-preview-layer';
    const computed = getComputedStyle(source);
    for (let index = 0; index < computed.length; index++) {
      const name = computed[index]!;
      if (name.startsWith('--cb-')) layer.style.setProperty(name, computed.getPropertyValue(name));
    }
    root.append(layer);
    setPortal(layer);
    return () => layer.remove();
  }, []);
  useLayoutEffect(() => { dialog.current?.focus({ preventScroll: true }); }, [portal]);
  useLayoutEffect(() => {
    if (discard) keepEditing.current?.focus();
  }, [discard]);
  useEffect(() => {
    let active = true;
    setAppIcon(null);
    if (item.sourceApp?.executable && client.getAppIcon) void client.getAppIcon(item.sourceApp.executable).then(icon => { if (active) setAppIcon(icon); }, () => {});
    void client.setPreviewOpen?.(true);
    return () => { active = false; void client.setPreviewOpen?.(false); };
  }, [client, item.sourceApp?.executable]);
  const resumeEditing = () => {
    setDiscard(false);
    const target = tag !== savedTag && !dirty
      ? dialog.current?.querySelector<HTMLInputElement>('#clip-preview-tag')
      : editor.current;
    (target ?? dialog.current)?.focus();
  };
  const requestClose = () => {
    if (busyRef.current) return;
    if (discard) { resumeEditing(); return; }
    if (dirty || tag !== savedTag) setDiscard(true); else props.onClose();
  };
  const save = async () => {
    if (!dirty || busyRef.current || locked) return;
    busyRef.current = true; setBusy(true); setError('');
    try {
      const mutation = await client.replaceItemContent(item.id, text);
      if (lockedRef.current) { props.onSaved(mutation, ''); return; }
      setOriginal(text); props.onSaved(mutation, text);
    } catch { setError('Impossibile salvare. Il profilo potrebbe essere bloccato o il contenuto già presente.'); }
    finally { busyRef.current = false; setBusy(false); }
  };
  // Capture inside the isolated surface: wrappers must not interpret Escape as dismissal.
  const keyHandler = useRef<(event: KeyboardEvent) => void>(() => {});
  keyHandler.current = event => {
    const target = event.composedPath()[0] as HTMLElement | undefined;
    if (target?.closest?.('[data-cb-select-listbox="true"], [data-cb-select-open="true"]')) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); event.stopImmediatePropagation(); void save(); return; }
    if (event.key === 'Escape' || (event.key === ' ' && !target?.closest?.('input, textarea, button, [role="combobox"], [contenteditable="true"]'))) {
      event.preventDefault(); event.stopImmediatePropagation(); requestClose(); return;
    }
    if (event.key === 'Enter' && target === dialog.current) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!clipboardDisabled && !event.repeat) props.onPaste(item);
      return;
    }
    if (event.key !== 'Tab') return;
    const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]') || []).filter(el => !el.hidden && el.getAttribute('aria-hidden') !== 'true');
    const first = controls[0], last = controls[controls.length - 1];
    if (!first) { event.preventDefault(); return; }
    if (event.shiftKey && (target === first || target === dialog.current)) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && (target === last || target === dialog.current)) { event.preventDefault(); first.focus(); }
  };
  useEffect(() => {
    const handle = (event: KeyboardEvent) => keyHandler.current(event);
    window.addEventListener('keydown', handle, true);
    return () => window.removeEventListener('keydown', handle, true);
  }, []);
  const saveTag = async (clear = false) => {
    if (busyRef.current || locked || (!clear && tagInvalid)) return;
    busyRef.current = true; setBusy(true); setTagError(''); setTagSaved(false);
    try {
      await client.setSnippetTag(item.id, clear || !tag ? null : normalizedTag);
      if (lockedRef.current) return;
      const next = clear ? '' : normalizedTag || ''; setTag(next); setSavedTag(next); setTagSaved(true);
    } catch (cause) {
      setTagError(cause instanceof Error && cause.message === SNIPPET_TAG_CONFLICT_ERROR ? 'Tag già usato da un altro elemento' : 'Impossibile salvare il tag. Il profilo potrebbe essere bloccato.');
    } finally { busyRef.current = false; setBusy(false); }
  };
  const knownSource = item.sourceApp?.name || item.sourceContext?.domain || formatSourceContext(item);
  const content = <section ref={dialog} class="clip-preview" role="dialog" aria-modal="true" aria-labelledby="clip-preview-title" tabIndex={-1} data-preview-item-id={item.id}>
    <header class="clip-preview__header">
      <div class="clip-preview__heading"><strong id="clip-preview-title">Anteprima</strong><span class={`item-type ${color ? 'color' : item.type}`}>{color ? 'Colore' : CLIP_TYPE_LABELS[item.type]}</span></div>
      <button type="button" class="clip-preview__close" aria-label="Chiudi anteprima" onClick={requestClose} disabled={busy}><IconX size={20} stroke={1.75} /></button>
      {!locked && <div class="clip-preview__metadata"><span class={`clip-preview__source${knownSource ? '' : ' clip-preview__source--fallback'}`} title={item.sourceApp?.windowTitle || formatSourceContext(item)}>
        {(appIcon || item.sourceContext?.faviconUrl) && <img src={appIcon || item.sourceContext?.faviconUrl} alt="" width={16} height={16} />}
        {!knownSource && (item.source === 'desktop' ? <IconDeviceDesktop size={16} stroke={1.75} aria-hidden="true" /> : <IconBrowser size={16} stroke={1.75} aria-hidden="true" />)}
        {knownSource || (item.source === 'desktop' ? 'Desktop' : 'Browser')}
        {item.sourceApp?.windowTitle && <span class="clip-preview__context">{item.sourceApp.windowTitle}</span>}
      </span><HistoryTime timestamp={item.timestamp} display={props.dateDisplay || DEFAULT_HISTORY_DATE_DISPLAY} variant="detailed" /></div>}
    </header>
    <div class={`clip-preview__body${textLike ? ' is-text' : ''}`}>
      {locked ? <p role="alert"><IconLock size={16} stroke={1.75} /> Profilo bloccato. Sbloccalo per vedere il contenuto.</p> : <>
        {error && <p class="clip-preview__error" role="alert">{error}</p>}
        {original === null && !error && <p role="status">Caricamento contenuto…</p>}
        {original !== null && item.type === 'image' && <ImagePreview content={original} ocrText={item.ocrText} onAddImage={async dataUrl => {
          if (busyRef.current || lockedRef.current) return;
          busyRef.current = true; setBusy(true);
          try {
            const mutation = await client.addDerivedImage(dataUrl);
            if (!lockedRef.current) props.onDerived?.(mutation);
          } finally { busyRef.current = false; setBusy(false); }
        }} />}
        {item.type === 'file' && <div class="clip-preview-files">{fileAvailable === false && <p class="clip-preview__error" role="alert">File non più disponibile</p>}{(item.files || []).map(file => <article key={file.path}><strong>{file.name}</strong><p>{file.path}</p><small>{file.extension.toUpperCase() || 'File'} · {file.size.toLocaleString('it')} byte</small>{file.preview?.kind === 'text' && <pre>{file.preview.text}</pre>}</article>)}<p>I file sono riferimenti locali. Il contenuto dell’anteprima è di sola lettura.</p></div>}
        {original !== null && textLike && <>
          {item.type === 'code' && <div class="clip-preview__tools"><Select aria-label="Linguaggio dell'anteprima" value={language} options={(CODE_LANGUAGES.includes(language) ? CODE_LANGUAGES : [language, ...CODE_LANGUAGES]).map(value => ({ value, label: value }))} onChange={next => { setLanguage(next); void client.updateLanguage(item.id, next).catch(() => setError('Impossibile cambiare linguaggio.')); }} /><button type="button" onClick={() => setEditingCode(!editingCode)}>{editingCode ? 'Mostra codice' : 'Modifica codice'}</button></div>}
          {item.type === 'text' && <div class="clip-preview__toolbar">
          <div class="clip-preview__tools" aria-label="Trasforma testo"><button type="button" onClick={() => setText(transformText(text, 'upper'))}>MAIUSCOLO</button><button type="button" onClick={() => setText(transformText(text, 'lower'))}>minuscolo</button><button type="button" onClick={() => setText(transformText(text, 'title'))}>Iniziali Maiuscole</button></div>
          <div class="clip-preview-tag"><label for="clip-preview-tag">Tag snippet</label><div class="clip-preview-tag__field"><span aria-hidden="true">::</span><input id="clip-preview-tag" aria-label="Tag snippet" value={tag} maxLength={32} aria-invalid={tagInvalid || Boolean(tagError)} aria-describedby="clip-preview-tag-help" onInput={event => { setTag(event.currentTarget.value); setTagError(''); setTagSaved(false); }} /><button type="button" disabled={busy || tagInvalid || tag === savedTag} onClick={() => void saveTag()}>Salva tag</button><button type="button" aria-label="Cancella tag" disabled={busy || (!tag && !savedTag)} onClick={() => void saveTag(true)}><IconX size={16} stroke={1.75} /></button></div><small id="clip-preview-tag-help" role={tagError ? 'alert' : undefined}>{tagError || (tagInvalid ? 'Usa lettere a-z, numeri e trattini singoli, massimo 32 caratteri.' : tagSaved ? 'Tag salvato' : 'Espandi il testo digitando ::tag nella pagina.')}</small></div>
          </div>}
          {item.type === 'code' && !editingCode ? <pre class="clip-preview-code" aria-label="Codice con numeri di riga">{lines.map((tokens, index) => <div class="clip-preview-code__line" key={index}><span class="clip-preview-code__number" aria-hidden="true">{index + 1}</span><code>{tokens.map((token, i) => <span key={i} class={`clip-preview-token--${token.kind}`}>{token.text || ' '}</span>)}</code></div>)}</pre> : <textarea ref={editor} class={`clip-preview__editor${item.type === 'code' ? ' is-code' : ''}`} aria-label="Contenuto dell'elemento" value={text} onInput={event => { setText(event.currentTarget.value); setDiscard(false); }} spellcheck={item.type !== 'code'} />}
        </>}
      </>}
    </div>
    {discard && <div class="clip-preview__discard" role="alert">
      <strong>Scartare le modifiche non salvate?</strong>
      <button type="button" onClick={props.onClose}>Scarta modifiche</button>
      <button type="button" ref={keepEditing} onClick={resumeEditing}>Continua a modificare</button>
    </div>}
    <footer class="clip-preview__actions">
      {textLike && <><button type="button" class="is-primary" disabled={!dirty || busy || locked} onClick={() => void save()}><IconDeviceFloppy size={16} stroke={1.75} />Salva</button><button type="button" disabled={!dirty || busy || locked} onClick={() => { setText(original || ''); resumeEditing(); }}>Annulla modifiche</button></>}
      <button type="button" disabled={clipboardDisabled} onClick={() => props.onCopy(item)}><IconCopy size={16} stroke={1.75} />Copia</button>
      <button type="button" disabled={clipboardDisabled} onClick={() => props.onPaste(item)}><IconCornerDownLeft size={16} stroke={1.75} />Incolla</button>
      <span class="clip-preview__hint">{busy ? 'Salvataggio…' : dirty ? 'Modifiche non salvate' : <><kbd>Spazio</kbd><kbd>Esc</kbd> chiudi{textLike && <> · <kbd>{/Mac/i.test(navigator.platform) ? 'Cmd' : 'Ctrl'} S</kbd> salva</>}</>}</span>
    </footer>
  </section>;
  return portal ? createPortal(content, portal) : content;
}
