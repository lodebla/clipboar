import { Fragment, h } from "preact";
import { acceleratorKeyLabels } from "./shortcut-labels";
import "./ShortcutKeycaps.css";

export interface ShortcutKeycapsProps {
  accelerator: string;
}

export default function ShortcutKeycaps({ accelerator }: ShortcutKeycapsProps) {
  const keys = acceleratorKeyLabels(accelerator);
  return (
    <span className="keycaps" aria-label={keys.join(" + ")}>
      {keys.map((key, index) => (
        <Fragment key={index}>
          {index > 0 && <span aria-hidden="true">+</span>}
          <kbd>{key}</kbd>
        </Fragment>
      ))}
    </span>
  );
}
