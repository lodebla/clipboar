import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import PassphraseFields from "../../../src/components/PassphraseFields.vue";

describe("passphrase fields", () => {
  it("reveals policy issues only after touch and explains mismatch", async () => {
    const wrapper = mount(PassphraseFields, {
      props: { modelValue: "", repeat: "", prefix: "test" },
    });
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    await wrapper.get("input").trigger("blur");
    expect(wrapper.get('[role="alert"]').text()).toBeTruthy();
    await wrapper.setProps({ modelValue: "password123", repeat: "different" });
    await wrapper.findAll("input")[1]!.trigger("blur");
    expect(wrapper.text()).toContain("Le passphrase non corrispondono.");
  });
  it("toggles both secret fields without changing their values", async () => {
    const wrapper = mount(PassphraseFields, {
      props: {
        modelValue: "password123",
        repeat: "password123",
        prefix: "test",
      },
    });
    await wrapper.get("button").trigger("click");
    expect(wrapper.get("button").attributes("aria-pressed")).toBe("true");
    expect(
      wrapper
        .findAll("input")
        .every((input) => input.attributes("type") === "text"),
    ).toBe(true);
    expect(wrapper.get("input").element.value).toBe("password123");
  });
});
