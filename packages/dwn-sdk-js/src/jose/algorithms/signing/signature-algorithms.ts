import type { SignatureEntry } from '../../../types/jws-types.js';
import type { Jwk, JwkParamsEcPublic, JwkParamsOkpPublic } from '@enbox/crypto';
import type { PrivateKeyJwk, PublicKeyJwk, SignatureAlgorithm } from '../../../types/jose-types.js';

import { Encoder } from '../../../utils/encoder.js';
import {
  Ed25519 as CryptoEd25519,
  Secp256k1 as CryptoSecp256k1,
  Secp256r1 as CryptoSecp256r1,
} from '@enbox/crypto';
import { DwnError, DwnErrorCode } from '../../../core/dwn-error.js';

/**
 * Curves supported by the DWN for signing and verification.
 */
export type SupportedCurve = 'Ed25519' | 'secp256k1' | 'P-256';

/**
 * JWS signature algorithms supported by the DWN.
 */
export type SupportedSignatureAlgorithm = 'EdDSA' | 'ES256K' | 'ES256';

/**
 * Strict mapping from supported curve (`crv`) to required JWS protected-header algorithm (`alg`).
 */
export const curveToSignatureAlgorithm: Record<SupportedCurve, SupportedSignatureAlgorithm> = {
  'Ed25519'   : 'EdDSA',
  'secp256k1' : 'ES256K',
  'P-256'     : 'ES256',
};

/**
 * Supported JWS protected-header `alg` values.
 */
export const supportedSignatureAlgorithms: ReadonlySet<string> = new Set<string>(
  Object.values(curveToSignatureAlgorithm),
);

type CryptoSigningPrimitive = {
  generateKey(): Promise<Jwk>;
  getPublicKey(params: { key: Jwk }): Promise<Jwk>;
  bytesToPublicKey(params: { publicKeyBytes: Uint8Array }): Promise<Jwk>;
  sign(params: { data: Uint8Array; key: Jwk }): Promise<Uint8Array>;
  verify(params: { data: Uint8Array; signature: Uint8Array; key: Jwk }): Promise<boolean>;
};

type SignatureAlgorithmAdapterOptions = {
  primitive: CryptoSigningPrimitive;
  alg: SupportedSignatureAlgorithm;
  validateKey: (jwk: PrivateKeyJwk | PublicKeyJwk) => void;
  validatePublicKeyBytes?: (publicKeyBytes: Uint8Array) => void;
  normalizeSignature?: (signature: Uint8Array) => Promise<Uint8Array | undefined>;
};

function normalizeJwk<T extends Jwk>(jwk: Jwk, alg: SupportedSignatureAlgorithm): T {
  const { kid: _kid, ...rest } = jwk;
  return { alg, ...rest } as T;
}

function validateEd25519Key(jwk: PrivateKeyJwk | PublicKeyJwk): void {
  if (jwk.kty !== 'OKP' || (jwk as JwkParamsOkpPublic).crv !== 'Ed25519') {
    throw new DwnError(DwnErrorCode.Ed25519InvalidJwk, 'invalid jwk. kty MUST be OKP. crv MUST be Ed25519');
  }
}

function validateSecp256k1Key(jwk: PrivateKeyJwk | PublicKeyJwk): void {
  if (jwk.kty !== 'EC' || (jwk as JwkParamsEcPublic).crv !== 'secp256k1') {
    throw new DwnError(
      DwnErrorCode.Secp256k1KeyNotValid,
      'Invalid SECP256K1 JWK: `kty` MUST be `EC`. `crv` MUST be `secp256k1`',
    );
  }
}

function validateSecp256r1Key(jwk: PrivateKeyJwk | PublicKeyJwk): void {
  if (jwk.kty !== 'EC' || (jwk as JwkParamsEcPublic).crv !== 'P-256') {
    throw new DwnError(
      DwnErrorCode.Secp256r1KeyNotValid,
      'Invalid SECP256R1 JWK: `kty` MUST be `EC`. `crv` MUST be `P-256`',
    );
  }
}

function validateEcPublicKeyBytes(
  publicKeyBytes: Uint8Array,
  errorCode: DwnErrorCode.Secp256k1KeyNotValid | DwnErrorCode.Secp256r1KeyNotValid,
  curveLabel: 'SECP256K1' | 'SECP256R1',
): void {
  if (publicKeyBytes.byteLength !== 33 && publicKeyBytes.byteLength !== 65) {
    throw new DwnError(
      errorCode,
      `Invalid ${curveLabel} public key length: expected 33 (compressed) or 65 (uncompressed) bytes, got ${publicKeyBytes.byteLength}`,
    );
  }
}

