import type { DerivedPrivateJwk, ModuleDefinition, PrivateKeyJwk, RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import sinon from 'sinon';
import { afterEach, describe, expect, it } from 'bun:test';

import { X25519 } from '@enbox/crypto';

import { createPortableDidWithEncryptionKey } from './utils/delegate-did.js';
import { DwnInterface } from '../src/types/dwn.js';
import { PlatformAgentTestHarness } from '../src/test-harness.js';
import { TestAgent } from './utils/test-agent.js';

import {
  AudienceDecryptError,
  buildEncryptionInput,
  buildKmsDecryptCallback,
  buildModulePathSubtreeDecrypter,
  createGrantKeyRecordsForGrants,
  decryptRecordData,
  encryptAndComputeCid,
  generateAudienceKey,
  generateSealedContextKey,
  getEncryptionKeyDeriver,
  getEncryptionKeyInfo,
  getKeyDecrypter,
  hasAudienceSealCoverage,
  ivLength,
  PublishableContextKeyError,
  resolveAudienceDecryptionKey,
  resolveKeyDecrypter,
  unsealAndVerifyContextKey,
  verifyDisclosedContextKey,
} from '../src/dwn-encryption.js';
import {
  ContentEncryptionAlgorithm,
  CONTEXT_DERIVATION_SCHEME,
  DataStream,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  Encryption,
  ENCRYPTION_CONTROL_AUDIENCE_PATH,
  ENCRYPTION_CONTROL_DELIVERY_PATH,
  EncryptionControlDeliveryRecipientAuthority,
  EncryptionModule,
  HdKey,
  KeyAgreementAlgorithm,
  KeyDerivationScheme,
  Records,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
  TestDataGenerator,
  Time,
  WRAPPED_GRANT_KEY_FORMAT,
} from '@enbox/dwn-sdk-js';

describe('dwn-encryption', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('ivLength', () => {
    it('should return 16 for A256CTR', () => {
      expect(ivLength(ContentEncryptionAlgorithm.A256CTR)).toBe(16);
    });
  });

  describe('buildEncryptionInput', () => {
    it('should build an encryption input object', () => {
      const dek = new Uint8Array(32);
      const iv = new Uint8Array(16);
      const keyId = 'mock-key-id';
      const publicKey = { kty: 'OKP', crv: 'X25519', x: 'mock-x' } as any;

      const result = buildEncryptionInput(
        dek, iv, keyId, publicKey, KeyDerivationScheme.ModulePath,
      );

      expect(result.initializationVector).toBe(iv);
      expect(result.key).toBe(dek);
      expect(result.keyEncryptionInputs).toHaveLength(1);
      expect(result.keyEncryptionInputs[0].keyId).toBe(keyId);
      expect(result.keyEncryptionInputs[0].publicKey).toBe(publicKey);
      expect(result.keyEncryptionInputs[0].derivationScheme).toBe(KeyDerivationScheme.ModulePath);
    });
  });

  describe('encryptAndComputeCid', () => {
    it('should encrypt plaintext and return encrypted data with CID', async () => {
      const plaintext = new TextEncoder().encode('hello world');
      const dek = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(16));

      const result = await encryptAndComputeCid(plaintext, dek, iv);

      expect(result.encryptedBytes).toBeInstanceOf(Uint8Array);
      expect(result.encryptedBytes.length).toBeGreaterThan(0);
      expect(typeof result.dataCid).toBe('string');
      expect(result.dataCid.length).toBeGreaterThan(0);
      expect(result.dataSize).toBe(result.encryptedBytes.length);
    });
  });

  describe('buildKmsDecryptCallback', () => {
    it('should return a KeyDecrypter with correct rootKeyId and derivationScheme', () => {
      const mockAgent = {
        keyManager: {
          unwrapContentKey: sinon.stub().resolves(new Uint8Array(32)),
        },
      } as any;

      const result = buildKmsDecryptCallback(
        mockAgent, 'root-key-id', 'key-uri', KeyDerivationScheme.ModulePath,
      );

      expect(result.rootKeyId).toBe('root-key-id');
      expect(result.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
      expect(typeof result.decrypt).toBe('function');
    });

    it('should call keyManager.unwrapContentKey when decrypt is called', async () => {
      const unwrapContentKeyStub = sinon.stub().resolves(new Uint8Array(32));
      const mockAgent = {
        keyManager: { unwrapContentKey: unwrapContentKeyStub },
      } as any;

      const decrypter = buildKmsDecryptCallback(mockAgent, 'root-key-id', 'key-uri', KeyDerivationScheme.ModulePath);

      const mockPayload = {
        encryptedKey       : new Uint8Array(48),
        ephemeralPublicKey : { kty: 'OKP', crv: 'X25519', x: 'mock-x' } as any,
      };

      await decrypter.decrypt(['path', 'to', 'key'], mockPayload);

      expect(unwrapContentKeyStub.calledOnce).toBe(true);
      expect(unwrapContentKeyStub.firstCall.args[0]).toEqual({
        keyUri             : 'key-uri',
        derivationPath     : ['path', 'to', 'key'],
        encryptedKey       : mockPayload.encryptedKey,
        ephemeralPublicKey : mockPayload.ephemeralPublicKey,
      });
    });
  });

  describe('buildModulePathSubtreeDecrypter', () => {
    it('should return a KeyDecrypter with correct rootKeyId and derivationScheme', () => {
      const modulePathKey: DerivedPrivateJwk = {
        rootKeyId         : 'ctx-root-key',
        derivationScheme  : KeyDerivationScheme.ModulePath,
        derivedPrivateKey : { kty: 'OKP', crv: 'X25519', x: 'x', d: 'd' } as any,
      };

      const result = buildModulePathSubtreeDecrypter(modulePathKey);

      expect(result.rootKeyId).toBe('ctx-root-key');
      expect(result.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
      expect(typeof result.decrypt).toBe('function');
    });
  });

  describe('decryptRecordData', () => {
    it('should throw a wrapped error when record decryption fails', async () => {
      const dwnSdk = await import('@enbox/dwn-sdk-js');
      sinon.stub(dwnSdk.Records, 'decrypt').rejects(new Error('bad cipher'));

      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id                 : 'did:example:alice',
              keyAgreement       : ['#enc'],
              verificationMethod : [{
                id           : 'did:example:alice#enc',
                type         : 'JsonWebKey2020',
                controller   : 'did:example:alice',
                publicKeyJwk : { kty: 'OKP', crv: 'X25519', x: 'AAAA' },
              }],
            },
            didResolutionMetadata: {},
          }),
        },
        keyManager: {
          getKeyUri        : sinon.stub().resolves('key-uri-1'),
          unwrapContentKey : sinon.stub(),
        },
      } as any;

      const recordsWrite = {
        recordId   : 'rec-fail-read',
        contextId  : 'rec-fail-read',
        descriptor : { module: 'https://example.com/module', modulePath: 'note' },
        encryption : {
          keyEncryption: [{
            derivationScheme : KeyDerivationScheme.ModulePath,
            keyId            : 'did:example:alice#enc',
          }],
        },
      } as any;

      await expect(
        decryptRecordData({
          agent      : mockAgent,
          author     : 'did:example:alice',
          dataStream : new ReadableStream(),
          recordsWrite,
          target     : 'did:example:alice',
        })
      ).rejects.toThrow('AgentDwnApi: Failed to decrypt record \'rec-fail-read\'');
    });

    it('should decrypt an encryption-control record when its message carries an envelope', async () => {
      const storedBytes = new Uint8Array([1, 2, 3]);
      const decryptedBytes = new Uint8Array([4, 5, 6]);
      const decryptStub = sinon.stub(Records, 'decrypt').resolves(DataStream.fromBytes(decryptedBytes));
      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id                 : 'did:example:alice',
              keyAgreement       : ['#enc'],
              verificationMethod : [{
                id           : 'did:example:alice#enc',
                type         : 'JsonWebKey2020',
                controller   : 'did:example:alice',
                publicKeyJwk : { kty: 'OKP', crv: 'X25519', x: 'AAAA' },
              }],
            },
            didResolutionMetadata: {},
          }),
        },
        keyManager: {
          getKeyUri        : sinon.stub().resolves('key-uri-1'),
          unwrapContentKey : sinon.stub(),
        },
      } as any;
      const recordsWrite = {
        recordId   : 'delivery-record',
        contextId  : 'delivery-record',
        descriptor : {
          module     : 'https://example.com/module',
          modulePath : ENCRYPTION_CONTROL_DELIVERY_PATH,
        },
        encryption: {
          keyEncryption: [{
            derivationScheme : KeyDerivationScheme.ModulePath,
            keyId            : 'did:example:alice#enc',
          }],
        },
      } as any;

      const dataStream = await decryptRecordData({
        agent      : mockAgent,
        author     : 'did:example:alice',
        dataStream : DataStream.fromBytes(storedBytes),
        recordsWrite,
        target     : 'did:example:alice',
      });

      expect(decryptStub.calledOnce).toBe(true);
      expect(await DataStream.toBytes(dataStream)).toEqual(decryptedBytes);
    });

    it('should pass plaintext records through unchanged', async () => {
      const storedBytes = new Uint8Array([4, 5, 6]);
      const dataStream = await decryptRecordData({
        agent        : {} as any,
        author       : 'did:example:alice',
        dataStream   : DataStream.fromBytes(storedBytes),
        recordsWrite : {
          recordId   : 'plaintext-record',
          descriptor : { module: 'https://example.com/module', modulePath: 'note' },
        } as any,
        target: 'did:example:alice',
      });

      expect(await DataStream.toBytes(dataStream)).toEqual(storedBytes);
    });

    describe('audience decrypt failure taxonomy for role-wrapped records', () => {
      const TAXONOMY_MODULE = 'https://modules.example.com';

      function makeRoleWrappedReadReply(keyId: string = 'wrapped-role-key'): any {
        return {
          status : { code: 200 },
          entry  : {
            recordsWrite: {
              recordId   : 'rec-role-wrapped',
              contextId  : 'rec-role-wrapped',
              descriptor : { module: TAXONOMY_MODULE, modulePath: 'note' },
              encryption : {
                keyEncryption: [{
                  algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                  derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
                  keyId,
                  module           : TAXONOMY_MODULE,
                  rolePath         : 'admin',
                }],
              },
            },
            data: new ReadableStream(),
          },
        };
      }

      function makeRecipientAgent(
        sendDwnRequest: sinon.SinonStub,
        processDwnRequest?: sinon.SinonStub,
        options: { locallyManagedSource?: boolean } = {},
      ): any {
        const process = processDwnRequest ?? sinon.stub().resolves({ reply: { status: { code: 200, detail: 'OK' }, entries: [] } });
        const keyAgreement = { publicKeyJwk: { kty: 'OKP', crv: 'X25519', x: 'A'.repeat(43) } };
        process.withArgs(sinon.match({ messageType: DwnInterface.ModulesQuery })).resolves({
          reply: { status  : { code: 200, detail: 'OK' }, entries : [{ descriptor: { definition: {
            module        : TAXONOMY_MODULE, published     : true, $keyAgreement : keyAgreement,
            types         : { note: { encryptionRequired: true }, admin: {}, collaborator: {}, viewer: {} },
            structure     : {
              admin        : { $role: true, $keyAgreement: keyAgreement },
              collaborator : { $role: true, $keyAgreement: keyAgreement },
              viewer       : { $role: true, $keyAgreement: keyAgreement },
              note         : { $keyAgreement: keyAgreement, $actions: ['admin', 'collaborator', 'viewer'].map(role => ({ role, can: ['read'] })) },
            },
          } } }] },
        });
        return {
          did: {
            // Whether the source tenant counts as one of this agent's own (locally managed) tenants.
            get: sinon.stub().resolves(
              options.locallyManagedSource === true ? { uri: 'did:example:alice' } : undefined,
            ),
            resolve: sinon.stub().resolves({
              didDocument: {
                id                 : 'did:example:bob',
                keyAgreement       : ['#enc'],
                verificationMethod : [{
                  id           : 'did:example:bob#enc',
                  type         : 'JsonWebKey2020',
                  controller   : 'did:example:bob',
                  publicKeyJwk : { kty: 'OKP', crv: 'X25519', x: 'AAAA' },
                }],
              },
              didResolutionMetadata: {},
            }),
          },
          keyManager: {
            derivePrivateKeyBytes : sinon.stub().resolves(crypto.getRandomValues(new Uint8Array(32))),
            getKeyUri             : sinon.stub().resolves('key-uri-bob'),
          },
          processDwnRequest: process,
          sendDwnRequest,
        };
      }

      /** Routes local queries through `route(filter)`; returning an Error throws it, `undefined` yields 200-empty. */
      function routeLocalQueries(route: (filter: any) => unknown): sinon.SinonStub {
        return sinon.stub().callsFake(async (request: any): Promise<unknown> => {
          const resolved = route(request.messageParams?.filter ?? {});
          if (resolved instanceof Error) {
            throw resolved;
          }
          return resolved ?? { reply: { status: { code: 200, detail: 'OK' }, entries: [] } };
        });
      }

      /** Routes local queries by their filter's `modulePath`; unrouted paths get a 200-empty reply. */
      function routeLocalQueriesByModulePath(routes: Record<string, unknown>): sinon.SinonStub {
        return routeLocalQueries((filter): unknown => routes[filter.modulePath]);
      }

      function makeAudienceQueryReply(keyId: string, publicKeyJwk: Record<string, unknown>, rolePath: string = 'admin'): any {
        const payload = {
          module           : TAXONOMY_MODULE,
          rolePath,
          contextId        : '',
          keyId,
          publicKeyJwk,
          sealedPrivateKey : {},
        };
        return { reply: { status  : { code: 200, detail: 'OK' }, entries : [{
          recordId   : `audience-${keyId}`,
          descriptor : {
            module     : TAXONOMY_MODULE,
            modulePath : ENCRYPTION_CONTROL_AUDIENCE_PATH,
            tags       : { module: TAXONOMY_MODULE, rolePath, contextId: '', keyId },
          },
          encodedData: Encoder.bytesToBase64Url(Encoder.objectToBytes(payload)),
        }] } };
      }

      function makeMultiRoleWrappedReadReply(entries: { keyId: string; rolePath: string }[]): any {
        return {
          status : { code: 200 },
          entry  : {
            recordsWrite: {
              recordId   : 'rec-multi-role',
              contextId  : 'rec-multi-role',
              descriptor : { module: TAXONOMY_MODULE, modulePath: 'note' },
              encryption : {
                keyEncryption: entries.map((entry): Record<string, unknown> => ({
                  algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                  derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
                  keyId            : entry.keyId,
                  module           : TAXONOMY_MODULE,
                  rolePath         : entry.rolePath,
                })),
              },
            },
            data: new ReadableStream(),
          },
        };
      }

      /** The read-through's "tenant advertises no remote DWN" shape: a local-only DID. */
      function noRemoteServiceStub(): sinon.SinonStub {
        return sinon.stub().rejects(new Error('AgentDwnApi: DID Service is missing or malformed in DID Document.'));
      }

      const recipientDataAccess = {
        author : 'did:example:bob',
        target : 'did:example:alice',
      } as any;

      async function catchDecryptErrorForData(mockAgent: any, reply: any, dataAccess: any = recipientDataAccess): Promise<AudienceDecryptError> {
        let caught: unknown;
        try {
          await decryptRecordData({
            agent          : mockAgent,
            author         : dataAccess.author,
            dataStream     : reply.entry.data,
            delegatedGrant : dataAccess.delegatedGrant,
            granteeDid     : dataAccess.granteeDid,
            recordsWrite   : reply.entry.recordsWrite,
            target         : dataAccess.target,
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(AudienceDecryptError);
        return caught as AudienceDecryptError;
      }

      async function catchDecryptError(mockAgent: any, keyId?: string): Promise<AudienceDecryptError> {
        return catchDecryptErrorForData(mockAgent, makeRoleWrappedReadReply(keyId));
      }

      async function stubDecryptRejection(): Promise<void> {
        const dwnSdk = await import('@enbox/dwn-sdk-js');
        sinon.stub(dwnSdk.Records, 'decrypt').rejects(new Error('no matching key encryption entry in test'));
      }

      async function decryptAndCatch(mockAgent: any): Promise<AudienceDecryptError> {
        await stubDecryptRejection();
        return catchDecryptError(mockAgent);
      }

      /**
       * Builds a role-verification scenario: a real audience key, a delivery that decrypts to it,
       * and routed local queries whose role lookup returns `roleReply` (an Error value throws).
       * `Records.decrypt` is stubbed so only the delivery opens.
       */
      async function makeRoleVerificationAgent(
        roleReply: unknown,
        options: { locallyManagedSource?: boolean } = {},
      ): Promise<{ mockAgent: any; keyId: string }> {
        const audienceKey = await generateAudienceKey({ contextId: '', module: TAXONOMY_MODULE, rolePath: 'admin' });
        const deliveryMessage = {
          recordId   : 'delivery-role-check',
          descriptor : {
            module     : TAXONOMY_MODULE,
            modulePath : ENCRYPTION_CONTROL_DELIVERY_PATH,
            recipient  : 'did:example:bob',
            tags       : {
              module             : TAXONOMY_MODULE,
              rolePath           : 'admin',
              contextId          : '',
              keyId              : audienceKey.keyId,
              recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
            },
          },
          encodedData: Encoder.bytesToBase64Url(new Uint8Array([1])),
        };
        const deliveryPayload = {
          module      : TAXONOMY_MODULE,
          rolePath    : 'admin',
          contextId   : '',
          keyId       : audienceKey.keyId,
          keyMaterial : audienceKey.keyMaterial,
        };
        const dwnSdk = await import('@enbox/dwn-sdk-js');
        sinon.stub(dwnSdk.Records, 'decrypt').callsFake(async (message: any): Promise<any> => {
          if (message.recordId === 'delivery-role-check') {
            return DataStream.fromBytes(Encoder.objectToBytes(deliveryPayload));
          }
          throw new Error('no matching key encryption entry in test');
        });
        const mockAgent = makeRecipientAgent(noRemoteServiceStub(), routeLocalQueriesByModulePath({
          [ENCRYPTION_CONTROL_AUDIENCE_PATH] : makeAudienceQueryReply(audienceKey.keyId, audienceKey.keyMaterial.publicKeyJwk as any),
          [ENCRYPTION_CONTROL_DELIVERY_PATH] : { reply: { status: { code: 200, detail: 'OK' }, entries: [deliveryMessage] } },
          'admin'                            : roleReply,
        }), options);
        return { keyId: audienceKey.keyId, mockAgent };
      }

      it('should classify an unreachable remote during the audience lookup as remote-unverifiable', async () => {
        const mockAgent = makeRecipientAgent(sinon.stub().rejects(new Error('remote transport down in test')));

        const decryptError = await decryptAndCatch(mockAgent);

        expect(decryptError.cause).toBe('remote-unverifiable');
        expect(decryptError.detail).toContain('no audience record');
        expect(decryptError.recordId).toBe('rec-role-wrapped');
        expect(decryptError.module).toBe(TAXONOMY_MODULE);
        expect(decryptError.recipientDid).toBe('did:example:bob');
      });

      it('should fall back to cause unknown when audience absence is authoritative and no current audience is visible', async () => {
        const mockAgent = makeRecipientAgent(sinon.stub().resolves({ reply: { status: { code: 200, detail: 'OK' }, entries: [] } }));

        const decryptError = await decryptAndCatch(mockAgent);

        expect(decryptError.cause).toBe('unknown');
        expect(decryptError.detail).toContain('Original error');
      });

      it('should classify a non-200 audience lookup on a local-only DID as remote-unverifiable', async () => {
        const mockAgent = makeRecipientAgent(noRemoteServiceStub(), routeLocalQueriesByModulePath({
          [ENCRYPTION_CONTROL_AUDIENCE_PATH]: { reply: { status: { code: 401, detail: 'Unauthorized' } } },
        }));

        const decryptError = await decryptAndCatch(mockAgent);

        expect(decryptError.cause).toBe('remote-unverifiable');
        expect(decryptError.detail).toContain('audience lookup');
        expect(decryptError.detail).toContain('status 401');
      });

      it('should classify a non-200 delivery lookup on a local-only DID as remote-unverifiable, not delivery-missing', async () => {
        const mockAgent = makeRecipientAgent(noRemoteServiceStub(), routeLocalQueriesByModulePath({
          [ENCRYPTION_CONTROL_AUDIENCE_PATH] : makeAudienceQueryReply('wrapped-role-key', { kty: 'OKP', crv: 'X25519', x: 'AAAA' }),
          [ENCRYPTION_CONTROL_DELIVERY_PATH] : { reply: { status: { code: 401, detail: 'Unauthorized' } } },
        }));

        const decryptError = await decryptAndCatch(mockAgent);

        expect(decryptError.cause).toBe('remote-unverifiable');
        expect(decryptError.cause).not.toBe('delivery-missing');
        expect(decryptError.detail).toContain('$encryption/delivery lookup');
        expect(decryptError.detail).toContain('status 401');
      });

      it('should classify a non-200 role lookup on a local-only DID as remote-unverifiable, not role-not-held', async () => {
        // A real audience key so the delivered payload passes key-material verification and the
        // flow reaches the role-assignment lookup, whose local reply is a 500.
        const { mockAgent, keyId } = await makeRoleVerificationAgent({ reply: { status: { code: 500, detail: 'Internal Server Error' } } });

        const decryptError = await catchDecryptError(mockAgent, keyId);

        expect(decryptError.cause).toBe('remote-unverifiable');
        expect(decryptError.detail).toContain('could not be verified');
        expect(decryptError.detail).not.toContain('not an active holder');
      });

      describe('foreign-tenant emptiness with no remote to consult (remote skipped)', () => {
        it('should classify a foreign tenant delivery emptiness as remote-unverifiable, not delivery-missing', async () => {
          const mockAgent = makeRecipientAgent(noRemoteServiceStub(), routeLocalQueriesByModulePath({
            [ENCRYPTION_CONTROL_AUDIENCE_PATH]: makeAudienceQueryReply('wrapped-role-key', { kty: 'OKP', crv: 'X25519', x: 'AAAA' }),
          }));

          const decryptError = await decryptAndCatch(mockAgent);

          expect(decryptError.cause).toBe('remote-unverifiable');
          expect(decryptError.cause).not.toBe('delivery-missing');
          expect(decryptError.detail).toContain(`source tenant's remote DWN could not be consulted`);
        });

        it('should keep delivery-missing when the empty source tenant is locally managed', async () => {
          const mockAgent = makeRecipientAgent(noRemoteServiceStub(), routeLocalQueriesByModulePath({
            [ENCRYPTION_CONTROL_AUDIENCE_PATH]: makeAudienceQueryReply('wrapped-role-key', { kty: 'OKP', crv: 'X25519', x: 'AAAA' }),
          }), { locallyManagedSource: true });

          const decryptError = await decryptAndCatch(mockAgent);

          expect(decryptError.cause).toBe('delivery-missing');
          expect(decryptError.detail).toContain('no $encryption/delivery record wraps');
        });

        it('should classify a foreign tenant role emptiness as remote-unverifiable, not role-not-held', async () => {
          const { mockAgent, keyId } = await makeRoleVerificationAgent({ reply: { status: { code: 200, detail: 'OK' }, entries: [] } });

          const decryptError = await catchDecryptError(mockAgent, keyId);

          expect(decryptError.cause).toBe('remote-unverifiable');
          expect(decryptError.detail).toContain('could not be verified');
          expect(decryptError.detail).not.toContain('not an active holder');
        });

        it('should keep role-not-held when the empty source tenant is locally managed', async () => {
          const { mockAgent, keyId } = await makeRoleVerificationAgent(
            { reply: { status: { code: 200, detail: 'OK' }, entries: [] } },
            { locallyManagedSource: true },
          );

          const decryptError = await catchDecryptError(mockAgent, keyId);

          expect(decryptError.cause).toBe('role-not-held');
          expect(decryptError.detail).toContain('not an active holder');
        });

        it('should classify a foreign tenant audience emptiness as remote-unverifiable instead of probing a stale replica', async () => {
          const mockAgent = makeRecipientAgent(noRemoteServiceStub());

          const decryptError = await decryptAndCatch(mockAgent);

          expect(decryptError.cause).toBe('remote-unverifiable');
          expect(decryptError.detail).toContain('no audience record');
        });
      });

      describe('multi-route aggregation across role-audience entries', () => {
        const K1 = 'collaborator-key';
        const K2 = 'viewer-key';

        function makeReviewerReproAgent(): any {
          // Collaborator: authoritative 200-empty delivery lookup (remote answers) → definitive
          // delivery-missing. Viewer: local 401 with the remote unreachable → unverifiable.
          const localRouter = routeLocalQueries((filter): unknown => {
            const rolePath = filter.tags?.rolePath;
            if (filter.modulePath === ENCRYPTION_CONTROL_AUDIENCE_PATH) {
              return rolePath === 'collaborator'
                ? makeAudienceQueryReply(K1, { kty: 'OKP', crv: 'X25519', x: 'AAAA' }, 'collaborator')
                : makeAudienceQueryReply(K2, { kty: 'OKP', crv: 'X25519', x: 'BBBB' }, 'viewer');
            }
            if (filter.modulePath === ENCRYPTION_CONTROL_DELIVERY_PATH && rolePath === 'viewer') {
              return { reply: { status: { code: 401, detail: 'Unauthorized' } } };
            }
            return undefined;
          });
          const sendRouter = sinon.stub().callsFake(async (request: any): Promise<unknown> => {
            if (request.messageParams?.filter?.tags?.rolePath === 'viewer') {
              throw new Error('remote transport down in test');
            }
            return { reply: { status: { code: 200, detail: 'OK' }, entries: [] } };
          });
          return makeRecipientAgent(sendRouter, localRouter);
        }

        it('should report remote-unverifiable when one route is definitive and another is unverifiable', async () => {
          await stubDecryptRejection();
          const decryptError = await catchDecryptErrorForData(makeReviewerReproAgent(), makeMultiRoleWrappedReadReply([
            { keyId: K1, rolePath: 'collaborator' },
            { keyId: K2, rolePath: 'viewer' },
          ]));

          expect(decryptError.cause).toBe('remote-unverifiable');
          expect(decryptError.detail).toContain('Role routes:');
          expect(decryptError.detail).toContain('collaborator: delivery-missing');
          expect(decryptError.detail).toContain('viewer: remote-unverifiable');
        });

        it('should report remote-unverifiable in the reverse entry order too', async () => {
          await stubDecryptRejection();
          const decryptError = await catchDecryptErrorForData(makeReviewerReproAgent(), makeMultiRoleWrappedReadReply([
            { keyId: K2, rolePath: 'viewer' },
            { keyId: K1, rolePath: 'collaborator' },
          ]));

          expect(decryptError.cause).toBe('remote-unverifiable');
          expect(decryptError.detail).toContain('collaborator: delivery-missing');
          expect(decryptError.detail).toContain('viewer: remote-unverifiable');
        });

        it('should report the most specific definitive cause when every route is a definitive dead-end', async () => {
          // Collaborator: authoritative delivery-missing. Viewer: its exact audience is gone but
          // the tuple's current audience is a different key → audience-superseded.
          const localRouter = routeLocalQueries((filter): unknown => {
            const rolePath = filter.tags?.rolePath;
            const isExactAudienceLookup = filter.tags?.keyId !== undefined;
            if (filter.modulePath === ENCRYPTION_CONTROL_AUDIENCE_PATH && rolePath === 'collaborator') {
              return makeAudienceQueryReply(K1, { kty: 'OKP', crv: 'X25519', x: 'AAAA' }, 'collaborator');
            }
            if (filter.modulePath === ENCRYPTION_CONTROL_AUDIENCE_PATH && rolePath === 'viewer') {
              return isExactAudienceLookup
                ? { reply: { status: { code: 200, detail: 'OK' }, entries: [] } }
                : makeAudienceQueryReply('viewer-current-key', { kty: 'OKP', crv: 'X25519', x: 'CCCC' }, 'viewer');
            }
            return undefined;
          });
          const mockAgent = makeRecipientAgent(
            sinon.stub().resolves({ reply: { status: { code: 200, detail: 'OK' }, entries: [] } }),
            localRouter,
          );
          await stubDecryptRejection();

          const decryptError = await catchDecryptErrorForData(mockAgent, makeMultiRoleWrappedReadReply([
            { keyId: K1, rolePath: 'collaborator' },
            { keyId: K2, rolePath: 'viewer' },
          ]));

          expect(decryptError.cause).toBe('audience-superseded');
          expect(decryptError.detail).toContain(`current audience key is 'viewer-current-key'`);
          expect(decryptError.detail).toContain('collaborator: delivery-missing');
          expect(decryptError.detail).toContain('viewer: audience-superseded');
        });
      });

      describe('fail-safe diagnostic lookups', () => {
        it('should record an audience lookup rejection as remote-unverifiable instead of throwing raw', async () => {
          const mockAgent = makeRecipientAgent(noRemoteServiceStub(), routeLocalQueries((filter): unknown =>
            filter.modulePath === ENCRYPTION_CONTROL_AUDIENCE_PATH ? new Error('audience lookup exploded in test') : undefined,
          ));

          const decryptError = await decryptAndCatch(mockAgent);

          expect(decryptError.cause).toBe('remote-unverifiable');
          expect(decryptError.detail).toContain('audience lookup for role-audience key');
          expect(decryptError.detail).toContain('audience lookup exploded in test');
        });

        it('should record a delivery lookup rejection as remote-unverifiable instead of throwing raw', async () => {
          const mockAgent = makeRecipientAgent(noRemoteServiceStub(), routeLocalQueries((filter): unknown => {
            if (filter.modulePath === ENCRYPTION_CONTROL_AUDIENCE_PATH) {
              return makeAudienceQueryReply('wrapped-role-key', { kty: 'OKP', crv: 'X25519', x: 'AAAA' });
            }
            return filter.modulePath === ENCRYPTION_CONTROL_DELIVERY_PATH ? new Error('delivery lookup exploded in test') : undefined;
          }));

          const decryptError = await decryptAndCatch(mockAgent);

          expect(decryptError.cause).toBe('remote-unverifiable');
          expect(decryptError.detail).toContain('$encryption/delivery lookup for role-audience key');
          expect(decryptError.detail).toContain('delivery lookup exploded in test');
        });

        it('should classify an outright role lookup rejection as remote-unverifiable', async () => {
          const { mockAgent, keyId } = await makeRoleVerificationAgent(new Error('role lookup exploded in test'));

          const decryptError = await catchDecryptError(mockAgent, keyId);

          expect(decryptError.cause).toBe('remote-unverifiable');
          expect(decryptError.detail).toContain('could not be verified');
          expect(decryptError.detail).toContain('role lookup exploded in test');
        });

        it('should record a current-audience probe rejection as remote-unverifiable instead of throwing raw', async () => {
          const localRouter = routeLocalQueries((filter): unknown => {
            if (filter.modulePath !== ENCRYPTION_CONTROL_AUDIENCE_PATH) {
              return undefined;
            }
            return filter.tags?.keyId !== undefined
              ? { reply: { status: { code: 200, detail: 'OK' }, entries: [] } }
              : new Error('current-audience probe exploded in test');
          });
          const mockAgent = makeRecipientAgent(
            sinon.stub().resolves({ reply: { status: { code: 200, detail: 'OK' }, entries: [] } }),
            localRouter,
          );

          const decryptError = await decryptAndCatch(mockAgent);

          expect(decryptError.cause).toBe('remote-unverifiable');
          expect(decryptError.detail).toContain('current-audience probe');
          expect(decryptError.detail).toContain('probe exploded in test');
        });

        it('should wrap resolution failures outside the role-audience path into AudienceDecryptError', async () => {
          const mockAgent = {
            did: {
              get     : sinon.stub().resolves(undefined),
              resolve : sinon.stub().rejects(new Error('resolver exploded in test')),
            },
            keyManager        : { getKeyUri: sinon.stub().resolves('key-uri') },
            processDwnRequest : sinon.stub().resolves({ reply: { status: { code: 200, detail: 'OK' }, entries: [] } }),
            sendDwnRequest    : noRemoteServiceStub(),
          };
          const ownerDataAccess = {
            author : 'did:example:alice',
            target : 'did:example:alice',
          } as any;

          const decryptError = await catchDecryptErrorForData(mockAgent, makeRoleWrappedReadReply(), ownerDataAccess);

          expect(decryptError.cause).toBe('unknown');
          expect(decryptError.message).toContain('Failed to decrypt record');
          expect(decryptError.detail).toContain('resolver exploded in test');
        });
      });
    });

    it('should decrypt record data using delivered delegate keys without owner KMS fallback', async () => {
      const owner = await TestDataGenerator.generateDidKeyPersona();
      const module = 'https://example.com/delegate-delivered-key';
      const plaintext = Encoder.stringToBytes('delivered key plaintext');
      const rootKey: DerivedPrivateJwk = {
        rootKeyId         : owner.keyId,
        derivationScheme  : KeyDerivationScheme.ModulePath,
        derivedPrivateKey : owner.encryptionKeyPair.privateJwk,
      };
      const rootPrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: rootKey.derivedPrivateKey });
      const moduleKeyPath = [KeyDerivationScheme.ModulePath, module];
      const moduleKeyBytes = await HdKey.derivePrivateKeyBytes(rootPrivateKeyBytes, moduleKeyPath);
      const moduleKey: DerivedPrivateJwk = {
        rootKeyId         : owner.keyId,
        derivationScheme  : KeyDerivationScheme.ModulePath,
        derivationPath    : moduleKeyPath,
        derivedPrivateKey : await X25519.bytesToPrivateKey({ privateKeyBytes: moduleKeyBytes }) as PrivateKeyJwk,
      };
      const leafPrivateKeyBytes = await HdKey.derivePrivateKeyBytes(moduleKeyBytes, ['note']);
      const leafPrivateKey = await X25519.bytesToPrivateKey({ privateKeyBytes: leafPrivateKeyBytes });
      const leafPublicKey = await X25519.getPublicKey({ key: leafPrivateKey });

      const dataEncryptionKey = crypto.getRandomValues(new Uint8Array(32));
      const dataEncryptionInitializationVector = crypto.getRandomValues(new Uint8Array(16));
      const encryptedData = await Encryption.encrypt(
        ContentEncryptionAlgorithm.A256CTR,
        dataEncryptionKey,
        dataEncryptionInitializationVector,
        plaintext,
      );
      const encryptionInput = buildEncryptionInput(
        dataEncryptionKey,
        dataEncryptionInitializationVector,
        await Encryption.getKeyId(leafPublicKey),
        leafPublicKey,
        KeyDerivationScheme.ModulePath,
      );
      const recordsWrite = await TestDataGenerator.generateRecordsWrite({
        author     : owner,
        data       : encryptedData,
        encryptionInput,
        module,
        modulePath : 'note',
      });
      const mockAgent = {
        keyManager: {
          getKeyUri        : sinon.stub().rejects(new Error('owner KMS fallback should not be used')),
          unwrapContentKey : sinon.stub().rejects(new Error('owner KMS fallback should not be used')),
        },
      } as any;
      const delegateCache = {
        get: sinon.stub().returns([{
          derivedPrivateKey : moduleKey,
          grantorDid        : owner.did,
          module,
          scope             : { kind: 'module' },
        }]),
      };

      const decryptedData = await decryptRecordData({
        agent                      : mockAgent,
        author                     : owner.did,
        dataStream                 : DataStream.fromBytes(encryptedData),
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite               : recordsWrite.message,
        target                     : owner.did,
      });

      expect(mockAgent.keyManager.getKeyUri.called).toBe(false);
      expect(mockAgent.keyManager.unwrapContentKey.called).toBe(false);
      expect(Encoder.bytesToString(await DataStream.toBytes(decryptedData))).toBe('delivered key plaintext');
    });
  });

  describe('resolveAudienceDecryptionKey', () => {
    it('should prioritize the invoked role delivery for member delegates', async () => {
      const module = 'https://example.com/member-delegate-delivery';
      const rolePath = 'chat/member';
      const contextId = 'chat-root';
      const sourceDid = 'did:example:alice';
      const recipientDid = 'did:example:bob';
      const granteeDid = 'did:example:bob-delegate';
      const delegatedGrant = (await TestDataGenerator.generateGrantCreate({
        author    : await TestDataGenerator.generateDidKeyPersona(),
        grantedTo : await TestDataGenerator.generateDidKeyPersona(),
        delegated : true,
        scope     : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module },
      })).dataEncodedMessage;
      const audiencePrivateKeyJwk = await X25519.generateKey();
      const audiencePublicKeyJwk = await X25519.getPublicKey({ key: audiencePrivateKeyJwk });
      const audienceKeyId = await Encryption.getKeyId(audiencePublicKeyJwk);
      const delegateRootPrivateKey = await X25519.generateKey();
      const delegateRootPublicKey = await X25519.getPublicKey({ key: delegateRootPrivateKey });
      const delegateRootPrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: delegateRootPrivateKey });
      const audiencePayload = {
        module,
        rolePath,
        contextId,
        keyId            : audienceKeyId,
        publicKeyJwk     : audiencePublicKeyJwk,
        sealedPrivateKey : {
          algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme   : 'seal',
          encryptedKey       : Encoder.bytesToBase64Url(new Uint8Array([1, 2, 3])),
          ephemeralPublicKey : audiencePublicKeyJwk,
          keyId              : 'seal-key-id',
        },
      };
      const audienceMessage = {
        recordId    : 'audience-record',
        encodedData : Encoder.bytesToBase64Url(Encoder.objectToBytes(audiencePayload)),
        descriptor  : {
          module,
          modulePath : ENCRYPTION_CONTROL_AUDIENCE_PATH,
          tags       : {
            module,
            rolePath,
            contextId,
            keyId: audienceKeyId,
          },
        },
      } as unknown as RecordsWriteMessage & { encodedData: string };
      const deliveryPayload = {
        module,
        rolePath,
        contextId,
        keyId       : audienceKeyId,
        keyMaterial : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
          keyId            : audienceKeyId,
          privateKeyJwk    : audiencePrivateKeyJwk,
          publicKeyJwk     : audiencePublicKeyJwk,
        },
      };
      const deliveryMessage = {
        recordId    : 'delivery-record',
        encodedData : Encoder.bytesToBase64Url(new Uint8Array([9, 9, 9])),
        descriptor  : {
          recipient  : recipientDid,
          module,
          modulePath : ENCRYPTION_CONTROL_DELIVERY_PATH,
          tags       : {
            module,
            rolePath,
            contextId,
            keyId              : audienceKeyId,
            recipientAuthority : EncryptionControlDeliveryRecipientAuthority.RoleHolder,
          },
        },
      } as unknown as RecordsWriteMessage & { encodedData: string };
      const roleMessage = {
        recordId   : 'role-record',
        contextId  : `${contextId}/role-record`,
        descriptor : {
          recipient  : recipientDid,
          module,
          modulePath : rolePath,
        },
      } as unknown as RecordsWriteMessage;
      let deliveryAvailable = true;
      const processDwnRequest = sinon.stub().callsFake(async (request: any): Promise<any> => {
        const filter = request.messageParams.filter;
        if (request.messageType === DwnInterface.ModulesQuery) {
          const keyAgreement = { publicKeyJwk: audiencePublicKeyJwk };
          return { reply: { status  : { code: 200, detail: 'OK' }, entries : [{ descriptor: { definition: {
            module, published     : true, $keyAgreement : keyAgreement,
            types         : { chat: {}, member: {}, admin: {}, message: { encryptionRequired: true } },
            structure     : { chat: {
              $keyAgreement : keyAgreement,
              member        : { $role: true, $keyAgreement: keyAgreement },
              admin         : { $role: true, $keyAgreement: keyAgreement },
              message       : { $keyAgreement: keyAgreement, $actions: [{ role: rolePath, can: ['read'] }, { role: 'chat/admin', can: ['read'] }] },
            } },
          } } }] } };
        }

        if (request.messageType === DwnInterface.RecordsQuery && filter.modulePath === ENCRYPTION_CONTROL_AUDIENCE_PATH) {
          return {
            reply: {
              status  : { code: 200, detail: 'OK' },
              entries : [audienceMessage],
            },
          };
        }

        if (request.messageType === DwnInterface.RecordsQuery && filter.modulePath === ENCRYPTION_CONTROL_DELIVERY_PATH) {
          return {
            reply: {
              status  : { code: 200, detail: 'OK' },
              entries : deliveryAvailable && filter.recipient === recipientDid ? [deliveryMessage] : [],
            },
          };
        }

        if (request.messageType === DwnInterface.RecordsQuery && filter.modulePath === rolePath) {
          return {
            reply: {
              status  : { code: 200, detail: 'OK' },
              entries : [roleMessage],
            },
          };
        }

        return {
          reply: {
            status  : { code: 200, detail: 'OK' },
            entries : [],
          },
        };
      });
      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id                 : granteeDid,
              keyAgreement       : ['#enc'],
              verificationMethod : [{
                controller   : granteeDid,
                id           : `${granteeDid}#enc`,
                publicKeyJwk : delegateRootPublicKey,
                type         : 'JsonWebKey2020',
              }],
            },
            didResolutionMetadata: {},
          }),
        },
        keyManager: {
          derivePrivateKeyBytes: sinon.stub().callsFake(async ({ derivationPath }: { derivationPath: string[] }): Promise<Uint8Array> => {
            return HdKey.derivePrivateKeyBytes(delegateRootPrivateKeyBytes, derivationPath);
          }),
          getKeyUri: sinon.stub().resolves('delegate-key-uri'),
        },
        processDwnRequest,
        sendDwnRequest: sinon.stub().resolves({
          reply: {
            status  : { code: 200, detail: 'OK' },
            entries : [],
          },
        }),
      };
      const delegateDecryptionKeyCache = {
        get: sinon.stub().withArgs(`ddk~${granteeDid}`).returns([{
          derivedPrivateKey: {
            rootKeyId         : 'bob-grant-key',
            derivationScheme  : KeyDerivationScheme.ModulePath,
            derivedPrivateKey : delegateRootPrivateKey,
          },
          grantorDid : recipientDid,
          module,
          scope      : { kind: 'module' },
        }]),
        set: sinon.stub(),
      };
      sinon.stub(Records, 'decrypt').callsFake(async (): Promise<ReadableStream<Uint8Array>> =>
        DataStream.fromBytes(Encoder.objectToBytes(deliveryPayload))
      );

      const result = await resolveAudienceDecryptionKey({
        agent : mockAgent as any,
        sourceDid,
        recipientDid,
        granteeDid,
        delegatedGrant,
        delegateDecryptionKeyCache,
        module,
        contextId,
        rolePath,
        keyId : audienceKeyId,
      });
      const deliveryRecipients = processDwnRequest.getCalls()
        .map((call) => call.args[0])
        .filter((request) => request.messageParams?.filter?.modulePath === ENCRYPTION_CONTROL_DELIVERY_PATH);

      expect(result?.recipientDid).toBe(recipientDid);
      expect(result?.keyMaterial.keyId).toBe(audienceKeyId);
      expect(deliveryRecipients.map((request) => request.messageParams.filter.recipient)).toEqual([recipientDid]);
      expect(deliveryRecipients.map((request) => request.author)).toEqual([recipientDid]);
      expect(deliveryRecipients.map((request) => request.granteeDid)).toEqual([granteeDid]);
      expect(deliveryRecipients[0].messageParams.delegatedGrant).toBe(delegatedGrant);

      processDwnRequest.resetHistory();
      mockAgent.sendDwnRequest.resetHistory();
      const sharedRecordsWrite = {
        recordId   : 'shared-record',
        contextId,
        descriptor : { module, modulePath: 'chat/message' },
        encryption : {
          keyEncryption: [
            {
              derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
              keyId            : 'admin-key',
              module,
              rolePath         : 'chat/admin',
            },
            {
              derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
              keyId            : audienceKeyId,
              module,
              rolePath,
            },
          ],
        },
      } as unknown as RecordsWriteMessage;
      const decrypter = await resolveKeyDecrypter({
        agent        : mockAgent as any,
        authorDid    : recipientDid,
        delegatedGrant,
        delegateDecryptionKeyCache,
        granteeDid,
        moduleRole   : rolePath,
        recordsWrite : sharedRecordsWrite,
        targetDid    : sourceDid,
      });
      const dependencyRequests = [
        ...processDwnRequest.getCalls(),
        ...mockAgent.sendDwnRequest.getCalls(),
      ].map((call) => call.args[0]);

      expect(decrypter.derivationScheme).toBe(ROLE_AUDIENCE_DERIVATION_SCHEME);
      expect(dependencyRequests.filter((request) => request.messageParams?.filter?.tags?.rolePath === 'chat/admin')).toHaveLength(0);
      expect(dependencyRequests.filter((request) =>
        request.target === sourceDid &&
        request.messageParams?.filter?.module === EncryptionModule.uri
      )).toHaveLength(0);

      deliveryAvailable = false;
      processDwnRequest.resetHistory();
      mockAgent.sendDwnRequest.resetHistory();
      await expect(resolveKeyDecrypter({
        agent        : mockAgent as any,
        authorDid    : recipientDid,
        delegatedGrant,
        delegateDecryptionKeyCache,
        granteeDid,
        moduleRole   : rolePath,
        recordsWrite : sharedRecordsWrite,
        targetDid    : sourceDid,
      })).rejects.toThrow(`no audience key for invoked role '${rolePath}'`);

      const failedRequests = [
        ...processDwnRequest.getCalls(),
        ...mockAgent.sendDwnRequest.getCalls(),
      ].map((call) => call.args[0]);
      expect(failedRequests.filter((request) =>
        request.target === sourceDid &&
        request.messageParams?.filter?.module === EncryptionModule.uri
      )).toHaveLength(2);
      expect(failedRequests.filter((request) =>
        request.messageParams?.filter?.tags?.rolePath === 'chat/admin'
      )).toHaveLength(0);
    });
  });

  describe('getEncryptionKeyInfo', () => {
    it('should throw when DID resolution fails', async () => {
      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument           : undefined,
            didResolutionMetadata : { error: 'notFound' },
          }),
        },
      } as any;

      await expect(
        getEncryptionKeyInfo(mockAgent, 'did:example:missing')
      ).rejects.toThrow('Failed to resolve DID');
    });

    it('should throw when DID has no keyAgreement', async () => {
      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id                 : 'did:example:alice',
              verificationMethod : [],
            },
            didResolutionMetadata: {},
          }),
        },
      } as any;

      await expect(
        getEncryptionKeyInfo(mockAgent, 'did:example:alice')
      ).rejects.toThrow('does not have a keyAgreement');
    });

    it('should throw when keyAgreement has no publicKeyJwk', async () => {
      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id                 : 'did:example:alice',
              keyAgreement       : ['did:example:alice#enc'],
              verificationMethod : [{
                id         : 'did:example:alice#enc',
                type       : 'JsonWebKey2020',
                controller : 'did:example:alice',
                // no publicKeyJwk
              }],
            },
            didResolutionMetadata: {},
          }),
        },
      } as any;

      await expect(
        getEncryptionKeyInfo(mockAgent, 'did:example:alice')
      ).rejects.toThrow('does not contain a public key in JWK format');
    });

    it('should throw when keyAgreement key is not X25519', async () => {
      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id                 : 'did:example:alice',
              keyAgreement       : ['#enc'],
              verificationMethod : [{
                id           : 'did:example:alice#enc',
                type         : 'JsonWebKey2020',
                controller   : 'did:example:alice',
                publicKeyJwk : { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
              }],
            },
            didResolutionMetadata: {},
          }),
        },
      } as any;

      await expect(
        getEncryptionKeyInfo(mockAgent, 'did:example:alice')
      ).rejects.toThrow('requires \'X25519\'');
    });

    it('should resolve inline keyAgreement (non-string ref)', async () => {
      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id           : 'did:example:alice',
              keyAgreement : [{
                id           : 'did:example:alice#enc',
                type         : 'JsonWebKey2020',
                controller   : 'did:example:alice',
                publicKeyJwk : { kty: 'OKP', crv: 'X25519', x: 'AAAA' },
              }],
            },
            didResolutionMetadata: {},
          }),
        },
        keyManager: {
          getKeyUri: sinon.stub().resolves('key-uri-inline'),
        },
      } as any;

      const result = await getEncryptionKeyInfo(mockAgent, 'did:example:alice');
      expect(result.keyId).toBe('did:example:alice#enc');
      expect(result.keyUri).toBe('key-uri-inline');
      expect(result.publicKeyJwk.crv).toBe('X25519');
    });

    it('should resolve string keyAgreement ref without # fragment', async () => {
      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id                 : 'did:example:alice',
              keyAgreement       : ['enc'],
              verificationMethod : [{
                id           : 'did:example:alice#enc',
                type         : 'JsonWebKey2020',
                controller   : 'did:example:alice',
                publicKeyJwk : { kty: 'OKP', crv: 'X25519', x: 'BBBB' },
              }],
            },
            didResolutionMetadata: {},
          }),
        },
        keyManager: {
          getKeyUri: sinon.stub().resolves('key-uri-string-ref'),
        },
      } as any;

      const result = await getEncryptionKeyInfo(mockAgent, 'did:example:alice');
      expect(result.keyId).toBe('did:example:alice#enc');
    });
  });

  describe('hasAudienceSealCoverage', () => {
    it('should return false when the source tenant key is not available locally', async () => {
      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id                 : 'did:example:alice',
              keyAgreement       : ['#enc'],
              verificationMethod : [{
                id           : 'did:example:alice#enc',
                type         : 'JsonWebKey2020',
                controller   : 'did:example:alice',
                publicKeyJwk : { kty: 'OKP', crv: 'X25519', x: 'AAAA' },
              }],
            },
            didResolutionMetadata: {},
          }),
        },
        keyManager: {
          derivePrivateKeyBytes : sinon.stub().rejects(new Error('Key not found: urn:jwk:alice')),
          getKeyUri             : sinon.stub().resolves('urn:jwk:alice'),
        },
      } as any;

      const result = await hasAudienceSealCoverage({
        agent     : mockAgent,
        module    : 'https://example.org/modules/seal-coverage',
        rolePath  : 'member',
        sourceDid : 'did:example:alice',
      });

      expect(result).toBe(false);
    });
  });

  describe('getEncryptionKeyDeriver', () => {
    it('should return an EncryptionKeyDeriver with correct structure', async () => {
      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id                 : 'did:example:alice',
              keyAgreement       : ['#enc'],
              verificationMethod : [{
                id           : 'did:example:alice#enc',
                type         : 'JsonWebKey2020',
                controller   : 'did:example:alice',
                publicKeyJwk : { kty: 'OKP', crv: 'X25519', x: 'AAAA' },
              }],
            },
            didResolutionMetadata: {},
          }),
        },
        keyManager: {
          getKeyUri       : sinon.stub().resolves('key-uri-1'),
          derivePublicKey : sinon.stub().resolves({ kty: 'OKP', crv: 'X25519', x: 'derived' }),
        },
      } as any;

      const deriver = await getEncryptionKeyDeriver(mockAgent, 'did:example:alice');
      expect(deriver.rootKeyId).toBe('did:example:alice#enc');
      expect(deriver.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
      expect(typeof deriver.derivePublicKey).toBe('function');
    });
  });

  describe('getKeyDecrypter', () => {
    it('should return a KeyDecrypter with ModulePath derivation scheme', async () => {
      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id                 : 'did:example:alice',
              keyAgreement       : ['#enc'],
              verificationMethod : [{
                id           : 'did:example:alice#enc',
                type         : 'JsonWebKey2020',
                controller   : 'did:example:alice',
                publicKeyJwk : { kty: 'OKP', crv: 'X25519', x: 'AAAA' },
              }],
            },
            didResolutionMetadata: {},
          }),
        },
        keyManager: {
          getKeyUri        : sinon.stub().resolves('key-uri-1'),
          unwrapContentKey : sinon.stub().resolves(new Uint8Array(32)),
        },
      } as any;

      const decrypter = await getKeyDecrypter(mockAgent, 'did:example:alice');
      expect(decrypter.rootKeyId).toBe('did:example:alice#enc');
      expect(decrypter.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
    });
  });

  describe('createGrantKeyRecordsForGrants', () => {
    it('should skip grants that cannot carry durable encrypted access', async () => {
      const grantor = await TestDataGenerator.generatePersona({ did: 'did:example:alice' });
      const grantee = await TestDataGenerator.generatePersona({ did: 'did:example:delegate' });
      const deleteGrant = await TestDataGenerator.generateGrantCreate({
        author      : grantor,
        grantedTo   : grantee,
        delegated   : true,
        dateExpires : '2040-06-25T16:09:16.693356Z',
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Delete,
          module    : 'https://modules.example.com',
        },
      });
      const contextReadGrant = await TestDataGenerator.generateGrantCreate({
        author      : grantor,
        grantedTo   : grantee,
        delegated   : true,
        dateExpires : '2040-06-25T16:09:16.693356Z',
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Read,
          module    : 'https://modules.example.com',
          contextId : 'context-a',
        },
      });
      const messagesReadGrant = await TestDataGenerator.generateGrantCreate({
        author      : grantor,
        grantedTo   : grantee,
        delegated   : true,
        dateExpires : '2040-06-25T16:09:16.693356Z',
        scope       : {
          interface : DwnInterfaceName.Messages,
          method    : DwnMethodName.Read,
          module    : 'https://modules.example.com',
        },
      });
      const processDwnRequest = sinon.stub().rejects(new Error('ineligible grants should not write records'));

      const records = await createGrantKeyRecordsForGrants({
        agent                 : { processDwnRequest } as any,
        ownerDid              : grantor.did,
        granteeDid            : grantee.did,
        granteeRootPrivateKey : await X25519.generateKey(),
        grantMessages         : [deleteGrant.dataEncodedMessage, contextReadGrant.dataEncodedMessage, messagesReadGrant.dataEncodedMessage],
      });

      expect(records).toHaveLength(0);
      expect(processDwnRequest.called).toBe(false);
    });

    it('should create grantKey records for read scope keys and referenced local role keys', async () => {
      const grantor = await TestDataGenerator.generatePersona({ did: 'did:example:alice' });
      const grantee = await TestDataGenerator.generatePersona({ did: 'did:example:delegate' });
      const ownerPrivateKey = await X25519.generateKey();
      const moduleDefinition = await createGrantKeyCoverageModuleDefinition('https://modules.example.com');
      const readGrant = await TestDataGenerator.generateGrantCreate({
        author      : grantor,
        grantedTo   : grantee,
        delegated   : true,
        dateExpires : '2040-06-25T16:09:16.693356Z',
        scope       : {
          interface  : DwnInterfaceName.Records,
          method     : DwnMethodName.Read,
          module     : moduleDefinition.module,
          modulePath : 'chat/message',
        },
      });
      const processDwnRequest = sinon.stub().callsFake(async (request: any): Promise<any> => ({
        message: {
          recordId   : `grant-key-${processDwnRequest.callCount}`,
          descriptor : {
            ...request.messageParams,
            messageTimestamp: Time.getCurrentTimestamp(),
          },
        },
        reply: { status: { code: 202, detail: 'Accepted' } },
      }));
      const mockAgent = await createGrantKeyProducerAgent(grantor.did, ownerPrivateKey, processDwnRequest);

      const records = await createGrantKeyRecordsForGrants({
        agent                 : mockAgent,
        ownerDid              : grantor.did,
        granteeDid            : grantee.did,
        granteeRootPrivateKey : await X25519.generateKey(),
        grantMessages         : [readGrant.dataEncodedMessage],
        moduleDefinitions     : [moduleDefinition],
      });

      expect(records).toHaveLength(2);
      expect(records.map((record) => record.descriptor.tags?.modulePath).sort()).toEqual(['chat/member', 'chat/message']);
      expect(processDwnRequest.callCount).toBe(2);
      expect(processDwnRequest.getCalls().every((call) => call.args[0].messageType === DwnInterface.RecordsWrite)).toBe(true);
    });

    it('should create grantKey records for role paths covered by write grants', async () => {
      const grantor = await TestDataGenerator.generatePersona({ did: 'did:example:alice' });
      const grantee = await TestDataGenerator.generatePersona({ did: 'did:example:delegate' });
      const ownerPrivateKey = await X25519.generateKey();
      const moduleDefinition = await createGrantKeyCoverageModuleDefinition('https://modules.example.com');
      const writeGrant = await TestDataGenerator.generateGrantCreate({
        author      : grantor,
        grantedTo   : grantee,
        delegated   : true,
        dateExpires : '2040-06-25T16:09:16.693356Z',
        scope       : {
          interface  : DwnInterfaceName.Records,
          method     : DwnMethodName.Write,
          module     : moduleDefinition.module,
          modulePath : 'chat',
        },
      });
      const processDwnRequest = sinon.stub().callsFake(async (request: any): Promise<any> => ({
        message: {
          recordId   : `grant-key-${processDwnRequest.callCount}`,
          descriptor : {
            ...request.messageParams,
            messageTimestamp: Time.getCurrentTimestamp(),
          },
        },
        reply: { status: { code: 202, detail: 'Accepted' } },
      }));
      const mockAgent = await createGrantKeyProducerAgent(grantor.did, ownerPrivateKey, processDwnRequest);

      const records = await createGrantKeyRecordsForGrants({
        agent                 : mockAgent,
        ownerDid              : grantor.did,
        granteeDid            : grantee.did,
        granteeRootPrivateKey : await X25519.generateKey(),
        grantMessages         : [writeGrant.dataEncodedMessage],
        moduleDefinitions     : [moduleDefinition],
      });

      expect(records).toHaveLength(2);
      expect(records.map((record) => record.descriptor.tags?.modulePath).sort()).toEqual(['chat/admin', 'chat/member']);
      expect(processDwnRequest.callCount).toBe(2);
    });

    it('should wrap and hydrate grantKey records for a pre-supplied did:jwk delegate', async () => {
      const testHarness = await PlatformAgentTestHarness.setup({
        agentClass       : TestAgent,
        agentStores      : 'memory',
        testDataLocation : '__TESTDATA__/wrapped-grant-key-roundtrip',
      });

      try {
        await testHarness.clearStorage();
        await testHarness.createAgentDid();

        const delegatePortableDid = await createPortableDidWithEncryptionKey();
        const delegateDid = await testHarness.agent.did.import({
          portableDid : delegatePortableDid,
          tenant      : testHarness.agent.agentDid.uri,
        });
        const delegateKeyInfo = await getEncryptionKeyInfo(testHarness.agent, delegateDid.uri);

        const grantor = await TestDataGenerator.generatePersona({ did: 'did:example:alice' });
        const grantee = await TestDataGenerator.generatePersona({ did: delegateDid.uri });
        const ownerPrivateKey = await X25519.generateKey();
        const module = 'https://wrapped-grant-key.example.com';
        const readGrant = await TestDataGenerator.generateGrantCreate({
          author      : grantor,
          grantedTo   : grantee,
          delegated   : true,
          dateExpires : '2040-06-25T16:09:16.693356Z',
          scope       : {
            interface : DwnInterfaceName.Records,
            method    : DwnMethodName.Read,
            module,
          },
        });
        const grantKeyWriteStub = sinon.stub().callsFake(async (request: any): Promise<any> => {
          const dataBytes = await DataStream.toBytes(request.dataStream);
          const grantKeyWrite = await TestDataGenerator.generateRecordsWrite({
            author     : grantor,
            data       : dataBytes,
            dataFormat : 'application/json',
            module     : EncryptionModule.uri,
            modulePath : request.messageParams.modulePath,
            recipient  : delegateDid.uri,
            schema     : request.messageParams.schema,
            tags       : request.messageParams.tags,
          });

          return {
            message: {
              ...grantKeyWrite.message,
              descriptor: {
                ...grantKeyWrite.message.descriptor,
                dataCid  : request.messageParams.dataCid,
                dataSize : request.messageParams.dataSize,
                tags     : request.messageParams.tags,
              },
            },
            reply: { status: { code: 202, detail: 'Accepted' } },
          };
        });
        const producerAgent = await createGrantKeyProducerAgent(grantor.did, ownerPrivateKey, grantKeyWriteStub);

        const grantKeyRecords = await createGrantKeyRecordsForGrants({
          agent                : producerAgent,
          ownerDid             : grantor.did,
          granteeDid           : delegateDid.uri,
          granteeRootPublicKey : delegateKeyInfo.publicKeyJwk,
          grantMessages        : [readGrant.dataEncodedMessage],
        });

        expect(grantKeyRecords).toHaveLength(1);
        expect(grantKeyRecords[0].encryption).toBeUndefined();
        expect(grantKeyRecords[0].descriptor.modulePath).toBe(EncryptionModule.wrappedGrantKeyPath);
        const envelope = Encoder.bytesToObject(Encoder.base64UrlToBytes(grantKeyRecords[0].encodedData)) as any;
        expect(envelope.format).toBe(WRAPPED_GRANT_KEY_FORMAT);
        expect(envelope.keyEncryption.keyId).toBe(await Encryption.getKeyId(delegateKeyInfo.publicKeyJwk));
        expect(envelope.contentEncryption.algorithm).toBe(ContentEncryptionAlgorithm.A256CTR);
        expect(typeof envelope.ciphertext).toBe('string');

        const staleEnvelope = structuredClone(envelope);
        staleEnvelope.keyEncryption.keyId = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
        const staleGrantKeyRecord = {
          ...grantKeyRecords[0],
          encodedData : Encoder.bytesToBase64Url(Encoder.objectToBytes(staleEnvelope)),
          recordId    : 'stale-wrapped-grant-key',
        };
        const processDwnRequestStub = sinon.stub(testHarness.agent, 'processDwnRequest');
        processDwnRequestStub.onFirstCall().resolves({
          reply: {
            status  : { code: 200, detail: 'OK' },
            entries : [staleGrantKeyRecord, grantKeyRecords[0]],
          },
        });
        processDwnRequestStub.onSecondCall().resolves({
          reply: {
            status : { code: 200, detail: 'OK' },
            entry  : {
              recordsWrite : readGrant.message,
              data         : DataStream.fromBytes(readGrant.dataBytes),
            },
          },
        });
        sinon.stub(testHarness.agent.permissions, 'isGrantRevoked').resolves(false);

        const delegateCache = {
          get : sinon.stub().returns(undefined),
          set : sinon.stub(),
        };
        const keyDecrypter = await resolveKeyDecrypter({
          agent                      : testHarness.agent,
          authorDid                  : delegateDid.uri,
          delegateDecryptionKeyCache : delegateCache,
          granteeDid                 : delegateDid.uri,
          recordsWrite               : {
            recordId   : 'wrapped-record',
            contextId  : 'wrapped-record',
            descriptor : { module, modulePath: 'note' },
          } as unknown as RecordsWriteMessage,
          targetDid: grantor.did,
        });

        expect(keyDecrypter.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
        expect(delegateCache.set.calledOnce).toBe(true);
        expect(processDwnRequestStub.callCount).toBe(2);

        processDwnRequestStub.onThirdCall().resolves({
          reply: {
            status  : { code: 200, detail: 'OK' },
            entries : [staleGrantKeyRecord],
          },
        });
        const mismatchedOnlyCache = {
          get : sinon.stub().returns(undefined),
          set : sinon.stub(),
        };
        await expect(resolveKeyDecrypter({
          agent                      : testHarness.agent,
          authorDid                  : delegateDid.uri,
          delegateDecryptionKeyCache : mismatchedOnlyCache,
          granteeDid                 : delegateDid.uri,
          recordsWrite               : {
            recordId   : 'wrapped-record',
            contextId  : 'wrapped-record',
            descriptor : { module, modulePath: 'note' },
          } as unknown as RecordsWriteMessage,
          targetDid: grantor.did,
        })).rejects.toThrow('targets key');
        expect(mismatchedOnlyCache.set.called).toBe(false);
      } finally {
        await testHarness.clearStorage();
        await testHarness.closeStorage();
      }
    });
  });

  describe('resolveKeyDecrypter', () => {
    const makeAliceAgent = (): any => ({
      did: {
        resolve: sinon.stub().resolves({
          didDocument: {
            id                 : 'did:example:alice',
            keyAgreement       : ['#enc'],
            verificationMethod : [{
              id           : 'did:example:alice#enc',
              type         : 'JsonWebKey2020',
              controller   : 'did:example:alice',
              publicKeyJwk : { kty: 'OKP', crv: 'X25519', x: 'AAAA' },
            }],
          },
          didResolutionMetadata: {},
        }),
      },
      keyManager: {
        getKeyUri        : sinon.stub().resolves('key-uri-1'),
        unwrapContentKey : sinon.stub(),
      },
    });

    const makeGrantKeyResolverFixture = async ({
      grantMethod = DwnMethodName.Read,
      grantScopeModulePath,
      grantDateExpires,
      payloadScopeModulePath,
      recordModulePath = 'message',
      includeEncodedData = true,
      grantRevoked = false,
      moduleDefinition,
      grantKeyRemoteOnly = false,
      grantKeyEncrypted = true,
      mutatePayload,
      mutateRecordTags,
    }: {
      grantMethod?: typeof DwnMethodName.Read | typeof DwnMethodName.Write;
      grantScopeModulePath?: string;
      grantDateExpires?: string;
      payloadScopeModulePath?: string;
      recordModulePath?: string;
      includeEncodedData?: boolean;
      grantRevoked?: boolean;
      moduleDefinition?: ModuleDefinition;
      grantKeyRemoteOnly?: boolean;
      grantKeyEncrypted?: boolean;
      mutatePayload?: (payload: any) => void;
      mutateRecordTags?: (tags: Record<string, string>) => void;
    } = {}): Promise<{
      delegateCache: { get: sinon.SinonStub; set: sinon.SinonStub };
      grantKeyRecordId: string;
      grantRecordId: string;
      mockAgent: any;
      recordsWrite: RecordsWriteMessage;
    }> => {
      const module = 'https://modules.example.com';
      const grantor = await TestDataGenerator.generatePersona({ did: 'did:example:alice' });
      const grantee = await TestDataGenerator.generatePersona({ did: 'did:example:delegate' });
      const grant = await TestDataGenerator.generateGrantCreate({
        author    : grantor,
        grantedTo : grantee,
        delegated : true,
        scope     : {
          interface : DwnInterfaceName.Records,
          method    : grantMethod,
          module,
          ...(grantScopeModulePath !== undefined ? { modulePath: grantScopeModulePath } : {}),
        },
        dateExpires: grantDateExpires ?? '2040-06-25T16:09:16.693356Z',
      });

      const privateKeyJwk = await X25519.generateKey();
      const publicKeyJwk = await X25519.getPublicKey({ key: privateKeyJwk });
      const keyId = await Encryption.getKeyId(publicKeyJwk);
      const payload = {
        grantId : grant.dataEncodedMessage.recordId,
        scope   : {
          scheme: KeyDerivationScheme.ModulePath,
          module,
          ...(payloadScopeModulePath !== undefined ? { modulePath: payloadScopeModulePath } : {}),
        },
        keyMaterial: {
          algorithm      : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationPath : [
            KeyDerivationScheme.ModulePath,
            module,
            ...(payloadScopeModulePath !== undefined ? payloadScopeModulePath.split('/') : []),
          ],
          derivationScheme: KeyDerivationScheme.ModulePath,
          keyId,
          privateKeyJwk,
          publicKeyJwk,
        },
      };
      mutatePayload?.(payload);
      const tags = {
        grantId : payload.grantId,
        module  : payload.scope.module,
        ...(payload.scope.modulePath !== undefined ? { modulePath: payload.scope.modulePath } : {}),
        keyId   : payload.keyMaterial.keyId,
      };
      mutateRecordTags?.(tags);

      const grantKeyWrite = await TestDataGenerator.generateRecordsWrite({
        author     : grantor,
        recipient  : grantee.did,
        module     : EncryptionModule.uri,
        modulePath : EncryptionModule.grantKeyPath,
        schema     : EncryptionModule.definition.types.grantKey.schema,
        dataFormat : 'application/json',
        data       : new Uint8Array([1, 2, 3]),
        tags,
      });
      const grantKeyMessage = {
        ...grantKeyWrite.message,
        ...(grantKeyEncrypted ? { encryption: {
          algorithm            : ContentEncryptionAlgorithm.A256CTR,
          initializationVector : Encoder.bytesToBase64Url(new Uint8Array(16)),
          keyEncryption        : [],
        } } : {}),
        ...(includeEncodedData ? { encodedData: Encoder.bytesToBase64Url(grantKeyWrite.dataBytes!) } : {}),
      } as RecordsWriteMessage & { encodedData?: string };

      sinon.stub(Records, 'decrypt').resolves(DataStream.fromBytes(Encoder.objectToBytes(payload)));

      const processDwnRequest = sinon.stub();
      const grantKeyQueryReply = {
        reply: {
          status  : { code: 200, detail: 'OK' },
          entries : [grantKeyMessage],
        },
      };
      processDwnRequest.onFirstCall().resolves(grantKeyRemoteOnly ? {
        reply: {
          status  : { code: 200, detail: 'OK' },
          entries : [],
        },
      } : grantKeyQueryReply);
      let nextCallIndex = 1;
      if (!includeEncodedData) {
        processDwnRequest.onCall(nextCallIndex).resolves({
          reply: {
            status : { code: 200, detail: 'OK' },
            entry  : {
              recordsWrite : grantKeyWrite.message,
              data         : DataStream.fromBytes(grantKeyWrite.dataBytes!),
            },
          },
        });
        nextCallIndex++;
      }
      processDwnRequest.onCall(nextCallIndex).resolves({
        reply: {
          status : { code: 200, detail: 'OK' },
          entry  : {
            recordsWrite : grant.message,
            data         : DataStream.fromBytes(grant.dataBytes),
          },
        },
      });
      nextCallIndex++;
      if (moduleDefinition !== undefined) {
        processDwnRequest.onCall(nextCallIndex).resolves({
          reply: {
            status  : { code: 200, detail: 'OK' },
            entries : [{ descriptor: { definition: moduleDefinition } }],
          },
        });
      }
      const mockAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id                 : grantee.did,
              keyAgreement       : ['#enc'],
              verificationMethod : [{
                id           : `${grantee.did}#enc`,
                type         : 'JsonWebKey2020',
                controller   : grantee.did,
                publicKeyJwk : grantee.encryptionKeyPair.publicJwk,
              }],
            },
            didResolutionMetadata: {},
          }),
        },
        keyManager: {
          getKeyUri        : sinon.stub().resolves('grantee-key-uri'),
          unwrapContentKey : sinon.stub(),
        },
        permissions: {
          isGrantRevoked: sinon.stub().resolves(grantRevoked),
        },
        processDwnRequest,
        sendDwnRequest: sinon.stub().resolves(grantKeyQueryReply),
      };

      return {
        mockAgent,
        delegateCache: {
          get : sinon.stub().returns(undefined),
          set : sinon.stub(),
        },
        grantKeyRecordId : grantKeyMessage.recordId,
        grantRecordId    : grant.dataEncodedMessage.recordId,
        recordsWrite     : {
          recordId   : 'rec-grant-key-validation',
          contextId  : 'rec-grant-key-validation',
          descriptor : { module, modulePath: recordModulePath },
        } as unknown as RecordsWriteMessage,
      };
    };

    it('should return a ModulePath key decrypter when record has no context encryption', async () => {
      const mockAgent = makeAliceAgent();

      const recordsWrite = {
        recordId   : 'rec-1',
        descriptor : { module: 'https://example.com/module' },
        encryption : {
          recipients: [{
            header: { derivationScheme: KeyDerivationScheme.ModulePath, kid: 'key-1' },
          }],
        },
      } as unknown as RecordsWriteMessage;

      const result = await resolveKeyDecrypter({
        agent     : mockAgent,
        authorDid : 'did:example:alice',
        recordsWrite,
        targetDid : undefined,
      });

      expect(result.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
    });

    it('should return ModulePath KMS decrypter for module-path records', async () => {
      const mockAgent = makeAliceAgent();

      const recordsWrite = {
        recordId   : 'rec-path-1',
        contextId  : 'rec-path-1',
        descriptor : { module: 'https://modules.example.com' },
        encryption : {
          keyEncryption: [{
            derivationScheme : KeyDerivationScheme.ModulePath,
            keyId            : 'did:example:alice#enc',
          }],
        },
      } as unknown as RecordsWriteMessage;

      const result = await resolveKeyDecrypter({
        agent     : mockAgent,
        authorDid : 'did:example:alice',
        recordsWrite,
        targetDid : undefined,
      });

      expect(result.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
      expect(result.rootKeyId).toBe('did:example:alice#enc');
    });

    it('should return path-subtree delegate key decrypter when available', async () => {
      const mockAgent = makeAliceAgent();

      const cachedKey: DerivedPrivateJwk = {
        rootKeyId         : 'cached-root',
        derivationScheme  : KeyDerivationScheme.ModulePath,
        derivedPrivateKey : { kty: 'OKP', crv: 'X25519', x: 'x', d: 'd' } as any,
        derivationPath    : [KeyDerivationScheme.ModulePath, 'https://modules.example.com', 'message'],
      };
      const delegateCache = {
        get: sinon.stub().returns([{
          derivedPrivateKey : cachedKey,
          grantorDid        : 'did:example:alice',
          module            : 'https://modules.example.com',
          scope             : { kind: 'modulePath', modulePath: 'message' },
        }]),
      };

      const recordsWrite = {
        recordId   : 'rec-exact',
        contextId  : 'rec-exact',
        descriptor : { module: 'https://modules.example.com', modulePath: 'message' },
      } as unknown as RecordsWriteMessage;

      const result = await resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:alice',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      });

      expect(result.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
      expect(delegateCache.get.calledOnce).toBe(true);
    });

    it('should return ancestor path-subtree delegate key decrypter for descendant records', async () => {
      const mockAgent = makeAliceAgent();

      const cachedKey: DerivedPrivateJwk = {
        rootKeyId         : 'cached-root',
        derivationScheme  : KeyDerivationScheme.ModulePath,
        derivedPrivateKey : { kty: 'OKP', crv: 'X25519', x: 'x', d: 'd' } as any,
        derivationPath    : [KeyDerivationScheme.ModulePath, 'https://modules.example.com', 'message'],
      };
      const delegateCache = {
        get: sinon.stub().returns([{
          derivedPrivateKey : cachedKey,
          grantorDid        : 'did:example:alice',
          module            : 'https://modules.example.com',
          scope             : { kind: 'modulePath', modulePath: 'message' },
        }]),
      };

      const recordsWrite = {
        recordId   : 'rec-descendant',
        contextId  : 'rec-descendant',
        descriptor : { module: 'https://modules.example.com', modulePath: 'message/reply' },
      } as unknown as RecordsWriteMessage;

      const result = await resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:alice',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      });

      expect(result.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
      expect(result.rootKeyId).toBe('cached-root');
    });

    it('should return module-wide delegate key decrypter when available', async () => {
      const mockAgent = makeAliceAgent();

      const moduleKey: DerivedPrivateJwk = {
        rootKeyId         : 'module-root',
        derivationScheme  : KeyDerivationScheme.ModulePath,
        derivedPrivateKey : { kty: 'OKP', crv: 'X25519', x: 'x', d: 'd' } as any,
        derivationPath    : [KeyDerivationScheme.ModulePath, 'https://modules.example.com'],
      };
      const delegateCache = {
        get: sinon.stub().returns([{
          derivedPrivateKey : moduleKey,
          grantorDid        : 'did:example:alice',
          module            : 'https://modules.example.com',
          scope             : { kind: 'module' },
        }]),
      };

      const recordsWrite = {
        recordId   : 'rec-wide',
        contextId  : 'rec-wide',
        descriptor : { module: 'https://modules.example.com', modulePath: 'message' },
      } as unknown as RecordsWriteMessage;

      const result = await resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:alice',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      });

      expect(result.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
    });

    it('should ignore cached delegate keys issued by a different grantor', async () => {
      const mockAgent = makeAliceAgent();
      const moduleKey: DerivedPrivateJwk = {
        rootKeyId         : 'bob-module-root',
        derivationScheme  : KeyDerivationScheme.ModulePath,
        derivedPrivateKey : { kty: 'OKP', crv: 'X25519', x: 'x', d: 'd' } as any,
        derivationPath    : [KeyDerivationScheme.ModulePath, 'https://modules.example.com'],
      };
      const delegateCache = {
        get: sinon.stub().returns([{
          derivedPrivateKey : moduleKey,
          grantorDid        : 'did:example:bob',
          module            : 'https://modules.example.com',
          scope             : { kind: 'module' },
        }]),
      };
      const recordsWrite = {
        recordId   : 'rec-wrong-grantor',
        contextId  : 'rec-wrong-grantor',
        descriptor : { module: 'https://modules.example.com', modulePath: 'message' },
      } as unknown as RecordsWriteMessage;

      await expect(resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:alice',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      })).rejects.toThrow('no delivered decryption key covers encrypted record');
    });

    it('should fail closed for a delegate when no delivered key covers the record', async () => {
      const mockAgent = makeAliceAgent();
      const delegateCache = {
        get: sinon.stub().returns([{
          derivedPrivateKey: {
            rootKeyId         : 'other-root',
            derivationScheme  : KeyDerivationScheme.ModulePath,
            derivedPrivateKey : { kty: 'OKP', crv: 'X25519', x: 'x', d: 'd' } as any,
            derivationPath    : [KeyDerivationScheme.ModulePath, 'https://other.example.com'],
          },
          grantorDid : 'did:example:alice',
          module     : 'https://other.example.com',
          scope      : { kind: 'module' },
        }]),
      };

      const recordsWrite = {
        recordId   : 'rec-uncovered',
        contextId  : 'rec-uncovered',
        descriptor : { module: 'https://modules.example.com', modulePath: 'message' },
      } as unknown as RecordsWriteMessage;

      await expect(resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:alice',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : undefined,
      })).rejects.toThrow('no delivered decryption key covers encrypted record');

      expect(mockAgent.keyManager.getKeyUri.called).toBe(false);
    });

    it('should fail closed for a delegate when no delegate key cache is provided', async () => {
      const mockAgent = makeAliceAgent();
      const recordsWrite = {
        recordId   : 'rec-no-cache',
        contextId  : 'rec-no-cache',
        descriptor : { module: 'https://modules.example.com', modulePath: 'message' },
      } as unknown as RecordsWriteMessage;

      await expect(resolveKeyDecrypter({
        agent      : mockAgent,
        authorDid  : 'did:example:alice',
        granteeDid : 'did:example:delegate',
        recordsWrite,
        targetDid  : undefined,
      })).rejects.toThrow('no delivered decryption key covers encrypted record');

      expect(mockAgent.keyManager.getKeyUri.called).toBe(false);
    });

    it('should fail closed for a delegate when no durable grantKey covers the record', async () => {
      const mockAgent = {
        ...makeAliceAgent(),
        processDwnRequest: sinon.stub().resolves({
          reply: {
            status  : { code: 200, detail: 'OK' },
            entries : [],
          },
        }),
        sendDwnRequest: sinon.stub().resolves({
          reply: {
            status  : { code: 200, detail: 'OK' },
            entries : [],
          },
        }),
      };
      const delegateCache = {
        get : sinon.stub().returns(undefined),
        set : sinon.stub(),
      };

      const recordsWrite = {
        recordId   : 'rec-no-grant-key',
        contextId  : 'rec-no-grant-key',
        descriptor : { module: 'https://modules.example.com', modulePath: 'message' },
      } as unknown as RecordsWriteMessage;

      await expect(resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:alice',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      })).rejects.toThrow('no delivered decryption key covers encrypted record');

      expect(mockAgent.processDwnRequest.calledOnce).toBe(true);
      expect(mockAgent.processDwnRequest.firstCall.args[0].messageParams.filter).toEqual({
        recipient : 'did:example:delegate',
        module    : EncryptionModule.uri,
        tags      : { module: 'https://modules.example.com' },
      });
      expect(mockAgent.sendDwnRequest.calledOnce).toBe(true);
      expect(delegateCache.set.called).toBe(false);
      expect(mockAgent.keyManager.getKeyUri.called).toBe(false);
    });

    it('should reject plaintext bytes at the encrypted grantKey path', async () => {
      const { mockAgent, delegateCache, recordsWrite } = await makeGrantKeyResolverFixture({
        grantKeyEncrypted: false,
      });

      await expect(resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:delegate',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      })).rejects.toThrow('no delivered decryption key covers encrypted record');

      expect(delegateCache.set.called).toBe(false);
      expect((Records.decrypt as sinon.SinonStub).called).toBe(false);
    });

    it('should hydrate and cache a path-scoped durable grantKey for descendant records', async () => {
      const { mockAgent, delegateCache, grantRecordId, recordsWrite } = await makeGrantKeyResolverFixture({
        grantScopeModulePath   : 'message',
        payloadScopeModulePath : 'message',
        recordModulePath       : 'message/reply',
      });

      const result = await resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:delegate',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      });

      expect(result.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
      expect(delegateCache.set.calledOnce).toBe(true);

      const cachedKeys = delegateCache.set.firstCall.args[1];
      expect(cachedKeys).toHaveLength(1);
      expect(cachedKeys[0].module).toBe('https://modules.example.com');
      expect(cachedKeys[0].scope).toEqual({ kind: 'modulePath', modulePath: 'message' });
      expect(mockAgent.processDwnRequest.callCount).toBe(2);
      expect(mockAgent.permissions.isGrantRevoked.calledOnceWith({
        author : 'did:example:delegate',
        target : 'did:example:alice',
        grantRecordId,
      })).toBe(true);
    });

    it('should hydrate a read-grant role-path durable grantKey referenced by a covered read rule', async () => {
      const moduleDefinition = await createGrantKeyCoverageModuleDefinition('https://modules.example.com');
      const { mockAgent, delegateCache, recordsWrite } = await makeGrantKeyResolverFixture({
        grantScopeModulePath   : 'chat/message',
        payloadScopeModulePath : 'chat/member',
        moduleDefinition,
        recordModulePath       : 'chat/member',
      });

      const result = await resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:delegate',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      });

      expect(result.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
      expect(delegateCache.set.calledOnce).toBe(true);
      expect(mockAgent.processDwnRequest.callCount).toBe(3);
      expect(mockAgent.processDwnRequest.thirdCall.args[0]).toMatchObject({
        author        : 'did:example:delegate',
        target        : 'did:example:alice',
        messageType   : DwnInterface.ModulesQuery,
        messageParams : { filter: { module: 'https://modules.example.com' } },
      });
    });

    it('should read durable grantKey data when the query entry omits encodedData', async () => {
      const { mockAgent, delegateCache, grantKeyRecordId, recordsWrite } = await makeGrantKeyResolverFixture({
        includeEncodedData: false,
      });

      const result = await resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:delegate',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      });

      expect(result.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
      expect(delegateCache.set.calledOnce).toBe(true);
      expect(mockAgent.processDwnRequest.callCount).toBe(3);
      expect(mockAgent.processDwnRequest.secondCall.args[0]).toMatchObject({
        author        : 'did:example:delegate',
        target        : 'did:example:alice',
        messageType   : DwnInterface.RecordsRead,
        messageParams : { filter: { recordId: grantKeyRecordId } },
      });
    });

    it('should hydrate durable grantKeys from remote fallback when the local replica has not synced', async () => {
      const { mockAgent, delegateCache, recordsWrite } = await makeGrantKeyResolverFixture({
        grantKeyRemoteOnly: true,
      });

      const result = await resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:delegate',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      });

      expect(result.derivationScheme).toBe(KeyDerivationScheme.ModulePath);
      expect(mockAgent.sendDwnRequest.calledOnce).toBe(true);
      expect(mockAgent.sendDwnRequest.firstCall.args[0].messageParams.filter).toEqual({
        recipient : 'did:example:delegate',
        module    : EncryptionModule.uri,
        tags      : { module: 'https://modules.example.com' },
      });
      expect(delegateCache.set.calledOnce).toBe(true);
    });

    it('should reject a durable grantKey whose scope does not cover the encrypted record', async () => {
      const { mockAgent, delegateCache, recordsWrite } = await makeGrantKeyResolverFixture({
        grantScopeModulePath   : 'message/reply',
        payloadScopeModulePath : 'message/reply',
        recordModulePath       : 'message',
      });

      await expect(resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:delegate',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      })).rejects.toThrow('no delivered decryption key covers encrypted record');

      expect(delegateCache.set.called).toBe(false);
    });

    it('should reject a durable grantKey when the referenced permission grant has expired', async () => {
      const { mockAgent, delegateCache, recordsWrite } = await makeGrantKeyResolverFixture({
        grantDateExpires: Time.createOffsetTimestamp({ seconds: -60 }),
      });

      await expect(resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:delegate',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      })).rejects.toThrow('no delivered decryption key covers encrypted record');

      expect(delegateCache.set.called).toBe(false);
      expect(mockAgent.permissions.isGrantRevoked.called).toBe(false);
    });

    it('should reject a durable grantKey when the referenced permission grant has been revoked', async () => {
      const { mockAgent, delegateCache, recordsWrite } = await makeGrantKeyResolverFixture({
        grantRevoked: true,
      });

      await expect(resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:delegate',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      })).rejects.toThrow('no delivered decryption key covers encrypted record');

      expect(delegateCache.set.called).toBe(false);
      expect(mockAgent.permissions.isGrantRevoked.calledOnce).toBe(true);
    });

    it('should reject a durable grantKey whose payload does not match its record tags', async () => {
      const { mockAgent, delegateCache, recordsWrite } = await makeGrantKeyResolverFixture({
        mutateRecordTags: (tags): void => {
          tags.module = 'https://modules.example.com/other';
        },
      });

      await expect(resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:delegate',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      })).rejects.toThrow('no delivered decryption key covers encrypted record');

      expect(delegateCache.set.called).toBe(false);
    });

    it('should reject a durable grantKey whose keyId does not match the delivered key material', async () => {
      const { mockAgent, delegateCache, recordsWrite } = await makeGrantKeyResolverFixture({
        mutatePayload: (payload): void => {
          payload.keyMaterial.keyId = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
        },
      });

      await expect(resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:delegate',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      })).rejects.toThrow('no delivered decryption key covers encrypted record');

      expect(delegateCache.set.called).toBe(false);
    });

    it('should reject a durable grantKey whose derivationPath does not match its scope', async () => {
      const { mockAgent, delegateCache, recordsWrite } = await makeGrantKeyResolverFixture({
        mutatePayload: (payload): void => {
          payload.keyMaterial.derivationPath = [KeyDerivationScheme.ModulePath, 'https://modules.example.com', 'other'];
        },
      });

      await expect(resolveKeyDecrypter({
        agent                      : mockAgent,
        authorDid                  : 'did:example:delegate',
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        recordsWrite,
        targetDid                  : 'did:example:alice',
      })).rejects.toThrow('no delivered decryption key covers encrypted record');

      expect(delegateCache.set.called).toBe(false);
    });

    it('should preserve an existing RecordsRead grantMethod when merging a RecordsWrite grantKey for the same scope', async () => {
      const moduleDefinition = await createGrantKeyCoverageModuleDefinition('https://modules.example.com');
      moduleDefinition.structure.chat.message.$actions = [{ can: ['read', 'create', 'update'], role: 'chat/member' }];
      const { mockAgent } = await makeGrantKeyResolverFixture({
        grantMethod            : DwnMethodName.Write,
        grantScopeModulePath   : 'chat/message',
        payloadScopeModulePath : 'chat/member',
        moduleDefinition,
        recordModulePath       : 'chat/other',
      });
      const existingReadEntry = {
        grantorDid        : 'did:example:alice',
        module            : 'https://modules.example.com',
        scope             : { kind: 'modulePath' as const, modulePath: 'chat/member' },
        grantMethod       : DwnMethodName.Read,
        derivedPrivateKey : {
          rootKeyId         : 'existing-key-id',
          keyId             : 'existing-key-id',
          derivationScheme  : KeyDerivationScheme.ModulePath,
          derivationPath    : [KeyDerivationScheme.ModulePath, 'https://modules.example.com', 'chat', 'member'],
          derivedPrivateKey : await X25519.generateKey(),
        },
      };
      const cacheMap = new Map<string, any[]>([['ddk~did:example:delegate', [existingReadEntry]]]);
      const delegateCache = {
        get : (k: string): any => cacheMap.get(k),
        set : sinon.stub().callsFake((k: string, v: any[]): void => { cacheMap.set(k, v); }),
      };

      // Trigger cache miss on 'chat/other' -> hydrates the RecordsWrite grantKey for 'chat/member' and merges it.
      await expect(unsealAndVerifyContextKey({
        agent                      : mockAgent,
        contextId                  : 'ctx-1',
        contextKey                 : { keyId: 'k', publicKeyJwk: { kty: 'OKP', crv: 'X25519', x: 'x' }, sealedPrivateKey: {} as any },
        delegateDecryptionKeyCache : delegateCache,
        granteeDid                 : 'did:example:delegate',
        keyEncryption              : [],
        module                     : 'https://modules.example.com',
        modulePath                 : 'chat/other',
        targetDid                  : 'did:example:alice',
      })).rejects.toMatchObject({ name: 'PublishableContextKeyError', reason: 'missing-read-grant-key' });

      expect(delegateCache.set.calledOnce).toBe(true);
      const mergedEntries = cacheMap.get('ddk~did:example:delegate') ?? [];
      const memberEntry = mergedEntries.find((entry: any): boolean =>
        entry.scope.kind === 'modulePath' && entry.scope.modulePath === 'chat/member'
      );
      expect(memberEntry?.grantMethod).toBe(DwnMethodName.Read);
    });

  });

  describe('selective public context key helpers & public fallback', () => {
    const moduleUri = 'https://example.com/publishable-unit';
    const modulePath = 'page';
    const contextId = 'ctx-page-1';

    async function makeContextKeyFixture(): Promise<{
      contextKey: Awaited<ReturnType<typeof generateSealedContextKey>>['contextKey'];
      disclosedKey: Awaited<ReturnType<typeof generateSealedContextKey>>['disclosedKey'];
      keyEncryption: NonNullable<RecordsWriteMessage['encryption']>['keyEncryption'];
      modulePathKeyId: string;
      modulePathPrivateKey: PrivateKeyJwk;
      modulePathPublicKey: Awaited<ReturnType<typeof X25519.getPublicKey>>;
    }> {
      const modulePathGenerated = await X25519.generateKey();
      const modulePathPrivateKey: PrivateKeyJwk = {
        kty : 'OKP',
        crv : 'X25519',
        x   : modulePathGenerated.x!,
        d   : modulePathGenerated.d!,
      };
      const modulePathPublicKey = {
        kty : 'OKP' as const,
        crv : 'X25519' as const,
        x   : modulePathGenerated.x!,
      };
      const modulePathKeyId = await Encryption.getKeyId(modulePathPublicKey);

      const { contextKey, disclosedKey } = await generateSealedContextKey({
        contextId,
        contextPath : modulePath,
        module      : moduleUri,
        modulePathKeyId,
        modulePathPublicKey,
      });

      const cek = crypto.getRandomValues(new Uint8Array(32));
      const wrapped = await Encryption.wrapKey({
        cek,
        keyInput: {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : CONTEXT_DERIVATION_SCHEME,
          keyId            : contextKey.keyId,
          publicKey        : contextKey.publicKeyJwk,
          module           : moduleUri,
          contextPath      : modulePath,
          contextId,
        },
      });
      const selfWrap = {
        algorithm          : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme   : CONTEXT_DERIVATION_SCHEME,
        keyId              : contextKey.keyId,
        module             : moduleUri,
        contextPath        : modulePath,
        contextId,
        encryptedKey       : Encoder.bytesToBase64Url(wrapped.encryptedKey),
        ephemeralPublicKey : wrapped.ephemeralPublicKey,
      };

      return {
        contextKey,
        disclosedKey,
        keyEncryption: [selfWrap],
        modulePathKeyId,
        modulePathPrivateKey,
        modulePathPublicKey,
      };
    }

    it('verifyDisclosedContextKey rejects invalid JWK, mismatched public/keyId, missing self context entry, and failed CEK unwrap', async () => {
      const fixture = await makeContextKeyFixture();

      // 1. Valid disclosed key succeeds.
      await expect(verifyDisclosedContextKey({
        contextId,
        contextKey    : fixture.contextKey,
        disclosedKey  : fixture.disclosedKey,
        keyEncryption : fixture.keyEncryption,
        module        : moduleUri,
        modulePath,
      })).resolves.toBeUndefined();

      // 2. Invalid private JWK causes X25519.computePublicKey to throw.
      let caught: unknown;
      try {
        await verifyDisclosedContextKey({
          contextId,
          contextKey   : fixture.contextKey,
          disclosedKey : {
            keyId         : fixture.contextKey.keyId,
            privateKeyJwk : { kty: 'OKP', crv: 'X25519', x: 'bad', d: 'invalid-short' } as PrivateKeyJwk,
          },
          keyEncryption : fixture.keyEncryption,
          module        : moduleUri,
          modulePath,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PublishableContextKeyError);
      expect((caught as PublishableContextKeyError).reason).toBe('verification-failed');
      expect((caught as PublishableContextKeyError).cause).toBeDefined();

      // 3. Different valid key pair mismatches expected public key / keyId.
      const otherKey = await X25519.generateKey();
      await expect(verifyDisclosedContextKey({
        contextId,
        contextKey   : fixture.contextKey,
        disclosedKey : {
          keyId         : fixture.contextKey.keyId,
          privateKeyJwk : { kty: 'OKP', crv: 'X25519', x: otherKey.x!, d: otherKey.d! },
        },
        keyEncryption : fixture.keyEncryption,
        module        : moduleUri,
        modulePath,
      })).rejects.toMatchObject({ name: 'PublishableContextKeyError', reason: 'verification-failed' });

      // 4. Non-OKP publicKeyJwk / mismatched keyId triggers mismatch guard.
      await expect(verifyDisclosedContextKey({
        contextId,
        contextKey    : { ...fixture.contextKey, publicKeyJwk: { kty: 'RSA' } as any },
        disclosedKey  : { ...fixture.disclosedKey, privateKeyJwk: { ...fixture.disclosedKey.privateKeyJwk } },
        keyEncryption : fixture.keyEncryption,
        module        : moduleUri,
        modulePath,
      })).rejects.toMatchObject({ name: 'PublishableContextKeyError', reason: 'verification-failed' });

      // 5. Missing self context keyEncryption entry.
      await expect(verifyDisclosedContextKey({
        contextId,
        contextKey    : fixture.contextKey,
        disclosedKey  : fixture.disclosedKey,
        keyEncryption : [],
        module        : moduleUri,
        modulePath,
      })).rejects.toMatchObject({ name: 'PublishableContextKeyError', reason: 'verification-failed' });

      // 6. Corrupted self context encryptedKey fails CEK unwrap.
      const corruptedWrap = {
        ...fixture.keyEncryption[0],
        encryptedKey: Encoder.bytesToBase64Url(new Uint8Array(40).fill(9)),
      };
      let unwrapError: unknown;
      try {
        await verifyDisclosedContextKey({
          contextId,
          contextKey    : fixture.contextKey,
          disclosedKey  : fixture.disclosedKey,
          keyEncryption : [corruptedWrap],
          module        : moduleUri,
          modulePath,
        });
      } catch (error) {
        unwrapError = error;
      }
      expect(unwrapError).toBeInstanceOf(PublishableContextKeyError);
      expect((unwrapError as PublishableContextKeyError).reason).toBe('verification-failed');
      expect((unwrapError as PublishableContextKeyError).cause).toBeDefined();
    });

    it('unsealAndVerifyContextKey handles owner KMS failure, delegate hydration failure, and corrupted seal', async () => {
      const fixture = await makeContextKeyFixture();
      const ownerDid = 'did:example:owner-unseal';
      const delegateDid = 'did:example:delegate-unseal';

      // 1. Owner KMS resolution throws -> reason: 'unseal-failed' with cause.
      const failingOwnerAgent = {
        did: { resolve: sinon.stub().rejects(new Error('DID resolution failed')) },
      } as any;
      let ownerErr: unknown;
      try {
        await unsealAndVerifyContextKey({
          agent         : failingOwnerAgent,
          contextId,
          contextKey    : fixture.contextKey,
          keyEncryption : fixture.keyEncryption,
          module        : moduleUri,
          modulePath,
          targetDid     : ownerDid,
        });
      } catch (error) {
        ownerErr = error;
      }
      expect(ownerErr).toBeInstanceOf(PublishableContextKeyError);
      expect((ownerErr as PublishableContextKeyError).reason).toBe('unseal-failed');
      expect((ownerErr as PublishableContextKeyError).cause).toBeDefined();

      // 2. Delegate hydration throws -> reason: 'missing-read-grant-key' with cause.
      const failingDelegateAgent = {
        processDwnRequest : sinon.stub().rejects(new Error('grantKey query boom')),
        sendDwnRequest    : sinon.stub().rejects(new Error('remote grantKey boom')),
      } as any;
      const cacheMap = new Map<string, any>();
      const delegateCache = {
        get : (k: string): any => cacheMap.get(k),
        set : (k: string, v: any): void => { cacheMap.set(k, v); },
      };
      let delegateErr: unknown;
      try {
        await unsealAndVerifyContextKey({
          agent                      : failingDelegateAgent,
          contextId,
          contextKey                 : fixture.contextKey,
          delegateDecryptionKeyCache : delegateCache,
          granteeDid                 : delegateDid,
          keyEncryption              : fixture.keyEncryption,
          module                     : moduleUri,
          modulePath,
          targetDid                  : ownerDid,
        });
      } catch (error) {
        delegateErr = error;
      }
      expect(delegateErr).toBeInstanceOf(PublishableContextKeyError);
      expect((delegateErr as PublishableContextKeyError).reason).toBe('missing-read-grant-key');
      expect((delegateErr as PublishableContextKeyError).cause).toBeDefined();

      // 3. Corrupted sealedPrivateKey -> Encryption.unwrapContextSeal throws -> reason: 'unseal-failed'.
      const ownerReadCache = {
        get: sinon.stub().returns([{
          grantorDid        : ownerDid,
          module            : moduleUri,
          scope             : { kind: 'modulePath', modulePath },
          grantMethod       : DwnMethodName.Read,
          derivedPrivateKey : {
            rootKeyId         : fixture.modulePathKeyId,
            keyId             : fixture.modulePathKeyId,
            derivationScheme  : KeyDerivationScheme.ModulePath,
            derivationPath    : [KeyDerivationScheme.ModulePath, moduleUri, modulePath],
            derivedPrivateKey : fixture.modulePathPrivateKey,
          },
        }]),
      };
      const tamperedContextKey = {
        ...fixture.contextKey,
        sealedPrivateKey: {
          ...fixture.contextKey.sealedPrivateKey,
          encryptedKey: Encoder.bytesToBase64Url(new Uint8Array(40).fill(7)),
        },
      };
      let corruptSealErr: unknown;
      try {
        await unsealAndVerifyContextKey({
          agent                      : {} as any,
          contextId,
          contextKey                 : tamperedContextKey,
          delegateDecryptionKeyCache : ownerReadCache,
          granteeDid                 : delegateDid,
          keyEncryption              : fixture.keyEncryption,
          module                     : moduleUri,
          modulePath,
          targetDid                  : ownerDid,
        });
      } catch (error) {
        corruptSealErr = error;
      }
      expect(corruptSealErr).toBeInstanceOf(PublishableContextKeyError);
      expect((corruptSealErr as PublishableContextKeyError).reason).toBe('unseal-failed');
      expect((corruptSealErr as PublishableContextKeyError).cause).toBeDefined();
    });

    it('decryptRecordData falls back to public context keys when owner KMS fails or decrypter cannot match keyEncryption', async () => {
      const owner = await TestDataGenerator.generateDidKeyPersona();
      const plaintext = Encoder.stringToBytes('public fallback plaintext');
      const fixture = await makeContextKeyFixture();
      const dek = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(16));
      const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, dek, iv, plaintext);

      const recordsWrite = await TestDataGenerator.generateRecordsWrite({
        author          : owner,
        data            : ciphertext,
        module          : moduleUri,
        modulePath,
        published       : true,
        encryptionInput : {
          algorithm            : ContentEncryptionAlgorithm.A256CTR,
          initializationVector : iv,
          key                  : dek,
          contextKey           : fixture.contextKey,
          publicKeys           : [fixture.disclosedKey],
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : fixture.modulePathKeyId,
              publicKey        : fixture.modulePathPublicKey,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : CONTEXT_DERIVATION_SCHEME,
              keyId            : fixture.contextKey.keyId,
              publicKey        : fixture.contextKey.publicKeyJwk,
              module           : moduleUri,
              contextPath      : modulePath,
              contextId        : 'placeholder',
            },
          ],
        },
      });
      // Re-create with exact matching contextId so Records.resolvePublicContextKey matches.
      const realContextId = recordsWrite.message.contextId;
      const realWrite = await TestDataGenerator.generateRecordsWrite({
        author          : owner,
        data            : ciphertext,
        module          : moduleUri,
        modulePath,
        recordId        : recordsWrite.message.recordId,
        dateCreated     : recordsWrite.message.descriptor.dateCreated,
        published       : true,
        encryptionInput : {
          algorithm            : ContentEncryptionAlgorithm.A256CTR,
          initializationVector : iv,
          key                  : dek,
          contextKey           : fixture.contextKey,
          publicKeys           : [fixture.disclosedKey],
          keyEncryptionInputs  : [
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : KeyDerivationScheme.ModulePath,
              keyId            : fixture.modulePathKeyId,
              publicKey        : fixture.modulePathPublicKey,
            },
            {
              algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
              derivationScheme : CONTEXT_DERIVATION_SCHEME,
              keyId            : fixture.contextKey.keyId,
              publicKey        : fixture.contextKey.publicKeyJwk,
              module           : moduleUri,
              contextPath      : modulePath,
              contextId        : realContextId,
            },
          ],
        },
      });

      // 1. Owner read where KMS throws -> falls back cleanly to Records.decryptPublic.
      const kmsFailingAgent = {
        did: { resolve: sinon.stub().rejects(new Error('KMS offline')) },
      } as any;
      const plainFromKmsFallback = await decryptRecordData({
        agent        : kmsFailingAgent,
        author       : owner.did,
        target       : owner.did,
        recordsWrite : realWrite.message,
        dataStream   : DataStream.fromBytes(ciphertext),
      });
      expect(Encoder.bytesToString(await DataStream.toBytes(plainFromKmsFallback))).toBe('public fallback plaintext');

      // 2. Owner read where KMS decrypter's derivePublicKey throws inside hasMatchingKeyEncryptionForDecrypter ->
      //    returns false and falls back cleanly to Records.decryptPublic without consuming dataStream twice.
      const brokenDeriveAgent = {
        did: {
          resolve: sinon.stub().resolves({
            didDocument: {
              id                 : owner.did,
              keyAgreement       : ['#enc'],
              verificationMethod : [{
                controller   : owner.did,
                id           : `${owner.did}#enc`,
                publicKeyJwk : owner.encryptionKeyPair.publicJwk,
                type         : 'JsonWebKey2020',
              }],
            },
            didResolutionMetadata: {},
          }),
        },
        keyManager: {
          getKeyUri       : sinon.stub().resolves('owner-key-uri'),
          derivePublicKey : sinon.stub().rejects(new Error('derivePublicKey failure')),
        },
      } as any;
      const plainFromMatchFallback = await decryptRecordData({
        agent        : brokenDeriveAgent,
        author       : owner.did,
        target       : owner.did,
        recordsWrite : realWrite.message,
        dataStream   : DataStream.fromBytes(ciphertext),
      });
      expect(Encoder.bytesToString(await DataStream.toBytes(plainFromMatchFallback))).toBe('public fallback plaintext');

      // 3. Non-public encrypted record where resolveKeyDecrypter throws a generic error wraps into AudienceDecryptError.
      const privateWrite = {
        ...realWrite.message,
        descriptor : { ...realWrite.message.descriptor, published: undefined },
        encryption : {
          ...realWrite.message.encryption!,
          publicKeys: undefined,
        },
      } as RecordsWriteMessage;
      await expect(decryptRecordData({
        agent        : kmsFailingAgent,
        author       : owner.did,
        target       : owner.did,
        recordsWrite : privateWrite,
        dataStream   : DataStream.fromBytes(ciphertext),
      })).rejects.toThrow('KMS offline');
    });
  });
});

async function createGrantKeyCoverageModuleDefinition(module: string): Promise<ModuleDefinition> {
  const rolePublicKey = await X25519.getPublicKey({ key: await X25519.generateKey() });
  return {
    published : true,
    module,
    types     : {
      admin   : { dataFormats: ['application/json'] },
      chat    : { dataFormats: ['application/json'] },
      member  : { dataFormats: ['application/json'] },
      message : { dataFormats: ['application/json'], encryptionRequired: true },
    },
    structure: {
      chat: {
        admin: {
          $keyAgreement : { publicKeyJwk: rolePublicKey },
          $role         : true,
        },
        member: {
          $keyAgreement : { publicKeyJwk: rolePublicKey },
          $role         : true,
        },
        message: {
          $actions      : [{ can: ['read'], role: 'chat/member' }],
          $keyAgreement : { publicKeyJwk: rolePublicKey },
        },
      },
    },
  };
}

async function createGrantKeyProducerAgent(
  ownerDid: string,
  ownerPrivateKey: Awaited<ReturnType<typeof X25519.generateKey>>,
  processDwnRequest: sinon.SinonStub,
): Promise<any> {
  const ownerPublicKey = await X25519.getPublicKey({ key: ownerPrivateKey });
  const ownerPrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: ownerPrivateKey });
  return {
    did: {
      resolve: sinon.stub().resolves({
        didDocument: {
          id                 : ownerDid,
          keyAgreement       : ['#enc'],
          verificationMethod : [{
            controller   : ownerDid,
            id           : `${ownerDid}#enc`,
            publicKeyJwk : ownerPublicKey,
            type         : 'JsonWebKey2020',
          }],
        },
        didResolutionMetadata: {},
      }),
    },
    keyManager: {
      derivePrivateKeyBytes: sinon.stub().callsFake(async ({ derivationPath }: { derivationPath: string[] }): Promise<Uint8Array> => {
        return HdKey.derivePrivateKeyBytes(ownerPrivateKeyBytes, derivationPath);
      }),
      getKeyUri: sinon.stub().resolves('owner-key-uri'),
    },
    processDwnRequest,
  };
}
