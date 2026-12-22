import { useId } from "preact/hooks";
import { SegmentedControl } from "../../../src-bex/ui/SegmentedControl";
import "./settings-controls.css";

export interface SettingsSegmentedOption { label: string; value: string; description?: string }
export interface SettingsSegmentedProps {
  modelValue: string;
  options: readonly SettingsSegmentedOption[];
  label: string;
  helper?: string;
  ariaLabel?: string;
  "aria-label"?: string;
  disabled?: boolean;
  dataTestid?: string;
  "data-testid"?: string;
  className?: string;
  class?: string;
  onChange?: (value: string) => void;
}

export default function SettingsSegmented(props: SettingsSegmentedProps) {
  const id = useId();
  const helper = props.options.find(option => option.value === props.modelValue)?.description || props.helper;
  const hasHelper = props.helper || props.options.some(option => option.description);
  const ariaLabel = props.ariaLabel ?? props["aria-label"];
  return <div class={`settings-control settings-segmented ${props.className ?? props.class ?? ""}`} data-testid={props.dataTestid ?? props["data-testid"]}>
    <span id={`${id}-label`} class="settings-control__label">{props.label}</span>
    <SegmentedControl value={props.modelValue} options={props.options} aria-label={ariaLabel ?? props.label} aria-labelledby={ariaLabel ? undefined : `${id}-label`} aria-describedby={helper ? `${id}-helper` : undefined} disabled={props.disabled} onChange={value => props.onChange?.(value)} />
    {hasHelper && <p id={`${id}-helper`} class="settings-control__helper settings-segmented__helper" aria-live="polite">{helper}</p>}
  </div>;
}
