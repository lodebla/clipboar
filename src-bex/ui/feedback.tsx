import { IconCheck, IconX } from "@tabler/icons-preact";
import { useSyncExternalStore } from "preact/compat";
import { Button } from "./controls";
import "./feedback.css";

export interface FeedbackOptions {
  message: string;
  timeout?: number;
  position?: string;
  group?: string | boolean;
  classes?: string;
  attrs?: Record<string, string>;
  icon?: string;
  actions?: Array<{ label: string; color?: string; handler?: () => void }>;
}
export type FeedbackType = "positive" | "negative" | "info" | "warning";
interface FeedbackEntry { id: number; type: FeedbackType; options: FeedbackOptions; group: string | false }
let entries: FeedbackEntry[] = [];
let nextId = 0;
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const publish = () => listeners.forEach(listener => listener());

function dismiss(id: number) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  entries = entries.filter(entry => entry.id !== id);
  publish();
}

/** One deduplicated feedback channel for all application pages. */
export function notify(type: FeedbackType, options: FeedbackOptions): () => void {
  const group = options.group === false ? false : typeof options.group === "string" ? options.group : `${type}:${options.message}`;
  const previous = group && entries.find(entry => entry.group === group);
  if (previous) dismiss(previous.id);
  const id = ++nextId;
  entries = [...entries, { id, type, options, group }];
  const timeout = options.timeout ?? 3000;
  if (timeout > 0) timers.set(id, setTimeout(() => dismiss(id), timeout));
  publish();
  return () => dismiss(id);
}

export function FeedbackHost() {
  const current = useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => entries);
  return <div class="cb-feedback-host" aria-label="Notifiche">
    {current.map(entry => <div key={entry.id} {...entry.options.attrs} role={entry.type === "negative" ? "alert" : "status"} class={`cb-feedback cb-feedback--${entry.type} ${entry.options.classes ?? ""}`}>
      {entry.type === "positive" && <IconCheck size={18} stroke={1.75} aria-hidden="true" />}
      <span class="cb-feedback__message">{entry.options.message}</span>
      {entry.options.actions?.map(action => <Button key={action.label} onClick={() => { dismiss(entry.id); action.handler?.(); }}>{action.label}</Button>)}
      <Button aria-label="Chiudi notifica" className="cb-feedback__close" onClick={() => dismiss(entry.id)}><IconX size={16} stroke={1.75} aria-hidden="true" /></Button>
    </div>)}
  </div>;
}
