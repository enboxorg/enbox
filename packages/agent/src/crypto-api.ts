import type {
  AesGcmParams,
  AsymmetricKeyConverter,
  AsymmetricKeyGenerator,
  BytesToPrivateKeyParams,
  BytesToPublicKeyParams,
  Cipher,
  CipherParams,
  CryptoApi,
  DeriveKeyBytesParams,
  DeriveKeyFromBytesParams,
  DigestParams,
  GenerateKeyParams,
  GetPublicKeyParams,
  Hasher,
  HkdfParams,
  Jwk,
  KeyBytesDeriver,
  KeyConverter,
  KeyWrapper,
  Pbkdf2Params,
  PrivateKeyToBytesParams,
  PublicKeyToBytesParams,
  Signer,
  SignParams,
  UnwrapKeyParams,
  VerifyParams,
  WrapKeyParams } from '@enbox/crypto';

import {
  computeJwkThumbprint,
  CryptoError,
  CryptoErrorCode,
  HkdfAlgorithm,
  Pbkdf2Algorithm,
  Sha2Algorithm,
} from '@enbox/crypto';

import { CORE_CRYPTO_ALGORITHMS, CryptoAlgorithmRegistry } from './crypto-algorithm-registry.js';

export interface CryptoApiBytesToPrivateKeyParams extends BytesToPrivateKeyParams {
  algorithm: KeyConversionAlgorithm;
}

export interface CryptoApiBytesToPublicKeyParams extends BytesToPublicKeyParams {
  algorithm: AsymmetricKeyConversionAlgorithm;
}

/**
 * The `CryptoApiCipherParams` interface defines the algorithm-specific parameters that should
 * be passed into the {@link AgentCryptoApi.encrypt | `AgentCryptoApi.encrypt()`} or
 * {@link AgentCryptoApi.decrypt | `AgentCryptoApi.decrypt()`} method.
 */
export interface CryptoApiCipherParams extends CipherParams, AesGcmParams {}

/**
 * The `CryptoApiDigestParams` interface defines the algorithm-specific parameters that should
 * be passed into the {@link AgentCryptoApi.digest | `AgentCryptoApi.digest()`} method.
 */
export interface CryptoApiDigestParams extends DigestParams {
  /**
   * A string defining the name of hash function to use. The value must be one of the following:
   * - `"SHA-256"`: Generates a 256-bit digest.
   */
  algorithm: DigestAlgorithm;
}

export interface CryptoApiDeriveKeyOptions {
  'HKDF-256': Omit<HkdfParams, 'hash'> & { derivedKeyAlgorithm: CipherAlgorithm | KeyWrappingAlgorithm};
  'HKDF-384': Omit<HkdfParams, 'hash'> & { derivedKeyAlgorithm: CipherAlgorithm | KeyWrappingAlgorithm};
  'HKDF-512': Omit<HkdfParams, 'hash'> & { derivedKeyAlgorithm: CipherAlgorithm | KeyWrappingAlgorithm};
  'PBES2-HS256+A128KW': Omit<Pbkdf2Params, 'hash'> & { derivedKeyAlgorithm?: never };
  'PBES2-HS384+A192KW': Omit<Pbkdf2Params, 'hash'> & { derivedKeyAlgorithm?: never };
  'PBES2-HS512+A256KW': Omit<Pbkdf2Params, 'hash'> & { derivedKeyAlgorithm?: never };
}

export interface CryptoApiDeriveKeyBytesOptions {
  'HKDF-256': Omit<HkdfParams, 'hash'>;
  'HKDF-384': Omit<HkdfParams, 'hash'>;
  'HKDF-512': Omit<HkdfParams, 'hash'>;
  'PBES2-HS256+A128KW': Omit<Pbkdf2Params, 'hash'>;
  'PBES2-HS384+A192KW': Omit<Pbkdf2Params, 'hash'>;
  'PBES2-HS512+A256KW': Omit<Pbkdf2Params, 'hash'>;
}

/**
 * The `CryptoApiDeriveKeyParams` interface defines the algorithm-specific parameters that
 * should be passed into the {@link AgentCryptoApi.deriveKey | `AgentCryptoApi.deriveKey()`} method.
 */
export type CryptoApiDeriveKeyParams<T extends DeriveKeyAlgorithm> = DeriveKeyFromBytesParams & {
  /**
   * A string defining the name of key derivation function to use. The value must be one of the
   * following:
   * - `"HKDF-256"`: HKDF with SHA-256.
   * - `"HKDF-384"`: HKDF with SHA-384.
   * - `"HKDF-512"`: HKDF with SHA-512.
   * - `"PBKDF2-HS256+A128KW"`: PBKDF2 with HMAC SHA-256 and A128KW key wrapping.
   * - `"PBKDF2-HS384+A192KW"`: PBKDF2 with HMAC SHA-384 and A192KW key wrapping.
   * - `"PBKDF2-HS512+A256KW"`: PBKDF2 with HMAC SHA-512 and A256KW key wrapping.
   */
  algorithm: T;
} & CryptoApiDeriveKeyOptions[T];

