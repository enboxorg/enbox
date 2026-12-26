import type {
  AesGcmParams,
  AsymmetricKeyGenerator,
  Cipher,
  CipherParams,
  GetPublicKeyParams,
  Jwk,
  KeyGenerator,
  KmsCipherParams,
  KmsDigestParams,
  KmsExportKeyParams,
  KmsGenerateKeyParams,
  KmsGetKeyUriParams,
  KmsGetPublicKeyParams,
  KmsImportKeyParams,
  KmsSignParams,
  KmsVerifyParams,
  PublicKeyJwk,
  Signer,
  SignParams,
  VerifyParams } from '@enbox/crypto';

import {
  computeJwkThumbprint,
  CryptoUtils,
  EcdsaAlgorithm,
  isPrivateJwk,
  KEY_URI_PREFIX_JWK,
  X25519,
} from '@enbox/crypto';

import type { PrivateKeyJwk } from '@enbox/dwn-sdk-js';

import { Encoder, Encryption, HdKey, KeyAgreementAlgorithm, KeyDerivationScheme } from '@enbox/dwn-sdk-js';

import type { AgentDataStore } from './store-data.js';
import type { AgentKeyManager } from './types/key-manager.js';
import type { EnboxPlatformAgent } from './types/agent.js';

import { InMemoryKeyStore } from './store-key.js';
import { CORE_CRYPTO_ALGORITHMS, CryptoAlgorithmRegistry } from './crypto-algorithm-registry.js';

const supportedAlgorithms = {
  ...CORE_CRYPTO_ALGORITHMS,
  'secp256r1': {
    implementation : EcdsaAlgorithm,
    names          : ['ES256', 'secp256r1', 'P-256'] as const,
  },
} as const;

/* Helper type for supported key generator algorithms. */
type SupportedKeyGeneratorAlgorithm =
  | 'Ed25519' // Edwards Curve Digital Signature Algorithm (EdDSA)
  | 'secp256k1' | 'ES256K' | 'secp256r1' | 'ES256' // Elliptic Curve Digital Signature Algorithm (ECDSA)
  | 'X25519' // Elliptic Curve Diffie-Hellman key agreement (ECDH)
  | 'A128GCM' | 'A192GCM' | 'A256GCM' // AES GCM with a 128-bit, 192-bit, or 256-bit key
  | 'A128KW' | 'A192KW' | 'A256KW'; // AES Key Wrap with a 128-bit, 192-bit, or 256-bit key

/**
 * The `LocalKmsParams` interface specifies the parameters for initializing an instance of
 * {@link LocalKeyManager}. It allows the optional inclusion of a {@link AgentDataStore} instance
 * for key management. If not provided, a default {@link InMemoryKeyStore} instance will be used for
 * storing keys. Note that the {@link InMemoryKeyStore} is not persistent and will be cleared when
 * the application exits.
 */
export type LocalKmsParams = {
  agent?: EnboxPlatformAgent;

  /**
   * An optional property to specify a custom {@link AgentDataStore} instance for key management. If
   * not provided, {@link LocalKeyManager} uses a default {@link InMemoryKeyStore} instance. This
   * store is responsible for managing cryptographic keys, allowing them to be retrieved, stored,
   * and managed during cryptographic operations.
   */
  keyStore?: AgentDataStore<Jwk>;
};

/**
 * The `LocalKmsGenerateKeyParams` interface defines the algorithm-specific parameters that
 * should be passed into the {@link LocalKeyManager.generateKey | `LocalKeyManager.generateKey()`}
 * method when generating a key in the local KMS.
 */
export interface LocalKmsGenerateKeyParams extends KmsGenerateKeyParams {
  /**
   * A string defining the type of key to generate.
   */
  algorithm: SupportedKeyGeneratorAlgorithm
}

export class LocalKeyManager implements AgentKeyManager {
  /**
   * Holds the instance of a `EnboxPlatformAgent` that represents the current execution context for
   * the `LocalKeyManager`. This agent is used to interact with other Enbox agent components. It's
   * vital to ensure this instance is set to correctly contextualize operations within the broader
   * Enbox Agent framework.
   */
  private _agent?: EnboxPlatformAgent;

  private readonly _algorithms = new CryptoAlgorithmRegistry(supportedAlgorithms);

