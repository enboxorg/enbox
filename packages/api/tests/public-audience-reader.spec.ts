import type { DwnSubscriptionMessage } from '@enbox/dwn-clients';
import type { PublicAudienceSubscriptionEvent } from '../src/public-audience-view.js';
import type { BearerDid, DidResolver } from '@enbox/dids';
import type { MessageSigner, ModuleDefinition, ProgressToken, RecordsReadReply, RecordsSubscribeReply, RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { rmSync } from 'node:fs';
import { AnonymousDwnApi, createGrantKeyRecordsForGrants, DwnInterface, EnboxUserAgent, getEncryptionKeyInfo } from '@enbox/agent';
import { createJsonRpcSuccessResponse, EnboxRpcClient, parseHttpDwnRpcRequestBody, WebSocketDwnRpcClient } from '@enbox/dwn-clients';
import {
  DataStream,
  DateSort,
  DwnErrorCode,
  ENCRYPTION_CONTROL_AUDIENCE_PATH,
  Message,
  PermissionConditionPublication,
  RecordsDelete,
  Time,
} from '@enbox/dwn-sdk-js';

import { defineModule } from '../src/define-module.js';
import { DwnReaderApi } from '../src/dwn-reader-api.js';
import { Enbox } from '../src/enbox.js';
import { recordCodecs } from '../src/record-codec.js';
import { testDwnUrl } from './utils/test-config.js';
import { PublicAudienceAccessLostError, PublicAudienceView } from '../src/public-audience-view.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const makeCursor = (position: string): ProgressToken => ({ epoch: 'e1', position, streamId: 's1' });

async function signerForDid(did: BearerDid): Promise<MessageSigner> {
  const vm = did.document.verificationMethod![0];
  const signer = await did.getSigner({ methodId: vm.id });
  return {
    algorithm : signer.algorithm,
    keyId     : vm.id.startsWith('#') ? `${did.uri}${vm.id}` : vm.id,
    sign      : async (data: Uint8Array): Promise<Uint8Array> => signer.sign({ data }),
  };
}

async function pollUntil(check: () => void | Promise<void>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await check();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
  throw lastError;
}

function buildNotebookModule(uri: string): ReturnType<typeof defineModule> {
  return defineModule({
    definition: {
      module    : uri,
      published : true,
      types     : {
        notebook     : { dataFormats: ['application/json'], encryptionRequired: true, schema: `${uri}/notebook` },
        admin        : { dataFormats: ['application/json'], schema: `${uri}/admin` },
        editor       : { dataFormats: ['application/json'], schema: `${uri}/editor` },
        page         : { dataFormats: ['application/json'], encryptionRequired: true, schema: `${uri}/page` },
        delta        : { dataFormats: ['application/octet-stream'], encryptionRequired: true, schema: `${uri}/delta` },
        attachment   : { dataFormats: ['application/octet-stream'], encryptionRequired: true, schema: `${uri}/attachment` },
        privateNote  : { dataFormats: ['text/plain'], encryptionRequired: true, schema: `${uri}/privateNote` },
        livePresence : { dataFormats: ['application/json'], schema: `${uri}/livePresence` },
      },
      structure: {
        notebook: {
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
              $actions: [{ role: 'notebook/editor', can: ['read', 'create'] }],
            },
            livePresence: {
              $actions: [{ role: 'notebook/editor', can: ['read', 'create'] }],
            },
          },
        },
      },
    } as const,
    codecs: {
      admin        : recordCodecs.json<{ name: string }>(),
      attachment   : recordCodecs.bytes(),
      delta        : recordCodecs.bytes(),
      editor       : recordCodecs.json<{ name: string }>(),
      livePresence : recordCodecs.json<{ cursor: number }>(),
      notebook     : recordCodecs.json<{ name: string }>(),
      page         : recordCodecs.json<{ title: string }>(),
      privateNote  : recordCodecs.text(),
    },
  });
}

