import { h } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
import { describe, expect, it, vi } from "vitest";
import DesktopShortcutControls from "../../../src/components/DesktopShortcutControls";
import { createDefaultDesktopSettings } from "../../../src/shared/desktop-settings";
import { click, key, query, queryAll, renderComponent, settle, text } from "../preact-dom";

describe("DesktopShortcutControls", () => {
  it("marks only the unavailable quick binding next to its row", () => {
    const { container } = renderComponent(DesktopShortcutControls, {
      bindings: createDefaultDesktopSettings().shortcuts, unavailable: ["pasteItem3"],
    });
    expect(text(query(container, '[data-shortcut-name="pasteItem3"] [role="status"]'))).toContain("Non disponibile");
    expect(container.querySelector('[data-shortcut-name="pasteItem2"] [role="status"]')).toBeNull();
    expect(query(container, "details").hasAttribute("open")).toBe(false);
    expect(queryAll(query(container, "details"), '[data-shortcut-name^="pasteItem"]')).toHaveLength(9);
  });

  it("shows Italian labels and current Electron shortcuts for every desktop action", () => {
    const bindings = { ...createDefaultDesktopSettings().shortcuts, toggleTooltip: "CommandOrControl+Shift+T" };
    const { container } = renderComponent(DesktopShortcutControls, { bindings });

    expect(text(query(container, '[data-shortcut-name="toggleTooltip"]'))).toContain("Apri/chiudi Tooltip");
    expect(text(query(container, '[data-shortcut-name="toggleTooltip"] .shortcut-key'))).toBe("CommandOrControl+Shift+T");
    expect(text(query(container, '[data-shortcut-name="toggleArmory"]'))).toContain("Apri/chiudi Quick Armory");
    expect(text(query(container, '[data-shortcut-name="pauseWatcher"]'))).toContain("Pausa/riprendi cattura appunti");
    expect(queryAll(container, ".edit-btn")).toHaveLength(12);
    expect(text(query(container, "summary"))).toBe("Incolla rapido");
    for (let index = 1; index <= 9; index++) {
      expect(text(query(container, `[data-shortcut-name="pasteItem${index}"]`))).toContain(`Control+Alt+${index}`);
    }
  });

  it("emits a desktop setting key and Electron accelerator after recording", async () => {
    const onUpdate = vi.fn();
    const { container } = renderComponent(DesktopShortcutControls, { bindings: createDefaultDesktopSettings().shortcuts, onUpdate });
    await click(query(container, '[aria-label="Modifica scorciatoia: Apri/chiudi Quick Armory"]'));
    await settle();
    await key(query(container, 'input[aria-label="Scorciatoia: Apri/chiudi Quick Armory"]'), { key: "a", ctrlKey: true, shiftKey: true });

    expect(onUpdate.mock.calls).toEqual([["toggleArmory", "CommandOrControl+Shift+A"]]);
    expect(container.querySelector("input")).toBeNull();
    expect(text(query(container, '[data-shortcut-name="toggleArmory"] .shortcut-key'))).toBe("CommandOrControl+Shift+K");
  });

  it("disables edit controls while a save is pending without hiding them", () => {
    const { container } = renderComponent(DesktopShortcutControls, { bindings: createDefaultDesktopSettings().shortcuts, disabled: true });
    expect(queryAll(container, ".edit-btn")).toHaveLength(12);
    expect(queryAll(container, ".edit-btn[disabled]")).toHaveLength(12);
  });

  it("keeps focus on the shortcut during save and restores its edit button afterward", async () => {
    const bindings = createDefaultDesktopSettings().shortcuts;
    let finishSaving!: () => void;
    function Harness() {
      const [busy, setBusy] = useState(false);
      finishSaving = () => setBusy(false);
      return h(DesktopShortcutControls, { bindings, disabled: busy, onUpdate: () => setBusy(true) });
    }
    const { container } = renderComponent(Harness);
    const row = query(container, '[data-shortcut-name="toggleArmory"]');

    await click(query(row, ".edit-btn"));
    await settle();
    await key(query(row, 'input[aria-label="Scorciatoia: Apri/chiudi Quick Armory"]'), { key: "a", ctrlKey: true, shiftKey: true });
    await settle();

    expect(document.activeElement).toBe(row);
    expect(query<HTMLButtonElement>(row, ".edit-btn").disabled).toBe(true);

    await act(async () => finishSaving());
    await settle();
    expect(document.activeElement).toBe(query(row, ".edit-btn"));
  });

  it("does not take focus back if the user moved elsewhere before save finished", async () => {
    const bindings = createDefaultDesktopSettings().shortcuts;
    const { promise: save, resolve: resolveSave } = Promise.withResolvers<void>();
    function Harness() {
      const [busy, setBusy] = useState(false);
      return h("div", null,
        h("button", { type: "button", "data-focus-target": "other" }, "Other control"),
        h(DesktopShortcutControls, {
          bindings, disabled: busy,
          onUpdate: () => {
            setBusy(true);
            void save.then(() => setBusy(false));
          },
        }),
      );
    }
    const { container } = renderComponent(Harness);
    const row = query(container, '[data-shortcut-name="toggleTooltip"]');

    await click(query(row, ".edit-btn"));
    await settle();
    await key(query(row, 'input[aria-label="Scorciatoia: Apri/chiudi Tooltip"]'), { key: "t", ctrlKey: true, shiftKey: true });
    await settle();
    expect(document.activeElement).toBe(row);

    const otherControl = query(container, '[data-focus-target="other"]');
    otherControl.focus();
    expect(document.activeElement).toBe(otherControl);

    resolveSave();
    await settle();
    expect(document.activeElement).toBe(otherControl);
  });
});
