import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsPage, { type SettingsPageProps } from "../../../src/pages/SettingsPage";
import { createClipboardStore, type ClipboardStore, type QuickSlotResponse } from "../../../src/stores/clipboard";
import { createDefaultUserSettings } from "../../../src/shared/data-contracts";
import type { ClipboardItem } from "../../../src/shared/types";
import type { QuickSlotView } from "../../../src/shared/quick-armory";
import { click, fire, input, listboxFor, query, queryAll, renderComponent, settle, text } from "../preact-dom";

const mocks = vi.hoisted(() => ({ getAll: vi.fn() }));
vi.mock("webextension-polyfill", () => ({ default: { commands: { getAll: mocks.getAll } } }));
vi.mock("../../../src/composables/useFeedback", () => ({
  useFeedback: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));
vi.mock("../../../src/components/CategoryRuleEditor", () => ({ default: () => null }));
vi.mock("../../../src/components/OnboardingTour", () => ({ default: () => null }));
vi.mock("../../../src/components/DesktopPairingCard", () => ({ default: () => null }));

let stores: ClipboardStore[] = [];

function clip(id: string): ClipboardItem {
  return { id, timestamp: 1, type: "text", content: `${id} safe summary`, isPinned: false, source: "extension" };
}

function quickSlotView(slot: number, id: string, preview = `${id} safe summary`): QuickSlotView {
  return {
    slot: slot as QuickSlotView["slot"],
    item: { id, timestamp: 1, type: "text", preview, isPinned: true, slot: slot as QuickSlotView["slot"] },
  };
}

function renderSettings(items = [clip("replacement"), clip("occupied")]) {
  const store = createClipboardStore();
  stores.push(store);
  store.settings = createDefaultUserSettings();
  store.items = items;
  store.quickSlots = [quickSlotView(1, "occupied")];
  vi.spyOn(store, "loadQuickSlots").mockResolvedValue(store.quickSlots);
  vi.spyOn(store, "reloadHistorySnapshot").mockResolvedValue();
  vi.spyOn(store, "saveSettings").mockResolvedValue(true);
  vi.spyOn(store, "removeQuickSlot").mockResolvedValue({ success: true, slots: [] });
  vi.spyOn(store, "assignQuickSlot").mockResolvedValue({ success: true, slots: [] });
  return { ...renderComponent<SettingsPageProps>(SettingsPage, { store }), store };
}

function buttonWithText(container: HTMLElement, label: string) {
  const button = queryAll(container, "button").find(candidate => text(candidate) === label);
  if (!button) throw new Error(`Button not found: ${label}`);
  return button;
}

function segmentedControl(container: HTMLElement, label: string) {
  const control = queryAll(container, ".settings-segmented").find(candidate => text(query(candidate, ".settings-control__label")) === label);
  if (!control) throw new Error(`Segmented control not found: ${label}`);
  return control;
}

async function chooseFirstUnselectedOption(container: HTMLElement, triggerLabel: string) {
  const trigger = query(container, `[aria-label="${triggerLabel}"]`);
  await click(trigger);
  const option = queryAll(listboxFor(trigger), '[role="option"]').find(candidate => candidate.getAttribute("aria-selected") !== "true");
  if (!option) throw new Error(`Unselected option not found for: ${triggerLabel}`);
  await click(option);
}

beforeEach(() => {
  mocks.getAll.mockResolvedValue([
    { name: "_execute_action", shortcut: "Ctrl+Shift+Y" },
    { name: "toggle-tooltip", shortcut: "Ctrl+Shift+V" },
    { name: "toggle-armory", shortcut: "Ctrl+Shift+K", description: "ignored" },
  ]);
});
afterEach(() => {
  for (const store of stores) store.dispose();
  stores = [];
  vi.restoreAllMocks();
});

describe("SettingsPage Quick Armory", () => {
  it("persists Schede on each surface and all multi-paste separators", async () => {
    const { container, store } = renderSettings();
    await settle();
    await click(query(segmentedControl(container, "Densità Tooltip"), '[role="radio"][aria-label="Schede"]'));
    await click(query(segmentedControl(container, "Densità finestra popup"), '[role="radio"][aria-label="Schede"]'));
    expect(store.settings.tooltipDensity).toBe("cards");
    expect(store.settings.popupDensity).toBe("cards");
    for (const [label, value] of [["Spazio", "space"], ["Nessuno", "none"], ["A capo", "newline"]]) {
      await click(query(segmentedControl(container, "Separatore incolla multiplo"), `[role="radio"][aria-label="${label}"]`));
      expect(store.settings.multiPasteSeparator).toBe(value);
    }
    expect(store.saveSettings).toHaveBeenCalled();
  });

  it("loads safe slot summaries and places Quick Armory between History and Shortcuts", async () => {
    const { container, store } = renderSettings();
    await settle();
    expect(store.loadQuickSlots).toHaveBeenCalledOnce();
    const sections = queryAll(container, ".section-label").map(text);
    expect(sections.indexOf("Cronologia")).toBeLessThan(sections.indexOf("Quick Armory"));
    expect(sections.indexOf("Quick Armory")).toBeLessThan(sections.indexOf("Scorciatoie"));
    expect(text(container)).toContain("occupied safe summary");
    expect(text(container)).toContain("Apri/chiudi Quick Armory");
  });

  it("uses Italian settings copy and hides idle slider bubbles", async () => {
    const { container, store } = renderSettings();
    store.updateSettings({ historyLimit: 0, retentionDays: 0 });
    await settle();

    const content = text(container);
    expect(content).toContain("Impostazioni");
    expect(content).toContain("Aspetto");
    expect(content).toContain("Anteprima");
    expect(content).toContain("Categorie personalizzate");
    expect(content).toContain("Finestra popup");
    expect(content).toContain("Nessun limite");
    expect(content).toContain("Elimina automaticamente dopo");
    expect(content).toContain("Mai");
    expect(content).toContain("Elimina tutti i dati");
    expect(content).toContain("Informazioni");
    expect(content).toContain("Mostra l’icona nei campi di testo");
    expect(content).toContain("Apri il Tooltip quando un campo di testo riceve il focus");
    expect(content).toContain("Cerca negli appunti");
    expect(content).toContain("Testo: occupied safe summary");
    const tooltipPosition = queryAll(container, ".settings-select").find(control => text(query(control, ".settings-control__label")) === "Posizione del Tooltip");
    expect(tooltipPosition).toBeDefined();
    const positionTrigger = query(tooltipPosition!, '[role="combobox"]');
    await click(positionTrigger);
    expect(listboxFor(positionTrigger).querySelector('[role="option"][aria-label="Sopra il campo"]')).not.toBeNull();
    expect(queryAll(container, "[label-always]")).toHaveLength(0);

    await click(buttonWithText(container, "Elimina tutti i dati"));
    await settle();
    const dialog = query(document, '[role="dialog"]');
    expect(text(dialog)).toContain("L’intera cronologia degli appunti verrà eliminata definitivamente.");
    expect(text(dialog)).toContain("Questa azione non può essere annullata.");
    expect(text(dialog)).toContain("Annulla");
    expect(text(dialog)).toContain("Elimina");
  });

  it("saves the selected mode and chronological limit", async () => {
    const { container, store } = renderSettings();
    await settle();
    const mode = query(container, '[aria-label="Modalità Quick Armory"]');
    await click(mode);
    await click(query(listboxFor(mode), '[role="option"][aria-label="Solo assegnate"]'));
    await input(query<HTMLInputElement>(container, 'input[aria-label="Limite cronologia Quick Armory"]'), 7);
    await settle();

    expect(store.settings.armoryMode).toBe("assigned");
    expect(store.settings.armoryHistoryLimit).toBe(7);
    expect(store.saveSettings).toHaveBeenCalled();
  });

  it("commits the current slider value only after its native change event", async () => {
    const { container, store } = renderSettings();
    await settle();

    for (const [label, key, value] of [
      ["Limite cronologia", "historyLimit", 120],
      ["Conservazione automatica", "retentionDays", 14],
      ["Limite cronologia Quick Armory", "armoryHistoryLimit", 7],
    ] as const) {
      const savedValues: number[] = [];
      vi.mocked(store.saveSettings).mockImplementation(async () => {
        savedValues.push(store.settings[key]);
        return true;
      });
      const slider = query<HTMLInputElement>(container, `input[aria-label="${label}"]`);
      slider.value = String(value);
      await fire(slider, "input");
      expect(store.settings[key]).toBe(value);
      expect(savedValues).toEqual([]);

      await fire(slider, "change");
      expect(savedValues).toEqual([value]);
    }
  });

  it("edits Tooltip and Popup densities independently", async () => {
    const { container, store } = renderSettings();
    await settle();
    expect(store.settings.tooltipDensity).toBe("compact");
    expect(store.settings.popupDensity).toBe("detailed");
    await click(query(segmentedControl(container, "Densità Tooltip"), '[role="radio"][aria-label="Dettagliata"]'));
    expect(store.settings.tooltipDensity).toBe("detailed");
    expect(store.settings.popupDensity).toBe("detailed");
    await click(query(segmentedControl(container, "Densità finestra popup"), '[role="radio"][aria-label="Compatta"]'));
    expect(store.settings.tooltipDensity).toBe("detailed");
    expect(store.settings.popupDensity).toBe("compact");
    expect(store.saveSettings).toHaveBeenCalled();
  });

  it("saves shared date, Armory size and link preview preferences", async () => {
    const { container, store } = renderSettings();
    await settle();
    const dateFormat = query(container, '[data-testid="date-format"]');
    const showAbsolute = query<HTMLInputElement>(container, '[data-testid="show-absolute-date-in-detail"] input');
    expect(text(dateFormat)).toContain("Relativa");
    expect(text(dateFormat)).toContain("Esempio: 2 minuti fa.");
    expect(text(container)).toContain("contatta il sito collegato");
    expect(store.settings.linkPreviews).toBe(false);

    await click(query(dateFormat, '[role="radio"][aria-label="Assoluta"]'));
    await settle();
    expect(store.settings.dateFormat).toBe("absolute");
    expect(showAbsolute.disabled).toBe(true);
    expect(text(dateFormat)).toContain("Esempio: 6 ott 2026, 17:38.");
    await click(query(dateFormat, '[role="radio"][aria-label="Relativa"]'));
    await settle();
    await input(showAbsolute, false);
    await click(query(query(container, '[data-testid="armory-size"]'), '[role="radio"][aria-label="Grande"]'));
    await input(query<HTMLInputElement>(container, '[data-testid="link-previews"] input'), true);
    await settle();

    expect(store.settings.dateFormat).toBe("relative");
    expect(store.settings.showAbsoluteDateInDetail).toBe(false);
    expect(store.settings.armorySize).toBe("large");
    expect(store.settings.linkPreviews).toBe(true);
    expect(store.saveSettings).toHaveBeenCalled();
  });

  it("clears only the selected mapping without changing its pin", async () => {
    const occupied = clip("occupied");
    occupied.isPinned = true;
    const { container, store } = renderSettings([clip("replacement"), occupied]);
    await settle();
    await click(query(container, '[aria-label="Cancella slot 1"]'));
    await settle();
    expect(store.removeQuickSlot).toHaveBeenCalledWith(1);
    expect(store.items.find(item => item.id === "occupied")?.isPinned).toBe(true);
  });

  it("checks an occupied slot before requiring a separate replacement confirmation", async () => {
    const { container, store } = renderSettings();
    const assignQuickSlot = vi.mocked(store.assignQuickSlot);
    assignQuickSlot.mockResolvedValueOnce({
      success: false, error: "Quick slot is occupied",
      occupant: quickSlotView(1, "raced-occupant", "fresh conflict summary"),
      slots: [quickSlotView(1, "raced-occupant", "fresh conflict summary")],
    }).mockResolvedValueOnce({ success: true, slots: [] });
    await settle();
    await click(query(container, '[aria-label="Sostituisci slot 1"]'));
    await chooseFirstUnselectedOption(query(document, '[role="dialog"]'), "Clip sostitutiva");
    await click(buttonWithText(query(document, '[role="dialog"]'), "Assegna allo slot"));
    await settle();
    expect(assignQuickSlot).toHaveBeenLastCalledWith(1, "replacement", false);
    expect(text(query(document, '[role="dialog"]'))).toContain("fresh conflict summary");
    await click(buttonWithText(query(document, '[role="dialog"]'), "Conferma sostituzione"));
    await settle();
    expect(assignQuickSlot).toHaveBeenLastCalledWith(1, "replacement", true);
  });

  it("clears a conflict confirmation when the selected replacement changes", async () => {
    const { container, store } = renderSettings([clip("replacement"), clip("alternate"), clip("occupied")]);
    vi.mocked(store.assignQuickSlot).mockResolvedValueOnce({
      success: false, error: "Quick slot is occupied",
      occupant: quickSlotView(1, "raced-occupant", "fresh conflict summary"),
      slots: [quickSlotView(1, "raced-occupant", "fresh conflict summary")],
    });
    await settle();
    await click(query(container, '[aria-label="Sostituisci slot 1"]'));
    await chooseFirstUnselectedOption(query(document, '[role="dialog"]'), "Clip sostitutiva");
    await click(buttonWithText(query(document, '[role="dialog"]'), "Assegna allo slot"));
    await settle();
    expect(text(query(document, '[role="dialog"]'))).toContain("fresh conflict summary");
    await chooseFirstUnselectedOption(query(document, '[role="dialog"]'), "Clip sostitutiva");
    await settle();
    expect(text(document.body)).not.toContain("fresh conflict summary");
    expect(text(document.body)).not.toContain("Conferma sostituzione");
    expect(store.assignQuickSlot).toHaveBeenCalledOnce();
  });

  it("ignores a stale assignment response after closing and reopening the picker", async () => {
    const stale = Promise.withResolvers<QuickSlotResponse>();
    const current = Promise.withResolvers<QuickSlotResponse>();
    const { container, store } = renderSettings();
    const assignQuickSlot = vi.mocked(store.assignQuickSlot).mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
    await settle();
    await click(query(container, '[aria-label="Sostituisci slot 1"]'));
    await chooseFirstUnselectedOption(query(document, '[role="dialog"]'), "Clip sostitutiva");
    await click(buttonWithText(query(document, '[role="dialog"]'), "Assegna allo slot"));
    await click(buttonWithText(query(document, '[role="dialog"]'), "Annulla"));
    await click(query(container, '[aria-label="Sostituisci slot 1"]'));
    await chooseFirstUnselectedOption(query(document, '[role="dialog"]'), "Clip sostitutiva");
    await click(buttonWithText(query(document, '[role="dialog"]'), "Assegna allo slot"));
    stale.resolve({
      success: false, error: "Quick slot is occupied",
      occupant: quickSlotView(1, "stale-occupant", "stale conflict summary"), slots: [],
    });
    await settle();
    expect(assignQuickSlot).toHaveBeenCalledTimes(2);
    expect(text(document.body)).not.toContain("stale conflict summary");
    expect(text(document.body)).not.toContain("Conferma sostituzione");
    current.resolve({ success: false, error: "test cleanup", slots: [] });
    await settle();
  });

  it("does not send a duplicate assignment while the picker mutation is pending", async () => {
    const pending = Promise.withResolvers<QuickSlotResponse>();
    const { container, store } = renderSettings();
    const assignQuickSlot = vi.mocked(store.assignQuickSlot).mockReturnValue(pending.promise);
    await settle();
    await click(query(container, '[aria-label="Sostituisci slot 1"]'));
    await chooseFirstUnselectedOption(query(document, '[role="dialog"]'), "Clip sostitutiva");
    const assignButton = buttonWithText(query(document, '[role="dialog"]'), "Assegna allo slot");
    await click(assignButton);
    await click(assignButton);
    expect(assignQuickSlot).toHaveBeenCalledOnce();
    pending.resolve({ success: false, error: "test cleanup", slots: [] });
    await settle();
  });

  it("persists browser snippet expansion and explains all trigger keys", async () => {
    const { container, store } = renderSettings();
    await settle();
    expect(text(container)).toContain("::tag");
    expect(text(container)).toContain("Spazio, Tab o Invio");
    await input(query<HTMLInputElement>(container, '[data-testid="snippets-enabled"] input'), false);
    expect(store.settings.snippetsEnabled).toBe(false);
    expect(store.saveSettings).toHaveBeenCalled();
  });

  it("persists the shared OCR toggle and explains local recognition", async () => {
    const { container, store } = renderSettings();
    await settle();
    expect(store.settings.ocrEnabled).toBe(true);
    expect(text(query(container, '[data-testid="ocr-help"]'))).toContain("Il testo resta sul dispositivo");
    await input(query<HTMLInputElement>(container, '[data-testid="ocr-enabled"] input'), false);
    expect(store.settings.ocrEnabled).toBe(false);
    expect(store.saveSettings).toHaveBeenCalled();
  });

  it("persists the optional Colors category from its default-off toggle", async () => {
    const { container, store } = renderSettings();
    await settle();
    expect(store.settings.colorCategory).toBe(false);
    expect(text(container)).toContain("Le clip restano anche in Testo.");
    await input(query<HTMLInputElement>(container, '[data-testid="color-category"] input'), true);
    expect(store.settings.colorCategory).toBe(true);
    expect(store.saveSettings).toHaveBeenCalled();
  });
});
