import type { DidResolver } from '@enbox/dids';
import type { Persona } from '../utils/test-data-generator.js';
import type {
  DataStore,
  MessageStore,
  ModuleDefinition,
  RecordsDeleteMessage,
  RecordsWriteMessage,
  ResumableTaskStore,
} from '../../src/index.js';
import type { EventLog, EventSubscription, SubscriptionEvent, SubscriptionMessage } from '../../src/types/subscriptions.js';

import sinon from 'sinon';

import { ArrayUtility } from '../../src/utils/array.js';
import { DataStream } from '../../src/utils/data-stream.js';
import { DateSort } from '../../src/types/records-types.js';
import { Dwn } from '../../src/dwn.js';
import { DwnConstant } from '../../src/core/dwn-constant.js';
import { DwnErrorCode } from '../../src/core/dwn-error.js';
import { Encoder } from '../../src/utils/encoder.js';
import { installEncryptedModule } from '../utils/encryption-control-test-utils.js';
import { Jws } from '../../src/utils/jws.js';
import { Poller } from '../utils/poller.js';
import { PUBLIC_AUDIENCE_DERIVATION_SCHEME } from '../../src/utils/encryption.js';
import { RecordingValidationStateReader } from '../../src/core/recording-validation-state-reader.js';
import { Records } from '../../src/utils/records.js';
import { RecordsCount } from '../../src/interfaces/records-count.js';
import { RecordsDelete } from '../../src/interfaces/records-delete.js';
import { RecordsQuery } from '../../src/interfaces/records-query.js';
import { RecordsRead } from '../../src/interfaces/records-read.js';
import { RecordsSubscribe } from '../../src/interfaces/records-subscribe.js';
import { RecordsWrite } from '../../src/interfaces/records-write.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { TestEventLog } from '../test-event-stream.js';
import { TestStores } from '../test-stores.js';
import { Time } from '../../src/utils/time.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  buildPublicAudienceMemberWrite,
  buildPublicAudienceRootWrite,
  buildPublishRootUpdate,
  buildWithdrawRootUpdate,
  NOTESD_PUBLIC_AUDIENCE_MODULE_URI,
  setupNotesdPublicAudienceNotebook,
} from '../utils/public-audience-test-helpers.js';
import { DidKey, UniversalResolver } from '@enbox/dids';
import { DwnInterfaceName, DwnMethodName } from '../../src/index.js';

const MODULE_URI = NOTESD_PUBLIC_AUDIENCE_MODULE_URI;

