import type { MessageSigner } from '../types/signer.js';
import type { SupportedCurve } from '../jose/algorithms/signing/signature-algorithms.js';
import type { GeneralJws, SignatureEntry } from '../types/jws-types.js';
import type { KeyMaterial, PublicKeyJwk } from '../types/jose-types.js';

import { Encoder } from './encoder.js';
import { PrivateKeySigner } from './private-key-signer.js';
import { curveToSignatureAlgorithm, signatureAlgorithms } from '../jose/algorithms/signing/signature-algorithms.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Utility class for JWS related operations.
 */
export class Jws {
  /**
   * Decodes the protected header of a general JWS signature entry as a plain object
   * and verifies that it includes a non-empty string `kid`.
   */
  public static decodeProtectedHeader(signatureEntry: SignatureEntry): Record<string, unknown> & { kid: string } {
    if (signatureEntry === undefined || signatureEntry === null || typeof signatureEntry.protected !== 'string') {
      throw new DwnError(DwnErrorCode.JwsDecodeProtectedHeaderInvalid, 'protected header must be a base64url string');
    }

    let protectedHeader: unknown;
    try {
      protectedHeader = Encoder.base64UrlToObject(signatureEntry.protected);
    } catch {
      throw new DwnError(DwnErrorCode.JwsDecodeProtectedHeaderInvalid, 'protected header is not a valid JSON object');
    }

    if (!isPlainObject(protectedHeader)) {
      throw new DwnError(DwnErrorCode.JwsDecodeProtectedHeaderInvalid, 'protected header must be a plain object');
    }

    if (typeof protectedHeader.kid !== 'string' || protectedHeader.kid.length === 0) {
      throw new DwnError(DwnErrorCode.GeneralJwsVerifierMissingKid, `JWS protected header is missing required 'kid' property`);
    }

    return protectedHeader as Record<string, unknown> & { kid: string };
  }

  /**
   * Gets the `kid` from a general JWS signature entry.
   */
  public static getKid(signatureEntry: SignatureEntry): string {
    const { kid } = Jws.decodeProtectedHeader(signatureEntry);
    return kid;
  }

  /**
   * Gets the signer DID from a general JWS signature entry.
   */
  public static getSignerDid(signatureEntry: SignatureEntry): string {
    const { kid } = Jws.decodeProtectedHeader(signatureEntry);
    const did = Jws.extractDid(kid);
    return did;
  }

  /**
   * Verifies the signature against the given payload.
   * @returns `true` if signature is valid; `false` otherwise
   */
  public static async verifySignature(base64UrlPayload: string, signatureEntry: SignatureEntry, jwkPublic: PublicKeyJwk): Promise<boolean> {
    const crv = 'crv' in jwkPublic && typeof jwkPublic.crv === 'string' ? jwkPublic.crv : undefined;
    if (crv === undefined || !Object.hasOwn(signatureAlgorithms, crv)) {
      throw new DwnError(DwnErrorCode.JwsVerifySignatureUnsupportedCrv, `unsupported crv. crv must be one of ${Object.keys(signatureAlgorithms)}`);
    }

    const supportedCurve = crv as SupportedCurve;
    const signatureAlgorithm = signatureAlgorithms[supportedCurve];
    const { alg } = Jws.decodeProtectedHeader(signatureEntry);
    const expectedAlg = curveToSignatureAlgorithm[supportedCurve];

    if (alg !== expectedAlg) {
      throw new DwnError(
        DwnErrorCode.JwsVerifySignatureAlgMismatch,
        `protected header 'alg' '${String(alg)}' does not match public key curve '${supportedCurve}' (expected '${expectedAlg}')`,
      );
    }

    const payload = Encoder.stringToBytes(`${signatureEntry.protected}.${base64UrlPayload}`);
    const signatureBytes = Encoder.base64UrlToBytes(signatureEntry.signature);

    return await signatureAlgorithm.verify(payload, signatureBytes, jwkPublic);
  }

  /**
   * Decodes the payload of the given JWS object as a plain object.
   */
  public static decodePlainObjectPayload(jws: GeneralJws): any {
    let payloadJson;
    try {
      payloadJson = Encoder.base64UrlToObject(jws.payload);
    } catch {
      throw new DwnError(DwnErrorCode.JwsDecodePlainObjectPayloadInvalid, 'payload is not a JSON object');
    }

    if (!isPlainObject(payloadJson)) {
      throw new DwnError(DwnErrorCode.JwsDecodePlainObjectPayloadInvalid, 'signed payload must be a plain object');
    }

    return payloadJson;
  }

  /**
   * Extracts the DID from the given `kid` string.
   */
  public static extractDid(kid: string): string {
    const [ did ] = kid.split('#');
    return did;
  }

  /**
   * Creates a MessageSigner[] from the given Personas.
   */
  public static createSigners(keyMaterials: KeyMaterial[]): MessageSigner[] {
    const signers = keyMaterials.map((keyMaterial) => Jws.createSigner(keyMaterial));
    return signers;
  }

  /**
   * Creates a MessageSigner from the given Persona.
   */
  public static createSigner(keyMaterial: KeyMaterial): MessageSigner {
    const privateJwk = keyMaterial.keyPair.privateJwk;
    const keyId = keyMaterial.keyId;
    const signer = new PrivateKeySigner({ privateJwk, keyId });
    return signer;
  }
}
