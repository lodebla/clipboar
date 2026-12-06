/**
 * Pairing state shown on each surface (plan Task 13). No key material:
 * fingerprints are SHA-256 digests of public keys for the user to compare.
 */

/** Desktop Settings view exposed through typed Tauri commands. */
export interface DesktopPairingState {
  /** False when the Windows key store cannot protect the desktop identity. */
  available: boolean;
  desktopFingerprint: string | null;
  /** Active pairing code, if one is being shown. */
  code: { code: string; expiresAt: number } | null;
  /** Browsers that sent the code and await approval here. */
  pending: Array<{ pairingId: string; label: string; fingerprint: string; expiresAt: number }>;
  paired: Array<{ pairingId: string; label: string; fingerprint: string; pairedAt: number }>;
}

export type BrowserPairingStatus =
  | "unpaired"
  /** Code sent; the desktop user must approve this browser's fingerprint. */
  | "awaiting-desktop"
  /** Desktop approved; the user confirms the desktop fingerprint here. */
  | "awaiting-confirmation"
  | "paired"
  | "rejected"
  | "error";

/** Extension popup view (runtime messages `clipboard:native-pair*`). */
export interface BrowserPairingState {
  status: BrowserPairingStatus;
  browserFingerprint: string | null;
  desktopFingerprint?: string;
  /** Encrypted-profile session key held in memory/storage.session. */
  session: "none" | "open";
  /** Failure code (never content), e.g. NOT_CONNECTED, CODE_REJECTED. */
  error?: string;
  /** Deadline of a pending pairing (epoch ms). */
  expiresAt?: number;
}
