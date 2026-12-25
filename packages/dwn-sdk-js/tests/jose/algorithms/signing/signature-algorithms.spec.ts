import type { JwkParamsEcPublic, JwkParamsOkpPublic } from '@enbox/crypto';
import type { PrivateKeyJwk, PublicKeyJwk } from '../../../../src/types/jose-types.js';
import type { SupportedCurve, SupportedSignatureAlgorithm } from '../../../../src/jose/algorithms/signing/signature-algorithms.js';

import { base64url } from 'multiformats/bases/base64';
import { Convert } from '@enbox/common';
import { DwnErrorCode } from '../../../../src/core/dwn-error.js';
import { Encoder } from '../../../../src/utils/encoder.js';
import { signatureAlgorithms } from '../../../../src/jose/algorithms/signing/signature-algorithms.js';
import { TestDataGenerator } from '../../../utils/test-data-generator.js';
import { describe, expect, it } from 'bun:test';

const curveCases: ReadonlyArray<{
  curve: SupportedCurve;
  alg: SupportedSignatureAlgorithm;
  wrongKty: string;
  wrongCrv: string;
  errorCode: DwnErrorCode;
}> = [
  {
    curve     : 'Ed25519',
    alg       : 'EdDSA',
    wrongKty  : 'EC',
    wrongCrv  : 'X25519',
    errorCode : DwnErrorCode.Ed25519InvalidJwk,
  },
  {
    curve     : 'secp256k1',
    alg       : 'ES256K',
    wrongKty  : 'invalidKty',
    wrongCrv  : 'P-256',
    errorCode : DwnErrorCode.Secp256k1KeyNotValid,
  },
  {
    curve     : 'P-256',
    alg       : 'ES256',
    wrongKty  : 'invalidKty',
    wrongCrv  : 'secp256k1',
    errorCode : DwnErrorCode.Secp256r1KeyNotValid,
  },
];

const ecPublicKeyCases: ReadonlyArray<{
  curve: 'secp256k1' | 'P-256';
  alg: SupportedSignatureAlgorithm;
  errorCode: DwnErrorCode;
  compressed: string;
  uncompressed: string;
}> = [
  {
    curve        : 'secp256k1',
    alg          : 'ES256K',
    errorCode    : DwnErrorCode.Secp256k1KeyNotValid,
    compressed   : 'A5roVr1J6MufaaBwweb5Q75PrZCbZpzC55kTCO68ylMs',
    uncompressed : 'BJroVr1J6MufaaBwweb5Q75PrZCbZpzC55kTCO68ylMsyC3G4QfbKeDzIr2BwyMUQ3Na1mxPvwxJ8GBMO3jkGL0',
  },
  {
    curve        : 'P-256',
    alg          : 'ES256',
    errorCode    : DwnErrorCode.Secp256r1KeyNotValid,
    compressed   : 'Aom0shYia6t0cNMRQDRzPgCxdMWQamrfX3UJfOroLHo_',
    uncompressed : 'BIm0shYia6t0cNMRQDRzPgCxdMWQamrfX3UJfOroLHo_cSITyng0NN1lt2BtZVXH4PE9Gerxq_mw2_CpbBHsWUI',
  },
];

