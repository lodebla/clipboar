import { isRecord } from "../shared/type-guards";
import { INVALID_IPC_PAYLOAD_CODE, IpcPayloadError } from "./validation";

/**
 * A native command rejected with a stable upper-snake `code`
 * (`SNIPPET_TAG_CONFLICT`, `HISTORY_EXPORT_TOO_LARGE`, ...). `message` keeps
 * the backend's complete `<CODE>: <description>` text, so callers match the
 * code with `includes` and may still show the description.
 */
export class DesktopCommandError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "DesktopCommandError";
    this.code = code;
  }
}

const GENERIC_FAILURE = "Desktop command failed";

const CODE = /^[A-Z][A-Z0-9_]*$/;
/** Leading `CODE`, either alone or followed by `:`. */
const LEADING_CODE = /^([A-Z][A-Z0-9_]*)(?::|$)/;

function fromText(text: string): Error {
  const trimmed = text.trim();
  if (trimmed === "") return new Error(GENERIC_FAILURE);
  const code = LEADING_CODE.exec(trimmed)?.[1];
  if (code === undefined) return new Error(trimmed);
  return code === INVALID_IPC_PAYLOAD_CODE
    ? new IpcPayloadError(trimmed)
    : new DesktopCommandError(code, trimmed);
}

function fromRecord(record: Record<string, unknown>): Error {
  const message = typeof record.message === "string" ? record.message.trim() : "";
  const { code } = record;
  if (typeof code !== "string" || !CODE.test(code)) return fromText(message);
  if (message === "") return fromText(code);
  const leadsWithCode = message === code || message.startsWith(`${code}:`);
  return fromText(leadsWithCode ? message : `${code}: ${message}`);
}

function fromString(text: string): Error {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) return fromRecord(parsed);
    } catch {
      // Prose that merely starts with a brace.
    }
  }
  return fromText(trimmed);
}

/**
 * Turns whatever `invoke` rejected with into the typed error callers see.
 *
 * The native side rejects with the text `<CODE>: <description>` (or a bare
 * `CODE`), possibly as a JSON-encoded `{ code, message }` object. A backend
 * INVALID_IPC_PAYLOAD becomes the same `IpcPayloadError` a local validation
 * failure throws; any other code becomes a `DesktopCommandError` that keeps the
 * full text as its message; text without a code stays a plain `Error`. Real
 * `Error` instances pass through untouched.
 */
export function normalizeInvokeError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (typeof error === "string") return fromString(error);
  if (isRecord(error)) return fromRecord(error);
  return new Error(GENERIC_FAILURE);
}
