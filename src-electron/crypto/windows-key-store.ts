import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const AES_KEY_BYTES = 32;
const AES_NONCE_BYTES = 12;
const AES_TAG_BYTES = 16;

export interface WindowsKeyStore {
  readonly available: boolean;
  protect(value: Uint8Array, purpose: string): Promise<Uint8Array>;
  unprotect(value: Uint8Array, purpose: string): Promise<Uint8Array>;
}

/**
 * Port for the native Windows DPAPI/Credential Manager adapter.
 * The native implementation is injected by the Electron composition root;
 * this default is deliberately fail-closed on unsupported platforms.
 */
export class UnavailableWindowsKeyStore implements WindowsKeyStore {
  readonly available = false;

  async protect(_value: Uint8Array, _purpose: string): Promise<Uint8Array> {
    throw new WindowsKeyStoreError("WINDOWS_KEY_STORE_UNAVAILABLE");
  }

  async unprotect(_value: Uint8Array, _purpose: string): Promise<Uint8Array> {
    throw new WindowsKeyStoreError("WINDOWS_KEY_STORE_UNAVAILABLE");
  }
}

/**
 * In-memory adapter for deterministic unit fixtures and the Electron E2E
 * harness (which passes a fixed wrapping key); never used by production.
 */
export class MemoryWindowsKeyStore implements WindowsKeyStore {
  readonly available = true;
  private readonly wrappingKey: Buffer;

  constructor(wrappingKey: Uint8Array = randomBytes(AES_KEY_BYTES)) {
    if (wrappingKey.length !== AES_KEY_BYTES) {
      throw new Error("Memory key store wrapping key must be 32 bytes");
    }
    this.wrappingKey = Buffer.from(wrappingKey);
  }

  async protect(value: Uint8Array, purpose: string): Promise<Uint8Array> {
    const nonce = randomBytes(AES_NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.wrappingKey, nonce);
    cipher.setAAD(Buffer.from(purpose, "utf8"));
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(value)),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return new Uint8Array(Buffer.concat([nonce, ciphertext]));
  }

  async unprotect(value: Uint8Array, purpose: string): Promise<Uint8Array> {
    const bytes = Buffer.from(value);
    if (bytes.length < AES_NONCE_BYTES + AES_TAG_BYTES) {
      throw new WindowsKeyStoreError("CORRUPT_WINDOWS_KEY_BLOB");
    }
    const nonce = bytes.subarray(0, AES_NONCE_BYTES);
    const ciphertext = bytes.subarray(AES_NONCE_BYTES, -AES_TAG_BYTES);
    const tag = bytes.subarray(-AES_TAG_BYTES);
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.wrappingKey, nonce);
      decipher.setAAD(Buffer.from(purpose, "utf8"));
      decipher.setAuthTag(tag);
      return new Uint8Array(
        Buffer.concat([decipher.update(ciphertext), decipher.final()]),
      );
    } catch {
      throw new WindowsKeyStoreError("CORRUPT_WINDOWS_KEY_BLOB");
    }
  }
}

/** The slice of Electron's `safeStorage` (DPAPI on Windows) the adapter uses. */
export interface SafeStoragePort {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/**
 * Native Windows adapter: Electron `safeStorage` encrypts with DPAPI under the
 * current Windows user. DPAPI has no associated data, so the purpose is sealed
 * inside the protected blob and verified on unprotect; a blob wrapped for one
 * slot can never be accepted for another.
 */
export class SafeStorageWindowsKeyStore implements WindowsKeyStore {
  constructor(private readonly storage: SafeStoragePort) {}

  get available(): boolean {
    return this.storage.isEncryptionAvailable();
  }

  async protect(value: Uint8Array, purpose: string): Promise<Uint8Array> {
    if (!this.available) throw new WindowsKeyStoreError("WINDOWS_KEY_STORE_UNAVAILABLE");
    const sealed = JSON.stringify({
      v: 1,
      purpose,
      key: Buffer.from(value).toString("base64"),
    });
    return new Uint8Array(this.storage.encryptString(sealed));
  }

  async unprotect(value: Uint8Array, purpose: string): Promise<Uint8Array> {
    if (!this.available) throw new WindowsKeyStoreError("WINDOWS_KEY_STORE_UNAVAILABLE");
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.storage.decryptString(Buffer.from(value)));
    } catch {
      throw new WindowsKeyStoreError("CORRUPT_WINDOWS_KEY_BLOB");
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("v" in parsed) ||
      !("purpose" in parsed) ||
      !("key" in parsed) ||
      parsed.v !== 1 ||
      parsed.purpose !== purpose ||
      typeof parsed.key !== "string"
    ) {
      throw new WindowsKeyStoreError("CORRUPT_WINDOWS_KEY_BLOB");
    }
    return new Uint8Array(Buffer.from(parsed.key, "base64"));
  }
}

/**
 * Production key store: DPAPI through `safeStorage` on Windows. Other
 * platforms stay fail-closed (Linux `basic_text` is not a secret store).
 */
export function createWindowsKeyStore(options: {
  platform: NodeJS.Platform;
  safeStorage: SafeStoragePort;
}): WindowsKeyStore {
  return options.platform === "win32"
    ? new SafeStorageWindowsKeyStore(options.safeStorage)
    : new UnavailableWindowsKeyStore();
}

export class WindowsKeyStoreError extends Error {
  readonly code: "WINDOWS_KEY_STORE_UNAVAILABLE" | "CORRUPT_WINDOWS_KEY_BLOB";

  constructor(
    code: "WINDOWS_KEY_STORE_UNAVAILABLE" | "CORRUPT_WINDOWS_KEY_BLOB",
  ) {
    super(code);
    this.name = "WindowsKeyStoreError";
    this.code = code;
  }
}
