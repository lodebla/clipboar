import type { ComponentChildren } from "preact";
import { SELECT_CSS } from "../../src-bex/ui/Select";
import { SEGMENTED_CONTROL_CSS } from "../../src-bex/ui/SegmentedControl";
import { FeedbackHost } from "../../src-bex/ui/feedback";
import "../css/app.css";

export function SurfaceRoot({ children }: { children: ComponentChildren }) {
  return <><style>{SELECT_CSS + SEGMENTED_CONTROL_CSS}</style>{children}<FeedbackHost /></>;
}
