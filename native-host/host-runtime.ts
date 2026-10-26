import {
  createNativeError,
  createNativeMessageId,
  encodeNativeFrame,
  NATIVE_ERROR_MESSAGES,
  NATIVE_PROTOCOL_VERSION,
  NATIVE_REPLY_TYPE,
  NativeChunkAssembler,
  NativeMessageParser,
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

/**
 * Native host core (plan Task 11): decodes browser frames in wire order,
 * reassembles chunked transfers, validates every message, answers HELLO and
 * DIAGNOSTICS itself, and relays the rest to the desktop through a
 * `DesktopRelay`. Desktop replies and events are validated again and
 * re-issued in host-controlled form (canonical error texts, host STATUS) so
 * no free-form desktop string reaches the browser. Operation-carrying
 * requests fail closed until the profile's encryption mode is known; an
 * encrypted profile never relays plaintext sync bodies in either direction.
 * The host never stores or logs message bodies.
 */

export type RelayedRequest = Extract<
  NativeMessage,
  { type: "PAIR_REQUEST" | "OPEN_KEY_SESSION" | "PUSH_OPERATIONS" | "PULL_OPERATIONS" | "ACK" | "LOCK" }
>;

/** Link to the desktop app: live IPC or offline mailbox (Task 12). */
export interface DesktopRelay {
  state(): DesktopLinkState;
  mailbox(): MailboxState;
  /** Encryption mode of the desktop profile (from live IPC or the profile manifest). */
  profileMode(): NativeProfileMode;
  /**
   * Resolves with the desktop reply (any JSON; the host validates it) or
   * rejects with a `DesktopRelayError`.
   */
  forward(request: RelayedRequest): Promise<unknown>;
  /** Unsolicited desktop messages: STATUS (state changed), LOCK, PUSH_OPERATIONS. */
  onEvent(listener: (message: unknown) => void): () => void;
  close(): void;
}

export class DesktopRelayError extends Error {
  constructor(
    readonly code: NativeErrorCode,
    readonly retryable: boolean,
  ) {
    super(code);
  }
}

/** Relay used until Task 12 wires live IPC and the mailbox: desktop offline. */
export function createOfflineDesktopRelay(): DesktopRelay {
  return {
    state: () => "offline",
    mailbox: () => "unavailable",
    profileMode: () => "unknown",
    forward: async () => {
      throw new DesktopRelayError("DESKTOP_UNAVAILABLE", true);
    },
    onEvent: () => () => undefined,
    close: () => undefined,
  };
}

export interface NativeHostRuntime {
  push(chunk: Uint8Array): void;
  close(): void;
}

export interface NativeHostRuntimeOptions {
  write(frame: Uint8Array): void;
  relay: DesktopRelay;
  hostVersion: string;
  /** Deadline for a relayed request. */
  requestTimeoutMs?: number;
  newId?: () => string;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const OPERATION_TYPES = new Set(["PUSH_OPERATIONS", "PULL_OPERATIONS", "ACK"]);
/** Desktop events the browser may receive (STATUS is re-issued by the host). */
const DESKTOP_EVENT_TYPES = new Set(["LOCK", "PUSH_OPERATIONS"]);

export function createNativeHostRuntime(options: NativeHostRuntimeOptions): NativeHostRuntime {
  const newId = options.newId ?? createNativeMessageId;
  const setTimer = options.setTimeout ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = options.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let hello: HelloMessage | null = null;
  let closed = false;
  const counters = { framesIn: 0, framesOut: 0, errors: 0 };
  let lastErrorCode = "";
  const pendingTimers = new Set<unknown>();
  const assembler = new NativeChunkAssembler();

  /** The desktop is authoritative; the browser's declaration covers the offline case. */
  const profileMode = (): NativeProfileMode => {
    const desktop = options.relay.profileMode();
    if (desktop !== "unknown") return desktop;
    return hello?.profile?.mode ?? "unknown";
  };
  const encryptedSession = () =>
    options.relay.profileMode() === "encrypted" || hello?.profile?.mode === "encrypted";

  const emit = (message: NativeMessage): boolean => {
    if (closed) return false;
    const parts = splitNativeMessage(message, newId);
    if (!parts) return false;
    for (const part of parts) {
      const frame = encodeNativeFrame(part);
      if (!frame) return false;
      counters.framesOut += 1;
      options.write(frame);
    }
    return true;
  };

  const sendError = (code: NativeErrorCode, retryable: boolean, replyTo?: string, supportedVersions?: number[]) => {
    counters.errors += 1;
    lastErrorCode = code;
    emit(
      createNativeError(
        newId(),
        { code, message: NATIVE_ERROR_MESSAGES[code], retryable, ...(supportedVersions ? { supportedVersions } : {}) },
        replyTo,
      ),
    );
  };

  const status = (replyTo?: string): StatusMessage => ({
    protocolVersion: NATIVE_PROTOCOL_VERSION,
    id: newId(),
    type: "STATUS",
    ...(replyTo === undefined ? {} : { replyTo }),
    status: {
      hostVersion: options.hostVersion,
      desktop: options.relay.state(),
      mailbox: options.relay.mailbox(),
      profile: profileMode(),
    },
  });

  /** Validates a desktop-originated message and re-issues it in host form. */
  const deliver = (candidate: unknown, request?: RelayedRequest): void => {
    const replyTo = request?.id;
    const stamped = request && isObject(candidate) ? { ...candidate, replyTo } : candidate;
    const parsed = parseNativeMessage(stamped, "to-browser", { requireEncryptedBodies: encryptedSession() });
    if (!parsed.ok) {
      if (parsed.error.code === "PLAINTEXT_IN_ENCRYPTED_PROFILE") sendError(parsed.error.code, false, replyTo);
      else if (request) sendError("INTERNAL", true, replyTo);
      return;
    }
    const message = parsed.message;
    if (!request) {
      if (message.type === "STATUS") emit(status());
      else if (DESKTOP_EVENT_TYPES.has(message.type)) emit(message);
      return;
    }
    if (message.type === "ERROR") {
      sendError(message.error.code, message.error.retryable, replyTo);
      return;
    }
    if (message.type !== NATIVE_REPLY_TYPE[request.type]) {
      sendError("INTERNAL", true, replyTo);
      return;
    }
    const reply = message.type === "STATUS" ? status(replyTo) : message;
    if (!emit(reply)) sendError("RESPONSE_TOO_LARGE", false, replyTo);
  };

  const relay = (request: RelayedRequest): void => {
    let settled = false;
    const timer = setTimer(() => {
      pendingTimers.delete(timer);
      if (settled) return;
      settled = true;
      sendError("TIMEOUT", true, request.id);
    }, timeoutMs);
    pendingTimers.add(timer);
    const finish = (): boolean => {
      if (settled) return false;
      settled = true;
      pendingTimers.delete(timer);
      clearTimer(timer);
      return true;
    };
    options.relay.forward(request).then(
      (reply) => {
        if (finish()) deliver(reply, request);
      },
      (reason: unknown) => {
        if (!finish()) return;
        if (reason instanceof DesktopRelayError) sendError(reason.code, reason.retryable, request.id);
        else sendError("INTERNAL", true, request.id);
      },
    );
  };

  const handle = (value: unknown): void => {
    const parsed = parseNativeMessage(value, "to-host", { requireEncryptedBodies: encryptedSession() });
    if (!parsed.ok) {
      sendError(parsed.error.code, parsed.error.retryable, parsed.replyTo, parsed.error.supportedVersions);
      return;
    }
    const message = parsed.message;
    if (message.type === "CHUNK") {
      const assembly = assembler.accept(message.chunk);
      if (assembly.status === "invalid") sendError("TRANSFER_INVALID", false, assembly.transferId);
      else if (assembly.status === "complete") {
        if (isObject(assembly.value) && assembly.value.type === "CHUNK") {
          sendError("TRANSFER_INVALID", false, message.chunk.transferId);
        } else {
          handle(assembly.value);
        }
      }
      return;
    }
    if (message.type === "HELLO") {
      hello = message;
      emit(status(message.id));
      return;
    }
    if (!hello) {
      sendError("HANDSHAKE_REQUIRED", true, message.id);
      return;
    }
    if (message.type === "DIAGNOSTICS") {
      emit({
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        id: newId(),
        type: "DIAGNOSTICS",
        replyTo: message.id,
        diagnostics: {
          hostVersion: options.hostVersion,
          protocolVersion: NATIVE_PROTOCOL_VERSION,
          desktop: options.relay.state(),
          mailbox: options.relay.mailbox(),
          profile: profileMode(),
          framesIn: counters.framesIn,
          framesOut: counters.framesOut,
          errors: counters.errors,
          lastErrorCode,
        },
      });
      return;
    }
    // Operations fail closed until the encryption mode is known.
    if (OPERATION_TYPES.has(message.type) && profileMode() === "unknown") {
      sendError("PROFILE_UNKNOWN", true, message.id);
      return;
    }
    relay(message as RelayedRequest);
  };

  const parser = new NativeMessageParser();
  const unsubscribe = options.relay.onEvent((event) => deliver(event));

  return {
    push(chunk) {
      if (closed) return;
      for (const frame of parser.push(chunk)) {
        counters.framesIn += 1;
        if (frame.ok) handle(frame.value);
        else sendError(frame.code, false);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      for (const timer of pendingTimers) clearTimer(timer);
      pendingTimers.clear();
      unsubscribe();
      options.relay.close();
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
