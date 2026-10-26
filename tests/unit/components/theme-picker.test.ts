import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import ThemePicker from "../../../src/components/ThemePicker.vue";
import { THEME_NAMES } from "../../../src/themes";

describe("ThemePicker", () => {
  it("renders the extension palettes and marks the controlled theme as selected", () => {
    const wrapper = mount(ThemePicker, { props: { modelValue: "nord" } });
    const radios = wrapper.findAll('[role="radio"]');

    expect(radios).toHaveLength(THEME_NAMES.length);
    expect(radios.map((radio) => radio.attributes("data-theme-name"))).toEqual([
      ...THEME_NAMES,
    ]);
    expect(
      wrapper.get('[role="radiogroup"]').attributes("aria-labelledby"),
    ).toBe(wrapper.get(".theme-picker__label").attributes("id"));
    expect(wrapper.get('[data-testid="theme-preview"]').text()).toContain(
      "Il testo copiato apparirà qui.",
    );
    expect(
      wrapper.get('[data-theme-name="nord"]').attributes("aria-checked"),
    ).toBe("true");
    expect(
      wrapper.get('[data-theme-name="midnight"]').attributes("tabindex"),
    ).toBe("-1");
  });

  it("emits a choice while keeping checked state controlled by the prop", async () => {
    const wrapper = mount(ThemePicker, { props: { modelValue: "midnight" } });

    await wrapper.get('[data-theme-name="cyberpunk"]').trigger("click");

    expect(wrapper.emitted("update:modelValue")).toEqual([["cyberpunk"]]);
    expect(
      wrapper.get('[data-theme-name="midnight"]').attributes("aria-checked"),
    ).toBe("true");
    expect(
      wrapper.get('[data-theme-name="cyberpunk"]').attributes("aria-checked"),
    ).toBe("false");

    await wrapper.setProps({ modelValue: "cyberpunk" });
    expect(
      wrapper.get('[data-theme-name="cyberpunk"]').attributes("aria-checked"),
    ).toBe("true");
    expect(
      wrapper
        .get('[data-testid="theme-preview"]')
        .attributes("data-theme-name"),
    ).toBe("cyberpunk");
  });

  it("uses roving radio navigation and chooses with arrows, Home, and End", async () => {
    const wrapper = mount(ThemePicker, {
      attachTo: document.body,
      props: { modelValue: "midnight" },
    });
    const midnight = wrapper.get('[data-theme-name="midnight"]');

    midnight.element.focus();
    await midnight.trigger("keydown", { key: "ArrowLeft" });
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual(["phosphor"]);
    expect(wrapper.get('[data-theme-name="phosphor"]').element).toBe(
      wrapper.element.ownerDocument.activeElement,
    );
    expect(
      wrapper.get('[data-theme-name="phosphor"]').attributes("tabindex"),
    ).toBe("0");

    await wrapper
      .get('[data-theme-name="phosphor"]')
      .trigger("keydown", { key: "Home" });
    await wrapper
      .get('[data-theme-name="midnight"]')
      .trigger("keydown", { key: "End" });
    expect(wrapper.emitted("update:modelValue")).toEqual([
      ["phosphor"],
      ["midnight"],
      ["phosphor"],
    ]);
    wrapper.unmount();
  });

  it("falls back safely for unknown values and blocks interaction when disabled", async () => {
    const wrapper = mount(ThemePicker, {
      props: { modelValue: "legacy-palette", disabled: true },
    });

    expect(
      wrapper.get('[data-theme-name="midnight"]').attributes("tabindex"),
    ).toBe("0");
    expect(wrapper.findAll('[aria-checked="true"]')).toHaveLength(0);
    expect(
      wrapper
        .get('[data-testid="theme-preview"]')
        .attributes("data-theme-name"),
    ).toBe("midnight");
    expect(wrapper.findAll('[role="radio"]')).toHaveLength(THEME_NAMES.length);
    expect(
      wrapper
        .findAll('[role="radio"]')
        .every((radio) => radio.attributes("disabled") !== undefined),
    ).toBe(true);

    await wrapper.get('[data-theme-name="midnight"]').trigger("click");
    await wrapper
      .get('[data-theme-name="midnight"]')
      .trigger("keydown", { key: "ArrowRight" });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
  });

  it("restores the radio focus after a pending save disables and re-enables it", async () => {
    const wrapper = mount(ThemePicker, {
      attachTo: document.body,
      props: { modelValue: "midnight" },
    });
    const midnight = wrapper.get('[data-theme-name="midnight"]').element;
    midnight.focus();

    await wrapper.setProps({ disabled: true });
    document.body.tabIndex = -1;
    document.body.focus();
    expect(document.activeElement).toBe(document.body);

    await wrapper.setProps({ disabled: false });
    await flushPromises();
    expect(document.activeElement).toBe(midnight);
    wrapper.unmount();
    document.body.removeAttribute("tabindex");
  });

  it("does not restore radio focus if the user focused another control while saving", async () => {
    const wrapper = mount(ThemePicker, {
      attachTo: document.body,
      props: { modelValue: "midnight" },
    });
    const midnight = wrapper.get('[data-theme-name="midnight"]').element;
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    midnight.focus();

    await wrapper.setProps({ disabled: true });
    elsewhere.focus();
    document.body.tabIndex = -1;
    document.body.focus();
    await wrapper.setProps({ disabled: false });
    await flushPromises();

    expect(document.activeElement).toBe(document.body);
    wrapper.unmount();
    elsewhere.remove();
    document.body.removeAttribute("tabindex");
  });
});
