import { notify, type FeedbackOptions } from "../../src-bex/ui/feedback";

/** The popup's single, deduplicated feedback channel. Keep call-site copy and timing. */
export function useFeedback() {
  return feedback;
}

const feedback = {
  success: (options: FeedbackOptions) => notify("positive", options),
  error: (options: FeedbackOptions) => notify("negative", options),
  info: (options: FeedbackOptions) => notify("info", options),
  warning: (options: FeedbackOptions) => notify("warning", options),
};
