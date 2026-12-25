import type { SignatureEntry } from '../../../types/jws-types.js';
import type { PublicKeyJwk, SignatureAlgorithm } from '../../../types/jose-types.js';

import { ed25519 } from './ed25519.js';
import { Encoder } from '../../../utils/encoder.js';
import { Secp256k1 } from '../../../utils/secp256k1.js';
import { Secp256r1 } from '../../../utils/secp256r1.js';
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

// the key should be the appropriate `crv` value
export const signatureAlgorithms: Record<SupportedCurve, SignatureAlgorithm> = {
  'Ed25519'   : ed25519,
  'secp256k1' : {
    sign            : Secp256k1.sign,
    verify          : Secp256k1.verify,
    generateKeyPair : Secp256k1.generateKeyPair,
    publicKeyToJwk  : Secp256k1.publicKeyToJwk
  },
  'P-256': {
    sign            : Secp256r1.sign,
    verify          : Secp256r1.verify,
    generateKeyPair : Secp256r1.generateKeyPair,
    publicKeyToJwk  : Secp256r1.publicKeyToJwk,
  },
};

/**
 * Resolves the supported curve (`crv`) of a public JWK or throws `JwsVerifySignatureUnsupportedCrv`.
 */
export function getSupportedCurve(jwkPublic: PublicKeyJwk): SupportedCurve {
  const crv = 'crv' in jwkPublic && typeof jwkPublic.crv === 'string' ? jwkPublic.crv : undefined;
  if (crv === undefined || !Object.hasOwn(signatureAlgorithms, crv)) {
    throw new DwnError(
      DwnErrorCode.JwsVerifySignatureUnsupportedCrv,
      `unsupported crv. crv must be one of ${Object.keys(signatureAlgorithms)}`,
    );
  }

  return crv as SupportedCurve;
}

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
  const supportedCurve = getSupportedCurve(jwkPublic);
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