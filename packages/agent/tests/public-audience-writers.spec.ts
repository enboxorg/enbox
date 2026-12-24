import type { BearerDid } from '@enbox/dids';
import type { PublicKeyJwk } from '@enbox/crypto';
import type {
  DataEncodedRecordsWriteMessage,
  GenericMessageReply,
  MessageSigner,
  ModuleDefinition,
  RecordsQueryReply,
  RecordsReadReply,
  RecordsWriteMessage,
} from '@enbox/dwn-sdk-js';
import type { DwnPermissionConditions, DwnPermissionScope, DwnResponse, EnboxPlatformAgent } from '../src/index.js';
import type { EnboxRpc, EnboxRpcRequest, EnboxRpcResponse } from '@enbox/dwn-clients';

import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { rmSync } from 'node:fs';
import { X25519 } from '@enbox/crypto';
import {
  DataStream,
  DwnErrorCode,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  Encryption,
  EncryptionControl,
  KeyAgreementAlgorithm,
  PermissionConditionPublication,
  PermissionsModule,
  PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
  Records,
  RecordsQuery,
  RecordsRead,
  RecordsWrite,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
  Time,
} from '@enbox/dwn-sdk-js';
import { DidJwk, UniversalResolver } from '@enbox/dids';

import { AgentDwnApi } from '../src/dwn-api.js';
import { DwnInterface } from '../src/types/dwn.js';
import { PlatformAgentTestHarness } from '../src/test-harness.js';
import { verifyRemoteDwnResponse } from '../src/remote-dwn-response.js';
import {
  createGrantKeyRecordsForGrants,
  createPublicAudienceBundle,
  decryptRecordData,
  getEncryptionKeyInfo,
  unsealPublicAudiencePrivateKey,
  verifyAuthenticatedPublicAudienceRootRecord,
} from '../src/dwn-encryption.js';

import { TestAgent } from './utils/test-agent.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const inProcessEndpoint = 'http://in-process.dwn';
const validContextCid = 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const notesdModuleDefinition: ModuleDefinition = {
  module    : 'https://example.com/modules/notesd',
  published : true,
  types     : {
    notebook         : { dataFormats: ['application/json'], encryptionRequired: true, schema: 'https://example.com/schemas/notebook' },
    admin            : { dataFormats: ['application/json'], schema: 'https://example.com/schemas/admin' },
    editor           : { dataFormats: ['application/json'], schema: 'https://example.com/schemas/editor' },
    page             : { dataFormats: ['application/json'], encryptionRequired: true, schema: 'https://example.com/schemas/page' },
    delta            : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
    attachment       : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
    privateNote      : { dataFormats: ['text/plain'], encryptionRequired: true },
    secretFile       : { dataFormats: ['text/plain'], encryptionRequired: true },
    standalonePublic : { dataFormats: ['text/plain'], encryptionRequired: true },
  },
  structure: {
    secretFile       : {},
    standalonePublic : { $publishable: true },
    notebook         : {
      admin  : { $role: true },
      editor : { $role: true },
      page   : {
        $publishable    : true,
        $publicAudience : ['delta', 'attachment'],
        $actions        : [
          { role: 'notebook/admin', can: ['read'] },
          { role: 'notebook/editor', can: ['read'] },
        ],
        delta: {
          $immutable : true,
          $squash    : true,
          $actions   : [
            { role: 'notebook/admin', can: ['read', 'create', 'squash'] },
            { role: 'notebook/editor', can: ['read', 'create'] },
          ],
        },
        attachment: {
          $immutable : true,
          $actions   : [
            { role: 'notebook/admin', can: ['read', 'create'] },
            { role: 'notebook/editor', can: ['read', 'create'] },
          ],
        },
        privateNote: {
          $actions: [
            { role: 'notebook/admin', can: ['read', 'create'] },
            { role: 'notebook/editor', can: ['read', 'create'] },
          ],
        },
      },
    },
  },
};

async function signerForDid(did: BearerDid): Promise<MessageSigner> {
  const vm = did.document.verificationMethod![0];
  const signer = await did.getSigner({ methodId: vm.id });
  return {
    algorithm : signer.algorithm,
    keyId     : vm.id.startsWith('#') ? `${did.uri}${vm.id}` : vm.id,
    sign      : async (data: Uint8Array): Promise<Uint8Array> => signer.sign({ data }),
  };
}

function createInProcessRpc(agent: EnboxPlatformAgent): EnboxRpc {
  return {
    getServerInfo  : async (): Promise<never> => { throw new Error('not implemented'); },
    sendDwnRequest : async (request: EnboxRpcRequest): Promise<EnboxRpcResponse> => {
      const dataStream = request.data instanceof ReadableStream
        ? request.data as ReadableStream<Uint8Array>
        : request.data instanceof Blob
          ? request.data.stream() as ReadableStream<Uint8Array>
          : request.data instanceof Uint8Array
            ? DataStream.fromBytes(request.data)
            : undefined;
      return await agent.dwn.node.processMessage(request.targetDid, request.message, { dataStream });
    },
  };
}

function metadataUpdateParams(
  message: RecordsWriteMessage,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const { messageTimestamp: _ts, parentId: _pid, ...restDescriptor } = message.descriptor;
  return { ...restDescriptor, encryption: message.encryption, recordId: message.recordId, ...overrides };
}

