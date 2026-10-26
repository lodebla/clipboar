import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import SetupProgress from "../../../src/components/SetupProgress.vue";
import ShortcutKeycaps from "../../../src/components/ShortcutKeycaps.vue";
import { acceleratorKeyLabels } from "../../../src/components/shortcut-labels";
describe("shared setup controls", () => {
  it("announces progress and marks exactly one current step", async () => {
    const wrapper = mount(SetupProgress, {
      props: {
        current: 1,
        total: 5,
        label: "Configurazione",
        testId: "onboarding-stepper",
      },
    });
    expect(
      wrapper.get('[role="progressbar"]').attributes("aria-valuenow"),
    ).toBe("1");
    await wrapper.setProps({ current: 3 });
    expect(wrapper.findAll('[aria-current="step"]')).toHaveLength(1);
    expect(wrapper.findAll(".active")).toHaveLength(3);
  });
  it("uses reusable Italian accelerator labels and separate keycaps", () => {
    expect(acceleratorKeyLabels("CommandOrControl+Shift+Up")).toEqual([
      "Ctrl",
      "Maiusc",
      "↑",
    ]);
    const wrapper = mount(ShortcutKeycaps, {
      props: { accelerator: "CommandOrControl+Shift+V" },
    });
    expect(wrapper.findAll("kbd").map((key) => key.text())).toEqual([
      "Ctrl",
      "Maiusc",
      "V",
    ]);
    expect(wrapper.get(".keycaps").attributes("aria-label")).toBe(
      "Ctrl + Maiusc + V",
    );
  });
});
