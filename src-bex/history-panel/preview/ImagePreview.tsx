/// <reference lib="es2024.promise" />
import { h } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { IconCopy, IconLock, IconLockOpen } from '@tabler/icons-preact';
import { Select } from '../../ui/Select';
import { aspectRatioDimensions, imageByteSize, imageMime, isValidImageDimensions, MAX_IMAGE_DIMENSION, resizeDimensions } from './helpers';
import { isDerivedImageDataUrl } from '../../../src/shared/derived-image';
export function ImagePreview({ content, ocrText, onAddImage }: { content: string; ocrText?: string; onAddImage: (dataUrl: string) => Promise<void> }) {
  const image = useRef<HTMLImageElement>(null);
  const pending = useRef(false);
  const active = useRef(true);
  useLayoutEffect(() => () => { active.current = false; }, []);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [width, setWidth] = useState(0), [height, setHeight] = useState(0);
  const [lock, setLock] = useState(true);
  const [format, setFormat] = useState('PNG');
  const [quality, setQuality] = useState(90);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const valid = isValidImageDimensions(width, height);
  const conversionValid = isValidImageDimensions(size.width, size.height);
  const createDerived = async (resize: boolean) => {
    if (pending.current || !image.current || !size.width || (resize && !valid)) return;
    pending.current = true; setBusy(true); setError(''); setMessage('');
    try {
      const targetWidth = resize ? width : size.width, targetHeight = resize ? height : size.height;
      if (!isValidImageDimensions(targetWidth, targetHeight)) throw Error('size');
      const canvas = document.createElement('canvas');
      canvas.width = targetWidth; canvas.height = targetHeight;
      const context = canvas.getContext('2d'); if (!context) throw Error('canvas');
      const mime = resize ? 'image/png' : imageMime(format);
      if (mime === 'image/jpeg') { context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height); }
      context.drawImage(image.current, 0, 0, canvas.width, canvas.height);
      const encoded = Promise.withResolvers<Blob>();
      canvas.toBlob(value => value ? encoded.resolve(value) : encoded.reject(Error('encode')), mime, quality / 100);
      const blob = await encoded.promise;
      if (!active.current) return;
      if (blob.type !== mime) throw Error('format');
      const read = Promise.withResolvers<string>();
      const reader = new FileReader();
      reader.onload = () => typeof reader.result === 'string' ? read.resolve(reader.result) : read.reject(Error('image'));
      reader.onerror = () => read.reject(Error('image'));
      reader.readAsDataURL(blob);
      const dataUrl = await read.promise;
      if (!active.current) return;
      if (!isDerivedImageDataUrl(dataUrl)) { setError('L’immagine elaborata supera il limite di 16 MB. Riduci le dimensioni o la qualità.'); return; }
      await onAddImage(dataUrl);
      setMessage('Nuova immagine aggiunta. L’originale non è stato modificato.');
    } catch { setError('Impossibile elaborare o salvare l’immagine. Verifica dimensioni, formato e profilo.'); }
    finally { pending.current = false; setBusy(false); }
  };
  return <div class="clip-preview-image">
    <div class="clip-preview-image__stage">
      {!size.width && !error && <p role="status">Caricamento immagine originale…</p>}
      <img ref={image} src={content} alt="Immagine originale degli appunti" onLoad={event => { const next = { width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight }; setSize(next); setWidth(next.width); setHeight(next.height); }} onError={() => setError('Impossibile caricare l’immagine originale.')} />
    </div>
    <div class="clip-preview-image__sidebar">
    <p class="clip-preview-image__info">{size.width ? `${size.width} × ${size.height} px · ` : ''}{(imageByteSize(content) / 1024).toLocaleString('it', { maximumFractionDigits: 1 })} KB · {(content.match(/^data:image\/([^;,]+)/)?.[1] || 'Immagine').toUpperCase()}</p>
    {ocrText && <section class="clip-preview-ocr"><header><strong>Testo riconosciuto</strong><button type="button" onClick={() => { void navigator.clipboard.writeText(ocrText).then(() => setMessage('Testo riconosciuto copiato.'), () => setError('Impossibile copiare il testo riconosciuto.')); }}><IconCopy size={16} stroke={1.75} />Copia testo</button></header><pre>{ocrText}</pre></section>}
    <fieldset disabled={!size.width || busy}>
      <legend>Ridimensiona</legend>
      <div class="clip-preview__tools">
        <label>Larghezza<input type="number" min={1} max={MAX_IMAGE_DIMENSION} value={width} onInput={event => { const next = Number(event.currentTarget.value); setWidth(next); if (lock && size.width) setHeight(aspectRatioDimensions(next, size.width, size.height, 'width').height); }} /></label>
        <button type="button" aria-label={lock ? 'Sblocca proporzioni' : 'Blocca proporzioni'} aria-pressed={lock} onClick={() => setLock(!lock)}>{lock ? <IconLock size={16} stroke={1.75} /> : <IconLockOpen size={16} stroke={1.75} />}</button>
        <label>Altezza<input type="number" min={1} max={MAX_IMAGE_DIMENSION} value={height} onInput={event => { const next = Number(event.currentTarget.value); setHeight(next); if (lock && size.height) setWidth(aspectRatioDimensions(next, size.width, size.height, 'height').width); }} /></label>
        {[0.5, 0.25].map(scale => <button type="button" key={scale} onClick={() => { try { const next = resizeDimensions(size.width, size.height, scale); setWidth(next.width); setHeight(next.height); setError(''); } catch { setError('Dimensioni da 1 a 16384 px, massimo 32 megapixel.'); } }}>{scale * 100}%</button>)}
        <button type="button" disabled={!valid || busy} onClick={() => void createDerived(true)}>Ridimensiona</button>
      </div>
      {!valid && size.width > 0 && <small role="alert">Dimensioni da 1 a 16384 px, massimo 32 megapixel.</small>}
    </fieldset>
    <fieldset disabled={!size.width || busy}><legend>Converti</legend><div class="clip-preview__tools"><Select aria-label="Formato immagine" value={format} options={['PNG', 'JPEG', 'WebP'].map(value => ({ value, label: value }))} onChange={setFormat} />{format === 'JPEG' && <label>Qualità JPEG<input type="range" min={1} max={100} value={quality} onInput={event => setQuality(Number(event.currentTarget.value))} /><span>{quality}%</span></label>}<button type="button" disabled={!conversionValid || busy} onClick={() => void createDerived(false)}>Converti</button></div>{!conversionValid && size.width > 0 && <small role="alert">Riduci prima le dimensioni: massimo 16384 px per lato e 32 megapixel.</small>}</fieldset>
    <small>Ogni operazione aggiunge una nuova immagine alla cronologia, senza sostituire l’originale.</small>
    {error && <p class="clip-preview__error" role="alert">{error}</p>}{message && <p role="status">{message}</p>}
    </div>
  </div>;
}
