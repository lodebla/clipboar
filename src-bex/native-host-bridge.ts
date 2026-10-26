import {
  createNativeMessageId,
  NATIVE_PROTOCOL_VERSION,
  NativeChunkAssembler,
  parseNativeMessage,
  splitNativeMessage,
  type DesktopLinkState,
  type HelloMessage,
  type MailboxState,
  type NativeErrorCode,
  type NativeMessage,
  type NativeProfileMode,
  type StatusMessage,
} from "../src/shared/native-protocol";
import type { SurfaceSyncStatus } from "../src/shared/surface-client";

/**
 * Browser side of the native relay. Keeps one native port
 * open, performs the versioned HELLO handshake, correlates replies to
 * requests, and reconnects with exponential backoff (capped at 30 s, with
 * jitter) whenever the host is missing, exits, or fails the handshake.
 * Messages above one frame travel as `CHUNK` sequences in both directions.
 * Every inbound message is validated before use; once the host reports (or
 * HELLO declares) an encrypted profile, plaintext sync bodies are rejected.
 */

export interface NativePortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: (port: unknown) => void): void };
}

export interface NativeBridgeStatus {
  sync: SurfaceSyncStatus;
  desktop?: DesktopLinkState;
  mailbox?: MailboxState;
  profile?: NativeProfileMode;
  /** Last failure code (never content); cleared by a successful handshake. */
  lastError?: NativeErrorCode | "HOST_UNAVAILABLE";
}

/** A request body: the bridge adds protocol version and id. */
export type NativeRequestBody = DistributiveOmit<
  Extract<
    NativeMessage,
    {
      type:
        | "PAIR_REQUEST"
        | "OPEN_KEY_SESSION"
        | "PUSH_OPERATIONS"
        | "PULL_OPERATIONS"
        | "ACK"
        | "LOCK"
        | "DIAGNOSTICS";
    }
  >,
  "protocolVersion" | "id" | "replyTo"
>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export class NativeRequestError extends Error {
  constructor(
    readonly code: NativeErrorCode | "NOT_CONNECTED" | "DISCONNECTED",
    readonly retryable: boolean,
  ) {
    super(code);
  }
}

export interface NativeHostBridge {
  start(): void;
  stop(): void;
  status(): NativeBridgeStatus;
  /** Sends a request after the handshake; resolves with its (non-ERROR) reply. */
  request(body: NativeRequestBody): Promise<NativeMessage>;
}

