import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { nextTick } from "vue";
// @ts-expect-error The test tsconfig has no Vue SFC shim (vitest resolves the file through its Vue plugin).
import ShortcutRecorder from "../../../src/components/ShortcutRecorder.vue";

const shortcuts = [
  { name: "toggle-tooltip", label: "Apri/chiudi Tooltip", key: "Ctrl+Shift+V" },
  { name: "toggle-armory", label: "Apri/chiudi Quick Armory", key: "Ctrl+Shift+K" },
];

let wrapper: VueWrapper | undefined;

function mountRecorder() {
  wrapper = mount(ShortcutRecorder, {
    props: { shortcuts },
    attachTo: document.body,
    global: { stubs: { "q-space": true } },
  });
  return wrapper;
}

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
});

describe("ShortcutRecorder accessibility", () => {
  it("names each edit button after its shortcut and moves focus to the labelled recording field", async () => {
    const recorder = mountRecorder();
    const edit = recorder.get(
      'button[aria-label="Modifica scorciatoia: Apri/chiudi Quick Armory"]',
    );
    expect(edit.attributes("type")).toBe("button");
    expect(
      recorder
        .find('button[aria-label="Modifica scorciatoia: Apri/chiudi Tooltip"]')
        .exists(),
    ).toBe(true);

    await edit.trigger("click");
    await nextTick();

    const input = recorder.get("input");
    expect(input.attributes("aria-label")).toBe(
      "Scorciatoia per Apri/chiudi Quick Armory",
    );
    expect(document.activeElement).toBe(input.element);
  });

  it("announces a rejected combination and ties it to the field", async () => {
    const recorder = mountRecorder();
    await recorder.get(".edit-btn").trigger("click");
    await nextTick();

    await recorder.get("input").trigger("keydown", { key: "v" });

    const alert = recorder.get('[role="alert"]');
    expect(alert.text()).toContain("modificatore");
    expect(recorder.get("input").attributes("aria-describedby")).toBe(
      alert.attributes("id"),
    );
  });

  it("lets Escape leave the recording field and returns focus to its edit button", async () => {
    const recorder = mountRecorder();
    const edit = recorder.get(".edit-btn");
    await edit.trigger("click");
    await nextTick();

    await recorder.get("input").trigger("keydown", { key: "Escape" });
    await nextTick();

    expect(recorder.find("input").exists()).toBe(false);
    expect(recorder.emitted("update")).toBeUndefined();
    expect(document.activeElement).toBe(edit.element);
  });

  it("records a valid combination without stealing other keys", async () => {
    const recorder = mountRecorder();
    await recorder.get(".edit-btn").trigger("click");
    await nextTick();

    await recorder
      .get("input")
      .trigger("keydown", { key: "y", ctrlKey: true, shiftKey: true });

    expect(recorder.emitted("update")).toEqual([
      ["toggle-tooltip", "Ctrl+Shift+Y"],
    ]);
    await nextTick();
    expect(document.activeElement).toBe(recorder.find(".edit-btn").element);
  });

  it("uses Electron accelerator names for desktop arrow, space, plus, and Meta keys", async () => {
    const recorder = mount(ShortcutRecorder, {
      props: { shortcuts, mode: "desktop" },
      attachTo: document.body,
      global: { stubs: { "q-space": true } },
    });
    wrapper = recorder;

    await recorder
      .get('[aria-label="Modifica scorciatoia: Apri/chiudi Tooltip"]')
      .trigger("click");
    await recorder.get("input").trigger("keydown", {
      key: "ArrowUp",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(recorder.emitted("update")?.[0]).toEqual([
      "toggle-tooltip",
      "CommandOrControl+Shift+Up",
    ]);

    await recorder.setProps({
      shortcuts: [
        { ...shortcuts[0], key: "CommandOrControl+Shift+V" },
        shortcuts[1],
      ],
    });
    await recorder
      .get('[aria-label="Modifica scorciatoia: Apri/chiudi Tooltip"]')
      .trigger("click");
    await nextTick();
    await recorder.get("input").trigger("keydown", { key: " ", metaKey: true });
    expect(recorder.emitted("update")?.[1]).toEqual([
      "toggle-tooltip",
      "Meta+Space",
    ]);

    await recorder.setProps({
      shortcuts: [
        { ...shortcuts[0], key: "CommandOrControl+Shift+V" },
        shortcuts[1],
      ],
    });
    await recorder
      .get('[aria-label="Modifica scorciatoia: Apri/chiudi Tooltip"]')
      .trigger("click");
    await nextTick();
    await recorder.get("input").trigger("keydown", {
      key: "+",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(recorder.emitted("update")?.[2]).toEqual([
      "toggle-tooltip",
      "CommandOrControl+Shift+Plus",
    ]);

    await recorder.setProps({
      shortcuts: [
        { ...shortcuts[0], key: "CommandOrControl+Shift+V" },
        shortcuts[1],
      ],
    });
    await recorder
      .get('[aria-label="Modifica scorciatoia: Apri/chiudi Tooltip"]')
      .trigger("click");
    await nextTick();
    await recorder.get("input").trigger("keydown", {
      key: "1",
      code: "Numpad1",
      ctrlKey: true,
    });
    expect(recorder.emitted("update")?.[3]).toEqual([
      "toggle-tooltip",
      "CommandOrControl+num1",
    ]);

    await recorder.setProps({
      shortcuts: [
        { ...shortcuts[0], key: "CommandOrControl+Shift+V" },
        shortcuts[1],
      ],
    });
    await recorder
      .get('[aria-label="Modifica scorciatoia: Apri/chiudi Tooltip"]')
      .trigger("click");
    await nextTick();
    await recorder.get("input").trigger("keydown", {
      key: "+",
      code: "NumpadAdd",
      ctrlKey: true,
    });
    expect(recorder.emitted("update")?.[4]).toEqual([
      "toggle-tooltip",
      "CommandOrControl+numadd",
    ]);
  });

  it("keeps browser keypad shortcuts in the existing character format", async () => {
    const recorder = mountRecorder();
    await recorder.get(".edit-btn").trigger("click");
    await nextTick();
    await recorder.get("input").trigger("keydown", {
      key: "1",
      code: "Numpad1",
      ctrlKey: true,
    });

    expect(recorder.emitted("update")).toEqual([["toggle-tooltip", "Ctrl+1"]]);
  });

  it("keeps the displayed accelerator authoritative after emitting a proposed change", async () => {
    const recorder = mountRecorder();
    await recorder.get(".edit-btn").trigger("click");
    await nextTick();

    await recorder
      .get("input")
      .trigger("keydown", { key: "y", ctrlKey: true, shiftKey: true });
    await nextTick();

    expect(recorder.find("input").exists()).toBe(false);
    expect(recorder.get(".shortcut-key").text()).toBe("Ctrl+Shift+V");
    expect(recorder.emitted("update")).toEqual([
      ["toggle-tooltip", "Ctrl+Shift+Y"],
    ]);
  });

  it("does not bubble captured keys into the surrounding app shortcuts", async () => {
    const recorder = mountRecorder();
    const appKeydown = vi.fn();
    document.addEventListener("keydown", appKeydown);
    try {
      await recorder.get(".edit-btn").trigger("click");
      await nextTick();
      await recorder.get("input").trigger("keydown", {
        key: "y",
        ctrlKey: true,
        shiftKey: true,
      });
      expect(appKeydown).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", appKeydown);
    }
  });

  it("keeps edit controls visible but inactive while disabled, unlike read-only mode", async () => {
    const recorder = mount(ShortcutRecorder, {
      props: { shortcuts, disabled: true },
      attachTo: document.body,
      global: { stubs: { "q-space": true } },
    });
    wrapper = recorder;

    const edit = recorder.get(".edit-btn");
    expect(edit.attributes("disabled")).toBeDefined();
    await edit.trigger("click");
    expect(recorder.find("input").exists()).toBe(false);

    await recorder.setProps({ readonly: true, disabled: false });
    expect(recorder.find(".edit-btn").exists()).toBe(false);
    expect(recorder.find(".shortcut-info").exists()).toBe(true);
  });

  it("rejects a duplicate desktop accelerator without emitting an update", async () => {
    const recorder = mount(ShortcutRecorder, {
      props: {
        mode: "desktop",
        shortcuts: [
          {
            name: "toggleTooltip",
            label: "Tooltip",
            key: "CommandOrControl+Shift+V",
          },
          {
            name: "toggleArmory",
            label: "Quick Armory",
            key: "CommandOrControl+Shift+K",
          },
        ],
      },
      attachTo: document.body,
      global: { stubs: { "q-space": true } },
    });
    wrapper = recorder;

    await recorder
      .get('[aria-label="Modifica scorciatoia: Tooltip"]')
      .trigger("click");
    await nextTick();
    await recorder.get("input").trigger("keydown", {
      key: "k",
      ctrlKey: true,
      shiftKey: true,
    });

    expect(recorder.emitted("update")).toBeUndefined();
    expect(recorder.get('[role="alert"]').text()).toContain(
      "CommandOrControl+Shift+K",
    );
  });
});
