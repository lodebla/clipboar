import type { ComponentProps } from "preact";
import { describe, expect, it, vi } from "vitest";
import ShortcutRecorder from "../../../src/components/ShortcutRecorder";
import { click, key, query, renderComponent, settle, text } from "../preact-dom";

const shortcuts = [
  { name: "toggle-tooltip", label: "Apri/chiudi Tooltip", key: "Ctrl+Shift+V" },
  { name: "toggle-armory", label: "Apri/chiudi Quick Armory", key: "Ctrl+Shift+K" },
];

function renderRecorder(props: Partial<ComponentProps<typeof ShortcutRecorder>> = {}) {
  const onUpdate = vi.fn();
  return { ...renderComponent(ShortcutRecorder, { shortcuts, onUpdate, ...props }), onUpdate };
}

describe("ShortcutRecorder accessibility", () => {
  it("names each edit button after its shortcut and moves focus to the labelled recording field", async () => {
    const { container } = renderRecorder();
    const edit = query(container, 'button[aria-label="Modifica scorciatoia: Apri/chiudi Quick Armory"]');
    expect(edit.getAttribute("type")).toBe("button");
    expect(container.querySelector('button[aria-label="Modifica scorciatoia: Apri/chiudi Tooltip"]')).not.toBeNull();

    await click(edit);
    await settle();

    const field = query(container, "input");
    expect(field.getAttribute("aria-label")).toBe("Scorciatoia per Apri/chiudi Quick Armory");
    expect(document.activeElement).toBe(field);
  });

  it("announces a rejected combination and ties it to the field", async () => {
    const { container } = renderRecorder();
    await click(query(container, ".edit-btn"));
    await settle();
    await key(query(container, "input"), { key: "v" });

    const alert = query(container, '[role="alert"]');
    expect(text(alert)).toContain("modificatore");
    expect(query(container, "input").getAttribute("aria-describedby")).toBe(alert.id);
  });

  it("lets Escape leave the recording field and returns focus to its edit button", async () => {
    const { container, onUpdate } = renderRecorder();
    const edit = query(container, ".edit-btn");
    await click(edit);
    await settle();
    await key(query(container, "input"), { key: "Escape" });
    await settle();

    expect(container.querySelector("input")).toBeNull();
    expect(onUpdate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(edit);
  });

  it("records a valid combination without stealing other keys", async () => {
    const { container, onUpdate } = renderRecorder();
    await click(query(container, ".edit-btn"));
    await settle();
    await key(query(container, "input"), { key: "y", ctrlKey: true, shiftKey: true });

    expect(onUpdate.mock.calls).toEqual([["toggle-tooltip", "Ctrl+Shift+Y"]]);
    await settle();
    expect(document.activeElement).toBe(query(container, ".edit-btn"));
  });

  it("uses Electron accelerator names for desktop arrow, space, plus, and Meta keys", async () => {
    const { container, onUpdate, rerender } = renderRecorder({ mode: "desktop" });
    await click(query(container, '[aria-label="Modifica scorciatoia: Apri/chiudi Tooltip"]'));
    await key(query(container, "input"), { key: "ArrowUp", ctrlKey: true, shiftKey: true });
    expect(onUpdate.mock.calls[0]).toEqual(["toggle-tooltip", "CommandOrControl+Shift+Up"]);

    await rerender({ shortcuts: [{ ...shortcuts[0], key: "CommandOrControl+Shift+V" }, shortcuts[1]] });
    await click(query(container, '[aria-label="Modifica scorciatoia: Apri/chiudi Tooltip"]'));
    await settle();
    await key(query(container, "input"), { key: " ", metaKey: true });
    expect(onUpdate.mock.calls[1]).toEqual(["toggle-tooltip", "Meta+Space"]);

    await rerender({ shortcuts: [{ ...shortcuts[0], key: "CommandOrControl+Shift+V" }, shortcuts[1]] });
    await click(query(container, '[aria-label="Modifica scorciatoia: Apri/chiudi Tooltip"]'));
    await settle();
    await key(query(container, "input"), { key: "+", ctrlKey: true, shiftKey: true });
    expect(onUpdate.mock.calls[2]).toEqual(["toggle-tooltip", "CommandOrControl+Shift+Plus"]);

    await rerender({ shortcuts: [{ ...shortcuts[0], key: "CommandOrControl+Shift+V" }, shortcuts[1]] });
    await click(query(container, '[aria-label="Modifica scorciatoia: Apri/chiudi Tooltip"]'));
    await settle();
    await key(query(container, "input"), { key: "1", code: "Numpad1", ctrlKey: true });
    expect(onUpdate.mock.calls[3]).toEqual(["toggle-tooltip", "CommandOrControl+num1"]);

    await rerender({ shortcuts: [{ ...shortcuts[0], key: "CommandOrControl+Shift+V" }, shortcuts[1]] });
    await click(query(container, '[aria-label="Modifica scorciatoia: Apri/chiudi Tooltip"]'));
    await settle();
    await key(query(container, "input"), { key: "+", code: "NumpadAdd", ctrlKey: true });
    expect(onUpdate.mock.calls[4]).toEqual(["toggle-tooltip", "CommandOrControl+numadd"]);
  });

  it("keeps browser keypad shortcuts in the existing character format", async () => {
    const { container, onUpdate } = renderRecorder();
    await click(query(container, ".edit-btn"));
    await settle();
    await key(query(container, "input"), { key: "1", code: "Numpad1", ctrlKey: true });

    expect(onUpdate.mock.calls).toEqual([["toggle-tooltip", "Ctrl+1"]]);
  });

  it("keeps the displayed accelerator authoritative after emitting a proposed change", async () => {
    const { container, onUpdate } = renderRecorder();
    await click(query(container, ".edit-btn"));
    await settle();
    await key(query(container, "input"), { key: "y", ctrlKey: true, shiftKey: true });
    await settle();

    expect(container.querySelector("input")).toBeNull();
    expect(text(query(container, ".shortcut-key"))).toBe("Ctrl+Shift+V");
    expect(onUpdate.mock.calls).toEqual([["toggle-tooltip", "Ctrl+Shift+Y"]]);
  });

  it("does not bubble captured keys into the surrounding app shortcuts", async () => {
    const { container } = renderRecorder();
    const appKeydown = vi.fn();
    document.addEventListener("keydown", appKeydown);
    try {
      await click(query(container, ".edit-btn"));
      await settle();
      await key(query(container, "input"), { key: "y", ctrlKey: true, shiftKey: true });
      expect(appKeydown).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", appKeydown);
    }
  });

  it("keeps edit controls visible but inactive while disabled, unlike read-only mode", async () => {
    const { container, rerender } = renderRecorder({ disabled: true });
    const edit = query<HTMLButtonElement>(container, ".edit-btn");
    expect(edit.disabled).toBe(true);
    await click(edit);
    expect(container.querySelector("input")).toBeNull();

    await rerender({ readonly: true, disabled: false });
    expect(container.querySelector(".edit-btn")).toBeNull();
    expect(container.querySelector(".shortcut-info")).not.toBeNull();
  });

  it("rejects a duplicate desktop accelerator without emitting an update", async () => {
    const { container, onUpdate } = renderRecorder({
      mode: "desktop",
      shortcuts: [
        { name: "toggleTooltip", label: "Tooltip", key: "CommandOrControl+Shift+V" },
        { name: "toggleArmory", label: "Quick Armory", key: "CommandOrControl+Shift+K" },
      ],
    });
    await click(query(container, '[aria-label="Modifica scorciatoia: Tooltip"]'));
    await settle();
    await key(query(container, "input"), { key: "k", ctrlKey: true, shiftKey: true });

    expect(onUpdate).not.toHaveBeenCalled();
    expect(text(query(container, '[role="alert"]'))).toContain("CommandOrControl+Shift+K");
  });
});
