import { afterEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { useState } from "preact/hooks";
import { Select } from "../../../src-bex/ui/Select";
import { SegmentedControl } from "../../../src-bex/ui/SegmentedControl";

const container = document.createElement("div");
document.body.appendChild(container);

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function key(target: Element, value: string) {
  const event = new KeyboardEvent("keydown", {
    key: value,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

afterEach(() => {
  render(null, container);
  container.replaceChildren();
  document.querySelectorAll(".cb-select-layer").forEach((node) => node.remove());
  vi.restoreAllMocks();
});

describe("SegmentedControl", () => {
  it("uses equal-width radio options and moves selection with keyboard controls", async () => {
    const onChange = vi.fn();
    render(
      h(SegmentedControl, {
        "aria-label": "Formato data",
        value: "relative",
        options: [
          { value: "relative", label: "Relativa" },
          { value: "absolute", label: "Assoluta" },
        ],
        onChange,
      }),
      container,
    );

    const group = container.querySelector('[role="radiogroup"]')!;
    const radios = Array.from(group.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(group.getAttribute("aria-label")).toBe("Formato data");
    expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1]);

    radios[0]!.focus();
    await act(async () => { key(radios[0]!, "ArrowRight"); });
    expect(onChange).toHaveBeenLastCalledWith("absolute", radios[1]);
    expect(document.activeElement).toBe(radios[1]);
    await act(async () => { key(radios[1]!, "Home"); });
    expect(onChange).toHaveBeenLastCalledWith("relative", radios[0]);
    expect(document.activeElement).toBe(radios[0]);
  });
});

describe("Select", () => {
  const options = [
    { value: "all", label: "Tutti" },
    { value: "unpinned", label: "Non fissati", description: "Clip senza fissaggio" },
    { value: "pinned", label: "Fissati" },
  ];

  function renderSelect(onChange = vi.fn()) {
    render(
      h(Select, {
        "aria-label": "Filtro fissaggio",
        value: "all",
        options,
        onChange,
      }),
      container,
    );
    return {
      onChange,
      trigger: container.querySelector<HTMLButtonElement>('[aria-label="Filtro fissaggio"]')!,
    };
  }

  it("opens as a listbox, supports typeahead, and returns focus after choosing", async () => {
    const { onChange, trigger } = renderSelect();
    expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    await act(async () => { key(trigger, "ArrowDown"); });
    await settle();
    const listbox = document.querySelector<HTMLElement>('[role="listbox"][aria-label="Filtro fissaggio"]')!;
    expect(listbox).not.toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(listbox.getAttribute("aria-activedescendant")).toBe(
      listbox.querySelector('[aria-selected="true"]')?.id,
    );
    expect(document.activeElement).toBe(listbox);

    await act(async () => { key(listbox, "n"); });
    const active = listbox.querySelector(`[id="${listbox.getAttribute("aria-activedescendant")}"]`);
    expect(onChange).not.toHaveBeenCalled();
    expect(active?.textContent).toContain("Clip senza fissaggio");

    await act(async () => { key(listbox, "Enter"); });
    expect(onChange).toHaveBeenCalledWith("unpinned", trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("closes only its menu on Escape and closes on outside pointerdown", async () => {
    const { trigger } = renderSelect();
    await act(async () => trigger.click());
    await settle();
    const listbox = document.querySelector<HTMLElement>('[role="listbox"][aria-label="Filtro fissaggio"]')!;

    await act(async () => { key(listbox, "Escape"); });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    await act(async () => trigger.click());
    await settle();
    await act(async () => {
      document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("requests default results every time a searchable select opens", async () => {
    const onSearch = vi.fn();
    function SearchableSelect() {
      const [results, setResults] = useState(options);
      return h(Select, {
        "aria-label": "Cerca clip",
        value: null,
        options: results,
        onChange: vi.fn(),
        searchable: true,
        instantClose: true,
        onSearch: query => {
          onSearch(query);
          setResults(options.filter(option => option.label.toLocaleLowerCase().includes(query.toLocaleLowerCase())));
        },
      });
    }
    render(h(SearchableSelect, {}), container);
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Cerca clip"]')!;
    await act(async () => trigger.click());
    await settle();
    const search = document.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      search.value = "non";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(Array.from(document.querySelectorAll('[role="option"]'), option => option.textContent)).toEqual(["Non fissatiClip senza fissaggio"]);
    await act(async () => { key(search, "Escape"); });
    await act(async () => trigger.click());
    await settle();

    expect(document.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe("");
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(options.length);
    expect(onSearch.mock.calls).toEqual([[""], ["non"], [""]]);
  });

  it("flips the popover above a trigger near the viewport bottom", async () => {
    const { trigger } = renderSelect();
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      x: 10,
      y: 88,
      top: 88,
      left: 10,
      right: 130,
      bottom: 108,
      width: 120,
      height: 20,
      toJSON: () => ({}),
    } as DOMRect);
    vi.stubGlobal("innerHeight", 120);
    await act(async () => trigger.click());
    await settle();

    expect(document.querySelector('[role="listbox"][data-placement="top"]')).not.toBeNull();
  });
});
