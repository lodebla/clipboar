import { h } from "preact";
import "./SetupProgress.css";

export interface SetupProgressProps {
  current: number;
  total: number;
  label: string;
  testId: string;
}

export default function SetupProgress({
  current,
  total,
  label,
  testId,
}: SetupProgressProps) {
  return (
    <div
      className="setup-progress"
      data-testid={testId}
      role="progressbar"
      aria-label={label}
      aria-valuemin={1}
      aria-valuemax={total}
      aria-valuenow={current}
    >
      {Array.from({ length: total }, (_, index) => {
        const position = index + 1;
        return (
          <span
            key={position}
            className={position <= current ? "active" : undefined}
            aria-current={position === current ? "step" : undefined}
          />
        );
      })}
    </div>
  );
}