describe('Public audience ($publicAudience) end-to-end reader & PublicAudienceView in @enbox/api', () => {
  const testDataLocation = `__TESTDATA__/api-public-audience-reader-${crypto.randomUUID()}`;
  const isolatedWriterLocation = `__TESTDATA__/api-public-audience-isolated-${crypto.randomUUID()}`;
  let harness: PlatformAgentTestHarness;
  let aliceDid: BearerDid;
  let editorDid: BearerDid;
  let adminDid: BearerDid;
  let delegateDid: BearerDid;

  beforeAll(async () => {
    harness = await PlatformAgentTestHarness.setup({
      agentClass  : EnboxUserAgent,
      agentStores : 'dwn',
      testDataLocation,
    });
    await harness.createAgentDid();
    const createId = async (name: string): Promise<BearerDid> =>
      (await harness.createIdentity({ name, testDwnUrls: [testDwnUrl] })).did;
    aliceDid = await createId('Alice');
    editorDid = await createId('Editor');
    adminDid = await createId('Admin');
    delegateDid = await createId('Delegate');
  });

  afterEach(() => {
    sinon.restore();
  });

  afterAll(async () => {
    await WebSocketDwnRpcClient.closeAllConnections();
    await harness.closeStorage();
    rmSync(testDataLocation, { force: true, recursive: true });
    rmSync(isolatedWriterLocation, { force: true, recursive: true });
  });

  async function syncAudienceControlsToRemote(tenant: string, moduleUri: string): Promise<void> {
    const { reply: recQ } = await harness.agent.dwn.processRequest({
      author        : tenant,
      messageParams : { filter: { module: moduleUri, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH } },
      messageType   : DwnInterface.RecordsQuery,
      target        : tenant,
    });
    for (const entry of recQ.entries ?? []) {
      await pushMessage(tenant, entry);
    }
  }

  async function pushMessage(target: string, message: any): Promise<void> {
    const messageType = `${message.descriptor.interface}${message.descriptor.method}` as DwnInterface;
    const messageCid = await Message.getCid(message);
    const { reply } = await harness.agent.dwn.sendRequest({
      author: target,
      messageCid,
      messageType,
      target,
    });
    if (![200, 202, 204, 409].includes(reply.status.code)) {
      throw new Error(`pushMessage(${messageType}) failed: ${reply.status.code} ${reply.status.detail}`);
    }
  }

  async function writeAndPush(params: {
    author: string;
    data?: Uint8Array;
    dataCid?: string;
    dataFormat: string;
    dataSize?: number;
    dateCreated?: string;
    datePublished?: string;
    delegatedGrant?: any;
    encryption?: any;
    granteeDid?: string;
    module: string;
    modulePath: string;
    moduleRole?: string;
    parentContextId?: string;
    published?: boolean;
    recipient?: string;
    recordId?: string;
    schema?: string;
    squash?: boolean;
    target: string;
  }): Promise<RecordsWriteMessage> {
    const { message, reply } = await harness.agent.dwn.processRequest({
      author        : params.author,
      dataStream    : params.data === undefined ? undefined : new Blob([params.data]),
      granteeDid    : params.granteeDid,
      messageParams : {
        data            : params.data,
        dataCid         : params.dataCid,
        dataFormat      : params.dataFormat,
        dataSize        : params.dataSize,
        dateCreated     : params.dateCreated,
        datePublished   : params.datePublished,
        delegatedGrant  : params.delegatedGrant,
        encryption      : params.encryption,
        module          : params.module,
        modulePath      : params.modulePath,
        moduleRole      : params.moduleRole,
        parentContextId : params.parentContextId,
        published       : params.published,
        recipient       : params.recipient,
        recordId        : params.recordId,
        schema          : params.schema,
        squash          : params.squash,
      },
      messageType : DwnInterface.RecordsWrite,
      target      : params.target,
    });
    if (![202, 204].includes(reply.status.code)) {
      throw new Error(`writeAndPush(${params.modulePath}) local failed: ${reply.status.code} ${reply.status.detail}`);
    }
    if (message!.encryption !== undefined) {
      await syncAudienceControlsToRemote(params.target, params.module);
    }
    await pushMessage(params.target, message!);
    return message!;
  }

  it('executes the full Section 7 acceptance scenario over real HTTP JSON-RPC + WebSocket against a live DWN server', async () => {
    const NotebookModule = buildNotebookModule(`https://example.com/e2e-notebook/${crypto.randomUUID()}`);
    const def = NotebookModule.definition;

    // Configure module locally & on remote DWN server.
    const { message: modMsg, reply: modReply } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      messageParams : { definition: def },
      messageType   : DwnInterface.ModulesConfigure,
      target        : aliceDid.uri,
    });
    expect(modReply.status.code).toBe(202);
    const { reply: sendModReply } = await harness.agent.dwn.sendRequest({
      author        : aliceDid.uri,
      messageParams : { definition: modMsg!.descriptor.definition },
      messageType   : DwnInterface.ModulesConfigure,
      target        : aliceDid.uri,
    });
    expect([202, 409]).toContain(sendModReply.status.code);

    // Step 1: Create notebook, roles, two private pages A & B, deltas, >30KB attachment (lazy!), private sibling, realtime presence.
    const notebook = await writeAndPush({
      author     : aliceDid.uri, target     : aliceDid.uri, data       : textEncoder.encode(JSON.stringify({ name: 'Notesd' })),
      dataFormat : 'application/json', module     : def.module, modulePath : 'notebook', schema     : def.types.notebook.schema,
    });
    await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(JSON.stringify({ name: 'Admin' })),
      dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/admin',
      parentContextId : notebook.contextId, recipient       : adminDid.uri, schema          : def.types.admin.schema,
    });
    await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(JSON.stringify({ name: 'Editor' })),
      dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/editor',
      parentContextId : notebook.contextId, recipient       : editorDid.uri, schema          : def.types.editor.schema,
    });

    const pageA = await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(JSON.stringify({ title: 'Public Spec' })),
      dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/page',
      parentContextId : notebook.contextId, schema          : def.types.page.schema,
    });
    const pageB = await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(JSON.stringify({ title: 'Private Draft' })),
      dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/page',
      parentContextId : notebook.contextId, schema          : def.types.page.schema,
    });

    const deltaA1 = await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode('line-1:hello'),
      dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
      parentContextId : pageA.contextId, schema          : def.types.delta.schema,
    });
    const largeAttachmentBytes = new Uint8Array(36_000).map((_, idx): number => idx % 251);
    const attachmentA1 = await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : largeAttachmentBytes,
      dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/attachment',
      parentContextId : pageA.contextId, schema          : def.types.attachment.schema,
    });
    const privateSiblingA = await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode('unlisted-secret'),
      dataFormat      : 'text/plain', module          : def.module, modulePath      : 'notebook/page/privateNote',
      parentContextId : pageA.contextId, schema          : def.types.privateNote.schema,
    });
    await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(JSON.stringify({ cursor: 4 })),
      dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/page/livePresence',
      parentContextId : pageA.contextId, schema          : def.types.livePresence.schema,
    });
    await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode('page-b-delta'),
      dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
      parentContextId : pageB.contextId, schema          : def.types.delta.schema,
    });

    // Fresh anonymous reader over real HTTP JSON-RPC + WebSocket fails before publishing.
    const { dwn: anonDwn } = Enbox.anonymous();
    await expect(anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageA.recordId,
    })).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    expect((await anonDwn.records.read({ from: aliceDid.uri, filter: { recordId: deltaA1.recordId } })).status.code).toBe(401);

    // Step 2: Publish page A (1 metadata write; children & page B untouched).
    await Time.minimalSleep();
    const publishedPageA = await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri,
      dataCid         : pageA.descriptor.dataCid, dataFormat      : pageA.descriptor.dataFormat, dataSize        : pageA.descriptor.dataSize,
      dateCreated     : pageA.descriptor.dateCreated, encryption      : pageA.encryption,
      module          : def.module, modulePath      : 'notebook/page', parentContextId : notebook.contextId,
      published       : true, recordId        : pageA.recordId, schema          : def.types.page.schema,
    });

    // Open A via openPublicAudience (TypedModule) over real HTTP + WS.
    const view = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageA.recordId,
    });
    expect(await view.page.data.json()).toEqual({ title: 'Public Spec' });

    // Query initial delta, count, read large attachment directly AND lazily via query + record.data.bytes().
    const initialDeltas = await view.query('delta', { dateSort: DateSort.CreatedAscending });
    expect(initialDeltas.status.code).toBe(200);
    expect(initialDeltas.records).toHaveLength(1);
    expect(initialDeltas.records[0].dataCid).toBe(deltaA1.descriptor.dataCid);
    expect(await initialDeltas.records[0].data.text()).toBe('line-1:hello');
    expect((await view.count('delta')).count).toBe(1);

    const readAttachment = await view.read('attachment', attachmentA1.recordId);
    expect(readAttachment.status.code).toBe(200);
    expect(await readAttachment.record!.data.bytes()).toEqual(largeAttachmentBytes);

    // Lazy >30KB attachment fetch through query (not inlined!) exercises ReadOnlyRecord publicAudienceAccessor.readScopedRecord.
    const queriedAttachments = await view.query('attachment');
    expect(queriedAttachments.records).toHaveLength(1);
    expect(await queriedAttachments.records[0].data.bytes()).toEqual(largeAttachmentBytes);

    // Confirm B, unlisted children, roles, realtime presence, and broad anonymous discovery remain inaccessible.
    await expect(anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageB.recordId,
    })).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    await expect(view.query('privateNote' as any)).rejects.toThrow('not listed in $publicAudience');
    await expect(view.query('livePresence' as any)).rejects.toThrow('not listed in $publicAudience');
    expect((await anonDwn.records.read({ from: aliceDid.uri, filter: { recordId: privateSiblingA.recordId } })).status.code).toBe(401);
    expect((await anonDwn.records.query({ from: aliceDid.uri, filter: { module: def.module, modulePath: 'notebook/page/delta' } })).records).toHaveLength(0);

    // Step 3: Live WS subscription -> collaborator editor saves delta 2 & new attachment, admin squashes -> live & fresh readers converge!
    const liveEvents: PublicAudienceSubscriptionEvent[] = [];
    const liveTexts: string[] = [];
    const subRes = await view.subscribe('delta', async (event): Promise<void> => {
      liveEvents.push(event);
      if (event.type === 'write') {
        liveTexts.push(await event.record.data.text());
      }
    });
    expect(subRes.status.code).toBe(200);
    expect(subRes.subscription).toBeDefined();

    await Time.minimalSleep();
    await writeAndPush({
      author          : editorDid.uri, target          : aliceDid.uri, data            : textEncoder.encode('line-2:editor'),
      dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
      moduleRole      : 'notebook/editor', parentContextId : pageA.contextId, schema          : def.types.delta.schema,
    });
    await Time.minimalSleep();
    const attachmentA2Bytes = textEncoder.encode('editor-attachment-2');
    const attachmentA2 = await writeAndPush({
      author          : editorDid.uri, target          : aliceDid.uri, data            : attachmentA2Bytes,
      dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/attachment',
      moduleRole      : 'notebook/editor', parentContextId : pageA.contextId, schema          : def.types.attachment.schema,
    });
    await Time.minimalSleep();
    await writeAndPush({
      author          : adminDid.uri, target          : aliceDid.uri, data            : textEncoder.encode('squash:line-1+line-2'),
      dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
      moduleRole      : 'notebook/admin', parentContextId : pageA.contextId, schema          : def.types.delta.schema, squash          : true,
    });

    await pollUntil(() => {
      expect(liveTexts).toContain('line-2:editor');
      expect(liveTexts).toContain('squash:line-1+line-2');
    });

    // Fresh reader (using plain ModuleDefinition!) paginates & reads new attachment, converging to same post-squash state.
    const freshView = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: def as ModuleDefinition, recordId: pageA.recordId,
    });
    const postSquash = await freshView.query('delta', { dateSort: DateSort.CreatedAscending, pagination: { limit: 1 } });
    expect(postSquash.records).toHaveLength(1);
    expect(await postSquash.records[0].data.text()).toBe('squash:line-1+line-2');
    expect(postSquash.records[0].squash).toBe(true);
    expect(await (await freshView.read('attachment', attachmentA2.recordId)).record!.data.bytes()).toEqual(attachmentA2Bytes);

    // Step 4: Withdraw page A (1 write, 0 child writes) -> live WS view closes & zeroes key; private readers still work; republish & reopen!
    await Time.minimalSleep();
    const withdrawnPageA = await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri,
      dataCid         : publishedPageA.descriptor.dataCid, dataFormat      : publishedPageA.descriptor.dataFormat,
      dataSize        : publishedPageA.descriptor.dataSize, dateCreated     : publishedPageA.descriptor.dateCreated,
      datePublished   : publishedPageA.descriptor.datePublished, encryption      : publishedPageA.encryption,
      module          : def.module, modulePath      : 'notebook/page', parentContextId : notebook.contextId,
      published       : false, recordId        : pageA.recordId, schema          : def.types.page.schema,
    });

    await pollUntil(() => {
      expect(liveEvents.some((e): boolean =>
        e.type === 'error' && e.error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
      )).toBe(true);
    });
    // View is now closed (audience key zeroed): operations throw PublicAudienceAccessLostError.
    await expect(view.query('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    await expect(anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageA.recordId,
    })).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    // Unread member record from closed freshView also rejects cleanly once closed.
    await freshView.close();
    await expect(postSquash.records[0].data.text()).rejects.toBeInstanceOf(PublicAudienceAccessLostError);

    // Private authorized owner & editor still read & decrypt page A after withdrawal.
    const { reply: ownerPrivateRead } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsRead,
      messageParams : { filter: { recordId: pageA.recordId } },
    });
    expect(ownerPrivateRead.status.code).toBe(200);
    await ownerPrivateRead.entry!.data!.cancel();

    // Republish page A -> reopen same link works cleanly!
    await Time.minimalSleep();
    await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri,
      dataCid         : withdrawnPageA.descriptor.dataCid, dataFormat      : withdrawnPageA.descriptor.dataFormat,
      dataSize        : withdrawnPageA.descriptor.dataSize, dateCreated     : withdrawnPageA.descriptor.dateCreated,
      encryption      : withdrawnPageA.encryption, module          : def.module, modulePath      : 'notebook/page',
      parentContextId : notebook.contextId, published       : true, recordId        : pageA.recordId, schema          : def.types.page.schema,
    });
    const reopened = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageA.recordId,
    });
    expect(await reopened.page.data.json()).toEqual({ title: 'Public Spec' });
    expect((await reopened.count('delta')).count).toBe(1);
    await reopened.close();

    // Finding #3 regression: owner renames/replaces published page data while reader stays connected;
    // view.refreshPage() updates view.page to "Renamed" while child reads & live subscriptions keep working.
    const renameView = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageA.recordId,
    });
    expect(await renameView.page.data.json()).toEqual({ title: 'Public Spec' });
    const renameLiveTexts: string[] = [];
    const renameSub = await renameView.subscribe('delta', async (event): Promise<void> => {
      if (event.type === 'write') {
        renameLiveTexts.push(await event.record.data.text());
      }
    });
    expect(renameSub.status.code).toBe(200);

    await Time.minimalSleep();
    await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri,
      data            : textEncoder.encode(JSON.stringify({ title: 'Renamed' })),
      dataFormat      : 'application/json', dateCreated     : pageA.descriptor.dateCreated,
      module          : def.module, modulePath      : 'notebook/page', parentContextId : notebook.contextId,
      published       : true, recordId        : pageA.recordId, schema          : def.types.page.schema,
    });
    const refreshedPage = await renameView.refreshPage();
    expect(await refreshedPage.data.json()).toEqual({ title: 'Renamed' });
    expect((await renameView.query('delta')).records.length).toBeGreaterThanOrEqual(1);

    await Time.minimalSleep();
    await writeAndPush({
      author          : editorDid.uri, target          : aliceDid.uri,
      data            : textEncoder.encode('delta-after-rename'),
      dataFormat      : 'application/octet-stream', module          : def.module,
      modulePath      : 'notebook/page/delta', moduleRole      : 'notebook/editor',
      parentContextId : pageA.contextId, schema          : def.types.delta.schema,
    });
    await pollUntil(() => {
      expect(renameLiveTexts).toContain('delta-after-rename');
    });
    await renameView.close();
    await expect(renameView.refreshPage()).rejects.toBeInstanceOf(PublicAudienceAccessLostError);

    // Step 5: Authorized delegate publishes page B; prohibited delegate fails; isolated writer lacking root key fails!
    const { message: readGrant } = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri, dateExpires : Time.createOffsetTimestamp({ seconds: 3600 }), delegated   : true,
      grantedTo   : delegateDid.uri, scope       : { interface: 'Records', method: 'Read', module: def.module }, store       : true,
    });
    const delegateEncKey = await getEncryptionKeyInfo(harness.agent, delegateDid.uri);
    await createGrantKeyRecordsForGrants({
      agent                : harness.agent, grantMessages        : [readGrant], granteeDid           : delegateDid.uri,
      granteeRootPublicKey : delegateEncKey.publicKeyJwk, moduleDefinitions    : [def], ownerDid             : aliceDid.uri,
    });
    const { message: allowWriteGrant } = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri, dateExpires : Time.createOffsetTimestamp({ seconds: 3600 }), delegated   : true,
      grantedTo   : delegateDid.uri, scope       : { interface: 'Records', method: 'Write', module: def.module }, store       : true,
    });
    const { message: prohibitWriteGrant } = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri, conditions  : { publication: PermissionConditionPublication.Prohibited },
      dateExpires : Time.createOffsetTimestamp({ seconds: 3600 }), delegated   : true,
      grantedTo   : delegateDid.uri, scope       : { interface: 'Records', method: 'Write', module: def.module }, store       : true,
    });
    await pushMessage(aliceDid.uri, allowWriteGrant);

    // Prohibited grant fails fast locally.
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri, granteeDid    : delegateDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : pageB.descriptor.dataCid, dataFormat      : pageB.descriptor.dataFormat, dataSize        : pageB.descriptor.dataSize,
        dateCreated     : pageB.descriptor.dateCreated, delegatedGrant  : prohibitWriteGrant, encryption      : pageB.encryption,
        module          : def.module, modulePath      : 'notebook/page', parentContextId : notebook.contextId,
        published       : true, recordId        : pageB.recordId, schema          : def.types.page.schema,
      },
    })).rejects.toThrow('prohibits publishing');

    // Authorized delegate publishes page B -> anonymous reader opens page B!
    await Time.minimalSleep();
    await writeAndPush({
      author          : aliceDid.uri, granteeDid      : delegateDid.uri, target          : aliceDid.uri,
      dataCid         : pageB.descriptor.dataCid, dataFormat      : pageB.descriptor.dataFormat, dataSize        : pageB.descriptor.dataSize,
      dateCreated     : pageB.descriptor.dateCreated, delegatedGrant  : allowWriteGrant, encryption      : pageB.encryption,
      module          : def.module, modulePath      : 'notebook/page', parentContextId : notebook.contextId,
      published       : true, recordId        : pageB.recordId, schema          : def.types.page.schema,
    });
    const viewB = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageB.recordId,
    });
    expect(await viewB.page.data.json()).toEqual({ title: 'Private Draft' });
    expect(await (await viewB.query('delta')).records[0].data.text()).toBe('page-b-delta');
    await viewB.close();

    // Writer lacking root key in an isolated agent cannot write a listed child under page A.
    const isolated = await PlatformAgentTestHarness.setup({
      agentClass: EnboxUserAgent, agentStores: 'dwn', testDataLocation: isolatedWriterLocation,
    });
    try {
      await isolated.createAgentDid();
      const outsider = (await isolated.createIdentity({ name: 'Outsider', testDwnUrls: [testDwnUrl] })).did;
      await expect(isolated.agent.dwn.processRequest({
        author        : outsider.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data            : textEncoder.encode('no-root-key'), dataFormat      : 'application/octet-stream',
          module          : def.module, modulePath      : 'notebook/page/delta', moduleRole      : 'notebook/editor',
          parentContextId : pageA.contextId, schema          : def.types.delta.schema,
        },
      })).rejects.toThrow();
    } finally {
      await isolated.closeStorage();
    }
  }, 25_000);

  it('recovers writes saved during a pre-live-event WebSocket drop via subscribe-first + re-drain on reconnected', async () => {
    await WebSocketDwnRpcClient.closeAllConnections();
    const NotebookModule = buildNotebookModule(`https://example.com/ws-reconnect-hydrate/${crypto.randomUUID()}`);
    const def = NotebookModule.definition;

    const { message: modMsg, reply: modReply } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      messageParams : { definition: def },
      messageType   : DwnInterface.ModulesConfigure,
      target        : aliceDid.uri,
    });
    expect(modReply.status.code).toBe(202);
    const { reply: sendModReply } = await harness.agent.dwn.sendRequest({
      author        : aliceDid.uri,
      messageParams : { definition: modMsg!.descriptor.definition },
      messageType   : DwnInterface.ModulesConfigure,
      target        : aliceDid.uri,
    });
    expect([202, 409]).toContain(sendModReply.status.code);

    const notebook = await writeAndPush({
      author     : aliceDid.uri, target     : aliceDid.uri, data       : textEncoder.encode(JSON.stringify({ name: 'Reconnect Notebook' })),
      dataFormat : 'application/json', module     : def.module, modulePath : 'notebook', schema     : def.types.notebook.schema,
    });
    await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(JSON.stringify({ name: 'Editor' })),
      dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/editor',
      parentContextId : notebook.contextId, recipient       : editorDid.uri, schema          : def.types.editor.schema,
    });
    const page = await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(JSON.stringify({ title: 'Reconnect Page' })),
      dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/page',
      parentContextId : notebook.contextId, published       : true, schema          : def.types.page.schema,
    });
    await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode('hello'),
      dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
      parentContextId : page.contextId, schema          : def.types.delta.schema,
    });

    const { dwn: anonDwn } = Enbox.anonymous();
    const view = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: page.recordId,
    });
    try {
      // Subscribe-first + deduplicating drain routine (matching the documented contract).
      const recovered = new Map<string, string>();
      const applyRecords = async (records: { id: string; data: { text: () => Promise<string> } }[]): Promise<void> => {
        for (const record of records) {
          if (!recovered.has(record.id)) {
            recovered.set(record.id, await record.data.text());
          }
        }
      };
      const drainAll = async (initialCursor?: any): Promise<void> => {
        let nextCursor = initialCursor;
        do {
          const queryRes = await view.query('delta', {
            dateSort   : DateSort.CreatedAscending,
            pagination : nextCursor ? { cursor: nextCursor } : undefined,
          });
          await applyRecords(queryRes.records);
          nextCursor = queryRes.cursor;
        } while (nextCursor !== undefined);
      };

      let disconnectedCount = 0;
      let reconnectedDrained = false;
      const subRes = await view.subscribe('delta', async (event): Promise<void> => {
        if (event.type === 'write') {
          await applyRecords([event.record]);
        } else if (event.type === 'disconnected') {
          disconnectedCount += 1;
        } else if (event.type === 'reconnected') {
          await drainAll();
          reconnectedDrained = true;
        }
      }, { dateSort: DateSort.CreatedAscending });
      expect(subRes.status.code).toBe(200);
      await applyRecords(subRes.records);
      if (subRes.cursor !== undefined) {
        await drainAll(subRes.cursor);
      }
      expect([...recovered.values()]).toEqual(['hello']);

      // Force-drop the live WebSocket before any live event arrives (no progress token exists yet).
      const pool = WebSocketDwnRpcClient as unknown as {
        connections: Map<string, {
          socket: {
            options: { baseReconnectDelay?: number; maxReconnectDelay?: number };
            socket: WebSocket;
            reconnecting: boolean;
            _reconnectWake?: () => void;
          };
        }>;
      };
      const [pooledConnection] = [...pool.connections.values()];
      expect(pooledConnection).toBeDefined();
      const socketInternals = pooledConnection.socket;
      socketInternals.options.baseReconnectDelay = 600_000;
      socketInternals.options.maxReconnectDelay = 600_000;
      socketInternals.socket.close();

      await pollUntil(() => {
        expect(disconnectedCount).toBeGreaterThanOrEqual(1);
        expect(socketInternals.reconnecting && socketInternals._reconnectWake !== undefined).toBe(true);
      });

      // Editor saves " world" while the reader's socket is disconnected.
      await Time.minimalSleep();
      await writeAndPush({
        author          : editorDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(' world'),
        dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/editor', parentContextId : page.contextId, schema          : def.types.delta.schema,
      });

      // Trigger reconnect -> re-verifies root, resubscribes, fires 'reconnected', and re-drains " world".
      WebSocketDwnRpcClient.checkAllConnections();
      await pollUntil(() => {
        expect(reconnectedDrained).toBe(true);
      });

      // Editor appends "!" live after reconnection.
      await Time.minimalSleep();
      await writeAndPush({
        author          : editorDid.uri, target          : aliceDid.uri, data            : textEncoder.encode('!'),
        dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/editor', parentContextId : page.contextId, schema          : def.types.delta.schema,
      });
      await pollUntil(() => {
        expect(recovered.size).toBe(3);
      });

      // Compare recovered reader state against a fresh anonymous reader.
      const freshView = await anonDwn.records.openPublicAudience({
        from: aliceDid.uri, module: NotebookModule, recordId: page.recordId,
      });
      try {
        const freshRes = await freshView.query('delta', { dateSort: DateSort.CreatedAscending });
        const freshEntries = await Promise.all(freshRes.records.map(async (r): Promise<[string, string]> => [r.id, await r.data.text()]));
        expect(freshEntries.map(([, text]): string => text)).toEqual(['hello', ' world', '!']);
        expect([...recovered.entries()].sort(([a], [b]): number => a.localeCompare(b)))
          .toEqual(freshEntries.sort(([a], [b]): number => a.localeCompare(b)));
      } finally {
        await freshView.close();
      }
    } finally {
      await view.close();
      await WebSocketDwnRpcClient.closeAllConnections();
    }
  }, 20_000);

  it('closes a real WebSocket without sending rpc.ack when a malicious server emits a forged publicAudience frame', async () => {
    const NotebookModule = buildNotebookModule(`https://example.com/ws-forge/${crypto.randomUUID()}`);
    const def = NotebookModule.definition;
    await harness.agent.dwn.processRequest({
      author: aliceDid.uri, target: aliceDid.uri, messageType: DwnInterface.ModulesConfigure, messageParams: { definition: def },
    });
    const { message: nb } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
      messageParams : { data: textEncoder.encode('{}'), dataFormat: 'application/json', module: def.module, modulePath: 'notebook', schema: def.types.notebook.schema },
    });
    const { message: pageA } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
      messageParams : { data: textEncoder.encode('{"title":"A"}'), dataFormat: 'application/json', module: def.module, modulePath: 'notebook/page', parentContextId: nb!.contextId, published: true, schema: def.types.page.schema },
    });
    const { message: pageB } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
      messageParams : { data: textEncoder.encode('{"title":"B"}'), dataFormat: 'application/json', module: def.module, modulePath: 'notebook/page', parentContextId: nb!.contextId, schema: def.types.page.schema },
    });
    const { message: pageBDelta } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
      messageParams : { data: textEncoder.encode('secret-b'), dataFormat: 'application/octet-stream', module: def.module, modulePath: 'notebook/page/delta', parentContextId: pageB!.contextId, schema: def.types.delta.schema },
    });
    const { reply: localPageRead } = await harness.agent.dwn.processRequest({
      author: aliceDid.uri, target: aliceDid.uri, messageType: DwnInterface.RecordsRead, messageParams: { filter: { recordId: pageA!.recordId } },
    });
    const pageACiphertext = await DataStream.toBytes(localPageRead.entry!.data!);

    const ackMessages: unknown[] = [];
    let closedByClient = false;
    const server = Bun.serve({
      port: 0,
      async fetch(req, srv): Promise<Response | undefined> {
        const url = new URL(req.url);
        if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
          return srv.upgrade(req) ? undefined : new Response('upgrade failed', { status: 500 });
        }
        if (url.pathname === '/info') {
          return Response.json({ maxFileSize: 10_000_000, registrationRequirements: [], webSocketSupport: true });
        }
        const parsed = await parseHttpDwnRpcRequestBody(req.body!);
        const rpcId = parsed.jsonRpcRequest.id;
        return new Response(pageACiphertext, {
          headers: {
            'content-type' : 'application/octet-stream',
            'dwn-response' : JSON.stringify(createJsonRpcSuccessResponse(rpcId, {
              reply: { entry: { recordsWrite: pageA! }, status: { code: 200, detail: 'OK' } },
            })),
          },
          status: 200,
        });
      },
      websocket: {
        message(ws, raw): void {
          const msg = JSON.parse(typeof raw === 'string' ? raw : textDecoder.decode(raw));
          if (msg.method === 'rpc.ack') {
            ackMessages.push(msg);
          } else if (msg.method === 'rpc.subscribe.dwn.processMessage') {
            ws.send(JSON.stringify(createJsonRpcSuccessResponse(msg.id, {
              reply: { entries: [], status: { code: 200, detail: 'OK' }, subscription: { id: msg.subscription.id } },
            })));
            // Emit a forged frame carrying Page B's child under Page A's subscription after opening reply!
            setTimeout((): void => {
              ws.send(JSON.stringify(createJsonRpcSuccessResponse(msg.subscription.id, {
                subscription: { cursor: makeCursor('1'), event: { message: pageBDelta! }, type: 'event' },
              })));
            }, 20);
          } else if (msg.method === 'rpc.subscribe.close') {
            closedByClient = true;
            ws.send(JSON.stringify(createJsonRpcSuccessResponse(msg.id, { reply: { status: { code: 200, detail: 'OK' } } })));
          }
        },
      },
    });

    try {
      const mockEndpoint = `http://127.0.0.1:${server.port}`;
      const mockResolver: DidResolver = {
        resolve: async (didUri: string) => {
          const res = await harness.agent.did.resolve(didUri);
          if (didUri === aliceDid.uri && res.didDocument) {
            return {
              ...res,
              didDocument: {
                ...res.didDocument,
                service: [{ id: '#dwn', serviceEndpoint: mockEndpoint, type: 'DecentralizedWebNode' }],
              },
            };
          }
          return res;
        },
      } as DidResolver;

      const dwn = new DwnReaderApi(new AnonymousDwnApi({ didResolver: mockResolver, rpcClient: new EnboxRpcClient() }));
      const view = await dwn.records.openPublicAudience({ from: aliceDid.uri, module: NotebookModule, recordId: pageA!.recordId });
      const events: PublicAudienceSubscriptionEvent[] = [];
      await view.subscribe('delta', (event): void => { events.push(event); });

      await pollUntil(() => {
        expect(events.some((e): boolean => e.type === 'error' && e.error.code === 'PublicAudienceVerificationFailed')).toBe(true);
      });
      expect(ackMessages).toHaveLength(0);
      expect(events.some((e): boolean => e.type === 'write')).toBe(false);
      await view.close();
      expect(closedByClient || ackMessages.length === 0).toBe(true);
    } finally {
      await WebSocketDwnRpcClient.closeAllConnections();
      server.stop(true);
    }
  });

  it('covers PublicAudienceView lifecycle: reconnect re-verification, delete/error events, stream cancellation, and close fencing', async () => {
    const NotebookModule = buildNotebookModule(`https://example.com/unit-view/${crypto.randomUUID()}`);
    const def = NotebookModule.definition;
    await harness.agent.dwn.processRequest({
      author: aliceDid.uri, target: aliceDid.uri, messageType: DwnInterface.ModulesConfigure, messageParams: { definition: def },
    });
    const { message: nb } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
      messageParams : { data: textEncoder.encode('{}'), dataFormat: 'application/json', module: def.module, modulePath: 'notebook', schema: def.types.notebook.schema },
    });
    const { message: page1 } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
      messageParams : { data: textEncoder.encode('{"title":"v1"}'), dataFormat: 'application/json', module: def.module, modulePath: 'notebook/page', parentContextId: nb!.contextId, published: true, schema: def.types.page.schema },
    });
    await Time.minimalSleep();
    const { message: page2 } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        data            : textEncoder.encode('{"title":"v2"}'), dataFormat      : 'application/json',
        dateCreated     : page1!.descriptor.dateCreated,
        module          : def.module, modulePath      : 'notebook/page', parentContextId : nb!.contextId,
        published       : true, recordId        : page1!.recordId, schema          : def.types.page.schema,
      },
    });
    const { message: delta1 } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
      messageParams : { data: textEncoder.encode('d1'), dataFormat: 'application/octet-stream', module: def.module, modulePath: 'notebook/page/delta', parentContextId: page1!.contextId, schema: def.types.delta.schema },
    });
    const delDelta1 = await RecordsDelete.create({ recordId: delta1!.recordId, signer: await signerForDid(aliceDid) });

    // Non-$publicAudience root path is rejected (cancelling unread stream).
    let cancelledOnReject = false;
    const cancelStream = (): ReadableStream<Uint8Array> => new ReadableStream({
      cancel(): void { cancelledOnReject = true; },
    });
    const fakeAnon = {
      didResolver      : harness.agent.did,
      recordsRead      : sinon.stub(),
      recordsQuery     : sinon.stub(),
      recordsCount     : sinon.stub(),
      recordsSubscribe : sinon.stub(),
    } as unknown as AnonymousDwnApi;

    (fakeAnon.recordsRead as sinon.SinonStub).resolves({
      entry  : { data: cancelStream(), recordsWrite: nb! },
      status : { code: 200, detail: 'OK' },
    } as RecordsReadReply);
    await expect(PublicAudienceView.open(fakeAnon, { from: aliceDid.uri, module: NotebookModule, recordId: nb!.recordId }))
      .rejects.toThrow('does not declare $publishable and $publicAudience');
    expect(cancelledOnReject).toBe(true);

    // Open view with page1, then exercise subscribe, delete/eose/lifecycle/error events, and reconnect re-verification.
    (fakeAnon.recordsRead as sinon.SinonStub).resolves({
      entry  : { data: DataStream.fromBytes(new Uint8Array(0)), recordsWrite: page1! },
      status : { code: 200, detail: 'OK' },
    } as RecordsReadReply);
    const view = await PublicAudienceView.open(fakeAnon, { from: aliceDid.uri, module: NotebookModule, recordId: page1!.recordId });

    let capturedHandler: ((m: DwnSubscriptionMessage) => Promise<void>) | undefined;
    let capturedFactory: ((c?: ProgressToken) => Promise<any>) | undefined;
    const closeSubStub = sinon.stub().resolves();
    (fakeAnon.recordsSubscribe as sinon.SinonStub).callsFake(async (_target, params, handler): Promise<RecordsSubscribeReply> => {
      capturedHandler = handler;
      capturedFactory = params.resubscribeFactory;
      return { entries: [], status: { code: 200, detail: 'OK' }, subscription: { close: closeSubStub, id: 'sub-1' } };
    });

    const events: PublicAudienceSubscriptionEvent[] = [];
    const subRes = await view.subscribe('delta', (e): void => { events.push(e); });
    expect(subRes.subscription).toBeDefined();

    await capturedHandler!({ cursor: makeCursor('1'), type: 'eose' });
    await capturedHandler!({ type: 'disconnected' });
    await capturedHandler!({ attempt: 1, type: 'reconnecting' });
    await capturedHandler!({ cursor: makeCursor('2'), event: { initialWrite: delta1!, message: delDelta1.message }, type: 'event' });
    await capturedHandler!({ type: 'reconnected' });
    await capturedHandler!({ cursor: makeCursor('3'), error: { code: 'TransientError', detail: 'boom' }, type: 'error' });
    expect(events.map((e): string => e.type)).toEqual(['eose', 'disconnected', 'reconnecting', 'delete', 'reconnected', 'error']);

    // Reconnect re-verification with same page (not newer) cancels unused stream; with newer page2 refreshes view.page!
    let staleCancelled = false;
    (fakeAnon.recordsRead as sinon.SinonStub).resolves({
      entry  : { data: new ReadableStream({ cancel(): void { staleCancelled = true; } }), recordsWrite: page1! },
      status : { code: 200, detail: 'OK' },
    });
    const [r1, r2] = await Promise.all([capturedFactory!(makeCursor('2')), capturedFactory!(makeCursor('2'))]);
    expect((r1.descriptor as any).publicAudience).toBe(true);
    expect((r2.descriptor as any).publicAudience).toBe(true);
    expect(staleCancelled).toBe(true);

    (fakeAnon.recordsRead as sinon.SinonStub).resolves({
      entry  : { data: DataStream.fromBytes(new Uint8Array(0)), initialWrite: page1!, recordsWrite: page2! },
      status : { code: 200, detail: 'OK' },
    });
    await capturedFactory!(makeCursor('3'));
    expect(view.page.timestamp).toBe(page2!.descriptor.messageTimestamp);

    // Reconnect re-verification when page withdrawn -> closes view, emits access-lost error once, and throws!
    (fakeAnon.recordsRead as sinon.SinonStub).resolves({ status: { code: 404, detail: 'Not Found' } });
    await expect(capturedFactory!(makeCursor('4'))).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    expect(closeSubStub.calledOnce).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'error', error: { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed } });
    // Post-close events are ignored & duplicate access-lost is suppressed.
    await capturedHandler!({ type: 'reconnected' });
    await capturedHandler!({ cursor: makeCursor('5'), error: { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed, detail: 'dup' }, type: 'error' });
    expect(events.filter((e): boolean => e.type === 'error' && e.error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed)).toHaveLength(1);

    // Unread member record stream is cancelled cleanly if view is closed before consumption.
    (fakeAnon.recordsRead as sinon.SinonStub).resolves({
      entry  : { data: DataStream.fromBytes(new Uint8Array(0)), recordsWrite: page1! },
      status : { code: 200, detail: 'OK' },
    });
    const view2 = await PublicAudienceView.open(fakeAnon, { from: aliceDid.uri, module: NotebookModule, recordId: page1!.recordId });
    let memberStreamCancelled = false;
    (fakeAnon.recordsRead as sinon.SinonStub).resolves({
      entry  : { data: new ReadableStream({ cancel(): void { memberStreamCancelled = true; } }), recordsWrite: delta1! },
      status : { code: 200, detail: 'OK' },
    });
    const unreadMember = await view2.read('delta', delta1!.recordId);
    await view2.close();
    await expect(unreadMember.record!.data.bytes()).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    expect(memberStreamCancelled).toBe(true);

    // Reconnect with rotated/mismatched keyId rejects and closes view.
    const { message: pageOther } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
      messageParams : { data: textEncoder.encode('{"title":"Other"}'), dataFormat: 'application/json', module: def.module, modulePath: 'notebook/page', parentContextId: nb!.contextId, published: true, schema: def.types.page.schema },
    });
    (fakeAnon.recordsRead as sinon.SinonStub).resolves({
      entry  : { data: DataStream.fromBytes(new Uint8Array(0)), recordsWrite: page1! },
      status : { code: 200, detail: 'OK' },
    });
    const view3 = await PublicAudienceView.open(fakeAnon, { from: aliceDid.uri, module: NotebookModule, recordId: page1!.recordId });
    const closeSub3 = sinon.stub().resolves();
    let factory3: ((c?: ProgressToken) => Promise<any>) | undefined;
    (fakeAnon.recordsSubscribe as sinon.SinonStub).callsFake(async (_t, params, _h): Promise<RecordsSubscribeReply> => {
      factory3 = params.resubscribeFactory;
      // Close view3 mid-subscribe on next call? No, test normal subscription first.
      return { entries: [], status: { code: 200, detail: 'OK' }, subscription: { close: closeSub3, id: 'sub-3' } };
    });
    await view3.subscribe('delta', (): void => {});
    // Return a different page recordId so root verification rejects on reconnect and closes view3.
    (fakeAnon.recordsRead as sinon.SinonStub).resolves({
      entry  : { data: DataStream.fromBytes(new Uint8Array(0)), recordsWrite: pageOther! },
      status : { code: 200, detail: 'OK' },
    });
    await expect(factory3!()).rejects.toThrow();
    expect(closeSub3.calledOnce).toBe(true);

    // View closed while recordsSubscribe is in-flight closes the returned remote subscription immediately.
    (fakeAnon.recordsRead as sinon.SinonStub).resolves({
      entry  : { data: DataStream.fromBytes(new Uint8Array(0)), recordsWrite: page1! },
      status : { code: 200, detail: 'OK' },
    });
    const view4 = await PublicAudienceView.open(fakeAnon, { from: aliceDid.uri, module: NotebookModule, recordId: page1!.recordId });
    const closeMidFlight = sinon.stub().resolves();
    (fakeAnon.recordsSubscribe as sinon.SinonStub).callsFake(async (): Promise<RecordsSubscribeReply> => {
      await view4.close();
      return { entries: [], status: { code: 200, detail: 'OK' }, subscription: { close: closeMidFlight, id: 'sub-4' } };
    });
    const midRes = await view4.subscribe('delta', (): void => {});
    expect(midRes.subscription).toBeUndefined();
    expect(closeMidFlight.calledOnce).toBe(true);

    // view.close() racing with reverifyPublishedPage (returning newer page2) cancels fetched.data,
    // does not resurrect _context, emits no spurious error event, and keeps the view closed.
    (fakeAnon.recordsRead as sinon.SinonStub).resolves({
      entry  : { data: DataStream.fromBytes(new Uint8Array(0)), recordsWrite: page1! },
      status : { code: 200, detail: 'OK' },
    });
    const view5 = await PublicAudienceView.open(fakeAnon, { from: aliceDid.uri, module: NotebookModule, recordId: page1!.recordId });
    const raceEvents: PublicAudienceSubscriptionEvent[] = [];
    let raceFactory: ((c?: ProgressToken) => Promise<any>) | undefined;
    (fakeAnon.recordsSubscribe as sinon.SinonStub).callsFake(async (_t, params): Promise<RecordsSubscribeReply> => {
      raceFactory = params.resubscribeFactory;
      return { entries: [], status: { code: 200, detail: 'OK' }, subscription: { close: async (): Promise<void> => {}, id: 'sub-5' } };
    });
    await view5.subscribe('delta', (event): void => { raceEvents.push(event); });

    let resolveReverifyRead!: (value: RecordsReadReply) => void;
    let reverifyStreamCancelled = false;
    (fakeAnon.recordsRead as sinon.SinonStub).returns(new Promise<RecordsReadReply>((resolve) => {
      resolveReverifyRead = resolve;
    }));
    const reverifyAttempt = raceFactory!(makeCursor('8'));
    await view5.close();
    resolveReverifyRead({
      entry: {
        data         : new ReadableStream({ cancel(): void { reverifyStreamCancelled = true; } }),
        initialWrite : page1!,
        recordsWrite : page2!,
      },
      status: { code: 200, detail: 'OK' },
    });
    await expect(reverifyAttempt).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    expect(reverifyStreamCancelled).toBe(true);
    expect(raceEvents).toHaveLength(0);
    await expect(view5.query('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);

    // view.close() racing with view.read() cancels reply.entry.data and rejects with PublicAudienceAccessLostError.
    (fakeAnon.recordsRead as sinon.SinonStub).resolves({
      entry  : { data: DataStream.fromBytes(new Uint8Array(0)), recordsWrite: page1! },
      status : { code: 200, detail: 'OK' },
    });
    const view6 = await PublicAudienceView.open(fakeAnon, { from: aliceDid.uri, module: NotebookModule, recordId: page1!.recordId });
    let resolveInFlightRead!: (value: RecordsReadReply) => void;
    let inFlightReadStreamCancelled = false;
    (fakeAnon.recordsRead as sinon.SinonStub).returns(new Promise<RecordsReadReply>((resolve) => {
      resolveInFlightRead = resolve;
    }));
    const readAttempt = view6.read('delta', delta1!.recordId);
    await view6.close();
    resolveInFlightRead({
      entry: {
        data         : new ReadableStream({ cancel(): void { inFlightReadStreamCancelled = true; } }),
        recordsWrite : delta1!,
      },
      status: { code: 200, detail: 'OK' },
    });
    await expect(readAttempt).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    expect(inFlightReadStreamCancelled).toBe(true);
  });
});
