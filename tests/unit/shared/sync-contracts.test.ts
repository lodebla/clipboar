import { describe, expect, it } from 'vitest';
import {
  compareHybridLogicalClock,
  decodeBase64Url,
  parseSyncOperation,
} from '../../../src/shared/sync-contracts';

function createPlainOperation() {
  return {
    schemaVersion: 1,
    operationId: 'op-1',
    actorId: 'browser-1',
    clock: { wallTime: 1721000000000, counter: 0, actorId: 'browser-1' },
    kind: 'clip-upsert',
    targetId: 'clip-1',
    encryptedBody: { mode: 'none', body: { content: 'hello' } },
  };
}

// nonce decodes to exactly 12 bytes (96-bit GCM nonce), ciphertext to 19 bytes.
function createEncryptedOperation() {
  return {
    ...createPlainOperation(),
    operationId: 'op-2',
    fingerprint: 'hmac-fingerprint',
    encryptedBody: {
      mode: 'aes-256-gcm',
      keyVersion: 2,
      nonce: 'bm9uY2UtMTJieXQh',
      ciphertext: 'Y2lwaGVydGV4dC0yMC1ieXRlcw',
      aad: {
        profileId: 'profile-1',
        recordType: 'clip',
        recordId: 'clip-1',
        schemaVersion: 1,
      },
    },
  };
}