/**
 * The `CryptoApiDeriveKeyBytesParams` interface defines the algorithm-specific parameters that
 * should be passed into the {@link AgentCryptoApi.deriveKeyBytes | `AgentCryptoApi.deriveKeyBytes()`} method.
 */
export type CryptoApiDeriveKeyBytesParams<T extends DeriveKeyByteAlgorithm> = DeriveKeyBytesParams & {
  /**
   * A string defining the name of key derivation function to use. The value must be one of the
   * following:
   * - `"HKDF-256"`: HKDF with SHA-256.
   * - `"HKDF-384"`: HKDF with SHA-384.
   * - `"HKDF-512"`: HKDF with SHA-512.
   * - `"PBKDF2-HS256+A128KW"`: PBKDF2 with HMAC SHA-256 and A128KW key wrapping.
   * - `"PBKDF2-HS384+A192KW"`: PBKDF2 with HMAC SHA-384 and A192KW key wrapping.
   * - `"PBKDF2-HS512+A256KW"`: PBKDF2 with HMAC SHA-512 and A256KW key wrapping.
   */
  algorithm: T;
} & CryptoApiDeriveKeyBytesOptions[T];

export interface CryptoApiGenerateKeyParams extends GenerateKeyParams {
  algorithm: KeyGenerationAlgorithm;
}

/**
 * `supportedAlgorithms` is an object mapping algorithm names to their respective implementations
 * Each entry in this map specifies the algorithm name and its associated properties, including the
 * implementation class and any relevant names or identifiers for the algorithm. This structure
 * allows for easy retrieval and instantiation of algorithm implementations based on the algorithm
 * name or key specification. It facilitates the support of multiple algorithms within the
 * `LocalKeyManager` class.
 */
const supportedAlgorithms = {
  ...CORE_CRYPTO_ALGORITHMS,
  'HKDF': {
    implementation : HkdfAlgorithm,
    names          : ['HKDF-256', 'HKDF-384', 'HKDF-512'],
    operations     : ['deriveKey', 'deriveKeyBytes'],
  },
  'PBKDF2': {
    implementation : Pbkdf2Algorithm,
    names          : ['PBES2-HS256+A128KW', 'PBES2-HS384+A192KW', 'PBES2-HS512+A256KW'],
    operations     : ['deriveKey', 'deriveKeyBytes'],
  },
  'SHA-256': {
    implementation : Sha2Algorithm,
    names          : ['SHA-256'],
    operations     : ['digest'],
  },
} as const;

/* Helper type for `supportedAlgorithms`. */
type SupportedAlgorithms = typeof supportedAlgorithms;

type CipherAlgorithms = {
  [K in keyof SupportedAlgorithms]: 'encrypt' extends SupportedAlgorithms[K]['operations'][number] ? K : never
}[keyof SupportedAlgorithms];

type CipherAlgorithm = typeof supportedAlgorithms[CipherAlgorithms]['names'][number];

type DeriveKeyAlgorithms = {
  [K in keyof SupportedAlgorithms]: 'deriveKey' extends SupportedAlgorithms[K]['operations'][number] ? K : never
}[keyof SupportedAlgorithms];

type DeriveKeyAlgorithm = typeof supportedAlgorithms[DeriveKeyAlgorithms]['names'][number];

type DeriveKeyBytesAlgorithms = {
  [K in keyof SupportedAlgorithms]: 'deriveKeyBytes' extends SupportedAlgorithms[K]['operations'][number] ? K : never
}[keyof SupportedAlgorithms];

type DeriveKeyByteAlgorithm = typeof supportedAlgorithms[DeriveKeyBytesAlgorithms]['names'][number];

type DigestAlgorithms = {
  [K in keyof SupportedAlgorithms]: 'digest' extends SupportedAlgorithms[K]['operations'][number] ? K : never
}[keyof SupportedAlgorithms];

type DigestAlgorithm = typeof supportedAlgorithms[DigestAlgorithms]['names'][number];

type KeyConversionAlgorithms = {
  [K in keyof SupportedAlgorithms]: 'bytesToPrivateKey' extends SupportedAlgorithms[K]['operations'][number] ? K : never
}[keyof SupportedAlgorithms];

type KeyConversionAlgorithm = typeof supportedAlgorithms[KeyConversionAlgorithms]['names'][number];

type AsymmetricKeyConversionAlgorithms = {
  [K in keyof SupportedAlgorithms]: 'bytesToPublicKey' extends SupportedAlgorithms[K]['operations'][number] ? K : never
}[keyof SupportedAlgorithms];

