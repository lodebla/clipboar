import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import type { CategoryRule } from "../../../src/shared/types";
// @ts-expect-error The test tsconfig has no Vue SFC shim (vitest resolves the file through its Vue plugin).
import CategoryRuleEditor from "../../../src/components/CategoryRuleEditor.vue";

const stubs = {
  "q-space": { template: "<span />" },
  "q-icon": true,
  "q-menu": {
    props: ["modelValue"],
    template: '<div v-if="modelValue"><slot /></div>',
  },
  "q-btn": {
    props: ["label", "disable"],
    emits: ["click"],
    template:
      '<button :disabled="disable" @click="$emit(\'click\')"><slot>{{ label }}</slot></button>',
  },
  "q-dialog": {
    props: ["modelValue"],
    template: '<div v-if="modelValue"><slot /></div>',
  },
  "q-card": { template: "<section><slot /></section>" },
  "q-card-section": { template: "<section><slot /></section>" },
  "q-separator": true,
  "q-card-actions": { template: "<footer><slot /></footer>" },
  "q-tooltip": { template: "<span><slot /></span>" },
  "q-badge": { template: "<span><slot /></span>" },
  "q-input": {
    props: ["modelValue", "label", "placeholder", "errorMessage"],
    template:
      '<label>{{ label }}<input :placeholder="placeholder" /><span>{{ errorMessage }}</span></label>',
  },
  "q-toggle": {
    props: ["modelValue", "label"],
    template: "<label>{{ label }}</label>",
  },
};

function mountEditor(modelValue: CategoryRule[] = []) {
  return mount(CategoryRuleEditor, {
    props: { modelValue },
    global: {
      stubs,
      directives: { "close-popup": {} },
    },
  });
}

describe("CategoryRuleEditor Italian copy", () => {
  let wrapper: VueWrapper | undefined;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
  });

  it("localizes the empty state and create action", () => {
    wrapper = mountEditor();
    const content = wrapper.text();

    expect(content).toContain("Regole personalizzate");
    expect(content).toContain("Crea la tua prima regola");
    expect(content).toContain("Nessuna regola personalizzata");
    expect(content).toContain(
      "organizzare automaticamente gli elementi degli appunti",
    );
    expect(content).not.toContain("—");
  });


  it("localizes the rule form and category options", async () => {
    wrapper = mountEditor();
    await wrapper.get("button").trigger("click");
    const category = wrapper.get('[role="combobox"]');
    expect(category.attributes("aria-labelledby")).toBeTruthy();
    await category.trigger("click");

    expect(
      wrapper.findAll('[role="option"]').map((option) => option.attributes("aria-label")),
    ).toEqual(["Testo", "Immagine", "Link", "Codice", "Personalizzata"]);
    const customOption = wrapper.get(
      '[role="option"][aria-label="Personalizzata"]',
    );
    expect(customOption.attributes("aria-describedby")).toBe(
      customOption
        .get(".settings-select__option-description")
        .attributes("id"),
    );
    expect(customOption.text()).toContain(
      "Usa un nome di categoria scelto da te.",
    );
    expect(wrapper.text()).toContain("Nuova regola");
    expect(wrapper.text()).toContain("Nome della regola");
    expect(wrapper.text()).toContain("Espressione regolare");
    expect(wrapper.text()).toContain("Categoria di destinazione");
    expect(wrapper.text()).toContain("Esclusiva");
    expect(wrapper.text()).toContain("Annulla");
    expect(wrapper.text()).toContain("Salva regola");
    await wrapper
      .get('[role="option"][aria-label="Personalizzata"]')
      .trigger("click");
    expect(wrapper.text()).toContain("Nome della categoria personalizzata");
  });

  it("localizes actions and category names for existing rules", () => {
    wrapper = mountEditor([
      {
        id: "rule-1",
        name: "Errori",
        regex: "ERROR",
        flags: "i",
        targetCategory: "text",
        exclusive: true,
      },
    ]);
    const content = wrapper.text();

    expect(content).toContain("Testo");
    expect(content).toContain("Esclusiva");
    expect(content).toContain("Sposta in alto");
    expect(content).toContain("Sposta in basso");
    expect(content).toContain("Modifica regola");
    expect(content).toContain("Elimina regola");
  });
});
