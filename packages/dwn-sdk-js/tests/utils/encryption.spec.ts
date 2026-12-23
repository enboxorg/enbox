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

    const createContextEncryptionFixture = async (options?: {
      module?: string;
      contextPath?: string;
      contextId?: string;
      includePublicKeys?: boolean;
      plaintext?: Uint8Array;
    }): Promise<{
      plaintext: Uint8Array;
      ciphertext: Uint8Array;
      encryption: DwnEncryption;
      contextKeyPair: Awaited<ReturnType<typeof createCanonicalContextKeyPair>>;
      sealingPrivateKey: PrivateKeyJwk;
      sealingPublicKey: PublicKeyJwk;
      sealingKeyId: string;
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

      const contextKey: ContextKeyBundle = {
        keyId        : contextKeyPair.keyId,
        publicKeyJwk : contextKeyPair.publicKeyJwk,
        sealedPrivateKey,
      };
      const disclosedKey: DisclosedContextKey = {
        keyId         : contextKeyPair.keyId,
        privateKeyJwk : contextKeyPair.privateKeyJwk,
      };

      const encryption = await Encryption.buildEncryptionProperty({
        contextKey,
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

      return { plaintext, ciphertext, encryption, contextKeyPair, sealingPrivateKey, sealingPublicKey, sealingKeyId };
    };

    const buildRecordMessage = async (params: {
      recordId: string;
      contextId: string;
      modulePath: string;
      ciphertext: Uint8Array;
      encryption?: DwnEncryption;
      published?: boolean;
      parentId?: string;
    }): Promise<RecordsWriteMessage> => ({
      recordId   : params.recordId,
      contextId  : params.contextId,
      descriptor : {
        dataCid          : await Cid.computeDagPbCidFromBytes(params.ciphertext),
        dataFormat       : 'application/octet-stream',
        dataSize         : params.ciphertext.byteLength,
        dateCreated      : '2024-01-01T00:00:00.000000Z',
        datePublished    : params.published ? '2024-01-01T00:00:00.000000Z' : undefined,
        interface        : 'Records',
        messageTimestamp : '2024-01-01T00:00:00.000000Z',
        method           : 'Write',
        module           : 'https://example.com/notebook',
        modulePath       : params.modulePath,
        parentId         : params.parentId,
        published        : params.published,
      },
      encryption: params.encryption,
    } as unknown as RecordsWriteMessage);

    describe('context key wrapping & contextSeal', () => {
      it('should wrap and unwrap CEKs under context scheme with HKDF domain separation', async () => {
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

        // Delimiter shift, altered contextId, and cross-scheme unwrapping must fail.
        await expect(Encryption.unwrapKey(contextKeyPair.privateKeyJwk, {
          ...baseEntry, module: 'https://example.com/a', contextPath: 'b|notebook/page',
        })).rejects.toThrow();
        await expect(Encryption.unwrapKey(contextKeyPair.privateKeyJwk, {
          ...baseEntry, contextId: 'root/page2',
        })).rejects.toThrow();
        await expect(Encryption.unwrapKey(contextKeyPair.privateKeyJwk, {
          algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme   : KeyDerivationScheme.ModulePath,
          encryptedKey       : baseEntry.encryptedKey,
          ephemeralPublicKey : baseEntry.ephemeralPublicKey,
          keyId              : contextKeyPair.keyId,
        })).rejects.toThrow();
      });

      it('should seal and unseal context private keys with domain separation and scheme checks', async () => {
        const fixture = await createContextEncryptionFixture({ includePublicKeys: false });
        expect('publicKeys' in fixture.encryption).toBe(false);

        const seal = fixture.encryption.contextKey!.sealedPrivateKey;
        const unwrapped = await Encryption.unwrapContextSeal({
          contextId           : 'pageContext1',
          contextKeyId        : fixture.contextKeyPair.keyId,
          contextPath         : 'page',
          module              : 'https://example.com/notebook',
          recipientPrivateKey : fixture.sealingPrivateKey,
          seal,
        });
        expect(ArrayUtility.byteArraysEqual(unwrapped, fixture.contextKeyPair.privateKeyBytes)).toBe(true);

        // Altered contextId or cross-scheme unwrapSeal must fail.
        await expect(Encryption.unwrapContextSeal({
          contextId           : 'pageContext2',
          contextKeyId        : fixture.contextKeyPair.keyId,
          contextPath         : 'page',
          module              : 'https://example.com/notebook',
          recipientPrivateKey : fixture.sealingPrivateKey,
          seal,
        })).rejects.toThrow();

        await expect(Encryption.unwrapSeal({
          audienceKeyId       : fixture.contextKeyPair.keyId,
          contextId           : 'pageContext1',
          module              : 'https://example.com/notebook',
          recipientPrivateKey : fixture.sealingPrivateKey,
          rolePath            : 'page',
          seal                : { ...seal, derivationScheme: SEAL_DERIVATION_SCHEME },
        })).rejects.toThrow();

        // Explicit derivationScheme guards on unwrapSeal and unwrapContextSeal.
        await expect(Encryption.unwrapContextSeal({
          contextId           : 'pageContext1',
          contextKeyId        : fixture.contextKeyPair.keyId,
          contextPath         : 'page',
          module              : 'https://example.com/notebook',
          recipientPrivateKey : fixture.sealingPrivateKey,
          seal                : { ...seal, derivationScheme: SEAL_DERIVATION_SCHEME as unknown as typeof CONTEXT_SEAL_DERIVATION_SCHEME },
        })).rejects.toThrow('Unsupported context seal derivation scheme');

        await expect(Encryption.unwrapSeal({
          audienceKeyId       : fixture.contextKeyPair.keyId,
          contextId           : 'pageContext1',
          module              : 'https://example.com/notebook',
          recipientPrivateKey : fixture.sealingPrivateKey,
          rolePath            : 'page',
          seal                : seal as unknown as Parameters<typeof Encryption.unwrapSeal>[0]['seal'],
        })).rejects.toThrow('Unsupported seal derivation scheme');
      });
    });

    describe('validateEncryptionProperty & validateEncryptionIntegrity', () => {
      it('should accept valid contextKey + publicKeys + context wraps and reject forged d', async () => {
        const fixture = await createContextEncryptionFixture({ includePublicKeys: true });
        await expect(Encryption.validateEncryptionIntegrity(fixture.encryption)).resolves.toBeUndefined();

        // Forged privateKeyJwk.d with matching x passes sync format check but fails X25519.computePublicKey integrity check.
        const otherKey = await X25519.generateKey();
        const forged = structuredClone(fixture.encryption);
        forged.publicKeys![0].privateKeyJwk = {
          kty : 'OKP',
          crv : 'X25519',
          x   : fixture.contextKeyPair.publicKeyJwk.x,
          d   : otherKey.d!,
        };
        expect(() => Encryption.validateEncryptionProperty(forged)).not.toThrow();
        await expect(Encryption.validateEncryptionIntegrity(forged)).rejects.toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid
        );
      });

      it('should reject low-order X25519 points, keyId mismatches, non-canonical base64url, and duplicate tuples', async () => {
        const fixture = await createContextEncryptionFixture({ includePublicKeys: true });

        // Low-order X25519 point in contextKey.publicKeyJwk, sealedPrivateKey, and context wrap
        const zeroPub: PublicKeyJwk = { kty: 'OKP', crv: 'X25519', x: Encoder.bytesToBase64Url(new Uint8Array(32)) };
        const zeroKeyId = await Encryption.getKeyId(zeroPub);

        const badContextKey = structuredClone(fixture.encryption);
        delete badContextKey.publicKeys;
        badContextKey.contextKey!.publicKeyJwk = zeroPub;
        badContextKey.contextKey!.keyId = zeroKeyId;
        await expect(Encryption.validateEncryptionIntegrity(badContextKey)).rejects.toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid
        );

        const badSealEphemeral = structuredClone(fixture.encryption);
        delete badSealEphemeral.publicKeys;
        badSealEphemeral.contextKey!.sealedPrivateKey.ephemeralPublicKey = zeroPub;
        await expect(Encryption.validateEncryptionIntegrity(badSealEphemeral)).rejects.toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid
        );

        const badContextEphemeral = structuredClone(fixture.encryption);
        delete badContextEphemeral.publicKeys;
        badContextEphemeral.keyEncryption.find((e): boolean => e.derivationScheme === CONTEXT_DERIVATION_SCHEME)!.ephemeralPublicKey = zeroPub;
        await expect(Encryption.validateEncryptionIntegrity(badContextEphemeral)).rejects.toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid
        );

        // contextKey.keyId thumbprint mismatch
        const mismatchedKeyId = structuredClone(fixture.encryption);
        delete mismatchedKeyId.publicKeys;
        mismatchedKeyId.contextKey!.keyId = 'Z'.repeat(43);
        await expect(Encryption.validateEncryptionIntegrity(mismatchedKeyId)).rejects.toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid
        );

        // Non-canonical base64url (flipped unused trailing bit in 43rd char) and extra JWK fields
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
        const canonicalX = fixture.contextKeyPair.publicKeyJwk.x;
        const nonCanonicalX = canonicalX.slice(0, -1) + alphabet[alphabet.indexOf(canonicalX[42]) ^ 1];

        const badBase64Url = structuredClone(fixture.encryption);
        delete badBase64Url.publicKeys;
        (badBase64Url.contextKey!.publicKeyJwk as { x: string }).x = nonCanonicalX;
        expect(() => Encryption.validateEncryptionProperty(badBase64Url)).toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid
        );

        const extraField = structuredClone(fixture.encryption);
        delete extraField.publicKeys;
        (extraField.contextKey!.publicKeyJwk as Record<string, unknown>).kid = fixture.contextKeyPair.keyId;
        expect(() => Encryption.validateEncryptionProperty(extraField)).toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid
        );

        // publicKeys without contextKey or wrong array length
        const noContextKey = structuredClone(fixture.encryption);
        delete noContextKey.contextKey;
        expect(() => Encryption.validateEncryptionProperty(noContextKey)).toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid
        );

        const emptyPublicKeys = structuredClone(fixture.encryption);
        emptyPublicKeys.publicKeys = [];
        expect(() => Encryption.validateEncryptionProperty(emptyPublicKeys)).toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid
        );

        // Duplicate context wrap tuple and empty context field
        const ctxEntry = fixture.encryption.keyEncryption.find((e): boolean => e.derivationScheme === CONTEXT_DERIVATION_SCHEME)!;
        const dup = structuredClone(fixture.encryption);
        dup.keyEncryption.push(structuredClone(ctxEntry));
        expect(() => Encryption.validateEncryptionProperty(dup)).toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextEntryDuplicate
        );

        const emptyContextId = structuredClone(fixture.encryption);
        (emptyContextId.keyEncryption.find((e): boolean => e.derivationScheme === CONTEXT_DERIVATION_SCHEME)! as Record<string, unknown>).contextId = '';
        expect(() => Encryption.validateEncryptionProperty(emptyContextId)).toThrow(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextEntryInvalid
        );
      });
    });

    describe('Encryption.encryptStream() & Encryption.decryptStream()', () => {
      it('should stream-encrypt and stream-decrypt across unaligned chunks with and without expectedDataSize', async () => {
        const key = TestDataGenerator.randomBytes(32);
        const iv = TestDataGenerator.randomBytes(16);
        const plaintext = TestDataGenerator.randomBytes(513);

        const ciphertextStream = await Encryption.encryptStream(
          ContentEncryptionAlgorithm.A256CTR, key, iv, DataStream.fromBytes(plaintext)
        );
        const ciphertext = await DataStream.toBytes(ciphertextStream);

        // Feed irregular chunk splits including empty chunks
        const chunks = [new Uint8Array(0), ciphertext.subarray(0, 7), ciphertext.subarray(7, 23), ciphertext.subarray(23)];
        let idx = 0;
        const chunkedStream = new ReadableStream<Uint8Array>({
          pull(controller): void {
            if (idx >= chunks.length) {
              controller.close();
              return;
            }
            controller.enqueue(chunks[idx++]);
          },
        });

        const decryptedStream = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR, key, iv, chunkedStream, ciphertext.byteLength
        );
        expect(ArrayUtility.byteArraysEqual(await DataStream.toBytes(decryptedStream), plaintext)).toBe(true);

        // Without expectedDataSize
        const unbounded = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR, key, iv, DataStream.fromBytes(ciphertext)
        );
        expect(ArrayUtility.byteArraysEqual(await DataStream.toBytes(unbounded), plaintext)).toBe(true);
      });

      it('should enforce expectedDataSize, preserve errors when upstream cancel throws, and propagate cancellation', async () => {
        const key = TestDataGenerator.randomBytes(32);
        const iv = TestDataGenerator.randomBytes(16);
        const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, key, iv, TestDataGenerator.randomBytes(64));

        // Invalid expectedDataSize rejects eagerly
        await expect(Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR, key, iv, DataStream.fromBytes(ciphertext), -1
        )).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);

        // Truncated stream errors with RecordsWriteDataSizeMismatch
        const truncated = await Encryption.decryptStream(
          ContentEncryptionAlgorithm.A256CTR, key, iv, DataStream.fromBytes(ciphertext.subarray(0, 63)), 64
        );
        await expect(DataStream.toBytes(truncated)).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);

        // Oversized stream errors with RecordsWriteDataSizeMismatch even if upstream cancel() throws
        let cancelCalled = false;
        let step = 0;
        const oversizedUpstream = new ReadableStream<Uint8Array>({
          pull(controller): void {
            controller.enqueue(step++ === 0 ? ciphertext : new Uint8Array([1]));
          },
          cancel(): void {
            cancelCalled = true;
            throw new Error('upstream cancel failed');
          },
        });
        const oversized = await Encryption.decryptStream(ContentEncryptionAlgorithm.A256CTR, key, iv, oversizedUpstream, 64);
        await expect(DataStream.toBytes(oversized)).rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);
        expect(cancelCalled).toBe(true);

        // Consumer cancellation during a pending read propagates cleanly to upstream
        let stalledCanceled = false;
        const stalledUpstream = new ReadableStream<Uint8Array>({
          cancel(): void {
            stalledCanceled = true;
          },
        });
        const live = await Encryption.decryptStream(ContentEncryptionAlgorithm.A256CTR, key, iv, stalledUpstream, 64);
        const reader = live.getReader();
        const pendingRead = reader.read();
        await reader.cancel('client disconnected');
        expect((await pendingRead).done).toBe(true);
        expect(stalledCanceled).toBe(true);

        // Upstream read error propagates cleanly
        const erroredUpstream = new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.error(new Error('storage read failed'));
          },
        });
        const errored = await Encryption.decryptStream(ContentEncryptionAlgorithm.A256CTR, key, iv, erroredUpstream, 64);
        await expect(DataStream.toBytes(errored)).rejects.toThrow('storage read failed');
      });
    });

    describe('Records.decryptPublic() & Records.resolvePublicContextKey()', () => {
      it('should decrypt directly published and inherited records and reject tampered ciphertext before releasing plaintext', async () => {
        const parentPlaintext = TestDataGenerator.randomBytes(200_000);
        const parentFixture = await createContextEncryptionFixture({
          contextId         : 'rootPage1',
          contextPath       : 'page',
          includePublicKeys : true,
          plaintext         : parentPlaintext,
        });
        const parentMessage = await buildRecordMessage({
          ciphertext : parentFixture.ciphertext,
          contextId  : 'rootPage1',
          encryption : parentFixture.encryption,
          modulePath : 'page',
          published  : true,
          recordId   : 'rootPage1',
        });

        // Direct publication round-trip
        const directDecrypted = await Records.decryptPublic(parentMessage, DataStream.fromBytes(parentFixture.ciphertext));
        expect(ArrayUtility.byteArraysEqual(await DataStream.toBytes(directDecrypted), parentPlaintext)).toBe(true);

        // Same-length last-chunk corruption rejected BEFORE decryption
        const corrupted = new Uint8Array(parentFixture.ciphertext);
        corrupted[corrupted.byteLength - 1] ^= 0x01;
        const decryptSpy = sinon.spy(Encryption, 'decrypt');
        await expect(Records.decryptPublic(parentMessage, DataStream.fromBytes(corrupted)))
          .rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);
        expect(decryptSpy.called).toBe(false);

        // Descriptor dataSize mismatch rejected BEFORE decryption
        const badSizeMessage = structuredClone(parentMessage);
        badSizeMessage.descriptor.dataSize += 1;
        await expect(Records.decryptPublic(badSizeMessage, DataStream.fromBytes(parentFixture.ciphertext)))
          .rejects.toThrow(DwnErrorCode.RecordsWriteDataSizeMismatch);
        expect(decryptSpy.called).toBe(false);

        // Inherited child decryption via publishedAncestors
        const childPlaintext = Encoder.stringToBytes('inherited child attachment');
        const childCek = TestDataGenerator.randomBytes(32);
        const childIv = TestDataGenerator.randomBytes(16);
        const childCiphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, childCek, childIv, childPlaintext);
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
        const childMessage = await buildRecordMessage({
          ciphertext : childCiphertext,
          contextId  : 'rootPage1/attachment1',
          encryption : childEncryption,
          modulePath : 'page/attachment',
          parentId   : 'rootPage1',
          recordId   : 'attachment1',
        });

        // Missing or invalid ancestors (prefix collision, unpublished, empty contextId, missing/mismatched contextKey) are skipped.
        const prefixCollision = structuredClone(parentMessage);
        prefixCollision.contextId = 'rootPage';
        const unpublishedAncestor = structuredClone(parentMessage);
        unpublishedAncestor.descriptor.published = false;
        const emptyCtxAncestor = structuredClone(parentMessage);
        emptyCtxAncestor.contextId = '';
        const mismatchedCtxKeyAncestor = structuredClone(parentMessage);
        mismatchedCtxKeyAncestor.encryption!.contextKey!.keyId = 'Z'.repeat(43);

        for (const badAncestors of [[], [prefixCollision], [unpublishedAncestor], [emptyCtxAncestor], [mismatchedCtxKeyAncestor]]) {
          expect(Records.resolvePublicContextKey(childMessage, badAncestors)).toBeUndefined();
          await expect(Records.decryptPublic(childMessage, DataStream.fromBytes(childCiphertext), badAncestors))
            .rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);
        }

        const inheritedDecrypted = await Records.decryptPublic(
          childMessage,
          DataStream.fromBytes(childCiphertext),
          [prefixCollision, unpublishedAncestor, parentMessage],
        );
        expect(ArrayUtility.byteArraysEqual(await DataStream.toBytes(inheritedDecrypted), childPlaintext)).toBe(true);

        // Unpublished direct record or record without encryption must not resolve.
        const unpublishedDirect = structuredClone(parentMessage);
        unpublishedDirect.descriptor.published = false;
        expect(Records.resolvePublicContextKey(unpublishedDirect)).toBeUndefined();

        const noEncryption = await buildRecordMessage({
          ciphertext : Encoder.stringToBytes('plain'),
          contextId  : 'plain1',
          modulePath : 'page',
          recordId   : 'plain1',
        });
        expect(Records.resolvePublicContextKey(noEncryption)).toBeUndefined();
        await expect(Records.decryptPublic(noEncryption, DataStream.fromBytes(Encoder.stringToBytes('plain'))))
          .rejects.toThrow(DwnErrorCode.RecordsDecryptNoMatchingKeyEncryptedFound);
      });
    });
  });
});
