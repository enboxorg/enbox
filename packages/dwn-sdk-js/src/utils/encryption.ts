import type { Jwk } from '@enbox/crypto';
import type { PublicKeyJwk } from '../types/jose-types.js';

import { AesCtr, AesKw, computeJwkThumbprint, Hkdf, isCanonicalBase64Url32, isX25519PublicJwk, X25519 } from '@enbox/crypto';

import { Encoder } from './encoder.js';
import { KeyDerivationScheme } from './hd-key.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';

export enum ContentEncryptionAlgorithm {
  A256CTR = 'A256CTR',
}

export enum KeyAgreementAlgorithm {
  X25519HkdfSha256A256Kw = 'X25519-HKDF-SHA256+A256KW',
}

export const PUBLIC_AUDIENCE_DERIVATION_SCHEME = 'publicAudience';
export const PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME = 'publicAudienceSeal';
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

export type PublicAudienceKeyEncryption = X25519KeyEncryptionBase & {
  derivationScheme: typeof PUBLIC_AUDIENCE_DERIVATION_SCHEME;
  module: string;
  rootPath: string;
  rootContextId: string;
};

export type X25519KeyEncryption =
  | ModulePathKeyEncryption
  | SourceRoleAudienceKeyEncryption
  | PublicAudienceKeyEncryption;

export type SealKeyWrap = X25519KeyEncryptionBase & {
  derivationScheme: typeof SEAL_DERIVATION_SCHEME;
};

export type PublicAudienceSealKeyWrap = X25519KeyEncryptionBase & {
  derivationScheme: typeof PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME;
};

export type PublicAudienceBundle = {
  keyId: string;
  publicKeyJwk: PublicKeyJwk;
  sealedPrivateKey: PublicAudienceSealKeyWrap;
};

