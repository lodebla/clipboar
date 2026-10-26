import { flushPromises, shallowMount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsPage from "../../../src/pages/SettingsPage.vue";
import {
  useClipboardStore,
  type QuickSlotResponse,
} from "../../../src/stores/clipboard";
import { createDefaultUserSettings } from "../../../src/shared/data-contracts";
import type { ClipboardItem } from "../../../src/shared/types";
import type { QuickSlotView } from "../../../src/shared/quick-armory";

const mocks = vi.hoisted(() => ({
  getAll: vi.fn(),
  notify: vi.fn(),
  push: vi.fn(),
}));

vi.mock("quasar", () => ({
  openURL: vi.fn(),
  useQuasar: () => ({ notify: mocks.notify }),
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({ push: mocks.push }),
}));

vi.mock("webextension-polyfill", () => ({
  default: {
    commands: {
      getAll: mocks.getAll,
    },
  },
}));

const stubs = {
  "q-page": { template: "<main><slot /></main>" },
  "q-card": { template: "<section><slot /></section>" },
  "q-card-section": { template: "<section><slot /></section>" },
  "q-card-actions": { template: "<footer><slot /></footer>" },
  "q-separator": { template: "<hr />" },
  "q-space": { template: "<span />" },
  "q-icon": { template: "<i />" },
  "q-menu": {
    props: ["modelValue"],
    template: '<div v-if="modelValue"><slot /></div>',
  },
  "q-toggle": {
    props: ["modelValue", "label", "disable"],
    emits: ["update:modelValue"],
    template:
      '<button :disabled="disable" v-bind="$attrs" @click="$emit(\'update:modelValue\', !modelValue)">{{ label }}</button>',
  },
  "q-btn": {
    props: ["label", "disable"],
    emits: ["click"],
    template:
      '<button :disabled="disable" v-bind="$attrs" @click="$emit(\'click\')"><slot>{{ label }}</slot></button>',
  },
  "q-slider": {
    props: ["modelValue"],
    emits: ["update:modelValue", "change"],
    template:
      "<button v-bind=\"$attrs\" @click=\"$emit('update:modelValue', 7); $emit('change')\">{{ modelValue }}</button>",
  },
  "q-dialog": {
    props: ["modelValue"],
    template: '<div v-if="modelValue"><slot /></div>',
  },
  SettingsSelect: false,
  SettingsSegmented: false,
  CategoryRuleEditor: { template: "<div />" },
  OnboardingTour: { template: "<div />" },
  ShortcutRecorder: {
    props: ["shortcuts"],
    template:
      '<div class="shortcut-recorder-stub">{{ shortcuts.map((shortcut) => shortcut.label).join("|") }}</div>',
  },
};

let wrappers: VueWrapper[] = [];

function clip(id: string): ClipboardItem {
  return {
    id,
    timestamp: 1,
    type: "text",
    content: `${id} safe summary`,
    isPinned: false,
    source: "extension",
  };
}

function quickSlotView(
  slot: number,
  id: string,
  preview = `${id} safe summary`,
): QuickSlotView {
  return {
    slot: slot as QuickSlotView["slot"],
    item: {
      id,
      timestamp: 1,
      type: "text",
      preview,
      isPinned: true,
      slot: slot as QuickSlotView["slot"],
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function mountPage(items = [clip("replacement"), clip("occupied")]) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useClipboardStore();
  store.settings = createDefaultUserSettings();
  store.items = items;
  store.quickSlots = [quickSlotView(1, "occupied")];
  vi.spyOn(store, "loadQuickSlots").mockResolvedValue(store.quickSlots);
  vi.spyOn(store, "reloadHistorySnapshot").mockResolvedValue();
  vi.spyOn(store, "saveSettings").mockResolvedValue(true);
  vi.spyOn(store, "removeQuickSlot").mockResolvedValue({
    success: true,
    slots: [],
  });
  vi.spyOn(store, "assignQuickSlot").mockResolvedValue({
    success: true,
    slots: [],
  });

  const wrapper = shallowMount(SettingsPage, {
    global: {
      plugins: [pinia],
      stubs,
      directives: { "close-popup": {} },
    },
  });
  wrappers.push(wrapper);
  return { wrapper, store };
}

function buttonWithText(wrapper: VueWrapper, label: string) {
  const button = wrapper
    .findAll("button")
    .find((candidate) => candidate.text() === label);
  if (!button) throw new Error(`Button not found: ${label}`);
  return button;
}
function segmentedControl(wrapper: VueWrapper, label: string) {
  const control = wrapper
    .findAll(".settings-segmented")
    .find((candidate) => candidate.get(".settings-control__label").text() === label);
  if (!control) throw new Error(`Segmented control not found: ${label}`);
  return control;
}

async function chooseFirstUnselectedOption(
  wrapper: VueWrapper,
  triggerLabel: string,
) {
  await wrapper.find(`[aria-label="${triggerLabel}"]`).trigger("click");
  const option = wrapper
    .findAll('[role="option"]')
    .find((candidate) => candidate.attributes("aria-selected") !== "true");
  if (!option) throw new Error(`Unselected option not found for: ${triggerLabel}`);
  await option.trigger("click");
}

beforeEach(() => {
  mocks.getAll.mockResolvedValue([
    { name: "_execute_action", shortcut: "Ctrl+Shift+Y" },
    { name: "toggle-tooltip", shortcut: "Ctrl+Shift+V" },
    { name: "toggle-armory", shortcut: "Ctrl+Shift+K", description: "ignored" },
  ]);
  mocks.notify.mockReset();
  mocks.push.mockReset();
});

afterEach(() => {
  for (const wrapper of wrappers) wrapper.unmount();
  wrappers = [];
  vi.restoreAllMocks();
});

describe("SettingsPage Quick Armory", () => {
  it("persists Schede on each surface and all multi-paste separators", async () => {
    const { wrapper, store } = mountPage();
    await flushPromises();
    await segmentedControl(wrapper, "Densità Tooltip").get('[role="radio"][aria-label="Schede"]').trigger("click");
    await segmentedControl(wrapper, "Densità finestra popup").get('[role="radio"][aria-label="Schede"]').trigger("click");
    expect(store.settings.tooltipDensity).toBe("cards");
    expect(store.settings.popupDensity).toBe("cards");
    for (const [label, value] of [["Spazio", "space"], ["Nessuno", "none"], ["A capo", "newline"]]) {
      await segmentedControl(wrapper, "Separatore incolla multiplo").get(`[role="radio"][aria-label="${label}"]`).trigger("click");
      expect(store.settings.multiPasteSeparator).toBe(value);
    }
    expect(store.saveSettings).toHaveBeenCalled();
  });
  it("loads safe slot summaries and places Quick Armory between History and Shortcuts", async () => {
    const { wrapper, store } = mountPage();
    await flushPromises();

    expect(store.loadQuickSlots).toHaveBeenCalledOnce();
    const sections = wrapper
      .findAll(".section-label")
      .map((section) => section.text());
    expect(sections.indexOf("Cronologia")).toBeLessThan(
      sections.indexOf("Quick Armory"),
    );
    expect(sections.indexOf("Quick Armory")).toBeLessThan(
      sections.indexOf("Scorciatoie"),
    );
    expect(wrapper.text()).toContain("occupied safe summary");
    expect(wrapper.text()).toContain("Apri/chiudi Quick Armory");
  });

  it("uses Italian settings copy and hides idle slider bubbles", async () => {
    const { wrapper, store } = mountPage();
    store.settings.historyLimit = 0;
    store.settings.retentionDays = 0;
    await flushPromises();

    const content = wrapper.text();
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
    expect(content).toContain(
      "Apri il Tooltip quando un campo di testo riceve il focus",
    );
    expect(content).toContain("Cerca negli appunti");
    expect(content).toContain("Testo: occupied safe summary");
    const tooltipPosition = wrapper
      .findAll(".settings-select")
      .find(
        (control) =>
          control.find(".settings-control__label").text() ===
          "Posizione del Tooltip",
      );
    expect(tooltipPosition).toBeDefined();
    await tooltipPosition!.get('[role="combobox"]').trigger("click");
    expect(wrapper.find('[role="option"][aria-label="Sopra il campo"]').exists()).toBe(
      true,
    );
    expect(wrapper.findAll("[label-always]")).toHaveLength(0);

    await buttonWithText(wrapper, "Elimina tutti i dati").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain(
      "L’intera cronologia degli appunti verrà eliminata definitivamente.",
    );
    expect(wrapper.text()).toContain("Questa azione non può essere annullata.");
    expect(wrapper.text()).toContain("Annulla");
    expect(wrapper.text()).toContain("Elimina");
  });

  it("saves the selected mode and chronological limit", async () => {
    const { wrapper, store } = mountPage();
    await flushPromises();

    await wrapper.find('[aria-label="Modalità Quick Armory"]').trigger("click");
    await wrapper
      .find('[role="option"][aria-label="Solo assegnate"]')
      .trigger("click");
    await wrapper
      .find('[aria-label="Limite cronologia Quick Armory"]')
      .trigger("click");
    await flushPromises();

    expect(store.settings.armoryMode).toBe("assigned");
    expect(store.settings.armoryHistoryLimit).toBe(7);
    expect(store.saveSettings).toHaveBeenCalled();
  });

  it("edits Tooltip and Popup densities independently", async () => {
    const { wrapper, store } = mountPage();
    await flushPromises();

    expect(store.settings.tooltipDensity).toBe("compact");
    expect(store.settings.popupDensity).toBe("detailed");
    await segmentedControl(wrapper, "Densità Tooltip")
      .get('[role="radio"][aria-label="Dettagliata"]')
      .trigger("click");
    expect(store.settings.tooltipDensity).toBe("detailed");
    expect(store.settings.popupDensity).toBe("detailed");

    await segmentedControl(wrapper, "Densità finestra popup")
      .get('[role="radio"][aria-label="Compatta"]')
      .trigger("click");
    expect(store.settings.tooltipDensity).toBe("detailed");
    expect(store.settings.popupDensity).toBe("compact");
    expect(store.saveSettings).toHaveBeenCalled();
  });

  it("saves shared date, Armory size and link preview preferences", async () => {
    const { wrapper, store } = mountPage();
    await flushPromises();

    const dateFormat = wrapper.find('[data-testid="date-format"]');
    const showAbsolute = wrapper.find(
      '[data-testid="show-absolute-date-in-detail"]',
    );
    expect(dateFormat.text()).toContain("Relativa");
    expect(dateFormat.text()).toContain("Esempio: 2 minuti fa.");
    expect(wrapper.text()).toContain("contatta il sito collegato");
    expect(store.settings.linkPreviews).toBe(false);

    await dateFormat
      .get('[role="radio"][aria-label="Assoluta"]')
      .trigger("click");
    await flushPromises();
    expect(store.settings.dateFormat).toBe("absolute");
    expect(showAbsolute.attributes("disabled")).toBeDefined();
    expect(dateFormat.text()).toContain("Esempio: 6 ott 2026, 17:38.");
    await dateFormat
      .get('[role="radio"][aria-label="Relativa"]')
      .trigger("click");
    await flushPromises();
    await showAbsolute.trigger("click");
    await wrapper
      .find('[data-testid="armory-size"]')
      .get('[role="radio"][aria-label="Grande"]')
      .trigger("click");
    await wrapper.find('[data-testid="link-previews"]').trigger("click");
    await flushPromises();

    expect(store.settings.dateFormat).toBe("relative");
    expect(store.settings.showAbsoluteDateInDetail).toBe(false);
    expect(store.settings.armorySize).toBe("large");
    expect(store.settings.linkPreviews).toBe(true);
    expect(store.saveSettings).toHaveBeenCalled();
  });

  it("clears only the selected mapping without changing its pin", async () => {
    const occupied = clip("occupied");
    occupied.isPinned = true;
    const { wrapper, store } = mountPage([clip("replacement"), occupied]);
    await flushPromises();

    await wrapper.find('[aria-label="Cancella slot 1"]').trigger("click");
    await flushPromises();

    expect(store.removeQuickSlot).toHaveBeenCalledWith(1);
    expect(
      store.items.find((item) => item.id === "occupied")?.isPinned,
    ).toBe(true);
  });

  it("checks an occupied slot before requiring a separate replacement confirmation", async () => {
    const { wrapper, store } = mountPage();
    const assignQuickSlot = vi.mocked(store.assignQuickSlot);
    assignQuickSlot
      .mockResolvedValueOnce({
        success: false,
        error: "Quick slot is occupied",
        occupant: quickSlotView(1, "raced-occupant", "fresh conflict summary"),
        slots: [quickSlotView(1, "raced-occupant", "fresh conflict summary")],
      })
      .mockResolvedValueOnce({ success: true, slots: [] });
    await flushPromises();

    await wrapper.find('[aria-label="Sostituisci slot 1"]').trigger("click");
    await chooseFirstUnselectedOption(wrapper, "Clip sostitutiva");
    await buttonWithText(wrapper, "Assegna allo slot").trigger("click");
    await flushPromises();

    expect(assignQuickSlot).toHaveBeenLastCalledWith(1, "replacement", false);
    expect(wrapper.text()).toContain("fresh conflict summary");

    await buttonWithText(wrapper, "Conferma sostituzione").trigger("click");
    await flushPromises();

    expect(assignQuickSlot).toHaveBeenLastCalledWith(1, "replacement", true);
  });

  it("clears a conflict confirmation when the selected replacement changes", async () => {
    const { wrapper, store } = mountPage([
      clip("replacement"),
      clip("alternate"),
      clip("occupied"),
    ]);
    vi.mocked(store.assignQuickSlot).mockResolvedValueOnce({
      success: false,
      error: "Quick slot is occupied",
      occupant: quickSlotView(1, "raced-occupant", "fresh conflict summary"),
      slots: [quickSlotView(1, "raced-occupant", "fresh conflict summary")],
    });
    await flushPromises();

    await wrapper.find('[aria-label="Sostituisci slot 1"]').trigger("click");
    await chooseFirstUnselectedOption(wrapper, "Clip sostitutiva");
    await buttonWithText(wrapper, "Assegna allo slot").trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("fresh conflict summary");
    await chooseFirstUnselectedOption(wrapper, "Clip sostitutiva");
    await flushPromises();

    expect(wrapper.text()).not.toContain("fresh conflict summary");
    expect(wrapper.text()).not.toContain("Conferma sostituzione");
    expect(store.assignQuickSlot).toHaveBeenCalledOnce();
  });

  it("ignores a stale assignment response after closing and reopening the picker", async () => {
    const stale = deferred<QuickSlotResponse>();
    const current = deferred<QuickSlotResponse>();
    const { wrapper, store } = mountPage();
    const assignQuickSlot = vi
      .mocked(store.assignQuickSlot)
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(current.promise);
    await flushPromises();

    await wrapper.find('[aria-label="Sostituisci slot 1"]').trigger("click");
    await chooseFirstUnselectedOption(wrapper, "Clip sostitutiva");
    await buttonWithText(wrapper, "Assegna allo slot").trigger("click");
    await buttonWithText(wrapper, "Annulla").trigger("click");
    await wrapper.find('[aria-label="Sostituisci slot 1"]').trigger("click");
    await chooseFirstUnselectedOption(wrapper, "Clip sostitutiva");
    await buttonWithText(wrapper, "Assegna allo slot").trigger("click");

    stale.resolve({
      success: false,
      error: "Quick slot is occupied",
      occupant: quickSlotView(1, "stale-occupant", "stale conflict summary"),
      slots: [],
    });
    await flushPromises();

    expect(assignQuickSlot).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).not.toContain("stale conflict summary");
    expect(wrapper.text()).not.toContain("Conferma sostituzione");

    current.resolve({ success: false, error: "test cleanup", slots: [] });
    await flushPromises();
  });

  it("does not send a duplicate assignment while the picker mutation is pending", async () => {
    const pending = deferred<QuickSlotResponse>();
    const { wrapper, store } = mountPage();
    const assignQuickSlot = vi
      .mocked(store.assignQuickSlot)
      .mockReturnValue(pending.promise);
    await flushPromises();

    await wrapper.find('[aria-label="Sostituisci slot 1"]').trigger("click");
    await chooseFirstUnselectedOption(wrapper, "Clip sostitutiva");
    const assignButton = buttonWithText(wrapper, "Assegna allo slot");
    await assignButton.trigger("click");
    await assignButton.trigger("click");

    expect(assignQuickSlot).toHaveBeenCalledOnce();

    pending.resolve({ success: false, error: "test cleanup", slots: [] });
    await flushPromises();
  });
  it("persists browser snippet expansion and explains all trigger keys", async () => {
    const { wrapper, store } = mountPage();
    await flushPromises();
    expect(wrapper.text()).toContain("::tag");
    expect(wrapper.text()).toContain("Spazio, Tab o Invio");
    await wrapper.get('[data-testid="snippets-enabled"]').trigger("click");
    expect(store.settings.snippetsEnabled).toBe(false);
    expect(store.saveSettings).toHaveBeenCalled();
  });
  it("persists the shared OCR toggle and explains local recognition", async () => {
    const { wrapper, store } = mountPage();
    await flushPromises();
    expect(store.settings.ocrEnabled).toBe(true);
    expect(wrapper.get('[data-testid="ocr-help"]').text()).toContain("Il testo resta sul dispositivo");
    await wrapper.get('[data-testid="ocr-enabled"]').trigger("click");
    expect(store.settings.ocrEnabled).toBe(false);
    expect(store.saveSettings).toHaveBeenCalled();
  });
  it("persists the optional Colors category from its default-off toggle", async () => {
    const { wrapper, store } = mountPage();
    await flushPromises();
    expect(store.settings.colorCategory).toBe(false);
    expect(wrapper.text()).toContain("Le clip restano anche in Testo.");
    await wrapper.get('[data-testid="color-category"]').trigger("click");
    expect(store.settings.colorCategory).toBe(true);
    expect(store.saveSettings).toHaveBeenCalled();
  });
});
