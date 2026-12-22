import { describe, expect, it } from "vitest";
import SetupProgress from "../../../src/components/SetupProgress";
import ShortcutKeycaps from "../../../src/components/ShortcutKeycaps";
import { acceleratorKeyLabels } from "../../../src/components/shortcut-labels";
import { query, queryAll, renderComponent, text } from "../preact-dom";

describe("shared setup controls", () => {
  it("announces progress and marks exactly one current step", async () => {
    const { container, rerender } = renderComponent(SetupProgress, {
      current: 1, total: 5, label: "Configurazione", testId: "onboarding-stepper",
    });
    expect(query(container, '[role="progressbar"]').getAttribute("aria-valuenow")).toBe("1");
    await rerender({ current: 3 });
    expect(queryAll(container, '[aria-current="step"]')).toHaveLength(1);
    expect(queryAll(container, ".active")).toHaveLength(3);
  });

  it("uses reusable Italian accelerator labels and separate keycaps", () => {
    expect(acceleratorKeyLabels("CommandOrControl+Shift+Up")).toEqual(["Ctrl", "Maiusc", "↑"]);
    const { container } = renderComponent(ShortcutKeycaps, {
      accelerator: "CommandOrControl+Shift+V",
    });
    expect(queryAll(container, "kbd").map(text)).toEqual(["Ctrl", "Maiusc", "V"]);
    expect(query(container, ".keycaps").getAttribute("aria-label")).toBe("Ctrl + Maiusc + V");
  });
});
