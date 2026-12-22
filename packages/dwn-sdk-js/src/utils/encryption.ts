import type { Jwk } from '@enbox/crypto';
import type { PrivateKeyJwk, PublicKeyJwk } from '../types/jose-types.js';

import {
  AesCtr,
  AesKw,
  computeJwkThumbprint,
  CryptoUtils,
  Hkdf,
  isX25519PrivateJwk,
  isX25519PublicJwk,
  X25519,
} from '@enbox/crypto';

import { Encoder } from './encoder.js';
import { KeyDerivationScheme } from './hd-key.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';

export enum ContentEncryptionAlgorithm {
  A256CTR = 'A256CTR',
}

export enum KeyAgreementAlgorithm {
  X25519HkdfSha256A256Kw = 'X25519-HKDF-SHA256+A256KW',
}

export const ROLE_AUDIENCE_DERIVATION_SCHEME = 'roleAudience';
export const SEAL_DERIVATION_SCHEME = 'seal';
export const CONTEXT_DERIVATION_SCHEME = 'context';
export const CONTEXT_SEAL_DERIVATION_SCHEME = 'contextSeal';

const AES_256_KEY_LENGTH_BYTES = 32;
const AES_CTR_COUNTER_LENGTH_BYTES = 16;
const AES_CTR_COUNTER_LENGTH_BITS = 128;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const BASE64URL_43_CHAR_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const KEK_INFO_PREFIX = KeyAgreementAlgorithm.X25519HkdfSha256A256Kw;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(obj: Record<string, unknown>, expectedKeys: readonly string[]): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== expectedKeys.length) {
    return false;
  }

  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return false;
    }
  }

  return true;
}

function isValidBase64Url(value: unknown): value is string {
  if (typeof value !== 'string' || !BASE64URL_PATTERN.test(value)) {
    return false;
  }

  try {
    Encoder.base64UrlToBytes(value);
    return true;
  } catch {
    return false;
  }
}

function isCanonicalX25519PublicJwk(value: unknown): value is { kty: 'OKP'; crv: 'X25519'; x: string } {
  return isX25519PublicJwk(value) && hasExactKeys(value as Record<string, unknown>, ['kty', 'crv', 'x']);
}

function isCanonicalX25519PrivateJwk(value: unknown): value is { kty: 'OKP'; crv: 'X25519'; x: string; d: string } {
  return isX25519PrivateJwk(value) && hasExactKeys(value as Record<string, unknown>, ['kty', 'crv', 'x', 'd']);
}

export type X25519KeyEncryptionBase = {
  algorithm: KeyAgreementAlgorithm.X25519HkdfSha256A256Kw;
  keyId: string;
  ephemeralPublicKey: PublicKeyJwk;
  encryptedKey: string;
};

export type ModulePathKeyEncryption = X25519KeyEncryptionBase & {
  derivationScheme: KeyDerivationScheme.ModulePath;
};

export type SourceRoleAudienceKeyEncryption = X25519KeyEncryptionBase & {
  derivationScheme: typeof ROLE_AUDIENCE_DERIVATION_SCHEME;
  module: string;
  rolePath: string;
};

export type ContextKeyEncryption = X25519KeyEncryptionBase & {
  derivationScheme: typeof CONTEXT_DERIVATION_SCHEME;
  module: string;
  contextPath: string;
  contextId: string;
};

export type X25519KeyEncryption =
  | ModulePathKeyEncryption
  | SourceRoleAudienceKeyEncryption
  | ContextKeyEncryption;

export type SealKeyWrap = X25519KeyEncryptionBase & {
  derivationScheme: typeof SEAL_DERIVATION_SCHEME;
};

export type ContextSealKeyWrap = X25519KeyEncryptionBase & {
  derivationScheme: typeof CONTEXT_SEAL_DERIVATION_SCHEME;
};

export type ContextKeyBundle = {
  keyId: string;
  publicKeyJwk: PublicKeyJwk;
  sealedPrivateKey: ContextSealKeyWrap;
};

export type DisclosedContextKey = {
  keyId: string;
  privateKeyJwk: PrivateKeyJwk;
};

export type DwnEncryption = {
  algorithm: ContentEncryptionAlgorithm.A256CTR;
  initializationVector: string;
  keyEncryption: X25519KeyEncryption[];
  contextKey?: ContextKeyBundle;
  /** Array-shaped for future key rotation; v1 schema enforces minItems: 1, maxItems: 1. */
  publicKeys?: DisclosedContextKey[];
};

export type X25519KeyEncryptionInputBase = {
  algorithm: KeyAgreementAlgorithm.X25519HkdfSha256A256Kw;
  keyId: string;
  publicKey: PublicKeyJwk;
};