export type DwnEncryption = {
  algorithm: ContentEncryptionAlgorithm.A256CTR;
  initializationVector: string;
  keyEncryption: X25519KeyEncryption[];
  disclosedCek?: string;
  publicAudience?: PublicAudienceBundle;
  disclosedAudienceKey?: string;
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

export type PublicAudienceKeyEncryptionInput = X25519KeyEncryptionInputBase & {
  derivationScheme: typeof PUBLIC_AUDIENCE_DERIVATION_SCHEME;
  module: string;
  rootPath: string;
  rootContextId: string;
};

export type X25519KeyEncryptionInput =
  | ModulePathKeyEncryptionInput
  | SourceRoleAudienceKeyEncryptionInput
  | PublicAudienceKeyEncryptionInput;

export type SealKeyWrapInput = X25519KeyEncryptionInputBase & {
  derivationScheme: typeof SEAL_DERIVATION_SCHEME;
  module: string;
  rolePath: string;
  contextId: string;
  audienceKeyId: string;
};

export type PublicAudienceSealKeyWrapInput = X25519KeyEncryptionInputBase & {
  derivationScheme: typeof PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME;
  module: string;
  rootPath: string;
  rootContextId: string;
  audienceKeyId: string;
};

export type EncryptionInput = {
  algorithm?: ContentEncryptionAlgorithm;
  key: Uint8Array;
  initializationVector: Uint8Array;
  keyEncryptionInputs: X25519KeyEncryptionInput[];
  disclosedCek?: string;
  publicAudience?: PublicAudienceBundle;
  disclosedAudienceKey?: string;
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

export type PublicAudienceSealWrapInput = {
  privateKeyBytes: Uint8Array;
  keyInput: PublicAudienceSealKeyWrapInput;
};

export type PublicAudienceSealUnwrapInput = {
  seal: PublicAudienceSealKeyWrap;
  recipientPrivateKey: Jwk;
  module: string;
  rootPath: string;
  rootContextId: string;
  audienceKeyId: string;
};

type SealKeyUnwrapInfo = SealKeyWrap & {
  module: string;
  rolePath: string;
  contextId: string;
  audienceKeyId: string;
};

type PublicAudienceSealKeyUnwrapInfo = PublicAudienceSealKeyWrap & {
  module: string;
  rootPath: string;
  rootContextId: string;
  audienceKeyId: string;
};

type X25519KekDerivationInput =
  | X25519KeyEncryptionInput
  | X25519KeyEncryption
  | SealKeyWrapInput
  | SealKeyUnwrapInfo
  | PublicAudienceSealKeyWrapInput
  | PublicAudienceSealKeyUnwrapInfo;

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
    return Encryption.wrapSealBytes(input.privateKeyBytes, input.keyInput);
  }

  public static async wrapPublicAudienceSeal(input: PublicAudienceSealWrapInput): Promise<PublicAudienceSealKeyWrap> {
    return Encryption.wrapSealBytes(input.privateKeyBytes, input.keyInput);
  }

  private static async wrapSealBytes<TInput extends SealKeyWrapInput | PublicAudienceSealKeyWrapInput>(
    privateKeyBytes: Uint8Array,
    keyInput: TInput,
  ): Promise<X25519KeyEncryptionBase & { derivationScheme: TInput['derivationScheme'] }> {
    if (!Encryption.isX25519KeyAgreementAlgorithm(keyInput.algorithm)) {
      throw new Error(Encryption.unsupportedKeyAgreementAlgorithmMessage(keyInput.algorithm));
    }

    Encryption.validateContentEncryptionKey(privateKeyBytes);

    const privateKey = await X25519.generateKey();
    const publicKey = await X25519.getPublicKey({ key: privateKey }) as PublicKeyJwk;
    const sharedSecret = await X25519.sharedSecret({
      privateKeyA : privateKey,
      publicKeyB  : keyInput.publicKey as Jwk,
    });
    const kek = await Encryption.deriveKek(sharedSecret, keyInput);
    const unwrappedKey = await AesKw.bytesToPrivateKey({ privateKeyBytes });
    const encryptedKey = await AesKw.wrapKey({
      encryptionKey: Encryption.toA256KwJwk(kek),
      unwrappedKey,
    });

    return {
      algorithm          : keyInput.algorithm,
      derivationScheme   : keyInput.derivationScheme,
      encryptedKey       : Encoder.bytesToBase64Url(encryptedKey),
      ephemeralPublicKey : publicKey,
      keyId              : keyInput.keyId,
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
    const keyEncryption: SealKeyUnwrapInfo = {
      ...input.seal,
      audienceKeyId : input.audienceKeyId,
      contextId     : input.contextId,
      module        : input.module,
      rolePath      : input.rolePath,
    };
    return Encryption.unwrapSealBytes(input.seal, input.recipientPrivateKey, keyEncryption);
  }

  public static async unwrapPublicAudienceSeal(input: PublicAudienceSealUnwrapInput): Promise<Uint8Array> {
    const keyEncryption: PublicAudienceSealKeyUnwrapInfo = {
      ...input.seal,
      audienceKeyId : input.audienceKeyId,
      module        : input.module,
      rootContextId : input.rootContextId,
      rootPath      : input.rootPath,
    };
    return Encryption.unwrapSealBytes(input.seal, input.recipientPrivateKey, keyEncryption);
  }

  private static async unwrapSealBytes(
    seal: SealKeyWrap | PublicAudienceSealKeyWrap,
    recipientPrivateKey: Jwk,
    keyEncryption: SealKeyUnwrapInfo | PublicAudienceSealKeyUnwrapInfo,
  ): Promise<Uint8Array> {
    if (!Encryption.isX25519KeyAgreementAlgorithm(seal.algorithm)) {
      throw new Error(Encryption.unsupportedKeyAgreementAlgorithmMessage(seal.algorithm));
    }

    const sharedSecret = await X25519.sharedSecret({
      privateKeyA : recipientPrivateKey,
      publicKeyB  : seal.ephemeralPublicKey as Jwk,
    });
    const kek = await Encryption.deriveKek(sharedSecret, keyEncryption);
    const unwrappedKey = await AesKw.unwrapKey({
      decryptionKey       : Encryption.toA256KwJwk(kek),
      wrappedKeyAlgorithm : 'A256KW',
      wrappedKeyBytes     : Encoder.base64UrlToBytes(seal.encryptedKey),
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

    const encryption: DwnEncryption = {
      algorithm,
      initializationVector: Encoder.bytesToBase64Url(encryptionInput.initializationVector),
      keyEncryption,
    };
    if (encryptionInput.disclosedCek !== undefined) {
      encryption.disclosedCek = encryptionInput.disclosedCek;
    }
    if (encryptionInput.publicAudience !== undefined) {
      encryption.publicAudience = encryptionInput.publicAudience;
    }
    if (encryptionInput.disclosedAudienceKey !== undefined) {
      encryption.disclosedAudienceKey = encryptionInput.disclosedAudienceKey;
    }

    return encryption;
  }

  public static async getKeyId(publicKeyJwk: PublicKeyJwk): Promise<string> {
    return computeJwkThumbprint({ jwk: publicKeyJwk });
  }

  public static decodeDisclosedCek(disclosedCek: string): Uint8Array {
    return Encryption.decodeCanonical32ByteBase64Url(
      disclosedCek,
      DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedCekInvalid,
      'disclosedCek',
    );
  }

  public static decodeDisclosedAudienceKey(disclosedAudienceKey: string): Uint8Array {
    return Encryption.decodeCanonical32ByteBase64Url(
      disclosedAudienceKey,
      DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyInvalid,
      'disclosedAudienceKey',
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

    if (encryption.publicAudience !== undefined) {
      Encryption.validatePublicAudienceBundleSync(encryption.publicAudience);
    }

    if (encryption.disclosedAudienceKey !== undefined) {
      if (encryption.publicAudience === undefined) {
        throw new DwnError(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyNotAllowed,
          'encryption.disclosedAudienceKey is only allowed when encryption.publicAudience is present.'
        );
      }
      Encryption.decodeDisclosedAudienceKey(encryption.disclosedAudienceKey);
    }

    const seenPublicAudienceRoots = new Set<string>();
    for (const entry of encryption.keyEncryption) {
      Encryption.validateKeyEncryptionEntry(entry, seenPublicAudienceRoots);
    }
  }

  /**
   * Asynchronous cryptographic integrity checks on a `RecordsWrite` encryption envelope.
   * Validates X25519 curve points (rejecting low-order points), bundle keyId thumbprints,
   * and `disclosedAudienceKey` derivation consistency against `publicAudience`.
   */
  public static async validateEncryptionIntegrity(encryption: DwnEncryption): Promise<void> {
    Encryption.validateEncryptionProperty(encryption);

    if (encryption.publicAudience !== undefined) {
      const { keyId, publicKeyJwk, sealedPrivateKey } = encryption.publicAudience;
      try {
        await X25519.validatePublicKey({ key: publicKeyJwk });
      } catch {
        throw new DwnError(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid,
          'encryption.publicAudience.publicKeyJwk must be a valid non-low-order OKP X25519 public key.'
        );
      }

      const expectedKeyId = await Encryption.getKeyId(publicKeyJwk);
      if (expectedKeyId !== keyId) {
        throw new DwnError(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceKeyIdMismatch,
          'encryption.publicAudience.keyId must match publicKeyJwk thumbprint.'
        );
      }

      try {
        await X25519.validatePublicKey({ key: sealedPrivateKey.ephemeralPublicKey });
      } catch {
        throw new DwnError(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid,
          'encryption.publicAudience.sealedPrivateKey.ephemeralPublicKey must be a valid non-low-order OKP X25519 public key.'
        );
      }

      if (encryption.disclosedAudienceKey !== undefined && isX25519PublicJwk(publicKeyJwk)) {
        const derivedPublicKey = await X25519.computePublicKey({
          key: {
            crv : 'X25519',
            d   : encryption.disclosedAudienceKey,
            kty : 'OKP',
            x   : publicKeyJwk.x,
          },
        });
        const derivedKeyId = await Encryption.getKeyId(derivedPublicKey as PublicKeyJwk);
        if (derivedPublicKey.x !== publicKeyJwk.x || derivedKeyId !== keyId) {
          throw new DwnError(
            DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyMismatch,
            'encryption.disclosedAudienceKey does not match encryption.publicAudience.publicKeyJwk.'
          );
        }
      }
    }

    for (const entry of encryption.keyEncryption) {
      if (entry.derivationScheme !== PUBLIC_AUDIENCE_DERIVATION_SCHEME) {
        continue;
      }

      try {
        await X25519.validatePublicKey({ key: entry.ephemeralPublicKey });
      } catch {
        throw new DwnError(
          DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid,
          'publicAudience keyEncryption ephemeralPublicKey must be a valid non-low-order OKP X25519 public key.'
        );
      }
    }
  }

  private static decodeCanonical32ByteBase64Url(
    value: string,
    errorCode: DwnErrorCode,
    fieldName: string,
  ): Uint8Array {
    if (isCanonicalBase64Url32(value)) {
      const decoded = Encoder.base64UrlToBytes(value);
      if (decoded.byteLength === AES_256_KEY_LENGTH_BYTES && Encoder.bytesToBase64Url(decoded) === value) {
        return decoded;
      }
    }

    throw new DwnError(
      errorCode,
      `${fieldName} must be a canonical unpadded base64url string decoding to ${AES_256_KEY_LENGTH_BYTES} bytes.`
    );
  }

  private static validatePublicAudienceBundleSync(bundle: PublicAudienceBundle): void {
    if (!BASE64URL_32_BYTE_PATTERN.test(bundle.keyId)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid,
        'encryption.publicAudience.keyId must be a 43-character base64url thumbprint.'
      );
    }

    if (!isX25519PublicJwk(bundle.publicKeyJwk)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid,
        'encryption.publicAudience.publicKeyJwk must be a canonical OKP X25519 public key without private material.'
      );
    }

    const { sealedPrivateKey } = bundle;
    if (!Encryption.isX25519KeyAgreementAlgorithm(sealedPrivateKey.algorithm)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid,
        Encryption.unsupportedKeyAgreementAlgorithmMessage(sealedPrivateKey.algorithm)
      );
    }

    if (sealedPrivateKey.derivationScheme !== PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid,
        `encryption.publicAudience.sealedPrivateKey.derivationScheme must be '${PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME}'.`
      );
    }

    if (!BASE64URL_32_BYTE_PATTERN.test(sealedPrivateKey.keyId)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid,
        'encryption.publicAudience.sealedPrivateKey.keyId must be a 43-character base64url thumbprint.'
      );
    }

    if (!isX25519PublicJwk(sealedPrivateKey.ephemeralPublicKey)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid,
        'encryption.publicAudience.sealedPrivateKey.ephemeralPublicKey must be a canonical OKP X25519 public key.'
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

    if (keyInput.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME) {
      return {
        ...common,
        derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
        module           : keyInput.module,
        rootContextId    : keyInput.rootContextId,
        rootPath         : keyInput.rootPath,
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
    seenPublicAudienceRoots: Set<string>,
  ): void {
    if (!Encryption.isX25519KeyAgreementAlgorithm(entry.algorithm)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid,
        Encryption.unsupportedKeyAgreementAlgorithmMessage(entry.algorithm)
      );
    }

    Encryption.validateX25519KeyEncryptionEntry(entry);

    if (entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME) {
      Encryption.validatePublicAudienceKeyEncryptionEntry(entry, seenPublicAudienceRoots);
    }
  }

  private static validatePublicAudienceKeyEncryptionEntry(
    entry: PublicAudienceKeyEncryption,
    seenPublicAudienceRoots: Set<string>,
  ): void {
    if (
      entry.module.length === 0 ||
      entry.rootPath.length === 0 ||
      entry.rootContextId.length === 0 ||
      !BASE64URL_32_BYTE_PATTERN.test(entry.keyId)
    ) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceInvalid,
        'publicAudience keyEncryption entry must have non-empty module, rootPath, rootContextId, and a 43-character base64url keyId.'
      );
    }

    if (!isX25519PublicJwk(entry.ephemeralPublicKey)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionEphemeralPublicKeyInvalid,
        'publicAudience keyEncryption ephemeralPublicKey must be a canonical OKP X25519 public key.'
      );
    }

    const rootTupleKey = JSON.stringify([entry.module, entry.rootPath, entry.rootContextId]);
    if (seenPublicAudienceRoots.has(rootTupleKey)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteValidateIntegrityEncryptionPublicAudienceDuplicate,
        'encryption.keyEncryption must not contain duplicate publicAudience entries for the same root.'
      );
    }
    seenPublicAudienceRoots.add(rootTupleKey);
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

  private static encodePublicAudienceKekInfo(
    scheme: typeof PUBLIC_AUDIENCE_DERIVATION_SCHEME | typeof PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
    module: string,
    rootPath: string,
    rootContextId: string,
    audienceKeyId: string,
  ): string {
    return JSON.stringify([
      KEK_INFO_PREFIX,
      scheme,
      module,
      rootPath,
      rootContextId,
      audienceKeyId,
    ]);
  }

  private static getKekInfo(keyEncryption: X25519KekDerivationInput): string {
    if (keyEncryption.derivationScheme === PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME) {
      return Encryption.encodePublicAudienceKekInfo(
        PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
        keyEncryption.module,
        keyEncryption.rootPath,
        keyEncryption.rootContextId,
        keyEncryption.audienceKeyId,
      );
    }

    if (keyEncryption.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME) {
      return Encryption.encodePublicAudienceKekInfo(
        PUBLIC_AUDIENCE_DERIVATION_SCHEME,
        keyEncryption.module,
        keyEncryption.rootPath,
        keyEncryption.rootContextId,
        keyEncryption.keyId,
      );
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