type AsymmetricKeyConversionAlgorithm = typeof supportedAlgorithms[AsymmetricKeyConversionAlgorithms]['names'][number];

type KeyWrappingAlgorithms = {
  [K in keyof SupportedAlgorithms]: 'wrapKey' extends SupportedAlgorithms[K]['operations'][number] ? K : never
}[keyof SupportedAlgorithms];

type KeyWrappingAlgorithm = typeof supportedAlgorithms[KeyWrappingAlgorithms]['names'][number];

type KeyGenerationAlgorithms = {
  [K in keyof SupportedAlgorithms]: 'generateKey' extends SupportedAlgorithms[K]['operations'][number] ? K : never
}[keyof SupportedAlgorithms];

type KeyGenerationAlgorithm = typeof supportedAlgorithms[KeyGenerationAlgorithms]['names'][number];

export class AgentCryptoApi implements CryptoApi<
  CryptoApiGenerateKeyParams, Jwk, GetPublicKeyParams,
  CryptoApiDigestParams,
  SignParams, VerifyParams,
  CryptoApiCipherParams, CryptoApiCipherParams,
  CryptoApiBytesToPublicKeyParams, PublicKeyToBytesParams,
  CryptoApiBytesToPrivateKeyParams, PrivateKeyToBytesParams,
  CryptoApiDeriveKeyParams<DeriveKeyAlgorithm>, Jwk,
  CryptoApiDeriveKeyBytesParams<DeriveKeyAlgorithm>, Uint8Array,
  WrapKeyParams, UnwrapKeyParams
