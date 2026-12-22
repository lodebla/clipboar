import { describe, expect, it, vi } from "vitest";
import SettingsSegmented from "../../../src/components/settings/SettingsSegmented";
import { key, query, queryAll, renderComponent, text } from "../preact-dom";

const options = [
  { label: "Compatta", value: "compact" },
  { label: "Dettagliata", value: "detailed" },
];

describe("SettingsSegmented", () => {
  it("exposes the selected segment as a labeled radio group", () => {
    const { container } = renderComponent(SettingsSegmented, {
      modelValue: "compact",
      label: "Densità elenco",
      options,
      helper: "Mostra le informazioni essenziali.",
    });

    const group = query(container, '[role="radiogroup"]');
    expect(group.getAttribute("aria-labelledby")).toBe(
      query(container, ".settings-control__label").id,
    );
    const radios = queryAll(container, '[role="radio"]');
    expect(radios.map(text)).toEqual(["Compatta", "Dettagliata"]);
    expect(radios[0].getAttribute("aria-checked")).toBe("true");
    expect(text(query(container, ".settings-segmented__helper"))).toBe(
      "Mostra le informazioni essenziali.",
    );
  });

  it("moves and selects with arrow keys while sliding the thumb", async () => {
    const onChange = vi.fn();
    const { container, rerender } = renderComponent(SettingsSegmented, {
      modelValue: "compact", label: "Densità elenco", options, onChange,
    });

    await key(query(container, '[role="radio"]'), { key: "ArrowRight" });

    expect(onChange.mock.calls).toEqual([["detailed"]]);
    await rerender({ modelValue: "detailed" });
    expect(queryAll(container, '[role="radio"]')[1].getAttribute("aria-checked")).toBe("true");
    expect(query(container, ".cb-segmented").style.getPropertyValue("--cb-segment-index")).toBe("1");
  });
});