  /**
   * The `_keyStore` private variable in `LocalKeyManager` is a {@link AgentDataStore} instance used
   * for storing and managing cryptographic keys. It allows the `LocalKeyManager` class to save,
   * retrieve, and handle keys efficiently within the local Key Management System (KMS) context.
   * This variable can be configured to use different storage backends, like in-memory storage or
   * persistent storage, providing flexibility in key management according to the application's
   * requirements.
   */
  private readonly _keyStore: AgentDataStore<Jwk>;

  constructor({ agent, keyStore }: LocalKmsParams = {}) {
    this._agent = agent;

    this._keyStore = keyStore ?? new InMemoryKeyStore();
  }

  /**
   * Retrieves the `EnboxPlatformAgent` execution context.
   *
   * @returns The `EnboxPlatformAgent` instance that represents the current execution context.
   * @throws Will throw an error if the `agent` instance property is undefined.
   */
  get agent(): EnboxPlatformAgent {
    if (this._agent === undefined) {
      throw new Error('LocalKeyManager: Unable to determine agent execution context.');
    }

    return this._agent;
  }

  set agent(agent: EnboxPlatformAgent) {
    this._agent = agent;
  }

  public async decrypt({ keyUri, ...params }:
    KmsCipherParams & AesGcmParams
  ): Promise<Uint8Array> {
    const privateKey = await this.getPrivateKey({ keyUri });
    const cipher = this._algorithms.resolveAlgorithm<Cipher<CipherParams, CipherParams>>({ key: privateKey });

    return await cipher.decrypt({ key: privateKey, ...params });
  }

  digest(_params: KmsDigestParams): Promise<Uint8Array> {
    throw new Error('Method not implemented.');
  }

  public async encrypt({ keyUri, ...params }:
    KmsCipherParams & AesGcmParams
  ): Promise<Uint8Array> {
    const privateKey = await this.getPrivateKey({ keyUri });
    const cipher = this._algorithms.resolveAlgorithm<Cipher<CipherParams, CipherParams>>({ key: privateKey });

    return await cipher.encrypt({ key: privateKey, ...params });
  }

  /**
   * Exports a private key identified by the provided key URI from the local KMS.
   *
   * @remarks
   * This method retrieves the key from the key store and returns it. It is primarily used
   * for extracting keys for backup or transfer purposes.
   *
   * @example
   * ```ts
   * const keyManager = new LocalKeyManager();
   * const keyUri = await keyManager.generateKey({ algorithm: 'Ed25519' });
   * const privateKey = await keyManager.exportKey({ keyUri });
   * ```
   *
   * @param params - Parameters for exporting the key.
   * @param params.keyUri - The key URI identifying the key to export.
   *
   * @returns A Promise resolving to the JWK representation of the exported key.
   */
  public async exportKey({ keyUri }:
    KmsExportKeyParams
  ): Promise<Jwk> {
    // Get the private key from the key store.
    const privateKey = await this.getPrivateKey({ keyUri });

    return privateKey;
  }

  /**
   * Generates a new cryptographic key in the local KMS with the specified algorithm and returns a
   * unique key URI which can be used to reference the key in subsequent operations.
   *
   * @example
   * ```ts
   * const keyManager = new LocalKeyManager();
   * const keyUri = await keyManager.generateKey({ algorithm: 'Ed25519' });
   * console.log(keyUri); // Outputs the key URI
   * ```
   *
   * @param params - The parameters for key generation.
   * @param params.algorithm - The algorithm to use for key generation, defined in `SupportedAlgorithm`.
   *
   * @returns A Promise that resolves to the key URI, a unique identifier for the generated key.
   */
  public async generateKey({ algorithm: algorithmIdentifier }:
    LocalKmsGenerateKeyParams
  ): Promise<string> {
    const keyGenerator = this._algorithms.resolveAlgorithm<KeyGenerator<LocalKmsGenerateKeyParams, Jwk>>({
      algorithm: algorithmIdentifier,
    });

    const privateKey = await keyGenerator.generateKey({ algorithm: algorithmIdentifier });

    // If the key ID is undefined, set it to the JWK thumbprint.
    privateKey.kid ??= await computeJwkThumbprint({ jwk: privateKey });

    // Compute the key URI for the key.
    const keyUri = await this.getKeyUri({ key: privateKey });

    // Store the key in the key store.
    await this._keyStore.set({
      id                : keyUri,
      data              : privateKey,
      agent             : this.agent,
      preventDuplicates : false,
      useCache          : true
    });

    return keyUri;
  }

