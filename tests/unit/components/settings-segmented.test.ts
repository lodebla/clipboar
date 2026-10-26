import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
// @ts-expect-error The test tsconfig has no Vue SFC shim (vitest resolves the file through its Vue plugin).
import SettingsSegmented from "../../../src/components/settings/SettingsSegmented.vue";

const options = [
  { label: "Compatta", value: "compact" },
  { label: "Dettagliata", value: "detailed" },
];

describe("SettingsSegmented", () => {
  it("exposes the selected segment as a labeled radio group", () => {
    const wrapper = mount(SettingsSegmented, {
      props: {
        modelValue: "compact",
        label: "Densità elenco",
        options,
        helper: "Mostra le informazioni essenziali.",
      },
    });

    const group = wrapper.get('[role="radiogroup"]');
    expect(group.attributes("aria-labelledby")).toBe(
      wrapper.get(".settings-control__label").attributes("id"),
    );
    expect(wrapper.findAll('[role="radio"]').map((radio) => radio.text())).toEqual([
      "Compatta",
      "Dettagliata",
    ]);
    expect(wrapper.findAll('[role="radio"]')[0].attributes("aria-checked")).toBe(
      "true",
    );
    expect(wrapper.get(".settings-segmented__helper").text()).toBe(
      "Mostra le informazioni essenziali.",
    );
  });

  it("moves and selects with arrow keys while sliding the thumb", async () => {
    const wrapper = mount(SettingsSegmented, {
      props: { modelValue: "compact", label: "Densità elenco", options },
    });

    await wrapper.find('[role="radio"]').trigger("keydown", { key: "ArrowRight" });

    await wrapper.setProps({ modelValue: "detailed" });
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual(["detailed"]);
    expect(wrapper.findAll('[role="radio"]')[1].attributes("aria-checked")).toBe(
      "true",
    );
    expect(
      wrapper.get(".settings-segmented__thumb").attributes("style"),
    ).toContain("translateX(100%)");
  });
});
