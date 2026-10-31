import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ClipboardDesktopApi } from "../types/desktop-bridge";
import {
  COMMAND_BINDINGS,
  EVENT_BINDINGS,
  decodeJsonText,
  type CommandMethod,
  type EventMethod,
} from "./bindings";
import { normalizeInvokeError } from "./errors";
import { IpcPayloadError, MAX_IPC_REQUEST_CHARS } from "./validation";

/** Facts only the native side knows; it injects them before the page loads. */
export interface DesktopRuntime {
  readonly imageDragSupported: boolean;
}

export interface TauriDesktopBridge {
  /** The frozen object installed as `window.clipboardDesktop`. */
  readonly api: ClipboardDesktopApi;
  /** Releases every live event listener; the page is going away. */
  dispose(): void;
}

/** A binding with its method-specific types erased; `call` only ever feeds it that method's arguments. */
interface ErasedCommand {
  readonly command: string;
  readonly request: (...args: never[]) => unknown;
  readonly reply: (result: unknown) => unknown;
  readonly maxRequestChars?: number;
}

interface ErasedEvent {
  readonly event: string;
  readonly parse: (payload: unknown) => unknown;
}

/**
 * Validates the arguments, sends them as one JSON text through the command's
 * fixed endpoint, and validates the JSON text that comes back. The reply of a
 * void command is discarded.
 */
async function call(binding: ErasedCommand, args: unknown[]): Promise<unknown> {
  const requestJson = JSON.stringify(binding.request(...(args as never[])));
  if (requestJson.length > (binding.maxRequestChars ?? MAX_IPC_REQUEST_CHARS)) {
    throw new IpcPayloadError();
  }
  let result: unknown;
  try {
    result = await invoke<string>(binding.command, { requestJson });
  } catch (error) {
    throw normalizeInvokeError(error);
  }
  return binding.reply(result);
}

/** Unlistens without letting a failing teardown surface as an unhandled rejection. */
function release(unlisten: UnlistenFn): void {
  const failed = (error: unknown): void => {
    console.warn("clipboardDesktop: unlisten failed", error);
  };
  try {
    Promise.resolve(unlisten()).catch(failed);
  } catch (error) {
    failed(error);
  }
}

/**
 * Registers `listener` for one backend event and returns its disposer
 * synchronously, although `listen` resolves later: a disposer that wins the
 * race unlistens as soon as the registration lands, and nothing is delivered
 * after disposal. Payloads that are not valid JSON text or fail `parse` are
 * dropped.
 */
function subscribe(
  event: string,
  parse: (payload: unknown) => unknown,
  listener: (payload: unknown) => void,
  live: Set<() => void>,
): () => void {
  if (typeof listener !== "function") throw new IpcPayloadError();

  let active = true;
  let unlisten: UnlistenFn | undefined;
  const dispose = (): void => {
    if (!active) return;
    active = false;
    live.delete(dispose);
    if (unlisten !== undefined) release(unlisten);
  };
  live.add(dispose);

  listen<unknown>(event, (message) => {
    if (!active) return;
    let payload: unknown;
    try {
      payload = parse(decodeJsonText(message.payload));
    } catch {
      return;
    }
    if (payload !== null) listener(payload);
  }).then(
    (registered) => {
      if (active) unlisten = registered;
      else release(registered);
    },
    (error: unknown) => {
      active = false;
      live.delete(dispose);
      console.error(`clipboardDesktop: cannot listen to ${event}`, error);
    },
  );
  return dispose;
}

/**
 * Builds the `ClipboardDesktopApi` facade over `invoke` and `listen`. The
 * returned object holds exactly the 61 command methods, the 7 event
 * subscriptions and `imageDragSupported`: neither `invoke` nor `listen` is
 * reachable through it.
 */
export function createTauriDesktopBridge(runtime: DesktopRuntime): TauriDesktopBridge {
  const live = new Set<() => void>();

  const commands = Object.fromEntries(
    Object.entries<ErasedCommand>(COMMAND_BINDINGS).map(([method, binding]) => [
      method,
      (...args: unknown[]) => call(binding, args),
    ]),
  );
  const events = Object.fromEntries(
    Object.entries<ErasedEvent>(EVENT_BINDINGS).map(([method, binding]) => [
      method,
      (listener: (payload: unknown) => void) =>
        subscribe(binding.event, binding.parse, listener, live),
    ]),
  );

  // The bindings are checked method by method against `ClipboardDesktopApi`
  // (see `CommandBinding`/`EventBinding`); this is the only place they are erased.
  const api = Object.freeze({
    imageDragSupported: runtime.imageDragSupported,
    ...(commands as Pick<ClipboardDesktopApi, CommandMethod>),
    ...(events as Pick<ClipboardDesktopApi, EventMethod>),
  });

  return {
    api,
    dispose() {
      for (const stop of [...live]) stop();
    },
  };
}
