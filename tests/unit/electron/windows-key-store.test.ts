import { describe, expect, it } from "vitest";
import {
  createWindowsKeyStore,
  SafeStorageWindowsKeyStore,
  UnavailableWindowsKeyStore,
  type SafeStoragePort,
} from "../../../src-electron/crypto/windows-key-store";

/** Reversible fake of Electron `safeStorage` (DPAPI is opaque to callers). */
function fakeSafeStorage(available = true): SafeStoragePort {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.from(plain, "utf8").reverse(),
    decryptString: (encrypted) => Buffer.from(encrypted).reverse().toString("utf8"),
  };
}

const KEY = new Uint8Array(Array.from({ length: 32 }, (_, index) => index));

describe("DPAPI (safeStorage) Windows key store", () => {
  it("round-trips a key for the same purpose", async () => {
    const store = new SafeStorageWindowsKeyStore(fakeSafeStorage());
    const wrapped = await store.protect(KEY, "profile:slot:windows");
    expect(Buffer.from(wrapped).includes(Buffer.from(KEY))).toBe(false);
    await expect(store.unprotect(wrapped, "profile:slot:windows")).resolves.toEqual(KEY);
  });

  it("rejects a blob unwrapped for a different purpose", async () => {
    const store = new SafeStorageWindowsKeyStore(fakeSafeStorage());
    const wrapped = await store.protect(KEY, "profile:slot:windows");
    await expect(store.unprotect(wrapped, "profile:mailbox")).rejects.toMatchObject({
      code: "CORRUPT_WINDOWS_KEY_BLOB",
    });
  });

  it("fails closed when DPAPI encryption is unavailable", async () => {
    const store = new SafeStorageWindowsKeyStore(fakeSafeStorage(false));
    expect(store.available).toBe(false);
    await expect(store.protect(KEY, "p")).rejects.toMatchObject({
      code: "WINDOWS_KEY_STORE_UNAVAILABLE",
    });
  });

  it("uses DPAPI only on Windows", () => {
    expect(
      createWindowsKeyStore({ platform: "win32", safeStorage: fakeSafeStorage() }),
    ).toBeInstanceOf(SafeStorageWindowsKeyStore);
    expect(
      createWindowsKeyStore({ platform: "linux", safeStorage: fakeSafeStorage() }),
    ).toBeInstanceOf(UnavailableWindowsKeyStore);
  });
});
