import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * No test may publish a desktop endpoint, socket, or link secret in the real
 * per-user native-host directory: every worker defaults to its own temp dir.
 * Tests that point the variable elsewhere restore this value, never delete it
 * (a runtime still starting in the background would fall back to the real dir).
 */
process.env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR ??= mkdtempSync(join(tmpdir(), "kb-test-native-host-"));
export const ISOLATED_NATIVE_HOST_CONFIG_DIR = process.env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR;
