import type { Jwk } from '@enbox/crypto';
import type { PublicKeyJwk } from '../types/jose-types.js';

import { AesCtr, AesKw, computeJwkThumbprint, Hkdf, X25519 } from '@enbox/crypto';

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

const AES_256_KEY_LENGTH_BYTES = 32;
const AES_CTR_COUNTER_LENGTH_BYTES = 16;
const AES_CTR_COUNTER_LENGTH_BITS = 128;
const BASE64URL_32_BYTE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const KEK_INFO_PREFIX = KeyAgreementAlgorithm.X25519HkdfSha256A256Kw;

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

export type X25519KeyEncryption = ModulePathKeyEncryption | SourceRoleAudienceKeyEncryption;

export type SealKeyWrap = X25519KeyEncryptionBase & {
  derivationScheme: typeof SEAL_DERIVATION_SCHEME;
};

export type DwnEncryption = {
  algorithm: ContentEncryptionAlgorithm.A256CTR;
  initializationVector: string;
  keyEncryption: X25519KeyEncryption[];
  disclosedCek?: string;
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

export type X25519KeyEncryptionInput = ModulePathKeyEncryptionInput | SourceRoleAudienceKeyEncryptionInput;

export type SealKeyWrapInput = X25519KeyEncryptionInputBase & {
  derivationScheme: typeof SEAL_DERIVATION_SCHEME;
  module: string;
  rolePath: string;
  contextId: string;
  audienceKeyId: string;
};

export type EncryptionInput = {
  algorithm?: ContentEncryptionAlgorithm;
  key: Uint8Array;
  initializationVector: Uint8Array;
  keyEncryptionInputs: X25519KeyEncryptionInput[];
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

type SealKeyUnwrapInfo = SealKeyWrap & {
  module: string;
  rolePath: string;
  contextId: string;
  audienceKeyId: string;
};

type X25519KekDerivationInput =
  | X25519KeyEncryptionInput
  | X25519KeyEncryption
  | SealKeyWrapInput
  | SealKeyUnwrapInfo;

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

  public static async decryptStream(
    algorithm: ContentEncryptionAlgorithm,
    keyBytes: Uint8Array,
    initializationVector: Uint8Array,
    ciphertextStream: ReadableStream<Uint8Array>,
    expectedByteLength?: number,
  ): Promise<ReadableStream<Uint8Array>> {
    Encryption.validateContentEncryptionParameters(algorithm, keyBytes, initializationVector);
    if (expectedByteLength !== undefined && (!Number.isInteger(expectedByteLength) || expectedByteLength < 0)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteDataSizeMismatch,
        `expected data size ${expectedByteLength} must be a non-negative integer.`
      );
    }

    const decryptedStream = await AesCtr.decryptStream({
      counter : initializationVector,
      data    : ciphertextStream,
      key     : Encryption.toA256CtrJwk(keyBytes),
      length  : AES_CTR_COUNTER_LENGTH_BITS,
    });

    if (expectedByteLength === undefined) {
      return decryptedStream;
    }

    return Encryption.enforceExpectedStreamByteLength(decryptedStream, expectedByteLength);
  }

  public static async wrapKey(input: X25519KeyWrapInput): Promise<{ encryptedKey: Uint8Array; ephemeralPublicKey: PublicKeyJwk }> {
    if (Encryption.isX25519KeyAgreementAlgorithm(input.keyInput.algorithm)) {
      return Encryption.wrapX25519Key(input);
    }

    throw new Error(Encryption.unsupportedKeyAgreementAlgorithmMessage(input.keyInput.algorithm));
  }

  public static async wrapSeal(input: SealWrapInput): Promise<SealKeyWrap> {
    if (!Encryption.isX25519KeyAgreementAlgorithm(input.keyInput.algorithm)) {
      throw new Error(Encryption.unsupportedKeyAgreementAlgorithmMessage(input.keyInput.algorithm));
    }

    Encryption.validateContentEncryptionKey(input.privateKeyBytes);

    const privateKey = await X25519.generateKey();
    const publicKey = await X25519.getPublicKey({ key: privateKey }) as PublicKeyJwk;
    const sharedSecret = await X25519.sharedSecret({
      privateKeyA : privateKey,
      publicKeyB  : input.keyInput.publicKey as Jwk,
    });
    const kek = await Encryption.deriveKek(sharedSecret, input.keyInput);
    const unwrappedKey = await AesKw.bytesToPrivateKey({ privateKeyBytes: input.privateKeyBytes });
    const encryptedKey = await AesKw.wrapKey({
      encryptionKey: Encryption.toA256KwJwk(kek),
      unwrappedKey,
    });

    return {
      algorithm          : input.keyInput.algorithm,
      derivationScheme   : SEAL_DERIVATION_SCHEME,
      encryptedKey       : Encoder.bytesToBase64Url(encryptedKey),
      ephemeralPublicKey : publicKey,
      keyId              : input.keyInput.keyId,
    };
  }

  private static async wrapX25519Key(input: X25519KeyWrapInput): Promise<{ encryptedKey: Uint8Array; ephemeralPublicKey: PublicKeyJwk }> {
    Encryption.validateContentEncryptionKey(input.cek);

    const privateKey = await X25519.generateKey();
    const publicKey = await X25519.getPublicKey({ key: privateKey }) as PublicKeyJwk;
    const sharedSecret = await X25519.sharedSecret({
      privateKeyA : privateKey,
      publicKeyB  : input.keyInput.publicKey as Jwk,
    });
    const kek = await Encryption.deriveKek(sharedSecret, input.keyInput);
    const cekJwk = Encryption.toA256CtrJwk(input.cek);
    const kekJwk: Jwk = { alg: 'A256KW', k: Encoder.bytesToBase64Url(kek), kty: 'oct' };
    const encryptedKey = await AesKw.wrapKey({ encryptionKey: kekJwk, unwrappedKey: cekJwk });

    return { encryptedKey, ephemeralPublicKey: publicKey };
  }

  public static async unwrapKey(
    recipientPrivateKey: Jwk,
    keyEncryption: X25519KeyEncryption,
  ): Promise<Uint8Array> {
    if (Encryption.isX25519KeyAgreementAlgorithm(keyEncryption.algorithm)) {
      return Encryption.unwrapX25519Key(recipientPrivateKey, keyEncryption);
    }

    throw new Error(Encryption.unsupportedKeyAgreementAlgorithmMessage(keyEncryption.algorithm));
  }

  public static async unwrapSeal(input: SealUnwrapInput): Promise<Uint8Array> {
    if (!Encryption.isX25519KeyAgreementAlgorithm(input.seal.algorithm)) {
      throw new Error(Encryption.unsupportedKeyAgreementAlgorithmMessage(input.seal.algorithm));
    }

    const keyEncryption: SealKeyUnwrapInfo = {
      ...input.seal,
      audienceKeyId : input.audienceKeyId,
      contextId     : input.contextId,
      module        : input.module,
      rolePath      : input.rolePath,
    };
    const sharedSecret = await X25519.sharedSecret({
      privateKeyA : input.recipientPrivateKey,
      publicKeyB  : input.seal.ephemeralPublicKey as Jwk,
    });
    const kek = await Encryption.deriveKek(sharedSecret, keyEncryption);
    const unwrappedKey = await AesKw.unwrapKey({
      decryptionKey       : Encryption.toA256KwJwk(kek),
      wrappedKeyAlgorithm : 'A256KW',
      wrappedKeyBytes     : Encoder.base64UrlToBytes(input.seal.encryptedKey),
    });

    return AesKw.privateKeyToBytes({ privateKey: unwrappedKey });
  }

  private static async unwrapX25519Key(
    recipientPrivateKey: Jwk,
    keyEncryption: X25519KeyEncryption,
  ): Promise<Uint8Array> {
    const sharedSecret = await X25519.sharedSecret({
      privateKeyA : recipientPrivateKey,
      publicKeyB  : keyEncryption.ephemeralPublicKey as Jwk,
    });
    const kek = await Encryption.deriveKek(sharedSecret, keyEncryption);
    const kekJwk: Jwk = { alg: 'A256KW', k: Encoder.bytesToBase64Url(kek), kty: 'oct' };
    const unwrappedJwk = await AesKw.unwrapKey({
      decryptionKey       : kekJwk,
      wrappedKeyAlgorithm : ContentEncryptionAlgorithm.A256CTR,
      wrappedKeyBytes     : Encoder.base64UrlToBytes(keyEncryption.encryptedKey),
    });

    return Encoder.base64UrlToBytes(unwrappedJwk.k!);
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

    return {
      algorithm,
      initializationVector: Encoder.bytesToBase64Url(encryptionInput.initializationVector),
      keyEncryption,
    };
  }

  public static async getKeyId(publicKeyJwk: PublicKeyJwk): Promise<string> {
    return computeJwkThumbprint({ jwk: publicKeyJwk });
  }

  public static decodeDisclosedCek(disclosedCek: string): Uint8Array {
    if (BASE64URL_32_BYTE_PATTERN.test(disclosedCek)) {
      try {
        const decoded = Encoder.base64UrlToBytes(disclosedCek);
        if (decoded.byteLength === AES_256_KEY_LENGTH_BYTES && Encoder.bytesToBase64Url(decoded) === disclosedCek) {
          return decoded;
        }
      } catch {
        // Fall through to the canonical DwnError below.
      }
    }

    throw new DwnError(
      DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedCekInvalid,
      `disclosedCek must be a canonical unpadded base64url string decoding to ${AES_256_KEY_LENGTH_BYTES} bytes.`
    );
  }

  public static validateEncryptionProperty(encryption: DwnEncryption): void {
    const initializationVector = Encoder.base64UrlToBytes(encryption.initializationVector);
    if (initializationVector.byteLength !== AES_CTR_COUNTER_LENGTH_BYTES) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionInitializationVectorInvalid,
        `A256CTR initializationVector must decode to ${AES_CTR_COUNTER_LENGTH_BYTES} bytes.`
      );
    }

    if (encryption.disclosedCek !== undefined) {
      Encryption.decodeDisclosedCek(encryption.disclosedCek);
    }

    for (const entry of encryption.keyEncryption) {
      Encryption.validateKeyEncryptionEntry(entry);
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

    return {
      ...common,
      derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
      module           : keyInput.module,
      rolePath         : keyInput.rolePath,
    };
  }

  private static validateKeyEncryptionEntry(entry: X25519KeyEncryption): void {
    if (Encryption.isX25519KeyAgreementAlgorithm(entry.algorithm)) {
      Encryption.validateX25519KeyEncryptionEntry(entry);
      return;
    }

    throw new DwnError(
      DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid,
      Encryption.unsupportedKeyAgreementAlgorithmMessage(entry.algorithm)
    );
  }

  private static validateX25519KeyEncryptionEntry(entry: X25519KeyEncryption): void {
    if (entry.ephemeralPublicKey.kty !== 'OKP' || entry.ephemeralPublicKey.crv !== 'X25519') {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid,
        'ephemeralPublicKey must be an OKP X25519 public key.'
      );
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
    if (sharedSecret.every((byte): boolean => byte === 0)) {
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

  private static enforceExpectedStreamByteLength(
    stream: ReadableStream<Uint8Array>,
    expectedByteLength: number,
  ): ReadableStream<Uint8Array> {
    const reader = stream.getReader();
    let totalBytes = 0;
    let closed = false;
    let released = false;

    const release = (): void => {
      if (!released) {
        released = true;
        reader.releaseLock();
      }
    };

    return new ReadableStream<Uint8Array>({
      async pull(controller): Promise<void> {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (closed) {
              release();
              return;
            }
            if (done) {
              release();
              if (totalBytes !== expectedByteLength) {
                controller.error(new DwnError(
                  DwnErrorCode.RecordsWriteDataSizeMismatch,
                  `actual data size ${totalBytes} bytes does not match expected data size ${expectedByteLength}`
                ));
                return;
              }
              closed = true;
              controller.close();
              return;
            }

            totalBytes += value.byteLength;
            if (totalBytes > expectedByteLength) {
              const mismatchError = new DwnError(
                DwnErrorCode.RecordsWriteDataSizeMismatch,
                `actual data size ${totalBytes} bytes exceeds expected data size ${expectedByteLength}`
              );
              try {
                await reader.cancel(mismatchError);
              } catch {
                // Ignore upstream cancel errors so the size mismatch error is never masked.
              } finally {
                release();
              }
              if (!closed) {
                controller.error(mismatchError);
              }
              return;
            }

            if (value.byteLength > 0) {
              controller.enqueue(value);
              return;
            }
          }
        } catch (error) {
          try {
            if (!released) {
              await reader.cancel(error);
            }
          } catch {
            // Ignore upstream cancel errors so the original error is preserved.
          } finally {
            release();
          }
          if (!closed) {
            controller.error(error);
          }
        }
      },

      async cancel(reason): Promise<void> {
        closed = true;
        try {
          if (!released) {
            await reader.cancel(reason);
          }
        } finally {
          release();
        }
      },
    });
  }
}
