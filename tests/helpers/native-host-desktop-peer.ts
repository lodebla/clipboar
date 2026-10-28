import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { NativeMessage, NativeProfileMode } from "../../src/shared/native-protocol";
import {
  createSecretProtector,
  desktopLinkEndpoint,
  writeDesktopEndpoint,
  writeLinkSecret,
} from "../../src-electron/sync/desktop-endpoint";
import { createLocalIpcServer, type RelayedDesktopRequest } from "../../src-electron/sync/local-ipc-server";

/** Controlled replies over the same authenticated socket server as Electron. */
export async function createNativeHostDesktopPeer(root: string, options: {
  profileMode?: NativeProfileMode;
} = {}) {
  const configDir = join(root, "config");
  const profileRoot = join(root, "profile");
  await mkdir(configDir, { recursive: true });
  const endpoint = desktopLinkEndpoint({ platform: process.platform, configDir, profileRoot });
  const secret = randomBytes(32);
  await writeLinkSecret(configDir, secret, createSecretProtector(process.platform));
  const forwarded: RelayedDesktopRequest[] = [];
  let profileMode = options.profileMode ?? "plain";
  const peer = {
    configDir,
    forwarded,
    reply: async (_request: RelayedDesktopRequest): Promise<unknown> => ({
      protocolVersion: 1,
      id: "desk-000001",
      type: "PUSH_OPERATIONS",
      replyTo: "ignored-by-host",
      operations: [],
    }),
    emit(message: unknown) { server.broadcast(message as NativeMessage); },
    sessions: () => server.sessions(),
    stop: () => server.close(),
    async restart(mode: NativeProfileMode) {
      await server.close();
      profileMode = mode;
      await server.start();
    },
  };
  const server = createLocalIpcServer({
    endpoint,
    secret,
    profileMode: () => profileMode,
    handle: async (request) => {
      forwarded.push(request);
      return await peer.reply(request) as NativeMessage;
    },
  });
  // The descriptor can remain plain while ready reports unknown: the host
  // must fail closed on the live peer's authoritative encryption mode.
  await writeDesktopEndpoint(configDir, {
    schemaVersion: 1,
    profileId: "profile-1",
    profileRoot,
    profileMode: "plain",
    endpoint,
    mailboxQuotaBytes: 1 << 20,
  });
  await server.start();
  return peer;
}
