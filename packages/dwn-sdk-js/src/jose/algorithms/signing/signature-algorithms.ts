import type { SignatureAlgorithm } from '../../../types/jose-types.js';

import { ed25519 } from './ed25519.js';
import { Secp256k1 } from '../../../utils/secp256k1.js';
import { Secp256r1 } from '../../../utils/secp256r1.js';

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