export type ModulePathKeyEncryptionInput = X25519KeyEncryptionInputBase & {
  derivationScheme: KeyDerivationScheme.ModulePath;
};

export type SourceRoleAudienceKeyEncryptionInput = X25519KeyEncryptionInputBase & {
  derivationScheme: typeof ROLE_AUDIENCE_DERIVATION_SCHEME;
  module: string;
  rolePath: string;
};

export type ContextKeyEncryptionInput = X25519KeyEncryptionInputBase & {
  derivationScheme: typeof CONTEXT_DERIVATION_SCHEME;
  module: string;
  contextPath: string;
  contextId: string;
};

export type X25519KeyEncryptionInput =
  | ModulePathKeyEncryptionInput
  | SourceRoleAudienceKeyEncryptionInput
  | ContextKeyEncryptionInput;

export type SealKeyWrapInput = X25519KeyEncryptionInputBase & {
  derivationScheme: typeof SEAL_DERIVATION_SCHEME;
  module: string;
  rolePath: string;
  contextId: string;
  audienceKeyId: string;
};

export type ContextSealKeyWrapInput = X25519KeyEncryptionInputBase & {
  derivationScheme: typeof CONTEXT_SEAL_DERIVATION_SCHEME;
  module: string;
  contextPath: string;
  contextId: string;
  contextKeyId: string;
};

export type EncryptionInput = {
  algorithm?: ContentEncryptionAlgorithm;
  key: Uint8Array;
  initializationVector: Uint8Array;
  keyEncryptionInputs: X25519KeyEncryptionInput[];
  contextKey?: ContextKeyBundle;
  publicKeys?: DisclosedContextKey[];
};

export type KeyUnwrapPayload = {
  encryptedKey: Uint8Array;
  ephemeralPublicKey: PublicKeyJwk;
  keyEncryption: X25519KeyEncryption;
};

export type X25519KeyWrapInput = {
  cek: Uint8Array;
  keyInput: X25519KeyEncryptionInput;
};

export type SealWrapInput = {
  privateKeyBytes: Uint8Array;
  keyInput: SealKeyWrapInput;
};

export type SealUnwrapInput = {
  seal: SealKeyWrap;
  recipientPrivateKey: Jwk;
  module: string;
  rolePath: string;
  contextId: string;
  audienceKeyId: string;
};

export type ContextSealWrapInput = {
  privateKeyBytes: Uint8Array;
  keyInput: ContextSealKeyWrapInput;
};

export type ContextSealUnwrapInput = {
  seal: ContextSealKeyWrap;
  recipientPrivateKey: Jwk;
  module: string;
  contextPath: string;
  contextId: string;
  contextKeyId: string;
};

type SealKeyUnwrapInfo = SealKeyWrap & {
  module: string;
  rolePath: string;
  contextId: string;
  audienceKeyId: string;
};

type ContextSealKeyUnwrapInfo = ContextSealKeyWrap & {
  module: string;
  contextPath: string;
  contextId: string;
  contextKeyId: string;
};

type X25519KekDerivationInput =
  | X25519KeyEncryptionInput
  | X25519KeyEncryption
  | SealKeyWrapInput
  | SealKeyUnwrapInfo
  | ContextSealKeyWrapInput
  | ContextSealKeyUnwrapInfo;

export class Encryption {
  public static async encrypt(
    algorithm: ContentEncryptionAlgorithm,
    keyBytes: Uint8Array,
    initializationVector: Uint8Array,
    plaintext: Uint8Array,
  ): Promise<Uint8Array> {
    Encryption.validateContentEncryptionParameters(algorithm, keyBytes, initializationVector);
    return AesCtr.encrypt({
      counter : initializationVector,
      data    : plaintext,
      key     : Encryption.toA256CtrJwk(keyBytes),
      length  : AES_CTR_COUNTER_LENGTH_BITS,
    });
  }

  public static async decrypt(
    algorithm: ContentEncryptionAlgorithm,
    keyBytes: Uint8Array,
    initializationVector: Uint8Array,
    ciphertext: Uint8Array,
  ): Promise<Uint8Array> {
    Encryption.validateContentEncryptionParameters(algorithm, keyBytes, initializationVector);
    return AesCtr.decrypt({
      counter : initializationVector,
      data    : ciphertext,
      key     : Encryption.toA256CtrJwk(keyBytes),
      length  : AES_CTR_COUNTER_LENGTH_BITS,
    });
  }

