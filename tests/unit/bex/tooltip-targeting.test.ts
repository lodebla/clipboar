import { describe, expect, it } from 'vitest';
import { findActiveTextInput, isTextInputElement } from '../../../src-bex/tooltip/targeting';

function append(el: Element) {
  document.body.appendChild(el);
}

function cleanup(el?: Element) {
  if (el) el.remove();
}

describe('tooltip targeting', () => {
  // --- writable acceptance ---

  it('accepts text input', () => {
    const input = document.createElement('input');
    input.type = 'text';
    append(input);
    expect(isTextInputElement(input)).toBe(true);
    cleanup(input);
  });

  it('accepts email input', () => {
    const input = document.createElement('input');
    input.type = 'email';
    append(input);
    expect(isTextInputElement(input)).toBe(true);
    cleanup(input);
  });

  it('accepts password input', () => {
    const input = document.createElement('input');
    input.type = 'password';
    append(input);
    expect(isTextInputElement(input)).toBe(true);
    cleanup(input);
  });

  it('accepts search input', () => {
    const input = document.createElement('input');
    input.type = 'search';
    append(input);
    expect(isTextInputElement(input)).toBe(true);
    cleanup(input);
  });

  it('accepts url input', () => {
    const input = document.createElement('input');
    input.type = 'url';
    append(input);
    expect(isTextInputElement(input)).toBe(true);
    cleanup(input);
  });

  it('accepts textarea', () => {
    const textarea = document.createElement('textarea');
    append(textarea);
    expect(isTextInputElement(textarea)).toBe(true);
    cleanup(textarea);
  });

  it('accepts contenteditable div', () => {
    const div = document.createElement('div');
    div.contentEditable = 'true';
    append(div);
    expect(isTextInputElement(div)).toBe(true);
    cleanup(div);
  });

  it('accepts contenteditable plaintext-only', () => {
    const div = document.createElement('div');
    div.contentEditable = 'plaintext-only';
    append(div);
    expect(isTextInputElement(div)).toBe(true);
    cleanup(div);
  });

  it('recognizes firefox-wrapped inputs without instanceof HTMLElement', () => {
    const firefoxWrappedInput = {
      tagName: 'INPUT',
      type: 'text',
      isContentEditable: false,
      isConnected: true,
      getAttribute: () => null,
    } as unknown as Element;

    expect(isTextInputElement(firefoxWrappedInput)).toBe(true);
  });

  // --- rejection ---

  it('rejects unsupported input types', () => {
    const input = document.createElement('input');
    input.type = 'checkbox';
    append(input);
    expect(isTextInputElement(input)).toBe(false);
    cleanup(input);
  });

  it('rejects readonly input', () => {
    const input = document.createElement('input');
    input.type = 'text';
    input.readOnly = true;
    append(input);
    expect(isTextInputElement(input)).toBe(false);
    cleanup(input);
  });

  it('rejects readonly textarea', () => {
    const textarea = document.createElement('textarea');
    textarea.readOnly = true;
    append(textarea);
    expect(isTextInputElement(textarea)).toBe(false);
    cleanup(textarea);
  });

  it('rejects disabled input', () => {
    const input = document.createElement('input');
    input.type = 'text';
    input.disabled = true;
    append(input);
    expect(isTextInputElement(input)).toBe(false);
    cleanup(input);
  });

  it('rejects disabled textarea', () => {
    const textarea = document.createElement('textarea');
    textarea.disabled = true;
    append(textarea);
    expect(isTextInputElement(textarea)).toBe(false);
    cleanup(textarea);
  });

  it('rejects aria-readonly="true"', () => {
    const input = document.createElement('input');
    input.type = 'text';
    input.setAttribute('aria-readonly', 'true');
    append(input);
    expect(isTextInputElement(input)).toBe(false);
    cleanup(input);
  });

  it('rejects contenteditable="false"', () => {
    const div = document.createElement('div');
    div.contentEditable = 'false';
    append(div);
    expect(isTextInputElement(div)).toBe(false);
    cleanup(div);
  });

  it('rejects non-editable div', () => {
    const div = document.createElement('div');
    append(div);
    expect(isTextInputElement(div)).toBe(false);
    cleanup(div);
  });

  it('rejects disconnected element', () => {
    const input = document.createElement('input');
    input.type = 'text';
    expect(isTextInputElement(input)).toBe(false);
  });

  it('rejects null', () => {
    expect(isTextInputElement(null)).toBe(false);
  });

  // --- active input ---

  it('finds the focused input in the document', () => {
    const input = document.createElement('input');
    input.type = 'search';
    append(input);

    input.focus();

    expect(findActiveTextInput()).toBe(input);

    cleanup(input);
  });

  it('finds a focused input inside an open shadow root', () => {
    const host = document.createElement('div');
    const shadowRoot = host.attachShadow({ mode: 'open' });
    const input = document.createElement('input');
    shadowRoot.appendChild(input);
    append(host);

    input.focus();

    expect(findActiveTextInput()).toBe(input);

    cleanup(host);
  });

  it('does not find active input when focused element is readonly', () => {
    const input = document.createElement('input');
    input.type = 'text';
    input.readOnly = true;
    append(input);

    input.focus();

    expect(findActiveTextInput()).toBeNull();

    cleanup(input);
  });
});
