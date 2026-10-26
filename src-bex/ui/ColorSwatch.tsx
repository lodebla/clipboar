import { h } from "preact";

export function ColorSwatch({ color }: { color: string }) {
  return <span class="cb-color-swatch" aria-hidden="true"><span style={{ backgroundColor: color }} /></span>;
}

export const COLOR_SWATCH_CSS = `
  .cb-color-swatch { display: inline-block; position: relative; flex: none; width: 18px; height: 18px; border-radius: 4px; overflow: hidden; background: repeating-conic-gradient(var(--cb-surface) 0% 25%, color-mix(in srgb, var(--cb-text) 12%, var(--cb-surface)) 0% 50%) 0 / 8px 8px; vertical-align: middle; }
  .cb-color-swatch > span { display: block; width: 100%; height: 100%; }
  .cb-color-swatch::after { content: ""; position: absolute; inset: 0; border-radius: inherit; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cb-text) 24%, transparent); pointer-events: none; }
`;
