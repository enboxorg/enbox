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
import type { DwnPermissionConditions, DwnPermissionScope, EnboxPlatformAgent } from '../src/index.js';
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

const notesdModuleDefinition: ModuleDefinition = {
  module    : 'https://example.com/modules/notesd',
  published : true,
  types     : {
    notebook: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://example.com/schemas/notebook',
    },
    admin: {
      dataFormats : ['application/json'],
      schema      : 'https://example.com/schemas/admin',
    },
    editor: {
      dataFormats : ['application/json'],
      schema      : 'https://example.com/schemas/editor',
    },
    page: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://example.com/schemas/page',
    },
    delta: {
      dataFormats        : ['application/octet-stream'],
      encryptionRequired : true,
    },
    attachment: {
      dataFormats        : ['application/octet-stream'],
      encryptionRequired : true,
    },
    privateNote: {
      dataFormats        : ['text/plain'],
      encryptionRequired : true,
    },
    secretFile: {
      dataFormats        : ['text/plain'],
      encryptionRequired : true,
    },
    standalonePublic: {
      dataFormats        : ['text/plain'],
      encryptionRequired : true,
    },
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

  function metadataUpdateParams(
    message: RecordsWriteMessage,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const { messageTimestamp: _ts, parentId: _pid, ...restDescriptor } = message.descriptor;
    return {
      ...restDescriptor,
      encryption : message.encryption,
      recordId   : message.recordId,
      ...overrides,
    };
  }

  async function installModules(didUri: string): Promise<void> {
    const modRes = await harness.agent.dwn.processRequest({
      author        : didUri,
      target        : didUri,
      messageType   : DwnInterface.ModulesConfigure,
      messageParams : { definition: notesdModuleDefinition },
    });
    expect(modRes.reply.status.code).toBe(202);
    configuredDefinition = modRes.message.descriptor.definition;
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
    // Mirror the grant into the grantee's DWN so `getPermissionForRequest` / `populateDelegatedGrantForWrite` can resolve it.
    const { encodedData, ...rawGrantMessage } = created.message;
    const mirrorGrant = await harness.agent.dwn.processRequest({
      author      : params.granteeDid,
      target      : params.granteeDid,
      messageType : DwnInterface.RecordsWrite,
      rawMessage  : rawGrantMessage,
      dataStream  : new Blob([Encoder.base64UrlToBytes(encodedData)]),
      signAsOwner : true,
    });
    expect(mirrorGrant.reply.status.code).toBe(202);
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

  async function readRawEntry(target: string, recordId: string): Promise<{
    message: RecordsWriteMessage;
    ciphertext: Uint8Array;
  }> {
    const reply = await harness.agent.dwn.node.processMessage(target, (await RecordsRead.create({
      filter : { recordId },
      signer : await signerForDid(owner),
    })).message) as RecordsReadReply;
    expect(reply.status.code).toBe(200);
    const ciphertext = await DataStream.toBytes(reply.entry!.data!);
    return { message: reply.entry!.recordsWrite!, ciphertext };
  }

  async function decryptPublicText(message: RecordsWriteMessage, ciphertext: Uint8Array): Promise<string> {
    const plainStream = await Records.decryptPublic(message, DataStream.fromBytes(ciphertext));
    return textDecoder.decode(await DataStream.toBytes(plainStream));
  }

  async function decryptChildText(
    message: RecordsWriteMessage,
    ciphertext: Uint8Array,
    audienceKeyBytes: Uint8Array,
  ): Promise<string> {
    const plainStream = await Records.decryptWithPublicAudience(
      message,
      DataStream.fromBytes(ciphertext),
      audienceKeyBytes,
    );
    return textDecoder.decode(await DataStream.toBytes(plainStream));
  }

  const testDataLocation = '__TESTDATA__/public-audience-writers';

  beforeAll(async () => {
    harness = await PlatformAgentTestHarness.setup({
      agentClass  : TestAgent,
      agentStores : 'memory',
      testDataLocation,
    });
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

    // Route all outbound RPC straight to the local in-process DWN (fast, deterministic, zero network stalls).
    const inProcessRpc = createInProcessRpc(harness.agent);
    harness.agent.rpc.sendDwnRequest = inProcessRpc.sendDwnRequest;

    await installModules(owner.uri);

    // Provision delegates.
    await createDelegateGrant({
      granteeDid      : delegateRw.uri,
      scope           : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: notesdModuleDefinition.module },
      deliverGrantKey : true,
    });
    delegateRwWriteGrant = await createDelegateGrant({
      granteeDid : delegateRw.uri,
      scope      : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: notesdModuleDefinition.module },
    });
    delegateWoWriteGrant = await createDelegateGrant({
      granteeDid : delegateWriteOnly.uri,
      scope      : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: notesdModuleDefinition.module },
    });
    await createDelegateGrant({
      granteeDid      : delegateProhibited.uri,
      scope           : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: notesdModuleDefinition.module },
      deliverGrantKey : true,
    });
    delegateProhibitedWriteGrant = await createDelegateGrant({
      granteeDid : delegateProhibited.uri,
      scope      : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: notesdModuleDefinition.module },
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
      const createRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob(['hello private world']),
        messageParams : {
          dataFormat : 'text/plain',
          module     : notesdModuleDefinition.module,
          modulePath : 'standalonePublic',
        },
      });
      expect(createRes.reply.status.code).toBe(202);
      const initial = createRes.message;
      expect(initial.encryption?.publicAudience).toBeDefined();
      expect(initial.encryption?.disclosedAudienceKey).toBeUndefined();
      expect(
        initial.encryption?.keyEncryption.some((e): boolean => e.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME),
      ).toBe(true);

      // 2. Metadata-only 1-write publish.
      const publishRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : metadataUpdateParams(initial, { published: true }),
      });
      expect(publishRes.reply.status.code).toBe(202);
      const publishedMsg = publishRes.message;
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
      const tagRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : metadataUpdateParams(publishedMsg, { published: true, tags: { edition: '2' } }),
      });
      expect(tagRes.reply.status.code).toBe(202);
      expect(tagRes.message.encryption?.disclosedAudienceKey).toBe(publishedMsg.encryption?.disclosedAudienceKey);

      // 4. Withdraw strips disclosedAudienceKey and stale datePublished while preserving publicAudience.
      const withdrawRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : metadataUpdateParams(tagRes.message, { published: false }),
      });
      expect(withdrawRes.reply.status.code).toBe(202);
      expect(withdrawRes.message.descriptor.published).toBe(false);
      expect(withdrawRes.message.descriptor.datePublished).toBeUndefined();
      expect(withdrawRes.message.encryption?.disclosedAudienceKey).toBeUndefined();
      expect(withdrawRes.message.encryption?.publicAudience).toEqual(initial.encryption?.publicAudience);
      await expect(decryptPublicText(withdrawRes.message, ciphertext)).rejects.toThrow();

      // 5. Republish reopens the exact same seal.
      const republishRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : metadataUpdateParams(withdrawRes.message, { published: true }),
      });
      expect(republishRes.reply.status.code).toBe(202);
      expect(republishRes.message.encryption?.disclosedAudienceKey).toBe(publishedMsg.encryption?.disclosedAudienceKey);

      // 6. Replacement-data update while published preserves publicAudience, rotates IV/CID, discloses same key.
      const replaceRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob(['replacement public payload']),
        messageParams : {
          dataFormat  : 'text/plain',
          dateCreated : initial.descriptor.dateCreated,
          module      : notesdModuleDefinition.module,
          modulePath  : 'standalonePublic',
          published   : true,
          recordId    : initial.recordId,
        },
      });
      expect(replaceRes.reply.status.code).toBe(202);
      expect(replaceRes.message.descriptor.dataCid).not.toBe(initial.descriptor.dataCid);
      expect(replaceRes.message.encryption?.initializationVector).not.toBe(initial.encryption?.initializationVector);
      expect(replaceRes.message.encryption?.publicAudience).toEqual(initial.encryption?.publicAudience);
      expect(replaceRes.message.encryption?.disclosedAudienceKey).toBe(publishedMsg.encryption?.disclosedAudienceKey);
      const replacedEntry = await readRawEntry(owner.uri, initial.recordId);
      expect(await decryptPublicText(replaceRes.message, replacedEntry.ciphertext)).toBe('replacement public payload');

      // 7. Direct published create.
      const directRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob(['born public']),
        messageParams : {
          dataFormat : 'text/plain',
          module     : notesdModuleDefinition.module,
          modulePath : 'standalonePublic',
          published  : true,
        },
      });
      expect(directRes.reply.status.code).toBe(202);
      expect(directRes.message.encryption?.disclosedAudienceKey).toBeDefined();
      const directEntry = await readRawEntry(owner.uri, directRes.message.recordId);
      expect(await decryptPublicText(directRes.message, directEntry.ciphertext)).toBe('born public');
    });

    it('rejects publishing on non-$publishable paths and malformed metadata-only publish envelopes', async () => {
      // Non-$publishable create rejects before write.
      await expect(harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob(['secret']),
        messageParams : {
          dataFormat : 'text/plain',
          module     : notesdModuleDefinition.module,
          modulePath : 'secretFile',
          published  : true,
        },
      })).rejects.toThrow('does not allow publishing');

      // Non-$publishable metadata-only update with pre-populated disclosedAudienceKey rejects.
      const secretCreate = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob(['secret']),
        messageParams : {
          dataFormat : 'text/plain',
          module     : notesdModuleDefinition.module,
          modulePath : 'secretFile',
        },
      });
      expect(secretCreate.reply.status.code).toBe(202);
      await expect(harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          ...secretCreate.message.descriptor,
          encryption : { ...secretCreate.message.encryption!, disclosedAudienceKey: Encoder.bytesToBase64Url(new Uint8Array(32)) },
          recordId   : secretCreate.message.recordId,
        },
      })).rejects.toThrow('does not allow publishing');

      // Metadata-only publish missing publicAudience rejects.
      const pubCreate = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob(['doc']),
        messageParams : {
          dataFormat : 'text/plain',
          module     : notesdModuleDefinition.module,
          modulePath : 'standalonePublic',
        },
      });
      const envWithoutAudience = structuredClone(pubCreate.message.encryption!);
      delete envWithoutAudience.publicAudience;
      await expect(harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          ...pubCreate.message.descriptor,
          encryption : envWithoutAudience,
          published  : true,
          recordId   : pubCreate.message.recordId,
        },
      })).rejects.toThrow('requires encryption.publicAudience');

      // Metadata-only publish missing recordId rejects.
      await expect(harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          ...pubCreate.message.descriptor,
          encryption : pubCreate.message.encryption,
          published  : true,
        },
      })).rejects.toThrow('Unable to determine contextId');
    });
  });

  describe('$publicAudience root & members (Notesd notebook/page/delta/attachment)', () => {
    async function setupNotebookWithRoles(): Promise<{ notebookId: string }> {
      const nbRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob([JSON.stringify({ title: 'Team Notebook' })]),
        messageParams : {
          dataFormat : 'application/json',
          module     : notesdModuleDefinition.module,
          modulePath : 'notebook',
          schema     : 'https://example.com/schemas/notebook',
        },
      });
      expect(nbRes.reply.status.code).toBe(202);
      const notebookId = nbRes.message.recordId;

      for (const [rolePath, recipient] of [
        ['notebook/editor', editor.uri],
        ['notebook/admin', admin.uri],
      ] as const) {
        const roleRes = await harness.agent.dwn.processRequest({
          author        : owner.uri,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          dataStream    : new Blob([JSON.stringify({ role: rolePath })]),
          messageParams : {
            dataFormat      : 'application/json',
            module          : notesdModuleDefinition.module,
            modulePath      : rolePath,
            parentContextId : notebookId,
            recipient,
            schema          : `https://example.com/schemas/${rolePath.split('/')[1]}`,
          },
        });
        expect(roleRes.reply.status.code).toBe(202);
      }
      return { notebookId };
    }

    it('publishes page & children in 1 write, supports offline editor delta & admin squash, withdraws/republishes & replaces page data', async () => {
      const { notebookId } = await setupNotebookWithRoles();

      // Create private page.
      const pageRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob([JSON.stringify({ title: 'Spec v1' })]),
        messageParams : {
          dataFormat      : 'application/json',
          module          : notesdModuleDefinition.module,
          modulePath      : 'notebook/page',
          parentContextId : notebookId,
          schema          : 'https://example.com/schemas/page',
        },
      });
      expect(pageRes.reply.status.code).toBe(202);
      const page = pageRes.message;
      const pageContextId = page.contextId!;

      // Create listed members (delta + attachment) and unlisted privateNote.
      const delta1Res = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob([textEncoder.encode('delta-1')]),
        messageParams : {
          dataFormat      : 'application/octet-stream',
          module          : notesdModuleDefinition.module,
          modulePath      : 'notebook/page/delta',
          parentContextId : pageContextId,
        },
      });
      const attRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob([textEncoder.encode('attachment-1')]),
        messageParams : {
          dataFormat      : 'application/octet-stream',
          module          : notesdModuleDefinition.module,
          modulePath      : 'notebook/page/attachment',
          parentContextId : pageContextId,
        },
      });
      const privRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob(['eyes only']),
        messageParams : {
          dataFormat      : 'text/plain',
          module          : notesdModuleDefinition.module,
          modulePath      : 'notebook/page/privateNote',
          parentContextId : pageContextId,
        },
      });
      expect(delta1Res.reply.status.code).toBe(202);
      expect(attRes.reply.status.code).toBe(202);
      expect(privRes.reply.status.code).toBe(202);

      for (const child of [delta1Res.message, attRes.message]) {
        expect(child.encryption?.publicAudience).toBeUndefined();
        expect(child.encryption?.disclosedAudienceKey).toBeUndefined();
        const audienceWrap = child.encryption?.keyEncryption.find((e): boolean => e.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME);
        expect(audienceWrap).toBeDefined();
        expect(audienceWrap?.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && audienceWrap.rootContextId).toBe(pageContextId);
        expect(
          audienceWrap?.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && audienceWrap.keyId,
        ).toBe(page.encryption?.publicAudience?.keyId);
      }
      expect(privRes.message.encryption?.keyEncryption.some((e): boolean => e.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME)).toBe(false);

      const delta1Before = await readRawEntry(owner.uri, delta1Res.message.recordId);
      const attBefore = await readRawEntry(owner.uri, attRes.message.recordId);

      // 1-write page publish leaves child CIDs and ciphertexts completely unchanged.
      const pubPageRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : metadataUpdateParams(page, { parentContextId: notebookId, published: true }),
      });
      expect(pubPageRes.reply.status.code).toBe(202);
      const disclosedKeyBytes = Records.getDisclosedAudienceKeyBytes(pubPageRes.message)!;
      expect(disclosedKeyBytes).toBeInstanceOf(Uint8Array);

      const delta1After = await readRawEntry(owner.uri, delta1Res.message.recordId);
      const attAfter = await readRawEntry(owner.uri, attRes.message.recordId);
      expect(delta1After.message.descriptor.dataCid).toBe(delta1Before.message.descriptor.dataCid);
      expect(delta1After.ciphertext).toEqual(delta1Before.ciphertext);
      expect(attAfter.message.descriptor.dataCid).toBe(attBefore.message.descriptor.dataCid);
      expect(attAfter.ciphertext).toEqual(attBefore.ciphertext);

      expect(await decryptChildText(delta1After.message, delta1After.ciphertext, disclosedKeyBytes)).toBe('delta-1');
      expect(await decryptChildText(attAfter.message, attAfter.ciphertext, disclosedKeyBytes)).toBe('attachment-1');
      const privEntry = await readRawEntry(owner.uri, privRes.message.recordId);
      await expect(decryptChildText(privEntry.message, privEntry.ciphertext, disclosedKeyBytes)).rejects.toThrow();

      // Offline collaborator writes: stub owner KMS decryption AND outbound RPC offline.
      const kmsStub = sinon.stub(harness.agent.keyManager, 'derivePrivateKeyBytes').rejects(new Error('offline kms'));
      const rpcStub = sinon.stub(harness.agent.rpc, 'sendDwnRequest').rejects(new Error('offline rpc'));
      try {
        const editorDeltaRes = await harness.agent.dwn.processRequest({
          author        : editor.uri,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          dataStream    : new Blob([textEncoder.encode('editor-offline-delta')]),
          messageParams : {
            dataFormat      : 'application/octet-stream',
            module          : notesdModuleDefinition.module,
            modulePath      : 'notebook/page/delta',
            moduleRole      : 'notebook/editor',
            parentContextId : pageContextId,
          },
        });
        expect(editorDeltaRes.reply.status.code).toBe(202);

        const adminSquashRes = await harness.agent.dwn.processRequest({
          author        : admin.uri,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          dataStream    : new Blob([textEncoder.encode('admin-offline-squash')]),
          messageParams : {
            dataFormat      : 'application/octet-stream',
            module          : notesdModuleDefinition.module,
            modulePath      : 'notebook/page/delta',
            moduleRole      : 'notebook/admin',
            parentContextId : pageContextId,
            squash          : true,
          },
        });
        expect(adminSquashRes.reply.status.code).toBe(202);

        const squashEntry = await readRawEntry(owner.uri, adminSquashRes.message.recordId);
        expect(await decryptChildText(squashEntry.message, squashEntry.ciphertext, disclosedKeyBytes)).toBe('admin-offline-squash');
      } finally {
        kmsStub.restore();
        rpcStub.restore();
      }

      // Missing parentContextId on listed child fails fast.
      await expect(harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob([textEncoder.encode('orphan')]),
        messageParams : {
          dataFormat : 'application/octet-stream',
          module     : notesdModuleDefinition.module,
          modulePath : 'notebook/page/delta',
        },
      })).rejects.toThrow('requires parentContextId');

      // Withdraw -> republish -> replacement-data update on nested page preserves publicAudience.
      const withdrawPageRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : metadataUpdateParams(pubPageRes.message, { parentContextId: notebookId, published: false }),
      });
      expect(withdrawPageRes.reply.status.code).toBe(202);
      expect(withdrawPageRes.message.encryption?.disclosedAudienceKey).toBeUndefined();
      expect(withdrawPageRes.message.encryption?.publicAudience).toEqual(page.encryption?.publicAudience);

      const replacePageRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob([JSON.stringify({ title: 'Spec v2' })]),
        messageParams : {
          dataFormat      : 'application/json',
          dateCreated     : page.descriptor.dateCreated,
          module          : notesdModuleDefinition.module,
          modulePath      : 'notebook/page',
          parentContextId : notebookId,
          published       : true,
          recordId        : page.recordId,
          schema          : 'https://example.com/schemas/page',
        },
      });
      expect(replacePageRes.reply.status.code).toBe(202);
      expect(replacePageRes.message.encryption?.publicAudience).toEqual(page.encryption?.publicAudience);
      expect(replacePageRes.message.encryption?.disclosedAudienceKey).toBe(pubPageRes.message.encryption?.disclosedAudienceKey);
      const replacedPage = await readRawEntry(owner.uri, page.recordId);
      expect(await decryptPublicText(replacePageRes.message, replacedPage.ciphertext)).toBe(JSON.stringify({ title: 'Spec v2' }));
    });
  });

  describe('delegates & remote-mode resolution', () => {
    it('supports read+write delegate lifecycle, blocks write-only & prohibited delegates with 0 writes, and handles remote mode', async () => {
      // Create notebook + editor role for delegate tests.
      const nbRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob([JSON.stringify({ title: 'Delegate Notebook' })]),
        messageParams : {
          dataFormat : 'application/json',
          module     : notesdModuleDefinition.module,
          modulePath : 'notebook',
          schema     : 'https://example.com/schemas/notebook',
        },
      });
      const notebookId = nbRes.message.recordId;
      await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob([JSON.stringify({ role: 'editor' })]),
        messageParams : {
          dataFormat      : 'application/json',
          module          : notesdModuleDefinition.module,
          modulePath      : 'notebook/editor',
          parentContextId : notebookId,
          recipient       : editor.uri,
          schema          : 'https://example.com/schemas/editor',
        },
      });

      // 1. Read+Write delegate creates private page, editor writes delta on delegate-authored page, delegate publishes & withdraws.
      const delPageRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        granteeDid    : delegateRw.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob([JSON.stringify({ title: 'Delegate Page' })]),
        messageParams : {
          dataFormat      : 'application/json',
          delegatedGrant  : delegateRwWriteGrant,
          module          : notesdModuleDefinition.module,
          modulePath      : 'notebook/page',
          parentContextId : notebookId,
          schema          : 'https://example.com/schemas/page',
        },
      });
      expect(delPageRes.reply.status.code).toBe(202);
      const delPage = delPageRes.message;

      // Editor verifies embedded authorDelegatedGrant on delegate-authored page and wraps delta.
      const deltaOnDelPage = await harness.agent.dwn.processRequest({
        author        : editor.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob([textEncoder.encode('delta-on-delegate-page')]),
        messageParams : {
          dataFormat      : 'application/octet-stream',
          module          : notesdModuleDefinition.module,
          modulePath      : 'notebook/page/delta',
          moduleRole      : 'notebook/editor',
          parentContextId : delPage.contextId!,
        },
      });
      expect(deltaOnDelPage.reply.status.code).toBe(202);

      // Read+Write delegate publishes (unsealing via delegate read grantKey), then withdraws.
      const delPubRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        granteeDid    : delegateRw.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : metadataUpdateParams(delPage, {
          delegatedGrant  : delegateRwWriteGrant,
          parentContextId : notebookId,
          published       : true,
        }),
      });
      expect(delPubRes.reply.status.code).toBe(202);
      const delKeyBytes = Records.getDisclosedAudienceKeyBytes(delPubRes.message)!;
      const deltaOnDelEntry = await readRawEntry(owner.uri, deltaOnDelPage.message.recordId);
      expect(await decryptChildText(deltaOnDelEntry.message, deltaOnDelEntry.ciphertext, delKeyBytes)).toBe('delta-on-delegate-page');

      const delWithdrawRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        granteeDid    : delegateRw.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : metadataUpdateParams(delPubRes.message, {
          delegatedGrant  : delegateRwWriteGrant,
          parentContextId : notebookId,
          published       : false,
        }),
      });
      expect(delWithdrawRes.reply.status.code).toBe(202);
      expect(delWithdrawRes.message.encryption?.disclosedAudienceKey).toBeUndefined();

      // 2. Write-only delegate: private replacement-data edit works; publish fails fast with 0 writes.
      const woPrivateEdit = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        granteeDid    : delegateWriteOnly.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob([JSON.stringify({ title: 'WO Private Edit' })]),
        messageParams : {
          dataFormat      : 'application/json',
          dateCreated     : delPage.descriptor.dateCreated,
          delegatedGrant  : delegateWoWriteGrant,
          module          : notesdModuleDefinition.module,
          modulePath      : 'notebook/page',
          parentContextId : notebookId,
          recordId        : delPage.recordId,
          schema          : 'https://example.com/schemas/page',
        },
      });
      expect(woPrivateEdit.reply.status.code).toBe(202);
      expect(woPrivateEdit.message.encryption?.publicAudience).toEqual(delPage.encryption?.publicAudience);

      const processSpy = sinon.spy(harness.agent.dwn.node, 'processMessage');
      try {
        await expect(harness.agent.dwn.processRequest({
          author        : owner.uri,
          granteeDid    : delegateWriteOnly.uri,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : metadataUpdateParams(woPrivateEdit.message, {
            delegatedGrant  : delegateWoWriteGrant,
            parentContextId : notebookId,
            published       : true,
          }),
        })).rejects.toThrow('No owner key or covering delegate read grantKey');

        await expect(harness.agent.dwn.processRequest({
          author        : owner.uri,
          granteeDid    : delegateWriteOnly.uri,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          dataStream    : new Blob([JSON.stringify({ title: 'WO Publish Attempt' })]),
          messageParams : {
            dataFormat      : 'application/json',
            dateCreated     : delPage.descriptor.dateCreated,
            delegatedGrant  : delegateWoWriteGrant,
            module          : notesdModuleDefinition.module,
            modulePath      : 'notebook/page',
            parentContextId : notebookId,
            published       : true,
            recordId        : delPage.recordId,
            schema          : 'https://example.com/schemas/page',
          },
        })).rejects.toThrow('No owner key or covering delegate read grantKey');

        const writeCalls = processSpy.getCalls().filter(
          (call): boolean => (call.args[1] as { descriptor?: { method?: string } })?.descriptor?.method === DwnMethodName.Write,
        );
        expect(writeCalls).toHaveLength(0);
      } finally {
        processSpy.restore();
      }

      // 3. Publication-prohibited delegate fails fast BEFORE unsealing (0 writes), including via permissionGrantId resolution.
      const prohibitedSpy = sinon.spy(harness.agent.dwn.node, 'processMessage');
      try {
        await expect(harness.agent.dwn.processRequest({
          author        : owner.uri,
          granteeDid    : delegateProhibited.uri,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : metadataUpdateParams(woPrivateEdit.message, {
            parentContextId   : notebookId,
            permissionGrantId : delegateProhibitedWriteGrant.recordId,
            published         : true,
          }),
        })).rejects.toThrow('prohibits publishing');

        await expect(harness.agent.dwn.processRequest({
          author        : owner.uri,
          granteeDid    : delegateProhibited.uri,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          dataStream    : new Blob([JSON.stringify({ title: 'Prohibited Replace' })]),
          messageParams : {
            dataFormat      : 'application/json',
            dateCreated     : delPage.descriptor.dateCreated,
            delegatedGrant  : delegateProhibitedWriteGrant,
            module          : notesdModuleDefinition.module,
            modulePath      : 'notebook/page',
            parentContextId : notebookId,
            published       : true,
            recordId        : delPage.recordId,
            schema          : 'https://example.com/schemas/page',
          },
        })).rejects.toThrow('prohibits publishing');

        const writeCalls = prohibitedSpy.getCalls().filter(
          (call): boolean => (call.args[1] as { descriptor?: { method?: string } })?.descriptor?.method === DwnMethodName.Write,
        );
        expect(writeCalls).toHaveLength(0);
      } finally {
        prohibitedSpy.restore();
      }

      // Unresolvable delegated grant fails closed before unsealing.
      await expect(harness.agent.dwn.processRequest({
        author        : owner.uri,
        granteeDid    : stranger.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : metadataUpdateParams(woPrivateEdit.message, {
          parentContextId   : notebookId,
          permissionGrantId : 'nonexistent-grant-id',
          published         : true,
        }),
      })).rejects.toThrow('Unable to resolve delegated permission grant');

      // 4. Remote-only AgentDwnApi (no local DWN): resolves parent bundle via authorized RecordsRead fallback.
      const remoteDwnApi = new AgentDwnApi({ agent: harness.agent });
      try {
        // Editor writes delta via remote RecordsRead fallback.
        const remoteEditorDelta = await remoteDwnApi.sendRequest({
          author        : editor.uri,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          dataStream    : new Blob([textEncoder.encode('remote-editor-delta')]),
          messageParams : {
            dataFormat      : 'application/octet-stream',
            module          : notesdModuleDefinition.module,
            modulePath      : 'notebook/page/delta',
            moduleRole      : 'notebook/editor',
            parentContextId : delPage.contextId!,
          },
        });
        expect(remoteEditorDelta.reply.status.code).toBe(202);

        // Read+Write delegate writes delta via remote RecordsRead with delegated read grant.
        const remoteDelDelta = await remoteDwnApi.sendRequest({
          author        : owner.uri,
          granteeDid    : delegateRw.uri,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          dataStream    : new Blob([textEncoder.encode('remote-delegate-delta')]),
          messageParams : {
            dataFormat      : 'application/octet-stream',
            delegatedGrant  : delegateRwWriteGrant,
            module          : notesdModuleDefinition.module,
            modulePath      : 'notebook/page/delta',
            parentContextId : delPage.contextId!,
          },
        });
        expect(remoteDelDelta.reply.status.code).toBe(202);

        // Write-only delegate in remote mode has no RecordsRead grant -> fails fast.
        await expect(remoteDwnApi.sendRequest({
          author        : owner.uri,
          granteeDid    : delegateWriteOnly.uri,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          dataStream    : new Blob([textEncoder.encode('wo-remote-delta')]),
          messageParams : {
            dataFormat      : 'application/octet-stream',
            delegatedGrant  : delegateWoWriteGrant,
            module          : notesdModuleDefinition.module,
            modulePath      : 'notebook/page/delta',
            parentContextId : delPage.contextId!,
          },
        })).rejects.toThrow('Unable to obtain authenticated');

        // Missing parent record in remote mode fails fast.
        await expect(remoteDwnApi.sendRequest({
          author        : owner.uri,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          dataStream    : new Blob([textEncoder.encode('missing-parent')]),
          messageParams : {
            dataFormat      : 'application/octet-stream',
            module          : notesdModuleDefinition.module,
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
      const installedPageRoleDef = cfgRes.message.descriptor.definition;

      await createDelegateGrant({
        granteeDid       : delegateRw.uri,
        scope            : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: pageRoleModule.module },
        deliverGrantKey  : true,
        moduleDefinition : installedPageRoleDef,
      });
      const pageRoleWriteGrant = await createDelegateGrant({
        granteeDid : delegateRw.uri,
        scope      : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: pageRoleModule.module },
      });

      const nbRes = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob([JSON.stringify({ title: 'Scoped Roles Notebook' })]),
        messageParams : {
          dataFormat : 'application/json',
          module     : pageRoleModule.module,
          modulePath : 'notebook',
          schema     : 'https://example.com/schemas/notebook',
        },
      });
      expect(nbRes.reply.status.code).toBe(202);
      const notebookId = nbRes.message.recordId;

      const prepareSpy = sinon.spy(harness.agent.dwn as any, 'preparePendingAudienceSourceRecord');
      const buildDescSpy = sinon.spy(harness.agent.dwn as any, 'buildPendingAudienceRecordDescriptor');

      for (const actor of [
        { label: 'owner', granteeDid: undefined, delegatedGrant: undefined },
        { label: 'delegate', granteeDid: delegateRw.uri, delegatedGrant: pageRoleWriteGrant },
      ]) {
        prepareSpy.resetHistory();
        buildDescSpy.resetHistory();

        const createRes = await harness.agent.dwn.processRequest({
          author        : owner.uri,
          granteeDid    : actor.granteeDid,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          dataStream    : new Blob([JSON.stringify({ title: `${actor.label}-page-v1` })]),
          messageParams : {
            dataFormat      : 'application/json',
            delegatedGrant  : actor.delegatedGrant,
            module          : pageRoleModule.module,
            modulePath      : 'notebook/page',
            parentContextId : notebookId,
            schema          : 'https://example.com/schemas/page',
          },
        });
        expect(createRes.reply.status.code).toBe(202);
        // Identity preparation runs exactly once even when BOTH pending role audience and publicAudience apply.
        expect(prepareSpy.callCount).toBe(1);
        expect(buildDescSpy.callCount).toBe(1);

        const created = createRes.message;
        const pageContextId = created.contextId!;
        expect(pageContextId).toBe(`${notebookId}/${created.recordId}`);

        const roleWrap = created.encryption?.keyEncryption.find((e): boolean => e.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME);
        const publicWrap = created.encryption?.keyEncryption.find((e): boolean => e.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME);
        expect(roleWrap).toBeDefined();
        expect(roleWrap?.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME && roleWrap.rolePath).toBe('notebook/page/viewer');
        expect(publicWrap).toBeDefined();
        expect(publicWrap?.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && publicWrap.rootContextId).toBe(pageContextId);
        expect(publicWrap?.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME && publicWrap.keyId).toBe(
          created.encryption?.publicAudience?.keyId,
        );

        // Role audience record was provisioned under the exact same contextId.
        const provisionedAudience = await EncryptionControl.resolveCurrentAudienceRecord({
          contextId    : pageContextId,
          messageStore : harness.agent.dwn.node.storage.messageStore,
          module       : pageRoleModule.module,
          rolePath     : 'notebook/page/viewer',
          tenant       : owner.uri,
        });
        expect(provisionedAudience).toBeDefined();
        expect(provisionedAudience?.descriptor.tags?.keyId).toBe(roleWrap?.keyId);

        // Publish -> withdraw -> republish -> replacement-data update preserve the exact same publicAudience bundle.
        const pubRes = await harness.agent.dwn.processRequest({
          author        : owner.uri,
          granteeDid    : actor.granteeDid,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : metadataUpdateParams(created, {
            delegatedGrant  : actor.delegatedGrant,
            parentContextId : notebookId,
            published       : true,
          }),
        });
        expect(pubRes.reply.status.code).toBe(202);
        expect(pubRes.message.encryption?.publicAudience).toEqual(created.encryption?.publicAudience);
        const disclosedKey = pubRes.message.encryption?.disclosedAudienceKey;
        expect(disclosedKey).toBeDefined();

        const withdrawRes = await harness.agent.dwn.processRequest({
          author        : owner.uri,
          granteeDid    : actor.granteeDid,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : metadataUpdateParams(pubRes.message, {
            delegatedGrant  : actor.delegatedGrant,
            parentContextId : notebookId,
            published       : false,
          }),
        });
        expect(withdrawRes.reply.status.code).toBe(202);
        expect(withdrawRes.message.encryption?.disclosedAudienceKey).toBeUndefined();
        expect(withdrawRes.message.encryption?.publicAudience).toEqual(created.encryption?.publicAudience);

        const repubRes = await harness.agent.dwn.processRequest({
          author        : owner.uri,
          granteeDid    : actor.granteeDid,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : metadataUpdateParams(withdrawRes.message, {
            delegatedGrant  : actor.delegatedGrant,
            parentContextId : notebookId,
            published       : true,
          }),
        });
        expect(repubRes.reply.status.code).toBe(202);
        expect(repubRes.message.encryption?.publicAudience).toEqual(created.encryption?.publicAudience);
        expect(repubRes.message.encryption?.disclosedAudienceKey).toBe(disclosedKey);

        const replaceRes = await harness.agent.dwn.processRequest({
          author        : owner.uri,
          granteeDid    : actor.granteeDid,
          target        : owner.uri,
          messageType   : DwnInterface.RecordsWrite,
          dataStream    : new Blob([JSON.stringify({ title: `${actor.label}-page-v2` })]),
          messageParams : {
            dataFormat      : 'application/json',
            dateCreated     : created.descriptor.dateCreated,
            delegatedGrant  : actor.delegatedGrant,
            module          : pageRoleModule.module,
            modulePath      : 'notebook/page',
            parentContextId : notebookId,
            published       : true,
            recordId        : created.recordId,
            schema          : 'https://example.com/schemas/page',
          },
        });
        expect(replaceRes.reply.status.code).toBe(202);
        expect(replaceRes.message.encryption?.publicAudience).toEqual(created.encryption?.publicAudience);
        expect(replaceRes.message.encryption?.disclosedAudienceKey).toBe(disclosedKey);
        const replacedRaw = await readRawEntry(owner.uri, created.recordId);
        expect(await decryptPublicText(replaceRes.message, replacedRaw.ciphertext)).toBe(
          JSON.stringify({ title: `${actor.label}-page-v2` }),
        );
      }
    });
  });

  describe('security verification & negative checks', () => {
    it('enforces disclosedAudienceKey on anonymous remote responses', async () => {
      const targetDid = await DidJwk.create();
      const targetSigner = await signerForDid(targetDid);
      const didResolver = new UniversalResolver({ didResolvers: [DidJwk] });

      const rootPubKey = await X25519.getPublicKey({ key: await X25519.generateKey() }) as PublicKeyJwk;
      const cek = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(16));
      const plainBytes = textEncoder.encode('anon-secret');
      const cipherBytes = await Encryption.encrypt('A256CTR' as any, cek, iv, plainBytes);
      const validContextCid = 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const { bundle, privateKeyBytes } = await createPublicAudienceBundle({
        module           : notesdModuleDefinition.module,
        rootContextId    : validContextCid,
        rootPath         : 'standalonePublic',
        sealingPublicKey : rootPubKey,
      });

      const makeSigned = async (published: boolean, includeDisclosed: boolean): Promise<RecordsWrite> => {
        const keyInput = {
          algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
          derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
          keyId            : bundle.keyId,
          module           : notesdModuleDefinition.module,
          publicKey        : bundle.publicKeyJwk,
          rootContextId    : validContextCid,
          rootPath         : 'standalonePublic',
        } as const;
        return RecordsWrite.create({
          data            : cipherBytes,
          dataFormat      : 'text/plain',
          module          : notesdModuleDefinition.module,
          modulePath      : 'standalonePublic',
          published,
          signer          : targetSigner,
          encryptionInput : {
            initializationVector : iv,
            key                  : cek,
            keyEncryptionInputs  : [keyInput],
            publicAudience       : bundle,
            ...(includeDisclosed ? { disclosedAudienceKey: Encoder.bytesToBase64Url(privateKeyBytes) } : {}),
          },
        });
      };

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
        didResolver,
        message   : anonQuery.message,
        reply     : validQueryReply,
        targetDid : targetDid.uri,
      })).resolves.toBeUndefined();

      const validReadReply: RecordsReadReply = {
        status : { code: 200, detail: 'OK' },
        entry  : { recordsWrite: validPublic.message, data: DataStream.fromBytes(cipherBytes) },
      };
      await expect(verifyRemoteDwnResponse({
        didResolver,
        message   : anonRead.message,
        reply     : validReadReply,
        targetDid : targetDid.uri,
      })).resolves.toBeUndefined();

      // Unpublished encrypted record returned on anonymous RecordsRead (where publishedOnly is false) is rejected.
      const badRead = await RecordsRead.create({ filter: { recordId: unpublishedEncrypted.message.recordId } });
      const badReadReply: RecordsReadReply = {
        status : { code: 200, detail: 'OK' },
        entry  : { recordsWrite: unpublishedEncrypted.message, data: DataStream.fromBytes(cipherBytes) },
      };
      await expect(verifyRemoteDwnResponse({
        didResolver,
        message   : badRead.message,
        reply     : badReadReply,
        targetDid : targetDid.uri,
      })).rejects.toThrow('without a valid disclosedAudienceKey');

      // Published encrypted record missing disclosedAudienceKey is also rejected on anonymous query.
      const missingDisclosed = await makeSigned(true, false);
      const badQueryReply: RecordsQueryReply = {
        status  : { code: 200, detail: 'OK' },
        entries : [{ ...missingDisclosed.message, encodedData: Encoder.bytesToBase64Url(cipherBytes) }],
      };
      await expect(verifyRemoteDwnResponse({
        didResolver,
        message   : anonQuery.message,
        reply     : badQueryReply,
        targetDid : targetDid.uri,
      })).rejects.toThrow(DwnErrorCode.RecordsWriteValidateIntegrityEncryptionDisclosedAudienceKeyMissing);
    });

    it('rejects unauthenticated, forged, out-of-scope, expired, and tampered-grant publicAudience roots and bad seals', async () => {
      const tenantDid = await DidJwk.create();
      const delegateDid = await DidJwk.create();
      const attackerDid = await DidJwk.create();
      const [tenantSigner, delegateSigner, attackerSigner] = await Promise.all([
        signerForDid(tenantDid),
        signerForDid(delegateDid),
        signerForDid(attackerDid),
      ]);
      const didResolver = new UniversalResolver({ didResolvers: [DidJwk] });

      const rootPubKey = await X25519.getPublicKey({ key: await X25519.generateKey() }) as PublicKeyJwk;
      const cek = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(16));
      const validContextCid = 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const { bundle } = await createPublicAudienceBundle({
        module           : notesdModuleDefinition.module,
        rootContextId    : validContextCid,
        rootPath         : 'standalonePublic',
        sealingPublicKey : rootPubKey,
      });

      const makeRoot = async (opts: {
        signer?: MessageSigner;
        delegatedGrant?: DataEncodedRecordsWriteMessage;
        includeBundle?: boolean;
        published?: boolean;
        messageTimestamp?: string;
        ownerSign?: boolean;
      }): Promise<RecordsWriteMessage> => {
        const write = await RecordsWrite.create({
          data             : textEncoder.encode('root'),
          dataFormat       : 'text/plain',
          delegatedGrant   : opts.delegatedGrant,
          messageTimestamp : opts.messageTimestamp,
          module           : notesdModuleDefinition.module,
          modulePath       : 'standalonePublic',
          published        : opts.published,
          signer           : opts.signer ?? tenantSigner,
          ...(opts.includeBundle === false ? {} : {
            encryptionInput: {
              initializationVector : iv,
              key                  : cek,
              keyEncryptionInputs  : [{
                algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
                derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
                keyId            : bundle.keyId,
                module           : notesdModuleDefinition.module,
                publicKey        : bundle.publicKeyJwk,
                rootContextId    : validContextCid,
                rootPath         : 'standalonePublic',
              }],
              publicAudience: bundle,
            },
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
        overrides: Partial<{ expectedModule: string; expectedRootPath: string; expectedRecordId: string; expectedContextId: string }> = {},
      ): Promise<unknown> => verifyAuthenticatedPublicAudienceRootRecord({
        didResolver,
        expectedContextId : overrides.expectedContextId ?? message.contextId!,
        expectedModule    : overrides.expectedModule ?? notesdModuleDefinition.module,
        expectedRecordId  : overrides.expectedRecordId ?? message.recordId,
        expectedRootPath  : overrides.expectedRootPath ?? 'standalonePublic',
        message,
        tenantDid         : tenantDid.uri,
      });

      // 1. Non-tenant author (even with ownerSignature) rejected.
      const attackerOwned = await makeRoot({ signer: attackerSigner, ownerSign: true });
      await expect(verifyRoot(attackerOwned)).rejects.toThrow('expected tenant');

      // 2. Coordinate mismatch rejected.
      const validTenantRoot = await makeRoot({});
      await expect(verifyRoot(validTenantRoot, { expectedRootPath: 'notebook/page' })).rejects.toThrow('does not match expected');

      // 3. Missing encryption.publicAudience rejected.
      const noBundleRoot = await makeRoot({ includeBundle: false });
      await expect(verifyRoot(noBundleRoot)).rejects.toThrow('missing encryption.publicAudience');

      // 4. Forged non-PermissionsModule grant record containing PermissionGrantData JSON rejected.
      const forgedNonPermGrant = await makeGrant({
        module     : 'https://example.com/ordinary-app',
        modulePath : 'comment',
      });
      const forgedRoot = await makeRoot({ signer: delegateSigner, delegatedGrant: forgedNonPermGrant });
      await expect(verifyRoot(forgedRoot)).rejects.toThrow('not a valid PermissionsModule grant record');

      // 5. Tampered encodedData on valid grant rejected via dataCid integrity check.
      const validGrant = await makeGrant();
      const tamperedGrant: DataEncodedRecordsWriteMessage = {
        ...validGrant,
        encodedData: Encoder.bytesToBase64Url(Encoder.objectToBytes({
          dateExpires : Time.createOffsetTimestamp({ seconds: 7200 }),
          delegated   : true,
          scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: notesdModuleDefinition.module },
        })),
      };
      const tamperedRoot = await makeRoot({ signer: delegateSigner, delegatedGrant: tamperedGrant });
      await expect(verifyRoot(tamperedRoot)).rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);

      // 6. Out-of-scope delegated grant (Read instead of Write) rejected.
      const readOnlyGrant = await makeGrant({
        scope: { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: notesdModuleDefinition.module },
      });
      const outOfScopeRoot = await makeRoot({ signer: delegateSigner, delegatedGrant: readOnlyGrant });
      await expect(verifyRoot(outOfScopeRoot)).rejects.toThrow('invalid or out-of-scope');

      // 7. Expired delegated grant rejected.
      const expiredGrant = await makeGrant({ dateExpires: '2020-01-01T00:00:00.000000Z' });
      const expiredRoot = await makeRoot({ signer: delegateSigner, delegatedGrant: expiredGrant });
      await expect(verifyRoot(expiredRoot)).rejects.toThrow('was not active');

      // 8. Publication condition Required violated on unpublished root rejected.
      const requiredGrant = await makeGrant({ conditions: { publication: PermissionConditionPublication.Required } });
      const reqViolatedRoot = await makeRoot({ signer: delegateSigner, delegatedGrant: requiredGrant, published: false });
      await expect(verifyRoot(reqViolatedRoot)).rejects.toThrow('publication condition');

      // 9. unsealPublicAudiencePrivateKey rejects non-tenant author and mismatched sealed private key.
      await expect(unsealPublicAudiencePrivateKey({
        agent          : harness.agent,
        authorDid      : editor.uri,
        module         : notesdModuleDefinition.module,
        publicAudience : bundle,
        rootContextId  : 'ctx-1',
        rootPath       : 'standalonePublic',
        targetDid      : owner.uri,
      })).rejects.toThrow('non-tenant author');

      // Seal random wrong 32 bytes under owner's real root-path key, paired with bundle's publicKeyJwk.
      const ownerPathKey = (configuredDefinition.structure.standalonePublic.$keyAgreement as { publicKeyJwk: PublicKeyJwk }).publicKeyJwk;
      const wrongSealed = await Encryption.wrapPublicAudienceSeal({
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
      const privForRaw = await harness.agent.dwn.processRequest({
        author        : owner.uri,
        granteeDid    : delegateProhibited.uri,
        target        : owner.uri,
        messageType   : DwnInterface.RecordsWrite,
        dataStream    : new Blob(['prohibited-pub']),
        messageParams : {
          dataFormat     : 'text/plain',
          delegatedGrant : delegateProhibitedWriteGrant,
          module         : notesdModuleDefinition.module,
          modulePath     : 'standalonePublic',
        },
      });
      expect(privForRaw.reply.status.code).toBe(202);
      const privUnsealed = await unsealPublicAudiencePrivateKey({
        agent          : harness.agent,
        authorDid      : owner.uri,
        module         : notesdModuleDefinition.module,
        publicAudience : privForRaw.message.encryption!.publicAudience!,
        rootContextId  : privForRaw.message.contextId!,
        rootPath       : 'standalonePublic',
        targetDid      : owner.uri,
      });
      const rawWrite = await RecordsWrite.createFrom({
        delegatedGrant      : delegateProhibitedWriteGrant,
        encryption          : { ...privForRaw.message.encryption!, disclosedAudienceKey: Encoder.bytesToBase64Url(privUnsealed) },
        published           : true,
        recordsWriteMessage : privForRaw.message,
        signer              : await signerForDid(delegateProhibited),
      });
      const rawReply: GenericMessageReply = await harness.agent.dwn.node.processMessage(owner.uri, rawWrite.message);
      expect(rawReply.status.code).toBe(401);
      expect(rawReply.status.detail).toContain(DwnErrorCode.RecordsGrantAuthorizationConditionPublicationProhibited);
    });
  });
});
