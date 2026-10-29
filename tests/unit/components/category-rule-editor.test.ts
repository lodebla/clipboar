import { describe, expect, it } from "vitest";
import type { CategoryRule } from "../../../src/shared/types";
import CategoryRuleEditor from "../../../src/components/CategoryRuleEditor";
import { click, listboxFor, query, queryAll, renderComponent, text } from "../preact-dom";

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