export function testPublicAudienceServing(): void {
  describe('Public Audience Scoped Serving', () => {
    let didResolver: DidResolver;
    let messageStore: MessageStore;
    let dataStore: DataStore;
    let resumableTaskStore: ResumableTaskStore;
    let eventLog: EventLog;
    let dwn: Dwn;
    let recorder: RecordingValidationStateReader;

    beforeAll(async () => {
      didResolver = new UniversalResolver({ didResolvers: [DidKey] });
      const stores = TestStores.get();
      messageStore = stores.messageStore;
      dataStore = stores.dataStore;
      resumableTaskStore = stores.resumableTaskStore;
      eventLog = TestEventLog.get();
      dwn = await Dwn.create({
        didResolver, messageStore, dataStore, eventLog, resumableTaskStore,
        instrumentValidationStateReader: (reader): RecordingValidationStateReader => {
          recorder = new RecordingValidationStateReader(reader);
          return recorder;
        },
      });
    });

    beforeEach(async () => {
      sinon.restore();
      await messageStore.clear();
      await dataStore.clear();
      await resumableTaskStore.clear();
    });

    afterAll(async () => {
      sinon.restore();
      await dwn.close();
    });

    async function publishPage(tenant: Persona, sourceMessage: RecordsWriteMessage): Promise<RecordsWriteMessage> {
      const { recordsWrite } = await buildPublishRootUpdate({ sourceMessage, tenant });
      expect((await dwn.processMessage(tenant.did, recordsWrite.message)).status.code).toBe(202);
      return recordsWrite.message;
    }

    async function withdrawPage(tenant: Persona, sourceMessage: RecordsWriteMessage): Promise<RecordsWriteMessage> {
      const recordsWrite = await buildWithdrawRootUpdate({ sourceMessage, tenant });
      expect((await dwn.processMessage(tenant.did, recordsWrite.message)).status.code).toBe(202);
      return recordsWrite.message;
    }

    async function assertOpaqueNotFound(
      tenant: string,
      filter: { module: string; modulePath: string; parentId: string; recordId: string; contextId?: string },
    ): Promise<void> {
      const readReply = await dwn.processMessage(tenant, (await RecordsRead.create({ filter, publicAudience: true })).message);
      expect(readReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(readReply.entry).toBeUndefined();

      const { recordId: _recordId, ...collectionFilter } = filter;
      const queryReply = await dwn.processMessage(tenant, (await RecordsQuery.create({ filter: collectionFilter, publicAudience: true })).message);
      expect(queryReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(queryReply.entries).toBeUndefined();

      const countReply = await dwn.processMessage(tenant, (await RecordsCount.create({ filter: collectionFilter, publicAudience: true })).message);
      expect(countReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(countReply.count).toBeUndefined();

      const received: SubscriptionMessage[] = [];
      const subReply = await dwn.processMessage(tenant, (await RecordsSubscribe.create({
        filter: collectionFilter, publicAudience: true,
      })).message, { subscriptionHandler: (msg): void => { received.push(msg); } });
      expect(subReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(subReply.subscription).toBeUndefined();
      expect(received).toEqual([]);
    }

    it('should serve scoped Read, paginated Query, Count, and Subscribe (snapshot, live, squash, delete, cursor) for a live published page', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const editor = await TestDataGenerator.generateDidKeyPersona();
      const admin = await TestDataGenerator.generateDidKeyPersona();
      const setup = await setupNotesdPublicAudienceNotebook(dwn, alice, { admin, editor });

      const pageAFix = await buildPublicAudienceRootWrite({
        author          : alice,
        definition      : setup.definition,
        modulePath      : 'notebook/page',
        parentContextId : setup.notebook.contextId,
        roleAudiences   : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, pageAFix.message, { dataStream: pageAFix.dataStream })).status.code).toBe(202);
      const pageBFix = await buildPublicAudienceRootWrite({
        author          : alice,
        definition      : setup.definition,
        modulePath      : 'notebook/page',
        parentContextId : setup.notebook.contextId,
        roleAudiences   : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, pageBFix.message, { dataStream: pageBFix.dataStream })).status.code).toBe(202);

      const delta1 = await buildPublicAudienceMemberWrite({
        author        : alice, definition    : setup.definition, modulePath    : 'notebook/page/delta',
        parentPage    : pageAFix.message, plaintext     : Encoder.stringToBytes('delta-1'), roleAudiences : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, delta1.message, { dataStream: delta1.dataStream })).status.code).toBe(202);

      await Time.minimalSleep();
      const delta2 = await buildPublicAudienceMemberWrite({
        author        : editor, definition    : setup.definition, modulePath    : 'notebook/page/delta', moduleRole    : 'notebook/editor',
        parentPage    : pageAFix.message, plaintext     : Encoder.stringToBytes('delta-2-editor'), roleAudiences : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, delta2.message, { dataStream: delta2.dataStream })).status.code).toBe(202);

      const largeAttachment = await buildPublicAudienceMemberWrite({
        author        : editor, definition    : setup.definition, modulePath    : 'notebook/page/attachment', moduleRole    : 'notebook/editor',
        parentPage    : pageAFix.message, plaintext     : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 64),
        roleAudiences : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, largeAttachment.message, { dataStream: largeAttachment.dataStream })).status.code).toBe(202);

      const privateNoteA = await buildPublicAudienceMemberWrite({
        author                 : alice, definition             : setup.definition, modulePath             : 'notebook/page/privateNote',
        parentPage             : pageAFix.message, plaintext              : Encoder.objectToBytes({ secret: true }), publicAudienceOverride : [],
      });
      expect((await dwn.processMessage(alice.did, privateNoteA.message, { dataStream: privateNoteA.dataStream })).status.code).toBe(202);

      const deltaB = await buildPublicAudienceMemberWrite({
        author        : alice, definition    : setup.definition, modulePath    : 'notebook/page/delta',
        parentPage    : pageBFix.message, plaintext     : Encoder.stringToBytes('page-b'), roleAudiences : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, deltaB.message, { dataStream: deltaB.dataStream })).status.code).toBe(202);

      const deltaFilter = { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageAFix.message.recordId };
      // Private page A returns opaque 404 across all 4 methods.
      await assertOpaqueNotFound(alice.did, { ...deltaFilter, recordId: delta1.message.recordId });

      // Publish page A with ONE metadata-only write (disclosedAudienceKey only, zero disclosedCek).
      let pageA = await publishPage(alice, pageAFix.message);

      // 1. Scoped RecordsRead (inline delta + large external DataStore attachment) decrypts via Records.decryptWithPublicAudience.
      const readDelta1 = await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: { ...deltaFilter, recordId: delta1.message.recordId, contextId: delta1.message.contextId }, publicAudience: true,
      })).message);
      expect(readDelta1.status.code).toBe(200);
      expect(readDelta1.entry!.recordsWrite).toEqual(delta1.message);
      const decryptedDelta1 = await DataStream.toBytes(await Records.decryptWithPublicAudience(
        readDelta1.entry!.recordsWrite!, readDelta1.entry!.data!, pageAFix.audiencePrivateKeyBytes,
      ));
      expect(ArrayUtility.byteArraysEqual(decryptedDelta1, delta1.plaintext)).toBe(true);

      const readAttachment = await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: {
          module     : MODULE_URI, modulePath : 'notebook/page/attachment', parentId   : pageA.recordId,
          recordId   : largeAttachment.message.recordId, contextId  : pageA.contextId, schema     : 'https://notesd.example/schemas/attachment',
        },
        publicAudience: true,
      })).message);
      expect(readAttachment.status.code).toBe(200);
      const decryptedAttach = await DataStream.toBytes(await Records.decryptWithPublicAudience(
        readAttachment.entry!.recordsWrite!, readAttachment.entry!.data!, pageAFix.audiencePrivateKeyBytes,
      ));
      expect(ArrayUtility.byteArraysEqual(decryptedAttach, largeAttachment.plaintext)).toBe(true);

      // 2. Scoped paginated RecordsQuery & RecordsCount.
      const q1 = await dwn.processMessage(alice.did, (await RecordsQuery.create({
        filter: deltaFilter, dateSort: DateSort.CreatedAscending, pagination: { limit: 1 }, publicAudience: true,
      })).message);
      expect(q1.status.code).toBe(200);
      expect(q1.entries!.map((e): string => e.recordId)).toEqual([delta1.message.recordId]);
      expect(q1.cursor).toBeDefined();

      const q2 = await dwn.processMessage(alice.did, (await RecordsQuery.create({
        filter         : { ...deltaFilter, contextId: pageA.contextId }, dateSort       : DateSort.CreatedAscending,
        pagination     : { limit: 1, cursor: q1.cursor }, publicAudience : true,
      })).message);
      expect(q2.status.code).toBe(200);
      expect(q2.entries!.map((e): string => e.recordId)).toEqual([delta2.message.recordId]);

      const countAll = await dwn.processMessage(alice.did, (await RecordsCount.create({ filter: deltaFilter, publicAudience: true })).message);
      expect(countAll.count).toBe(2);
      const countEditor = await dwn.processMessage(alice.did, (await RecordsCount.create({
        filter: { ...deltaFilter, author: editor.did }, publicAudience: true,
      })).message);
      expect(countEditor.count).toBe(1);

      // 3. Broad anonymous Read/Query/Count/Subscribe WITHOUT publicAudience: true never expose listed children.
      const broadRead = await RecordsRead.create({ filter: { recordId: delta1.message.recordId } });
      expect((await dwn.processMessage(alice.did, broadRead.message)).status.code).toBe(401);
      expect((await dwn.processMessage(alice.did, (await RecordsQuery.create({ filter: deltaFilter })).message)).entries).toHaveLength(0);
      expect((await dwn.processMessage(alice.did, (await RecordsCount.create({ filter: deltaFilter })).message)).count).toBe(0);
      const broadEvents: SubscriptionMessage[] = [];
      const broadSub = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({ filter: deltaFilter })).message, {
        subscriptionHandler: (msg): void => { broadEvents.push(msg); },
      });
      expect(broadSub.entries).toHaveLength(0);

      // Unlisted child, sibling private page B, and cross-parent read -> opaque 404.
      await assertOpaqueNotFound(alice.did, {
        module: MODULE_URI, modulePath: 'notebook/page/privateNote', parentId: pageA.recordId, recordId: privateNoteA.message.recordId,
      });
      await assertOpaqueNotFound(alice.did, {
        module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageBFix.message.recordId, recordId: deltaB.message.recordId,
      });
      const crossParent = await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: { ...deltaFilter, recordId: deltaB.message.recordId }, publicAudience: true,
      })).message);
      expect(crossParent.status).toEqual({ code: 404, detail: 'Not Found' });

      // 4. Scoped RecordsSubscribe: snapshot + live editor write + parent edit (consumed internally) + admin squash + delete + cursor catch-up.
      const liveMessages: SubscriptionMessage[] = [];
      const subReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, dateSort: DateSort.CreatedAscending, publicAudience: true,
      })).message, { subscriptionHandler: (msg): void => { liveMessages.push(msg); } });
      expect(subReply.status.code).toBe(200);
      expect(subReply.entries!.map((e): string => e.recordId)).toEqual([delta1.message.recordId, delta2.message.recordId]);

      await Time.minimalSleep();
      const delta3 = await buildPublicAudienceMemberWrite({
        author        : editor, definition    : setup.definition, modulePath    : 'notebook/page/delta', moduleRole    : 'notebook/editor',
        parentPage    : pageA, plaintext     : Encoder.stringToBytes('delta-3-live'), roleAudiences : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, delta3.message, { dataStream: delta3.dataStream })).status.code).toBe(202);
      await Poller.pollUntilSuccessOrTimeout(async () => { expect(liveMessages).toHaveLength(1); });
      const cursorAfterDelta3 = (liveMessages[0] as SubscriptionEvent).cursor;

      // Parent metadata update while still published is consumed internally and never forwarded.
      await Time.minimalSleep();
      const pageEdit = await RecordsWrite.createFrom({
        recordsWriteMessage: pageA, tags: { revised: true }, signer: Jws.createSigner(alice),
      });
      expect((await dwn.processMessage(alice.did, pageEdit.message)).status.code).toBe(202);
      pageA = pageEdit.message;

      // Admin squash + post-squash write + delete.
      await Time.minimalSleep();
      const squashDelta = await buildPublicAudienceMemberWrite({
        author        : admin, definition    : setup.definition, modulePath    : 'notebook/page/delta', moduleRole    : 'notebook/admin',
        parentPage    : pageA, plaintext     : Encoder.stringToBytes('delta-squash'), roleAudiences : setup.roleAudiences, squash        : true,
      });
      expect((await dwn.processMessage(alice.did, squashDelta.message, { dataStream: squashDelta.dataStream })).status.code).toBe(202);

      await Time.minimalSleep();
      const postSquash = await buildPublicAudienceMemberWrite({
        author        : editor, definition    : setup.definition, modulePath    : 'notebook/page/delta', moduleRole    : 'notebook/editor',
        parentPage    : pageA, plaintext     : Encoder.stringToBytes('post-squash'), roleAudiences : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, postSquash.message, { dataStream: postSquash.dataStream })).status.code).toBe(202);

      await Time.minimalSleep();
      expect((await dwn.processMessage(alice.did, (await RecordsDelete.create({
        recordId: postSquash.message.recordId, signer: Jws.createSigner(alice),
      })).message)).status.code).toBe(202);

      await Poller.pollUntilSuccessOrTimeout(async () => { expect(liveMessages).toHaveLength(4); });
      const liveIds = liveMessages.map((m): string => {
        const msg = (m as SubscriptionEvent).event.message;
        return Records.isRecordsWrite(msg) ? msg.recordId : (msg as RecordsDeleteMessage).descriptor.recordId;
      });
      expect(liveIds).toEqual([delta3.message.recordId, squashDelta.message.recordId, postSquash.message.recordId, postSquash.message.recordId]);
      expect(liveIds).not.toContain(pageA.recordId);
      expect((liveMessages[3] as SubscriptionEvent).event.initialWrite?.recordId).toBe(postSquash.message.recordId);
      expect(broadEvents).toEqual([]);

      // Deleted child returns opaque 404 on scoped RecordsRead.
      expect((await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: { ...deltaFilter, recordId: postSquash.message.recordId }, publicAudience: true,
      })).message)).status).toEqual({ code: 404, detail: 'Not Found' });

      // Cursor catch-up replays squash + post-squash + delete, suppresses parent edit, emits EOSE, and delivers live events.
      const cursorMessages: SubscriptionMessage[] = [];
      const cursorSub = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, cursor: cursorAfterDelta3, publicAudience: true,
      })).message, { subscriptionHandler: (msg): void => { cursorMessages.push(msg); } });
      expect(cursorSub.status.code).toBe(200);
      expect(cursorMessages.map((m): string => m.type)).toEqual(['event', 'event', 'event', 'eose']);

      await Time.minimalSleep();
      const delta5 = await buildPublicAudienceMemberWrite({
        author        : editor, definition    : setup.definition, modulePath    : 'notebook/page/delta', moduleRole    : 'notebook/editor',
        parentPage    : pageA, plaintext     : Encoder.stringToBytes('delta-5'), roleAudiences : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, delta5.message, { dataStream: delta5.dataStream })).status.code).toBe(202);
      await Poller.pollUntilSuccessOrTimeout(async () => { expect(cursorMessages).toHaveLength(5); });

      // Stale cursor returns 410 ProgressGap.
      const gapReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, cursor: { ...cursorAfterDelta3, streamId: 'wrong-stream' }, publicAudience: true,
      })).message, { subscriptionHandler: (): void => {} });
      expect(gapReply.status.code).toBe(410);

      await broadSub.subscription!.close();
      await subReply.subscription!.close();
      await cursorSub.subscription!.close();
    });

    it('should return opaque 404 for withdrawn, deleted, missing, unlisted, and dataless-replica pages and enforce $recordLimit', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const setup = await setupNotesdPublicAudienceNotebook(dwn, alice);
      const pageFix = await buildPublicAudienceRootWrite({
        author          : alice, definition      : setup.definition, modulePath      : 'notebook/page',
        parentContextId : setup.notebook.contextId, roleAudiences   : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, pageFix.message, { dataStream: pageFix.dataStream })).status.code).toBe(202);
      const delta1 = await buildPublicAudienceMemberWrite({
        author        : alice, definition    : setup.definition, modulePath    : 'notebook/page/delta',
        parentPage    : pageFix.message, roleAudiences : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, delta1.message, { dataStream: delta1.dataStream })).status.code).toBe(202);

      let page = await publishPage(alice, pageFix.message);
      const filter = { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: page.recordId, recordId: delta1.message.recordId };

      // Withdraw -> opaque 404; republish -> restored; delete -> opaque 404.
      page = await withdrawPage(alice, page);
      await assertOpaqueNotFound(alice.did, filter);
      page = await publishPage(alice, page);
      expect((await dwn.processMessage(alice.did, (await RecordsCount.create({
        filter: { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: page.recordId }, publicAudience: true,
      })).message)).count).toBe(1);

      await Time.minimalSleep();
      expect((await dwn.processMessage(alice.did, (await RecordsDelete.create({
        recordId: page.recordId, signer: Jws.createSigner(alice),
      })).message)).status.code).toBe(202);
      await assertOpaqueNotFound(alice.did, filter);

      // Missing page, uninstalled module, and root/top-level path -> opaque 404.
      await assertOpaqueNotFound(alice.did, { ...filter, parentId: 'missingPageId' });
      await assertOpaqueNotFound(alice.did, { ...filter, module: 'https://example.com/uninstalled' });
      await assertOpaqueNotFound(alice.did, { ...filter, modulePath: 'notebook/page', parentId: setup.notebook.recordId });

      // Fresh replica with retained dataless initial page stub -> opaque 404 until live publish arrives.
      const replicaPage = await buildPublicAudienceRootWrite({
        author          : alice, definition      : setup.definition, modulePath      : 'notebook/page',
        parentContextId : setup.notebook.contextId, roleAudiences   : setup.roleAudiences,
      });
      const replicaDelta = await buildPublicAudienceMemberWrite({
        author        : alice, definition    : setup.definition, modulePath    : 'notebook/page/delta',
        parentPage    : replicaPage.message, roleAudiences : setup.roleAudiences,
      });
      expect((await dwn.applyReplicatedMessage(alice.did, replicaPage.message)).kind).toBe('Applied');
      expect((await dwn.applyReplicatedMessage(alice.did, replicaDelta.message, { dataStream: replicaDelta.dataStream })).kind).toBe('Applied');

      const replicaFilter = {
        module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: replicaPage.message.recordId, recordId: replicaDelta.message.recordId,
      };
      await assertOpaqueNotFound(alice.did, replicaFilter);

      const { recordsWrite: replicaPublish } = await buildPublishRootUpdate({ sourceMessage: replicaPage.message, tenant: alice });
      expect((await dwn.applyReplicatedMessage(alice.did, replicaPublish.message, {
        dataStream: DataStream.fromBytes(replicaPage.ciphertext),
      })).kind).toBe('Applied');
      expect((await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: replicaFilter, publicAudience: true,
      })).message)).status.code).toBe(200);

      // `$recordLimit: { max: 1 }` on a listed child filters evicted occupants across Read, Query, and Count.
      const cappedUri = 'https://notesd.example/public-audience-capped/v1';
      const cappedDef = await installEncryptedModule(dwn, alice, {
        module    : cappedUri,
        published : true,
        types     : {
          page : { dataFormats: ['application/json'], encryptionRequired: true },
          item : { dataFormats: ['text/plain'], encryptionRequired: true },
        },
        structure: {
          page: { $publishable: true, $publicAudience: ['item'], item: { $recordLimit: { max: 1 } } },
        },
      } as ModuleDefinition);
      const cappedPage = await buildPublicAudienceRootWrite({ author: alice, definition: cappedDef, modulePath: 'page', published: true });
      expect((await dwn.processMessage(alice.did, cappedPage.message, { dataStream: cappedPage.dataStream })).status.code).toBe(202);
      const newerItem = await buildPublicAudienceMemberWrite({
        author: alice, definition: cappedDef, modulePath: 'page/item', parentPage: cappedPage.message,
      });
      expect((await dwn.processMessage(alice.did, newerItem.message, { dataStream: newerItem.dataStream })).status.code).toBe(202);
      const olderTs = Time.createOffsetTimestamp({ seconds: -10 }, newerItem.message.descriptor.dateCreated);
      const olderItem = await buildPublicAudienceMemberWrite({
        author: alice, dateCreated: olderTs, messageTimestamp: olderTs, definition: cappedDef, modulePath: 'page/item', parentPage: cappedPage.message,
      });
      expect((await dwn.processMessage(alice.did, olderItem.message, { dataStream: olderItem.dataStream })).status.code).toBe(202);

      const cappedFilter = { module: cappedUri, modulePath: 'page/item', parentId: cappedPage.message.recordId };
      const cappedCount = await dwn.processMessage(alice.did, (await RecordsCount.create({ filter: cappedFilter, publicAudience: true })).message);
      expect(cappedCount.count).toBe(1);
      const cappedQuery = await dwn.processMessage(alice.did, (await RecordsQuery.create({ filter: cappedFilter, publicAudience: true })).message);
      expect(cappedQuery.entries!.map((e): string => e.recordId)).toEqual([olderItem.message.recordId]);
      expect((await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: { ...cappedFilter, recordId: newerItem.message.recordId }, publicAudience: true,
      })).message)).status).toEqual({ code: 404, detail: 'Not Found' });
    });

    it('should discard results and return opaque 404 on post-selection withdrawal race in Read, Query, and Count', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const setup = await setupNotesdPublicAudienceNotebook(dwn, alice);
      const pageFix = await buildPublicAudienceRootWrite({
        author          : alice, definition      : setup.definition, modulePath      : 'notebook/page',
        parentContextId : setup.notebook.contextId, roleAudiences   : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, pageFix.message, { dataStream: pageFix.dataStream })).status.code).toBe(202);
      const largeDelta = await buildPublicAudienceMemberWrite({
        author        : alice, definition    : setup.definition, modulePath    : 'notebook/page/delta', parentPage    : pageFix.message,
        plaintext     : TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 32),
        roleAudiences : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, largeDelta.message, { dataStream: largeDelta.dataStream })).status.code).toBe(202);
      const deltaFilter = { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageFix.message.recordId };

      let page = await publishPage(alice, pageFix.message);
      const wrapQueryWithdraw = (): { triggered: () => boolean } => {
        const orig = messageStore.query.bind(messageStore);
        let done = false;
        sinon.stub(messageStore, 'query').callsFake(async (tenant, filters, sort, pagination, options) => {
          const res = await orig(tenant, filters, sort, pagination, options);
          if (!done && filters.some((f): boolean => f.modulePath === 'notebook/page/delta')) {
            done = true;
            page = await withdrawPage(alice, page);
          }
          return res;
        });
        return { triggered: (): boolean => done };
      };

      // 1. Read post-selection withdrawal race (cancels external DataStore stream).
      const readRace = wrapQueryWithdraw();
      const readReply = await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: { ...deltaFilter, recordId: largeDelta.message.recordId }, publicAudience: true,
      })).message);
      expect(readRace.triggered()).toBe(true);
      expect(readReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(readReply.entry).toBeUndefined();
      sinon.restore();

      // 2. Query post-selection withdrawal race.
      page = await publishPage(alice, page);
      const queryRace = wrapQueryWithdraw();
      const queryReply = await dwn.processMessage(alice.did, (await RecordsQuery.create({ filter: deltaFilter, publicAudience: true })).message);
      expect(queryRace.triggered()).toBe(true);
      expect(queryReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(queryReply.entries).toBeUndefined();
      sinon.restore();

      // 3. Count post-selection withdrawal race.
      page = await publishPage(alice, page);
      const origCount = messageStore.count.bind(messageStore);
      let withdrewOnCount = false;
      sinon.stub(messageStore, 'count').callsFake(async (tenant, filters, sort, options) => {
        const count = await origCount(tenant, filters, sort, options);
        if (!withdrewOnCount && filters.some((f): boolean => f.modulePath === 'notebook/page/delta')) {
          withdrewOnCount = true;
          page = await withdrawPage(alice, page);
        }
        return count;
      });
      const countReply = await dwn.processMessage(alice.did, (await RecordsCount.create({ filter: deltaFilter, publicAudience: true })).message);
      expect(withdrewOnCount).toBe(true);
      expect(countReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(countReply.count).toBeUndefined();
    });

    it('should close idle RecordsSubscribe on withdrawal/deletion and handle races, AbortSignal, throwing listeners, and backpressure', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const editor = await TestDataGenerator.generateDidKeyPersona();
      const setup = await setupNotesdPublicAudienceNotebook(dwn, alice, { editor });

      // Part A: Idle withdrawal and idle deletion emit RecordsSubscribeDeliveryAuthorizationFailed & close.
      const pageAFix = await buildPublicAudienceRootWrite({
        author          : alice, definition      : setup.definition, modulePath      : 'notebook/page',
        parentContextId : setup.notebook.contextId, roleAudiences   : setup.roleAudiences, published       : true,
      });
      expect((await dwn.processMessage(alice.did, pageAFix.message, { dataStream: pageAFix.dataStream })).status.code).toBe(202);
      let pageA = pageAFix.message;
      const deltaFilter = { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageA.recordId };

      const idleMessages: SubscriptionMessage[] = [];
      const idleSub = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, { subscriptionHandler: (msg): void => { idleMessages.push(msg); } });
      expect(idleSub.status.code).toBe(200);
      const idleCloseSpy = sinon.spy(idleSub.subscription!, 'close');

      pageA = await withdrawPage(alice, pageA);
      await Poller.pollUntilSuccessOrTimeout(async () => { expect(idleMessages).toHaveLength(1); });
      expect(idleMessages[0].type === 'error' && idleMessages[0].error.code).toBe(DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed);
      expect(idleCloseSpy.calledOnce).toBe(true);

      // Subsequent child write is never delivered after close.
      const afterWithdraw = await buildPublicAudienceMemberWrite({
        author        : editor, definition    : setup.definition, modulePath    : 'notebook/page/delta', moduleRole    : 'notebook/editor',
        parentPage    : pageA, roleAudiences : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, afterWithdraw.message, { dataStream: afterWithdraw.dataStream })).status.code).toBe(202);
      await Time.minimalSleep();
      expect(idleMessages).toHaveLength(1);

      // Idle deletion also closes with RecordsSubscribeDeliveryAuthorizationFailed.
      const pageBFix = await buildPublicAudienceRootWrite({
        author          : alice, definition      : setup.definition, modulePath      : 'notebook/page',
        parentContextId : setup.notebook.contextId, roleAudiences   : setup.roleAudiences, published       : true,
      });
      expect((await dwn.processMessage(alice.did, pageBFix.message, { dataStream: pageBFix.dataStream })).status.code).toBe(202);
      const deleteMessages: SubscriptionMessage[] = [];
      const deleteSub = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageBFix.message.recordId }, publicAudience: true,
      })).message, { subscriptionHandler: (msg): void => { deleteMessages.push(msg); } });
      const deleteCloseSpy = sinon.spy(deleteSub.subscription!, 'close');
      await Time.minimalSleep();
      expect((await dwn.processMessage(alice.did, (await RecordsDelete.create({
        recordId: pageBFix.message.recordId, signer: Jws.createSigner(alice),
      })).message)).status.code).toBe(202);
      await Poller.pollUntilSuccessOrTimeout(async () => { expect(deleteMessages).toHaveLength(1); });
      expect(deleteMessages[0].type === 'error' && deleteMessages[0].error.code).toBe(DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed);
      expect(deleteCloseSpy.calledOnce).toBe(true);

      // Part B: Republish page A, seed cursor + replay deltas, and test setup races, abort, throwing listener, backpressure.
      pageA = await publishPage(alice, pageA);
      const cursorBeforeReplay = (await eventLog.getReplayBounds(alice.did))!.latest;
      for (const label of ['r1', 'r2']) {
        await Time.minimalSleep();
        const m = await buildPublicAudienceMemberWrite({
          author        : alice, definition    : setup.definition, modulePath    : 'notebook/page/delta',
          parentPage    : pageA, plaintext     : Encoder.stringToBytes(label), roleAudiences : setup.roleAudiences,
        });
        expect((await dwn.processMessage(alice.did, m.message, { dataStream: m.dataStream })).status.code).toBe(202);
      }

      const originalSubscribe = eventLog.subscribe.bind(eventLog);
      // 1. Snapshot post-registration withdrawal race -> closed once, opaque 404, zero events.
      let postRegCloseCount = 0;
      sinon.stub(eventLog, 'subscribe').callsFake(async (...args): Promise<EventSubscription> => {
        const sub = await originalSubscribe(...args);
        const origClose = sub.close.bind(sub);
        sub.close = async (): Promise<void> => { postRegCloseCount++; await origClose(); };
        pageA = await withdrawPage(alice, pageA);
        return sub;
      });
      const postRegReceived: SubscriptionMessage[] = [];
      const postRegReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, { subscriptionHandler: (msg): void => { postRegReceived.push(msg); } });
      expect(postRegReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(postRegCloseCount).toBe(1);
      expect(postRegReceived).toEqual([]);
      sinon.restore();

      // 2. Snapshot post-snapshot withdrawal race -> discards snapshot, closes, opaque 404.
      pageA = await publishPage(alice, pageA);
      const origQuery = messageStore.query.bind(messageStore);
      let withdrewPostSnap = false;
      sinon.stub(messageStore, 'query').callsFake(async (tenant, filters, sort, pagination, options) => {
        const res = await origQuery(tenant, filters, sort, pagination, options);
        if (!withdrewPostSnap && filters.some((f): boolean => f.modulePath === 'notebook/page/delta')) {
          withdrewPostSnap = true;
          pageA = await withdrawPage(alice, pageA);
        }
        return res;
      });
      const postSnapReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, { subscriptionHandler: (): void => {} });
      expect(postSnapReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(postSnapReply.entries).toBeUndefined();
      sinon.restore();

      // 2b. Storage error during post-registration or post-snapshot eligibility check -> closes registered subscription once, 500, zero delivery.
      pageA = await publishPage(alice, pageA);
      for (const [label, failOnCall] of [['post-registration', 2], ['post-snapshot', 3]] as const) {
        const origFetchLatest = recorder.fetchLatestRecordState.bind(recorder);
        let fetchCalls = 0;
        let closeCalls = 0;
        const delivered: SubscriptionMessage[] = [];
        const gatedDelta = await buildPublicAudienceMemberWrite({
          author: alice, definition: setup.definition, modulePath: 'notebook/page/delta', parentPage: pageA, roleAudiences: setup.roleAudiences,
        });
        sinon.stub(eventLog, 'subscribe').callsFake(async (...args): Promise<EventSubscription> => {
          const sub = await originalSubscribe(...args);
          const origClose = sub.close.bind(sub);
          sub.close = async (): Promise<void> => { closeCalls++; await origClose(); };
          return sub;
        });
        sinon.stub(recorder, 'fetchLatestRecordState').callsFake(async (tenant, recordId) => {
          fetchCalls++;
          if (fetchCalls === failOnCall) {
            expect((await dwn.processMessage(alice.did, gatedDelta.message, { dataStream: gatedDelta.dataStream })).status.code).toBe(202);
            throw new Error(`${label} storage failure`);
          }
          return origFetchLatest(tenant, recordId);
        });
        try {
          const errReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
            filter: deltaFilter, publicAudience: true,
          })).message, { subscriptionHandler: (msg): void => { delivered.push(msg); } });
          expect(errReply.status.code).toBe(500);
          expect(errReply.status.detail).toContain(`${label} storage failure`);
          expect(errReply.subscription).toBeUndefined();
          expect(errReply.entries).toBeUndefined();
          expect(closeCalls).toBe(1);
        } finally {
          sinon.restore();
        }
        const postErrDelta = await buildPublicAudienceMemberWrite({
          author: alice, definition: setup.definition, modulePath: 'notebook/page/delta', parentPage: pageA, roleAudiences: setup.roleAudiences,
        });
        expect((await dwn.processMessage(alice.did, postErrDelta.message, { dataStream: postErrDelta.dataStream })).status.code).toBe(202);
        await Time.minimalSleep();
        expect(delivered).toEqual([]);
      }

      // 3. Cursor pre-EOSE (empty catch-up) withdrawal -> opaque 404, zero EOSE delivered.
      pageA = await publishPage(alice, pageA);
      const latestCursor = (await eventLog.getReplayBounds(alice.did))!.latest;
      sinon.stub(eventLog, 'subscribe').callsFake(async (...args): Promise<EventSubscription> => {
        pageA = await withdrawPage(alice, pageA);
        return originalSubscribe(...args);
      });
      const preEoseMsgs: SubscriptionMessage[] = [];
      const preEoseReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, cursor: latestCursor, publicAudience: true,
      })).message, { subscriptionHandler: (msg): void => { preEoseMsgs.push(msg); } });
      expect(preEoseReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(preEoseMsgs).toEqual([]);
      sinon.restore();

      // 4. Cursor post-EOSE withdrawal -> terminal error, closed once, opaque 404.
      pageA = await publishPage(alice, pageA);
      let postEoseCloses = 0;
      sinon.stub(eventLog, 'subscribe').callsFake(async (...args): Promise<EventSubscription> => {
        const sub = await originalSubscribe(...args);
        const origClose = sub.close.bind(sub);
        sub.close = async (): Promise<void> => { postEoseCloses++; await origClose(); };
        pageA = await withdrawPage(alice, pageA);
        return sub;
      });
      const postEoseMsgs: SubscriptionMessage[] = [];
      const postEoseReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, cursor: cursorBeforeReplay, publicAudience: true,
      })).message, { subscriptionHandler: (msg): void => { postEoseMsgs.push(msg); } });
      expect(postEoseReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(postEoseCloses).toBe(1);
      expect(postEoseMsgs.at(-1)?.type).toBe('error');
      sinon.restore();

      // 4b. Cursor post-EOSE withdrawal while a live async listener is in flight and rejects -> returns 500 (not 404) without overlapping error.
      pageA = await publishPage(alice, pageA);
      const drainLiveDelta = await buildPublicAudienceMemberWrite({
        author: alice, definition: setup.definition, modulePath: 'notebook/page/delta', parentPage: pageA, roleAudiences: setup.roleAudiences,
      });
      let signalDrainLive!: () => void;
      let releaseDrainLive!: () => void;
      const drainLiveStarted = new Promise<void>((r): void => { signalDrainLive = r; });
      const drainLiveGate = new Promise<void>((r): void => { releaseDrainLive = r; });
      const drainMsgs: SubscriptionMessage[] = [];
      sinon.stub(eventLog, 'subscribe').callsFake(async (...args): Promise<EventSubscription> => {
        const sub = await originalSubscribe(...args);
        const origClose = sub.close.bind(sub);
        sub.close = async (): Promise<void> => { releaseDrainLive(); await origClose(); };
        expect((await dwn.processMessage(alice.did, drainLiveDelta.message, { dataStream: drainLiveDelta.dataStream })).status.code).toBe(202);
        await drainLiveStarted;
        pageA = await withdrawPage(alice, pageA);
        return sub;
      });
      try {
        const drainReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
          filter: deltaFilter, cursor: cursorBeforeReplay, publicAudience: true,
        })).message, {
          subscriptionHandler: async (msg): Promise<void> => {
            drainMsgs.push(msg);
            if (msg.type === 'event' && (msg.event.message as RecordsWriteMessage).recordId === drainLiveDelta.message.recordId) {
              signalDrainLive();
              await drainLiveGate;
              throw new Error('in-flight cursor throw');
            }
          },
        });
        expect(drainReply.status.code).toBe(500);
        expect(drainReply.status.detail).toContain('in-flight cursor throw');
        expect(drainMsgs.some((m): boolean => m.type === 'error')).toBe(false);
      } finally {
        releaseDrainLive();
        sinon.restore();
      }

      // 5. Cursor mid-replay withdrawal after 1st event -> emits terminal error, closes, opaque 404 (not 200!).
      pageA = await publishPage(alice, pageA);
      const midReplayMsgs: SubscriptionMessage[] = [];
      let withdrewMid = false;
      const midReplayReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, cursor: cursorBeforeReplay, publicAudience: true,
      })).message, {
        subscriptionHandler: async (msg): Promise<void> => {
          midReplayMsgs.push(msg);
          if (!withdrewMid && msg.type === 'event') {
            withdrewMid = true;
            pageA = await withdrawPage(alice, pageA);
          }
        },
      });
      expect(midReplayReply.status).toEqual({ code: 404, detail: 'Not Found' });
      expect(midReplayMsgs.map((m): string => m.type)).toEqual(['event', 'error']);

      // 6. AbortSignal cancellation (pre-aborted + mid-setup) & throwing listeners (replay + live) never return a live 200 handle.
      pageA = await publishPage(alice, pageA);
      const aborted = new AbortController();
      aborted.abort(new Error('scoped abort'));
      await expect(dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, { subscriptionHandler: (): void => {}, subscriptionSignal: aborted.signal })).rejects.toThrow('scoped abort');
      expect((await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, cursor: cursorBeforeReplay, publicAudience: true,
      })).message, { subscriptionHandler: (): void => {}, subscriptionSignal: aborted.signal })).status.code).toBe(500);

      const midAbort = new AbortController();
      let midAbortCloses = 0;
      sinon.stub(eventLog, 'subscribe').callsFake(async (...args): Promise<EventSubscription> => {
        const sub = await originalSubscribe(...args);
        const origClose = sub.close.bind(sub);
        sub.close = async (): Promise<void> => { midAbortCloses++; await origClose(); };
        midAbort.abort(new Error('mid-setup abort'));
        return sub;
      });
      await expect(dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, { subscriptionHandler: (): void => {}, subscriptionSignal: midAbort.signal })).rejects.toThrow('mid-setup abort');
      expect(midAbortCloses).toBe(1);
      sinon.restore();

      const throwReplayReply = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, cursor: cursorBeforeReplay, publicAudience: true,
      })).message, { subscriptionHandler: (): void => { throw new Error('replay throw'); } });
      expect(throwReplayReply.status.code).toBe(500);
      expect(throwReplayReply.subscription).toBeUndefined();

      const liveThrowMsgs: SubscriptionMessage[] = [];
      const liveThrowSub = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, { subscriptionHandler: (msg): void => { liveThrowMsgs.push(msg); throw new Error('live throw'); } });
      const liveThrowCloseSpy = sinon.spy(liveThrowSub.subscription!, 'close');
      const trig = await buildPublicAudienceMemberWrite({
        author: alice, definition: setup.definition, modulePath: 'notebook/page/delta', parentPage: pageA, roleAudiences: setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, trig.message, { dataStream: trig.dataStream })).status.code).toBe(202);
      await Poller.pollUntilSuccessOrTimeout(async () => { expect(liveThrowCloseSpy.calledOnce).toBe(true); });

      // 7. Slow async listener preserves backpressure and strict FIFO ordering.
      const order: string[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r): void => { releaseFirst = r; });
      const bpSub = await dwn.processMessage(alice.did, (await RecordsSubscribe.create({
        filter: deltaFilter, publicAudience: true,
      })).message, {
        subscriptionHandler: async (msg): Promise<void> => {
          if (msg.type !== 'event') {
            return;
          }
          const id = (msg.event.message as RecordsWriteMessage).recordId;
          order.push(`start:${id}`);
          if (order.length === 1) {
            await firstGate;
          }
          order.push(`end:${id}`);
        },
      });
      const bp1 = await buildPublicAudienceMemberWrite({
        author: alice, definition: setup.definition, modulePath: 'notebook/page/delta', parentPage: pageA, roleAudiences: setup.roleAudiences,
      });
      const bp2 = await buildPublicAudienceMemberWrite({
        author: alice, definition: setup.definition, modulePath: 'notebook/page/delta', parentPage: pageA, roleAudiences: setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, bp1.message, { dataStream: bp1.dataStream })).status.code).toBe(202);
      expect((await dwn.processMessage(alice.did, bp2.message, { dataStream: bp2.dataStream })).status.code).toBe(202);
      await Poller.pollUntilSuccessOrTimeout(async () => { expect(order).toEqual([`start:${bp1.message.recordId}`]); });
      await Time.minimalSleep();
      expect(order).toEqual([`start:${bp1.message.recordId}`]);
      releaseFirst();
      await Poller.pollUntilSuccessOrTimeout(async () => {
        expect(order).toEqual([
          `start:${bp1.message.recordId}`, `end:${bp1.message.recordId}`,
          `start:${bp2.message.recordId}`, `end:${bp2.message.recordId}`,
        ]);
      });
      await bpSub.subscription!.close();
    });

    it('should reject invalid publicAudience: true requests with 400, never leak private contextId, and validate stored state via ValidationStateReader', async () => {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      const setup = await setupNotesdPublicAudienceNotebook(dwn, alice);
      const pageAFix = await buildPublicAudienceRootWrite({
        author          : alice, definition      : setup.definition, modulePath      : 'notebook/page',
        parentContextId : setup.notebook.contextId, roleAudiences   : setup.roleAudiences, published       : true,
      });
      const pageBFix = await buildPublicAudienceRootWrite({
        author          : alice, definition      : setup.definition, modulePath      : 'notebook/page',
        parentContextId : setup.notebook.contextId, roleAudiences   : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, pageAFix.message, { dataStream: pageAFix.dataStream })).status.code).toBe(202);
      expect((await dwn.processMessage(alice.did, pageBFix.message, { dataStream: pageBFix.dataStream })).status.code).toBe(202);
      const deltaA = await buildPublicAudienceMemberWrite({
        author        : alice, definition    : setup.definition, modulePath    : 'notebook/page/delta',
        parentPage    : pageAFix.message, roleAudiences : setup.roleAudiences,
      });
      expect((await dwn.processMessage(alice.did, deltaA.message, { dataStream: deltaA.dataStream })).status.code).toBe(202);

      const base = { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: pageAFix.message.recordId };
      const anonErr = expect.objectContaining({ code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceRequestMustBeAnonymous });
      const filterErr = expect.objectContaining({ code: 400, errorCode: DwnErrorCode.RecordsPublicAudienceFilterInvalid });

      // Signed requests, permissionGrantId, includeReplicationSupport -> 400.
      const signer = Jws.createSigner(alice);
      expect((await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: { ...base, recordId: deltaA.message.recordId }, publicAudience: true, signer,
      })).message)).status).toEqual(anonErr);
      const signedQuery = await RecordsQuery.create({ filter: base, publicAudience: true, signer });
      expect((await dwn.processMessage(alice.did, signedQuery.message)).status).toEqual(anonErr);
      const signedCount = await RecordsCount.create({ filter: base, publicAudience: true, signer });
      expect((await dwn.processMessage(alice.did, signedCount.message)).status).toEqual(anonErr);
      expect((await dwn.processMessage(alice.did, (await RecordsSubscribe.create({ filter: base, publicAudience: true, signer })).message, {
        subscriptionHandler: (): void => {},
      })).status).toEqual(anonErr);
      expect((await dwn.processMessage(alice.did, (await RecordsQuery.create({
        filter: base, permissionGrantId: 'g1', publicAudience: true,
      })).message)).status).toEqual(anonErr);
      expect((await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: { ...base, recordId: deltaA.message.recordId }, includeReplicationSupport: true, publicAudience: true,
      })).message)).status).toEqual(anonErr);

      // Schema rejects publicAudience: false.
      expect((await dwn.processMessage(alice.did, {
        descriptor: {
          interface        : DwnInterfaceName.Records, method           : DwnMethodName.Query,
          messageTimestamp : Time.getCurrentTimestamp(), filter           : base, publicAudience   : false,
        },
      })).status.code).toBe(400);

      // Invalid filter matrix -> 400 across Query, Count, Subscribe.
      const overDepth = `${Array.from({ length: DwnConstant.maxRecordNestingDepth }, (_, i): string => `s${i}`).join('/')}/${pageAFix.message.recordId}`;
      for (const filter of [
        { modulePath: 'notebook/page/delta', parentId: pageAFix.message.recordId },
        { module: MODULE_URI, parentId: pageAFix.message.recordId },
        { module: MODULE_URI, modulePath: 'notebook/page/delta' },
        { module: MODULE_URI, modulePath: 'notebook/page/delta', parentId: [pageAFix.message.recordId] },
        { ...base, published: true },
        { ...base, published: false },
        { ...base, datePublished: { from: Time.getCurrentTimestamp() } },
        { ...base, contextId: setup.notebook.contextId },
        { ...base, contextId: pageBFix.message.contextId },
        { ...base, contextId: overDepth },
        { ...base, contextId: `wrongNotebook/${pageAFix.message.recordId}` },
      ]) {
        const badQ = await RecordsQuery.create({ filter, publicAudience: true });
        expect((await dwn.processMessage(alice.did, badQ.message)).status).toEqual(filterErr);
        const badC = await RecordsCount.create({ filter, publicAudience: true });
        expect((await dwn.processMessage(alice.did, badC.message)).status).toEqual(filterErr);
        const badS = await RecordsSubscribe.create({ filter, publicAudience: true });
        expect((await dwn.processMessage(alice.did, badS.message, { subscriptionHandler: (): void => {} })).status).toEqual(filterErr);
      }

      // Read-specific missing recordId, live contextId mismatch -> 400; private page wrong prefix -> opaque 404 (no oracle).
      const readNoId = await RecordsRead.create({ filter: base, publicAudience: true });
      expect((await dwn.processMessage(alice.did, readNoId.message)).status).toEqual(filterErr);
      const readWrongPrefix = await RecordsRead.create({
        filter: { ...base, recordId: deltaA.message.recordId, contextId: `wrongNotebook/${pageAFix.message.recordId}` }, publicAudience: true,
      });
      expect((await dwn.processMessage(alice.did, readWrongPrefix.message)).status).toEqual(filterErr);
      await assertOpaqueNotFound(alice.did, {
        module     : MODULE_URI,
        modulePath : 'notebook/page/delta',
        parentId   : pageBFix.message.recordId,
        recordId   : deltaA.message.recordId,
        contextId  : `wrongNotebook/${pageBFix.message.recordId}`,
      });

      // PublishedAscending / PublishedDescending rejected on Read, Query, Subscribe -> 400.
      for (const dateSort of [DateSort.PublishedAscending, DateSort.PublishedDescending]) {
        const sortR = await RecordsRead.create({ filter: { ...base, recordId: deltaA.message.recordId }, dateSort, publicAudience: true });
        expect((await dwn.processMessage(alice.did, sortR.message)).status).toEqual(filterErr);
        const sortQ = await RecordsQuery.create({ filter: base, dateSort, publicAudience: true });
        expect((await dwn.processMessage(alice.did, sortQ.message)).status).toEqual(filterErr);
        const sortS = await RecordsSubscribe.create({ filter: base, dateSort, publicAudience: true });
        expect((await dwn.processMessage(alice.did, sortS.message, { subscriptionHandler: (): void => {} })).status).toEqual(filterErr);
      }

      // Live page resolution routes through ValidationStateReader.fetchLatestRecordState and fails closed on corrupt stored state.
      recorder.clearRecordedReads();
      expect((await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: { ...base, recordId: deltaA.message.recordId }, publicAudience: true,
      })).message)).status.code).toBe(200);
      expect(recorder.reads.map((r): string => r.method)).toEqual(expect.arrayContaining(['fetchModuleDefinition', 'fetchLatestRecordState']));

      const malformedPage = structuredClone(pageAFix.message);
      malformedPage.encryption!.disclosedAudienceKey = 'not-valid-key!';
      const fetchStub = sinon.stub(recorder, 'fetchLatestRecordState').resolves(malformedPage);
      expect((await dwn.processMessage(alice.did, (await RecordsQuery.create({ filter: base, publicAudience: true })).message)).status)
        .toEqual({ code: 404, detail: 'Not Found' });
      fetchStub.restore();

      // Tampered child lacking publicAudience wrap -> opaque 404 on Read, excluded on Query.
      const origQuery = messageStore.query.bind(messageStore);
      sinon.stub(messageStore, 'query').callsFake(async (tenant, filters, sort, pagination, options) => {
        const res = await origQuery(tenant, filters, sort, pagination, options);
        if (filters.some((f): boolean => f.modulePath === 'notebook/page/delta')) {
          return {
            ...res,
            messages: res.messages.map((m) => {
              const clone = structuredClone(m) as RecordsWriteMessage;
              clone.encryption!.keyEncryption = clone.encryption!.keyEncryption.filter(
                (e): boolean => e.derivationScheme !== PUBLIC_AUDIENCE_DERIVATION_SCHEME,
              );
              return clone;
            }),
          };
        }
        return res;
      });
      expect((await dwn.processMessage(alice.did, (await RecordsRead.create({
        filter: { ...base, recordId: deltaA.message.recordId }, publicAudience: true,
      })).message)).status).toEqual({ code: 404, detail: 'Not Found' });
      expect((await dwn.processMessage(alice.did, (await RecordsQuery.create({ filter: base, publicAudience: true })).message)).entries).toEqual([]);
    });
  });
}