> {

  private readonly _algorithms = new CryptoAlgorithmRegistry(supportedAlgorithms);

  public async bytesToPrivateKey({ algorithm: algorithmIdentifier, privateKeyBytes }:
    CryptoApiBytesToPrivateKeyParams
  ): Promise<Jwk> {
    const keyConverter = this._algorithms.resolveAlgorithm<KeyConverter<CryptoApiBytesToPrivateKeyParams, PrivateKeyToBytesParams>>({
      algorithm: algorithmIdentifier,
    });

    return await keyConverter.bytesToPrivateKey({ algorithm: algorithmIdentifier, privateKeyBytes });
  }

  public async bytesToPublicKey({ algorithm: algorithmIdentifier, publicKeyBytes }:
    CryptoApiBytesToPublicKeyParams
  ): Promise<Jwk> {
    const keyConverter = this._algorithms.resolveAlgorithm<AsymmetricKeyConverter<CryptoApiBytesToPublicKeyParams, PublicKeyToBytesParams>>({
      algorithm: algorithmIdentifier,
    });

    return await keyConverter.bytesToPublicKey({ algorithm: algorithmIdentifier, publicKeyBytes });
  }

  public async decrypt(params: CryptoApiCipherParams): Promise<Uint8Array> {
    const cipher = this._algorithms.resolveAlgorithm<Cipher<CipherParams, CipherParams>>({ key: params.key });

    return await cipher.decrypt(params);
  }

  public async deriveKey<T extends DeriveKeyAlgorithm>(
    params: CryptoApiDeriveKeyParams<T>
  ): Promise<Jwk> {
    const kdf = this._algorithms.resolveAlgorithm<KeyBytesDeriver<DeriveKeyBytesParams, Uint8Array>>({
      algorithm: params.algorithm,
    });

    let derivedKeyAlgorithm: CipherAlgorithm | KeyWrappingAlgorithm;

    switch (params.algorithm) {
      case 'HKDF-256':
      case 'HKDF-384':
      case 'HKDF-512': {
        derivedKeyAlgorithm = params.derivedKeyAlgorithm as CipherAlgorithm | KeyWrappingAlgorithm;
        break;
      }

      case 'PBES2-HS256+A128KW':
      case 'PBES2-HS384+A192KW':
      case 'PBES2-HS512+A256KW': {
        derivedKeyAlgorithm = params.algorithm.split(/[-+]/)[2] as 'A128KW' | 'A192KW' | 'A256KW';
        break;
      }

      default:
        throw new CryptoError(CryptoErrorCode.AlgorithmNotSupported, `The specified "algorithm" is not supported: ${params.algorithm}`);
    }

    // Determine the bit length of the derived key based on the given algorithm.
    const length = +(derivedKeyAlgorithm.match(/\d+/)?.[0] ?? -1);

    if (length === -1) {
      throw new CryptoError(CryptoErrorCode.AlgorithmNotSupported, `The derived key algorithm" is not supported: ${derivedKeyAlgorithm}`);
    }

    // Derive the byte array.
    const privateKeyBytes = await kdf.deriveKeyBytes({ ...params, length });

    return await this.bytesToPrivateKey({ algorithm: derivedKeyAlgorithm, privateKeyBytes });
  }

  public async deriveKeyBytes<T extends DeriveKeyAlgorithm>(
    params: CryptoApiDeriveKeyBytesParams<T>
  ): Promise<Uint8Array> {
    const kdf = this._algorithms.resolveAlgorithm<KeyBytesDeriver<DeriveKeyBytesParams, Uint8Array>>({
      algorithm: params.algorithm,
    });

    return await kdf.deriveKeyBytes(params);
  }

  /**
   * Generates a hash digest of the provided data.
   *
   * @remarks
   * A digest is the output of the hash function. It's a fixed-size string of bytes that uniquely
   * represents the data input into the hash function. The digest is often used for data integrity
   * checks, as any alteration in the input data results in a significantly different digest.
   *
   * It takes the algorithm identifier of the hash function and data to digest as input and returns
   * the digest of the data.
   *
   * @example
   * ```ts
   * const cryptoApi = new AgentCryptoApi();
   * const data = new Uint8Array([...]);
   * const digest = await cryptoApi.digest({ algorithm: 'SHA-256', data });
   * ```
   *
   * @param params - The parameters for the digest operation.
   * @param params.algorithm - The name of hash function to use.
   * @param params.data - The data to digest.
   *
   * @returns A Promise which will be fulfilled with the hash digest.
   */
  public async digest({ algorithm, data }:
    CryptoApiDigestParams
  ): Promise<Uint8Array> {
    const hasher = this._algorithms.getAlgorithm<Hasher<CryptoApiDigestParams>>(algorithm);

    return await hasher.digest({ algorithm, data });
  }

  public async encrypt(params: CryptoApiCipherParams): Promise<Uint8Array> {
    const cipher = this._algorithms.resolveAlgorithm<Cipher<CipherParams, CipherParams>>({ key: params.key });

    return await cipher.encrypt(params);
  }

  public async generateKey(params: CryptoApiGenerateKeyParams): Promise<Jwk> {
    const keyGenerator = this._algorithms.resolveAlgorithm<
      AsymmetricKeyGenerator<CryptoApiGenerateKeyParams, Jwk, GetPublicKeyParams>
    >({ algorithm: params.algorithm });

    const privateKey = await keyGenerator.generateKey({ algorithm: params.algorithm });

    // If the key ID is undefined, set it to the JWK thumbprint.
    privateKey.kid ??= await computeJwkThumbprint({ jwk: privateKey });

    return privateKey;
  }

  public async getPublicKey({ key }:
    GetPublicKeyParams
  ): Promise<Jwk> {
    const keyGenerator = this._algorithms.resolveAlgorithm<
      AsymmetricKeyGenerator<CryptoApiGenerateKeyParams, Jwk, GetPublicKeyParams>
    >({ key });

    return await keyGenerator.getPublicKey({ key });
  }

  public async privateKeyToBytes({ privateKey }: { privateKey: Jwk; }): Promise<Uint8Array> {
    const keyConverter = this._algorithms.resolveAlgorithm<KeyConverter<CryptoApiBytesToPrivateKeyParams, PrivateKeyToBytesParams>>({
      key: privateKey,
    });

    return await keyConverter.privateKeyToBytes({ privateKey });
  }

  public async publicKeyToBytes({ publicKey }: { publicKey: Jwk; }): Promise<Uint8Array> {
    const keyConverter = this._algorithms.resolveAlgorithm<AsymmetricKeyConverter<CryptoApiBytesToPublicKeyParams, PublicKeyToBytesParams>>({
      key: publicKey,
    });

    return await keyConverter.publicKeyToBytes({ publicKey });
  }

  public async sign({ key, data }:
    SignParams
  ): Promise<Uint8Array> {
    const signer = this._algorithms.resolveAlgorithm<Signer<SignParams, VerifyParams>>({ key });

    return signer.sign({ data, key });
  }

  public async unwrapKey(params: UnwrapKeyParams): Promise<Jwk> {
    const keyWrapper = this._algorithms.resolveAlgorithm<KeyWrapper<WrapKeyParams, UnwrapKeyParams>>({
      key: params.decryptionKey,
    });

    return await keyWrapper.unwrapKey(params);
  }

  public async verify({ key, signature, data }:
    VerifyParams
  ): Promise<boolean> {
    const signer = this._algorithms.resolveAlgorithm<Signer<SignParams, VerifyParams>>({ key });

    return signer.verify({ key, signature, data });
  }

  public async wrapKey(params: WrapKeyParams): Promise<Uint8Array> {
    const keyWrapper = this._algorithms.resolveAlgorithm<KeyWrapper<WrapKeyParams, UnwrapKeyParams>>({
      key: params.encryptionKey,
    });

    return await keyWrapper.wrapKey(params);
  }
}