import { h, render, type ComponentType } from "preact";
import { act } from "preact/test-utils";
import { afterEach } from "vitest";
import { setImmediate } from "node:timers";

type QueryRoot = Element | Document | DocumentFragment;
const cleanups = new Set<() => void>();

export function renderComponent<Props extends object>(
  Component: ComponentType<Props>,
  initialProps: NoInfer<Props> = {} as Props,
) {
  const container = document.createElement("div");
  document.body.append(container);
  let props = initialProps;
  let mounted = true;
  act(() => render(h(Component, props), container));

  function unmount() {
    if (!mounted) return;
    act(() => render(null, container));
    container.remove();
    cleanups.delete(unmount);
    mounted = false;
  }
  cleanups.add(unmount);

  return {
    container,
    async rerender(nextProps: Partial<Props>) {
      props = { ...props, ...nextProps };
      await act(async () => render(h(Component, props), container));
    },
    unmount,
  };
}

export function query<ElementType extends Element = HTMLElement>(
  root: QueryRoot,
  selector: string,
): ElementType {
  const element = root.querySelector<ElementType>(selector);
  if (!element) throw new Error(`Missing element: ${selector}`);
  return element;
}

export function queryAll<ElementType extends Element = HTMLElement>(
  root: QueryRoot,
  selector: string,
): ElementType[] {
  return Array.from(root.querySelectorAll<ElementType>(selector));
}

export function listboxFor(trigger: Element) {
  const id = trigger.getAttribute("aria-controls");
  const listbox = id ? trigger.ownerDocument.getElementById(id) : null;
  if (!listbox || listbox.getAttribute("role") !== "listbox") {
    throw new Error(`Missing controlled listbox: ${id ?? "(no aria-controls)"}`);
  }
  return listbox;
}

export function text(root: Node): string {
  return (root.textContent ?? "").trim();
}

export async function settle() {
  await act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  });
}

export async function click(element: HTMLElement) {
  await act(async () => element.click());
}

export async function key(element: Element, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(async () => { element.dispatchEvent(event); });
  return event;
}

export async function fire(element: Element, type: string) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  await act(async () => { element.dispatchEvent(event); });
  return event;
}

export async function input(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string | number | boolean,
) {
  await act(async () => {
    if (typeof value === "boolean" && element instanceof HTMLInputElement) {
      if (element.checked !== value) element.click();
      return;
    }
    element.value = String(value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
});
