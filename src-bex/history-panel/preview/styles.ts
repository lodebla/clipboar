export const PREVIEW_STYLES = `
.history-panel { position: relative; }
.clip-preview-layer { position: fixed; inset: 0; z-index: 1000000; display: grid; place-items: center; background: rgba(var(--cb-shadow-rgb), .55); font-family: var(--cb-font-body); font-size: var(--cb-font-md); opacity: 1; transition: opacity var(--cb-motion-base) var(--cb-ease-out); }
.clip-preview-layer .clip-preview { position: relative; inset: auto; width: min(960px, 92vw); height: min(760px, 86vh); border: 1px solid var(--cb-border); border-radius: var(--cb-radius-lg); box-shadow: var(--cb-shadow-lg); }
@starting-style { .clip-preview-layer { opacity: 0; } }
.clip-preview { position: absolute; inset: 0; z-index: 30; display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--cb-bg); color: var(--cb-text); border-radius: inherit; outline: none; animation: clip-preview-open var(--cb-motion-base) var(--cb-ease-out) both; overflow: hidden; }
.clip-preview, .clip-preview *, .clip-preview *::before, .clip-preview *::after { box-sizing: border-box; }
@keyframes clip-preview-open { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
.clip-preview button { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 32px; padding: 5px 9px; color: var(--cb-text); background: var(--cb-surface); border: 1px solid var(--cb-border); border-radius: var(--cb-radius-sm); font: inherit; font-size: var(--cb-font-sm); cursor: pointer; }
.clip-preview button:hover:not(:disabled) { background: var(--cb-elevated); }
.clip-preview button:disabled { opacity: .5; cursor: default; }
.clip-preview button.is-primary { background: var(--cb-primary); color: var(--cb-on-primary); border-color: var(--cb-primary); }
.clip-preview button:focus-visible, .clip-preview input:focus-visible, .clip-preview textarea:focus-visible { outline: 2px solid var(--cb-primary); outline-offset: 2px; }
.clip-preview button.clip-preview__close { width: 32px; height: 32px; min-height: 32px; padding: 0; border: none; background: none; color: var(--cb-text-muted); }
.clip-preview button.clip-preview__close:hover:not(:disabled) { color: var(--cb-primary); background: var(--cb-elevated); }
.clip-preview__header { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; padding: 12px 16px; border-bottom: 1px solid var(--cb-border); flex: none; }
.clip-preview__heading { display: flex; align-items: center; gap: 10px; }
.clip-preview__heading strong { font-size: var(--cb-font-lg); }
.clip-preview__metadata { grid-column: 1 / -1; display: flex; gap: 12px; justify-content: space-between; color: var(--cb-text-muted); font-size: var(--cb-font-sm); min-width: 0; }
.clip-preview__source { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; white-space: nowrap; }
.clip-preview__source--fallback { color: var(--cb-text-muted); }
.clip-preview__source svg { flex: none; }
.clip-preview__source img { flex: none; object-fit: contain; }
.clip-preview__context { color: var(--cb-text-muted); font-size: var(--cb-font-xs); overflow: hidden; text-overflow: ellipsis; }
.clip-preview__body { flex: 1; min-height: 0; overflow: auto; padding: 16px; }
.clip-preview__body.is-text { display: flex; flex-direction: column; gap: 10px; overflow: hidden; }
.clip-preview__editor { display: block; width: 100%; flex: 1; min-height: 0; resize: none; padding: 12px; color: var(--cb-text); background: var(--cb-surface); border: 1px solid var(--cb-border); border-radius: var(--cb-radius-md); font: inherit; font-size: var(--cb-font-md); line-height: 1.6; }
.clip-preview__editor.is-code { font-family: var(--cb-font-mono); white-space: pre; }
.clip-preview__tools { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 10px 0; }
.clip-preview__actions { flex: none; display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 12px; border-top: 1px solid var(--cb-border); background: var(--cb-bg); }
.clip-preview__hint { display: inline-flex; align-items: center; gap: 4px; margin-left: auto; font-size: var(--cb-font-xs); color: var(--cb-text-muted); }
.clip-preview__hint kbd { padding: 2px 5px; border: 1px solid var(--cb-border); border-radius: var(--cb-radius-sm); background: var(--cb-surface); font-family: var(--cb-font-body); font-size: inherit; }
.clip-preview__toolbar { flex: none; display: flex; align-items: flex-start; flex-wrap: wrap; gap: 8px 16px; }
.clip-preview__toolbar .clip-preview__tools { margin: 0; }
.clip-preview__body, .clip-preview-code, .clip-preview__editor, .clip-preview-image__sidebar { scrollbar-width: thin; scrollbar-color: var(--cb-border) transparent; }
.clip-preview__body::-webkit-scrollbar, .clip-preview-code::-webkit-scrollbar, .clip-preview__editor::-webkit-scrollbar, .clip-preview-image__sidebar::-webkit-scrollbar { width: 8px; height: 8px; }
.clip-preview__body::-webkit-scrollbar-thumb, .clip-preview-code::-webkit-scrollbar-thumb, .clip-preview__editor::-webkit-scrollbar-thumb, .clip-preview-image__sidebar::-webkit-scrollbar-thumb { background: var(--cb-border); border-radius: 999px; }
.clip-preview__body::-webkit-scrollbar-track, .clip-preview-code::-webkit-scrollbar-track, .clip-preview__editor::-webkit-scrollbar-track, .clip-preview-image__sidebar::-webkit-scrollbar-track { background: transparent; }
.clip-preview__error { color: var(--cb-danger); font-size: var(--cb-font-sm); }
.clip-preview__discard { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px; background: var(--cb-surface); border-top: 1px solid var(--cb-border); font-size: var(--cb-font-sm); }
.clip-preview-tag { flex: 1; min-width: 220px; }
.clip-preview-tag label { display: inline-block; margin-bottom: 4px; font-size: var(--cb-font-xs); font-weight: 600; }
.clip-preview-tag__field { display: flex; gap: 6px; align-items: center; }
.clip-preview input { padding: 7px 8px; min-width: 0; color: var(--cb-text); background: var(--cb-surface); border: 1px solid var(--cb-border); border-radius: var(--cb-radius-sm); font: inherit; }
.clip-preview-tag input { flex: 1; width: 80px; }
.clip-preview small { display: block; margin-top: 6px; color: var(--cb-text-muted); font-size: var(--cb-font-xs); line-height: 1.5; }
.clip-preview-code { flex: 1; min-height: 0; margin: 0; padding: 12px 0; overflow: auto; background: var(--cb-surface); border: 1px solid var(--cb-border); border-radius: var(--cb-radius-md); font-family: var(--cb-font-mono); font-size: var(--cb-font-sm); line-height: 1.7; }
.clip-preview-code__line { display: flex; min-height: 1.7em; }
.clip-preview-code__number { flex: none; width: 38px; padding-right: 10px; text-align: right; color: var(--cb-text-muted); user-select: none; }
.clip-preview-code code { display: block; padding-right: 12px; }
.clip-preview-token--keyword, .clip-preview-token--number { color: var(--cb-primary); }
.clip-preview-token--keyword { font-weight: 600; }
.clip-preview-token--string { color: var(--cb-success); }
.clip-preview-token--comment { color: var(--cb-text-muted); font-style: italic; }
.clip-preview-image { display: grid; grid-template-columns: minmax(0, 1fr) minmax(270px, 330px); gap: 16px; height: 100%; min-height: 0; }
.clip-preview-image__sidebar { min-height: 0; overflow: auto; padding-right: 4px; }
.clip-preview-image__stage { display: grid; place-items: center; min-height: 160px; min-width: 0; background-color: var(--cb-elevated); background-image: none; border: 1px solid var(--cb-border); border-radius: var(--cb-radius-md); overflow: hidden; }
.clip-preview-image__stage img { display: block; width: auto; height: auto; min-height: 0; max-width: 100%; max-height: 100%; object-fit: contain; background-color: var(--cb-surface); background-image: conic-gradient(var(--cb-border) 25%, transparent 0 50%, var(--cb-border) 0 75%, transparent 0); background-size: 20px 20px; }
.clip-preview-image__info { color: var(--cb-text-muted); font-size: var(--cb-font-sm); }
.clip-preview-image fieldset { margin: 12px 0; padding: 4px 10px; border: 1px solid var(--cb-border); border-radius: var(--cb-radius-md); min-width: 0; }
.clip-preview-image legend { padding: 0 5px; font-size: var(--cb-font-sm); font-weight: 600; }
.clip-preview-image label { display: flex; align-items: center; gap: 6px; font-size: var(--cb-font-sm); }
.clip-preview-image input[type=number] { width: 76px; }
.clip-preview-ocr { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--cb-border); }
.clip-preview-ocr header { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.clip-preview-ocr pre, .clip-preview-files pre { font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
.clip-preview-files article { padding: 10px 0; border-bottom: 1px solid var(--cb-border); }
.clip-preview-files p { overflow-wrap: anywhere; }
@media (max-width: 699px) { .clip-preview-image { grid-template-columns: 1fr; height: auto; } .clip-preview-image__stage { height: 240px; } .clip-preview-image__sidebar { overflow: visible; } .clip-preview__body { padding: 12px; } .clip-preview__hint { width: 100%; margin-left: 0; } }
@media (prefers-reduced-motion: reduce) { .clip-preview, .clip-preview-layer { animation: none; transition: none; } }
`;
