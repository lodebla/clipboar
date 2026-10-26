import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { defineComponent, h, nextTick, ref } from "vue";
import DesktopShortcutControls from "../../../src/components/DesktopShortcutControls.vue";
import { createDefaultDesktopSettings } from "../../../src/shared/desktop-settings";

let wrapper: VueWrapper | undefined;

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
});

describe("DesktopShortcutControls", () => {
  it("marks only the unavailable quick binding next to its row", () => {
    wrapper = mount(DesktopShortcutControls, { props: {
      bindings: createDefaultDesktopSettings().shortcuts, unavailable: ["pasteItem3"],
    } });
    expect(wrapper.get('[data-shortcut-name="pasteItem3"] [role="status"]').text()).toContain("Non disponibile");
    expect(wrapper.find('[data-shortcut-name="pasteItem2"] [role="status"]').exists()).toBe(false);
    expect(wrapper.get("details").attributes("open")).toBeUndefined();
    expect(wrapper.get("details").findAll('[data-shortcut-name^="pasteItem"]')).toHaveLength(9);
  });
  it("shows Italian labels and current Electron shortcuts for every desktop action", () => {
    const bindings = {
      ...createDefaultDesktopSettings().shortcuts,
      toggleTooltip: "CommandOrControl+Shift+T",
    };
    wrapper = mount(DesktopShortcutControls, { props: { bindings } });

    expect(
      wrapper.get('[data-shortcut-name="toggleTooltip"]').text(),
    ).toContain("Apri/chiudi Tooltip");
    expect(
      wrapper.get('[data-shortcut-name="toggleTooltip"] .shortcut-key').text(),
    ).toBe("CommandOrControl+Shift+T");
    expect(wrapper.get('[data-shortcut-name="toggleArmory"]').text()).toContain(
      "Apri/chiudi Quick Armory",
    );
    expect(wrapper.get('[data-shortcut-name="pauseWatcher"]').text()).toContain(
      "Pausa/riprendi cattura appunti",
    );
    expect(wrapper.findAll(".edit-btn")).toHaveLength(12);
    expect(wrapper.get("summary").text()).toBe("Incolla rapido");
    for (let index = 1; index <= 9; index++) {
      expect(wrapper.get(`[data-shortcut-name="pasteItem${index}"]`).text()).toContain(`Control+Alt+${index}`);
    }
  });

  it("emits a desktop setting key and Electron accelerator after recording", async () => {
    wrapper = mount(DesktopShortcutControls, {
      props: { bindings: createDefaultDesktopSettings().shortcuts },
      attachTo: document.body,
    });
    const edit = wrapper.get(
      '[aria-label="Modifica scorciatoia: Apri/chiudi Quick Armory"]',
    );
    await edit.trigger("click");
    await nextTick();
    const field = wrapper.get(
      'input[aria-label="Scorciatoia: Apri/chiudi Quick Armory"]',
    );
    await field.trigger("keydown", { key: "a", ctrlKey: true, shiftKey: true });

    expect(wrapper.emitted("update")).toEqual([
      ["toggleArmory", "CommandOrControl+Shift+A"],
    ]);
    expect(wrapper.find("input").exists()).toBe(false);
    expect(
      wrapper.get('[data-shortcut-name="toggleArmory"] .shortcut-key').text(),
    ).toBe("CommandOrControl+Shift+K");
  });

  it("disables edit controls while a save is pending without hiding them", () => {
    wrapper = mount(DesktopShortcutControls, {
      props: {
        bindings: createDefaultDesktopSettings().shortcuts,
        disabled: true,
      },
    });

    expect(wrapper.findAll(".edit-btn")).toHaveLength(12);
    expect(wrapper.findAll(".edit-btn[disabled]")).toHaveLength(12);
  });

  it("keeps focus on the shortcut during save and restores its edit button afterward", async () => {
    const bindings = createDefaultDesktopSettings().shortcuts;
    const busy = ref(false);
    const Harness = defineComponent({
      setup() {
        return () =>
          h(DesktopShortcutControls, {
            bindings,
            disabled: busy.value,
            onUpdate: () => {
              busy.value = true;
            },
          });
      },
    });
    wrapper = mount(Harness, { attachTo: document.body });
    const row = wrapper.get('[data-shortcut-name="toggleArmory"]');

    await row.get(".edit-btn").trigger("click");
    await nextTick();
    await row
      .get('input[aria-label="Scorciatoia: Apri/chiudi Quick Armory"]')
      .trigger("keydown", {
        key: "a",
        ctrlKey: true,
        shiftKey: true,
      });
    await nextTick();

    expect(document.activeElement).toBe(row.element);
    expect(row.get(".edit-btn").attributes("disabled")).toBeDefined();

    busy.value = false;
    await nextTick();
    await nextTick();
    expect(document.activeElement).toBe(row.get(".edit-btn").element);
  });

  it("does not take focus back if the user moved elsewhere before save finished", async () => {
    const bindings = createDefaultDesktopSettings().shortcuts;
    const busy = ref(false);
    let resolveSave!: () => void;
    const save = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const Harness = defineComponent({
      setup() {
        return () =>
          h("div", [
            h(
              "button",
              { type: "button", "data-focus-target": "other" },
              "Other control",
            ),
            h(DesktopShortcutControls, {
              bindings,
              disabled: busy.value,
              onUpdate: () => {
                busy.value = true;
                void save.then(() => {
                  busy.value = false;
                });
              },
            }),
          ]);
      },
    });
    wrapper = mount(Harness, { attachTo: document.body });
    const row = wrapper.get('[data-shortcut-name="toggleTooltip"]');

    await row.get(".edit-btn").trigger("click");
    await nextTick();
    await row
      .get('input[aria-label="Scorciatoia: Apri/chiudi Tooltip"]')
      .trigger("keydown", {
        key: "t",
        ctrlKey: true,
        shiftKey: true,
      });
    await nextTick();
    expect(document.activeElement).toBe(row.element);

    const otherControl = wrapper.get('[data-focus-target="other"]');
    otherControl.element.focus();
    expect(document.activeElement).toBe(otherControl.element);

    resolveSave();
    await flushPromises();
    await nextTick();
    expect(document.activeElement).toBe(otherControl.element);
  });
});