  /**
   * Computes the Key URI for a given public JWK (JSON Web Key).
   *
   * @remarks
   * This method generates a {@link https://datatracker.ietf.org/doc/html/rfc3986 | URI}
   * (Uniform Resource Identifier) for the given JWK, which uniquely identifies the key across all
   * `CryptoApi` implementations. The key URI is constructed by appending the
   * {@link https://datatracker.ietf.org/doc/html/rfc7638 | JWK thumbprint} to the prefix
   * `urn:jwk:`. The JWK thumbprint is deterministically computed from the JWK and is consistent
   * regardless of property order or optional property inclusion in the JWK. This ensures that the
   * same key material represented as a JWK will always yield the same thumbprint, and therefore,
   * the same key URI.
   *
   * @example
   * ```ts
   * const keyManager = new LocalKeyManager();
   * const keyUri = await keyManager.generateKey({ algorithm: 'Ed25519' });
   * const publicKey = await keyManager.getPublicKey({ keyUri });
   * const keyUriFromPublicKey = await keyManager.getKeyUri({ key: publicKey });
   * console.log(keyUri === keyUriFromPublicKey); // Outputs `true`
   * ```
   *
   * @param params - The parameters for getting the key URI.
   * @param params.key - The JWK for which to compute the key URI.
   *
   * @returns A Promise that resolves to the key URI as a string.
   */
  public async getKeyUri({ key }:
    KmsGetKeyUriParams
  ): Promise<string> {
    // Compute the JWK thumbprint.
    const jwkThumbprint = await computeJwkThumbprint({ jwk: key });

    // Construct the key URI by appending the JWK thumbprint to the key URI prefix.
    const keyUri = `${KEY_URI_PREFIX_JWK}${jwkThumbprint}`;

    return keyUri;
  }

  /**
   * Retrieves the public key associated with a previously generated private key, identified by
   * the provided key URI.
   *
   * @example
   * ```ts
   * const keyManager = new LocalKeyManager();
   * const keyUri = await keyManager.generateKey({ algorithm: 'Ed25519' });
   * const publicKey = await keyManager.getPublicKey({ keyUri });
   * ```
   *
   * @param params - The parameters for retrieving the public key.
   * @param params.keyUri - The key URI of the private key to retrieve the public key for.
   *
   * @returns A Promise that resolves to the public key in JWK format.
   */
  public async getPublicKey({ keyUri }:
    KmsGetPublicKeyParams
  ): Promise<Jwk> {
    const privateKey = await this.getPrivateKey({ keyUri });
    const keyGenerator = this._algorithms.resolveAlgorithm<
      AsymmetricKeyGenerator<LocalKmsGenerateKeyParams, Jwk, GetPublicKeyParams>
    >({ key: privateKey });

    return await keyGenerator.getPublicKey({ key: privateKey });
  }

  /**
   * Derives an HD child public key from a stored private key using HKDF-SHA256.
   * The private key stays within the KMS — only the public key is returned.
   */
  public async derivePublicKey({ keyUri, derivationPath }: {
    keyUri: string;
    derivationPath: string[];
  }): Promise<PublicKeyJwk> {
    // Get stored X25519 private key as bytes
    const privateKeyBytes = await this.getX25519PrivateKeyBytes({ keyUri });

    // Run HKDF derivation through each path segment
    const derivedPrivateKeyBytes = await HdKey.derivePrivateKeyBytes(
      privateKeyBytes,
      derivationPath
    );

    // Convert derived bytes to X25519 JWK and compute public key
    const derivedPrivateKeyJwk = await X25519.bytesToPrivateKey({ privateKeyBytes: derivedPrivateKeyBytes });
    return await X25519.getPublicKey({ key: derivedPrivateKeyJwk }) as PublicKeyJwk;
  }

