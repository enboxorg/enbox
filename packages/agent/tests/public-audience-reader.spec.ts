import type { BearerDid } from '@enbox/dids';
import type {
  DataEncodedRecordsWriteMessage,
  ModuleDefinition,
  ProgressToken,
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
  DwnErrorCode,
  Encoder,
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
import { waitFor } from './utils/wait-for.js';
import {
  assertPublicAudienceRequestMatchesContext,
  createVerifiedPublicAudienceSubscriptionHandler,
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
          delta           : { $immutable: true, $squash: true, $actions: [{ role: 'notebook/editor', can: ['read', 'create'] }] },
          attachment      : { $immutable: true, $actions: [{ role: 'notebook/editor', can: ['read', 'create'] }] },
          privateNote     : { $actions: [{ role: 'notebook/editor', can: ['read', 'create'] }] },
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
    harness = await PlatformAgentTestHarness.setup({ agentClass: TestAgent, agentStores: 'dwn', testDataLocation });
    await harness.createAgentDid();

    const makeId = async (name: string): Promise<BearerDid> =>
      (await harness.createIdentity({ name, testDwnUrls: [inProcessEndpoint] })).did;
    aliceDid = await makeId('Alice');
    editorDid = await makeId('Editor');
    delegateDid = await makeId('Delegate');
    carolDid = await makeId('Carol');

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
    opts?: { author?: string; granteeDid?: string },
  ): Promise<RecordsWriteMessage> {
    const { message, reply } = await harness.agent.dwn.processRequest({
      author        : opts?.author ?? aliceDid.uri,
      granteeDid    : opts?.granteeDid,
      messageParams : messageParams as any,
      messageType   : DwnInterface.RecordsWrite,
      target        : aliceDid.uri,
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
    const { reply: modReply } = await harness.agent.dwn.processRequest({
      author: aliceDid.uri, target: aliceDid.uri, messageType: DwnInterface.ModulesConfigure, messageParams: { definition: moduleDef },
    });
    expect(modReply.status.code).toBe(202);

    const notebookWrite = await writeRecord({
      data       : textEncoder.encode(JSON.stringify({ name: 'Team Notebook' })), dataFormat : 'application/json',
      module     : moduleDef.module, modulePath : 'notebook', schema     : moduleDef.types.notebook.schema,
    });
    await writeRecord({
      data            : textEncoder.encode(JSON.stringify({ name: 'Editor' })), dataFormat      : 'application/json',
      module          : moduleDef.module, modulePath      : 'notebook/editor', parentContextId : notebookWrite.contextId,
      recipient       : editorDid.uri, schema          : moduleDef.types.editor.schema,
    });

    const createPage = (title: string): Promise<RecordsWriteMessage> => writeRecord({
      data            : textEncoder.encode(JSON.stringify({ title })), dataFormat      : 'application/json',
      module          : moduleDef.module, modulePath      : 'notebook/page', parentContextId : notebookWrite.contextId,
      schema          : moduleDef.types.page.schema,
    });
    const initialPageWrite = await createPage('Page A');
    const pageBWrite = await createPage('Page B');

    const writeChild = (
      author: string, parentContextId: string, child: 'delta' | 'attachment', bytes: Uint8Array, moduleRole?: string,
    ): Promise<RecordsWriteMessage> => writeRecord({
      data       : bytes, dataFormat : 'application/octet-stream', module     : moduleDef.module,
      modulePath : `notebook/page/${child}`, moduleRole, parentContextId, schema     : moduleDef.types[child].schema,
    }, { author });

    const delta1Write = await writeChild(aliceDid.uri, initialPageWrite.contextId, 'delta', textEncoder.encode('owner-delta-1'));
    const delta2Write = await writeChild(editorDid.uri, initialPageWrite.contextId, 'delta', textEncoder.encode('editor-delta-2'), 'notebook/editor');
    const attachmentBytes = textEncoder.encode('binary-attachment-payload');
    const attachmentWrite = await writeChild(aliceDid.uri, initialPageWrite.contextId, 'attachment', attachmentBytes);
    const otherPageDeltaWrite = await writeChild(aliceDid.uri, pageBWrite.contextId, 'delta', textEncoder.encode('page-b-secret'));

    await Time.minimalSleep();
    const publishedPageWrite = await writeRecord({
      dataCid         : initialPageWrite.descriptor.dataCid, dataFormat      : initialPageWrite.descriptor.dataFormat,
      dataSize        : initialPageWrite.descriptor.dataSize, dateCreated     : initialPageWrite.descriptor.dateCreated,
      encryption      : initialPageWrite.encryption, module          : moduleDef.module, modulePath      : 'notebook/page',
      parentContextId : notebookWrite.contextId, published       : true, recordId        : initialPageWrite.recordId,
      schema          : moduleDef.types.page.schema,
    });

    return {
      attachmentBytes, attachmentWrite, delta1Write, delta2Write,
      initialPageWrite, notebookWrite, otherPageDeltaWrite, publishedPageWrite,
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
        author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsRead,
        messageParams : { filter: { recordId: setup.delta2Write.recordId } },
      });
      const plain = await DataStream.toBytes(await Records.decryptWithPublicAudience(
        readDelta.entry!.recordsWrite, readDelta.entry!.data!, ctx.audiencePrivateKeyBytes,
      ));
      expect(textDecoder.decode(plain)).toBe('editor-delta-2');

      // Delegate with read + write grants creates an immediately published standalonePage (initial write).
      await grantAndDeliverKey(delegateDid.uri, { interface: 'Records', method: 'Read', module: moduleDef.module }, moduleDef);
      const writeGrant = await grantAndDeliverKey(delegateDid.uri, { interface: 'Records', method: 'Write', module: moduleDef.module }, moduleDef);
      const delegatePublished = await writeRecord({
        data              : textEncoder.encode(JSON.stringify({ title: 'Delegate Page' })), dataFormat        : 'application/json',
        module            : moduleDef.module, modulePath        : 'standalonePage', permissionGrantId : writeGrant.recordId,
        published         : true, schema            : moduleDef.types.standalonePage.schema,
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

      const initPublished = await writeRecord({
        data       : textEncoder.encode(JSON.stringify({ title: 'Init Pub' })), dataFormat : 'application/json',
        module     : moduleDef.module, modulePath : 'standalonePage', published  : true, schema     : moduleDef.types.standalonePage.schema,
      });

      const aliceEnc = await getEncryptionKeyInfo(harness.agent, aliceDid.uri);
      const swappedBundle = await createPublicAudienceBundle({
        module           : moduleDef.module,
        rootContextId    : setup.publishedPageWrite.contextId,
        rootPath         : 'notebook/page',
        sealingPublicKey : aliceEnc.publicKeyJwk,
      });
      const swappedUpdate = await RecordsWrite.createFrom({
        encryption: {
          ...setup.publishedPageWrite.encryption!,
          disclosedAudienceKey : Encoder.bytesToBase64Url(swappedBundle.privateKeyBytes),
          publicAudience       : swappedBundle.bundle,
        },
        published           : true,
        recordsWriteMessage : setup.initialPageWrite,
        signer              : await signerForDid(aliceDid),
      });

      const prohibitedGrant = await grantAndDeliverKey(
        delegateDid.uri,
        { interface: 'Records', method: 'Write', module: moduleDef.module },
        moduleDef,
        { publication: PermissionConditionPublication.Prohibited },
      );
      const forgedDelegatePub = await RecordsWrite.createFrom({
        delegatedGrant      : prohibitedGrant,
        encryption          : setup.publishedPageWrite.encryption!,
        published           : true,
        recordsWriteMessage : setup.initialPageWrite,
        signer              : await signerForDid(delegateDid),
      });

      const cases: [Partial<Parameters<typeof verifyPublishedPublicAudienceRoot>[0]>, string][] = [
        [{ expectedRootPath: 'standalonePage', initialWrite: setup.initialPageWrite, recordsWrite: setup.publishedPageWrite }, 'invalid contextId'],
        [{ recordsWrite: setup.initialPageWrite }, 'not published with a disclosedAudienceKey'],
        [{ recordsWrite: setup.publishedPageWrite }, 'requires its initialWrite'],
        [{ initialWrite: setup.publishedPageWrite, recordsWrite: setup.publishedPageWrite }, 'not an initial write'],
        [{ expectedRecordId: initPublished.recordId, expectedRootPath: 'standalonePage', initialWrite: initPublished, recordsWrite: initPublished }, 'must not attach an initialWrite'],
        [{ initialWrite: setup.initialPageWrite, recordsWrite: swappedUpdate.message }, 'encryption.publicAudience is an immutable property'],
        [{ initialWrite: setup.initialPageWrite, recordsWrite: forgedDelegatePub.message }, 'publication condition'],
      ];
      for (const [override, expectedError] of cases) {
        await expect(verifyPublishedPublicAudienceRoot({ ...base, ...override } as any)).rejects.toThrow(expectedError);
      }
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
      const unscopedQuery = await RecordsQuery.create({ filter: deltaFilter });

      // Scope binding checks: unsigned publicAudience: true, tenant match, listed child path, contextId binding.
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, unscopedQuery.message, ctx)).toThrow('publicAudience: true');
      expect(() => assertPublicAudienceRequestMatchesContext(carolDid.uri, scopedQuery.message, ctx)).toThrow('does not match verified tenant');
      const unlistedQuery = await RecordsQuery.create({
        filter: { module: moduleDef.module, modulePath: 'notebook/page/privateNote', parentId: ctx.rootRecordId }, publicAudience: true,
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, unlistedQuery.message, ctx)).toThrow('outside verified page scope');
      const badContextQuery = await RecordsQuery.create({
        filter: { ...deltaFilter, contextId: `wrongctx/${ctx.rootRecordId}` }, publicAudience: true,
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, badContextQuery.message, ctx)).toThrow('does not match verified context');
      const validContextRead = await RecordsRead.create({
        filter         : { ...deltaFilter, contextId: `${ctx.rootContextId}/${setup.delta1Write.recordId}`, recordId: setup.delta1Write.recordId },
        publicAudience : true,
      });
      expect(() => assertPublicAudienceRequestMatchesContext(aliceDid.uri, validContextRead.message, ctx)).not.toThrow();

      // Scoped response requires context; valid count passes; cross-page & wrong-wrap writes rejected; unscoped still requires published.
      await expect(verifyRemoteDwnResponse({
        didResolver: harness.agent.did, message: scopedQuery.message, reply: { status: { code: 200, detail: 'OK' }, entries: [] }, targetDid: aliceDid.uri,
      })).rejects.toThrow('requires a verified publicAudienceContext');
      await verifyRemoteDwnResponse({
        didResolver           : harness.agent.did, message               : scopedCount.message, publicAudienceContext : ctx,
        reply                 : { count: 2, status: { code: 200, detail: 'OK' } }, targetDid             : aliceDid.uri,
      });
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did, message               : scopedQuery.message, publicAudienceContext : ctx,
        reply                 : { entries: [setup.otherPageDeltaWrite], status: { code: 200, detail: 'OK' } }, targetDid             : aliceDid.uri,
      })).rejects.toThrow('does not match');

      const aliceSigner = await signerForDid(aliceDid);
      const fakePageBWrap = await RecordsWrite.create({
        data            : textEncoder.encode('wrong-wrap'), dataFormat      : 'application/octet-stream',
        encryption      : setup.otherPageDeltaWrite.encryption!, module          : moduleDef.module,
        modulePath      : 'notebook/page/delta', parentContextId : ctx.rootContextId,
        schema          : moduleDef.types.delta.schema, signer          : aliceSigner,
      });
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did, message               : scopedQuery.message, publicAudienceContext : ctx,
        reply                 : { entries: [fakePageBWrap.message], status: { code: 200, detail: 'OK' } }, targetDid             : aliceDid.uri,
      })).rejects.toThrow('does not match verified publicAudience scope');
      await expect(verifyRemoteDwnResponse({
        didResolver : harness.agent.did, message     : unscopedQuery.message,
        reply       : { entries: [setup.delta1Write], status: { code: 200, detail: 'OK' } }, targetDid   : aliceDid.uri,
      })).rejects.toThrow('unpublished RecordsWrite');

      // Scoped RecordsDelete 404 accepts matching member & rejects cross-page delete.
      const deleteDelta1 = await RecordsDelete.create({ recordId: setup.delta1Write.recordId, signer: aliceSigner });
      const scopedReadDelta1 = await RecordsRead.create({ filter: { ...deltaFilter, recordId: setup.delta1Write.recordId }, publicAudience: true });
      await verifyRemoteDwnResponse({
        didResolver           : harness.agent.did, message               : scopedReadDelta1.message, publicAudienceContext : ctx,
        reply                 : { entry: { initialWrite: setup.delta1Write, recordsDelete: deleteDelta1.message }, status: { code: 404, detail: 'Not Found' } },
        targetDid             : aliceDid.uri,
      });
      const deleteFake = await RecordsDelete.create({ recordId: fakePageBWrap.message.recordId, signer: aliceSigner });
      const scopedReadFake = await RecordsRead.create({ filter: { ...deltaFilter, recordId: fakePageBWrap.message.recordId }, publicAudience: true });
      await expect(verifyRemoteDwnResponse({
        didResolver           : harness.agent.did, message               : scopedReadFake.message, publicAudienceContext : ctx,
        reply                 : { entry: { initialWrite: fakePageBWrap.message, recordsDelete: deleteFake.message }, status: { code: 404, detail: 'Not Found' } },
        targetDid             : aliceDid.uri,
      })).rejects.toThrow('initialWrite does not match verified publicAudience scope');

      // Live subscription handler: forwards verified write/delete, terminates & fences on forged frame or missing initialWrite.
      const received: DwnSubscriptionMessage[] = [];
      const wrapped = createVerifiedPublicAudienceSubscriptionHandler({
        didResolver           : harness.agent.did, handler               : (msg): void => { received.push(msg); },
        message               : scopedSub.message, publicAudienceContext : ctx, targetDid             : aliceDid.uri,
      });
      await wrapped({ cursor: makeCursor('1'), type: 'eose' });
      await wrapped({ cursor: makeCursor('2'), event: { message: setup.delta2Write }, type: 'event' });
      await wrapped({ cursor: makeCursor('3'), event: { initialWrite: setup.delta1Write, message: deleteDelta1.message }, type: 'event' });
      expect(received.map((m): string => m.type)).toEqual(['eose', 'event', 'event']);

      const forgedPromise = wrapped({ cursor: makeCursor('4'), event: { message: fakePageBWrap.message }, type: 'event' });
      const fencedPromise = wrapped({ cursor: makeCursor('5'), event: { message: setup.delta1Write }, type: 'event' });
      await expect(forgedPromise).rejects.toBeInstanceOf(SubscriptionHandlerTerminalError);
      await fencedPromise;
      expect(received).toHaveLength(4);
      expect(received[3]).toMatchObject({ type: 'error', error: { code: 'PublicAudienceVerificationFailed' } });

      const wrappedDeleteNoInit = createVerifiedPublicAudienceSubscriptionHandler({
        didResolver: harness.agent.did, handler: (): void => {}, message: scopedSub.message, publicAudienceContext: ctx, targetDid: aliceDid.uri,
      });
      await expect(wrappedDeleteNoInit({
        cursor: makeCursor('6'), event: { message: deleteDelta1.message }, type: 'event',
      })).rejects.toBeInstanceOf(SubscriptionHandlerTerminalError);

      // Consumer ordinary error propagates without terminating; consumer SubscriptionHandlerTerminalError terminates without synthetic error.
      const consumerReceived: DwnSubscriptionMessage[] = [];
      let callIndex = 0;
      const wrappedConsumer = createVerifiedPublicAudienceSubscriptionHandler({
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
        message: scopedSub.message, publicAudienceContext: ctx, targetDid: aliceDid.uri,
      });
      await expect(wrappedConsumer({ cursor: makeCursor('8'), event: { message: setup.delta1Write }, type: 'event' }))
        .rejects.toThrow('non-terminal consumer hiccup');
      const terminalPromise = wrappedConsumer({ cursor: makeCursor('9'), event: { message: setup.delta2Write }, type: 'event' });
      const fencedAfterTerminal = wrappedConsumer({ cursor: makeCursor('10'), event: { message: setup.delta1Write }, type: 'event' });
      await expect(terminalPromise).rejects.toBeInstanceOf(SubscriptionHandlerTerminalError);
      await fencedAfterTerminal;
      expect(consumerReceived).toHaveLength(2);
      expect(consumerReceived.every((m): boolean => m.type === 'event')).toBe(true);
    });
  });

  describe('AnonymousDwnApi scoped publicAudience operations', () => {
    it('reads published roots, routes scoped query/read/count/subscribe with beforeResubscribe, and handles withdrawal', async () => {
      const moduleDef = createNotebookModule(`https://example.com/reader-anon/${crypto.randomUUID()}`);
      const setup = await createPublishedFixture(moduleDef);
      expect(anonymousDwn.didResolver).toBe(harness.agent.did);

      // 1. Single-pass readPublishedPublicAudienceRoot(): updated root, initial root, non-200 status, and stream cancel on error.
      const rootReply = await anonymousDwn.readPublishedPublicAudienceRoot(aliceDid.uri, {
        moduleDefinition: moduleDef, recordId: setup.publishedPageWrite.recordId,
      });
      expect(rootReply.status.code).toBe(200);
      expect(rootReply.initialWrite?.recordId).toBe(setup.initialPageWrite.recordId);
      const ctx = rootReply.context!;
      expect(ctx.keyId).toBe(setup.publishedPageWrite.encryption!.publicAudience!.keyId);
      expect(ctx.allowedMemberPaths).toEqual(['notebook/page/delta', 'notebook/page/attachment']);
      const pagePlain = await DataStream.toBytes(await Records.decryptPublic(rootReply.recordsWrite!, rootReply.data!));
      expect(JSON.parse(textDecoder.decode(pagePlain))).toEqual({ title: 'Page A' });

      const initPublished = await writeRecord({
        data       : textEncoder.encode(JSON.stringify({ title: 'Initial Page' })), dataFormat : 'application/json',
        module     : moduleDef.module, modulePath : 'standalonePage', published  : true, schema     : moduleDef.types.standalonePage.schema,
      });
      const initReply = await anonymousDwn.readPublishedPublicAudienceRoot(aliceDid.uri, {
        moduleDefinition: moduleDef, recordId: initPublished.recordId,
      });
      expect(initReply.status.code).toBe(200);
      expect(initReply.initialWrite).toBeUndefined();
      await initReply.data!.cancel();

      expect((await anonymousDwn.readPublishedPublicAudienceRoot(aliceDid.uri, {
        moduleDefinition: moduleDef, recordId: setup.notebookWrite.recordId,
      })).status.code).toBe(401);
      expect((await anonymousDwn.readPublishedPublicAudienceRoot(aliceDid.uri, {
        moduleDefinition: moduleDef, recordId: 'non-existent-record-id',
      })).status.code).toBe(404);

      const withoutPublicAudienceDef: ModuleDefinition = {
        ...moduleDef,
        structure: { ...moduleDef.structure, standalonePage: { $publishable: true, standaloneBlock: { $immutable: true } } },
      };
      let cancelledOnError = false;
      const cancelCheckRpc: EnboxRpc = {
        ...inProcessRpc,
        sendDwnRequest: async (): Promise<any> => ({
          entry  : { data: new ReadableStream({ cancel(): void { cancelledOnError = true; } }), recordsWrite: initPublished },
          status : { code: 200, detail: 'OK' },
        }),
      };
      const cancelCheckAnon = new AnonymousDwnApi({ didResolver: harness.agent.did, rpcClient: cancelCheckRpc });
      await expect(cancelCheckAnon.readPublishedPublicAudienceRoot(aliceDid.uri, {
        moduleDefinition: withoutPublicAudienceDef, recordId: initPublished.recordId,
      })).rejects.toThrow('does not declare $publishable and $publicAudience');
      expect(cancelledOnError).toBe(true);

      // 2. Without publicAudienceContext, requests stay unscoped; with context, count/query/read/subscribe work & decrypt.
      const deltaFilter = { module: moduleDef.module, modulePath: 'notebook/page/delta', parentId: ctx.rootRecordId };
      expect((await anonymousDwn.recordsQuery(aliceDid.uri, { filter: deltaFilter })).entries).toHaveLength(0);
      expect((await anonymousDwn.recordsRead(aliceDid.uri, {
        filter: { module: moduleDef.module, modulePath: 'notebook/page/attachment', parentId: ctx.rootRecordId, recordId: setup.attachmentWrite.recordId },
      })).status.code).toBe(401);

      expect((await anonymousDwn.recordsCount(aliceDid.uri, { filter: deltaFilter, publicAudienceContext: ctx })).count).toBe(2);
      const queryReply = await anonymousDwn.recordsQuery(aliceDid.uri, { filter: deltaFilter, publicAudienceContext: ctx });
      const texts = await Promise.all(queryReply.entries!.map(async (entry): Promise<string> => {
        const cipher = DataStream.fromBytes(Encoder.base64UrlToBytes(entry.encodedData!));
        return textDecoder.decode(await DataStream.toBytes(await Records.decryptWithPublicAudience(entry, cipher, ctx.audiencePrivateKeyBytes)));
      }));
      expect(texts.sort()).toEqual(['editor-delta-2', 'owner-delta-1']);

      const readReply = await anonymousDwn.recordsRead(aliceDid.uri, {
        filter                : { module: moduleDef.module, modulePath: 'notebook/page/attachment', parentId: ctx.rootRecordId, recordId: setup.attachmentWrite.recordId },
        publicAudienceContext : ctx,
      });
      expect(await DataStream.toBytes(
        await Records.decryptWithPublicAudience(readReply.entry!.recordsWrite, readReply.entry!.data!, ctx.audiencePrivateKeyBytes),
      )).toEqual(setup.attachmentBytes);

      // 3. Scoped subscribe synthesizes resubscribeFactory invoking beforeResubscribe, delivers live events, and stops on withdrawal.
      let capturedResubscribeFactory: ((cursor?: ProgressToken) => Promise<any>) | undefined;
      const capturingRpc: EnboxRpc = {
        ...inProcessRpc,
        sendDwnRequest: async (req): Promise<any> => {
          capturedResubscribeFactory = req.subscription?.resubscribeFactory;
          return inProcessRpc.sendDwnRequest(req);
        },
      };
      const subAnon = new AnonymousDwnApi({ didResolver: harness.agent.did, rpcClient: capturingRpc });
      const liveEvents: DwnSubscriptionMessage[] = [];
      let shouldAbortResubscribe = false;
      const seenCursors: (ProgressToken | undefined)[] = [];
      const subReply = await subAnon.recordsSubscribe(
        aliceDid.uri,
        {
          beforeResubscribe: (cursor?: ProgressToken): void => {
            seenCursors.push(cursor);
            if (shouldAbortResubscribe) {
              throw new Error('resubscribe aborted');
            }
          },
          filter                : deltaFilter,
          pagination            : { limit: 5 },
          publicAudienceContext : ctx,
        },
        (msg): void => { liveEvents.push(msg); },
      );
      expect(subReply.status.code).toBe(200);
      expect((await capturedResubscribeFactory!(undefined)).descriptor).toMatchObject({ pagination: { limit: 5 }, publicAudience: true });
      const resumed = await capturedResubscribeFactory!(makeCursor('c1'));
      expect(resumed.descriptor).toMatchObject({ cursor: makeCursor('c1'), publicAudience: true });
      expect((resumed.descriptor as { pagination?: unknown }).pagination).toBeUndefined();
      expect(seenCursors).toEqual([undefined, makeCursor('c1')]);
      shouldAbortResubscribe = true;
      await expect(capturedResubscribeFactory!(makeCursor('c2'))).rejects.toThrow('resubscribe aborted');

      await writeRecord({
        data            : textEncoder.encode('editor-delta-3-live'), dataFormat      : 'application/octet-stream',
        module          : moduleDef.module, modulePath      : 'notebook/page/delta', moduleRole      : 'notebook/editor',
        parentContextId : ctx.rootContextId, schema          : moduleDef.types.delta.schema,
      }, { author: editorDid.uri });
      await waitFor((): boolean => liveEvents.some((msg): boolean => msg.type === 'event'), { timeoutMs: 4_000 });

      await Time.minimalSleep();
      await writeRecord({
        dataCid         : setup.publishedPageWrite.descriptor.dataCid, dataFormat      : setup.publishedPageWrite.descriptor.dataFormat,
        dataSize        : setup.publishedPageWrite.descriptor.dataSize, dateCreated     : setup.publishedPageWrite.descriptor.dateCreated,
        datePublished   : setup.publishedPageWrite.descriptor.datePublished, encryption      : setup.publishedPageWrite.encryption,
        module          : moduleDef.module, modulePath      : 'notebook/page', parentContextId : setup.notebookWrite.contextId,
        published       : false, recordId        : setup.publishedPageWrite.recordId, schema          : moduleDef.types.page.schema,
      });
      await waitFor(
        (): boolean => liveEvents.some((msg): boolean =>
          msg.type === 'error' && msg.error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed),
        { timeoutMs: 4_000 },
      );
      await subReply.subscription!.close();
      expect((await anonymousDwn.recordsQuery(aliceDid.uri, { filter: deltaFilter, publicAudienceContext: ctx })).status.code).toBe(404);
      await expect(anonymousDwn.recordsQuery(carolDid.uri, { filter: deltaFilter, publicAudienceContext: ctx }))
        .rejects.toThrow('does not match verified tenant');
    });
  });
});
