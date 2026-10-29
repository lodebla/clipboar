import { IconArrowLeft, IconBookmark, IconPin, IconArrowsVertical, IconNotes, IconRefresh, IconTrash, IconPlayerPlay, IconCopy, IconExternalLink } from "@tabler/icons-preact";
import { useEffect, useRef, useState } from "preact/hooks";
import browser from "webextension-polyfill";
import { Button, Dialog, Slider, Toggle } from "../../src-bex/ui/controls";
import { useClipboardStore, type ClipboardStore } from "../stores/clipboard";
import { THEME_NAMES, themes, applyTheme, isThemeName, type ThemeName } from "../themes";
import { navigate } from "../router";
import ShortcutRecorder from "../components/ShortcutRecorder";
import CategoryRuleEditor from "../components/CategoryRuleEditor";
import OnboardingTour from "../components/OnboardingTour";
import DesktopPairingCard from "../components/DesktopPairingCard";
import SettingsSelect from "../components/settings/SettingsSelect";
import SettingsSegmented from "../components/settings/SettingsSegmented";
import { useFeedback } from "../composables/useFeedback";
import { openBrowserShortcutSettings } from "../shared/browser-shortcut-settings";
import { createDefaultUserSettings } from "../shared/data-contracts";
import { ONBOARDING_VERSION } from "../shared/onboarding";
import { APP_VERSION } from "../shared/version";
import type { QuickSlotView } from "../shared/quick-armory";
import { QUICK_SLOT_NUMBERS, type QuickSlotNumber } from "../shared/quick-slots";
import type { UserSettings } from "../shared/types";
import { formatAbsoluteDate, formatRelativeTime } from "../shared/history-date";
import "./SettingsPage.css";

const exampleNow = Date.now();
const dateFormatOptions = [
  { label: "Relativa", value: "relative", description: `Esempio: ${formatRelativeTime(exampleNow - 2 * 60_000, exampleNow)}.` },
  { label: "Assoluta", value: "absolute", description: `Esempio: ${formatAbsoluteDate(new Date(2026, 9, 6, 17, 38).getTime())}.` },
];
const armorySizeOptions = [
  { label: "Standard", value: "standard", description: "Mostra tre clip alla volta." },
  { label: "Grande", value: "large", description: "Mostra cinque clip alla volta." },
];
const armoryModeOptions = [
  { label: "Cronologico", value: "chronological", description: "Mostra le clip recenti in ordine cronologico." },
  { label: "Solo assegnate", value: "assigned", description: "Mostra solo le clip assegnate agli slot." },
  { label: "Misto", value: "mixed", description: "Alterna gli slot assegnati e le clip recenti." },
];
const densityOptions = [
  { label: "Compatta", value: "compact", description: "Mostra solo le informazioni essenziali." },
  { label: "Dettagliata", value: "detailed", description: "Include anteprime e dettagli aggiuntivi." },
  { label: "Schede", value: "cards", description: "Anteprime grandi e informazioni organizzate." },
];
const multiPasteSeparatorOptions = [{ label: "A capo", value: "newline" }, { label: "Spazio", value: "space" }, { label: "Nessuno", value: "none" }];
const tooltipToggleOptions = [
  { key: "tooltipShowIcon", label: "Mostra l’icona nei campi di testo" },
  { key: "tooltipOpenOnFocus", label: "Apri il Tooltip quando un campo di testo riceve il focus" },
] as const;
const tooltipOptions = [
  { label: "Sopra il campo", value: "above-input", description: "Mostra il Tooltip sopra il campo selezionato." },
  { label: "Sotto il campo", value: "below-input", description: "Mostra il Tooltip sotto il campo selezionato." },
  { label: "Angolo in alto a sinistra", value: "top-left", description: "Fissa il Tooltip nell'angolo in alto a sinistra." },
  { label: "Angolo in alto a destra", value: "top-right", description: "Fissa il Tooltip nell'angolo in alto a destra." },
  { label: "Angolo in basso a sinistra", value: "bottom-left", description: "Fissa il Tooltip nell'angolo in basso a sinistra." },
  { label: "Angolo in basso a destra", value: "bottom-right", description: "Fissa il Tooltip nell'angolo in basso a destra." },
  { label: "Centro dello schermo", value: "center", description: "Centra il Tooltip sullo schermo." },
];
const shortcutLabels: Record<string, string> = { _execute_action: "Apri la finestra popup", "toggle-tooltip": "Apri/chiudi Tooltip", "toggle-armory": "Apri/chiudi Quick Armory" };
const previewColors = ["--cb-primary", "--cb-secondary", "--cb-accent"] as const;
const typeLabels: Record<string, string> = { text: "Testo", link: "Link", code: "Codice", image: "Immagine", file: "File" };
function formatHistoryItemSummary(type: string, preview: string) {
  const label = typeLabels[type] ?? type;
  if (type === "image") return label;
  const normalized = preview.replace(/\s+/g, " ").trim();
  return normalized ? `${label}: ${normalized.length > 120 ? `${normalized.slice(0, 119)}…` : normalized}` : label;
}
interface Replacement { slot: QuickSlotNumber | null; itemId: string | null; occupant: QuickSlotView | null }
export interface SettingsPageProps { store?: ClipboardStore }

