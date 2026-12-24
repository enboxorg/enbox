import type { DwnSubscriptionMessage } from '@enbox/dwn-clients';
import type { PublicAudienceSubscriptionEvent } from '../src/public-audience-view.js';
import type { BearerDid, DidResolver } from '@enbox/dids';
import type { MessageSigner, ModuleDefinition, ProgressToken, RecordsReadReply, RecordsSubscribeReply, RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { rmSync } from 'node:fs';
import { AnonymousDwnApi, createGrantKeyRecordsForGrants, DwnInterface, EnboxUserAgent, getEncryptionKeyInfo } from '@enbox/agent';
import {
  createJsonRpcSuccessResponse,
  EnboxRpcClient,
  parseHttpDwnRpcRequestBody,
  SubscriptionHandlerTerminalError,
  WebSocketDwnRpcClient,
} from '@enbox/dwn-clients';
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

  it('handles { initial: true } pagination, squash, and pre-live-event WebSocket drop recovery with zero app-level queries', async () => {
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
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(JSON.stringify({ name: 'Admin' })),
      dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/admin',
      parentContextId : notebook.contextId, recipient       : adminDid.uri, schema          : def.types.admin.schema,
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
    // Two initial deltas so pagination ({ limit: 1 }) drains multiple pages during initial subscribe.
    await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode('hello'),
      dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
      parentContextId : page.contextId, schema          : def.types.delta.schema,
    });
    await Time.minimalSleep();
    await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(' initial'),
      dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
      parentContextId : page.contextId, schema          : def.types.delta.schema,
    });

    const { dwn: anonDwn } = Enbox.anonymous();
    const view = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: page.recordId,
    });
    try {
      const delivered: { id: string; squash: boolean; text: string; timestamp: string }[] = [];
      const errors: { code: string; detail: string }[] = [];
      let disconnectedCount = 0;
      let reconnectedCount = 0;

      // SDK-managed initial delivery + paginated draining + reconnect recovery (zero app-level view.query calls!).
      const sub = await view.subscribe('delta', { initial: true, pagination: { limit: 1 } }, async (event): Promise<void> => {
        if (event.type === 'write') {
          delivered.push({
            id        : event.record.id,
            squash    : event.record.squash,
            text      : await event.record.data.text(),
            timestamp : event.record.timestamp,
          });
        } else if (event.type === 'disconnected') {
          disconnectedCount += 1;
        } else if (event.type === 'reconnected') {
          reconnectedCount += 1;
        } else if (event.type === 'error') {
          errors.push(event.error);
        }
      });
      expect(delivered.map((entry): string => entry.text)).toEqual(['hello', ' initial']);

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

      // While disconnected: editor writes " world", admin squashes, and editor writes a sibling after squash.
      await Time.minimalSleep();
      await writeAndPush({
        author          : editorDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(' world'),
        dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/editor', parentContextId : page.contextId, schema          : def.types.delta.schema,
      });
      await Time.minimalSleep();
      await writeAndPush({
        author          : adminDid.uri, target          : aliceDid.uri, data            : textEncoder.encode('squash:hello initial world'),
        dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/admin', parentContextId : page.contextId, schema          : def.types.delta.schema, squash          : true,
      });
      await Time.minimalSleep();
      await writeAndPush({
        author          : editorDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(' sibling'),
        dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/editor', parentContextId : page.contextId, schema          : def.types.delta.schema,
      });

      // Trigger reconnect -> SDK automatically re-verifies page and re-drains retained paginated frames.
      WebSocketDwnRpcClient.checkAllConnections();
      await pollUntil(() => {
        expect(errors).toEqual([]);
        expect(reconnectedCount).toBe(1);
      });

      // Editor appends "!" live after reconnection.
      await Time.minimalSleep();
      await writeAndPush({
        author          : editorDid.uri, target          : aliceDid.uri, data            : textEncoder.encode('!'),
        dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/editor', parentContextId : page.contextId, schema          : def.types.delta.schema,
      });
      await pollUntil(() => {
        expect(delivered.some((entry): boolean => entry.text === '!')).toBe(true);
      });

      // Compare recovered post-squash frames against a fresh anonymous reader (preserving squash & timestamp, zero duplicates).
      const freshView = await anonDwn.records.openPublicAudience({
        from: aliceDid.uri, module: NotebookModule, recordId: page.recordId,
      });
      try {
        const freshRes = await freshView.query('delta', { dateSort: DateSort.CreatedAscending });
        const freshFrames = await Promise.all(freshRes.records.map(async (r) => ({
          id        : r.id,
          squash    : r.squash,
          text      : await r.data.text(),
          timestamp : r.timestamp,
        })));
        expect(freshFrames.map((f): string => f.text)).toEqual(['squash:hello initial world', ' sibling', '!']);
        expect(freshFrames[0].squash).toBe(true);

        // No duplicate IDs delivered across initial pagination, reconnect re-drain, and live delivery.
        expect(new Set(delivered.map((d): string => d.id)).size).toBe(delivered.length);
        // Every currently retained frame (including squash + siblings + live edit) is present with exact metadata.
        for (const frame of freshFrames) {
          expect(delivered).toContainEqual(frame);
        }
      } finally {
        await freshView.close();
      }
      await sub.close();
    } finally {
      await view.close();
      await WebSocketDwnRpcClient.closeAllConnections();
    }
  }, 20_000);

  it('stops a { initial: true } subscription before acknowledging when a live lazy read fails with 503, leaving view and sibling subscriptions open', async () => {
    await WebSocketDwnRpcClient.closeAllConnections();
    const NotebookModule = buildNotebookModule(`https://example.com/ws-lazy-503/${crypto.randomUUID()}`);
    const def = NotebookModule.definition;

    const { message: modMsg, reply: modReply } = await harness.agent.dwn.processRequest({
      author: aliceDid.uri, messageParams: { definition: def }, messageType: DwnInterface.ModulesConfigure, target: aliceDid.uri,
    });
    expect(modReply.status.code).toBe(202);
    await harness.agent.dwn.sendRequest({
      author        : aliceDid.uri,
      messageParams : { definition: modMsg!.descriptor.definition },
      messageType   : DwnInterface.ModulesConfigure,
      target        : aliceDid.uri,
    });

    const notebook = await writeAndPush({
      author     : aliceDid.uri, target     : aliceDid.uri, data       : textEncoder.encode(JSON.stringify({ name: 'Lazy 503 Notebook' })),
      dataFormat : 'application/json', module     : def.module, modulePath : 'notebook', schema     : def.types.notebook.schema,
    });
    await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(JSON.stringify({ name: 'Editor' })),
      dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/editor',
      parentContextId : notebook.contextId, recipient       : editorDid.uri, schema          : def.types.editor.schema,
    });
    const page = await writeAndPush({
      author          : aliceDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(JSON.stringify({ title: 'Lazy 503 Page' })),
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
      // Open an unrelated sibling subscription on the same view to prove it stays alive when delta fails.
      const attachmentTexts: string[] = [];
      const attachmentSub = await view.subscribe('attachment', { initial: true }, async (event): Promise<void> => {
        if (event.type === 'write') {
          attachmentTexts.push(await event.record.data.text());
        }
      });

      const delivered: string[] = [];
      const terminalErrors: { code: string; cursor?: ProgressToken; detail: string }[] = [];
      await view.subscribe('delta', { initial: true, pagination: { limit: 1 } }, async (event): Promise<void> => {
        if (event.type === 'write') {
          delivered.push(await event.record.data.text());
        } else if (event.type === 'error') {
          terminalErrors.push({ code: event.error.code, cursor: event.cursor, detail: event.error.detail });
        }
      });
      expect(delivered).toEqual(['hello']);

      // Inspect the pooled WS connection and record every rpc.ack sent on the wire for this delta subscription.
      const pool = WebSocketDwnRpcClient as unknown as {
        connections: Map<string, {
          socket: { send: (data: unknown) => void };
          subscriptions: Map<string, { closed: boolean; currentId: string; lastCursor?: ProgressToken }>;
        }>;
      };
      const [conn] = [...pool.connections.values()];
      expect(conn).toBeDefined();
      const trackedDelta = [...conn.subscriptions.values()].at(-1)!;
      expect(trackedDelta).toBeDefined();
      expect(trackedDelta.lastCursor).toBeUndefined();
      const deltaSubId = trackedDelta.currentId;
      const sentAcksForDelta: unknown[] = [];
      const origSend = conn.socket.send.bind(conn.socket);
      sinon.stub(conn.socket, 'send').callsFake((payload: unknown): void => {
        const msg = payload as { method?: string; subscription?: { id?: string } };
        if (msg?.method === 'rpc.ack' && msg?.subscription?.id === deltaSubId) {
          sentAcksForDelta.push(payload);
        }
        origSend(payload);
      });

      // Inject ONE 503 on the first lazy data read (dataCid filter) for the large >30KB delta.
      const anonApi = (view as unknown as { _anonymousDwn: AnonymousDwnApi })._anonymousDwn;
      const origRead = anonApi.recordsRead.bind(anonApi);
      let injected503 = false;
      sinon.stub(anonApi, 'recordsRead').callsFake(async (target, params) => {
        if (!injected503 && params.filter.dataCid !== undefined) {
          injected503 = true;
          return { status: { code: 503, detail: 'temporary service interruption' } };
        }
        return origRead(target, params);
      });

      // Editor saves a non-inline >30KB delta followed by a dependent small edit.
      const largeDeltaText = 'x'.repeat(36_000);
      await Time.minimalSleep();
      await writeAndPush({
        author          : editorDid.uri, target          : aliceDid.uri, data            : textEncoder.encode(largeDeltaText),
        dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/editor', parentContextId : page.contextId, schema          : def.types.delta.schema,
      });

      await pollUntil(() => {
        expect(injected503).toBe(true);
        expect(terminalErrors).toHaveLength(1);
      });
      expect(terminalErrors[0].code).toBe('SubscriptionDeliveryFailed');
      expect(terminalErrors[0].cursor).toBeDefined();
      expect(terminalErrors[0].detail).toContain('503');
      // Subscription closed before acknowledging or advancing cursor!
      expect(trackedDelta.closed).toBe(true);
      expect(trackedDelta.lastCursor).toBeUndefined();
      expect(sentAcksForDelta).toHaveLength(0);
      expect(conn.subscriptions.has(deltaSubId)).toBe(false);

      // Dependent follow-up delta must NOT be delivered to the failed subscription.
      await Time.minimalSleep();
      await writeAndPush({
        author          : editorDid.uri, target          : aliceDid.uri, data            : textEncoder.encode('!'),
        dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
        moduleRole      : 'notebook/editor', parentContextId : page.contextId, schema          : def.types.delta.schema,
      });
      // Unrelated attachment subscription on the same view remains live and delivers new attachments.
      await Time.minimalSleep();
      await writeAndPush({
        author          : editorDid.uri, target          : aliceDid.uri, data            : textEncoder.encode('sibling-ok'),
        dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/attachment',
        moduleRole      : 'notebook/editor', parentContextId : page.contextId, schema          : def.types.attachment.schema,
      });
      await pollUntil(() => {
        expect(attachmentTexts).toEqual(['sibling-ok']);
      });
      expect(delivered).toEqual(['hello']);
      expect(terminalErrors).toHaveLength(1);

      // Reopening a fresh { initial: true } subscription on the SAME view reconstructs the full document matching a fresh reader.
      const recovered: string[] = [];
      const reopenedSub = await view.subscribe('delta', { initial: true, pagination: { limit: 1 } }, async (event): Promise<void> => {
        if (event.type === 'write') {
          recovered.push(await event.record.data.text());
        }
      });
      const freshView = await anonDwn.records.openPublicAudience({
        from: aliceDid.uri, module: NotebookModule, recordId: page.recordId,
      });
      try {
        const freshTexts = await Promise.all(
          (await freshView.query('delta', { dateSort: DateSort.CreatedAscending })).records.map((r): Promise<string> => r.data.text()),
        );
        expect(recovered).toEqual(['hello', largeDeltaText, '!']);
        expect(recovered).toEqual(freshTexts);
      } finally {
        await freshView.close();
      }
      await reopenedSub.close();
      await attachmentSub.close();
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

  describe('PublicAudienceView unit lifecycle and { initial: true } recovery', () => {
    let NotebookModule: ReturnType<typeof buildNotebookModule>;
    let nb: RecordsWriteMessage;
    let page1: RecordsWriteMessage;
    let page2: RecordsWriteMessage;
    let pageOther: RecordsWriteMessage;
    let delta1: RecordsWriteMessage;
    let delta2: RecordsWriteMessage;
    let delta3: RecordsWriteMessage;
    let delDelta1: RecordsDelete;

    let fakeAnon: AnonymousDwnApi;
    let readStub: sinon.SinonStub;
    let queryStub: sinon.SinonStub;
    let subscribeStub: sinon.SinonStub;

    type StubSubscription = {
      close: sinon.SinonStub;
      getFactory: () => (cursor?: ProgressToken) => Promise<any>;
      getHandler: () => (message: DwnSubscriptionMessage) => Promise<void>;
    };

    const pageReadReply = (recordsWrite: RecordsWriteMessage, initialWrite?: RecordsWriteMessage): RecordsReadReply => ({
      entry  : { data: DataStream.fromBytes(new Uint8Array(0)), initialWrite, recordsWrite },
      status : { code: 200, detail: 'OK' },
    });

    const openStubView = async (): Promise<PublicAudienceView<'delta' | 'attachment'>> => {
      readStub.resolves(pageReadReply(page1));
      return PublicAudienceView.open(fakeAnon, { from: aliceDid.uri, module: NotebookModule, recordId: page1.recordId });
    };

    const stubSubscribe = (overrides?: Partial<RecordsSubscribeReply>): StubSubscription => {
      const close = sinon.stub().resolves();
      let capturedHandler: ((message: DwnSubscriptionMessage) => Promise<void>) | undefined;
      let capturedFactory: ((cursor?: ProgressToken) => Promise<any>) | undefined;
      subscribeStub.callsFake(async (_target, params, handler): Promise<RecordsSubscribeReply> => {
        capturedHandler = handler;
        capturedFactory = params.resubscribeFactory;
        return {
          entries      : [],
          status       : { code: 200, detail: 'OK' },
          subscription : { close, id: `sub-${crypto.randomUUID()}` },
          ...overrides,
        };
      });
      return {
        close,
        getFactory : (): (cursor?: ProgressToken) => Promise<any> => capturedFactory!,
        getHandler : (): (message: DwnSubscriptionMessage) => Promise<void> => capturedHandler!,
      };
    };

    beforeAll(async () => {
      NotebookModule = buildNotebookModule(`https://example.com/unit-view/${crypto.randomUUID()}`);
      const def = NotebookModule.definition;
      await harness.agent.dwn.processRequest({
        author: aliceDid.uri, target: aliceDid.uri, messageType: DwnInterface.ModulesConfigure, messageParams: { definition: def },
      });
      nb = (await harness.agent.dwn.processRequest({
        author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
        messageParams : { data: textEncoder.encode('{}'), dataFormat: 'application/json', module: def.module, modulePath: 'notebook', schema: def.types.notebook.schema },
      })).message!;
      page1 = (await harness.agent.dwn.processRequest({
        author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
        messageParams : { data: textEncoder.encode('{"title":"v1"}'), dataFormat: 'application/json', module: def.module, modulePath: 'notebook/page', parentContextId: nb.contextId, published: true, schema: def.types.page.schema },
      })).message!;
      await Time.minimalSleep();
      page2 = (await harness.agent.dwn.processRequest({
        author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data            : textEncoder.encode('{"title":"v2"}'), dataFormat      : 'application/json',
          dateCreated     : page1.descriptor.dateCreated,
          module          : def.module, modulePath      : 'notebook/page', parentContextId : nb.contextId,
          published       : true, recordId        : page1.recordId, schema          : def.types.page.schema,
        },
      })).message!;
      pageOther = (await harness.agent.dwn.processRequest({
        author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
        messageParams : { data: textEncoder.encode('{"title":"Other"}'), dataFormat: 'application/json', module: def.module, modulePath: 'notebook/page', parentContextId: nb.contextId, published: true, schema: def.types.page.schema },
      })).message!;
      const writeDelta = async (text: string): Promise<RecordsWriteMessage> => (await harness.agent.dwn.processRequest({
        author        : aliceDid.uri, target        : aliceDid.uri, messageType   : DwnInterface.RecordsWrite,
        messageParams : { data: textEncoder.encode(text), dataFormat: 'application/octet-stream', module: def.module, modulePath: 'notebook/page/delta', parentContextId: page1.contextId, schema: def.types.delta.schema },
      })).message!;
      delta1 = await writeDelta('d1');
      delta2 = await writeDelta('d2');
      delta3 = await writeDelta('d3');
      delDelta1 = await RecordsDelete.create({ recordId: delta1.recordId, signer: await signerForDid(aliceDid) });
    });

    beforeEach(() => {
      readStub = sinon.stub();
      queryStub = sinon.stub();
      subscribeStub = sinon.stub();
      fakeAnon = {
        didResolver      : harness.agent.did,
        recordsCount     : sinon.stub(),
        recordsQuery     : queryStub,
        recordsRead      : readStub,
        recordsSubscribe : subscribeStub,
      } as unknown as AnonymousDwnApi;
    });

    it('rejects non-$publicAudience root paths and cancels unread member streams on close', async () => {
      let cancelledOnReject = false;
      readStub.resolves({
        entry  : { data: new ReadableStream({ cancel(): void { cancelledOnReject = true; } }), recordsWrite: nb },
        status : { code: 200, detail: 'OK' },
      } as RecordsReadReply);
      await expect(PublicAudienceView.open(fakeAnon, { from: aliceDid.uri, module: NotebookModule, recordId: nb.recordId }))
        .rejects.toThrow('does not declare $publishable and $publicAudience');
      expect(cancelledOnReject).toBe(true);

      const view = await openStubView();
      let memberStreamCancelled = false;
      readStub.resolves({
        entry  : { data: new ReadableStream({ cancel(): void { memberStreamCancelled = true; } }), recordsWrite: delta1 },
        status : { code: 200, detail: 'OK' },
      });
      const unreadMember = await view.read('delta', delta1.recordId);
      await view.close();
      await expect(unreadMember.record!.data.bytes()).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
      expect(memberStreamCancelled).toBe(true);
    });

    it('forwards raw subscription events, refreshes view.page on newer updates, and closes on withdrawal or mismatched root', async () => {
      const view = await openStubView();
      const sub = stubSubscribe();
      const events: PublicAudienceSubscriptionEvent[] = [];
      const subRes = await view.subscribe('delta', (e): void => { events.push(e); });
      expect(subRes.subscription).toBeDefined();

      await sub.getHandler()({ cursor: makeCursor('1'), type: 'eose' });
      await sub.getHandler()({ type: 'disconnected' });
      await sub.getHandler()({ attempt: 1, type: 'reconnecting' });
      await sub.getHandler()({ cursor: makeCursor('2'), event: { initialWrite: delta1, message: delDelta1.message }, type: 'event' });
      await sub.getHandler()({ type: 'reconnected' });
      await sub.getHandler()({ cursor: makeCursor('3'), error: { code: 'TransientError', detail: 'boom' }, type: 'error' });
      expect(events.map((e): string => e.type)).toEqual(['eose', 'disconnected', 'reconnecting', 'delete', 'reconnected', 'error']);

      // Reconnect re-verification with same page (not newer) cancels unused stream; newer page2 refreshes view.page.
      let staleCancelled = false;
      readStub.resolves({
        entry  : { data: new ReadableStream({ cancel(): void { staleCancelled = true; } }), recordsWrite: page1 },
        status : { code: 200, detail: 'OK' },
      });
      const [r1, r2] = await Promise.all([sub.getFactory()(makeCursor('2')), sub.getFactory()(makeCursor('2'))]);
      expect((r1.descriptor as any).publicAudience).toBe(true);
      expect((r2.descriptor as any).publicAudience).toBe(true);
      expect(staleCancelled).toBe(true);

      readStub.resolves(pageReadReply(page2, page1));
      await sub.getFactory()(makeCursor('3'));
      expect(view.page.timestamp).toBe(page2.descriptor.messageTimestamp);

      // Reconnect re-verification when withdrawn closes view, emits access-lost once, and ignores post-close events.
      readStub.resolves({ status: { code: 404, detail: 'Not Found' } });
      await expect(sub.getFactory()(makeCursor('4'))).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
      expect(sub.close.calledOnce).toBe(true);
      expect(events.at(-1)).toMatchObject({ type: 'error', error: { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed } });
      await sub.getHandler()({ type: 'reconnected' });
      await sub.getHandler()({
        cursor : makeCursor('5'),
        error  : { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed, detail: 'dup' },
        type   : 'error',
      });
      expect(events.filter((e): boolean => e.type === 'error' && e.error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed))
        .toHaveLength(1);

      // Reconnect with mismatched root page rejects and closes view.
      const view2 = await openStubView();
      const sub2 = stubSubscribe();
      await view2.subscribe('delta', (): void => {});
      readStub.resolves(pageReadReply(pageOther));
      await expect(sub2.getFactory()()).rejects.toThrow();
      expect(sub2.close.calledOnce).toBe(true);
    });

    it('fences view.close() races against in-flight subscribe, reverifyPublishedPage, and read', async () => {
      // View closed while recordsSubscribe is in-flight closes the returned remote subscription immediately.
      const viewSubRace = await openStubView();
      const closeMidFlight = sinon.stub().resolves();
      subscribeStub.callsFake(async (): Promise<RecordsSubscribeReply> => {
        await viewSubRace.close();
        return { entries: [], status: { code: 200, detail: 'OK' }, subscription: { close: closeMidFlight, id: 'sub-4' } };
      });
      const midRes = await viewSubRace.subscribe('delta', (): void => {});
      expect(midRes.subscription).toBeUndefined();
      expect(closeMidFlight.calledOnce).toBe(true);

      // view.close() racing with reverifyPublishedPage (returning newer page2) cancels fetched.data and keeps view closed.
      const viewReverifyRace = await openStubView();
      const subReverify = stubSubscribe();
      const raceEvents: PublicAudienceSubscriptionEvent[] = [];
      await viewReverifyRace.subscribe('delta', (event): void => { raceEvents.push(event); });

      let resolveReverifyRead!: (value: RecordsReadReply) => void;
      let reverifyStreamCancelled = false;
      readStub.returns(new Promise<RecordsReadReply>((resolve) => { resolveReverifyRead = resolve; }));
      const reverifyAttempt = subReverify.getFactory()(makeCursor('8'));
      await viewReverifyRace.close();
      resolveReverifyRead({
        entry: {
          data         : new ReadableStream({ cancel(): void { reverifyStreamCancelled = true; } }),
          initialWrite : page1,
          recordsWrite : page2,
        },
        status: { code: 200, detail: 'OK' },
      });
      await expect(reverifyAttempt).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
      expect(reverifyStreamCancelled).toBe(true);
      expect(raceEvents).toHaveLength(0);
      await expect(viewReverifyRace.query('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);

      // view.close() racing with view.read() cancels reply.entry.data and rejects with PublicAudienceAccessLostError.
      const viewReadRace = await openStubView();
      let resolveInFlightRead!: (value: RecordsReadReply) => void;
      let inFlightReadStreamCancelled = false;
      readStub.returns(new Promise<RecordsReadReply>((resolve) => { resolveInFlightRead = resolve; }));
      const readAttempt = viewReadRace.read('delta', delta1.recordId);
      await viewReadRace.close();
      resolveInFlightRead({
        entry  : { data: new ReadableStream({ cancel(): void { inFlightReadStreamCancelled = true; } }), recordsWrite: delta1 },
        status : { code: 200, detail: 'OK' },
      });
      await expect(readAttempt).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
      expect(inFlightReadStreamCancelled).toBe(true);
    });

    it('handles { initial: true } pagination, overlap dedup, eose, cursor-present reconnect, progress-gap recovery, and withdrawal', async () => {
      const view = await openStubView();
      const subHandlers: ((m: DwnSubscriptionMessage) => Promise<void>)[] = [];
      const subCloses: sinon.SinonStub[] = [];
      subscribeStub.callsFake(async (_t, _p, h): Promise<RecordsSubscribeReply> => {
        subHandlers.push(h);
        const closeStub = sinon.stub().resolves();
        subCloses.push(closeStub);
        if (subHandlers.length === 1) {
          return {
            cursor       : { messageCid: 'c1', value: 'v1' },
            entries      : [delta1],
            status       : { code: 200, detail: 'OK' },
            subscription : { close: closeStub, id: 'init-sub-1' },
          };
        }
        return {
          entries      : [delta1, delta2, delta3],
          status       : { code: 200, detail: 'OK' },
          subscription : { close: closeStub, id: 'init-sub-2' },
        };
      });
      // Inject a buffered live overlap write (delta2) while draining cursor page 2 to verify buffering + deduplication.
      queryStub.callsFake(async () => {
        await subHandlers[0]({ cursor: makeCursor('10'), event: { message: delta2 }, type: 'event' });
        return { entries: [delta2], status: { code: 200, detail: 'OK' } };
      });

      const initEvents: PublicAudienceSubscriptionEvent[] = [];
      const initSub = await view.subscribe('delta', { initial: true, pagination: { limit: 1 } }, (event): void => {
        initEvents.push(event);
      });
      expect(initEvents.filter((e): boolean => e.type === 'write').map((e): string => (e as { record: { id: string } }).record.id))
        .toEqual([delta1.recordId, delta2.recordId]);

      // Forward eose and disconnected events cleanly; cursor-present reconnect skips redundant query.
      await subHandlers[0]({ cursor: makeCursor('10b'), type: 'eose' });
      await subHandlers[0]({ type: 'disconnected' });
      const queryCallsBeforeReconnected = queryStub.callCount;
      await subHandlers[0]({ type: 'reconnected' });
      expect(queryStub.callCount).toBe(queryCallsBeforeReconnected);
      expect(initEvents.slice(-3).map((e): string => e.type)).toEqual(['eose', 'disconnected', 'reconnected']);

      // Delete clears seenWrites; terminal 410 progress gap opens fresh sub 2, delivers delta3 (deduping delta2), emits reconnected.
      await subHandlers[0]({ cursor: makeCursor('11'), event: { initialWrite: delta1, message: delDelta1.message }, type: 'event' });
      await subHandlers[0]({
        cursor : makeCursor('11'),
        error  : { code: 'SubscriptionRecoveryFailed', detail: 'resubscription failed: 410 Progress token gap' },
        type   : 'error',
      });
      await pollUntil(() => {
        expect(subHandlers).toHaveLength(2);
        expect(subCloses[0].calledOnce).toBe(true);
        expect(initEvents.some((e): boolean => e.type === 'write' && e.record.id === delta3.recordId)).toBe(true);
        expect(initEvents.at(-1)?.type).toBe('reconnected');
      });

      // Withdrawal on active { initial: true } subscription closes view, surfaces error once, and does NOT retry.
      await subHandlers[1]({
        cursor : makeCursor('12'),
        error  : { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed, detail: 'withdrawn' },
        type   : 'error',
      });
      await pollUntil(() => {
        expect(initEvents.at(-1)).toMatchObject({
          type  : 'error',
          error : { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed },
        });
      });
      expect(subHandlers).toHaveLength(2);
      await expect(view.query('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
      await initSub.close();
    });

    it('handles { initial: true } initial 404/500, mid-hydration withdrawal, reconnect drain failures, and pre-cursor reconnect races', async () => {
      // 500 on initial open keeps view open; non-gap live error stops sub without retry; progress gap on withdrawn page closes view.
      const view = await openStubView();
      subscribeStub.resolves({ status: { code: 500, detail: 'Server Error' } });
      await expect(view.subscribe('delta', { initial: true }, (): void => {})).rejects.toThrow('subscribe failed (500');

      const sub1 = stubSubscribe();
      const events1: PublicAudienceSubscriptionEvent[] = [];
      await view.subscribe('delta', { initial: true }, (e): void => { events1.push(e); });
      await sub1.getHandler()({ cursor: makeCursor('1'), error: { code: 'PublicAudienceVerificationFailed', detail: 'bad sig' }, type: 'error' });
      expect(sub1.close.called).toBe(true);
      expect(events1.at(-1)).toMatchObject({ type: 'error', error: { code: 'PublicAudienceVerificationFailed' } });

      const sub2 = stubSubscribe();
      const events2: PublicAudienceSubscriptionEvent[] = [];
      await view.subscribe('delta', { initial: true }, (e): void => { events2.push(e); });
      readStub.resolves({ status: { code: 404, detail: 'Not Found' } });
      await sub2.getHandler()({ cursor: makeCursor('2'), error: { code: 'ProgressGap', detail: 'gap' }, type: 'error' });
      await pollUntil(() => {
        expect(events2.at(-1)).toMatchObject({
          type  : 'error',
          error : { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed },
        });
      });
      await expect(view.query('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);

      // 404 on initial open closes the view itself.
      const viewOpen404 = await openStubView();
      subscribeStub.resolves({ status: { code: 404, detail: 'Not Found' } });
      await expect(viewOpen404.subscribe('delta', { initial: true }, (): void => {})).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
      await expect(viewOpen404.query('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);

      // 404 during initial pagination drain closes both the view and the opened subscription.
      const viewDrain404 = await openStubView();
      const subDrain404 = stubSubscribe({ cursor: { messageCid: 'c8d', value: 'v8d' }, entries: [delta1] });
      queryStub.resolves({ status: { code: 404, detail: 'Not Found' } });
      await expect(viewDrain404.subscribe('delta', { initial: true }, (): void => {})).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
      expect(subDrain404.close.calledOnce).toBe(true);
      await expect(viewDrain404.query('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);

      // Pre-cursor reconnect re-drain: 500 surfaces SubscriptionRecoveryFailed without closing view; 404 closes view.
      const viewDrainErr = await openStubView();
      const subDrainErr = stubSubscribe();
      const drainErrEventsA: PublicAudienceSubscriptionEvent[] = [];
      await viewDrainErr.subscribe('delta', { initial: true }, (e): void => { drainErrEventsA.push(e); });
      queryStub.resolves({ status: { code: 500, detail: 'Temporary Error' } });
      await subDrainErr.getHandler()({ type: 'reconnected' });
      await pollUntil(() => {
        expect(drainErrEventsA.at(-1)).toMatchObject({ type: 'error', error: { code: 'SubscriptionRecoveryFailed' } });
      });
      const drainErrEventsB: PublicAudienceSubscriptionEvent[] = [];
      await viewDrainErr.subscribe('delta', { initial: true }, (e): void => { drainErrEventsB.push(e); });
      queryStub.resolves({ status: { code: 404, detail: 'Not Found' } });
      await subDrainErr.getHandler()({ type: 'reconnected' });
      await pollUntil(() => {
        expect(drainErrEventsB.at(-1)).toMatchObject({
          type  : 'error',
          error : { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed },
        });
      });
      await expect(viewDrainErr.query('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);

      // Withdrawal arriving mid-hydration rejects initial subscribe() with RecordsSubscribeDeliveryAuthorizationFailed.
      const viewMidWithdraw = await openStubView();
      const subMidWithdraw = stubSubscribe({ cursor: { messageCid: 'c10', value: 'v10' }, entries: [delta1] });
      queryStub.callsFake(async () => {
        await subMidWithdraw.getHandler()({
          cursor : makeCursor('99'),
          error  : { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed, detail: 'withdrawn mid-hydration' },
          type   : 'error',
        });
        return { entries: [delta2], status: { code: 200, detail: 'OK' } };
      });
      try {
        await viewMidWithdraw.subscribe('delta', { initial: true }, (): void => {});
        expect.unreachable('expected mid-hydration withdrawal to reject subscribe()');
      } catch (error) {
        expect(error).toBeInstanceOf(PublicAudienceAccessLostError);
        expect((error as PublicAudienceAccessLostError).code).toBe(DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed);
      }

      // Pre-cursor reconnect race: live cursor write before or adjacent to 'reconnected' after resubscribeFactory(undefined)
      // must still run drainQueryPages and recover missed outage writes (delta2), while cursor-present reconnect skips query.
      queryStub.resolves({ entries: [delta1, delta2, delta3], status: { code: 200, detail: 'OK' } });

      const viewRaceA = await openStubView();
      const subRaceA = stubSubscribe({ entries: [delta1] });
      const raceAEvents: PublicAudienceSubscriptionEvent[] = [];
      await viewRaceA.subscribe('delta', { initial: true }, (e): void => { raceAEvents.push(e); });
      await subRaceA.getFactory()(undefined);
      const queryBeforeRaceA = queryStub.callCount;
      await Promise.all([
        subRaceA.getHandler()({ cursor: makeCursor('20'), event: { message: delta3 }, type: 'event' }),
        subRaceA.getHandler()({ type: 'reconnected' }),
      ]);
      expect(queryStub.callCount).toBe(queryBeforeRaceA + 1);
      expect(raceAEvents.filter((e): boolean => e.type === 'write').map((e): string => (e as { record: { id: string } }).record.id))
        .toEqual([delta1.recordId, delta3.recordId, delta2.recordId]);
      expect(raceAEvents.at(-1)?.type).toBe('reconnected');

      const viewRaceB = await openStubView();
      const subRaceB = stubSubscribe({ entries: [delta1] });
      const raceBEvents: PublicAudienceSubscriptionEvent[] = [];
      await viewRaceB.subscribe('delta', { initial: true }, (e): void => { raceBEvents.push(e); });
      await subRaceB.getFactory()(undefined);
      const queryBeforeRaceB = queryStub.callCount;
      await Promise.all([
        subRaceB.getHandler()({ type: 'reconnected' }),
        subRaceB.getHandler()({ cursor: makeCursor('21'), event: { message: delta3 }, type: 'event' }),
      ]);
      expect(queryStub.callCount).toBe(queryBeforeRaceB + 1);
      expect(raceBEvents.filter((e): boolean => e.type === 'write').map((e): string => (e as { record: { id: string } }).record.id))
        .toEqual([delta1.recordId, delta2.recordId, delta3.recordId]);

      await subRaceB.getFactory()(makeCursor('21'));
      const queryBeforeCursorReconn = queryStub.callCount;
      await subRaceB.getHandler()({ type: 'reconnected' });
      expect(queryStub.callCount).toBe(queryBeforeCursorReconn);
      await viewRaceA.close();
      await viewRaceB.close();
    });

    it('handles live, hydration, and recovery callback rejections without marking failed writes seen or closing the view', async () => {
      // 1. Live write callback rejection closes ONLY that managed sub, emits one terminal error (even if error callback throws),
      // propagates SubscriptionHandlerTerminalError, leaves view open, and does not mark the failed write seen.
      const viewLive = await openStubView();
      const subLive = stubSubscribe({ entries: [delta1] });
      const liveEvents: PublicAudienceSubscriptionEvent[] = [];
      await viewLive.subscribe('delta', { initial: true }, (event): void => {
        liveEvents.push(event);
        if (event.type === 'write' && event.record.id === delta2.recordId) {
          throw new Error('503 lazy read failed');
        }
        if (event.type === 'error') {
          throw new Error('error callback throw is swallowed');
        }
      });
      await expect(subLive.getHandler()({ cursor: makeCursor('30'), event: { message: delta2 }, type: 'event' }))
        .rejects.toBeInstanceOf(SubscriptionHandlerTerminalError);
      expect(subLive.close.calledOnce).toBe(true);
      expect(liveEvents.at(-1)).toMatchObject({
        cursor : makeCursor('30'),
        error  : { code: 'SubscriptionDeliveryFailed', detail: '503 lazy read failed' },
        type   : 'error',
      });
      // Subsequent queued frame is ignored and the view itself remains open.
      await subLive.getHandler()({ cursor: makeCursor('31'), event: { message: delta3 }, type: 'event' });
      expect(liveEvents.filter((e): boolean => e.type === 'error')).toHaveLength(1);

      // 2. Live delete callback rejection also closes sub, emits terminal error, and throws SubscriptionHandlerTerminalError.
      const subDelFail = stubSubscribe({ entries: [delta1] });
      const delEvents: PublicAudienceSubscriptionEvent[] = [];
      await viewLive.subscribe('delta', { initial: true }, (event): void => {
        delEvents.push(event);
        if (event.type === 'delete') {
          throw new Error('delete handler failed');
        }
      });
      await expect(subDelFail.getHandler()({
        cursor : makeCursor('32'),
        event  : { initialWrite: delta1, message: delDelta1.message },
        type   : 'event',
      })).rejects.toBeInstanceOf(SubscriptionHandlerTerminalError);
      expect(subDelFail.close.calledOnce).toBe(true);
      expect(delEvents.at(-1)).toMatchObject({
        cursor : makeCursor('32'),
        error  : { code: 'SubscriptionDeliveryFailed', detail: 'delete handler failed' },
        type   : 'error',
      });

      // 3. Callback rejection after sub.close() raced mid-callback emits NO spurious error but still throws SubscriptionHandlerTerminalError.
      const subCloseRace = stubSubscribe();
      const closeRaceEvents: PublicAudienceSubscriptionEvent[] = [];
      let rejectCallback!: (err: Error) => void;
      const managedCloseRace = await viewLive.subscribe('delta', { initial: true }, (event): Promise<void> | void => {
        closeRaceEvents.push(event);
        if (event.type === 'write') {
          return new Promise<void>((_resolve, reject) => { rejectCallback = reject; });
        }
      });
      const inflightWrite = subCloseRace.getHandler()({ cursor: makeCursor('33'), event: { message: delta2 }, type: 'event' });
      await pollUntil(() => expect(rejectCallback).toBeDefined());
      await managedCloseRace.close();
      rejectCallback(new Error('aborted after close'));
      await expect(inflightWrite).rejects.toBeInstanceOf(SubscriptionHandlerTerminalError);
      expect(closeRaceEvents.filter((e): boolean => e.type === 'error')).toHaveLength(0);

      // 4. Initial hydration callback rejection (snapshot write & buffered overlap write) closes raw sub and leaves view open.
      const subSnapFail = stubSubscribe({ entries: [delta1] });
      await expect(viewLive.subscribe('delta', { initial: true }, (): void => {
        throw new Error('snapshot callback failed');
      })).rejects.toThrow('snapshot callback failed');
      expect(subSnapFail.close.calledOnce).toBe(true);

      const subBufFail = stubSubscribe({ cursor: { messageCid: 'cb1', value: 'vb1' }, entries: [delta1] });
      queryStub.callsFake(async () => {
        await subBufFail.getHandler()({ cursor: makeCursor('34'), event: { message: delta3 }, type: 'event' });
        return { entries: [delta2], status: { code: 200, detail: 'OK' } };
      });
      await expect(viewLive.subscribe('delta', { initial: true }, (event): void => {
        if (event.type === 'write' && event.record.id === delta3.recordId) {
          throw new Error('buffered overlap callback failed');
        }
      })).rejects.toThrow('buffered overlap callback failed');
      expect(subBufFail.close.calledOnce).toBe(true);

      // 5. Reconnect recovery callback rejection (pre-cursor drain & progress-gap re-hydration) closes sub, emits one error, leaves view open.
      const subReconnFail = stubSubscribe({ entries: [delta1] });
      queryStub.resolves({ entries: [delta1, delta2], status: { code: 200, detail: 'OK' } });
      const reconnFailEvents: PublicAudienceSubscriptionEvent[] = [];
      await viewLive.subscribe('delta', { initial: true }, (event): void => {
        reconnFailEvents.push(event);
        if (event.type === 'write' && event.record.id === delta2.recordId) {
          throw new Error('reconnect drain callback failed');
        }
      });
      await subReconnFail.getHandler()({ type: 'reconnected' });
      expect(subReconnFail.close.calledOnce).toBe(true);
      expect(reconnFailEvents.at(-1)).toMatchObject({
        error : { code: 'SubscriptionRecoveryFailed', detail: 'reconnect drain callback failed' },
        type  : 'error',
      });

      // View is still open after all managed subscription callback failures.
      queryStub.resolves({ entries: [delta1, delta2], status: { code: 200, detail: 'OK' } });
      expect((await viewLive.query('delta')).records).toHaveLength(2);
      await viewLive.close();
    });
  });
});
