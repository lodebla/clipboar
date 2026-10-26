const TEXT_INPUT_TYPES = new Set(["text", "email", "password", "search", "url"]);

function isTextSelectionControl(
  value: unknown,
): value is HTMLInputElement | HTMLTextAreaElement {
  if (!value || typeof (value as Element).tagName !== "string") return false;

  const element = value as HTMLInputElement | HTMLTextAreaElement;
  const tagName = element.tagName.toUpperCase();
  if (tagName === "TEXTAREA") return true;
  if (tagName !== "INPUT") return false;

  return TEXT_INPUT_TYPES.has((element.type || "text").toLowerCase());
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function extractCopiedText(
  event: ClipboardEvent,
  documentRef: Document = document,
  windowRef: Window = window,
): string {
  try {
    const clipboardText = event.clipboardData?.getData("text/plain");
    if (nonEmpty(clipboardText)) return clipboardText;

    const control = [event.target, documentRef.activeElement].find(
      isTextSelectionControl,
    );
    if (
      control &&
      control.selectionStart !== null &&
      control.selectionEnd !== null &&
      control.selectionEnd > control.selectionStart
    ) {
      const selected = control.value.slice(
        control.selectionStart,
        control.selectionEnd,
      );
      if (nonEmpty(selected)) return selected;
    }

    const selection = windowRef.getSelection();
    if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
      const selected = selection.toString();
      if (nonEmpty(selected)) return selected;
    }
  } catch {
    // Copy selection APIs are best effort and must not affect native copy.
  }

  return "";
}