  /**
   * Unwraps a DWN content-encryption key using a derived X25519 private key.
   * Performs X25519 key agreement with the ephemeral public key, derives the KEK via
   * HKDF-SHA256, and unwraps the CEK with AES-256 Key Unwrap.
   */
  public async unwrapContentKey({
    keyUri,
    derivationPath,
    encryptedKey,
    ephemeralPublicKey,
  }: {
    keyUri: string;
    derivationPath: string[];
    encryptedKey: Uint8Array;
    ephemeralPublicKey: PublicKeyJwk;
  }): Promise<Uint8Array> {
    // Get stored X25519 private key as bytes
    const privateKeyBytes = await this.getX25519PrivateKeyBytes({ keyUri });

    // Run HKDF derivation through each path segment to get leaf private key
    const leafPrivateKeyBytes = await HdKey.derivePrivateKeyBytes(
      privateKeyBytes,
      derivationPath
    );

    // Convert leaf bytes to X25519 JWK for unwrap
    const leafPrivateKeyJwk = await X25519.bytesToPrivateKey({ privateKeyBytes: leafPrivateKeyBytes });
    const leafPublicKeyJwk = await X25519.getPublicKey({ key: leafPrivateKeyJwk }) as PublicKeyJwk;
    const keyId = await Encryption.getKeyId(leafPublicKeyJwk);

    return Encryption.unwrapKey(leafPrivateKeyJwk as PrivateKeyJwk, {
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : KeyDerivationScheme.ModulePath,
      encryptedKey     : Encoder.bytesToBase64Url(encryptedKey),
      ephemeralPublicKey,
      keyId,
    });
  }

  /**
   * Derives an HD child private key bytes from a stored private key.
   * Unlike derivePublicKey(), this returns the derived private key bytes.
   * Used for scoped decryption-key delivery.
   */
  public async derivePrivateKeyBytes({ keyUri, derivationPath }: {
    keyUri: string;
    derivationPath: string[];
  }): Promise<Uint8Array> {
    // Get stored X25519 private key as bytes
    const privateKeyBytes = await this.getX25519PrivateKeyBytes({ keyUri });

    // Run HKDF derivation through each path segment, return raw bytes
    return HdKey.derivePrivateKeyBytes(
      privateKeyBytes,
      derivationPath
    );
  }

  /**
   * Imports a private key into the local KMS.
   *
   * @remarks
   * This method stores the provided JWK in the key store, making it available for subsequent
   * cryptographic operations. It is particularly useful for initializing the KMS with pre-existing
   * keys or for restoring keys from backups.
   *
   * The key URI is derived from the JWK thumbprint. A supplied `kid` is preserved as metadata;
   * if omitted, it is set to the thumbprint.
   *
   * @example
   * ```ts
   * const keyManager = new LocalKeyManager();
   * const privateKey = { ... } // A private key in JWK format
   * const keyUri = await keyManager.importKey({ key: privateKey });
   * ```
   *
   * @param params - Parameters for importing the key.
   * @param params.key - The private key to import to in JWK format.
   *
   * @returns A Promise resolving to the key URI, uniquely identifying the imported key.
   */
  public async importKey({ key }:
    KmsImportKeyParams
  ): Promise<string> {
    await CryptoUtils.validateKeyImport(key, (candidate: Jwk): string => this._algorithms.getAlgorithmName({ key: candidate }));

    // Make a deep copy of the key to avoid mutating the original.
    const privateKey = structuredClone(key);

    // If the key ID is undefined, set it to the JWK thumbprint.
    privateKey.kid ??= await computeJwkThumbprint({ jwk: privateKey });

    // Compute the key URI for the key.
    const keyUri = await this.getKeyUri({ key: privateKey });

    // Store the key in the key store.
    await this._keyStore.set({
      id                : keyUri,
      data              : privateKey,
      agent             : this.agent,
      preventDuplicates : true,
      useCache          : true
    });

    return keyUri;
  }

  /**
   * Signs the provided data using the private key identified by the provided key URI.
   *
   * @remarks
   * This method uses the signature algorithm determined by the `alg` and/or `crv` properties of the
   * private key identified by the provided key URI to sign the provided data. The signature can
   * later be verified by parties with access to the corresponding public key, ensuring that the
   * data has not been tampered with and was indeed signed by the holder of the private key.
   *
   * @example
   * ```ts
   * const keyManager = new LocalKeyManager();
   * const keyUri = await keyManager.generateKey({ algorithm: 'Ed25519' });
   * const data = new TextEncoder().encode('Message to sign');
   * const signature = await keyManager.sign({ keyUri, data });
   * ```
   *
   * @param params - The parameters for the signing operation.
   * @param params.keyUri - The key URI of the private key to use for signing.
   * @param params.data - The data to sign.
   *
   * @returns A Promise resolving to the digital signature as a `Uint8Array`.
   */
  public async sign({ keyUri, data }:
    KmsSignParams
  ): Promise<Uint8Array> {
    const privateKey = await this.getPrivateKey({ keyUri });
    const signer = this._algorithms.resolveAlgorithm<Signer<SignParams, VerifyParams>>({ key: privateKey });

    return signer.sign({ data, key: privateKey });
  }

