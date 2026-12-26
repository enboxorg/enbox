import type { CryptoAlgorithm, Jwk } from '@enbox/crypto';

import {
  AesGcmAlgorithm,
  AesKwAlgorithm,
  CryptoError,
  CryptoErrorCode,
  EcdsaAlgorithm,
  EdDsaAlgorithm,
  X25519Algorithm,
} from '@enbox/crypto';

type CryptoAlgorithmConstructor = new () => CryptoAlgorithm;

type CryptoAlgorithmDefinition = {
  readonly implementation: CryptoAlgorithmConstructor;
  readonly names: readonly string[];
};

/**
 * Core key and cipher algorithm definitions shared by `AgentCryptoApi` and `LocalKeyManager`.
 */
export const CORE_CRYPTO_ALGORITHMS = {
  'AES-GCM': {
    implementation : AesGcmAlgorithm,
    names          : ['A128GCM', 'A192GCM', 'A256GCM'],
    operations     : ['bytesToPrivateKey', 'decrypt', 'encrypt', 'generateKey'],
  },
  'AES-KW': {
    implementation : AesKwAlgorithm,
    names          : ['A128KW', 'A192KW', 'A256KW'],
    operations     : ['bytesToPrivateKey', 'generateKey', 'privateKeyToBytes', 'wrapKey', 'unwrapKey'],
  },
  'Ed25519': {
    implementation : EdDsaAlgorithm,
    names          : ['Ed25519'],
    operations     : ['bytesToPrivateKey', 'bytesToPublicKey', 'generateKey', 'sign', 'verify'],
  },
  'secp256k1': {
    implementation : EcdsaAlgorithm,
    names          : ['ES256K', 'secp256k1'],
    operations     : ['bytesToPrivateKey', 'bytesToPublicKey', 'generateKey', 'sign', 'verify'],
  },
  'secp256r1': {
    implementation : EcdsaAlgorithm,
    names          : ['ES256', 'secp256r1'],
    operations     : ['bytesToPrivateKey', 'bytesToPublicKey', 'generateKey', 'sign', 'verify'],
  },
  'X25519': {
    implementation : X25519Algorithm,
    names          : ['X25519'],
    operations     : ['bytesToPrivateKey', 'generateKey'],
  },
} as const;

type AlgorithmLookupInput = {
  algorithm?: string;
  key?: Pick<Jwk, 'alg' | 'crv'>;
};

/**
 * Resolves algorithm identifiers and JWK metadata to cached `@enbox/crypto` algorithm instances.
 */
export class CryptoAlgorithmRegistry<
  TAlgorithms extends Record<string, CryptoAlgorithmDefinition>
> {
  private readonly _algorithms: TAlgorithms;
  private readonly _instances = new Map<CryptoAlgorithmConstructor, CryptoAlgorithm>();

  public constructor(algorithms: TAlgorithms) {
    this._algorithms = algorithms;
  }

  /**
   * Retrieves a cached algorithm implementation instance by canonical algorithm key.
   */
  public getAlgorithm<TInstance = CryptoAlgorithm>(
    algorithm: keyof TAlgorithms & string,
  ): TInstance {
    const AlgorithmImplementation = this._algorithms[algorithm]?.implementation;
    if (!AlgorithmImplementation) {
      throw new CryptoError(CryptoErrorCode.AlgorithmNotSupported, `Algorithm not supported: ${algorithm}`);
    }

    let instance = this._instances.get(AlgorithmImplementation);
    if (!instance) {
      instance = new AlgorithmImplementation();
      this._instances.set(AlgorithmImplementation, instance);
    }

    return instance as TInstance;
  }

  /**
   * Resolves a canonical algorithm key from an explicit algorithm identifier or JWK `alg`/`crv`.
   */
  public getAlgorithmName({ algorithm, key }: AlgorithmLookupInput): keyof TAlgorithms & string {
    const algProperty = key?.alg ?? algorithm;
    const crvProperty = key?.crv;

    for (const algorithmIdentifier of Object.keys(this._algorithms) as (keyof TAlgorithms & string)[]) {
      const algorithmNames = this._algorithms[algorithmIdentifier].names;
      if ((algProperty && algorithmNames.includes(algProperty)) || (crvProperty && algorithmNames.includes(crvProperty))) {
        return algorithmIdentifier;
      }
    }

    throw new CryptoError(
      CryptoErrorCode.AlgorithmNotSupported,
      `Algorithm not supported based on provided input: alg=${algProperty}, crv=${crvProperty}. ` +
      'Please check the documentation for the list of supported algorithms.'
    );
  }

  /**
   * Resolves an algorithm identifier or JWK directly to its cached implementation instance.
   */
  public resolveAlgorithm<TInstance>(input: AlgorithmLookupInput): TInstance {
    return this.getAlgorithm<TInstance>(this.getAlgorithmName(input));
  }
}