async function normalizeSecp256r1Signature(signature: Uint8Array): Promise<Uint8Array | undefined> {
  if (signature.length === 64) {
    return signature;
  }

  try {
    return await CryptoSecp256r1.convertDerToCompactSignature({ derSignature: signature });
  } catch {
    return undefined;
  }
}

function createSignatureAlgorithm(options: SignatureAlgorithmAdapterOptions): SignatureAlgorithm {
  const { primitive, alg, validateKey, validatePublicKeyBytes, normalizeSignature } = options;

  return {
    sign: async (content: Uint8Array, privateJwk: PrivateKeyJwk): Promise<Uint8Array> => {
      validateKey(privateJwk);
      return primitive.sign({ data: content, key: privateJwk });
    },

    verify: async (content: Uint8Array, signature: Uint8Array, publicJwk: PublicKeyJwk): Promise<boolean> => {
      validateKey(publicJwk);
      const verificationSignature = normalizeSignature === undefined
        ? signature
        : await normalizeSignature(signature);
      if (verificationSignature === undefined) {
        return false;
      }

      return primitive.verify({ data: content, signature: verificationSignature, key: publicJwk });
    },

    generateKeyPair: async (): Promise<{ publicJwk: PublicKeyJwk; privateJwk: PrivateKeyJwk }> => {
      const rawPrivateKey = await primitive.generateKey();
      const rawPublicKey = await primitive.getPublicKey({ key: rawPrivateKey });
      return {
        publicJwk  : normalizeJwk<PublicKeyJwk>(rawPublicKey, alg),
        privateJwk : normalizeJwk<PrivateKeyJwk>(rawPrivateKey, alg),
      };
    },

    publicKeyToJwk: async (publicKeyBytes: Uint8Array): Promise<PublicKeyJwk> => {
      validatePublicKeyBytes?.(publicKeyBytes);
      const rawPublicKey = await primitive.bytesToPublicKey({ publicKeyBytes });
      return normalizeJwk<PublicKeyJwk>(rawPublicKey, alg);
    },
  };
}

// the key should be the appropriate `crv` value
export const signatureAlgorithms: Record<SupportedCurve, SignatureAlgorithm> = {
  'Ed25519': createSignatureAlgorithm({
    primitive   : CryptoEd25519,
    alg         : 'EdDSA',
    validateKey : validateEd25519Key,
  }),
  'secp256k1': createSignatureAlgorithm({
    primitive              : CryptoSecp256k1,
    alg                    : 'ES256K',
    validateKey            : validateSecp256k1Key,
    validatePublicKeyBytes : (publicKeyBytes: Uint8Array): void =>
      validateEcPublicKeyBytes(publicKeyBytes, DwnErrorCode.Secp256k1KeyNotValid, 'SECP256K1'),
  }),
  'P-256': createSignatureAlgorithm({
    primitive              : CryptoSecp256r1,
    alg                    : 'ES256',
    validateKey            : validateSecp256r1Key,
    validatePublicKeyBytes : (publicKeyBytes: Uint8Array): void =>
      validateEcPublicKeyBytes(publicKeyBytes, DwnErrorCode.Secp256r1KeyNotValid, 'SECP256R1'),
    normalizeSignature: normalizeSecp256r1Signature,
  }),
};

/**
 * Verifies a JWS signature entry against a public JWK using an already-decoded protected header `alg`.
 * Enforces strict `alg`↔`crv` matching.
 */
export async function verifyJwsSignature(
  base64UrlPayload: string,
  signatureEntry: SignatureEntry,
  jwkPublic: PublicKeyJwk,
  alg: unknown,
): Promise<boolean> {
  const crv = 'crv' in jwkPublic && typeof jwkPublic.crv === 'string' ? jwkPublic.crv : undefined;
  if (crv === undefined || !Object.hasOwn(signatureAlgorithms, crv)) {
    throw new DwnError(
      DwnErrorCode.JwsVerifySignatureUnsupportedCrv,
      `unsupported crv. crv must be one of ${Object.keys(signatureAlgorithms)}`,
    );
  }

  const supportedCurve = crv as SupportedCurve;
  const expectedAlg = curveToSignatureAlgorithm[supportedCurve];

  if (alg !== expectedAlg) {
    throw new DwnError(
      DwnErrorCode.JwsVerifySignatureAlgMismatch,
      `protected header 'alg' '${String(alg)}' does not match public key curve '${supportedCurve}' (expected '${expectedAlg}')`,
    );
  }

  const payload = Encoder.stringToBytes(`${signatureEntry.protected}.${base64UrlPayload}`);
  const signatureBytes = Encoder.base64UrlToBytes(signatureEntry.signature);

  return await signatureAlgorithms[supportedCurve].verify(payload, signatureBytes, jwkPublic);
}