  public static async encryptStream(
    algorithm: ContentEncryptionAlgorithm,
    keyBytes: Uint8Array,
    initializationVector: Uint8Array,
    plaintextStream: ReadableStream<Uint8Array>,
  ): Promise<ReadableStream<Uint8Array>> {
    Encryption.validateContentEncryptionParameters(algorithm, keyBytes, initializationVector);
    return AesCtr.encryptStream({
      counter : initializationVector,
      data    : plaintextStream,
      key     : Encryption.toA256CtrJwk(keyBytes),
      length  : AES_CTR_COUNTER_LENGTH_BITS,
    });
  }

  /**
   * Streams AES-256-CTR decryption with O(1) memory across arbitrary chunk splits.
   *
   * Delegates CTR keystream generation to `@enbox/crypto` `AesCtr.decryptStream`.
   * When `expectedDataSize` is provided, enforces exact byte length and errors the stream
   * with `DwnErrorCode.RecordsWriteDataSizeMismatch` if the ciphertext stream exceeds
   * `expectedDataSize` or ends short of `expectedDataSize`.
   */
  public static async decryptStream(
    algorithm: ContentEncryptionAlgorithm,
    keyBytes: Uint8Array,
    initializationVector: Uint8Array,
    cipherStream: ReadableStream<Uint8Array>,
    expectedDataSize?: number,
  ): Promise<ReadableStream<Uint8Array>> {
    Encryption.validateContentEncryptionParameters(algorithm, keyBytes, initializationVector);
    Encryption.validateExpectedDataSize(expectedDataSize);

    const boundedStream = expectedDataSize === undefined
      ? cipherStream
      : Encryption.withExpectedByteLength(cipherStream, expectedDataSize);

    return AesCtr.decryptStream({
      counter : initializationVector,
      data    : boundedStream,
      key     : Encryption.toA256CtrJwk(keyBytes),
      length  : AES_CTR_COUNTER_LENGTH_BITS,
    });
  }

