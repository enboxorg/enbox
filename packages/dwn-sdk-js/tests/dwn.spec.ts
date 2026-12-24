import type { DidResolver } from '@enbox/dids';
import type { EventLog } from '../src/types/subscriptions.js';
import type { Persona } from './utils/test-data-generator.js';
import type { ActiveTenantCheckResult, TenantGate } from '../src/index.js';
import type { DataStore, MessageStore, ResumableTaskStore } from '../src/index.js';
import type { ModuleDefinition, ReplicationApplyResult } from '../src/index.js';

import sinon from 'sinon';

import nestedModule from './vectors/module-definitions/nested.json' with { type: 'json' };

import { Dwn } from '../src/dwn.js';
import { TestEventLog } from './test-event-stream.js';
import { TestStores } from './test-stores.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { DataStoreLevel, MessageStoreLevel, ResumableTaskStoreLevel } from '../src/store/level.js';
import {
  DataStream,
  DwnConstant,
  DwnErrorCode,
  DwnMethodName,
  Encoder,
  Jws,
  Message,
  RecordsDelete,
  RecordsQuery,
  RecordsRead,
  RecordsWrite,
  Time
} from '../src/index.js';
import { defaultTestModuleDefinition, TestDataGenerator } from './utils/test-data-generator.js';
import { DidKey, UniversalResolver } from '@enbox/dids';