export default function SettingsPage({ store: injectedStore }: SettingsPageProps) {
  const store = useClipboardStore(injectedStore);
  const settings = store.settings;
  const feedback = useFeedback();
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [shortcutList, setShortcutList] = useState<Array<{ name: string; label: string; key: string }>>([]);
  const [previewPinned, setPreviewPinned] = useState(true);
  const [previewOpen, setPreviewOpen] = useState(true);
  const [replacement, setReplacement] = useState<Replacement>({ slot: null, itemId: null, occupant: null });
  const replacementRef = useRef(replacement);
  replacementRef.current = replacement;
  const [mutationPending, setMutationPending] = useState(false);
  const pendingRef = useRef(false);
  const generation = useRef(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>();
  const clearing = useRef(false);
  const isFirefox = navigator.userAgent.includes("Firefox");

  useEffect(() => {
    let active = true;
    void (async () => {
      await store.loadSettings();
      try {
        const commands = await browser.commands.getAll();
        if (active) setShortcutList(commands.flatMap(command => {
          if (!command.name || /^paste-item-[1-9]$/.test(command.name)) return [];
          return [{ name: command.name, label: shortcutLabels[command.name] || command.description || command.name, key: command.shortcut || "Non assegnata" }];
        }));
      } catch {
        if (active) setShortcutList([
          { name: "_execute_action", label: "Apri la finestra popup", key: "Ctrl+Shift+Y" },
          { name: "toggle-tooltip", label: "Apri/chiudi Tooltip", key: "Ctrl+Shift+V" },
          { name: "toggle-armory", label: "Apri/chiudi Quick Armory", key: "Ctrl+Shift+K" },
        ]);
      }
      if (active) await Promise.allSettled([store.reloadHistorySnapshot(), store.loadQuickSlots()]);
    })();
    return () => { active = false; generation.current += 1; clearTimeout(saveTimer.current); };
  }, [store]);

  async function saveSettingsWithFeedback() {
    if (await store.saveSettings()) {
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => feedback.success({ message: "Impostazioni salvate", position: "top", timeout: 1200 }), 450);
    } else feedback.error({ message: "Impossibile salvare le impostazioni.", position: "top", timeout: 0, actions: [{ label: "Riprova", color: "primary", handler: () => void saveSettingsWithFeedback() }] });
  }
  function change<K extends keyof UserSettings>(key: K, value: UserSettings[K], save = true) {
    store.updateSettings({ [key]: value });
    if (save) void saveSettingsWithFeedback();
  }
  function selectTheme(name: ThemeName) { change("themeName", name, false); applyTheme(name); void saveSettingsWithFeedback(); }
  function themeKeydown(event: KeyboardEvent) {
    const current = (event.target as HTMLElement).closest<HTMLElement>("[data-theme-name]");
    if (!current) return;
    const index = THEME_NAMES.indexOf(current.dataset.themeName as ThemeName);
    let target: number;
    if (["ArrowRight", "ArrowDown"].includes(event.key)) target = index + 1;
    else if (["ArrowLeft", "ArrowUp"].includes(event.key)) target = index - 1;
    else if (event.key === "Home") target = 0;
    else if (event.key === "End") target = THEME_NAMES.length - 1;
    else return;
    event.preventDefault();
    const next = THEME_NAMES[(target + THEME_NAMES.length) % THEME_NAMES.length];
    selectTheme(next);
    current.parentElement?.parentElement?.querySelector<HTMLElement>(`[data-theme-name="${next}"]`)?.focus();
  }
  function onShortcutUpdate(name: string, shortcut: string) {
    if (isFirefox) return;
    if (typeof chrome !== "undefined" && chrome.commands?.update) chrome.commands.update({ name, shortcut }, () => {
      if (chrome.runtime.lastError) feedback.error({ message: `Impossibile aggiornare la scorciatoia: ${chrome.runtime.lastError.message}`, position: "top", timeout: 3000 });
      else {
        feedback.success({ message: "Scorciatoia aggiornata. Le modifiche potrebbero essere applicate dopo aver ricaricato l'estensione.", position: "top", timeout: 3000 });
        setShortcutList(entries => entries.map(entry => entry.name === name ? { ...entry, key: shortcut } : entry));
      }
    });
    else feedback.warning({ message: "Per personalizzare le scorciatoie serve Chrome 108 o successivo. Aggiornale in chrome://extensions/shortcuts.", position: "top", timeout: 5000 });
  }
  const occupant = (slot: QuickSlotNumber) => store.quickSlots.find(entry => entry.slot === slot);
  function updateReplacement(value: Replacement) {
    generation.current += 1;
    replacementRef.current = value;
    setReplacement(value);
    pendingRef.current = false;
    setMutationPending(false);
  }
  function closeReplacement() { updateReplacement({ slot: null, itemId: null, occupant: null }); }
  async function assignSlot(replace: boolean) {
    const { slot, itemId, occupant: conflict } = replacementRef.current;
    if (!slot || !itemId || pendingRef.current || (replace ? !conflict : conflict)) return;
    const request = ++generation.current;
    pendingRef.current = true;
    setMutationPending(true);
    try {
      const response = await store.assignQuickSlot(slot, itemId, replace);
      if (request !== generation.current) return;
      if (!response.success) {
        if (!replace && response.error === "Quick slot is occupied" && response.occupant) {
          const next = { slot, itemId, occupant: response.occupant };
          replacementRef.current = next;
          setReplacement(next);
        } else feedback.error({ message: response.error || "Impossibile sostituire lo slot Quick Armory", position: "top", timeout: 3000 });
      } else {
        feedback.success({ message: `Slot ${slot} aggiornato`, position: "top", timeout: 2000 });
        closeReplacement();
      }
    } catch {
      if (request === generation.current) feedback.error({ message: "Impossibile sostituire lo slot Quick Armory", position: "top", timeout: 3000 });
    } finally {
      if (request === generation.current) { pendingRef.current = false; setMutationPending(false); }
    }
  }
  async function clearSlot(slot: QuickSlotNumber) {
    if (pendingRef.current) return;
    const request = ++generation.current;
    pendingRef.current = true;
    setMutationPending(true);
    try {
      const response = await store.removeQuickSlot(slot);
      if (request !== generation.current) return;
      if (response.success) feedback.success({ message: `Slot ${slot} cancellato`, position: "top", timeout: 2000 });
      else feedback.error({ message: response.error || "Impossibile cancellare lo slot Quick Armory", position: "top", timeout: 3000 });
    } catch {
      if (request === generation.current) feedback.error({ message: "Impossibile cancellare lo slot Quick Armory", position: "top", timeout: 3000 });
    } finally {
      if (request === generation.current) { pendingRef.current = false; setMutationPending(false); }
    }
  }
  async function clearAll() {
    setConfirmClear(false);
    if (clearing.current) return;
    clearing.current = true;
    const previous = store.items;
    store.items = [];
    try { await store.saveToStorage(); feedback.success({ message: "Cronologia eliminata", timeout: 1600 }); }
    catch { store.items = previous; feedback.error({ message: "Impossibile eliminare la cronologia. Riprova.", timeout: 5000 }); }
    finally { clearing.current = false; }
  }
  async function copyShortcutUrl() {
    try { await navigator.clipboard.writeText("chrome://extensions/shortcuts"); feedback.success({ message: "Indirizzo copiato." }); }
    catch { feedback.error({ message: "Impossibile copiare l'indirizzo." }); }
  }
  async function openShortcutSettings() {
    if (await openBrowserShortcutSettings(browser) === "unsupported") feedback.warning({ message: "Apri il gestore componenti aggiuntivi di Firefox e scegli «Gestisci scorciatoie dell’estensione» per configurarle.", position: "top", timeout: 7000 });
  }
  const theme = themes[isThemeName(settings.themeName) ? settings.themeName : THEME_NAMES[0]];
  const occupiedId = replacement.slot ? occupant(replacement.slot)?.item.id : undefined;
  const replacementOptions = store.items.filter(item => item.id !== occupiedId).map(item => ({ value: item.id, label: formatHistoryItemSummary(item.type, item.content) }));
  const previewStyle = { "--preview-bg": theme["--cb-bg"], "--preview-surface": theme["--cb-surface"], "--preview-primary": theme["--cb-primary"], "--preview-text": theme["--cb-text"], "--preview-muted": theme["--cb-text-muted"], "--preview-border": theme["--cb-border"] };

  return <main class="settings-page">
    <header class="settings-header"><Button aria-label="Torna alla cronologia" onClick={() => navigate("/")}><IconArrowLeft size={19} stroke={1.75} /></Button><strong>Impostazioni</strong></header>
    <div class="settings-page__body">
      <div class="section-label">Aspetto</div>
      <section class="settings-card">
        <div class="settings-section">
          <div id="theme-group-label" class="settings-caption">Tema</div>
          <div class="theme-grid" role="radiogroup" aria-labelledby="theme-group-label" onKeyDown={themeKeydown}>
            {THEME_NAMES.map(name => <div key={name}><button type="button" role="radio" class={`theme-swatch${settings.themeName === name ? " active" : ""}`} aria-checked={settings.themeName === name} tabIndex={(isThemeName(settings.themeName) ? settings.themeName : THEME_NAMES[0]) === name ? 0 : -1} data-theme-name={name} style={{ borderRadius: themes[name]["--cb-radius-lg"], "--swatch-accent": themes[name]["--cb-primary"], "--swatch-glow": themes[name]["--cb-glow"] }} onClick={() => selectTheme(name)}>
              <span class="swatch-preview" style={{ background: themes[name]["--cb-bg"] }}>{previewColors.map(color => <span key={color} class="swatch-bar" style={{ background: themes[name][color] }} />)}</span>
              <span class="swatch-label" style={{ fontFamily: themes[name]["--cb-font-display"], textTransform: themes[name]["--cb-label-transform"] as "uppercase", letterSpacing: themes[name]["--cb-label-tracking"] }}>{themes[name].label}</span>
            </button></div>)}
          </div>
        </div>
        <div class="settings-section"><div class="settings-caption">Anteprima</div><div class="preview-card" style={{ background: theme["--cb-surface"], borderColor: theme["--cb-border"] }}><div class="preview-header" style={{ color: theme["--cb-text"] }}>Scheda di esempio</div><div class="preview-text" style={{ color: theme["--cb-text-muted"] }}>Ecco come apparirà il contenuto.</div><div class="preview-colors">{previewColors.map(color => <span class="color-dot" key={color} style={{ background: theme[color] }} />)}</div></div></div>
      </section>
      <div class="section-label">Tooltip</div>
      <section class="settings-card">
        <div class="settings-section">
          {tooltipToggleOptions.map(option => <Toggle key={option.key} className="settings-toggle" checked={settings[option.key]} label={option.label} onChange={value => change(option.key, value)} />)}
          <Toggle className="settings-toggle" checked={settings.snippetsEnabled} label="Espandi le clip con tag" data-testid="snippets-enabled" onChange={value => change("snippetsEnabled", value)} />
          <p class="settings-help">Scrivi ::tag in un campo della pagina e premi Spazio, Tab o Invio per inserire il testo della clip. Disponibile solo nel browser.</p>
          <SettingsSelect modelValue={settings.tooltipPosition} options={tooltipOptions} label="Posizione del Tooltip" onChange={value => change("tooltipPosition", value as UserSettings["tooltipPosition"])} />
          <SettingsSegmented modelValue={settings.tooltipDensity} options={densityOptions} label="Densità Tooltip" onChange={value => change("tooltipDensity", value as UserSettings["tooltipDensity"])} />
        </div>
        <div class="settings-section"><div class="settings-caption">Anteprima del Tooltip</div><div class={`tooltip-preview preview-position-${settings.tooltipPosition}${settings.tooltipDensity === "compact" ? " compact" : ""}`} style={previewStyle}><div class="tooltip-preview__shell"><div class="tooltip-preview-header"><span>Cronologia appunti</span><div class="settings-actions"><Button aria-label="Fissa o rimuovi il fissaggio dell’anteprima" onClick={() => setPreviewPinned(!previewPinned)}><IconPin size={16} stroke={1.75} /></Button><Button aria-label="Mostra o nascondi il contenuto dell’anteprima" onClick={() => setPreviewOpen(!previewOpen)}><IconArrowsVertical size={16} stroke={1.75} /></Button></div></div>{previewOpen && <div class="tooltip-preview-body"><div class="tooltip-preview-search">Cerca negli appunti</div><div class={`tooltip-preview-item${previewPinned ? " pinned" : ""}`}><IconNotes size={16} stroke={1.75} /><div><div class="preview-item-title">Nota di progetto · docs.local</div><div class="preview-item-copy">Anteprima compatta di una clip nel Tooltip</div></div>{previewPinned && <IconPin size={16} stroke={1.75} />}</div></div>}</div></div></div>
      </section>
      <div class="section-label">Finestra popup</div>
      <section class="settings-card settings-section"><SettingsSegmented modelValue={settings.popupDensity} options={densityOptions} label="Densità finestra popup" onChange={value => change("popupDensity", value as UserSettings["popupDensity"])} /><SettingsSegmented modelValue={settings.multiPasteSeparator} options={multiPasteSeparatorOptions} label="Separatore incolla multiplo" onChange={value => change("multiPasteSeparator", value as UserSettings["multiPasteSeparator"])} /></section>
      <div class="section-label">Categorie personalizzate</div><section class="settings-card"><CategoryRuleEditor modelValue={settings.categoryRules} onChange={value => change("categoryRules", value)} /></section>
      <div class="section-label">Cronologia</div>
      <section class="settings-card">
        <div class="settings-section">
          <SettingsSegmented modelValue={settings.dateFormat} options={dateFormatOptions} label="Formato data" data-testid="date-format" onChange={value => change("dateFormat", value as UserSettings["dateFormat"])} />
          <Toggle className="settings-toggle" checked={settings.showAbsoluteDateInDetail} label="Mostra anche la data assoluta nella vista dettagliata" data-testid="show-absolute-date-in-detail" disabled={settings.dateFormat === "absolute"} onChange={value => change("showAbsoluteDateInDetail", value)} />
          <Toggle className="settings-toggle" checked={settings.linkPreviews} label="Anteprime dei link" data-testid="link-previews" onChange={value => change("linkPreviews", value)} />
          <p class="settings-help" data-testid="link-previews-help">Le anteprime dei link alla pagina che stai visitando vengono salvate subito con la clip, senza altre richieste. Attiva questa opzione per scaricarle anche per gli altri link: l’estensione contatta il sito collegato una volta e salva il risultato.</p>
          <Toggle className="settings-toggle" checked={settings.ocrEnabled} label="Riconosci il testo nelle immagini" data-testid="ocr-enabled" onChange={value => change("ocrEnabled", value)} />
          <p class="settings-help" data-testid="ocr-help">Riconoscimento italiano e inglese nelle nuove immagini copiate, senza servizi esterni. Il testo resta sul dispositivo e si sincronizza solo con i tuoi dispositivi associati.</p>
          <Toggle className="settings-toggle" checked={settings.colorCategory} label="Categoria Colori" data-testid="color-category" onChange={value => change("colorCategory", value)} />
          <p class="settings-help">Mostra la scheda Colori, i campioni colore e la categoria in Quick Armory per le clip con valori HEX, RGB e HSL. Le clip restano anche in Testo.</p>
          <hr /><div class="settings-caption">Limite cronologia: {settings.historyLimit === 0 ? "Nessun limite" : settings.historyLimit}</div><p class="settings-help">Il limite si applica solo agli elementi non fissati. Imposta 0 per conservare tutta la cronologia.</p>
          <Slider value={settings.historyLimit} min={0} max={500} step={10} aria-label="Limite cronologia" onValueChange={value => change("historyLimit", value, false)} onCommit={() => void saveSettingsWithFeedback()} />
        </div>
        <div class="settings-section"><div class="settings-caption">Elimina automaticamente dopo: {settings.retentionDays === 0 ? "Mai" : `${settings.retentionDays} giorni`}</div><p class="settings-help">La conservazione automatica ignora gli elementi fissati. Imposta 0 per disattivare l'eliminazione automatica.</p><Slider value={settings.retentionDays} min={0} max={90} step={1} aria-label="Conservazione automatica" onValueChange={value => change("retentionDays", value, false)} onCommit={() => void saveSettingsWithFeedback()} /></div>
        <div class="settings-section settings-actions"><Button variant="outline" onClick={() => setConfirmReset(true)}><IconRefresh size={17} stroke={1.75} />Ripristina impostazioni predefinite</Button><Button variant="danger" onClick={() => setConfirmClear(true)}><IconTrash size={17} stroke={1.75} />Elimina tutti i dati</Button></div>
      </section>
      <div class="section-label">Quick Armory</div><section class="settings-card">
        <div class="settings-section"><SettingsSelect modelValue={settings.armoryMode} options={armoryModeOptions} label="Ordine delle clip" ariaLabel="Modalità Quick Armory" data-testid="quick-clips-mode" onChange={value => change("armoryMode", value as UserSettings["armoryMode"])} /><SettingsSegmented modelValue={settings.armorySize} options={armorySizeOptions} label="Dimensione" ariaLabel="Dimensione Quick Armory" data-testid="armory-size" onChange={value => change("armorySize", value as UserSettings["armorySize"])} /><div class="settings-caption">Clip cronologiche: {settings.armoryHistoryLimit}</div><p class="settings-help">Limita da 1 a 20 le clip più recenti disponibili nel Quick Armory.</p><Slider value={settings.armoryHistoryLimit} min={1} max={20} step={1} aria-label="Limite cronologia Quick Armory" data-testid="quick-clips-history-limit" onValueChange={value => change("armoryHistoryLimit", value, false)} onCommit={() => void saveSettingsWithFeedback()} /></div>
        <div class="settings-section"><div class="settings-section__heading"><span class="settings-caption">Slot rapidi 1–9</span><span class="quick-clips-slot-count">{store.quickSlots.length}/9</span></div><div class="quick-clips-slot-grid" aria-label="Slot Quick Armory">{QUICK_SLOT_NUMBERS.map(slot => { const clip = occupant(slot); return <article key={slot} class={`quick-clips-slot${clip ? " quick-clips-slot--occupied" : ""}`}><div class="quick-clips-slot__header"><span>Slot {slot}</span>{clip && <IconBookmark size={16} stroke={1.75} />}</div>{clip ? <><p class="quick-clips-slot__summary">{formatHistoryItemSummary(clip.item.type, clip.item.preview)}</p><div class="quick-clips-slot__actions"><Button aria-label={`Sostituisci slot ${slot}`} disabled={mutationPending} onClick={() => updateReplacement({ slot, itemId: null, occupant: null })}>Sostituisci</Button><Button aria-label={`Cancella slot ${slot}`} disabled={mutationPending} onClick={() => void clearSlot(slot)}>Cancella</Button></div></> : <p class="quick-clips-slot__empty">Libero</p>}</article>; })}</div></div>
      </section>
      <div class="section-label">Scorciatoie</div><section class="settings-card settings-section"><Button variant="outline" onClick={() => setShowOnboarding(true)}><IconPlayerPlay size={17} stroke={1.75} />Rivedi introduzione</Button><hr />{isFirefox && <p class="settings-help">Firefox gestisce le scorciatoie. Per configurarle, apri le impostazioni delle estensioni del browser.</p>}<ShortcutRecorder shortcuts={shortcutList} readonly={isFirefox} onUpdate={onShortcutUpdate} /><p class="settings-help">Incolla rapido 1–9 usa gli slot Quick Armory assegnati oppure gli ultimi elementi copiati, senza priorità ai preferiti. Gli slot vuoti non eseguono azioni. Configura le nove scorciatoie in {isFirefox ? "Gestisci scorciatoie dell’estensione" : "chrome://extensions/shortcuts"}.</p>{isFirefox ? <Button onClick={() => void openShortcutSettings()}><IconExternalLink size={17} stroke={1.75} />Apri il gestore componenti aggiuntivi di Firefox</Button> : <Button onClick={() => void copyShortcutUrl()}><IconCopy size={17} stroke={1.75} />Copia indirizzo scorciatoie</Button>}</section>
      <DesktopPairingCard />
      <div class="section-label">Informazioni</div><section class="settings-card settings-section"><div class="settings-section__heading"><span class="settings-caption">Versione</span><span>{APP_VERSION}</span></div><hr /><div class="settings-section__heading"><span class="settings-caption">Codice sorgente</span><a class="link" href="https://github.com/lodebla/clipboar" onClick={event => { event.preventDefault(); void browser.tabs.create({ url: event.currentTarget.href }); }}>GitHub</a></div><hr /><div class="settings-section__heading"><span class="settings-caption">Segnala un problema</span><a class="link" href="https://github.com/lodebla/clipboar/issues" onClick={event => { event.preventDefault(); void browser.tabs.create({ url: event.currentTarget.href }); }}>Invia</a></div></section>
    </div>
    <Dialog open={confirmClear} onClose={() => setConfirmClear(false)} persistent title="Elimina tutti i dati"><p>L’intera cronologia degli appunti verrà eliminata definitivamente. Questa azione non può essere annullata.</p><div class="cb-dialog__actions"><Button onClick={() => setConfirmClear(false)}>Annulla</Button><Button variant="danger" onClick={() => void clearAll()}>Elimina</Button></div></Dialog>
    <Dialog open={confirmReset} onClose={() => setConfirmReset(false)} persistent title="Ripristina impostazioni"><p>Ripristina tema, tooltip, regole, limiti e preferenze. La cronologia salvata non viene eliminata.</p><div class="cb-dialog__actions"><Button onClick={() => setConfirmReset(false)}>Annulla</Button><Button variant="primary" onClick={() => { setConfirmReset(false); store.updateSettings(createDefaultUserSettings()); applyTheme(store.settings.themeName); void saveSettingsWithFeedback(); }}>Ripristina</Button></div></Dialog>
    <Dialog open={replacement.slot !== null} onClose={closeReplacement} title={`Assegna clip allo slot ${replacement.slot}`} className="quick-clips-replacement-dialog"><p class="settings-help">Scegli una clip dalla cronologia. Prima verifichiamo l'associazione; una sostituzione richiede una conferma separata.</p><SettingsSelect modelValue={replacement.itemId} options={replacementOptions} label="Clip sostitutiva" ariaLabel="Clip sostitutiva" disabled={mutationPending || replacementOptions.length === 0} onChange={itemId => updateReplacement({ ...replacementRef.current, itemId, occupant: null })} />{replacementOptions.length === 0 && <p class="settings-help">Non ci sono altre clip disponibili nella cronologia caricata.</p>}{replacement.occupant && <div class="quick-clips-replacement-conflict" role="status">Lo slot {replacement.slot} è occupato da <strong>{formatHistoryItemSummary(replacement.occupant.item.type, replacement.occupant.item.preview)}</strong>. Conferma la sostituzione per continuare.</div>}<div class="cb-dialog__actions"><Button onClick={closeReplacement}>Annulla</Button>{replacement.occupant ? <Button variant="primary" loading={mutationPending} onClick={() => void assignSlot(true)}>Conferma sostituzione</Button> : <Button variant="primary" disabled={!replacement.itemId || mutationPending} loading={mutationPending} onClick={() => void assignSlot(false)}>Assegna allo slot</Button>}</div></Dialog>
    <OnboardingTour modelValue={showOnboarding} onChange={setShowOnboarding} onComplete={() => { change("onboardingVersion", ONBOARDING_VERSION); }} />
  </main>;
}