export interface NativeHostBridgeOptions {
  /** Opens the native port; throws when native messaging is unavailable. */
  connect(): NativePortLike;
  hello: Pick<HelloMessage, "client" | "profile">;
  onStatus?(status: NativeBridgeStatus): void;
  /** Unsolicited desktop messages (LOCK, PUSH_OPERATIONS). */
  onMessage?(message: NativeMessage): void;
  /** Reads (and thereby consumes) the browser's disconnect error, if any. */
  readDisconnectError?(port: unknown): string | undefined;
  random?: () => number;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  newId?: () => string;
  helloTimeoutMs?: number;
  requestTimeoutMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export const NATIVE_RECONNECT_BASE_MS = 1_000;
export const NATIVE_RECONNECT_MAX_MS = 30_000;

/**
 * Delay before reconnect attempt `attempt` (0-based): exponential, capped,
 * with "equal jitter" (half fixed, half random) so clients spread out but
 * never retry immediately.
 */
export function nativeReconnectDelay(
  attempt: number,
  random: () => number,
  baseMs = NATIVE_RECONNECT_BASE_MS,
  maxMs = NATIVE_RECONNECT_MAX_MS,
): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

interface PendingRequest {
  resolve(message: NativeMessage): void;
  reject(error: NativeRequestError): void;
  timer: unknown;
}

export function createNativeHostBridge(options: NativeHostBridgeOptions): NativeHostBridge {
  const random = options.random ?? Math.random;
  const setTimer = options.setTimeout ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = options.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const newId = options.newId ?? createNativeMessageId;
  const helloTimeoutMs = options.helloTimeoutMs ?? 10_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const declaredEncrypted = options.hello.profile?.mode === "encrypted";

  let running = false;
  let port: NativePortLike | null = null;
  let ready = false;
  let helloId: string | null = null;
  let helloTimer: unknown = null;
  let reconnectTimer: unknown = null;
  let attempt = 0;
  let current: NativeBridgeStatus = { sync: "offline" };
  const pending = new Map<string, PendingRequest>();
  const assembler = new NativeChunkAssembler();
  const encrypted = () => declaredEncrypted || current.profile === "encrypted";

  const linkStatus = (message: StatusMessage): NativeBridgeStatus => ({
    sync: message.status.desktop === "live" ? "live" : "offline",
    desktop: message.status.desktop,
    mailbox: message.status.mailbox,
    profile: message.status.profile,
  });

  /** Posts a message (as CHUNKs when large); false when it cannot be sent. */
  const post = (target: NativePortLike, message: NativeMessage): boolean => {
    const parts = splitNativeMessage(message, newId);
    if (!parts) return false;
    for (const part of parts) target.postMessage(part);
    return true;
  };

  const publish = (next: NativeBridgeStatus): void => {
    current = next;
    options.onStatus?.({ ...next });
  };

  const rejectPending = (code: "DISCONNECTED" | "NOT_CONNECTED"): void => {
    for (const [id, request] of pending) {
      clearTimer(request.timer);
      pending.delete(id);
      request.reject(new NativeRequestError(code, true));
    }
  };

  const scheduleReconnect = (): void => {
    if (!running || reconnectTimer !== null) return;
    const delay = nativeReconnectDelay(attempt, random, options.baseDelayMs, options.maxDelayMs);
    attempt += 1;
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  /** Drops the current port (if any) and retries later. */
  const drop = (lastError: NativeBridgeStatus["lastError"], sync: SurfaceSyncStatus): void => {
    const previous = port;
    port = null;
    ready = false;
    helloId = null;
    assembler.reset();
    if (helloTimer !== null) {
      clearTimer(helloTimer);
      helloTimer = null;
    }
    rejectPending("DISCONNECTED");
    if (previous) {
      try {
        previous.disconnect();
      } catch {
        // Already disconnected by the browser.
      }
    }
    publish({ sync, ...(lastError ? { lastError } : {}) });
    scheduleReconnect();
  };

  const onMessage = (owner: NativePortLike, value: unknown): void => {
    if (port !== owner) return;
    const parsed = parseNativeMessage(value, "to-browser", { requireEncryptedBodies: encrypted() });
    if (!parsed.ok) return; // Invalid host output is ignored, never trusted.
    const message = parsed.message;
    if (message.type === "CHUNK") {
      const assembly = assembler.accept(message.chunk);
      if (assembly.status === "complete") {
        const inner = assembly.value as { type?: unknown } | null;
        if (inner?.type !== "CHUNK") onMessage(owner, assembly.value);
      }
      return;
    }

    if (!ready) {
      if (message.replyTo !== helloId) return;
      if (message.type === "STATUS") {
        ready = true;
        attempt = 0;
        if (helloTimer !== null) {
          clearTimer(helloTimer);
          helloTimer = null;
        }
        publish(linkStatus(message));
      } else if (message.type === "ERROR") {
        drop(message.error.code, "error");
      }
      return;
    }

    if (message.replyTo !== undefined) {
      const request = pending.get(message.replyTo);
      if (!request) return;
      pending.delete(message.replyTo);
      clearTimer(request.timer);
      if (message.type === "ERROR") {
        request.reject(new NativeRequestError(message.error.code, message.error.retryable));
      } else {
        request.resolve(message);
      }
      return;
    }

    if (message.type === "STATUS") {
      publish(linkStatus(message));
      return;
    }
    options.onMessage?.(message);
  };

  function connect(): void {
    if (!running) return;
    let opened: NativePortLike;
    try {
      opened = options.connect();
    } catch {
      publish({ sync: "offline", lastError: "HOST_UNAVAILABLE" });
      scheduleReconnect();
      return;
    }
    port = opened;
    ready = false;
    publish({ sync: "connecting" });
    opened.onMessage.addListener((value) => onMessage(opened, value));
    opened.onDisconnect.addListener((disconnected) => {
      options.readDisconnectError?.(disconnected);
      if (port !== opened) return;
      drop("HOST_UNAVAILABLE", "offline");
    });
    helloId = newId();
    helloTimer = setTimer(() => {
      helloTimer = null;
      if (port === opened && !ready) drop("TIMEOUT", "error");
    }, helloTimeoutMs);
    try {
      post(opened, { protocolVersion: NATIVE_PROTOCOL_VERSION, id: helloId, type: "HELLO", ...options.hello });
    } catch {
      drop("HOST_UNAVAILABLE", "offline");
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      attempt = 0;
      connect();
    },
    stop() {
      if (!running) return;
      running = false;
      if (reconnectTimer !== null) {
        clearTimer(reconnectTimer);
        reconnectTimer = null;
      }
      const previous = port;
      port = null;
      ready = false;
      if (helloTimer !== null) {
        clearTimer(helloTimer);
        helloTimer = null;
      }
      rejectPending("DISCONNECTED");
      try {
        previous?.disconnect();
      } catch {
        // Already gone.
      }
      publish({ sync: "offline" });
    },
    status: () => ({ ...current }),
    request(body) {
      const target = port;
      if (!running || !target || !ready) {
        return Promise.reject(new NativeRequestError("NOT_CONNECTED", true));
      }
      const id = newId();
      const message = { protocolVersion: NATIVE_PROTOCOL_VERSION, id, ...body } as NativeMessage;
      return new Promise<NativeMessage>((resolve, reject) => {
        const timer = setTimer(() => {
          if (!pending.delete(id)) return;
          reject(new NativeRequestError("TIMEOUT", true));
        }, requestTimeoutMs);
        pending.set(id, { resolve, reject, timer });
        let sent: boolean;
        try {
          sent = post(target, message);
        } catch {
          pending.delete(id);
          clearTimer(timer);
          reject(new NativeRequestError("DISCONNECTED", true));
          return;
        }
        if (!sent) {
          pending.delete(id);
          clearTimer(timer);
          reject(new NativeRequestError("FRAME_TOO_LARGE", false));
        }
      });
    },
  };
}