export function testDwnClass(): void {
  describe('DWN', () => {
    let didResolver: DidResolver;
    let messageStore: MessageStore;
    let dataStore: DataStore;
    let resumableTaskStore: ResumableTaskStore;
    let eventLog: EventLog;
    let dwn: Dwn;

    // important to follow the `beforeAll` and `afterAll` pattern to initialize and clean the stores in tests
    // so that different test suites can reuse the same backend store for testing
    beforeAll(async () => {
      didResolver = new UniversalResolver({ didResolvers: [DidKey] });

      const stores = TestStores.get();
      messageStore = stores.messageStore;
      dataStore = stores.dataStore;
      resumableTaskStore = stores.resumableTaskStore;

      eventLog = TestEventLog.get();

      dwn = await Dwn.create({ didResolver, messageStore, dataStore, eventLog, resumableTaskStore });
    });

    beforeEach(async () => {
      sinon.restore(); // wipe all stubs/spies/mocks/fakes from previous test

      await messageStore.clear(); // clean up before each test rather than after so that a test does not depend on other tests to do the clean up
    });

    afterAll(async () => {
      sinon.restore();
      await dwn.close();
    });

    describe('processMessage()', () => {
      it('should process RecordsWrite message signed by a `did:key` DID', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice });

        const reply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(reply.status.code).toBe(202);
      });

      it('should process RecordsQuery message', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const { message } = await TestDataGenerator.generateRecordsQuery({ author: alice });

        const reply = await dwn.processMessage(alice.did, message);
        expect(reply.status.code).toBe(200);
      });

      it('should process RecordsDelete message', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const { message } = await TestDataGenerator.generateRecordsDelete({ author: alice });

        const reply = await dwn.processMessage(alice.did, message);
        expect(reply.status.code).toBe(404);
      });

      it('should process ModulesConfigure message', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const { message } = await TestDataGenerator.generateModulesConfigure({ author: alice });

        const reply = await dwn.processMessage(alice.did, message);
        expect(reply.status.code).toBe(202);
      });

      it('should process ModulesQuery message', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const { message } = await TestDataGenerator.generateModulesQuery({ author: alice });

        const reply = await dwn.processMessage(alice.did, message);
        expect(reply.status.code).toBe(200);
      });

      it('should return a 400 if message is invalid', async () => {
        const reply = await dwn.processMessage('did:example:alice', { } as any);
        expect(reply.status.code).toBe(400);
      });

      it('should return typed 400 errors for incomplete authorization and JWS structures', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const { message: baseQuery } = await TestDataGenerator.generateRecordsQuery({ author: alice });

        const invalidQueries = [
          { ...baseQuery, authorization: {} },
          { ...baseQuery, authorization: { signature: {} } },
          { ...baseQuery, authorization: { signature: { payload: 'abc', signatures: [{}] } } },
        ];

        for (const invalidQuery of invalidQueries) {
          const reply = await dwn.processMessage(alice.did, invalidQuery as any);
          expect(reply.status.code).toBe(400);
          expect(reply.status.errorCode).toBe(DwnErrorCode.SchemaValidatorFailure);
        }

        const { message: baseWrite } = await TestDataGenerator.generateRecordsWrite({ author: bob });
        const { dataEncodedMessage: ownerGrant } = await TestDataGenerator.generateGrantCreate({
          author    : alice,
          grantedTo : bob,
          delegated : true,
        });
        const writeWithOrphanOwnerGrant = {
          ...baseWrite,
          authorization: {
            ...baseWrite.authorization,
            ownerDelegatedGrant: ownerGrant,
          },
        };
        const writeReply = await dwn.processMessage(alice.did, writeWithOrphanOwnerGrant as any);
        expect(writeReply.status.code).toBe(400);
        expect(writeReply.status.errorCode).toBe(DwnErrorCode.SchemaValidatorFailure);
      });

      it('should return typed 400 errors for malformed protected headers on signed queries', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const { message: baseQuery } = await TestDataGenerator.generateRecordsQuery({ author: alice });

        const malformedCases = [
          { protectedHeader: Encoder.stringToBase64Url('{not-json'), errorCode: DwnErrorCode.JwsDecodeProtectedHeaderInvalid },
          { protectedHeader: Encoder.stringToBase64Url('null'), errorCode: DwnErrorCode.JwsDecodeProtectedHeaderInvalid },
          { protectedHeader: Encoder.stringToBase64Url('[1, 2]'), errorCode: DwnErrorCode.JwsDecodeProtectedHeaderInvalid },
          { protectedHeader: Encoder.stringToBase64Url(JSON.stringify({ kid: 123, alg: 'EdDSA' })), errorCode: DwnErrorCode.GeneralJwsVerifierMissingKid },
        ];

        for (const { protectedHeader, errorCode } of malformedCases) {
          const malformedQuery = structuredClone(baseQuery);
          malformedQuery.authorization!.signature.signatures[0].protected = protectedHeader;

          const reply = await dwn.processMessage(alice.did, malformedQuery);
          expect(reply.status.code).toBe(400);
          expect(reply.status.errorCode).toBe(errorCode);
        }
      });

      it('should accept anonymous queries, valid ownerSignature, and single attestation', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // Single attestation + valid ownerSignature without ownerDelegatedGrant
        const { recordsWrite, dataStream } = await TestDataGenerator.generateRecordsWrite({
          author    : bob,
          attesters : [alice],
          published : true,
        });
        await recordsWrite.signAsOwner(Jws.createSigner(alice));

        const writeReply = await dwn.processMessage(alice.did, recordsWrite.message, { dataStream });
        expect(writeReply.status.code).toBe(202);

        // Anonymous RecordsQuery & RecordsRead (no authorization)
        const anonymousQuery = await RecordsQuery.create({
          filter: { recordId: recordsWrite.message.recordId },
        });
        const queryReply = await dwn.processMessage(alice.did, anonymousQuery.message);
        expect(queryReply.status.code).toBe(200);
        expect(queryReply.entries).toHaveLength(1);

        const anonymousRead = await RecordsRead.create({
          filter: { recordId: recordsWrite.message.recordId },
        });
        const anonymousReadReply = await dwn.processMessage(alice.did, anonymousRead.message);
        expect(anonymousReadReply.status.code).toBe(200);

        // Signed RecordsQuery & RecordsRead
        const signedRead = await RecordsRead.create({
          filter : { recordId: recordsWrite.message.recordId },
          signer : Jws.createSigner(alice),
        });
        const signedReadReply = await dwn.processMessage(alice.did, signedRead.message);
        expect(signedReadReply.status.code).toBe(200);
      });

      it('should return a 401 if tenant gate blocks the message', async () => {
        // tenant gate that blocks everyone
        const blockAllTenantGate: TenantGate = {
          async isActiveTenant(): Promise<ActiveTenantCheckResult> {
            return { isActiveTenant: false };
          }
        };

        const messageStoreStub = sinon.createStubInstance(MessageStoreLevel);
        const dataStoreStub = sinon.createStubInstance(DataStoreLevel);
        const resumableTaskStoreStub = sinon.createStubInstance(ResumableTaskStoreLevel);
        const dwnWithConfig = await Dwn.create({
          tenantGate         : blockAllTenantGate,
          messageStore       : messageStoreStub,
          dataStore          : dataStoreStub,
          resumableTaskStore : resumableTaskStoreStub,
        });

        const alice = await TestDataGenerator.generateDidKeyPersona();
        const { author, message } = await TestDataGenerator.generateRecordsQuery({ author: alice });

        const tenant = author!.did;
        const reply = await dwnWithConfig.processMessage(tenant, message);

        expect(reply.status.code).toBe(401);
        expect(reply.status.detail).toContain('not an active tenant');
      });

      it('should throw 401 with custom message from tenant gate if provided', async () => {
        // tenant gate that blocks everyone with a custom message
        const customMessage = 'a custom not-an-active-tenant message';
        const blockAllTenantGate: TenantGate = {
          async isActiveTenant(): Promise<ActiveTenantCheckResult> {
            return { isActiveTenant: false, detail: customMessage };
          }
        };
        const messageStoreStub = sinon.createStubInstance(MessageStoreLevel);
        const dataStoreStub = sinon.createStubInstance(DataStoreLevel);
        const resumableTaskStoreStub = sinon.createStubInstance(ResumableTaskStoreLevel);
        const dwnWithConfig = await Dwn.create({
          tenantGate         : blockAllTenantGate,
          messageStore       : messageStoreStub,
          dataStore          : dataStoreStub,
          resumableTaskStore : resumableTaskStoreStub,
        });

        const alice = await TestDataGenerator.generateDidKeyPersona();
        const { author, message } = await TestDataGenerator.generateRecordsQuery({ author: alice });

        const tenant = author!.did;
        const reply = await dwnWithConfig.processMessage(tenant, message);

        expect(reply.status.code).toBe(401);
        expect(reply.status.detail).toBe(customMessage);
      });
    });

    describe('applyReplicatedMessage()', () => {
      it('confirms an exact current write has data', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const { message, dataStream } = await TestDataGenerator.generateRecordsWrite({ author: alice });

        const initialReply = await dwn.processMessage(alice.did, message, { dataStream });
        expect(initialReply.status.code).toBe(202);

        const querySpy = sinon.spy(messageStore, 'query');
        expect(await dwn.applyReplicatedMessage(alice.did, message)).toEqual({ kind: 'Duplicate' });
        expect(querySpy.called).toBe(false);
        expect(await dwn.applyReplicatedMessage(alice.did, message, { includeMaterializationConfirmation: true }))
          .toEqual({ kind: 'Duplicate', materialized: true });
        expect(querySpy.calledOnce).toBe(true);
      });

      it('keeps ordinary duplicate replay successful when the optional confirmation query fails', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const write = await TestDataGenerator.generateRecordsWrite({ author: alice });
        expect((await dwn.processMessage(alice.did, write.message, { dataStream: write.dataStream })).status.code).toBe(202);

        sinon.stub(messageStore, 'query').rejects(new Error('transient index read failure'));
        expect(await dwn.applyReplicatedMessage(alice.did, write.message, { includeMaterializationConfirmation: true }))
          .toEqual({ kind: 'Duplicate' });
      });

      it('keeps ordinary duplicate replay successful when the optional body read fails', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const data = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data });
        expect((await dwn.processMessage(alice.did, message, { dataStream: DataStream.fromBytes(data) })).status.code).toBe(202);

        sinon.stub(dataStore, 'get').rejects(new Error('transient body read failure'));
        expect(await dwn.applyReplicatedMessage(alice.did, message, { includeMaterializationConfirmation: true }))
          .toEqual({ kind: 'Duplicate' });
      });

      it('defers a body-bearing indexed update when its body probe fails', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const initialData = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const initial = await TestDataGenerator.generateRecordsWrite({ author: alice, data: initialData });
        expect(await dwn.applyReplicatedMessage(alice.did, initial.message, {
          dataStream: DataStream.fromBytes(initialData),
        })).toEqual(expect.objectContaining({ kind: 'Applied' }));

        const updateData = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const update = await RecordsWrite.createFrom({
          recordsWriteMessage : initial.message,
          data                : updateData,
          signer              : Jws.createSigner(alice),
        });
        expect(await dwn.applyReplicatedMessage(alice.did, update.message, {
          dataStream: DataStream.fromBytes(updateData),
        })).toEqual(expect.objectContaining({ kind: 'Applied' }));
        await dataStore.delete(alice.did, update.message.recordId, update.message.descriptor.dataCid);

        const getStub = sinon.stub(dataStore, 'get');
        getStub.onFirstCall().rejects(new Error('transient body read failure'));
        getStub.callThrough();
        const replayStream = DataStream.fromBytes(updateData);
        const cancelSpy = sinon.spy(replayStream, 'cancel');
        expect(await dwn.applyReplicatedMessage(alice.did, update.message, {
          dataStream: replayStream,
        })).toEqual({ kind: 'Deferred', reason: 'storage' });
        expect(getStub.calledOnce).toBe(true);
        expect(cancelSpy.calledOnce).toBe(true);

        const read = await RecordsRead.create({
          filter : { recordId: update.message.recordId },
          signer : Jws.createSigner(alice),
        });
        expect((await dwn.processMessage(alice.did, read.message)).status.code).toBe(410);
      });

      it('does not confirm external data whose stored size differs from its descriptor', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const data = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data });
        expect((await dwn.processMessage(alice.did, message, { dataStream: DataStream.fromBytes(data) })).status.code).toBe(202);

        sinon.stub(dataStore, 'get').resolves({
          dataSize   : data.length - 1,
          dataStream : DataStream.fromBytes(data),
        });
        expect(await dwn.applyReplicatedMessage(alice.did, message, { includeMaterializationConfirmation: true }))
          .toEqual({ kind: 'Duplicate' });
      });

      it('keeps ordinary duplicate replay successful when confirmation stream cancellation fails', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const data = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data });
        expect((await dwn.processMessage(alice.did, message, { dataStream: DataStream.fromBytes(data) })).status.code).toBe(202);

        sinon.stub(dataStore, 'get').resolves({
          dataSize   : data.length,
          dataStream : new ReadableStream<Uint8Array>({
            cancel(): void { throw new Error('body stream cancellation failed'); }
          }),
        });
        expect(await dwn.applyReplicatedMessage(alice.did, message, { includeMaterializationConfirmation: true }))
          .toEqual({ kind: 'Duplicate' });
      });

      it('marks an ordinary body-bearing duplicate materialized with one local body lookup', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const data = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data });
        expect((await dwn.processMessage(alice.did, message, { dataStream: DataStream.fromBytes(data) })).status.code).toBe(202);

        const getSpy = sinon.spy(dataStore, 'get');
        const replayStream = DataStream.fromBytes(data);
        const cancelSpy = sinon.spy(replayStream, 'cancel');
        expect(await dwn.applyReplicatedMessage(alice.did, message, {
          dataStream: replayStream,
        })).toEqual({ kind: 'Duplicate', materialized: true });
        expect(getSpy.calledOnce).toBe(true);
        expect(cancelSpy.calledOnce).toBe(true);
      });

      it('deduplicates exact module configurations and tombstones', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const module = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : defaultTestModuleDefinition,
        });
        expect((await dwn.processMessage(alice.did, module.message)).status.code).toBe(202);
        expect(await dwn.applyReplicatedMessage(alice.did, module.message)).toEqual({ kind: 'Duplicate' });

        const write = await TestDataGenerator.generateRecordsWrite({ author: alice });
        expect((await dwn.processMessage(alice.did, write.message, { dataStream: write.dataStream })).status.code).toBe(202);
        const recordsDelete = await TestDataGenerator.generateRecordsDelete({
          author   : alice,
          recordId : write.message.recordId,
        });
        expect((await dwn.processMessage(alice.did, recordsDelete.message)).status.code).toBe(202);
        expect(await dwn.applyReplicatedMessage(alice.did, recordsDelete.message)).toEqual({ kind: 'Duplicate' });
      });

      it('completes a zero-byte ancestry-only initial write without changing its CID', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const dataBytes = new Uint8Array();
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data: dataBytes });

        const ancestry = await dwn.applyReplicatedMessage(alice.did, message);
        expect(ancestry).toEqual(expect.objectContaining({ ancestryOnly: true, kind: 'Applied' }));
        if (ancestry.kind !== 'Applied' || ancestry.position === undefined) {
          throw new Error('expected ancestry position');
        }

        const completed = await dwn.applyReplicatedMessage(alice.did, message, {
          dataStream: DataStream.fromBytes(dataBytes),
        });
        expect(completed).toEqual(expect.objectContaining({ kind: 'Applied' }));

        const read = await RecordsRead.create({
          filter : { recordId: message.recordId },
          signer : Jws.createSigner(alice),
        });
        const readReply = await dwn.processMessage(alice.did, read.message);
        expect(readReply.status.code).toBe(200);
        expect(await DataStream.toBytes(readReply.entry!.data!)).toEqual(dataBytes);

        const completionPage = await messageStore.logRead(alice.did, { cursor: ancestry.position });
        expect(completionPage.events.map((entry) => entry.messageCid)).toEqual([await Message.getCid(message)]);
        expect(completionPage.events[0].position).toBe(completed.kind === 'Applied' ? completed.position?.position : undefined);

        expect(await dwn.applyReplicatedMessage(alice.did, message, {
          dataStream                         : DataStream.fromBytes(dataBytes),
          includeMaterializationConfirmation : true,
        })).toEqual({ kind: 'Duplicate', materialized: true });
      });

      it('uses the same completion rule for ordinary processing and replicated replay', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const { message, dataBytes } = await TestDataGenerator.generateRecordsWrite({ author: alice });

        expect((await dwn.processMessage(alice.did, message)).status.code).toBe(204);
        expect((await dwn.processMessage(alice.did, message, {
          dataStream: DataStream.fromBytes(dataBytes!),
        })).status.code).toBe(202);
        expect(await dwn.applyReplicatedMessage(alice.did, message, {
          dataStream                         : DataStream.fromBytes(dataBytes!),
          includeMaterializationConfirmation : true,
        })).toEqual({ kind: 'Duplicate', materialized: true });
      });

      it('completes data-store-backed ancestry data', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const data = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data });

        expect(await dwn.applyReplicatedMessage(alice.did, message))
          .toEqual(expect.objectContaining({ ancestryOnly: true, kind: 'Applied' }));
        expect(await dwn.applyReplicatedMessage(alice.did, message, {
          dataStream: DataStream.fromBytes(data),
        })).toEqual(expect.objectContaining({ kind: 'Applied' }));

        const read = await RecordsRead.create({
          filter : { recordId: message.recordId },
          signer : Jws.createSigner(alice),
        });
        const reply = await dwn.processMessage(alice.did, read.message);
        expect(await DataStream.toBytes(reply.entry!.data!)).toEqual(data);
      });

      it('does not overwrite external data already stored for an ancestry write', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const data = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data });

        expect(await dwn.applyReplicatedMessage(alice.did, message))
          .toEqual(expect.objectContaining({ ancestryOnly: true, kind: 'Applied' }));
        await dataStore.put(
          alice.did,
          message.recordId,
          message.descriptor.dataCid,
          DataStream.fromBytes(data),
        );

        expect(await dwn.applyReplicatedMessage(alice.did, message, { includeMaterializationConfirmation: true }))
          .toEqual({ kind: 'Duplicate' });

        // Simulates the cross-store crash window tracked by #1752. Existing
        // data is not overwritten, and message-state recovery remains deferred.
        expect(await dwn.applyReplicatedMessage(alice.did, message, {
          dataStream                         : DataStream.fromBytes(new Uint8Array(data.length)),
          includeMaterializationConfirmation : true,
        })).toEqual({ kind: 'Duplicate' });

        const stored = await dataStore.get(alice.did, message.recordId, message.descriptor.dataCid);
        if (stored === undefined) {
          throw new Error('expected stored record data');
        }
        expect(await DataStream.toBytes(stored.dataStream)).toEqual(data);
      });

      it('defers a data replay after the current write loses its external data', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const data = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const { message } = await TestDataGenerator.generateRecordsWrite({ author: alice, data });

        expect(await dwn.applyReplicatedMessage(alice.did, message, {
          dataStream: DataStream.fromBytes(data),
        })).toEqual(expect.objectContaining({ kind: 'Applied' }));
        expect(await dwn.applyReplicatedMessage(alice.did, message, { includeMaterializationConfirmation: true }))
          .toEqual({ kind: 'Duplicate', materialized: true });

        await dataStore.delete(alice.did, message.recordId, message.descriptor.dataCid);
        expect(await dwn.applyReplicatedMessage(alice.did, message, { includeMaterializationConfirmation: true }))
          .toEqual({ kind: 'Duplicate' });
        expect(await dwn.applyReplicatedMessage(alice.did, message, {
          dataStream: DataStream.fromBytes(data),
        })).toEqual({ kind: 'Deferred', reason: 'record-data-unavailable' });
      });

      it('coalesces concurrent ancestry completion into one feed move', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const { message, dataBytes } = await TestDataGenerator.generateRecordsWrite({ author: alice });
        const ancestry = await dwn.applyReplicatedMessage(alice.did, message);
        if (ancestry.kind !== 'Applied' || ancestry.position === undefined) {
          throw new Error('expected ancestry position');
        }

        const results = await Promise.all([
          dwn.applyReplicatedMessage(alice.did, message, { dataStream: DataStream.fromBytes(dataBytes!) }),
          dwn.applyReplicatedMessage(alice.did, message, { dataStream: DataStream.fromBytes(dataBytes!) }),
        ]);
        expect(results.map(({ kind }) => kind).sort()).toEqual(['Applied', 'Duplicate']);

        expect((await messageStore.logRead(alice.did, { cursor: ancestry.position })).events).toHaveLength(1);
      });

      it('confirms a newer materialized write without completing superseded ancestry', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const initial = await TestDataGenerator.generateRecordsWrite({ author: alice });
        expect(await dwn.applyReplicatedMessage(alice.did, initial.message))
          .toEqual(expect.objectContaining({ ancestryOnly: true, kind: 'Applied' }));

        await Time.minimalSleep();
        const updateData = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 1);
        const update = await RecordsWrite.createFrom({
          recordsWriteMessage : initial.message,
          data                : updateData,
          signer              : Jws.createSigner(alice),
        });
        expect(await dwn.applyReplicatedMessage(alice.did, update.message, {
          dataStream: DataStream.fromBytes(updateData),
        })).toEqual(expect.objectContaining({ kind: 'Applied' }));

        // Ordinary replay does not need to inspect the unrelated current body.
        const bodyRead = sinon.stub(dataStore, 'get').rejects(new Error('newer body unavailable'));
        expect(await dwn.applyReplicatedMessage(alice.did, initial.message, {
          dataStream: DataStream.fromBytes(initial.dataBytes!),
        })).toEqual({ kind: 'Duplicate' });
        expect(bodyRead.notCalled).toBe(true);
        bodyRead.restore();

        expect(await dwn.applyReplicatedMessage(alice.did, initial.message)).toEqual({ kind: 'Duplicate' });
        expect(await dwn.applyReplicatedMessage(alice.did, initial.message, {
          includeMaterializationConfirmation: true,
        })).toEqual({ kind: 'Superseded', currentWriteMaterialized: true });

        const read = await RecordsRead.create({
          filter : { recordId: initial.message.recordId },
          signer : Jws.createSigner(alice),
        });
        const reply = await dwn.processMessage(alice.did, read.message);
        expect(await DataStream.toBytes(reply.entry!.data!)).toEqual(updateData);

        await dataStore.delete(alice.did, update.message.recordId, update.message.descriptor.dataCid);
        expect(await dwn.applyReplicatedMessage(alice.did, initial.message, {
          includeMaterializationConfirmation: true,
        })).toEqual({ kind: 'Duplicate' });
      });

      it('does not mistake a missing newer write for materialized supersession', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const initial = await TestDataGenerator.generateRecordsWrite({ author: alice });
        expect(await dwn.applyReplicatedMessage(alice.did, initial.message, { dataStream: initial.dataStream }))
          .toEqual(expect.objectContaining({ kind: 'Applied' }));

        const updateData = TestDataGenerator.randomBytes(32);
        const update = await RecordsWrite.createFrom({
          recordsWriteMessage : initial.message,
          data                : updateData,
          signer              : Jws.createSigner(alice),
        });
        expect(await dwn.applyReplicatedMessage(alice.did, update.message, {
          dataStream                         : DataStream.fromBytes(updateData),
          includeMaterializationConfirmation : true,
        })).toEqual(expect.objectContaining({ kind: 'Applied' }));
      });

      it('does not complete an ancestry write after the record is deleted', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const initial = await TestDataGenerator.generateRecordsWrite({ author: alice });
        expect(await dwn.applyReplicatedMessage(alice.did, initial.message))
          .toEqual(expect.objectContaining({ ancestryOnly: true, kind: 'Applied' }));

        const recordsDelete = await TestDataGenerator.generateRecordsDelete({
          author   : alice,
          recordId : initial.message.recordId,
        });
        expect(await dwn.applyReplicatedMessage(alice.did, recordsDelete.message))
          .toEqual(expect.objectContaining({ kind: 'Applied' }));
        expect(await dwn.applyReplicatedMessage(alice.did, initial.message, {
          dataStream                         : DataStream.fromBytes(initial.dataBytes!),
          includeMaterializationConfirmation : true,
        })).toEqual({ kind: 'Duplicate' });

        const read = await RecordsRead.create({
          filter : { recordId: initial.message.recordId },
          signer : Jws.createSigner(alice),
        });
        expect((await dwn.processMessage(alice.did, read.message)).status.code).toBe(404);
      });

      it('settles completion when a concurrent parent prune removes the target', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const moduleDefinition = nestedModule as ModuleDefinition;
        const module = await TestDataGenerator.generateModulesConfigure({ author: alice, moduleDefinition });
        expect((await dwn.processMessage(alice.did, module.message)).status.code).toBe(202);

        const parent = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          dataFormat : moduleDefinition.types.foo.dataFormats![0],
          module     : moduleDefinition.module,
          modulePath : 'foo',
          schema     : moduleDefinition.types.foo.schema,
        });
        expect(await dwn.applyReplicatedMessage(alice.did, parent.message, { dataStream: parent.dataStream }))
          .toEqual(expect.objectContaining({ kind: 'Applied' }));

        const child = await TestDataGenerator.generateRecordsWrite({
          author          : alice,
          dataFormat      : moduleDefinition.types.bar.dataFormats![0],
          parentContextId : parent.message.contextId,
          module          : moduleDefinition.module,
          modulePath      : 'foo/bar',
          schema          : moduleDefinition.types.bar.schema,
        });
        expect(await dwn.applyReplicatedMessage(alice.did, child.message))
          .toEqual(expect.objectContaining({ ancestryOnly: true, kind: 'Applied' }));

        const parentDelete = await RecordsDelete.create({
          prune    : true,
          recordId : parent.message.recordId,
          signer   : Jws.createSigner(alice),
        });
        const completeData = messageStore.completeData.bind(messageStore);
        const completionStub = sinon.stub(messageStore, 'completeData').callsFake(async (...args) => {
          completionStub.restore();
          expect((await dwn.processMessage(alice.did, parentDelete.message)).status.code).toBe(202);
          return completeData(...args);
        });

        expect(await dwn.applyReplicatedMessage(alice.did, child.message, {
          dataStream: DataStream.fromBytes(child.dataBytes!),
        })).toEqual({ kind: 'Duplicate' });

        const read = await RecordsRead.create({
          filter : { recordId: child.message.recordId },
          signer : Jws.createSigner(alice),
        });
        expect((await dwn.processMessage(alice.did, read.message)).status.code).toBe(404);
      });

      it('rejects invalid data without completing ancestry state', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);
        const { message, dataBytes } = await TestDataGenerator.generateRecordsWrite({ author: alice });
        expect(await dwn.applyReplicatedMessage(alice.did, message))
          .toEqual(expect.objectContaining({ ancestryOnly: true, kind: 'Applied' }));

        const invalid = await dwn.applyReplicatedMessage(alice.did, message, {
          dataStream: DataStream.fromBytes(new Uint8Array(dataBytes!.length)),
        });
        expect(invalid.kind).toBe('Invalid');

        expect(await dwn.applyReplicatedMessage(alice.did, message, {
          dataStream: DataStream.fromBytes(dataBytes!),
        })).toEqual(expect.objectContaining({ kind: 'Applied' }));
      });

      it('returns resolved cross-module role dependencies for replicated role-authorized queries', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const bob = await TestDataGenerator.generateDidKeyPersona();
        const threadsModule: ModuleDefinition = {
          module    : 'https://threads.example.com',
          published : true,
          types     : {
            participant : {},
            thread      : {},
          },
          structure: {
            thread: {
              participant: {
                $role: true,
              },
            },
          },
        };
        const commentsModule: ModuleDefinition = {
          module    : 'https://comments.example.com',
          published : true,
          uses      : {
            threads: threadsModule.module,
          },
          types: {
            comment: {},
          },
          structure: {
            thread: {
              $ref    : 'threads:thread',
              comment : {},
            },
          },
        };
        const threadsConfigure = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : threadsModule,
        });
        expect((await dwn.processMessage(alice.did, threadsConfigure.message)).status.code).toBe(202);
        const commentsConfigure = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : commentsModule,
        });
        expect((await dwn.processMessage(alice.did, commentsConfigure.message)).status.code).toBe(202);

        const query = await TestDataGenerator.generateRecordsQuery({
          author     : bob,
          moduleRole : 'threads:thread/participant',
          filter     : {
            contextId  : 'threadcontext',
            module     : commentsModule.module,
            modulePath : 'thread/comment',
          },
        });

        const result = await dwn.applyReplicatedMessage(alice.did, query.message);

        expect(result).toEqual({
          kind    : 'Incomplete',
          missing : [{
            type          : 'Role',
            contextPrefix : 'threadcontext',
            module        : threadsModule.module,
            modulePath    : 'thread/participant',
            recipient     : bob.did,
          }],
        });
      });

      it('classifies exact child replay as Duplicate before checking that the parent is still active', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const nestedModule: ModuleDefinition = {
          module    : 'https://example.com/nested-duplicate',
          published : false,
          types     : {
            parent : {},
            child  : {},
          },
          structure: {
            parent: {
              child: {},
            },
          },
        };
        const modulesConfigure = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : nestedModule,
        });
        expect((await dwn.processMessage(alice.did, modulesConfigure.message)).status.code).toBe(202);

        const parent = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          module     : nestedModule.module,
          modulePath : 'parent',
        });
        expect((await dwn.processMessage(alice.did, parent.message, { dataStream: parent.dataStream })).status.code).toBe(202);

        const child = await TestDataGenerator.generateRecordsWrite({
          author          : alice,
          module          : nestedModule.module,
          modulePath      : 'parent/child',
          parentContextId : parent.message.contextId,
        });
        expect((await dwn.processMessage(alice.did, child.message, { dataStream: child.dataStream })).status.code).toBe(202);

        const parentDelete = await TestDataGenerator.generateRecordsDelete({
          author   : alice,
          recordId : parent.message.recordId,
        });
        expect((await dwn.processMessage(alice.did, parentDelete.message)).status.code).toBe(202);

        const result = await dwn.applyReplicatedMessage(alice.did, child.message);

        expect(result).toEqual({ kind: 'Duplicate' });
      });

      it('classifies a replicated write older than the squash floor as Superseded', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const squashModule: ModuleDefinition = {
          module    : 'https://example.com/replicated-squash',
          published : true,
          types     : {
            document : {},
            patch    : {},
          },
          structure: {
            document: {
              patch: {
                $immutable : true,
                $squash    : true,
              },
            },
          },
        };
        const modulesConfigure = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : squashModule,
        });
        expect((await dwn.processMessage(alice.did, modulesConfigure.message)).status.code).toBe(202);

        const document = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          module     : squashModule.module,
          modulePath : 'document',
        });
        expect((await dwn.processMessage(alice.did, document.message, { dataStream: document.dataStream })).status.code).toBe(202);

        const squashTimestamp = Time.createOffsetTimestamp({ seconds: 10 });
        const squashRecord = await TestDataGenerator.generateRecordsWrite({
          author           : alice,
          module           : squashModule.module,
          modulePath       : 'document/patch',
          parentContextId  : document.message.contextId,
          dateCreated      : squashTimestamp,
          messageTimestamp : squashTimestamp,
          squash           : true,
        });
        expect((await dwn.processMessage(alice.did, squashRecord.message, { dataStream: squashRecord.dataStream })).status.code).toBe(202);

        // A replica replaying a pre-squash write is a normal multi-replica race: it must
        // converge as a no-op, never surface as a terminal failure.
        const olderTimestamp = Time.createOffsetTimestamp({ seconds: 5 });
        const olderPatch = await TestDataGenerator.generateRecordsWrite({
          author           : alice,
          module           : squashModule.module,
          modulePath       : 'document/patch',
          parentContextId  : document.message.contextId,
          dateCreated      : olderTimestamp,
          messageTimestamp : olderTimestamp,
        });

        const result = await dwn.applyReplicatedMessage(alice.did, olderPatch.message, { dataStream: olderPatch.dataStream });

        expect(result).toEqual({ kind: 'Superseded' });
      });

      it('converges to the same deleted state when a write and an older tombstone apply in either order', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();

        // one shared ModulesConfigure message, processed on BOTH replicas so their
        // state roots remain directly comparable
        const modulesConfigure = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : defaultTestModuleDefinition,
        });
        expect((await dwn.processMessage(alice.did, modulesConfigure.message)).status.code).toBe(202);

        // initial write -> tombstone -> newer update, with strictly increasing timestamps
        const datePublished = '2025-01-05T00:00:00.000000Z';
        const initialWrite = await TestDataGenerator.generateRecordsWrite({ author: alice });
        await Time.minimalSleep();
        const recordsDelete = await RecordsDelete.create({
          recordId : initialWrite.message.recordId,
          signer   : Jws.createSigner(alice),
        });
        await Time.minimalSleep();
        const updateDataBytes = TestDataGenerator.randomBytes(32);
        const update = await RecordsWrite.createFrom({
          recordsWriteMessage : initialWrite.message,
          data                : updateDataBytes,
          published           : true,
          datePublished,
          tags                : { team: 'blue' },
          signer              : Jws.createSigner(alice),
        });

        // replica A: initial write and the newer update land first, the older tombstone last
        expect(await dwn.applyReplicatedMessage(
          alice.did, initialWrite.message, { dataStream: DataStream.fromBytes(initialWrite.dataBytes!) },
        )).toEqual(expect.objectContaining({ kind: 'Applied' }));
        expect(await dwn.applyReplicatedMessage(
          alice.did, update.message, { dataStream: DataStream.fromBytes(updateDataBytes) },
        )).toEqual(expect.objectContaining({ kind: 'Applied' }));
        expect(await dwn.applyReplicatedMessage(alice.did, recordsDelete.message)).toEqual(expect.objectContaining({ kind: 'Applied' }));

        // replica B: the tombstone lands before the newer update
        const messageStoreB = new MessageStoreLevel({
          location: 'TEST-MESSAGESTORE-DELETEWINS',
        });
        const dataStoreB = new DataStoreLevel({ blockstoreLocation: 'TEST-DATASTORE-DELETEWINS' });
        const resumableTaskStoreB = new ResumableTaskStoreLevel({ location: 'TEST-RESUMABLE-TASK-STORE-DELETEWINS' });
        const dwnB = await Dwn.create({
          didResolver,
          messageStore       : messageStoreB,
          dataStore          : dataStoreB,
          resumableTaskStore : resumableTaskStoreB,
        });

        try {
          await messageStoreB.clear();
          await dataStoreB.clear();
          await resumableTaskStoreB.clear();

          expect((await dwnB.processMessage(alice.did, modulesConfigure.message)).status.code).toBe(202);
          expect(await dwnB.applyReplicatedMessage(
            alice.did, initialWrite.message, { dataStream: DataStream.fromBytes(initialWrite.dataBytes!) },
          )).toEqual(expect.objectContaining({ kind: 'Applied' }));
          expect(await dwnB.applyReplicatedMessage(alice.did, recordsDelete.message)).toEqual(expect.objectContaining({ kind: 'Applied' }));
          expect(await dwnB.applyReplicatedMessage(
            alice.did, update.message, { dataStream: DataStream.fromBytes(updateDataBytes) },
          )).toEqual({ kind: 'Superseded' });

          // both replicas read the record as deleted and retain the update-derived tombstone visibility
          const readA = await RecordsRead.create({
            signer : Jws.createSigner(alice),
            filter : { recordId: initialWrite.message.recordId },
          });
          expect((await dwn.processMessage(alice.did, readA.message)).status.code).toBe(404);
          const readB = await RecordsRead.create({
            signer : Jws.createSigner(alice),
            filter : { recordId: initialWrite.message.recordId },
          });
          expect((await dwnB.processMessage(alice.did, readB.message)).status.code).toBe(404);

          const tombstoneFilter = {
            'method'        : 'Delete',
            'tag.team'      : 'blue',
            'published'     : true,
            'datePublished' : datePublished,
          };
          const { messages: tombstonesA } = await messageStore.query(alice.did, [tombstoneFilter]);
          const { messages: tombstonesB } = await messageStoreB.query(alice.did, [tombstoneFilter]);
          expect(tombstonesA).toHaveLength(1);
          expect(tombstonesB).toHaveLength(1);
          expect(await Message.getCid(tombstonesA[0])).toBe(await Message.getCid(recordsDelete.message));
          expect(await Message.getCid(tombstonesB[0])).toBe(await Message.getCid(recordsDelete.message));
        } finally {
          await dwnB.close();
        }
      });

      it('rejects a tombstone-beaten replicated write when its data does not match its descriptor', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const modulesConfigure = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : defaultTestModuleDefinition,
        });
        expect((await dwn.processMessage(alice.did, modulesConfigure.message)).status.code).toBe(202);

        const initialWrite = await TestDataGenerator.generateRecordsWrite({ author: alice });
        expect(await dwn.applyReplicatedMessage(
          alice.did, initialWrite.message, { dataStream: DataStream.fromBytes(initialWrite.dataBytes!) },
        )).toEqual(expect.objectContaining({ kind: 'Applied' }));

        const recordsDelete = await RecordsDelete.create({
          recordId : initialWrite.message.recordId,
          signer   : Jws.createSigner(alice),
        });
        expect(await dwn.applyReplicatedMessage(alice.did, recordsDelete.message)).toEqual(expect.objectContaining({ kind: 'Applied' }));

        await Time.minimalSleep();
        const updateDataBytes = TestDataGenerator.randomBytes(32);
        const update = await RecordsWrite.createFrom({
          recordsWriteMessage : initialWrite.message,
          data                : updateDataBytes,
          tags                : { team: 'blue' },
          signer              : Jws.createSigner(alice),
        });
        const malformedDataBytes = TestDataGenerator.randomBytes(32);

        const result = await dwn.applyReplicatedMessage(
          alice.did, update.message, { dataStream: DataStream.fromBytes(malformedDataBytes) },
        );

        expect(result.kind).toBe('Invalid');
        expect((result as { reason: string }).reason).toContain(DwnErrorCode.RecordsWriteDataCidMismatch);

        const updateCid = await Message.getCid(update.message);
        const { messages } = await messageStore.query(alice.did, [{ recordId: initialWrite.message.recordId }]);
        const messageCids = await Promise.all(messages.map(message => Message.getCid(message)));
        expect(messageCids).not.toContain(updateCid);

        const { messages: reindexedTombstones } = await messageStore.query(alice.did, [{
          method     : DwnMethodName.Delete,
          'tag.team' : 'blue',
        }]);
        expect(reindexedTombstones).toHaveLength(0);
      });

      it('reports missing data for tombstone-beaten replicated writes without data', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        const scenarios = [
          { dataBytes: TestDataGenerator.randomBytes(32), storage: 'inline' },
          { dataBytes: TestDataGenerator.randomBytes(31_000), storage: 'data-store' },
        ];

        for (const { dataBytes, storage } of scenarios) {
          const initialWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, data: dataBytes });
          expect(await dwn.applyReplicatedMessage(
            alice.did, initialWrite.message, { dataStream: DataStream.fromBytes(dataBytes) },
          )).toEqual(expect.objectContaining({ kind: 'Applied' }));

          const recordsDelete = await RecordsDelete.create({
            recordId : initialWrite.message.recordId,
            signer   : Jws.createSigner(alice),
          });
          expect(await dwn.applyReplicatedMessage(alice.did, recordsDelete.message)).toEqual(expect.objectContaining({ kind: 'Applied' }));

          await Time.minimalSleep();
          const update = await RecordsWrite.createFrom({
            recordsWriteMessage : initialWrite.message,
            tags                : { storage },
            signer              : Jws.createSigner(alice),
          });

          const result = await dwn.applyReplicatedMessage(alice.did, update.message);
          expect(result).toEqual({
            kind    : 'Incomplete',
            missing : [{
              type     : 'RecordData',
              recordId : update.message.recordId,
              dataCid  : update.message.descriptor.dataCid,
              module   : update.message.descriptor.module,
            }],
          });

          const updateCid = await Message.getCid(update.message);
          expect(await messageStore.get(alice.did, updateCid)).toBeUndefined();

          const { messages: reindexedTombstones } = await messageStore.query(alice.did, [{
            method        : DwnMethodName.Delete,
            'tag.storage' : storage,
          }]);
          expect(reindexedTombstones).toHaveLength(0);
        }
      });

      it('accepts a tombstone-beaten replicated write with a valid large data stream', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        const initialWrite = await TestDataGenerator.generateRecordsWrite({ author: alice });
        expect(await dwn.applyReplicatedMessage(
          alice.did, initialWrite.message, { dataStream: DataStream.fromBytes(initialWrite.dataBytes!) },
        )).toEqual(expect.objectContaining({ kind: 'Applied' }));

        const recordsDelete = await RecordsDelete.create({
          recordId : initialWrite.message.recordId,
          signer   : Jws.createSigner(alice),
        });
        expect(await dwn.applyReplicatedMessage(alice.did, recordsDelete.message)).toEqual(expect.objectContaining({ kind: 'Applied' }));

        await Time.minimalSleep();
        const updateDataBytes = TestDataGenerator.randomBytes(31_000);
        const update = await RecordsWrite.createFrom({
          recordsWriteMessage : initialWrite.message,
          data                : updateDataBytes,
          tags                : { storage: 'data-store' },
          signer              : Jws.createSigner(alice),
        });

        expect(await dwn.applyReplicatedMessage(
          alice.did, update.message, { dataStream: DataStream.fromBytes(updateDataBytes) },
        )).toEqual({ kind: 'Superseded' });

        const updateCid = await Message.getCid(update.message);
        expect(await messageStore.get(alice.did, updateCid)).toBeDefined();

        const { messages: reindexedTombstones } = await messageStore.query(alice.did, [{
          method        : DwnMethodName.Delete,
          'tag.storage' : 'data-store',
        }]);
        expect(reindexedTombstones).toHaveLength(1);
        expect(await Message.getCid(reindexedTombstones[0])).toBe(await Message.getCid(recordsDelete.message));
      });

      it('applies the handler stale-tombstone gate on resumable-task replay', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        const initialWrite = await TestDataGenerator.generateRecordsWrite({ author: alice });
        expect((await dwn.processMessage(alice.did, initialWrite.message, { dataStream: initialWrite.dataStream })).status.code).toBe(202);

        // generate the losing delete first so it is older than the tombstone admitted below
        const staleDelete = await RecordsDelete.create({
          recordId : initialWrite.message.recordId,
          signer   : Jws.createSigner(alice),
        });
        await Time.minimalSleep();
        const recordsDelete = await RecordsDelete.create({
          recordId : initialWrite.message.recordId,
          signer   : Jws.createSigner(alice),
        });
        expect((await dwn.processMessage(alice.did, recordsDelete.message)).status.code).toBe(202);

        // replaying the beaten delete through the task path must be a no-op — the same lattice
        // gate as admission — leaving the canonical tombstone as the record's newest message
        await dwn['storageController'].performRecordsDelete({ tenant: alice.did, message: staleDelete.message });

        const tombstoneCid = await Message.getCid(recordsDelete.message);
        const staleDeleteCid = await Message.getCid(staleDelete.message);
        expect(await messageStore.get(alice.did, tombstoneCid)).toBeDefined();
        expect(await messageStore.get(alice.did, staleDeleteCid)).toBeUndefined();
      });

      it('converges competing plain tombstones to one canonical winner in either order', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();

        const modulesConfigure = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : defaultTestModuleDefinition,
        });
        expect((await dwn.processMessage(alice.did, modulesConfigure.message)).status.code).toBe(202);

        // two independently authored plain tombstones for the same record, d1 older than d2
        const initialWrite = await TestDataGenerator.generateRecordsWrite({ author: alice });
        const d1 = await RecordsDelete.create({
          recordId : initialWrite.message.recordId,
          signer   : Jws.createSigner(alice),
        });
        await Time.minimalSleep();
        const d2 = await RecordsDelete.create({
          recordId : initialWrite.message.recordId,
          signer   : Jws.createSigner(alice),
        });

        // replica A: d1 lands first, then d2 displaces it
        expect(await dwn.applyReplicatedMessage(
          alice.did, initialWrite.message, { dataStream: DataStream.fromBytes(initialWrite.dataBytes!) },
        )).toEqual(expect.objectContaining({ kind: 'Applied' }));
        expect(await dwn.applyReplicatedMessage(alice.did, d1.message)).toEqual(expect.objectContaining({ kind: 'Applied' }));
        expect(await dwn.applyReplicatedMessage(alice.did, d2.message)).toEqual(expect.objectContaining({ kind: 'Applied' }));

        // replica B: d2 lands first; the beaten d1 converges as a Superseded no-op
        const messageStoreB = new MessageStoreLevel({
          location: 'TEST-MESSAGESTORE-DELETEWINS',
        });
        const dataStoreB = new DataStoreLevel({ blockstoreLocation: 'TEST-DATASTORE-DELETEWINS' });
        const resumableTaskStoreB = new ResumableTaskStoreLevel({ location: 'TEST-RESUMABLE-TASK-STORE-DELETEWINS' });
        const dwnB = await Dwn.create({
          didResolver,
          messageStore       : messageStoreB,
          dataStore          : dataStoreB,
          resumableTaskStore : resumableTaskStoreB,
        });

        try {
          await messageStoreB.clear();
          await dataStoreB.clear();
          await resumableTaskStoreB.clear();

          expect((await dwnB.processMessage(alice.did, modulesConfigure.message)).status.code).toBe(202);
          expect(await dwnB.applyReplicatedMessage(
            alice.did, initialWrite.message, { dataStream: DataStream.fromBytes(initialWrite.dataBytes!) },
          )).toEqual(expect.objectContaining({ kind: 'Applied' }));
          expect(await dwnB.applyReplicatedMessage(alice.did, d2.message)).toEqual(expect.objectContaining({ kind: 'Applied' }));
          expect(await dwnB.applyReplicatedMessage(alice.did, d1.message)).toEqual({ kind: 'Superseded' });

          // both replicas hold d2 as the canonical tombstone
          const d1Cid = await Message.getCid(d1.message);
          const d2Cid = await Message.getCid(d2.message);
          expect(await messageStore.get(alice.did, d2Cid)).toBeDefined();
          expect(await messageStore.get(alice.did, d1Cid)).toBeUndefined();
          expect(await messageStoreB.get(alice.did, d2Cid)).toBeDefined();
          expect(await messageStoreB.get(alice.did, d1Cid)).toBeUndefined();
        } finally {
          await dwnB.close();
        }
      });

      it('a prune beats a newer plain delete in either order and purges descendants on both replicas', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();

        const nestedModuleDefinition = nestedModule as ModuleDefinition;
        const modulesConfigure = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : nestedModuleDefinition,
        });
        expect((await dwn.processMessage(alice.did, modulesConfigure.message)).status.code).toBe(202);

        // parent foo with child bar, then a prune of foo and a NEWER plain delete of foo
        const foo = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          module     : nestedModuleDefinition.module,
          modulePath : 'foo',
          schema     : nestedModuleDefinition.types.foo.schema,
          dataFormat : nestedModuleDefinition.types.foo.dataFormats![0],
        });
        const bar = await TestDataGenerator.generateRecordsWrite({
          author          : alice,
          module          : nestedModuleDefinition.module,
          modulePath      : 'foo/bar',
          parentContextId : foo.message.contextId,
          schema          : nestedModuleDefinition.types.bar.schema,
          dataFormat      : nestedModuleDefinition.types.bar.dataFormats![0],
        });
        // the prune must be strictly newer than foo: on a millisecond tie the newest-existing
        // message is decided by CID order, so the prune would only intermittently be the
        // tombstone that beats the incoming plain delete below
        await Time.minimalSleep();
        const prune = await RecordsDelete.create({
          recordId : foo.message.recordId,
          prune    : true,
          signer   : Jws.createSigner(alice),
        });
        await Time.minimalSleep();
        const plainDelete = await RecordsDelete.create({
          recordId : foo.message.recordId,
          signer   : Jws.createSigner(alice),
        });

        // replica A: prune first, then the newer plain delete loses on class
        expect(await dwn.applyReplicatedMessage(
          alice.did, foo.message, { dataStream: DataStream.fromBytes(foo.dataBytes!) },
        )).toEqual(expect.objectContaining({ kind: 'Applied' }));
        expect(await dwn.applyReplicatedMessage(
          alice.did, bar.message, { dataStream: DataStream.fromBytes(bar.dataBytes!) },
        )).toEqual(expect.objectContaining({ kind: 'Applied' }));
        expect(await dwn.applyReplicatedMessage(alice.did, prune.message)).toEqual(expect.objectContaining({ kind: 'Applied' }));
        expect(await dwn.applyReplicatedMessage(alice.did, plainDelete.message)).toEqual({ kind: 'Superseded' });

        // replica B: the newer plain delete lands first; the prune still wins and cascades
        const messageStoreB = new MessageStoreLevel({
          location: 'TEST-MESSAGESTORE-DELETEWINS',
        });
        const dataStoreB = new DataStoreLevel({ blockstoreLocation: 'TEST-DATASTORE-DELETEWINS' });
        const resumableTaskStoreB = new ResumableTaskStoreLevel({ location: 'TEST-RESUMABLE-TASK-STORE-DELETEWINS' });
        const dwnB = await Dwn.create({
          didResolver,
          messageStore       : messageStoreB,
          dataStore          : dataStoreB,
          resumableTaskStore : resumableTaskStoreB,
        });

        try {
          await messageStoreB.clear();
          await dataStoreB.clear();
          await resumableTaskStoreB.clear();

          expect((await dwnB.processMessage(alice.did, modulesConfigure.message)).status.code).toBe(202);
          expect(await dwnB.applyReplicatedMessage(
            alice.did, foo.message, { dataStream: DataStream.fromBytes(foo.dataBytes!) },
          )).toEqual(expect.objectContaining({ kind: 'Applied' }));
          expect(await dwnB.applyReplicatedMessage(
            alice.did, bar.message, { dataStream: DataStream.fromBytes(bar.dataBytes!) },
          )).toEqual(expect.objectContaining({ kind: 'Applied' }));
          expect(await dwnB.applyReplicatedMessage(alice.did, plainDelete.message)).toEqual(expect.objectContaining({ kind: 'Applied' }));
          expect(await dwnB.applyReplicatedMessage(alice.did, prune.message)).toEqual(expect.objectContaining({ kind: 'Applied' }));

          // the child is purged on both replicas
          const barCid = await Message.getCid(bar.message);
          expect(await messageStore.get(alice.did, barCid)).toBeUndefined();
          expect(await messageStoreB.get(alice.did, barCid)).toBeUndefined();
        } finally {
          await dwnB.close();
        }
      });

      const deepNestedModule: ModuleDefinition = {
        module    : 'https://example.com/deep-nested',
        published : false,
        types     : {
          foo : {},
          bar : {},
          baz : {},
          qux : {},
        },
        structure: {
          foo: {
            bar: {
              baz: {
                qux: {},
              },
            },
          },
        },
      };

      type GeneratedWrite = Awaited<ReturnType<typeof TestDataGenerator.generateRecordsWrite>>;

      // Installs `deepNestedModule` on the local DWN and builds a foo -> bar -> baz -> qux
      // record chain under it. None of the generated records are stored; each test applies the
      // subset it needs to shape local ancestor presence.
      async function generateDeepNestedChain(
        alice: Persona,
      ): Promise<{ foo: GeneratedWrite; bar: GeneratedWrite; baz: GeneratedWrite; qux: GeneratedWrite }> {
        const modulesConfigure = await TestDataGenerator.generateModulesConfigure({
          author           : alice,
          moduleDefinition : deepNestedModule,
        });
        expect((await dwn.processMessage(alice.did, modulesConfigure.message)).status.code).toBe(202);

        const foo = await TestDataGenerator.generateRecordsWrite({
          author     : alice,
          module     : deepNestedModule.module,
          modulePath : 'foo',
        });
        const bar = await TestDataGenerator.generateRecordsWrite({
          author          : alice,
          module          : deepNestedModule.module,
          modulePath      : 'foo/bar',
          parentContextId : foo.message.contextId,
        });
        const baz = await TestDataGenerator.generateRecordsWrite({
          author          : alice,
          module          : deepNestedModule.module,
          modulePath      : 'foo/bar/baz',
          parentContextId : bar.message.contextId,
        });
        const qux = await TestDataGenerator.generateRecordsWrite({
          author          : alice,
          module          : deepNestedModule.module,
          modulePath      : 'foo/bar/baz/qux',
          parentContextId : baz.message.contextId,
        });

        return { foo, bar, baz, qux };
      }

      it('emits one ref per missing contextId segment in a single Incomplete', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const { foo, bar, baz, qux } = await generateDeepNestedChain(alice);

        // no ancestors are present locally: a single apply names every missing segment,
        // root-first, with the immediate parent keeping its existing Parent ref shape
        const result = await dwn.applyReplicatedMessage(
          alice.did, qux.message, { dataStream: DataStream.fromBytes(qux.dataBytes!) },
        );

        expect(result).toEqual({
          kind    : 'Incomplete',
          missing : [
            { type: 'Ancestor', recordId: foo.message.recordId, module: deepNestedModule.module },
            { type: 'Ancestor', recordId: bar.message.recordId, module: deepNestedModule.module },
            { type: 'Parent', recordId: baz.message.recordId, module: deepNestedModule.module },
          ],
        });
      });

      it('lists only the locally-missing ancestor segments when part of the chain is present', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const { foo, bar, baz, qux } = await generateDeepNestedChain(alice);

        // the root of the chain is already present locally
        expect(await dwn.applyReplicatedMessage(
          alice.did, foo.message, { dataStream: DataStream.fromBytes(foo.dataBytes!) },
        )).toEqual(expect.objectContaining({ kind: 'Applied' }));

        const result = await dwn.applyReplicatedMessage(
          alice.did, qux.message, { dataStream: DataStream.fromBytes(qux.dataBytes!) },
        );

        expect(result).toEqual({
          kind    : 'Incomplete',
          missing : [
            { type: 'Ancestor', recordId: bar.message.recordId, module: deepNestedModule.module },
            { type: 'Parent', recordId: baz.message.recordId, module: deepNestedModule.module },
          ],
        });
      });

      it('resolves a deep ancestor chain in a bounded number of fetch-and-retry passes', async () => {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        const { foo, bar, baz, qux } = await generateDeepNestedChain(alice);

        const chainWritesByRecordId = new Map([
          [foo.message.recordId, foo],
          [bar.message.recordId, bar],
          [baz.message.recordId, baz],
        ]);

        // engine loop: apply the deepest record, fetch whatever the Incomplete names, retry
        let applyAttempts = 0;
        let result: ReplicationApplyResult;
        do {
          applyAttempts += 1;
          result = await dwn.applyReplicatedMessage(
            alice.did, qux.message, { dataStream: DataStream.fromBytes(qux.dataBytes!) },
          );

          if (result.kind === 'Incomplete') {
            for (const ref of result.missing) {
              if (ref.type !== 'Ancestor' && ref.type !== 'Parent') {
                throw new Error(`Incomplete named an unexpected dependency ref type: ${ref.type}`);
              }
              const ancestor = chainWritesByRecordId.get(ref.recordId);
              if (ancestor === undefined) {
                throw new Error(`Incomplete named an unexpected ancestor: ${ref.recordId}`);
              }
              expect(await dwn.applyReplicatedMessage(
                alice.did, ancestor.message, { dataStream: DataStream.fromBytes(ancestor.dataBytes!) },
              )).toEqual(expect.objectContaining({ kind: 'Applied' }));
            }
          }
        } while (result.kind === 'Incomplete' && applyAttempts < 4);

        // the full 4-level chain resolves in two passes — one Incomplete naming all three
        // ancestors, then a clean apply — never one round trip per ancestry level
        expect(result).toEqual(expect.objectContaining({ kind: 'Applied' }));
        expect(applyAttempts).toBe(2);
      });
    });

    describe('open() and resumeTasks()', () => {
      function createStubStores(): {
        messageStore: sinon.SinonStubbedInstance<MessageStoreLevel>;
        dataStore: sinon.SinonStubbedInstance<DataStoreLevel>;
        resumableTaskStore: sinon.SinonStubbedInstance<ResumableTaskStoreLevel>;
        } {
        const resumableTaskStore = sinon.createStubInstance(ResumableTaskStoreLevel);
        resumableTaskStore.grab.resolves([]);
        return {
          messageStore : sinon.createStubInstance(MessageStoreLevel),
          dataStore    : sinon.createStubInstance(DataStoreLevel),
          resumableTaskStore,
        };
      }

      it('should resume pending tasks on open() by default', async () => {
        const stores = createStubStores();
        const customDwn = await Dwn.create({ didResolver, ...stores });

        expect(stores.resumableTaskStore.grab.calledOnce).toBe(true);
        await customDwn.close();
      });

      it('should skip task resumption on open() when skipResumeOnOpen is true and allow manual resumeTasks()', async () => {
        const stores = createStubStores();
        const customDwn = await Dwn.create({ didResolver, ...stores, skipResumeOnOpen: true });

        expect(stores.resumableTaskStore.grab.called).toBe(false);

        await customDwn.resumeTasks();
        expect(stores.resumableTaskStore.grab.calledOnce).toBe(true);

        await customDwn.close();
      });

      it('should coalesce overlapping resumeTasks() calls so concurrent callers do not double-claim tasks', async () => {
        const stores = createStubStores();

        let releaseGrab!: () => void;
        const grabGate = new Promise<void>((resolve): void => {
          releaseGrab = resolve;
        });
        stores.resumableTaskStore.grab.callsFake(async () => {
          await grabGate;
          return [];
        });

        const customDwn = await Dwn.create({ didResolver, ...stores, skipResumeOnOpen: true });

        const first = customDwn.resumeTasks();
        const second = customDwn.resumeTasks();
        releaseGrab();
        await Promise.all([first, second]);

        expect(stores.resumableTaskStore.grab.callCount).toBe(1);

        // Once the active pass finishes, a subsequent call runs a fresh recovery pass.
        await customDwn.resumeTasks();
        expect(stores.resumableTaskStore.grab.callCount).toBe(2);

        await customDwn.close();
      });
    });
  });
}
