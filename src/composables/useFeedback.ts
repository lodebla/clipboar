import { useQuasar, type QNotifyCreateOptions } from "quasar";

/** The popup's single, deduplicated feedback channel. Keep call-site copy and timing. */
export function useFeedback() {
  const $q = useQuasar();
  const notify = (type: "positive" | "negative" | "info" | "warning", options: QNotifyCreateOptions) =>
    $q.notify({
      ...options,
      type,
      position: options.position ?? "top",
      group: options.group ?? `${type}:${options.message}`,
      classes: `cb-feedback cb-feedback--${type} ${options.classes ?? ""}`.trim(),
      attrs: { role: type === "negative" ? "alert" : "status", ...options.attrs },
      icon: type === "positive" ? "check" : options.icon,
    });
  return {
    success: (options: QNotifyCreateOptions) => notify("positive", options),
    error: (options: QNotifyCreateOptions) => notify("negative", options),
    info: (options: QNotifyCreateOptions) => notify("info", options),
    warning: (options: QNotifyCreateOptions) => notify("warning", options),
  };
}