describe('signatureAlgorithms', () => {
  describe('JWK shape normalization, validation, and compact signatures', () => {
    for (const { curve, alg, wrongKty, wrongCrv, errorCode } of curveCases) {
      const algorithm = signatureAlgorithms[curve];

      it(`should normalize JWKs, enforce kty/crv, and sign/verify compact signatures for ${curve}`, async () => {
        const { publicJwk, privateJwk } = await algorithm.generateKeyPair();
        expect(publicJwk.alg).toBe(alg);
        expect(privateJwk.alg).toBe(alg);
        expect(publicJwk.kid).toBeUndefined();
        expect(privateJwk.kid).toBeUndefined();

        const content = TestDataGenerator.randomBytes(16);
        const signature = await algorithm.sign(content, privateJwk);
        expect(signature).toHaveLength(64);
        expect(await algorithm.verify(content, signature, publicJwk)).toBe(true);

        await expect(
          algorithm.sign(content, { ...privateJwk, kty: wrongKty } as unknown as PrivateKeyJwk),
        ).rejects.toThrow(errorCode);
        await expect(
          algorithm.sign(content, { ...privateJwk, crv: wrongCrv } as unknown as PrivateKeyJwk),
        ).rejects.toThrow(errorCode);
        await expect(
          algorithm.verify(content, signature, { ...publicJwk, kty: wrongKty } as unknown as PublicKeyJwk),
        ).rejects.toThrow(errorCode);
        await expect(
          algorithm.verify(content, signature, { ...publicJwk, crv: wrongCrv } as unknown as PublicKeyJwk),
        ).rejects.toThrow(errorCode);
      });
    }

    it('should attach alg and omit kid on converted Ed25519 JWKs', async () => {
      const { publicJwk } = await signatureAlgorithms.Ed25519.generateKeyPair();
      const converted = await signatureAlgorithms.Ed25519.publicKeyToJwk(
        Encoder.base64UrlToBytes((publicJwk as JwkParamsOkpPublic).x),
      );
      expect(converted).toEqual(publicJwk);
      expect(converted.kid).toBeUndefined();
    });
  });

  describe('EC publicKeyToJwk()', () => {
    for (const { curve, alg, errorCode, compressed, uncompressed } of ecPublicKeyCases) {
      const algorithm = signatureAlgorithms[curve];

      it(`should produce identical ${curve} JWKs for compressed and uncompressed public keys`, async () => {
        const publicJwk1 = await algorithm.publicKeyToJwk(base64url.baseDecode(compressed));
        const publicJwk2 = await algorithm.publicKeyToJwk(base64url.baseDecode(uncompressed));

        expect((publicJwk1 as JwkParamsEcPublic).x).toBe((publicJwk2 as JwkParamsEcPublic).x);
        expect((publicJwk1 as JwkParamsEcPublic).y).toBe((publicJwk2 as JwkParamsEcPublic).y);
        expect(publicJwk1.alg).toBe(alg);
        expect(publicJwk1.kid).toBeUndefined();
      });

      it(`should reject malformed ${curve} public key byte lengths (including 32-byte scalars)`, async () => {
        for (const invalidLength of [0, 32, 64]) {
          await expect(
            algorithm.publicKeyToJwk(TestDataGenerator.randomBytes(invalidLength)),
          ).rejects.toThrow(errorCode);
        }
      });
    }
  });

  describe('P-256 DER verification', () => {
    it('should verify P-256 ASN.1 DER formatted signatures and reject malformed DER bytes cleanly', async () => {
      const secp256r1 = signatureAlgorithms['P-256'];
      const publicJwk: PublicKeyJwk = {
        alg : 'ES256',
        kty : 'EC',
        crv : 'P-256',
        x   : 'yGoIp-Dnvn79Lp8IhNHl8DnhYQWP_-raJ9ln07VCmlk',
        y   : 'GincKvdohDGot3sZXf2G9grv-tLi3mpJeHhnG2y0Hv0',
      };
      const content = Encoder.stringToBytes('Oracle Cloud KMS DER signature fixture');
      const derSignature = Convert.hex(
        '304402201a58ac9f7be82825598e840617272aeb177e94b26b6d4ad23a1f96892c806a9b022056f4f7dc8a2ae8cc55541c7d655d8c8ebfe61ce00768d637f900501685251d24',
      ).toUint8Array();

      expect(derSignature).toHaveLength(70);
      expect(await secp256r1.verify(content, derSignature, publicJwk)).toBe(true);

      // Tampered payload fails verification
      const tampered = Encoder.stringToBytes('tampered payload');
      expect(await secp256r1.verify(tampered, derSignature, publicJwk)).toBe(false);

      // Malformed non-64-byte DER signatures return false instead of throwing
      expect(await secp256r1.verify(content, new Uint8Array(0), publicJwk)).toBe(false);
      expect(await secp256r1.verify(content, new Uint8Array([0x01, 0x02, 0x03]), publicJwk)).toBe(false);
      expect(await secp256r1.verify(content, derSignature.subarray(0, 20), publicJwk)).toBe(false);
    });
  });
});
