import type { DwnSubscriptionHandler } from '@enbox/dwn-clients';
import type { AnonymousDwnApi, VerifiedPublicAudienceContext } from '@enbox/agent';
import type { BearerDid, DidResolver } from '@enbox/dids';
import type {
  GenericMessage,
  ModuleDefinition,
  ProgressToken,
  PublicKeyJwk,
  RecordsReadReply,
} from '@enbox/dwn-sdk-js';

import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  DataStream,
  DateSort,
  DwnErrorCode,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  PermissionConditionPublication,
  Poller,
  Time,
} from '@enbox/dwn-sdk-js';
import { EnboxRpcClient, parseHttpDwnRpcRequestBody, WebSocketDwnRpcClient } from '@enbox/dwn-clients';

import { PlatformAgentTestHarness } from '@enbox/agent/test';
import {
  AnonymousDwnApi as AgentAnonymousDwnApi,
  createGrantKeyRecordsForGrants,
  DwnInterface,
  EnboxUserAgent,
} from '@enbox/agent';

import type { PublicAudienceSubscriptionEvent } from '../src/public-audience-view.js';
import type { TypedModule } from '../src/module-types.js';

import { defineModule } from '../src/define-module.js';
import { DwnApi } from '../src/dwn-api.js';
import { DwnReaderApi } from '../src/dwn-reader-api.js';
import { DwnResponseError } from '../src/dwn-response-error.js';
import { Enbox } from '../src/enbox.js';
import { ReadOnlyRecord } from '../src/read-only-record.js';
import { recordCodecs } from '../src/record-codec.js';
import { testDwnUrl } from './utils/test-config.js';
import { TypedEnbox } from '../src/typed-enbox.js';

const testDwnUrls: string[] = [testDwnUrl];
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function createNotesdNotebookDefinition(uri: string): ModuleDefinition {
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
      viewer: {
        dataFormats : ['application/json'],
        schema      : `${uri}/viewer`,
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
      realtime: {
        dataFormats        : ['application/json'],
        encryptionRequired : true,
        schema             : `${uri}/realtime`,
      },
    },
    structure: {
      notebook: {
        $actions: [
          { role: 'notebook/admin', can: ['read'] },
          { role: 'notebook/editor', can: ['read'] },
          { role: 'notebook/viewer', can: ['read'] },
        ],
        admin  : { $role: true },
        editor : { $role: true },
        viewer : { $role: true },
        page   : {
          $publishable    : true,
          $publicAudience : ['delta', 'attachment'],
          $actions        : [
            { role: 'notebook/admin', can: ['read'] },
            { role: 'notebook/editor', can: ['read'] },
            { role: 'notebook/viewer', can: ['read'] },
          ],
          delta: {
            $immutable : true,
            $squash    : true,
            $actions   : [
              { role: 'notebook/admin', can: ['create', 'read', 'squash', 'co-delete'] },
              { role: 'notebook/editor', can: ['create', 'read'] },
              { role: 'notebook/viewer', can: ['read'] },
            ],
          },
          attachment: {
            $immutable : true,
            $actions   : [
              { role: 'notebook/admin', can: ['create', 'read', 'co-delete'] },
              { role: 'notebook/editor', can: ['create', 'read'] },
              { role: 'notebook/viewer', can: ['read'] },
            ],
          },
          privateNote: {
            $actions: [
              { role: 'notebook/editor', can: ['create', 'read'] },
            ],
          },
          realtime: {
            $actions: [
              { role: 'notebook/editor', can: ['create', 'read'] },
            ],
          },
        },
      },
    },
  };
}

type NotesdNotebookCodecs = {
  notebook: ReturnType<typeof recordCodecs.json<{ title: string }>>;
  admin: ReturnType<typeof recordCodecs.json<Record<string, never>>>;
  editor: ReturnType<typeof recordCodecs.json<Record<string, never>>>;
  viewer: ReturnType<typeof recordCodecs.json<Record<string, never>>>;
  page: ReturnType<typeof recordCodecs.json<{ title: string }>>;
  delta: ReturnType<typeof recordCodecs.bytes>;
  attachment: ReturnType<typeof recordCodecs.bytes>;
  privateNote: ReturnType<typeof recordCodecs.text>;
  realtime: ReturnType<typeof recordCodecs.json<{ cursor: number }>>;
};

function createTypedNotebookModule(uri: string): TypedModule<ModuleDefinition, NotesdNotebookCodecs> {
  const definition = createNotesdNotebookDefinition(uri);
  return defineModule({
    definition,
    codecs: {
      notebook    : recordCodecs.json<{ title: string }>(),
      admin       : recordCodecs.json<Record<string, never>>(),
      editor      : recordCodecs.json<Record<string, never>>(),
      viewer      : recordCodecs.json<Record<string, never>>(),
      page        : recordCodecs.json<{ title: string }>(),
      delta       : recordCodecs.bytes(),
      attachment  : recordCodecs.bytes(),
      privateNote : recordCodecs.text(),
      realtime    : recordCodecs.json<{ cursor: number }>(),
    },
  });
}

type DeltaFrame = {
  id: string;
  squash: boolean;
  text: string;
  timestamp: string;
};

/**
 * Deterministic CRDT-like markdown reconstruction from visible delta frames:
 * sorts by (timestamp, id), starts from the latest squash snapshot if present,
 * and appends every subsequent delta.
 */
function reconstructMarkdown(frames: Iterable<DeltaFrame>): string {
  const ordered = [...frames].sort((left, right): number =>
    left.timestamp.localeCompare(right.timestamp) || left.id.localeCompare(right.id),
  );
  let startIndex = 0;
  for (let i = 0; i < ordered.length; i++) {
    if (ordered[i].squash) {
      startIndex = i;
    }
  }
  return ordered.slice(startIndex).map((frame): string => frame.text).join('\n');
}

function makeCursor(position: string): ProgressToken {
  return { epoch: 'epoch-1', position, streamId: 'stream-1' };
}

