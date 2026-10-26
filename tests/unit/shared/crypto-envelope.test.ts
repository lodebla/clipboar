import { describe, expect, it } from "vitest";
import {
  decryptAesGcm,
  encodeBase64Url,
  encryptAesGcm,
  parseRepositoryEnvelope,
} from "../../../src/shared/crypto-envelope";

describe("repository crypto envelopes", () => {
  it("matches the AES-256-GCM known-answer vector", async () => {
    const key = new Uint8Array(32);
    const nonce = new Uint8Array(12);
    const ciphertext = await encryptAesGcm(
      key,
      nonce,
      new TextEncoder().encode("known-answer"),
      new TextEncoder().encode("aad"),
    );

    expect(encodeBase64Url(ciphertext)).toBe(
      "pckvSiNNCgB0OaChuSNCT32M4WBTyQGknnAW_A",
    );
    expect(
      new TextDecoder().decode(
        await decryptAesGcm(
          key,
          nonce,
          ciphertext,
          new TextEncoder().encode("aad"),
        ),
      ),
    ).toBe("known-answer");
  });

  it("rejects repository envelopes with invalid nonce, ciphertext, or AAD", () => {
    const base = {
      schemaVersion: 1,
      mode: "aes-256-gcm",
      keyVersion: 1,
      nonce: "AAAAAAAAAAAAAAAA",
      ciphertext: "AAAAAAAAAAAAAAAAAAAAAA",
      aad: {
        profileId: "profile-1",
        recordType: "clip",
        recordId: "clip-1",
        objectRevision: "generation-1",
        keyVersion: 1,
        schemaVersion: 1,
      },
    };

    expect(parseRepositoryEnvelope({ ...base, nonce: "bad" })).toBeNull();
    expect(parseRepositoryEnvelope({ ...base, ciphertext: "AA" })).toBeNull();
    expect(
      parseRepositoryEnvelope(
        {
          ...base,
          aad: { ...base.aad, recordId: "other" },
        },
        { profileId: "profile-1", recordId: "clip-1" },
      ),
    ).toBeNull();
  });
});
