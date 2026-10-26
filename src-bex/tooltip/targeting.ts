const SUPPORTED_INPUT_TYPES = ['text', 'email', 'password', 'search', 'url'];

function hasTagName(element: unknown): element is Element {
  return !!element && typeof (element as Element).tagName === 'string';
}

export function isTextInputElement(element: EventTarget | Element | null): element is HTMLElement {
  if (!hasTagName(element)) return false;
  if (!(element as HTMLElement).isConnected) return false;

  const tagName = element.tagName.toUpperCase();
  const htmlElement = element as HTMLElement;

  if (htmlElement.getAttribute('aria-readonly') === 'true') return false;

  if (tagName === 'INPUT') {
    const input = element as HTMLInputElement;
    if (input.disabled || input.readOnly) return false;
    const inputType = (input.type || 'text').toLowerCase();
    return SUPPORTED_INPUT_TYPES.includes(inputType);
  }

  if (tagName === 'TEXTAREA') {
    const textarea = element as HTMLTextAreaElement;
    if (textarea.disabled || textarea.readOnly) return false;
    return true;
  }

  return htmlElement.isContentEditable;
}

export function findActiveTextInput(root: Document | ShadowRoot = document): HTMLElement | null {
  const activeElement = root.activeElement;
  if (isTextInputElement(activeElement)) return activeElement;

  const shadowRoot = (activeElement as HTMLElement | null)?.shadowRoot;
  if (shadowRoot) return findActiveTextInput(shadowRoot);

  return null;
}
