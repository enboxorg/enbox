import type { KeyDecrypter } from '../../src/types/encryption-types.js';
import type { RecordsWriteMessage } from '../../src/types/records-types.js';
import type { ContextKeyBundle, DisclosedContextKey, DwnEncryption } from '../../src/utils/encryption.js';
import type { PrivateKeyJwk, PublicKeyJwk } from '../../src/types/jose-types.js';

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
  CONTEXT_DERIVATION_SCHEME,
  CONTEXT_SEAL_DERIVATION_SCHEME,
  Encryption,
  KeyAgreementAlgorithm,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
  SEAL_DERIVATION_SCHEME,
} from '../../src/utils/encryption.js';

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

  describe('selective publication crypto primitives', () => {
    const hexToBytes = (hex: string): Uint8Array => {
      const bytes = new Uint8Array(hex.length / 2);
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      }
      return bytes;
    };

    const makeNonCanonicalTrailingBitBase64Url = (canonical: string): string => {
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      const lastChar = canonical[canonical.length - 1];
      const idx = alphabet.indexOf(lastChar);
      // Flip LSB bit 0 (an unused trailing bit for 32-byte base64url) to produce a non-canonical 43-char encoding.
      const mutatedChar = alphabet[idx ^ 1];
      return canonical.slice(0, -1) + mutatedChar;
    };

    const createCanonicalContextKeyPair = async (): Promise<{
      keyId: string;
      publicKeyJwk: { kty: 'OKP'; crv: 'X25519'; x: string };
      privateKeyJwk: { kty: 'OKP'; crv: 'X25519'; x: string; d: string };
      privateKeyBytes: Uint8Array;
    }> => {
      const generated = await X25519.generateKey();
      const publicKeyJwk = { kty: 'OKP' as const, crv: 'X25519' as const, x: generated.x! };
      const privateKeyJwk = { kty: 'OKP' as const, crv: 'X25519' as const, x: generated.x!, d: generated.d! };
      const keyId = await Encryption.getKeyId(publicKeyJwk);
      const privateKeyBytes = await X25519.privateKeyToBytes({ privateKey: privateKeyJwk });
      return { keyId, publicKeyJwk, privateKeyJwk, privateKeyBytes };
    };

    const createValidContextEncryption = async (options?: {
      module?: string;
      contextPath?: string;
      contextId?: string;
      includePublicKeys?: boolean;
      plaintext?: Uint8Array;
    }): Promise<{
      cek: Uint8Array;
      iv: Uint8Array;
      plaintext: Uint8Array;
      ciphertext: Uint8Array;
      encryption: DwnEncryption;
      contextKeyPair: Awaited<ReturnType<typeof createCanonicalContextKeyPair>>;
      sealingPrivateKey: PrivateKeyJwk;
      sealingPublicKey: PublicKeyJwk;
      sealingKeyId: string;
      contextKeyBundle: ContextKeyBundle;
      disclosedKey: DisclosedContextKey;
    }> => {
      const module = options?.module ?? 'https://example.com/notebook';
      const contextPath = options?.contextPath ?? 'page';
      const contextId = options?.contextId ?? 'pageContext1';
      const plaintext = options?.plaintext ?? TestDataGenerator.randomBytes(128);
      const cek = TestDataGenerator.randomBytes(32);
      const iv = TestDataGenerator.randomBytes(16);
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, plaintext);

      const contextKeyPair = await createCanonicalContextKeyPair();
      const sealingGenerated = await X25519.generateKey();
      const sealingPrivateKey = sealingGenerated as PrivateKeyJwk;
      const sealingPublicKey: PublicKeyJwk = { kty: 'OKP', crv: 'X25519', x: sealingGenerated.x! };
      const sealingKeyId = await Encryption.getKeyId(sealingPublicKey);

      const sealedPrivateKey = await Encryption.wrapContextSeal({
        privateKeyBytes : contextKeyPair.privateKeyBytes,
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          contextId,
          contextKeyId     : contextKeyPair.keyId,
          contextPath,
          derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
          keyId            : sealingKeyId,
          module,
          publicKey        : sealingPublicKey,
        },
      });

      const contextKeyBundle: ContextKeyBundle = {
        keyId        : contextKeyPair.keyId,
        publicKeyJwk : contextKeyPair.publicKeyJwk,
        sealedPrivateKey,
      };
      const disclosedKey: DisclosedContextKey = {
        keyId         : contextKeyPair.keyId,
        privateKeyJwk : contextKeyPair.privateKeyJwk,
      };

      const encryption = await Encryption.buildEncryptionProperty({
        contextKey           : contextKeyBundle,
        initializationVector : iv,
        key                  : cek,
        keyEncryptionInputs  : [
          {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme : KeyDerivationScheme.ModulePath,
            keyId            : sealingKeyId,
            publicKey        : sealingPublicKey,
          },
          {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            contextId,
            contextPath,
            derivationScheme : CONTEXT_DERIVATION_SCHEME,
            keyId            : contextKeyPair.keyId,
            module,
            publicKey        : contextKeyPair.publicKeyJwk,
          },
        ],
        publicKeys: options?.includePublicKeys ? [disclosedKey] : undefined,
      });

      return {
        cek,
        iv,
        plaintext,
        ciphertext,
        encryption,
        contextKeyPair,
        sealingPrivateKey,
        sealingPublicKey,
        sealingKeyId,
        contextKeyBundle,
        disclosedKey,
      };
    };

    describe('context key wrapping & HKDF domain separation', () => {
      it('should wrap and unwrap CEKs under context derivationScheme with exact domain separation', async () => {
        const contextKeyPair = await createCanonicalContextKeyPair();
        const cek = TestDataGenerator.randomBytes(32);

        const wrapped = await Encryption.wrapKey({
          cek,
          keyInput: {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            contextId        : 'root/page1',
            contextPath      : 'notebook/page',
            derivationScheme : CONTEXT_DERIVATION_SCHEME,
            keyId            : contextKeyPair.keyId,
            module           : 'https://example.com/a|b',
            publicKey        : contextKeyPair.publicKeyJwk,
          },
        });

        const baseEntry = {
          algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          contextId          : 'root/page1',
          contextPath        : 'notebook/page',
          derivationScheme   : CONTEXT_DERIVATION_SCHEME,
          encryptedKey       : Encoder.bytesToBase64Url(wrapped.encryptedKey),
          ephemeralPublicKey : wrapped.ephemeralPublicKey,
          keyId              : contextKeyPair.keyId,
          module             : 'https://example.com/a|b',
        } as const;

        const unwrapped = await Encryption.unwrapKey(contextKeyPair.privateKeyJwk, baseEntry);
        expect(ArrayUtility.byteArraysEqual(unwrapped, cek)).toBe(true);

        // Domain-separation checks: changing any tuple component or shifting delimiters must fail unwrap.
        await expect(Encryption.unwrapKey(contextKeyPair.privateKeyJwk, {
          ...baseEntry,
          module      : 'https://example.com/a',
          contextPath : 'b|notebook/page',
        })).rejects.toThrow();

        await expect(Encryption.unwrapKey(contextKeyPair.privateKeyJwk, {
          ...baseEntry,
          contextId: 'root/page2',
        })).rejects.toThrow();

        await expect(Encryption.unwrapKey(contextKeyPair.privateKeyJwk, {
          ...baseEntry,
          contextPath: 'notebook/other',
        })).rejects.toThrow();

        // Cross-scheme isolation: context wrap must not unwrap as modulePath or roleAudience.
        await expect(Encryption.unwrapKey(contextKeyPair.privateKeyJwk, {
          algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme   : KeyDerivationScheme.ModulePath,
          encryptedKey       : baseEntry.encryptedKey,
          ephemeralPublicKey : baseEntry.ephemeralPublicKey,
          keyId              : contextKeyPair.keyId,
        })).rejects.toThrow();

        await expect(Encryption.unwrapKey(contextKeyPair.privateKeyJwk, {
          algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme   : ROLE_AUDIENCE_DERIVATION_SCHEME,
          encryptedKey       : baseEntry.encryptedKey,
          ephemeralPublicKey : baseEntry.ephemeralPublicKey,
          keyId              : contextKeyPair.keyId,
          module             : baseEntry.module,
          rolePath           : baseEntry.contextPath,
        })).rejects.toThrow();
      });

      it('should omit optional contextKey and publicKeys in buildEncryptionProperty when undefined', async () => {
        const fixture = await createValidContextEncryption({ includePublicKeys: false });
        expect(fixture.encryption.contextKey).toBeDefined();
        expect('publicKeys' in fixture.encryption).toBe(false);

        const publishedFixture = await createValidContextEncryption({ includePublicKeys: true });
        expect(publishedFixture.encryption.publicKeys).toHaveLength(1);
      });
    });

    describe('wrapContextSeal & unwrapContextSeal', () => {
      it('should wrap and unwrap context private key bytes with exact domain separation', async () => {
        const contextKeyPair = await createCanonicalContextKeyPair();
        const sealingPrivateKey = await X25519.generateKey() as PrivateKeyJwk;
        const sealingPublicKey = await X25519.getPublicKey({ key: sealingPrivateKey }) as PublicKeyJwk;
        const sealingKeyId = await Encryption.getKeyId(sealingPublicKey);

        const module = 'https://example.org/modules/notebook';
        const contextPath = 'notebook/page';
        const contextId = 'ctx1/page1';

        const seal = await Encryption.wrapContextSeal({
          privateKeyBytes : contextKeyPair.privateKeyBytes,
          keyInput        : {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            contextId,
            contextKeyId     : contextKeyPair.keyId,
            contextPath,
            derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
            keyId            : sealingKeyId,
            module,
            publicKey        : sealingPublicKey,
          },
        });

        expect(seal.derivationScheme).toBe(CONTEXT_SEAL_DERIVATION_SCHEME);
        expect(seal.keyId).toBe(sealingKeyId);

        const unwrapped = await Encryption.unwrapContextSeal({
          contextId,
          contextKeyId        : contextKeyPair.keyId,
          contextPath,
          module,
          recipientPrivateKey : sealingPrivateKey,
          seal,
        });
        expect(ArrayUtility.byteArraysEqual(unwrapped, contextKeyPair.privateKeyBytes)).toBe(true);

        // Domain separation across fields.
        await expect(Encryption.unwrapContextSeal({
          contextId           : 'ctx1/page2',
          contextKeyId        : contextKeyPair.keyId,
          contextPath,
          module,
          recipientPrivateKey : sealingPrivateKey,
          seal,
        })).rejects.toThrow();

        await expect(Encryption.unwrapContextSeal({
          contextId,
          contextKeyId        : contextKeyPair.keyId,
          contextPath         : 'notebook/other',
          module,
          recipientPrivateKey : sealingPrivateKey,
          seal,
        })).rejects.toThrow();

        await expect(Encryption.unwrapContextSeal({
          contextId,
          contextKeyId        : 'Z'.repeat(43),
          contextPath,
          module,
          recipientPrivateKey : sealingPrivateKey,
          seal,
        })).rejects.toThrow();

        // Cross-scheme isolation: contextSeal must not unwrap as role-audience seal.
        await expect(Encryption.unwrapSeal({
          audienceKeyId       : contextKeyPair.keyId,
          contextId,
          module,
          recipientPrivateKey : sealingPrivateKey,
          rolePath            : contextPath,
          seal                : {
            ...seal,
            derivationScheme: SEAL_DERIVATION_SCHEME,
          },
        })).rejects.toThrow();
      });

      it('should reject unsupported algorithms and invalid key lengths in wrapContextSeal / unwrapContextSeal', async () => {
        const key = await X25519.generateKey() as PrivateKeyJwk;
        const pub = await X25519.getPublicKey({ key }) as PublicKeyJwk;
        const keyId = await Encryption.getKeyId(pub);

        await expect(Encryption.wrapContextSeal({
          privateKeyBytes : TestDataGenerator.randomBytes(31),
          keyInput        : {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            contextId        : 'ctx',
            contextKeyId     : keyId,
            contextPath      : 'page',
            derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
            keyId,
            module           : 'https://example.com/m',
            publicKey        : pub,
          },
        })).rejects.toThrow('must be 32 bytes');

        await expect(Encryption.wrapContextSeal({
          privateKeyBytes : TestDataGenerator.randomBytes(32),
          keyInput        : {
            algorithm        : 'unsupported-alg' as KeyAgreementAlgorithm,
            contextId        : 'ctx',
            contextKeyId     : keyId,
            contextPath      : 'page',
            derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
            keyId,
            module           : 'https://example.com/m',
            publicKey        : pub,
          },
        })).rejects.toThrow('Unsupported key agreement algorithm');

        await expect(Encryption.unwrapContextSeal({
          contextId           : 'ctx',
          contextKeyId        : keyId,
          contextPath         : 'page',
          module              : 'https://example.com/m',
          recipientPrivateKey : key,
          seal                : {
            algorithm          : 'unsupported-alg' as KeyAgreementAlgorithm,
            derivationScheme   : CONTEXT_SEAL_DERIVATION_SCHEME,
            encryptedKey       : 'AAAA',
            ephemeralPublicKey : pub,
            keyId,
          },
        })).rejects.toThrow('Unsupported key agreement algorithm');

        await expect(Encryption.unwrapContextSeal({
          contextId           : 'ctx',
          contextKeyId        : keyId,
          contextPath         : 'page',
          module              : 'https://example.com/m',
          recipientPrivateKey : key,
          seal                : {
            algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme   : SEAL_DERIVATION_SCHEME as unknown as typeof CONTEXT_SEAL_DERIVATION_SCHEME,
            encryptedKey       : 'AAAA',
            ephemeralPublicKey : pub,
            keyId,
          },
        })).rejects.toThrow('Unsupported context seal derivation scheme');

        await expect(Encryption.unwrapSeal({
          audienceKeyId       : keyId,
          contextId           : 'ctx',
          module              : 'https://example.com/m',
          recipientPrivateKey : key,
          rolePath            : 'member',
          seal                : {
            algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            derivationScheme   : CONTEXT_SEAL_DERIVATION_SCHEME as unknown as typeof SEAL_DERIVATION_SCHEME,
            encryptedKey       : 'AAAA',
            ephemeralPublicKey : pub,
            keyId,
          },
        })).rejects.toThrow('Unsupported seal derivation scheme');
      });
    });

    describe('validateEncryptionProperty & validateEncryptionIntegrity', () => {
      it('should accept valid encryption with contextKey, publicKeys, and context wraps', async () => {
        const fixture = await createValidContextEncryption({ includePublicKeys: true });
        expect(() => Encryption.validateEncryptionProperty(fixture.encryption)).not.toThrow();
        await expect(Encryption.validateEncryptionIntegrity(fixture.encryption)).resolves.toBeUndefined();
      });

      it('should reject forged privateKeyJwk.d with valid x matching contextKey.publicKeyJwk.x', async () => {
        const fixture = await createValidContextEncryption({ includePublicKeys: true });
        const forgedPrivateKey = await X25519.generateKey();
        const forgedEncryption = structuredClone(fixture.encryption);
        forgedEncryption.publicKeys![0].privateKeyJwk = {
          kty : 'OKP',
          crv : 'X25519',
          x   : fixture.contextKeyPair.publicKeyJwk.x!,
          d   : forgedPrivateKey.d!,
        };

        // Sync format check passes because x matches contextKey.publicKeyJwk.x and d is canonical 32 bytes,
        // while async integrity check derives the public key from d via X25519.computePublicKey and rejects it.
        expect(() => Encryption.validateEncryptionProperty(forgedEncryption)).not.toThrow();
        await expect(Encryption.validateEncryptionIntegrity(forgedEncryption)).rejects.toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid
        );
      });

      it('should reject publicKeys when contextKey is absent', async () => {
        const fixture = await createValidContextEncryption({ includePublicKeys: true });
        const missingContextKey = structuredClone(fixture.encryption);
        delete missingContextKey.contextKey;

        expect(() => Encryption.validateEncryptionProperty(missingContextKey)).toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid
        );
        await expect(Encryption.validateEncryptionIntegrity(missingContextKey)).rejects.toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid
        );
      });

      it('should reject all RFC 7748 low-order X25519 points in contextKey, sealedPrivateKey, and context wraps', async () => {
        const lowOrderPointHexes = [
          '0000000000000000000000000000000000000000000000000000000000000000',
          '0100000000000000000000000000000000000000000000000000000000000000',
          'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
          '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
          'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
          'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
          'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
        ];

        const fixture = await createValidContextEncryption({ includePublicKeys: false });

        for (const hex of lowOrderPointHexes) {
          const lowOrderX = Encoder.bytesToBase64Url(hexToBytes(hex));
          const lowOrderPub: PublicKeyJwk = { kty: 'OKP', crv: 'X25519', x: lowOrderX };
          const lowOrderKeyId = await Encryption.getKeyId(lowOrderPub);

          // 1. In contextKey.publicKeyJwk
          const badContextKey = structuredClone(fixture.encryption);
          badContextKey.contextKey!.publicKeyJwk = lowOrderPub;
          badContextKey.contextKey!.keyId = lowOrderKeyId;
          await expect(Encryption.validateEncryptionIntegrity(badContextKey)).rejects.toThrow(
            DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid
          );

          // 2. In contextKey.sealedPrivateKey.ephemeralPublicKey
          const badSealEphemeral = structuredClone(fixture.encryption);
          badSealEphemeral.contextKey!.sealedPrivateKey.ephemeralPublicKey = lowOrderPub;
          await expect(Encryption.validateEncryptionIntegrity(badSealEphemeral)).rejects.toThrow(
            DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid
          );

          // 3. In keyEncryption context entry ephemeralPublicKey
          const badContextEphemeral = structuredClone(fixture.encryption);
          const ctxEntry = badContextEphemeral.keyEncryption.find((e): boolean => e.derivationScheme === CONTEXT_DERIVATION_SCHEME)!;
          ctxEntry.ephemeralPublicKey = lowOrderPub;
          await expect(Encryption.validateEncryptionIntegrity(badContextEphemeral)).rejects.toThrow(
            DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid
          );
        }
      });

      it('should reject non-canonical base64url encodings (trailing bits, padding, wrong length)', async () => {
        const fixture = await createValidContextEncryption({ includePublicKeys: true });
        const canonicalX = fixture.contextKeyPair.publicKeyJwk.x!;
        const canonicalD = fixture.contextKeyPair.privateKeyJwk.d!;
        const nonCanonicalX = makeNonCanonicalTrailingBitBase64Url(canonicalX);
        const nonCanonicalD = makeNonCanonicalTrailingBitBase64Url(canonicalD);
        const paddedX = `${canonicalX}=`;
        const shortX = Encoder.bytesToBase64Url(TestDataGenerator.randomBytes(31));

        for (const badX of [nonCanonicalX, paddedX, shortX]) {
          const badContextKey = structuredClone(fixture.encryption);
          delete badContextKey.publicKeys;
          (badContextKey.contextKey!.publicKeyJwk as { x: string }).x = badX;
          expect(() => Encryption.validateEncryptionProperty(badContextKey)).toThrow(
            DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid
          );
        }

        for (const badD of [nonCanonicalD, `${canonicalD}=`, shortX]) {
          const badPublicKey = structuredClone(fixture.encryption);
          (badPublicKey.publicKeys![0].privateKeyJwk as { d: string }).d = badD;
          expect(() => Encryption.validateEncryptionProperty(badPublicKey)).toThrow(
            DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid
          );
        }

        const badContextEphemeral = structuredClone(fixture.encryption);
        const ctxEntry = badContextEphemeral.keyEncryption.find((e): boolean => e.derivationScheme === CONTEXT_DERIVATION_SCHEME)!;
        (ctxEntry.ephemeralPublicKey as { x: string }).x = makeNonCanonicalTrailingBitBase64Url(
          (ctxEntry.ephemeralPublicKey as { x: string }).x
        );
        expect(() => Encryption.validateEncryptionProperty(badContextEphemeral)).toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid
        );
      });

      it('should reject contextKey.keyId mismatch and extra JWK fields', async () => {
        const fixture = await createValidContextEncryption({ includePublicKeys: false });

        const mismatchedKeyId = structuredClone(fixture.encryption);
        mismatchedKeyId.contextKey!.keyId = 'Z'.repeat(43);
        await expect(Encryption.validateEncryptionIntegrity(mismatchedKeyId)).rejects.toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid
        );

        const extraFieldOnPublicJwk = structuredClone(fixture.encryption);
        (extraFieldOnPublicJwk.contextKey!.publicKeyJwk as Record<string, unknown>).kid = fixture.contextKeyPair.keyId;
        expect(() => Encryption.validateEncryptionProperty(extraFieldOnPublicJwk)).toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid
        );
      });

      it('should reject duplicate (module, contextPath, contextId, keyId) tuples and empty context fields', async () => {
        const fixture = await createValidContextEncryption({ includePublicKeys: false });
        const ctxEntry = fixture.encryption.keyEncryption.find((e): boolean => e.derivationScheme === CONTEXT_DERIVATION_SCHEME)!;

        const duplicateEncryption = structuredClone(fixture.encryption);
        duplicateEncryption.keyEncryption.push(structuredClone(ctxEntry));
        expect(() => Encryption.validateEncryptionProperty(duplicateEncryption)).toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextEntryDuplicate
        );

        // Distinct contextId with the same module/contextPath/keyId must be allowed.
        const distinctEncryption = structuredClone(fixture.encryption);
        distinctEncryption.keyEncryption.push({
          ...structuredClone(ctxEntry),
          contextId: 'anotherContextId',
        } as typeof ctxEntry);
        expect(() => Encryption.validateEncryptionProperty(distinctEncryption)).not.toThrow();

        // Empty module / contextPath / contextId must be rejected.
        for (const field of ['module', 'contextPath', 'contextId'] as const) {
          const emptyFieldEncryption = structuredClone(fixture.encryption);
          const target = emptyFieldEncryption.keyEncryption.find((e): boolean => e.derivationScheme === CONTEXT_DERIVATION_SCHEME)!;
          (target as Record<string, unknown>)[field] = '';
          expect(() => Encryption.validateEncryptionProperty(emptyFieldEncryption)).toThrow(
            DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextEntryInvalid
          );
        }
      });
    });

    describe('Encryption.decryptStream()', () => {
      const makeChunkedStream = (bytes: Uint8Array, chunkSizes: number[]): ReadableStream<Uint8Array> => {
        let offset = 0;
        let idx = 0;
        return new ReadableStream<Uint8Array>({
          pull(controller): void {
            if (offset >= bytes.byteLength) {
              controller.close();
              return;
            }
            const size = chunkSizes[idx % chunkSizes.length];
            idx++;
            const end = Math.min(offset + size, bytes.byteLength);
            controller.enqueue(bytes.subarray(offset, end));
            offset = end;
          },
        });
      };

      it('should decrypt boundary sizes accurately via streaming', async () => {
        const key = TestDataGenerator.randomBytes(32);
        const iv = TestDataGenerator.randomBytes(16);

        for (const size of [0, 1, 15, 16, 17, 31, 32, 33, 256]) {
          const plaintext = size === 0 ? new Uint8Array(0) : TestDataGenerator.randomBytes(size);
          const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, key, iv, plaintext);
          const decryptedStream = await Encryption.decryptStream(
            ContentEncryptionAlgorithm.A256CTR,
            key,
            iv,
            DataStream.fromBytes(ciphertext),
            ciphertext.byteLength,
          );
          const decrypted = await DataStream.toBytes(decryptedStream);
          expect(ArrayUtility.byteArraysEqual(decrypted, plaintext)).toBe(true);
        }
      });

      it('should match Encryption.decrypt across arbitrary chunk splits (1B, 7B, 15B, 16B, 17B, 0B, random)', async () => {
        const key = TestDataGenerator.randomBytes(32);
        const iv = TestDataGenerator.randomBytes(16);
        const keyCopy = new Uint8Array(key);
        const ivCopy = new Uint8Array(iv);
        const plaintext = TestDataGenerator.randomBytes(513);
        const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, key, iv, plaintext);

        const splitPatterns: number[][] = [
          [1],
          [7],
          [15],
          [16],
          [17],
          [31],
          [32],
          [33],
          [0, 1, 0, 7, 15, 0, 16, 17, 3, 29, 64, 5],
        ];

        // Add deterministic pseudo-random chunk sizes spanning sub-block and multi-block lengths.
        const randomSizes: number[] = [];
        let seed = 0x5eed1234;
        for (let i = 0; i < 64; i++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          randomSizes.push((seed % 49) + 1);
        }
        splitPatterns.push(randomSizes);

        for (const pattern of splitPatterns) {
          const decryptedStream = await Encryption.decryptStream(
            ContentEncryptionAlgorithm.A256CTR,
            key,
            iv,
            makeChunkedStream(ciphertext, pattern),
            ciphertext.byteLength,
          );
          const decrypted = await DataStream.toBytes(decryptedStream);
          expect(ArrayUtility.byteArraysEqual(decrypted, plaintext)).toBe(true);
        }

        // Caller's key and IV buffers must remain untouched.
        expect(ArrayUtility.byteArraysEqual(key, keyCopy)).toBe(true);
        expect(ArrayUtility.byteArraysEqual(iv, ivCopy)).toBe(true);
      });

      it('should carry 128-bit big-endian counters accurately across byte and full wraparound boundaries', async () => {
        const key = TestDataGenerator.randomBytes(32);
        const plaintext = TestDataGenerator.randomBytes(100);
        const ivCases = [
          // Carry from byte 15 into byte 14 (0x00fe -> 0x0100)
          hexToBytes('000000000000000000000000000000fe'),
          // Carry across two bytes (0x00ffff -> 0x010000)
          hexToBytes('0000000000000000000000000000ffff'),
          // Full 128-bit wraparound (0xff...fffe -> 0xff...ffff -> 0x00...0000 -> 0x00...0001)
          hexToBytes('fffffffffffffffffffffffffffffffe'),
        ];

        for (const iv of ivCases) {
          const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, key, iv, plaintext);
          for (const chunkSize of [1, 7, 15, 16, 17, 32]) {
            const decryptedStream = await Encryption.decryptStream(
              ContentEncryptionAlgorithm.A256CTR,
              key,
              iv,
              makeChunkedStream(ciphertext, [chunkSize]),
              ciphertext.byteLength,
            );
            const decrypted = await DataStream.toBytes(decryptedStream);
            expect(ArrayUtility.byteArraysEqual(decrypted, plaintext)).toBe(true);
          }
        }
      });

      it('should stream incrementally (O(1) memory) without buffering the full ciphertext', async () => {
        const key = TestDataGenerator.randomBytes(32);
        const iv = TestDataGenerator.randomBytes(16);
        const plaintext = TestDataGenerator.randomBytes(64);
        const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, key, iv, plaintext);

        let streamController!: ReadableStreamDefaultController<Uint8Array>;
        const liveCipherStream = new ReadableStream<Uint8Array>({
          start(controller): void {
            streamController = controller;
          },
        });

        const decryptedStream = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR,
          key,
          iv,
          liveCipherStream,
          ciphertext.byteLength,
        );
        const reader = decryptedStream.getReader();

        // Push only 7 bytes (less than 1 AES block) without closing the stream and read plaintext immediately.
        streamController.enqueue(ciphertext.subarray(0, 7));
        const firstRead = await reader.read();
        expect(firstRead.done).toBe(false);
        expect(ArrayUtility.byteArraysEqual(firstRead.value!, plaintext.subarray(0, 7))).toBe(true);

        // Push the remainder and close.
        streamController.enqueue(ciphertext.subarray(7));
        streamController.close();

        const remainingChunks: Uint8Array[] = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          remainingChunks.push(value);
        }
        const totalLength = remainingChunks.reduce((sum, c): number => sum + c.byteLength, 0);
        const combined = new Uint8Array(totalLength);
        let offset = 0;
        for (const chunk of remainingChunks) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        expect(ArrayUtility.byteArraysEqual(combined, plaintext.subarray(7))).toBe(true);
      });

      it('should stream-decrypt multi-MB payloads matching Encryption.decrypt byte-for-byte', async () => {
        const key = TestDataGenerator.randomBytes(32);
        const iv = TestDataGenerator.randomBytes(16);
        const size = 3 * 1024 * 1024 + 137; // ~3 MiB + odd tail
        const plaintext = TestDataGenerator.randomBytes(size);
        const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, key, iv, plaintext);

        // Feed non-aligned chunks (50_003 bytes) to stress slice boundaries and partial-block transitions.
        const decryptedStream = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR,
          key,
          iv,
          makeChunkedStream(ciphertext, [50_003, 65_536, 13]),
          ciphertext.byteLength,
        );
        const decrypted = await DataStream.toBytes(decryptedStream);
        expect(ArrayUtility.byteArraysEqual(decrypted, plaintext)).toBe(true);
      });

      it('should cancel the upstream stream cleanly when the consumer cancels mid-stream', async () => {
        const key = TestDataGenerator.randomBytes(32);
        const iv = TestDataGenerator.randomBytes(16);
        const ciphertext = TestDataGenerator.randomBytes(1024);

        let cancelReason: unknown;
        let canceled = false;
        let chunkIndex = 0;
        const upstream = new ReadableStream<Uint8Array>({
          pull(controller): void {
            const start = chunkIndex * 64;
            chunkIndex++;
            if (start >= ciphertext.byteLength) {
              controller.close();
              return;
            }
            controller.enqueue(ciphertext.subarray(start, start + 64));
          },
          cancel(reason): void {
            canceled = true;
            cancelReason = reason;
          },
        });

        const decryptedStream = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR,
          key,
          iv,
          upstream,
          ciphertext.byteLength,
        );
        const reader = decryptedStream.getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);

        await reader.cancel('client disconnected');
        expect(canceled).toBe(true);
        expect(cancelReason).toBe('client disconnected');
      });

      it('should cleanly cancel when aborted during a pending read', async () => {
        const key = TestDataGenerator.randomBytes(32);
        const iv = TestDataGenerator.randomBytes(16);

        let canceled = false;
        const stalledUpstream = new ReadableStream<Uint8Array>({
          cancel(): void {
            canceled = true;
          },
        });

        const decryptedStream = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR,
          key,
          iv,
          stalledUpstream,
          128,
        );
        const reader = decryptedStream.getReader();
        const pendingRead = reader.read();

        await reader.cancel('aborted while waiting');
        const readResult = await pendingRead;
        expect(readResult.done).toBe(true);
        expect(canceled).toBe(true);
      });

      it('should error on short/truncated, oversized, and errored upstream streams', async () => {
        const key = TestDataGenerator.randomBytes(32);
        const iv = TestDataGenerator.randomBytes(16);
        const ciphertext = await Encryption.encrypt(
          ContentEncryptionAlgorithm.A256CTR,
          key,
          iv,
          TestDataGenerator.randomBytes(64),
        );

        // Truncated stream (short by 1 byte)
        const truncatedStream = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR,
          key,
          iv,
          DataStream.fromBytes(ciphertext.subarray(0, 63)),
          64,
        );
        await expect(DataStream.toBytes(truncatedStream)).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);

        // Empty stream when expectedDataSize > 0
        const emptyTruncated = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR,
          key,
          iv,
          DataStream.fromBytes(new Uint8Array(0)),
          10,
        );
        await expect(DataStream.toBytes(emptyTruncated)).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);

        // Oversized stream rejects immediately and cancels upstream
        let upstreamCanceled = false;
        let pullStep = 0;
        const oversizedUpstream = new ReadableStream<Uint8Array>({
          pull(controller): void {
            if (pullStep === 0) {
              controller.enqueue(ciphertext.subarray(0, 32));
            } else if (pullStep === 1) {
              controller.enqueue(ciphertext.subarray(32, 64));
            } else {
              controller.enqueue(new Uint8Array([1]));
            }
            pullStep++;
          },
          cancel(): void {
            upstreamCanceled = true;
          },
        });
        const oversizedStream = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR,
          key,
          iv,
          oversizedUpstream,
          64,
        );
        await expect(DataStream.toBytes(oversizedStream)).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);
        expect(upstreamCanceled).toBe(true);

        // Oversized stream whose upstream cancel() throws still surfaces RecordsWriteDataSizeMismatch
        let throwingCancelCalled = false;
        let throwingPullStep = 0;
        const oversizedThrowingCancelUpstream = new ReadableStream<Uint8Array>({
          pull(controller): void {
            if (throwingPullStep === 0) {
              controller.enqueue(ciphertext.subarray(0, 64));
            } else {
              controller.enqueue(new Uint8Array([1]));
            }
            throwingPullStep++;
          },
          cancel(): void {
            throwingCancelCalled = true;
            throw new Error('upstream cancel failed');
          },
        });
        const oversizedThrowingStream = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR,
          key,
          iv,
          oversizedThrowingCancelUpstream,
          64,
        );
        await expect(DataStream.toBytes(oversizedThrowingStream)).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);
        expect(throwingCancelCalled).toBe(true);

        // Upstream error propagates to consumer
        const erroredUpstream = new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(ciphertext.subarray(0, 16));
            controller.error(new Error('storage read interrupted'));
          },
        });
        const failingStream = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR,
          key,
          iv,
          erroredUpstream,
          64,
        );
        await expect(DataStream.toBytes(failingStream)).rejects.toThrow('storage read interrupted');

        // Invalid expectedDataSize rejects up front
        await expect(Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR,
          key,
          iv,
          DataStream.fromBytes(ciphertext),
          -1,
        )).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);
      });
    });

    describe('Records.decryptPublic()', () => {
      it('should decrypt a directly published encrypted record using encryption.publicKeys', async () => {
        const plaintext = Encoder.stringToBytes('directly published secret document');
        const fixture = await createValidContextEncryption({
          contextId         : 'rootPage1',
          contextPath       : 'page',
          includePublicKeys : true,
          module            : 'https://example.com/notebook',
          plaintext,
        });

        const message = {
          recordId   : 'rootPage1',
          contextId  : 'rootPage1',
          descriptor : {
            dataCid          : await Cid.computeDagPbCidFromBytes(fixture.ciphertext),
            dataFormat       : 'text/plain',
            dataSize         : fixture.ciphertext.byteLength,
            dateCreated      : '2024-01-01T00:00:00.000000Z',
            datePublished    : '2024-01-01T00:00:00.000000Z',
            interface        : 'Records',
            messageTimestamp : '2024-01-01T00:00:00.000000Z',
            method           : 'Write',
            module           : 'https://example.com/notebook',
            modulePath       : 'page',
            published        : true,
          },
          encryption: fixture.encryption,
        } as unknown as RecordsWriteMessage;

        const decryptedStream = await Records.decryptPublic(message, DataStream.fromBytes(fixture.ciphertext));
        const decrypted = await DataStream.toBytes(decryptedStream);
        expect(ArrayUtility.byteArraysEqual(decrypted, plaintext)).toBe(true);
      });

      it('should decrypt an inherited encrypted child using publishedAncestors and ignore non-ancestor prefixes', async () => {
        const parentFixture = await createValidContextEncryption({
          contextId         : 'rootPage1',
          contextPath       : 'page',
          includePublicKeys : true,
          module            : 'https://example.com/notebook',
        });

        const unrelatedFixture = await createValidContextEncryption({
          contextId         : 'rootPage',
          contextPath       : 'page',
          includePublicKeys : true,
          module            : 'https://example.com/notebook',
        });

        const childPlaintext = Encoder.stringToBytes('inherited child attachment content');
        const childCek = TestDataGenerator.randomBytes(32);
        const childIv = TestDataGenerator.randomBytes(16);
        const childCiphertext = await Encryption.encrypt(
          ContentEncryptionAlgorithm.A256CTR, childCek, childIv, childPlaintext
        );
        const childEncryption = await Encryption.buildEncryptionProperty({
          initializationVector : childIv,
          key                  : childCek,
          keyEncryptionInputs  : [{
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            contextId        : 'rootPage1',
            contextPath      : 'page',
            derivationScheme : CONTEXT_DERIVATION_SCHEME,
            keyId            : parentFixture.contextKeyPair.keyId,
            module           : 'https://example.com/notebook',
            publicKey        : parentFixture.contextKeyPair.publicKeyJwk,
          }],
        });

        const childMessage = {
          recordId   : 'attachment1',
          contextId  : 'rootPage1/attachment1',
          descriptor : {
            dataCid          : await Cid.computeDagPbCidFromBytes(childCiphertext),
            dataFormat       : 'application/octet-stream',
            dataSize         : childCiphertext.byteLength,
            dateCreated      : '2024-01-01T00:00:01.000000Z',
            interface        : 'Records',
            messageTimestamp : '2024-01-01T00:00:01.000000Z',
            method           : 'Write',
            module           : 'https://example.com/notebook',
            modulePath       : 'page/attachment',
            parentId         : 'rootPage1',
          },
          encryption: childEncryption,
        } as unknown as RecordsWriteMessage;

        const parentAncestor = {
          recordId   : 'rootPage1',
          contextId  : 'rootPage1',
          descriptor : {
            module     : 'https://example.com/notebook',
            modulePath : 'page',
            published  : true,
          },
          encryption: parentFixture.encryption,
        } as unknown as RecordsWriteMessage;

        const prefixCollidingNonAncestor = {
          recordId   : 'rootPage',
          contextId  : 'rootPage',
          descriptor : {
            module     : 'https://example.com/notebook',
            modulePath : 'page',
            published  : true,
          },
          encryption: unrelatedFixture.encryption,
        } as unknown as RecordsWriteMessage;

        // Without publishedAncestors, decryption fails.
        await expect(
          Records.decryptPublic(childMessage, DataStream.fromBytes(childCiphertext))
        ).rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);

        // With only a prefix-colliding non-ancestor (`rootPage` vs `rootPage1/attachment1`), decryption fails.
        await expect(
          Records.decryptPublic(childMessage, DataStream.fromBytes(childCiphertext), [prefixCollidingNonAncestor])
        ).rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);

        // With the real published ancestor present alongside unrelated entries, decryption succeeds.
        const decryptedStream = await Records.decryptPublic(
          childMessage,
          DataStream.fromBytes(childCiphertext),
          [prefixCollidingNonAncestor, parentAncestor],
        );
        const decrypted = await DataStream.toBytes(decryptedStream);
        expect(ArrayUtility.byteArraysEqual(decrypted, childPlaintext)).toBe(true);
      });

      it('should reject same-length last-chunk corruption with RecordsWriteDataCidMismatch before releasing plaintext', async () => {
        const plaintext = TestDataGenerator.randomBytes(250_000); // spans multiple chunks in DataStream.fromBytes
        const fixture = await createValidContextEncryption({
          contextId         : 'rootPage1',
          contextPath       : 'page',
          includePublicKeys : true,
          module            : 'https://example.com/notebook',
          plaintext,
        });

        const message = {
          recordId   : 'rootPage1',
          contextId  : 'rootPage1',
          descriptor : {
            dataCid          : await Cid.computeDagPbCidFromBytes(fixture.ciphertext),
            dataFormat       : 'application/octet-stream',
            dataSize         : fixture.ciphertext.byteLength,
            dateCreated      : '2024-01-01T00:00:00.000000Z',
            datePublished    : '2024-01-01T00:00:00.000000Z',
            interface        : 'Records',
            messageTimestamp : '2024-01-01T00:00:00.000000Z',
            method           : 'Write',
            module           : 'https://example.com/notebook',
            modulePath       : 'page',
            published        : true,
          },
          encryption: fixture.encryption,
        } as unknown as RecordsWriteMessage;

        const corrupted = new Uint8Array(fixture.ciphertext);
        corrupted[corrupted.byteLength - 1] ^= 0x01; // flip 1 bit in final byte, same length

        const decryptSpy = sinon.spy(Encryption, 'decrypt');
        await expect(
          Records.decryptPublic(message, DataStream.fromBytes(corrupted))
        ).rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);
        expect(decryptSpy.called).toBe(false);
      });

      it('should reject dataSize mismatch with RecordsWriteDataSizeMismatch before releasing plaintext', async () => {
        const plaintext = TestDataGenerator.randomBytes(64);
        const fixture = await createValidContextEncryption({
          contextId         : 'rootPage1',
          contextPath       : 'page',
          includePublicKeys : true,
          module            : 'https://example.com/notebook',
          plaintext,
        });

        const message = {
          recordId   : 'rootPage1',
          contextId  : 'rootPage1',
          descriptor : {
            dataCid          : await Cid.computeDagPbCidFromBytes(fixture.ciphertext),
            dataFormat       : 'application/octet-stream',
            dataSize         : fixture.ciphertext.byteLength + 1,
            dateCreated      : '2024-01-01T00:00:00.000000Z',
            datePublished    : '2024-01-01T00:00:00.000000Z',
            interface        : 'Records',
            messageTimestamp : '2024-01-01T00:00:00.000000Z',
            method           : 'Write',
            module           : 'https://example.com/notebook',
            modulePath       : 'page',
            published        : true,
          },
          encryption: fixture.encryption,
        } as unknown as RecordsWriteMessage;

        const decryptSpy = sinon.spy(Encryption, 'decrypt');
        await expect(
          Records.decryptPublic(message, DataStream.fromBytes(fixture.ciphertext))
        ).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);
        expect(decryptSpy.called).toBe(false);
      });

      it('should reject when message has no encryption property', async () => {
        const plaintextMessage = {
          recordId   : 'rootPage1',
          contextId  : 'rootPage1',
          descriptor : {
            dataCid          : 'bafyreib3e4uj32nq5ql3q',
            dataFormat       : 'text/plain',
            dataSize         : 10,
            dateCreated      : '2024-01-01T00:00:00.000000Z',
            interface        : 'Records',
            messageTimestamp : '2024-01-01T00:00:00.000000Z',
            method           : 'Write',
            module           : 'https://example.com/notebook',
            modulePath       : 'page',
          },
        } as unknown as RecordsWriteMessage;

        await expect(
          Records.decryptPublic(plaintextMessage, DataStream.fromBytes(TestDataGenerator.randomBytes(10)))
        ).rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);
      });

      it('should require published: true and matching contextKey on direct publicKeys, falling through to publishedAncestors', async () => {
        const parentFixture = await createValidContextEncryption({
          contextId         : 'workspace1',
          contextPath       : 'workspace',
          includePublicKeys : true,
          module            : 'https://example.com/notebook',
        });

        const childPlaintext = Encoder.stringToBytes('nested publishable child under published parent');
        const childCek = TestDataGenerator.randomBytes(32);
        const childIv = TestDataGenerator.randomBytes(16);
        const childCiphertext = await Encryption.encrypt(
          ContentEncryptionAlgorithm.A256CTR, childCek, childIv, childPlaintext
        );
        const childContextKeyPair = await createCanonicalContextKeyPair();
        const childSeal = await Encryption.wrapContextSeal({
          privateKeyBytes : childContextKeyPair.privateKeyBytes,
          keyInput        : {
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            contextId        : 'workspace1/page1',
            contextKeyId     : childContextKeyPair.keyId,
            contextPath      : 'workspace/page',
            derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
            keyId            : parentFixture.sealingKeyId,
            module           : 'https://example.com/notebook',
            publicKey        : parentFixture.sealingPublicKey,
          },
        });
        const childEncryption = await Encryption.buildEncryptionProperty({
          contextKey: {
            keyId            : childContextKeyPair.keyId,
            publicKeyJwk     : childContextKeyPair.publicKeyJwk,
            sealedPrivateKey : childSeal,
          },
          initializationVector : childIv,
          key                  : childCek,
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              contextId        : 'workspace1/page1',
              contextPath      : 'workspace/page',
              derivationScheme : CONTEXT_DERIVATION_SCHEME,
              keyId            : childContextKeyPair.keyId,
              module           : 'https://example.com/notebook',
              publicKey        : childContextKeyPair.publicKeyJwk,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              contextId        : 'workspace1',
              contextPath      : 'workspace',
              derivationScheme : CONTEXT_DERIVATION_SCHEME,
              keyId            : parentFixture.contextKeyPair.keyId,
              module           : 'https://example.com/notebook',
              publicKey        : parentFixture.contextKeyPair.publicKeyJwk,
            },
          ],
          publicKeys: [{
            keyId         : childContextKeyPair.keyId,
            privateKeyJwk : childContextKeyPair.privateKeyJwk,
          }],
        });

        const baseChildMessage = {
          recordId   : 'page1',
          contextId  : 'workspace1/page1',
          descriptor : {
            dataCid          : await Cid.computeDagPbCidFromBytes(childCiphertext),
            dataFormat       : 'text/plain',
            dataSize         : childCiphertext.byteLength,
            dateCreated      : '2024-01-01T00:00:01.000000Z',
            interface        : 'Records',
            messageTimestamp : '2024-01-01T00:00:01.000000Z',
            method           : 'Write',
            module           : 'https://example.com/notebook',
            modulePath       : 'workspace/page',
            parentId         : 'workspace1',
            published        : false,
          },
          encryption: childEncryption,
        } as unknown as RecordsWriteMessage;

        // Unpublished record (published: false or omitted) must not resolve via direct publicKeys.
        expect(Records.resolvePublicContextKey(baseChildMessage)).toBeUndefined();
        await expect(
          Records.decryptPublic(baseChildMessage, DataStream.fromBytes(childCiphertext))
        ).rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);

        const omittedPublishedMessage = structuredClone(baseChildMessage);
        delete omittedPublishedMessage.descriptor.published;
        expect(Records.resolvePublicContextKey(omittedPublishedMessage)).toBeUndefined();

        // Published record missing contextKey or with mismatched contextKey.keyId must not resolve directly.
        const missingContextKeyMessage = structuredClone(baseChildMessage);
        missingContextKeyMessage.descriptor.published = true;
        delete missingContextKeyMessage.encryption!.contextKey;
        expect(Records.resolvePublicContextKey(missingContextKeyMessage)).toBeUndefined();

        const mismatchedContextKeyMessage = structuredClone(baseChildMessage);
        mismatchedContextKeyMessage.descriptor.published = true;
        mismatchedContextKeyMessage.encryption!.contextKey!.keyId = 'Z'.repeat(43);
        expect(Records.resolvePublicContextKey(mismatchedContextKeyMessage)).toBeUndefined();

        // An unpublished nested $publishable: true child still falls through to a valid published ancestor.
        const publishedParent = {
          recordId   : 'workspace1',
          contextId  : 'workspace1',
          descriptor : {
            module     : 'https://example.com/notebook',
            modulePath : 'workspace',
            published  : true,
          },
          encryption: parentFixture.encryption,
        } as unknown as RecordsWriteMessage;

        const match = Records.resolvePublicContextKey(baseChildMessage, [publishedParent]);
        expect(match?.keyEncryption.contextId).toBe('workspace1');
        expect(match?.disclosedKey.keyId).toBe(parentFixture.contextKeyPair.keyId);

        const decryptedStream = await Records.decryptPublic(
          baseChildMessage,
          DataStream.fromBytes(childCiphertext),
          [publishedParent],
        );
        expect(ArrayUtility.byteArraysEqual(await DataStream.toBytes(decryptedStream), childPlaintext)).toBe(true);
      });

      it('should skip unpublished, empty-contextId, and missing/mismatched contextKey entries in publishedAncestors', async () => {
        const parentFixture = await createValidContextEncryption({
          contextId         : 'rootPage1',
          contextPath       : 'page',
          includePublicKeys : true,
          module            : 'https://example.com/notebook',
        });

        const childPlaintext = Encoder.stringToBytes('child payload');
        const childCek = TestDataGenerator.randomBytes(32);
        const childIv = TestDataGenerator.randomBytes(16);
        const childCiphertext = await Encryption.encrypt(
          ContentEncryptionAlgorithm.A256CTR, childCek, childIv, childPlaintext
        );
        const childEncryption = await Encryption.buildEncryptionProperty({
          initializationVector : childIv,
          key                  : childCek,
          keyEncryptionInputs  : [{
            algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
            contextId        : 'rootPage1',
            contextPath      : 'page',
            derivationScheme : CONTEXT_DERIVATION_SCHEME,
            keyId            : parentFixture.contextKeyPair.keyId,
            module           : 'https://example.com/notebook',
            publicKey        : parentFixture.contextKeyPair.publicKeyJwk,
          }],
        });

        const childMessage = {
          recordId   : 'attachment1',
          contextId  : 'rootPage1/attachment1',
          descriptor : {
            dataCid          : await Cid.computeDagPbCidFromBytes(childCiphertext),
            dataFormat       : 'application/octet-stream',
            dataSize         : childCiphertext.byteLength,
            dateCreated      : '2024-01-01T00:00:01.000000Z',
            interface        : 'Records',
            messageTimestamp : '2024-01-01T00:00:01.000000Z',
            method           : 'Write',
            module           : 'https://example.com/notebook',
            modulePath       : 'page/attachment',
            parentId         : 'rootPage1',
          },
          encryption: childEncryption,
        } as unknown as RecordsWriteMessage;

        const validAncestor = {
          recordId   : 'rootPage1',
          contextId  : 'rootPage1',
          descriptor : {
            module     : 'https://example.com/notebook',
            modulePath : 'page',
            published  : true,
          },
          encryption: parentFixture.encryption,
        } as unknown as RecordsWriteMessage;

        const unpublishedFalseAncestor = structuredClone(validAncestor);
        unpublishedFalseAncestor.descriptor.published = false;

        const unpublishedOmittedAncestor = structuredClone(validAncestor);
        delete unpublishedOmittedAncestor.descriptor.published;

        const emptyContextIdAncestor = structuredClone(validAncestor);
        emptyContextIdAncestor.contextId = '';

        const missingContextKeyAncestor = structuredClone(validAncestor);
        delete missingContextKeyAncestor.encryption!.contextKey;

        const mismatchedContextKeyAncestor = structuredClone(validAncestor);
        mismatchedContextKeyAncestor.encryption!.contextKey!.keyId = 'Z'.repeat(43);

        const invalidAncestors = [
          unpublishedFalseAncestor,
          unpublishedOmittedAncestor,
          emptyContextIdAncestor,
          missingContextKeyAncestor,
          mismatchedContextKeyAncestor,
        ];

        for (const badAncestor of invalidAncestors) {
          expect(Records.resolvePublicContextKey(childMessage, [badAncestor])).toBeUndefined();
          await expect(
            Records.decryptPublic(childMessage, DataStream.fromBytes(childCiphertext), [badAncestor])
          ).rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);
        }

        // Valid ancestor placed after invalid ancestors still resolves cleanly.
        const decryptedStream = await Records.decryptPublic(
          childMessage,
          DataStream.fromBytes(childCiphertext),
          [...invalidAncestors, validAncestor],
        );
        expect(ArrayUtility.byteArraysEqual(await DataStream.toBytes(decryptedStream), childPlaintext)).toBe(true);
      });
    });
  });
});
