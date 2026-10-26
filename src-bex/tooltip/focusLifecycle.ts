import { isTextInputElement } from "./targeting";

export function getRestorableInput(
  target: HTMLElement | null,
  documentRef: Document = document,
): HTMLElement | null {
  return target && documentRef.contains(target) && isTextInputElement(target)
    ? target
    : null;
}

export function restoreInputFocus(
  target: HTMLElement | null,
  documentRef: Document = document,
): boolean {
  const input = getRestorableInput(target, documentRef);
  if (!input) return false;
  input.focus({ preventScroll: true });
  return true;
}
