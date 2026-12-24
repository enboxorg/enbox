import type { BearerDid } from '@enbox/dids';
import type {
  DataEncodedRecordsWriteMessage,
  ModuleDefinition,
  ProgressToken,
  RecordsDeleteMessage,
  RecordsWriteMessage,
} from '@enbox/dwn-sdk-js';
import type { DwnPermissionConditions, DwnPermissionScope } from '../src/index.js';
import type { DwnSubscriptionMessage, EnboxRpc } from '@enbox/dwn-clients';

import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { rmSync } from 'node:fs';
import { SubscriptionHandlerTerminalError } from '@enbox/dwn-clients';
import {
  DataStream,
  DateSort,
  DwnErrorCode,
  Encoder,
  ModulesQuery,
  PermissionConditionPublication,
  Records,
  RecordsCount,
  RecordsDelete,
  RecordsQuery,
  RecordsRead,
  RecordsSubscribe,
  RecordsWrite,
  Time,
} from '@enbox/dwn-sdk-js';

import { AnonymousDwnApi } from '../src/anonymous-dwn-api.js';
import { createLocalDwnRpc } from './utils/local-dwn-rpc-shim.js';
import { DwnInterface } from '../src/types/dwn.js';
import { PlatformAgentTestHarness } from '../src/test-harness.js';
import { signerForDid } from './utils/did-signer.js';
import { TestAgent } from './utils/test-agent.js';
import {
  assertPublicAudienceRequestMatchesContext,
  createVerifiedPublicAudienceSubscriptionHandler,
  verifyPublishedPublicAudienceRootReadReply,
  verifyRemoteDwnResponse,
} from '../src/remote-dwn-response.js';
import {
  createGrantKeyRecordsForGrants,
  createPublicAudienceBundle,
  getEncryptionKeyInfo,
  verifyPublishedPublicAudienceRoot,
} from '../src/dwn-encryption.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const inProcessEndpoint = 'http://in-process.dwn';
const makeCursor = (position: string): ProgressToken => ({ epoch: 'e1', position, streamId: 's1' });

async function pollUntil(check: () => void | Promise<void>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await check();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }
  throw lastError;
}

function createNotebookModule(uri: string): ModuleDefinition {
  return {
    module    : uri,
    published : true,
    types     : {
      notebook        : { dataFormats: ['application/json'], encryptionRequired: true, schema: `${uri}/notebook` },
      editor          : { dataFormats: ['application/json'], schema: `${uri}/editor` },
      page            : { dataFormats: ['application/json'], encryptionRequired: true, schema: `${uri}/page` },
      delta           : { dataFormats: ['application/octet-stream'], encryptionRequired: true, schema: `${uri}/delta` },
      attachment      : { dataFormats: ['application/octet-stream'], encryptionRequired: true, schema: `${uri}/attachment` },
      privateNote     : { dataFormats: ['text/plain'], encryptionRequired: true, schema: `${uri}/privateNote` },
      standalonePage  : { dataFormats: ['application/json'], encryptionRequired: true, schema: `${uri}/standalonePage` },
      standaloneBlock : { dataFormats: ['text/plain'], encryptionRequired: true, schema: `${uri}/standaloneBlock` },
    },
    structure: {
      standalonePage: {
        $publishable    : true,
        $publicAudience : ['standaloneBlock'],
        standaloneBlock : { $immutable: true },
      },
      notebook: {
        editor : { $role: true },
        page   : {
          $publishable    : true,
          $publicAudience : ['delta', 'attachment'],
          $actions        : [{ role: 'notebook/editor', can: ['read'] }],
          delta           : {
            $immutable : true,
            $squash    : true,
            $actions   : [{ role: 'notebook/editor', can: ['read', 'create'] }],
          },
          attachment: {
            $immutable : true,
            $actions   : [{ role: 'notebook/editor', can: ['read', 'create'] }],
          },
          privateNote: {
            $actions: [{ role: 'notebook/editor', can: ['read', 'create'] }],
          },
        },
      },
    },
  };
}

