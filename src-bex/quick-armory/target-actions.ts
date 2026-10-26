import type { HistoryPayload } from "../../src/shared/history-repository";
import { isTextInputElement } from "../tooltip/targeting";

export type ClipboardPayload = Pick<HistoryPayload, "content" | "type">;

function isValidTarget(target: HTMLElement | null): target is HTMLElement {
  return Boolean(target?.isConnected && isTextInputElement(target));
}

function insertImage(target: HTMLElement, imageData: string): void {
  const image = target.ownerDocument.createElement("img");
  image.src = imageData;
  image.style.maxWidth = "100%";
  image.style.maxHeight = "200px";

  target.focus();
  const selection = target.ownerDocument.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  const rangeContainer = range?.commonAncestorContainer;
  const rangeIsInsideTarget = Boolean(
    rangeContainer &&
      (rangeContainer === target ||
        target.contains(
          rangeContainer.nodeType === Node.ELEMENT_NODE
            ? rangeContainer
            : rangeContainer.parentNode,
        )),
  );

  if (range && selection && rangeIsInsideTarget) {
    range.deleteContents();
    range.insertNode(image);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    return;
  }

  target.appendChild(image);
}

/** Inserts plain text into the supplied live, writable target. */
export function insertTextIntoTarget(
  target: HTMLElement | null,
  content: string,
): boolean {
  if (!isValidTarget(target)) return false;

  if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") {
    const input = target as HTMLInputElement | HTMLTextAreaElement;
    if (input.selectionStart !== null && input.selectionEnd !== null) {
      const start = input.selectionStart;
      const end = input.selectionEnd;
      input.value = `${input.value.slice(0, start)}${content}${input.value.slice(end)}`;
      input.selectionStart = input.selectionEnd = start + content.length;
    } else {
      input.value = content;
    }
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  target.focus();
  const execCommand = target.ownerDocument.execCommand;
  if (typeof execCommand === "function") {
    try {
      return execCommand.call(target.ownerDocument, "insertText", false, content);
    } catch {
      return false;
    }
  }

  target.append(content);
  return true;
}

/** Copies the payload without returning or retaining its content. */
export async function copyPayload(payload: ClipboardPayload): Promise<boolean> {
  try {
    if (payload.type === "image" && payload.content.startsWith("data:image/")) {
      if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined")
        return false;
      const response = await fetch(payload.content);
      const blob = await response.blob();
      await navigator.clipboard.write([
        new ClipboardItem({ [blob.type]: blob }),
      ]);
      return true;
    }

    if (!navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(payload.content);
    return true;
  } catch {
    return false;
  }
}

/**
 * Outcome of an image paste: the target received it, it was copied for a manual
 * Ctrl+V because the target cannot hold images, or neither happened.
 */
export type ImagePasteResult = "inserted" | "copied" | "failed";

export interface ImagePasteOptions {
  /** Copy to the clipboard when the target cannot take the image (default true). */
  copyFallback?: boolean;
}

/** paste-to-active error: the field exists but cannot take an image (popup copies it). */
export const IMAGE_NOT_INSERTABLE = "image-not-insertable";

/** Decodes an image data URL into a File, as a real clipboard paste would carry it. */
function imageFileFromDataUrl(imageData: string): File | null {
  const match = /^data:(image\/[\w.+-]+)(;base64)?,(.*)$/s.exec(imageData);
  if (!match) return null;
  const [, mimeType, base64, body] = match;
  try {
    const bytes = base64
      ? Uint8Array.from(atob(body), (character) => character.charCodeAt(0))
      : new TextEncoder().encode(decodeURIComponent(body));
    const extension = mimeType.split("/")[1].split("+")[0];
    return new File([bytes], `image.${extension}`, { type: mimeType });
  } catch {
    return null;
  }
}

/**
 * Delivers the image to the page exactly like Ctrl+V does: a `paste` event whose
 * clipboardData carries the file. Editors and chat apps that accept images
 * (GitHub, Slack, Discord, Gmail, Notion…) handle it and call preventDefault.
 */
function dispatchImagePaste(target: HTMLElement, file: File): boolean {
  if (typeof DataTransfer === "undefined" || typeof ClipboardEvent === "undefined")
    return false;
  try {
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const event = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      composed: true,
      clipboardData: transfer,
    });
    target.focus();
    target.dispatchEvent(event);
    return event.defaultPrevented;
  } catch {
    return false;
  }
}

/**
 * Pastes an image into the target when possible: first through the page's own
 * paste handling, then as an <img> in a plain contenteditable. A target that
 * cannot hold images (plain input/textarea) gets the image on the clipboard.
 */
export async function pasteImageIntoTarget(
  target: HTMLElement | null,
  imageData: string,
  { copyFallback = true }: ImagePasteOptions = {},
): Promise<ImagePasteResult> {
  if (!isValidTarget(target)) return "failed";

  const file = imageFileFromDataUrl(imageData);
  if (file && dispatchImagePaste(target, file)) return "inserted";

  if (target.isContentEditable) {
    insertImage(target, imageData);
    return "inserted";
  }

  if (!copyFallback) return "failed";
  return (await copyPayload({ type: "image", content: imageData })) ? "copied" : "failed";
}
