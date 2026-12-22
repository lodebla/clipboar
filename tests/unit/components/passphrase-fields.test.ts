import { describe, expect, it } from "vitest";
import PassphraseFields from "../../../src/components/PassphraseFields";
import { act } from "preact/test-utils";
import { click, query, queryAll, renderComponent, text } from "../preact-dom";

describe("passphrase fields", () => {
  it("reveals policy issues only after touch and explains mismatch", async () => {
    const { container, rerender } = renderComponent(PassphraseFields, {
      modelValue: "", repeat: "", prefix: "test",
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => {
      const field = query<HTMLInputElement>(container, "input");
      field.focus();
      field.blur();
    });
    expect(text(query(container, '[role="alert"]'))).toBeTruthy();
    await rerender({ modelValue: "password123", repeat: "different" });
    await act(async () => {
      const field = queryAll<HTMLInputElement>(container, "input")[1];
      field.focus();
      field.blur();
    });
    expect(text(container)).toContain("Le passphrase non corrispondono.");
  });

  it("toggles both secret fields without changing their values", async () => {
    const { container } = renderComponent(PassphraseFields, {
      modelValue: "password123", repeat: "password123", prefix: "test",
    });
    await click(query(container, "button"));
    expect(query(container, "button").getAttribute("aria-pressed")).toBe("true");
    expect(queryAll<HTMLInputElement>(container, "input").every(field => field.type === "text")).toBe(true);
    expect(query<HTMLInputElement>(container, "input").value).toBe("password123");
  });
});