describe('Public audience ($publicAudience) reader & acceptance scenario in @enbox/api', () => {
  let harness: PlatformAgentTestHarness;
  let aliceDid: BearerDid;
  let adminDid: BearerDid;
  let editorDid: BearerDid;
  let viewerDid: BearerDid;
  let dwnAlice: DwnApi;

  beforeAll(async () => {
    harness = await PlatformAgentTestHarness.setup({
      agentClass       : EnboxUserAgent,
      agentStores      : 'memory',
      testDataLocation : `__TESTDATA__/public-audience-reader-api-${crypto.randomUUID()}`,
    });
    await harness.clearStorage();
    await harness.createAgentDid();

    const alice = await harness.createIdentity({ name: 'Alice', testDwnUrls });
    const admin = await harness.createIdentity({ name: 'Admin', testDwnUrls });
    const editor = await harness.createIdentity({ name: 'Editor', testDwnUrls });
    const viewer = await harness.createIdentity({ name: 'Viewer', testDwnUrls });
    aliceDid = alice.did;
    adminDid = admin.did;
    editorDid = editor.did;
    viewerDid = viewer.did;

    dwnAlice = new DwnApi({ agent: harness.agent, connectedDid: aliceDid.uri });
  });

  beforeEach(async () => {
    sinon.restore();
    await harness.syncStore.clear();
    await harness.dwnDataStore.clear();
    await harness.dwnMessageStore.clear();
    await harness.dwnResumableTaskStore.clear();
    await harness.agent.permissions.clear();
    harness.dwnStores.clear();
  });

  afterEach(() => {
    sinon.restore();
  });

  afterAll(async () => {
    sinon.restore();
    await WebSocketDwnRpcClient.closeAllConnections();
    await harness.clearStorage();
    await harness.closeStorage();
  });

  function createAnonymousReader(): ReturnType<typeof Enbox.anonymous> {
    return Enbox.anonymous({
      didDhtNetwork: {
        allowPrivateGatewayUri : true,
        gatewayUri             : process.env.DID_DHT_GATEWAY_URI ?? 'http://localhost:7527',
      },
    });
  }

  async function assignNotebookRolesAndSync(
    uri: string,
    notebookModule: ReturnType<typeof createTypedNotebookModule>,
    notebookContextId: string,
  ): Promise<void> {
    for (const did of [adminDid.uri, editorDid.uri, viewerDid.uri]) {
      const { reply } = await harness.agent.dwn.processRequest({
        author        : did,
        target        : did,
        messageType   : DwnInterface.ModulesConfigure,
        messageParams : { definition: notebookModule.definition },
      });
      expect(reply.status.code).toBe(202);
    }

    for (const [rolePath, holderDid, schema] of [
      ['notebook/admin', adminDid.uri, notebookModule.definition.types.admin.schema],
      ['notebook/editor', editorDid.uri, notebookModule.definition.types.editor.schema],
      ['notebook/viewer', viewerDid.uri, notebookModule.definition.types.viewer.schema],
    ] as const) {
      const { reply, audienceKeyDelivery } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        dataStream    : new Blob(['{}']),
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          dataFormat      : 'application/json',
          module          : uri,
          modulePath      : rolePath,
          parentContextId : notebookContextId,
          recipient       : holderDid,
          schema,
        },
      });
      expect(reply.status.code).toBe(202);
      expect(audienceKeyDelivery?.delivered).toBe(true);
    }
  }

  it('executes the full Section 7 Acceptance Scenario over real HTTP JSON-RPC + WebSocket against live dwn-server', async () => {
    const uri = `https://example.com/notesd-acceptance/${crypto.randomUUID()}`;
    const NotebookModule = createTypedNotebookModule(uri);
    const typedAlice = new TypedEnbox(dwnAlice, NotebookModule);
    await typedAlice.configure();
    await harness.agent.sync.setIdentityOptions({ did: aliceDid.uri, options: { modules: [uri] } });

    // Step 1: Create two private pages A & B in the same notebook, with deltas, attachments (inline & >35KB),
    // unlisted privateNote, realtime record, and notebook roles.
    const notebook = await typedAlice.records.create('notebook', {
      data: { title: 'Acceptance Notebook' },
    });
    await assignNotebookRolesAndSync(uri, NotebookModule, notebook.contextId);

    const pageA = await typedAlice.records.create('notebook/page', {
      data            : { title: 'Public Spec Page A' },
      parentContextId : notebook.contextId,
    });
    const pageB = await typedAlice.records.create('notebook/page', {
      data            : { title: 'Private Page B' },
      parentContextId : notebook.contextId,
    });

    // Add 3 initial deltas on A so paginated query (limit: 2) exercises multi-page cursor pagination!
    const ts1 = '2026-06-01T10:00:01.000000Z';
    const ts2 = '2026-06-01T10:00:02.000000Z';
    const ts3 = '2026-06-01T10:00:03.000000Z';
    const deltaA1 = await typedAlice.records.create('notebook/page/delta', {
      data             : textEncoder.encode('# Title'),
      dateCreated      : ts1,
      messageTimestamp : ts1,
      parentContextId  : pageA.contextId,
    });
    await typedAlice.records.create('notebook/page/delta', {
      data             : textEncoder.encode('Paragraph 1'),
      dateCreated      : ts2,
      messageTimestamp : ts2,
      parentContextId  : pageA.contextId,
    });
    await typedAlice.records.create('notebook/page/delta', {
      data             : textEncoder.encode('Paragraph 2'),
      dateCreated      : ts3,
      messageTimestamp : ts3,
      parentContextId  : pageA.contextId,
    });

    // Small inline attachment & >35KB lazy attachment on A.
    const smallAttachmentBytes = textEncoder.encode('small-inline-diagram');
    const smallAttachmentA = await typedAlice.records.create('notebook/page/attachment', {
      data            : smallAttachmentBytes,
      parentContextId : pageA.contextId,
    });
    const largeAttachmentBytes = new Uint8Array(36 * 1024);
    for (let i = 0; i < largeAttachmentBytes.length; i++) {
      largeAttachmentBytes[i] = (i * 29 + 13) & 0xff;
    }
    const largeAttachmentA = await typedAlice.records.create('notebook/page/attachment', {
      data            : largeAttachmentBytes,
      parentContextId : pageA.contextId,
    });

    // Unlisted privateNote and realtime sibling on A.
    const privateNoteA = await typedAlice.records.create('notebook/page/privateNote', {
      data            : 'secret internal note on A',
      parentContextId : pageA.contextId,
    });
    const realtimeA = await typedAlice.records.create('notebook/page/realtime', {
      data            : { cursor: 42 },
      parentContextId : pageA.contextId,
    });

    // Delta and attachment on private page B.
    const deltaB = await typedAlice.records.create('notebook/page/delta', {
      data            : textEncoder.encode('Page B confidential text'),
      parentContextId : pageB.contextId,
    });
    const attachmentB = await typedAlice.records.create('notebook/page/attachment', {
      data            : textEncoder.encode('Page B secret attachment'),
      parentContextId : pageB.contextId,
    });

    // Push everything to live dwn-server.
    await harness.agent.sync.sync('push');

    // Confirm anonymous fails while both pages are private.
    const anon1 = createAnonymousReader();
    await expect(anon1.dwn.records.openPublicAudience({
      from     : aliceDid.uri,
      module   : NotebookModule,
      recordId : pageA.id,
    })).rejects.toThrow(DwnResponseError);
    await expect(anon1.dwn.records.openPublicAudience({
      from     : aliceDid.uri,
      module   : NotebookModule,
      recordId : pageB.id,
    })).rejects.toThrow(DwnResponseError);

    // Capture original child CIDs and page B timestamp before publishing A.
    const originalDeltaA1Cid = deltaA1.dataCid;
    const originalLargeAttCid = largeAttachmentA.dataCid;
    const originalPageBTimestamp = pageB.timestamp;

    // Step 2: Publish page A in ONE write (zero child writes, zero dataStream, B untouched).
    const processSpy = sinon.spy(harness.agent, 'processDwnRequest');
    await Time.minimalSleep();
    await pageA.update({ published: true });
    const writeCallsDuringPublish = processSpy.getCalls().filter(
      (call): boolean => call.args[0].messageType === DwnInterface.RecordsWrite,
    );
    expect(writeCallsDuringPublish).toHaveLength(1);
    expect(writeCallsDuringPublish[0].args[0].dataStream).toBeUndefined();
    processSpy.restore();

    await harness.agent.sync.sync('push');
    expect(deltaA1.dataCid).toBe(originalDeltaA1Cid);
    expect(largeAttachmentA.dataCid).toBe(originalLargeAttCid);
    expect(pageB.timestamp).toBe(originalPageBTimestamp);

    // Fresh anonymous reader opens A via openPublicAudience (over real HTTP JSON-RPC).
    const liveReader = createAnonymousReader();
    const liveView = await liveReader.dwn.records.openPublicAudience({
      from     : aliceDid.uri,
      module   : NotebookModule,
      recordId : pageA.id,
    });

    try {
      expect(liveView.isClosed).toBe(false);
      expect(liveView.from).toBe(aliceDid.uri);
      expect(liveView.module).toBe(uri);
      expect(liveView.rootPath).toBe('notebook/page');
      expect(liveView.recordId).toBe(pageA.id);
      expect(liveView.contextId).toBe(pageA.contextId);
      expect(await liveView.page.data.json()).toEqual({ title: 'Public Spec Page A' });

      // Open REAL WebSocket subscription BEFORE hydrating paginated deltas (Notesd pattern!).
      const liveDeltaFrames = new Map<string, DeltaFrame>();
      const observedEvents: PublicAudienceSubscriptionEvent[] = [];
      const subReply = await liveView.subscribe(
        'delta',
        async (event): Promise<void> => {
          observedEvents.push(event);
          if (event.type === 'write') {
            const text = textDecoder.decode(await event.record.data.bytes());
            liveDeltaFrames.set(event.record.id, {
              id        : event.record.id,
              squash    : event.record.squash,
              text,
              timestamp : event.record.dateCreated,
            });
          } else if (event.type === 'delete') {
            liveDeltaFrames.delete(event.recordId);
          }
        },
        { dateSort: DateSort.CreatedAscending },
      );
      expect(subReply.status.code).toBe(200);
      expect(subReply.subscription).toBeDefined();

      // Drain paginated deltas (limit: 2 -> 2 pages: 2 + 1 = 3 records) and verify count.
      const countReply = await liveView.count('delta');
      expect(countReply.status.code).toBe(200);
      expect(countReply.count).toBe(3);

      const firstPage = await liveView.query('delta', {
        dateSort   : DateSort.CreatedAscending,
        pagination : { limit: 2 },
      });
      expect(firstPage.status.code).toBe(200);
      expect(firstPage.records).toHaveLength(2);
      expect(firstPage.cursor).toBeDefined();

      const secondPage = await liveView.query('delta', {
        dateSort   : DateSort.CreatedAscending,
        pagination : { cursor: firstPage.cursor, limit: 2 },
      });
      expect(secondPage.status.code).toBe(200);
      expect(secondPage.records).toHaveLength(1);
      expect(secondPage.cursor).toBeUndefined();

      for (const rec of [...firstPage.records, ...secondPage.records]) {
        liveDeltaFrames.set(rec.id, {
          id        : rec.id,
          squash    : rec.squash,
          text      : textDecoder.decode(await rec.data.bytes()),
          timestamp : rec.dateCreated,
        });
      }
      expect(reconstructMarkdown(liveDeltaFrames.values())).toBe('# Title\nParagraph 1\nParagraph 2');

      // Read inline small attachment AND lazy >35KB attachment via BOTH query (lazy fetch!) and read.
      const attQuery = await liveView.query('attachment');
      expect(attQuery.status.code).toBe(200);
      expect(attQuery.records).toHaveLength(2);
      const queriedSmall = attQuery.records.find((r): boolean => r.id === smallAttachmentA.id)!;
      const queriedLarge = attQuery.records.find((r): boolean => r.id === largeAttachmentA.id)!;
      expect(await queriedSmall.data.bytes()).toEqual(smallAttachmentBytes);
      // >35KB attachment was NOT inlined in RecordsQuery -> triggers scoped publicAudience: true lazy readRecordData()!
      expect(await queriedLarge.data.bytes()).toEqual(largeAttachmentBytes);

      const directLargeRead = await liveView.read('attachment', largeAttachmentA.id);
      expect(directLargeRead.status.code).toBe(200);
      expect(await directLargeRead.record!.data.bytes()).toEqual(largeAttachmentBytes);
      // Re-reading a second time after stream consumption ALSO triggers lazy scoped readRecordData()!
      expect(await directLargeRead.record!.data.bytes()).toEqual(largeAttachmentBytes);

      // Confirm B, B's children, unlisted privateNote, role records, and realtime remain inaccessible!
      await expect(liveReader.dwn.records.openPublicAudience({
        from     : aliceDid.uri,
        module   : NotebookModule,
        recordId : pageB.id,
      })).rejects.toThrow(DwnResponseError);

      const readBDeltaViaA = await liveView.read('delta', deltaB.id);
      expect(readBDeltaViaA.status.code).toBe(404);
      expect(readBDeltaViaA.record).toBeUndefined();

      const readBAttViaA = await liveView.read('attachment', attachmentB.id);
      expect(readBAttViaA.status.code).toBe(404);

      await expect((liveView as any).query('privateNote')).rejects.toThrow('not a declared $publicAudience child');
      await expect((liveView as any).query('realtime')).rejects.toThrow('not a declared $publicAudience child');

      const rawUnlistedRead = await liveReader.dwn.records.read({
        from   : aliceDid.uri,
        filter : { recordId: privateNoteA.id },
      });
      expect(rawUnlistedRead.status.code).toBe(401);

      const rawRealtimeRead = await liveReader.dwn.records.read({
        from   : aliceDid.uri,
        filter : { recordId: realtimeA.id },
      });
      expect(rawRealtimeRead.status.code).toBe(401);

      const rawRoleQuery = await liveReader.dwn.records.query({
        from   : aliceDid.uri,
        filter : { contextId: notebook.contextId, module: uri, modulePath: 'notebook/editor' },
      });
      expect(rawRoleQuery.records).toHaveLength(0);

      // Step 3: Disconnect owner Alice — Editor writes delta 4 + new attachment, Admin squashes!
      // Both write directly to Alice's live remote dwn-server via sendRequest while Alice does zero work!
      const ts4 = '2026-06-01T10:00:04.000000Z';
      const { reply: editorDeltaReply, message: editorDelta4 } = await harness.agent.dwn.sendRequest({
        author        : editorDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data             : textEncoder.encode('Editor live paragraph 3'),
          dataFormat       : 'application/octet-stream',
          dateCreated      : ts4,
          messageTimestamp : ts4,
          module           : uri,
          modulePath       : 'notebook/page/delta',
          moduleRole       : 'notebook/editor',
          parentContextId  : pageA.contextId,
          schema           : NotebookModule.definition.types.delta.schema,
        },
      });
      expect(editorDeltaReply.status.code).toBe(202);

      const newAttBytes = textEncoder.encode('editor-added-attachment-bytes');
      const { reply: editorAttReply, message: editorAttachment } = await harness.agent.dwn.sendRequest({
        author        : editorDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data            : newAttBytes,
          dataFormat      : 'application/octet-stream',
          module          : uri,
          modulePath      : 'notebook/page/attachment',
          moduleRole      : 'notebook/editor',
          parentContextId : pageA.contextId,
          schema          : NotebookModule.definition.types.attachment.schema,
        },
      });
      expect(editorAttReply.status.code).toBe(202);

      // Connected live WebSocket subscriber receives editor's delta in real time!
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(liveDeltaFrames.has(editorDelta4!.recordId)).toBe(true);
      });
      expect(reconstructMarkdown(liveDeltaFrames.values())).toBe(
        '# Title\nParagraph 1\nParagraph 2\nEditor live paragraph 3',
      );

      // Admin compacts (squashes) the delta history with a full-state snapshot!
      const ts5 = '2026-06-01T10:00:05.000000Z';
      const compactedText = '# Title\nCompacted Snapshot Body';
      const { reply: squashReply, message: squashDelta } = await harness.agent.dwn.sendRequest({
        author        : adminDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data             : textEncoder.encode(compactedText),
          dataFormat       : 'application/octet-stream',
          dateCreated      : ts5,
          messageTimestamp : ts5,
          module           : uri,
          modulePath       : 'notebook/page/delta',
          moduleRole       : 'notebook/admin',
          parentContextId  : pageA.contextId,
          schema           : NotebookModule.definition.types.delta.schema,
          squash           : true,
        },
      });
      expect(squashReply.status.code).toBe(202);

      // Editor adds one more delta AFTER the squash so both snapshot + post-squash delta exist!
      const ts6 = '2026-06-01T10:00:06.000000Z';
      const { reply: postSquashReply, message: postSquashDelta } = await harness.agent.dwn.sendRequest({
        author        : editorDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data             : textEncoder.encode('Post-squash addendum'),
          dataFormat       : 'application/octet-stream',
          dateCreated      : ts6,
          messageTimestamp : ts6,
          module           : uri,
          modulePath       : 'notebook/page/delta',
          moduleRole       : 'notebook/editor',
          parentContextId  : pageA.contextId,
          schema           : NotebookModule.definition.types.delta.schema,
        },
      });
      expect(postSquashReply.status.code).toBe(202);

      // Wait for connected WebSocket subscriber to receive squash write + post-squash delta!
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(liveDeltaFrames.has(squashDelta!.recordId)).toBe(true);
        expect(liveDeltaFrames.has(postSquashDelta!.recordId)).toBe(true);
      });
      expect(liveDeltaFrames.get(squashDelta!.recordId)!.squash).toBe(true);
      const liveMarkdown = reconstructMarkdown(liveDeltaFrames.values());
      expect(liveMarkdown).toBe('# Title\nCompacted Snapshot Body\nPost-squash addendum');

      // Fresh anonymous reader opens A by link and converges to the EXACT same Markdown and sees the new attachment!
      const freshReader = createAnonymousReader();
      const freshView = await freshReader.dwn.records.openPublicAudience({
        from     : aliceDid.uri,
        module   : NotebookModule,
        recordId : pageA.id,
      });
      try {
        const freshDeltas = await freshView.query('delta', { dateSort: DateSort.CreatedAscending });
        expect(freshDeltas.status.code).toBe(200);
        const freshFrames: DeltaFrame[] = [];
        for (const rec of freshDeltas.records) {
          freshFrames.push({
            id        : rec.id,
            squash    : rec.squash,
            text      : textDecoder.decode(await rec.data.bytes()),
            timestamp : rec.dateCreated,
          });
        }
        expect(reconstructMarkdown(freshFrames)).toBe(liveMarkdown);

        const freshAtt = await freshView.read('attachment', editorAttachment!.recordId);
        expect(freshAtt.status.code).toBe(200);
        expect(await freshAtt.record!.data.bytes()).toEqual(newAttBytes);
      } finally {
        await freshView.close();
      }

      // Step 4: Withdraw page A in ONE write (zero child writes) and push to live dwn-server.
      const retainedMemberHandle = queriedLarge;
      const withdrawSpy = sinon.spy(harness.agent, 'processDwnRequest');
      await Time.minimalSleep();
      await pageA.update({ published: false });
      const withdrawWrites = withdrawSpy.getCalls().filter(
        (call): boolean => call.args[0].messageType === DwnInterface.RecordsWrite,
      );
      expect(withdrawWrites).toHaveLength(1);
      expect(withdrawWrites[0].args[0].dataStream).toBeUndefined();
      withdrawSpy.restore();

      await harness.agent.sync.sync('push');

      // Connected live WebSocket view receives RecordsSubscribeDeliveryAuthorizationFailed & closes itself!
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(liveView.isClosed).toBe(true);
        expect(observedEvents.some((event): boolean =>
          event.type === 'error' &&
          event.error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
        )).toBe(true);
      });

      // Subsequent operations on closed view AND retained member handle fail cleanly!
      await expect(liveView.query('delta')).rejects.toThrow('is closed');
      await expect(liveView.read('attachment', smallAttachmentA.id)).rejects.toThrow('is closed');
      await expect(liveView.count('delta')).rejects.toThrow('is closed');
      await expect(liveView.subscribe('delta', (): void => {})).rejects.toThrow('is closed');
      await expect(retainedMemberHandle.data.bytes()).rejects.toThrow('is closed');

      // Fresh anonymous reader cannot open A after withdrawal.
      const postWithdrawReader = createAnonymousReader();
      await expect(postWithdrawReader.dwn.records.openPublicAudience({
        from     : aliceDid.uri,
        module   : NotebookModule,
        recordId : pageA.id,
      })).rejects.toThrow(DwnResponseError);

      // Authorized private readers (owner Alice & role-holder Viewer) STILL read & decrypt!
      expect(await pageA.value()).toEqual({ title: 'Public Spec Page A' });
      const viewerRead = await harness.agent.dwn.sendRequest({
        author        : viewerDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsRead,
        messageParams : {
          filter     : { recordId: postSquashDelta!.recordId },
          moduleRole : 'notebook/viewer',
        },
      });
      expect(viewerRead.reply.status.code).toBe(200);
      const viewerDecrypted = await DataStream.toBytes(await harness.agent.dwn.decryptRecordData({
        author       : viewerDid.uri,
        dataStream   : viewerRead.reply.entry!.data!,
        moduleRole   : 'notebook/viewer',
        recordsWrite : viewerRead.reply.entry!.recordsWrite,
        target       : aliceDid.uri,
      }));
      expect(textDecoder.decode(viewerDecrypted)).toBe('Post-squash addendum');

      // Republish page A -> fresh reader reopens the EXACT SAME link and reads all content!
      await Time.minimalSleep();
      await pageA.update({ published: true });
      await harness.agent.sync.sync('push');

      const reopenedView = await postWithdrawReader.dwn.records.openPublicAudience({
        from     : aliceDid.uri,
        module   : NotebookModule,
        recordId : pageA.id,
      });
      try {
        expect(await reopenedView.page.data.json()).toEqual({ title: 'Public Spec Page A' });
        const reopenedDeltas = await reopenedView.query('delta', { dateSort: DateSort.CreatedAscending });
        const reopenedFrames: DeltaFrame[] = [];
        for (const rec of reopenedDeltas.records) {
          reopenedFrames.push({
            id        : rec.id,
            squash    : rec.squash,
            text      : textDecoder.decode(await rec.data.bytes()),
            timestamp : rec.dateCreated,
          });
        }
        expect(reconstructMarkdown(reopenedFrames)).toBe(liveMarkdown);
      } finally {
        await reopenedView.close();
      }
    } finally {
      await liveView.close();
    }
  }, 45_000);

  it('supports delegated publishing, rejects prohibited-publication delegates and writers lacking root key, and accepts plain ModuleDefinition', async () => {
    const uri = `https://example.com/notesd-delegates/${crypto.randomUUID()}`;
    const NotebookModule = createTypedNotebookModule(uri);
    const typedAlice = new TypedEnbox(dwnAlice, NotebookModule);
    await typedAlice.configure();
    await harness.agent.sync.setIdentityOptions({ did: aliceDid.uri, options: { modules: [uri] } });

    const notebook = await typedAlice.records.create('notebook', { data: { title: 'Delegated NB' } });
    const page = await typedAlice.records.create('notebook/page', {
      data            : { title: 'Delegate Page' },
      parentContextId : notebook.contextId,
    });
    const delta = await typedAlice.records.create('notebook/page/delta', {
      data            : textEncoder.encode('delegate-visible-delta'),
      parentContextId : page.contextId,
    });
    await harness.agent.sync.sync('push');

    // 1. Writer lacking access to root key/bundle (isolated outsider agent without Alice's local page) fails fast!
    const outsiderHarness = await PlatformAgentTestHarness.setup({
      agentClass       : EnboxUserAgent,
      agentStores      : 'memory',
      testDataLocation : `__TESTDATA__/public-audience-outsider-${crypto.randomUUID()}`,
    });
    try {
      await outsiderHarness.clearStorage();
      await outsiderHarness.createAgentDid();
      const isolatedOutsider = await outsiderHarness.createIdentity({ name: 'IsolatedOutsider', testDwnUrls });
      await expect(outsiderHarness.agent.dwn.sendRequest({
        author        : isolatedOutsider.did.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsWrite,
        messageParams : {
          data            : textEncoder.encode('unauthorized-child'),
          dataFormat      : 'application/octet-stream',
          module          : uri,
          modulePath      : 'notebook/page/delta',
          parentContextId : page.contextId,
          schema          : NotebookModule.definition.types.delta.schema,
        },
      })).rejects.toThrow('Unable to obtain authenticated \'$publicAudience\' root');
    } finally {
      await outsiderHarness.clearStorage();
      await outsiderHarness.closeStorage();
    }

    // 2. Prohibited-publication delegate fails to publish.
    const prohibitedDelegate = (await harness.createIdentity({ name: 'ProhibitedDel', testDwnUrls })).did;
    const prohibitedWriteGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      conditions  : { publication: PermissionConditionPublication.Prohibited },
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : prohibitedDelegate.uri,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: uri },
      store       : true,
    });
    await expect(harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : prohibitedDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : page.dataCid,
        dataFormat      : page.dataFormat,
        dataSize        : page.dataSize,
        dateCreated     : page.dateCreated,
        delegatedGrant  : prohibitedWriteGrant.message,
        encryption      : page.encryption,
        module          : uri,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        published       : true,
        recordId        : page.id,
        schema          : NotebookModule.definition.types.page.schema,
      },
    })).rejects.toThrow('prohibits publishing');

    // 3. Authorized read+write delegate publishes page -> anonymous openPublicAudience with PLAIN ModuleDefinition succeeds!
    const rwDelegate = (await harness.createIdentity({ name: 'RWDel', testDwnUrls })).did;
    const rwWriteGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : rwDelegate.uri,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: uri },
      store       : true,
    });
    const rwReadGrant = await harness.agent.permissions.createGrant({
      author      : aliceDid.uri,
      dateExpires : '2099-01-01T00:00:00.000000Z',
      delegated   : true,
      grantedTo   : rwDelegate.uri,
      scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Read, module: uri },
      store       : true,
    });
    const delDoc = await harness.agent.did.resolve(rwDelegate.uri);
    const encVm = delDoc.didDocument!.verificationMethod!.find((vm): boolean => vm.publicKeyJwk?.crv === 'X25519')!;
    await createGrantKeyRecordsForGrants({
      agent                : harness.agent,
      grantMessages        : [rwReadGrant.message],
      granteeDid           : rwDelegate.uri,
      granteeRootPublicKey : encVm.publicKeyJwk as PublicKeyJwk,
      ownerDid             : aliceDid.uri,
    });

    await Time.minimalSleep();
    const { reply: delPubReply } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      granteeDid    : rwDelegate.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsWrite,
      messageParams : {
        dataCid         : page.dataCid,
        dataFormat      : page.dataFormat,
        dataSize        : page.dataSize,
        dateCreated     : page.dateCreated,
        delegatedGrant  : rwWriteGrant.message,
        encryption      : page.encryption,
        module          : uri,
        modulePath      : 'notebook/page',
        parentContextId : notebook.contextId,
        published       : true,
        recordId        : page.id,
        schema          : NotebookModule.definition.types.page.schema,
      },
    });
    expect(delPubReply.status.code).toBe(202);
    await harness.agent.sync.sync('push');

    const reader = createAnonymousReader();
    // Pass plain ModuleDefinition (not TypedModule) to verify both module input forms.
    const view = await reader.dwn.records.openPublicAudience({
      from     : aliceDid.uri,
      module   : NotebookModule.definition,
      recordId : page.id,
    });
    try {
      expect(await view.page.data.json()).toEqual({ title: 'Delegate Page' });
      const readDelta = await view.read('delta', delta.id);
      expect(readDelta.status.code).toBe(200);
      expect(textDecoder.decode(await readDelta.record!.data.bytes())).toBe('delegate-visible-delta');
    } finally {
      await view.close();
    }
  }, 30_000);

  it('closes a real WebSocket subscription without ACKing when the remote sends a forged publicAudience frame', async () => {
    const uri = `https://example.com/ws-forged/${crypto.randomUUID()}`;
    const NotebookModule = createTypedNotebookModule(uri);
    const typedAlice = new TypedEnbox(dwnAlice, NotebookModule);
    await typedAlice.configure();

    const notebook = await typedAlice.records.create('notebook', { data: { title: 'WS Test' } });
    const page = await typedAlice.records.create('notebook/page', {
      data            : { title: 'WS Page' },
      parentContextId : notebook.contextId,
    });
    const delta = await typedAlice.records.create('notebook/page/delta', {
      data            : textEncoder.encode('authentic-ws-delta'),
      parentContextId : page.contextId,
    });
    await Time.minimalSleep();
    await page.update({ published: true });

    // Read raw signed messages & ciphertexts from local DWN.
    const { reply: pageRead } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsRead,
      messageParams : { filter: { recordId: page.id } },
    });
    const pageCiphertext = await DataStream.toBytes(pageRead.entry!.data!);
    const { reply: deltaRead } = await harness.agent.dwn.processRequest({
      author        : aliceDid.uri,
      target        : aliceDid.uri,
      messageType   : DwnInterface.RecordsRead,
      messageParams : { filter: { recordId: delta.id } },
    });
    const deltaCiphertext = await DataStream.toBytes(deltaRead.entry!.data!);

    // Forge a second frame with a tampered signature.
    const forgedDelta = structuredClone(deltaRead.entry!.recordsWrite);
    const sig = forgedDelta.authorization.signature.signatures[0].signature;
    forgedDelta.authorization.signature.signatures[0].signature = `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;

    const ackedPositions: string[] = [];
    let closedByClient = false;

    const server = Bun.serve({
      port: 0,
      async fetch(req, srv): Promise<Response | undefined> {
        const url = new URL(req.url);
        if (url.pathname === '/info') {
          return Response.json({
            maxFileSize              : 10_000_000,
            registrationRequirements : [],
            server                   : 'mock-dwn-server',
            webSocketSupport         : true,
          });
        }
        if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
          if (srv.upgrade(req)) {
            return undefined;
          }
        }
        // HTTP POST JSON-RPC for RecordsRead of the published root page.
        if (req.method === 'POST' && req.body !== null) {
          const { jsonRpcRequest } = await parseHttpDwnRpcRequestBody(req.body);
          const reply: RecordsReadReply = {
            entry: {
              initialWrite : pageRead.entry!.initialWrite,
              recordsWrite : pageRead.entry!.recordsWrite,
            },
            status: { code: 200, detail: 'OK' },
          };
          return new Response(pageCiphertext, {
            headers: {
              'content-type' : 'application/octet-stream',
              'dwn-response' : JSON.stringify({
                id      : jsonRpcRequest.id,
                jsonrpc : '2.0',
                result  : { reply },
              }),
            },
            status: 200,
          });
        }
        return new Response('not found', { status: 404 });
      },
      websocket: {
        message(ws, raw): void {
          const msg = JSON.parse(typeof raw === 'string' ? raw : textDecoder.decode(raw));
          if (msg.method === 'rpc.subscribe.dwn.processMessage') {
            const subId = msg.subscription.id;
            ws.send(JSON.stringify({
              id      : msg.id,
              jsonrpc : '2.0',
              result  : {
                reply: {
                  entries      : [],
                  status       : { code: 200, detail: 'OK' },
                  subscription : { id: subId },
                },
              },
            }));
            // Emit 1 authentic event, then 1 forged event!
            setTimeout((): void => {
              ws.send(JSON.stringify({
                id      : subId,
                jsonrpc : '2.0',
                result  : {
                  subscription: {
                    cursor      : makeCursor('1'),
                    encodedData : Encoder.bytesToBase64Url(deltaCiphertext),
                    event       : { message: deltaRead.entry!.recordsWrite },
                    type        : 'event',
                  },
                },
              }));
              ws.send(JSON.stringify({
                id      : subId,
                jsonrpc : '2.0',
                result  : {
                  subscription: {
                    cursor      : makeCursor('2'),
                    encodedData : Encoder.bytesToBase64Url(deltaCiphertext),
                    event       : { message: forgedDelta },
                    type        : 'event',
                  },
                },
              }));
            }, 15);
          } else if (msg.method === 'rpc.ack') {
            ackedPositions.push(msg.params.cursor.position);
          } else if (msg.method === 'rpc.subscribe.close') {
            closedByClient = true;
            ws.send(JSON.stringify({ id: msg.id, jsonrpc: '2.0', result: {} }));
          }
        },
      },
    });

    const mockDwnUrl = `http://127.0.0.1:${server.port}`;
    const customResolver: DidResolver = {
      resolve: async (didUri: string) => {
        const result = await harness.agent.did.resolve(didUri);
        if (didUri === aliceDid.uri && result.didDocument) {
          result.didDocument = {
            ...result.didDocument,
            service: [{
              id              : `${didUri}#dwn`,
              type            : 'DecentralizedWebNode',
              serviceEndpoint : [mockDwnUrl],
            }],
          };
        }
        return result;
      },
    };

    try {
      const rpcClient = new EnboxRpcClient();
      const anonDwn = new AgentAnonymousDwnApi({ didResolver: customResolver, rpcClient });
      const readerApi = new DwnReaderApi(anonDwn);

      const view = await readerApi.records.openPublicAudience({
        from     : aliceDid.uri,
        module   : NotebookModule,
        recordId : page.id,
      });

      const events: PublicAudienceSubscriptionEvent[] = [];
      const sub = await view.subscribe('delta', (event): void => { events.push(event); });
      expect(sub.status.code).toBe(200);

      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(events.some((e): boolean => e.type === 'error' && e.error.code === 'PublicAudienceVerificationFailed')).toBe(true);
        expect(closedByClient).toBe(true);
      });

      // Authentic frame 1 was delivered & ACKed; forged frame 2 was NOT delivered as write and NOT ACKed!
      expect(events.filter((e): boolean => e.type === 'write')).toHaveLength(1);
      expect(ackedPositions).toEqual(['1']);

      await view.close();
    } finally {
      await WebSocketDwnRpcClient.closeAllConnections();
      server.stop(true);
    }
  }, 15_000);

  describe('PublicAudienceView contract validation, stream cleanup, and reconnect lifecycle', () => {
    it('rejects invalid module declarations, non-root paths, scope overrides, and handles reconnect re-verification & withdrawal', async () => {
      const uri = `https://example.com/view-unit/${crypto.randomUUID()}`;
      const NotebookModule = createTypedNotebookModule(uri);
      const typedAlice = new TypedEnbox(dwnAlice, NotebookModule);
      await typedAlice.configure();

      const notebook = await typedAlice.records.create('notebook', { data: { title: 'Unit NB' } });
      const page = await typedAlice.records.create('notebook/page', {
        data            : { title: 'Unit Page v1' },
        parentContextId : notebook.contextId,
      });
      await Time.minimalSleep();
      await page.update({ published: true });

      const { reply: pageV1Read } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsRead,
        messageParams : { filter: { recordId: page.id } },
      });
      const pageV1Bytes = await DataStream.toBytes(pageV1Read.entry!.data!);
      const pageV1Write = pageV1Read.entry!.recordsWrite;
      const pageInitialWrite = pageV1Read.entry!.initialWrite;

      // Also create a v2 published page update for reconnect refresh testing.
      await Time.minimalSleep();
      await page.update({ data: { title: 'Unit Page v2' }, published: true });
      const { reply: pageV2Read } = await harness.agent.dwn.processRequest({
        author        : aliceDid.uri,
        target        : aliceDid.uri,
        messageType   : DwnInterface.RecordsRead,
        messageParams : { filter: { recordId: page.id } },
      });
      const pageV2Bytes = await DataStream.toBytes(pageV2Read.entry!.data!);
      const pageV2Write = pageV2Read.entry!.recordsWrite;

      // Setup a controllable stubbed AnonymousDwnApi.
      let currentPageReply: () => RecordsReadReply = (): RecordsReadReply => ({
        entry: {
          data         : DataStream.fromBytes(pageV1Bytes),
          initialWrite : pageInitialWrite,
          recordsWrite : pageV1Write,
        },
        status: { code: 200, detail: 'OK' },
      });
      const capturedSubs: {
        handler: DwnSubscriptionHandler;
        resubscribeFactory?: (cursor?: ProgressToken) => Promise<GenericMessage>;
        closed: boolean;
      }[] = [];

      const stubAnonDwn = {
        didResolver      : harness.agent.did,
        recordsRead      : sinon.stub().callsFake(async (): Promise<RecordsReadReply> => currentPageReply()),
        recordsQuery     : sinon.stub().resolves({ entries: [], status: { code: 200, detail: 'OK' } }),
        recordsCount     : sinon.stub().resolves({ count: 0, status: { code: 200, detail: 'OK' } }),
        recordsSubscribe : sinon.stub().callsFake(async (_target, params, handler) => {
          const entry = {
            closed             : false,
            handler,
            resubscribeFactory : params.resubscribeFactory,
          };
          capturedSubs.push(entry);
          return {
            entries      : [],
            status       : { code: 200, detail: 'OK' },
            subscription : {
              id    : `sub-${capturedSubs.length}`,
              close : async (): Promise<void> => { entry.closed = true; },
            },
          };
        }),
      } as unknown as AnonymousDwnApi;

      const readerApi = new DwnReaderApi(stubAnonDwn);

      // 1. Module with no $publicAudience root fails fast before network I/O.
      const noAudienceDef: ModuleDefinition = {
        module    : 'https://example.com/no-audience',
        published : true,
        structure : { note: {} },
        types     : { note: { dataFormats: ['text/plain'] } },
      };
      await expect(readerApi.records.openPublicAudience({
        from     : aliceDid.uri,
        module   : noAudienceDef,
        recordId : page.id,
      })).rejects.toThrow('does not declare any $publicAudience root');

      // 2. Record whose modulePath is NOT a declared $publicAudience root fails and cancels its stream.
      let wrongPathStreamCancelled = false;
      currentPageReply = (): RecordsReadReply => ({
        entry: {
          data         : new ReadableStream<Uint8Array>({ cancel(): void { wrongPathStreamCancelled = true; } }),
          recordsWrite : { ...pageV1Write, descriptor: { ...pageV1Write.descriptor, modulePath: 'notebook' } },
        },
        status: { code: 200, detail: 'OK' },
      });
      await expect(readerApi.records.openPublicAudience({
        from     : aliceDid.uri,
        module   : NotebookModule,
        recordId : page.id,
      })).rejects.toThrow('is not a declared $publicAudience root');
      expect(wrongPathStreamCancelled).toBe(true);

      // 3. Record failing verifyPublishedPublicAudienceRoot cancels its stream.
      let invalidSigStreamCancelled = false;
      currentPageReply = (): RecordsReadReply => ({
        entry: {
          data         : new ReadableStream<Uint8Array>({ cancel(): void { invalidSigStreamCancelled = true; } }),
          recordsWrite : { ...pageV1Write, descriptor: { ...pageV1Write.descriptor, published: false } },
        },
        status: { code: 200, detail: 'OK' },
      });
      await expect(readerApi.records.openPublicAudience({
        from     : aliceDid.uri,
        module   : NotebookModule,
        recordId : page.id,
      })).rejects.toThrow();
      expect(invalidSigStreamCancelled).toBe(true);

      // 4. Open valid view v1 and verify all scope/validation guards.
      currentPageReply = (): RecordsReadReply => ({
        entry: {
          data         : DataStream.fromBytes(pageV1Bytes),
          initialWrite : pageInitialWrite,
          recordsWrite : pageV1Write,
        },
        status: { code: 200, detail: 'OK' },
      });
      const view = await readerApi.records.openPublicAudience({
        from     : aliceDid.uri,
        module   : NotebookModule,
        recordId : page.id,
      });

      await expect(view.read('delta', '')).rejects.toThrow('non-empty recordId');
      await expect(view.query('delta', { dateSort: DateSort.PublishedDescending as any })).rejects.toThrow('not allowed');
      await expect(view.query('delta', { filter: { module: 'https://other.example' } as any })).rejects.toThrow('filter.module');
      await expect(view.query('delta', { filter: { modulePath: 'notebook/page/attachment' } as any })).rejects.toThrow('filter.modulePath');
      await expect(view.query('delta', { filter: { parentId: 'other-page' } as any })).rejects.toThrow('filter.parentId');
      await expect(view.query('delta', { filter: { published: true } as any })).rejects.toThrow('filter.published');
      await expect(view.query('delta', { filter: { contextId: 'other-ctx' } })).rejects.toThrow('filter.contextId');

      // 5. Subscribe twice (delta + attachment), simulate reconnect with page v2 -> refreshes view.page & coalesces reverify!
      const deltaEvents: PublicAudienceSubscriptionEvent[] = [];
      const attEvents: PublicAudienceSubscriptionEvent[] = [];
      const deltaSub = await view.subscribe('delta', (ev): void => { deltaEvents.push(ev); });
      const attSub = await view.subscribe('attachment', (ev): void => { attEvents.push(ev); });
      expect(capturedSubs).toHaveLength(2);

      // Deliver disconnected + reconnecting lifecycle events.
      await capturedSubs[0].handler({ type: 'disconnected' });
      await capturedSubs[0].handler({ attempt: 1, type: 'reconnecting' });
      expect(deltaEvents.map((e): string => e.type)).toEqual(['disconnected', 'reconnecting']);

      // Server now serves page v2; both resubscribeFactories run concurrently -> coalesced into ONE RecordsRead!
      (stubAnonDwn.recordsRead as sinon.SinonStub).resetHistory();
      currentPageReply = (): RecordsReadReply => ({
        entry: {
          data         : DataStream.fromBytes(pageV2Bytes),
          initialWrite : pageInitialWrite,
          recordsWrite : pageV2Write,
        },
        status: { code: 200, detail: 'OK' },
      });
      await Promise.all([
        capturedSubs[0].resubscribeFactory!(makeCursor('5')),
        capturedSubs[1].resubscribeFactory!(makeCursor('6')),
      ]);
      expect((stubAnonDwn.recordsRead as sinon.SinonStub).calledOnce).toBe(true);
      expect(await view.page.data.json()).toEqual({ title: 'Unit Page v2' });

      // Deliver reconnected + eose -> forwarded cleanly without duplicate reverify.
      await capturedSubs[0].handler({ type: 'reconnected' });
      await capturedSubs[0].handler({ cursor: makeCursor('5'), type: 'eose' });
      expect(deltaEvents.map((e): string => e.type)).toEqual(['disconnected', 'reconnecting', 'reconnected', 'eose']);

      // Direct reconnected (without resubscribeFactory) when page v2 is unchanged cancels unread stream!
      let unchangedStreamCancelled = false;
      currentPageReply = (): RecordsReadReply => ({
        entry: {
          data         : new ReadableStream<Uint8Array>({ cancel(): void { unchangedStreamCancelled = true; } }),
          initialWrite : pageInitialWrite,
          recordsWrite : pageV2Write,
        },
        status: { code: 200, detail: 'OK' },
      });
      await capturedSubs[0].handler({ type: 'reconnected' });
      expect(unchangedStreamCancelled).toBe(true);

      // Closing one individual subscription removes only that one; view stays open.
      await attSub.subscription!.close();
      expect(capturedSubs[1].closed).toBe(true);
      expect(view.isClosed).toBe(false);

      // 6. Simulate page withdrawal while disconnected -> resubscribeFactory closes view & notifies handler!
      currentPageReply = (): RecordsReadReply => ({
        status: { code: 401, detail: 'Unauthorized' },
      });
      await expect(capturedSubs[0].resubscribeFactory!(makeCursor('7'))).rejects.toThrow('no longer published');
      expect(view.isClosed).toBe(true);
      expect(capturedSubs[0].closed).toBe(true);
      expect(deltaEvents.at(-1)?.type).toBe('error');

      // Calling close() again is idempotent.
      await view.close();
      await deltaSub.subscription!.close();

      // 7. Re-open a fresh view and verify direct `reconnected` event on withdrawal also closes view!
      currentPageReply = (): RecordsReadReply => ({
        entry: {
          data         : DataStream.fromBytes(pageV2Bytes),
          initialWrite : pageInitialWrite,
          recordsWrite : pageV2Write,
        },
        status: { code: 200, detail: 'OK' },
      });
      const view2 = await readerApi.records.openPublicAudience({
        from     : aliceDid.uri,
        module   : NotebookModule,
        recordId : page.id,
      });
      const view2Events: PublicAudienceSubscriptionEvent[] = [];
      await view2.subscribe('delta', (ev): void => { view2Events.push(ev); });
      const sub2 = capturedSubs.at(-1)!;

      // Page fails re-verification on direct `reconnected` (e.g., returned tampered unpublished write).
      currentPageReply = (): RecordsReadReply => ({
        entry: {
          data         : DataStream.fromBytes(pageV2Bytes),
          recordsWrite : { ...pageV2Write, descriptor: { ...pageV2Write.descriptor, published: false } },
        },
        status: { code: 200, detail: 'OK' },
      });
      await sub2.handler({ type: 'reconnected' });
      expect(view2.isClosed).toBe(true);
      expect(view2Events).toHaveLength(1);
      expect(view2Events[0].type).toBe('error');
      if (view2Events[0].type === 'error') {
        expect(view2Events[0].error.code).toBe(DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed);
      }

      // 8. Verify ReadOnlyRecord cancels unread stream if publicAudienceAccessor throws (view closed!).
      let cancelledUnreadMember = false;
      const closedMember = new ReadOnlyRecord({
        anonymousDwn           : stubAnonDwn,
        data                   : new ReadableStream<Uint8Array>({ cancel(): void { cancelledUnreadMember = true; } }),
        publicAudienceAccessor : (): VerifiedPublicAudienceContext => { throw new Error('view closed'); },
        rawMessage             : pageV2Write,
        remoteOrigin           : aliceDid.uri,
      });
      await expect(closedMember.data.bytes()).rejects.toThrow('view closed');
      expect(cancelledUnreadMember).toBe(true);
    });
  });
});
