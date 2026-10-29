import { describe, expect, it, vi } from "vitest";
import ThemePicker from "../../../src/components/ThemePicker";
import { THEME_NAMES } from "../../../src/themes";
import { click, key, query, queryAll, renderComponent, settle, text } from "../preact-dom";

describe("ThemePicker", () => {
  it("renders the extension palettes and marks the controlled theme as selected", () => {
    const { container } = renderComponent(ThemePicker, { modelValue: "nord" });
    const radios = queryAll(container, '[role="radio"]');

    expect(radios).toHaveLength(THEME_NAMES.length);
    expect(radios.map(radio => radio.getAttribute("data-theme-name"))).toEqual([...THEME_NAMES]);
    expect(query(container, '[role="radiogroup"]').getAttribute("aria-labelledby")).toBe(
      query(container, ".theme-picker__label").id,
    );
    expect(text(query(container, '[data-testid="theme-preview"]'))).toContain("Il testo copiato apparirà qui.");
    expect(query(container, '[data-theme-name="nord"]').getAttribute("aria-checked")).toBe("true");
    expect(query(container, '[data-theme-name="midnight"]').getAttribute("tabindex")).toBe("-1");
  });

  it("emits a choice while keeping checked state controlled by the prop", async () => {
    const onChange = vi.fn();
    const { container, rerender } = renderComponent(ThemePicker, { modelValue: "midnight", onChange });

    await click(query(container, '[data-theme-name="cyberpunk"]'));

    expect(onChange.mock.calls).toEqual([["cyberpunk"]]);
    expect(query(container, '[data-theme-name="midnight"]').getAttribute("aria-checked")).toBe("true");
    expect(query(container, '[data-theme-name="cyberpunk"]').getAttribute("aria-checked")).toBe("false");

    await rerender({ modelValue: "cyberpunk" });
    expect(query(container, '[data-theme-name="cyberpunk"]').getAttribute("aria-checked")).toBe("true");
    expect(query(container, '[data-testid="theme-preview"]').getAttribute("data-theme-name")).toBe("cyberpunk");
  });

  it("uses roving radio navigation and chooses with arrows, Home, and End", async () => {
    const onChange = vi.fn();
    const { container } = renderComponent(ThemePicker, { modelValue: "midnight", onChange });
    const midnight = query(container, '[data-theme-name="midnight"]');

    midnight.focus();
    await key(midnight, { key: "ArrowLeft" });
    expect(onChange.mock.calls[0]).toEqual(["phosphor"]);
    expect(query(container, '[data-theme-name="phosphor"]')).toBe(document.activeElement);
    expect(query(container, '[data-theme-name="phosphor"]').getAttribute("tabindex")).toBe("0");

    await key(query(container, '[data-theme-name="phosphor"]'), { key: "Home" });
    await key(query(container, '[data-theme-name="midnight"]'), { key: "End" });
    expect(onChange.mock.calls).toEqual([["phosphor"], ["midnight"], ["phosphor"]]);
  });

  it("falls back safely for unknown values and blocks interaction when disabled", async () => {
    const onChange = vi.fn();
    const { container } = renderComponent(ThemePicker, { modelValue: "legacy-palette", disabled: true, onChange });

    expect(query(container, '[data-theme-name="midnight"]').getAttribute("tabindex")).toBe("0");
    expect(queryAll(container, '[aria-checked="true"]')).toHaveLength(0);
    expect(query(container, '[data-testid="theme-preview"]').getAttribute("data-theme-name")).toBe("midnight");
    const radios = queryAll<HTMLButtonElement>(container, '[role="radio"]');
    expect(radios).toHaveLength(THEME_NAMES.length);
    expect(radios.every(radio => radio.disabled)).toBe(true);

    await click(query(container, '[data-theme-name="midnight"]'));
    await key(query(container, '[data-theme-name="midnight"]'), { key: "ArrowRight" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("restores the radio focus after a pending save disables and re-enables it", async () => {
    const { container, rerender, unmount } = renderComponent(ThemePicker, { modelValue: "midnight" });
    const midnight = query(container, '[data-theme-name="midnight"]');
    midnight.focus();

    await rerender({ disabled: true });
    document.body.tabIndex = -1;
    document.body.focus();
    expect(document.activeElement).toBe(document.body);

    await rerender({ disabled: false });
    await settle();
    expect(document.activeElement).toBe(midnight);
    unmount();
    document.body.removeAttribute("tabindex");
  });

  it("does not restore radio focus if the user focused another control while saving", async () => {
    const { container, rerender, unmount } = renderComponent(ThemePicker, { modelValue: "midnight" });
    const midnight = query(container, '[data-theme-name="midnight"]');
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    midnight.focus();

    await rerender({ disabled: true });
    elsewhere.focus();
    document.body.tabIndex = -1;
    document.body.focus();
    await rerender({ disabled: false });
    await settle();

    expect(document.activeElement).toBe(document.body);
    unmount();
    elsewhere.remove();
    document.body.removeAttribute("tabindex");
  });
});
