import type { BearerDid } from '@enbox/dids';
import type { DwnSubscriptionMessage, EnboxRpc, EnboxRpcRequest } from '@enbox/dwn-clients';
import type {
  GenericMessage,
  MessageSigner,
  ModuleDefinition,
  ProgressToken,
  PublicKeyJwk,
  RecordsCountReply,
  RecordsQueryReply,
  RecordsReadReply,
  RecordsSubscribeReply,
  RecordsWriteMessage,
  SubscriptionEvent,
} from '@enbox/dwn-sdk-js';

import sinon from 'sinon';
import { SubscriptionHandlerTerminalError } from '@enbox/dwn-clients';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  DataStream,
  DateSort,
  DwnErrorCode,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  ModulesConfigure,
  PermissionConditionPublication,
  Poller,
  PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  RecordsCount,
  RecordsDelete,
  RecordsQuery,
  RecordsRead,
  RecordsSubscribe,
  RecordsWrite,
  Time,
} from '@enbox/dwn-sdk-js';

import { AnonymousDwnApi } from '../src/anonymous-dwn-api.js';
import { DwnInterface } from '../src/types/dwn.js';
import { PlatformAgentTestHarness } from '../src/test-harness.js';
import { TestAgent } from './utils/test-agent.js';
import {
  assertPublicAudienceRequestMatchesContext,
  createVerifiedPublicAudienceSubscriptionHandler,
  verifyRemoteDwnResponse,
} from '../src/remote-dwn-response.js';
import {
  createGrantKeyRecordsForGrants,
  createPublicAudienceBundle,
  decryptPublicAudienceRecordData,
  verifyPublishedPublicAudienceRoot,
} from '../src/dwn-encryption.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function createNotebookModule(uri: string): ModuleDefinition {
  return {
    module    : uri,
    published : true,
    types     : {
      notebook: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/notebook`,
      },
      admin: {
        dataFormats : ['application/json'],
        schema      : `${uri}/admin`,
      },
      editor: {
        dataFormats : ['application/json'],
        schema      : `${uri}/editor`,
      },
      page: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/page`,
      },
      delta: {
        dataFormats        : ['application/octet-stream'],
        encryptionRequired : true,
        schema             : `${uri}/delta`,
      },
      attachment: {
        dataFormats        : ['application/octet-stream'],
        encryptionRequired : true,
        schema             : `${uri}/attachment`,
      },
      privateNote: {
        dataFormats        : ['text/plain'],
        encryptionRequired : true,
        schema             : `${uri}/private-note`,
      },
      standalonePage: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/standalone-page`,
      },
      standaloneBlock: {
        dataFormats        : ['text/plain'],
        encryptionRequired : true,
        schema             : `${uri}/standalone-block`,
      },
    },
    structure: {
      notebook: {
        $actions: [
          { role: 'notebook/admin', can: ['read'] },
          { role: 'notebook/editor', can: ['read'] },
        ],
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
              { role: 'notebook/admin', can: ['create', 'read', 'squash', 'co-delete'] },
              { role: 'notebook/editor', can: ['create', 'read'] },
            ],
          },
          attachment: {
            $immutable : true,
            $actions   : [
              { role: 'notebook/admin', can: ['create', 'read', 'co-delete'] },
              { role: 'notebook/editor', can: ['create', 'read'] },
            ],
          },
          privateNote: {
            $actions: [
              { role: 'notebook/editor', can: ['create', 'read'] },
            ],
          },
        },
      },
      standalonePage: {
        $publishable    : true,
        $publicAudience : ['standaloneBlock'],
        standaloneBlock : {
          $immutable: true,
        },
      },
    },
  };
}

function createInProcessRpc(dwnNode: PlatformAgentTestHarness['agent']['dwn']['node']): EnboxRpc {
  return {
    transportProtocols : ['http:', 'https:', 'ws:', 'wss:'],
    sendDidRequest     : async (): Promise<never> => { throw new Error('unused'); },
    getServerInfo      : async (): Promise<{
      maxFileSize: number;
      registrationRequirements: string[];
      webSocketSupport: boolean;
    }> => ({
      maxFileSize              : 10_000_000,
      registrationRequirements : [],
      webSocketSupport         : true,
    }),
    sendDwnRequest: async (request: EnboxRpcRequest): Promise<any> => {
      const dataStream = request.data instanceof Blob
        ? request.data.stream() as ReadableStream<Uint8Array>
        : request.data as ReadableStream<Uint8Array> | undefined;
      return dwnNode.processMessage(
        request.targetDid,
        request.message as GenericMessage,
        {
          dataStream,
          subscriptionHandler: request.subscription?.handler,
        },
      );
    },
  } as unknown as EnboxRpc;
}

async function createBearerIdentity(harness: PlatformAgentTestHarness, name: string): Promise<BearerDid> {
  const identity = await harness.createIdentity({
    name,
    testDwnUrls: ['http://in-process.dwn'],
  });
  return identity.did;
}

async function signerForDid(did: BearerDid): Promise<MessageSigner> {
  const signer = await did.getSigner();
  return {
    algorithm : signer.algorithm,
    keyId     : signer.keyId,
    sign      : async (data: Uint8Array): Promise<Uint8Array> => signer.sign({ data }),
  };
}

function replaceLastCharacter(value: string): string {
  const replacement = value.endsWith('A') ? 'B' : 'A';
  return `${value.slice(0, -1)}${replacement}`;
}

function makeCursor(position: string): ProgressToken {
  return {
    epoch    : 'epoch-1',
    position,
    streamId : 'stream-1',
  };
}

describe('Public audience ($publicAudience) reader, verification & AnonymousDwnApi in @enbox/agent', () => {
  let harness: PlatformAgentTestHarness;
  let inProcessRpc: EnboxRpc;
  let anonymousDwn: AnonymousDwnApi;
  let aliceDid: BearerDid;
  let adminDid: BearerDid;
  let editorDid: BearerDid;
  let carolDid: BearerDid;

  beforeAll(async () => {
    harness = await PlatformAgentTestHarness.setup({
      agentClass       : TestAgent,
      agentStores      : 'memory',
      testDataLocation : `__TESTDATA__/public-audience-reader-${crypto.randomUUID()}`,
    });
    await harness.clearStorage();
    await harness.createAgentDid();

    inProcessRpc = createInProcessRpc(harness.agent.dwn.node);
    harness.agent.rpc = inProcessRpc;

    aliceDid = await createBearerIdentity(harness, 'Alice');
    adminDid = await createBearerIdentity(harness, 'Admin');
    editorDid = await createBearerIdentity(harness, 'Editor');
    carolDid = await createBearerIdentity(harness, 'Carol');

    anonymousDwn = new AnonymousDwnApi({
      didResolver : harness.agent.did,
      rpcClient   : inProcessRpc,
    });
  });

  beforeEach(async () => {
    sinon.restore();
    await harness.dwnDataStore.clear();
    await harness.dwnMessageStore.clear();
    await harness.dwnResumableTaskStore.clear();
    await harness.agent.permissions.clear();
    harness.agent.dwn.clearDelegateDecryptionKeys();
  });

  afterEach(() => {
    sinon.restore();
  });

  afterAll(async () => {
    sinon.restore();
    await harness.clearStorage();
    await harness.closeStorage();
  });

  async function installModule(tenantDid: string, definition: ModuleDefinition): Promise<void> {
    const { reply } = await harness.agent.dwn.processRequest({
      author        : tenantDid,
      target        : tenantDid,
      messageType   : DwnInterface.ModulesConfigure,
      messageParams : { definition },
    });
    expect(reply.status.code).toBe(202);
  }

  async function setupPublishedNotebookPage(moduleDef: ModuleDefinition): Promise<{
    notebookWrite: RecordsWriteMessage;
    initialPageWrite: RecordsWriteMessage;
    publishedPageWrite: RecordsWriteMessage;
    deltaWrite: RecordsWriteMessage;
    deltaBytes: Uint8Array;
    editorDeltaWrite: RecordsWriteMessage;
    editorDeltaBytes: Uint8Array;
    attachmentWrite: RecordsWriteMessage;
    attachmentBytes: Uint8Array;
    privateNoteWrite: RecordsWriteMessage;
    pageBWrite: RecordsWriteMessage;
    pageBDeltaWrite: RecordsWriteMessage;
  }> {
    await installModule(aliceDid.uri, moduleDef);
    await installModule(adminDid.uri, moduleDef);
    await installModule(editorDid.uri, moduleDef);

    const { message: notebookWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data       : textEncoder.encode(JSON.stringify({ title: 'Notebook' })),
        dataFormat : 'application/json',
        module     : moduleDef.module,
        modulePath : 'notebook',
        schema     : moduleDef.types.notebook.schema,
      },
    });

    for (const [rolePath, holderDid, schema] of [
      ['notebook/admin', adminDid.uri, moduleDef.types.admin.schema],
      ['notebook/editor', editorDid.uri, moduleDef.types.editor.schema],
    ] as const) {
      const { reply } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        dataStream    : new Blob(['{}']),
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          dataFormat      : 'application/json',
          module          : moduleDef.module,
          modulePath      : rolePath,
          parentContextId : notebookWrite!.contextId,
          recipient       : holderDid,
          schema,
        },
      });
      expect(reply.status.code).toBe(202);
    }

    const { message: initialPageWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode(JSON.stringify({ title: 'Page A' })),
        dataFormat      : 'application/json',
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite!.contextId,
        schema          : moduleDef.types.page.schema,
      },
    });

    const { message: pageBWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode(JSON.stringify({ title: 'Page B' })),
        dataFormat      : 'application/json',
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite!.contextId,
        schema          : moduleDef.types.page.schema,
      },
    });

    const deltaBytes = textEncoder.encode('owner-delta-1');
    const { message: deltaWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : deltaBytes,
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        parentContextId : initialPageWrite!.contextId,
        schema          : moduleDef.types.delta.schema,
      },
    });

    const editorDeltaBytes = textEncoder.encode('editor-delta-2');
    const { message: editorDeltaWrite } = await harness.agent.dwn.processRequest({
      author        : editorDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : editorDeltaBytes,
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/editor',
        parentContextId : initialPageWrite!.contextId,
        schema          : moduleDef.types.delta.schema,
      },
    });

    const attachmentBytes = textEncoder.encode('attachment-blob-data');
    const { message: attachmentWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : attachmentBytes,
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/attachment',
        parentContextId : initialPageWrite!.contextId,
        schema          : moduleDef.types.attachment.schema,
      },
    });

    const { message: privateNoteWrite } = await harness.agent.dwn.processRequest({
      author        : editorDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode('internal-only'),
        dataFormat      : 'text/plain',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/privateNote',
        moduleRole      : 'notebook/editor',
        parentContextId : initialPageWrite!.contextId,
        schema          : moduleDef.types.privateNote.schema,
      },
    });

    const { message: pageBDeltaWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode('page-b-secret-delta'),
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        parentContextId : pageBWrite!.contextId,
        schema          : moduleDef.types.delta.schema,
      },
    });

    await Time.minimalSleep();
    const { reply: pubReply, message: publishedPageWrite } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : initialPageWrite!.descriptor.dataCid,
        dataFormat      : initialPageWrite!.descriptor.dataFormat,
        dataSize        : initialPageWrite!.descriptor.dataSize,
        dateCreated     : initialPageWrite!.descriptor.dateCreated,
        encryption      : initialPageWrite!.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page',
        parentContextId : notebookWrite!.contextId,
        published       : true,
        recordId        : initialPageWrite!.recordId,
        schema          : moduleDef.types.page.schema,
      },
    });
    expect(pubReply.status.code).toBe(202);

    return {
      attachmentBytes,
      attachmentWrite    : attachmentWrite!,
      deltaBytes,
      deltaWrite         : deltaWrite!,
      editorDeltaBytes,
      editorDeltaWrite   : editorDeltaWrite!,
      initialPageWrite   : initialPageWrite!,
      notebookWrite      : notebookWrite!,
      pageBDeltaWrite    : pageBDeltaWrite!,
      pageBWrite         : pageBWrite!,
      privateNoteWrite   : privateNoteWrite!,
      publishedPageWrite : publishedPageWrite!,
    };
  }

  describe('verifyPublishedPublicAudienceRoot() and decryptPublicAudienceRecordData()', () => {
    it('verifies owner-published and delegate-published roots and decrypts member records', async () => {
      const moduleDef = createNotebookModule(`https://example.com/verify-root/${crypto.randomUUID()}`);
      const setup = await setupPublishedNotebookPage(moduleDef);

      // Owner-published nested root with initialWrite verification.
      const ctx = await verifyPublishedPublicAudienceRoot({
        allowedMemberPaths : ['notebook/page/delta', 'notebook/page/attachment'],
        didResolver        : harness.agent.did,
        expectedModule     : moduleDef.module,
        expectedRecordId   : setup.publishedPageWrite.recordId,
        expectedRootPath   : 'notebook/page',
        initialWrite       : setup.initialPageWrite,
        recordsWrite       : setup.publishedPageWrite,
        tenantDid          : aliceDid.uri,
      });

      expect(ctx.tenantDid).toBe(aliceDid.uri);
      expect(ctx.module).toBe(moduleDef.module);
      expect(ctx.rootPath).toBe('notebook/page');
      expect(ctx.rootRecordId).toBe(setup.publishedPageWrite.recordId);
      expect(ctx.rootContextId).toBe(setup.publishedPageWrite.contextId);
      expect(ctx.keyId).toBe(setup.publishedPageWrite.encryption!.publicAudience!.keyId);
      expect(ctx.audiencePrivateKeyBytes).toHaveLength(32);
      expect(ctx.allowedMemberPaths).toEqual(['notebook/page/delta', 'notebook/page/attachment']);

      // Decrypt both owner-authored and collaborator-authored member records.
      const rawDelta = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsRead,
        messageParams : { filter: { recordId: setup.editorDeltaWrite.recordId } },
      });
      const ciphertext = await DataStream.toBytes(rawDelta.reply.entry!.data!);
      const decrypted = await DataStream.toBytes(await decryptPublicAudienceRecordData(
        rawDelta.reply.entry!.recordsWrite,
        DataStream.fromBytes(ciphertext),
        ctx.audiencePrivateKeyBytes,
      ));
      expect(decrypted).toEqual(setup.editorDeltaBytes);

      // Tampered ciphertext fails before plaintext release.
      const tampered = new Uint8Array(ciphertext);
      tampered[0] ^= 0xff;
      await expect(decryptPublicAudienceRecordData(
        rawDelta.reply.entry!.recordsWrite,
        DataStream.fromBytes(tampered),
        ctx.audiencePrivateKeyBytes,
      )).rejects.toThrow(DwnErrorCode.RecordsWriteDataCidMismatch);

      // Top-level standalone published root without initialWrite.
      const { reply: topReply, message: topPage } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data       : textEncoder.encode(JSON.stringify({ title: 'Top' })),
          dataFormat : 'application/json',
          module     : moduleDef.module,
          modulePath : 'standalonePage',
          published  : true,
          schema     : moduleDef.types.standalonePage.schema,
        },
      });
      expect(topReply.status.code).toBe(202);
      const topCtx = await verifyPublishedPublicAudienceRoot({
        didResolver      : harness.agent.did,
        expectedModule   : moduleDef.module,
        expectedRecordId : topPage!.recordId,
        expectedRootPath : 'standalonePage',
        recordsWrite     : topPage!,
        tenantDid        : aliceDid.uri,
      });
      expect(topCtx.rootContextId).toBe(topPage!.recordId);
      expect(topCtx.allowedMemberPaths).toBeUndefined();

      // Authorized read+write delegate publishing passes verification.
      const rwDelegate = await createBearerIdentity(harness, 'RW Delegate Reader');
      const rwWriteGrant = await harness.agent.permissions.createGrant({
        author      : aliceDid.uri,
        dateExpires : '2099-01-01T00:00:00.000000Z',
        delegated   : true,
        grantedTo   : rwDelegate.uri,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleDef.module },
        store       : true,
      });
      const rwReadGrant = await harness.agent.permissions.createGrant({
        author      : aliceDid.uri,
        dateExpires : '2099-01-01T00:00:00.000000Z',
        delegated   : true,
        grantedTo   : rwDelegate.uri,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: moduleDef.module },
        store       : true,
      });
      const delegateDoc = await harness.agent.did.resolve(rwDelegate.uri);
      const encVm = delegateDoc.didDocument!.verificationMethod!.find((vm): boolean => vm.publicKeyJwk?.crv === 'X25519')!;
      await createGrantKeyRecordsForGrants({
        agent                : harness.agent,
        grantMessages        : [rwReadGrant.message],
        granteeDid           : rwDelegate.uri,
        granteeRootPublicKey : encVm.publicKeyJwk as PublicKeyJwk,
        ownerDid             : aliceDid.uri,
      });

      await Time.minimalSleep();
      const { reply: delPubReply, message: delPubPage } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        granteeDid    : rwDelegate.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          dataCid         : setup.pageBWrite.descriptor.dataCid,
          dataFormat      : setup.pageBWrite.descriptor.dataFormat,
          dataSize        : setup.pageBWrite.descriptor.dataSize,
          dateCreated     : setup.pageBWrite.descriptor.dateCreated,
          delegatedGrant  : rwWriteGrant.message,
          encryption      : setup.pageBWrite.encryption,
          module          : moduleDef.module,
          modulePath      : 'notebook/page',
          parentContextId : setup.notebookWrite.contextId,
          published       : true,
          recordId        : setup.pageBWrite.recordId,
          schema          : moduleDef.types.page.schema,
        },
      });
      expect(delPubReply.status.code).toBe(202);
      const delCtx = await verifyPublishedPublicAudienceRoot({
        didResolver      : harness.agent.did,
        expectedModule   : moduleDef.module,
        expectedRecordId : delPubPage!.recordId,
        expectedRootPath : 'notebook/page',
        initialWrite     : setup.pageBWrite,
        recordsWrite     : delPubPage!,
        tenantDid        : aliceDid.uri,
      });
      expect(delCtx.keyId).toBe(setup.pageBWrite.encryption!.publicAudience!.keyId);
    });

    it('rejects unpublished, malformed, mismatched-bundle, mismatched-key, and prohibited-delegate roots', async () => {
      const moduleDef = createNotebookModule(`https://example.com/reject-root/${crypto.randomUUID()}`);
      const setup = await setupPublishedNotebookPage(moduleDef);

      // 1. Unpublished private root rejected.
      await expect(verifyPublishedPublicAudienceRoot({
        didResolver      : harness.agent.did,
        expectedModule   : moduleDef.module,
        expectedRecordId : setup.initialPageWrite.recordId,
        expectedRootPath : 'notebook/page',
        recordsWrite     : setup.initialPageWrite,
        tenantDid        : aliceDid.uri,
      })).rejects.toThrow('is not published');

      // 2. Wrong path depth / invalid contextId rejected.
      await expect(verifyPublishedPublicAudienceRoot({
        didResolver      : harness.agent.did,
        expectedModule   : moduleDef.module,
        expectedRecordId : setup.publishedPageWrite.recordId,
        expectedRootPath : 'page',
        recordsWrite     : setup.publishedPageWrite,
        tenantDid        : aliceDid.uri,
      })).rejects.toThrow('invalid contextId');

      await expect(verifyPublishedPublicAudienceRoot({
        didResolver      : harness.agent.did,
        expectedModule   : moduleDef.module,
        expectedRecordId : setup.publishedPageWrite.recordId,
        expectedRootPath : 'notebook/page',
        recordsWrite     : { ...setup.publishedPageWrite, contextId: undefined as any },
        tenantDid        : aliceDid.uri,
      })).rejects.toThrow('invalid contextId');

      // 3. Attached initialWrite that is not an initial write (passing publishedPageWrite as initialWrite).
      await expect(verifyPublishedPublicAudienceRoot({
        didResolver      : harness.agent.did,
        expectedModule   : moduleDef.module,
        expectedRecordId : setup.publishedPageWrite.recordId,
        expectedRootPath : 'notebook/page',
        initialWrite     : setup.publishedPageWrite,
        recordsWrite     : setup.publishedPageWrite,
        tenantDid        : aliceDid.uri,
      })).rejects.toThrow('is not an initial write');

      // 4. Attached initialWrite whose bundle differs from the published write (valid fresh bundle swapped in!).
      const aliceSigner = await signerForDid(aliceDid);
      const { bundle: freshBundle, privateKeyBytes: freshKeyBytes } = await createPublicAudienceBundle({
        module           : moduleDef.module,
        rootContextId    : setup.initialPageWrite.contextId,
        rootPath         : 'notebook/page',
        sealingPublicKey : setup.initialPageWrite.encryption!.publicAudience!.publicKeyJwk,
      });
      const swappedBundleWrite = await RecordsWrite.createFrom({
        encryption: {
          ...setup.publishedPageWrite.encryption!,
          disclosedAudienceKey : Encoder.bytesToBase64Url(freshKeyBytes),
          publicAudience       : freshBundle,
        },
        published           : true,
        recordsWriteMessage : setup.initialPageWrite,
        signer              : aliceSigner,
      });
      await expect(verifyPublishedPublicAudienceRoot({
        didResolver      : harness.agent.did,
        expectedModule   : moduleDef.module,
        expectedRecordId : setup.initialPageWrite.recordId,
        expectedRootPath : 'notebook/page',
        initialWrite     : setup.initialPageWrite,
        recordsWrite     : swappedBundleWrite.message,
        tenantDid        : aliceDid.uri,
      })).rejects.toThrow('bundle does not match its retained initial write');

      // 5. Mismatched disclosedAudienceKey (re-signed with random 32 bytes that don't derive publicKeyJwk).
      const wrongKeyWrite = await RecordsWrite.createFrom({
        encryption: {
          ...setup.publishedPageWrite.encryption!,
          disclosedAudienceKey: Encoder.bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32))),
        },
        published           : true,
        recordsWriteMessage : setup.initialPageWrite,
        signer              : aliceSigner,
      });
      await expect(verifyPublishedPublicAudienceRoot({
        didResolver      : harness.agent.did,
        expectedModule   : moduleDef.module,
        expectedRecordId : setup.initialPageWrite.recordId,
        expectedRootPath : 'notebook/page',
        recordsWrite     : wrongKeyWrite.message,
        tenantDid        : aliceDid.uri,
      })).rejects.toThrow();

      // 6. Delegated write signed under a Prohibited publication grant is rejected!
      const prohibitedDelegate = await createBearerIdentity(harness, 'Prohibited Delegate Reader');
      const prohibitedGrant = await harness.agent.permissions.createGrant({
        author      : aliceDid.uri,
        conditions  : { publication: PermissionConditionPublication.Prohibited },
        dateExpires : '2099-01-01T00:00:00.000000Z',
        delegated   : true,
        grantedTo   : prohibitedDelegate.uri,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleDef.module },
        store       : true,
      });
      const prohibitedDelegateSigner = await signerForDid(prohibitedDelegate);
      const forgedDelegatedPublish = await RecordsWrite.createFrom({
        delegatedGrant      : prohibitedGrant.message,
        encryption          : setup.publishedPageWrite.encryption,
        published           : true,
        recordsWriteMessage : setup.initialPageWrite,
        signer              : prohibitedDelegateSigner,
      });
      await expect(verifyPublishedPublicAudienceRoot({
        didResolver      : harness.agent.did,
        expectedModule   : moduleDef.module,
        expectedRecordId : setup.initialPageWrite.recordId,
        expectedRootPath : 'notebook/page',
        recordsWrite     : forgedDelegatedPublish.message,
        tenantDid        : aliceDid.uri,
      })).rejects.toThrow('publication condition');

      // 7. Non-tenant signer is rejected.
      const carolSigner = await signerForDid(carolDid);
      const forgedRoot = await RecordsWrite.createFrom({
        encryption          : setup.publishedPageWrite.encryption,
        published           : true,
        recordsWriteMessage : setup.initialPageWrite,
        signer              : carolSigner,
      });
      await expect(verifyPublishedPublicAudienceRoot({
        didResolver      : harness.agent.did,
        expectedModule   : moduleDef.module,
        expectedRecordId : setup.initialPageWrite.recordId,
        expectedRootPath : 'notebook/page',
        recordsWrite     : forgedRoot.message,
        tenantDid        : aliceDid.uri,
      })).rejects.toThrow('expected tenant');
    });
  });

  describe('verifyRemoteDwnResponse() and createVerifiedPublicAudienceSubscriptionHandler()', () => {
    it('enforces scoped request contract and rejects mismatched context, missing context, or forged member writes', async () => {
      const moduleDef = createNotebookModule(`https://example.com/remote-verify/${crypto.randomUUID()}`);
      const setup = await setupPublishedNotebookPage(moduleDef);

      const ctx = await verifyPublishedPublicAudienceRoot({
        allowedMemberPaths : ['notebook/page/delta', 'notebook/page/attachment'],
        didResolver        : harness.agent.did,
        expectedModule     : moduleDef.module,
        expectedRecordId   : setup.publishedPageWrite.recordId,
        expectedRootPath   : 'notebook/page',
        initialWrite       : setup.initialPageWrite,
        recordsWrite       : setup.publishedPageWrite,
        tenantDid          : aliceDid.uri,
      });

      const validQuery = await RecordsQuery.create({
        filter: {
          module     : moduleDef.module,
          modulePath : 'notebook/page/delta',
          parentId   : setup.publishedPageWrite.recordId,
        },
        publicAudience: true,
      });
      const validRead = await RecordsRead.create({
        filter: {
          module     : moduleDef.module,
          modulePath : 'notebook/page/delta',
          parentId   : setup.publishedPageWrite.recordId,
          recordId   : setup.editorDeltaWrite.recordId,
        },
        publicAudience: true,
      });
      const validCount = await RecordsCount.create({
        filter: {
          module     : moduleDef.module,
          modulePath : 'notebook/page/delta',
          parentId   : setup.publishedPageWrite.recordId,
        },
        publicAudience: true,
      });

      // Contract rejections on assertPublicAudienceRequestMatchesContext.
      const normalQuery = await RecordsQuery.create({ filter: { module: moduleDef.module } });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, normalQuery.message, ctx))
        .toThrow('publicAudience: true Records requests');

      const signedScopedQuery = await RecordsQuery.create({
        filter         : validQuery.message.descriptor.filter,
        publicAudience : true,
        signer         : await signerForDid(aliceDid),
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, signedScopedQuery.message, ctx))
        .toThrow('must be anonymous');

      expect(() => assertPublicAudienceRequestMatchesContext(carolDid.uri, validQuery.message, ctx))
        .toThrow('does not match verified tenant');

      const wrongModuleQuery = await RecordsQuery.create({
        filter: {
          module     : 'https://example.com/other',
          modulePath : 'notebook/page/delta',
          parentId   : setup.publishedPageWrite.recordId,
        },
        publicAudience: true,
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, wrongModuleQuery.message, ctx))
        .toThrow('does not match verified module');

      const wrongParentQuery = await RecordsQuery.create({
        filter: {
          module     : moduleDef.module,
          modulePath : 'notebook/page/delta',
          parentId   : setup.pageBWrite.recordId,
        },
        publicAudience: true,
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, wrongParentQuery.message, ctx))
        .toThrow('does not match verified page');

      const nestedPathQuery = await RecordsQuery.create({
        filter: {
          module     : moduleDef.module,
          modulePath : 'notebook/page/delta/grandchild',
          parentId   : setup.publishedPageWrite.recordId,
        },
        publicAudience: true,
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, nestedPathQuery.message, ctx))
        .toThrow('is not a direct child');

      const unrelatedPathQuery = await RecordsQuery.create({
        filter: {
          module     : moduleDef.module,
          modulePath : 'other/delta',
          parentId   : setup.publishedPageWrite.recordId,
        },
        publicAudience: true,
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, unrelatedPathQuery.message, ctx))
        .toThrow('is not a direct child');

      const unlistedPathQuery = await RecordsQuery.create({
        filter: {
          module     : moduleDef.module,
          modulePath : 'notebook/page/privateNote',
          parentId   : setup.publishedPageWrite.recordId,
        },
        publicAudience: true,
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, unlistedPathQuery.message, ctx))
        .toThrow('not listed in the module');

      const wrongContextQuery = await RecordsQuery.create({
        filter: {
          contextId  : setup.pageBWrite.contextId,
          module     : moduleDef.module,
          modulePath : 'notebook/page/delta',
          parentId   : setup.publishedPageWrite.recordId,
        },
        publicAudience: true,
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, wrongContextQuery.message, ctx))
        .toThrow('does not match verified context');

      // Missing publicAudienceContext: opaque 404 passes, 200 / entries / count rejected!
      await expect(verifyRemoteDwnResponse({
        didResolver : harness.agent.did,
        message     : validQuery.message,
        reply       : { status: { code: 404, detail: 'Not Found' } },
        targetDid   : aliceDid.uri,
      })).resolves.toBeUndefined();
      await expect(verifyRemoteDwnResponse({
        didResolver : harness.agent.did,
        message     : validQuery.message,
        reply       : { entries: [], status: { code: 200, detail: 'OK' } },
        targetDid   : aliceDid.uri,
      })).rejects.toThrow('without a VerifiedPublicAudienceContext');
      await expect(verifyRemoteDwnResponse({
        didResolver : harness.agent.did,
        message     : validRead.message,
        reply       : { status: { code: 404, detail: 'Not Found' } },
        targetDid   : aliceDid.uri,
      })).resolves.toBeUndefined();
      await expect(verifyRemoteDwnResponse({
        didResolver : harness.agent.did,
        message     : validRead.message,
        reply       : { status: { code: 200, detail: 'OK' } },
        targetDid   : aliceDid.uri,
      })).rejects.toThrow('without a VerifiedPublicAudienceContext');
      await expect(verifyRemoteDwnResponse({
        didResolver : harness.agent.did,
        message     : validCount.message,
        reply       : { status: { code: 404, detail: 'Not Found' } },
        targetDid   : aliceDid.uri,
      })).resolves.toBeUndefined();
      await expect(verifyRemoteDwnResponse({
        didResolver : harness.agent.did,
        message     : validCount.message,
        reply       : { count: 1, status: { code: 200, detail: 'OK' } } as RecordsCountReply,
        targetDid   : aliceDid.uri,
      })).rejects.toThrow('without a VerifiedPublicAudienceContext');

      // Scoped RecordsCount validation.
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : validCount.message,
        publicAudienceContext : ctx,
        reply                 : { count: 2, status: { code: 200, detail: 'OK' } } as RecordsCountReply,
        targetDid             : aliceDid.uri,
      })).resolves.toBeUndefined();
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : validCount.message,
        publicAudienceContext : ctx,
        reply                 : { count: 2, status: { code: 500, detail: 'Error' } } as RecordsCountReply,
        targetDid             : aliceDid.uri,
      })).rejects.toThrow('status 500 with a count');
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : validCount.message,
        publicAudienceContext : ctx,
        reply                 : { count: -1, status: { code: 200, detail: 'OK' } } as RecordsCountReply,
        targetDid             : aliceDid.uri,
      })).rejects.toThrow('valid count');

      // Read raw stored ciphertext of editor's delta for positive & negative response checks.
      const rawDelta = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsRead,
        messageParams : { filter: { recordId: setup.editorDeltaWrite.recordId } },
      });
      const editorCiphertext = await DataStream.toBytes(rawDelta.reply.entry!.data!);

      // Positive scoped query & read for collaborator-authored delta.
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : validQuery.message,
        publicAudienceContext : ctx,
        reply                 : {
          entries : [{ ...setup.editorDeltaWrite, encodedData: Encoder.bytesToBase64Url(editorCiphertext) }],
          status  : { code: 200, detail: 'OK' },
        } as RecordsQueryReply,
        targetDid: aliceDid.uri,
      })).resolves.toBeUndefined();

      const validReadReply: RecordsReadReply = {
        entry: {
          data         : DataStream.fromBytes(editorCiphertext),
          recordsWrite : setup.editorDeltaWrite,
        },
        status: { code: 200, detail: 'OK' },
      };
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : validRead.message,
        publicAudienceContext : ctx,
        reply                 : validReadReply,
        targetDid             : aliceDid.uri,
      })).resolves.toBeUndefined();
      expect(await DataStream.toBytes(validReadReply.entry!.data!)).toEqual(editorCiphertext);

      // Outside scoped route (anonymous without publicAudienceContext): encrypted member without disclosedCek is STILL rejected!
      const plainAnonRead = await RecordsRead.create({ filter: { recordId: setup.editorDeltaWrite.recordId } });
      await expect(verifyRemoteDwnResponse({
        didResolver : harness.agent.did,
        message     : plainAnonRead.message,
        reply       : {
          entry  : { data: DataStream.fromBytes(editorCiphertext), recordsWrite: setup.editorDeltaWrite },
          status : { code: 200, detail: 'OK' },
        } as RecordsReadReply,
        targetDid: aliceDid.uri,
      })).rejects.toThrow('without a valid disclosedCek');

      // Forged member: page B wrap on a page A child (signed by editor under page A contextId but wrapped to page B keyId!).
      const editorSigner = await signerForDid(editorDid);
      const pageBWrap = setup.pageBDeltaWrite.encryption!.keyEncryption.find(
        (entry): boolean => entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME,
      )!;
      const wrongWrapChild = await RecordsWrite.create({
        data       : editorCiphertext,
        dataFormat : 'application/octet-stream',
        encryption : {
          ...setup.editorDeltaWrite.encryption!,
          keyEncryption: [pageBWrap],
        },
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        parentContextId : setup.publishedPageWrite.contextId,
        schema          : moduleDef.types.delta.schema,
        signer          : editorSigner,
      });
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : validQuery.message,
        publicAudienceContext : ctx,
        reply                 : {
          entries : [{ ...wrongWrapChild.message, encodedData: Encoder.bytesToBase64Url(editorCiphertext) }],
          status  : { code: 200, detail: 'OK' },
        } as RecordsQueryReply,
        targetDid: aliceDid.uri,
      })).rejects.toThrow('wrap tuple does not match verified page');

      // Forged member: missing publicAudience wrap (only ModulePath wrap).
      const noWrapChild = await RecordsWrite.create({
        data       : editorCiphertext,
        dataFormat : 'application/octet-stream',
        encryption : {
          ...setup.editorDeltaWrite.encryption!,
          keyEncryption: setup.editorDeltaWrite.encryption!.keyEncryption.filter(
            (entry): boolean => entry.derivationScheme !== PUBLIC_AUDIENCE_DERIVATION_SCHEME,
          ),
        },
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        parentContextId : setup.publishedPageWrite.contextId,
        schema          : moduleDef.types.delta.schema,
        signer          : editorSigner,
      });
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : validQuery.message,
        publicAudienceContext : ctx,
        reply                 : {
          entries : [{ ...noWrapChild.message, encodedData: Encoder.bytesToBase64Url(editorCiphertext) }],
          status  : { code: 200, detail: 'OK' },
        } as RecordsQueryReply,
        targetDid: aliceDid.uri,
      })).rejects.toThrow('must contain exactly one publicAudience wrap');

      // Forged member: unencrypted child (no encryption envelope).
      const unencryptedChild = await RecordsWrite.create({
        data            : textEncoder.encode('plain'),
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        parentContextId : setup.publishedPageWrite.contextId,
        schema          : moduleDef.types.delta.schema,
        signer          : editorSigner,
      });
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : validQuery.message,
        publicAudienceContext : ctx,
        reply                 : {
          entries : [{ ...unencryptedChild.message, encodedData: Encoder.bytesToBase64Url(textEncoder.encode('plain')) }],
          status  : { code: 200, detail: 'OK' },
        } as RecordsQueryReply,
        targetDid: aliceDid.uri,
      })).rejects.toThrow('missing encryption');

      // Forged member: published: true with disclosedCek on a member child.
      const publishedChild = await RecordsWrite.create({
        data       : editorCiphertext,
        dataFormat : 'application/octet-stream',
        encryption : {
          ...setup.editorDeltaWrite.encryption!,
          disclosedCek: Encoder.bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32))),
        },
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        parentContextId : setup.publishedPageWrite.contextId,
        published       : true,
        schema          : moduleDef.types.delta.schema,
        signer          : editorSigner,
      });
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : validQuery.message,
        publicAudienceContext : ctx,
        reply                 : {
          entries : [{ ...publishedChild.message, encodedData: Encoder.bytesToBase64Url(editorCiphertext) }],
          status  : { code: 200, detail: 'OK' },
        } as RecordsQueryReply,
        targetDid: aliceDid.uri,
      })).rejects.toThrow('must not carry published: true');

      // Forged member: wrong contextId (different grandparent notebook, same parentId!).
      const wrongContextChild = await RecordsWrite.create({
        data            : editorCiphertext,
        dataFormat      : 'application/octet-stream',
        encryption      : setup.editorDeltaWrite.encryption,
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        parentContextId : `forgednotebook123/${setup.publishedPageWrite.recordId}`,
        schema          : moduleDef.types.delta.schema,
        signer          : editorSigner,
      });
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : validQuery.message,
        publicAudienceContext : ctx,
        reply                 : {
          entries : [{ ...wrongContextChild.message, encodedData: Encoder.bytesToBase64Url(editorCiphertext) }],
          status  : { code: 200, detail: 'OK' },
        } as RecordsQueryReply,
        targetDid: aliceDid.uri,
      })).rejects.toThrow('does not match verified page scope');

      // Scoped RecordsRead with valid RecordsDelete + initialWrite on 404 passes; mismatched initialWrite fails.
      const adminSigner = await signerForDid(adminDid);
      const validDelete = await RecordsDelete.create({
        moduleRole : 'notebook/admin',
        recordId   : setup.editorDeltaWrite.recordId,
        signer     : adminSigner,
      });
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : validRead.message,
        publicAudienceContext : ctx,
        reply                 : {
          entry  : { initialWrite: setup.editorDeltaWrite, recordsDelete: validDelete.message },
          status : { code: 404, detail: 'Not Found' },
        } as RecordsReadReply,
        targetDid: aliceDid.uri,
      })).resolves.toBeUndefined();
    });

    it('serializes verified subscription events, fences forged frames with SubscriptionHandlerTerminalError, and verifies deletes', async () => {
      const moduleDef = createNotebookModule(`https://example.com/sub-verify/${crypto.randomUUID()}`);
      const setup = await setupPublishedNotebookPage(moduleDef);

      const ctx = await verifyPublishedPublicAudienceRoot({
        allowedMemberPaths : ['notebook/page/delta', 'notebook/page/attachment'],
        didResolver        : harness.agent.did,
        expectedModule     : moduleDef.module,
        expectedRecordId   : setup.publishedPageWrite.recordId,
        expectedRootPath   : 'notebook/page',
        initialWrite       : setup.initialPageWrite,
        recordsWrite       : setup.publishedPageWrite,
        tenantDid          : aliceDid.uri,
      });

      const subMsg = await RecordsSubscribe.create({
        filter: {
          module     : moduleDef.module,
          modulePath : 'notebook/page/delta',
          parentId   : setup.publishedPageWrite.recordId,
        },
        publicAudience: true,
      });

      const rawDelta = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsRead,
        messageParams : { filter: { recordId: setup.editorDeltaWrite.recordId } },
      });
      const editorCiphertext = await DataStream.toBytes(rawDelta.reply.entry!.data!);
      const adminSigner = await signerForDid(adminDid);
      const validDelete = await RecordsDelete.create({
        moduleRole : 'notebook/admin',
        recordId   : setup.editorDeltaWrite.recordId,
        signer     : adminSigner,
      });

      // 1. Positive delivery order: write + delete + eose + lifecycle messages.
      const delivered: DwnSubscriptionMessage[] = [];
      const verifiedHandler = createVerifiedPublicAudienceSubscriptionHandler({
        didResolver           : harness.agent.did,
        handler               : (msg): void => { delivered.push(msg); },
        message               : subMsg.message,
        publicAudienceContext : ctx,
        targetDid             : aliceDid.uri,
      });

      await verifiedHandler({
        cursor      : makeCursor('1'),
        encodedData : Encoder.bytesToBase64Url(editorCiphertext),
        event       : { message: setup.editorDeltaWrite },
        type        : 'event',
      } as SubscriptionEvent);
      await verifiedHandler({
        cursor : makeCursor('2'),
        event  : { initialWrite: setup.editorDeltaWrite, message: validDelete.message },
        type   : 'event',
      } as SubscriptionEvent);
      await verifiedHandler({ cursor: makeCursor('2'), type: 'eose' });
      await verifiedHandler({ type: 'disconnected' });
      await verifiedHandler({ attempt: 1, type: 'reconnecting' });
      await verifiedHandler({ type: 'reconnected' });

      expect(delivered.map((msg): string => msg.type)).toEqual([
        'event', 'event', 'eose', 'disconnected', 'reconnecting', 'reconnected',
      ]);

      // 2. Forged frame triggers synthetic error + SubscriptionHandlerTerminalError and fences ALL queued frames!
      const forgedDelivered: DwnSubscriptionMessage[] = [];
      const fencedHandler = createVerifiedPublicAudienceSubscriptionHandler({
        didResolver           : harness.agent.did,
        handler               : (msg): void => { forgedDelivered.push(msg); },
        message               : subMsg.message,
        publicAudienceContext : ctx,
        targetDid             : aliceDid.uri,
      });

      const tamperedWrite = structuredClone(setup.editorDeltaWrite);
      const sig = tamperedWrite.authorization.signature.signatures[0].signature;
      tamperedWrite.authorization.signature.signatures[0].signature = replaceLastCharacter(sig);

      // Fire 3 frames concurrently without awaiting between them to prove queue + terminated fence!
      const p1 = fencedHandler({
        cursor      : makeCursor('10'),
        encodedData : Encoder.bytesToBase64Url(editorCiphertext),
        event       : { message: setup.editorDeltaWrite },
        type        : 'event',
      } as SubscriptionEvent);
      const p2 = fencedHandler({
        cursor      : makeCursor('11'),
        encodedData : Encoder.bytesToBase64Url(editorCiphertext),
        event       : { message: tamperedWrite },
        type        : 'event',
      } as SubscriptionEvent);
      const p3 = fencedHandler({
        cursor      : makeCursor('12'),
        encodedData : Encoder.bytesToBase64Url(editorCiphertext),
        event       : { message: setup.editorDeltaWrite },
        type        : 'event',
      } as SubscriptionEvent);
      const p4 = fencedHandler({ cursor: makeCursor('12'), type: 'eose' });
      const p5 = fencedHandler({ type: 'disconnected' });

      await expect(p1).resolves.toBeUndefined();
      await expect(p2).rejects.toThrow(SubscriptionHandlerTerminalError);
      await expect(p3).rejects.toThrow(SubscriptionHandlerTerminalError);
      await expect(p4).rejects.toThrow(SubscriptionHandlerTerminalError);
      await expect(p5).resolves.toBeUndefined();

      // Only valid event #1 + synthetic verification error for #2 reached consumer; #3 and EOSE were fenced!
      expect(forgedDelivered).toHaveLength(2);
      expect(forgedDelivered[0].type).toBe('event');
      expect(forgedDelivered[1].type).toBe('error');
      if (forgedDelivered[1].type === 'error') {
        expect(forgedDelivered[1].error.code).toBe('PublicAudienceVerificationFailed');
      }

      // 3. Reject every malformed delete / leaked parent / unsupported event variant.
      const aliceSigner = await signerForDid(aliceDid);
      const unrelatedDelete = await RecordsDelete.create({
        recordId : setup.pageBDeltaWrite.recordId,
        signer   : aliceSigner,
      });
      const modulesConfigure = await ModulesConfigure.create({
        definition: {
          module    : 'https://example.com/plain-unsupported',
          published : true,
          structure : {},
          types     : {},
        },
        signer: aliceSigner,
      });

      const invalidEvents: SubscriptionEvent[] = [
        // Delete missing initialWrite
        { cursor: makeCursor('20'), event: { message: validDelete.message }, type: 'event' },
        // Delete unexpectedly carrying encodedData
        {
          cursor      : makeCursor('21'),
          encodedData : Encoder.bytesToBase64Url(editorCiphertext),
          event       : { initialWrite: setup.editorDeltaWrite, message: validDelete.message },
          type        : 'event',
        },
        // Delete paired with mismatched initialWrite recordId
        {
          cursor : makeCursor('22'),
          event  : { initialWrite: setup.deltaWrite, message: validDelete.message },
          type   : 'event',
        },
        // Delete for page B child (fails member scope & filter)
        {
          cursor : makeCursor('23'),
          event  : { initialWrite: setup.pageBDeltaWrite, message: unrelatedDelete.message },
          type   : 'event',
        },
        // Leaked parent page write
        { cursor: makeCursor('24'), event: { message: setup.publishedPageWrite }, type: 'event' },
        // Unsupported non-RecordsWrite/RecordsDelete message
        { cursor: makeCursor('25'), event: { message: modulesConfigure.message }, type: 'event' },
      ];

      for (const badEvent of invalidEvents) {
        const errors: DwnSubscriptionMessage[] = [];
        const h = createVerifiedPublicAudienceSubscriptionHandler({
          didResolver           : harness.agent.did,
          handler               : (msg): void => { errors.push(msg); },
          message               : subMsg.message,
          publicAudienceContext : ctx,
          targetDid             : aliceDid.uri,
        });
        await expect(h(badEvent)).rejects.toThrow(SubscriptionHandlerTerminalError);
        expect(errors).toHaveLength(1);
        expect(errors[0].type).toBe('error');
      }

      // 4. Delete for valid member that does not match an extra filter (e.g., author filter) is rejected.
      const authorFilteredSub = await RecordsSubscribe.create({
        filter: {
          author     : aliceDid.uri,
          module     : moduleDef.module,
          modulePath : 'notebook/page/delta',
          parentId   : setup.publishedPageWrite.recordId,
        },
        publicAudience: true,
      });
      const authorFilteredHandler = createVerifiedPublicAudienceSubscriptionHandler({
        didResolver           : harness.agent.did,
        handler               : (): void => {},
        message               : authorFilteredSub.message,
        publicAudienceContext : ctx,
        targetDid             : aliceDid.uri,
      });
      await expect(authorFilteredHandler({
        cursor : makeCursor('26'),
        event  : { initialWrite: setup.editorDeltaWrite, message: validDelete.message },
        type   : 'event',
      } as SubscriptionEvent)).rejects.toThrow(SubscriptionHandlerTerminalError);

      // 5. Consumer handler throwing SubscriptionHandlerTerminalError also fences subsequent frames.
      let callCount = 0;
      const consumerTerminalHandler = createVerifiedPublicAudienceSubscriptionHandler({
        didResolver : harness.agent.did,
        handler     : (): void => {
          callCount++;
          throw new SubscriptionHandlerTerminalError('consumer aborted');
        },
        message               : subMsg.message,
        publicAudienceContext : ctx,
        targetDid             : aliceDid.uri,
      });
      await expect(consumerTerminalHandler({
        cursor      : makeCursor('30'),
        encodedData : Encoder.bytesToBase64Url(editorCiphertext),
        event       : { message: setup.editorDeltaWrite },
        type        : 'event',
      } as SubscriptionEvent)).rejects.toThrow(SubscriptionHandlerTerminalError);
      await expect(consumerTerminalHandler({ cursor: makeCursor('31'), type: 'eose' }))
        .rejects.toThrow(SubscriptionHandlerTerminalError);
      expect(callCount).toBe(1);
    });
  });

  describe('AnonymousDwnApi scoped publicAudience: true requests & fresh replica ancestry check', () => {
    it('executes verified scoped query, read, count, subscribe (with resubscribeFactory) and enforces fresh-replica ancestry isolation', async () => {
      const moduleDef = createNotebookModule(`https://example.com/anon-scoped/${crypto.randomUUID()}`);
      const setup = await setupPublishedNotebookPage(moduleDef);

      const pageRead = await anonymousDwn.recordsRead(aliceDid.uri, {
        filter: { recordId: setup.publishedPageWrite.recordId },
      });
      expect(pageRead.status.code).toBe(200);
      await pageRead.entry!.data!.cancel();

      const ctx = await verifyPublishedPublicAudienceRoot({
        allowedMemberPaths : ['notebook/page/delta', 'notebook/page/attachment'],
        didResolver        : anonymousDwn.didResolver,
        expectedModule     : moduleDef.module,
        expectedRecordId   : setup.publishedPageWrite.recordId,
        expectedRootPath   : 'notebook/page',
        initialWrite       : pageRead.entry!.initialWrite,
        recordsWrite       : pageRead.entry!.recordsWrite,
        tenantDid          : aliceDid.uri,
      });

      const deltaFilter = {
        module     : moduleDef.module,
        modulePath : 'notebook/page/delta',
        parentId   : ctx.rootRecordId,
      };

      // Scoped count.
      const countReply = await anonymousDwn.recordsCount(aliceDid.uri, {
        filter                : deltaFilter,
        publicAudience        : true,
        publicAudienceContext : ctx,
      });
      expect(countReply.status.code).toBe(200);
      expect(countReply.count).toBe(2);

      // Scoped query -> returns both owner and editor deltas and decrypts with audience key.
      const queryReply = await anonymousDwn.recordsQuery(aliceDid.uri, {
        dateSort              : DateSort.CreatedAscending,
        filter                : deltaFilter,
        publicAudience        : true,
        publicAudienceContext : ctx,
      });
      expect(queryReply.status.code).toBe(200);
      expect(queryReply.entries).toHaveLength(2);
      const texts: string[] = [];
      for (const entry of queryReply.entries!) {
        const plain = await DataStream.toBytes(await decryptPublicAudienceRecordData(
          entry,
          DataStream.fromBytes(Encoder.base64UrlToBytes(entry.encodedData!)),
          ctx.audiencePrivateKeyBytes,
        ));
        texts.push(textDecoder.decode(plain));
      }
      expect(texts.sort()).toEqual(['editor-delta-2', 'owner-delta-1']);

      // Scoped read -> reads attachment and decrypts.
      const attRead = await anonymousDwn.recordsRead(aliceDid.uri, {
        filter: {
          module     : moduleDef.module,
          modulePath : 'notebook/page/attachment',
          parentId   : ctx.rootRecordId,
          recordId   : setup.attachmentWrite.recordId,
        },
        publicAudience        : true,
        publicAudienceContext : ctx,
      });
      expect(attRead.status.code).toBe(200);
      const attPlain = await DataStream.toBytes(await decryptPublicAudienceRecordData(
        attRead.entry!.recordsWrite,
        attRead.entry!.data!,
        ctx.audiencePrivateKeyBytes,
      ));
      expect(attPlain).toEqual(setup.attachmentBytes);

      // Scoped subscribe -> receives live collaborator delta and default resubscribeFactory works.
      const rpcSpy = sinon.spy(inProcessRpc, 'sendDwnRequest');
      const liveEvents: DwnSubscriptionMessage[] = [];
      const subReply: RecordsSubscribeReply = await anonymousDwn.recordsSubscribe(
        aliceDid.uri,
        {
          filter                : deltaFilter,
          publicAudience        : true,
          publicAudienceContext : ctx,
        },
        (msg): void => { liveEvents.push(msg); },
      );
      expect(subReply.status.code).toBe(200);
      expect(subReply.entries).toHaveLength(2);

      const subscribeRpcCall = rpcSpy.getCalls().at(-1)!.args[0];
      expect(subscribeRpcCall.subscription?.resubscribeFactory).toBeDefined();
      const resumedMessage = await subscribeRpcCall.subscription!.resubscribeFactory!(makeCursor('99'));
      expect((resumedMessage.descriptor as any).publicAudience).toBe(true);
      expect((resumedMessage.descriptor as any).cursor).toEqual(makeCursor('99'));
      rpcSpy.restore();

      // Editor writes delta 3 -> live verified subscriber receives it!
      const delta3Bytes = textEncoder.encode('editor-delta-3-live');
      const { reply: delta3Reply } = await harness.agent.dwn.processRequest({
        author        : editorDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data            : delta3Bytes,
          dataFormat      : 'application/octet-stream',
          module          : moduleDef.module,
          modulePath      : 'notebook/page/delta',
          moduleRole      : 'notebook/editor',
          parentContextId : ctx.rootContextId,
          schema          : moduleDef.types.delta.schema,
        },
      });
      expect(delta3Reply.status.code).toBe(202);
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(liveEvents.some((msg): boolean => msg.type === 'event')).toBe(true);
      });

      // Withdraw page -> subscription receives RecordsSubscribeDeliveryAuthorizationFailed!
      await Time.minimalSleep();
      const { reply: withdrawReply } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          dataCid         : setup.publishedPageWrite.descriptor.dataCid,
          dataFormat      : setup.publishedPageWrite.descriptor.dataFormat,
          dataSize        : setup.publishedPageWrite.descriptor.dataSize,
          dateCreated     : setup.publishedPageWrite.descriptor.dateCreated,
          datePublished   : setup.publishedPageWrite.descriptor.datePublished,
          encryption      : setup.publishedPageWrite.encryption,
          module          : moduleDef.module,
          modulePath      : 'notebook/page',
          parentContextId : setup.notebookWrite.contextId,
          published       : false,
          recordId        : setup.publishedPageWrite.recordId,
          schema          : moduleDef.types.page.schema,
        },
      });
      expect(withdrawReply.status.code).toBe(202);
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(liveEvents.some((msg): boolean =>
          msg.type === 'error' && msg.error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
        )).toBe(true);
      });
      await subReply.subscription!.close();

      // Scoped query after withdrawal returns opaque 404.
      const afterWithdraw = await anonymousDwn.recordsQuery(aliceDid.uri, {
        filter                : deltaFilter,
        publicAudience        : true,
        publicAudienceContext : ctx,
      });
      expect(afterWithdraw.status.code).toBe(404);

      // Contract mismatch fails fast before hitting RPC endpoints.
      await expect(anonymousDwn.recordsQuery(carolDid.uri, {
        filter                : deltaFilter,
        publicAudience        : true,
        publicAudienceContext : ctx,
      })).rejects.toThrow('does not match verified tenant');

      // publicAudience: true without publicAudienceContext MUST fail fast before calling RPC or invoking handlers.
      const failFastRpcSpy = sinon.spy(inProcessRpc, 'sendDwnRequest');
      const failFastHandlerSpy = sinon.spy();
      try {
        await expect(anonymousDwn.recordsSubscribe(
          aliceDid.uri,
          {
            cursor         : makeCursor('1'),
            filter         : deltaFilter,
            publicAudience : true,
          },
          failFastHandlerSpy,
        )).rejects.toThrow('require a verified publicAudienceContext');

        await expect(anonymousDwn.recordsQuery(aliceDid.uri, {
          filter         : deltaFilter,
          publicAudience : true,
        })).rejects.toThrow('require a verified publicAudienceContext');

        await expect(anonymousDwn.recordsRead(aliceDid.uri, {
          filter: {
            module     : moduleDef.module,
            modulePath : 'notebook/page/attachment',
            parentId   : ctx.rootRecordId,
            recordId   : setup.attachmentWrite.recordId,
          },
          publicAudience: true,
        })).rejects.toThrow('require a verified publicAudienceContext');

        await expect(anonymousDwn.recordsCount(aliceDid.uri, {
          filter         : deltaFilter,
          publicAudience : true,
        })).rejects.toThrow('require a verified publicAudienceContext');

        expect(failFastRpcSpy.called).toBe(false);
        expect(failFastHandlerSpy.called).toBe(false);
      } finally {
        failFastRpcSpy.restore();
      }
    });

    it('keeps a fresh replica private while only retained initial ancestry is present, then serves once live publication arrives', async () => {
      const moduleDef = createNotebookModule(`https://example.com/replica-ancestry/${crypto.randomUUID()}`);
      await installModule(aliceDid.uri, moduleDef);

      // Create private standalonePage + child standaloneBlock, then publish standalonePage.
      const { message: initialPage } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data       : textEncoder.encode(JSON.stringify({ title: 'Replica Page' })),
          dataFormat : 'application/json',
          module     : moduleDef.module,
          modulePath : 'standalonePage',
          schema     : moduleDef.types.standalonePage.schema,
        },
      });
      const blockBytes = textEncoder.encode('replica-block-content');
      const { message: blockWrite } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data            : blockBytes,
          dataFormat      : 'text/plain',
          module          : moduleDef.module,
          modulePath      : 'standalonePage/standaloneBlock',
          parentContextId : initialPage!.contextId,
          schema          : moduleDef.types.standaloneBlock.schema,
        },
      });
      await Time.minimalSleep();
      const { message: publishedPage } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          dataCid     : initialPage!.descriptor.dataCid,
          dataFormat  : initialPage!.descriptor.dataFormat,
          dataSize    : initialPage!.descriptor.dataSize,
          dateCreated : initialPage!.descriptor.dateCreated,
          encryption  : initialPage!.encryption,
          module      : moduleDef.module,
          modulePath  : 'standalonePage',
          published   : true,
          recordId    : initialPage!.recordId,
          schema      : moduleDef.types.standalonePage.schema,
        },
      });

      // Capture signed artifacts & ciphertexts from source DWN.
      const { reply: modQuery } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.ModulesQuery,
        messageParams : { filter: { module: moduleDef.module } },
      });
      const signedModuleConfig = modQuery.entries![0];
      const { reply: pageRead } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsRead,
        messageParams : { filter: { recordId: publishedPage!.recordId } },
      });
      const pageCiphertext = await DataStream.toBytes(pageRead.entry!.data!);
      const { reply: blockRead } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsRead,
        messageParams : { filter: { recordId: blockWrite!.recordId } },
      });
      const blockCiphertext = await DataStream.toBytes(blockRead.entry!.data!);

      const verifiedCtx = await verifyPublishedPublicAudienceRoot({
        allowedMemberPaths : ['standalonePage/standaloneBlock'],
        didResolver        : harness.agent.did,
        expectedModule     : moduleDef.module,
        expectedRecordId   : publishedPage!.recordId,
        expectedRootPath   : 'standalonePage',
        initialWrite       : initialPage!,
        recordsWrite       : publishedPage!,
        tenantDid          : aliceDid.uri,
      });

      // Clear local DWN to simulate a fresh replica.
      await harness.dwnDataStore.clear();
      await harness.dwnMessageStore.clear();
      await harness.dwnResumableTaskStore.clear();

      // Replicate module config + dataless initial private page (ancestryOnly!) + child block.
      expect((await harness.agent.dwn.node.applyReplicatedMessage(aliceDid.uri, signedModuleConfig)).kind).toBe('Applied');
      const initialAncestryResult = await harness.agent.dwn.node.applyReplicatedMessage(
        aliceDid.uri,
        initialPage!,
      );
      expect(initialAncestryResult.kind).toBe('Applied');
      if (initialAncestryResult.kind === 'Applied') {
        expect(initialAncestryResult.ancestryOnly).toBe(true);
      }
      expect((await harness.agent.dwn.node.applyReplicatedMessage(
        aliceDid.uri,
        blockWrite!,
        { dataStream: DataStream.fromBytes(blockCiphertext) },
      )).kind).toBe('Applied');

      // Before live publication arrives: anonymous reads on page & scoped publicAudience reads MUST fail!
      const prePageRead = await anonymousDwn.recordsRead(aliceDid.uri, {
        filter: { recordId: publishedPage!.recordId },
      });
      expect(prePageRead.status.code).toBe(404);

      const preBlockQuery = await anonymousDwn.recordsQuery(aliceDid.uri, {
        filter: {
          module     : moduleDef.module,
          modulePath : 'standalonePage/standaloneBlock',
          parentId   : publishedPage!.recordId,
        },
        publicAudience        : true,
        publicAudienceContext : verifiedCtx,
      });
      expect(preBlockQuery.status.code).toBe(404);

      // Now replicate the live published page update + its ciphertext -> immediately becomes public!
      expect((await harness.agent.dwn.node.applyReplicatedMessage(
        aliceDid.uri,
        publishedPage!,
        { dataStream: DataStream.fromBytes(pageCiphertext) },
      )).kind).toBe('Applied');

      const postPageRead = await anonymousDwn.recordsRead(aliceDid.uri, {
        filter: { recordId: publishedPage!.recordId },
      });
      expect(postPageRead.status.code).toBe(200);
      await postPageRead.entry!.data!.cancel();

      const postBlockQuery = await anonymousDwn.recordsQuery(aliceDid.uri, {
        filter: {
          module     : moduleDef.module,
          modulePath : 'standalonePage/standaloneBlock',
          parentId   : publishedPage!.recordId,
        },
        publicAudience        : true,
        publicAudienceContext : verifiedCtx,
      });
      expect(postBlockQuery.status.code).toBe(200);
      expect(postBlockQuery.entries).toHaveLength(1);
    });
  });
});