describe('Public audience ($publicAudience) reader, verification & AnonymousDwnApi in @enbox/agent', () => {
  const testDataLocation = `__TESTDATA__/public-audience-reader-${crypto.randomUUID()}`;
  let harness: PlatformAgentTestHarness;
  let aliceDid: BearerDid;
  let editorDid: BearerDid;
  let delegateDid: BearerDid;
  let carolDid: BearerDid;
  let inProcessRpc: EnboxRpc;
  let anonymousDwn: AnonymousDwnApi;

  beforeAll(async () => {
    harness = await PlatformAgentTestHarness.setup({
      agentClass  : TestAgent,
      agentStores : 'dwn',
      testDataLocation,
    });
    await harness.createAgentDid();

    const makeIdentity = async (name: string): Promise<BearerDid> => {
      const id = await harness.createIdentity({ name, testDwnUrls: [inProcessEndpoint] });
      return id.did;
    };
    aliceDid = await makeIdentity('Alice');
    editorDid = await makeIdentity('Editor');
    delegateDid = await makeIdentity('Delegate');
    carolDid = await makeIdentity('Carol');

    inProcessRpc = createLocalDwnRpc(harness.agent.dwn.node);
    (harness.agent as unknown as { rpc: EnboxRpc }).rpc = inProcessRpc;
    anonymousDwn = new AnonymousDwnApi({ didResolver: harness.agent.did, rpcClient: inProcessRpc });
  });

  afterEach(async () => {
    sinon.restore();
    await harness.dwnDataStore.clear();
    await harness.dwnMessageStore.clear();
    await harness.dwnResumableTaskStore.clear();
  });

  afterAll(async () => {
    await harness.closeStorage();
    rmSync(testDataLocation, { force: true, recursive: true });
  });

  async function installModule(tenant: string, definition: ModuleDefinition): Promise<void> {
    const { reply } = await harness.agent.dwn.processRequest({
      author        : tenant,
      target        : tenant,
      messageType   : DwnInterface.ModulesConfigure,
      messageParams : { definition },
    });
    expect(reply.status.code).toBe(202);
  }

  async function grantAndDeliverKey(
    grantee: string,
    scope: DwnPermissionScope,
    moduleDef: ModuleDefinition,
    conditions?: DwnPermissionConditions,
  ): Promise<DataEncodedRecordsWriteMessage> {
    const { message } = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      conditions,
      dateExpires : Time.createOffsetTimestamp({ seconds: 3600 }),
      delegated   : true,
      grantedTo   : grantee,
      scope,
      store       : true,
    });
    if (scope.interface === 'Records' && scope.method === 'Read') {
      const granteeKey = await getEncryptionKeyInfo(harness.agent, grantee);
      await createGrantKeyRecordsForGrants({
        agent                : harness.agent,
        grantMessages        : [message],
        granteeDid           : grantee,
        granteeRootPublicKey : granteeKey.publicKeyJwk,
        moduleDefinitions    : [moduleDef],
        ownerDid             : aliceDid.uri,
      });
    }
    return message;
  }

  async function writeRecord(
    messageParams: Record<string, unknown>,
    opts?: { author?: string; granteeDid?: string; target?: string },
  ): Promise<RecordsWriteMessage> {
    const { message, reply } = await harness.agent.dwn.processRequest({
      author        : opts?.author ?? aliceDid.uri,
      granteeDid    : opts?.granteeDid,
      messageParams : messageParams as any,
      messageType   : DwnInterface.RecordsWrite,
      target        : opts?.target ?? aliceDid.uri,
    });
    expect([202, 204]).toContain(reply.status.code);
    return message!;
  }

  async function createPublishedFixture(moduleDef: ModuleDefinition): Promise<{
    attachmentBytes: Uint8Array;
    attachmentWrite: RecordsWriteMessage;
    delta1Write: RecordsWriteMessage;
    delta2Write: RecordsWriteMessage;
    initialPageWrite: RecordsWriteMessage;
    notebookWrite: RecordsWriteMessage;
    otherPageDeltaWrite: RecordsWriteMessage;
    publishedPageWrite: RecordsWriteMessage;
  }> {
    await installModule(aliceDid.uri, moduleDef);

    const notebookWrite = await writeRecord({
      data       : textEncoder.encode(JSON.stringify({ name: 'Team Notebook' })),
      dataFormat : 'application/json',
      module     : moduleDef.module,
      modulePath : 'notebook',
      schema     : moduleDef.types.notebook.schema,
    });
    await writeRecord({
      data            : textEncoder.encode(JSON.stringify({ name: 'Editor' })),
      dataFormat      : 'application/json',
      module          : moduleDef.module,
      modulePath      : 'notebook/editor',
      parentContextId : notebookWrite.contextId,
      recipient       : editorDid.uri,
      schema          : moduleDef.types.editor.schema,
    });

    const createPage = (title: string): Promise<RecordsWriteMessage> => writeRecord({
      data            : textEncoder.encode(JSON.stringify({ title })),
      dataFormat      : 'application/json',
      module          : moduleDef.module,
      modulePath      : 'notebook/page',
      parentContextId : notebookWrite.contextId,
      schema          : moduleDef.types.page.schema,
    });
    const initialPageWrite = await createPage('Page A');
    const pageBWrite = await createPage('Page B');

    const writeChild = (
      author: string,
      parentContextId: string,
      child: 'delta' | 'attachment',
      bytes: Uint8Array,
      moduleRole?: string,
    ): Promise<RecordsWriteMessage> => writeRecord({
      data       : bytes,
      dataFormat : 'application/octet-stream',
      module     : moduleDef.module,
      modulePath : `notebook/page/${child}`,
      moduleRole,
      parentContextId,
      schema     : moduleDef.types[child].schema,
    }, { author });

    const delta1Write = await writeChild(aliceDid.uri, initialPageWrite.contextId, 'delta', textEncoder.encode('owner-delta-1'));
    const delta2Write = await writeChild(editorDid.uri, initialPageWrite.contextId, 'delta', textEncoder.encode('editor-delta-2'), 'notebook/editor');
    const attachmentBytes = textEncoder.encode('binary-attachment-payload');
    const attachmentWrite = await writeChild(aliceDid.uri, initialPageWrite.contextId, 'attachment', attachmentBytes);
    const otherPageDeltaWrite = await writeChild(aliceDid.uri, pageBWrite.contextId, 'delta', textEncoder.encode('page-b-secret'));

    await Time.minimalSleep();
    const publishedPageWrite = await writeRecord({
      dataCid         : initialPageWrite.descriptor.dataCid,
      dataFormat      : initialPageWrite.descriptor.dataFormat,
      dataSize        : initialPageWrite.descriptor.dataSize,
      dateCreated     : initialPageWrite.descriptor.dateCreated,
      encryption      : initialPageWrite.encryption,
      module          : moduleDef.module,
      modulePath      : 'notebook/page',
      parentContextId : notebookWrite.contextId,
      published       : true,
      recordId        : initialPageWrite.recordId,
      schema          : moduleDef.types.page.schema,
    });

    return {
      attachmentBytes,
      attachmentWrite,
      delta1Write,
      delta2Write,
      initialPageWrite,
      notebookWrite,
      otherPageDeltaWrite,
      publishedPageWrite,
    };
  }

  describe('verifyPublishedPublicAudienceRoot()', () => {
    it('verifies owner-published and delegate-published roots and decrypts member records', async () => {
      const moduleDef = createNotebookModule(`https://example.com/reader-root/${crypto.randomUUID()}`);
      const setup = await createPublishedFixture(moduleDef);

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
      expect(ctx.keyId).toBe(setup.publishedPageWrite.encryption!.publicAudience!.keyId);
      expect(ctx.rootContextId).toBe(setup.publishedPageWrite.contextId);

      // Decrypt collaborator delta ciphertext directly via SDK Records.decryptWithPublicAudience.
      const { reply: readDelta } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsRead,
        messageParams : { filter: { recordId: setup.delta2Write.recordId } },
      });
      const plain = await DataStream.toBytes(await Records.decryptWithPublicAudience(
        readDelta.entry!.recordsWrite,
        readDelta.entry!.data!,
        ctx.audiencePrivateKeyBytes,
      ));
      expect(textDecoder.decode(plain)).toBe('editor-delta-2');

      // Delegate with read + write grants creates an immediately published standalonePage (initial write).
      await grantAndDeliverKey(delegateDid.uri, { interface: 'Records', method: 'Read', module: moduleDef.module }, moduleDef);
      const writeGrant = await grantAndDeliverKey(delegateDid.uri, { interface: 'Records', method: 'Write', module: moduleDef.module }, moduleDef);
      const delegatePublished = await writeRecord({
        data              : textEncoder.encode(JSON.stringify({ title: 'Delegate Page' })),
        dataFormat        : 'application/json',
        module            : moduleDef.module,
        modulePath        : 'standalonePage',
        permissionGrantId : writeGrant.recordId,
        published         : true,
        schema            : moduleDef.types.standalonePage.schema,
      }, { granteeDid: delegateDid.uri });

      const delegateCtx = await verifyPublishedPublicAudienceRoot({
        allowedMemberPaths : ['standalonePage/standaloneBlock'],
        didResolver        : harness.agent.did,
        expectedModule     : moduleDef.module,
        expectedRecordId   : delegatePublished.recordId,
        expectedRootPath   : 'standalonePage',
        recordsWrite       : delegatePublished,
        tenantDid          : aliceDid.uri,
      });
      expect(delegateCtx.rootRecordId).toBe(delegatePublished.recordId);
    });

    it('rejects unpublished, invalid-context, missing/redundant/mutated initialWrite, and prohibited-delegate roots', async () => {
      const moduleDef = createNotebookModule(`https://example.com/reader-neg/${crypto.randomUUID()}`);
      const setup = await createPublishedFixture(moduleDef);
      const base = {
        allowedMemberPaths : ['notebook/page/delta'],
        didResolver        : harness.agent.did,
        expectedModule     : moduleDef.module,
        expectedRecordId   : setup.publishedPageWrite.recordId,
        expectedRootPath   : 'notebook/page',
        tenantDid          : aliceDid.uri,
      };

      // Invalid contextId depth / suffix.
      await expect(verifyPublishedPublicAudienceRoot({
        ...base,
        expectedRootPath : 'standalonePage',
        initialWrite     : setup.initialPageWrite,
        recordsWrite     : setup.publishedPageWrite,
      })).rejects.toThrow('invalid contextId');

      // Unpublished root.
      await expect(verifyPublishedPublicAudienceRoot({
        ...base,
        recordsWrite: setup.initialPageWrite,
      })).rejects.toThrow('not published with a disclosedAudienceKey');

      // Updated root missing initialWrite.
      await expect(verifyPublishedPublicAudienceRoot({
        ...base,
        recordsWrite: setup.publishedPageWrite,
      })).rejects.toThrow('requires its initialWrite');

      // Non-initial write passed as initialWrite.
      await expect(verifyPublishedPublicAudienceRoot({
        ...base,
        initialWrite : setup.publishedPageWrite,
        recordsWrite : setup.publishedPageWrite,
      })).rejects.toThrow('not an initial write');

      // Initial published root with redundant initialWrite.
      const initPublished = await writeRecord({
        data       : textEncoder.encode(JSON.stringify({ title: 'Init Pub' })),
        dataFormat : 'application/json',
        module     : moduleDef.module,
        modulePath : 'standalonePage',
        published  : true,
        schema     : moduleDef.types.standalonePage.schema,
      });
      await expect(verifyPublishedPublicAudienceRoot({
        ...base,
        expectedRecordId : initPublished.recordId,
        expectedRootPath : 'standalonePage',
        initialWrite     : initPublished,
        recordsWrite     : initPublished,
      })).rejects.toThrow('must not attach an initialWrite');

      // Mutated encryption.publicAudience between initialWrite and updated published root.
      const aliceEnc = await getEncryptionKeyInfo(harness.agent, aliceDid.uri);
      const swappedBundle = await createPublicAudienceBundle({
        module           : moduleDef.module,
        rootContextId    : setup.publishedPageWrite.contextId,
        rootPath         : 'notebook/page',
        sealingPublicKey : aliceEnc.publicKeyJwk,
      });
      const aliceSigner = await signerForDid(aliceDid);
      const swappedUpdate = await RecordsWrite.createFrom({
        encryption: {
          ...setup.publishedPageWrite.encryption!,
          disclosedAudienceKey : Encoder.bytesToBase64Url(swappedBundle.privateKeyBytes),
          publicAudience       : swappedBundle.bundle,
        },
        published           : true,
        recordsWriteMessage : setup.initialPageWrite,
        signer              : aliceSigner,
      });
      await expect(verifyPublishedPublicAudienceRoot({
        ...base,
        initialWrite : setup.initialPageWrite,
        recordsWrite : swappedUpdate.message,
      })).rejects.toThrow('encryption.publicAudience is an immutable property');

      // Prohibited publication delegated grant forged onto a published write.
      const prohibitedGrant = await grantAndDeliverKey(
        delegateDid.uri,
        { interface: 'Records', method: 'Write', module: moduleDef.module },
        moduleDef,
        { publication: PermissionConditionPublication.Prohibited },
      );
      const delegateSigner = await signerForDid(delegateDid);
      const forgedDelegatePub = await RecordsWrite.createFrom({
        delegatedGrant      : prohibitedGrant,
        encryption          : setup.publishedPageWrite.encryption!,
        published           : true,
        recordsWriteMessage : setup.initialPageWrite,
        signer              : delegateSigner,
      });
      await expect(verifyPublishedPublicAudienceRoot({
        ...base,
        initialWrite : setup.initialPageWrite,
        recordsWrite : forgedDelegatePub.message,
      })).rejects.toThrow('publication condition');
    });
  });

  describe('verifyRemoteDwnResponse() & createVerifiedPublicAudienceSubscriptionHandler()', () => {
    it('enforces scoped request/response verification and throws SubscriptionHandlerTerminalError on forged live frames', async () => {
      const moduleDef = createNotebookModule(`https://example.com/reader-remote/${crypto.randomUUID()}`);
      const setup = await createPublishedFixture(moduleDef);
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

      const deltaFilter = { module: moduleDef.module, modulePath: 'notebook/page/delta', parentId: ctx.rootRecordId };
      const scopedQuery = await RecordsQuery.create({ filter: deltaFilter, publicAudience: true });
      const scopedCount = await RecordsCount.create({ filter: deltaFilter, publicAudience: true });
      const scopedSub = await RecordsSubscribe.create({ filter: deltaFilter, publicAudience: true });

      // assertPublicAudienceRequestMatchesContext checks.
      const modQuery = await ModulesQuery.create({ filter: { module: moduleDef.module } });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, modQuery.message, ctx)).toThrow('only valid for Records');
      const unscopedQuery = await RecordsQuery.create({ filter: deltaFilter });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, unscopedQuery.message, ctx)).toThrow('publicAudience: true');
      expect(() => assertPublicAudienceRequestMatchesContext(carolDid.uri, scopedQuery.message, ctx)).toThrow('does not match verified tenant');

      const unlistedQuery = await RecordsQuery.create({
        filter         : { module: moduleDef.module, modulePath: 'notebook/page/privateNote', parentId: ctx.rootRecordId },
        publicAudience : true,
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, unlistedQuery.message, ctx)).toThrow('outside verified page scope');

      const badContextQuery = await RecordsQuery.create({
        filter         : { ...deltaFilter, contextId: `wrongctx/${ctx.rootRecordId}` },
        publicAudience : true,
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, badContextQuery.message, ctx)).toThrow('does not match verified context');

      const validContextRead = await RecordsRead.create({
        filter         : { ...deltaFilter, contextId: `${ctx.rootContextId}/${setup.delta1Write.recordId}`, recordId: setup.delta1Write.recordId },
        publicAudience : true,
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, validContextRead.message, ctx)).not.toThrow();

      // verifyRemoteDwnResponse rejects publicAudience: true without publicAudienceContext.
      await expect(verifyRemoteDwnResponse({
        didResolver : harness.agent.did,
        message     : scopedQuery.message,
        reply       : { status: { code: 200, detail: 'OK' }, entries: [] },
        targetDid   : aliceDid.uri,
      })).rejects.toThrow('requires a verified publicAudienceContext');

      // Valid count & invalid counts.
      await verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : scopedCount.message,
        publicAudienceContext : ctx,
        reply                 : { count: 2, status: { code: 200, detail: 'OK' } },
        targetDid             : aliceDid.uri,
      });
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : scopedCount.message,
        publicAudienceContext : ctx,
        reply                 : { count: 2, status: { code: 404, detail: 'Not Found' } },
        targetDid             : aliceDid.uri,
      })).rejects.toThrow('status 404 with a count');
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : scopedCount.message,
        publicAudienceContext : ctx,
        reply                 : { count: -1, status: { code: 200, detail: 'OK' } },
        targetDid             : aliceDid.uri,
      })).rejects.toThrow('non-negative integer count');

      // Query rejects member write from Page B even if filter matched via tampered parentId check.
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : scopedQuery.message,
        publicAudienceContext : ctx,
        reply                 : { entries: [setup.otherPageDeltaWrite], status: { code: 200, detail: 'OK' } },
        targetDid             : aliceDid.uri,
      })).rejects.toThrow('does not match');

      // Query rejects member write with mismatched publicAudience wrap tuple.
      const aliceSigner = await signerForDid(aliceDid);
      const fakePageBWrap = await RecordsWrite.create({
        data            : textEncoder.encode('wrong-wrap'),
        dataFormat      : 'application/octet-stream',
        encryption      : setup.otherPageDeltaWrite.encryption!,
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        parentContextId : ctx.rootContextId,
        schema          : moduleDef.types.delta.schema,
        signer          : aliceSigner,
      });
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : scopedQuery.message,
        publicAudienceContext : ctx,
        reply                 : { entries: [fakePageBWrap.message], status: { code: 200, detail: 'OK' } },
        targetDid             : aliceDid.uri,
      })).rejects.toThrow('does not match verified publicAudience scope');

      // Unscoped anonymous response STILL rejects encrypted records without disclosedAudienceKey.
      await expect(verifyRemoteDwnResponse({
        didResolver : harness.agent.did,
        message     : unscopedQuery.message,
        reply       : { entries: [setup.delta1Write], status: { code: 200, detail: 'OK' } },
        targetDid   : aliceDid.uri,
      })).rejects.toThrow('unpublished RecordsWrite');

      // Scoped RecordsDelete 404 read entry verifies matching member & rejects cross-page delete.
      const deleteDelta1 = await RecordsDelete.create({ recordId: setup.delta1Write.recordId, signer: aliceSigner });
      const scopedReadDelta1 = await RecordsRead.create({ filter: { ...deltaFilter, recordId: setup.delta1Write.recordId }, publicAudience: true });
      await verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : scopedReadDelta1.message,
        publicAudienceContext : ctx,
        reply                 : {
          entry  : { initialWrite: setup.delta1Write, recordsDelete: deleteDelta1.message },
          status : { code: 404, detail: 'Not Found' },
        },
        targetDid: aliceDid.uri,
      });
      const deleteFake = await RecordsDelete.create({ recordId: fakePageBWrap.message.recordId, signer: aliceSigner });
      const scopedReadFake = await RecordsRead.create({ filter: { ...deltaFilter, recordId: fakePageBWrap.message.recordId }, publicAudience: true });
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did,
        message               : scopedReadFake.message,
        publicAudienceContext : ctx,
        reply                 : {
          entry  : { initialWrite: fakePageBWrap.message, recordsDelete: deleteFake.message },
          status : { code: 404, detail: 'Not Found' },
        },
        targetDid: aliceDid.uri,
      })).rejects.toThrow('initialWrite does not match verified publicAudience scope');

      // Subscription handler: forwards EOSE, verified write, verified delete, then terminates & fences on forged frame.
      const received: DwnSubscriptionMessage[] = [];
      const wrapped = createVerifiedPublicAudienceSubscriptionHandler({
        didResolver           : harness.agent.did,
        handler               : (msg): void => { received.push(msg); },
        message               : scopedSub.message,
        publicAudienceContext : ctx,
        targetDid             : aliceDid.uri,
      });
      await wrapped({ cursor: makeCursor('1'), type: 'eose' });
      await wrapped({ cursor: makeCursor('2'), event: { message: setup.delta2Write }, type: 'event' });
      await wrapped({ cursor: makeCursor('3'), event: { initialWrite: setup.delta1Write, message: deleteDelta1.message }, type: 'event' });
      expect(received.map((m): string => m.type)).toEqual(['eose', 'event', 'event']);

      // Forged frame throws SubscriptionHandlerTerminalError, emits synthetic error, and fences subsequent frames.
      const forgedPromise = wrapped({ cursor: makeCursor('4'), event: { message: fakePageBWrap.message }, type: 'event' });
      const fencedPromise = wrapped({ cursor: makeCursor('5'), event: { message: setup.delta1Write }, type: 'event' });
      await expect(forgedPromise).rejects.toBeInstanceOf(SubscriptionHandlerTerminalError);
      await fencedPromise;
      expect(received).toHaveLength(4);
      expect(received[3]).toMatchObject({ type: 'error', error: { code: 'PublicAudienceVerificationFailed' } });

      // Delete event missing initialWrite & unexpected event message type also throw SubscriptionHandlerTerminalError.
      const wrapped2 = createVerifiedPublicAudienceSubscriptionHandler({
        didResolver           : harness.agent.did,
        handler               : (): void => {},
        message               : scopedSub.message,
        publicAudienceContext : ctx,
        targetDid             : aliceDid.uri,
      });
      await expect(wrapped2({
        cursor : makeCursor('6'),
        event  : { message: deleteDelta1.message as RecordsDeleteMessage },
        type   : 'event',
      })).rejects.toBeInstanceOf(SubscriptionHandlerTerminalError);

      const wrapped3 = createVerifiedPublicAudienceSubscriptionHandler({
        didResolver           : harness.agent.did,
        handler               : (): void => {},
        message               : scopedSub.message,
        publicAudienceContext : ctx,
        targetDid             : aliceDid.uri,
      });
      await expect(wrapped3({
        cursor : makeCursor('7'),
        event  : { message: modQuery.message },
        type   : 'event',
      })).rejects.toBeInstanceOf(SubscriptionHandlerTerminalError);

      // Consumer-thrown ordinary error propagates without terminating; consumer-thrown SubscriptionHandlerTerminalError
      // terminates and fences subsequent frames without emitting a synthetic PublicAudienceVerificationFailed event.
      const consumerReceived: DwnSubscriptionMessage[] = [];
      let callIndex = 0;
      const wrapped4 = createVerifiedPublicAudienceSubscriptionHandler({
        didResolver : harness.agent.did,
        handler     : (msg): void => {
          consumerReceived.push(msg);
          callIndex += 1;
          if (callIndex === 1) {
            throw new Error('non-terminal consumer hiccup');
          }
          if (callIndex === 2) {
            throw new SubscriptionHandlerTerminalError('terminal consumer failure');
          }
        },
        message               : scopedSub.message,
        publicAudienceContext : ctx,
        targetDid             : aliceDid.uri,
      });
      await expect(wrapped4({ cursor: makeCursor('8'), event: { message: setup.delta1Write }, type: 'event' }))
        .rejects.toThrow('non-terminal consumer hiccup');
      const terminalPromise = wrapped4({ cursor: makeCursor('9'), event: { message: setup.delta2Write }, type: 'event' });
      const fencedAfterTerminal = wrapped4({ cursor: makeCursor('10'), event: { message: setup.delta1Write }, type: 'event' });
      await expect(terminalPromise).rejects.toBeInstanceOf(SubscriptionHandlerTerminalError);
      await fencedAfterTerminal;
      expect(consumerReceived).toHaveLength(2);
      expect(consumerReceived.every((m): boolean => m.type === 'event')).toBe(true);
    });
  });

  describe('AnonymousDwnApi scoped publicAudience: true requests & fresh replica ancestry check', () => {
    it('executes verified scoped query/read/count/subscribe, fails fast without context, and handles withdrawal', async () => {
      const moduleDef = createNotebookModule(`https://example.com/reader-anon/${crypto.randomUUID()}`);
      const setup = await createPublishedFixture(moduleDef);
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
      const deltaFilter = { module: moduleDef.module, modulePath: 'notebook/page/delta', parentId: ctx.rootRecordId };

      expect(anonymousDwn.didResolver).toBe(harness.agent.did);

      // Without publicAudienceContext, AnonymousDwnApi sends ordinary unsigned requests (no publicAudience flag).
      const unscopedSpy = sinon.spy(inProcessRpc, 'sendDwnRequest');
      try {
        const unscopedQuery = await anonymousDwn.recordsQuery(aliceDid.uri, { filter: deltaFilter });
        expect(unscopedQuery.status.code).toBe(200);
        expect(unscopedQuery.entries).toHaveLength(0);
        expect((unscopedSpy.lastCall.args[0].message.descriptor as { publicAudience?: true }).publicAudience).toBeUndefined();

        const unscopedRead = await anonymousDwn.recordsRead(aliceDid.uri, {
          filter: {
            module     : moduleDef.module,
            modulePath : 'notebook/page/attachment',
            parentId   : ctx.rootRecordId,
            recordId   : setup.attachmentWrite.recordId,
          },
        });
        expect(unscopedRead.status.code).toBe(401);
      } finally {
        unscopedSpy.restore();
      }

      // Passing publicAudienceContext sets publicAudience: true on the wire across count, query, read, and subscribe.
      const countReply = await anonymousDwn.recordsCount(aliceDid.uri, { filter: deltaFilter, publicAudienceContext: ctx });
      expect(countReply.status.code).toBe(200);
      expect(countReply.count).toBe(2);

      const queryReply = await anonymousDwn.recordsQuery(aliceDid.uri, { filter: deltaFilter, publicAudienceContext: ctx });
      expect(queryReply.status.code).toBe(200);
      expect(queryReply.entries).toHaveLength(2);
      const texts = await Promise.all(queryReply.entries!.map(async (entry): Promise<string> => {
        const cipher = DataStream.fromBytes(Encoder.base64UrlToBytes(entry.encodedData!));
        return textDecoder.decode(await DataStream.toBytes(await Records.decryptWithPublicAudience(entry, cipher, ctx.audiencePrivateKeyBytes)));
      }));
      expect(texts.sort()).toEqual(['editor-delta-2', 'owner-delta-1']);

      const readReply = await anonymousDwn.recordsRead(aliceDid.uri, {
        filter: {
          module     : moduleDef.module,
          modulePath : 'notebook/page/attachment',
          parentId   : ctx.rootRecordId,
          recordId   : setup.attachmentWrite.recordId,
        },
        publicAudienceContext: ctx,
      });
      expect(readReply.status.code).toBe(200);
      const attPlain = await DataStream.toBytes(
        await Records.decryptWithPublicAudience(readReply.entry!.recordsWrite, readReply.entry!.data!, ctx.audiencePrivateKeyBytes),
      );
      expect(attPlain).toEqual(setup.attachmentBytes);

      // Scoped subscribe sets publicAudience: true, synthesizes resubscribeFactory invoking beforeResubscribe,
      // delivers live delta, and stops on withdrawal.
      const liveEvents: DwnSubscriptionMessage[] = [];
      const seenCursors: (ProgressToken | undefined)[] = [];
      let failBeforeResubscribe = false;
      const subSpy = sinon.spy(inProcessRpc, 'sendDwnRequest');
      const subReply = await anonymousDwn.recordsSubscribe(
        aliceDid.uri,
        {
          beforeResubscribe: async (cursor?: ProgressToken): Promise<void> => {
            seenCursors.push(cursor);
            if (failBeforeResubscribe) {
              throw new Error('resubscribe aborted');
            }
          },
          dateSort              : DateSort.CreatedAscending,
          filter                : deltaFilter,
          pagination            : { limit: 5 },
          publicAudienceContext : ctx,
        },
        (msg): void => { liveEvents.push(msg); },
      );
      expect(subReply.status.code).toBe(200);
      expect((subSpy.lastCall.args[0].message.descriptor as { publicAudience?: true }).publicAudience).toBe(true);
      const synthFactory = subSpy.lastCall.args[0].subscription?.resubscribeFactory;
      expect(synthFactory).toBeDefined();

      const freshInitialMsg = await synthFactory!(undefined);
      expect((freshInitialMsg.descriptor as { publicAudience?: true }).publicAudience).toBe(true);
      expect((freshInitialMsg.descriptor as { dateSort?: DateSort }).dateSort).toBe(DateSort.CreatedAscending);
      expect((freshInitialMsg.descriptor as { pagination?: { limit?: number } }).pagination).toEqual({ limit: 5 });

      const resumedMsg = await synthFactory!(makeCursor('c1'));
      expect((resumedMsg.descriptor as { publicAudience?: true }).publicAudience).toBe(true);
      expect((resumedMsg.descriptor as { cursor?: ProgressToken }).cursor).toEqual(makeCursor('c1'));
      expect((resumedMsg.descriptor as { dateSort?: DateSort }).dateSort).toBeUndefined();
      expect((resumedMsg.descriptor as { pagination?: unknown }).pagination).toBeUndefined();
      expect(seenCursors).toEqual([undefined, makeCursor('c1')]);

      failBeforeResubscribe = true;
      await expect(synthFactory!(makeCursor('c2'))).rejects.toThrow('resubscribe aborted');
      failBeforeResubscribe = false;

      // Plain anonymous subscribe with beforeResubscribe synthesizes an unscoped resubscribeFactory.
      let plainHookCalled = false;
      const plainSubReply = await anonymousDwn.recordsSubscribe(
        aliceDid.uri,
        {
          beforeResubscribe : (): void => { plainHookCalled = true; },
          filter            : { module: moduleDef.module },
        },
        (): void => {},
      );
      const plainFactory = subSpy.lastCall.args[0].subscription?.resubscribeFactory;
      expect(plainFactory).toBeDefined();
      const plainResumed = await plainFactory!(makeCursor('p1'));
      expect(plainHookCalled).toBe(true);
      expect((plainResumed.descriptor as { publicAudience?: true }).publicAudience).toBeUndefined();
      await plainSubReply.subscription!.close();
      subSpy.restore();

      await writeRecord({
        data            : textEncoder.encode('editor-delta-3-live'),
        dataFormat      : 'application/octet-stream',
        module          : moduleDef.module,
        modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/editor',
        parentContextId : ctx.rootContextId,
        schema          : moduleDef.types.delta.schema,
      }, { author: editorDid.uri });
      await pollUntil(async () => {
        expect(liveEvents.some((msg): boolean => msg.type === 'event')).toBe(true);
      });

      // Withdraw page -> subscription emits RecordsSubscribeDeliveryAuthorizationFailed & subsequent query returns 404.
      await Time.minimalSleep();
      await writeRecord({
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
      });
      await pollUntil(async () => {
        expect(liveEvents.some((msg): boolean =>
          msg.type === 'error' && msg.error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
        )).toBe(true);
      });
      await subReply.subscription!.close();

      const afterWithdraw = await anonymousDwn.recordsQuery(aliceDid.uri, { filter: deltaFilter, publicAudienceContext: ctx });
      expect(afterWithdraw.status.code).toBe(404);
      await expect(anonymousDwn.recordsQuery(carolDid.uri, { filter: deltaFilter, publicAudienceContext: ctx }))
        .rejects.toThrow('does not match verified tenant');
    });

    it('keeps a fresh replica private while only retained initial ancestry is present, then serves once live publication arrives', async () => {
      const moduleDef = createNotebookModule(`https://example.com/replica-ancestry/${crypto.randomUUID()}`);
      await installModule(aliceDid.uri, moduleDef);

      const initialPage = await writeRecord({
        data       : textEncoder.encode(JSON.stringify({ title: 'Replica Page' })),
        dataFormat : 'application/json',
        module     : moduleDef.module,
        modulePath : 'standalonePage',
        schema     : moduleDef.types.standalonePage.schema,
      });
      const blockWrite = await writeRecord({
        data            : textEncoder.encode('replica-block'),
        dataFormat      : 'text/plain',
        module          : moduleDef.module,
        modulePath      : 'standalonePage/standaloneBlock',
        parentContextId : initialPage.contextId,
        schema          : moduleDef.types.standaloneBlock.schema,
      });
      await Time.minimalSleep();
      const publishedPage = await writeRecord({
        dataCid     : initialPage.descriptor.dataCid,
        dataFormat  : initialPage.descriptor.dataFormat,
        dataSize    : initialPage.descriptor.dataSize,
        dateCreated : initialPage.descriptor.dateCreated,
        encryption  : initialPage.encryption,
        module      : moduleDef.module,
        modulePath  : 'standalonePage',
        published   : true,
        recordId    : initialPage.recordId,
        schema      : moduleDef.types.standalonePage.schema,
      });

      const { reply: modQuery } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        messageParams : { filter: { module: moduleDef.module } },
        messageType   : DwnInterface.ModulesQuery,
        target        : aliceDid.uri,
      });
      const readBytes = async (recordId: string): Promise<Uint8Array> => {
        const { reply } = await harness.agent.dwn.processRequest({
          author        : aliceDid.uri,
          messageParams : { filter: { recordId } },
          messageType   : DwnInterface.RecordsRead,
          target        : aliceDid.uri,
        });
        return DataStream.toBytes(reply.entry!.data!);
      };
      const pageCiphertext = await readBytes(publishedPage.recordId);
      const blockCiphertext = await readBytes(blockWrite.recordId);

      const verifiedCtx = await verifyPublishedPublicAudienceRoot({
        allowedMemberPaths : ['standalonePage/standaloneBlock'],
        didResolver        : harness.agent.did,
        expectedModule     : moduleDef.module,
        expectedRecordId   : publishedPage.recordId,
        expectedRootPath   : 'standalonePage',
        initialWrite       : initialPage,
        recordsWrite       : publishedPage,
        tenantDid          : aliceDid.uri,
      });

      // Reset DWN to fresh replica with module + dataless initial private ancestry + child block only.
      await harness.dwnDataStore.clear();
      await harness.dwnMessageStore.clear();
      await harness.dwnResumableTaskStore.clear();

      expect((await harness.agent.dwn.node.applyReplicatedMessage(aliceDid.uri, modQuery.entries![0])).kind).toBe('Applied');
      const ancestryRes = await harness.agent.dwn.node.applyReplicatedMessage(aliceDid.uri, initialPage);
      expect(ancestryRes).toMatchObject({ ancestryOnly: true, kind: 'Applied' });
      expect((await harness.agent.dwn.node.applyReplicatedMessage(
        aliceDid.uri, blockWrite, { dataStream: DataStream.fromBytes(blockCiphertext) },
      )).kind).toBe('Applied');

      // Pre-publish: both page read and scoped child query MUST return 404.
      expect((await anonymousDwn.recordsRead(aliceDid.uri, { filter: { recordId: publishedPage.recordId } })).status.code).toBe(404);
      const blockFilter = { module: moduleDef.module, modulePath: 'standalonePage/standaloneBlock', parentId: publishedPage.recordId };
      const preQuery = await anonymousDwn.recordsQuery(aliceDid.uri, {
        filter: blockFilter, publicAudienceContext: verifiedCtx,
      });
      expect(preQuery.status.code).toBe(404);

      // Replicate live published page + ciphertext -> immediately public!
      expect((await harness.agent.dwn.node.applyReplicatedMessage(
        aliceDid.uri, publishedPage, { dataStream: DataStream.fromBytes(pageCiphertext) },
      )).kind).toBe('Applied');

      const postPage = await anonymousDwn.recordsRead(aliceDid.uri, { filter: { recordId: publishedPage.recordId } });
      expect(postPage.status.code).toBe(200);
      await postPage.entry!.data!.cancel();
      const postQuery = await anonymousDwn.recordsQuery(aliceDid.uri, {
        filter: blockFilter, publicAudienceContext: verifiedCtx,
      });
      expect(postQuery.status.code).toBe(200);
      expect(postQuery.entries).toHaveLength(1);
    });

    it('readPublishedPublicAudienceRoot() verifies initial and updated roots in a single pass and cancels streams on error', async () => {
      const moduleDef = createNotebookModule(`https://example.com/single-pass-root/${crypto.randomUUID()}`);
      const setup = await createPublishedFixture(moduleDef);

      // 1. Updated published root via AnonymousDwnApi.readPublishedPublicAudienceRoot: verifies + decrypts page cleanly.
      const updatedReply = await anonymousDwn.readPublishedPublicAudienceRoot(aliceDid.uri, {
        moduleDefinition : moduleDef,
        recordId         : setup.publishedPageWrite.recordId,
      });
      expect(updatedReply.status.code).toBe(200);
      expect(updatedReply.context!.keyId).toBe(setup.publishedPageWrite.encryption!.publicAudience!.keyId);
      expect(updatedReply.context!.allowedMemberPaths).toEqual(['notebook/page/delta', 'notebook/page/attachment']);
      expect(updatedReply.initialWrite?.recordId).toBe(setup.initialPageWrite.recordId);
      const pagePlain = await DataStream.toBytes(await Records.decryptPublic(updatedReply.recordsWrite!, updatedReply.data!));
      expect(JSON.parse(textDecoder.decode(pagePlain))).toEqual({ title: 'Page A' });

      // Prove single-pass client verification: RecordsWrite.parse runs ONCE per message (2 for updated root, 1 for initial root).
      const updatedReadMsg = await RecordsRead.create({ filter: { recordId: setup.publishedPageWrite.recordId } });
      const parseSpy = sinon.spy(RecordsWrite, 'parse');
      try {
        const directUpdated = await verifyPublishedPublicAudienceRootReadReply({
          didResolver      : harness.agent.did,
          message          : updatedReadMsg.message,
          moduleDefinition : moduleDef,
          reply            : {
            entry: {
              data         : DataStream.fromBytes(new Uint8Array(0)),
              initialWrite : setup.initialPageWrite,
              recordsWrite : setup.publishedPageWrite,
            },
            status: { code: 200, detail: 'OK' },
          },
          targetDid: aliceDid.uri,
        });
        expect(directUpdated!.rootRecordId).toBe(setup.publishedPageWrite.recordId);
        expect(parseSpy.callCount).toBe(2);
      } finally {
        parseSpy.restore();
      }

      // 2. Initial published root: RecordsWrite.parse runs ONLY ONCE on client verification.
      const initPublished = await writeRecord({
        data       : textEncoder.encode(JSON.stringify({ title: 'Initial Single Pass' })),
        dataFormat : 'application/json',
        module     : moduleDef.module,
        modulePath : 'standalonePage',
        published  : true,
        schema     : moduleDef.types.standalonePage.schema,
      });
      const initReply = await anonymousDwn.readPublishedPublicAudienceRoot(aliceDid.uri, {
        moduleDefinition : moduleDef,
        recordId         : initPublished.recordId,
      });
      expect(initReply.status.code).toBe(200);
      expect(initReply.initialWrite).toBeUndefined();
      expect(initReply.context!.rootRecordId).toBe(initPublished.recordId);
      await initReply.data!.cancel();

      const initReadMsg = await RecordsRead.create({ filter: { recordId: initPublished.recordId } });
      const initParseSpy = sinon.spy(RecordsWrite, 'parse');
      try {
        const directInit = await verifyPublishedPublicAudienceRootReadReply({
          didResolver      : harness.agent.did,
          message          : initReadMsg.message,
          moduleDefinition : moduleDef,
          reply            : {
            entry: {
              data         : DataStream.fromBytes(new Uint8Array(0)),
              recordsWrite : initPublished,
            },
            status: { code: 200, detail: 'OK' },
          },
          targetDid: aliceDid.uri,
        });
        expect(directInit!.rootRecordId).toBe(initPublished.recordId);
        expect(initParseSpy.callCount).toBe(1);
      } finally {
        initParseSpy.restore();
      }

      // 3. Non-200 status (401 private / 404 missing) returns { status } without throwing.
      const privateReply = await anonymousDwn.readPublishedPublicAudienceRoot(aliceDid.uri, {
        moduleDefinition : moduleDef,
        recordId         : setup.notebookWrite.recordId,
      });
      expect(privateReply.status.code).toBe(401);
      expect(privateReply.context).toBeUndefined();

      const missingReply = await anonymousDwn.readPublishedPublicAudienceRoot(aliceDid.uri, {
        moduleDefinition : moduleDef,
        recordId         : 'non-existent-record-id',
      });
      expect(missingReply.status.code).toBe(404);
      expect(missingReply.context).toBeUndefined();

      // 4. Published record whose module ruleSet lacks $publicAudience cancels entry.data and rejects.
      const withoutPublicAudienceDef: ModuleDefinition = {
        ...moduleDef,
        structure: {
          ...moduleDef.structure,
          standalonePage: {
            $publishable    : true,
            standaloneBlock : { $immutable: true },
          },
        },
      };
      await expect(anonymousDwn.readPublishedPublicAudienceRoot(aliceDid.uri, {
        moduleDefinition : withoutPublicAudienceDef,
        recordId         : initPublished.recordId,
      })).rejects.toThrow('does not declare $publishable and $publicAudience');

      // Direct verification helper test confirming entry.data stream is cancelled on both non-$publicAudience and forged unpublished 200 replies.
      let nonPublicAudienceCancelled = false;
      await expect(verifyPublishedPublicAudienceRootReadReply({
        didResolver      : harness.agent.did,
        message          : initReadMsg.message,
        moduleDefinition : withoutPublicAudienceDef,
        reply            : {
          entry: {
            data         : new ReadableStream({ cancel(): void { nonPublicAudienceCancelled = true; } }),
            recordsWrite : initPublished,
          },
          status: { code: 200, detail: 'OK' },
        },
        targetDid: aliceDid.uri,
      })).rejects.toThrow('does not declare $publishable and $publicAudience');
      expect(nonPublicAudienceCancelled).toBe(true);

      let forgedUnpublishedCancelled = false;
      const notebookReadMsg = await RecordsRead.create({ filter: { recordId: setup.notebookWrite.recordId } });
      await expect(verifyPublishedPublicAudienceRootReadReply({
        didResolver      : harness.agent.did,
        message          : notebookReadMsg.message,
        moduleDefinition : moduleDef,
        reply            : {
          entry: {
            data         : new ReadableStream({ cancel(): void { forgedUnpublishedCancelled = true; } }),
            recordsWrite : setup.notebookWrite,
          },
          status: { code: 200, detail: 'OK' },
        },
        targetDid: aliceDid.uri,
      })).rejects.toThrow('without a valid disclosedAudienceKey');
      expect(forgedUnpublishedCancelled).toBe(true);
    });
  });
});