describe('publicAudience writers & key lifecycle', () => {
  let harness: PlatformAgentTestHarness;
  let owner: BearerDid;
  let editor: BearerDid;
  let admin: BearerDid;
  let delegateRw: BearerDid;
  let delegateWriteOnly: BearerDid;
  let delegateProhibited: BearerDid;
  let stranger: BearerDid;
  let configuredDefinition: ModuleDefinition;
  let delegateRwWriteGrant: DataEncodedRecordsWriteMessage;
  let delegateWoWriteGrant: DataEncodedRecordsWriteMessage;
  let delegateProhibitedWriteGrant: DataEncodedRecordsWriteMessage;

  function writeRecord(opts: {
    author?: string;
    target?: string;
    granteeDid?: string;
    data?: string | Uint8Array | Record<string, unknown>;
    messageParams: Record<string, unknown>;
    dwnApi?: AgentDwnApi;
    remote?: boolean;
  }): Promise<DwnResponse<DwnInterface.RecordsWrite>> {
    const { author = owner.uri, target = owner.uri, granteeDid, data, messageParams, dwnApi = harness.agent.dwn, remote = false } = opts;
    const dataStream = data === undefined
      ? undefined
      : new Blob([typeof data === 'string' ? data : data instanceof Uint8Array ? data : JSON.stringify(data)] as BlobPart[]);
    const params = { module: notesdModuleDefinition.module, ...messageParams };
    const req = { author, target, granteeDid, messageType: DwnInterface.RecordsWrite as const, dataStream, messageParams: params };
    return remote ? dwnApi.sendRequest(req) : dwnApi.processRequest(req);
  }

  async function writeOk(opts: Parameters<typeof writeRecord>[0]): Promise<RecordsWriteMessage> {
    const res = await writeRecord(opts);
    expect(res.reply.status.code).toBe(202);
    return res.message;
  }

  async function createDelegateGrant(params: {
    granteeDid: string;
    scope: DwnPermissionScope;
    conditions?: DwnPermissionConditions;
    deliverGrantKey?: boolean;
    moduleDefinition?: ModuleDefinition;
  }): Promise<DataEncodedRecordsWriteMessage> {
    const created = await harness.agent.permissions.createGrant({
      author      : owner.uri,
      grantedTo   : params.granteeDid,
      dateExpires : Time.createOffsetTimestamp({ seconds: 3600 }),
      delegated   : true,
      scope       : params.scope,
      conditions  : params.conditions,
      store       : true,
    });
    const { encodedData, ...rawGrantMessage } = created.message;
    const mirror = await harness.agent.dwn.processRequest({
      author      : params.granteeDid,
      target      : params.granteeDid,
      messageType : DwnInterface.RecordsWrite,
      rawMessage  : rawGrantMessage,
      dataStream  : new Blob([Encoder.base64UrlToBytes(encodedData)]),
      signAsOwner : true,
    });
    expect(mirror.reply.status.code).toBe(202);
    if (params.deliverGrantKey) {
      const granteeKeyInfo = await getEncryptionKeyInfo(harness.agent, params.granteeDid);
      await createGrantKeyRecordsForGrants({
        agent                : harness.agent,
        ownerDid             : owner.uri,
        granteeDid           : params.granteeDid,
        granteeRootPublicKey : granteeKeyInfo.publicKeyJwk,
        grantMessages        : [created.message],
        moduleDefinitions    : [params.moduleDefinition ?? configuredDefinition],
      });
    }
    return created.message;
  }

  async function setupNotebookWithRoles(roles: Array<'editor' | 'admin'> = ['editor', 'admin']): Promise<{ notebookId: string }> {
    const nb = await writeOk({
      data          : { title: 'Team Notebook' },
      messageParams : { dataFormat: 'application/json', modulePath: 'notebook', schema: 'https://example.com/schemas/notebook' },
    });
    for (const role of roles) {
      await writeOk({
        data          : { role: `notebook/${role}` },
        messageParams : {
          dataFormat      : 'application/json',
          modulePath      : `notebook/${role}`,
          parentContextId : nb.recordId,
          recipient       : role === 'editor' ? editor.uri : admin.uri,
          schema          : `https://example.com/schemas/${role}`,
        },
      });
    }
    return { notebookId: nb.recordId };
  }

  async function readRawEntry(target: string, recordId: string): Promise<{ message: RecordsWriteMessage; ciphertext: Uint8Array }> {
    const reply = await harness.agent.dwn.node.processMessage(target, (await RecordsRead.create({
      filter : { recordId },
      signer : await signerForDid(owner),
    })).message) as RecordsReadReply;
    expect(reply.status.code).toBe(200);
    return { message: reply.entry!.recordsWrite!, ciphertext: await DataStream.toBytes(reply.entry!.data!) };
  }

  async function decryptPublicText(message: RecordsWriteMessage, ciphertext: Uint8Array): Promise<string> {
    const plainStream = await Records.decryptPublic(message, DataStream.fromBytes(ciphertext));
    return textDecoder.decode(await DataStream.toBytes(plainStream));
  }

  async function decryptChildText(message: RecordsWriteMessage, ciphertext: Uint8Array, audienceKeyBytes: Uint8Array): Promise<string> {
    const plainStream = await Records.decryptWithPublicAudience(message, DataStream.fromBytes(ciphertext), audienceKeyBytes);
    return textDecoder.decode(await DataStream.toBytes(plainStream));
  }

  async function createSyntheticAudienceFixture(): Promise<{
    bundle: Awaited<ReturnType<typeof createPublicAudienceBundle>>['bundle'];
    cek: Uint8Array;
    didResolver: UniversalResolver;
    iv: Uint8Array;
    privateKeyBytes: Uint8Array;
    publicAudienceKeyInput: {
      algorithm: KeyAgreementAlgorithm.X25519HkdfSha256A256Kw;
      derivationScheme: typeof PUBLIC_AUDIENCE_DERIVATION_SCHEME;
      keyId: string;
      module: string;
      publicKey: PublicKeyJwk;
      rootContextId: string;
      rootPath: string;
    };
  }> {
    const rootPubKey = await X25519.getPublicKey({ key: await X25519.generateKey() }) as PublicKeyJwk;
    const { bundle, privateKeyBytes } = await createPublicAudienceBundle({
      module           : notesdModuleDefinition.module,
      rootContextId    : validContextCid,
      rootPath         : 'standalonePublic',
      sealingPublicKey : rootPubKey,
    });
    return {
      bundle,
      cek                    : crypto.getRandomValues(new Uint8Array(32)),
      didResolver            : new UniversalResolver({ didResolvers: [DidJwk] }),
      iv                     : crypto.getRandomValues(new Uint8Array(16)),
      privateKeyBytes,
      publicAudienceKeyInput : {
        algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
        derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
        keyId            : bundle.keyId,
        module           : notesdModuleDefinition.module,
        publicKey        : bundle.publicKeyJwk,
        rootContextId    : validContextCid,
        rootPath         : 'standalonePublic',
      },
    };
  }

  const testDataLocation = '__TESTDATA__/public-audience-writers';

  beforeAll(async () => {
    harness = await PlatformAgentTestHarness.setup({ agentClass: TestAgent, agentStores: 'memory', testDataLocation });
    await harness.clearStorage();
    await harness.createAgentDid();

    const makeIdentity = async (name: string): Promise<BearerDid> =>
      (await harness.createIdentity({ name, testDwnUrls: [inProcessEndpoint] })).did;

    owner = await makeIdentity('Owner');
    editor = await makeIdentity('Editor');
    admin = await makeIdentity('Admin');
    delegateRw = await makeIdentity('DelegateRW');
    delegateWriteOnly = await makeIdentity('DelegateWO');
    delegateProhibited = await makeIdentity('DelegateProhibited');
    stranger = await makeIdentity('Stranger');

    harness.agent.rpc.sendDwnRequest = createInProcessRpc(harness.agent).sendDwnRequest;

    const modRes = await harness.agent.dwn.processRequest({
      author        : owner.uri,
      target        : owner.uri,
      messageType   : DwnInterface.ModulesConfigure,
      messageParams : { definition: notesdModuleDefinition },
    });
    expect(modRes.reply.status.code).toBe(202);
    configuredDefinition = modRes.message.descriptor.definition;

    const readScope = { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: notesdModuleDefinition.module };
    const writeScope = { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: notesdModuleDefinition.module };
    await createDelegateGrant({ granteeDid: delegateRw.uri, scope: readScope, deliverGrantKey: true });
    delegateRwWriteGrant = await createDelegateGrant({ granteeDid: delegateRw.uri, scope: writeScope });
    delegateWoWriteGrant = await createDelegateGrant({ granteeDid: delegateWriteOnly.uri, scope: writeScope });
    await createDelegateGrant({ granteeDid: delegateProhibited.uri, scope: readScope, deliverGrantKey: true });
    delegateProhibitedWriteGrant = await createDelegateGrant({
      granteeDid : delegateProhibited.uri,
      scope      : writeScope,
      conditions : { publication: PermissionConditionPublication.Prohibited },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  afterAll(async () => {
    await harness?.clearStorage();
    await harness?.closeStorage();
    rmSync(testDataLocation, { force: true, recursive: true });
  });

  describe('standalone $publishable root lifecycle', () => {
    it('creates private, publishes/updates/withdraws/republishes in 1 write, replaces data, and supports direct publish', async () => {
      // 1. Create private standalone $publishable record.
      const initial = await writeOk({
        data          : 'hello private world',
        messageParams : { dataFormat: 'text/plain', modulePath: 'standalonePublic' },
      });
      expect(initial.encryption?.publicAudience).toBeDefined();
      expect(initial.encryption?.disclosedAudienceKey).toBeUndefined();
      expect(initial.encryption?.keyEncryption.some((e): boolean => e.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME)).toBe(true);

      // 2. Metadata-only 1-write publish.
      const publishedMsg = await writeOk({ messageParams: metadataUpdateParams(initial, { published: true }) });
      expect(publishedMsg.descriptor.dataCid).toBe(initial.descriptor.dataCid);
      expect(publishedMsg.encryption?.initializationVector).toBe(initial.encryption?.initializationVector);
      expect(publishedMsg.encryption?.publicAudience).toEqual(initial.encryption?.publicAudience);
      expect(publishedMsg.encryption?.disclosedAudienceKey).toBeDefined();

      const { ciphertext } = await readRawEntry(owner.uri, initial.recordId);
      expect(await decryptPublicText(publishedMsg, ciphertext)).toBe('hello private world');

      // decryptRecordData fast-path works for stranger (zero KMS access).
      const strangerStream = await decryptRecordData({
        agent        : harness.agent,
        author       : stranger.uri,
        dataStream   : DataStream.fromBytes(ciphertext),
        recordsWrite : publishedMsg,
        target       : owner.uri,
      });
      expect(textDecoder.decode(await DataStream.toBytes(strangerStream))).toBe('hello private world');

      // 3. Metadata-only tag update while already published reuses disclosedAudienceKey.
      const tagMsg = await writeOk({ messageParams: metadataUpdateParams(publishedMsg, { published: true, tags: { edition: '2' } }) });
      expect(tagMsg.encryption?.disclosedAudienceKey).toBe(publishedMsg.encryption?.disclosedAudienceKey);

      // 4. Withdraw strips disclosedAudienceKey and stale datePublished while preserving publicAudience.
      const withdrawMsg = await writeOk({ messageParams: metadataUpdateParams(tagMsg, { published: false }) });
      expect(withdrawMsg.descriptor.published).toBe(false);
      expect(withdrawMsg.descriptor.datePublished).toBeUndefined();
      expect(withdrawMsg.encryption?.disclosedAudienceKey).toBeUndefined();
      expect(withdrawMsg.encryption?.publicAudience).toEqual(initial.encryption?.publicAudience);
      await expect(decryptPublicText(withdrawMsg, ciphertext)).rejects.toThrow();

      // 5. Republish reopens the exact same seal.
      const republishMsg = await writeOk({ messageParams: metadataUpdateParams(withdrawMsg, { published: true }) });
      expect(republishMsg.encryption?.disclosedAudienceKey).toBe(publishedMsg.encryption?.disclosedAudienceKey);

      // 6. Replacement-data update while published preserves publicAudience, rotates IV/CID, discloses same key.
      const replaceMsg = await writeOk({
        data          : 'replacement public payload',
        messageParams : {
          dataFormat  : 'text/plain',
          dateCreated : initial.descriptor.dateCreated,
          modulePath  : 'standalonePublic',
          published   : true,
          recordId    : initial.recordId,
        },
      });
      expect(replaceMsg.descriptor.dataCid).not.toBe(initial.descriptor.dataCid);
      expect(replaceMsg.encryption?.initializationVector).not.toBe(initial.encryption?.initializationVector);
      expect(replaceMsg.encryption?.publicAudience).toEqual(initial.encryption?.publicAudience);
      expect(replaceMsg.encryption?.disclosedAudienceKey).toBe(publishedMsg.encryption?.disclosedAudienceKey);
      const replacedEntry = await readRawEntry(owner.uri, initial.recordId);
      expect(await decryptPublicText(replaceMsg, replacedEntry.ciphertext)).toBe('replacement public payload');

      // 7. Direct published create.
      const directMsg = await writeOk({
        data          : 'born public',
        messageParams : { dataFormat: 'text/plain', modulePath: 'standalonePublic', published: true },
      });
      expect(directMsg.encryption?.disclosedAudienceKey).toBeDefined();
      const directEntry = await readRawEntry(owner.uri, directMsg.recordId);
      expect(await decryptPublicText(directMsg, directEntry.ciphertext)).toBe('born public');
    });

    it('rejects publishing on non-$publishable paths and malformed metadata-only publish envelopes', async () => {
      await expect(writeRecord({
        data          : 'secret',
        messageParams : { dataFormat: 'text/plain', modulePath: 'secretFile', published: true },
      })).rejects.toThrow('does not allow publishing');

      const secret = await writeOk({ data: 'secret', messageParams: { dataFormat: 'text/plain', modulePath: 'secretFile' } });
      await expect(writeRecord({
        messageParams: metadataUpdateParams(secret, {
          encryption: { ...secret.encryption!, disclosedAudienceKey: Encoder.bytesToBase64Url(new Uint8Array(32)) },
        }),
      })).rejects.toThrow('does not allow publishing');

      const pub = await writeOk({ data: 'doc', messageParams: { dataFormat: 'text/plain', modulePath: 'standalonePublic' } });
      const envWithoutAudience = structuredClone(pub.encryption!);
      delete envWithoutAudience.publicAudience;
      await expect(writeRecord({
        messageParams: metadataUpdateParams(pub, { encryption: envWithoutAudience, published: true }),
      })).rejects.toThrow('requires encryption.publicAudience');

      await expect(writeRecord({
        messageParams: metadataUpdateParams(pub, { published: true, recordId: undefined }),
      })).rejects.toThrow('Unable to determine contextId');
    });
  });

  describe('$publicAudience root & members (Notesd notebook/page/delta/attachment)', () => {
    it('publishes page & children in 1 write, supports offline editor delta & admin squash, withdraws/republishes & replaces page data', async () => {
      const { notebookId } = await setupNotebookWithRoles();

      const page = await writeOk({
        data          : { title: 'Spec v1' },
        messageParams : {
          dataFormat      : 'application/json',
          modulePath      : 'notebook/page',
          parentContextId : notebookId,
          schema          : 'https://example.com/schemas/page',
        },
      });
      const pageContextId = page.contextId!;

      const delta1 = await writeOk({
        data          : textEncoder.encode('delta-1'),
        messageParams : { dataFormat: 'application/octet-stream', modulePath: 'notebook/page/delta', parentContextId: pageContextId },
      });
      const att = await writeOk({
        data          : textEncoder.encode('attachment-1'),
        messageParams : { dataFormat: 'application/octet-stream', modulePath: 'notebook/page/attachment', parentContextId: pageContextId },
      });
      const priv = await writeOk({
        data          : 'eyes only',
        messageParams : { dataFormat: 'text/plain', modulePath: 'notebook/page/privateNote', parentContextId: pageContextId },
      });

      for (const child of [delta1, att]) {
        expect(child.encryption?.publicAudience).toBeUndefined();
        expect(child.encryption?.disclosedAudienceKey).toBeUndefined();
        const audienceWrap = child.encryption?.keyEncryption.find((e): boolean => e.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME);
        expect(audienceWrap).toBeDefined();
        expect(audienceWrap?.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && audienceWrap.rootContextId).toBe(pageContextId);
        expect(
          audienceWrap?.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && audienceWrap.keyId,
        ).toBe(page.encryption?.publicAudience?.keyId);
      }
      expect(priv.encryption?.keyEncryption.some((e): boolean => e.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME)).toBe(false);

      const delta1Before = await readRawEntry(owner.uri, delta1.recordId);
      const attBefore = await readRawEntry(owner.uri, att.recordId);

      // 1-write page publish leaves child CIDs and ciphertexts completely unchanged.
      const pubPage = await writeOk({ messageParams: metadataUpdateParams(page, { parentContextId: notebookId, published: true }) });
      const disclosedKeyBytes = Records.getDisclosedAudienceKeyBytes(pubPage)!;
      expect(disclosedKeyBytes).toBeInstanceOf(Uint8Array);

      const delta1After = await readRawEntry(owner.uri, delta1.recordId);
      const attAfter = await readRawEntry(owner.uri, att.recordId);
      expect(delta1After.message.descriptor.dataCid).toBe(delta1Before.message.descriptor.dataCid);
      expect(delta1After.ciphertext).toEqual(delta1Before.ciphertext);
      expect(attAfter.message.descriptor.dataCid).toBe(attBefore.message.descriptor.dataCid);
      expect(attAfter.ciphertext).toEqual(attBefore.ciphertext);

      expect(await decryptChildText(delta1After.message, delta1After.ciphertext, disclosedKeyBytes)).toBe('delta-1');
      expect(await decryptChildText(attAfter.message, attAfter.ciphertext, disclosedKeyBytes)).toBe('attachment-1');
      const privEntry = await readRawEntry(owner.uri, priv.recordId);
      await expect(decryptChildText(privEntry.message, privEntry.ciphertext, disclosedKeyBytes)).rejects.toThrow();

      // Offline collaborator writes: stub owner KMS decryption AND outbound RPC offline.
      const kmsStub = sinon.stub(harness.agent.keyManager, 'derivePrivateKeyBytes').rejects(new Error('offline kms'));
      const rpcStub = sinon.stub(harness.agent.rpc, 'sendDwnRequest').rejects(new Error('offline rpc'));
      try {
        await writeOk({
          author        : editor.uri,
          data          : textEncoder.encode('editor-offline-delta'),
          messageParams : {
            dataFormat      : 'application/octet-stream',
            modulePath      : 'notebook/page/delta',
            moduleRole      : 'notebook/editor',
            parentContextId : pageContextId,
          },
        });
        const adminSquash = await writeOk({
          author        : admin.uri,
          data          : textEncoder.encode('admin-offline-squash'),
          messageParams : {
            dataFormat      : 'application/octet-stream',
            modulePath      : 'notebook/page/delta',
            moduleRole      : 'notebook/admin',
            parentContextId : pageContextId,
            squash          : true,
          },
        });
        const squashEntry = await readRawEntry(owner.uri, adminSquash.recordId);
        expect(await decryptChildText(squashEntry.message, squashEntry.ciphertext, disclosedKeyBytes)).toBe('admin-offline-squash');
      } finally {
        kmsStub.restore();
        rpcStub.restore();
      }

      // Missing parentContextId on listed child fails fast.
      await expect(writeRecord({
        data          : textEncoder.encode('orphan'),
        messageParams : { dataFormat: 'application/octet-stream', modulePath: 'notebook/page/delta' },
      })).rejects.toThrow('requires parentContextId');

      // Withdraw -> replacement-data update on nested page preserves publicAudience.
      const withdrawPage = await writeOk({ messageParams: metadataUpdateParams(pubPage, { parentContextId: notebookId, published: false }) });
      expect(withdrawPage.encryption?.disclosedAudienceKey).toBeUndefined();
      expect(withdrawPage.encryption?.publicAudience).toEqual(page.encryption?.publicAudience);

      const replacePage = await writeOk({
        data          : { title: 'Spec v2' },
        messageParams : {
          dataFormat      : 'application/json',
          dateCreated     : page.descriptor.dateCreated,
          modulePath      : 'notebook/page',
          parentContextId : notebookId,
          published       : true,
          recordId        : page.recordId,
          schema          : 'https://example.com/schemas/page',
        },
      });
      expect(replacePage.encryption?.publicAudience).toEqual(page.encryption?.publicAudience);
      expect(replacePage.encryption?.disclosedAudienceKey).toBe(pubPage.encryption?.disclosedAudienceKey);
      const replacedPage = await readRawEntry(owner.uri, page.recordId);
      expect(await decryptPublicText(replacePage, replacedPage.ciphertext)).toBe(JSON.stringify({ title: 'Spec v2' }));
    });
  });

  describe('delegates & remote-mode resolution', () => {
    it('supports read+write delegate lifecycle, blocks write-only & prohibited delegates with 0 writes, and handles remote mode', async () => {
      const { notebookId } = await setupNotebookWithRoles(['editor']);

      // 1. Read+Write delegate creates private page, editor writes delta on delegate-authored page, delegate publishes & withdraws.
      const delPage = await writeOk({
        granteeDid    : delegateRw.uri,
        data          : { title: 'Delegate Page' },
        messageParams : {
          dataFormat      : 'application/json',
          delegatedGrant  : delegateRwWriteGrant,
          modulePath      : 'notebook/page',
          parentContextId : notebookId,
          schema          : 'https://example.com/schemas/page',
        },
      });

      const deltaOnDelPage = await writeOk({
        author        : editor.uri,
        data          : textEncoder.encode('delta-on-delegate-page'),
        messageParams : {
          dataFormat      : 'application/octet-stream',
          modulePath      : 'notebook/page/delta',
          moduleRole      : 'notebook/editor',
          parentContextId : delPage.contextId!,
        },
      });

      const delPub = await writeOk({
        granteeDid    : delegateRw.uri,
        messageParams : metadataUpdateParams(delPage, { delegatedGrant: delegateRwWriteGrant, parentContextId: notebookId, published: true }),
      });
      const delKeyBytes = Records.getDisclosedAudienceKeyBytes(delPub)!;
      const deltaOnDelEntry = await readRawEntry(owner.uri, deltaOnDelPage.recordId);
      expect(await decryptChildText(deltaOnDelEntry.message, deltaOnDelEntry.ciphertext, delKeyBytes)).toBe('delta-on-delegate-page');

      const delWithdraw = await writeOk({
        granteeDid    : delegateRw.uri,
        messageParams : metadataUpdateParams(delPub, { delegatedGrant: delegateRwWriteGrant, parentContextId: notebookId, published: false }),
      });
      expect(delWithdraw.encryption?.disclosedAudienceKey).toBeUndefined();

      // 2. Write-only delegate: private replacement-data edit works; publish fails fast with 0 writes.
      const woPrivateEdit = await writeOk({
        granteeDid    : delegateWriteOnly.uri,
        data          : { title: 'WO Private Edit' },
        messageParams : {
          dataFormat      : 'application/json',
          dateCreated     : delPage.descriptor.dateCreated,
          delegatedGrant  : delegateWoWriteGrant,
          modulePath      : 'notebook/page',
          parentContextId : notebookId,
          recordId        : delPage.recordId,
          schema          : 'https://example.com/schemas/page',
        },
      });
      expect(woPrivateEdit.encryption?.publicAudience).toEqual(delPage.encryption?.publicAudience);

      const countWrites = (spy: sinon.SinonSpy): number => spy.getCalls().filter(
        (call): boolean => (call.args[1] as { descriptor?: { method?: string } })?.descriptor?.method === DwnMethodName.Write,
      ).length;

      const processSpy = sinon.spy(harness.agent.dwn.node, 'processMessage');
      try {
        await expect(writeRecord({
          granteeDid    : delegateWriteOnly.uri,
          messageParams : metadataUpdateParams(woPrivateEdit, {
            delegatedGrant  : delegateWoWriteGrant,
            parentContextId : notebookId,
            published       : true,
          }),
        })).rejects.toThrow('No owner key or covering delegate read grantKey');

        await expect(writeRecord({
          granteeDid    : delegateWriteOnly.uri,
          data          : { title: 'WO Publish Attempt' },
          messageParams : {
            dataFormat      : 'application/json',
            dateCreated     : delPage.descriptor.dateCreated,
            delegatedGrant  : delegateWoWriteGrant,
            modulePath      : 'notebook/page',
            parentContextId : notebookId,
            published       : true,
            recordId        : delPage.recordId,
            schema          : 'https://example.com/schemas/page',
          },
        })).rejects.toThrow('No owner key or covering delegate read grantKey');

        expect(countWrites(processSpy)).toBe(0);
      } finally {
        processSpy.restore();
      }

      // 3. Publication-prohibited delegate fails fast BEFORE unsealing (0 writes), including via permissionGrantId resolution.
      const prohibitedSpy = sinon.spy(harness.agent.dwn.node, 'processMessage');
      try {
        await expect(writeRecord({
          granteeDid    : delegateProhibited.uri,
          messageParams : metadataUpdateParams(woPrivateEdit, {
            parentContextId   : notebookId,
            permissionGrantId : delegateProhibitedWriteGrant.recordId,
            published         : true,
          }),
        })).rejects.toThrow('prohibits publishing');

        await expect(writeRecord({
          granteeDid    : delegateProhibited.uri,
          data          : { title: 'Prohibited Replace' },
          messageParams : {
            dataFormat      : 'application/json',
            dateCreated     : delPage.descriptor.dateCreated,
            delegatedGrant  : delegateProhibitedWriteGrant,
            modulePath      : 'notebook/page',
            parentContextId : notebookId,
            published       : true,
            recordId        : delPage.recordId,
            schema          : 'https://example.com/schemas/page',
          },
        })).rejects.toThrow('prohibits publishing');

        expect(countWrites(prohibitedSpy)).toBe(0);
      } finally {
        prohibitedSpy.restore();
      }

      // Unresolvable delegated grant fails closed before unsealing.
      await expect(writeRecord({
        granteeDid    : stranger.uri,
        messageParams : metadataUpdateParams(woPrivateEdit, {
          parentContextId   : notebookId,
          permissionGrantId : 'nonexistent-grant-id',
          published         : true,
        }),
      })).rejects.toThrow('Unable to resolve delegated permission grant');

      // 4. Remote-only AgentDwnApi (no local DWN): resolves parent bundle via authorized RecordsRead fallback.
      const remoteDwnApi = new AgentDwnApi({ agent: harness.agent });
      try {
        await writeOk({
          author        : editor.uri,
          data          : textEncoder.encode('remote-editor-delta'),
          dwnApi        : remoteDwnApi,
          remote        : true,
          messageParams : {
            dataFormat      : 'application/octet-stream',
            modulePath      : 'notebook/page/delta',
            moduleRole      : 'notebook/editor',
            parentContextId : delPage.contextId!,
          },
        });
        await writeOk({
          granteeDid    : delegateRw.uri,
          data          : textEncoder.encode('remote-delegate-delta'),
          dwnApi        : remoteDwnApi,
          remote        : true,
          messageParams : {
            dataFormat      : 'application/octet-stream',
            delegatedGrant  : delegateRwWriteGrant,
            modulePath      : 'notebook/page/delta',
            parentContextId : delPage.contextId!,
          },
        });
        await expect(writeRecord({
          granteeDid    : delegateWriteOnly.uri,
          data          : textEncoder.encode('wo-remote-delta'),
          dwnApi        : remoteDwnApi,
          remote        : true,
          messageParams : {
            dataFormat      : 'application/octet-stream',
            delegatedGrant  : delegateWoWriteGrant,
            modulePath      : 'notebook/page/delta',
            parentContextId : delPage.contextId!,
          },
        })).rejects.toThrow('Unable to obtain authenticated');

        await expect(writeRecord({
          data          : textEncoder.encode('missing-parent'),
          dwnApi        : remoteDwnApi,
          remote        : true,
          messageParams : {
            dataFormat      : 'application/octet-stream',
            modulePath      : 'notebook/page/delta',
            parentContextId : `${notebookId}/nonexistent-page-id`,
          },
        })).rejects.toThrow('Unable to obtain authenticated');
      } finally {
        await remoteDwnApi.close();
      }
    });

    it('prepares source identity once for a publishable page with page-scoped roles (owner and delegate)', async () => {
      const pageRoleModule: ModuleDefinition = {
        module    : 'https://example.com/modules/notesd-page-roles',
        published : true,
        types     : {
          notebook : { dataFormats: ['application/json'], encryptionRequired: true, schema: 'https://example.com/schemas/notebook' },
          page     : { dataFormats: ['application/json'], encryptionRequired: true, schema: 'https://example.com/schemas/page' },
          viewer   : { dataFormats: ['application/json'], schema: 'https://example.com/schemas/viewer' },
          delta    : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
        },
        structure: {
          notebook: {
            page: {
              $publishable    : true,
              $publicAudience : ['delta'],
              $actions        : [{ role: 'notebook/page/viewer', can: ['read'] }],
              viewer          : { $role: true },
              delta           : { $immutable: true },
            },
          },
        },
      };

      const cfgRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.ModulesConfigure,
        messageParams : { definition: pageRoleModule },
      });
      expect(cfgRes.reply.status.code).toBe(202);

      await createDelegateGrant({
        granteeDid       : delegateRw.uri,
        scope            : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: pageRoleModule.module },
        deliverGrantKey  : true,
        moduleDefinition : cfgRes.message.descriptor.definition,
      });
      const pageRoleWriteGrant = await createDelegateGrant({
        granteeDid : delegateRw.uri,
        scope      : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: pageRoleModule.module },
      });

      const nb = await writeOk({
        data          : { title: 'Scoped Roles Notebook' },
        messageParams : {
          dataFormat : 'application/json',
          module     : pageRoleModule.module,
          modulePath : 'notebook',
          schema     : 'https://example.com/schemas/notebook',
        },
      });

      const prepareSpy = sinon.spy(harness.agent.dwn as any, 'preparePendingAudienceSourceRecord');
      const buildDescSpy = sinon.spy(harness.agent.dwn as any, 'buildPendingAudienceRecordDescriptor');

      for (const actor of [
        { label: 'owner', granteeDid: undefined, delegatedGrant: undefined },
        { label: 'delegate', granteeDid: delegateRw.uri, delegatedGrant: pageRoleWriteGrant },
      ]) {
        prepareSpy.resetHistory();
        buildDescSpy.resetHistory();

        const created = await writeOk({
          granteeDid    : actor.granteeDid,
          data          : { title: `${actor.label}-page-v1` },
          messageParams : {
            dataFormat      : 'application/json',
            delegatedGrant  : actor.delegatedGrant,
            module          : pageRoleModule.module,
            modulePath      : 'notebook/page',
            parentContextId : nb.recordId,
            schema          : 'https://example.com/schemas/page',
          },
        });
        expect(prepareSpy.callCount).toBe(1);
        expect(buildDescSpy.callCount).toBe(1);

        const pageContextId = created.contextId!;
        expect(pageContextId).toBe(`${nb.recordId}/${created.recordId}`);

        const roleWrap = created.encryption?.keyEncryption.find((e): boolean => e.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME);
        const publicWrap = created.encryption?.keyEncryption.find((e): boolean => e.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME);
        expect(roleWrap?.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME && roleWrap.rolePath).toBe('notebook/page/viewer');
        expect(publicWrap?.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && publicWrap.rootContextId).toBe(pageContextId);
        expect(
          publicWrap?.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && publicWrap.keyId,
        ).toBe(created.encryption?.publicAudience?.keyId);

        const provisionedAudience = await EncryptionControl.resolveCurrentAudienceRecord({
          contextId    : pageContextId,
          messageStore : harness.agent.dwn.node.storage.messageStore,
          module       : pageRoleModule.module,
          rolePath     : 'notebook/page/viewer',
          tenant       : owner.uri,
        });
        expect(provisionedAudience?.descriptor.tags?.keyId).toBe(roleWrap?.keyId);

        // Publish -> withdraw -> republish preserves publicAudience verbatim with matching disclosedAudienceKey.
        const shared = { delegatedGrant: actor.delegatedGrant, parentContextId: nb.recordId };
        const pub = await writeOk({ granteeDid: actor.granteeDid, messageParams: metadataUpdateParams(created, { ...shared, published: true }) });
        const raw = await readRawEntry(owner.uri, created.recordId);
        expect(await decryptPublicText(pub, raw.ciphertext)).toBe(JSON.stringify({ title: `${actor.label}-page-v1` }));

        const wd = await writeOk({ granteeDid: actor.granteeDid, messageParams: metadataUpdateParams(pub, { ...shared, published: false }) });
        expect(wd.encryption?.disclosedAudienceKey).toBeUndefined();
        expect(wd.encryption?.publicAudience).toEqual(created.encryption?.publicAudience);

        const repub = await writeOk({ granteeDid: actor.granteeDid, messageParams: metadataUpdateParams(wd, { ...shared, published: true }) });
        expect(repub.encryption?.publicAudience).toEqual(created.encryption?.publicAudience);
        expect(repub.encryption?.disclosedAudienceKey).toBe(pub.encryption?.disclosedAudienceKey);
      }
    });
  });

  describe('security verification & negative checks', () => {
    it('enforces disclosedAudienceKey on anonymous remote responses', async () => {
      const targetDid = await DidJwk.create();
      const targetSigner = await signerForDid(targetDid);
      const { bundle, cek, didResolver, iv, privateKeyBytes, publicAudienceKeyInput } = await createSyntheticAudienceFixture();
      const cipherBytes = await Encryption.encrypt('A256CTR' as any, cek, iv, textEncoder.encode('anon-secret'));

      const makeSigned = (published: boolean, includeDisclosed: boolean): Promise<RecordsWrite> => RecordsWrite.create({
        data            : cipherBytes,
        dataFormat      : 'text/plain',
        module          : notesdModuleDefinition.module,
        modulePath      : 'standalonePublic',
        published,
        signer          : targetSigner,
        encryptionInput : {
          initializationVector : iv,
          key                  : cek,
          keyEncryptionInputs  : [publicAudienceKeyInput],
          publicAudience       : bundle,
          ...(includeDisclosed ? { disclosedAudienceKey: Encoder.bytesToBase64Url(privateKeyBytes) } : {}),
        },
      });

      const validPublic = await makeSigned(true, true);
      const unpublishedEncrypted = await makeSigned(false, false);
      const anonQuery = await RecordsQuery.create({ filter: { module: notesdModuleDefinition.module } });
      const anonRead = await RecordsRead.create({ filter: { recordId: validPublic.message.recordId } });

      // Valid published encrypted record passes both anonymous query and read verification.
      const validQueryReply: RecordsQueryReply = {
        status  : { code: 200, detail: 'OK' },
        entries : [{ ...validPublic.message, encodedData: Encoder.bytesToBase64Url(cipherBytes) }],
      };
      await expect(verifyRemoteDwnResponse({
        didResolver, message: anonQuery.message, reply: validQueryReply, targetDid: targetDid.uri,
      })).resolves.toBeUndefined();

      const validReadReply: RecordsReadReply = {
        status : { code: 200, detail: 'OK' },
        entry  : { recordsWrite: validPublic.message, data: DataStream.fromBytes(cipherBytes) },
      };
      await expect(verifyRemoteDwnResponse({
        didResolver, message: anonRead.message, reply: validReadReply, targetDid: targetDid.uri,
      })).resolves.toBeUndefined();

      // Unpublished encrypted record returned on anonymous RecordsRead (where publishedOnly is false) is rejected.
      const badRead = await RecordsRead.create({ filter: { recordId: unpublishedEncrypted.message.recordId } });
      const badReadReply: RecordsReadReply = {
        status : { code: 200, detail: 'OK' },
        entry  : { recordsWrite: unpublishedEncrypted.message, data: DataStream.fromBytes(cipherBytes) },
      };
      await expect(verifyRemoteDwnResponse({
        didResolver, message: badRead.message, reply: badReadReply, targetDid: targetDid.uri,
      })).rejects.toThrow('without a valid disclosedAudienceKey');

      // Published encrypted record missing disclosedAudienceKey is rejected on anonymous query.
      const missingDisclosed = await makeSigned(true, false);
      const badQueryReply: RecordsQueryReply = {
        status  : { code: 200, detail: 'OK' },
        entries : [{ ...missingDisclosed.message, encodedData: Encoder.bytesToBase64Url(cipherBytes) }],
      };
      await expect(verifyRemoteDwnResponse({
        didResolver, message: anonQuery.message, reply: badQueryReply, targetDid: targetDid.uri,
      })).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyMissing);
    });

    it('rejects unauthenticated, forged, out-of-scope, expired, and tampered-grant publicAudience roots and bad seals', async () => {
      const [tenantDid, delegateDid, attackerDid] = await Promise.all([DidJwk.create(), DidJwk.create(), DidJwk.create()]);
      const [tenantSigner, delegateSigner, attackerSigner] = await Promise.all([
        signerForDid(tenantDid), signerForDid(delegateDid), signerForDid(attackerDid),
      ]);
      const { bundle, cek, didResolver, iv, publicAudienceKeyInput } = await createSyntheticAudienceFixture();

      const makeRoot = async (opts: {
        signer?: MessageSigner;
        delegatedGrant?: DataEncodedRecordsWriteMessage;
        includeBundle?: boolean;
        published?: boolean;
        ownerSign?: boolean;
      }): Promise<RecordsWriteMessage> => {
        const write = await RecordsWrite.create({
          data           : textEncoder.encode('root'),
          dataFormat     : 'text/plain',
          delegatedGrant : opts.delegatedGrant,
          module         : notesdModuleDefinition.module,
          modulePath     : 'standalonePublic',
          published      : opts.published,
          signer         : opts.signer ?? tenantSigner,
          ...(opts.includeBundle === false ? {} : {
            encryptionInput: { initializationVector: iv, key: cek, keyEncryptionInputs: [publicAudienceKeyInput], publicAudience: bundle },
          }),
        });
        if (opts.ownerSign) {
          await write.signAsOwner(tenantSigner);
        }
        return write.message;
      };

      const makeGrant = async (overrides: {
        module?: string;
        modulePath?: string;
        scope?: DwnPermissionScope;
        dateExpires?: string;
        conditions?: DwnPermissionConditions;
      } = {}): Promise<DataEncodedRecordsWriteMessage> => {
        const payload = {
          dateExpires : overrides.dateExpires ?? Time.createOffsetTimestamp({ seconds: 3600 }),
          delegated   : true,
          scope       : overrides.scope ?? {
            interface : DwnInterfaceName.Records,
            method    : DwnMethodName.Write,
            module    : notesdModuleDefinition.module,
          },
          ...(overrides.conditions ? { conditions: overrides.conditions } : {}),
        };
        const bytes = Encoder.objectToBytes(payload);
        const grantWrite = await RecordsWrite.create({
          data       : bytes,
          dataFormat : 'application/json',
          module     : overrides.module ?? PermissionsModule.uri,
          modulePath : overrides.modulePath ?? PermissionsModule.grantPath,
          recipient  : delegateDid.uri,
          signer     : tenantSigner,
        });
        return { ...grantWrite.message, encodedData: Encoder.bytesToBase64Url(bytes) };
      };

      const verifyRoot = (
        message: RecordsWriteMessage,
        overrides: Partial<{ expectedRootPath: string }> = {},
      ): Promise<unknown> => verifyAuthenticatedPublicAudienceRootRecord({
        didResolver,
        expectedContextId : message.contextId!,
        expectedModule    : notesdModuleDefinition.module,
        expectedRecordId  : message.recordId,
        expectedRootPath  : overrides.expectedRootPath ?? 'standalonePublic',
        message,
        tenantDid         : tenantDid.uri,
      });

      // 1-3: Non-tenant author (even with ownerSignature), coordinate mismatch, missing publicAudience.
      await expect(verifyRoot(await makeRoot({ signer: attackerSigner, ownerSign: true }))).rejects.toThrow('expected tenant');
      await expect(verifyRoot(await makeRoot({}), { expectedRootPath: 'notebook/page' })).rejects.toThrow('does not match expected');
      await expect(verifyRoot(await makeRoot({ includeBundle: false }))).rejects.toThrow('missing encryption.publicAudience');

      // 4-8: Embedded authorDelegatedGrant validation (forged record, tampered encodedData, out-of-scope, expired, publication condition).
      const forgedGrant = await makeGrant({ module: 'https://example.com/ordinary-app', modulePath: 'comment' });
      await expect(verifyRoot(await makeRoot({ signer: delegateSigner, delegatedGrant: forgedGrant }))).rejects.toThrow(
        'not a valid PermissionsModule grant record',
      );

      const validGrant = await makeGrant();
      const tamperedGrant: DataEncodedRecordsWriteMessage = {
        ...validGrant,
        encodedData: Encoder.bytesToBase64Url(Encoder.objectToBytes({
          dateExpires : Time.createOffsetTimestamp({ seconds: 7200 }),
          delegated   : true,
          scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: notesdModuleDefinition.module },
        })),
      };
      await expect(verifyRoot(await makeRoot({ signer: delegateSigner, delegatedGrant: tamperedGrant }))).rejects.toThrow(
        DwnErrorCode.RecordsWriteDataCidMismatch,
      );

      const readOnlyGrant = await makeGrant({
        scope: { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: notesdModuleDefinition.module },
      });
      await expect(verifyRoot(await makeRoot({ signer: delegateSigner, delegatedGrant: readOnlyGrant }))).rejects.toThrow('invalid or out-of-scope');

      const expiredGrant = await makeGrant({ dateExpires: '2020-01-01T00:00:00.000000Z' });
      await expect(verifyRoot(await makeRoot({ signer: delegateSigner, delegatedGrant: expiredGrant }))).rejects.toThrow('was not active');

      const requiredGrant = await makeGrant({ conditions: { publication: PermissionConditionPublication.Required } });
      await expect(verifyRoot(await makeRoot({ signer: delegateSigner, delegatedGrant: requiredGrant, published: false }))).rejects.toThrow(
        'publication condition',
      );

      // 9. unsealPublicAudiencePrivateKey rejects non-tenant author and mismatched sealed private key.
      await expect(unsealPublicAudiencePrivateKey({
        agent          : harness.agent,
        authorDid      : editor.uri,
        module         : notesdModuleDefinition.module,
        publicAudience : bundle,
        rootContextId  : validContextCid,
        rootPath       : 'standalonePublic',
        targetDid      : owner.uri,
      })).rejects.toThrow('non-tenant author');

      const ownerPathKey = (configuredDefinition.structure.standalonePublic.$keyAgreement as { publicKeyJwk: PublicKeyJwk }).publicKeyJwk;
      const wrongSealed = await Encryption.wrapSeal({
        privateKeyBytes : crypto.getRandomValues(new Uint8Array(32)),
        keyInput        : {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          audienceKeyId    : bundle.keyId,
          derivationScheme : PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
          keyId            : await Encryption.getKeyId(ownerPathKey),
          module           : notesdModuleDefinition.module,
          publicKey        : ownerPathKey,
          rootContextId    : 'ctx-bad-seal',
          rootPath         : 'standalonePublic',
        },
      });
      await expect(unsealPublicAudiencePrivateKey({
        agent          : harness.agent,
        authorDid      : owner.uri,
        module         : notesdModuleDefinition.module,
        publicAudience : { ...bundle, sealedPrivateKey: wrongSealed },
        rootContextId  : 'ctx-bad-seal',
        rootPath       : 'standalonePublic',
        targetDid      : owner.uri,
      })).rejects.toThrow('does not match publicAudience keyId');

      // 10. Raw DWN admission still enforces PermissionConditionPublication.Prohibited directly.
      const privForRaw = await writeOk({
        granteeDid    : delegateProhibited.uri,
        data          : 'prohibited-pub',
        messageParams : { dataFormat: 'text/plain', delegatedGrant: delegateProhibitedWriteGrant, modulePath: 'standalonePublic' },
      });
      const privUnsealed = await unsealPublicAudiencePrivateKey({
        agent          : harness.agent,
        authorDid      : owner.uri,
        module         : notesdModuleDefinition.module,
        publicAudience : privForRaw.encryption!.publicAudience!,
        rootContextId  : privForRaw.contextId!,
        rootPath       : 'standalonePublic',
        targetDid      : owner.uri,
      });
      const rawWrite = await RecordsWrite.createFrom({
        delegatedGrant      : delegateProhibitedWriteGrant,
        encryption          : { ...privForRaw.encryption!, disclosedAudienceKey: Encoder.bytesToBase64Url(privUnsealed) },
        published           : true,
        recordsWriteMessage : privForRaw,
        signer              : await signerForDid(delegateProhibited),
      });
      const rawReply: GenericMessageReply = await harness.agent.dwn.node.processMessage(owner.uri, rawWrite.message);
      expect(rawReply.status.code).toBe(401);
      expect(rawReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationConditionPublicationProhibited);
    });
  });
});
