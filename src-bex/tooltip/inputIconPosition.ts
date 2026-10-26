export type RectLike = Pick<DOMRectReadOnly, 'top' | 'right' | 'bottom' | 'left' | 'width' | 'height'>;

export const INPUT_ICON_HITBOX_SIZE = 24;
export const INPUT_ICON_INSET = 6;
const VIEWPORT_MARGIN = 4;

export type InputIconPosition = {
  left: number;
  top: number;
  visible: boolean;
};

function clamp(value: number, min: number, max: number) {
  if (max < min) return value;
  return Math.min(Math.max(value, min), max);
}

export function calculateInputIconPosition(
  rect: RectLike,
  viewportWidth: number,
  viewportHeight: number,
  hitboxSize = INPUT_ICON_HITBOX_SIZE,
  inset = INPUT_ICON_INSET,
): InputIconPosition {
  if (rect.width <= 0 || rect.height <= 0 || rect.bottom < 0 || rect.right < 0 || rect.top > viewportHeight || rect.left > viewportWidth) {
    return { left: 0, top: 0, visible: false };
  }

  const minInsideLeft = rect.left + inset;
  const maxInsideLeft = rect.right - hitboxSize - inset;
  const preferredLeft = minInsideLeft <= maxInsideLeft
    ? maxInsideLeft
    : rect.left + (rect.width - hitboxSize) / 2;

  const centeredTop = rect.top + (rect.height - hitboxSize) / 2;
  const minInsideTop = rect.top + inset;
  const maxInsideTop = rect.bottom - hitboxSize - inset;
  const preferredTop = minInsideTop <= maxInsideTop
    ? clamp(centeredTop, minInsideTop, maxInsideTop)
    : centeredTop;

  return {
    left: Math.round(clamp(preferredLeft, VIEWPORT_MARGIN, viewportWidth - hitboxSize - VIEWPORT_MARGIN)),
    top: Math.round(clamp(preferredTop, VIEWPORT_MARGIN, viewportHeight - hitboxSize - VIEWPORT_MARGIN)),
    visible: true,
  };
}