  /**
   * Verifies a digital signature associated the provided data using the provided key.
   *
   * @remarks
   * This method uses the signature algorithm determined by the `alg` and/or `crv` properties of the
   * provided key to check the validity of a digital signature against the original data. It
   * confirms whether the signature was created by the holder of the corresponding private key and
   * that the data has not been tampered with.
   *
   * @example
   * ```ts
   * const keyManager = new LocalKeyManager();
   * const keyUri = await keyManager.generateKey({ algorithm: 'Ed25519' });
   * const data = new TextEncoder().encode('Message to sign');
   * const signature = await keyManager.sign({ keyUri, data });
   * const isSignatureValid = await keyManager.verify({ keyUri, data, signature });
   * ```
   *
   * @param params - The parameters for the verification operation.
   * @param params.key - The key to use for verification.
   * @param params.signature - The signature to verify.
   * @param params.data - The data to verify.
   *
   * @returns A Promise resolving to a boolean indicating whether the signature is valid.
   */
  public async verify({ key, signature, data }:
    KmsVerifyParams
  ): Promise<boolean> {
    const signer = this._algorithms.resolveAlgorithm<Signer<SignParams, VerifyParams>>({ key });

    return signer.verify({ key, signature, data });
  }

  public async deleteKey({ keyUri }:{ keyUri: string }): Promise<void> {
    // Get the private key from the key store.
    const jwk = await this._keyStore.get({ id: keyUri, agent: this.agent, useCache: true });
    if (!jwk) {
      throw new Error(`Key not found: ${keyUri}`);
    }

    await this._keyStore.delete({ id: keyUri, agent: this.agent });
  }

  /**
   * Helper method to retrieve an X25519 private key and convert it to bytes.
   * Used by HD key derivation methods to avoid code duplication.
   *
   * @param keyUri - The key URI identifying the X25519 private key
   * @returns The private key as raw bytes
   * @throws Error if the key is not found or is not an X25519 key
   */
  private async getX25519PrivateKeyBytes({ keyUri }: {
    keyUri: string;
  }): Promise<Uint8Array> {
    const privateKeyJwk = await this.getPrivateKey({ keyUri }) as PrivateKeyJwk;
    return X25519.privateKeyToBytes({ privateKey: privateKeyJwk });
  }

  /**
   * Retrieves a private key from the key store based on the provided key URI.
   *
   * @example
   * ```ts
   * const privateKey = this.getPrivateKey({ keyUri: 'urn:jwk:...' });
   * ```
   *
   * @param params - Parameters for retrieving the private key.
   * @param params.keyUri - The key URI identifying the private key to retrieve.
   *
   * @returns A Promise resolving to the JWK representation of the private key.
   *
   * @throws Error if the key is not found in the key store.
   */
  private async getPrivateKey({ keyUri }: {
    keyUri: string;
  }): Promise<Jwk> {
    // First, check the agent DID's own key manager. The agent DID's private keys
    // (from the vault) are held in-memory by BearerDid.keyManager and are NOT
    // stored in the DwnKeyStore. Checking here FIRST is critical when the
    // DwnKeyStore is encrypted: the encryption/decryption key is derived from the
    // agent DID's X25519 key, so looking up that key via the DwnKeyStore would
    // cause infinite recursion (decrypt → getPrivateKey → DwnKeyStore.get → decrypt…).
    try {
      // The base `KeyManager` interface doesn't declare `exportKey` — only
      // some implementations support raw-key export. Narrowly-typed probe
      // (no `any`) so the call below uses the structurally correct type.
      type ExportableKeyManager = { exportKey: (params: { keyUri: string }) => Promise<unknown> };
      const agentKeyManager = this.agent?.agentDid?.keyManager as Partial<ExportableKeyManager> | undefined;
      if (agentKeyManager && typeof agentKeyManager.exportKey === 'function') {
        const agentKey = await agentKeyManager.exportKey({ keyUri });
        if (agentKey && isPrivateJwk(agentKey)) {
          return agentKey;
        }
      }
    } catch {
      // agentDid getter may throw if uninitialized, or the key may not be in the
      // agent DID's key manager — either way, continue to key store lookup.
    }

    // Get the private key from the key store.
    const privateKey = await this._keyStore.get({ id: keyUri, agent: this.agent, useCache: true });

    if (!privateKey) {
      throw new Error(`Key not found: ${keyUri}`);
    }

    return privateKey;
  }
}
