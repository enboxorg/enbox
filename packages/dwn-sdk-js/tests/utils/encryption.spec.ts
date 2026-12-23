import type { KeyDecrypter } from '../../src/types/encryption-types.js';
import type { ModuleDefinition } from '../../src/types/modules-types.js';
import type { PrivateKeyJwk } from '../../src/types/jose-types.js';
import type { PublicKeyJwk } from '../../src/types/jose-types.js';
import type { RecordsWriteMessage } from '../../src/types/records-types.js';
import type { ResolvedModuleNode } from '../../src/core/module-graph.js';
import type { ValidationStateReader } from '../../src/types/validation-state-reader.js';

import { ArrayUtility } from '../../src/utils/array.js';
import { Cid } from '../../src/utils/cid.js';
import { DataStream } from '../../src/index.js';
import { DwnErrorCode } from '../../src/core/dwn-error.js';
import { Encoder } from '../../src/utils/encoder.js';
import { KeyDerivationScheme } from '../../src/utils/hd-key.js';
import { Records } from '../../src/utils/records.js';
import sinon from 'sinon';
import { TestDataGenerator } from './test-data-generator.js';
import { X25519 } from '@enbox/crypto';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  ContentEncryptionAlgorithm,
  Encryption,
  KeyAgreementAlgorithm,
  PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
  SEAL_DERIVATION_SCHEME,
} from '../../src/utils/encryption.js';
import { verifyModulePathEncryptionIfNeeded, verifyPublicAudienceMemberParentKey } from '../../src/core/module-authorization-validation.js';

const boundarySizes = [0, 1, 15, 16, 17, 32, 256];

type EncryptedRecordFixture = {
  cek: Uint8Array;
  ciphertext: Uint8Array;
  message: RecordsWriteMessage;
  plaintext: Uint8Array;
  recipientPrivateKey: PrivateKeyJwk;
  recipientPublicKey: PublicKeyJwk;
};

async function createEncryptedRecordFixture(plaintext = TestDataGenerator.randomBytes(64)): Promise<EncryptedRecordFixture> {
  const recipientPrivateKey = await X25519.generateKey() as PrivateKeyJwk;
  const recipientPublicKey = await X25519.getPublicKey({ key: recipientPrivateKey }) as PublicKeyJwk;
  const cek = TestDataGenerator.randomBytes(32);
  const iv = TestDataGenerator.randomBytes(16);
  const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, plaintext);
  const keyId = await Encryption.getKeyId(recipientPublicKey);
  const encryption = await Encryption.buildEncryptionProperty({
    initializationVector : iv,
    key                  : cek,
    keyEncryptionInputs  : [{
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : KeyDerivationScheme.ModulePath,
      keyId,
      publicKey        : recipientPublicKey,
    }],
  });
  const message = {
    descriptor: {
      dataCid          : await Cid.computeDagPbCidFromBytes(ciphertext),
      dataFormat       : 'application/octet-stream',
      dataSize         : ciphertext.byteLength,
      dateCreated      : '2024-01-01T00:00:00.000000Z',
      interface        : 'Records',
      messageTimestamp : '2024-01-01T00:00:00.000000Z',
      method           : 'Write',
      module           : 'https://example.com/module',
      modulePath       : 'note',
    },
    encryption,
    recordId: 'test-record-id',
  } as unknown as RecordsWriteMessage;

  return {
    cek,
    ciphertext,
    message,
    plaintext,
    recipientPrivateKey,
    recipientPublicKey,
  };
}

