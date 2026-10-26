const ACCELERATOR_LABELS: Record<string, string> = {
  CommandOrControl: "Ctrl",
  Control: "Ctrl",
  Shift: "Maiusc",
  Meta: "Windows",
  Super: "Windows",
  Command: "Cmd",
  Up: "↑",
  Down: "↓",
  Left: "←",
  Right: "→",
  Space: "Spazio",
  Escape: "Esc",
  Plus: "+",
};

/** User-facing key labels; storage and recording keep the original accelerator. */
export function acceleratorKeyLabels(accelerator: string): string[] {
  return accelerator.split("+").map((key) => ACCELERATOR_LABELS[key] ?? key);
}
