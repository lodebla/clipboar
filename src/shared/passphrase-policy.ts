export const PASSPHRASE_MIN_LENGTH = 8;
export const PASSPHRASE_MAX_LENGTH = 1024;

export type PassphraseIssue = "empty" | "whitespace" | "too-short" | "too-long";
export type CryptoActionError =
  | "WRONG_PASSPHRASE"
  | "WRONG_RECOVERY_KEY"
  | "PASSPHRASE_INVALID"
  | "RECOVERY_MISMATCH"
  | "NO_PENDING_RECOVERY_KEY"
  | "ALREADY_ENCRYPTED"
  | "UNSUPPORTED_CRYPTO_MODE"
  | "BUSY"
  | "FAILED";

export const PASSPHRASE_ISSUE_MESSAGES: Record<PassphraseIssue, string> = {
  empty: "Inserisci una passphrase.",
  whitespace: "La passphrase non può contenere solo spazi.",
  "too-short": "Usa almeno 8 caratteri.",
  "too-long": "Usa al massimo 1024 caratteri.",
};

export function passphraseIssue(value: string): PassphraseIssue | null {
  if (value === "") return "empty";
  if (value.trim() === "") return "whitespace";
  let length = 0;
  for (const _character of value) {
    length += 1;
    if (length > PASSPHRASE_MAX_LENGTH) return "too-long";
  }
  return length < PASSPHRASE_MIN_LENGTH ? "too-short" : null;
}

export function normalizeRecoveryKey(value: string): string {
  const symbols = value.toUpperCase().replace(/[\s-]/g, "");
  return symbols.match(/.{1,5}/gu)?.join("-") ?? "";
}
