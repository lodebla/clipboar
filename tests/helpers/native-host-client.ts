import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  NativeChunkAssembler,
  NativeMessageParser,
  splitNativeMessage,
  type DesktopLinkState,
  type MailboxState,
  type NativeMessage,
  type NativeProfileMode,
} from "../../src/shared/native-protocol";

export type HostMessage = Record<string, any>;
export const nativeHostPath = fileURLToPath(new URL(
  `../../dist/native-host/clipboard-manager-host${process.platform === "win32" ? ".exe" : ""}`,
  import.meta.url,
));

export function encodeHostFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

interface MessageWaiter {
  matches(message: HostMessage): boolean;
  resolve(message: HostMessage): void;
  reject(error: Error): void;
}

export interface NativeHostClient {
  /** Raw frames, including CHUNK frames, and reassembled logical messages. */
  readonly frames: HostMessage[];
  readonly messages: HostMessage[];
  readonly stdout: Buffer[];
  readonly stderr: Buffer[];
  state(): DesktopLinkState;
  profileMode(): NativeProfileMode;
  mailbox(): MailboxState;
  /** Structured protocol errors remain replies, not promise rejections. */
  forward(request: HostMessage): Promise<HostMessage>;
  write(bytes: Uint8Array): Promise<void>;
  waitFor(matches: (message: HostMessage) => boolean, description: string, options?: {
    timeoutMs?: number;
    after?: number;
  }): Promise<HostMessage>;
  onEvent(listener: (message: HostMessage) => void): () => void;
  close(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/** The browser side of the real executable; this never imports host internals. */
export async function createNativeHostClient(
  configDir: string,
  options: { hello?: HostMessage | false } = {},
): Promise<NativeHostClient> {
  const child = spawn(nativeHostPath, [], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, CLIPBOARD_NATIVE_HOST_CONFIG_DIR: configDir },
  });
  const frames: HostMessage[] = [];
  const messages: HostMessage[] = [];
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const waiters = new Set<MessageWaiter>();
  const listeners = new Set<(message: HostMessage) => void>();
  const parser = new NativeMessageParser();
  const assembler = new NativeChunkAssembler();
  let status: HostMessage = {};
  let failure: Error | undefined;
  let ended = false;
  let closing = false;

  const fail = (error: Error) => {
    failure = error;
    for (const waiter of waiters) waiter.reject(error);
    waiters.clear();
  };
  const deliver = (message: HostMessage) => {
    messages.push(message);
    if (message.type === "STATUS") status = message.status;
    for (const waiter of [...waiters]) {
      if (waiter.matches(message)) waiter.resolve(message);
    }
    if (message.replyTo === undefined) {
      for (const listener of listeners) listener(message);
    }
  };
  child.stdout.on("data", (chunk: Buffer) => {
    stdout.push(Buffer.from(chunk));
    for (const frame of parser.push(chunk)) {
      if (!frame.ok) {
        fail(new Error(`Native host emitted an invalid frame: ${frame.code}`));
        continue;
      }
      if (typeof frame.value !== "object" || frame.value === null || Array.isArray(frame.value)) {
        fail(new Error("Native host emitted a non-object protocol message"));
        continue;
      }
      const message = frame.value as HostMessage;
      frames.push(message);
      if (message.type !== "CHUNK") {
        deliver(message);
        continue;
      }
      const assembled = assembler.accept(message.chunk);
      if (assembled.status === "complete") deliver(assembled.value as HostMessage);
      else if (assembled.status === "invalid") fail(new Error("Native host emitted an invalid chunk transfer"));
    }
  });
  child.stderr.on("data", (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
  child.stdin.on("error", fail);
  const exit = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  const exited = exit.promise;
  child.once("error", (error) => {
    fail(error);
    exit.reject(error);
  });
  child.once("close", (code, signal) => {
    ended = true;
    // A log or truncated frame must not hide in the parser's unfinished tail.
    const wire = Buffer.concat(stdout);
    let offset = 0;
    while (offset < wire.length) {
      if (wire.length - offset < 4 || wire.readUInt32LE(offset) > wire.length - offset - 4) {
        fail(new Error("Native host stdout ended outside a complete protocol frame"));
        break;
      }
      offset += 4 + wire.readUInt32LE(offset);
    }
    for (const waiter of [...waiters]) {
      waiter.reject(failure ?? new Error(`Native host exited before replying (${code ?? signal})`));
    }
    if (failure) exit.reject(failure);
    else exit.resolve({ code, signal });
  });
  // A failed spawn can precede the caller awaiting close().
  void exited.catch(() => undefined);

  const client: NativeHostClient = {
    frames,
    messages,
    stdout,
    stderr,
    state: () => status.desktop ?? "offline",
    profileMode: () => status.profile ?? "unknown",
    mailbox: () => status.mailbox ?? "unavailable",
    async forward(request) {
      const after = messages.length;
      const parts = splitNativeMessage(request as NativeMessage);
      if (!parts) throw new Error("Test request exceeds the native transfer limit");
      for (const part of parts) await client.write(encodeHostFrame(part));
      return client.waitFor((message) => message.replyTo === request.id, `reply to ${request.id}`, { after });
    },
    write(bytes) {
      if (failure) return Promise.reject(failure);
      if (closing || ended) return Promise.reject(new Error("Native host stdin is closed"));
      const written = Promise.withResolvers<void>();
      child.stdin.write(bytes, (error) => error ? written.reject(error) : written.resolve());
      return written.promise;
    },
    waitFor(matches, description, { timeoutMs = 20_000, after = 0 } = {}) {
      const existing = messages.slice(after).find(matches);
      if (existing) return Promise.resolve(existing);
      if (failure) return Promise.reject(failure);
      const pending = Promise.withResolvers<HostMessage>();
      const finish = (error?: Error, message?: HostMessage) => {
        clearTimeout(timer);
        waiters.delete(waiter);
        if (error) pending.reject(error);
        else pending.resolve(message!);
      };
      const waiter: MessageWaiter = {
        matches,
        resolve: (message) => finish(undefined, message),
        reject: (error) => finish(error),
      };
      const timer = setTimeout(() => finish(new Error(`Native host did not send ${description}`)), timeoutMs);
      waiters.add(waiter);
      return pending.promise;
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    close() {
      if (!closing && !ended) {
        closing = true;
        // The pipe is owned only by this process: SIGKILL of a crash driver
        // also closes it, letting an orphaned host observe EOF and exit.
        child.stdin.end();
      }
      return exited;
    },
  };
  if (options.hello !== false) {
    try {
      const reply = await client.forward(options.hello ?? {
        protocolVersion: 1,
        id: "hello-test-0001",
        type: "HELLO",
        client: { kind: "chrome" },
      });
      if (reply.type !== "STATUS") throw new Error("Native host refused the test HELLO");
    } catch (error) {
      await client.close();
      throw error;
    }
  }
  return client;
}
