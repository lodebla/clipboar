import { describe, expect, it } from "vitest";
import type { CategoryRule } from "../../../src/shared/types";
import CategoryRuleEditor from "../../../src/components/CategoryRuleEditor";
import { click, input, listboxFor, query, queryAll, renderComponent, text } from "../preact-dom";

function renderEditor(modelValue: CategoryRule[] = []) {
  return renderComponent(CategoryRuleEditor, { modelValue });
}

describe("CategoryRuleEditor Italian copy", () => {
  it("localizes the empty state and create action", () => {
    const { container } = renderEditor();
    const content = text(container);

    expect(content).toContain("Regole personalizzate");
    expect(content).toContain("Crea la tua prima regola");
    expect(content).toContain("Nessuna regola personalizzata");
    expect(content).toContain("organizzare automaticamente gli elementi degli appunti");
    expect(content).not.toContain("—");
  });

  it("localizes the rule form and category options", async () => {
    const { container } = renderEditor();
    await click(query(container, "button"));
    const dialog = query(document, '[role="dialog"]');
    const category = query(dialog, '[role="combobox"]');
    expect(category.getAttribute("aria-labelledby")).toBeTruthy();
    await click(category);

    const listbox = listboxFor(category);
    expect(queryAll(listbox, '[role="option"]').map(option => option.getAttribute("aria-label"))).toEqual([
      "Testo", "Immagine", "Link", "Codice", "Personalizzata",
    ]);
    const customOption = query(listbox, '[role="option"][aria-label="Personalizzata"]');
    expect(customOption.getAttribute("aria-describedby")).toBe(
      query(customOption, ".cb-select__option-description").id,
    );
    expect(text(customOption)).toContain("Usa un nome di categoria scelto da te.");
    expect(text(dialog)).toContain("Nuova regola");
    expect(text(dialog)).toContain("Nome della regola");
    expect(text(dialog)).toContain("Espressione regolare");
    expect(text(dialog)).toContain("Categoria di destinazione");
    expect(text(dialog)).toContain("Esclusiva");
    expect(text(dialog)).toContain("Annulla");
    expect(text(dialog)).toContain("Salva regola");
    await click(customOption);
    expect(text(dialog)).toContain("Nome della categoria personalizzata");
  });

  it("explains invalid patterns and modifiers before saving and clears the error on correction", async () => {
    const { container } = renderEditor();
    await click(query(container, "button"));
    const dialog = query(document, '[role="dialog"]');
    const [name, pattern, flags] = queryAll<HTMLInputElement>(dialog, 'input:not([type="checkbox"])');
    const save = query<HTMLButtonElement>(dialog, 'button[type="submit"]');
    await input(name!, "Ticket");
    await input(pattern!, "[");
    expect(save.disabled).toBe(true);
    expect(pattern!.getAttribute("aria-invalid")).toBe("true");
    expect(pattern!.getAttribute("aria-describedby")).toBe(query(dialog, '[role="alert"]').id);
    await input(pattern!, "^ABC");
    for (const invalid of ["ii", "v"]) {
      await input(flags!, invalid);
      expect(save.disabled).toBe(true);
      expect(flags!.getAttribute("aria-invalid")).toBe("true");
      expect(pattern!.hasAttribute("aria-invalid")).toBe(false);
      expect(text(query(dialog, '[role="alert"]'))).toContain("Modificatori");
    }
    await input(flags!, "i");
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    expect(save.disabled).toBe(false);
  });

  it("keeps keyboard navigation on the rule moved to the first position", async () => {
    const first: CategoryRule = { id: "a", name: "First", regex: "A", flags: "", targetCategory: "text", exclusive: false };
    const second = { ...first, id: "b", name: "Second" };
    const { container, rerender } = renderEditor([first, second]);
    const up = queryAll<HTMLButtonElement>(container, '[aria-label="Sposta in alto"]')[1]!;
    up.focus();
    await click(up);
    await rerender({ modelValue: [second, first] });
    expect(document.activeElement).toBe(query(container, '[aria-label="Sposta in basso"]'));
    expect(document.activeElement?.closest(".rule-card")?.textContent).toContain("Second");
  });

  it("localizes actions and category names for existing rules", () => {
    const { container } = renderEditor([
      { id: "rule-1", name: "Errori", regex: "ERROR", flags: "i", targetCategory: "text", exclusive: true },
    ]);
    const content = text(container);

    expect(content).toContain("Testo");
    expect(content).toContain("Esclusiva");
    const actionLabels = queryAll(container, "button").map(button => button.getAttribute("aria-label"));
    expect(actionLabels).toContain("Sposta in alto");
    expect(actionLabels).toContain("Sposta in basso");
    expect(actionLabels).toContain("Modifica regola");
    expect(actionLabels).toContain("Elimina regola");
  });
});
