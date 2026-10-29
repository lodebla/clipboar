import { useEffect, useId, useRef } from "preact/hooks";
import { Select } from "../../../src-bex/ui/Select";
import SettingsIcon from "./SettingsIcon";
import "./settings-controls.css";

export interface SettingsOption { label: string; value: string; description?: string; icon?: string }
export interface SettingsSelectProps {
  modelValue: string | null;
  options: readonly SettingsOption[];
  label: string;
  helper?: string;
  ariaLabel?: string;
  "aria-label"?: string;
  disabled?: boolean;
  dataTestid?: string;
  "data-testid"?: string;
  searchable?: boolean;
  searchLabel?: string;
  searchDebounce?: number;
  className?: string;
  class?: string;
  onChange?: (value: string) => void;
  onSearch?: (query: string) => void;
}

export default function SettingsSelect(props: SettingsSelectProps) {
  const id = useId();
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const search = useRef(props.onSearch);
  search.current = props.onSearch;
  useEffect(() => () => clearTimeout(timer.current), []);
  const ariaLabel = props.ariaLabel ?? props["aria-label"];
  const options = props.options.map(option => ({ ...option, icon: option.icon ? <SettingsIcon name={option.icon} /> : undefined }));
  return <div class={`settings-control settings-select ${props.className ?? props.class ?? ""}`} data-testid={props.dataTestid ?? props["data-testid"]}>
    <span id={`${id}-label`} class="settings-control__label">{props.label}</span>
    <Select role="combobox" value={props.modelValue} options={options} aria-label={ariaLabel ?? props.label} aria-labelledby={ariaLabel ? undefined : `${id}-label`} aria-describedby={props.helper ? `${id}-helper` : undefined} listboxLabel={props.label} disabled={props.disabled} searchable={props.searchable} searchLabel={props.searchLabel} instantClose onChange={value => props.onChange?.(value)} onSearch={query => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => search.current?.(query.trim()), props.searchDebounce ?? 180);
    }} />
    {props.helper && <p id={`${id}-helper`} class="settings-control__helper">{props.helper}</p>}
  </div>;
}
