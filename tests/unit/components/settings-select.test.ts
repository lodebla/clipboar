import { describe, expect, it, vi } from "vitest";
import { act } from "preact/test-utils";
import { h } from "preact";
import { Dialog } from "../../../src-bex/ui/controls";
import SettingsSelect from "../../../src/components/settings/SettingsSelect";
import { click, key, listboxFor, query, queryAll, renderComponent, text } from "../preact-dom";

const options = [
  { label: "Cronologico", value: "chronological", description: "Mostra prima le clip più recenti." },
  { label: "Misto", value: "mixed", description: "Alterna gli slot alla cronologia." },
];

function renderSelect() {
  const onChange = vi.fn();
  return {
    ...renderComponent(SettingsSelect, {
      modelValue: "chronological",
      label: "Ordine delle clip",
      ariaLabel: "Modalità Quick Armory",
      options,
      dataTestid: "quick-clips-mode",
      onChange,
    }),
    onChange,
  };
}

describe("SettingsSelect", () => {
  it("shows a labeled trigger and a described selected option", async () => {
    const { container, rerender } = renderSelect();
    await rerender({ searchable: true });
    const trigger = query(container, '[role="combobox"]');

    expect(trigger.getAttribute("aria-label")).toBe("Modalità Quick Armory");
    expect(query(container, '[data-testid="quick-clips-mode"]')).toBeTruthy();
    expect(text(trigger)).toContain("Cronologico");

    await click(trigger);

    const listbox = listboxFor(trigger);
    expect(listbox.getAttribute("aria-label")).toBe("Ordine delle clip");
    expect(query(document, 'input[type="search"]').closest('[role="listbox"]')).toBeNull();
    const selectedOption = query(listbox, '[role="option"][aria-selected="true"]');
    expect(text(selectedOption)).toContain("Mostra prima le clip più recenti.");
    expect(selectedOption.getAttribute("aria-describedby")).toBe(
      query(selectedOption, ".cb-select__option-description").id,
    );
  });

  it("supports arrow-key navigation, selection, and escape", async () => {
    const { container, rerender, onChange } = renderSelect();
    const trigger = query(container, '[role="combobox"]');

    await key(trigger, { key: "ArrowDown" });
    const listbox = listboxFor(trigger);
    expect(queryAll(listbox, '[role="option"]')[0].classList.contains("is-active")).toBe(true);

    await key(listbox, { key: "ArrowDown" });
    expect(queryAll(listbox, '[role="option"]')[1].classList.contains("is-active")).toBe(true);
    await key(listbox, { key: "Enter" });

    expect(onChange.mock.calls).toEqual([["mixed"]]);
    await rerender({ modelValue: "mixed" });
    expect(text(query(container, '[role="combobox"]'))).toContain("Misto");
    expect(document.querySelector('[role="listbox"]')).toBeNull();

    await key(query(container, '[role="combobox"]'), { key: "ArrowDown" });
    await key(listboxFor(trigger), { key: "Escape" });
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it("keeps reverse Tab inside a dialog when its first control owns a portaled menu", async () => {
    function ModalSettings() {
      return h("div", {}, [
        h("button", { id: "outside-modal", type: "button" }, "Esterno"),
        h(Dialog, {
          open: true, onClose: () => undefined, title: "Impostazioni",
          children: h("div", {}, [
            h(SettingsSelect, { modelValue: "chronological", options, label: "Ordine delle clip" }),
            h("button", { id: "last-modal-control", type: "button" }, "Fine"),
          ]),
        }),
      ]);
    }
    renderComponent(ModalSettings);
    const dialog = query(document, '[role="dialog"]');
    const trigger = query(dialog, '[role="combobox"]');
    await click(trigger);
    await key(listboxFor(trigger), { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(query(dialog, "#last-modal-control"));
  });

  it("focuses nonmodal introductory dialogs, permits leaving them, and restores their opener", async () => {
    function Introduction({ open }: { open: boolean }) {
      return h("div", {}, [
        h("button", { id: "outside-tour", type: "button" }, "Impostazioni"),
        h(Dialog, { open, modal: false, title: "Introduzione", onClose: () => undefined, children: h("button", { type: "button" }, "Avanti") }),
      ]);
    }
    const { rerender } = renderComponent(Introduction, { open: false });
    const outside = query(document, "#outside-tour");
    await act(async () => outside.focus());
    await rerender({ open: true });
    const dialog = query(document, '[role="dialog"]');
    const next = query(dialog, "button");
    expect(document.activeElement).toBe(next);
    expect(dialog.hasAttribute("aria-modal")).toBe(false);

    await act(async () => outside.focus());
    expect(document.activeElement).toBe(outside);
    await act(async () => next.focus());
    await rerender({ open: false });
    expect(document.activeElement).toBe(outside);
  });
});
