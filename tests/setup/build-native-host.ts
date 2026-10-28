import { buildNativeHost } from "../../scripts/build-native-host.mjs";

/** Every Vitest worker exercises the same release binary, built once per run. */
export default async function setup(): Promise<void> {
  await buildNativeHost();
}