describe('sync contracts', () => {
  it('rejects malformed sync operations', () => {
    expect(
      parseSyncOperation({ operationId: '', kind: 'clip-upsert' }),
    ).toBeNull();
  });

  it('parses a plain-envelope operation', () => {
    const operation = parseSyncOperation(createPlainOperation());

    expect(operation).not.toBeNull();
    expect(operation?.kind).toBe('clip-upsert');
    expect(operation?.encryptedBody.mode).toBe('none');
    expect(operation?.fingerprint).toBeUndefined();
  });

  it('preserves surrounding whitespace in opaque identifiers', () => {
    const operation = createPlainOperation();
    operation.operationId = ' operation-1 ';
    operation.actorId = ' browser-1 ';
    operation.clock.actorId = ' browser-1 ';
    operation.targetId = ' clip-1 ';

    expect(parseSyncOperation(operation)).toMatchObject({
      operationId: ' operation-1 ',
      actorId: ' browser-1 ',
      clock: { actorId: ' browser-1 ' },
      targetId: ' clip-1 ',
    });
  });

  it('parses an encrypted-envelope operation with fingerprint', () => {
    const operation = parseSyncOperation(createEncryptedOperation());

    expect(operation).not.toBeNull();
    expect(operation?.fingerprint).toBe('hmac-fingerprint');
    expect(operation?.encryptedBody.mode).toBe('aes-256-gcm');
  });

  it('rejects unknown schema versions and kinds', () => {
    expect(
      parseSyncOperation({ ...createPlainOperation(), schemaVersion: 2 }),
    ).toBeNull();
    expect(
      parseSyncOperation({ ...createPlainOperation(), kind: 'clip-nuke' }),
    ).toBeNull();
  });

  it('rejects missing identifiers and non-finite clock values', () => {
    expect(
      parseSyncOperation({ ...createPlainOperation(), actorId: '' }),
    ).toBeNull();
    expect(
      parseSyncOperation({ ...createPlainOperation(), targetId: ' ' }),
    ).toBeNull();
    expect(
      parseSyncOperation({
        ...createPlainOperation(),
        clock: { wallTime: Number.NaN, counter: 0, actorId: 'browser-1' },
      }),
    ).toBeNull();
    expect(
      parseSyncOperation({
        ...createPlainOperation(),
        clock: {
          wallTime: 1721000000000,
          counter: -1,
          actorId: 'browser-1',
        },
      }),
    ).toBeNull();
    expect(
      parseSyncOperation({
        ...createPlainOperation(),
        clock: { wallTime: 1721000000000, counter: 0, actorId: '' },
      }),
    ).toBeNull();
  });

  it('rejects invalid encrypted bodies', () => {
    expect(
      parseSyncOperation({ ...createPlainOperation(), encryptedBody: null }),
    ).toBeNull();
    expect(
      parseSyncOperation({
        ...createPlainOperation(),
        encryptedBody: { mode: 'xor', body: {} },
      }),
    ).toBeNull();
    expect(
      parseSyncOperation({
        ...createPlainOperation(),
        encryptedBody: { mode: 'none' },
      }),
    ).toBeNull();

    const missingNonce = createEncryptedOperation();
    (missingNonce.encryptedBody as Record<string, unknown>).nonce = '';
    expect(parseSyncOperation(missingNonce)).toBeNull();

    const badAad = createEncryptedOperation();
    (badAad.encryptedBody as Record<string, unknown>).aad = {
      profileId: 'profile-1',
      recordType: 'clip',
      recordId: '',
      schemaVersion: 1,
    };
    expect(parseSyncOperation(badAad)).toBeNull();
  });

  it('rejects envelopes whose nonce or ciphertext are not valid base64url', () => {
    const badNonceEncoding = createEncryptedOperation();
    (badNonceEncoding.encryptedBody as Record<string, unknown>).nonce =
      'not-base64!';
    expect(parseSyncOperation(badNonceEncoding)).toBeNull();

    const badCiphertextEncoding = createEncryptedOperation();
    (badCiphertextEncoding.encryptedBody as Record<string, unknown>).ciphertext =
      'also-not-base64!';
    expect(parseSyncOperation(badCiphertextEncoding)).toBeNull();
  });

  it('rejects nonces that are not exactly 12 bytes', () => {
    const elevenBytes = createEncryptedOperation();
    (elevenBytes.encryptedBody as Record<string, unknown>).nonce =
      'bm9uY2UtMTFieXQ';
    expect(parseSyncOperation(elevenBytes)).toBeNull();

    const thirteenBytes = createEncryptedOperation();
    (thirteenBytes.encryptedBody as Record<string, unknown>).nonce =
      'bm9uY2UtMTMtYnl0ZQ';
    expect(parseSyncOperation(thirteenBytes)).toBeNull();
  });

  it('rejects ciphertexts shorter than the GCM tag', () => {
    const shortCiphertext = createEncryptedOperation();
    (shortCiphertext.encryptedBody as Record<string, unknown>).ciphertext =
      'c2hvcnQ';
    expect(parseSyncOperation(shortCiphertext)).toBeNull();
  });

  it('rejects operations whose clock actor differs from the operation actor', () => {
    const operation = createPlainOperation();
    operation.clock = {
      wallTime: 1721000000000,
      counter: 0,
      actorId: 'desktop-2',
    };
    expect(parseSyncOperation(operation)).toBeNull();
  });

  it('rejects encrypted operations whose AAD record does not match the target', () => {
    const wrongRecord = createEncryptedOperation();
    (wrongRecord.encryptedBody as Record<string, unknown>).aad = {
      profileId: 'profile-1',
      recordType: 'clip',
      recordId: 'other-clip',
      schemaVersion: 1,
    };
    expect(parseSyncOperation(wrongRecord)).toBeNull();
  });

  it('rejects encrypted operations whose AAD record type does not fit the kind', () => {
    const wrongType = createEncryptedOperation();
    (wrongType.encryptedBody as Record<string, unknown>).aad = {
      profileId: 'profile-1',
      recordType: 'quick-slot',
      recordId: 'clip-1',
      schemaVersion: 1,
    };
    expect(parseSyncOperation(wrongType)).toBeNull();

    const slotOperation = {
      ...createEncryptedOperation(),
      kind: 'slot-assign',
      targetId: '3',
    };
    (slotOperation.encryptedBody as Record<string, unknown>).aad = {
      profileId: 'profile-1',
      recordType: 'quick-slot',
      recordId: '3',
      schemaVersion: 1,
    };
    expect(parseSyncOperation(slotOperation)).not.toBeNull();
  });

  it('decodes strict base64url only', () => {
    expect(decodeBase64Url('bm9uY2UtMTJieXQh')).toHaveLength(12);
    expect(decodeBase64Url('not-base64!')).toBeNull();
    expect(decodeBase64Url('a')).toBeNull();
    expect(decodeBase64Url('abc=')).not.toBeNull();
    expect(decodeBase64Url('ab=c')).toBeNull();
    expect(decodeBase64Url('abc===')).toBeNull();
    expect(decodeBase64Url('')).toBeNull();
  });

  it('orders hybrid logical clocks by wall time, counter, then actor id', () => {
    const earlier = { wallTime: 100, counter: 5, actorId: 'b' };
    const later = { wallTime: 200, counter: 0, actorId: 'a' };
    expect(compareHybridLogicalClock(earlier, later)).toBeLessThan(0);
    expect(compareHybridLogicalClock(later, earlier)).toBeGreaterThan(0);

    const lowerCounter = { wallTime: 100, counter: 1, actorId: 'a' };
    const higherCounter = { wallTime: 100, counter: 2, actorId: 'a' };
    expect(compareHybridLogicalClock(lowerCounter, higherCounter)).toBeLessThan(0);

    const actorA = { wallTime: 100, counter: 1, actorId: 'a' };
    const actorB = { wallTime: 100, counter: 1, actorId: 'b' };
    expect(compareHybridLogicalClock(actorA, actorB)).toBeLessThan(0);
    expect(compareHybridLogicalClock(actorB, actorA)).toBeGreaterThan(0);
    expect(compareHybridLogicalClock(actorA, { ...actorA })).toBe(0);
  });
});