  private static validateExpectedDataSize(expectedDataSize: number | undefined): void {
    if (expectedDataSize !== undefined && (!Number.isSafeInteger(expectedDataSize) || expectedDataSize < 0)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteDataSizeMismatch,
        `expectedDataSize must be a non-negative safe integer, received: ${expectedDataSize}`
      );
    }
  }

  private static withExpectedByteLength(
    source: ReadableStream<Uint8Array>,
    expectedDataSize: number,
  ): ReadableStream<Uint8Array> {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let totalBytes = 0;
    let released = false;
    let canceled = false;

    const releaseReader = (): void => {
      if (reader !== undefined && !released) {
        released = true;
        reader.releaseLock();
      }
    };

    const getReader = (): ReadableStreamDefaultReader<Uint8Array> => {
      reader ??= source.getReader();
      return reader;
    };

    return new ReadableStream<Uint8Array>({
      async pull(controller): Promise<void> {
        try {
          for (;;) {
            const { done, value: chunk } = await getReader().read();
            if (canceled) {
              releaseReader();
              return;
            }
            if (done) {
              releaseReader();
              if (totalBytes !== expectedDataSize) {
                controller.error(new DwnError(
                  DwnErrorCode.RecordsWriteDataSizeMismatch,
                  `actual data size ${totalBytes} bytes does not match expected dataSize: ${expectedDataSize}`
                ));
                return;
              }
              controller.close();
              return;
            }
            if (chunk.byteLength === 0) {
              continue;
            }

            totalBytes += chunk.byteLength;
            if (totalBytes > expectedDataSize) {
              const sizeError = new DwnError(
                DwnErrorCode.RecordsWriteDataSizeMismatch,
                `actual data size exceeds expected dataSize: ${expectedDataSize}`
              );
              try {
                await reader!.cancel(sizeError);
              } catch {
                // Ignore upstream cancel errors so the size mismatch error is preserved.
              } finally {
                releaseReader();
              }
              if (!canceled) {
                controller.error(sizeError);
              }
              return;
            }

            controller.enqueue(chunk);
            return;
          }
        } catch (error) {
          releaseReader();
          if (!canceled) {
            controller.error(error);
          }
        }
      },

      async cancel(reason): Promise<void> {
        canceled = true;
        try {
          if (reader === undefined) {
            await source.cancel(reason);
          } else if (!released) {
            await reader.cancel(reason);
          }
        } finally {
          releaseReader();
        }
      },
    });
  }

  public static async wrapKey(input: X25519KeyWrapInput): Promise<{ encryptedKey: Uint8Array; ephemeralPublicKey: PublicKeyJwk }> {
    return Encryption.wrapX25519KeyBytes(input.cek, input.keyInput);
  }

  public static async wrapSeal(input: SealWrapInput): Promise<SealKeyWrap> {
    const { encryptedKey, ephemeralPublicKey } = await Encryption.wrapX25519KeyBytes(input.privateKeyBytes, input.keyInput);
    return {
      algorithm        : input.keyInput.algorithm,
      derivationScheme : SEAL_DERIVATION_SCHEME,
      encryptedKey     : Encoder.bytesToBase64Url(encryptedKey),
      ephemeralPublicKey,
      keyId            : input.keyInput.keyId,
    };
  }

  public static async wrapContextSeal(input: ContextSealWrapInput): Promise<ContextSealKeyWrap> {
    const { encryptedKey, ephemeralPublicKey } = await Encryption.wrapX25519KeyBytes(input.privateKeyBytes, input.keyInput);
    return {
      algorithm        : input.keyInput.algorithm,
      derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
      encryptedKey     : Encoder.bytesToBase64Url(encryptedKey),
      ephemeralPublicKey,
      keyId            : input.keyInput.keyId,
    };
  }

  private static async wrapX25519KeyBytes(
    keyBytes: Uint8Array,
    keyInput: X25519KeyEncryptionInput | SealKeyWrapInput | ContextSealKeyWrapInput,
  ): Promise<{ encryptedKey: Uint8Array; ephemeralPublicKey: PublicKeyJwk }> {
    if (!Encryption.isX25519KeyAgreementAlgorithm(keyInput.algorithm)) {
      throw new Error(Encryption.unsupportedKeyAgreementAlgorithmMessage(keyInput.algorithm));
    }

    Encryption.validateContentEncryptionKey(keyBytes);

    const privateKey = await X25519.generateKey();
    const publicKey = await X25519.getPublicKey({ key: privateKey }) as PublicKeyJwk;
    const sharedSecret = await X25519.sharedSecret({
      privateKeyA : privateKey,
      publicKeyB  : keyInput.publicKey as Jwk,
    });
    const kek = await Encryption.deriveKek(sharedSecret, keyInput);
    const encryptedKey = await AesKw.wrapKey({
      encryptionKey : Encryption.toA256KwJwk(kek),
      unwrappedKey  : Encryption.toA256KwJwk(keyBytes),
    });

    return { encryptedKey, ephemeralPublicKey: publicKey };
  }

  public static async unwrapKey(
    recipientPrivateKey: Jwk,
    keyEncryption: X25519KeyEncryption,
  ): Promise<Uint8Array> {
    return Encryption.unwrapX25519KeyBytes(recipientPrivateKey, keyEncryption);
  }

  public static async unwrapSeal(input: SealUnwrapInput): Promise<Uint8Array> {
    if (input.seal.derivationScheme !== SEAL_DERIVATION_SCHEME) {
      throw new Error(`Unsupported seal derivation scheme: ${String(input.seal.derivationScheme)}`);
    }

    const keyEncryption: SealKeyUnwrapInfo = {
      ...input.seal,
      derivationScheme : SEAL_DERIVATION_SCHEME,
      audienceKeyId    : input.audienceKeyId,
      contextId        : input.contextId,
      module           : input.module,
      rolePath         : input.rolePath,
    };
    return Encryption.unwrapX25519KeyBytes(input.recipientPrivateKey, keyEncryption);
  }

  public static async unwrapContextSeal(input: ContextSealUnwrapInput): Promise<Uint8Array> {
    if (input.seal.derivationScheme !== CONTEXT_SEAL_DERIVATION_SCHEME) {
      throw new Error(`Unsupported context seal derivation scheme: ${String(input.seal.derivationScheme)}`);
    }

    const keyEncryption: ContextSealKeyUnwrapInfo = {
      ...input.seal,
      derivationScheme : CONTEXT_SEAL_DERIVATION_SCHEME,
      contextId        : input.contextId,
      contextKeyId     : input.contextKeyId,
      contextPath      : input.contextPath,
      module           : input.module,
    };
    return Encryption.unwrapX25519KeyBytes(input.recipientPrivateKey, keyEncryption);
  }

  private static async unwrapX25519KeyBytes(
    recipientPrivateKey: Jwk,
    keyEncryption: X25519KeyEncryption | SealKeyUnwrapInfo | ContextSealKeyUnwrapInfo,
  ): Promise<Uint8Array> {
    if (!Encryption.isX25519KeyAgreementAlgorithm(keyEncryption.algorithm)) {
      throw new Error(Encryption.unsupportedKeyAgreementAlgorithmMessage(keyEncryption.algorithm));
    }

    const sharedSecret = await X25519.sharedSecret({
      privateKeyA : recipientPrivateKey,
      publicKeyB  : keyEncryption.ephemeralPublicKey as Jwk,
    });
    const kek = await Encryption.deriveKek(sharedSecret, keyEncryption);
    const unwrappedKey = await AesKw.unwrapKey({
      decryptionKey       : Encryption.toA256KwJwk(kek),
      wrappedKeyAlgorithm : 'A256KW',
      wrappedKeyBytes     : Encoder.base64UrlToBytes(keyEncryption.encryptedKey),
    });

    return AesKw.privateKeyToBytes({ privateKey: unwrappedKey });
  }

  public static async buildEncryptionProperty(
    encryptionInput: EncryptionInput,
  ): Promise<DwnEncryption> {
    const algorithm = encryptionInput.algorithm ?? ContentEncryptionAlgorithm.A256CTR;
    Encryption.validateContentEncryptionParameters(algorithm, encryptionInput.key, encryptionInput.initializationVector);

    const keyEncryption: X25519KeyEncryption[] = [];
    for (const keyInput of encryptionInput.keyEncryptionInputs) {
      keyEncryption.push(await Encryption.buildKeyEncryptionEntry(encryptionInput.key, keyInput));
    }

    const encryption: DwnEncryption = {
      algorithm,
      initializationVector: Encoder.bytesToBase64Url(encryptionInput.initializationVector),
      keyEncryption,
    };

    if (encryptionInput.contextKey !== undefined) {
      encryption.contextKey = encryptionInput.contextKey;
    }

    if (encryptionInput.publicKeys !== undefined) {
      encryption.publicKeys = encryptionInput.publicKeys;
    }

    return encryption;
  }

  public static async getKeyId(publicKeyJwk: PublicKeyJwk): Promise<string> {
    return computeJwkThumbprint({ jwk: publicKeyJwk });
  }

  /**
   * Synchronous structural and format validation of a `RecordsWrite.encryption` property.
   */
  public static validateEncryptionProperty(encryption: DwnEncryption): void {
    let initializationVector: Uint8Array;
    try {
      initializationVector = Encoder.base64UrlToBytes(encryption.initializationVector);
    } catch {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionInitializationVectorInvalid,
        `A256CTR initializationVector must decode to ${AES_CTR_COUNTER_LENGTH_BYTES} bytes.`
      );
    }

    if (initializationVector.byteLength !== AES_CTR_COUNTER_LENGTH_BYTES) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionInitializationVectorInvalid,
        `A256CTR initializationVector must decode to ${AES_CTR_COUNTER_LENGTH_BYTES} bytes.`
      );
    }

    const seenContextTuples = new Set<string>();
    for (const entry of encryption.keyEncryption) {
      Encryption.validateKeyEncryptionEntry(entry, seenContextTuples);
    }

    if (encryption.contextKey !== undefined) {
      Encryption.validateContextKeyProperty(encryption.contextKey);
    }

    if (encryption.publicKeys !== undefined) {
      Encryption.validatePublicKeysProperty(encryption.publicKeys, encryption.contextKey);
    }
  }

  /**
   * Asynchronous cryptographic integrity validation of a `RecordsWrite.encryption` property.
   *
   * Performs synchronous checks from `validateEncryptionProperty` unless `skipPropertyValidation`
   * is set, then verifies:
   * - `contextKey`: non-low-order X25519 point on `publicKeyJwk` and `sealedPrivateKey.ephemeralPublicKey`,
   *   and `Encryption.getKeyId(contextKey.publicKeyJwk) === contextKey.keyId`.
   * - `publicKeys`: derives public key directly from `d` via `X25519.computePublicKey` (never `getPublicKey`),
   *   and verifies derived `x === privateKeyJwk.x === contextKey.publicKeyJwk.x` and matching `keyId`.
   * - `keyEncryption` `context` entries: non-low-order X25519 point on `ephemeralPublicKey`.
   */
  public static async validateEncryptionIntegrity(
    encryption: DwnEncryption,
    options?: { skipPropertyValidation?: boolean },
  ): Promise<void> {
    if (options?.skipPropertyValidation !== true) {
      Encryption.validateEncryptionProperty(encryption);
    }

    await Encryption.validateContextEntriesIntegrity(encryption.keyEncryption);

    if (encryption.contextKey !== undefined) {
      await Encryption.validateContextKeyIntegrity(encryption.contextKey);
    }

    if (encryption.publicKeys !== undefined) {
      await Encryption.validatePublicKeysIntegrity(encryption.publicKeys, encryption.contextKey!);
    }
  }

  private static async validateContextEntriesIntegrity(keyEncryption: X25519KeyEncryption[]): Promise<void> {
    for (const entry of keyEncryption) {
      if (entry.derivationScheme === CONTEXT_DERIVATION_SCHEME) {
        await Encryption.assertValidX25519PublicKey(
          entry.ephemeralPublicKey,
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid,
          'context keyEncryption ephemeralPublicKey',
        );
      }
    }
  }

  private static async validateContextKeyIntegrity(contextKey: ContextKeyBundle): Promise<void> {
    await Encryption.assertValidX25519PublicKey(
      contextKey.publicKeyJwk,
      DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid,
      'contextKey.publicKeyJwk',
    );

    const expectedKeyId = await Encryption.getKeyId(contextKey.publicKeyJwk);
    if (expectedKeyId !== contextKey.keyId) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid,
        'contextKey.keyId must match the JWK thumbprint of contextKey.publicKeyJwk.'
      );
    }

    await Encryption.assertValidX25519PublicKey(
      contextKey.sealedPrivateKey.ephemeralPublicKey,
      DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid,
      'contextKey.sealedPrivateKey.ephemeralPublicKey',
    );
  }

  private static async validatePublicKeysIntegrity(
    publicKeys: DisclosedContextKey[],
    contextKey: ContextKeyBundle,
  ): Promise<void> {
    const contextPublicKeyX = contextKey.publicKeyJwk.kty === 'OKP' ? contextKey.publicKeyJwk.x : undefined;
    for (const entry of publicKeys) {
      const derivedPublicKey = await Encryption.deriveCanonicalPublicKeyFromPrivate(entry.privateKeyJwk);
      const privateKeyX = entry.privateKeyJwk.kty === 'OKP' ? entry.privateKeyJwk.x : undefined;
      if (derivedPublicKey.x !== privateKeyX || derivedPublicKey.x !== contextPublicKeyX) {
        throw new DwnError(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid,
          'publicKeys entry privateKeyJwk does not derive contextKey.publicKeyJwk.'
        );
      }

      const derivedKeyId = await Encryption.getKeyId(derivedPublicKey);
      if (derivedKeyId !== entry.keyId || derivedKeyId !== contextKey.keyId) {
        throw new DwnError(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid,
          'publicKeys entry keyId must match the derived public key thumbprint and contextKey.keyId.'
        );
      }
    }
  }

  private static async deriveCanonicalPublicKeyFromPrivate(
    privateKeyJwk: PrivateKeyJwk,
  ): Promise<{ kty: 'OKP'; crv: 'X25519'; x: string }> {
    try {
      const derivedPublicKey = await X25519.computePublicKey({ key: privateKeyJwk });
      return {
        kty : 'OKP',
        crv : 'X25519',
        x   : derivedPublicKey.x!,
      };
    } catch {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid,
        'publicKeys entry privateKeyJwk could not derive an X25519 public key.'
      );
    }
  }

  private static async buildKeyEncryptionEntry(
    cek: Uint8Array,
    keyInput: X25519KeyEncryptionInput,
  ): Promise<X25519KeyEncryption> {
    const { encryptedKey, ephemeralPublicKey } = await Encryption.wrapKey({
      cek,
      keyInput,
    });
    const common = {
      algorithm    : keyInput.algorithm,
      encryptedKey : Encoder.bytesToBase64Url(encryptedKey),
      ephemeralPublicKey,
      keyId        : keyInput.keyId,
    };

    if (keyInput.derivationScheme === KeyDerivationScheme.ModulePath) {
      return {
        ...common,
        derivationScheme: KeyDerivationScheme.ModulePath,
      };
    }

    if (keyInput.derivationScheme === CONTEXT_DERIVATION_SCHEME) {
      return {
        ...common,
        derivationScheme : CONTEXT_DERIVATION_SCHEME,
        module           : keyInput.module,
        contextPath      : keyInput.contextPath,
        contextId        : keyInput.contextId,
      };
    }

    return {
      ...common,
      derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
      module           : keyInput.module,
      rolePath         : keyInput.rolePath,
    };
  }

  private static validateKeyEncryptionEntry(
    entry: X25519KeyEncryption,
    seenContextTuples: Set<string>,
  ): void {
    if (Encryption.isX25519KeyAgreementAlgorithm(entry.algorithm)) {
      Encryption.validateX25519KeyEncryptionEntry(entry, seenContextTuples);
      return;
    }

    throw new DwnError(
      DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid,
      Encryption.unsupportedKeyAgreementAlgorithmMessage(entry.algorithm)
    );
  }

  private static validateX25519KeyEncryptionEntry(
    entry: X25519KeyEncryption,
    seenContextTuples: Set<string>,
  ): void {
    if (
      !isPlainObject(entry.ephemeralPublicKey) ||
      entry.ephemeralPublicKey.kty !== 'OKP' ||
      entry.ephemeralPublicKey.crv !== 'X25519'
    ) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid,
        'ephemeralPublicKey must be an OKP X25519 public key.'
      );
    }

    if (entry.derivationScheme !== CONTEXT_DERIVATION_SCHEME) {
      return;
    }

    if (!isX25519PublicJwk(entry.ephemeralPublicKey)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid,
        'context keyEncryption ephemeralPublicKey must be a valid OKP X25519 public key with canonical 32-byte x.'
      );
    }

    if (
      typeof entry.module !== 'string' || entry.module.length === 0 ||
      typeof entry.contextPath !== 'string' || entry.contextPath.length === 0 ||
      typeof entry.contextId !== 'string' || entry.contextId.length === 0 ||
      typeof entry.keyId !== 'string' || !BASE64URL_43_CHAR_PATTERN.test(entry.keyId) ||
      !isValidBase64Url(entry.encryptedKey)
    ) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextEntryInvalid,
        'context keyEncryption entry must have non-empty module, contextPath, contextId, 43-char keyId, and base64url encryptedKey.'
      );
    }

    const tupleKey = JSON.stringify([entry.module, entry.contextPath, entry.contextId, entry.keyId]);
    if (seenContextTuples.has(tupleKey)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextEntryDuplicate,
        `duplicate context keyEncryption tuple (${entry.module}, ${entry.contextPath}, ${entry.contextId}, ${entry.keyId}).`
      );
    }

    seenContextTuples.add(tupleKey);
  }

  private static validateContextKeyProperty(contextKey: ContextKeyBundle): void {
    if (
      !isPlainObject(contextKey) ||
      !hasExactKeys(contextKey, ['keyId', 'publicKeyJwk', 'sealedPrivateKey']) ||
      typeof contextKey.keyId !== 'string' ||
      !BASE64URL_43_CHAR_PATTERN.test(contextKey.keyId)
    ) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid,
        'contextKey must contain exact keys keyId, publicKeyJwk, and sealedPrivateKey with a 43-char base64url keyId.'
      );
    }

    const { publicKeyJwk, sealedPrivateKey } = contextKey;
    if (!isCanonicalX25519PublicJwk(publicKeyJwk)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid,
        'contextKey.publicKeyJwk must be a canonical OKP X25519 public key (kty, crv, canonical 32-byte x only).'
      );
    }

    if (
      !isPlainObject(sealedPrivateKey) ||
      !hasExactKeys(sealedPrivateKey, ['algorithm', 'derivationScheme', 'keyId', 'ephemeralPublicKey', 'encryptedKey']) ||
      !Encryption.isX25519KeyAgreementAlgorithm(sealedPrivateKey.algorithm) ||
      sealedPrivateKey.derivationScheme !== CONTEXT_SEAL_DERIVATION_SCHEME ||
      typeof sealedPrivateKey.keyId !== 'string' ||
      !BASE64URL_43_CHAR_PATTERN.test(sealedPrivateKey.keyId) ||
      !isValidBase64Url(sealedPrivateKey.encryptedKey) ||
      !isX25519PublicJwk(sealedPrivateKey.ephemeralPublicKey)
    ) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionContextKeyInvalid,
        'contextKey.sealedPrivateKey must be a valid contextSeal wrap with canonical X25519 ephemeralPublicKey.'
      );
    }
  }

  private static validatePublicKeysProperty(
    publicKeys: DisclosedContextKey[],
    contextKey: ContextKeyBundle | undefined,
  ): void {
    if (contextKey === undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid,
        'encryption.publicKeys requires encryption.contextKey to be present.'
      );
    }

    if (!Array.isArray(publicKeys) || publicKeys.length !== 1) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid,
        'encryption.publicKeys must be an array containing exactly 1 disclosed context key.'
      );
    }

    const entry = publicKeys[0];
    if (
      !isPlainObject(entry) ||
      !hasExactKeys(entry, ['keyId', 'privateKeyJwk']) ||
      typeof entry.keyId !== 'string' ||
      !BASE64URL_43_CHAR_PATTERN.test(entry.keyId) ||
      entry.keyId !== contextKey.keyId
    ) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid,
        'publicKeys entry must contain exact keys keyId and privateKeyJwk matching contextKey.keyId.'
      );
    }

    const { privateKeyJwk } = entry;
    const contextPublicKeyX = contextKey.publicKeyJwk.kty === 'OKP' ? contextKey.publicKeyJwk.x : undefined;
    if (!isCanonicalX25519PrivateJwk(privateKeyJwk) || privateKeyJwk.x !== contextPublicKeyX) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicKeyInvalid,
        'publicKeys entry privateKeyJwk must be a canonical OKP X25519 private key matching contextKey.publicKeyJwk.'
      );
    }
  }

  private static async assertValidX25519PublicKey(
    publicKeyJwk: PublicKeyJwk,
    errorCode: DwnErrorCode,
    label: string,
  ): Promise<void> {
    try {
      await X25519.validatePublicKey({ key: publicKeyJwk });
    } catch {
      throw new DwnError(errorCode, `${label} must be a valid non-low-order X25519 public key.`);
    }
  }

  private static async deriveKek(
    sharedSecret: Uint8Array,
    keyEncryption: X25519KekDerivationInput,
  ): Promise<Uint8Array> {
    Encryption.validateSharedSecret(sharedSecret);
    const info = Encryption.getKekInfo(keyEncryption);
    return Hkdf.deriveKeyBytes({
      baseKeyBytes : sharedSecret,
      hash         : 'SHA-256',
      info,
      length       : 256,
      salt         : new Uint8Array(),
    });
  }

  private static getKekInfo(keyEncryption: X25519KekDerivationInput): string {
    if (keyEncryption.derivationScheme === CONTEXT_SEAL_DERIVATION_SCHEME) {
      return JSON.stringify([
        KEK_INFO_PREFIX,
        CONTEXT_SEAL_DERIVATION_SCHEME,
        keyEncryption.module,
        keyEncryption.contextPath,
        keyEncryption.contextId,
        keyEncryption.contextKeyId,
      ]);
    }

    if (keyEncryption.derivationScheme === CONTEXT_DERIVATION_SCHEME) {
      return JSON.stringify([
        KEK_INFO_PREFIX,
        CONTEXT_DERIVATION_SCHEME,
        keyEncryption.module,
        keyEncryption.contextPath,
        keyEncryption.contextId,
        keyEncryption.keyId,
      ]);
    }

    if (keyEncryption.derivationScheme === SEAL_DERIVATION_SCHEME) {
      return JSON.stringify([
        KEK_INFO_PREFIX,
        SEAL_DERIVATION_SCHEME,
        keyEncryption.module,
        keyEncryption.rolePath,
        keyEncryption.contextId,
        keyEncryption.audienceKeyId,
      ]);
    }

    if (keyEncryption.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME) {
      return JSON.stringify([
        KEK_INFO_PREFIX,
        ROLE_AUDIENCE_DERIVATION_SCHEME,
        keyEncryption.module,
        keyEncryption.rolePath,
        keyEncryption.keyId,
      ]);
    }

    return JSON.stringify([KEK_INFO_PREFIX, KeyDerivationScheme.ModulePath, keyEncryption.keyId]);
  }

  private static validateContentEncryptionParameters(
    algorithm: ContentEncryptionAlgorithm,
    keyBytes: Uint8Array,
    initializationVector: Uint8Array,
  ): void {
    if (algorithm !== ContentEncryptionAlgorithm.A256CTR) {
      throw new Error(`Unsupported content encryption algorithm: ${algorithm as string}`);
    }

    Encryption.validateContentEncryptionKey(keyBytes);

    if (initializationVector.byteLength !== AES_CTR_COUNTER_LENGTH_BYTES) {
      throw new Error(`A256CTR initializationVector must be ${AES_CTR_COUNTER_LENGTH_BYTES} bytes.`);
    }
  }

  private static validateContentEncryptionKey(keyBytes: Uint8Array): void {
    if (keyBytes.byteLength !== AES_256_KEY_LENGTH_BYTES) {
      throw new Error(`A256CTR content encryption key must be ${AES_256_KEY_LENGTH_BYTES} bytes.`);
    }
  }

  private static validateSharedSecret(sharedSecret: Uint8Array): void {
    if (CryptoUtils.isAllZeroBytes(sharedSecret)) {
      throw new Error('X25519 shared secret MUST NOT be all zeros.');
    }
  }

  private static isX25519KeyAgreementAlgorithm(algorithm: unknown): algorithm is KeyAgreementAlgorithm.X25519HkdfSha256A256Kw {
    return algorithm === KeyAgreementAlgorithm.X25519HkdfSha256A256Kw;
  }

  private static unsupportedKeyAgreementAlgorithmMessage(algorithm: unknown): string {
    return `Unsupported key agreement algorithm: ${String(algorithm)}`;
  }

  private static toA256CtrJwk(keyBytes: Uint8Array): Jwk {
    return { alg: ContentEncryptionAlgorithm.A256CTR, k: Encoder.bytesToBase64Url(keyBytes), kty: 'oct' };
  }

  private static toA256KwJwk(keyBytes: Uint8Array): Jwk {
    return { alg: 'A256KW', k: Encoder.bytesToBase64Url(keyBytes), kty: 'oct' };
  }
}
