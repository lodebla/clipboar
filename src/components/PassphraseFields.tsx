import { h } from "preact";
import { useState } from "preact/hooks";
import { Button } from "../../src-bex/ui/controls";
import {
  PASSPHRASE_MAX_LENGTH,
  PASSPHRASE_ISSUE_MESSAGES,
  passphraseIssue,
} from "../shared/passphrase-policy";
import "./PassphraseFields.css";

export interface PassphraseFieldsProps {
  modelValue: string;
  repeat: string;
  prefix: string;
  label?: string;
  repeatTestId?: string;
  busy?: boolean;
  attempted?: boolean;
  onChange?: (value: string) => void;
  onRepeatChange?: (value: string) => void;
}

export default function PassphraseFields({
  modelValue,
  repeat,
  prefix,
  label = "Passphrase (almeno 8 caratteri)",
  repeatTestId,
  busy = false,
  attempted = false,
  onChange,
  onRepeatChange,
}: PassphraseFieldsProps) {
  const [visible, setVisible] = useState(false);
  const [touched, setTouched] = useState(false);
  const [repeatTouched, setRepeatTouched] = useState(false);
  const issue = passphraseIssue(modelValue);

  return (
    <div className="passphrase-fields">
      <label htmlFor={`${prefix}-passphrase`}>{label}</label>
      <div className="secret-row">
        <input
          id={`${prefix}-passphrase`}
          data-testid={`${prefix}-passphrase`}
          value={modelValue}
          type={visible ? "text" : "password"}
          autoComplete="new-password"
          maxLength={PASSPHRASE_MAX_LENGTH * 2}
          disabled={busy}
          aria-describedby={`${prefix}-passphrase-issue`}
          onInput={(event) => {
            setTouched(true);
            onChange?.(event.currentTarget.value);
          }}
          onBlur={() => setTouched(true)}
        />
        <Button
          type="button"
          variant="ghost"
          data-testid={`${prefix}-toggle-visibility`}
          aria-pressed={visible}
          disabled={busy}
          onClick={() => setVisible((value) => !value)}
        >
          {visible ? "Nascondi" : "Mostra"}
        </Button>
      </div>
      {issue && (touched || attempted) && (
        <p
          id={`${prefix}-passphrase-issue`}
          data-testid={`${prefix}-passphrase-issue`}
          role="alert"
          aria-live="polite"
        >
          {PASSPHRASE_ISSUE_MESSAGES[issue]}
        </p>
      )}
      <label htmlFor={`${prefix}-repeat`}>Ripeti la passphrase</label>
      <input
        id={`${prefix}-repeat`}
        data-testid={repeatTestId || `${prefix}-repeat`}
        value={repeat}
        type={visible ? "text" : "password"}
        autoComplete="new-password"
        maxLength={PASSPHRASE_MAX_LENGTH * 2}
        disabled={busy}
        aria-describedby={`${prefix}-repeat-issue`}
        onInput={(event) => {
          setRepeatTouched(true);
          onRepeatChange?.(event.currentTarget.value);
        }}
        onBlur={() => setRepeatTouched(true)}
      />
      {repeat !== modelValue && (repeatTouched || attempted) && (
        <p
          id={`${prefix}-repeat-issue`}
          data-testid={`${prefix}-repeat-issue`}
          role="alert"
          aria-live="polite"
        >
          Le passphrase non corrispondono.
        </p>
      )}
    </div>
  );
}
