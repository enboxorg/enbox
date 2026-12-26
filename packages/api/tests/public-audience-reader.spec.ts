import type { AnonymousReadPublishedPublicAudienceRootReply } from '@enbox/agent';
import type { DwnSubscriptionMessage } from '@enbox/dwn-clients';
import type { PublicAudienceSubscriptionEvent } from '../src/public-audience-view.js';
import type { BearerDid, DidResolver } from '@enbox/dids';
import type { ModuleDefinition, ProgressToken, RecordsDeleteMessage, RecordsReadReply, RecordsSubscribeReply, RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { rmSync } from 'node:fs';
import { AnonymousDwnApi, createGrantKeyRecordsForGrants, DwnInterface, EnboxUserAgent } from '@enbox/agent';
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
  Records,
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
            $actions        : [{ role: 'notebook/admin', can: ['read'] }, { role: 'notebook/editor', can: ['read'] }],
            delta           : {
              $immutable : true,
              $squash    : true,
              $actions   : [{ role: 'notebook/admin', can: ['read', 'create', 'squash'] }, { role: 'notebook/editor', can: ['read', 'create'] }],
            },
            attachment   : { $immutable: true, $actions: [{ role: 'notebook/admin', can: ['read', 'create'] }, { role: 'notebook/editor', can: ['read', 'create'] }] },
            privateNote  : { $actions: [{ role: 'notebook/editor', can: ['read', 'create'] }] },
            livePresence : { $actions: [{ role: 'notebook/editor', can: ['read', 'create'] }] },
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
  let harness: PlatformAgentTestHarness;
  let aliceDid: BearerDid;
  let editorDid: BearerDid;
  let adminDid: BearerDid;
  let delegateDid: BearerDid;

  beforeAll(async () => {
    harness = await PlatformAgentTestHarness.setup({ agentClass: EnboxUserAgent, agentStores: 'dwn', testDataLocation });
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
  });

  async function pushMessage(target: string, message: any): Promise<void> {
    const messageType = `${message.descriptor.interface}${message.descriptor.method}` as DwnInterface;
    const messageCid = await Message.getCid(message);
    const { reply } = await harness.agent.dwn.sendRequest({ author: target, messageCid, messageType, target });
    if (![200, 202, 204, 409].includes(reply.status.code)) {
      throw new Error(`pushMessage(${messageType}) failed: ${reply.status.code} ${reply.status.detail}`);
    }
  }

  async function writeLocal(messageParams: Record<string, unknown>, opts?: { author?: string; granteeDid?: string }): Promise<RecordsWriteMessage> {
    const data = messageParams.data as Uint8Array | undefined;
    const { message, reply } = await harness.agent.dwn.processRequest({
      author        : opts?.author ?? aliceDid.uri,
      dataStream    : data === undefined ? undefined : new Blob([data]),
      granteeDid    : opts?.granteeDid,
      messageParams : messageParams as any,
      messageType   : DwnInterface.RecordsWrite,
      target        : aliceDid.uri,
    });
    if (![202, 204].includes(reply.status.code)) {
      throw new Error(`writeLocal(${String(messageParams.modulePath)}) failed: ${reply.status.code} ${reply.status.detail}`);
    }
    return message!;
  }

  async function writeAndPush(messageParams: Record<string, unknown>, opts?: { author?: string; granteeDid?: string }): Promise<RecordsWriteMessage> {
    const message = await writeLocal(messageParams, opts);
    if (message.encryption !== undefined) {
      const { reply: recQ } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        messageParams : { filter: { module: message.descriptor.module, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH } },
        messageType   : DwnInterface.RecordsQuery,
        target        : aliceDid.uri,
      });
      for (const entry of recQ.entries ?? []) {
        await pushMessage(aliceDid.uri, entry);
      }
    }
    await pushMessage(aliceDid.uri, message);
    return message;
  }

  async function setupLiveNotebook(prefix: string, name: string): Promise<{
    NotebookModule: ReturnType<typeof buildNotebookModule>;
    def: ReturnType<typeof buildNotebookModule>['definition'];
    notebook: RecordsWriteMessage;
    setPagePublished: (
      page: RecordsWriteMessage, published: boolean, extra?: { delegatedGrant?: any; granteeDid?: string },
    ) => Promise<RecordsWriteMessage>;
    writeAttachment: (
      page: RecordsWriteMessage, data: string | Uint8Array, opts?: { author?: string; moduleRole?: string },
    ) => Promise<RecordsWriteMessage>;
    writeChild: (page: RecordsWriteMessage, type: 'livePresence' | 'privateNote', data: string, dataFormat: string) => Promise<RecordsWriteMessage>;
    writeDelta: (
      page: RecordsWriteMessage, data: string | Uint8Array, opts?: { author?: string; moduleRole?: string; squash?: boolean },
    ) => Promise<RecordsWriteMessage>;
    writePage: (title: string, opts?: { published?: boolean }) => Promise<RecordsWriteMessage>;
  }> {
    const NotebookModule = buildNotebookModule(`https://example.com/${prefix}/${crypto.randomUUID()}`);
    const def = NotebookModule.definition;

    const { message: modMsg, reply: modReply } = await harness.agent.dwn.processRequest({
      author: aliceDid.uri, messageParams: { definition: def }, messageType: DwnInterface.ModulesConfigure, target: aliceDid.uri,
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
      data: textEncoder.encode(JSON.stringify({ name })), dataFormat: 'application/json', module: def.module, modulePath: 'notebook', schema: def.types.notebook.schema,
    });
    await writeAndPush({
      data            : textEncoder.encode(JSON.stringify({ name: 'Admin' })), dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/admin',
      parentContextId : notebook.contextId, recipient       : adminDid.uri, schema          : def.types.admin.schema,
    });
    await writeAndPush({
      data            : textEncoder.encode(JSON.stringify({ name: 'Editor' })), dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/editor',
      parentContextId : notebook.contextId, recipient       : editorDid.uri, schema          : def.types.editor.schema,
    });

    const toBytes = (data: string | Uint8Array): Uint8Array => typeof data === 'string' ? textEncoder.encode(data) : data;
    const writePage = (title: string, opts?: { published?: boolean }): Promise<RecordsWriteMessage> => writeAndPush({
      data            : textEncoder.encode(JSON.stringify({ title })), dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/page',
      parentContextId : notebook.contextId, published       : opts?.published, schema          : def.types.page.schema,
    });
    const setPagePublished = async (
      page: RecordsWriteMessage, published: boolean, extra?: { delegatedGrant?: any; granteeDid?: string },
    ): Promise<RecordsWriteMessage> => {
      await Time.minimalSleep();
      return writeAndPush({
        dataCid         : page.descriptor.dataCid, dataFormat      : page.descriptor.dataFormat, dataSize        : page.descriptor.dataSize,
        dateCreated     : page.descriptor.dateCreated, datePublished   : published ? undefined : page.descriptor.datePublished,
        delegatedGrant  : extra?.delegatedGrant, encryption      : page.encryption, module          : def.module, modulePath      : 'notebook/page',
        parentContextId : notebook.contextId, published, recordId        : page.recordId, schema          : def.types.page.schema,
      }, { granteeDid: extra?.granteeDid });
    };
    const writeDelta = (
      page: RecordsWriteMessage, data: string | Uint8Array, opts?: { author?: string; moduleRole?: string; squash?: boolean },
    ): Promise<RecordsWriteMessage> => writeAndPush({
      data            : toBytes(data), dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
      moduleRole      : opts?.moduleRole, parentContextId : page.contextId, schema          : def.types.delta.schema, squash          : opts?.squash,
    }, { author: opts?.author });
    const writeAttachment = (
      page: RecordsWriteMessage, data: string | Uint8Array, opts?: { author?: string; moduleRole?: string },
    ): Promise<RecordsWriteMessage> => writeAndPush({
      data            : toBytes(data), dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/attachment',
      moduleRole      : opts?.moduleRole, parentContextId : page.contextId, schema          : def.types.attachment.schema,
    }, { author: opts?.author });
    const writeChild = (
      page: RecordsWriteMessage, type: 'livePresence' | 'privateNote', data: string, dataFormat: string,
    ): Promise<RecordsWriteMessage> => writeAndPush({
      data            : textEncoder.encode(data), dataFormat, module          : def.module, modulePath      : `notebook/page/${type}`,
      parentContextId : page.contextId, schema          : def.types[type].schema,
    });

    return { NotebookModule, def, notebook, setPagePublished, writeAttachment, writeChild, writeDelta, writePage };
  }

  it('executes the full Section 7 acceptance scenario over real HTTP JSON-RPC + WebSocket against a live DWN server', async () => {
    const {
      NotebookModule, def, notebook, setPagePublished, writeAttachment, writeChild, writeDelta, writePage,
    } = await setupLiveNotebook('e2e-notebook', 'Notesd');

    // Step 1: Private pages A & B, deltas, >30KB attachment (lazy!), unlisted privateNote & livePresence.
    const pageA = await writePage('Public Spec');
    const pageB = await writePage('Private Draft');
    const deltaA1 = await writeDelta(pageA, 'line-1:hello');
    const largeAttachmentBytes = new Uint8Array(36_000).map((_, idx): number => idx % 251);
    const attachmentA1 = await writeAttachment(pageA, largeAttachmentBytes);
    const privateSiblingA = await writeChild(pageA, 'privateNote', 'unlisted-secret', 'text/plain');
    await writeChild(pageA, 'livePresence', JSON.stringify({ cursor: 4 }), 'application/json');
    await writeDelta(pageB, 'page-b-delta');

    // Fresh anonymous reader fails before publishing.
    const { dwn: anonDwn } = Enbox.anonymous();
    await expect(anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageA.recordId,
    })).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    expect((await anonDwn.records.read({ from: aliceDid.uri, filter: { recordId: deltaA1.recordId } })).status.code).toBe(401);

    // Step 2: Publish page A (1 metadata write; children & page B untouched) and open via openPublicAudience.
    const publishedPageA = await setPagePublished(pageA, true);
    const view = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageA.recordId,
    });
    expect(await view.page.data.json()).toEqual({ title: 'Public Spec' });

    const initialDeltas = await view.query('delta', { dateSort: DateSort.CreatedAscending });
    expect(initialDeltas.status.code).toBe(200);
    expect(initialDeltas.records).toHaveLength(1);
    expect(initialDeltas.records[0].dataCid).toBe(deltaA1.descriptor.dataCid);
    expect(await initialDeltas.records[0].data.text()).toBe('line-1:hello');
    expect((await view.count('delta')).count).toBe(1);

    const readAttachment = await view.read('attachment', attachmentA1.recordId);
    expect(readAttachment.status.code).toBe(200);
    expect(await readAttachment.record!.data.bytes()).toEqual(largeAttachmentBytes);

    // Lazy >30KB attachment fetch through query (not inlined!) exercises scoped lazy ReadOnlyRecord re-fetch.
    const queriedAttachments = await view.query('attachment');
    expect(queriedAttachments.records).toHaveLength(1);
    expect(await queriedAttachments.records[0].data.bytes()).toEqual(largeAttachmentBytes);

    // Page B, unlisted children, and broad anonymous discovery remain inaccessible.
    await expect(anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageB.recordId,
    })).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    await expect(view.query('privateNote' as any)).rejects.toThrow('not listed in $publicAudience');
    await expect(view.query('livePresence' as any)).rejects.toThrow('not listed in $publicAudience');
    expect((await anonDwn.records.read({ from: aliceDid.uri, filter: { recordId: privateSiblingA.recordId } })).status.code).toBe(401);
    expect((await anonDwn.records.query({ from: aliceDid.uri, filter: { module: def.module, modulePath: 'notebook/page/delta' } })).records).toHaveLength(0);

    // Step 3: Live WS subscription -> collaborator editor saves delta 2 & attachment, admin squashes -> live & fresh readers converge.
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
    await writeDelta(pageA, 'line-2:editor', { author: editorDid.uri, moduleRole: 'notebook/editor' });
    await Time.minimalSleep();
    const attachmentA2Bytes = textEncoder.encode('editor-attachment-2');
    const attachmentA2 = await writeAttachment(pageA, attachmentA2Bytes, { author: editorDid.uri, moduleRole: 'notebook/editor' });
    await Time.minimalSleep();
    await writeDelta(pageA, 'squash:line-1+line-2', { author: adminDid.uri, moduleRole: 'notebook/admin', squash: true });

    await pollUntil(() => {
      expect(liveTexts).toContain('line-2:editor');
      expect(liveTexts).toContain('squash:line-1+line-2');
    });

    // Fresh reader (plain ModuleDefinition) paginates & reads new attachment, converging to identical post-squash state.
    const freshView = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: def as ModuleDefinition, recordId: pageA.recordId,
    });
    const postSquash = await freshView.query('delta', { dateSort: DateSort.CreatedAscending, pagination: { limit: 1 } });
    expect(postSquash.records).toHaveLength(1);
    expect(await postSquash.records[0].data.text()).toBe('squash:line-1+line-2');
    expect(postSquash.records[0].squash).toBe(true);
    expect(await (await freshView.read('attachment', attachmentA2.recordId)).record!.data.bytes()).toEqual(attachmentA2Bytes);
    const unreadLargeAttachment = (await freshView.query('attachment')).records.find((r): boolean => r.id === attachmentA1.recordId)!;
    expect(unreadLargeAttachment).toBeDefined();

    // Step 4: Withdraw page A -> live WS view closes & zeroes key; closed inline & >30KB lazy reads reject; private readers still work; republish!
    const withdrawnPageA = await setPagePublished(publishedPageA, false);
    await pollUntil(() => {
      expect(liveEvents.some((e): boolean =>
        e.type === 'error' && e.error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
      )).toBe(true);
    });
    await expect(view.query('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    await expect(anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageA.recordId,
    })).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    await freshView.close();
    await expect(postSquash.records[0].data.text()).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
    await expect(unreadLargeAttachment.data.bytes()).rejects.toBeInstanceOf(PublicAudienceAccessLostError);

    const { reply: ownerPrivateRead } = await harness.agent.dwn.processRequest({
      author: aliceDid.uri, target: aliceDid.uri, messageType: DwnInterface.RecordsRead, messageParams: { filter: { recordId: pageA.recordId } },
    });
    expect(ownerPrivateRead.status.code).toBe(200);
    await ownerPrivateRead.entry!.data!.cancel();

    await setPagePublished(withdrawnPageA, true);
    const reopened = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageA.recordId,
    });
    expect(await reopened.page.data.json()).toEqual({ title: 'Public Spec' });
    expect((await reopened.count('delta')).count).toBe(1);
    await reopened.close();

    // view.refreshPage() picks up renamed page data while child reads & live subscriptions stay connected.
    const renameView = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageA.recordId,
    });
    const renameLiveTexts: string[] = [];
    expect((await renameView.subscribe('delta', async (event): Promise<void> => {
      if (event.type === 'write') {
        renameLiveTexts.push(await event.record.data.text());
      }
    })).status.code).toBe(200);

    await Time.minimalSleep();
    await writeAndPush({
      data            : textEncoder.encode(JSON.stringify({ title: 'Renamed' })), dataFormat      : 'application/json',
      dateCreated     : pageA.descriptor.dateCreated, module          : def.module, modulePath      : 'notebook/page',
      parentContextId : notebook.contextId, published       : true, recordId        : pageA.recordId, schema          : def.types.page.schema,
    });
    expect(await (await renameView.refreshPage()).data.json()).toEqual({ title: 'Renamed' });
    await Time.minimalSleep();
    await writeDelta(pageA, 'delta-after-rename', { author: editorDid.uri, moduleRole: 'notebook/editor' });
    await pollUntil(() => { expect(renameLiveTexts).toContain('delta-after-rename'); });
    await renameView.close();
    await expect(renameView.refreshPage()).rejects.toBeInstanceOf(PublicAudienceAccessLostError);

    // Authorized delegate publishes page B -> anonymous reader opens page B cleanly.
    const { message: readGrant } = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri, dateExpires : Time.createOffsetTimestamp({ seconds: 3600 }), delegated   : true,
      grantedTo   : delegateDid.uri, scope       : { interface: 'Records', method: 'Read', module: def.module }, store       : true,
    });
    const delegateEncKey = delegateDid.document.verificationMethod?.find(
      (method): boolean => method.publicKeyJwk?.crv === 'X25519',
    )?.publicKeyJwk;
    expect(delegateEncKey).toBeDefined();
    await createGrantKeyRecordsForGrants({
      agent                : harness.agent, grantMessages        : [readGrant], granteeDid           : delegateDid.uri,
      granteeRootPublicKey : delegateEncKey!, moduleDefinitions    : [def], ownerDid             : aliceDid.uri,
    });
    const { message: allowWriteGrant } = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri, dateExpires : Time.createOffsetTimestamp({ seconds: 3600 }), delegated   : true,
      grantedTo   : delegateDid.uri, scope       : { interface: 'Records', method: 'Write', module: def.module }, store       : true,
    });
    await pushMessage(aliceDid.uri, allowWriteGrant);
    await setPagePublished(pageB, true, { delegatedGrant: allowWriteGrant, granteeDid: delegateDid.uri });

    const viewB = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: pageB.recordId,
    });
    expect(await viewB.page.data.json()).toEqual({ title: 'Private Draft' });
    expect(await (await viewB.query('delta')).records[0].data.text()).toBe('page-b-delta');
    await viewB.close();
  }, 25_000);

  it('handles { initial: true } pagination, squash, and pre-live-event WebSocket drop recovery with zero app-level queries', async () => {
    await WebSocketDwnRpcClient.closeAllConnections();
    const { NotebookModule, writeDelta, writePage } = await setupLiveNotebook('ws-reconnect-hydrate', 'Reconnect Notebook');
    const page = await writePage('Reconnect Page', { published: true });
    await writeDelta(page, 'hello');
    await Time.minimalSleep();
    await writeDelta(page, ' initial');

    const { dwn: anonDwn } = Enbox.anonymous();
    const view = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: page.recordId,
    });
    try {
      const delivered: { id: string; squash: boolean; text: string; timestamp: string }[] = [];
      const errors: { code: string; detail: string }[] = [];
      let disconnectedCount = 0;
      let reconnectedCount = 0;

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
      await writeDelta(page, ' world', { author: editorDid.uri, moduleRole: 'notebook/editor' });
      await Time.minimalSleep();
      await writeDelta(page, 'squash:hello initial world', { author: adminDid.uri, moduleRole: 'notebook/admin', squash: true });
      await Time.minimalSleep();
      await writeDelta(page, ' sibling', { author: editorDid.uri, moduleRole: 'notebook/editor' });

      // Trigger reconnect -> SDK automatically re-verifies page and re-drains retained paginated frames.
      WebSocketDwnRpcClient.checkAllConnections();
      await pollUntil(() => {
        expect(errors).toEqual([]);
        expect(reconnectedCount).toBe(1);
      });

      // Editor appends "!" live after reconnection.
      await Time.minimalSleep();
      await writeDelta(page, '!', { author: editorDid.uri, moduleRole: 'notebook/editor' });
      await pollUntil(() => { expect(delivered.some((entry): boolean => entry.text === '!')).toBe(true); });

      const freshView = await anonDwn.records.openPublicAudience({
        from: aliceDid.uri, module: NotebookModule, recordId: page.recordId,
      });
      try {
        const freshRes = await freshView.query('delta', { dateSort: DateSort.CreatedAscending });
        const freshFrames = await Promise.all(freshRes.records.map(async (r) => ({
          id: r.id, squash: r.squash, text: await r.data.text(), timestamp: r.timestamp,
        })));
        expect(freshFrames.map((f): string => f.text)).toEqual(['squash:hello initial world', ' sibling', '!']);
        expect(freshFrames[0].squash).toBe(true);
        expect(new Set(delivered.map((d): string => d.id)).size).toBe(delivered.length);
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
    const { NotebookModule, writeAttachment, writeDelta, writePage } = await setupLiveNotebook('ws-lazy-503', 'Lazy 503 Notebook');
    const page = await writePage('Lazy 503 Page', { published: true });
    await writeDelta(page, 'hello');

    const { dwn: anonDwn } = Enbox.anonymous();
    const view = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: page.recordId,
    });
    try {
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

      const pool = WebSocketDwnRpcClient as unknown as {
        connections: Map<string, {
          socket: { send: (data: unknown) => void };
          subscriptions: Map<string, { closed: boolean; currentId: string; lastCursor?: ProgressToken }>;
        }>;
      };
      const [conn] = [...pool.connections.values()];
      const trackedDelta = [...conn.subscriptions.values()].at(-1)!;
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

      const largeDeltaText = 'x'.repeat(36_000);
      await Time.minimalSleep();
      await writeDelta(page, largeDeltaText, { author: editorDid.uri, moduleRole: 'notebook/editor' });

      await pollUntil(() => {
        expect(injected503).toBe(true);
        expect(terminalErrors).toHaveLength(1);
      });
      expect(terminalErrors[0].code).toBe('SubscriptionDeliveryFailed');
      expect(terminalErrors[0].cursor).toBeDefined();
      expect(terminalErrors[0].detail).toContain('503');
      expect(trackedDelta.closed).toBe(true);
      expect(trackedDelta.lastCursor).toBeUndefined();
      expect(sentAcksForDelta).toHaveLength(0);
      expect(conn.subscriptions.has(deltaSubId)).toBe(false);

      // Dependent delta is NOT delivered to failed sub; sibling attachment sub stays live.
      await Time.minimalSleep();
      await writeDelta(page, '!', { author: editorDid.uri, moduleRole: 'notebook/editor' });
      await Time.minimalSleep();
      await writeAttachment(page, 'sibling-ok', { author: editorDid.uri, moduleRole: 'notebook/editor' });
      await pollUntil(() => { expect(attachmentTexts).toEqual(['sibling-ok']); });
      expect(delivered).toEqual(['hello']);
      expect(terminalErrors).toHaveLength(1);

      // Reopening a fresh { initial: true } subscription on the SAME view recovers the complete document.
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

  it('holds overlapping live writes behind initial hydration without ACKing early (1 ACK on success, 0 ACKs on failure)', async () => {
    await WebSocketDwnRpcClient.closeAllConnections();
    const { NotebookModule, writeDelta, writePage } = await setupLiveNotebook('ws-overlap-barrier', 'Overlap Barrier Notebook');
    const page = await writePage('Overlap Page', { published: true });
    await writeDelta(page, 'hello');

    const { dwn: anonDwn } = Enbox.anonymous();
    const view = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: page.recordId,
    });
    const pool = WebSocketDwnRpcClient as unknown as {
      connections: Map<string, {
        socket: { send: (data: unknown) => void };
        subscriptions: Map<string, { closed: boolean; currentId: string; lastCursor?: ProgressToken }>;
      }>;
    };
    const trackAcks = (): { getAcks: () => number; tracked: { closed: boolean; currentId: string; lastCursor?: ProgressToken } } => {
      const [conn] = [...pool.connections.values()];
      const tracked = [...conn.subscriptions.values()].at(-1)!;
      const subId = tracked.currentId;
      let acks = 0;
      const origSend = conn.socket.send.bind(conn.socket);
      sinon.stub(conn.socket, 'send').callsFake((payload: unknown): void => {
        const msg = payload as { method?: string; subscription?: { id?: string } };
        if (msg?.method === 'rpc.ack' && msg?.subscription?.id === subId) {
          acks += 1;
        }
        origSend(payload);
      });
      return { getAcks: (): number => acks, tracked };
    };

    try {
      // Case 1: Overlapping live write succeeds after snapshot barrier releases -> 0 ACKs while held, 1 ACK after live callback succeeds.
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve): void => { releaseFirst = resolve; });
      const delivered: string[] = [];
      let snapshotStarted = false;
      const openSub1 = view.subscribe('delta', { initial: true }, async (event): Promise<void> => {
        if (event.type === 'write') {
          if (!snapshotStarted) {
            snapshotStarted = true;
            await firstGate;
          }
          delivered.push(await event.record.data.text());
        }
      });
      await pollUntil(() => { expect(snapshotStarted).toBe(true); });
      const { getAcks: getAcks1, tracked: tracked1 } = trackAcks();

      await Time.minimalSleep();
      await writeDelta(page, ' world', { author: editorDid.uri, moduleRole: 'notebook/editor' });
      await Bun.sleep(250);
      expect(delivered).toEqual([]);
      expect(getAcks1()).toBe(0);
      expect(tracked1.lastCursor).toBeUndefined();

      releaseFirst();
      const sub1 = await openSub1;
      await pollUntil(() => {
        expect(delivered).toEqual(['hello', ' world']);
        expect(getAcks1()).toBe(1);
      });
      expect(tracked1.lastCursor).toBeDefined();
      await sub1.close();
      sinon.restore();

      // Case 2: Overlapping live write callback rejects -> 0 ACKs while held, 0 ACKs after failure, sub closes, view stays open.
      let releaseSecond!: () => void;
      const secondGate = new Promise<void>((resolve): void => { releaseSecond = resolve; });
      let snapshotCalls = 0;
      const errors2: { code: string; detail: string }[] = [];
      const openSub2 = view.subscribe('delta', { initial: true }, async (event): Promise<void> => {
        if (event.type === 'write') {
          snapshotCalls += 1;
          if (snapshotCalls === 1) {
            await secondGate;
          } else if (snapshotCalls > 2) {
            throw new Error('overlapping live write failed');
          }
        } else if (event.type === 'error') {
          errors2.push(event.error);
        }
      });
      await pollUntil(() => { expect(snapshotCalls).toBe(1); });
      const { getAcks: getAcks2, tracked: tracked2 } = trackAcks();

      await Time.minimalSleep();
      await writeDelta(page, '!', { author: editorDid.uri, moduleRole: 'notebook/editor' });
      await Bun.sleep(250);
      expect(snapshotCalls).toBe(1);
      expect(getAcks2()).toBe(0);
      expect(tracked2.lastCursor).toBeUndefined();

      releaseSecond();
      await openSub2;
      await pollUntil(() => {
        expect(errors2).toHaveLength(1);
        expect(tracked2.closed).toBe(true);
      });
      expect(errors2[0].code).toBe('SubscriptionDeliveryFailed');
      expect(getAcks2()).toBe(0);
      expect(tracked2.lastCursor).toBeUndefined();
      // View itself remains open and usable.
      expect((await view.count('delta')).count).toBe(3);
    } finally {
      await view.close();
      await WebSocketDwnRpcClient.closeAllConnections();
    }
  }, 20_000);

  it('treats a 503 during reconnect refresh as recovery failure (keeping view open) while true withdrawal closes the view', async () => {
    await WebSocketDwnRpcClient.closeAllConnections();
    const { NotebookModule, setPagePublished, writeAttachment, writeDelta, writePage } = await setupLiveNotebook('ws-503-vs-withdraw', 'Outage Notebook');
    const page = await writePage('Outage Page', { published: true });
    await writeDelta(page, 'hello');

    const { dwn: anonDwn } = Enbox.anonymous();
    const view = await anonDwn.records.openPublicAudience({
      from: aliceDid.uri, module: NotebookModule, recordId: page.recordId,
    });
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
    const dropSocket = async (checkDisconnected: () => void): Promise<void> => {
      const [pooled] = [...pool.connections.values()];
      expect(pooled).toBeDefined();
      pooled.socket.options.baseReconnectDelay = 600_000;
      pooled.socket.options.maxReconnectDelay = 600_000;
      pooled.socket.socket.close();
      await pollUntil(() => {
        checkDisconnected();
        expect(pooled.socket.reconnecting && pooled.socket._reconnectWake !== undefined).toBe(true);
      });
    };

    try {
      const events503: PublicAudienceSubscriptionEvent[] = [];
      await view.subscribe('delta', { initial: true, pagination: { limit: 1 } }, async (event): Promise<void> => {
        events503.push(event);
      });
      await dropSocket(() => { expect(events503.some((e): boolean => e.type === 'disconnected')).toBe(true); });

      await Time.minimalSleep();
      await writeDelta(page, ' world', { author: editorDid.uri, moduleRole: 'notebook/editor' });

      // Inject a single 503 into reconnect root re-verification: stops ONLY delta sub with SubscriptionRecoveryFailed, NOT access loss!
      const anonApi = (view as unknown as { _anonymousDwn: AnonymousDwnApi })._anonymousDwn;
      const origReadRoot = anonApi.readPublishedPublicAudienceRoot.bind(anonApi);
      const rootStub = sinon.stub(anonApi, 'readPublishedPublicAudienceRoot').callsFake(origReadRoot);
      rootStub.onFirstCall().resolves({ status: { code: 503, detail: 'temporarily unavailable' } });

      WebSocketDwnRpcClient.checkAllConnections();
      await pollUntil(() => {
        expect(events503.some((e): boolean => e.type === 'error')).toBe(true);
      });
      const recoveryError = events503.find((e): e is Extract<PublicAudienceSubscriptionEvent, { type: 'error' }> => e.type === 'error')!;
      expect(recoveryError.error.code).toBe('SubscriptionRecoveryFailed');
      expect(recoveryError.error.code).not.toBe(DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed);

      // View remains open and usable; refreshPage() hitting a 503 throws plain Error without closing view or sibling subscriptions.
      expect((await view.count('delta')).count).toBe(2);
      const siblingAttachments: string[] = [];
      const attachmentSub = await view.subscribe('attachment', { initial: true }, async (event): Promise<void> => {
        if (event.type === 'write') {
          siblingAttachments.push(await event.record.data.text());
        }
      });
      rootStub.reset();
      rootStub.callsFake(origReadRoot);
      rootStub.onFirstCall().resolves({ status: { code: 503, detail: 'transient refresh outage' } });
      try {
        await view.refreshPage();
        expect.unreachable('expected 503 refreshPage to reject');
      } catch (error) {
        expect(error).not.toBeInstanceOf(PublicAudienceAccessLostError);
        expect((error as Error).message).toContain('503');
      }
      await Time.minimalSleep();
      await writeAttachment(page, 'still-alive', { author: editorDid.uri, moduleRole: 'notebook/editor' });
      await pollUntil(() => { expect(siblingAttachments).toEqual(['still-alive']); });

      // Reopening delta subscription on the SAME view recovers both deltas; then true withdrawal while disconnected closes the view!
      const eventsWithdraw: PublicAudienceSubscriptionEvent[] = [];
      const recoveredTexts: string[] = [];
      await view.subscribe('delta', { initial: true }, async (event): Promise<void> => {
        eventsWithdraw.push(event);
        if (event.type === 'write') {
          recoveredTexts.push(await event.record.data.text());
        }
      });
      expect(recoveredTexts).toEqual(['hello', ' world']);

      sinon.restore();
      await dropSocket(() => { expect(eventsWithdraw.some((e): boolean => e.type === 'disconnected')).toBe(true); });
      await setPagePublished(page, false);

      WebSocketDwnRpcClient.checkAllConnections();
      await pollUntil(() => {
        expect(eventsWithdraw.some((e): boolean =>
          e.type === 'error' && e.error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
        )).toBe(true);
      });
      await expect(view.count('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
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
    const nb = await writeLocal({
      data: textEncoder.encode('{}'), dataFormat: 'application/json', module: def.module, modulePath: 'notebook', schema: def.types.notebook.schema,
    });
    const pageA = await writeLocal({
      data            : textEncoder.encode('{"title":"A"}'), dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/page',
      parentContextId : nb.contextId, published       : true, schema          : def.types.page.schema,
    });
    const pageB = await writeLocal({
      data            : textEncoder.encode('{"title":"B"}'), dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/page',
      parentContextId : nb.contextId, schema          : def.types.page.schema,
    });
    const pageBDelta = await writeLocal({
      data            : textEncoder.encode('secret-b'), dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
      parentContextId : pageB.contextId, schema          : def.types.delta.schema,
    });
    const { reply: localPageRead } = await harness.agent.dwn.processRequest({
      author: aliceDid.uri, target: aliceDid.uri, messageType: DwnInterface.RecordsRead, messageParams: { filter: { recordId: pageA.recordId } },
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
        return new Response(pageACiphertext, {
          headers: {
            'content-type' : 'application/octet-stream',
            'dwn-response' : JSON.stringify(createJsonRpcSuccessResponse(parsed.jsonRpcRequest.id, {
              reply: { entry: { recordsWrite: pageA }, status: { code: 200, detail: 'OK' } },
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
            setTimeout((): void => {
              ws.send(JSON.stringify(createJsonRpcSuccessResponse(msg.subscription.id, {
                subscription: { cursor: makeCursor('1'), event: { message: pageBDelta }, type: 'event' },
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
              didDocument: { ...res.didDocument, service: [{ id: '#dwn', serviceEndpoint: mockEndpoint, type: 'DecentralizedWebNode' }] },
            };
          }
          return res;
        },
      } as DidResolver;

      const dwn = new DwnReaderApi(new AnonymousDwnApi({ didResolver: mockResolver, rpcClient: new EnboxRpcClient() }));
      const view = await dwn.records.openPublicAudience({ from: aliceDid.uri, module: NotebookModule, recordId: pageA.recordId });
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

  describe('PublicAudienceView concurrency races & progress-gap recovery', () => {
    let NotebookModule: ReturnType<typeof buildNotebookModule>;
    let page1: RecordsWriteMessage;
    let page2: RecordsWriteMessage;
    let delta1: RecordsWriteMessage;
    let delta2: RecordsWriteMessage;
    let delta3: RecordsWriteMessage;
    let delDelta1: RecordsDeleteMessage;

    let fakeAnon: AnonymousDwnApi;
    let readRootStub: sinon.SinonStub;
    let readStub: sinon.SinonStub;
    let queryStub: sinon.SinonStub;
    let subscribeStub: sinon.SinonStub;

    type StubSubscription = {
      close: sinon.SinonStub;
      getBeforeResubscribe: () => (cursor?: ProgressToken) => Promise<void> | void;
      getHandler: () => (message: DwnSubscriptionMessage) => Promise<void>;
    };

    const pageRootReply = (
      recordsWrite: RecordsWriteMessage,
      initialWrite?: RecordsWriteMessage,
      data: ReadableStream = DataStream.fromBytes(new Uint8Array(0)),
    ): AnonymousReadPublishedPublicAudienceRootReply => ({
      context: {
        allowedMemberPaths      : ['notebook/page/delta', 'notebook/page/attachment'],
        audiencePrivateKeyBytes : new Uint8Array(Records.getDisclosedAudienceKeyBytes(recordsWrite)!),
        keyId                   : recordsWrite.encryption!.publicAudience!.keyId,
        module                  : recordsWrite.descriptor.module,
        recordsWrite,
        rootContextId           : recordsWrite.contextId,
        rootPath                : recordsWrite.descriptor.modulePath,
        rootRecordId            : recordsWrite.recordId,
        tenantDid               : aliceDid.uri,
      },
      data,
      initialWrite,
      recordsWrite,
      status: { code: 200, detail: 'OK' },
    });

    const openStubView = async (): Promise<PublicAudienceView<'delta' | 'attachment'>> => {
      readRootStub.callsFake(async (): Promise<AnonymousReadPublishedPublicAudienceRootReply> => pageRootReply(page1));
      return PublicAudienceView.open(fakeAnon, { from: aliceDid.uri, module: NotebookModule, recordId: page1.recordId });
    };

    const stubSubscribe = (overrides?: Partial<RecordsSubscribeReply>): StubSubscription => {
      const close = sinon.stub().resolves();
      let capturedHandler: ((message: DwnSubscriptionMessage) => Promise<void>) | undefined;
      let capturedBeforeResubscribe: ((cursor?: ProgressToken) => Promise<void> | void) | undefined;
      subscribeStub.callsFake(async (_target, params, handler): Promise<RecordsSubscribeReply> => {
        capturedHandler = handler;
        capturedBeforeResubscribe = params.beforeResubscribe;
        return {
          entries: [], status: { code: 200, detail: 'OK' }, subscription: { close, id: `sub-${crypto.randomUUID()}` }, ...overrides,
        };
      });
      return {
        close,
        getBeforeResubscribe : (): (cursor?: ProgressToken) => Promise<void> | void => capturedBeforeResubscribe!,
        getHandler           : (): (message: DwnSubscriptionMessage) => Promise<void> => capturedHandler!,
      };
    };

    beforeAll(async () => {
      NotebookModule = buildNotebookModule(`https://example.com/unit-view/${crypto.randomUUID()}`);
      const def = NotebookModule.definition;
      await harness.agent.dwn.processRequest({
        author: aliceDid.uri, target: aliceDid.uri, messageType: DwnInterface.ModulesConfigure, messageParams: { definition: def },
      });
      const nb = await writeLocal({
        data: textEncoder.encode('{}'), dataFormat: 'application/json', module: def.module, modulePath: 'notebook', schema: def.types.notebook.schema,
      });
      page1 = await writeLocal({
        data            : textEncoder.encode('{"title":"v1"}'), dataFormat      : 'application/json', module          : def.module, modulePath      : 'notebook/page',
        parentContextId : nb.contextId, published       : true, schema          : def.types.page.schema,
      });
      await Time.minimalSleep();
      page2 = await writeLocal({
        data            : textEncoder.encode('{"title":"v2"}'), dataFormat      : 'application/json', dateCreated     : page1.descriptor.dateCreated,
        module          : def.module, modulePath      : 'notebook/page', parentContextId : nb.contextId, published       : true, recordId        : page1.recordId, schema          : def.types.page.schema,
      });
      const makeDelta = (text: string): Promise<RecordsWriteMessage> => writeLocal({
        data            : textEncoder.encode(text), dataFormat      : 'application/octet-stream', module          : def.module, modulePath      : 'notebook/page/delta',
        parentContextId : page1.contextId, schema          : def.types.delta.schema,
      });
      delta1 = await makeDelta('d1');
      delta2 = await makeDelta('d2');
      delta3 = await makeDelta('d3');
      delDelta1 = (await harness.agent.dwn.processRequest({
        author: aliceDid.uri, target: aliceDid.uri, messageType: DwnInterface.RecordsDelete, messageParams: { recordId: delta1.recordId },
      })).message!;
    });

    beforeEach(() => {
      readRootStub = sinon.stub();
      readStub = sinon.stub();
      queryStub = sinon.stub();
      subscribeStub = sinon.stub();
      fakeAnon = {
        didResolver                     : harness.agent.did,
        readPublishedPublicAudienceRoot : readRootStub,
        recordsCount                    : sinon.stub(),
        recordsQuery                    : queryStub,
        recordsRead                     : readStub,
        recordsSubscribe                : subscribeStub,
      } as unknown as AnonymousDwnApi;
    });

    it('fences view.close() races against in-flight subscribe, reverifyPublishedPage, and read', async () => {
      // View closed while recordsSubscribe is in-flight immediately closes the returned remote subscription.
      const viewSubRace = await openStubView();
      const closeMidFlight = sinon.stub().resolves();
      subscribeStub.callsFake(async (): Promise<RecordsSubscribeReply> => {
        await viewSubRace.close();
        return { entries: [], status: { code: 200, detail: 'OK' }, subscription: { close: closeMidFlight, id: 'sub-4' } };
      });
      const midRes = await viewSubRace.subscribe('delta', (): void => {});
      expect(midRes.subscription).toBeUndefined();
      expect(closeMidFlight.calledOnce).toBe(true);

      // view.close() racing with reverifyPublishedPage cancels fetched.data and keeps view closed.
      const viewReverifyRace = await openStubView();
      const subReverify = stubSubscribe();
      const raceEvents: PublicAudienceSubscriptionEvent[] = [];
      await viewReverifyRace.subscribe('delta', (event): void => { raceEvents.push(event); });

      let resolveReverifyRead!: (value: AnonymousReadPublishedPublicAudienceRootReply) => void;
      let reverifyStreamCancelled = false;
      readRootStub.returns(new Promise<AnonymousReadPublishedPublicAudienceRootReply>((resolve) => { resolveReverifyRead = resolve; }));
      const reverifyAttempt = subReverify.getBeforeResubscribe()(makeCursor('8'));
      await viewReverifyRace.close();
      resolveReverifyRead(pageRootReply(
        page2, page1, new ReadableStream({ cancel(): void { reverifyStreamCancelled = true; } }),
      ));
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

    it('handles { initial: true } barrier overlap dedup, 410 progress-gap recovery, mid-hydration withdrawal, and pre-cursor reconnect race', async () => {
      // 1. Overlapping live write waits behind pagination barrier, deduplicates,
      // skips query on cursor reconnect, recovers 410 gap, and stops on withdrawal.
      const view = await openStubView();
      const subHandlers: ((m: DwnSubscriptionMessage) => Promise<void>)[] = [];
      const subBeforeResubscribes: ((cursor?: ProgressToken) => Promise<void> | void)[] = [];
      const subCloses: sinon.SinonStub[] = [];
      subscribeStub.callsFake(async (_t, p, h): Promise<RecordsSubscribeReply> => {
        subHandlers.push(h);
        subBeforeResubscribes.push(p.beforeResubscribe);
        const closeStub = sinon.stub().resolves();
        subCloses.push(closeStub);
        return subHandlers.length === 1
          ? { cursor: { messageCid: 'c1', value: 'v1' }, entries: [delta1], status: { code: 200, detail: 'OK' }, subscription: { close: closeStub, id: 'init-sub-1' } }
          : { entries: [delta1, delta2, delta3], status: { code: 200, detail: 'OK' }, subscription: { close: closeStub, id: 'init-sub-2' } };
      });
      // Drive overlapping live event independently from the simulated query (matching real HTTP/WS concurrency).
      let overlapSettled = false;
      let overlappingLivePromise: Promise<void> | undefined;
      queryStub.callsFake(async () => {
        overlappingLivePromise = Promise.resolve(subHandlers[0]({ cursor: makeCursor('10'), event: { message: delta2 }, type: 'event' }))
          .then((): void => { overlapSettled = true; });
        await Promise.resolve();
        expect(overlapSettled).toBe(false);
        return { entries: [delta2], status: { code: 200, detail: 'OK' } };
      });

      const initEvents: PublicAudienceSubscriptionEvent[] = [];
      const initSub = await view.subscribe('delta', { initial: true, pagination: { limit: 1 } }, (event): void => { initEvents.push(event); });
      await overlappingLivePromise;
      expect(overlapSettled).toBe(true);
      expect(initEvents.filter((e): boolean => e.type === 'write').map((e): string => (e as { record: { id: string } }).record.id))
        .toEqual([delta1.recordId, delta2.recordId]);

      // Cursor-present reconnect via actual beforeResubscribe(cursor) hook skips redundant query.
      await subBeforeResubscribes[0](makeCursor('10'));
      const queryCallsBeforeReconnected = queryStub.callCount;
      await subHandlers[0]({ type: 'reconnected' });
      expect(queryStub.callCount).toBe(queryCallsBeforeReconnected);

      await subHandlers[0]({ cursor: makeCursor('11'), event: { initialWrite: delta1, message: delDelta1 }, type: 'event' });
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

      await subHandlers[1]({
        cursor: makeCursor('12'), error: { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed, detail: 'withdrawn' }, type: 'error',
      });
      await pollUntil(() => {
        expect(initEvents.at(-1)).toMatchObject({ type: 'error', error: { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed } });
      });
      expect(subHandlers).toHaveLength(2);
      await expect(view.query('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
      await initSub.close();

      // 2. Mid-hydration withdrawal releases waiting live write with SubscriptionHandlerTerminalError (no ACK) and rejects subscribe().
      const viewMidWithdraw = await openStubView();
      const subMidWithdraw = stubSubscribe({ cursor: { messageCid: 'c10', value: 'v10' }, entries: [delta1] });
      let parkedWritePromise: Promise<void> | undefined;
      queryStub.callsFake(async () => {
        parkedWritePromise = Promise.resolve(subMidWithdraw.getHandler()({ cursor: makeCursor('98'), event: { message: delta3 }, type: 'event' }));
        await subMidWithdraw.getHandler()({
          cursor: makeCursor('99'), error: { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed, detail: 'withdrawn mid-hydration' }, type: 'error',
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
      await expect(parkedWritePromise).rejects.toBeInstanceOf(SubscriptionHandlerTerminalError);

      // 3. Pre-cursor reconnect race: live cursor write before 'reconnected' after beforeResubscribe(undefined) still recovers missed delta2.
      const viewRace = await openStubView();
      const subRace = stubSubscribe({ entries: [delta1] });
      queryStub.resolves({ entries: [delta1, delta2, delta3], status: { code: 200, detail: 'OK' } });
      const raceEvents: PublicAudienceSubscriptionEvent[] = [];
      await viewRace.subscribe('delta', { initial: true }, (e): void => { raceEvents.push(e); });
      await subRace.getBeforeResubscribe()(undefined);
      const queryBeforeRace = queryStub.callCount;
      await Promise.all([
        subRace.getHandler()({ cursor: makeCursor('20'), event: { message: delta3 }, type: 'event' }),
        subRace.getHandler()({ type: 'reconnected' }),
      ]);
      expect(queryStub.callCount).toBe(queryBeforeRace + 1);
      expect(raceEvents.filter((e): boolean => e.type === 'write').map((e): string => (e as { record: { id: string } }).record.id))
        .toEqual([delta1.recordId, delta3.recordId, delta2.recordId]);
      expect(raceEvents.at(-1)?.type).toBe('reconnected');
      await viewRace.close();

      // 4. Non-deadlocking in-queue withdrawal (410 gap + 404, pre-cursor reconnect + 404) & raw reconnect 404 single error.
      const viewGap404 = await openStubView();
      const subGap404 = stubSubscribe();
      const gap404Events: PublicAudienceSubscriptionEvent[] = [];
      await viewGap404.subscribe('delta', { initial: true }, (e): void => { gap404Events.push(e); });
      readRootStub.resolves({ status: { code: 404, detail: 'Not Found' } });
      await subGap404.getHandler()({
        cursor : makeCursor('40'),
        error  : { code: 'SubscriptionRecoveryFailed', detail: '410 Progress token gap' },
        type   : 'error',
      });
      expect(gap404Events).toEqual([
        expect.objectContaining({ type: 'error', error: expect.objectContaining({ code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed }) }),
      ]);
      await expect(viewGap404.query('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);

      const viewReconn404 = await openStubView();
      const subReconn404 = stubSubscribe();
      const reconn404Events: PublicAudienceSubscriptionEvent[] = [];
      await viewReconn404.subscribe('delta', { initial: true }, (e): void => { reconn404Events.push(e); });
      queryStub.resolves({ status: { code: 404, detail: 'Not Found' } });
      await subReconn404.getHandler()({ type: 'reconnected' });
      expect(reconn404Events).toEqual([
        expect.objectContaining({ type: 'error', error: expect.objectContaining({ code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed }) }),
      ]);
      await expect(viewReconn404.query('delta')).rejects.toBeInstanceOf(PublicAudienceAccessLostError);

      const viewRaw404 = await openStubView();
      const subRaw404 = stubSubscribe();
      const raw404Events: PublicAudienceSubscriptionEvent[] = [];
      await viewRaw404.subscribe('delta', (e): void => { raw404Events.push(e); });
      readRootStub.resolves({ status: { code: 404, detail: 'Not Found' } });
      await expect(subRaw404.getBeforeResubscribe()(makeCursor('41'))).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
      await subRaw404.getHandler()({
        cursor : makeCursor('41'),
        error  : { code: 'SubscriptionRecoveryFailed', detail: 'subscription could not be re-established: 404' },
        type   : 'error',
      });
      expect(raw404Events).toHaveLength(1);
      expect(raw404Events[0]).toMatchObject({ type: 'error', error: { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed } });

      // Consumer calling view.refreshPage() -> 404 from inside a live callback does not deadlock or double-emit.
      const viewCbRefresh404 = await openStubView();
      const subCbRefresh404 = stubSubscribe();
      const cbEvents: PublicAudienceSubscriptionEvent[] = [];
      await viewCbRefresh404.subscribe('delta', { initial: true }, async (e): Promise<void> => {
        cbEvents.push(e);
        if (e.type === 'write') {
          readRootStub.resolves({ status: { code: 404, detail: 'Not Found' } });
          await expect(viewCbRefresh404.refreshPage()).rejects.toBeInstanceOf(PublicAudienceAccessLostError);
        }
      });
      await subCbRefresh404.getHandler()({ cursor: makeCursor('42'), event: { message: delta2 }, type: 'event' });
      await pollUntil(() => {
        expect(cbEvents).toHaveLength(2);
        expect(cbEvents[1]).toMatchObject({ type: 'error', error: { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed } });
      });
    });
  });
});