describe('Encryption', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('A256CTR', () => {
    it('should encrypt and decrypt bytes correctly', async () => {
      const key = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const inputBytes = TestDataGenerator.randomBytes(1_000_000);

      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, key, iv, inputBytes);
      const plaintext = await Encryption.decrypt(ContentEncryptionAlgorithm.A256CTR, key, iv, ciphertext);

      expect(ArrayUtility.byteArraysEqual(inputBytes, plaintext)).toBe(true);
    });

    it('should encrypt a stream into ciphertext that decrypts back to the plaintext', async () => {
      const key = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const inputBytes = TestDataGenerator.randomBytes(1_000_000);

      const ciphertextStream = await Encryption.encryptStream(
        ContentEncryptionAlgorithm.A256CTR, key, iv, DataStream.fromBytes(inputBytes)
      );
      const ciphertextBytes = await DataStream.toBytes(ciphertextStream);
      const plaintextBytes = await Encryption.decrypt(ContentEncryptionAlgorithm.A256CTR, key, iv, ciphertextBytes);

      expect(ArrayUtility.byteArraysEqual(inputBytes, plaintextBytes)).toBe(true);
    });

    it('should encrypt and decrypt streams across chunk boundaries and boundary sizes', async () => {
      const key = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);

      for (const size of [...boundarySizes, 65_537]) {
        const inputBytes = size === 0 ? new Uint8Array(0) : TestDataGenerator.randomBytes(size);
        const chunkedInput = new ReadableStream<Uint8Array>({
          start(controller): void {
            for (let offset = 0; offset < inputBytes.byteLength; offset += 13) {
              controller.enqueue(inputBytes.subarray(offset, Math.min(offset + 13, inputBytes.byteLength)));
            }
            controller.close();
          },
        });

        const ciphertextStream = await Encryption.encryptStream(
          ContentEncryptionAlgorithm.A256CTR, key, iv, chunkedInput,
        );
        const plaintextStream = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR, key, iv, ciphertextStream, size,
        );
        const decryptedBytes = await DataStream.toBytes(plaintextStream);

        expect(decryptedBytes).toHaveLength(size);
        expect(ArrayUtility.byteArraysEqual(inputBytes, decryptedBytes)).toBe(true);
      }
    });

    it('should enforce expectedByteLength in decryptStream on truncation, excess bytes, and upstream cancel failures', async () => {
      const key = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const plaintext = TestDataGenerator.randomBytes(40);
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, key, iv, plaintext);

      // Zero-length chunks in stream should be skipped cleanly when total length matches.
      const streamWithZeroChunk = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(new Uint8Array(0));
          controller.enqueue(ciphertext);
          controller.close();
        },
      });
      const validDecrypted = await DataStream.toBytes(await Encryption.decryptStream(
        ContentEncryptionAlgorithm.A256CTR, key, iv, streamWithZeroChunk, ciphertext.byteLength,
      ));
      expect(ArrayUtility.byteArraysEqual(validDecrypted, plaintext)).toBe(true);

      // Truncated ciphertext stream must fail with RecordsWriteDataSizeMismatch.
      const truncatedStream = await Encryption.decryptStream(
        ContentEncryptionAlgorithm.A256CTR, key, iv, DataStream.fromBytes(ciphertext.subarray(0, 20)), ciphertext.byteLength,
      );
      await expect(DataStream.toBytes(truncatedStream)).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);

      // Excess bytes must fail with RecordsWriteDataSizeMismatch even if upstream cancel() throws.
      const excessSource = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(ciphertext);
          controller.close();
        },
        cancel(): Promise<void> {
          return Promise.reject(new Error('upstream cancel failure'));
        },
      });
      const excessStream = await Encryption.decryptStream(
        ContentEncryptionAlgorithm.A256CTR, key, iv, excessSource, ciphertext.byteLength - 1,
      );
      await expect(DataStream.toBytes(excessStream)).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);

      // Negative or non-integer expectedByteLength must reject immediately.
      await expect(Encryption.decryptStream(
        ContentEncryptionAlgorithm.A256CTR, key, iv, DataStream.fromBytes(ciphertext), -1,
      )).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);
      await expect(Encryption.decryptStream(
        ContentEncryptionAlgorithm.A256CTR, key, iv, DataStream.fromBytes(ciphertext), 1.5,
      )).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);

      // Decrypting without expectedByteLength also succeeds.
      const unboundedDecrypted = await DataStream.toBytes(await Encryption.decryptStream(
        ContentEncryptionAlgorithm.A256CTR, key, iv, DataStream.fromBytes(ciphertext),
      ));
      expect(ArrayUtility.byteArraysEqual(unboundedDecrypted, plaintext)).toBe(true);

      // Upstream read error propagates cleanly without masking.
      const erroredSource = new ReadableStream<Uint8Array>({
        pull(controller): void {
          controller.error(new Error('upstream read failure'));
        },
      });
      const erroredDecrypted = await Encryption.decryptStream(
        ContentEncryptionAlgorithm.A256CTR, key, iv, erroredSource, ciphertext.byteLength,
      );
      await expect(DataStream.toBytes(erroredDecrypted)).rejects.toThrow('upstream read failure');

      // Consumer cancel propagates cleanly.
      let upstreamCanceled = false;
      const cancelableSource = new ReadableStream<Uint8Array>({
        pull(): void {},
        cancel(): void {
          upstreamCanceled = true;
        },
      });
      const cancelableDecrypted = await Encryption.decryptStream(
        ContentEncryptionAlgorithm.A256CTR, key, iv, cancelableSource, 40,
      );
      await cancelableDecrypted.cancel('consumer done');
      expect(upstreamCanceled).toBe(true);
    });

    it('should validate disclosedCek canonical unpadded 32-byte base64url encoding', () => {
      const cek = TestDataGenerator.randomBytes(32);
      const validDisclosedCek = Encoder.bytesToBase64Url(cek);
      const baseEncryption = {
        algorithm            : ContentEncryptionAlgorithm.A256CTR,
        initializationVector : Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(16)),
        keyEncryption        : [],
      };

      expect(ArrayUtility.byteArraysEqual(Encryption.decodeDisclosedCek(validDisclosedCek), cek)).toBe(true);
      expect(() => Encryption.validateEncryptionProperty({ ...baseEncryption, disclosedCek: validDisclosedCek })).not.toThrow();

      // Wrong lengths, padding, non-base64url chars, and non-canonical trailing bits.
      const invalidValues = [
        Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(31)),
        Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(33)),
        `${validDisclosedCek}=`,
        `${validDisclosedCek.slice(0, 42)}+`,
        `${'A'.repeat(42)}B`,
      ];
      for (const invalid of invalidValues) {
        expect(() => Encryption.validateEncryptionProperty({
          ...baseEncryption,
          disclosedCek: invalid,
        })).toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedCekInvalid);
      }
    });

    it('should handle boundary plaintext sizes', async () => {
      const key = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);

      for (const size of boundarySizes) {
        const inputBytes = size === 0 ? new Uint8Array(0) : TestDataGenerator.randomBytes(size);
        const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, key, iv, inputBytes);
        const plaintext = await Encryption.decrypt(ContentEncryptionAlgorithm.A256CTR, key, iv, ciphertext);

        expect(plaintext).toHaveLength(size);
        expect(ArrayUtility.byteArraysEqual(inputBytes, plaintext)).toBe(true);
      }
    });
  });

  describe('X25519-HKDF-SHA256+A256KW', () => {
    it('should wrap and unwrap a CEK correctly', async () => {
      const recipientPrivateKey = await X25519.generateKey();
      const recipientPublicKey = await X25519.getPublicKey({ key: recipientPrivateKey }) as PublicKeyJwk;
      const cek = TestDataGenerator.randomBytes(32);
      const keyId = await Encryption.getKeyId(recipientPublicKey);

      const { encryptedKey, ephemeralPublicKey } = await Encryption.wrapKey({
        cek,
        keyInput: {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId,
          publicKey        : recipientPublicKey,
        },
      });

      const unwrappedCek = await Encryption.unwrapKey(recipientPrivateKey, {
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : KeyDerivationScheme.ModulePath,
        encryptedKey     : Encoder.bytesToBase64Url(encryptedKey),
        ephemeralPublicKey,
        keyId,
      });

      expect(ArrayUtility.byteArraysEqual(cek, unwrappedCek)).toBe(true);
    });

    it('should produce different wrapped keys for the same CEK and recipient', async () => {
      const recipientPrivateKey = await X25519.generateKey();
      const recipientPublicKey = await X25519.getPublicKey({ key: recipientPrivateKey }) as PublicKeyJwk;
      const cek = TestDataGenerator.randomBytes(32);
      const keyId = await Encryption.getKeyId(recipientPublicKey);
      const keyInput = {
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : KeyDerivationScheme.ModulePath,
        keyId,
        publicKey        : recipientPublicKey,
      } as const;

      const wrappedKey1 = await Encryption.wrapKey({ cek, keyInput });
      const wrappedKey2 = await Encryption.wrapKey({ cek, keyInput });

      expect(ArrayUtility.byteArraysEqual(wrappedKey1.encryptedKey, wrappedKey2.encryptedKey)).toBe(false);

      const unwrapped1 = await Encryption.unwrapKey(recipientPrivateKey, {
        algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme   : KeyDerivationScheme.ModulePath,
        encryptedKey       : Encoder.bytesToBase64Url(wrappedKey1.encryptedKey),
        ephemeralPublicKey : wrappedKey1.ephemeralPublicKey,
        keyId,
      });
      const unwrapped2 = await Encryption.unwrapKey(recipientPrivateKey, {
        algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme   : KeyDerivationScheme.ModulePath,
        encryptedKey       : Encoder.bytesToBase64Url(wrappedKey2.encryptedKey),
        ephemeralPublicKey : wrappedKey2.ephemeralPublicKey,
        keyId,
      });

      expect(ArrayUtility.byteArraysEqual(unwrapped1, cek)).toBe(true);
      expect(ArrayUtility.byteArraysEqual(unwrapped2, cek)).toBe(true);
    });

    it('should domain-separate role-audience KEKs without delimiter ambiguity', async () => {
      const recipientPrivateKey = await X25519.generateKey();
      const recipientPublicKey = await X25519.getPublicKey({ key: recipientPrivateKey }) as PublicKeyJwk;
      const cek = TestDataGenerator.randomBytes(32);
      const keyId = await Encryption.getKeyId(recipientPublicKey);
      const baseKeyInput = {
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
        keyId,
        publicKey        : recipientPublicKey,
      } as const;

      const wrappedKey = await Encryption.wrapKey({
        cek,
        keyInput: {
          ...baseKeyInput,
          module   : 'https://example.com/a|b',
          rolePath : 'c',
        },
      });

      // unwrapping with the exact (module, rolePath) pair used for wrapping round-trips the CEK
      const unwrapped = await Encryption.unwrapKey(recipientPrivateKey, {
        ...baseKeyInput,
        encryptedKey       : Encoder.bytesToBase64Url(wrappedKey.encryptedKey),
        ephemeralPublicKey : wrappedKey.ephemeralPublicKey,
        module             : 'https://example.com/a|b',
        rolePath           : 'c',
      });
      expect(ArrayUtility.byteArraysEqual(unwrapped, cek)).toBe(true);

      // a delimiter-shifted (module, rolePath) pair must derive a different KEK, so unwrapping must fail;
      // a naive delimiter-joined KEK info would make both pairs derive the same KEK and let this unwrap succeed
      await expect(Encryption.unwrapKey(recipientPrivateKey, {
        ...baseKeyInput,
        encryptedKey       : Encoder.bytesToBase64Url(wrappedKey.encryptedKey),
        ephemeralPublicKey : wrappedKey.ephemeralPublicKey,
        module             : 'https://example.com/a',
        rolePath           : 'b|c',
      })).rejects.toThrow();
    });

    it('should produce and open the sealed-audience-key fixture byte-for-byte', async () => {
      const module = 'https://example.org/modules/seal-fixture';
      const rolePath = 'chat/member';
      const contextId = 'root/thread';
      const audienceKeyId = 'wGUj0R5Q0vED7B2EW4GFOCqJB1XXTPm6pIjixu2psL4';
      const sealingKeyId = 'qKpn4plbkMfU3yWDjgvuQc0qGzvQJn031umInc0PnAE';
      const sealingPrivateKey = {
        crv : 'X25519',
        d   : 'yFNS7zIsSPFOsaR5iTELRuAGRB7X0V_XaNE_XYU7yUY',
        kty : 'OKP',
        x   : '0Zf6pn0EvFNFTIoiZ8Krr36DkI3_dBrF5pBt2mC3CkM',
      } as PrivateKeyJwk;
      const sealingPublicKey = {
        crv : 'X25519',
        kty : 'OKP',
        x   : '0Zf6pn0EvFNFTIoiZ8Krr36DkI3_dBrF5pBt2mC3CkM',
      } as PublicKeyJwk;
      const audiencePrivateKey = {
        crv : 'X25519',
        d   : '6MxyxL2s6wN4BygLw9kQqGV_nbzJnK8nPdkH2aOKiVw',
        kty : 'OKP',
        x   : '7OUu7CaMaUI0bEoF4m2yDnltlSF0FYbKNrY1odGnOHg',
      } as PrivateKeyJwk;
      const ephemeralPrivateKey = {
        crv : 'X25519',
        d   : 'cD9R8nGxWVe0P55JXcNm7skbIcsUztLsDcyxkMhyaF0',
        kty : 'OKP',
        x   : '-6WJjols0E4zpawS9S2povLwkpYNUcwGEXD2YSvD7Bc',
      } as PrivateKeyJwk;
      const ephemeralPublicKey = {
        crv : 'X25519',
        kid : '9tOb183nLY8lW1KtH-g7ou7lWYt6HC2yU5BnI8NRofs',
        kty : 'OKP',
        x   : '-6WJjols0E4zpawS9S2povLwkpYNUcwGEXD2YSvD7Bc',
      } as PublicKeyJwk;
      const audiencePrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: audiencePrivateKey });

      // pin the ephemeral key pair generated inside `wrapSeal()` so the fixture stays byte-for-byte deterministic
      sinon.stub(X25519, 'generateKey').resolves(ephemeralPrivateKey);

      const seal = await Encryption.wrapSeal({
        privateKeyBytes : audiencePrivateKeyBytes,
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          audienceKeyId,
          contextId,
          derivationScheme : SEAL_DERIVATION_SCHEME,
          keyId            : sealingKeyId,
          module,
          publicKey        : sealingPublicKey,
          rolePath,
        },
      });

      expect(seal).toEqual({
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : SEAL_DERIVATION_SCHEME,
        encryptedKey     : '0tkyMMZE3CYqXitLUQ7InAvqW_-OaMU4OFVOP7AQ21ejjog4Ggsskg',
        ephemeralPublicKey,
        keyId            : sealingKeyId,
      });

      const unwrappedPrivateKeyBytes = await Encryption.unwrapSeal({
        audienceKeyId,
        contextId,
        module,
        recipientPrivateKey: sealingPrivateKey,
        rolePath,
        seal,
      });

      expect(ArrayUtility.byteArraysEqual(unwrappedPrivateKeyBytes, audiencePrivateKeyBytes)).toBe(true);
    });

    it('should reject unsupported key agreement algorithms', async () => {
      const recipientPrivateKey = await X25519.generateKey();
      const recipientPublicKey = await X25519.getPublicKey({ key: recipientPrivateKey }) as PublicKeyJwk;
      const cek = TestDataGenerator.randomBytes(32);
      const keyId = await Encryption.getKeyId(recipientPublicKey);
      const unsupportedAlgorithm = 'unsupported-key-agreement';
      const unsupportedMessage = `Unsupported key agreement algorithm: ${unsupportedAlgorithm}`;
      const unsupportedKeyInput = {
        algorithm        : unsupportedAlgorithm,
        derivationScheme : KeyDerivationScheme.ModulePath,
        keyId,
        publicKey        : recipientPublicKey,
      } as unknown as Parameters<typeof Encryption.wrapKey>[0]['keyInput'];

      await expect(Encryption.wrapKey({ cek, keyInput: unsupportedKeyInput })).rejects.toThrow(unsupportedMessage);

      const wrappedKey = await Encryption.wrapKey({
        cek,
        keyInput: {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId,
          publicKey        : recipientPublicKey,
        },
      });
      const unsupportedKeyEncryption = {
        algorithm          : unsupportedAlgorithm,
        derivationScheme   : KeyDerivationScheme.ModulePath,
        encryptedKey       : Encoder.bytesToBase64Url(wrappedKey.encryptedKey),
        ephemeralPublicKey : wrappedKey.ephemeralPublicKey,
        keyId,
      } as unknown as Parameters<typeof Encryption.unwrapKey>[1];

      await expect(Encryption.unwrapKey(recipientPrivateKey, unsupportedKeyEncryption)).rejects.toThrow(unsupportedMessage);
      const unsupportedSealInput = {
        algorithm        : unsupportedAlgorithm,
        audienceKeyId    : keyId,
        contextId        : 'context',
        derivationScheme : SEAL_DERIVATION_SCHEME,
        keyId,
        module           : 'https://example.com/module',
        publicKey        : recipientPublicKey,
        rolePath         : 'member',
      } as unknown as Parameters<typeof Encryption.wrapSeal>[0]['keyInput'];
      await expect(Encryption.wrapSeal({ privateKeyBytes: cek, keyInput: unsupportedSealInput })).rejects.toThrow(unsupportedMessage);

      const unsupportedSeal = {
        algorithm          : unsupportedAlgorithm,
        derivationScheme   : SEAL_DERIVATION_SCHEME,
        encryptedKey       : Encoder.bytesToBase64Url(wrappedKey.encryptedKey),
        ephemeralPublicKey : wrappedKey.ephemeralPublicKey,
        keyId,
      } as unknown as Parameters<typeof Encryption.unwrapSeal>[0]['seal'];
      await expect(Encryption.unwrapSeal({
        audienceKeyId       : keyId,
        contextId           : 'context',
        module              : 'https://example.com/module',
        recipientPrivateKey : recipientPrivateKey,
        rolePath            : 'member',
        seal                : unsupportedSeal,
      })).rejects.toThrow(unsupportedMessage);
      expect(() => Encryption.validateEncryptionProperty({
        algorithm            : ContentEncryptionAlgorithm.A256CTR,
        initializationVector : Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(16)),
        keyEncryption        : [unsupportedKeyEncryption],
      })).toThrow(unsupportedMessage);
    });
  });

  describe('buildEncryptionProperty', () => {
    it('should build a valid RecordsWrite encryption object', async () => {
      const recipientPrivateKey = await X25519.generateKey();
      const recipientPublicKey = await X25519.getPublicKey({ key: recipientPrivateKey }) as PublicKeyJwk;
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const keyId = await Encryption.getKeyId(recipientPublicKey);

      const encryption = await Encryption.buildEncryptionProperty({
        initializationVector : iv,
        key                  : cek,
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId,
          publicKey        : recipientPublicKey,
        }],
      });

      expect(encryption.algorithm).toBe(ContentEncryptionAlgorithm.A256CTR);
      expect(encryption.initializationVector).toBe(Encoder.bytesToBase64Url(iv));
      expect(encryption.keyEncryption).toHaveLength(1);
      expect(encryption.keyEncryption[0].keyId).toBe(keyId);
      expect(encryption.keyEncryption[0].derivationScheme).toBe(KeyDerivationScheme.ModulePath);

      const unwrappedCek = await Encryption.unwrapKey(recipientPrivateKey, encryption.keyEncryption[0]);
      expect(ArrayUtility.byteArraysEqual(unwrappedCek, cek)).toBe(true);
    });
  });

  describe('Records.decrypt', () => {
    it('should throw when message has no encryption property', async () => {
      const messageWithoutEncryption = {
        descriptor: {
          dataCid          : 'bafyreib3e4uj32nq5ql3q',
          dataFormat       : 'application/json',
          dataSize         : 100,
          dateCreated      : '2024-01-01T00:00:00.000000Z',
          interface        : 'Records',
          messageTimestamp : '2024-01-01T00:00:00.000000Z',
          method           : 'Write',
          module           : 'https://example.com/module',
          modulePath       : 'note',
        },
      } as unknown as RecordsWriteMessage;
      const dummyKey = await X25519.generateKey() as PrivateKeyJwk;
      const keyDecrypter = TestDataGenerator.createKeyDecrypter({
        derivationScheme  : KeyDerivationScheme.ModulePath,
        derivedPrivateKey : dummyKey,
        rootKeyId         : 'did:example:alice#enc',
      });

      await expect(
        Records.decrypt(messageWithoutEncryption, keyDecrypter, DataStream.fromBytes(TestDataGenerator.randomBytes(32)))
      ).rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);
    });

    it('should validate encrypted data CID before returning plaintext', async () => {
      const {
        ciphertext,
        message,
        recipientPrivateKey,
      } = await createEncryptedRecordFixture(Encoder.stringToBytes('secret'));
      const wrongCiphertext = TestDataGenerator.randomBytes(ciphertext.length);
      const keyDecrypter = TestDataGenerator.createKeyDecrypter({
        derivationScheme  : KeyDerivationScheme.ModulePath,
        derivedPrivateKey : recipientPrivateKey,
        rootKeyId         : 'did:example:alice#enc',
      });

      await expect(
        Records.decrypt(message, keyDecrypter, DataStream.fromBytes(wrongCiphertext))
      ).rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);
    });

    it('should propagate errors thrown by KeyDecrypter.decrypt()', async () => {
      const {
        ciphertext,
        message,
        recipientPublicKey,
      } = await createEncryptedRecordFixture();
      const failingDecrypter: KeyDecrypter = {
        decrypt: async (): Promise<Uint8Array> => {
          throw new Error('KeyDecrypter: key derivation failed');
        },
        derivationScheme : KeyDerivationScheme.ModulePath,
        derivePublicKey  : async (): Promise<PublicKeyJwk> => recipientPublicKey,
        rootKeyId        : 'did:example:alice#enc',
      };

      await expect(
        Records.decrypt(message, failingDecrypter, DataStream.fromBytes(ciphertext))
      ).rejects.toThrow('KeyDecrypter: key derivation failed');
    });

  });

  describe('Records.getDisclosedCekBytes and Records.decryptPublic', () => {
    it('should extract disclosedCek only when published is true and decrypt public ciphertext', async () => {
      const { cek, ciphertext, message, plaintext } = await createEncryptedRecordFixture(Encoder.stringToBytes('public secret'));
      const disclosedCek = Encoder.bytesToBase64Url(cek);

      // Private record returns undefined even if disclosedCek were attached on an unparsed object.
      expect(Records.getDisclosedCekBytes(message)).toBeUndefined();
      const unpublishedWithCek = structuredClone(message);
      unpublishedWithCek.descriptor.published = false;
      unpublishedWithCek.encryption!.disclosedCek = disclosedCek;
      expect(Records.getDisclosedCekBytes(unpublishedWithCek)).toBeUndefined();
      await expect(
        Records.decryptPublic(unpublishedWithCek, DataStream.fromBytes(ciphertext))
      ).rejects.toThrow(DwnErrorCode.RecordsDecryptDisclosedCekMissing);

      // Published record without disclosedCek fails decryptPublic.
      const publishedWithoutCek = structuredClone(message);
      publishedWithoutCek.descriptor.published = true;
      expect(Records.getDisclosedCekBytes(publishedWithoutCek)).toBeUndefined();
      await expect(
        Records.decryptPublic(publishedWithoutCek, DataStream.fromBytes(ciphertext))
      ).rejects.toThrow(DwnErrorCode.RecordsDecryptDisclosedCekMissing);

      // Published record with malformed disclosedCek throws DisclosedCekInvalid.
      const publishedBadCek = structuredClone(message);
      publishedBadCek.descriptor.published = true;
      publishedBadCek.encryption!.disclosedCek = 'short';
      expect(() => Records.getDisclosedCekBytes(publishedBadCek)).toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedCekInvalid
      );

      // Published record with valid disclosedCek round-trips plaintext.
      const publishedMessage = structuredClone(message);
      publishedMessage.descriptor.published = true;
      publishedMessage.encryption!.disclosedCek = disclosedCek;
      const extractedCek = Records.getDisclosedCekBytes(publishedMessage);
      expect(extractedCek).toBeDefined();
      expect(ArrayUtility.byteArraysEqual(extractedCek!, cek)).toBe(true);

      const decryptedStream = await Records.decryptPublic(publishedMessage, DataStream.fromBytes(ciphertext));
      const decryptedBytes = await DataStream.toBytes(decryptedStream);
      expect(ArrayUtility.byteArraysEqual(decryptedBytes, plaintext)).toBe(true);
    });

    it('should reject tampered ciphertext CID or descriptor dataSize in decryptPublic', async () => {
      const { cek, ciphertext, message } = await createEncryptedRecordFixture(Encoder.stringToBytes('integrity check'));
      const publishedMessage = structuredClone(message);
      publishedMessage.descriptor.published = true;
      publishedMessage.encryption!.disclosedCek = Encoder.bytesToBase64Url(cek);

      const tamperedCiphertext = new Uint8Array(ciphertext);
      tamperedCiphertext[0] ^= 0xff;
      await expect(
        Records.decryptPublic(publishedMessage, DataStream.fromBytes(tamperedCiphertext))
      ).rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);

      const wrongSizeMessage = structuredClone(publishedMessage);
      wrongSizeMessage.descriptor.dataSize = ciphertext.byteLength + 1;
      await expect(
        Records.decryptPublic(wrongSizeMessage, DataStream.fromBytes(ciphertext))
      ).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);
    });

    it('should enforce defense-in-depth atomic publishability in verifyModulePathEncryptionIfNeeded', async () => {
      const { cek, message, recipientPublicKey } = await createEncryptedRecordFixture();
      const moduleDefinition: ModuleDefinition = {
        module    : message.descriptor.module,
        published : true,
        types     : { note: { encryptionRequired: true } },
        structure : { note: { $publishable: true, $keyAgreement: { publicKeyJwk: recipientPublicKey } } },
      };
      const resolvedNode = {
        actions : [],
        ruleSet : moduleDefinition.structure.note,
      } as unknown as ResolvedModuleNode;
      const stubReader = {} as ValidationStateReader;

      const publishedMissingCek = structuredClone(message);
      publishedMissingCek.descriptor.published = true;
      await expect(verifyModulePathEncryptionIfNeeded(
        'did:example:alice', publishedMissingCek, moduleDefinition, resolvedNode, moduleDefinition.types.note, stubReader,
      )).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedCekMissing);

      const privateWithCek = structuredClone(message);
      privateWithCek.descriptor.published = false;
      privateWithCek.encryption!.disclosedCek = Encoder.bytesToBase64Url(cek);
      await expect(verifyModulePathEncryptionIfNeeded(
        'did:example:alice', privateWithCek, moduleDefinition, resolvedNode, moduleDefinition.types.note, stubReader,
      )).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedCekNotAllowed);

      // Defense-in-depth disclosedAudienceKey checks on non-publishable, publishable-without-audience, and publicAudience roots.
      const dummyAudienceKey = Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(32));
      const nonPubDef: ModuleDefinition = {
        module    : message.descriptor.module,
        published : true,
        types     : { note: { encryptionRequired: true } },
        structure : { note: { $keyAgreement: { publicKeyJwk: recipientPublicKey } } },
      };
      const nonPubWithAudienceKey = structuredClone(message);
      nonPubWithAudienceKey.encryption!.disclosedAudienceKey = dummyAudienceKey;
      await expect(verifyModulePathEncryptionIfNeeded(
        'did:example:alice',
        nonPubWithAudienceKey,
        nonPubDef,
        { actions: [], ruleSet: nonPubDef.structure.note } as unknown as ResolvedModuleNode,
        nonPubDef.types.note,
        stubReader,
      )).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyNotAllowed);

      const pubNoAudienceWithKey = structuredClone(message);
      pubNoAudienceWithKey.descriptor.published = true;
      pubNoAudienceWithKey.encryption!.disclosedCek = Encoder.bytesToBase64Url(cek);
      pubNoAudienceWithKey.encryption!.disclosedAudienceKey = dummyAudienceKey;
      await expect(verifyModulePathEncryptionIfNeeded(
        'did:example:alice', pubNoAudienceWithKey, moduleDefinition, resolvedNode, moduleDefinition.types.note, stubReader,
      )).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyNotAllowed);

      const pubAudienceDef: ModuleDefinition = {
        module    : message.descriptor.module,
        published : true,
        types     : { note: { encryptionRequired: true }, child: { encryptionRequired: true } },
        structure : { note: { $keyAgreement: { publicKeyJwk: recipientPublicKey }, $publishable: true, $publicAudience: ['child'], child: {} } },
      };
      const pubAudienceNode = { actions: [], ruleSet: pubAudienceDef.structure.note } as unknown as ResolvedModuleNode;
      const pubRootMissingKey = structuredClone(message);
      pubRootMissingKey.descriptor.published = true;
      pubRootMissingKey.encryption!.disclosedCek = Encoder.bytesToBase64Url(cek);
      await expect(verifyModulePathEncryptionIfNeeded(
        'did:example:alice', pubRootMissingKey, pubAudienceDef, pubAudienceNode, pubAudienceDef.types.note, stubReader,
      )).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyMissing);

      const privateRootWithKey = structuredClone(message);
      privateRootWithKey.descriptor.published = false;
      privateRootWithKey.encryption!.disclosedAudienceKey = dummyAudienceKey;
      await expect(verifyModulePathEncryptionIfNeeded(
        'did:example:alice', privateRootWithKey, pubAudienceDef, pubAudienceNode, pubAudienceDef.types.note, stubReader,
      )).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyNotAllowed);
    });
  });

  describe('publicAudience crypto, validation, and decryption helpers', () => {
    it('should wrap/unwrap publicAudience seals and wraps with strict domain separation', async () => {
      const sealingPrivateKey = await X25519.generateKey() as PrivateKeyJwk;
      const sealingPublicKey = await X25519.getPublicKey({ key: sealingPrivateKey }) as PublicKeyJwk;
      const sealingKeyId = await Encryption.getKeyId(sealingPublicKey);

      const audiencePrivateKey = await X25519.generateKey() as PrivateKeyJwk;
      const audiencePublicKey = await X25519.getPublicKey({ key: audiencePrivateKey }) as PublicKeyJwk;
      const audiencePrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: audiencePrivateKey });
      const audienceKeyId = await Encryption.getKeyId(audiencePublicKey);

      const seal = await Encryption.wrapPublicAudienceSeal({
        privateKeyBytes : audiencePrivateKeyBytes,
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          audienceKeyId,
          derivationScheme : PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
          keyId            : sealingKeyId,
          module           : 'https://example.com/a|b',
          publicKey        : sealingPublicKey,
          rootContextId    : 'nb1/page1',
          rootPath         : 'notebook/page',
        },
      });
      expect(seal.derivationScheme).toBe(PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME);

      const unwrapped = await Encryption.unwrapPublicAudienceSeal({
        audienceKeyId,
        module              : 'https://example.com/a|b',
        recipientPrivateKey : sealingPrivateKey,
        rootContextId       : 'nb1/page1',
        rootPath            : 'notebook/page',
        seal,
      });
      expect(ArrayUtility.byteArraysEqual(unwrapped, audiencePrivateKeyBytes)).toBe(true);

      // Shifting or changing any domain-binding component must fail unwrap.
      await expect(Encryption.unwrapPublicAudienceSeal({
        audienceKeyId,
        module              : 'https://example.com/a',
        recipientPrivateKey : sealingPrivateKey,
        rootContextId       : 'nb1/page1',
        rootPath            : 'b|notebook/page',
        seal,
      })).rejects.toThrow();

      await expect(Encryption.unwrapPublicAudienceSeal({
        audienceKeyId,
        module              : 'https://example.com/a|b',
        recipientPrivateKey : sealingPrivateKey,
        rootContextId       : 'nb1/page2',
        rootPath            : 'notebook/page',
        seal,
      })).rejects.toThrow();

      // Cross-scheme unwrap with role-audience `seal` fails even with identical fields.
      await expect(Encryption.unwrapSeal({
        audienceKeyId,
        contextId           : 'nb1/page1',
        module              : 'https://example.com/a|b',
        recipientPrivateKey : sealingPrivateKey,
        rolePath            : 'notebook/page',
        seal                : { ...seal, derivationScheme: SEAL_DERIVATION_SCHEME },
      })).rejects.toThrow();

      // Member publicAudience CEK wrap round-trips and domain-separates tuple components.
      const cek = TestDataGenerator.randomBytes(32);
      const wrapped = await Encryption.wrapKey({
        cek,
        keyInput: {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
          keyId            : audienceKeyId,
          module           : 'https://example.com/a|b',
          publicKey        : audiencePublicKey,
          rootContextId    : 'nb1/page1',
          rootPath         : 'notebook/page',
        },
      });
      const entry = {
        algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme   : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
        encryptedKey       : Encoder.bytesToBase64Url(wrapped.encryptedKey),
        ephemeralPublicKey : wrapped.ephemeralPublicKey,
        keyId              : audienceKeyId,
        module             : 'https://example.com/a|b',
        rootContextId      : 'nb1/page1',
        rootPath           : 'notebook/page',
      } as const;
      expect(ArrayUtility.byteArraysEqual(await Encryption.unwrapKey(audiencePrivateKey, entry), cek)).toBe(true);
      await expect(Encryption.unwrapKey(audiencePrivateKey, { ...entry, rootContextId: 'nb1/page2' })).rejects.toThrow();
    });

    it('should validate publicAudience bundle, disclosedAudienceKey, and keyEncryption entries (sync and async)', async () => {
      const sealingPrivateKey = await X25519.generateKey() as PrivateKeyJwk;
      const sealingPublicKey = await X25519.getPublicKey({ key: sealingPrivateKey }) as PublicKeyJwk;
      const sealingKeyId = await Encryption.getKeyId(sealingPublicKey);
      const audiencePrivateKey = await X25519.generateKey() as PrivateKeyJwk;
      const audiencePublicKey = await X25519.getPublicKey({ key: audiencePrivateKey }) as PublicKeyJwk;
      const audiencePrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: audiencePrivateKey });
      const audienceKeyId = await Encryption.getKeyId(audiencePublicKey);
      const otherPrivateKey = await X25519.generateKey() as PrivateKeyJwk;
      const otherPrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: otherPrivateKey });

      const sealedPrivateKey = await Encryption.wrapPublicAudienceSeal({
        privateKeyBytes : audiencePrivateKeyBytes,
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          audienceKeyId,
          derivationScheme : PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
          keyId            : sealingKeyId,
          module           : 'https://example.com/module',
          publicKey        : sealingPublicKey,
          rootContextId    : 'nb/page1',
          rootPath         : 'notebook/page',
        },
      });
      const iv = TestDataGenerator.randomBytes(16);
      const cek = TestDataGenerator.randomBytes(32);
      const baseEncryption = await Encryption.buildEncryptionProperty({
        disclosedAudienceKey : Encoder.bytesToBase64Url(audiencePrivateKeyBytes),
        disclosedCek         : Encoder.bytesToBase64Url(cek),
        initializationVector : iv,
        key                  : cek,
        publicAudience       : { keyId: audienceKeyId, publicKeyJwk: audiencePublicKey, sealedPrivateKey },
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : KeyDerivationScheme.ModulePath,
          keyId            : sealingKeyId,
          publicKey        : sealingPublicKey,
        }],
      });

      await expect(Encryption.validateEncryptionIntegrity(baseEncryption)).resolves.toBeUndefined();

      // Low-order Curve25519 point (32 zero bytes) in publicKeyJwk, seal ephemeralPublicKey, and member ephemeralPublicKey.
      const lowOrderPublicKey: PublicKeyJwk = { crv: 'X25519', kty: 'OKP', x: Encoder.bytesToBase64Url(new Uint8Array(32)) };
      await expect(Encryption.validateEncryptionIntegrity({
        ...baseEncryption,
        disclosedAudienceKey : undefined,
        publicAudience       : {
          ...baseEncryption.publicAudience!,
          keyId        : await Encryption.getKeyId(lowOrderPublicKey),
          publicKeyJwk : lowOrderPublicKey,
        },
      })).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid);

      await expect(Encryption.validateEncryptionIntegrity({
        ...baseEncryption,
        publicAudience: {
          ...baseEncryption.publicAudience!,
          sealedPrivateKey: { ...sealedPrivateKey, ephemeralPublicKey: lowOrderPublicKey },
        },
      })).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid);

      // Mismatched publicAudience.keyId vs publicKeyJwk thumbprint.
      await expect(Encryption.validateEncryptionIntegrity({
        ...baseEncryption,
        publicAudience: { ...baseEncryption.publicAudience!, keyId: sealingKeyId },
      })).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceKeyIdMismatch);

      // Mismatched disclosedAudienceKey (different private scalar).
      await expect(Encryption.validateEncryptionIntegrity({
        ...baseEncryption,
        disclosedAudienceKey: Encoder.bytesToBase64Url(otherPrivateKeyBytes),
      })).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyMismatch);

      // disclosedAudienceKey without publicAudience.
      const { publicAudience: _, ...withoutBundle } = baseEncryption;
      expect(() => Encryption.validateEncryptionProperty(withoutBundle)).toThrow(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyNotAllowed
      );

      // Bundle sync errors: bad keyId, private JWK (with d), bad seal algorithm/scheme/keyId/ephemeral key.
      expect(() => Encryption.validateEncryptionProperty({
        ...baseEncryption,
        publicAudience: { ...baseEncryption.publicAudience!, keyId: 'short' },
      })).toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid);

      expect(() => Encryption.validateEncryptionProperty({
        ...baseEncryption,
        publicAudience: { ...baseEncryption.publicAudience!, publicKeyJwk: audiencePrivateKey as unknown as PublicKeyJwk },
      })).toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid);

      expect(() => Encryption.validateEncryptionProperty({
        ...baseEncryption,
        publicAudience: {
          ...baseEncryption.publicAudience!,
          sealedPrivateKey: { ...sealedPrivateKey, algorithm: 'bad' as unknown as KeyAgreementAlgorithm.X25519HkdfSha256A256Kw },
        },
      })).toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid);

      expect(() => Encryption.validateEncryptionProperty({
        ...baseEncryption,
        publicAudience: {
          ...baseEncryption.publicAudience!,
          sealedPrivateKey: {
            ...sealedPrivateKey,
            derivationScheme: SEAL_DERIVATION_SCHEME as unknown as typeof PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
          },
        },
      })).toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid);

      expect(() => Encryption.validateEncryptionProperty({
        ...baseEncryption,
        publicAudience: {
          ...baseEncryption.publicAudience!,
          sealedPrivateKey: { ...sealedPrivateKey, keyId: 'short' },
        },
      })).toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid);

      expect(() => Encryption.validateEncryptionProperty({
        ...baseEncryption,
        publicAudience: {
          ...baseEncryption.publicAudience!,
          sealedPrivateKey: { ...sealedPrivateKey, ephemeralPublicKey: { crv: 'X25519', kty: 'OKP', x: 'short' } },
        },
      })).toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid);

      // Member publicAudience keyEncryption entry checks: empty fields, bad ephemeral key, low-order ephemeral key, duplicates.
      const memberEncryption = await Encryption.buildEncryptionProperty({
        initializationVector : iv,
        key                  : cek,
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
          keyId            : audienceKeyId,
          module           : 'https://example.com/module',
          publicKey        : audiencePublicKey,
          rootContextId    : 'nb/page1',
          rootPath         : 'notebook/page',
        }],
      });
      await expect(Encryption.validateEncryptionIntegrity(memberEncryption)).resolves.toBeUndefined();

      expect(() => Encryption.validateEncryptionProperty({
        ...memberEncryption,
        keyEncryption: [{ ...memberEncryption.keyEncryption[0], module: '' } as typeof memberEncryption.keyEncryption[0]],
      })).toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid);

      expect(() => Encryption.validateEncryptionProperty({
        ...memberEncryption,
        keyEncryption: [{ ...memberEncryption.keyEncryption[0], ephemeralPublicKey: { crv: 'X25519', kty: 'OKP', x: 'short' } }],
      })).toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid);

      await expect(Encryption.validateEncryptionIntegrity({
        ...memberEncryption,
        keyEncryption: [{ ...memberEncryption.keyEncryption[0], ephemeralPublicKey: lowOrderPublicKey }],
      })).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid);

      expect(() => Encryption.validateEncryptionProperty({
        ...memberEncryption,
        keyEncryption: [memberEncryption.keyEncryption[0], memberEncryption.keyEncryption[0]],
      })).toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceDuplicate);
    });

    it('should extract disclosedAudienceKey and decrypt member records via Records.decryptWithPublicAudience', async () => {
      const audiencePrivateKey = await X25519.generateKey() as PrivateKeyJwk;
      const audiencePublicKey = await X25519.getPublicKey({ key: audiencePrivateKey }) as PublicKeyJwk;
      const audiencePrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: audiencePrivateKey });
      const audienceKeyId = await Encryption.getKeyId(audiencePublicKey);
      const otherPrivateKey = await X25519.generateKey() as PrivateKeyJwk;

      const plaintext = Encoder.stringToBytes('public audience child payload');
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, plaintext);
      const encryption = await Encryption.buildEncryptionProperty({
        initializationVector : iv,
        key                  : cek,
        keyEncryptionInputs  : [{
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
          keyId            : audienceKeyId,
          module           : 'https://example.com/module',
          publicKey        : audiencePublicKey,
          rootContextId    : 'nb1/page1',
          rootPath         : 'notebook/page',
        }],
      });
      const memberMessage = {
        contextId  : 'nb1/page1/delta1',
        descriptor : {
          dataCid          : await Cid.computeDagPbCidFromBytes(ciphertext),
          dataFormat       : 'application/octet-stream',
          dataSize         : ciphertext.byteLength,
          dateCreated      : '2025-01-01T00:00:00.000000Z',
          interface        : 'Records',
          messageTimestamp : '2025-01-01T00:00:00.000000Z',
          method           : 'Write',
          module           : 'https://example.com/module',
          modulePath       : 'notebook/page/delta',
          parentId         : 'page1',
        },
        encryption,
        recordId: 'delta1',
      } as unknown as RecordsWriteMessage;

      // Decrypt with raw 32 bytes and with PrivateKeyJwk.
      const decFromBytes = await DataStream.toBytes(
        await Records.decryptWithPublicAudience(memberMessage, DataStream.fromBytes(ciphertext), audiencePrivateKeyBytes)
      );
      expect(ArrayUtility.byteArraysEqual(decFromBytes, plaintext)).toBe(true);

      const decFromJwk = await DataStream.toBytes(
        await Records.decryptWithPublicAudience(memberMessage, DataStream.fromBytes(ciphertext), audiencePrivateKey)
      );
      expect(ArrayUtility.byteArraysEqual(decFromJwk, plaintext)).toBe(true);

      // getDisclosedAudienceKeyBytes returns undefined unless published + publicAudience + disclosedAudienceKey.
      expect(Records.getDisclosedAudienceKeyBytes(memberMessage)).toBeUndefined();

      // Reject missing encryption, wrong byte length, non-X25519 JWK, wrong key, tampered ciphertext, wrong dataSize.
      const noEnc = { ...memberMessage, encryption: undefined } as unknown as RecordsWriteMessage;
      await expect(Records.decryptWithPublicAudience(noEnc, DataStream.fromBytes(ciphertext), audiencePrivateKeyBytes))
        .rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);

      await expect(Records.decryptWithPublicAudience(memberMessage, DataStream.fromBytes(ciphertext), new Uint8Array(16)))
        .rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyInvalid);

      await expect(Records.decryptWithPublicAudience(
        memberMessage, DataStream.fromBytes(ciphertext), { crv: 'Ed25519', d: 'x', kty: 'OKP', x: 'y' } as unknown as PrivateKeyJwk
      )).rejects.toThrow(DwnErrorCode.RecordsDerivePrivateKeyUnSupportedCurve);

      await expect(Records.decryptWithPublicAudience(memberMessage, DataStream.fromBytes(ciphertext), otherPrivateKey))
        .rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);

      const tampered = new Uint8Array(ciphertext);
      tampered[0] ^= 0xff;
      await expect(Records.decryptWithPublicAudience(memberMessage, DataStream.fromBytes(tampered), audiencePrivateKeyBytes))
        .rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);

      const badSize = structuredClone(memberMessage);
      badSize.descriptor.dataSize = ciphertext.byteLength + 1;
      await expect(Records.decryptWithPublicAudience(badSize, DataStream.fromBytes(ciphertext), audiencePrivateKeyBytes))
        .rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);

      // Defense-in-depth verifyPublicAudienceMemberParentKey rejects missing parent bundle or mismatched parent.
      const def: ModuleDefinition = {
        module    : 'https://example.com/module',
        published : true,
        types     : {
          notebook : { dataFormats: ['application/json'] },
          page     : { dataFormats: ['application/json'], encryptionRequired: true },
          delta    : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
        },
        structure: {
          notebook: {
            page: {
              $publishable    : true,
              $publicAudience : ['delta'],
              delta           : {},
            },
          },
        },
      };
      expect(() => verifyPublicAudienceMemberParentKey(memberMessage, def, undefined))
        .toThrow(DwnErrorCode.ModuleAuthorizationIncorrectContextId);
      const parentWithoutBundle = {
        contextId  : 'nb1/page1',
        descriptor : { module: 'https://example.com/module', modulePath: 'notebook/page' },
        encryption : { algorithm: ContentEncryptionAlgorithm.A256CTR, initializationVector: 'x', keyEncryption: [] },
        recordId   : 'page1',
      } as unknown as RecordsWriteMessage;
      expect(() => verifyPublicAudienceMemberParentKey(memberMessage, def, parentWithoutBundle))
        .toThrow(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceParentBundleMissing);

      const parentWithBundle = {
        contextId  : 'nb1/page1',
        descriptor : { module: 'https://example.com/module', modulePath: 'notebook/page' },
        encryption : {
          algorithm            : ContentEncryptionAlgorithm.A256CTR,
          initializationVector : 'x',
          keyEncryption        : [],
          publicAudience       : { keyId: audienceKeyId, publicKeyJwk: audiencePublicKey, sealedPrivateKey: {} },
        },
        recordId: 'page1',
      } as unknown as RecordsWriteMessage;
      const memberWithoutEntry = structuredClone(memberMessage);
      memberWithoutEntry.encryption!.keyEncryption = [];
      expect(() => verifyPublicAudienceMemberParentKey(memberWithoutEntry, def, parentWithBundle))
        .toThrow(DwnErrorCode.ModuleAuthorizationEncryptionPublicAudienceEntryMissing);
    });
  });
});
