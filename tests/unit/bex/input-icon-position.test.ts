import { describe, expect, it } from 'vitest';
import { calculateInputIconPosition, INPUT_ICON_HITBOX_SIZE, INPUT_ICON_INSET } from '../../../src-bex/tooltip/inputIconPosition';

describe('input icon positioning', () => {
  it('anchors the icon inside the right side of a normal input', () => {
    const position = calculateInputIconPosition(
      { top: 100, right: 250, bottom: 140, left: 50, width: 200, height: 40 },
      1024,
      768,
    );

    expect(position).toEqual({
      left: 250 - INPUT_ICON_HITBOX_SIZE - INPUT_ICON_INSET,
      top: 108,
      visible: true,
    });
  });

  it('keeps the icon centered for narrow inputs instead of hanging off the border', () => {
    const position = calculateInputIconPosition(
      { top: 20, right: 34, bottom: 48, left: 10, width: 24, height: 28 },
      1024,
      768,
    );

    expect(position.left).toBe(10);
    expect(position.top).toBe(22);
    expect(position.visible).toBe(true);
  });

  it('hides the icon when the input is outside the viewport', () => {
    const position = calculateInputIconPosition(
      { top: 900, right: 250, bottom: 940, left: 50, width: 200, height: 40 },
      1024,
      768,
    );

    expect(position.visible).toBe(false);
  });
});
