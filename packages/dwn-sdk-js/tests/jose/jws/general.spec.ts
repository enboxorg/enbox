import sinon from 'sinon';
import { DidResolutionErrorCause, UniversalResolver } from '@enbox/dids';

import type { JwkParamsOkpPublic } from '@enbox/crypto';

import { ed25519 } from '../../../src/jose/algorithms/signing/ed25519.js';
import { Encoder } from '../../../src/utils/encoder.js';
import { GeneralJwsBuilder } from '../../../src/jose/jws/general/builder.js';
import { GeneralJwsVerifier } from '../../../src/jose/jws/general/verifier.js';
import { PrivateKeySigner } from '../../../src/index.js';
import { signatureAlgorithms } from '../../../src/jose/algorithms/signing/signature-algorithms.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { DwnError, DwnErrorCode, GeneralJwsVerifierPublicKeyFailure } from '../../../src/core/dwn-error.js';


const { Ed25519, secp256k1 } = signatureAlgorithms;
const secp256r1 = signatureAlgorithms['P-256'];

describe('General JWS Sign/Verify', () => {
  afterEach(() => {
    // restores all fakes, stubs, spies etc. not restoring causes a memory leak.
    // more info here: https://sinonjs.org/releases/v13/general-setup/
    sinon.restore();
  });

  it('should sign and verify secp256k1 signature using a key vector correctly', async () => {
    const { privateJwk, publicJwk } = await secp256k1.generateKeyPair();
    const payloadBytes = new TextEncoder().encode('anyPayloadValue');
    const keyId = 'did:jank:alice#key1';

    const jwsBuilder = await GeneralJwsBuilder.create(payloadBytes, [new PrivateKeySigner({ privateJwk, keyId })]);
    const jws = jwsBuilder.getJws();

    const mockResolutionResult = {
      didResolutionMetadata : {},
      didDocument           : {
        verificationMethod: [{
          id           : keyId,
          type         : 'JsonWebKey2020',
          controller   : 'did:jank:alice',
          publicKeyJwk : publicJwk
        }]
      },
      didDocumentMetadata: {}
    };

    const resolverStub = sinon.createStubInstance(UniversalResolver, {
      // @ts-ignore
      resolve: sinon.stub().withArgs('did:jank:alice').resolves(mockResolutionResult),
    });

    const verificationResult = await GeneralJwsVerifier.verifySignatures(jws, resolverStub);
    expect(verificationResult.signers).toHaveLength(1);
    expect(verificationResult.signers).toContain('did:jank:alice');
  });

  it('should sign and verify secp256r1 signature using a key vector correctly', async () => {
    const { privateJwk, publicJwk } = await secp256r1.generateKeyPair();
    const payloadBytes = new TextEncoder().encode('anyPayloadValue');
    const keyId = 'did:jank:alice#key1';

    const jwsBuilder = await GeneralJwsBuilder.create(payloadBytes, [
      new PrivateKeySigner({ privateJwk, keyId }),
    ]);
    const jws = jwsBuilder.getJws();

    const mockResolutionResult = {
      didResolutionMetadata : {},
      didDocument           : {
        verificationMethod: [
          {
            id           : keyId,
            type         : 'JsonWebKey2020',
            controller   : 'did:jank:alice',
            publicKeyJwk : publicJwk,
          },
        ],
      },
      didDocumentMetadata: {},
    };

    const resolverStub = sinon.createStubInstance(UniversalResolver, {
      // @ts-ignore
      resolve: sinon
        .stub()
        .withArgs('did:jank:alice')
        .resolves(mockResolutionResult),
    });

    const verificationResult = await GeneralJwsVerifier.verifySignatures(
      jws,
      resolverStub
    );
    expect(verificationResult.signers).toHaveLength(1);
    expect(verificationResult.signers).toContain('did:jank:alice');
  });

  it('should sign and verify ed25519 signature using a key vector correctly', async () => {
    const { privateJwk, publicJwk } = await Ed25519.generateKeyPair();
    const payloadBytes = new TextEncoder().encode('anyPayloadValue');
    const keyId = 'did:jank:alice#key1';

    const jwsBuilder = await GeneralJwsBuilder.create(payloadBytes, [new PrivateKeySigner({ privateJwk, keyId })]);
    const jws = jwsBuilder.getJws();

    const mockResolutionResult = {
      didResolutionMetadata : {},
      didDocument           : {
        verificationMethod: [{
          id           : 'did:jank:alice#key1',
          type         : 'JsonWebKey2020',
          controller   : 'did:jank:alice',
          publicKeyJwk : publicJwk
        }]
      },
      didDocumentMetadata: {}
    };

    const resolverStub = sinon.createStubInstance(UniversalResolver, {
      // @ts-ignore
      resolve: sinon.stub().withArgs('did:jank:alice').resolves(mockResolutionResult)
    });

    const verificationResult = await GeneralJwsVerifier.verifySignatures(jws, resolverStub);
    expect(verificationResult.signers).toHaveLength(1);
    expect(verificationResult.signers).toContain('did:jank:alice');
  });

  it('should throw an error for invalid Ed25519 JWK', async () => {
    const invalidJwk = {
      kty : 'RSA', // Invalid key type
      crv : 'Ed25519',
      d   : 'invalid-private-key'
    };

    const content = new TextEncoder().encode('anyPayloadValue');

    try {
      await ed25519.sign(content, invalidJwk as any);
      throw new Error('Expected an error to be thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(DwnError);
      expect((error as DwnError).code).toBe(DwnErrorCode.Ed25519InvalidJwk);
      expect((error as DwnError).message).toContain('invalid jwk. kty MUST be OKP. crv MUST be Ed25519');
    }
  });

  it('should convert public key bytes to JWK', async () => {
    const { publicJwk } = await ed25519.generateKeyPair();
    const publicKeyBytes = Encoder.base64UrlToBytes((publicJwk as JwkParamsOkpPublic).x);

    const convertedJwk = await ed25519.publicKeyToJwk(publicKeyBytes);

    expect(convertedJwk).toEqual(publicJwk);
  });

  it('should support multiple signatures using different key types', async () => {
    const secp256k1Keys = await secp256k1.generateKeyPair();
    const ed25519Keys = await Ed25519.generateKeyPair();

    const alice = {
      did                  : 'did:jank:alice',
      privateJwk           : secp256k1Keys.privateJwk,
      jwkPublic            : secp256k1Keys.publicJwk,
      keyId                : 'did:jank:alice#key1',
      mockResolutionResult : {
        didResolutionMetadata : {},
        didDocument           : {
          verificationMethod: [{
            id           : 'did:jank:alice#key1',
            type         : 'JsonWebKey2020',
            controller   : 'did:jank:alice',
            publicKeyJwk : secp256k1Keys.publicJwk
          }]
        },
        didDocumentMetadata: {}
      }
    };

    const bob = {
      did                  : 'did:jank:bob',
      privateJwk           : ed25519Keys.privateJwk,
      jwkPublic            : ed25519Keys.publicJwk,
      keyId                : 'did:jank:bob#key1',
      mockResolutionResult : {
        didResolutionMetadata : {},
        didDocument           : {
          verificationMethod: [{
            id           : 'did:jank:bob#key1',
            type         : 'JsonWebKey2020',
            controller   : 'did:jank:bob',
            publicKeyJwk : ed25519Keys.publicJwk,
          }]
        },
        didDocumentMetadata: {}
      }
    };

    const signers = [
      new PrivateKeySigner({ privateJwk: alice.privateJwk, keyId: alice.keyId }),
      new PrivateKeySigner({ privateJwk: bob.privateJwk, keyId: bob.keyId })
    ];

    const payloadBytes = new TextEncoder().encode('anyPayloadValue');
    const jwsBuilder = await GeneralJwsBuilder.create(payloadBytes, signers);
    const jws = jwsBuilder.getJws();

    const resolveStub = sinon.stub();
    resolveStub.withArgs('did:jank:alice').resolves(alice.mockResolutionResult);
    resolveStub.withArgs('did:jank:bob').resolves(bob.mockResolutionResult);

    const resolverStub = sinon.createStubInstance(UniversalResolver, {
      // @ts-ignore
      resolve: resolveStub
    });

    const verificationResult = await GeneralJwsVerifier.verifySignatures(jws, resolverStub);
    expect(verificationResult.signers).toHaveLength(2);
    expect(verificationResult.signers).toContain(alice.did);
    expect(verificationResult.signers).toContain(bob.did);
  });

  describe('per-call didResolver isolation', () => {
    it('should honor resolver key changes in both directions under the same kid', async () => {
      const keyA = await Ed25519.generateKeyPair();
      const keyB = await Ed25519.generateKeyPair();
      const payloadBytes = new TextEncoder().encode('anyPayloadValue');
      const keyId = 'did:jank:alice#key1';

      const buildResolver = (publicKeyJwk?: typeof keyA.publicJwk): UniversalResolver => {
        const verificationMethod = publicKeyJwk === undefined ? [] : [{
          id         : keyId,
          type       : 'JsonWebKey2020',
          controller : 'did:jank:alice',
          publicKeyJwk,
        }];
        return sinon.createStubInstance(UniversalResolver, {
          // @ts-ignore
          resolve: sinon.stub().withArgs('did:jank:alice').resolves({
            didResolutionMetadata : {},
            didDocument           : { verificationMethod },
            didDocumentMetadata   : {},
          }),
        });
      };

      const jwsForward = (await GeneralJwsBuilder.create(
        payloadBytes,
        [new PrivateKeySigner({ privateJwk: keyA.privateJwk, keyId })],
      )).getJws();

      // Direction 1: valid key -> different valid key under same kid -> missing key
      const validResult = await GeneralJwsVerifier.verifySignatures(jwsForward, buildResolver(keyA.publicJwk));
      expect(validResult.signers).toEqual(['did:jank:alice']);

      await expect(
        GeneralJwsVerifier.verifySignatures(jwsForward, buildResolver(keyB.publicJwk)),
      ).rejects.toThrow(DwnErrorCode.GeneralJwsVerifierInvalidSignature);

      await expect(
        GeneralJwsVerifier.verifySignatures(jwsForward, buildResolver(undefined)),
      ).rejects.toThrow(DwnErrorCode.GeneralJwsVerifierGetPublicKeyNotFound);

      // Direction 2: wrong valid key under same kid -> correct valid key
      const jwsReverse = (await GeneralJwsBuilder.create(
        new TextEncoder().encode('anotherPayloadValue'),
        [new PrivateKeySigner({ privateJwk: keyA.privateJwk, keyId })],
      )).getJws();

      await expect(
        GeneralJwsVerifier.verifySignatures(jwsReverse, buildResolver(keyB.publicJwk)),
      ).rejects.toThrow(DwnErrorCode.GeneralJwsVerifierInvalidSignature);

      const recoveredResult = await GeneralJwsVerifier.verifySignatures(jwsReverse, buildResolver(keyA.publicJwk));
      expect(recoveredResult.signers).toEqual(['did:jank:alice']);
    });
  });

  describe('alg and crv binding', () => {
    const mismatchedCases: Array<{
      label: string;
      generateKeyPair: () => Promise<{ privateJwk: any; publicJwk: any }>;
      wrongAlg: string;
    }> = [
      { label: 'Ed25519 with ES256', generateKeyPair: Ed25519.generateKeyPair, wrongAlg: 'ES256' },
      { label: 'secp256k1 with EdDSA', generateKeyPair: secp256k1.generateKeyPair, wrongAlg: 'EdDSA' },
      { label: 'P-256 with ES256K', generateKeyPair: secp256r1.generateKeyPair, wrongAlg: 'ES256K' },
    ];

    for (const testCase of mismatchedCases) {
      it(`should reject a signed JWS with mismatched alg (${testCase.label})`, async () => {
        const { privateJwk, publicJwk } = await testCase.generateKeyPair();
        const keyId = 'did:jank:alice#key1';
        const payloadBytes = new TextEncoder().encode('anyPayloadValue');
        const jws = (await GeneralJwsBuilder.create(
          payloadBytes,
          [new PrivateKeySigner({ privateJwk, keyId, algorithm: testCase.wrongAlg })],
        )).getJws();

        const resolverStub = sinon.createStubInstance(UniversalResolver, {
          // @ts-ignore
          resolve: sinon.stub().withArgs('did:jank:alice').resolves({
            didResolutionMetadata : {},
            didDocument           : {
              verificationMethod: [{
                id           : keyId,
                type         : 'JsonWebKey2020',
                controller   : 'did:jank:alice',
                publicKeyJwk : publicJwk,
              }],
            },
            didDocumentMetadata: {},
          }),
        });

        await expect(
          GeneralJwsVerifier.verifySignatures(jws, resolverStub),
        ).rejects.toThrow(DwnErrorCode.JwsVerifySignatureAlgMismatch);
      });
    }

    it('should reject alg "none" without resolving the DID', async () => {
      const { privateJwk } = await Ed25519.generateKeyPair();
      const keyId = 'did:jank:alice#key1';
      const payloadBytes = new TextEncoder().encode('anyPayloadValue');
      const jws = (await GeneralJwsBuilder.create(
        payloadBytes,
        [new PrivateKeySigner({ privateJwk, keyId, algorithm: 'none' })],
      )).getJws();

      const resolveStub = sinon.stub();
      const resolverStub = sinon.createStubInstance(UniversalResolver, {
        // @ts-ignore
        resolve: resolveStub,
      });

      await expect(
        GeneralJwsVerifier.verifySignatures(jws, resolverStub),
      ).rejects.toThrow(DwnErrorCode.GeneralJwsVerifierUnsupportedAlg);
      expect(resolveStub.called).toBe(false);
    });

    it('should reject missing or non-string alg', async () => {
      const resolverStub = sinon.createStubInstance(UniversalResolver);

      for (const header of [{ kid: 'did:jank:alice#key1' }, { kid: 'did:jank:alice#key1', alg: 123 }]) {
        const jws = {
          payload    : Encoder.stringToBase64Url('payload'),
          signatures : [{
            protected : Encoder.stringToBase64Url(JSON.stringify(header)),
            signature : 'abc',
          }],
        };

        await expect(
          GeneralJwsVerifier.verifySignatures(jws, resolverStub),
        ).rejects.toThrow(DwnErrorCode.GeneralJwsVerifierMissingAlg);
      }
    });
  });

  describe('exact kid matching', () => {
    it('should accept exact absolute and relative #fragment verification method ids', async () => {
      const { privateJwk, publicJwk } = await Ed25519.generateKeyPair();
      const did = 'did:example:alice';
      const kid = `${did}#key-1`;
      const payloadBytes = new TextEncoder().encode('anyPayloadValue');
      const jws = (await GeneralJwsBuilder.create(
        payloadBytes,
        [new PrivateKeySigner({ privateJwk, keyId: kid })],
      )).getJws();

      for (const methodId of [kid, '#key-1']) {
        const resolverStub = sinon.createStubInstance(UniversalResolver, {
          // @ts-ignore
          resolve: sinon.stub().withArgs(did).resolves({
            didResolutionMetadata : {},
            didDocument           : {
              verificationMethod: [{
                id           : methodId,
                type         : 'JsonWebKey2020',
                controller   : did,
                publicKeyJwk : publicJwk,
              }],
            },
            didDocumentMetadata: {},
          }),
        });

        const result = await GeneralJwsVerifier.verifySignatures(jws, resolverStub);
        expect(result.signers).toEqual([did]);
      }
    });

    it('should reject forged suffix kids against relative and absolute method ids', async () => {
      const { privateJwk, publicJwk } = await Ed25519.generateKeyPair();
      const did = 'did:example:alice';
      const payloadBytes = new TextEncoder().encode('anyPayloadValue');

      const forgedCases = [
        { kid: `${did}#bogus#key-1`, methodId: '#key-1', resolvedDid: did },
        { kid: `${did}#bogus#key-1`, methodId: `${did}#key-1`, resolvedDid: did },
        { kid: `did:example:evil#${did}#key-1`, methodId: `${did}#key-1`, resolvedDid: 'did:example:evil' },
      ];

      for (const { kid, methodId, resolvedDid } of forgedCases) {
        const jws = (await GeneralJwsBuilder.create(
          payloadBytes,
          [new PrivateKeySigner({ privateJwk, keyId: kid })],
        )).getJws();

        const resolverStub = sinon.createStubInstance(UniversalResolver, {
          // @ts-ignore
          resolve: sinon.stub().withArgs(resolvedDid).resolves({
            didResolutionMetadata : {},
            didDocument           : {
              verificationMethod: [{
                id           : methodId,
                type         : 'JsonWebKey2020',
                controller   : did,
                publicKeyJwk : publicJwk,
              }],
            },
            didDocumentMetadata: {},
          }),
        });

        let caught: DwnError | undefined;
        try {
          await GeneralJwsVerifier.verifySignatures(jws, resolverStub);
        } catch (error) {
          caught = error as DwnError;
        }

        expect(caught).toBeInstanceOf(DwnError);
        expect(caught!.code).toBe(DwnErrorCode.GeneralJwsVerifierGetPublicKeyNotFound);
        expect(caught!.info).toEqual({ publicKeyFailure: GeneralJwsVerifierPublicKeyFailure.VerificationMethodNotFound });
      }
    });
  });

  describe('malformed protected headers', () => {
    it('should reject malformed JSON, null, arrays, and non-string kid with typed DwnErrors', async () => {
      const resolverStub = sinon.createStubInstance(UniversalResolver);
      const invalidCases = [
        { protectedHeader: Encoder.stringToBase64Url('{not-json'), code: DwnErrorCode.JwsDecodeProtectedHeaderInvalid },
        { protectedHeader: Encoder.stringToBase64Url('null'), code: DwnErrorCode.JwsDecodeProtectedHeaderInvalid },
        { protectedHeader: Encoder.stringToBase64Url('["kid"]'), code: DwnErrorCode.JwsDecodeProtectedHeaderInvalid },
        { protectedHeader: Encoder.stringToBase64Url(JSON.stringify({ alg: 'EdDSA' })), code: DwnErrorCode.GeneralJwsVerifierMissingKid },
        { protectedHeader: Encoder.stringToBase64Url(JSON.stringify({ kid: 42, alg: 'EdDSA' })), code: DwnErrorCode.GeneralJwsVerifierMissingKid },
      ];

      for (const { protectedHeader, code } of invalidCases) {
        const jws = {
          payload    : Encoder.stringToBase64Url('payload'),
          signatures : [{ protected: protectedHeader, signature: 'abc' }],
        };

        let caught: unknown;
        try {
          await GeneralJwsVerifier.verifySignatures(jws, resolverStub);
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(DwnError);
        expect((caught as DwnError).code).toBe(code);
      }
    });
  });

  describe('GeneralJwsVerifierGetPublicKeyNotFound diagnostics', () => {
    const buildJwsForKid = async (kid: string): Promise<{ jws: any; }> => {
      const { privateJwk } = await Ed25519.generateKeyPair();
      const payloadBytes = new TextEncoder().encode('anyPayloadValue');
      const jwsBuilder = await GeneralJwsBuilder.create(payloadBytes, [new PrivateKeySigner({ privateJwk, keyId: kid })]);
      return { jws: jwsBuilder.getJws() };
    };

    it('should include the resolution error code and message when the DID cannot be resolved', async () => {
      const kid = 'did:dht:absent#0';
      const { jws } = await buildJwsForKid(kid);

      const resolverStub = sinon.createStubInstance(UniversalResolver, {
        // @ts-ignore
        resolve: sinon.stub().resolves({
          didResolutionMetadata : { error: 'notFound', errorMessage: 'BEP44 record not found' },
          didDocument           : null,
          didDocumentMetadata   : {},
        }),
      });

      let caught: DwnError | undefined;
      try {
        await GeneralJwsVerifier.verifySignatures(jws, resolverStub);
      } catch (error) {
        caught = error as DwnError;
      }

      expect(caught).toBeInstanceOf(DwnError);
      expect(caught!.code).toBe(DwnErrorCode.GeneralJwsVerifierGetPublicKeyNotFound);
      expect(caught!.message).toContain('did:dht:absent');
      expect(caught!.message).toContain(kid);
      expect(caught!.message).toContain('notFound');
      expect(caught!.message).toContain('BEP44 record not found');
      expect(caught!.info).toEqual({
        didResolutionError : 'notFound',
        publicKeyFailure   : GeneralJwsVerifierPublicKeyFailure.DidResolution,
      });
    });

    it('should preserve a transient DID resolution cause', async () => {
      const kid = 'did:dht:offline#0';
      const { jws } = await buildJwsForKid(kid);

      const resolverStub = sinon.createStubInstance(UniversalResolver, {
        // @ts-ignore
        resolve: sinon.stub().resolves({
          didResolutionMetadata: {
            error      : 'internalError',
            errorCause : DidResolutionErrorCause.NetworkUnavailable,
          },
          didDocument         : null,
          didDocumentMetadata : {},
        }),
      });

      let caught: DwnError | undefined;
      try {
        await GeneralJwsVerifier.verifySignatures(jws, resolverStub);
      } catch (error) {
        caught = error as DwnError;
      }

      expect(caught).toBeInstanceOf(DwnError);
      expect(caught!.code).toBe(DwnErrorCode.GeneralJwsVerifierGetPublicKeyNotFound);
      expect(caught!.info).toEqual({
        didResolutionError : 'internalError',
        errorCause         : DidResolutionErrorCause.NetworkUnavailable,
        publicKeyFailure   : GeneralJwsVerifierPublicKeyFailure.DidResolution,
      });
    });

    it('should explain when the DID Document is missing without an explicit resolution error', async () => {
      const kid = 'did:dht:silent#0';
      const { jws } = await buildJwsForKid(kid);

      const resolverStub = sinon.createStubInstance(UniversalResolver, {
        // @ts-ignore
        resolve: sinon.stub().resolves({
          didResolutionMetadata : {},
          didDocument           : undefined,
          didDocumentMetadata   : {},
        }),
      });

      let caught: DwnError | undefined;
      try {
        await GeneralJwsVerifier.verifySignatures(jws, resolverStub);
      } catch (error) {
        caught = error as DwnError;
      }

      expect(caught).toBeInstanceOf(DwnError);
      expect(caught!.code).toBe(DwnErrorCode.GeneralJwsVerifierGetPublicKeyNotFound);
      expect(caught!.message).toContain('DID Document not found');
      expect(caught!.message).toContain('did:dht:silent');
      expect(caught!.message).toContain(kid);
      expect(caught!.info).toEqual({ publicKeyFailure: GeneralJwsVerifierPublicKeyFailure.DidResolution });
    });

    it('should list the available verification method ids when the kid does not match any', async () => {
      const { privateJwk } = await Ed25519.generateKeyPair();
      const { publicJwk: otherPublicJwk } = await Ed25519.generateKeyPair();
      const payloadBytes = new TextEncoder().encode('anyPayloadValue');
      const kid = 'did:jank:alice#missing-key';
      const jwsBuilder = await GeneralJwsBuilder.create(payloadBytes, [new PrivateKeySigner({ privateJwk, keyId: kid })]);
      const jws = jwsBuilder.getJws();

      const resolverStub = sinon.createStubInstance(UniversalResolver, {
        // @ts-ignore
        resolve: sinon.stub().withArgs('did:jank:alice').resolves({
          didResolutionMetadata : {},
          didDocument           : {
            verificationMethod: [
              { id: 'did:jank:alice#sig', type: 'JsonWebKey2020', controller: 'did:jank:alice', publicKeyJwk: otherPublicJwk },
              { id: 'did:jank:alice#enc', type: 'JsonWebKey2020', controller: 'did:jank:alice', publicKeyJwk: otherPublicJwk },
            ],
          },
          didDocumentMetadata: {},
        }),
      });

      let caught: DwnError | undefined;
      try {
        await GeneralJwsVerifier.verifySignatures(jws, resolverStub);
      } catch (error) {
        caught = error as DwnError;
      }

      expect(caught).toBeInstanceOf(DwnError);
      expect(caught!.code).toBe(DwnErrorCode.GeneralJwsVerifierGetPublicKeyNotFound);
      expect(caught!.message).toContain(kid);
      expect(caught!.message).toContain('available verification methods');
      expect(caught!.message).toContain('did:jank:alice#sig');
      expect(caught!.message).toContain('did:jank:alice#enc');
      expect(caught!.info).toEqual({ publicKeyFailure: GeneralJwsVerifierPublicKeyFailure.VerificationMethodNotFound });
    });

    it('should report when the DID Document has no verification methods', async () => {
      const kid = 'did:jank:empty#0';
      const { jws } = await buildJwsForKid(kid);

      const resolverStub = sinon.createStubInstance(UniversalResolver, {
        // @ts-ignore
        resolve: sinon.stub().withArgs('did:jank:empty').resolves({
          didResolutionMetadata : {},
          didDocument           : { verificationMethod: [] },
          didDocumentMetadata   : {},
        }),
      });

      let caught: DwnError | undefined;
      try {
        await GeneralJwsVerifier.verifySignatures(jws, resolverStub);
      } catch (error) {
        caught = error as DwnError;
      }

      expect(caught).toBeInstanceOf(DwnError);
      expect(caught!.code).toBe(DwnErrorCode.GeneralJwsVerifierGetPublicKeyNotFound);
      expect(caught!.message).toContain('has no verification methods');
      expect(caught!.message).toContain('did:jank:empty');
      expect(caught!.message).toContain(kid);
      expect(caught!.info).toEqual({ publicKeyFailure: GeneralJwsVerifierPublicKeyFailure.VerificationMethodNotFound });
    });
  });

});
