import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
// @ts-expect-error The test tsconfig has no Vue SFC shim (vitest resolves the file through its Vue plugin).
import SettingsSelect from "../../../src/components/settings/SettingsSelect.vue";

const QMenuStub = {
  props: ["modelValue"],
  emits: ["update:modelValue"],
  template: '<div v-if="modelValue"><slot /></div>',
};

const options = [
  {
    label: "Cronologico",
    value: "chronological",
    description: "Mostra prima le clip più recenti.",
  },
  {
    label: "Misto",
    value: "mixed",
    description: "Alterna gli slot alla cronologia.",
  },
];

function mountSelect() {
  return mount(SettingsSelect, {
    props: {
      modelValue: "chronological",
      label: "Ordine delle clip",
      ariaLabel: "Modalità Quick Armory",
      options,
      dataTestid: "quick-clips-mode",
    },
    global: { stubs: { "q-menu": QMenuStub, "q-icon": true } },
  });
}

describe("SettingsSelect", () => {
  it("shows a labeled trigger and a described selected option", async () => {
    const wrapper = mountSelect();
    const trigger = wrapper.get('[role="combobox"]');

    expect(trigger.attributes("aria-label")).toBe("Modalità Quick Armory");
    expect(wrapper.attributes("data-testid")).toBe("quick-clips-mode");
    expect(trigger.text()).toContain("Cronologico");

    await trigger.trigger("click");

    expect(wrapper.get('[role="listbox"]').attributes("aria-label")).toBe(
      "Ordine delle clip",
    );
    const selectedOption = wrapper.get('[role="option"][aria-selected="true"]');
    expect(selectedOption.text()).toContain("Mostra prima le clip più recenti.");
    expect(selectedOption.attributes("aria-describedby")).toBe(
      selectedOption
        .get(".settings-select__option-description")
        .attributes("id"),
    );
  });

  it("supports arrow-key navigation, selection, and escape", async () => {
    const wrapper = mountSelect();
    const trigger = wrapper.get('[role="combobox"]');

    await trigger.trigger("keydown", { key: "ArrowDown" });
    const listbox = wrapper.get('[role="listbox"]');
    expect(wrapper.findAll('[role="option"]')[0].classes()).toContain("is-active");

    await listbox.trigger("keydown", { key: "ArrowDown" });
    expect(wrapper.findAll('[role="option"]')[1].classes()).toContain("is-active");
    await listbox.trigger("keydown", { key: "Enter" });

    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual(["mixed"]);
    await wrapper.setProps({ modelValue: "mixed" });
    expect(wrapper.get('[role="combobox"]').text()).toContain("Misto");
    expect(wrapper.find('[role="listbox"]').exists()).toBe(false);

    await wrapper.get('[role="combobox"]').trigger("keydown", { key: "ArrowDown" });
    await wrapper.get('[role="listbox"]').trigger("keydown", { key: "Escape" });
    expect(wrapper.find('[role="listbox"]').exists()).toBe(false);
  });
});
