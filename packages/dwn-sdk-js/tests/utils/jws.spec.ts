import { describe, expect, it } from 'bun:test';

import type { GeneralJws } from '../../src/types/jws-types.js';

import { Encoder } from '../../src/utils/encoder.js';
import { Jws } from '../../src/utils/jws.js';
import { signatureAlgorithms } from '../../src/jose/algorithms/signing/signature-algorithms.js';
import { DwnError, DwnErrorCode } from '../../src/core/dwn-error.js';

describe('Jws', () => {
  describe('decodeProtectedHeader', () => {
    it('decodes a valid protected header with kid', () => {
      const header = { kid: 'did:example:alice#key-1', alg: 'EdDSA' };
      const signatureEntry = {
        protected : Encoder.stringToBase64Url(JSON.stringify(header)),
        signature : 'abc',
      };

      expect(Jws.decodeProtectedHeader(signatureEntry)).toEqual(header);
      expect(Jws.getKid(signatureEntry)).toBe('did:example:alice#key-1');
      expect(Jws.getSignerDid(signatureEntry)).toBe('did:example:alice');
    });

    it('throws DwnError for malformed base64url, invalid JSON, null, arrays, and primitives', () => {
      const invalidProtectedValues = [
        '!!!invalid-base64url!!!',
        Encoder.stringToBase64Url('{not-json'),
        Encoder.stringToBase64Url('null'),
        Encoder.stringToBase64Url('[1, 2, 3]'),
        Encoder.stringToBase64Url('"string"'),
        Encoder.stringToBase64Url('42'),
      ];

      for (const protectedValue of invalidProtectedValues) {
        let caught: unknown;
        try {
          Jws.decodeProtectedHeader({ protected: protectedValue, signature: 'abc' });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DwnError);
        expect((caught as DwnError).code).toBe(DwnErrorCode.JwsDecodeProtectedHeaderInvalid);
      }
    });

    it('throws GeneralJwsVerifierMissingKid for missing, empty, or non-string kid', () => {
      const invalidHeaders = [
        {},
        { alg: 'EdDSA' },
        { kid: '' },
        { kid: 123 },
        { kid: null },
      ];

      for (const header of invalidHeaders) {
        let caught: unknown;
        try {
          Jws.decodeProtectedHeader({
            protected : Encoder.stringToBase64Url(JSON.stringify(header)),
            signature : 'abc',
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DwnError);
        expect((caught as DwnError).code).toBe(DwnErrorCode.GeneralJwsVerifierMissingKid);
      }
    });
  });

  describe('verifySignature', () => {
    it('throws an error for unsupported crv', async () => {
      const jwkPublic = { kty: 'EC', crv: 'P-384', x: 'abc', y: 'def' } as any;
      const signatureEntry = { protected: '', signature: '' };

      try {
        await Jws.verifySignature('payload', signatureEntry, jwkPublic);
        throw new Error('Expected an error');
      } catch (e: any) {
        expect(e.code).toBe(DwnErrorCode.JwsVerifySignatureUnsupportedCrv);
      }
    });

    it('throws an error when protected header alg mismatches public key crv or is "none"', async () => {
      const { publicJwk } = await signatureAlgorithms.Ed25519.generateKeyPair();

      for (const alg of ['ES256', 'ES256K', 'none']) {
        const signatureEntry = {
          protected : Encoder.stringToBase64Url(JSON.stringify({ kid: 'did:example:alice#key-1', alg })),
          signature : 'abc',
        };

        await expect(
          Jws.verifySignature('payload', signatureEntry, publicJwk),
        ).rejects.toThrow(DwnErrorCode.JwsVerifySignatureAlgMismatch);
      }
    });
  });

  describe('decodePlainObjectPayload', () => {
    it('throws an error for invalid base64url payload', () => {
      const jws: GeneralJws = {
        payload    : '!!!invalid-base64url!!!',
        signatures : [],
      };

      try {
        Jws.decodePlainObjectPayload(jws);
        throw new Error('Expected an error');
      } catch (e: any) {
        expect(e.code).toBe(DwnErrorCode.JwsDecodePlainObjectPayloadInvalid);
      }
    });

    it('throws an error when decoded payload is not a plain object', () => {
      // Encode a JSON array as the payload — valid JSON but not a plain object
      const arrayPayload = Encoder.stringToBase64Url(JSON.stringify([1, 2, 3]));
      const jws: GeneralJws = {
        payload    : arrayPayload,
        signatures : [],
      };

      try {
        Jws.decodePlainObjectPayload(jws);
        throw new Error('Expected an error');
      } catch (e: any) {
        expect(e.code).toBe(DwnErrorCode.JwsDecodePlainObjectPayloadInvalid);
      }
    });
  });
});
